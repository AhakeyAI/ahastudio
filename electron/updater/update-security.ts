import { createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { promisify } from 'node:util';
import type { UpdateChannel } from './update-types.js';

const execFileAsync = promisify(execFile);

export const TRUSTED_GITHUB_OWNER = 'AhakeyAI';
export const TRUSTED_GITHUB_REPO = 'ahastudio';

const TRUSTED_GITHUB_ASSET_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'uploads.github.com',
]);

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
  raw: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease, raw: String(raw).trim().replace(/^v/, '') };
}

/** Standard SemVer 2.0.0 ordering: returns -1, 0, or 1. */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    throw new Error(`Invalid semver comparison: "${aRaw}" vs "${bRaw}"`);
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const left = aPre[i];
    const right = bPre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = typeof left === 'number';
    const rightNum = typeof right === 'number';
    if (leftNum && rightNum) return left < right ? -1 : 1;
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export interface ChannelValidationResult {
  ok: true;
  version: string;
  isPrerelease: boolean;
}

export interface ValidationFailure {
  ok: false;
  code: 'INVALID_VERSION' | 'NOT_NEWER' | 'CHANNEL_ISOLATION_VIOLATION' | 'UNTRUSTED_SOURCE' | 'INVALID_FILE' | 'HASH_MISMATCH' | 'SIZE_MISMATCH' | 'SIGNATURE_MISMATCH';
  reason: string;
}

/**
 * Enforces version monotonicity (no automatic downgrade) and strict isolation between
 * stable and beta channels. Stable channel refuses every prerelease build even if a
 * feed returns one.
 */
export function validateUpdateCandidate(input: {
  currentVersion: string;
  candidateVersion: string;
  channel: UpdateChannel;
}): ChannelValidationResult | ValidationFailure {
  const current = parseSemver(input.currentVersion);
  const candidate = parseSemver(input.candidateVersion);
  if (!current || !candidate) {
    return {
      ok: false,
      code: 'INVALID_VERSION',
      reason: `更新版本号格式无效：${input.candidateVersion}`,
    };
  }
  const isPrerelease = candidate.prerelease.length > 0;
  if (input.channel === 'stable' && isPrerelease) {
    return {
      ok: false,
      code: 'CHANNEL_ISOLATION_VIOLATION',
      reason: `当前处于稳定版渠道，已拒绝测试版 ${candidate.raw}`,
    };
  }
  if (compareSemver(candidate.raw, current.raw) <= 0) {
    return {
      ok: false,
      code: 'NOT_NEWER',
      reason: `候选版本 ${candidate.raw} 不高于当前版本 ${current.raw}（为保护 V3 数据库格式，禁止自动降级）`,
    };
  }
  return { ok: true, version: candidate.raw, isPrerelease };
}

/**
 * Allows an explicit local loopback feed override (`AHA_UPDATE_FEED_URL`) solely for
 * local/automated verification; rejects all non-loopback or non-HTTP(S) URLs so an
 * environment variable can never redirect production updates to an untrusted host.
 */
export function resolveLocalTestFeedUrl(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    return null;
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Validates that an update download URL or asset reference comes strictly from the
 * official GitHub Releases origin for this repository (or the active loopback test feed).
 */
export function validateUpdateSourceUrl(
  rawUrl: string,
  opts: {
    owner?: string;
    repo?: string;
    allowedLocalFeedUrl?: string | null;
  } = {},
): { ok: true; normalizedUrl: string } | ValidationFailure {
  const owner = (opts.owner ?? TRUSTED_GITHUB_OWNER).toLowerCase();
  const repo = (opts.repo ?? TRUSTED_GITHUB_REPO).toLowerCase();
  const trimmed = String(rawUrl ?? '').trim();

  if (!trimmed) {
    return { ok: false, code: 'UNTRUSTED_SOURCE', reason: '更新包下载地址为空' };
  }

  // Relative filenames in latest.yml (e.g. "AhaStudio-0.2.0-win-x64.exe") are resolved
  // against the configured provider base URL. Verify there is no path traversal or scheme smuggling.
  if (!trimmed.includes('://')) {
    if (
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\') ||
      trimmed.includes('..') ||
      trimmed.includes('\\') ||
      trimmed.includes('/') ||
      trimmed !== basename(trimmed)
    ) {
      return { ok: false, code: 'UNTRUSTED_SOURCE', reason: `更新包文件名不合法：${trimmed}` };
    }
    return { ok: true, normalizedUrl: trimmed };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'UNTRUSTED_SOURCE', reason: `更新包下载地址无法解析：${trimmed}` };
  }

  if (opts.allowedLocalFeedUrl) {
    const localBase = new URL(opts.allowedLocalFeedUrl);
    if (
      parsed.origin === localBase.origin &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.pathname.includes('..')
    ) {
      return { ok: true, normalizedUrl: parsed.toString() };
    }
    return {
      ok: false,
      code: 'UNTRUSTED_SOURCE',
      reason: `更新包来源不在允许的本地测试源内：${parsed.origin}`,
    };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'UNTRUSTED_SOURCE', reason: `更新包必须使用 HTTPS 传输：${parsed.protocol}` };
  }

  const host = parsed.hostname.toLowerCase();
  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.includes('..')) {
    return { ok: false, code: 'UNTRUSTED_SOURCE', reason: '更新包路径包含非法遍历段' };
  }

  if (host === 'github.com') {
    const expectedPrefix = `/${owner}/${repo}/releases/`;
    if (!lowerPath.startsWith(expectedPrefix)) {
      return {
        ok: false,
        code: 'UNTRUSTED_SOURCE',
        reason: `更新包来源仓库不匹配：${parsed.origin}${parsed.pathname}`,
      };
    }
    return { ok: true, normalizedUrl: parsed.toString() };
  }

  if (host === 'api.github.com') {
    const expectedPrefix = `/repos/${owner}/${repo}/releases/`;
    if (!lowerPath.startsWith(expectedPrefix)) {
      return {
        ok: false,
        code: 'UNTRUSTED_SOURCE',
        reason: `更新 API 来源仓库不匹配：${parsed.origin}${parsed.pathname}`,
      };
    }
    return { ok: true, normalizedUrl: parsed.toString() };
  }

  if (TRUSTED_GITHUB_ASSET_HOSTS.has(host)) {
    return { ok: true, normalizedUrl: parsed.toString() };
  }

  return {
    ok: false,
    code: 'UNTRUSTED_SOURCE',
    reason: `已拦截不受信任的更新来源域名：${host}`,
  };
}

function allowedExtensionsForPlatform(platform: NodeJS.Platform): ReadonlySet<string> {
  if (platform === 'win32') return new Set(['.exe']);
  if (platform === 'darwin') return new Set(['.zip', '.dmg']);
  return new Set(['.appimage']);
}

async function readMagicBytes(filePath: string, length: number): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function hasValidBinaryHeader(magic: Buffer, ext: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32' && ext === '.exe') {
    // PE executable starts with "MZ".
    return magic.length >= 2 && magic[0] === 0x4d && magic[1] === 0x5a;
  }
  if (platform === 'darwin' && ext === '.zip') {
    // ZIP local file header starts with "PK\x03\x04".
    return magic.length >= 4 && magic[0] === 0x50 && magic[1] === 0x4b && magic[2] === 0x03 && magic[3] === 0x04;
  }
  if (platform === 'linux' && ext === '.appimage') {
    // ELF executable starts with 0x7f "ELF".
    return magic.length >= 4 && magic[0] === 0x7f && magic[1] === 0x45 && magic[2] === 0x4c && magic[3] === 0x46;
  }
  return magic.length > 0;
}

export async function computeFileSha512Base64(filePath: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('base64');
}

export interface AuthenticodeInfo {
  status: string;
  thumbprint: string | null;
  subject: string | null;
}

export async function inspectWindowsAuthenticode(filePath: string): Promise<AuthenticodeInfo | null> {
  if (process.platform !== 'win32') return null;
  const escaped = filePath.replace(/'/g, "''");
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${escaped}'; [pscustomobject]@{ Status = [string]$s.Status; Thumbprint = if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { $null }; Subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null } } | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 15_000, windowsHide: true, encoding: 'utf8' },
    );
    const parsed = JSON.parse(stdout.trim()) as { Status?: unknown; Thumbprint?: unknown; Subject?: unknown };
    return {
      status: typeof parsed.Status === 'string' ? parsed.Status : 'UnknownError',
      thumbprint: typeof parsed.Thumbprint === 'string' && parsed.Thumbprint ? parsed.Thumbprint : null,
      subject: typeof parsed.Subject === 'string' && parsed.Subject ? parsed.Subject : null,
    };
  } catch {
    return null;
  }
}

export interface VerifyInstallerInput {
  filePath: string;
  expectedSha512: string | null;
  expectedSize?: number | null;
  platform?: NodeJS.Platform;
  currentExecutablePath?: string | null;
  inspectSignature?: (filePath: string) => Promise<AuthenticodeInfo | null>;
}

export interface VerifyInstallerSuccess {
  ok: true;
  sha512: string;
  sizeBytes: number;
  signatureStatus: 'verified' | 'unsigned-local' | 'unverified';
}

/**
 * Independent defense-in-depth verification of a downloaded update package on disk:
 * checks regular file type, platform extension, executable magic bytes, byte size,
 * constant-time SHA-512 comparison, and Windows Authenticode publisher pinning when
 * the currently installed binary is code-signed.
 */
export async function verifyDownloadedInstaller(
  input: VerifyInstallerInput,
): Promise<VerifyInstallerSuccess | ValidationFailure> {
  const platform = input.platform ?? process.platform;
  if (!input.expectedSha512 || !/^[A-Za-z0-9+/]{86}==$/.test(input.expectedSha512.trim())) {
    return {
      ok: false,
      code: 'HASH_MISMATCH',
      reason: '更新元数据缺少有效的 SHA-512 完整性摘要，已拒绝安装',
    };
  }

  let statInfo;
  try {
    statInfo = await lstat(input.filePath);
  } catch {
    return { ok: false, code: 'INVALID_FILE', reason: '已下载的安装包文件不存在或无法读取' };
  }
  if (!statInfo.isFile() || statInfo.isSymbolicLink() || statInfo.size <= 0) {
    return { ok: false, code: 'INVALID_FILE', reason: '已下载的安装包不是有效的常规文件' };
  }

  const ext = extname(input.filePath).toLowerCase();
  if (!allowedExtensionsForPlatform(platform).has(ext)) {
    return { ok: false, code: 'INVALID_FILE', reason: `安装包扩展名与当前平台不匹配：${ext || '(无)'}` };
  }

  if (typeof input.expectedSize === 'number' && Number.isFinite(input.expectedSize) && input.expectedSize > 0) {
    if (statInfo.size !== input.expectedSize) {
      return {
        ok: false,
        code: 'SIZE_MISMATCH',
        reason: `安装包大小校验失败（预期 ${input.expectedSize} 字节，实际 ${statInfo.size} 字节）`,
      };
    }
  }

  const magic = await readMagicBytes(input.filePath, 8);
  if (!hasValidBinaryHeader(magic, ext, platform)) {
    return {
      ok: false,
      code: 'INVALID_FILE',
      reason: '安装包文件头校验失败，文件可能已损坏或被篡改',
    };
  }

  const actualSha512 = await computeFileSha512Base64(input.filePath);
  const expectedBuf = Buffer.from(input.expectedSha512.trim(), 'base64');
  const actualBuf = Buffer.from(actualSha512, 'base64');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    return {
      ok: false,
      code: 'HASH_MISMATCH',
      reason: '安装包 SHA-512 完整性校验未通过，已丢弃该文件',
    };
  }

  let signatureStatus: VerifyInstallerSuccess['signatureStatus'] = 'unverified';
  if (platform === 'win32') {
    const inspect = input.inspectSignature ?? inspectWindowsAuthenticode;
    const currentSig = input.currentExecutablePath ? await inspect(input.currentExecutablePath) : null;
    const installerSig = await inspect(input.filePath);
    if (currentSig?.status === 'Valid' && currentSig.thumbprint) {
      // Production signed installation: require matching valid publisher certificate.
      if (!installerSig || installerSig.status !== 'Valid') {
        return {
          ok: false,
          code: 'SIGNATURE_MISMATCH',
          reason: `安装包数字签名校验失败（状态：${installerSig?.status ?? '未知'}）`,
        };
      }
      const sameCert = installerSig.thumbprint === currentSig.thumbprint;
      const sameSubject = Boolean(installerSig.subject && currentSig.subject && installerSig.subject === currentSig.subject);
      if (!sameCert && !sameSubject) {
        return {
          ok: false,
          code: 'SIGNATURE_MISMATCH',
          reason: '安装包签名发布者与当前安装版本不一致，已阻止安装',
        };
      }
      signatureStatus = 'verified';
    } else if (installerSig?.status === 'Valid') {
      signatureStatus = 'verified';
    } else {
      // If the installer has a broken/tampered signature (HashMismatch), always reject even for local builds.
      if (installerSig && (installerSig.status === 'HashMismatch' || installerSig.status === 'NotTrusted')) {
        return {
          ok: false,
          code: 'SIGNATURE_MISMATCH',
          reason: `安装包数字签名异常（${installerSig.status}），文件可能已被篡改`,
        };
      }
      signatureStatus = 'unsigned-local';
    }
  }

  return {
    ok: true,
    sha512: actualSha512,
    sizeBytes: statInfo.size,
    signatureStatus,
  };
}

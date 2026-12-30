import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

/**
 * Project and user `SKILL.md` discovery, validation and bounded prompt bundling for task agents.
 * Stateless and pure-Node so `agent-runtime`, settings IPC and Workstreams share one resolution
 * order (project skills beat user skills, evaluated strictly root by root), one safety boundary
 * (no repository or `references/` symlink escapes), and bounded synchronous reads.
 */

export const SKILL_NAME_MAX_CHARS = 64;
export const SKILL_PATH_MAX_CHARS = 512;
export const SKILL_BODY_MAX_BYTES = 32 * 1024;
/** Mirrors Noodle's ~50 KB Codex reference budget while keeping headroom for preamble and memory. */
export const SKILL_REFS_MAX_BYTES_CODEX = 48 * 1024;
export const SKILL_REFS_MAX_BYTES_DEFAULT = 64 * 1024;

const MAX_FRONTMATTER_BYTES = 8 * 1024;
const SKILL_READ_SLACK_BYTES = 4 * 1024;
const MAX_DISCOVERED_SKILLS = 300;
const MAX_SCAN_DEPTH = 2;
const MAX_REF_FILES = 200;
const MAX_REF_DEPTH = 6;
const BINARY_PROBE_BYTES = 8 * 1024;

const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SKIP_SCAN_DIRS = new Set(['node_modules', 'references', 'assets', 'scripts', 'dist', 'build', '__pycache__']);
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.svgz',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.bz2', '.xz',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.node', '.pyc', '.class', '.o', '.a',
  '.mp3', '.wav', '.ogg', '.mp4', '.webm', '.mov', '.avi', '.mkv',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.db', '.sqlite', '.sqlite3',
]);

export type SkillScope = 'project' | 'user' | 'path';

export interface SkillSearchOptions {
  projectRoot?: string | null;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface DiscoveredSkill {
  name: string;
  description: string;
  dirPath: string;
  skillFilePath: string;
  scope: 'project' | 'user';
  rootLabel: string;
  referenceCount: number;
}

export interface ResolvedSkillDir {
  name: string;
  description: string;
  dirPath: string;
  realDirPath: string;
  skillFilePath: string;
  scope: SkillScope;
}

export interface LoadedSkillBundle {
  ref: string;
  name: string;
  description: string;
  dirPath: string;
  skillFilePath: string;
  scope: SkillScope;
  promptSection: string;
  referencesIncluded: string[];
  referencesOmitted: string[];
  skillTruncated: boolean;
  totalBytes: number;
  warnings: string[];
}

export type SkillBundleResult =
  | { ok: true; bundle: LoadedSkillBundle }
  | { ok: false; missing: boolean; warning: string };

export interface LoadSkillBundleOptions extends SkillSearchOptions {
  /** Only person-configured bindings may use absolute filesystem paths; LLM tool args must stay false. */
  allowPath?: boolean;
  cliId?: string | null;
  maxBodyBytes?: number;
  maxRefsBytes?: number;
}

const asciiCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Valid portable skill name (no path separators, traversal or control characters). */
export function isSkillName(value: unknown): value is string {
  return typeof value === 'string' && SKILL_NAME_RE.test(value) && !value.includes('..');
}

/** Portable skill name from frontmatter `name` (only when valid), else valid folder name, else null. */
function validSkillName(metaName: string | null, folderName: string): string | null {
  const meta = metaName?.trim() ?? '';
  if (isSkillName(meta)) return meta;
  const folder = folderName.trim();
  return isSkillName(folder) ? folder : null;
}

/** Strict parse of a skill binding: portable name, or (for person-only settings) an absolute directory path. */
export function parseSkillBinding(
  value: unknown,
  opts: { allowPath?: boolean } = {},
): { ok: true; skill: string | null } | { ok: false; error: string } {
  if (value === null || value === undefined) return { ok: true, skill: null };
  if (typeof value !== 'string') return { ok: false, error: 'Skill 绑定必须是字符串' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, skill: null };
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, error: 'Skill 名称或路径不能包含控制字符' };
  if (SKILL_NAME_RE.test(trimmed) && !trimmed.includes('..')) return { ok: true, skill: trimmed };
  if (opts.allowPath && isAbsolute(trimmed)) {
    if (trimmed.length > SKILL_PATH_MAX_CHARS) return { ok: false, error: `Skill 路径不能超过 ${SKILL_PATH_MAX_CHARS} 个字符` };
    if (trimmed.split(/[\\/]+/).includes('..')) return { ok: false, error: 'Skill 路径不能包含 .. 相对跳转' };
    let normalized = normalize(trimmed);
    if (basename(normalized).toLowerCase() === 'skill.md') normalized = dirname(normalized);
    // Trim trailing separator unless this is a filesystem root (e.g. `/` or `C:\`).
    const rootStripped = normalized.replace(/[\\/]+$/, '');
    if (rootStripped && !/^[a-zA-Z]:$/.test(rootStripped)) normalized = rootStripped;
    return { ok: true, skill: normalized };
  }
  return {
    ok: false,
    error: opts.allowPath
      ? 'Skill 请填写有效的技能名称（字母/数字开头，可含 . _ -，最多 64 字符）或包含 SKILL.md 的本地绝对目录路径'
      : 'Skill 名称只能由字母、数字、.、_、- 组成且以字母或数字开头（最多 64 字符，不支持路径）',
  };
}

/** Keeps the first `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function capUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let used = 0;
  let out = '';
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return { text: out, truncated: true };
}

/** Extracts `name`, `description` and the stripped Markdown body from a `SKILL.md` document. */
export function parseSkillFrontmatter(content: string): { name: string | null; description: string; body: string } {
  const clean = content.replace(/^\uFEFF/, '');
  let name: string | null = null;
  let description = '';
  let body = clean;

  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(clean);
  if (match) {
    const block = match[1] ?? '';
    body = clean.slice(match[0].length);
    const lines = block.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]!);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let rawVal = kv[2]!.trim();
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        const folded: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
          i++;
          folded.push(lines[i]!.trim());
        }
        rawVal = folded.join(' ').trim();
      } else if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
        rawVal = rawVal.slice(1, -1).trim();
      }
      if (key === 'name' && rawVal) name = rawVal;
      else if (key === 'description' && rawVal) description = rawVal;
    }
  }

  if (!description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
      description = line.slice(0, 200);
      break;
    }
  }
  return { name, description, body: body.trim() };
}

/** Reads at most `maxBytes` bytes synchronously (probing 1 extra byte to detect truncation safely). */
function readBoundedBuffer(filePath: string, maxBytes: number): { buf: Buffer; truncated: boolean } {
  const cap = Math.max(0, maxBytes);
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = cap + 1;
    while (total < limit) {
      const chunkSize = Math.min(16 * 1024, limit - total);
      const buf = Buffer.allocUnsafe(chunkSize);
      const read = readSync(fd, buf, 0, chunkSize, total);
      if (read <= 0) break;
      chunks.push(buf.subarray(0, read));
      total += read;
    }
    const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    if (merged.length > cap) {
      return { buf: merged.subarray(0, cap), truncated: true };
    }
    return { buf: merged, truncated: false };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Decodes a bounded byte buffer without producing a trailing U+FFFD if a UTF-8 sequence was cut. */
function decodeBoundedUtf8(buf: Buffer, truncated: boolean): string {
  if (!truncated || buf.length === 0) return buf.toString('utf8');
  // Back off up to 3 trailing bytes if the cut landed inside a multi-byte UTF-8 sequence.
  let end = buf.length;
  let continuations = 0;
  while (end > 0 && continuations < 3 && (buf[end - 1]! & 0xc0) === 0x80) {
    end -= 1;
    continuations += 1;
  }
  if (end > 0) {
    const lead = buf[end - 1]!;
    const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (continuations + 1 < expected) end -= 1;
    else end = buf.length;
  }
  return buf.subarray(0, end).toString('utf8');
}

function readHeadUtf8(filePath: string, maxBytes = MAX_FRONTMATTER_BYTES): string {
  try {
    const { buf, truncated } = readBoundedBuffer(filePath, maxBytes);
    return decodeBoundedUtf8(buf, truncated);
  } catch {
    return '';
  }
}

function hasBinaryNul(buf: Buffer): boolean {
  const end = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function pathKey(pathText: string): string {
  const clean = normalize(pathText).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

/** True when `realCandidate` equals or lies inside `realBase` (prevents symlink escapes). */
function isRealPathInside(realBase: string, realCandidate: string): boolean {
  const base = pathKey(realBase);
  const candidate = pathKey(realCandidate);
  if (candidate === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Finds `SKILL.md` (case-insensitive) directly inside `dirPath`. When `boundaryRealRoot` is given
 * (project scope), `dirPath`'s realpath must stay inside that repository root so untrusted project
 * symlinks cannot pull host skills from outside the repo.
 */
function findDirectSkillFile(
  dirPath: string,
  boundaryRealRoot?: string | null,
): { realDirPath: string; skillFilePath: string } | null {
  if (!dirPath || !existsSync(dirPath)) return null;
  let realDirPath: string;
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory()) return null;
    realDirPath = realpathSync(dirPath);
  } catch {
    return null;
  }
  if (boundaryRealRoot && !isRealPathInside(boundaryRealRoot, realDirPath)) return null;
  let entries;
  try {
    entries = readdirSync(realDirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const match = entries.find((entry) => entry.name.toLowerCase() === 'skill.md');
  if (!match) return null;
  const skillFilePath = join(realDirPath, match.name);
  try {
    const realFile = realpathSync(skillFilePath);
    const st = statSync(realFile);
    if (!st.isFile() || !isRealPathInside(realDirPath, realFile)) return null;
    return { realDirPath, skillFilePath: realFile };
  } catch {
    return null;
  }
}

interface ReferenceFileEntry {
  relPath: string;
  realPath: string;
  size: number;
}

/**
 * Collects files strictly inside `<realSkillDir>/references/` in deterministic sorted order.
 * Symlinks resolving outside `realRefsRoot` (even back to `realSkillDir/..` or sibling folders)
 * are skipped.
 */
function collectReferenceFiles(realSkillDir: string): ReferenceFileEntry[] {
  const refsRoot = join(realSkillDir, 'references');
  if (!existsSync(refsRoot)) return [];
  let realRefsRoot: string;
  try {
    const st = statSync(refsRoot);
    if (!st.isDirectory()) return [];
    realRefsRoot = realpathSync(refsRoot);
    if (!isRealPathInside(realSkillDir, realRefsRoot)) return [];
  } catch {
    return [];
  }

  const out: ReferenceFileEntry[] = [];
  const visitedDirs = new Set<string>();

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_REF_DEPTH || out.length >= MAX_REF_FILES) return;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (!isRealPathInside(realRefsRoot, realDir)) return;
    const key = pathKey(realDir);
    if (visitedDirs.has(key)) return;
    visitedDirs.add(key);

    let entries;
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort before applying MAX_REF_FILES so truncation is deterministic across filesystems.
    entries.sort((a, b) => asciiCompare(a.name, b.name));
    for (const entry of entries) {
      if (out.length >= MAX_REF_FILES) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = join(realDir, entry.name);
      let realEntry: string;
      let st;
      try {
        realEntry = realpathSync(fullPath);
        st = statSync(realEntry);
      } catch {
        continue;
      }
      if (!isRealPathInside(realRefsRoot, realEntry)) continue;
      if (st.isDirectory()) {
        walk(realEntry, depth + 1);
      } else if (st.isFile()) {
        const relPath = relative(realRefsRoot, realEntry).replace(/\\/g, '/');
        if (!relPath || relPath.startsWith('..')) continue;
        out.push({ relPath, realPath: realEntry, size: st.size });
      }
    }
  };

  walk(realRefsRoot, 0);
  out.sort((a, b) => asciiCompare(a.relPath, b.relPath));
  return out;
}

interface SkillRootSpec {
  dir: string;
  scope: 'project' | 'user';
  rootLabel: string;
  /** Repository realpath boundary for project roots; null for user roots. */
  boundaryRealRoot: string | null;
}

/** Ordered skill roots: project folders first, then user/global folders (deduplicated by realpath). */
export function skillSearchRoots(options: SkillSearchOptions = {}): SkillRootSpec[] {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const rawProject = options.projectRoot?.trim() ?? '';
  let realProjectRoot: string | null = null;
  if (rawProject && isAbsolute(rawProject) && existsSync(rawProject)) {
    try {
      const st = statSync(rawProject);
      if (st.isDirectory()) realProjectRoot = realpathSync(rawProject);
    } catch {
      realProjectRoot = null;
    }
  }

  const codexHome = env.CODEX_HOME?.trim() && isAbsolute(env.CODEX_HOME.trim()) ? env.CODEX_HOME.trim() : join(home, '.codex');
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() && isAbsolute(env.CLAUDE_CONFIG_DIR.trim()) ? env.CLAUDE_CONFIG_DIR.trim() : join(home, '.claude');
  const geminiHome = env.GEMINI_HOME?.trim() && isAbsolute(env.GEMINI_HOME.trim()) ? env.GEMINI_HOME.trim() : join(home, '.gemini');
  const opencodeHome = env.OPENCODE_CONFIG_DIR?.trim() && isAbsolute(env.OPENCODE_CONFIG_DIR.trim()) ? env.OPENCODE_CONFIG_DIR.trim() : join(home, '.config', 'opencode');

  const candidates: SkillRootSpec[] = [
    ...(realProjectRoot ? [
      { dir: join(realProjectRoot, '.agents', 'skills'), scope: 'project' as const, rootLabel: '.agents/skills', boundaryRealRoot: realProjectRoot },
      { dir: join(realProjectRoot, '.claude', 'skills'), scope: 'project' as const, rootLabel: '.claude/skills', boundaryRealRoot: realProjectRoot },
      { dir: join(realProjectRoot, '.codex', 'skills'), scope: 'project' as const, rootLabel: '.codex/skills', boundaryRealRoot: realProjectRoot },
      { dir: join(realProjectRoot, '.gemini', 'skills'), scope: 'project' as const, rootLabel: '.gemini/skills', boundaryRealRoot: realProjectRoot },
      { dir: join(realProjectRoot, '.opencode', 'skills'), scope: 'project' as const, rootLabel: '.opencode/skills', boundaryRealRoot: realProjectRoot },
    ] : []),
    { dir: join(home, '.agents', 'skills'), scope: 'user', rootLabel: '~/.agents/skills', boundaryRealRoot: null },
    { dir: join(codexHome, 'skills'), scope: 'user', rootLabel: 'Codex', boundaryRealRoot: null },
    { dir: join(claudeHome, 'skills'), scope: 'user', rootLabel: 'Claude', boundaryRealRoot: null },
    { dir: join(geminiHome, 'skills'), scope: 'user', rootLabel: 'Gemini', boundaryRealRoot: null },
    { dir: join(geminiHome, 'config', 'skills'), scope: 'user', rootLabel: 'Gemini', boundaryRealRoot: null },
    { dir: join(opencodeHome, 'skills'), scope: 'user', rootLabel: 'OpenCode', boundaryRealRoot: null },
  ];

  const seen = new Set<string>();
  const out: SkillRootSpec[] = [];
  for (const root of candidates) {
    if (!existsSync(root.dir)) continue;
    let real: string;
    try {
      const st = statSync(root.dir);
      if (!st.isDirectory()) continue;
      real = realpathSync(root.dir);
    } catch {
      continue;
    }
    if (root.boundaryRealRoot && !isRealPathInside(root.boundaryRealRoot, real)) continue;
    const key = pathKey(real);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...root, dir: real });
  }
  return out;
}

/** Validates an explicit local directory (or `SKILL.md` path) and returns its parsed metadata. */
export function inspectSkillDirectory(dirOrFilePath: string): ResolvedSkillDir | null {
  const parsed = parseSkillBinding(dirOrFilePath, { allowPath: true });
  if (!parsed.ok || !parsed.skill || !isAbsolute(parsed.skill)) return null;
  const dirPath = resolve(parsed.skill);
  const found = findDirectSkillFile(dirPath);
  if (!found) return null;
  const meta = parseSkillFrontmatter(readHeadUtf8(found.skillFilePath));
  const name = (meta.name || basename(dirPath)).trim();
  if (!name) return null;
  return {
    name,
    description: meta.description,
    dirPath,
    realDirPath: found.realDirPath,
    skillFilePath: found.skillFilePath,
    scope: 'path',
  };
}

interface ScannedRootSkill {
  name: string;
  description: string;
  dirPath: string;
  realDirPath: string;
  skillFilePath: string;
  scope: 'project' | 'user';
  rootLabel: string;
}

/**
 * Scans a single root directory (up to depth 2) in deterministic sorted order.
 * Project roots enforce repository boundary containment on every folder; user roots allow
 * symlinked skill leaf directories (e.g. `npx skills` links) without recursively crawling
 * non-skill symlink trees outside `root.dir`.
 */
function scanSkillsInRoot(root: SkillRootSpec, maxItems: number): ScannedRootSkill[] {
  const out: ScannedRootSkill[] = [];
  const visitedDirs = new Set<string>();
  const seenNames = new Set<string>();

  const scanDir = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || out.length >= maxItems) return;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (root.boundaryRealRoot && !isRealPathInside(root.boundaryRealRoot, realDir)) return;
    // Never recursively crawl outside `root.dir` for non-skill directories.
    if (depth > 0 && !isRealPathInside(root.dir, realDir)) return;
    const key = pathKey(realDir);
    if (visitedDirs.has(key)) return;
    visitedDirs.add(key);

    let entries;
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => asciiCompare(a.name, b.name));
    for (const entry of entries) {
      if (out.length >= maxItems) break;
      if (entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name)) continue;
      const fullPath = join(realDir, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try { isDir = statSync(fullPath).isDirectory(); } catch { continue; }
      }
      if (!isDir) continue;
      const found = findDirectSkillFile(fullPath, root.boundaryRealRoot);
      if (found) {
        const meta = parseSkillFrontmatter(readHeadUtf8(found.skillFilePath));
        const name = validSkillName(meta.name, entry.name);
        if (name) {
          const nameKey = name.toLowerCase();
          if (!seenNames.has(nameKey)) {
            seenNames.add(nameKey);
            out.push({
              name,
              description: meta.description,
              dirPath: fullPath,
              realDirPath: found.realDirPath,
              skillFilePath: found.skillFilePath,
              scope: root.scope,
              rootLabel: root.rootLabel,
            });
          }
        }
        // Do not descend into a skill folder's children once SKILL.md was found.
        continue;
      }
      scanDir(fullPath, depth + 1);
    }
  };

  scanDir(root.dir, 0);
  return out;
}

/** Lists all skills discoverable across project and user skill directories (first match per name wins). */
export function discoverSkills(options: SkillSearchOptions = {}): DiscoveredSkill[] {
  const roots = skillSearchRoots(options);
  const seenNames = new Set<string>();
  const out: DiscoveredSkill[] = [];

  for (const root of roots) {
    if (out.length >= MAX_DISCOVERED_SKILLS) break;
    const found = scanSkillsInRoot(root, MAX_DISCOVERED_SKILLS - out.length);
    for (const item of found) {
      const nameKey = item.name.toLowerCase();
      if (seenNames.has(nameKey)) continue;
      seenNames.add(nameKey);
      out.push({
        name: item.name,
        description: item.description,
        dirPath: item.dirPath,
        skillFilePath: item.skillFilePath,
        scope: item.scope,
        rootLabel: item.rootLabel,
        referenceCount: collectReferenceFiles(item.realDirPath).length,
      });
      if (out.length >= MAX_DISCOVERED_SKILLS) break;
    }
  }

  return out;
}

/**
 * Resolves a skill name strictly root-by-root in priority order (project roots before user roots),
 * matching `discoverSkills` precedence for both direct folders and frontmatter-named / nested skills.
 * Explicit directory paths are allowed only when `allowPath: true`.
 */
export function resolveSkillDir(
  skillRef: string,
  options: SkillSearchOptions & { allowPath?: boolean } = {},
): ResolvedSkillDir | null {
  const parsed = parseSkillBinding(skillRef, { allowPath: options.allowPath });
  if (!parsed.ok || !parsed.skill) return null;
  const ref = parsed.skill;

  if (options.allowPath && isAbsolute(ref)) {
    return inspectSkillDirectory(ref);
  }
  if (!isSkillName(ref)) return null;

  const wanted = ref.toLowerCase();
  const roots = skillSearchRoots(options);

  for (const root of roots) {
    // Fast direct check within THIS root only, verifying the parsed skill name actually matches `wanted`.
    const directDir = join(root.dir, ref);
    const direct = findDirectSkillFile(directDir, root.boundaryRealRoot);
    if (direct) {
      const meta = parseSkillFrontmatter(readHeadUtf8(direct.skillFilePath));
      const resolvedName = validSkillName(meta.name, ref);
      if (resolvedName && resolvedName.toLowerCase() === wanted) {
        return {
          name: resolvedName,
          description: meta.description,
          dirPath: directDir,
          realDirPath: direct.realDirPath,
          skillFilePath: direct.skillFilePath,
          scope: root.scope,
        };
      }
    }

    // Fallback scan within THIS root before advancing to any lower-priority root.
    const inRoot = scanSkillsInRoot(root, MAX_DISCOVERED_SKILLS);
    const matched = inRoot.find((entry) => entry.name.toLowerCase() === wanted);
    if (matched) {
      return {
        name: matched.name,
        description: matched.description,
        dirPath: matched.dirPath,
        realDirPath: matched.realDirPath,
        skillFilePath: matched.skillFilePath,
        scope: matched.scope,
      };
    }
  }

  return null;
}

export function skillRefsBudget(cliId?: string | null): number {
  return cliId?.trim().toLowerCase() === 'codex' ? SKILL_REFS_MAX_BYTES_CODEX : SKILL_REFS_MAX_BYTES_DEFAULT;
}

/**
 * Loads `SKILL.md` and `references/**` for `skillRef`, stripping frontmatter and capping both
 * sections to explicit UTF-8 byte budgets with bounded synchronous reads. Never throws on missing
 * skills or unreadable references.
 */
export function loadSkillBundle(skillRef: string, options: LoadSkillBundleOptions = {}): SkillBundleResult {
  const parsed = parseSkillBinding(skillRef, { allowPath: options.allowPath });
  if (!parsed.ok || !parsed.skill) {
    return { ok: false, missing: false, warning: parsed.ok ? '未指定 Skill。' : parsed.error };
  }
  const ref = parsed.skill;
  const resolved = resolveSkillDir(ref, options);
  if (!resolved) {
    return { ok: false, missing: true, warning: `未找到 Skill「${ref}」（已搜索项目与全局技能目录），本次未注入 SOP。` };
  }

  const maxBodyBytes = options.maxBodyBytes ?? SKILL_BODY_MAX_BYTES;
  const maxRefsBytes = options.maxRefsBytes ?? skillRefsBudget(options.cliId);

  let rawSkill: string;
  let skillReadTruncated = false;
  try {
    const readLimit = MAX_FRONTMATTER_BYTES + Math.max(0, maxBodyBytes) + SKILL_READ_SLACK_BYTES;
    const raw = readBoundedBuffer(resolved.skillFilePath, readLimit);
    skillReadTruncated = raw.truncated;
    rawSkill = decodeBoundedUtf8(raw.buf, raw.truncated);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, missing: false, warning: `无法读取 Skill「${resolved.name}」的 SKILL.md：${detail}` };
  }

  const parsedSkill = parseSkillFrontmatter(rawSkill);
  const cappedBody = capUtf8Bytes(parsedSkill.body, maxBodyBytes);
  const skillTruncated = skillReadTruncated || cappedBody.truncated;
  const warnings: string[] = [];
  if (skillTruncated) {
    warnings.push(`Skill「${resolved.name}」的 SKILL.md 超过 ${Math.round(maxBodyBytes / 1024)} KiB 上限，已截断。`);
  }

  const sections: string[] = [
    `## Assigned Skill: ${resolved.name}`,
    'Follow this skill methodology and process for your assignment (host security, worktree, permission and Git boundaries above always take precedence):',
    '### SKILL.md',
    skillTruncated ? `${cappedBody.text}\n…[SKILL.md truncated at ${maxBodyBytes} bytes]` : cappedBody.text,
  ];

  const refFiles = collectReferenceFiles(resolved.realDirPath);
  const referencesIncluded: string[] = [];
  const referencesOmitted: string[] = [];
  let usedRefBytes = 0;

  for (const entry of refFiles) {
    if (BINARY_EXTENSIONS.has(extname(entry.realPath).toLowerCase())) {
      referencesOmitted.push(`${entry.relPath} (binary)`);
      continue;
    }
    const remaining = maxRefsBytes - usedRefBytes;
    if (entry.size > remaining) {
      referencesOmitted.push(entry.relPath);
      continue;
    }
    let raw: { buf: Buffer; truncated: boolean };
    try {
      raw = readBoundedBuffer(entry.realPath, remaining);
    } catch {
      referencesOmitted.push(`${entry.relPath} (unreadable)`);
      continue;
    }
    if (raw.truncated) {
      referencesOmitted.push(entry.relPath);
      continue;
    }
    if (hasBinaryNul(raw.buf)) {
      referencesOmitted.push(`${entry.relPath} (binary)`);
      continue;
    }
    const content = raw.buf.toString('utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (usedRefBytes + bytes > maxRefsBytes) {
      referencesOmitted.push(entry.relPath);
      continue;
    }
    usedRefBytes += bytes;
    referencesIncluded.push(entry.relPath);
    sections.push(`### references/${entry.relPath}`, content.trimEnd());
  }

  if (referencesOmitted.length > 0) {
    const budgetKiB = Math.round(maxRefsBytes / 1024);
    warnings.push(`Skill「${resolved.name}」的 references 超过 ${budgetKiB} KiB 预算或含非文本文件，已省略 ${referencesOmitted.length} 个文件（${referencesOmitted.join(', ')}）。`);
    sections.push(
      `### Reference Truncation\nOmitted ${referencesOmitted.length} reference file(s) due to ${budgetKiB} KiB budget or non-text content: ${referencesOmitted.join(', ')}`,
    );
  }

  const promptSection = sections.join('\n\n');
  return {
    ok: true,
    bundle: {
      ref,
      name: resolved.name,
      description: resolved.description,
      dirPath: resolved.dirPath,
      skillFilePath: resolved.skillFilePath,
      scope: resolved.scope,
      promptSection,
      referencesIncluded,
      referencesOmitted,
      skillTruncated,
      totalBytes: Buffer.byteLength(promptSection, 'utf8'),
      warnings,
    },
  };
}

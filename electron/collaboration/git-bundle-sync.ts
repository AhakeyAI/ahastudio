import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { augmentedPath } from '../bin-resolve.js';
import { FULL_GIT_OID, runGitCommand } from '../git/git-exec.js';
import { verifyResultAncestry } from './remote-result-git.js';
import { discoverProject, type StableRepositoryIdentity } from './project-identity.js';
import { sameProjectPath, sameRepositoryIdentity } from './local-project-access.js';

export const P2P_BUNDLE_LIMIT = 32 * 1024 * 1024;
export const HUB_BUNDLE_LIMIT = 16 * 1024 * 1024;
export const HUB_BUNDLE_CHUNK = 256 * 1024;
export const GIT_BUNDLE_FEATURE = 'git-bundle-v1';

export interface BundleSpec {
  projectId: string;
  bindingRevision: number;
  purpose: 'base' | 'result';
  want: string;
  base?: string;
  taskId?: string;
  attemptId?: string;
}

export interface GitBundleManifest extends BundleSpec {
  id: string;
  byteLength: number;
  sha256: string;
  route: 'direct' | 'relay';
}

const gitEnv = {
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '', GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
};

async function git(cwd: string, args: string[], options: { alternate?: string; emptyConfig?: string } = {}): Promise<string> {
  const { alternate, emptyConfig } = options;
  const result = await runGitCommand(['-c', 'core.hooksPath=' + join(tmpdir(), 'aha-disabled-hooks'),
    '-c', 'fetch.fsckObjects=true', ...args], {
    cwd, env: { ...gitEnv, ...(alternate ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate } : {}),
      ...(emptyConfig ? { GIT_CONFIG_GLOBAL: emptyConfig } : {}) },
    timeoutMs: 30_000, maxBytes: 128 * 1024,
  });
  if (result.exitCode !== 0 || result.truncated) throw new Error('Git bundle 校验失败（' + args.slice(0, 2).join(' ') + '）。');
  return result.stdout.trim();
}

export function bundleDigest(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

export function bundleId() { return randomBytes(16).toString('hex'); }

export class BundleLimitError extends Error {
  constructor(message = 'Git bundle 超过当前传输容量。', readonly directExceeded = false) { super(message); }
}

const ref = (id: string) => 'refs/aha/collaboration/bundle/' + id;

export const bundleResultRef = (taskId: string) => 'refs/aha/collaboration/results/' + bundleDigest(Buffer.from(taskId)).slice(0, 32);

export async function hasBundleCommit(cwd: string, oid: string) {
  if (!FULL_GIT_OID.test(oid)) return false;
  return Boolean(await git(cwd, ['cat-file', '-t', oid]).then(type => type === 'commit', () => false));
}

export async function bundleHave(cwd: string | undefined) {
  if (!cwd) return [];
  return (await Promise.all(['refs/aha/collaboration/baseline', 'HEAD'].map(name =>
    git(cwd, ['rev-parse', '--verify', name + '^{commit}']).catch(() => '')))).filter(oid => FULL_GIT_OID.test(oid));
}

export async function createGitBundle(cwd: string, id: string, want: string, have: readonly string[], limit: number, signal?: AbortSignal) {
  if (!/^[a-f0-9]{32}$/.test(id) || !FULL_GIT_OID.test(want)) throw new Error('Git bundle 对象标识无效。');
  const excludes = new Set<string>();
  for (const oid of new Set(have.slice(0, 4))) {
    if (!(await hasBundleCommit(cwd, oid)) || oid === want) continue;
    const ancestor = await git(cwd, ['merge-base', want, oid]).catch(() => '');
    if (FULL_GIT_OID.test(ancestor) && ancestor !== want) excludes.add('^' + ancestor);
  }
  const folder = await mkdtemp(join(tmpdir(), 'aha-bundle-send-'));
  const file = join(folder, 'bundle');
  const name = ref(id);
  let installed = false;
  try {
    signal?.throwIfAborted();
    await git(cwd, ['update-ref', name, want, '']);
    installed = true;
    const child = spawn('git', ['bundle', 'create', '-', ...excludes, name], {
      cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PATH: augmentedPath(), ...gitEnv },
    });
    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('无法生成 Git bundle。')));
    });
    let size = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        done(size > limit ? new BundleLimitError(undefined, limit === P2P_BUNDLE_LIMIT) : null, chunk);
      },
    });
    const timeout = AbortSignal.timeout(45_000);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const written = pipeline(child.stdout, limiter, createWriteStream(file, { flags: 'wx' }), { signal: guard });
    void exited.catch(() => {});
    try {
      await written;
      await exited;
    } catch (error) {
      child.kill();
      await Promise.allSettled([exited, written]);
      throw error;
    }
    if (!size) throw new Error('Git bundle 为空。');
    return await readFile(file);
  } finally {
    await Promise.allSettled([
      installed ? git(cwd, ['update-ref', '-d', name, want]) : Promise.resolve(),
      rm(folder, { recursive: true, force: true, maxRetries: 3 }),
    ]);
  }
}

export async function receiveGitBundle(
  bytes: Uint8Array, manifest: GitBundleManifest, identity: StableRepositoryIdentity,
  destination: string, mounted: boolean, stillAuthorized: () => boolean, validateTarget?: () => Promise<void>,
) {
  const { id, want, purpose, base } = manifest;
  const oidLength = identity.objectFormat === 'sha256' ? 64 : 40;
  if (!/^[a-f0-9]{32}$/.test(id) || !FULL_GIT_OID.test(want) || want.length !== oidLength ||
      purpose === 'result' && (!base || !FULL_GIT_OID.test(base) || base.length !== oidLength) ||
      bytes.byteLength !== manifest.byteLength || bytes.byteLength <= 0 ||
      bytes.byteLength > (manifest.route === 'direct' ? P2P_BUNDLE_LIMIT : HUB_BUNDLE_LIMIT) ||
      bundleDigest(bytes) !== manifest.sha256) throw new Error('Git bundle 长度或 SHA-256 不匹配。');
  if (purpose === 'result' && !mounted) throw new Error('成果目标仓库不可用。');
  const parent = dirname(destination);
  if (!mounted) await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!mounted && !sameProjectPath(await realpath(parent), parent)) throw new Error('托管仓库目录已改变。');
  const folder = await mkdtemp(join(mounted ? tmpdir() : parent, '.aha-bundle-import-'));
  try {
    const staged = join(folder, 'repo');
    const file = join(folder, 'bundle');
    const emptyConfig = join(folder, 'gitconfig');
    await mkdir(staged);
    await writeFile(emptyConfig, '', { flag: 'wx', mode: 0o600 });
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    await git(staged, ['init', '--template=', '--object-format=' + identity.objectFormat], { emptyConfig });
    const alternate = mounted ? await git(destination, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']) : undefined;
    const isolated = { alternate, emptyConfig };
    await git(staged, ['bundle', 'verify', file], isolated);
    const listed = await git(staged, ['bundle', 'list-heads', file, ref(id)], isolated);
    if (listed !== want + ' ' + ref(id)) throw new Error('Git bundle 引用与声明对象不符。');
    const incoming = 'refs/aha/collaboration/incoming';
    const fetch = ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', file, ref(id) + ':' + incoming];
    await git(staged, fetch, isolated);
    const roots = await git(staged, ['rev-list', '--max-parents=0', want], isolated);
    if (roots !== identity.initialCommit) throw new Error('Git bundle 与授权项目血缘不符。');
    if (base) await verifyResultAncestry(staged, base, want, alternate);
    if (validateTarget) await validateTarget();
    if (!stillAuthorized()) throw new Error('Git bundle 项目授权已变更。');
    const tracking = purpose === 'base' ? 'refs/aha/collaboration/baseline' : bundleResultRef(manifest.taskId!);
    if (mounted) {
      await git(destination, [...fetch.slice(0,-1), '+' + ref(id) + ':' + tracking]);
      if (purpose === 'result' && !stillAuthorized()) {
        await git(destination, ['update-ref', '-d', tracking, want]).catch(() => {});
        throw new Error('Git bundle 项目授权已变更。');
      }
    } else {
      const local = await lstat(destination).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (local) throw new Error('托管仓库目标已存在，请核对本机授权。');
      await git(staged, ['update-ref', 'refs/heads/main', want], isolated);
      await git(staged, ['symbolic-ref', 'HEAD', 'refs/heads/main'], isolated);
      await git(staged, ['-c', 'core.autocrlf=false', 'reset', '--hard', want], isolated);
      await git(staged, ['update-ref', tracking, want], isolated);
      await git(staged, ['update-ref', '-d', incoming, want], isolated);
      const evidence = await discoverProject(staged);
      if (evidence.status !== 'resolved' || !sameRepositoryIdentity(evidence.repositoryIdentity, identity)) {
        throw new Error('Git bundle 与本机托管仓身份不符。');
      }
      if (!sameProjectPath(await realpath(parent), parent)) throw new Error('托管仓库目录已改变。');
      if (!stillAuthorized()) throw new Error('Git bundle 项目授权已变更。');
      await rename(staged,destination);
    }
  } finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
}

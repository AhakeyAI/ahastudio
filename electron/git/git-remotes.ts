// Adapted from stablyai/orca (9632b2a32d1), src/main/git/remotes/remote.ts
// and src/shared/git/remotes/git-push-target-resolution.ts — MIT. See THIRD_PARTY_NOTICES.md.
import { createHash } from 'node:crypto';
import { FULL_GIT_OID, runGitCommand, validateGitRefName } from './git-exec.js';
import { gitIdentity, gitWrite, inspectGitRepo, type GitInspectResult } from './git-service.js';
import { gitError, safeGitError } from './git-lock.js';

// Process-local only: no automatic retry after losing the transport.
const uncertainPush = new Map<string, string>();

type Operation = 'fetch' | 'pull' | 'push' | 'publishBranch';
type Selection = { cwd: string; identity: string; remote?: string };
type Request = Selection & { action: Operation; stamp: string };

async function read(cwd: string, args: string[], allowEmpty = false) {
  const result = await runGitCommand(args, { cwd, readOnly: true });
  if (allowEmpty && result.exitCode === 1 && !result.stderr) return '';
  if (result.exitCode || result.exitCode === null || result.truncated) throw new Error(result.stderr || '无法解析远程配置');
  return result.stdout.trim();
}

async function resolveTargets(repo: GitInspectResult, explicit?: string) {
  const cwd = repo.rootPath!;
  const branch = repo.branch;
  const [names, settings] = await Promise.all([
    read(cwd, ['remote']),
    read(cwd, ['config', '--null', '--get-regexp', '^(branch\\..*\\.(pushremote|remote|merge)|remote\\..*\\.(push|mirror|fetch)|remote\\.pushdefault|push\\.default)$'], true),
  ]);
  const remotes = names.split(/\r?\n/).filter(name => validateGitRefName(name));
  const config = new Map<string, string[]>();
  for (const row of settings.split('\0').filter(Boolean)) {
    const split = row.indexOf('\n');
    const key = row.slice(0, split);
    config.set(key, [...(config.get(key) ?? []), row.slice(split + 1)]);
  }
  const get = (key: string) => config.get(key)?.at(-1);
  const tracking = get('branch.' + branch + '.remote');
  const merge = get('branch.' + branch + '.merge');
  const fallback = remotes.length === 1 ? remotes[0] : undefined;
  const push = explicit ?? get('branch.' + branch + '.pushremote') ?? get('remote.pushdefault') ?? tracking ?? fallback;
  const fetch = explicit ?? tracking ?? fallback;
  if (explicit && !remotes.includes(explicit)) throw new Error('指定远程不存在');
  const urls = async (name: string | undefined, pushing: boolean) => {
    if (!name || !remotes.includes(name)) return '';
    const url = await read(cwd, ['remote', 'get-url', ...(pushing ? ['--push'] : []), '--all', name]);
    if (!url || /[\r\n]/.test(url)) throw new Error('远程包含多个地址，请在终端核对');
    return url;
  };
  const [fetchUrl, pushUrl] = await Promise.all([urls(fetch, false), urls(push, true)]);
  const pushReadUrl = fetch === push ? fetchUrl : await urls(push, false);
  const fetchRules = config.get('remote.' + fetch + '.fetch') ?? [];
  const fetchIssue = fetchRules.some(rule => !rule.split(':')[1]?.startsWith('refs/remotes/' + fetch + '/'))
    ? '存在自定义获取规则，请在终端核对' : '';
  const upstream = merge?.startsWith('refs/heads/') ? validateGitRefName(merge.slice(11)) : null;
  const mode = get('push.default') ?? 'simple';
  const ambiguous = !!(merge && !upstream) || config.has('remote.' + push + '.push') || config.has('remote.' + push + '.mirror')
    || !['current', 'simple', 'upstream', 'tracking'].includes(mode)
    || (config.get('branch.' + branch + '.merge')?.length ?? 0) > 1;
  const target = push === tracking && upstream && mode !== 'current' ? upstream : branch;
  const pushIssue = !pushUrl ? '请选择推送远程' : ambiguous ? '存在自定义推送规则，请在终端核对'
    : !target || !validateGitRefName(target) ? '当前没有有效分支'
    : mode === 'simple' && target !== branch ? '上游分支不同名，请在终端核对'
    : ['tracking', 'upstream'].includes(mode) && tracking && tracking !== push ? '推送目标与上游不匹配' : '';
  const stamp = createHash('sha256').update(JSON.stringify([gitIdentity(repo), settings, push, fetch, pushUrl, fetchUrl, pushReadUrl])).digest('hex');
  return {
    remotes, push, fetch, target, upstream, tracking, pushIssue, stamp, fetchIssue,
    sameEndpoint: pushReadUrl === pushUrl,
    pushUrl: safeGitError(pushUrl), fetchUrl: safeGitError(fetchUrl),
  };
}

/**
 * How `remote.<name>.fetch` maps `refs/heads/<branch>`: 'covered' when a rule stores it at
 * `refs/remotes/<name>/<branch>`, 'missing' when no rule matches, 'custom' when a negative rule or
 * a rule storing outside `refs/remotes/<name>/` makes the outcome unclear.
 */
export function trackingCoverage(rules: string[], name: string, branch: string): 'covered' | 'missing' | 'custom' {
  const source = 'refs/heads/' + branch;
  const wanted = 'refs/remotes/' + name + '/' + branch;
  let covered = false;
  for (const raw of rules) {
    if (raw.startsWith('^')) return 'custom';
    const [src = '', dst = ''] = raw.replace(/^\+/, '').split(':');
    if (!dst.startsWith('refs/remotes/' + name + '/')) return 'custom';
    const star = src.indexOf('*');
    let mapped: string | null = null;
    if (star < 0) mapped = src === source ? dst : null;
    else {
      const head = src.slice(0, star);
      const tail = src.slice(star + 1);
      if (source.length >= head.length + tail.length && source.startsWith(head) && source.endsWith(tail)) {
        mapped = dst.replace('*', source.slice(head.length, source.length - tail.length));
      }
    }
    if (mapped === null) continue;
    if (mapped !== wanted) return 'custom';
    covered = true;
  }
  return covered ? 'covered' : 'missing';
}

export async function remoteTargets(input: Selection) {
  try {
    const repo = await inspectGitRepo(input.cwd);
    if (!repo.ok || !repo.rootPath || gitIdentity(repo) !== input.identity) return gitError('仓库或分支已变化，请刷新');
    return { ok: true as const, ...await resolveTargets(repo, input.remote) };
  } catch (error) { return gitError(error); }
}

export function syncRemote(input: Request, signal?: AbortSignal) {
  return gitWrite(input, true, async repo => {
    const cwd = repo.rootPath;
    const target = await resolveTargets(repo, input.remote);
    if (target.stamp !== input.stamp) return gitError('远程配置已变化，请刷新后重新选择');
    const { push, fetch, upstream, tracking, pushIssue } = target;
    const run = (args: string[]) => runGitCommand(args, { cwd, signal });
    const check = async () => {
      const now = await inspectGitRepo(cwd);
      return now.ok && gitIdentity(now) === input.identity && (await resolveTargets(now, input.remote)).stamp === input.stamp;
    };
    if (input.action === 'fetch' || input.action === 'pull') {
      if (target.fetchIssue) return gitError(target.fetchIssue);
      if (!fetch || !target.fetchUrl) return gitError('请选择获取远程');
      if (input.action === 'pull' && (!repo.branch || !upstream || fetch !== tracking)) return gitError('请先设置对应的上游分支');
      const result = await run(['fetch', '--prune', '--no-prune-tags', '--no-recurse-submodules', '--', fetch]);
      if (result.exitCode !== 0) return gitError(result.stderr || '获取失败');
      if (!await check()) return gitError('获取后分支或远程变化，已停止');
      if (input.action === 'pull') {
        // Resolve the configured tracking ref after fetch. Never merge a stale FETCH_HEAD.
        const tip = await read(cwd, ['rev-parse', '--verify', '@{upstream}^{commit}']);
        if (!FULL_GIT_OID.test(tip) || !await check()) return gitError('上游状态已变化');
        const ff = await run(['merge', '--ff-only', '--no-autostash', '--no-squash', tip]);
        if (ff.exitCode !== 0) return gitError(ff.stderr || '无法快进');
        const now = await inspectGitRepo(cwd);
        if (!now.ok || now.branch !== repo.branch || (now.head !== tip && now.head !== repo.head)) return gitError('拉取结果未知，请刷新核对');
      }
      return { ok: true as const };
    }
    if (!['push', 'publishBranch'].includes(input.action)) return gitError('未知 Git 操作');
    if (pushIssue || !repo.branch || !repo.head || !push || !target.target) return gitError(pushIssue || '需要有效的本地提交');
    const publish = input.action === 'publishBranch';
    const ref = 'refs/heads/' + target.target;
    const key = JSON.stringify([repo.commonDir, push, ref]);
    const verify = async () => {
      if (!target.sameEndpoint || signal?.aborted || !await check()) return null;
      const actual = await runGitCommand(['ls-remote', '--refs', '--', push, ref], {
        cwd, readOnly: true, timeoutMs: 15000, signal,
      }).catch(() => null);
      if (!actual || actual.exitCode !== 0 || actual.truncated) return null;
      const line = actual.stdout.trim();
      if (!line) return '';
      const [oid, name] = line.split('\t');
      return name === ref && FULL_GIT_OID.test(oid) ? oid : null;
    };
    const previous = uncertainPush.get(key);
    if (previous) {
      const actual = await verify();
      if (actual === null) return gitError('推送结果未知，远程暂时无法核对，已阻止重复推送');
      uncertainPush.delete(key);
      return gitError(actual === previous ? '已确认远程包含上次提交，请获取最新状态' : '已核对远程，提交与上次推送不同，请刷新后重新决定');
    }
    if (!await check()) return gitError('分支或推送目标已变化');
    // Pin the exact commit. A raw OID has no local branch for -u, so set tracking separately.
    let failure = '';
    try {
      const sent = await run(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--', push, repo.head + ':' + ref]);
      if (sent.exitCode !== 0) failure = (sent.stderr + '\n' + sent.stdout).trim() || '推送失败';
    } catch (error) { failure = safeGitError(error); }
    if (failure) {
      const kind = gitError(failure);
      if (kind.code === 'diverged' || kind.code === 'auth_failed' || kind.code === 'hook_failed') return kind;
      uncertainPush.set(key, repo.head);
      const actual = await verify();
      if (actual === null) return gitError('推送结果未知，请先获取并核对远程提交，勿直接重试');
      uncertainPush.delete(key);
      if (actual !== repo.head) return kind;
      // A matching remote tip alone cannot prove that the attempted push completed.
      return gitError('远程已包含该提交，但推送未正常返回，请刷新核对，勿重复推送');
    }
    if (!await check()) return gitError('推送后本地或远程配置变化，请核对远程提交');
    if (publish) {
      const trackingRef = 'refs/remotes/' + push + '/' + target.target;
      const rules = (await read(cwd, ['config', '--get-all', 'remote.' + push + '.fetch'], true)).split(/\r?\n/).filter(Boolean);
      const coverage = trackingCoverage(rules, push, target.target);
      if (coverage === 'custom') return gitError('已推送，但存在自定义获取规则，请在终端设置上游');
      // A single-branch clone only fetches its own branch, so @{u} could never resolve without a rule
      // for the new branch (what `git remote set-branches --add` writes).
      if (coverage === 'missing') {
        const added = await run(['config', '--add', 'remote.' + push + '.fetch', '+' + ref + ':' + trackingRef]);
        if (added.exitCode !== 0) return gitError('已推送，获取规则添加失败：' + added.stderr);
      }
      const local = await runGitCommand(['rev-parse', '--verify', '--quiet', trackingRef + '^{commit}'], { cwd, readOnly: true, signal })
        .catch(() => null);
      // Push only updates the tracking ref when a fetch rule mapped it at push time.
      if (local?.exitCode !== 0 || local.stdout.trim() !== repo.head) {
        if (!target.sameEndpoint) return gitError('已推送，但推送与获取地址不同，请在终端获取后设置上游');
        const fetched = await run(['fetch', '--no-tags', '--no-recurse-submodules', '--', push, '+' + ref + ':' + trackingRef]);
        if (fetched.exitCode !== 0) return gitError('已推送，获取远程分支失败：' + fetched.stderr);
      }
      const set = await run(['branch', '--set-upstream-to=' + trackingRef, '--', repo.branch]);
      if (set.exitCode !== 0) return gitError('已推送，上游设置失败：' + set.stderr);
    }
    return { ok: true as const };
  });
}

import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { runGitCommand } from '../git/git-exec.js';
import { lstat, open, realpath, readdir } from 'node:fs/promises';
import { join, dirname, relative, sep } from 'node:path';

const blockedDirs = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
]);
const blockedFiles = new Set(['.DS_Store', 'Thumbs.db']);
const secret = /(?:^\.env(?:\..+)?$|\.(?:pem|key|p12|pfx)$|^id_rsa|secret|credential)/i;

type Match = (path: string, dir: boolean) => boolean;

// Match components using a set of possible positions. Wildcards never backtrack exponentially.
function component(pattern: string, fold: boolean, byteMode: boolean) {
  // Git wildmatch folds ASCII input before evaluating a bracket expression.
  // Class literals stay literal, but ranges also test the uppercase counterpart.
  // In particular, [!A] excludes "a" even with core.ignorecase=true.
  const lower = (v: string) => (fold ? v.replace(/[A-Z]/g, (c) => c.toLowerCase()) : v);
  // A Git wildcard consumes one byte, including in a multibyte UTF-8 filename.
  const bytes = (v: string) => (byteMode ? Buffer.from(v, 'utf8').toString('latin1') : v);
  const chars = [...bytes(pattern)];
  const tokens: (RegExp | '*')[] = [];
  const literal = (c: string) => '\\u{' + c.codePointAt(0)!.toString(16) + '}';
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '*') {
      tokens.push('*');
      continue;
    }
    let part: string;
    if (c === '[') {
      let cls = '';
      if (['!', '^'].includes(chars[i + 1])) {
        cls = '^';
        i++;
      }
      if (chars[i + 1] === ']') {
        cls += literal(']');
        i++;
      }
      while (++i < chars.length && chars[i] !== ']') {
        const x = chars[i];
        if (x === '[' && [':', '=', '.'].includes(chars[i + 1])) throw Error('unsupported character class');
        const first = x === '\\' ? chars[++i] : x;
        cls += literal(first);
        if (chars[i + 1] === '-' && chars[i + 2] !== ']') {
          i += 2;
          const last = chars[i] === '\\' ? chars[++i] : chars[i];
          cls += '-' + literal(last);
          if (fold) {
            const lo = Math.max(65, first.codePointAt(0)!);
            const hi = Math.min(90, last.codePointAt(0)!);
            if (lo <= hi)
              cls += literal(String.fromCharCode(lo + 32)) + '-' + literal(String.fromCharCode(hi + 32));
          }
        }
      }
      if (i >= chars.length) throw Error('unterminated class');
      part = '[' + cls + ']';
    } else part = c === '?' ? '[\\s\\S]' : literal(lower(c === '\\' ? chars[++i] : c));
    tokens.push(new RegExp(part, 'u'));
  }
  return (value: string) => {
    const text = [...lower(bytes(value))];
    let positions = new Set([0]);
    for (const token of tokens) {
      if (!positions.size) return false;
      if (token === '*') {
        for (let n = Math.min(...positions); n <= text.length; n++) positions.add(n);
      } else
        positions = new Set(
          [...positions].filter((n) => n < text.length && token.test(text[n])).map((n) => n + 1),
        );
    }
    return positions.has(text.length);
  };
}

function glob(raw: string, fold: boolean, byteMode = true): Match {
  const line = raw.replace(/(?<!\\) +$/, '');
  const directory = line.endsWith('/');
  const pattern = line.replace(/\/$/, '');
  const anchored = pattern.includes('/');
  const parts = pattern.replace(/^\//, '').split('/');
  if (parts.some((p) => !p) || line.includes('\0') || line.length > 4096) throw Error('unsupported pattern');
  const matchers = parts.map((p, i) =>
    p === '**' && i < parts.length - 1 ? null : component(p, fold, byteMode),
  );
  return (path, dir) => {
    const names = path.split('/');
    const end = names.length - (directory && !dir ? 1 : 0);
    if (!anchored) return names.slice(0, end).some(matchers[0]!);
    let positions = new Set([0]);
    for (const matcher of matchers) {
      if (!positions.size) return false;
      if (!matcher) {
        for (let n = Math.min(...positions); n < end; n++) positions.add(n);
      } else
        positions = new Set([...positions].filter((n) => n < end && matcher(names[n])).map((n) => n + 1));
    }
    return !!positions.size;
  };
}

const names = ['.gitignore', '.ahaignore'];
async function optional(path: string) {
  return lstat(path).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
}
async function readRule(dir: string, name: string) {
  const canonical = join(dir, name);
  const st = await lstat(canonical, { bigint: true }).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!st) return null;
  if (!st.isFile() || st.size > 1048576n || !st.ino) throw Error('snapshot_ignore_unreadable');
  // Resolve aliases using actual directory spelling and file identity, independently of Git case mode.
  const candidates = (await readdir(dir)).filter((entry) => entry.toLowerCase() === name);
  const matches: string[] = [];
  for (const entry of candidates) {
    const info = await lstat(join(dir, entry), { bigint: true });
    if (info.ino === st.ino && info.dev === st.dev && info.isFile()) matches.push(entry);
  }
  if (matches.length !== 1) throw Error('snapshot_ignore_unreadable');
  const actual = matches[0];
  const file = await open(join(dir, actual), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.ino !== st.ino || info.dev !== st.dev || info.size !== st.size)
      throw Error('snapshot_ignore_unreadable');
    const bytes = await file.readFile();
    if (BigInt(bytes.length) !== st.size) throw Error('snapshot_ignore_unreadable');
    return { actual, bytes, identity: st.dev + ':' + st.ino };
  } finally {
    await file.close();
  }
}
async function scope(root: string) {
  const ancestors: string[] = [];
  let top = root;
  for (;;) {
    const marker = await optional(join(top, '.git'));
    if (marker) {
      if (!marker.isFile() && !marker.isDirectory()) throw Error('snapshot_ignore_git');
      const opts = { cwd: root, readOnly: true };
      const result = await runGitCommand(['rev-parse', '--show-toplevel'], opts);
      if (result.exitCode !== 0 || result.truncated || (await realpath(result.stdout.trimEnd())) !== top)
        throw Error('snapshot_ignore_git');
      const config = await runGitCommand(['config', '--bool', '--get', 'core.ignorecase'], opts);
      const value = config.stdout.trim();
      const modes =
        config.exitCode === 0 && !config.truncated && ['true', 'false'].includes(value)
          ? [value === 'true']
          : [false, true];
      return { ancestors: ancestors.reverse(), modes };
    }
    if (dirname(top) === top) return { ancestors: [], modes: [false, true] };
    top = dirname(top);
    ancestors.push(top);
  }
}
export async function workspaceIgnore(root: string, historical?: (path: string) => Promise<Buffer | null>) {
  root = await realpath(root);
  const { ancestors, modes } = await scope(root);
  const proof = createHash('sha256').update(JSON.stringify(modes));
  const ruleBytes = new Map<string, Buffer | null>();
  const rulePaths = new Map<string, string>();
  const checks: Array<() => Promise<void>> = [];
  const cache = new Map<string, Match[]>();
  async function rules(dir: string, ancestor?: string) {
    const previous = cache.get(dir);
    if (previous && !ancestor) return previous;
    const patterns: Match[] = [];
    for (const name of names) {
      const rel = dir ? dir + '/' + name : name;
      try {
        const parent = ancestor ?? join(root, dir);
        const binding = ancestor || !historical ? await readRule(parent, name) : null;
        const bytes = historical && !ancestor ? await historical(rel) : (binding?.bytes ?? null);
        if (ancestor) {
          proof.update(
            JSON.stringify([
              relative(ancestor, root).split(sep),
              name,
              binding?.actual ?? null,
              bytes ? createHash('sha256').update(bytes).digest('hex') : null,
            ]),
          );
        } else if (binding) {
          const actual = dir ? dir + '/' + binding.actual : binding.actual;
          rulePaths.set(rel, actual);
          ruleBytes.set(actual, binding.bytes);
        }
        if (!historical)
          checks.push(async () => {
            const current = await readRule(parent, name);
            if (
              current?.actual !== binding?.actual ||
              current?.identity !== binding?.identity ||
              (binding && !current?.bytes.equals(binding.bytes))
            )
              throw Error('snapshot_ignore_changed');
          });
        if (!bytes) continue;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.replace(/^\uFEFF/, '');
          if (line.trim() && !line.startsWith('#') && !line.startsWith('!') && line !== '/')
            for (const fold of modes) {
              const byteMatch = glob(line, fold);
              const previous =
                name === '.ahaignore' || line.includes('?') || line.includes('[')
                  ? glob(line, fold, false)
                  : null;
              patterns.push(
                (rel, dir) =>
                  byteMatch(rel, dir) ||
                  (rel !== rel.normalize('NFC') && byteMatch(rel.normalize('NFC'), dir)) ||
                  !!previous?.(rel, dir),
              );
            }
        }
      } catch {
        throw Error('snapshot_ignore_unreadable');
      }
    }
    if (!ancestor) cache.set(dir, patterns);
    return patterns;
  }
  const inherited: Match[] = [];
  for (const ancestor of ancestors) {
    const prefix = relative(ancestor, root).split(sep).join('/') + '/';
    for (const match of await rules('', ancestor)) inherited.push((rel, dir) => match(prefix + rel, dir));
  }
  await rules('');
  const match = async (rel: string, isDirectory: boolean) => {
    if (inherited.some((test) => test(rel, isDirectory))) return true;
    const parts = rel.split('/');
    if (parts.some((part) => blockedDirs.has(part))) return true;
    const name = parts.at(-1) ?? '';
    if (
      !isDirectory &&
      (name.startsWith('~$') || blockedFiles.has(name) || (name !== '.env.example' && secret.test(name)))
    )
      return true;
    for (let i = 0; i < parts.length; i++) {
      const patterns = await rules(parts.slice(0, i).join('/'));
      if (patterns.some((pattern) => pattern(parts.slice(i).join('/'), isDirectory))) return true;
    }
    return false;
  };

  const ruleProof = proof.digest('hex');
  async function verify() {
    for (const check of checks) await check();
    if ((await workspaceIgnore(root)).ruleProof !== ruleProof) throw Error('snapshot_ignore_changed');
  }
  return Object.assign(match, { ruleProof, ruleBytes, rulePaths, verify });
}

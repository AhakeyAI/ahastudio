import { existsSync, openSync, readSync, closeSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, normalize, relative } from 'node:path';
import type { CodexSkillOption } from '../../orchestration/codex-catalog.js';

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const MAX_SCAN_FILES = 300;
const MAX_SCAN_DEPTH = 4;
const MAX_FRONTMATTER_BYTES = 8 * 1024;

/**
 * Pure terminal-UI or host-managed slash commands that either conflict with AhaStudio's own
 * built-in composer commands or cannot run inside a headless session.
 */
const EXCLUDED_CLAUDE_COMMANDS: ReadonlySet<string> = new Set([
  'clear', 'compact', 'model', 'rename', 'history', 'memory', 'brain', 'swarm', 'teamwork', 'widget',
  'exit', 'quit', 'login', 'logout', 'resume', 'theme', 'vim', 'terminal-setup', 'ide',
  'statusline', 'install-github-app', 'upgrade', 'help', 'bug', 'feedback', 'doctor', 'config',
  'permissions', 'allowed-tools', 'mcp', 'hooks', 'agents', 'init', 'status', 'cost',
]);

const samePath = (a: string, b: string) => {
  const clean = (value: string) => normalize(value).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? clean(a).toLowerCase() === clean(b).toLowerCase() : clean(a) === clean(b);
};

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const override = env.CLAUDE_CONFIG_DIR?.trim();
  return override && isAbsolute(override) ? override : join(home, '.claude');
}

function readHeadUtf8(filePath: string, maxBytes = MAX_FRONTMATTER_BYTES): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytes).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore close errors */ }
    }
  }
}

/** Extracts `name` and `description` from YAML frontmatter, falling back to the first prose line. */
export function parseMarkdownSkillMeta(content: string): { name: string | null; description: string } {
  const text = content.replace(/^\uFEFF/u, '');
  let name: string | null = null;
  let description = '';
  let body = text;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (fmMatch) {
    const block = fmMatch[1] ?? '';
    body = text.slice(fmMatch[0].length);
    const lines = block.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let rawVal = kv[2]!.trim();
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        const folded: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+/u.test(lines[i + 1]!)) {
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
    for (const rawLine of body.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
      description = line.slice(0, 200);
      break;
    }
  }
  return { name, description };
}

function walkFiles(
  root: string,
  match: (name: string, fullPath: string) => boolean,
  budget: { remaining: number },
  depth = 0,
  results: string[] = [],
  visitedDirs: Set<string> = new Set(),
): string[] {
  if (depth > MAX_SCAN_DEPTH || budget.remaining <= 0 || !existsSync(root)) return results;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return results;
  }
  const dirKey = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  if (visitedDirs.has(dirKey)) return results;
  visitedDirs.add(dirKey);

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const fullPath = join(root, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(fullPath);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      walkFiles(fullPath, match, budget, depth + 1, results, visitedDirs);
    } else if (isFile && match(entry.name, fullPath)) {
      budget.remaining--;
      results.push(fullPath);
    }
  }
  return results;
}

function scanSkillDir(dir: string, scope: string, budget: { remaining: number }): CodexSkillOption[] {
  const files = walkFiles(dir, (name) => name.toLowerCase() === 'skill.md', budget);
  const out: CodexSkillOption[] = [];
  for (const filePath of files) {
    const folder = basename(join(filePath, '..'));
    const meta = parseMarkdownSkillMeta(readHeadUtf8(filePath));
    const name = (meta.name || folder).trim();
    if (!name) continue;
    out.push({
      name,
      description: meta.description,
      path: filePath,
      scope,
      enabled: true,
      pluginId: null,
    });
  }
  return out;
}

function scanCommandDir(dir: string, scope: string, budget: { remaining: number }): CodexSkillOption[] {
  const files = walkFiles(dir, (name) => extname(name).toLowerCase() === '.md', budget);
  const out: CodexSkillOption[] = [];
  for (const filePath of files) {
    const rel = relative(dir, filePath).replace(/\\/gu, '/');
    const withoutExt = rel.replace(/\.md$/iu, '');
    const segments = withoutExt.split('/').filter(Boolean);
    if (segments.length === 0) continue;
    const derivedName = segments.join(':');
    const meta = parseMarkdownSkillMeta(readHeadUtf8(filePath));
    const name = (meta.name || derivedName).trim();
    if (!name) continue;
    out.push({
      name,
      description: meta.description,
      path: filePath,
      scope,
      enabled: true,
      pluginId: null,
    });
  }
  return out;
}

export interface ClaudeSkillScanOptions {
  configDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function claudeSkillRoots(
  cwd: string,
  options: ClaudeSkillScanOptions = {},
): { dir: string; kind: 'skill' | 'command'; scope: 'project' | 'user' }[] {
  const configDir = options.configDir ?? claudeConfigDir(options.env ?? process.env, options.homeDir);
  // Project entries come first so they win over user entries with the same name.
  return [
    { dir: join(cwd, '.claude', 'skills'), kind: 'skill', scope: 'project' },
    { dir: join(cwd, '.claude', 'commands'), kind: 'command', scope: 'project' },
    { dir: join(configDir, 'skills'), kind: 'skill', scope: 'user' },
    { dir: join(configDir, 'commands'), kind: 'command', scope: 'user' },
  ];
}

function dirStatSignature(dir: string): string {
  try {
    const st = statSync(dir, { bigint: true });
    if (!st.isDirectory()) return 'notdir';
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * Computes a lightweight signature over Claude's fixed top-level skill/command directories
 * (4 `statSync` calls, zero recursive traversal) so long-lived sessions can detect newly
 * added or removed local skill directories / command files without paying a steady-state scan cost.
 */
export function claudeSkillDirsSignature(
  cwd: string,
  options: ClaudeSkillScanOptions = {},
): string {
  return claudeSkillRoots(cwd, options).map(({ dir }) => dirStatSignature(dir)).join('|');
}

/**
 * Discovers Claude Code skills and custom slash commands from project and user folders
 * without launching a Claude process (used while a session is suspended or as path lookup).
 */
export function scanClaudeDiskSkills(
  cwd: string,
  options: ClaudeSkillScanOptions = {},
): CodexSkillOption[] {
  const budget = { remaining: MAX_SCAN_FILES };
  const collected: CodexSkillOption[] = [];
  for (const root of claudeSkillRoots(cwd, options)) {
    collected.push(...(root.kind === 'skill' ? scanSkillDir(root.dir, root.scope, budget) : scanCommandDir(root.dir, root.scope, budget)));
  }
  const seen = new Set<string>();
  const deduped: CodexSkillOption[] = [];
  for (const item of collected) {
    const key = item.name.toLowerCase();
    if (seen.has(key) || EXCLUDED_CLAUDE_COMMANDS.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function mapClaudeCommandScope(source: string, builtin: boolean): string {
  const normalized = source.toLowerCase();
  if (normalized === 'project' || normalized === 'local' || normalized === 'repo') return 'project';
  if (normalized === 'user' || normalized === 'personal') return 'user';
  if (normalized === 'plugin' || normalized.startsWith('plugin:')) return 'app';
  if (builtin || normalized === 'workflow' || normalized === 'builtin' || normalized === 'system') return 'system';
  return 'other';
}

function cleanClaudeDescription(raw: Obj): string {
  const menu = asText(raw.menuDescription);
  if (menu) return menu;
  let desc = asText(raw.description);
  const ending = asText(raw.descriptionEnding);
  if (ending && desc.endsWith(ending)) {
    desc = desc.slice(0, -ending.length).trim();
  }
  return desc;
}

/**
 * Normalizes Claude Code's `initialize.commands` array into AhaStudio skill options, enriching
 * matches with real disk paths when available and merging any additional disk-only skills.
 */
export function parseClaudeCommands(
  rawCommands: unknown,
  diskSkills: readonly CodexSkillOption[] = [],
): CodexSkillOption[] {
  const diskByName = new Map<string, CodexSkillOption>();
  for (const skill of diskSkills) {
    const key = skill.name.toLowerCase();
    if (!diskByName.has(key)) diskByName.set(key, skill);
  }

  const seen = new Set<string>();
  const result: CodexSkillOption[] = [];
  for (const entry of asArray(rawCommands).map(asObject)) {
    const name = asText(entry.name).replace(/^\/+/u, '');
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key) || EXCLUDED_CLAUDE_COMMANDS.has(key)) continue;
    seen.add(key);

    const disk = diskByName.get(key);
    const source = asText(entry.source);
    const builtin = entry.builtin === true;
    const scope = disk?.scope ?? mapClaudeCommandScope(source, builtin);
    const pluginId = source.toLowerCase().startsWith('plugin:')
      ? source.slice('plugin:'.length).trim() || 'claude-plugin'
      : source.toLowerCase() === 'plugin'
        ? 'claude-plugin'
        : null;
    result.push({
      name,
      description: cleanClaudeDescription(entry) || disk?.description || '',
      path: disk?.path ?? `claude-command:${name}`,
      scope,
      enabled: true,
      pluginId,
    });
  }

  for (const disk of diskSkills) {
    const key = disk.name.toLowerCase();
    if (seen.has(key) || EXCLUDED_CLAUDE_COMMANDS.has(key)) continue;
    seen.add(key);
    result.push(disk);
  }
  return result;
}

/** Finds a Claude skill/command by path (when absolute) or by name. */
export function findClaudeSkill(
  skills: readonly CodexSkillOption[],
  target: { name?: string; path?: string },
): CodexSkillOption | null {
  if (target.path && isAbsolute(target.path)) {
    const byPath = skills.find((skill) => isAbsolute(skill.path) && samePath(skill.path, target.path!));
    if (byPath) return byPath;
  }
  const wanted = target.name?.trim().toLowerCase();
  if (wanted) {
    const byName = skills.find((skill) => skill.name.trim().toLowerCase() === wanted);
    if (byName) return byName;
  }
  if (target.path) {
    return skills.find((skill) => skill.path === target.path) ?? null;
  }
  return null;
}

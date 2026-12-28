import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, normalize, relative } from 'node:path';
import type { CodexSkillOption } from '../../orchestration/codex-catalog.js';
import { parseMarkdownSkillMeta } from '../claude/claude-skills.js';

export type AcpSkillDriver = 'antigravity' | 'opencode';

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const MAX_SCAN_FILES = 300;
const MAX_SCAN_DEPTH = 4;
const MAX_FRONTMATTER_BYTES = 8 * 1024;

/** Host-managed or terminal-only slash commands excluded from the ACP skill picker. */
const EXCLUDED_ACP_COMMANDS: ReadonlySet<string> = new Set([
  'clear', 'compact', 'model', 'rename', 'history', 'memory', 'brain', 'swarm', 'teamwork', 'widget',
  'exit', 'quit', 'login', 'logout', 'resume', 'theme', 'help', 'goal',
]);

const samePath = (a: string, b: string) => {
  const clean = (value: string) => normalize(value).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? clean(a).toLowerCase() === clean(b).toLowerCase() : clean(a) === clean(b);
};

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

function walkFiles(
  root: string,
  match: (name: string) => boolean,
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
    } else if (isFile && match(entry.name)) {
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
    out.push({ name, description: meta.description, path: filePath, scope, enabled: true, pluginId: null });
  }
  return out;
}

function scanCommandDir(dir: string, scope: string, budget: { remaining: number }): CodexSkillOption[] {
  const files = walkFiles(dir, (name) => extname(name).toLowerCase() === '.md', budget);
  const out: CodexSkillOption[] = [];
  for (const filePath of files) {
    const rel = relative(dir, filePath).replace(/\\/gu, '/');
    const segments = rel.replace(/\.md$/iu, '').split('/').filter(Boolean);
    if (segments.length === 0) continue;
    const meta = parseMarkdownSkillMeta(readHeadUtf8(filePath));
    const name = (meta.name || segments.join(':')).trim();
    if (!name) continue;
    out.push({ name, description: meta.description, path: filePath, scope, enabled: true, pluginId: null });
  }
  return out;
}

export interface AcpSkillScanOptions {
  homeDir?: string;
  geminiDir?: string;
  opencodeConfigDir?: string;
  env?: NodeJS.ProcessEnv;
}

function acpSkillRoots(
  driver: AcpSkillDriver,
  cwd: string,
  options: AcpSkillScanOptions = {},
): { dir: string; kind: 'skill' | 'command'; scope: 'project' | 'user' }[] {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  if (driver === 'antigravity') {
    const geminiOverride = options.geminiDir ?? env.GEMINI_HOME?.trim();
    const geminiDir = geminiOverride && isAbsolute(geminiOverride) ? geminiOverride : join(home, '.gemini');
    return [
      { dir: join(cwd, '.agents', 'skills'), kind: 'skill', scope: 'project' },
      { dir: join(cwd, '.gemini', 'skills'), kind: 'skill', scope: 'project' },
      { dir: join(home, '.agents', 'skills'), kind: 'skill', scope: 'user' },
      { dir: join(geminiDir, 'skills'), kind: 'skill', scope: 'user' },
      { dir: join(geminiDir, 'config', 'skills'), kind: 'skill', scope: 'user' },
      { dir: join(geminiDir, 'antigravity-cli', 'skills'), kind: 'skill', scope: 'user' },
    ];
  }
  const ocOverride = options.opencodeConfigDir ?? env.OPENCODE_CONFIG_DIR?.trim();
  const ocDir = ocOverride && isAbsolute(ocOverride) ? ocOverride : join(home, '.config', 'opencode');
  return [
    { dir: join(cwd, '.opencode', 'skills'), kind: 'skill', scope: 'project' },
    { dir: join(cwd, '.opencode', 'commands'), kind: 'command', scope: 'project' },
    { dir: join(cwd, '.agents', 'skills'), kind: 'skill', scope: 'project' },
    { dir: join(ocDir, 'skills'), kind: 'skill', scope: 'user' },
    { dir: join(ocDir, 'commands'), kind: 'command', scope: 'user' },
    { dir: join(home, '.agents', 'skills'), kind: 'skill', scope: 'user' },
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
 * Computes a lightweight signature over ACP's fixed top-level skill/command directories
 * (6 `statSync` calls, zero recursive traversal) so long-lived sessions can detect newly
 * added or removed local skill directories / command files without paying a steady-state scan cost.
 */
export function acpSkillDirsSignature(
  driver: AcpSkillDriver,
  cwd: string,
  options: AcpSkillScanOptions = {},
): string {
  return acpSkillRoots(driver, cwd, options).map(({ dir }) => dirStatSignature(dir)).join('|');
}

/**
 * Scans project and user skill/command directories for Antigravity or OpenCode without launching a CLI.
 */
export function scanAcpDiskSkills(
  driver: AcpSkillDriver,
  cwd: string,
  options: AcpSkillScanOptions = {},
): CodexSkillOption[] {
  const budget = { remaining: MAX_SCAN_FILES };
  const collected: CodexSkillOption[] = [];
  for (const root of acpSkillRoots(driver, cwd, options)) {
    collected.push(...(root.kind === 'skill' ? scanSkillDir(root.dir, root.scope, budget) : scanCommandDir(root.dir, root.scope, budget)));
  }

  const seen = new Set<string>();
  const deduped: CodexSkillOption[] = [];
  for (const item of collected) {
    const key = item.name.toLowerCase();
    if (seen.has(key) || EXCLUDED_ACP_COMMANDS.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

/**
 * Normalizes ACP `available_commands_update.availableCommands` and merges disk-discovered skills.
 */
export function parseAcpAvailableCommands(
  driver: AcpSkillDriver,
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
    if (seen.has(key) || EXCLUDED_ACP_COMMANDS.has(key)) continue;
    seen.add(key);

    const disk = diskByName.get(key);
    result.push({
      name,
      description: asText(entry.description) || disk?.description || '',
      path: disk?.path ?? `acp-command:${driver}:${name}`,
      scope: disk?.scope ?? 'system',
      enabled: true,
      pluginId: null,
    });
  }

  for (const disk of diskSkills) {
    const key = disk.name.toLowerCase();
    if (seen.has(key) || EXCLUDED_ACP_COMMANDS.has(key)) continue;
    seen.add(key);
    result.push(disk);
  }
  return result;
}

/** Finds an ACP skill/command by path (when absolute) or by name. */
export function findAcpSkill(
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

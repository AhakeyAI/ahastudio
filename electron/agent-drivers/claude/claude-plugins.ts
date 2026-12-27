import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, normalize, relative } from 'node:path';
import type { CodexPluginOption, CodexSkillOption } from '../../orchestration/codex-catalog.js';
import { AgentProcessHandle, spawnAgentProcess } from '../agent-process.js';
import { CLAUDE_PARENT_SESSION_ENV_KEYS } from './claude-protocol.js';
import { parseMarkdownSkillMeta } from './claude-skills.js';

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const CLI_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_FILES = 150;
const MAX_FRONTMATTER_BYTES = 8 * 1024;
const CLAUDE_PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/u;

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  user: '用户级',
  project: '项目级',
  local: '本地级',
  managed: '托管',
};

export interface ClaudePluginRecord {
  id: string;
  name: string;
  marketplace: string;
  version: string | null;
  scope: string | null;
  enabled: boolean;
  displayName: string | null;
  summary: string | null;
  category: string | null;
  installPath: string | null;
}

function splitPluginId(id: string): { name: string; marketplace: string } {
  const at = id.indexOf('@');
  if (at <= 0) return { name: id, marketplace: 'local' };
  return {
    name: id.slice(0, at),
    marketplace: id.slice(at + 1) || 'local',
  };
}

/** Parses `claude plugin list --json` output into normalized plugin records. */
export function parseClaudePlugins(rawJson: string): ClaudePluginRecord[] {
  const trimmed = rawJson.trim();
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: ClaudePluginRecord[] = [];
  const seen = new Set<string>();
  for (const raw of parsed) {
    const entry = asObject(raw);
    const id = asText(entry.id) || asText(entry.name);
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const { name, marketplace } = splitPluginId(id);
    const version = asText(entry.version);
    out.push({
      id,
      name,
      marketplace: asText(entry.marketplace) || marketplace,
      version: version && version.toLowerCase() !== 'unknown' ? version : null,
      scope: asText(entry.scope) || null,
      enabled: entry.enabled === true,
      displayName: asText(entry.displayName) || null,
      summary: asText(entry.summary) || asText(entry.description) || null,
      category: asText(entry.category) || null,
      installPath: asText(entry.installPath) || asText(entry.path) || null,
    });
  }
  return out;
}

/** Converts Claude plugin records into AhaStudio's shared catalog plugin shape. */
export function toClaudePluginOptions(plugins: readonly ClaudePluginRecord[]): CodexPluginOption[] {
  return plugins.map((plugin) => {
    const scopeLabel = plugin.scope ? (SCOPE_LABELS[plugin.scope.toLowerCase()] ?? plugin.scope) : null;
    const developer = plugin.marketplace === 'builtin'
      ? '内置插件'
      : plugin.marketplace === 'skills-dir'
        ? '本地技能插件'
        : plugin.marketplace;
    const capabilities = [scopeLabel, plugin.category].filter((item): item is string => Boolean(item));
    return {
      id: plugin.id,
      name: plugin.name,
      displayName: plugin.displayName || plugin.name,
      description: plugin.summary || '',
      developer,
      category: plugin.version ? `v${plugin.version}` : null,
      marketplace: plugin.marketplace,
      enabled: plugin.enabled,
      capabilities,
      defaultPrompts: [],
    };
  });
}

function readHeadUtf8(filePath: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(MAX_FRONTMATTER_BYTES);
    const bytes = readSync(fd, buf, 0, MAX_FRONTMATTER_BYTES, 0);
    return buf.subarray(0, bytes).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function walkPluginFiles(
  root: string,
  match: (name: string) => boolean,
  budget: { remaining: number },
  depth = 0,
  results: string[] = [],
  visited: Set<string> = new Set(),
): string[] {
  if (depth > 3 || budget.remaining <= 0 || !existsSync(root)) return results;
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    return results;
  }
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  if (visited.has(key)) return results;
  visited.add(key);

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
      walkPluginFiles(fullPath, match, budget, depth + 1, results, visited);
    } else if (isFile && match(entry.name)) {
      budget.remaining--;
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Extracts disk skills and slash commands from enabled Claude plugins that expose an `installPath`.
 */
export function extractClaudePluginSkills(plugins: readonly ClaudePluginRecord[]): CodexSkillOption[] {
  const seen = new Set<string>();
  const skills: CodexSkillOption[] = [];
  const budget = { remaining: MAX_SKILL_FILES };

  for (const plugin of plugins) {
    if (!plugin.enabled || !plugin.installPath || !isAbsolute(plugin.installPath)) continue;
    const pluginLabel = plugin.displayName || plugin.name;

    const skillFiles = walkPluginFiles(join(plugin.installPath, 'skills'), (name) => name.toLowerCase() === 'skill.md', budget);
    for (const filePath of skillFiles) {
      const folder = basename(join(filePath, '..'));
      const meta = parseMarkdownSkillMeta(readHeadUtf8(filePath));
      const name = (meta.name || folder).trim();
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      skills.push({
        name,
        description: meta.description || `${pluginLabel} 插件技能`,
        path: filePath,
        scope: 'app',
        enabled: true,
        pluginId: plugin.name,
      });
    }

    const cmdRoot = join(plugin.installPath, 'commands');
    const cmdFiles = walkPluginFiles(cmdRoot, (name) => extname(name).toLowerCase() === '.md', budget);
    for (const filePath of cmdFiles) {
      const rel = relative(cmdRoot, filePath).replace(/\\/gu, '/');
      const segments = rel.replace(/\.md$/iu, '').split('/').filter(Boolean);
      if (segments.length === 0) continue;
      const meta = parseMarkdownSkillMeta(readHeadUtf8(filePath));
      const baseName = (meta.name || segments.join(':')).trim();
      const qualified = baseName.includes(':') ? baseName : `${plugin.name}:${baseName}`;
      if (seen.has(qualified.toLowerCase())) continue;
      seen.add(qualified.toLowerCase());
      skills.push({
        name: qualified,
        description: meta.description || `${pluginLabel} 插件命令`,
        path: filePath,
        scope: 'app',
        enabled: true,
        pluginId: plugin.name,
      });
    }
  }
  return skills;
}

async function runClaudePluginCli(args: readonly string[], cwd?: string): Promise<string> {
  const child = spawnAgentProcess({
    command: 'claude',
    args: ['plugin', ...args],
    cwd: cwd ?? process.cwd(),
    envToDelete: CLAUDE_PARENT_SESSION_ENV_KEYS,
  });
  const handle = new AgentProcessHandle(child);
  let stdout = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (stdout.length < MAX_OUTPUT_BYTES) {
      stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
    }
  });
  const timer = setTimeout(() => {
    timedOut = true;
    void handle.kill();
  }, CLI_TIMEOUT_MS);
  timer.unref?.();
  try {
    child.stdin.end();
    const { code } = await handle.closed;
    if (timedOut) throw new Error('读取 Claude Code 插件列表超时');
    if (code !== 0) throw new Error(handle.withStderr(`claude plugin ${args[0] ?? ''} 执行失败（退出码 ${code ?? '未知'}）`));
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

const cacheByCwd = new Map<string, { at: number; plugins: ClaudePluginRecord[]; skills: CodexSkillOption[] }>();
const inFlightByCwd = new Map<string, Promise<{ plugins: ClaudePluginRecord[]; skills: CodexSkillOption[] }>>();

const cacheKey = (cwd?: string) => {
  const clean = normalize(cwd || process.cwd()).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
};

export function clearClaudePluginCache(cwd?: string): void {
  if (cwd) cacheByCwd.delete(cacheKey(cwd));
  else cacheByCwd.clear();
}

async function loadClaudePluginSnapshot(
  reload = false,
  cwd?: string,
): Promise<{ plugins: ClaudePluginRecord[]; skills: CodexSkillOption[] }> {
  const key = cacheKey(cwd);
  const cached = cacheByCwd.get(key);
  if (!reload && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { plugins: cached.plugins, skills: cached.skills };
  }
  if (!reload) {
    const existing = inFlightByCwd.get(key);
    if (existing) return existing;
  }
  const req = runClaudePluginCli(['list', '--json'], cwd).then((raw) => {
    const plugins = parseClaudePlugins(raw);
    const skills = extractClaudePluginSkills(plugins);
    cacheByCwd.set(key, { at: Date.now(), plugins, skills });
    return { plugins, skills };
  }).finally(() => {
    if (inFlightByCwd.get(key) === req) inFlightByCwd.delete(key);
  });
  inFlightByCwd.set(key, req);
  return req;
}

/** Lists installed Claude Code plugins for `cwd` via `claude plugin list --json`. */
export async function listClaudePlugins(reload = false, cwd?: string): Promise<CodexPluginOption[]> {
  const snapshot = await loadClaudePluginSnapshot(reload, cwd);
  return toClaudePluginOptions(snapshot.plugins);
}

/** Lists disk skills from enabled Claude Code plugins; returns `[]` if `claude` is unavailable. */
export async function listClaudePluginSkills(reload = false, cwd?: string): Promise<CodexSkillOption[]> {
  try {
    const snapshot = await loadClaudePluginSnapshot(reload, cwd);
    return snapshot.skills;
  } catch {
    return [];
  }
}

/** Enables or disables one installed Claude Code plugin via `claude plugin enable|disable <id>`. */
export async function setClaudePluginEnabled(pluginId: string, enabled: boolean, cwd?: string): Promise<void> {
  const id = pluginId.trim();
  if (!CLAUDE_PLUGIN_ID_RE.test(id)) throw new Error('无效的插件标识');
  await runClaudePluginCli([enabled ? 'enable' : 'disable', id], cwd);
  clearClaudePluginCache();
}

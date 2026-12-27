import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { CodexPluginOption, CodexSkillOption } from '../../orchestration/codex-catalog.js';
import { AgentProcessHandle, spawnAgentProcess } from '../agent-process.js';
import { parseMarkdownSkillMeta } from '../claude/claude-skills.js';

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const asStrings = (value: unknown): string[] =>
  asArray(value).map(asText).filter(Boolean);

const CLI_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_FILES = 150;
const MAX_FRONTMATTER_BYTES = 8 * 1024;
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const ACRONYMS: Readonly<Record<string, string>> = {
  api: 'API',
  cad: 'CAD',
  cli: 'CLI',
  mcp: 'MCP',
  sdk: 'SDK',
  ui: 'UI',
  ux: 'UX',
  gdocs: 'Google Docs',
  gdrive: 'Google Drive',
  gsheets: 'Google Sheets',
};

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  'antigravity-plugins-official': '官方插件',
  'antigravity-plugins-partners': '合作插件',
};

export interface AntigravityPluginRecord {
  name: string;
  enabled: boolean;
  version: string | null;
  source: string | null;
  path: string | null;
  skills: string[];
  rules: string[];
  mcpServers: string[];
  agents: string[];
  hooks: string[];
}

/** Humanizes a plugin slug like `structural-biology` or `android-cli-plugin` into a readable label. */
export function formatAntigravityPluginName(name: string): string {
  const cleaned = name.trim().replace(/-plugin$/iu, '');
  const whole = ACRONYMS[cleaned.toLowerCase()];
  if (whole) return whole;
  return cleaned
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((part) => {
      const special = ACRONYMS[part.toLowerCase()];
      if (special) return special;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ') || name.trim();
}

/** Parses `agy plugin list --json` output into normalized plugin records. */
export function parseAntigravityPlugins(rawJson: string): AntigravityPluginRecord[] {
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
  const out: AntigravityPluginRecord[] = [];
  const seen = new Set<string>();
  for (const raw of parsed) {
    const entry = asObject(raw);
    const name = asText(entry.name);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({
      name,
      enabled: entry.enabled === true,
      version: asText(entry.version) || null,
      source: asText(entry.source) || null,
      path: asText(entry.path) || null,
      skills: asStrings(entry.skills),
      rules: asStrings(entry.rules),
      mcpServers: asStrings(entry.mcpServers),
      agents: asStrings(entry.agents),
      hooks: asStrings(entry.hooks),
    });
  }
  return out;
}

function componentBadges(plugin: AntigravityPluginRecord): string[] {
  const badges: string[] = [];
  if (plugin.skills.length) badges.push(`${plugin.skills.length} 项技能`);
  if (plugin.mcpServers.length) badges.push(`${plugin.mcpServers.length} 个 MCP`);
  if (plugin.agents.length) badges.push(`${plugin.agents.length} 个子 Agent`);
  if (plugin.rules.length) badges.push(`${plugin.rules.length} 条规则`);
  if (plugin.hooks.length) badges.push(`${plugin.hooks.length} 个 Hook`);
  return badges;
}

/** Converts Antigravity plugin records into AhaStudio's shared catalog plugin shape. */
export function toAntigravityPluginOptions(plugins: readonly AntigravityPluginRecord[]): CodexPluginOption[] {
  return plugins.map((plugin) => {
    const badges = componentBadges(plugin);
    const sourceLabel = plugin.source ? (SOURCE_LABELS[plugin.source] ?? plugin.source) : null;
    const isThemeOnly = badges.length === 0;
    return {
      id: plugin.name,
      name: plugin.name,
      displayName: formatAntigravityPluginName(plugin.name),
      description: isThemeOnly
        ? 'Antigravity 客户端主题/外观插件（仅在 Antigravity 客户端生效）'
        : `包含 ${badges.join('、')}`,
      developer: sourceLabel,
      category: plugin.version ? `v${plugin.version}` : null,
      marketplace: plugin.source ?? 'local',
      enabled: plugin.enabled,
      capabilities: badges,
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

function readPluginSkillMeta(pluginPath: string): Map<string, { name: string; path: string; description: string }> {
  const map = new Map<string, { name: string; path: string; description: string }>();
  const skillsRoot = join(pluginPath, 'skills');
  if (!isAbsolute(pluginPath) || !existsSync(skillsRoot)) return map;

  const visited = new Set<string>();
  let remaining = MAX_SKILL_FILES;
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || remaining <= 0) return;
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (visited.has(key)) return;
    visited.add(key);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (remaining <= 0) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = join(dir, entry.name);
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
        walk(fullPath, depth + 1);
      } else if (isFile && entry.name.toLowerCase() === 'skill.md') {
        remaining--;
        const folder = basename(dir);
        const meta = parseMarkdownSkillMeta(readHeadUtf8(fullPath));
        const name = (meta.name || folder).trim();
        if (!name) continue;
        const item = { name, path: fullPath, description: meta.description };
        map.set(name.toLowerCase(), item);
        map.set(folder.toLowerCase(), item);
      }
    }
  };
  walk(skillsRoot, 0);
  return map;
}

/**
 * Extracts active skills from enabled Antigravity plugins, enriching each with its `SKILL.md`
 * description when present on disk. Disabled plugins are excluded.
 */
export function extractAntigravityPluginSkills(
  plugins: readonly AntigravityPluginRecord[],
  metaReader: (pluginPath: string) => Map<string, { name: string; path: string; description: string }> = readPluginSkillMeta,
): CodexSkillOption[] {
  const seen = new Set<string>();
  const skills: CodexSkillOption[] = [];

  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.skills.length === 0) continue;
    const diskMeta = plugin.path ? metaReader(plugin.path) : new Map<string, { name: string; path: string; description: string }>();
    const pluginLabel = formatAntigravityPluginName(plugin.name);

    for (const skillName of plugin.skills) {
      const normalized = skillName.trim();
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const found = diskMeta.get(key) ?? diskMeta.get(key.replace(/-/gu, '_'));
      skills.push({
        name: normalized,
        description: found?.description || `${pluginLabel} 插件技能`,
        path: found?.path ?? `agy-plugin-skill:${plugin.name}:${normalized}`,
        scope: 'app',
        enabled: true,
        pluginId: plugin.name,
      });
    }
  }
  return skills;
}

async function runAgyPluginCli(args: readonly string[], cwd?: string): Promise<string> {
  const child = spawnAgentProcess({
    command: 'agy',
    args: ['plugin', ...args],
    cwd: cwd ?? process.cwd(),
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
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
    if (timedOut) throw new Error('读取 Antigravity 插件列表超时');
    if (code !== 0) throw new Error(handle.withStderr(`agy plugin ${args[0] ?? ''} 执行失败（退出码 ${code ?? '未知'}）`));
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

let cache: { at: number; plugins: AntigravityPluginRecord[]; skills: CodexSkillOption[] } | null = null;
let inFlight: Promise<{ plugins: AntigravityPluginRecord[]; skills: CodexSkillOption[] }> | null = null;

export function clearAntigravityPluginCache(): void {
  cache = null;
}

async function loadAntigravityPluginSnapshot(
  reload = false,
  cwd?: string,
): Promise<{ plugins: AntigravityPluginRecord[]; skills: CodexSkillOption[] }> {
  if (!reload && cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return { plugins: cache.plugins, skills: cache.skills };
  }
  if (!reload && inFlight) return inFlight;
  const req = runAgyPluginCli(['list', '--json'], cwd).then((raw) => {
    const plugins = parseAntigravityPlugins(raw);
    const skills = extractAntigravityPluginSkills(plugins);
    cache = { at: Date.now(), plugins, skills };
    return { plugins, skills };
  }).finally(() => {
    if (inFlight === req) inFlight = null;
  });
  inFlight = req;
  return req;
}

/** Lists installed Antigravity plugins via `agy plugin list --json`. */
export async function listAntigravityPlugins(reload = false, cwd?: string): Promise<CodexPluginOption[]> {
  const snapshot = await loadAntigravityPluginSnapshot(reload, cwd);
  return toAntigravityPluginOptions(snapshot.plugins);
}

/** Lists active skills from enabled Antigravity plugins; returns `[]` if `agy` is unavailable. */
export async function listAntigravityPluginSkills(reload = false, cwd?: string): Promise<CodexSkillOption[]> {
  try {
    const snapshot = await loadAntigravityPluginSnapshot(reload, cwd);
    return snapshot.skills;
  } catch {
    return [];
  }
}

/** Enables or disables one installed Antigravity plugin via `agy plugin enable|disable <name>`. */
export async function setAntigravityPluginEnabled(pluginId: string, enabled: boolean, cwd?: string): Promise<void> {
  const id = pluginId.trim();
  if (!PLUGIN_ID_RE.test(id)) throw new Error('无效的插件标识');
  await runAgyPluginCli([enabled ? 'enable' : 'disable', id], cwd);
  clearAntigravityPluginCache();
}

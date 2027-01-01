// Offline model discovery for Pi (`pi --offline --no-mcp --list-models`).
// Used only before a live Pi RPC session has reported its exact model list and `thinkingLevelMap`.
import { homedir } from 'node:os';
import type { CodexModelOption } from '../../orchestration/codex-catalog.js';
import { AgentProcessHandle, spawnAgentProcess } from '../agent-process.js';
import { PI_THINKING_LEVELS } from './pi-session-driver.js';

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/gu;
const HEADER_RE = /^\s*provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/iu;
const MAX_STDOUT_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Parses the fixed-column table printed by `pi --list-models`.
 * Returns `[]` when Pi prints an auth-guidance message instead of a model table.
 */
export function parsePiListModelsOutput(stdout: string): CodexModelOption[] {
  const lines = stdout.replace(ANSI_ESCAPE_RE, '').split(/\r?\n/u);
  const headerIndex = lines.findIndex((line) => HEADER_RE.test(line));
  if (headerIndex < 0) return [];
  const seen = new Set<string>();
  const models: CodexModelOption[] = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const trimmed = lines[i]?.trim();
    if (!trimmed && !models.length) continue;
    if (HEADER_RE.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/u);
    // Stop at the table boundary. In particular, login advice and arbitrary
    // prose following a valid table must not become selectable model IDs.
    if (cols.length !== 6 || !cols.slice(2, 4).every(n =>
      /^\d+(?:\.\d[km]|[km])?$/iu.test(n) && Number.parseFloat(n) > 0) ||
      !cols.slice(4).every(v => /^(?:yes|no)$/iu.test(v))) break;
    const provider = cols[0]!;
    const modelId = cols[1]!;
    if (!provider || !modelId || provider.startsWith('-') || modelId.startsWith('-')) break;
    const id = `${provider}/${modelId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const thinking = cols[cols.length - 2]?.toLowerCase() === 'yes';
    const images = cols[cols.length - 1]?.toLowerCase() === 'yes';
    models.push({
      id,
      model: id,
      displayName: modelId,
      description: provider,
      isDefault: false,
      efforts: thinking ? PI_THINKING_LEVELS.map((value) => ({ value, description: '' })) : [],
      defaultEffort: null,
      images,
    });
  }
  return models;
}

export interface ProbePiModelsOptions {
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  /** No auto-discovered extensions may execute during room discovery. */
  roomDiscovery?: boolean;
}

/**
 * Probes Pi's locally configured models without network calls or MCP startup.
 * Never throws; returns `[]` on timeout, missing binary, or non-zero exit.
 */
export async function probePiModels(options: ProbePiModelsOptions = {}): Promise<CodexModelOption[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let child: ReturnType<typeof spawnAgentProcess>;
  try {
    child = spawnAgentProcess({
      command: 'pi',
      args: ['--offline', '--no-mcp', ...(options.roomDiscovery ? ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes'] : []), '--list-models'],
      cwd: options.cwd ?? homedir(),
      ...(options.env ? { env: options.env } : {}),
    });
  } catch {
    if (options.roomDiscovery) throw Error('目录查询失败');
    return [];
  }
  const proc = new AgentProcessHandle(child);
  let stdout = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.slice(0, MAX_STDOUT_BYTES - stdout.length);
  });
  child.stdout.on('error', () => {});
  try {
    child.stdin.end();
  } catch {
    // Pipe may already be closed.
  }
  const timer = setTimeout(() => {
    timedOut = true;
    void proc.kill();
  }, timeoutMs);
  try {
    const { code } = await proc.closed;
    if (options.roomDiscovery) {
      if (timedOut) throw Error('目录查询超时');
      if (code !== 0 || stdout.length >= MAX_STDOUT_BYTES) throw Error('目录查询失败');
      // A yes/no thinking column is not a list of supported levels.
      return parsePiListModelsOutput(stdout).map(row => ({ ...row, efforts: [] }));
    }
    if (timedOut || code !== 0) return [];
    return parsePiListModelsOutput(stdout);
  } finally {
    clearTimeout(timer);
    if (!proc.processExited) void proc.kill();
  }
}

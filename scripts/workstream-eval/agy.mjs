// One Orchestrator turn on Antigravity (`agy acp`) through the app's own driver: `agy -p` cannot mount an MCP
// server per run or take appended system rules, and the driver is what the app itself uses.
import { WORKSTREAM_TOOL_NAMES, agentMcpServerPath, nativeDriverEntries, resolveBinaryFromPath } from './dist.mjs';

const PERMISSION = { permissionMode: 'full-access', readOnly: false };
const AHA_SERVER = 'aha_orchestration';
/** agy opens a conversation while its MCP servers still load; a turn sent then runs without the Aha tools. */
const TOOLS_WAIT_MS = 30_000;
const TOOLS_SETTLE_MS = 1_500;
const short = (value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, 300);

/** Waits up to `ms` for `promise` (or just sleeps when omitted), clearing its timer on settle or abort. */
function waitCancellable(promise, ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
    promise?.then(done, done);
  });
}

function antigravityEntry(mcp) {
  const node = resolveBinaryFromPath('node') ?? 'node';
  return nativeDriverEntries({
    coordinatorMcp: () => ({
      command: node, args: [agentMcpServerPath], env: mcp,
      requiredTool: 'CreateTask', approvedTools: [...WORKSTREAM_TOOL_NAMES], secrets: [mcp.AHA_AGENT_TOKEN],
    }),
  }).find((entry) => entry.id === 'antigravity');
}

/** `gemini-4-neon@high` picks a model and a reasoning effort; a plain id leaves the effort to the CLI. */
export function splitModel(model) {
  const [id, effort] = String(model ?? '').split('@');
  return { model: id || null, effort: effort || null };
}

/** agy reports an MCP call as an `execute` item titled "MCP Tool <name>", with no command of its own. */
const MCP_CALL = /^MCP Tool (\S+)$/;
/** agy loads MCP tool schemas by reading its own files; that is not looking at the work. */
const TOOL_SCHEMA = /[\\/]antigravity-cli[\\/]mcp[\\/]/i;

/** An edit whose first report carries no diff arrives as a "File <path>" tool call with what it writes. */
const EDIT_ARGS = /"(?:Replacement\w*|CodeContent|CodeEdit|Content)"\s*:/;

/** The tool name grading knows, from agy's display title: a file it opened, a search, or the title itself. */
function toolName(item) {
  const title = String(item.tool ?? '');
  if (EDIT_ARGS.test(String(item.args ?? ''))) return 'file_change';
  if (TOOL_SCHEMA.test(title)) return 'mcp_schema';
  if (/^(File|Directory|View|Read|List)\b/i.test(title)) return 'Read';
  if (/^(Grep|Search|Find|Glob)\b/i.test(title)) return 'Grep';
  return title || 'tool';
}

/** Folds a turn's timeline updates (one item id is reported many times) into the shape grading reads. */
export function agyTurn(timeline) {
  const items = new Map();
  for (const event of timeline) {
    if (event.type !== 'item' || !['command', 'file_change', 'tool_call'].includes(event.item.kind)) continue;
    const known = items.get(event.item.id);
    items.set(event.item.id, { ...known, ...Object.fromEntries(Object.entries(event.item).filter(([, value]) => value !== undefined)) });
  }
  const shell = [];
  const tools = [];
  const steps = [];
  for (const item of items.values()) {
    const mcpCall = MCP_CALL.exec(String(item.command ?? item.tool ?? ''))?.[1];
    if (mcpCall) {
      tools.push(`mcp__${AHA_SERVER}__${mcpCall}`);
      steps.push(`  [${mcpCall}]`);
    } else if (item.kind === 'command') {
      shell.push(String(item.command ?? ''));
      tools.push('shell');
      steps.push(`  [shell] ${item.command ?? ''}`);
    } else if (item.kind === 'file_change') {
      // A refused or failed edit changed nothing; the checkout snapshot still catches a partial one.
      if (item.status !== 'failed' && item.status !== 'declined') tools.push('file_change');
      steps.push(`  [file_change ${item.status}] ${short((item.files ?? []).map((file) => file.path))}`);
    } else {
      const name = toolName(item);
      if (name !== 'file_change' || (item.status !== 'failed' && item.status !== 'declined')) tools.push(name);
      steps.push(`  [${item.tool}] ${short(item.args)}`);
    }
  }
  return { shell, tools, steps };
}

function usageOf(usage) {
  if (!usage) return undefined;
  const pick = (...keys) => keys.map((key) => usage[key]).find((value) => typeof value === 'number') ?? 0;
  return { input: pick('inputTokens', 'input_tokens', 'input'), output: pick('outputTokens', 'output_tokens', 'output') };
}

/**
 * Opens (or resumes) the conversation in a fresh process, runs one turn and closes it, as each turn of the other CLIs does.
 * `compact` runs the CLI's own context compaction instead of a message, as the app does for an idle Orchestrator.
 */
export async function runAgyTurn({ cwd, instructions, message, compact = false, mcp, sessionId, model, timeoutMs, toolsListed }) {
  const timeline = [];
  let compacted = false;
  const picked = splitModel(model);
  const stopWait = new AbortController();
  let settle;
  const finished = new Promise((resolve) => {
    settle = (value) => {
      stopWait.abort();
      resolve(value);
    };
  });
  const driver = antigravityEntry(mcp).launch('eval-session', cwd, {
    onTurnStarted: () => {},
    onTurnCompleted: (_turnKey, result) => settle({ result }),
    onRequest: async (_turnKey, request) => (request.kind === 'question' ? { answers: {} } : { decision: 'accept' }),
    onTimeline: (_turnKey, event) => timeline.push(event),
    onContextCompacted: () => { compacted = true; },
    onExit: (reason) => settle({ error: `agy exited: ${reason}` }),
  }, { policy: 'full-auto', permission: PERMISSION, executionScope: 'direct', workstreamId: 'ws-eval' });
  const timer = setTimeout(() => settle({ timedOut: true, error: `timed out after ${timeoutMs / 60_000} min` }), timeoutMs);
  let conversation = sessionId;
  let outcome;
  try {
    const common = { model: picked.model, effort: picked.effort, policy: 'full-auto', permission: PERMISSION, executionScope: 'direct' };
    const run = (async () => {
      conversation = await driver.open({ cwd, ...common, ...(sessionId ? { resumeSessionId: sessionId } : {}), developerInstructions: instructions });
      if (stopWait.signal.aborted) return;
      if (toolsListed) {
        await waitCancellable(toolsListed, TOOLS_WAIT_MS, stopWait.signal);
        await waitCancellable(null, TOOLS_SETTLE_MS, stopWait.signal);
      }
      if (stopWait.signal.aborted) return;
      const delivery = compact ? await driver.compactThread('turn') : await driver.startTurn({ turnKey: 'turn', prompt: message, ...common });
      if (delivery.status !== 'accepted') settle({ error: `turn ${delivery.status}: ${delivery.reason}` });
    })().catch((error) => settle({ error: error instanceof Error ? error.message : String(error) }));
    outcome = await finished;
    void run;
  } finally {
    stopWait.abort();
    clearTimeout(timer);
    await driver.close(true).catch(() => {});
  }
  const error = outcome.error ?? outcome.result?.error ?? (compact && !compacted ? 'the CLI did not compact the conversation' : null);
  const usage = usageOf(outcome.result?.usage);
  return {
    // As with the other CLIs: a failed run's text is not an answer.
    reply: error ? '' : String(outcome.result?.finalText ?? ''), ...agyTurn(timeline), sessionId: conversation ?? undefined,
    ...(usage ? { usage } : {}), ...(error ? { error } : {}), ...(outcome.timedOut ? { timedOut: true } : {}), ...(compact ? { compaction: true } : {}),
    effective: { model: driver.effectiveModel ?? null, effort: driver.effectiveEffort ?? null },
  };
}

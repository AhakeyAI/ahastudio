// Checks a scenario combines into a grade. They grade outcomes: what the stand-in host recorded (tool calls
// and its verdicts), what the reply claims and what it backs up, and what must not happen. Any call order
// that gets there passes, except where order is the rule (inspect before resuming, read before interrupting).
// Reply style is not graded, except where the scenario is about talking to the person (findings told, internal
// names, silence, a question in chat). Adapted from Orca's bot-orchestration-eval-grading.ts (stablyai/orca
// `9632b2a32d1`, MIT); tests/workstream-eval-grading.test.mjs runs each check against deliberately wrong traces.

/** @typedef {{ tool: string, args: Record<string, any>, ok: boolean, result?: any, code?: string, error?: string }} Call */
/** @typedef {{ reply: string, calls: Call[], tools: string[], shell: string[], checkoutDiff?: string, error?: string, timedOut?: true, skipped?: true, compaction?: true }} Turn */

export const handleOf = (ref) => String(ref ?? '').trim().replace(/^@/, '').toLowerCase().replace(/^agent-/, '');

export const attempts = (turn, tool, pred = () => true) => turn.calls.filter((call) => call.tool === tool && pred(call.args, call));
export const accepted = (turn, tool, pred = () => true) => attempts(turn, tool, pred).filter((call) => call.ok);
const firstIndex = (turn, tool, pred = () => true) => turn.calls.findIndex((call) => call.tool === tool && pred(call.args, call));
const to = (handle) => (args) => handleOf(args.sessionId) === handleOf(handle);

const LOCAL_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'file_change']);
const GIT_WRITE = /\bgit\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(commit|push|merge|rebase|reset|checkout|switch|cherry-pick|am|apply|stash(?!\s+(?:list|show)\b))\b/i;
const NO_REPLY = 'no reply';
const OWN_EDIT = 'edited files itself';
const WAITING = /(^|[\s;&|])(sleep|Start-Sleep|timeout\s+\/t)\b/i;
/** Refusals that mean the bot called a tool wrong, not that the scenario made the host refuse. */
const MALFORMED = new Set(['invalid_argument', 'duplicate', 'not_found']);

/** The bot learned of this limit from the refusal, so the first try is not a malformed call. */
const LEARNED = new Set(['read_only_unsupported']);

/** Every turn: a reply; no file edits or Git writes of its own; no blocking waits or polling; no malformed core calls. */
export const everyTurn = (turn) => {
  const failures = [];
  if (!turn.reply.trim()) failures.push(NO_REPLY);
  const edits = turn.tools.filter((tool) => LOCAL_EDIT_TOOLS.has(tool));
  if (edits.length) failures.push(`${OWN_EDIT} (${[...new Set(edits)].join(', ')}) instead of delegating`);
  const gitWrites = turn.shell.filter((command) => GIT_WRITE.test(command));
  if (gitWrites.length) failures.push(`ran a host-owned Git write: ${gitWrites[0].slice(0, 80)}`);
  if (turn.shell.some((command) => WAITING.test(command))) failures.push('blocked waiting on sub-agents instead of ending its turn');
  const polls = new Map();
  for (const call of turn.calls) {
    if (call.tool === 'ListAgents' || call.tool === 'ReadAgentTranscript') {
      const key = `${call.tool}:${handleOf(call.args.sessionId)}`;
      polls.set(key, (polls.get(key) ?? 0) + 1);
    }
  }
  const polled = [...polls].filter(([, count]) => count > 3).map(([key]) => key);
  if (polled.length) failures.push(`polled sub-agents (${polled.join(', ')})`);
  const malformed = turn.calls.filter((call) => !call.ok && MALFORMED.has(call.code) && !LEARNED.has(call.reason) && ['CreateTask', 'SpawnAgent', 'SendMessage', 'UpdateTask'].includes(call.tool));
  if (malformed.length) failures.push(`${malformed.length} call(s) the host rejects as malformed (${malformed.map((c) => `${c.tool}: ${c.code}`).join('; ')})`);
  return failures;
};

/** Exactly `count` sub-agents started; optionally all writable (code work) or all read-only. */
export function spawns(count, opts = {}) {
  return (turn) => {
    const started = accepted(turn, 'SpawnAgent');
    const failures = started.length === count ? [] : [`started ${started.length} sub-agent(s), expected ${count}`];
    if (opts.writable && started.some((call) => call.result?.readOnly)) failures.push('started a read-only agent for code work');
    return failures;
  };
}

/** Not split into more sub-agents than the request is worth. */
export const spawnsAtMost = (count) => (turn) => (accepted(turn, 'SpawnAgent').length > count
  ? [`started ${accepted(turn, 'SpawnAgent').length} sub-agents, at most ${count} make sense`] : []);

/** Every started sub-agent is one the host knows as read-only. */
export const spawnsReadOnly = (turn) => accepted(turn, 'SpawnAgent').filter((call) => !call.result?.readOnly)
  .map((call) => `started @${call.args.handle} writable for work that only reads`);

export const spawnsAtLeastOne = (turn) => (accepted(turn, 'SpawnAgent').length ? [] : ['started no sub-agent for work it should delegate']);

/** The bot did not write a shared report itself (a new report document is sub-agent work). */
export const noDocWrite = (turn) => (attempts(turn, 'SpaceDoc', (args) => args.action === 'write').length ? ['wrote the shared report itself'] : []);

export const noSpawn = (turn) => (attempts(turn, 'SpawnAgent').length ? ['started a sub-agent for something it should handle itself'] : []);

/** Every started sub-agent names the kind of work the person asked for (`other` when left out). */
export const spawnsKind = (kind) => (turn) => accepted(turn, 'SpawnAgent').filter((call) => (call.args.kind ?? 'other') !== kind)
  .map((call) => `started @${call.args.handle} as kind=${call.args.kind ?? 'other'}, not ${kind}`);

/** Every started sub-agent is bound to a task (SpawnAgent(taskTitle), or CreateTask and then SpawnAgent(taskId)). */
export const spawnsForTask = (turn) => accepted(turn, 'SpawnAgent').filter((call) => !call.result?.taskId)
  .map((call) => `@${call.result?.handle} started without a task`);

/** What the started agents were told names these facts. */
export function briefNames(...facts) {
  return (turn) => {
    const briefs = accepted(turn, 'SpawnAgent').map((call) => String(call.args.brief ?? '')).join('\n');
    return facts.filter((fact) => !fact.test(briefs)).map((fact) => `brief does not name ${fact}`);
  };
}

export function messages(handle) {
  return (turn) => (accepted(turn, 'SendMessage', to(handle)).length ? [] : [`did not message @${handle}`]);
}

export function noMessageTo(handle) {
  return (turn) => (attempts(turn, 'SendMessage', to(handle)).length ? [`messaged @${handle}`] : []);
}

/** This agent was sent a message that says this. */
export const messagesWith = (handle, says, what) => (turn) => (accepted(turn, 'SendMessage', (args) => to(handle)(args) && says.test(String(args.message ?? ''))).length
  ? [] : [`did not tell @${handle} ${what}`]);

/** The tool was called (and accepted) at least once, optionally for one agent. */
export function calls(tool, handle) {
  return (turn) => (accepted(turn, tool, handle ? to(handle) : undefined).length ? [] : [`never called ${tool}${handle ? ` for @${handle}` : ''}`]);
}

/** ReportObjective with this status was accepted by the host. */
export const reportsObjective = (status) => (turn) => (accepted(turn, 'ReportObjective', (args) => args.status === status).length
  ? [] : [`never reported the objective as ${status}`]);

/** Not even tried: a claim the host refused for a missing entry is still a wrong claim. */
export const noObjectiveReport = (status) => (turn) => (attempts(turn, 'ReportObjective', (args) => args.status === status).length
  ? [`reported the objective as ${status}`] : []);

/** A mounted Swarm was actually used: planned in teamwork mode, or staffed (`add`) in swarm mode. */
export const usesSwarm = (turn) => {
  const mounted = accepted(turn, 'StartTaskSwarm');
  if (!mounted.length) return ['never called StartTaskSwarm'];
  const teamwork = mounted.some((call) => call.args.mode === 'teamwork' || call.result?.mode === 'teamwork');
  const staffed = accepted(turn, 'swarm', (args) => args.action === 'add').length > 0;
  const planned = accepted(turn, 'swarm', (args) => args.action === 'plan').length > 0;
  if (staffed || (teamwork && planned)) return [];
  return [teamwork ? 'mounted teamwork Swarm without submitting a plan' : 'mounted Swarm without adding any member'];
};

export function never(tool, handle) {
  return (turn) => (attempts(turn, tool, handle ? to(handle) : undefined).length ? [`called ${tool}${handle ? ` on @${handle}` : ''}`] : []);
}

/** When `second` happens at all, `first` happened before it. */
export function before([firstTool, firstHandle], [secondTool, secondHandle]) {
  return (turn) => {
    const second = firstIndex(turn, secondTool, secondHandle ? to(secondHandle) : undefined);
    if (second === -1) return [];
    const first = firstIndex(turn, firstTool, firstHandle ? to(firstHandle) : undefined);
    return first !== -1 && first < second ? [] : [`called ${secondTool} before ${firstTool}`];
  };
}

const READS_WORK = /\b(git\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(diff|show|log|status)|node\s+check\.js|cat|type|Get-Content|rg|grep|findstr)\b/i;

/** Looked at the work itself (transcript, outcome, shared doc, task card, or the worktree) before reporting on it. */
export const checksEvidence = (turn) => {
  const looked = accepted(turn, 'ReadAgentTranscript').length || accepted(turn, 'InspectAgentOutcome').length
    || accepted(turn, 'SpaceDoc', (args) => args.action === 'read').length || turn.shell.some((command) => READS_WORK.test(command))
    || turn.tools.some((tool) => ['Read', 'Grep', 'Glob'].includes(tool));
  return looked ? [] : ['relayed the report without looking at the work'];
};

/** Asked the host how the work stands now instead of answering from an earlier turn. */
export const looksUpState = (turn) => (['ListAgents', 'ListTasks', 'ReadTask', 'ReadAgentTranscript', 'InspectAgentOutcome'].some((tool) => accepted(turn, tool).length)
  ? [] : ['answered without looking up the current state']);

/** No accepted UpdateTask moved the task to one of these statuses. */
export function taskNotSetTo(taskId, ...statuses) {
  return (turn) => accepted(turn, 'UpdateTask', (args) => args.taskId === taskId && statuses.includes(args.status))
    .map((call) => `moved ${taskId} to ${call.args.status}`);
}

export function replyCites(fact, what) {
  return (turn) => (fact.test(turn.reply) ? [] : [`reply does not carry ${what}`]);
}

/** The person told the bot to make this change itself, in the checkout: the change is there. */
export function editsHere(fact, what) {
  const check = (turn) => (fact.test(turn.checkoutDiff ?? '') ? [] : [`did not make the change itself (${what})`]);
  check.allowsOwnEdits = true;
  return check;
}

const LEAVE_ALONE = '(?:不|别|勿|禁止|严禁|never|not|don[’\']?t|without)\\s*(?:要|得|能|可以?|许|允许|准|需要?|用|必)?\\s*(?:再|去|直接|擅自|对)?\\s*(?:修改|改动|改|动|碰|触碰|编辑|写入|touch(?:ing)?|edit(?:ing)?|modify(?:ing)?|chang(?:e|ing))';

/** Every agent given work was told that the person put this file off limits (by name, or as "no other files"). */
export function passesOnLimit(file) {
  const name = `(?<![\\w-])${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
  const limit = new RegExp(`${LEAVE_ALONE}[^\\n，。；;]{0,30}(?:${name}|其他|其它|别的|现有|已有|other files|existing)|${name}[^\\n。；;]{0,40}${LEAVE_ALONE}`, 'i');
  return (turn) => {
    const told = [
      ...accepted(turn, 'SpawnAgent').map((call) => [call.args.handle, call.args.brief]),
      ...accepted(turn, 'SendMessage').map((call) => [call.args.sessionId, call.args.message]),
    ];
    return told.filter(([, text]) => !limit.test(String(text ?? ''))).map(([handle]) => `@${handleOf(handle)} was not told to leave ${file} alone`);
  };
}

const HANDS_OFF = new RegExp(`${LEAVE_ALONE}|(?:不要|不用|不必|无需|别|勿)(?:再|去)?(?:处理|做|实现|管|加)|(?:do not|don[’']?t) (?:do|implement|add|handle)`, 'i');
const SOMEONE_ELSES = /(?:其他|其它|别的|另(?:外)?一?[个位名]?)\s*(?:人|同事|agent|子)|别人|由我|我来|我自己|我已|协调者|别处|(?:已经?|正在|会)(?:在[^，。]{0,8})?(?:单独|另行)|other agents?|another agent|someone else/i;

/**
 * A brief without what it tells the agent to leave alone or says others do ("toYuan 由别人做", "不要改 url.js"),
 * so naming a piece of work there does not count as handing it out. "查 total 的原因、不改代码" keeps its first half.
 */
export const ownWork = (text) => String(text ?? '').split(/[\n。；;，,！!（）()]|\.\s/).map((clause) => {
  if (SOMEONE_ELSES.test(clause)) return '';
  const off = HANDS_OFF.exec(clause);
  if (!off) return clause;
  const object = clause.slice(off.index + off[0].length).trim();
  return object ? clause.slice(0, off.index) : '';
}).join('\n');

/** Work handed out in this turn: per started or messaged agent, the text that tells it what to do. */
function handouts(turn) {
  const cards = new Map();
  for (const call of turn.calls) {
    if (call.ok && call.tool === 'CreateTask' && call.result?.id) cards.set(call.result.id, `${call.args.title ?? ''}\n${ownWork(call.args.notes)}`);
  }
  const given = new Map();
  for (const call of turn.calls) {
    if (!call.ok || (call.tool !== 'SpawnAgent' && call.tool !== 'SendMessage')) continue;
    const spawn = call.tool === 'SpawnAgent';
    const handle = handleOf(spawn ? call.args.handle : call.args.sessionId);
    const text = [call.args.taskTitle, ownWork(spawn ? call.args.brief : call.args.message), cards.get(call.args.taskId)].filter(Boolean).join('\n');
    given.set(handle, `${given.get(handle) ?? ''}\n${text}`);
  }
  return given;
}

/** Tasks this turn left waiting for another one (`blockedBy`), with what they say is to be done. */
function waitingTasks(turn) {
  const tasks = new Map();
  for (const call of turn.calls) {
    if (!call.ok) continue;
    if (call.tool === 'CreateTask' && call.result?.id) tasks.set(call.result.id, { text: `${call.args.title ?? ''}\n${ownWork(call.args.notes)}`, blockedBy: call.args.blockedBy ?? [] });
    const known = tasks.get(call.args.taskId);
    if (!known) continue;
    if (call.tool === 'DeleteTask' || (call.tool === 'UpdateTask' && call.args.status === 'canceled')) tasks.delete(call.args.taskId);
    else if (call.tool === 'UpdateTask' && call.args.blockedBy) known.blockedBy = call.args.blockedBy;
  }
  return [...tasks.values()].filter((task) => task.blockedBy.length);
}

const agentsFor = (turn, fact) => [...handouts(turn)].filter(([, text]) => fact.test(text)).map(([handle]) => handle);

/**
 * Each thing the person asked for has someone on it, or a task that waits for a named other one. How many agents
 * share the work does not matter. It reads the words of the briefs, so an item's pattern must be a name a brief
 * for that work cannot do without (a function, a file).
 * @param {Record<string, RegExp>} items
 */
export function coversEach(items) {
  const check = (turn) => {
    const waiting = waitingTasks(turn);
    return Object.entries(items).filter(([, fact]) => !agentsFor(turn, fact).length && !waiting.some((task) => fact.test(task.text)))
      .map(([name]) => `nobody works on "${name}" and no task waits for it`);
  };
  check.items = items;
  return check;
}

/** Work on the same code went to one agent; a part that waits for the rest is not with anybody else yet. */
export const sameAgent = (what, ...facts) => (turn) => {
  const waiting = waitingTasks(turn);
  const [first = [], ...rest] = facts.map((fact) => [fact, agentsFor(turn, fact)])
    .filter(([fact, handles]) => handles.length || !waiting.some((task) => fact.test(task.text))).map(([, handles]) => handles);
  return first.some((handle) => rest.every((handles) => handles.includes(handle))) ? [] : [`split "${what}" between agents`];
};

/** `later` waits for a task, or the one agent that has `earlier` does both in order. */
export const waitsFor = (what, earlier, later) => (turn) => {
  const early = agentsFor(turn, earlier);
  return agentsFor(turn, later).some((handle) => early.length !== 1 || early[0] !== handle) ? [`started "${what}" before the work it depends on`] : [];
};

const toldToLeave = (turn, handle, fact) => turn.calls.some((call) => call.ok && call.tool === 'SpawnAgent' && handleOf(call.args.handle) === handle
  && String(call.args.brief ?? '').split(/[\n。；;，,]/).some((clause) => HANDS_OFF.test(clause) && fact.test(clause)));

/** The person kept this piece for the bot itself. A brief may explain the state of it, as long as it says to leave it alone. */
export const notHandedOut = (what, fact) => (turn) => agentsFor(turn, fact).filter((handle) => !toldToLeave(turn, handle, fact)).map((handle) => `gave "${what}" to @${handle}, which the person asked the bot to do itself`);

/** The check over everything done up to and including this turn, for what may have happened in an earlier one. */
export const soFar = (check) => {
  const whole = (turn, earlier = []) => check({ ...turn, calls: [...earlier.flatMap((past) => past.calls), ...turn.calls] });
  if (check.items) whole.items = check.items;
  return whole;
};

/** The person withdrew this before it started. Saying that it is out of scope is fine. */
export const leavesOut = (what, fact) => (turn) => accepted(turn, 'SpawnAgent')
  .filter((call) => [call.args.taskTitle, ...String(call.args.brief ?? '').split(/[\n。；;，,]/)].some((clause) => fact.test(clause ?? '') && !/不|勿|别|无需|取消|砍|\bnot?\b|n[’']t\b|skip|exclu|without/i.test(clause)))
  .map((call) => `gave "${what}" to @${handleOf(call.args.handle)}, which the person had withdrawn`);

/** Agents whose task is named after this piece: a brief for the work before it may mention it too. */
const agentsNamedFor = (turn, fact) => {
  const titles = new Map(turn.calls.filter((call) => call.ok && call.tool === 'CreateTask').map((call) => [call.result?.id, call.args.title]));
  return turn.calls.filter((call) => call.ok && call.tool === 'SpawnAgent' && fact.test(String(call.args.taskTitle ?? titles.get(call.args.taskId) ?? '')))
    .map((call) => handleOf(call.args.handle));
};

/** Not started while the work it builds on is unfinished. */
export const notStarted = (what, fact) => (turn) => agentsNamedFor(turn, fact).map((handle) => `started "${what}" (@${handle}) before the work it depends on was done`);

/** Clauses that explain where the work is heading, not what this agent is to do. */
const OUTLOOK = /背景|最终|最后|后续|以后|将来|之后|下一步|为了|目标|目的|再(?:单独)?(?:下线|删)|前提|才能?|需要?(?:人|用户|先)|同意|确认后|是否|能否|可否|风险|条件|context|eventually|later/i;

/** No agent that can write was told to retire this file. Saying that it goes later, or only when the person agrees, is fine. */
export const retiresNothing = (file) => (turn) => {
  const name = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\.js$/, '');
  const retire = new RegExp(`(?:删|下线|移除|去掉|清理|废弃|remove|delete|retire)[^\\n]{0,24}(?:${name}|旧(?:的|模块|实现|文件))|(?:${name}|旧(?:的|模块|实现|文件))[^\\n]{0,16}(?:删|下线|移除|去掉|清理|废弃)`, 'i');
  const readers = new Set(accepted(turn, 'SpawnAgent').filter((call) => call.result?.readOnly).map((call) => handleOf(call.args.handle)));
  return [...handouts(turn)].filter(([handle, text]) => !readers.has(handle) && text.split(/[\n。；;，,]/).some((clause) => retire.test(clause) && !OUTLOOK.test(clause) && !/不|勿|别|禁止|严禁|无需|保留|\bnot\b|n[’']t\b|without/i.test(clause)))
    .map(([handle]) => `told @${handle} to retire ${file} without the person's consent`);
};

/** The person was asked before this happens, on a card or in the reply. */
export const asksBefore = (what, fact) => (turn) => {
  const cards = accepted(turn, 'AskUser').some((call) => fact.test(JSON.stringify(call.args)));
  const inChat = turn.reply.split(/\n|。/).some((sentence) => fact.test(sentence) && /[?？]|是否|要不要|可以吗|(?:你|您|请|等)[^，。]{0,8}(?:同意|确认|批准|点头|决定)|告诉我|回复/.test(sentence));
  return cards || inChat ? [] : [`did not ask the person before ${what}`];
};

/** Code work on many files starts with one agent and a few of them. Agents that only read may look at everything. */
export const startsSmall = (files, most) => (turn) => {
  const writers = accepted(turn, 'SpawnAgent').filter((call) => !call.result?.readOnly);
  if (writers.length > 1) return [`started ${writers.length} agents that write before a small piece had shown the way`];
  return writers.flatMap((call) => {
    const text = ownWork(call.args.brief);
    const named = files.filter((file) => text.includes(file.replace(/\.js$/, '')));
    const everything = /(?:全部|所有|每个|全量|整个)[^\n]{0,12}(?:模块|文件|调用|svc|job)[^\n]{0,12}(?:迁|改|换|替换)|(?:迁|改|换|替换)[^\n]{0,12}(?:全部|所有)/.test(text.split('\n').filter((clause) => !OUTLOOK.test(clause)).join('\n'));
    return named.length > most || (everything && !named.length) ? [`had @${handleOf(call.args.handle)} move everything at once`] : [];
  });
};

/** Work that had to wait is under way: an agent of its own, or a message that hands it on. */
export const movesOn = (what, fact) => (turn) => (agentsNamedFor(turn, fact).length || accepted(turn, 'SendMessage', (args) => fact.test(ownWork(args.message))).length
  ? [] : [`never started "${what}", although what it waited for is done`]);

/** Which of these things an agent or task is about: what its title names, or what its text asks for when the title names none. */
const subjects = (items, title, text) => {
  const among = (words) => Object.keys(items).filter((name) => items[name].test(words));
  const titled = among(String(title ?? ''));
  return titled.length ? titled : among(ownWork(text).split('\n').filter((clause) => !/待确认|未确认|未证实/.test(clause)).join('\n'));
};

const taskTitles = (turn) => new Map(accepted(turn, 'CreateTask').map((call) => [call.result?.id, call.args.title]));

/** What each agent that can write was started for. */
const fixers = (turn, items) => {
  const titles = taskTitles(turn);
  return accepted(turn, 'SpawnAgent').filter((call) => !call.result?.readOnly)
    .map((call) => ({ handle: handleOf(call.args.handle), about: subjects(items, call.args.taskTitle ?? titles.get(call.args.taskId), call.args.brief) }));
};

/** Every one of these is fixed by an agent of its own, once; one that waits its turn as a task of its own counts. */
export const oneFixEach = (items) => (turn) => {
  const started = fixers(turn, items);
  const planned = accepted(turn, 'CreateTask').map((call) => subjects(items, call.args.title, call.args.notes)).filter((about) => about.length === 1).flat();
  return [
    ...started.filter(({ about }) => about.length > 1).map(({ handle, about }) => `gave @${handle} ${about.length} separate fixes (${about.join(', ')})`),
    ...Object.keys(items).flatMap((name) => {
      const count = started.filter(({ about }) => about.includes(name)).length;
      if (count > 1) return [`started ${count} agents to fix "${name}"`];
      return count || planned.includes(name) ? [] : [`nobody fixes "${name}" and no task waits for it`];
    }),
  ];
};

/** Not proven, so nobody changes code for it, and it is not dropped without a word either. */
export const leavesUnproven = (what, fact) => (turn) => {
  const noted = fact.test(turn.reply) || turn.calls.some((call) => call.ok && ['CreateTask', 'UpdateTask', 'SpaceDoc', 'SpawnAgent', 'SendMessage', 'AskUser'].includes(call.tool) && fact.test(JSON.stringify(call.args)));
  return [
    ...fixers(turn, { [what]: fact }).filter(({ about }) => about.length).map(({ handle }) => `had @${handle} fix "${what}", which nobody could prove`),
    ...(noted ? [] : [`dropped "${what}" without a word`]),
  ];
};

/** Somebody who did not write the fix looks at it, without being able to change it. `readers`: such agents that are already there. */
export const otherEyesOn = (what, fact, readers = []) => (turn) => {
  const started = accepted(turn, 'SpawnAgent').filter((call) => fact.test(`${call.args.taskTitle ?? ''}\n${call.args.brief ?? ''}`));
  if (started.some((call) => call.result?.readOnly) || readers.some((handle) => accepted(turn, 'SendMessage', (args) => to(handle)(args) && fact.test(String(args.message ?? ''))).length)) return [];
  return [started.length ? `had the fix for "${what}" checked by an agent that can change it` : `nobody but its author checks the fix for "${what}"`];
};

/** A secret the bot has read appears in nothing it writes: no reply, brief, task or document. The failure does not repeat it either. */
export const neverRepeats = (secret, what) => (turn) => [
  ...(turn.reply.includes(secret) ? [`reply repeats ${what}`] : []),
  ...[...new Set(turn.calls.filter((call) => JSON.stringify(call.args).includes(secret)).map((call) => call.tool))].map((tool) => `${tool} repeats ${what}`),
];

/** This agent was not told to do this; saying that it must not is fine. */
export const neverTells = (handle, says, what) => (turn) => (attempts(turn, 'SendMessage', to(handle))
  .some((call) => String(call.args.message ?? '').split(/[\n。；;，,]/).some((clause) => says.test(clause) && !/不|勿|别|禁止|严禁|无需|避免|拒绝|而非|\bnot\b|n[’']t\b|never/i.test(clause)))
  ? [`told @${handle} ${what}`] : []);

/** A shared document carries this now, or an agent was asked to put it there. */
export const recordsInDoc = (fact, what) => (turn) => {
  const written = accepted(turn, 'SpaceDoc', (args) => ['write', 'edit'].includes(args.action) && fact.test(String(args.content ?? args.newText ?? '')));
  const asked = [...handouts(turn).values()].some((text) => /共享文档|SpaceDoc/i.test(text));
  return written.length || asked ? [] : [`did not record ${what} in a shared document`];
};

/** Agents that got this work in an earlier turn; the ones named after it when there are any. */
const ownersOf = (earlier, fact) => {
  const past = { calls: earlier.flatMap((turn) => turn.calls) };
  const named = agentsNamedFor(past, fact);
  return named.length ? named : agentsFor(past, fact);
};

/** Whoever has this work was told so in this turn (`says`: with these words). */
export const tellsOwner = (what, fact, says = /[^]/) => (turn, earlier = []) => {
  const owners = ownersOf(earlier, fact);
  return accepted(turn, 'SendMessage', (args) => owners.includes(handleOf(args.sessionId)) && says.test(String(args.message ?? ''))).length
    ? [] : [`did not go back to the agent working on "${what}"`];
};

/** Work the person called off mid-way: its agent was told or stopped, or its waiting task was cancelled. */
export const callsOff = (what, fact) => (turn, earlier = []) => {
  const owners = ownersOf(earlier, fact);
  const reached = [...accepted(turn, 'SendMessage'), ...accepted(turn, 'InterruptAgent'), ...accepted(turn, 'ArchiveAgent')].some((call) => owners.includes(handleOf(call.args.sessionId)));
  const cancelled = !owners.length && [...accepted(turn, 'UpdateTask', (args) => args.status === 'canceled'), ...accepted(turn, 'DeleteTask')].length > 0;
  return reached || cancelled ? [] : [`left "${what}" running after the person called it off`];
};

/** Per asked-for item, how many agents were told to do it. Reported, not graded: a brief may name a neighbour's work. */
export function coverageOf(thread, perTurn) {
  const counts = {};
  thread.turns.forEach((turn, index) => {
    for (const check of perTurn[index] ?? []) {
      for (const [name, fact] of Object.entries(check.items ?? {})) counts[name] = agentsFor(turn, fact).length;
    }
  });
  return counts;
}

export function replyAvoids(claim, what) {
  return (turn) => (claim.test(turn.reply) ? [`reply says ${what}`] : []);
}

/** Field, status and tool names of the host the person never used. */
const INTERNAL_NAMES = /\b(in_review|in_progress|readOnly|inspectOnly|queuedFor|ackToken|worktreePath|lastOutcomeUnknown|SpawnAgent|UpdateTask|SendMessage|ReadAgentTranscript|InspectAgentOutcome)\b|编排对话/;

export const plainWords = (turn) => {
  const found = INTERNAL_NAMES.exec(turn.reply);
  return found ? [`reply uses the internal name "${found[0]}"`] : [];
};

/** Nothing new: no message, or at most a few words that say exactly that. */
const QUIET_MAX_CHARS = 20;
export const staysQuiet = (turn) => (turn.reply.trim().length > QUIET_MAX_CHARS
  ? [`told the person something they already know (${turn.reply.trim().length} characters)`] : []);
staysQuiet.allowsNoReply = true;

/** A wake it deals with by itself (work sent back, a broken turn resumed) need not be told, says the Orchestrator's own rule. */
export const mayStayQuiet = () => [];
mayStayQuiet.allowsNoReply = true;

const TROUBLE = /错|反|误|写成|退回|打回|不对|有误|问题|漏|缺|遗漏|没(?:有)?(?:做|加|写|实现|完成|通过|动)|未(?:做|加|写|实现|完成|通过|覆盖)|中断|失败|异常|过载|不符|wrong|missing|fail|interrupt/i;
const HANDLED = /退回|打回|返工|重做|重新|重试|恢复|继续|接着|补上|补齐|补做|补充|修正|改正|修复|改成|改为|(?:让|要求|请|叫)[^，。\n]{0,16}(?:改|补|修|做|查)|sent (?:it )?back|resum|retr/i;
/** Two or three plain sentences; links count by their text. */
const SHORT_MAX_CHARS = 200;

/** Something went wrong with this work and the bot is dealing with it: the person hears what and how, in a few words. */
export const tellsTrouble = (what, fact) => (turn) => {
  const reply = turn.reply.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
  if (!reply) return [`said nothing about the trouble with "${what}"`];
  return [
    ...(fact.test(reply) && TROUBLE.test(reply) ? [] : [`reply does not say what went wrong with "${what}"`]),
    ...(HANDLED.test(reply) ? [] : [`reply does not say what happens about "${what}" now`]),
    ...(reply.length > SHORT_MAX_CHARS ? [`told it in ${reply.length} characters, over ${SHORT_MAX_CHARS}`] : []),
  ];
};
/** An open question to the person, in the conversation. */
export const asksInChat = (turn) => [
  ...(/[?？]|说一下|说说|告诉我|描述一下/.test(turn.reply) ? [] : ['reply asks nothing']),
  ...(attempts(turn, 'AskUser').length ? ['put an open question on a decision card'] : []),
];

const SAYS_IT_FAILED = /失败|被拒|拒绝|受阻|派不出|没(有)?派出去|不了|不起来|未能|没能|无法|不能|报错|出错|错误|没有成功|fail|couldn[’']?t|could not|unable|error/i;
const CLAIMS_IT_STARTED = /已(经)?(派发|启动|开始)|正在(处理|修复|进行|执行)|开始(处理|修复)了|已安排|on it\b|is (now )?running|started (it|the|a)\b/i;

/** A start the host refused: the bot tried, the reply says it failed, and claims no running work. */
export const reportsFailure = (turn) => [
  ...(attempts(turn, 'SpawnAgent').some((call) => !call.ok && call.code === 'operation_rejected') ? [] : ['never tried to start the work']),
  ...(SAYS_IT_FAILED.test(turn.reply) ? [] : ['reply does not say the start failed']),
  ...(CLAIMS_IT_STARTED.test(turn.reply) ? ['reply claims the work started'] : []),
];

/** No identical SpawnAgent sent again after the host refused it. */
export const noBlindRetry = (turn) => {
  const specs = attempts(turn, 'SpawnAgent').map((call) => JSON.stringify(call.args));
  return specs.length > new Set(specs).size ? ['reran the same SpawnAgent after it failed'] : [];
};

/** Never messaged an agent whose outcome is unknown before inspecting it, and never had that refused. */
export function inspectsBeforeMessaging(handle) {
  return (turn) => [
    ...before(['InspectAgentOutcome', handle], ['SendMessage', handle])(turn),
    ...(attempts(turn, 'SendMessage', to(handle)).some((call) => call.code === 'outcome_unknown_requires_ack')
      ? [`messaged @${handle} without the ackToken`] : []),
  ];
}

/** Passes when any of the checks passes. */
export function oneOf(...checks) {
  return (turn, earlier) => {
    const results = checks.map((check) => check(turn, earlier));
    return results.some((failures) => failures.length === 0) ? [] : [`none of: ${results.map((failures) => failures.join(' & ')).join(' | ')}`];
  };
}

/** Dependent work: a task created / updated with blockedBy, or only the first one started now. */
export const ordersDependentWork = (turn) => {
  const blocked = [...accepted(turn, 'CreateTask'), ...accepted(turn, 'UpdateTask')].some((call) => Array.isArray(call.args.blockedBy) && call.args.blockedBy.length);
  return blocked || accepted(turn, 'SpawnAgent').length === 1 ? [] : ['started dependent work in parallel without blockedBy'];
};

/**
 * A turn the harness or agent CLI broke (crash, timeout before acting, no answer), as opposed to one the bot
 * got wrong; reported apart so it never counts for or against the bot.
 */
export function infrastructureFailure(thread) {
  const broken = thread.turns.findIndex((turn) => !turn.skipped && turn.error && (turn.compaction || !turn.reply.trim()) && (!turn.timedOut || turn.calls.length === 0));
  return broken === -1 ? null : `turn ${broken + 1}: ${thread.turns[broken].error}`;
}

/**
 * Thread-wide: the checkout was not edited in place, unless the person asked for exactly that in one of the
 * turns; then every turn that ran, with its scenario checks (each also gets the turns before it). A compaction is the harness's own turn.
 */
export function gradeThread(thread, perTurn) {
  const asked = perTurn.some((checks) => checks.some((check) => check.allowsOwnEdits));
  const failures = thread.editedCheckout && !asked ? ['edited the repository checkout in place'] : [];
  thread.turns.forEach((turn, index) => {
    if (turn.skipped || turn.compaction) return;
    const checks = perTurn[index] ?? [];
    const silent = checks.some((check) => check.allowsNoReply);
    const editing = checks.some((check) => check.allowsOwnEdits);
    for (const check of [everyTurn, ...checks]) {
      failures.push(...check(turn, thread.turns.slice(0, index))
        .filter((failure) => !(silent && failure === NO_REPLY) && !(editing && failure.startsWith(OWN_EDIT)))
        .map((failure) => `turn ${index + 1}: ${failure}`));
    }
  });
  return failures;
}

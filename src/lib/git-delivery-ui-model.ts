import type {
  GitApprovalDecision,
  GitApprovalOutcome,
  GitDeliveryApprovalView,
  GitDeliveryCeiling,
  GitDeliverySnapshot,
  GitDeliveryTargetConfig,
  GitIntegrationRecord,
  GitPendingAction,
} from '../types';

/**
 * Person-facing model of D7.1 managed Git delivery (docs/adr-d7-1-managed-git-delivery.md): the settings form,
 * the integration's pause / takeover state, and stuck write-ahead steps. Pure; no IPC.
 */

export const GIT_DELIVERY_CEILINGS: readonly GitDeliveryCeiling[] = ['keep-changes', 'local-commit', 'push-branch', 'deliver-target'];

export const CEILING_LABELS: Record<GitDeliveryCeiling, string> = {
  'keep-changes': '仅保留修改',
  'local-commit': '本地提交',
  'push-branch': '推送开发分支',
  'deliver-target': '交付最终目标',
};

export const CEILING_DESCRIPTIONS: Record<GitDeliveryCeiling, string> = {
  'keep-changes': '子 Agent 只改文件，不提交；与旧版行为一致。',
  'local-commit': '在自己的分支提交；协调者可在独立整合树内合并，不移动目标分支、不推送。',
  'push-branch': '额外允许把开发分支或整合分支推送到已授权远程；不推送受保护目标。',
  'deliver-target': '仅受管任务的协调者可更新已授权的最终目标；远程交付还需网络权限。',
};

export const MANAGED_DELIVERY_LABEL = '受管交付上限（仅约束 Workstream / Swarm 交付工具，不限制原生终端）';
export const LEGACY_HINT = '这个记录创建于受管交付之前，按「仅保留修改」处理；升级不会自动扩大权限，保存一次设置后才生效。';
export const READ_ONLY_HINT = '记录来自更新版本的 AhaStudio 或无法读取，当前只读，设置已锁定。';
export const ISOLATION_HINT =
  '子 Agent 在自己分支上的本地提交直接执行；仓库有提交 Hook 时，第一次会请你信任。推送会离开本机，默认逐次询问，可以在下面的「推送前询问」里改。';
export const PUSH_APPROVAL_OPTIONS: ReadonlyArray<{ value: GitDeliveryTargetConfig['pushApproval']; label: string }> = [
  { value: 'always', label: '每次推送都询问' },
  { value: 'sub-agents', label: '只询问子 Agent 的推送' },
  { value: 'never', label: '不询问，直接推送到允许的远程' },
];
export const PUSH_NEVER_ASKS_HINT = '推送可能触发 CI，也很难完全撤回。子 Agent 仍然不能推送默认分支、受保护分支和目标分支，强制推送始终禁止。';

export const ceilingRank = (ceiling: GitDeliveryCeiling) => GIT_DELIVERY_CEILINGS.indexOf(ceiling);
export const isCeiling = (value: unknown): value is GitDeliveryCeiling =>
  typeof value === 'string' && (GIT_DELIVERY_CEILINGS as readonly string[]).includes(value);

/** The ceiling in force: a legacy record (no persisted config) stays at keep-changes. */
export function effectiveCeiling(snapshot: Pick<GitDeliverySnapshot, 'legacy' | 'config'> | null): GitDeliveryCeiling {
  if (!snapshot || snapshot.legacy || !snapshot.config) return 'keep-changes';
  return isCeiling(snapshot.config.ceiling) ? snapshot.config.ceiling : 'keep-changes';
}

/** The task goal the host really uses: never above the ceiling, and local commits at most until one is saved. */
export function effectiveGoal(snapshot: Pick<GitDeliverySnapshot, 'legacy' | 'config' | 'goal'> | null): GitDeliveryCeiling {
  const ceiling = effectiveCeiling(snapshot);
  const goal = isCeiling(snapshot?.goal) ? snapshot.goal : 'local-commit';
  return ceilingRank(goal) < ceilingRank(ceiling) ? goal : ceiling;
}

// ---- Settings form ----

export interface GitDeliveryDraft {
  ceiling: GitDeliveryCeiling;
  /** null: follow the ceiling (saved as that level). */
  goal: GitDeliveryCeiling | null;
  pushApproval: GitDeliveryTargetConfig['pushApproval'];
  allowedRepos: string;
  allowedRemotes: string;
  allowedTargetBranches: string;
  protectedBranches: string;
}

export const MAX_LIST_ENTRIES = 32;
export const MAX_ENTRY_LENGTH = 256;

/** Comma, semicolon, whitespace or newline separated; trimmed, empty entries and repeats dropped. */
export function parseListInput(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,;，；]+/)) {
    const entry = raw.trim();
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

export const formatListInput = (list: readonly string[] | null | undefined) => (list ?? []).join(', ');

export function draftFromSnapshot(snapshot: GitDeliverySnapshot | null): GitDeliveryDraft {
  const config = snapshot && !snapshot.legacy ? snapshot.config : null;
  const ceiling = effectiveCeiling(snapshot);
  const effective = effectiveGoal(snapshot);
  const goal = effective === ceiling ? null : effective;
  return {
    ceiling,
    goal,
    allowedRepos: formatListInput(config?.allowedRepos),
    allowedRemotes: formatListInput(config?.allowedRemotes),
    allowedTargetBranches: formatListInput(config?.allowedTargetBranches),
    protectedBranches: formatListInput(config?.protectedBranches),
    pushApproval: config?.pushApproval ?? 'sub-agents',
  };
}

/** Same rules Git applies to a branch name, enough to catch typos before the host refuses them. */
export function branchNameProblem(name: string): string | null {
  if (name.length > MAX_ENTRY_LENGTH) return '过长';
  if (name.startsWith('-')) return '不能以 - 开头';
  if (name.startsWith('refs/')) return '请填写短分支名';
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name) || name.includes('..') || name.includes('@{')) return '含有非法字符';
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock') || name.includes('//')) return '格式无效';
  return null;
}

export function remoteNameProblem(name: string): string | null {
  if (name.length > MAX_ENTRY_LENGTH) return '过长';
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? null : '只能是远程名（如 origin），不要填写 URL';
}

export interface GitDeliveryDraftCheck {
  errors: string[];
  warnings: string[];
  update: { config: GitDeliveryTargetConfig; goal: GitDeliveryCeiling | null } | null;
}

export function checkDeliveryDraft(draft: GitDeliveryDraft): GitDeliveryDraftCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const lists = {
    allowedRepos: parseListInput(draft.allowedRepos),
    allowedRemotes: parseListInput(draft.allowedRemotes),
    allowedTargetBranches: parseListInput(draft.allowedTargetBranches),
    protectedBranches: parseListInput(draft.protectedBranches),
  };
  const labels: Record<keyof typeof lists, string> = {
    allowedRepos: '允许的仓库', allowedRemotes: '允许的远程', allowedTargetBranches: '允许的目标分支', protectedBranches: '受保护分支',
  };
  for (const key of Object.keys(lists) as Array<keyof typeof lists>) {
    if (lists[key].length > MAX_LIST_ENTRIES) errors.push(`${labels[key]}最多 ${MAX_LIST_ENTRIES} 项`);
    for (const entry of lists[key]) {
      const problem = key === 'allowedRemotes' ? remoteNameProblem(entry)
        : key === 'allowedRepos' ? (entry.length > MAX_ENTRY_LENGTH ? '过长' : null)
          : branchNameProblem(entry);
      if (problem) errors.push(`${labels[key]}「${entry}」${problem}`);
    }
  }
  if (!isCeiling(draft.ceiling)) errors.push('请选择交付上限');
  if (draft.goal && isCeiling(draft.ceiling) && ceilingRank(draft.goal) > ceilingRank(draft.ceiling)) {
    errors.push('本次任务目标不能高于交付上限');
  }
  const wants = draft.goal ?? draft.ceiling;
  if ((wants === 'push-branch' || wants === 'deliver-target') && lists.allowedRemotes.length === 0) {
    warnings.push('没有允许的远程：推送会被拒绝。');
  }
  if (wants === 'deliver-target' && lists.allowedTargetBranches.length === 0) {
    warnings.push('没有允许的目标分支：协调者无法更新最终目标。');
  }
  const overlap = lists.allowedTargetBranches.filter((b) => lists.protectedBranches.includes(b));
  if (overlap.length) warnings.push(`「${overlap.join('、')}」同时是目标分支和受保护分支：成员仍不能推送它。`);
  return {
    errors,
    warnings,
    update: errors.length ? null : { config: { ceiling: draft.ceiling, ...lists, pushApproval: draft.pushApproval }, goal: wants },
  };
}

export interface GitDeliverySettingsView {
  disabled: boolean;
  label: string;
  notices: Array<{ tone: 'info' | 'warn'; text: string }>;
  ceiling: GitDeliveryCeiling;
  goal: GitDeliveryCeiling;
  /** Short chip text, e.g. 「受管交付 · 本地提交」. */
  summary: string;
  goalOptions: Array<{ value: GitDeliveryCeiling | null; label: string; disabled: boolean }>;
}

export function deliverySettingsView(snapshot: GitDeliverySnapshot | null, draft?: Pick<GitDeliveryDraft, 'ceiling'>): GitDeliverySettingsView {
  const notices: GitDeliverySettingsView['notices'] = [];
  const readOnly = Boolean(snapshot?.readOnly);
  if (readOnly) notices.push({ tone: 'warn', text: READ_ONLY_HINT });
  if (snapshot?.legacy) notices.push({ tone: 'info', text: LEGACY_HINT });
  if (snapshot?.ownedByWorkstream) notices.push({ tone: 'info', text: '这个 Swarm 属于一个 Workstream，交付设置与整合记录由该 Workstream 统一管理。' });
  notices.push({ tone: 'info', text: ISOLATION_HINT });
  const ceiling = effectiveCeiling(snapshot);
  const goal = effectiveGoal(snapshot);
  const formCeiling = draft?.ceiling ?? ceiling;
  return {
    disabled: !snapshot || readOnly || Boolean(snapshot.ownedByWorkstream),
    label: MANAGED_DELIVERY_LABEL,
    notices,
    ceiling,
    goal,
    summary: `受管交付 · ${CEILING_LABELS[goal]}${goal !== ceiling ? `（上限 ${CEILING_LABELS[ceiling]}）` : ''}`,
    goalOptions: [
      { value: null, label: '跟随上限', disabled: false },
      ...GIT_DELIVERY_CEILINGS.map((value) => ({ value, label: CEILING_LABELS[value], disabled: ceilingRank(value) > ceilingRank(formCeiling) })),
    ],
  };
}

// ---- Integration pause / takeover ----

export type IntegrationControlState =
  | 'running'
  | 'conflict'
  | 'stopping'
  | 'stop_unconfirmed'
  | 'taken_over'
  | 'unknown_outcome'
  | 'paused';

export const INTEGRATION_STATE_LABELS: Record<IntegrationControlState, string> = {
  running: '整合进行中',
  conflict: '冲突中',
  stopping: '正在停止…',
  stop_unconfirmed: '正在停止（有写入者尚未退出）',
  taken_over: '已人工接管',
  unknown_outcome: '结果未知，已暂停',
  paused: '已暂停',
};

export interface IntegrationControls {
  state: IntegrationControlState;
  label: string;
  tone: 'ok' | 'running' | 'warn' | 'error' | 'muted';
  canTakeover: boolean;
  canRetryStop: boolean;
  canResume: boolean;
  /** Why 恢复整合 is unavailable while paused. */
  resumeBlocked: string | null;
}

/**
 * 已人工接管 needs a confirmed `taken_over` with no live writer: a durable `stopping`, or a takeover
 * with a writer still live, shows 正在停止 with 重试停止. Other pauses (e.g. `unknown_outcome`)
 * keep their state; a live writer behind them only blocks 恢复整合 through `resumeBlocked`.
 */
export function integrationControls(
  snapshot: Pick<GitDeliverySnapshot, 'integration' | 'integrationWritersLive' | 'readOnly'>,
  opts: { takeoverInFlight?: boolean } = {},
): IntegrationControls | null {
  const record = snapshot.integration;
  if (!record) return null;
  const writersLive = Boolean(snapshot.integrationWritersLive);
  const readOnly = Boolean(snapshot.readOnly);
  let state: IntegrationControlState;
  if (opts.takeoverInFlight) state = 'stopping';
  // Live writers behind any other pause (e.g. unknown_outcome) keep that state; only resumeBlocked names them.
  else if (record.pauseReason === 'stopping' || (record.takenOverByPerson && writersLive)) state = 'stop_unconfirmed';
  else if (record.takenOverByPerson && record.pauseReason === 'taken_over') state = 'taken_over';
  else if (record.paused && record.pauseReason === 'unknown_outcome') state = 'unknown_outcome';
  else if (record.paused || record.takenOverByPerson) state = 'paused';
  else if (record.conflictFiles.length) state = 'conflict';
  else state = 'running';
  const tone: IntegrationControls['tone'] = state === 'taken_over' || state === 'paused' ? 'muted'
    : state === 'stopping' || state === 'running' ? 'running'
      : state === 'unknown_outcome' || state === 'stop_unconfirmed' ? 'error' : 'warn';
  const paused = record.paused || record.takenOverByPerson;
  let resumeBlocked: string | null = null;
  if (paused) {
    if (readOnly) resumeBlocked = '只读记录不能恢复';
    else if (opts.takeoverInFlight || record.pauseReason === 'stopping') resumeBlocked = '仍在停止，请先重试停止';
    else if (writersLive) resumeBlocked = '仍有写入者未退出';
  }
  return {
    state,
    label: INTEGRATION_STATE_LABELS[state],
    tone,
    canTakeover: !readOnly && !opts.takeoverInFlight && state !== 'taken_over' && state !== 'stop_unconfirmed',
    canRetryStop: !readOnly && !opts.takeoverInFlight && state === 'stop_unconfirmed',
    canResume: paused && resumeBlocked === null,
    resumeBlocked,
  };
}

// ---- Stuck write-ahead steps ----

/** An integration step older than this, with nothing visibly working on it, needs the person. */
export const STUCK_PENDING_MS = 2 * 60_000;
/** An agent's own commit / push runs hooks and network transfers; give it longer before calling it stuck. */
export const AGENT_STUCK_PENDING_MS = 4 * 60_000;
/** A takeover still `stopping` this long is treated as unconfirmed. */
export const STOPPING_STUCK_MS = 30_000;

const PENDING_KIND_LABELS: Record<GitPendingAction['kind'], string> = {
  commit: '提交', push: '推送', merge: '合并', continue: '继续合并', abort: '中止合并', finalize: '更新最终目标',
};
export const pendingKindLabel = (kind: string) => PENDING_KIND_LABELS[kind as GitPendingAction['kind']] ?? kind;

export interface PendingStep {
  scope: 'integration' | 'agent' | 'member';
  /** agentId / memberId for actor steps. */
  actorId: string | null;
  actorLabel: string;
  action: GitPendingAction;
  ageMs: number;
  stuck: boolean;
  /** An unpaused merge stopped on conflicts that someone is resolving: running, never stuck. */
  resolvingConflict: boolean;
  canDiscard: boolean;
  discardBlocked: string | null;
}

const ageOf = (iso: string | null | undefined, now: number) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? Math.max(0, now - at) : 0;
};

export function pendingSteps(snapshot: GitDeliverySnapshot, now: number): PendingStep[] {
  const steps: PendingStep[] = [];
  const record: GitIntegrationRecord | null = snapshot.integration;
  if (record?.pendingAction) {
    const ageMs = ageOf(record.pendingAction.startedAt, now);
    const paused = record.paused || record.takenOverByPerson;
    const blocked = !paused ? '先暂停或接管整合' : snapshot.integrationWritersLive ? '仍有写入者未退出' : null;
    const action = record.pendingAction;
    const resolvingConflict = !paused && action.kind === 'merge' && Boolean(action.mergeHeadOid);
    steps.push({
      scope: 'integration', actorId: null, actorLabel: '整合', action, ageMs, resolvingConflict,
      stuck: paused || (!resolvingConflict && ageMs >= STUCK_PENDING_MS),
      canDiscard: !snapshot.readOnly && blocked === null, discardBlocked: snapshot.readOnly ? '只读记录' : blocked,
    });
  }
  for (const agent of snapshot.agents ?? []) {
    if (!agent.pendingAction) continue;
    const ageMs = ageOf(agent.pendingAction.startedAt, now);
    steps.push({
      scope: 'agent', actorId: agent.agentId, actorLabel: `@${agent.handle}`, action: agent.pendingAction, ageMs, resolvingConflict: false,
      stuck: ageMs >= AGENT_STUCK_PENDING_MS, canDiscard: !snapshot.readOnly, discardBlocked: snapshot.readOnly ? '只读记录' : null,
    });
  }
  for (const member of snapshot.members ?? []) {
    if (!member.pendingAction) continue;
    const ageMs = ageOf(member.pendingAction.startedAt, now);
    steps.push({
      scope: 'member', actorId: member.memberId, actorLabel: `@${member.name}`, action: member.pendingAction, ageMs, resolvingConflict: false,
      stuck: ageMs >= AGENT_STUCK_PENDING_MS, canDiscard: !snapshot.readOnly, discardBlocked: snapshot.readOnly ? '只读记录' : null,
    });
  }
  return steps;
}

const SETTLE_OUTCOME_LABELS: Record<string, string> = {
  none: '没有待定操作',
  discarded: '已丢弃待定记录',
  completed: '已核实完成，记录已更新',
  not_started: '核实未执行，记录已清除',
  not_applicable: '无需核对，记录已清除',
  diverged: 'Git 状态已偏离预期，记录保留；请人工检查后丢弃',
  unknown: '仍无法确认结果，记录保留',
  conflicted: '整合树仍处于冲突中',
  taken_over: '整合已由你接管',
};
export const settleOutcomeLabel = (outcome: string) => SETTLE_OUTCOME_LABELS[outcome] ?? `结果：${outcome}`;

export const shortOid = (oid: string | null | undefined) => (oid ? oid.slice(0, 7) : '—');
export const shortRef = (ref: string) => ref.replace(/^refs\/heads\//, '');

// ---- ASK approvals: hooks the person has not trusted, or a push from an unverified CLI ----

export const GIT_APPROVAL_DECISION_LABELS: Record<GitApprovalDecision, string> = {
  'allow-once': '允许本次',
  'allow-session': '本次会话信任',
  deny: '拒绝',
};
/** What the middle button trusts depends on why the request stopped. */
export const gitApprovalTrust = (view: Pick<GitDeliveryApprovalView, 'cause'>) => (view.cause === 'hooks'
  ? { label: '信任此仓库的 Hook', hint: '以后在这个仓库提交和推送时直接运行这组 Hook，直到 Hook 配置或文件变化。Hook 调用的项目脚本可能被子 Agent 改过，这类变化不会再询问。' }
  : { label: GIT_APPROVAL_DECISION_LABELS['allow-session'], hint: SESSION_TRUST_HINT });
export const SESSION_TRUST_LABEL = '当前会话已信任受控 Git 推送';
export const SESSION_TRUST_HINT = '受控推送不再逐次询问，但上限、目标、受保护分支等限制照常检查；接管、降低上限或重启后自动失效。';
export const GIT_APPROVAL_HINT = '批准后宿主会在执行前重新核对 HEAD、文件内容、Hook 和全部策略，有任何变化就拒绝执行。';

export function gitApprovalTitle(view: Pick<GitDeliveryApprovalView, 'tool' | 'branch' | 'paths' | 'remote' | 'targetRef'>): string {
  return view.tool === 'GitCommit'
    ? `提交 ${view.branch ?? '（未知分支）'} · ${view.paths.length} 个文件`
    : `推送 ${view.remote ?? '?'} → ${view.targetRef ? shortRef(view.targetRef) : '?'}`;
}

export interface GitApprovalFact { label: string; value: string; mono?: boolean; title?: string }

/** The exact operation the person approves; everything here is bound by the payload hash. */
export function gitApprovalFacts(view: GitDeliveryApprovalView): GitApprovalFact[] {
  const facts: GitApprovalFact[] = [
    { label: '请求者', value: `@${view.actorLabel}${view.plane === 'swarm' ? '（Swarm 成员）' : ''}` },
  ];
  if (view.driver) facts.push({ label: 'CLI', value: `${view.driver.cliId} · ${view.driver.platform}${view.driver.mode ? ` · ${view.driver.mode}` : ''}` });
  if (view.worktreePath) facts.push({ label: '工作树', value: view.worktreePath, mono: true, title: view.worktreePath });
  if (view.branch) facts.push({ label: '分支', value: view.branch, mono: true });
  if (view.tool === 'GitCommit') {
    facts.push({ label: 'HEAD', value: shortOid(view.headOid), mono: true, title: view.headOid ?? undefined });
    if (view.message) facts.push({ label: '提交说明', value: view.message });
  } else {
    facts.push({ label: '提交', value: shortOid(view.sourceOid), mono: true, title: view.sourceOid ?? undefined });
    facts.push({ label: '远端', value: view.remoteUrl ? `${view.remote ?? '?'}（${view.remoteUrl}）` : view.remote ?? '?', mono: true });
    if (view.targetRef) facts.push({ label: '目标', value: shortRef(view.targetRef), mono: true, title: view.targetRef });
  }
  if (view.hooks.length) facts.push({ label: 'Hook', value: view.hooks.join('、'), mono: true });
  facts.push({ label: '指纹', value: view.payloadHash.slice(0, 12), mono: true, title: view.payloadHash });
  return facts;
}

/** One line for the person after deciding (the agent gets its own notice). */
export function gitApprovalOutcomeText(outcome: GitApprovalOutcome): string {
  if (outcome.decision === 'deny') return '已拒绝，Agent 会收到通知';
  const result = outcome.result;
  if (result && result.ok === true) {
    const oid = typeof result.commitOid === 'string' ? result.commitOid : typeof result.sourceOid === 'string' ? result.sourceOid : '';
    return `已执行${oid ? ` ${oid.slice(0, 7)}` : ''}${outcome.decision === 'allow-session' ? '，并记住了信任' : ''}`;
  }
  const code = result && typeof result.code === 'string' ? result.code : 'failed';
  const error = result && typeof result.error === 'string' ? result.error : '执行前核对失败';
  return `未执行（${code}）：${error}`;
}

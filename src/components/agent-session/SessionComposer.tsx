import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { webImageDrafts } from '../../lib/web-image-drafts';
import { VerifiedPageLink } from '../browser/VerifiedPageLink';
import { WebImageCards } from './WebImageCards';
import {
  ArrowUp, Check, ChevronDown, ChevronUp, Circle, CircleDot, Eye, FileText, GitBranch, Globe, ListTodo, Lock, MessageCircleQuestion, MoreHorizontal, ShieldAlert, ShieldX, Square, X } from 'lucide-react';
import { composerDrafts, type ComposerDraftAttachment } from '../../lib/composer-drafts';
import { appendDraftBlock } from '../../lib/composer-targets';
import { useBrainReceipt } from './BrainReceipt';
import { prepareImageForAttachment } from '../../lib/image-compression';
import { formatTokenCount, type PlanItem } from '../../lib/worker-timeline-model';
import type { UsageSummary } from '../../lib/usage-limits';
import { resolveTitleEdit } from '../../lib/session-title';
import { UsageLimitChip } from './UsageLimitChip';
import { ContextWatermarkChip, type ContextMaintenanceControl } from './ContextWatermarkChip';
import { BrainContextChip } from './BrainContextChip';
import { openBrainPanel } from '../../lib/brain-panel-events';
import { POLICY_LABELS, codexCatalogClient } from '../../lib/agent-session-client';
import { CODEX_CAPABILITIES, DRIVER_LABELS } from '../../lib/session-capabilities';
import {
  buildSlashCommandItems,
  isClearCommand,
  isBrainCommand,
  isBrainBoardMessage,
  BRAIN_LOCAL_NOTICE,
  isCompactCommand,
  isHistoryCommand,
  isWidgetCommand,
  isModelCommand,
  isUsageLimitsCommand,
  parseFeedbackCommand,
  parseGoalCommand,
  parseSwarmCommand,
  parseRenameCommand,
  resolveMenuActiveItemId,
  resolveSkillSourceKind,
  runsSlashCommandLocally,
  searchSkills,
  searchSlashCommandItems,
  type GoalCommandAction,
} from '../../lib/composer-slash-commands';
import {
  applyCompletion, detectTrigger, fileMention, isSameTrigger, removeTriggerRange, resolveModelChoice, skillMention,
  skillsInText, type ComposerTrigger,
} from '../../lib/composer-tokens';
import type {
  AgentDriverCapabilities, AgentDriverId, AgentQueuedMessage, AgentSessionGoal, AgentSessionInfo, AgentSessionPolicy, AgentTurnAttachment, CodexFileMatch,
  CodexModelOption, CodexSkillOption, SessionBrainContext, SessionContextUsage, WebImageDraft, WorkerTimelineItem,
} from '../../types';
import {
  FeedbackBanner, FreshSessionBanner, GoalBanner, UsageLimitsBanner, type FeedbackBannerState,
} from './ComposerBanners';
import { ComposerCatalogPanel } from './ComposerCatalogPanel';
import { ComposerCommandMenu, type ComposerSuggestion } from './ComposerCommandMenu';
import { useWidgets, useWorkstreamWidgets } from '../../lib/widget-client';
import { widgetMention } from '../../lib/widget-bridge';
import { ComposerContextMenu } from './ComposerContextMenu';
import { ComposerModelPicker } from './ComposerModelPicker';
import { ComposerPopover } from './ComposerPopover';
import { ComposerPermissionPicker, ComposerPolicyPicker, type ComposerPermissionControl } from './ComposerPolicyPicker';
import { ApprovalFacts } from './ApprovalFacts';
import { PERMISSION_CHOICE_LABELS, READ_ONLY_DESCRIPTION, READ_ONLY_LABEL, approvalCardText } from '../../lib/agent-permissions';
import { SessionQueue } from './SessionQueue';
import { useAgentSession } from './session-context';
import { LoadingSpinner } from '../ui';

type ApprovalItem = Extract<WorkerTimelineItem, { kind: 'approval' }>;

const COMPOSER_MAX_HEIGHT = 200;
const COMPOSER_PULSE_MS = 1400;

function ApprovalBanner({ item }: { item: ApprovalItem }) {
  const { onNotify, resolveApproval } = useAgentSession();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const decide = async (allow: boolean) => {
    if (!resolveApproval) return;
    setBusy(true);
    try {
      const denial = reason.trim() || 'Denied from Agent session';
      const res = await resolveApproval(item.approvalId, allow, allow ? undefined : denial);
      if (!res.ok) onNotify?.(res.error ?? '操作失败');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="asv-banner is-approval" role="group" aria-label="授权请求">
      <div className="asv-banner-head">
        <ShieldAlert size={14} />
        <span className="asv-banner-title">需要授权</span>
        <code className="asv-banner-tool">{item.tool || item.method}</code>
      </div>
      <ApprovalFacts item={item} variant="banner" />
      <div className="asv-banner-actions">
        <input
          className="asv-banner-input"
          placeholder="拒绝原因（可选）"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-label="拒绝原因"
        />
        <button type="button" className="asv-btn" disabled={busy} onClick={() => void decide(false)}>拒绝</button>
        <button type="button" className="asv-btn is-primary" disabled={busy} onClick={() => void decide(true)}>允许</button>
      </div>
    </div>
  );
}

/** The current step plan, docked at the top of the composer card; folds to its header and current step. */
function ComposerPlanDock({ plan }: { plan: PlanItem }) {
  const [open, setOpen] = useState(true);
  const done = plan.steps.filter((step) => step.status === 'completed').length;
  const current = plan.steps.find((step) => step.status === 'in_progress') ?? plan.steps.find((step) => step.status === 'pending');
  return (
    <div className="asv-plan-dock" data-open={open || undefined}>
      <button type="button" className="asv-plan-dock-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ListTodo size={13} aria-hidden="true" />
        <span className="asv-plan-dock-title">计划</span>
        <span className="asv-plan-dock-count">{done}/{plan.steps.length}</span>
        {!open && current && <span className="asv-plan-dock-current">{current.step}</span>}
        {open ? <ChevronDown size={13} className="asv-plan-dock-chevron" aria-hidden="true" /> : <ChevronUp size={13} className="asv-plan-dock-chevron" aria-hidden="true" />}
      </button>
      {open && (
        <ul className="asv-plan-dock-steps">
          {plan.steps.map((step, index) => (
            <li key={index} className={`is-${step.status}`}>
              {step.status === 'completed' ? <Check size={12} /> : step.status === 'in_progress' ? <CircleDot size={12} /> : <Circle size={12} />}
              <span>{step.step}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type AutoReviewDenial = NonNullable<AgentSessionInfo['autoReviewDenial']>;

/** Codex's auto review refused an action; the person may let that one action through once. */
function AutoReviewDenialBanner({ denial, onApprove }: { denial: AutoReviewDenial; onApprove?: (id: string) => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  const summary = approvalCardText(denial.summary, 2_000);
  const rationale = approvalCardText(denial.rationale, 2_000);
  return (
    <div className="asv-banner is-approval is-auto-review" role="group" aria-label="智能代审拒绝">
      <div className="asv-banner-head">
        <ShieldX size={14} />
        <span className="asv-banner-title">Codex 智能代审拒绝了一个操作</span>
      </div>
      {summary && <pre className="asv-banner-detail">{summary}</pre>}
      {rationale && <div className="asv-banner-note">理由：{rationale}</div>}
      <div className="asv-banner-actions">
        <span className="asv-banner-note asv-banner-grow">
          {denial.approvable ? '只放行这一次；之后的同类操作仍由智能代审判断。' : '这个操作无法单独放行，可以在对话里换一种做法。'}
        </span>
        {denial.approvable && onApprove && (
          <button
            type="button"
            className="asv-btn is-primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void onApprove(denial.id).finally(() => setBusy(false));
            }}
          >
            {busy ? '正在放行…' : '仍允许此操作'}
          </button>
        )}
      </div>
    </div>
  );
}

type DirectQuestion = AgentSessionInfo['pendingQuestions'][number];

/** Questions the agent asked through its own protocol; every question needs an answer before sending. */
function DirectQuestionBanner({ entry, onAnswer, providerLabel = 'Codex' }: {
  entry: DirectQuestion;
  onAnswer: (requestId: string, answers: Record<string, string[]> | null) => Promise<boolean>;
  providerLabel?: string;
}) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const answerFor = (id: string) => {
    const selected = picked[id] ?? [];
    const custom = other[id]?.trim();
    return custom && !selected.includes(custom) ? [...selected, custom] : selected;
  };
  const complete = entry.questions.every((question) => answerFor(question.id).length > 0);
  const submit = async (answers: Record<string, string[]> | null) => {
    setBusy(true);
    try {
      await onAnswer(entry.requestId, answers);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="asv-banner is-question" role="group" aria-label={`${providerLabel} 提问`}>
      <div className="asv-banner-head">
        <MessageCircleQuestion size={14} />
        <span className="asv-banner-title">{providerLabel} 在等你的答复</span>
      </div>
      {entry.questions.map((question) => {
        const selected = picked[question.id] ?? [];
        const toggle = (label: string) => {
          if (question.multiSelect) {
            setPicked((prev) => {
              const current = prev[question.id] ?? [];
              const next = current.includes(label) ? current.filter((item) => item !== label) : [...current, label];
              return { ...prev, [question.id]: next };
            });
            return;
          }
          setPicked((prev) => ({ ...prev, [question.id]: [label] }));
          setOther((prev) => (prev[question.id] ? { ...prev, [question.id]: '' } : prev));
        };
        return (
          <div key={question.id} className="asv-banner-qa">
            <div className="asv-banner-question">
              {question.header && <strong>{question.header}</strong>} {question.prompt}
              {question.multiSelect && <span className="asv-banner-note">（可多选）</span>}
            </div>
            {question.options.length > 0 && (
              <div className="asv-banner-options">
                {question.options.map((option, optionIndex) => {
                  const isSelected = selected.includes(option.label);
                  return (
                    <button key={`${optionIndex}:${option.label}`} type="button" title={option.description || undefined}
                      className={`asv-btn${isSelected ? ' is-primary' : ''}`}
                      aria-pressed={isSelected} disabled={busy}
                      onClick={() => toggle(option.label)}>
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}
            {question.allowOther && (
              <input className="asv-banner-input" placeholder={question.options.length ? '或输入其他答复' : '输入答复'}
                aria-label={`${question.header || question.prompt} 的答复`} disabled={busy}
                value={other[question.id] ?? ''}
                onChange={(event) => {
                  const value = event.target.value;
                  setOther((prev) => ({ ...prev, [question.id]: value }));
                  if (!question.multiSelect && value.trim()) {
                    setPicked((prev) => (prev[question.id]?.length ? { ...prev, [question.id]: [] } : prev));
                  }
                }} />
            )}
          </div>
        );
      })}
      <div className="asv-banner-actions">
        <span className="asv-strip-spacer" />
        <button type="button" className="asv-btn" disabled={busy} onClick={() => void submit(null)}>跳过</button>
        <button type="button" className="asv-btn is-primary" disabled={busy || !complete}
          onClick={() => void submit(Object.fromEntries(entry.questions.map((question) => [question.id, answerFor(question.id)])))}>
          答复
        </button>
      </div>
    </div>
  );
}

function Chip({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="asv-chip" title={title}>
      {icon}
      <span>{children}</span>
    </span>
  );
}


export interface SessionComposerProps {
  newChat?: boolean;
  alive: boolean;
  running: boolean;
  sending: boolean;
  steering?: boolean;
  interrupting: boolean;
  approvals: readonly ApprovalItem[];
  /** The newest turn's unfinished step plan, docked at the top of the composer. */
  plan?: PlanItem | null;
  readOnly?: boolean;
  /** The permission level, switchable between turns for direct sessions and live headless Workers. */
  policy?: AgentSessionPolicy;
  onPolicyChange?: (policy: AgentSessionPolicy) => void;
  /** Tiers the picker offers when there is no toolbar (headless Workers: their driver's own tiers). */
  policyChoices?: readonly AgentSessionPolicy[];
  /** Why the permission level cannot change, shown on the locked chip. */
  policyLockedReason?: string;
  /** Direct conversations on a 5-choice host: replaces the legacy `policy` picker. */
  permission?: ComposerPermissionControl;
  /** The latest Codex auto-review denial the person may approve once. */
  autoReviewDenial?: AutoReviewDenial | null;
  onApproveAutoReviewDenial?: (id: string) => Promise<boolean>;
  network?: boolean;
  onNetworkChange?: (network: boolean) => void;
  /** A control change is being saved. */
  controlsBusy?: boolean;
  directQuestions?: readonly DirectQuestion[];
  /** Who asked `directQuestions`; defaults to the toolbar's driver. */
  questionProviderLabel?: string;
  onAnswer?: (requestId: string, answers: Record<string, string[]> | null) => Promise<boolean>;
  /** The session is not running but sending a message resumes it. */
  resumable?: boolean;
  /** Replaces the ended-session line, e.g. while a terminal pane continues the conversation. */
  endedText?: string;
  /** Direct sessions take one turn at a time, so sending waits for the running turn. */
  direct?: boolean;
  /** Direct sessions: a message sent while a turn runs is queued for after it, listed above the input. */
  queue?: ComposerQueue;
  usage: { input: number; output: number; total: number } | null;
  /** The person's Codex usage limits; direct sessions only. */
  usageLimits?: UsageSummary | null;
  /** Context-window occupancy of the last model call; null while unknown. */
  contextUsage?: SessionContextUsage | null;
  /** Project memory the latest memory-loading turn carried (local view only). */
  brainContext?: SessionBrainContext | null;
  /** The model's own memory tool calls in the loaded turns. */
  memoryUse?: { reads: number; writes: number } | null;
  /** Workstream Orchestrators: compact / stateless rollover from the context chip. */
  contextMaintenance?: ContextMaintenanceControl;
  /** Direct sessions: model and effort, `/` slash commands, `$` skills, `@` files, attachments, and the plugin panel. */
  toolbar?: ComposerToolbar;
  /** Direct sessions only: slash command actions and inline command banners. */
  slash?: ComposerSlashControl;
  /** Keeps the unsent draft across tab switches (and its text across restarts) under this key. */
  draftKey?: string;
  /** Resolves true once the message was accepted, which clears the draft. */
  onSend: (text: string, attachments: AgentTurnAttachment[], options?: { freshContext?: boolean; webImages?: WebImageDraft[] }) => Promise<boolean>;
  onInterrupt: () => void;
  onSteer?: (text: string) => Promise<boolean>;
  handleRef?: Ref<ComposerHandle>;
}

export interface ComposerSlashControl {
  currentTitle: string;
  hasTurns: boolean;
  hasUsageLimits: boolean;
  canHistory: boolean;
  canRename: boolean;
  /** Driver capability flags; each defaults to on (Codex). */
  canCompact?: boolean;
  canGoal?: boolean;
  canFeedback?: boolean;
  canModel?: boolean;
  freshSessionArmed: boolean;
  goal: AgentSessionGoal | null;
  goalBusy: boolean;
  usageLimitsOpen: boolean;
  usageLimitsRefreshing: boolean;
  feedback: FeedbackBannerState | null;
  onArmFreshSession: () => void;
  onDisarmFreshSession: () => void;
  onOpenUsageLimits: () => void;
  onRefreshUsageLimits: () => void;
  onCloseUsageLimits: () => void;
  onOpenHistory: () => void;
  /** Set where the conversation can hold widgets (`/widget`). */
  onOpenWidgets?: () => void;
  /** The Workstream this conversation orchestrates: its panels can be mentioned too. */
  orchestratorOf?: string | null;
  onRename: (title: string) => Promise<boolean>;
  /** Starts a Swarm 2.0 team from this conversation; omitted hides `/swarm` and `/teamwork`. */
  onSwarmCommand?: (mode: 'swarm' | 'teamwork', objective: string) => Promise<boolean>;
  onGoalCommand: (action: GoalCommandAction) => Promise<boolean>;
  onFeedbackCommand: (reason?: string) => void;
  onDismissFeedback: () => void;
}

export interface ComposerHandle {
  /** Replaces the draft text and focuses the input with the caret at the end; nothing is sent. */
  fill: (text: string) => void;
  /** Appends text (e.g. an @mention token) to the draft and focuses the input at the end. */
  append: (text: string) => void;
  /** Focuses the input with the caret at the end of the current draft. */
  focus: () => void;
  /** Appends a context block on its own paragraph and focuses the input; nothing is sent. */
  appendBlock: (text: string) => void;
  /** Briefly rings the composer with a soft accent glow (static highlight under reduced motion). */
  pulse: () => void;
}

export interface ComposerQueue {
  items: readonly AgentQueuedMessage[];
  paused: boolean;
  /** Takes a message out of the queue; resolves null when it already went out. */
  take: (id: string, discard: boolean, webBudget: number) => Promise<AgentQueuedMessage | null>;
  resume: () => void;
}

export interface ComposerToolbar {
  sessionId: string;
  /** Session working directory used as the folder picker default and relative-path base. */
  cwd?: string;
  /** The session's driver; models come from its catalog, and only its capabilities show controls. */
  provider?: AgentDriverId;
  /** Live session status so drivers whose models load after process startup refresh automatically. */
  sessionStatus?: AgentSessionInfo['status'];
  capabilities?: AgentDriverCapabilities;
  /** The model and effort the next message uses; null means Codex's default. */
  modelId: string | null;
  effort: string | null;
  onModelChange: (model: CodexModelOption) => void;
  onEffortChange: (effort: string) => void;
  onNotify?: (message: string) => void;
}

const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/u;
const MAX_ATTACHMENTS = 12;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** A paste longer than this goes out as a text file instead of filling the input. */
const LARGE_PASTE_CHARS = 20_000;
const FILE_SEARCH_DELAY_MS = 120;

const readBase64 = (file: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/u, ''));
  reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
  reader.readAsDataURL(file);
});
const formatSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.ceil(bytes / 1024)}KB`);

function formatFolderReference(folderPath: string, cwd?: string): string {
  const cleanTarget = folderPath.replace(/[\\/]+$/u, '');
  if (!cwd) return cleanTarget;
  const cleanCwd = cwd.replace(/[\\/]+$/u, '');
  const normTarget = cleanTarget.replace(/\\/gu, '/');
  const normCwd = cleanCwd.replace(/\\/gu, '/');
  const isWindows = /^[a-z]:\//iu.test(normCwd);
  const cmpTarget = isWindows ? normTarget.toLowerCase() : normTarget;
  const cmpCwd = isWindows ? normCwd.toLowerCase() : normCwd;
  if (cmpTarget === cmpCwd) return '.';
  if (cmpTarget.startsWith(`${cmpCwd}/`)) return normTarget.slice(normCwd.length + 1);
  return cleanTarget;
}

/** The driver's models and skills, loaded once the composer can use them. */
export function useComposerCatalog(
  sessionId: string | undefined,
  provider: AgentDriverId | undefined,
  capabilities: AgentDriverCapabilities,
  sessionStatus: AgentSessionInfo['status'] | undefined,
) {
  const [models, setModels] = useState<CodexModelOption[]>([]);
  const [skills, setSkills] = useState<CodexSkillOption[] | null>(capabilities.skills ? null : []);
  const { models: listsModels, skills: hasSkills } = capabilities;
  const catalogKey = sessionId ? `${sessionId}:${provider ?? ''}` : null;
  const activeCatalogKeyRef = useRef<string | null>(catalogKey);
  activeCatalogKeyRef.current = catalogKey;
  const syncedIdleKeyRef = useRef<string | null>(null);
  const inFlightIdleKeyRef = useRef<string | null>(null);
  const idleSyncEpochRef = useRef(0);
  const preIdleSkillsLoadedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    setModels([]);
    setSkills(hasSkills ? null : []);
    syncedIdleKeyRef.current = null;
    inFlightIdleKeyRef.current = null;
    idleSyncEpochRef.current += 1;
    preIdleSkillsLoadedRef.current = false;
  }, [sessionId, provider, hasSkills]);
  useEffect(() => {
    if (!sessionId || !listsModels) return;
    let live = true;
    void codexCatalogClient.sessionModels(sessionId, provider, { status: sessionStatus }).then((list) => {
      if (live && (list.length > 0 || sessionStatus === 'idle' || !provider || provider === 'codex')) {
        setModels(list);
      }
    }, () => {});
    return () => {
      live = false;
    };
  }, [sessionId, provider, listsModels, sessionStatus]);
  // Non-Codex drivers (e.g. Claude, ACP) enrich skills from live commands once the process first
  // reaches idle. Sync at most once per live process with `force=false` so subsequent
  // `running -> idle` transitions never re-trigger plugin CLIs and the 60s plugin cache stays warm.
  // Only lock `syncedIdleKeyRef` after a successful resolve (so transient failures can retry), and
  // reset on `starting` / `suspended` so relaunched or reclaimed processes resync on their next idle.
  useEffect(() => {
    if (!sessionId || !hasSkills || !provider || provider === 'codex') return;
    const idleKey = `${sessionId}:${provider}`;
    if (sessionStatus === 'starting' || sessionStatus === 'suspended') {
      const hadIdleSync = syncedIdleKeyRef.current === idleKey || inFlightIdleKeyRef.current === idleKey;
      syncedIdleKeyRef.current = null;
      inFlightIdleKeyRef.current = null;
      idleSyncEpochRef.current += 1;
      if (hadIdleSync) {
        // Bust the 60s renderer cache so the next idle reads the relaunched process's live commands.
        codexCatalogClient.invalidateSkills(sessionId);
      }
      return;
    }
    if (sessionStatus !== 'idle') return;
    if (syncedIdleKeyRef.current === idleKey || inFlightIdleKeyRef.current === idleKey) return;
    inFlightIdleKeyRef.current = idleKey;
    const epoch = idleSyncEpochRef.current;
    if (preIdleSkillsLoadedRef.current) {
      preIdleSkillsLoadedRef.current = false;
      codexCatalogClient.invalidateSkills(sessionId);
    }
    void codexCatalogClient.skills(sessionId, false).then((list) => {
      if (idleSyncEpochRef.current !== epoch) return;
      if (inFlightIdleKeyRef.current === idleKey) inFlightIdleKeyRef.current = null;
      if (mountedRef.current && activeCatalogKeyRef.current === idleKey) {
        syncedIdleKeyRef.current = idleKey;
        setSkills(list);
      }
    }, () => {
      codexCatalogClient.invalidateSkills(sessionId);
      if (idleSyncEpochRef.current !== epoch) return;
      if (inFlightIdleKeyRef.current === idleKey) inFlightIdleKeyRef.current = null;
    });
  }, [sessionId, provider, hasSkills, sessionStatus]);
  const loadSkills = useMemo(() => (force = false) => {
    if (!sessionId) return;
    if (!hasSkills) return setSkills([]);
    const key = `${sessionId}:${provider ?? ''}`;
    if (provider && provider !== 'codex' && syncedIdleKeyRef.current !== key) {
      preIdleSkillsLoadedRef.current = true;
    }
    if (force) codexCatalogClient.invalidateSkills(sessionId);
    void codexCatalogClient.skills(sessionId, force).then(
      (list) => { if (mountedRef.current && activeCatalogKeyRef.current === key) setSkills(list); },
      () => {
        codexCatalogClient.invalidateSkills(sessionId);
        if (mountedRef.current && activeCatalogKeyRef.current === key) setSkills([]);
      },
    );
  }, [sessionId, provider, hasSkills]);
  // A driver that started its process after the composer mounted lists its models only then.
  const reloadModels = useCallback(async (): Promise<CodexModelOption[]> => {
    if (!sessionId || !listsModels) return [];
    try {
      const list = await codexCatalogClient.sessionModels(sessionId, provider, { status: sessionStatus, force: true });
      setModels(list);
      return list;
    } catch {
      return [];
    }
  }, [sessionId, provider, listsModels, sessionStatus]);
  return { models, skills, loadSkills, reloadModels };
}

/** Floating input card with the approvals and questions that block the Worker stacked above it. */
// Memoized: during streaming the session view re-renders on every patch while these props stay the same.
export const SessionComposer = memo(function SessionComposer(props: SessionComposerProps) {
  const { toolbar, slash, draftKey } = props;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(() => (draftKey ? composerDrafts.get(draftKey).text : ''));
  const fillBrainDraft = useCallback((text: string) => {
    setDraft(text);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
      el.scrollTop = el.scrollHeight;
    });
  }, []);
  const brainTargetValue = useMemo(() => props.direct && draftKey ? { kind: 'session' as const, id: draftKey } : null, [props.direct, draftKey]);
  const brain = useBrainReceipt(brainTargetValue, fillBrainDraft);
  const brainTarget = Boolean(brainTargetValue);
  const showBrainEntry = (id?: string) => {
    openBrainPanel({ tab: 'facts', ...(id === 'USER_MEMORY.md' ? { scope: 'user' as const } : id === 'MEMORY.md' ? { scope: 'project' as const } : {}) });
  };
  const brainDraft = isBrainBoardMessage(draft);
  const brainArguments = brainDraft && !/^\s*\/(?:brain|memory)$/iu.test(draft);
  const web = useSyncExternalStore(
    webImageDrafts.subscribe,
    () => webImageDrafts.get(toolbar?.sessionId),
    () => webImageDrafts.get(),
  );
  const webSending = useRef(false);
  const [attached, setAttached] = useState<ComposerDraftAttachment[]>(() => (draftKey ? composerDrafts.get(draftKey).attachments : []));
  const [preparing, setPreparing] = useState(0);
  // Trigger state adapted from T3 Code `useComposerTriggerState.ts` (MIT): edits open suggestions
  // unless Escape dismissed the same trigger; caret moves only follow or close an open menu.
  const [trigger, setTriggerState] = useState<ComposerTrigger | null>(null);
  const activeTriggerRef = useRef<ComposerTrigger | null>(null);
  const dismissedTriggerRef = useRef<ComposerTrigger | null>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const [files, setFiles] = useState<CodexFileMatch[]>([]);
  const [fileSearching, setFileSearching] = useState(false);
  const [highlight, setHighlight] = useState<{ itemId: string | null; searchKey: string | null }>({ itemId: null, searchKey: null });
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pulsing, setPulsing] = useState(0);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [composerWidth, setComposerWidth] = useState(0);
  const composerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchSeq = useRef(0);
  const capabilities = toolbar?.capabilities ?? CODEX_CAPABILITIES;
  const catalog = useComposerCatalog(toolbar?.sessionId, toolbar?.provider, capabilities, toolbar?.sessionStatus);
  const choice = useMemo(
    () => resolveModelChoice(catalog.models, toolbar?.modelId ?? null, toolbar?.effort ?? null),
    [catalog.models, toolbar?.modelId, toolbar?.effort],
  );
  const imagesAllowed = Boolean(toolbar) && (choice.model?.images ?? true);

  const activateTrigger = useCallback((next: ComposerTrigger | null) => {
    activeTriggerRef.current = next;
    setTriggerState(next);
  }, []);

  const resetTrigger = useCallback((next: ComposerTrigger | null) => {
    dismissedTriggerRef.current = null;
    activateTrigger(next);
  }, [activateTrigger]);

  useImperativeHandle(props.handleRef, () => ({
    fill: (text: string) => {
      setDraft(text);
      resetTrigger(null);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(text.length, text.length);
      });
    },
    append: (text: string) => {
      let nextLength = text.length;
      setDraft((prev) => {
        const prefix = prev && !/\s$/u.test(prev) ? `${prev} ` : prev;
        const next = `${prefix}${text}`;
        nextLength = next.length;
        return next;
      });
      resetTrigger(null);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextLength, nextLength);
      });
    },
    focus: () => {
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    },
    appendBlock: (text: string) => {
      let nextLength = text.length;
      setDraft((prev) => {
        const next = appendDraftBlock(prev, text);
        nextLength = next.length;
        return next;
      });
      resetTrigger(null);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextLength, nextLength);
        el.scrollTop = el.scrollHeight;
      });
    },
    pulse: () => setPulsing((value) => value + 1),
  }), [resetTrigger]);

  // Each pulse restarts the glow; it clears itself so a later pulse animates again.
  useEffect(() => {
    if (!pulsing) return;
    const timer = setTimeout(() => setPulsing(0), COMPOSER_PULSE_MS);
    return () => clearTimeout(timer);
  }, [pulsing]);

  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setComposerWidth(el.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [props.alive]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(COMPOSER_MAX_HEIGHT, el.scrollHeight)}px`;
  }, [draft, props.alive]);

  // The draft outlives this view; previews are released only when an attachment leaves the draft.
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const attachedRef = useRef(attached);
  attachedRef.current = attached;
  useEffect(() => {
    if (draftKey) composerDrafts.set(draftKey, { text: brainDraft ? '' : draft, attachments: attached });
  }, [draftKey, draft, attached, brainDraft]);

  useEffect(() => {
    if (!toolbar || brainDraft || trigger?.kind !== 'file' || !trigger.query) {
      setFiles([]);
      setFileSearching(false);
      return;
    }
    const seq = ++searchSeq.current;
    setFileSearching(true);
    const timer = setTimeout(() => {
      void window.vibeMeet?.agentSessions?.searchFiles({ id: toolbar.sessionId, query: trigger.query }).then((res) => {
        if (seq === searchSeq.current) {
          setFiles(res?.ok ? res.files : []);
          setFileSearching(false);
        }
      }, () => {
        if (seq === searchSeq.current) {
          setFiles([]);
          setFileSearching(false);
        }
      });
    }, FILE_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [toolbar?.sessionId, trigger?.kind, trigger?.query, brainDraft]);

  const ownWidgets = useWidgets(slash?.onOpenWidgets && toolbar ? toolbar.sessionId : null);
  const keptWidgets = useWorkstreamWidgets(slash?.onOpenWidgets ? slash.orchestratorOf ?? null : null);
  const widgets = useMemo(() => [...new Map([...ownWidgets, ...(keptWidgets ?? [])].map((one) => [one.id, one])).values()], [ownWidgets, keptWidgets]);
  const suggestions = useMemo<ComposerSuggestion[]>(() => {
    if (!trigger || brainArguments) return [];
    if (trigger.kind === 'slash') {
      if (!slash) return [];
      const isAtPromptStart = draft.slice(0, trigger.start).trim() === '';
      const hasTrailingText = draft.slice(trigger.end).trim() !== '';
      const canCompact =
        isAtPromptStart &&
        !hasTrailingText &&
        attached.length === 0 &&
        slash.hasTurns &&
        slash.canCompact !== false &&
        !props.running &&
        props.approvals.length === 0 &&
        !(props.directQuestions?.length);
      const items = buildSlashCommandItems({
        isAtPromptStart,
        hasTurns: slash.hasTurns,
        canCompact,
        hasUsageLimits: slash.hasUsageLimits,
        canHistory: slash.canHistory,
        canRename: slash.canRename,
        canSwarm: Boolean(slash.onSwarmCommand),
        canBrain: Boolean(window.vibeMeet?.memory),
        canWidget: Boolean(slash.onOpenWidgets),
        skills: catalog.skills ?? [],
        ...(slash.canGoal === false ? { canGoal: false } : {}),
        ...(slash.canFeedback === false ? { canFeedback: false } : {}),
        ...(slash.canModel === false ? { canModel: false } : {}),
      });
      return searchSlashCommandItems(items, trigger.query).map((item) => ({
        kind: 'slash' as const,
        id: item.id,
        item,
      }));
    }
    if (trigger.kind === 'skill') {
      return searchSkills(catalog.skills ?? [], trigger.query, 24).map((skill) => ({
        kind: 'skill' as const,
        id: `skill:${skill.path}`,
        skill,
        sourceKind: resolveSkillSourceKind(skill),
      }));
    }
    const query = trigger.query.trim().toLowerCase();
    return [
      ...widgets.filter((widget) => widget.name.toLowerCase().includes(query)).slice(0, 5)
        .map((widget) => ({ kind: 'widget' as const, id: `widget:${widget.id}`, widget })),
      ...(query ? files.map((file) => ({ kind: 'file' as const, id: `file:${file.path}`, file })) : []),
    ];
  }, [trigger, slash, draft, brainArguments, attached.length, props.running, props.approvals.length, props.directQuestions?.length, catalog.skills, files, widgets]);

  const menuOpen = !brainArguments && (!brainDraft || suggestions.length > 0) && Boolean(trigger) && (
    (trigger!.kind === 'slash' && Boolean(slash)) ||
    trigger!.kind === 'skill' ||
    (trigger!.kind === 'file' && (Boolean(trigger!.query) || suggestions.length > 0))
  );
  const menuLoading =
    ((trigger?.kind === 'skill' || trigger?.kind === 'slash') && !catalog.skills) ||
    (trigger?.kind === 'file' && fileSearching);
  const searchKey = trigger ? `${trigger.kind}:${trigger.query.trim().toLowerCase()}` : null;
  const activeItemId = resolveMenuActiveItemId({
    items: suggestions,
    highlightedItemId: highlight.itemId,
    currentSearchKey: searchKey,
    highlightedSearchKey: highlight.searchKey,
  });
  const activeSuggestion = suggestions.find((item) => item.id === activeItemId) ?? suggestions[0] ?? null;
  const onHighlightItem = useCallback((itemId: string) => {
    setHighlight({ itemId, searchKey });
  }, [searchKey]);

  const count = attached.length + web.length;
  const localSlashCommand = brainDraft || Boolean(slash) && runsSlashCommandLocally({
    text: draft,
    holdsOnlyText: count === 0,
    hasTurns: Boolean(slash?.hasTurns),
    hasUsageLimits: Boolean(slash?.hasUsageLimits),
    canHistory: Boolean(slash?.canHistory),
    canRename: Boolean(slash?.canRename),
    canSwarm: Boolean(slash?.onSwarmCommand),
    canWidget: Boolean(slash?.onOpenWidgets),
    canGoal: slash?.canGoal !== false,
    canFeedback: slash?.canFeedback !== false,
    canModel: slash?.canModel !== false,
  });

  const { queue } = props;
  const queueing = Boolean(queue && props.running && !localSlashCommand);
  const blocked = Boolean(props.direct && props.running && !queue && !localSlashCommand);
  const canSteer = Boolean(!web.length && props.running && props.onSteer && !localSlashCommand && !slash?.freshSessionArmed);
  const hasDraftContent = Boolean(draft.trim() || count > 0);
  const showSteer = canSteer && (Boolean(draft.trim()) || Boolean(props.steering));
  const showSendBtn = !props.running || hasDraftContent || Boolean(props.sending);
  const placeholder = props.newChat
    ? '描述任务或提出问题，输入 @ 引用文件'
    : canSteer
    ? (blocked ? '要改变当前方向，点「立即引导」' : 'Enter 留到下一轮；要改变当前方向，点「立即引导」')
    : props.direct
    ? (queueing ? '正在工作，现在发送会排队，本轮结束后自动发出' : props.running ? '正在工作，可以先写好下一条' : props.resumable ? '发送消息会恢复这个会话' : toolbar ? `给助手发消息，/ 斜杠命令，${capabilities.skills ? '$ 选技能，' : ''}@ 引用文件` : '给助手发消息')
    : (props.running ? '补充指令，本轮结束后送达' : '给 Worker 发送追加指令');

  const handleEditTrigger = (text: string, caret: number) => {
    if (!toolbar) return;
    if (isBrainBoardMessage(text) && !/^\s*\/(?:brain|memory)$/iu.test(text)) return resetTrigger(null);
    const candidate = detectTrigger(text, caret);
    const allowed = (candidate?.kind === 'slash' && !slash) || (candidate?.kind === 'skill' && !capabilities.skills) ? null : candidate;
    if (isSameTrigger(dismissedTriggerRef.current, allowed)) {
      activateTrigger(null);
      return;
    }
    dismissedTriggerRef.current = null;
    activateTrigger(allowed);
    if ((allowed?.kind === 'skill' || allowed?.kind === 'slash') && !catalog.skills) catalog.loadSkills();
  };

  const handleSelectTrigger = (text: string, caret: number) => {
    if (!toolbar) return;
    if (isBrainBoardMessage(text) && !/^\s*\/(?:brain|memory)$/iu.test(text)) return resetTrigger(null);
    const candidate = detectTrigger(text, caret);
    const allowed = (candidate?.kind === 'slash' && !slash) || (candidate?.kind === 'skill' && !capabilities.skills) ? null : candidate;
    if (!isSameTrigger(dismissedTriggerRef.current, allowed)) {
      dismissedTriggerRef.current = null;
    }
    activateTrigger(isSameTrigger(activeTriggerRef.current, allowed) ? allowed : null);
  };

  const openModelPicker = useCallback(() => {
    if (props.running) {
      toolbar?.onNotify?.('本轮结束后可以切换模型');
      return;
    }
    if (catalog.models.length > 0) {
      setModelPickerOpen(true);
      return;
    }
    void catalog.reloadModels().then((list) => {
      if (list.length > 0) setModelPickerOpen(true);
      else toolbar?.onNotify?.('正在读取模型列表，请稍后再试');
    });
  }, [props.running, catalog.models.length, catalog.reloadModels, toolbar]);

  // Placed in the same commit as the text: a frame later, keys typed meanwhile would end up out of order.
  useLayoutEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    pendingCaretRef.current = null;
    inputRef.current?.focus();
    inputRef.current?.setSelectionRange(caret, caret);
  });

  const replaceTrigger = (insertion: string) => {
    if (!trigger) return;
    const next = applyCompletion(draft, trigger, insertion);
    setDraft(next.text);
    resetTrigger(null);
    setHighlight({ itemId: null, searchKey: null });
    pendingCaretRef.current = next.caret;
  };

  const stripTrigger = (focusAfter = true) => {
    if (!trigger) return;
    const next = removeTriggerRange(draft, trigger);
    setDraft(next.text);
    resetTrigger(null);
    setHighlight({ itemId: null, searchKey: null });
    if (focusAfter) pendingCaretRef.current = next.caret;
  };

  const choose = useCallback((item: ComposerSuggestion) => {
    if (item.kind === 'file') {
      replaceTrigger(fileMention(item.file.path));
      return;
    }
    if (item.kind === 'widget') {
      replaceTrigger(widgetMention(item.widget));
      return;
    }
    if (item.kind === 'skill') {
      replaceTrigger(skillMention(item.skill.name));
      return;
    }
    const cmd = item.item;
    if (cmd.type === 'skill') {
      replaceTrigger(skillMention(cmd.skill.name));
      return;
    }
    if (cmd.type === 'builtin') {
      if (cmd.command === 'model') {
        stripTrigger(false);
        openModelPicker();
        return;
      }
      if (cmd.command === 'clear') {
        stripTrigger(true);
        slash?.onArmFreshSession();
        return;
      }
      if (cmd.command === 'history') {
        stripTrigger(false);
        slash?.onOpenHistory();
        return;
      }
      if (cmd.command === 'widget') {
        stripTrigger(false);
        slash?.onOpenWidgets?.();
        return;
      }
      if (cmd.command === 'brain') {
        replaceTrigger('/memory');
        return;
      }
      if (cmd.command === 'rename') {
        replaceTrigger('/rename');
        return;
      }
      if (cmd.command === 'swarm' || cmd.command === 'teamwork') {
        replaceTrigger(`/${cmd.command}`);
        return;
      }
      return;
    }
    if (cmd.command === 'usage-limits') {
      stripTrigger(false);
      slash?.onOpenUsageLimits();
      return;
    }
    replaceTrigger(`/${cmd.command}`);
  }, [draft, trigger, slash, openModelPicker]);

  const useSkill = (skill: CodexSkillOption) => {
    const el = inputRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret);
    const token = `${before && !/\s$/u.test(before) ? ' ' : ''}${skillMention(skill.name)} `;
    setDraft(before + token + draft.slice(caret));
    catalog.loadSkills();
    requestAnimationFrame(() => el?.focus());
  };

  const insertContextTrigger = (sigil: '@' | '$' | '/') => {
    const el = inputRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret);
    const after = draft.slice(caret);
    const needsSpace = sigil === '/' ? before.trim().length > 0 && !/\s$/u.test(before) : Boolean(before && !/\s$/u.test(before));
    const inserted = `${needsSpace ? ' ' : ''}${sigil}`;
    const nextText = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    setDraft(nextText);
    handleEditTrigger(nextText, nextCaret);
    requestAnimationFrame(() => {
      const target = inputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const pickContextFolder = async () => {
    const pickFolder = typeof window !== 'undefined' ? window.vibeMeet?.pickFolder : undefined;
    if (!pickFolder) return;
    const picked = await pickFolder(toolbar?.cwd);
    if (!picked) return;
    const refText = fileMention(formatFolderReference(picked, toolbar?.cwd));
    const el = inputRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret);
    const after = draft.slice(caret);
    const prefix = before && !/\s$/u.test(before) ? ' ' : '';
    const suffix = after.startsWith(' ') ? '' : ' ';
    const nextText = `${before}${prefix}${refText}${suffix}${after}`;
    const nextCaret = before.length + prefix.length + refText.length + suffix.length;
    setDraft(nextText);
    resetTrigger(null);
    requestAnimationFrame(() => {
      const target = inputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCaret, nextCaret);
    });
  };

  /**
   * Images are scaled down and re-encoded to fit before they are saved; when the model cannot see
   * images they go as plain files, which the agent can still open by path. Other files are saved as is.
   */
  const addFiles = async (list: readonly File[]) => {
    if (queueBusy) return;
    if (!toolbar) return;
    const api = window.vibeMeet?.agentSessions;
    if (!api?.attachImage || !api.attachFile) return;
    const room = MAX_ATTACHMENTS - attachedRef.current.length - web.length;
    if (list.length > room) toolbar.onNotify?.(`一条消息最多 ${MAX_ATTACHMENTS} 个附件`);
    const accepted = list.slice(0, Math.max(0, room));
    setPreparing((count) => count + accepted.length);
    for (const source of accepted) {
      try {
        const image = IMAGE_MIME.test(source.type) && imagesAllowed;
        if (image) {
          const prepared = await prepareImageForAttachment(source, MAX_IMAGE_BYTES);
          if (!prepared.ok) {
            toolbar.onNotify?.(prepared.reason === 'too-large' ? `「${source.name}」太大，压缩后仍超过 10MB` : `「${source.name}」无法作为图片读取`);
            continue;
          }
          const file = prepared.file;
          const res = await api.attachImage({ id: toolbar.sessionId, name: file.name || 'image.png', mime: file.type, data: await readBase64(file) });
          if (!res.ok) {
            toolbar.onNotify?.(res.error);
            continue;
          }
          setAttached((current) => [...current, {
            key: res.attachment.path, kind: 'image', name: res.attachment.name ?? file.name, previewUrl: URL.createObjectURL(file), attachment: res.attachment,
          }]);
          continue;
        }
        if (source.size > MAX_FILE_BYTES) {
          toolbar.onNotify?.(`「${source.name}」有 ${formatSize(source.size)}，文件不能超过 20MB`);
          continue;
        }
        const res = await api.attachFile({ id: toolbar.sessionId, name: source.name || 'file', data: await readBase64(source) });
        if (!res.ok) {
          toolbar.onNotify?.(res.error);
          continue;
        }
        setAttached((current) => [...current, {
          key: res.attachment.path, kind: 'file', name: res.attachment.name ?? source.name, previewUrl: null, attachment: res.attachment,
        }]);
      } catch (error) {
        toolbar.onNotify?.(error instanceof Error ? error.message : '添加附件失败');
      } finally {
        setPreparing((count) => count - 1);
      }
    }
  };
  const removeAttachment = (key: string) => setAttached((current) => current.filter((item) => {
    if (item.key === key && item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    return item.key !== key;
  }));

  const clearDraft = () => {
    setDraft('');
    resetTrigger(null);
    setHighlight({ itemId: null, searchKey: null });
    attached.forEach((item) => item.previewUrl && URL.revokeObjectURL(item.previewUrl));
    setAttached([]);
  };

  const send = async () => {
    if (brain.isBusy() || props.sending || props.steering || queueBusy) return;
    if (webSending.current) return;
    if (web.some(i => i.dataUrl) && (!imagesAllowed || !capabilities.images)) {
      return toolbar?.onNotify?.('当前模型不接收图片，请移除网页引用后发送文字');
    }
    const text = draft.trim();
    if (brainDraft && !isBrainCommand(text)) return toolbar?.onNotify?.(BRAIN_LOCAL_NOTICE);
    if (isBrainCommand(text)) {
      if (count || preparing) {
        toolbar?.onNotify?.('本地记忆命令不支持附件');
        return;
      }
      if (await brain.run(text) && draftRef.current === draft) clearDraft();
      return;
    }
    if ((!text && count === 0) || blocked || preparing > 0) return;
    if (slash && count === 0 && text) {
      if (isModelCommand(text)) {
        clearDraft();
        openModelPicker();
        return;
      }
      if (isClearCommand(text)) {
        if (!slash.hasTurns) {
          toolbar?.onNotify?.('当前还没有历史对话，无需开启新上下文');
          return;
        }
        clearDraft();
        slash.onArmFreshSession();
        return;
      }
      if (isUsageLimitsCommand(text)) {
        clearDraft();
        slash.onOpenUsageLimits();
        return;
      }
      if (isHistoryCommand(text)) {
        if (!slash.canHistory) {
          toolbar?.onNotify?.('当前会话不支持历史记录');
          return;
        }
        clearDraft();
        slash.onOpenHistory();
        return;
      }
      if (slash.onOpenWidgets && isWidgetCommand(text)) {
        clearDraft();
        slash.onOpenWidgets();
        return;
      }
      const renameCmd = parseRenameCommand(text);
      if (renameCmd) {
        if (!slash.canRename) return;
        if (!renameCmd.title) {
          toolbar?.onNotify?.('请输入新标题，例如 /rename 登录重构');
          return;
        }
        const edit = resolveTitleEdit(renameCmd.title, slash.currentTitle);
        if (edit.action === 'reject') {
          toolbar?.onNotify?.(edit.error);
          return;
        }
        if (edit.action === 'noop') {
          clearDraft();
          toolbar?.onNotify?.('标题没有变化');
          return;
        }
        if (await slash.onRename(edit.title)) {
          clearDraft();
          toolbar?.onNotify?.(`已改名为「${edit.title}」`);
        }
        return;
      }
      const swarmCmd = slash.onSwarmCommand ? parseSwarmCommand(text) : null;
      if (swarmCmd) {
        if (!swarmCmd.objective) {
          toolbar?.onNotify?.(`请写上目标，例如 /${swarmCmd.mode} 重构登录模块并补齐测试`);
          return;
        }
        if (await slash.onSwarmCommand!(swarmCmd.mode, swarmCmd.objective)) clearDraft();
        return;
      }
      const feedbackCmd = parseFeedbackCommand(text);
      if (feedbackCmd) {
        if (!slash.hasTurns) {
          toolbar?.onNotify?.('请先发送至少一条消息后再提交反馈');
          return;
        }
        clearDraft();
        slash.onFeedbackCommand(feedbackCmd.reason);
        return;
      }
      const goalCmd = parseGoalCommand(text, attached.length);
      if (goalCmd) {
        if (await slash.onGoalCommand(goalCmd)) clearDraft();
        return;
      }
      if (isCompactCommand(text) && !slash.hasTurns) {
        toolbar?.onNotify?.('还没有可压缩的对话记录');
        return;
      }
    }
    const skills = skillsInText(text, catalog.skills ?? []);
    const attachments: AgentTurnAttachment[] = [
      ...skills.map((skill) => ({ type: 'skill' as const, name: skill.name, path: skill.path })),
      ...attached.map((item) => item.attachment),
    ];
    const freshContext = Boolean(slash?.freshSessionArmed);
    if (attachments.length + web.length > MAX_ATTACHMENTS) return toolbar?.onNotify?.('消息附件过多，请先移除部分附件');
    const options = freshContext || web.length ? { freshContext, ...(web.length ? { webImages: [...web] } : {}) } : undefined;
    const target = toolbar?.sessionId;
    webSending.current = !!web.length;
    try {
      if (await props.onSend(text, attachments, options)) {
        if (target && web.length) webImageDrafts.remove(target, web.map(i => i.id));
        if (draftRef.current === draft && attachedRef.current === attached) clearDraft();
        if (freshContext) slash?.onDisarmFreshSession();
      }
    } finally { webSending.current = false; }
  };

  const [queueBusy, setQueueBusy] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const takeQueued = useCallback(async (id: string, edit: boolean) => {
    if (!queue || queueBusy || preparing || props.sending) return;
    if (edit && (draftRef.current.trim() || attachedRef.current.length || webImageDrafts.get(toolbar?.sessionId).length)) {
      toolbar?.onNotify?.('输入框里还有内容，先发送或清空后再取回');
      return;
    }
    let space: ReturnType<typeof webImageDrafts.reserve> | undefined;
    let message;
    try {
      if (edit && toolbar) space = webImageDrafts.reserve(toolbar.sessionId);
      setQueueBusy(true);
      message = await queue.take(id, !edit, space?.budget ?? 0);
    } catch (error) {
      toolbar?.onNotify?.(error instanceof Error ? error.message : '无法取回消息');
      return;
    } finally {
      space?.release();
      setQueueBusy(false);
    }
    if (!message || !edit) return;
    if (message.webImages?.length && toolbar) webImageDrafts.append(toolbar.sessionId, message.webImages);
    setDraft(message.text);
    if (message.freshContext) slash?.onArmFreshSession();
    setAttached(message.attachments.flatMap((attachment): ComposerDraftAttachment[] => attachment.type === 'skill' ? [] : [{
      key: attachment.path, kind: attachment.type === 'localImage' ? 'image' : 'file',
      name: attachment.name ?? attachment.path.split(/[\\/]/u).pop() ?? '附件', previewUrl: null, attachment,
    }]));
    requestAnimationFrame(() => {
      const el = inputRef.current;
      el?.focus();
      el?.setSelectionRange(message.text.length, message.text.length);
    });
  }, [queue, toolbar, slash, queueBusy, preparing, props.sending]);
  const editQueued = useCallback((id: string) => void takeQueued(id, true), [takeQueued]);
  const removeQueued = useCallback((id: string) => void takeQueued(id, false), [takeQueued]);

  // A `$` or `/` typed before the skills loaded still finds them once they arrive.
  const { skills: loadedSkills, loadSkills } = catalog;
  const hasToolbar = Boolean(toolbar);
  useEffect(() => {
    if (hasToolbar && !brainDraft && /(^|\s)[$/]/u.test(draft) && !loadedSkills) loadSkills();
  }, [hasToolbar, draft, brainDraft, loadedSkills, loadSkills]);

  const hasSlashBanners = Boolean(
    slash && (slash.freshSessionArmed || slash.usageLimitsOpen || slash.goal || slash.feedback),
  );
  const hasBannerLane =
    props.approvals.length > 0 || Boolean(props.directQuestions?.length) || hasSlashBanners || Boolean(props.autoReviewDenial);
  const hasEndedStrip = !props.alive && Boolean(
    props.permission || props.policy || (!props.direct && props.readOnly !== undefined) || props.readOnly ||
      props.usageLimits || props.usage,
  );
  const hasInlineReadOnly = Boolean(props.permission?.support.supportsReadOnly);
  const foldReadOnly = hasInlineReadOnly && !props.permission!.state.readOnly;
  const hasNetworkItem = Boolean(props.onNetworkChange || (!props.direct && !props.onNetworkChange && props.network === true));
  const hasSecondaryItems = Boolean(foldReadOnly || hasNetworkItem || props.usageLimits || props.usage);
  const inlineNeededWidth =
    (toolbar ? 240 : 170) +
    (props.permission || props.policy || props.readOnly !== undefined ? 102 : 0) +
    (hasInlineReadOnly ? 86 : 0) +
    (hasNetworkItem ? 68 : 0) +
    (props.usageLimits ? 86 : 0) +
    (props.usage ? 98 : 0) +
    (props.contextUsage ? 96 : 0) +
    (props.brainContext || (props.memoryUse && props.memoryUse.reads + props.memoryUse.writes > 0) ? 92 : 0) +
    (showSteer ? 76 : 0) +
    (props.running && showSendBtn ? 38 : 0) +
    48;
  const compactSecondary = hasSecondaryItems && composerWidth > 0 && composerWidth < inlineNeededWidth;
  useEffect(() => {
    if (!compactSecondary && overflowOpen) setOverflowOpen(false);
  }, [compactSecondary, overflowOpen]);

  // Left of the bar beside the attach menu (Factory order); right-aligned when there is no toolbar.
  const policyControl = props.permission ? (
                <ComposerPermissionPicker
                  align={toolbar ? 'start' : 'end'}
                  control={props.permission}
                  disabled={Boolean(props.controlsBusy)}
                  hideReadOnlyChip={compactSecondary && foldReadOnly}
                />
              ) : props.policy && props.onPolicyChange ? (
                <ComposerPolicyPicker
                  align={toolbar ? 'start' : 'end'}
                  policy={props.policy}
                  choices={toolbar ? capabilities.policies : props.policyChoices ?? Object.keys(POLICY_LABELS) as AgentSessionPolicy[]}
                  disabled={Boolean(props.running || props.controlsBusy)}
                  onChange={props.onPolicyChange}
                />
              ) : props.policy ? (
                <Chip icon={<Lock size={12} />} {...(props.policyLockedReason ? { title: props.policyLockedReason } : {})}>
                  {POLICY_LABELS[props.policy]}
                </Chip>
              ) : !props.direct && props.readOnly !== undefined ? (
                <Chip icon={<Lock size={12} />}>{props.readOnly ? POLICY_LABELS['read-only'] : POLICY_LABELS['workspace-write']}</Chip>
              ) : props.readOnly && <Chip icon={<Lock size={12} />}>{POLICY_LABELS['read-only']}</Chip>;

  return (
    <div className="asv-dock-inner">
      {brain.card}
      {hasBannerLane && (
        <div className="asv-banner-lane">
          {props.autoReviewDenial && (
            <AutoReviewDenialBanner
              key={props.autoReviewDenial.id}
              denial={props.autoReviewDenial}
              {...(props.onApproveAutoReviewDenial ? { onApprove: props.onApproveAutoReviewDenial } : {})}
            />
          )}
          {props.approvals.map((item) => <ApprovalBanner key={item.id} item={item} />)}
          {props.onAnswer && props.directQuestions?.map((entry) => (
            <DirectQuestionBanner
              key={entry.requestId}
              entry={entry}
              onAnswer={props.onAnswer!}
              providerLabel={props.questionProviderLabel ?? (toolbar?.provider ? DRIVER_LABELS[toolbar.provider] : 'Codex')}
            />
          ))}
          {slash?.goal && (
            <GoalBanner
              goal={slash.goal}
              running={props.running}
              busy={slash.goalBusy}
              onPause={() => void slash.onGoalCommand({ type: 'pause' })}
              onResume={() => void slash.onGoalCommand({ type: 'resume' })}
              onClear={() => void slash.onGoalCommand({ type: 'clear' })}
            />
          )}
          {slash?.usageLimitsOpen && (
            <UsageLimitsBanner
              summary={props.usageLimits ?? null}
              refreshing={slash.usageLimitsRefreshing}
              onRefresh={slash.onRefreshUsageLimits}
              onClose={slash.onCloseUsageLimits}
            />
          )}
          {slash?.feedback && (
            <FeedbackBanner state={slash.feedback} onDismiss={slash.onDismissFeedback} />
          )}
          {slash?.freshSessionArmed && (
            <FreshSessionBanner onDismiss={slash.onDisarmFreshSession} />
          )}
        </div>
      )}
      {queue && (
        <SessionQueue
          queued={queue.items}
          paused={queue.paused}
          busy={queueBusy || brain.isBusy() || preparing > 0 || props.sending}
          onEdit={editQueued}
          onRemove={removeQueued}
          onResume={queue.resume}
        />
      )}
      {props.alive ? (
        <div
          ref={composerRef}
          className={`asv-composer${dragging ? ' is-dragging' : ''}${pulsing ? ' is-pulsing' : ''}`}
          onDragOver={(event) => {
            if (!toolbar || !event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            setDragging(false);
            const dropped = [...event.dataTransfer.files];
            if (!toolbar || dropped.length === 0) return;
            event.preventDefault();
            void addFiles(dropped);
          }}
        >
          {props.plan && <ComposerPlanDock plan={props.plan} />}
          {menuOpen && trigger && (
            <ComposerCommandMenu
              triggerKind={trigger.kind}
              items={suggestions}
              activeItemId={activeItemId}
              loading={menuLoading}
              onHighlight={onHighlightItem}
              onSelect={choose}
            />
          )}
          {toolbar?.sessionId && <VerifiedPageLink session={toolbar.sessionId} />}
          {web.length > 0 && <WebImageCards items={web} sending={props.sending} />}
          {(attached.length > 0 || preparing > 0) && (
            <div className="asv-attach-strip">
              {attached.map((item) => item.kind === 'image' && item.previewUrl ? (
                <div key={item.key} className="asv-attach-thumb" title={item.name}>
                  <img src={item.previewUrl} alt={item.name} />
                  <button type="button" aria-label={`移除 ${item.name}`} onClick={() => removeAttachment(item.key)}>
                    <X size={11} />
                  </button>
                </div>
              ) : (
                <div key={item.key} className="asv-attach-file" title={item.name}>
                  <FileText size={14} aria-hidden="true" />
                  <span>{item.name}</span>
                  <button type="button" aria-label={`移除 ${item.name}`} onClick={() => removeAttachment(item.key)}>
                    <X size={11} />
                  </button>
                </div>
              ))}
              {preparing > 0 && (
                <div className="asv-attach-thumb is-preparing" aria-label="正在处理附件">
                  <LoadingSpinner size={16} />
                </div>
              )}
            </div>
          )}
          <textarea
            ref={inputRef}
            className="asv-composer-input"
            readOnly={queueBusy}
            placeholder={placeholder}
            value={draft}
            rows={1}
            onChange={(event) => {
              setDraft(event.target.value);
              handleEditTrigger(event.target.value, event.target.selectionStart ?? event.target.value.length);
            }}
            onSelect={(event) => handleSelectTrigger(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
            onBlur={() => activateTrigger(null)}
            onPaste={(event) => {
              if (!toolbar) return;
              const pasted = [...event.clipboardData.files];
              if (pasted.length > 0) {
                event.preventDefault();
                void addFiles(pasted);
                return;
              }
              const text = event.clipboardData.getData('text/plain');
              if (text.length > LARGE_PASTE_CHARS) {
                const el = event.currentTarget;
                if (brainDraft || isBrainBoardMessage(draft.slice(0, el.selectionStart) + text + draft.slice(el.selectionEnd))) return;
                event.preventDefault();
                void addFiles([new File([text], 'pasted-text.txt', { type: 'text/plain' })]);
                toolbar.onNotify?.(`粘贴内容较长（${text.length} 字），已作为 pasted-text.txt 附加`);
              }
            }}
            onKeyDown={(event) => {
              if (menuOpen && event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                dismissedTriggerRef.current = trigger;
                activateTrigger(null);
                return;
              }
              if (menuOpen && suggestions.length > 0 && !event.shiftKey) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  const step = event.key === 'ArrowDown' ? 1 : -1;
                  const currentIndex = Math.max(0, suggestions.findIndex((item) => item.id === activeItemId));
                  const next = suggestions[(currentIndex + step + suggestions.length) % suggestions.length]!;
                  setHighlight({ itemId: next.id, searchKey });
                  return;
                }
                if (((event.key === 'Enter' && !brainDraft) || event.key === 'Tab') && !event.nativeEvent.isComposing && activeSuggestion) {
                  event.preventDefault();
                  choose(activeSuggestion);
                  return;
                }
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            aria-label={props.direct ? '消息' : '追加指令'}
          />
          <div className="asv-composer-bar">
            {toolbar ? (
              <div className="asv-composer-tools">
                <ComposerContextMenu
                  imagesAllowed={imagesAllowed}
                  canPickFolder={typeof window !== 'undefined' && Boolean(window.vibeMeet?.pickFolder)}
                  canSkills={capabilities.skills}
                  canSlash={Boolean(slash)}
                  onPickImages={() => imageInputRef.current?.click()}
                  onPickFiles={() => fileInputRef.current?.click()}
                  onPickFolder={() => void pickContextFolder()}
                  onInsertTrigger={insertContextTrigger}
                />
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  multiple
                  hidden
                  onChange={(event) => {
                    void addFiles([...(event.target.files ?? [])]);
                    event.target.value = '';
                  }}
                />
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    void addFiles([...(event.target.files ?? [])]);
                    event.target.value = '';
                  }}
                />
                {capabilities.plugins && (
                  <ComposerCatalogPanel
                    sessionId={toolbar.sessionId}
                    provider={toolbar.provider}
                    onNotify={toolbar.onNotify}
                    onUseSkill={useSkill}
                    onSkillsChanged={() => catalog.loadSkills(true)}
                  />
                )}
                {policyControl}
              </div>
            ) : (
              <span className="asv-composer-hint">Enter 发送 · Shift+Enter 换行</span>
            )}
            <div className="asv-composer-actions">
              {!toolbar && policyControl}
              {!compactSecondary && props.onNetworkChange && (
                <button
                  type="button"
                  className={`asv-chip asv-chip-toggle asv-composer-ctrl${props.network ? ' is-on' : ''}`}
                  disabled={props.running || props.controlsBusy}
                  aria-pressed={Boolean(props.network)}
                  title={props.network ? '命令可以联网：下一条消息起生效' : '命令不能联网（npm install 等会失败）：下一条消息起生效'}
                  onClick={() => props.onNetworkChange!(!props.network)}
                >
                  <Globe size={12} aria-hidden="true" />
                  <span>{props.network ? '联网' : '不联网'}</span>
                </button>
              )}
              {!compactSecondary && !props.direct && !props.onNetworkChange && props.network === true && (
                <Chip icon={<Globe size={12} />}>联网</Chip>
              )}
              <BrainContextChip context={props.brainContext} use={props.memoryUse ?? null} {...(brainTarget ? { onShow: showBrainEntry } : {})} />
              <ContextWatermarkChip usage={props.contextUsage} {...(props.contextMaintenance ? { maintenance: props.contextMaintenance } : {})} />
              {!compactSecondary && props.usageLimits && <UsageLimitChip summary={props.usageLimits} />}
              {!compactSecondary && props.usage && (
                <span className="asv-chip asv-composer-usage" title={`输入 ${props.usage.input} · 输出 ${props.usage.output}`}>
                  {formatTokenCount(props.usage.total)} tokens
                </span>
              )}
            {toolbar && capabilities.models && (
                <ComposerModelPicker
                  align="end"
                  models={catalog.models}
                  model={choice.model}
                  fallbackLabel={toolbar.modelId}
                  effort={capabilities.efforts ? choice.effort : null}
                  disabled={props.running}
                  open={modelPickerOpen}
                  onOpenChange={(open) => {
                    if (open) void catalog.reloadModels();
                    setModelPickerOpen(open);
                  }}
                  onModelChange={toolbar.onModelChange}
                  onEffortChange={toolbar.onEffortChange}
                />
              )}
              {compactSecondary && (
                <ComposerPopover
                  open={overflowOpen}
                  onClose={() => setOverflowOpen(false)}
                  align="end"
                  className="asv-overflow-pop"
                  trigger={(
                    <button
                      type="button"
                      className={`asv-tool-btn is-icon asv-overflow-btn${overflowOpen ? ' is-open' : ''}${props.usageLimits?.level === 'warn' ? ' is-warn' : props.usageLimits?.level === 'bad' ? ' is-bad' : ''}`}
                      aria-label="更多会话控制与用量"
                      aria-haspopup="dialog"
                      aria-expanded={overflowOpen}
                      title="更多会话控制与用量"
                      onClick={() => setOverflowOpen((open) => !open)}
                    >
                      <MoreHorizontal size={15} aria-hidden="true" />
                    </button>
                  )}
                >
                  {(foldReadOnly || hasNetworkItem) && (
                    <div className="asv-pop-section">
                      <div className="asv-pop-heading">会话控制</div>
                      {foldReadOnly && props.permission && (
                        <button
                          type="button"
                          className={`asv-pop-row asv-overflow-toggle${props.permission.state.readOnly ? ' is-selected' : ''}`}
                          disabled={Boolean(props.controlsBusy)}
                          aria-pressed={props.permission.state.readOnly}
                          title={`打开${READ_ONLY_LABEL}：${READ_ONLY_DESCRIPTION}`}
                          onClick={() => props.permission!.onChange({ ...props.permission!.state, readOnly: !props.permission!.state.readOnly })}
                        >
                          <Eye size={14} aria-hidden="true" />
                          <span className="asv-pop-row-main">
                            <span className="asv-pop-row-title">{READ_ONLY_LABEL}</span>
                          </span>
                          <span className="asv-pop-badge">{props.permission.state.readOnly ? '已开启' : '关闭'}</span>
                        </button>
                      )}
                      {props.onNetworkChange && (
                        <button
                          type="button"
                          className={`asv-pop-row asv-overflow-toggle${props.network ? ' is-selected' : ''}`}
                          disabled={props.running || props.controlsBusy}
                          aria-pressed={Boolean(props.network)}
                          onClick={() => props.onNetworkChange!(!props.network)}
                        >
                          <Globe size={14} aria-hidden="true" />
                          <span className="asv-pop-row-main">
                            <span className="asv-pop-row-title">命令联网</span>
                          </span>
                          <span className={`asv-pop-badge${props.network ? ' is-ok' : ''}`}>{props.network ? '联网' : '不联网'}</span>
                        </button>
                      )}
                      {!props.direct && !props.onNetworkChange && props.network === true && (
                        <div className="asv-overflow-stat">
                          <span>网络</span>
                          <span>联网</span>
                        </div>
                      )}
                    </div>
                  )}
                  {(props.usageLimits || props.usage) && (
                    <div className="asv-pop-section">
                      <div className="asv-pop-heading">用量与额度</div>
                      {props.usageLimits && (
                        <div className="asv-overflow-usage">
                          {props.usageLimits.windows.map((window, index) => (
                            <div key={index} className="asv-usage-row">
                              <div className="asv-usage-line">
                                <span className="asv-usage-label">{window.label}</span>
                                <span className="asv-usage-used">{window.used}</span>
                              </div>
                              <div className={`asv-usage-bar is-${window.level}`}><i style={{ width: `${window.percent}%` }} /></div>
                              {window.reset && <div className="asv-usage-reset">{window.reset}</div>}
                            </div>
                          ))}
                        </div>
                      )}
                      {props.usage && (
                        <div className="asv-overflow-stat" title={`输入 ${props.usage.input} · 输出 ${props.usage.output}`}>
                          <span>上下文 tokens</span>
                          <span className="asv-overflow-mono">{formatTokenCount(props.usage.total)}</span>
                        </div>
                      )}
                    </div>
                  )}
                </ComposerPopover>
              )}
              <div className="asv-composer-submit">
                {showSteer && (
                  <button type="button" className="asv-chip asv-composer-ctrl"
                    title={attached.length > 0 ? '即时引导仅支持纯文本，含附件请移除附件或按 Enter 留到下一轮' : '把文字发给正在执行的这一轮，不中断任务'}
                    disabled={!draft.trim() || attached.length > 0 || preparing > 0 || props.sending || props.steering || props.interrupting}
                    onClick={async () => {
                      const startDraft = draft;
                      const startKey = draftKey;
                      const ok = await props.onSteer!(startDraft.trim());
                      if (ok && draftKeyRef.current === startKey && draftRef.current === startDraft && !attachedRef.current.length) clearDraft();
                    }}>{props.steering ? '等待送达…' : '立即引导'}</button>
                )}
                {props.running && (
                  <button type="button" className="asv-round-btn" disabled={props.interrupting} onClick={props.onInterrupt} aria-label="中断本轮" title="中断本轮">
                    <Square size={12} fill="currentColor" />
                  </button>
                )}
                {showSendBtn && (
                  <button
                    type="button"
                    className="asv-round-btn is-primary"
                    disabled={(!draft.trim() && count === 0) || props.sending || props.steering || blocked || preparing > 0 || brain.isBusy() || queueBusy}
                    onClick={() => void send()}
                    aria-label={localSlashCommand ? '执行命令' : queueing ? '加入队列' : '发送'}
                    title={localSlashCommand ? '执行斜杠命令（Enter）' : queueing ? '加入队列，本轮结束后发送（Enter）' : '发送（Enter）· Shift+Enter 换行'}
                  >
                    <ArrowUp size={16} strokeWidth={2.25} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="asv-composer is-ended">{props.endedText ?? '会话已结束，当前为只读回放'}</div>
      )}
      {hasEndedStrip && (
        <div className="asv-context-strip">
          {props.permission ? (
            <Chip icon={<Lock size={12} />}>
              {props.permission.support.asksNoApprovals ? '无审批提示' : PERMISSION_CHOICE_LABELS[props.permission.state.permissionMode]}
              {props.permission.state.readOnly ? ` · ${READ_ONLY_LABEL}` : ''}
            </Chip>
          ) : props.policy ? (
            <Chip icon={<Lock size={12} />}>{POLICY_LABELS[props.policy]}</Chip>
          ) : !props.direct && props.readOnly !== undefined ? (
            <Chip icon={<Lock size={12} />}>{props.readOnly ? POLICY_LABELS['read-only'] : POLICY_LABELS['workspace-write']}</Chip>
          ) : props.readOnly && <Chip icon={<Lock size={12} />}>{POLICY_LABELS['read-only']}</Chip>}
          {!props.direct && props.network === true && <Chip icon={<Globe size={12} />}>联网</Chip>}
          <span className="asv-strip-spacer" />
          <ContextWatermarkChip usage={props.contextUsage} />
          {props.usageLimits && <UsageLimitChip summary={props.usageLimits} />}
          {props.usage && (
            <span className="asv-chip" title={`输入 ${props.usage.input} · 输出 ${props.usage.output}`}>
              {formatTokenCount(props.usage.total)} tokens
            </span>
          )}
        </div>
      )}
    </div>
  );
});

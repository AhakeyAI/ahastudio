// NewWorkstreamModal — starts a Workstream in two steps: pick a template for the person's role, then
// name it and choose where it runs, its models and its autonomy. The template's playbook becomes a
// shared document the Orchestrator and its agents start with, and its panels are pinned in the Workstream.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import {
  Bug, ChevronDown, ChevronUp, CodeXml, Database, Folder, FolderPlus, FlaskConical, Layers, ListChecks, Lock, Monitor, MoveRight, PenTool, Pencil, Rocket, SquareDashed,
  type LucideIcon,
} from 'lucide-react';
import { useAgentHarnesses } from '../../hooks/useAgentHarnesses';
import { useProviderModels } from '../../hooks/useProviderModels';
import { choiceProblem, cliLabel, findModel, type ModelChoice } from '../../lib/agent-model-settings';
import {
  AGENT_PERMISSION_CHOICES, PERMISSION_CHOICE_LABELS, isUnsandboxedChoice, permissionChoiceDescription, sessionPermissionSupport, fallbackReasonText,
  type AgentPermissionChoice,
} from '../../lib/agent-permissions';
import { AUTONOMY_PRESETS, AUTONOMY_PRESET_IDS, DEFAULT_AUTONOMY_PRESET, autonomySetup, type AutonomyPresetId } from '../../lib/autonomy-presets';
import { parseListInput, remoteNameProblem } from '../../lib/git-delivery-ui-model';
import { agentPermissionsClient } from '../../lib/agent-permissions-client';
import { effortLabel } from '../../lib/composer-tokens';
import {
  canLaunchAgent, isCliEnabled, launcherAgents, launcherCatalog, launcherPrefs, resolveDefaultAgent, resolveLaunchPermission,
} from '../../lib/launcher-catalog';
import { composerFocusRequests } from '../../lib/launch-actions';
import { isSamePath } from '../../lib/git-panel-model';
import { localToolsStore } from '../../lib/local-tools-store';
import { repoConflicts, uniqueFolders, type NewWorkstreamRequest } from '../../lib/new-conversation-model';
import { initialModelSetup, modelSetupChanges, skillClis, skillOffer, type WorkstreamModelSetup } from '../../lib/new-workstream-setup';
import { folderName } from '../../lib/session-title';
import { widgetsApi } from '../../lib/widget-client';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  ANSWERS_MAX_BYTES, PLAYBOOK_PATH, WORKSTREAM_CATEGORIES, answersBytes, defaultWorkstreamName, readTemplateCategory, workstreamCategory, workstreamGoal,
  workstreamPlaybook, writeTemplateCategory,
  type WorkstreamTemplateArt as ArtName,
} from '../../lib/workstream-templates';
import type { AgentDriverId, AgentHarness, AgentModelSettings, CliSkillStatus, Workstream } from '../../types';
import { ModelFields } from '../AgentModelEditor';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  isMacPlatform,
} from '../ui';
import { WorkstreamTemplateArt } from './WorkstreamTemplateArt';
import './launcher.css';
import './new-workstream.css';

const TEMPLATE_ICONS: Record<ArtName, LucideIcon> = {
  branch: CodeXml, scan: Bug, migrate: MoveRight, explore: FlaskConical, overlap: Layers, hub: Database, pen: PenTool, launch: Rocket,
  check: ListChecks, blank: SquareDashed,
};

const AUTONOMY_LEVEL: Record<AgentPermissionChoice, number> = { own: 0, ask: 1, 'accept-edits': 2, auto: 2, 'full-access': 3 };

function AutonomyBars({ level: on }: { level: number }) {
  return (
    <span className="nws-bars" aria-hidden="true">
      {[1, 2, 3].map((level) => <i key={level} data-on={level <= on || undefined} />)}
    </span>
  );
}

/** One model field: the CLI, model and effort behind a single button. */
function ModelSelect({ id, label, role, value, harnesses, disabled, optional, onChange }: {
  id: string;
  label: string;
  role: 'coordinator' | 'task';
  value: ModelChoice;
  harnesses: readonly AgentHarness[] | null;
  disabled: boolean;
  /** May be left to the coordinator. */
  optional?: boolean;
  onChange: (next: ModelChoice) => void;
}) {
  const provider = useProviderModels(value.cliId);
  const model = value.model.trim();
  const shown = !value.cliId ? '由协调者决定' : [
    cliLabel(value.cliId),
    model ? (provider && findModel(provider.models, model)?.displayName) || model : '默认模型',
    ...(value.effort ? [effortLabel(value.effort)] : []),
  ].join(' · ');
  return (
    <div className="nws-field">
      <span className="nws-label" id={`${id}-label`}>{label}</span>
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="nws-select" aria-labelledby={`${id}-label ${id}-value`} disabled={disabled}>
            {value.cliId && <TerminalProfileIcon id={value.cliId} size={14} />}
            <span id={`${id}-value`}>{shown}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="nws-model-pop" aria-label={label}>
          <ModelFields role={role} value={value} harnesses={harnesses} disabled={disabled} onChange={onChange} />
          {optional && value.cliId && (
            <Button variant="ghost" size="sm" onClick={() => onChange({ cliId: null, model: '', effort: null })}>改为由协调者决定</Button>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export interface NewWorkstreamModalProps {
  request: NewWorkstreamRequest | null;
  onClose: () => void;
  /** Project folders the sidebar knows (in sidebar order). */
  knownFolders: readonly string[];
  pickFolder: (initialPath?: string) => Promise<string | null | undefined>;
  /** Opens (or focuses) the Orchestrator tab; `cliId` is the driver it was created with, when known. */
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  /** A Workstream was created from this request. */
  onCreated?: (request: NewWorkstreamRequest) => void;
  onNotify?: (message: string) => void;
}

export function NewWorkstreamModal(props: NewWorkstreamModalProps) {
  const { request, onClose } = props;
  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => { if (!open) onClose(); }}>
      {request && <NewWorkstreamBody key={request.nonce} {...props} request={request} />}
    </Dialog>
  );
}

function NewWorkstreamBody({
  request, onClose, knownFolders, pickFolder, onOpenOrchestrator, onCreated, onNotify,
}: NewWorkstreamModalProps & { request: NewWorkstreamRequest }) {
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const local = useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
  const wsState = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const snapshot = wsState.available ? wsState.snapshot : null;

  const [step, setStep] = useState<'template' | 'setup'>('template');
  const [categoryId, setCategoryId] = useState(() => readTemplateCategory(localStorage));
  const category = workstreamCategory(categoryId);
  const [templateId, setTemplateId] = useState(() => category.templates[0].id);
  const template = category.templates.find((item) => item.id === templateId) ?? category.templates[0];
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());

  /** Null while the person keeps the suggested name. */
  const [name, setName] = useState<string | null>(null);
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const folders = useMemo(
    () => uniqueFolders(request.repo ? [request.repo] : [], knownFolders, extraFolders),
    [request.repo, knownFolders, extraFolders],
  );
  const [repos, setRepos] = useState<string[]>(() => (request.repo ?? knownFolders[0] ? [request.repo ?? knownFolders[0]] : []));
  const conflict = repoConflicts(repos, snapshot?.workstreams ?? [])[0];

  const signedOut = useMemo(() => new Set(Object.keys(local.checks).filter((id) => {
    const state = local.checks[id]?.auth?.finding?.state;
    return state === 'signed-out' || state === 'expired';
  })), [local.checks]);
  const agents = launcherAgents(catalog, 'orchestrator')
    .filter((agent) => canLaunchAgent(agent, 'orchestrator') && isCliEnabled(agent.id, prefs) && !signedOut.has(agent.id));
  const defaultCli = request.orchestratorCli && agents.some((agent) => agent.id === request.orchestratorCli)
    ? request.orchestratorCli
    : resolveDefaultAgent(prefs.defaultOrchestratorCli, agents, 'orchestrator');

  const [advanced, setAdvanced] = useState(true);
  const { harnesses, error: harnessError } = useAgentHarnesses();
  const [globalModels, setGlobalModels] = useState<AgentModelSettings | null>(null);
  useEffect(() => {
    let live = true;
    const read = window.vibeMeet?.orchestrationSettings?.get;
    void (read ? read().then((settings) => settings.agentModels ?? {}, () => ({})) : Promise.resolve({}))
      .then((models) => { if (live) setGlobalModels(models); });
    return () => { live = false; };
  }, []);
  const [modelPick, setModelPick] = useState<WorkstreamModelSetup | null>(null);
  const models = modelPick ?? initialModelSetup(globalModels ?? {}, defaultCli as AgentDriverId);
  const cliId = models.coordinator.cliId ?? defaultCli as AgentDriverId;
  const cli = agents.find((item) => item.id === cliId) ?? null;
  const modelProblem = harnesses && (choiceProblem('coordinator', models.coordinator, harnesses)
    ?? (models.sameForAgents ? choiceProblem('task', models.coordinator, harnesses) && '子 Agent 不能用这个 CLI，请取消勾选后单独选择。' : null)
    ?? (!models.sameForAgents && models.agent.cliId ? choiceProblem('task', models.agent, harnesses) : null));

  const permissionSettings = useSyncExternalStore(agentPermissionsClient.subscribe, agentPermissionsClient.getSnapshot);
  /** A preset, or one tool permission with everything else at its default. */
  const [autonomy, setAutonomy] = useState<AutonomyPresetId | AgentPermissionChoice>(DEFAULT_AUTONOMY_PRESET);
  const preset = AUTONOMY_PRESET_IDS.find((id) => id === autonomy) ?? null;
  const [remotes, setRemotes] = useState('');
  const remoteList = parseListInput(remotes);
  const remoteProblem = preset === 'autonomous' ? remoteList.map(remoteNameProblem).find(Boolean) ?? null : null;
  const setup = preset && autonomySetup(preset, remoteList);
  const { permission, fallbackReason } = resolveLaunchPermission(cliId, cli?.capabilities, permissionSettings, {
    permissionMode: setup ? setup.permissionMode : autonomy as AgentPermissionChoice, readOnly: false,
  });
  const autonomyLabel = preset ? AUTONOMY_PRESETS[preset].label : PERMISSION_CHOICE_LABELS[permission.permissionMode];
  const autonomyModes = AGENT_PERMISSION_CHOICES.filter((choice) =>
    sessionPermissionSupport({ provider: cliId, capabilities: cli?.capabilities ?? null }).permissionModes.includes(choice));

  /** Per template, so going back to look at another one loses nothing. */
  const [allAnswers, setAllAnswers] = useState<Record<string, string[]>>({});
  const answers = allAnswers[template.id] ?? [];
  const setAnswer = (index: number, text: string) => setAllAnswers((all) => {
    const next = (template.questions ?? []).map((_, at) => all[template.id]?.[at] ?? '');
    next[index] = text;
    return { ...all, [template.id]: next };
  });
  const answersTooLong = answersBytes(answers) > ANSWERS_MAX_BYTES;

  const skill = template.skill?.name ?? null;
  const skillKey = skill && globalModels ? [skill, ...skillClis(models)].join(' ') : null;
  const [skillCheck, setSkillCheck] = useState<{ key: string; status: Record<string, CliSkillStatus> } | null>(null);
  useEffect(() => {
    if (!skillKey) return;
    let live = true;
    const [name, ...cliIds] = skillKey.split(' ');
    void getWorkstreamTransport().skillStatus({ skill: name, cliIds })
      .then((res) => { if (live) setSkillCheck({ key: skillKey, status: res.ok ? res.status : {} }); });
    return () => { live = false; };
  }, [skillKey]);
  const offer = skillKey && skillCheck?.key === skillKey ? skillOffer(models, skillCheck.status, cliLabel) : null;
  const [skillPick, setSkillPick] = useState<boolean | null>(null);
  const useSkill = Boolean(offer?.usable && (skillPick ?? offer.preset));

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A failed start continues where it stopped, so a retry never creates a second Workstream.
  const progress = useRef<{
    workstream: Workstream | null;
    models: Set<string>;
    playbook: boolean;
    widgets: Set<number>;
    widgetsOff: boolean;
    running: boolean;
  }>({ workstream: null, models: new Set(), playbook: false, widgets: new Set(), widgetsOff: false, running: false });
  const [created, setCreated] = useState<string | null>(null);

  const blocker = !snapshot
    ? (wsState.loaded ? 'Workstream 当前没有启用。' : '正在读取 Workstream…')
    : snapshot.readOnly
      ? 'Workstream 数据来自更新的版本，当前只读，不能新建。'
      : !agents.length
        ? (catalog.loaded ? '没有找到能当协调者的 Agent，请先在设置里安装并登录 Codex 或 Claude Code。' : '正在检测本机 Agent…')
        : null;
  const suggestedName = defaultWorkstreamName(template, repos[0] ? folderName(repos[0]) : null);
  const finalName = (name ?? suggestedName).trim();
  const canStart = !blocker && !modelProblem && !remoteProblem && Boolean(harnesses && globalModels && cli) && repos.length > 0 && Boolean(finalName)
    && !answersTooLong && (!skill || offer !== null);

  const chooseCategory = (id: string) => {
    const next = workstreamCategory(id);
    writeTemplateCategory(localStorage, next.id);
    setCategoryId(next.id);
    setTemplateId(next.templates[0].id);
  };
  const onCardKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
    if (!delta) return;
    event.preventDefault();
    const list = category.templates;
    const next = list[(list.findIndex((item) => item.id === template.id) + delta + list.length) % list.length];
    setTemplateId(next.id);
    cardRefs.current.get(next.id)?.focus();
  };

  const addFolder = async () => {
    const picked = await pickFolder(repos[0]);
    if (!picked) return;
    setExtraFolders((list) => uniqueFolders(list, [picked]));
    setRepos((list) => uniqueFolders(list, [picked]));
  };

  const start = async () => {
    const run = progress.current;
    if (!canStart || run.running) return;
    run.running = true;
    setBusy(true);
    setError(null);
    try {
      const transport = getWorkstreamTransport();
      if (!run.workstream) {
        const res = await transport.createWorkstream({
          title: finalName, goal: workstreamGoal(template, answers), repoPaths: repos, cliId, permission, template: { id: template.id, version: template.version ?? 1 },
          ...(setup ? { network: setup.network, gitDelivery: setup.gitDelivery } : {}),
        });
        if (!res.ok) return setError(res.error);
        run.workstream = res.workstream;
        setCreated(res.workstream.title);
        void workstreamClient.refresh();
      }
      const workstream = run.workstream;
      // The Orchestrator reads its model settings and setup notes when it starts, so they finish before ensureOrchestrator;
      // the independent writes run in parallel while preserving per-item retry idempotency.
      const setupTasks: Promise<string | null>[] = [];
      for (const { role, setting } of modelSetupChanges(models, globalModels ?? {})) {
        if (run.models.has(role)) continue;
        setupTasks.push(
          transport.setAgentModel({ workstreamId: workstream.id, role, setting }).then((res) => {
            if (!res.ok) return `模型设置没有保存：${res.error}`;
            run.models.add(role);
            return null;
          }, (cause: unknown) => `模型设置没有保存：${cause instanceof Error ? cause.message : String(cause)}`),
        );
      }
      const playbook = workstreamPlaybook(template, { answers, useSkill });
      if (playbook && !run.playbook) {
        setupTasks.push(
          transport.writeDoc({ workstreamId: workstream.id, path: PLAYBOOK_PATH, text: playbook }).then((res) => {
            if (!res.ok) return `模板规则没有保存：${res.error}`;
            run.playbook = true;
            return null;
          }, (cause: unknown) => `模板规则没有保存：${cause instanceof Error ? cause.message : String(cause)}`),
        );
      }
      const widgets = run.widgetsOff ? null : widgetsApi();
      if (widgets) {
        for (const [index, widget] of (template.initialWidgets ?? []).entries()) {
          if (run.widgets.has(index)) continue;
          setupTasks.push(
            widgets.create({ workstreamId: workstream.id, name: widget.name, html: widget.html, workspaceRead: widget.workspaceRead === true }).then((res) => {
              // Widgets are switched off in the settings (or absent): the Workstream starts without its panels.
              if (!res || (!res.ok && res.detail === 'off')) {
                run.widgetsOff = true;
                return null;
              }
              if (!res.ok) return `初始面板没有保存：${res.error}`;
              run.widgets.add(index);
              return null;
            }, (cause: unknown) => `初始面板没有保存：${cause instanceof Error ? cause.message : String(cause)}`),
          );
        }
      }
      const setupErrors = await Promise.all(setupTasks);
      const firstSetupError = setupErrors.find((msg): msg is string => Boolean(msg));
      if (firstSetupError) return setError(firstSetupError);
      const activeError = await workstreamClient.setActive(workstream.id);
      if (activeError) return setError(activeError);
      const orchestrator = await transport.ensureOrchestrator({ workstreamId: workstream.id });
      if (!orchestrator.ok) return setError(`协调者没有启动：${orchestrator.error}`);
      composerFocusRequests.request(orchestrator.sessionId);
      onOpenOrchestrator(orchestrator.sessionId, workstream.orchestratorCwd, cliId, workstream.id);
      onCreated?.(request);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      run.running = false;
      setBusy(false);
    }
  };

  const openExisting = async (workstream: Workstream) => {
    setBusy(true);
    setError(null);
    try {
      const activeError = await workstreamClient.setActive(workstream.id);
      if (activeError) return setError(activeError);
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: workstream.id });
      if (!res.ok) return setError(res.error);
      composerFocusRequests.request(res.sessionId);
      onOpenOrchestrator(res.sessionId, workstream.orchestratorCwd, undefined, workstream.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const mac = isMacPlatform();
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter' || !(mac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    if (step === 'template') setStep('setup');
    else void start();
  };

  const nameRef = useRef<HTMLInputElement>(null);
  // Going on selects the suggested name; coming back returns the focus to the picked card.
  const wentBack = useRef(false);
  useEffect(() => {
    if (step === 'setup') nameRef.current?.select();
    else if (wentBack.current) cardRefs.current.get(template.id)?.focus();
  }, [step]);
  const locked = busy || created !== null;
  const TemplateIcon = TEMPLATE_ICONS[template.art];
  const repoText = repos.length ? repos.map(folderName).join('、') : '选择 Git 仓库';

  return (
    <DialogContent
      size="lg"
      className="nws"
      busy={busy}
      onKeyDown={onKeyDown}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cardRefs.current.get(template.id)?.focus();
      }}
    >
      <div className="nws-art" data-step={step}>
        <WorkstreamTemplateArt name={template.art} />
        {step === 'setup' && (
          <>
            <span className="nws-tag">本机</span>
            <span className="nws-private"><Lock size={13} aria-hidden="true" />只在这台电脑上运行</span>
          </>
        )}
      </div>

      {step === 'template' ? (
        <div className="nws-main">
          <DialogTitle className="nws-kicker">新建 Workstream</DialogTitle>
          <DialogDescription className="nws-sr">先选一个模板，再设置名称、运行位置和模型。</DialogDescription>
          <h2 className="nws-heading">
            从
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="nws-category" aria-label={`角色：${category.label}，点击更换`}>
                  {category.label}<ChevronDown size={15} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuRadioGroup value={category.id} onValueChange={chooseCategory}>
                  {WORKSTREAM_CATEGORIES.map((item) => <DropdownMenuRadioItem key={item.id} value={item.id}>{item.label}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            模板开始
          </h2>
          <div className="nws-cards" role="radiogroup" aria-label={`${category.label}模板`}>
            {category.templates.map((item) => (
              <button
                key={item.id}
                ref={(node) => { if (node) cardRefs.current.set(item.id, node); else cardRefs.current.delete(item.id); }}
                type="button"
                role="radio"
                aria-checked={item.id === template.id}
                tabIndex={item.id === template.id ? 0 : -1}
                className="nws-card"
                onClick={() => setTemplateId(item.id)}
                onDoubleClick={() => { setTemplateId(item.id); setStep('setup'); }}
                onKeyDown={onCardKeyDown}
              >
                <span className="nws-card-title">{item.title}</span>
                <span className="nws-card-text">{item.summary}</span>
              </button>
            ))}
          </div>
          <div className="nws-foot">
            <Button onClick={() => setStep('setup')}>继续</Button>
          </div>
        </div>
      ) : (
        <div className="nws-main">
          <DialogTitle className="nws-kicker">新建 Workstream</DialogTitle>
          <DialogDescription className="nws-sr">设置名称、运行位置、模型和自主程度。</DialogDescription>
          <div className="nws-name">
            <span className="nws-name-icon" aria-hidden="true"><TemplateIcon size={18} /></span>
            <label className="nws-name-field">
              <span className="nws-name-size" aria-hidden="true">{name ?? suggestedName}</span>
              <input
                ref={nameRef}
                autoFocus
                aria-label="名称"
                value={name ?? suggestedName}
                maxLength={200}
                spellCheck={false}
                disabled={locked}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <Pencil size={14} aria-hidden="true" />
          </div>

          {template.questions && (
            <section className="nws-brief" aria-labelledby="nws-brief">
              <h3 className="nws-section" id="nws-brief">先说清楚<small>可以不填，协调者会先问你</small></h3>
              {template.questions.map((question, index) => (
                <label key={question.label} className="nws-field">
                  <span className="nws-label">{question.label}</span>
                  <textarea
                    className="aha-ui-input nws-answer" rows={1} value={answers[index] ?? ''} placeholder={question.placeholder} disabled={locked}
                    aria-invalid={answersTooLong || undefined} aria-describedby={answersTooLong ? 'nws-brief-error' : undefined}
                    onChange={(event) => setAnswer(index, event.target.value)}
                  />
                </label>
              ))}
              {answersTooLong && <p id="nws-brief-error" className="nws-error" role="alert">写得太长了，合计大约 400 个汉字以内。更多细节可以启动后在对话里说。</p>}
              {skill && (
                <div className="nws-field">
                  {offer?.usable && (
                    <label className="nws-same">
                      <input type="checkbox" checked={useSkill} disabled={locked} aria-describedby="nws-skill-status" onChange={(event) => setSkillPick(event.target.checked)} />
                      使用 {skill} skill
                    </label>
                  )}
                  <p id="nws-skill-status" className="nws-hint" role="status">
                    {!offer ? `正在检查 ${skill} skill…` : offer.usable ? offer.text : `没有找到 ${skill} skill，会按模板自带的步骤进行。`}
                  </p>
                </div>
              )}
            </section>
          )}

          <h3 className="nws-section" id="nws-where">运行位置</h3>
          <div className="nws-where" role="group" aria-labelledby="nws-where">
            <span className="nws-select is-static"><Monitor size={14} aria-hidden="true" /><span>本机</span></span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="nws-select" aria-label={`仓库：${repoText}`} title={repos.join('\n')} disabled={locked}>
                  <Folder size={14} aria-hidden="true" />
                  <span>{repoText}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="nws-menu">
                {folders.map((path) => {
                  const checked = repos.some((item) => isSamePath(item, path));
                  return (
                    <DropdownMenuCheckboxItem
                      key={path}
                      checked={checked}
                      title={path}
                      onSelect={(event) => event.preventDefault()}
                      onCheckedChange={(on) => setRepos((list) => (on ? uniqueFolders(list, [path]) : list.filter((item) => !isSamePath(item, path))))}
                    >
                      {folderName(path)}{checked && repos.length > 1 && isSamePath(repos[0], path) ? '（主仓库）' : ''}
                    </DropdownMenuCheckboxItem>
                  );
                })}
                {folders.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={() => void addFolder()}>
                  <FolderPlus size={14} aria-hidden="true" /> 选择其他目录…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {conflict && !created && (
            <p className="nws-conflict">
              <span>「{folderName(conflict.path)}」已经在 Workstream「{conflict.workstream.title}」里。</span>
              <button type="button" className="wl-link" disabled={busy} onClick={() => void openExisting(conflict.workstream)}>打开它</button>
            </p>
          )}

          <button type="button" className="nws-advanced" aria-expanded={advanced} aria-controls="nws-advanced" onClick={() => setAdvanced(!advanced)}>
            高级设置{advanced ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          </button>
          <div id="nws-advanced" className="nws-advanced-body" hidden={!advanced}>
            <ModelSelect
              id="nws-coordinator" label="协调者模型" role="coordinator" value={models.coordinator} harnesses={harnesses} disabled={locked || !globalModels}
              onChange={(coordinator) => setModelPick({ ...models, coordinator })}
            />
            <label className="nws-same">
              <input
                type="checkbox"
                checked={models.sameForAgents}
                disabled={locked || !globalModels}
                onChange={(event) => setModelPick({ ...models, sameForAgents: event.target.checked })}
              />
              子 Agent 使用和协调者相同的模型
            </label>
            <ModelSelect
              id="nws-agent" label="子 Agent 模型" role="task" optional value={models.sameForAgents ? models.coordinator : models.agent} harnesses={harnesses}
              disabled={locked || !globalModels || models.sameForAgents} onChange={(agent) => setModelPick({ ...models, agent })}
            />
            <div className="nws-field">
              <span className="nws-label" id="nws-autonomy-label">自主程度</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="nws-select" aria-labelledby="nws-autonomy-label nws-autonomy-value" disabled={locked}>
                    <AutonomyBars level={preset ? AUTONOMY_PRESETS[preset].level : AUTONOMY_LEVEL[permission.permissionMode]} />
                    <span id="nws-autonomy-value">{autonomyLabel}</span>
                    <ChevronDown size={14} aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="nws-menu">
                  <DropdownMenuRadioGroup value={autonomy} onValueChange={(value) => setAutonomy(value as AutonomyPresetId | AgentPermissionChoice)}>
                    {AUTONOMY_PRESET_IDS.map((id) => (
                      <DropdownMenuRadioItem key={id} value={id}>
                        <span className="nws-choice"><span>{AUTONOMY_PRESETS[id].label}</span><small>{AUTONOMY_PRESETS[id].description}</small></span>
                      </DropdownMenuRadioItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>只选工具权限（不联网，不推送）</DropdownMenuLabel>
                    {autonomyModes.map((choice) => (
                      <DropdownMenuRadioItem key={choice} value={choice}>
                        <span className="nws-choice"><span>{PERMISSION_CHOICE_LABELS[choice]}</span><small>{permissionChoiceDescription(choice, cliId)}</small></span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <p className={`nws-hint${isUnsandboxedChoice(permission.permissionMode, cliId) ? ' is-warning' : ''}`}>
                {preset ? AUTONOMY_PRESETS[preset].description : permissionChoiceDescription(permission.permissionMode, cliId)}
              </p>
              {fallbackReason && (
                <p className="nws-hint is-warning">{cliLabel(cliId)}{fallbackReasonText(fallbackReason)}，会按「{PERMISSION_CHOICE_LABELS[permission.permissionMode]}」运行，所以审批会更多。</p>
              )}
              {preset === 'autonomous' && (
                <label className="nws-field">
                  <span className="nws-label">允许自动推送到的远程</span>
                  <input className="nws-select" value={remotes} placeholder="例如 origin；留空则不推送" spellCheck={false} disabled={locked} onChange={(event) => setRemotes(event.target.value)} />
                  {remoteProblem && <span className="nws-hint is-warning">{remoteProblem}</span>}
                </label>
              )}
            </div>
          </div>

          {(blocker ?? modelProblem ?? harnessError) && <p className="nws-note" role="status">{blocker ?? modelProblem ?? harnessError}</p>}
          {error && <p className="nws-error" role="alert">{error}{created && ` 「${created}」已经创建，重试会接着启动，不会重复创建。`}</p>}

          <div className="nws-foot">
            <Button variant="ghost" disabled={locked} onClick={() => { wentBack.current = true; setStep('template'); }}>返回</Button>
            <Button disabled={!canStart || busy} onClick={() => void start()}>{busy ? '正在启动…' : created ? '重试' : '启动 Workstream'}</Button>
          </div>
        </div>
      )}
    </DialogContent>
  );
}

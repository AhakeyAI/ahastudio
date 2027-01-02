import { InitialMain } from '../artifacts/RoomComposerConfigPopover';
import type { RoomMemberConfig } from '../../../electron/artifacts/room-config';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, ArrowRight, Check, CheckCircle2, ChevronDown, FolderOpen, Play } from 'lucide-react';
import type { AgentModelSetting, ArtifactDescriptor } from '../../types';
import { launcherPrefs } from '../../lib/launcher-catalog';
import { localToolsStore, type ActionResult } from '../../lib/local-tools-store';
import {
  ROOM_ENGINES, roomEngineChoices, roomModelProblem, saveRoomDefaults, type RoomEngine, type RoomFolder,
} from '../../lib/room-onboarding-model';
import { roomError } from '../artifacts/room-model';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input, LoadingSpinner } from '../ui';
import { OnboardingEngines } from './OnboardingEngines';
import './room-onboarding.css';

export type RoomGuide = {
  firstRun: boolean;
  visible: boolean;
  onEnd: (outcome: 'skipped' | 'workstream') => void;
};

type ToolAction = 'open' | 'choose' | 'login' | 'check' | 'reset';
type Operation = string | { tool: ToolAction };

type Props = RoomGuide & {
  busy: boolean;
  onConfigure: (id?: string) => void;
  inspectFolder: (path: string) => Promise<RoomFolder>;
  openFolder: (folder: RoomFolder, entry?: ArtifactDescriptor, initialMain?: RoomMemberConfig) => Promise<RoomFolder | undefined>;
  openDemo: () => Promise<void>;
};

function ModelField({ id, value, change, disabled }: {
  id: RoomEngine;
  value: string;
  change: (value: string) => void;
  disabled: boolean;
}) {
  const problem = roomModelProblem(id, value);
  return (
    <div>
      <label className="ro-model">
        默认模型
        <Input value={value} disabled={disabled} maxLength={128} aria-invalid={!!problem}
          onChange={(e) => change(e.target.value)}
          placeholder={id === 'pi' ? 'provider/model（留空使用引擎默认值）' : id === 'codex' ? '输入模型 ID 或留空，进入项目后可刷新目录' : '输入或选择模型 ID，留空使用引擎默认值'} />
      </label>
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}

export function RoomOnboardingView({ firstRun, visible, onEnd, busy, onConfigure, inspectFolder, openFolder, openDemo }: Props) {
  const tools = useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [step, setStep] = useState<1 | 2>(1);
  const [loaded, setLoaded] = useState(false);
  const [adjust, setAdjust] = useState<boolean>();
  const [suggestion, suggest] = useState<RoomEngine>();
  const savedKey = useRef<string | undefined>(undefined);
  const [manual, select] = useState<RoomEngine>();
  const [models, edit] = useState<Partial<Record<RoomEngine, string>>>({});
  const [efforts, setEfforts] = useState<Partial<Record<RoomEngine, string | null>>>({});
  const [saved, setSaved] = useState<AgentModelSetting>();
  const [folderMain, setFolderMain] = useState<RoomMemberConfig>();
  const [folder, setFolder] = useState<RoomFolder>();
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [operation, setOperation] = useState<Operation>('');
  const running = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const api = window.vibeMeet;

  useEffect(() => {
    if (!visible) return;
    let current = true;
    setLoaded(false);
    void Promise.all([
      localToolsStore.checkClis(ROOM_ENGINES),
      api.orchestrationSettings?.get().catch(() => undefined),
    ]).then(([checked, settings]) => {
      if (!current) return;
      const prior = settings?.agentModels?.coordinator;
      setSaved(prior);
      // Management changes supersede any draft made before opening that page.
      const key = JSON.stringify([launcherPrefs.getSnapshot().defaultOrchestratorCli, prior]);
      if (savedKey.current !== key) {
        savedKey.current = key;
        select(undefined);
        edit({});
        setEfforts({});
        setNote('');
      }
      if (!checked.ok) setError('本机检测未完成，请复检或前往设置。');
      setLoaded(true);
    });
    return () => { current = false; };
  }, [visible, api]);
  useEffect(() => {
    if (visible) title.current?.focus({ preventScroll: true });
  }, [step, visible]);

  const { engines, recommended, summary, pending, demoEnabled, demoHint } = roomEngineChoices(
    tools.tools, tools.checks, prefs.disabledClis,
  );
  // Keep the first valid suggestion across background arrivals and transient rechecks.
  const prior = engines.find(engine => engine.id === suggestion);
  const automatic = prior?.enabled && (prior.ready || prior.checking) ? prior : recommended;
  const configured = prefs.defaultOrchestratorCli ?? saved?.cliId;
  const preserve = !!configured && !manual;
  const target = manual ?? configured;
  const selected = target ? engines.find(engine => engine.id === target) : automatic;
  const targetName = selected?.name ?? tools.tools.find(tool => tool.id === configured)?.label ?? configured;
  useEffect(() => {
    if (loaded && !manual && !pending && automatic?.ready) suggest(automatic.id);
  }, [loaded, manual, pending, automatic?.ready, automatic?.id]);
  const expanded = !selected || !selected.ready || !!adjust;
  const model = selected ? models[selected.id] ?? (saved?.cliId === selected.id ? saved.model ?? '' : '') : '';
  const effort = selected && efforts[selected.id] !== undefined ? efforts[selected.id] :
    selected && saved?.cliId === selected.id && (saved.model ?? '') === model ? saved.effort : null;
  const blocked = !!operation || busy;
  const disabled = blocked || !loaded;

  const updating = typeof operation !== 'string';
  const canSkip = !operation || (updating && operation.tool === 'check');

  async function run(label: Operation, action: () => Promise<void>) {
    if (running.current || busy) return;
    running.current = true;
    setOperation(label);
    setError('');
    setNote('');
    try {
      await action();
    } catch (e) {
      setError(roomError(e));
    } finally {
      running.current = false;
      setOperation('');
    }
  }

  function toolAction(id: string, kind: ToolAction) {
    setAdjust(true);
    void run({ tool: kind }, async () => {
      let result: ActionResult;
      if (kind === 'choose') result = await localToolsStore.choose(id);
      else if (kind === 'reset') result = await localToolsStore.reset(id);
      else if (kind === 'open') result = await localToolsStore.openTerminal(id, 'open');
      else if (kind === 'login') result = await localToolsStore.openTerminal(id, id === 'pi' ? 'open' : 'login');
      else result = await localToolsStore.recheck(id);
      if (!result.ok) {
        setError(kind === 'choose' ? '无法使用此程序，请选择可执行文件。'
          : kind === 'login' ? '无法打开登录终端，请检查程序路径或前往设置。' : '复检未完成，请检查程序路径后重试。');
      } else if (kind === 'login') {
        setNote(id === 'pi' ? '请在 Pi 终端输入 /login，选择供应商并确认登录。' : '请在终端完成登录，然后点击对应引擎的「复检」。');
      }
    });
  }

  function next() {
    if (preserve) { setStep(2); return; }
    if (!selected?.manual || (!manual && !selected.ready) || roomModelProblem(selected.id, model)) return;
    void run('正在保存…', async () => {
      await saveRoomDefaults(api, launcherPrefs, selected.id, model, saved, effort);
      setSaved({ cliId: selected.id, model: model.trim() || null, effort: effort ?? null, mode: 'fixed' });
      select(undefined);
      setStep(2);
    });
  }
  async function enter(target: RoomFolder, entry?: ArtifactDescriptor, initialMain?: RoomMemberConfig) {
    const updated = await openFolder(target, entry, initialMain);
    if (updated) setFolder(updated);
    else onEnd('workstream');
  }
  function pick() {
    void run('正在检查文件夹…', async () => {
      const path = await api.pickCwd();
      if (!path) return;
      const target = await inspectFolder(path);
      setFolderMain(undefined);
      setFolder(target);
    });
  }
  function demo() {
    void run('正在确认 Codex 登录状态…', async () => {
      await openDemo();
      onEnd('workstream');
    });
  }
  function restoreExternal() {
    void run('正在准备恢复…', async () => {
      const reply = await api.profileBackup?.restoreExternal();
      if (!reply?.ok) setError(reply?.error || '无法恢复备份，请稍后重试。');
      else if (reply.value.scheduled) setNote('即将重启并切换到所选备份');
    });
  }
  const skip = () => {
    if (canSkip) onEnd('skipped');
  };
  return (
    <Dialog open={visible} onOpenChange={(open) => { if (!open) skip(); }}>
      <DialogContent className="room-onboarding" overlayClassName="ro-backdrop" size="lg"
        showCloseButton={false} busy={!canSkip} onPointerDownOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => { e.preventDefault(); title.current?.focus(); }}>
        <div className="ro-header">
          <div className="ro-top">
            <span className="ro-progress" aria-label={'第 ' + step + ' 步，共 2 步'}>
              <span className="ro-current">{step === 1 ? 1 : <Check size={13} />}</span>
              模型引擎 <i /> <span className={step === 2 ? 'ro-current' : ''}>2</span> 项目文件夹
            </span>
            <Button variant="ghost" size="sm" onClick={skip} disabled={!canSkip}>稍后再说</Button>
          </div>
          <DialogTitle ref={title} tabIndex={-1}>{step === 1 ? '选择讨论室的默认引擎' : '从项目文件夹开始'}</DialogTitle>
          <DialogDescription>
            {step === 1 ? '使用本机已安装的引擎。你可以随时在设置中更改。'
              : '选择已有项目，或从空文件夹开始。打开项目不会自动写入文件。'}
          </DialogDescription>
        </div>
        <div className="ro-body">
          {step === 1 && (
            <>
              {!loaded ? (
                <p className="ro-status" role="status"><LoadingSpinner /> 正在检测本机引擎与登录状态…</p>
              ) : (
                <>
                  {preserve && !selected && (
                    <div className="ro-summary" data-ready={false}>
                      <span>已选择：{targetName}（暂不支持讨论室直聊）</span>
                      <Button size="sm" variant="ghost" onClick={() => onConfigure(configured)}>去设置重新登录</Button>
                    </div>
                  )}
                  {selected && (
                    <div className="ro-summary" data-ready={selected.ready}>
                      {selected.ready ? (
                        <span><CheckCircle2 size={17} />{selected.id === recommended?.id ? summary
                          : '已就绪：' + selected.name + '（' + selected.status + '）'}</span>
                      ) : (
                        <span>已选择：{selected.name}（{selected.status}）</span>
                      )}
                      {selected.ready && (
                        <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setAdjust(!expanded)}>
                          {expanded ? '收起调整' : '调整引擎、路径与模型'} <ChevronDown size={14} />
                        </Button>
                      )}
                    </div>
                  )}
                  <InitialMain manage={onConfigure} scope={{ onboarding: true }} defaultPick busy={disabled}
                    value={selected && !preserve ? { modelConfig: { mode: 'custom', cliId: selected.id, model: model || null, effort } } : undefined}
                    change={({ modelConfig: pick }) => {
                      if (pick?.mode !== 'custom') return;
                      select(pick.cliId);
                      edit(prior => ({ ...prior, [pick.cliId]: pick.model ?? '' }));
                      setEfforts(prior => ({ ...prior, [pick.cliId]: pick.effort ?? null }));
                      setError('');
                      setNote('已预选，点击下一步保存。在具体项目中发送前需核对目录。');
                    }} />
                  <OnboardingEngines tools={tools} disabledClis={prefs.disabledClis} engines={engines} selected={selected?.id}
                    disabled={disabled} updating={updating} adjust={expanded} configure={onConfigure} act={toolAction}
                    select={id => { select(id); setError(''); setNote(''); }} />
                  {expanded && (
                    <>
                      {engines.some(engine => engine.manual && !engine.ready) && (
                        <p className="ro-help">登录状态未知时，请在终端确认后手动选择。</p>
                      )}
                      {selected?.manual && (
                        <ModelField key={selected.id} id={selected.id} value={model} disabled={disabled}
                          change={(value) => {
                            select(selected.id);
                            edit(prior => ({ ...prior, [selected.id]: value }));
                            setEfforts(prior => ({ ...prior, [selected.id]: null }));
                          }} />
                      )}
                      <div className="ro-limits">
                        <p>Codex 只读回合由操作系统逐轮断网，内置演示房仅支持 Codex。</p>
                        <p>Claude Code 和 Pi 在只读回合禁用写入与联网工具。Pi 主助手无联网调研工具，登录请在终端输入 /login。</p>
                        <p>OpenCode 受限只读，不保证严格离线，不支持原生传图、思考档位或运行中改向。</p>
                      </div>
                    </>
                  )}
                </>
              )}
            </>
          )}
          {step === 2 && (
            <>
              {folder ? (
                <RoomFolderChoice initial={folderMain} setInitial={setFolderMain} manage={onConfigure} folder={folder} blocked={blocked}
                  enter={(entry, config) => void run('正在打开项目…', () => enter(folder, entry, config))}
                  cancel={() => { setFolder(undefined); setError(''); }} />
              ) : (
                <div className="ro-project-actions">
                  <Button disabled={blocked} onClick={pick}><FolderOpen size={17} />选择或新建本地文件夹</Button>
                  <Button variant="outline" disabled={disabled || !demoEnabled} onClick={demo}>
                    <Play size={15} />先体验内置只读演示房
                  </Button>
                  {demoHint && <p className="ro-help">{demoHint}</p>}
                </div>
              )}
            </>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        {!updating && (operation || note) && <p className="ro-status" role="status">{operation || note}</p>}
        <div className="ro-footer">
          <Button className="ro-restore" size="sm" variant="ghost" disabled={blocked} onClick={restoreExternal}>
            已有旧数据？从外部备份恢复…
          </Button>
          {step === 1 ? (
            <>
              <span>{firstRun ? '可在「设置 › CLI 与 Agent」重新打开引导' : '关闭后返回讨论室'}</span>
              <Button disabled={disabled || (!preserve && (!selected?.manual || !!roomModelProblem(selected.id, model)))} onClick={next}>
                下一步 <ArrowRight size={15} />
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" disabled={blocked} onClick={() => {
                setStep(1); setFolder(undefined); setError(''); setNote('');
              }}><ArrowLeft size={14} />上一步</Button>
              <span>默认引擎 · {targetName}</span>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RoomFolderChoice({ initial, setInitial, manage, folder, blocked, enter, cancel, cancelLabel = '重新选择' }: {
  manage: (id?: string) => void;
  initial?: RoomMemberConfig;
  setInitial: (value: RoomMemberConfig) => void;
  folder: RoomFolder;
  blocked: boolean;
  enter: (entry?: ArtifactDescriptor, initialMain?: RoomMemberConfig) => void;
  cancel: () => void;
  cancelLabel?: string;
}) {
  return (
    <div className="ro-folder">
      <b>{folder.existing ? '已绑定项目 · ' + folder.existing.title : folder.name}</b>
      <small>{folder.kind} · {folder.root}</small>
      {folder.overlap && <p>此文件夹与项目「{folder.overlap}」存在父子嵌套，目录重叠可能限制写入。请确认后继续。</p>}
      {!folder.existing && <InitialMain manage={manage} key={folder.root} scope={{ pickedFolder: folder.root }} value={initial} change={setInitial} />}
      {folder.products.length > 1 ? (
        <>
          <p>选择进入项目时要打开的产物</p>
          <div className="ro-products">
            {folder.products.map((entry) => (
              <Button key={entry.artifactId} variant="outline" disabled={blocked}
                onClick={() => enter(entry, initial)}>
                <span>{entry.entry}</span><ArrowRight size={14} />
              </Button>
            ))}
          </div>
        </>
      ) : (
        <Button disabled={blocked} onClick={() => enter(undefined, initial)}>
          {folder.existing ? '打开已有项目' : '确认创建项目'}
        </Button>
      )}
      <Button variant="ghost" disabled={blocked} onClick={cancel}>{cancelLabel}</Button>
    </div>
  );
}

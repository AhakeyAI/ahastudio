import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import * as Dropdown from '@radix-ui/react-dropdown-menu';
import type { CatalogSource, ModelCatalogScope } from '../../types';
import * as Popover from '@radix-ui/react-popover';
import { Check, ChevronDown, LockKeyhole, RefreshCw, Search, Shield, ShieldAlert, ShieldQuestion } from 'lucide-react';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { EffortSlider } from '../agent-session/ComposerModelPicker';
import { effortLabel } from '../../lib/composer-tokens';
import { useProviderModels } from '../../hooks/useProviderModels';
import { localToolsStore } from '../../lib/local-tools-store';
import { launcherPrefs } from '../../lib/launcher-catalog';
import { stageOverlayCoordinator } from '../../lib/artifacts/stage-overlay-coordinator';
import { readOnlyNotice } from './RoomModelSettings';
import type { RoomModel, RoomProvider } from '../../../electron/artifacts/room-model-state';
import type { RoomMemberConfig, RoomPermissionTier } from '../../../electron/artifacts/room-config';
import './room-config.css';

const names = {
  codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude Code', opencode: 'OpenCode',
  kimi: 'Kimi', qoder: 'Qoder CLI', qwen: 'Qwen Code', pi: 'Pi', grok: 'Grok', gemini: 'Gemini CLI',
  dsh: 'DeepSeek Harness', zcode: 'ZCode',
} satisfies Record<CatalogSource, string>;
const engines = Object.keys(names) as CatalogSource[];
const canRun = (id: CatalogSource): id is RoomProvider =>
  id === 'codex' || id === 'pi' || id === 'claude' || id === 'opencode';
const labels = { ask: '请求批准', auto: '替我批准', 'full-access': '完全访问' };
const shields = { ask: ShieldQuestion, auto: Shield, 'full-access': ShieldAlert };
type Props = {
  manage: (id?: string) => void;
  issue?: string | null;
  scope: ModelCatalogScope;
  triggerRef?: React.Ref<HTMLButtonElement>;
  defaultPick?: boolean;
  name: string;
  model: RoomModel;
  permission: RoomPermissionTier;
  effective?: string;
  confirmed?: boolean;
  roomLock: string;
  locked: string[];
  busy?: boolean;
  demo?: boolean;
  initial?: boolean;
  save: (config: RoomMemberConfig) => Promise<boolean>;
};
function restriction(props: Props, provider: RoomProvider) {
  return props.roomLock || (provider === 'opencode' ? 'OpenCode 仅支持只读讨论'
    : props.locked.includes(provider) ? '引擎设置限制为只读' : '');
}

export function RoomComposerConfigPopover(props: Props) {
  const { name, permission, model, initial } = props;
  const [open, show] = useState(false);
  const locked = model.blockedSource ? names[model.blockedSource] + ' 暂不可用' : restriction(props, model.provider);
  const active = props.effective === 'ask' || props.effective === 'auto' || props.effective === 'full-access'
    ? props.effective : permission;
  const actual = props.confirmed === false ? '权限尚未确认' :
    active !== permission ? (props.busy ? '本轮' : '上轮') + '实际为' + labels[active] : '';
  const Icon = locked || props.confirmed === false ? LockKeyhole : shields[active];
  const title = [name, names[model.blockedSource ?? model.provider], model.model || '引擎默认', '思考' + effortLabel(model.effort),
    locked || actual || labels[active], !locked && actual && ('偏好' + labels[permission]), model.checking && '检测中', model.disabled && '已停用'].filter(Boolean).join(' · ');
  return <Popover.Root open={open} onOpenChange={show}>
    <Popover.Trigger asChild>
      <button ref={props.triggerRef} type="button" className="room-config-trigger" disabled={props.defaultPick && props.busy}
        title={title} aria-label={props.defaultPick ? '选择模型 · ' + title : title}
        data-permission={locked ? 'read-only' : props.confirmed === false ? 'unknown' : active} data-provider={model.blockedSource ?? model.provider}>
        {props.defaultPick ? <Search size={15} /> : <Icon size={15} />}<span>
          {props.defaultPick && '选择模型 · '}{props.defaultPick && model.model && names[model.provider] + ' · '}{model.model || names[model.blockedSource ?? model.provider]}
          {props.defaultPick && model.effort && ' · ' + effortLabel(model.effort)}
          {initial && !props.defaultPick && ' · ' + (locked ? '只读' : labels[permission])}{model.checking && ' · 检测中'}
        </span><ChevronDown size={13} />
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side={initial ? 'bottom' : 'top'} align="start" collisionPadding={10} sideOffset={8}
        className="room-config-menu" aria-label={props.defaultPick ? '选择讨论室默认模型' : name + '的权限与模型'}>
        <ConfigEditor {...props} close={() => show(false)} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

function PermissionMenu({ tier, choose, disabled, lock, pi, unconfirmed, detail, close }: {
  close: () => void;
  tier: RoomPermissionTier; choose: (value: RoomPermissionTier) => void; disabled: boolean; lock: string;
  pi: boolean; unconfirmed: boolean; detail: string;
}) {
  const Icon = lock || unconfirmed ? LockKeyhole : shields[tier];
  const label = lock || (unconfirmed ? '权限尚未确认' : labels[tier]);
  const [open, show] = useState(false);
  // Two rapid Escapes may straddle Radix registering or removing its top layer.
  // While focus is in this editor, dismiss exactly one level per key press.
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      if (!open && !(event.target instanceof Element && event.target.closest('.room-config-menu'))) return;
      event.preventDefault();
      event.stopPropagation();
      if (open) show(false);
      else close();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [open, close]);
  return <Dropdown.Root modal={false} open={open && !disabled && !lock} onOpenChange={show}>
    <Dropdown.Trigger asChild>
      <button type="button" className={'rc-permission' + (lock ? ' rc-lock' : '')}
        disabled={disabled || !!lock} title={detail || label} data-current={!lock && !unconfirmed ? tier : undefined}>
        <Icon size={16} /><span>{label}</span>{!lock && <ChevronDown size={13} />}
      </button>
    </Dropdown.Trigger>
    <Dropdown.Portal>
      <Dropdown.Content className="rc-tiers" align="start" sideOffset={4} collisionPadding={10} aria-label="切换权限">
        {(['ask', 'auto', 'full-access'] as const).map(value => {
          const Mark = shields[value];
          const checked = !unconfirmed && tier === value;
          return <Dropdown.CheckboxItem key={value} data-tier={value} checked={checked}
            onSelect={() => choose(value)}>
            <Mark size={16} /><span>{labels[value]}</span>{checked && <Check size={15} />}
          </Dropdown.CheckboxItem>;
        })}
        <div className="rc-warning">
          {pi && <p>Pi 替我批准仅自动接受工作区内编辑，命令仍需批准。</p>}
          <p>完全访问可编辑任意文件并使用网络，无需批准。</p>
          <p>项目目录外的文件修改不受通用快照与版本回滚保护</p>
        </div>
      </Dropdown.Content>
    </Dropdown.Portal>
  </Dropdown.Root>;
}

// Local evidence is only for display. It cannot authorize a room turn.
function usePickerTools(scope: ModelCatalogScope, demo?: boolean) {
  const state = useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
  const key = JSON.stringify(scope);
  const [gate, setGate] = useState<{ key: string; ready: boolean; deniedAgy?: string }>();
  useEffect(() => {
    if (demo) return;
    let mounted = true;
    void localToolsStore.checkClis(['codex', 'claude', 'opencode'], scope).then(result => {
      if (mounted) setGate({ key, ready: result.ok, deniedAgy: result.deniedAgy });
    });
    return () => { mounted = false; };
  }, [demo, key]);
  const tools = new Map(state.tools.map(tool => [tool.id, tool]));
  const login = (id: CatalogSource) => {
    const check = state.checks[id];
    return check?.programId === tools.get(id)?.programId ? check?.auth : undefined;
  };
  return { tools, ready: gate?.key === key ? gate.ready : undefined, deniedAgy: gate?.deniedAgy, login, terminals: state.terminals, manual: state.manualTerminals };
}

function ConfigEditor(props: Props & { close: () => void }) {
  const { model: current, busy, demo, close, initial, scope } = props;
  useLayoutEffect(() => stageOverlayCoordinator.acquireHide('room-config'), []);
  const [provider, pick] = useState(current.provider);
  const [preview, browse] = useState<CatalogSource | undefined>(current.blockedSource);
  const [sourceKey, markSource] = useState<string>();
  const [model, edit] = useState(current.model ?? '');
  const [effort, reason] = useState(current.effort);
  const [chosen, choose] = useState<RoomPermissionTier>();
  const tier = chosen ?? props.permission;
  const effective = props.effective;
  const actual = !chosen && provider === current.provider &&
    (effective === 'auto' || effective === 'ask' || effective === 'full-access') ? effective : tier;
  const [search, filter] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, fail] = useState('');
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const { tools, ready, deniedAgy, login, terminals, manual } = usePickerTools(scope, demo);
  const [priority] = useState<CatalogSource>(current.blockedSource ?? current.provider);
  const [rejected, reject] = useState<Partial<Record<CatalogSource, { key: string; reason: string }>>>({});
  const identity = (id: CatalogSource) => JSON.stringify([tools.get(id)?.programId, login(id)?.checkedAt]);
  const failure = (id: CatalogSource) => rejected[id]?.key === identity(id) ? rejected[id]?.reason : undefined;
  const enabled = (id: CatalogSource) => {
    if (!ready || demo || failure(id) || !tools.get(id)?.path || prefs.disabledClis.includes(id) || terminals[id]) return false;
    const auth = login(id);
    if (auth?.phase === 'checking') return false;
    const state = auth?.phase === 'done' ? auth.finding?.state : undefined;
    if (state === 'expired' || state === 'signed-out') return false;
    if (id === 'antigravity') return deniedAgy !== identity(id) && (state === 'signed-in' || (!state && !manual[id]));
    return state === 'signed-in' || state === 'other-auth' || current.drivers.some(d => d.id === id && d.connected);
  };
  // Keep hook order fixed. A hidden source owns no reader or catalog IPC.
  function useCatalog(id: CatalogSource) {
    return useProviderModels(enabled(id) ? id : null, scope, priority === id, login(id)?.checkedAt, tools.get(id)?.programId);
  }
  const catalogs = {
    codex: useCatalog('codex'), claude: useCatalog('claude'), pi: useCatalog('pi'), opencode: useCatalog('opencode'),
    antigravity: useCatalog('antigravity'), kimi: useCatalog('kimi'), qoder: useCatalog('qoder'), qwen: useCatalog('qwen'),
    dsh: useCatalog('dsh'), zcode: useCatalog('zcode'), grok: useCatalog('grok'), gemini: useCatalog('gemini'),
  };
  const agy = catalogs.antigravity;
  // A failed probe releases this reader. Only new login/program evidence
  // or a new explicit opening can retry in the same scope.
  useEffect(() => {
    for (const id of engines) {
      const data = catalogs[id];
      if (!data || data.refreshing || failure(id)) continue;
      if (data.loginRequired || (id === 'antigravity' && data.available && !data.models.length && data.stale)) {
        const key = identity(id);
        reject(prev => ({ ...prev, [id]: { key, reason: data.notice || '无法确认登录状态' } }));
      }
    }
  });
  const ordered = engines.filter(id => demo ? id === 'codex' :
    enabled(id) && !catalogs[id]?.loginRequired && (id !== 'antigravity' || !!(agy?.models.length && !agy.stale)));
  const checking = !demo && (ready === undefined || engines.some(id => !prefs.disabledClis.includes(id) &&
    (tools.get(id)?.problem === 'checking' || login(id)?.phase === 'checking')) ||
    (enabled('antigravity') && (!agy || agy.refreshing || agy.authVersion === -1)));
  const active = (id: CatalogSource) => canRun(id) && !demo && ordered.includes(id) && current.drivers.some(d => d.id === id && d.installed);
  const viewing = preview ?? provider;
  const visible = ordered.includes(viewing);
  const tool = tools.get(viewing);
  const options = visible ? catalogs[viewing] : null;
  const notice = options?.notice;
  const original = current.blockedSource ?? current.provider;
  const originalAuth = login(original);
  const missing = !ordered.includes(original) && !checking;
  const originalProblem = !demo && !current.checking && (current.error ||
    ((current.disabled || prefs.disabledClis.includes(original)) && '已停用') ||
    failure(original) || (missing && (tools.get(original)?.problemText ||
      (originalAuth?.finding?.state !== 'signed-in' && originalAuth?.finding?.detail) || '登录未确认或目录不可用')) ||
    (catalogs[original]?.loginRequired && '登录已失效') ||
    (props.issue && !/正在核对|正在检测/.test(props.issue) && props.issue));
  function manage(id?: string) { close(); props.manage(id); }
  const query = search.trim().toLowerCase();
  const rows = (id: typeof engines[number]) => {
    const catalog = catalogs[id];
    // The status line describes only the selected source. Do not offer
    // uncertain matches under a different provider's status.
    if (id !== viewing && (catalog?.stale || catalog?.refreshing)) return [];
    const list = catalog?.models.length ? catalog.models.map(m => ({
      id: m.model, key: m.id, label: m.displayName || m.model, recommended: !catalog.stale && !catalog.refreshing && m.isDefault,
    })) : [];
    return list.filter(m => [names[id], id, m.id, m.label, m.key].some(v => v.toLowerCase().includes(query)));
  };
  const listed: readonly (typeof engines[number])[] = query ? ordered : visible ? [viewing] : [];
  const match = options?.stale || (options?.refreshing && !model) ? undefined : options?.models.find(m => model ? m.model === model : m.isDefault);
  const levels = match ? match.efforts : (options?.efforts ?? []).map(value => ({ value, description: '' }));
  const lock = preview ? names[preview] + ' 暂不可用' : restriction(props, provider);
  const changed = sourceKey && (sourceKey !== options?.scopeKey || options.stale || options.refreshing);
  const issue = error || (changed && '目录已变化，请重新核对所选模型。') ||
    (provider === current.provider && model === (current.model ?? '') && !current.blockedSource && current.error);
  function select(id: RoomProvider, value = '') {
    browse(undefined);
    markSource(value ? catalogs[id]?.scopeKey : undefined);
    if (!value || id !== provider || model !== value) { pick(id); edit(value); reason(null); }
    filter('');
    fail('');
  }
  async function apply(global = false) {
    if (preview || (!global && changed)) return;
    const value = model.trim();
    if (!global && provider === 'pi' && value && !/^[^/]+\/.+/.test(value)) return fail('Pi 模型 ID 需写作 provider/model');
    setSaving(true);
    try {
      const unchanged = !current.blockedSource && provider === current.provider && value === (current.model ?? '') && effort === current.effort;
      // Applying only a permission tier must not reselect the current global default.
      const keepEngine = !initial && !global && unchanged && current.mode === 'global';
      if (keepEngine && (lock || tier === props.permission)) return close();
      const modelConfig = global || (!props.defaultPick && unchanged && current.mode === 'global') ? { mode: 'global' as const } :
        { mode: 'custom' as const, cliId: provider, model: value || null, effort };
      if (await props.save({ ...(!keepEngine ? { modelConfig } : {}), ...(!lock && !global ? { permission: tier } : {}) })) close();
      else fail('未能保存，请核对模型 ID、思考档位和成员状态。');
    } finally { setSaving(false); }
  }
  const blocked = !!(busy || demo || saving);
  return <>
    {originalProblem && <div className="rc-problem" role="alert">{!String(originalProblem).includes(names[original]) && names[original] + ' · '}{originalProblem}
      <button type="button" onClick={() => manage(original)}>去设置重新登录</button></div>}
    {!props.defaultPick && <PermissionMenu close={close} tier={actual} choose={choose} disabled={blocked} lock={lock} pi={provider === 'pi'}
      unconfirmed={!chosen && provider === current.provider && props.confirmed === false}
      detail={busy ? '回复结束后可切换' : actual !== tier ? '上轮实际为' + labels[actual] + '，偏好为' + labels[tier] : ''} />}
    {checking && <small className="rc-checking">正在核对引擎连接…</small>}
    {!ordered.length ? !checking && <div className="rc-empty">
      <strong>暂无已连接的引擎</strong>
      <span>登录或检查本机引擎后，即可在这里选择模型。</span>
      <button type="button" onClick={() => manage()}>前往设置登录引擎</button>
    </div> : <>
    <div className="rc-search"><Search size={15} /><input value={search} placeholder="搜索所有模型和智能体..."
      onChange={event => filter(event.target.value)} />
      <button type="button" title={'刷新 ' + names[viewing] + ' 模型列表'} aria-label="刷新模型列表"
        aria-busy={!!options?.refreshing} disabled={!options || options.available === false || options.refreshing} onClick={() => void options?.reload()}>
        <RefreshCw size={15} /></button></div>
    {notice && <small role="status">{notice}{viewing === 'codex' && !tool?.problem && '（查询可能联网）'}</small>}
    <div className="rc-browser">
      <div className="rc-engines">{ordered.map(id => {
        const data = catalogs[id];
        return <button type="button" key={id} data-engine={id}
          aria-pressed={id === viewing} disabled={blocked} onClick={() => {
            if (!canRun(id) || !active(id)) { browse(id); filter(''); }
            else if (id === provider) { browse(undefined); filter(''); }
            else select(id);
          }}>
          <TerminalProfileIcon id={id} size={17} /><span>{names[id]}
            <small>{demo ? '演示房锁定' :
              !data || data.refreshing ? '查询中…' : !data.available || data.loginRequired ? '受限' :
              data.stale ? '待核对' : data.models.length ? data.models.length + ' 个模型' : '暂无目录'}</small>
          </span>
        </button>;
      })}</div>
      <div className="rc-models">
        {!query && !visible && <small>请从左侧选择已连接的引擎。原配置已保留。</small>}
        {!query && !preview && visible && <button type="button" disabled={blocked} onClick={() => select(provider)}>引擎默认{!model && <Check size={14} />}</button>}
        {listed.flatMap(id => rows(id).map(m => <button key={id + ':' + m.id} type="button"
          disabled={blocked || !active(id) || catalogs[id]?.stale || catalogs[id]?.refreshing} title={m.id}
          onClick={() => { if (canRun(id)) select(id, m.id); }}>
          <span>{m.label}{m.recommended && <em>默认</em>}
            {(query || m.id !== m.label) && <small>{query ? names[id] + ' · ' : ''}{m.id}</small>}
            {id !== viewing && catalogs[id]?.notice && <small>{catalogs[id]?.notice}</small>}</span>
          {id === viewing && !!model && model === m.id && <Check size={14} />}
        </button>))}
        {query && !listed.some(id => rows(id).length) && <small>暂无匹配，请核对来源和模型 ID。</small>}
      </div>
    </div>
    {!visible ? null : preview ? <small>{names[preview]} 当前不可选用，保留原配置。</small> : <>
    {!match && (model || effort) && <small>保留输入，发送前须核对项目中的模型与档位。</small>}
    <input className="rc-id" aria-label="模型 ID" maxLength={128} value={model} disabled={blocked}
      placeholder={provider === 'pi' ? 'provider/model（留空使用默认模型）' : '输入模型 ID，留空使用引擎默认'}
      onChange={event => { edit(event.target.value); markSource(undefined); reason(null); fail(''); }} />
    {current.drivers.some(d => d.id === provider && d.efforts) && levels.length > 0 &&
      <fieldset disabled={blocked}><EffortSlider model={{ efforts: [{ value: '', description: '引擎默认' }, ...levels],
        defaultEffort: '' }} effort={effort} onEffortChange={v => reason(v || null)} /></fieldset>}
    {match?.defaultEffort && <small>默认思考档位 · {effortLabel(match.defaultEffort)}</small>}
    {effort && !levels.some(e => e.value === effort) && <small>保留的思考档位 {effort} 尚未确认，请核对。</small>}
    <small>{readOnlyNotice[provider]}</small>
    {issue && <small role="alert">{issue}</small>}
    </>}
    {!demo && <div className="rc-actions">
      {visible && !preview && !initial && <button type="button" disabled={blocked} onClick={() => void apply(true)}>跟随全局默认</button>}
      <button type="button" onClick={close}>取消</button>
      <button type="button" disabled={blocked || !!preview || !!changed || !active(provider)} onClick={() => void apply()}>应用</button>
    </div>}
    </>}
    {!demo && <div className="rc-manage"><button type="button" onClick={() => manage()}>管理引擎与登录 →</button></div>}
  </>;
}

export function InitialMain({ value, change, scope, defaultPick, busy, manage }: {
  manage: Props['manage'];
  scope: ModelCatalogScope;
  value?: RoomMemberConfig;
  change: (next: RoomMemberConfig) => void | Promise<boolean>;
  defaultPick?: boolean;
  busy?: boolean;
}) {
  const [defaults, setDefaults] = useState<{ model: RoomModel; locked: string[] }>();
  const [error, fail] = useState(false);
  useEffect(() => {
    // A folder may be chosen while startup discovery is still settling. Observe local
    // results only, without starting a second scan or requesting a model catalog.
    let revision = 0;
    const sync = async () => {
      const request = ++revision;
      const prefs = launcherPrefs.getSnapshot();
      try {
        const result = await window.vibeMeet.artifacts.roomDefaults({
          preferredCli: prefs.defaultOrchestratorCli, disabledClis: prefs.disabledClis,
        });
        if (request !== revision) return;
        if (!result.ok) fail(true);
        else setDefaults(result);
      } catch { if (request === revision) fail(true); }
    };
    const off = window.vibeMeet.localTools?.onChanged(sync);
    const offPrefs = launcherPrefs.subscribe(sync);
    void sync();
    return () => { revision++; off?.(); offPrefs(); };
  }, []);
  const custom = value?.modelConfig;
  const model = defaults && (custom?.mode === 'custom' ? {
    ...defaults.model, blockedSource: undefined, checking: false, mode: custom.mode, provider: custom.cliId, model: custom.model ?? null, effort: custom.effort ?? null, error: null,
  } : defaults.model);
  return <div className="rc-initial"><span>{defaultPick ? '讨论室默认模型' : '主 Agent 权限与模型'}
      <small>打开会查询缺失或过期的列表，可能联网</small></span>
    {model && defaults ? <RoomComposerConfigPopover manage={manage} scope={scope} name="林夏" model={model} permission={value?.permission ?? 'auto'}
      roomLock="" locked={defaults.locked} initial defaultPick={defaultPick} busy={busy}
      save={async config => (await change(config)) !== false} />
      : <small>{error ? '读取失败，将使用全局默认' : '正在读取默认设置…'}</small>}</div>;
}

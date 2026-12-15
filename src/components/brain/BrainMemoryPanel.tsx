import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Brain, Plus, Search, X } from 'lucide-react';
import type { BrainAction, BrainOverviewChange, BrainOverviewItem, BrainTarget } from '../../types';
import {
  BRAIN_FILTERS, adoptLabel, approveCommand, changeAdoptable, changeHint, changePrefix, changeProposer, filterBrainChanges, isMaintenanceChange, linkCandidates, linkCommand, linkRisk, restoreAction, importCommand, ownPendingPreferences, brainUsageText, groupBrainItems, rejectCommand, rewriteCommand,
  defaultBrainFilter,
  filterBrainItems,
  proposeCommand,
  rankCommand,
  scopeCommand,
  scopeDraft,
  type BrainFilter,
} from '../../lib/brain-panel-model';
import { BrainChangeView, BrainEntryCard, useBrainReceipt } from '../agent-session/BrainReceipt';
import type { BrainOverviewState } from './useBrainOverview';
import './brain-memory-panel.css';

const PLATFORMS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: '任意平台' },
  { value: 'win32', label: 'Windows' },
  { value: 'darwin', label: 'macOS' },
  { value: 'linux', label: 'Linux' },
];

type Run = (command: string) => Promise<boolean>;

function ActionButtons({ actions, run, busy }: { actions: BrainAction[]; run: Run; busy: boolean }) {
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(null), 5000);
    return () => clearTimeout(timer);
  }, [armed]);
  if (!actions.length) return null;
  return (
    <div className="bmp-actions">
      {actions.map((action) => {
        const isArmed = armed === action.command;
        return (
          <button
            key={action.command}
            type="button"
            disabled={busy}
            className={isArmed ? 'is-armed' : undefined}
            onClick={(event) => {
              event.stopPropagation();
              if (action.confirm && !isArmed) return setArmed(action.command);
              setArmed(null);
              void run(action.command);
            }}
          >
            {isArmed ? action.confirm : action.label}
          </button>
        );
      })}
    </div>
  );
}

function FormSection({ title, hint, error, children }: { title: string; hint?: string; error?: string | null; children: ReactNode }) {
  return (
    <fieldset className="bmp-form">
      <legend>{title}</legend>
      {children}
      {hint && <small className="bmp-hint">{hint}</small>}
      {error && <small className="bmp-error" role="alert">{error}</small>}
    </fieldset>
  );
}

/** Settles one pending candidate: approve it as written or as reworded, or reject it with an optional reason. */
function ReviewPending({ item, run, busy }: { item: BrainOverviewItem; run: Run; busy: boolean }) {
  const original = { title: item.card.title, body: item.card.body ?? '' };
  const [title, setTitle] = useState(original.title);
  const [body, setBody] = useState(original.body);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const prefix = item.global ? '/brain me' : '/brain';
  const ref = item.card.id + '@r' + item.card.revision;
  const edited = title.trim() !== original.title.trim() || body.trim() !== original.body.trim();
  const submit = (built: { ok: true; command: string } | { ok: false; error: string }) => {
    if (!built.ok) return setError(built.error);
    setError(null);
    void run(built.command);
  };
  const reject = () => {
    const built = rejectCommand(ref, reason);
    submit(built.ok && item.global ? { ok: true, command: built.command.replace('/brain reject ', '/brain me reject ') } : built);
  };
  return (
    <fieldset className="bmp-form bmp-review">
      <legend>审核</legend>
      <input value={title} disabled={busy} maxLength={200} aria-label="标题" onChange={(e) => setTitle(e.currentTarget.value)} />
      <textarea value={body} disabled={busy} rows={5} aria-label="正文" onChange={(e) => setBody(e.currentTarget.value)} />
      <small className="bmp-hint">可以先改措辞再批准，批准的就是你看到的这一版。批准前不会提供给任何模型。</small>
      <div className="bmp-review-row">
        <button type="button" className="is-primary" disabled={busy} onClick={() => submit(approveCommand(prefix, ref, original, title, body))}>
          {edited ? '按修改批准' : '批准'}
        </button>
        {edited && <button type="button" disabled={busy} onClick={() => { setTitle(original.title); setBody(original.body); setError(null); }}>还原</button>}
      </div>
      <div className="bmp-reject">
        <input
          value={reason} maxLength={200} disabled={busy} aria-label="驳回原因"
          placeholder={item.proposedBy ? '驳回原因（可选）：模型下次提议时会看到' : '驳回原因（可选）'}
          onChange={(e) => setReason(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') reject(); }}
        />
        <button type="button" disabled={busy} onClick={reject}>{reason.trim() ? '驳回并说明' : '驳回'}</button>
      </div>
      {error && <small className="bmp-error" role="alert">{error}</small>}
    </fieldset>
  );
}

/** Settles one change proposal: adopt it as proposed or as reworded, or reject it with an optional reason. */
function ReviewChange({ row, run, busy, maintenance, onWording }: { row: BrainOverviewChange; run: Run; busy: boolean; maintenance: boolean; onWording?: () => void }) {
  const { change } = row;
  const words = change.action === 'update' && change.after ? change.after : null;
  const proposed = words ?? { title: change.target.title, body: '' };
  const [title, setTitle] = useState(proposed.title);
  const [body, setBody] = useState(proposed.body);
  const [reason, setReason] = useState('');
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(timer);
  }, [armed]);
  const ref = change.id + '@r' + change.revision;
  const adoptable = changeAdoptable(row);
  const edited = Boolean(words) && (title.trim() !== proposed.title.trim() || body.trim() !== proposed.body.trim());
  const submit = (built: { ok: true; command: string } | { ok: false; error: string }) => {
    if (!built.ok) return setError(built.error);
    setError(null);
    void run(built.command);
  };
  // A preview code covers the wording it was shown for; editing after it asks for a new preview.
  const reword = (set: (value: string) => void) => (value: string) => {
    set(value);
    if (change.preview) onWording?.();
  };
  const reject = () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    submit(rejectCommand(ref, reason));
  };
  const blocked = isMaintenanceChange(change) && !maintenance
    ? '维护功能已关闭，暂不能采纳这条建议；可以驳回，或在设置里重新开启维护后再审。'
    : '原条目的依据没有核验通过，暂不能采纳。请先复核原条目，或驳回这条建议。';
  return (
    <fieldset className="bmp-form bmp-review">
      <legend>{change.action === 'update' ? '审核修改' : change.action === 'revoke' ? '审核撤销' : '审核范围调整'}</legend>
      {adoptable ? (
        <>
          {words && <>
            <input value={title} disabled={busy} maxLength={200} aria-label="修改后的标题" onChange={(e) => reword(setTitle)(e.currentTarget.value)} />
            <textarea value={body} disabled={busy} rows={5} aria-label="修改后的正文" onChange={(e) => reword(setBody)(e.currentTarget.value)} />
          </>}
          <small className="bmp-hint">{change.preview
            ? (words ? '可以先改措辞。' : '') + '点击后先显示将写入的内容和预览码，核对后在上方输入预览码确认；' + (words ? '改了措辞需要重新预览。' : '不会一键生效。')
            : words ? '采纳的就是你看到的这一版，会成为原条目的新版本。可以先改措辞再采纳。' : '采纳后原条目的范围立即缩小，从下一轮对话起生效。'}</small>
          <div className="bmp-review-row">
            <button type="button" className="is-primary" disabled={busy}
              onClick={() => submit(words ? approveCommand('/brain', ref, proposed, title, body) : { ok: true, command: '/brain approve ' + ref })}>
              {adoptLabel(change, edited)}
            </button>
            {edited && <button type="button" disabled={busy} onClick={() => { reword(setTitle)(proposed.title); setBody(proposed.body); setError(null); }}>还原</button>}
          </div>
        </>
      ) : (
        <small className="bmp-hint">{blocked}</small>
      )}
      <div className="bmp-reject">
        <input
          value={reason} maxLength={200} disabled={busy} aria-label="驳回原因"
          placeholder="驳回原因（可选）：模型下次提议时会看到"
          onChange={(e) => setReason(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') reject(); }}
        />
        <button type="button" className={armed ? 'is-armed' : undefined} disabled={busy} onClick={reject}>
          {armed ? '确认驳回' : reason.trim() ? '驳回并说明' : '驳回'}
        </button>
      </div>
      {error && <small className="bmp-error" role="alert">{error}</small>}
    </fieldset>
  );
}

/** Person-only: replace a review entry with one pending candidate whose evidence holds. */
function LinkCandidate({ item, candidates, run, busy, onOpen }: { item: BrainOverviewItem; candidates: BrainOverviewItem[]; run: Run; busy: boolean; onOpen: (id: string) => void }) {
  const [picked, setPicked] = useState<string | null>(candidates.length === 1 ? candidates[0]!.card.id : null);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(timer);
  }, [armed]);
  const candidate = candidates.find((row) => row.card.id === picked);
  const risk = linkRisk(item, candidate);
  const link = () => {
    const built = linkCommand(item, candidate);
    if (!built.ok) return setError(built.error);
    if (!armed) return setArmed(true);
    setArmed(false);
    setError(null);
    void run(built.command);
  };
  return (
    <fieldset className="bmp-form bmp-link-form">
      <legend>用新候选更新这条记忆</legend>
      {candidates.length === 0 ? (
        <small className="bmp-hint">暂无带依据的待审候选。你或模型提交一条新候选后，可以在这里用它更新这条需复核的记忆。</small>
      ) : (
        <>
          <ul className="bmp-candidates" aria-label="可用于更新的待审候选">
            {candidates.map((row) => (
              <li key={row.card.id} className={row.card.id === picked ? 'is-picked' : undefined}>
                <label>
                  <input type="radio" name={'link:' + item.card.id} checked={row.card.id === picked} disabled={busy}
                    onChange={() => { setPicked(row.card.id); setArmed(false); setError(null); }} />
                  <span className="bmp-candidate-text">
                    <strong>{row.card.title}</strong>
                    <span>{row.card.refs[0]}{row.card.refs.length > 1 ? ` 等 ${row.card.refs.length} 条依据` : ''}</span>
                    <span>范围 · {row.card.scope}{linkRisk(item, row) ? ' · 需预览码' : ''}</span>
                    <span>{row.proposedBy ? '模型提议 · ' + row.proposedBy : row.card.source} · {row.card.short}</span>
                  </span>
                </label>
                <button type="button" className="bmp-link" disabled={busy} onClick={() => onOpen(row.card.id)}>查看</button>
              </li>
            ))}
          </ul>
          <small className="bmp-hint">仅本人可操作。所选候选的标题、正文和依据会成为这条记忆的新版本，候选随之关闭，原历史保留。宿主会先核对：原依据确实需复核，候选依据核验通过。</small>
          {risk && <small className="bmp-hint bmp-link-risk" role="note">注意：{risk}。点击后先显示将写入的内容和预览码，核对后在上方输入预览码确认，不会一键生效。</small>}
          <div className="bmp-form-foot">
            <button type="button" className={armed ? 'is-armed' : 'is-primary'} disabled={busy || !candidate} onClick={link}>
              {armed ? (risk ? '确认预览' : '确认更新') : risk ? '预览后更新' : '用所选候选更新'}
            </button>
          </div>
        </>
      )}
      {error && <small className="bmp-error" role="alert">{error}</small>}
    </fieldset>
  );
}
/** Title and body of a confirmed entry, saved together as one revision. */
function ContentForm({ item, run, busy }: { item: BrainOverviewItem; run: Run; busy: boolean }) {
  const original = { title: item.card.title, body: item.card.body ?? '' };
  const [title, setTitle] = useState(original.title);
  const [body, setBody] = useState(original.body);
  const [error, setError] = useState<string | null>(null);
  const edited = title.trim() !== original.title.trim() || body.trim() !== original.body.trim();
  const save = () => {
    const built = rewriteCommand(item.global ? '/brain me' : '/brain', item.card.id + '@r' + item.card.revision, original, title, body);
    if (!built.ok) return setError(built.error);
    setError(null);
    void run(built.command);
  };
  return (
    <FormSection title="内容" error={error}>
      <input value={title} disabled={busy} maxLength={200} aria-label="标题" onChange={(e) => setTitle(e.currentTarget.value)} />
      <textarea value={body} disabled={busy} rows={5} aria-label="正文" onChange={(e) => setBody(e.currentTarget.value)} />
      <div className="bmp-form-foot">
        {edited && <button type="button" disabled={busy} onClick={() => { setTitle(original.title); setBody(original.body); setError(null); }}>还原</button>}
        <button type="button" disabled={busy || !edited} onClick={save}>保存</button>
      </div>
    </FormSection>
  );
}

function EditForms({ item, run, busy }: { item: BrainOverviewItem; run: Run; busy: boolean }) {
  const edit = item.edit!;
  const [scope, setScope] = useState(() => scopeDraft(edit.scope));
  const [limited, setLimited] = useState(() => Boolean(edit.scope.branch || edit.scope.platform || edit.scope.task));
  const [hard, setHard] = useState(edit.hardConstraint);
  const [always, setAlways] = useState(edit.alwaysOn);
  const [priority, setPriority] = useState(String(edit.priority));
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const submit = (key: string, built: { ok: true; command: string } | { ok: false; error: string }) => {
    if (!built.ok) {
      setErrors((old) => ({ ...old, [key]: built.error }));
      return;
    }
    setErrors((old) => ({ ...old, [key]: null }));
    void run(built.command);
  };
  return (
    <details className="bmp-advanced" open={limited || edit.hardConstraint || edit.alwaysOn || edit.priority > 0}>
      <summary>适用范围与优先级</summary>
      <div className="bmp-forms">
      <FormSection title="适用范围" hint="缩小范围直接保存；放宽范围会先预览，需要你输入预览码确认。" error={errors.scope}>
        <div className="bmp-radio">
          <label><input type="radio" checked={!limited} disabled={busy} onChange={() => setLimited(false)} />全项目</label>
          <label><input type="radio" checked={limited} disabled={busy} onChange={() => setLimited(true)} />仅限以下条件</label>
        </div>
        {limited && (
          <div className="bmp-grid">
            <label>分支<input value={scope.branch} placeholder="例如 main" disabled={busy} onChange={(e) => setScope({ ...scope, branch: e.currentTarget.value })} /></label>
            <label>平台
              <select value={scope.platform} disabled={busy} onChange={(e) => setScope({ ...scope, platform: e.currentTarget.value })}>
                {PLATFORMS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </label>
            <label>任务<input value={scope.task} placeholder="例如 TASK-1" disabled={busy} onChange={(e) => setScope({ ...scope, task: e.currentTarget.value })} /></label>
          </div>
        )}
        <div className="bmp-form-foot">
          <button type="button" disabled={busy} onClick={() => submit('scope', scopeCommand(edit.ref, limited ? scope : scopeDraft(undefined)))}>保存范围</button>
        </div>
      </FormSection>
      <FormSection title="优先级" hint="降低直接保存；开启硬约束、常驻或提高优先级会先预览，需要你输入预览码确认。" error={errors.rank}>
        <div className="bmp-radio">
          <label><input type="checkbox" checked={hard} disabled={busy} onChange={(e) => setHard(e.currentTarget.checked)} />硬约束</label>
          <label><input type="checkbox" checked={always} disabled={busy} onChange={(e) => setAlways(e.currentTarget.checked)} />常驻（每轮都附带）</label>
          <label>优先级<input className="bmp-number" type="number" min={0} max={100} step={1} value={priority} disabled={busy} onChange={(e) => setPriority(e.currentTarget.value)} /></label>
        </div>
        <div className="bmp-form-foot">
          <button type="button" disabled={busy} onClick={() => submit('rank', rankCommand(edit.ref, hard, always, Number(priority)))}>保存设置</button>
        </div>
      </FormSection>
      </div>
    </details>
  );
}

function NewDecision({ run, busy, onDone }: { run: Run; busy: boolean; onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [everywhere, setEverywhere] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="bmp-new"
      onSubmit={(event) => {
        event.preventDefault();
        const built = proposeCommand(title, body, everywhere);
        if (!built.ok) return setError(built.error);
        setError(null);
        void run(built.command).then((ok) => { if (ok) onDone(); });
      }}
    >
      <div className="bmp-new-head">
        <strong>{everywhere ? '新建全局偏好' : '新建决策'}</strong>
        <button type="button" className="bmp-icon" aria-label="取消新建" title="取消" onClick={onDone}><X size={13} /></button>
      </div>
      <input value={title} placeholder={everywhere ? '标题，例如：回答用中文，代码注释用英文' : '标题，例如：发布前必须跑 E2E'} maxLength={200} disabled={busy} aria-label="标题" autoFocus onChange={(e) => setTitle(e.currentTarget.value)} />
      <textarea value={body} placeholder="理由与取舍（可选）" rows={4} disabled={busy} aria-label="理由" onChange={(e) => setBody(e.currentTarget.value)} />
      <label className="bmp-check"><input type="checkbox" checked={everywhere} disabled={busy} onChange={(e) => setEverywhere(e.currentTarget.checked)} />对所有项目生效（全局偏好）</label>
      <small className="bmp-hint">{everywhere
        ? '提交后是待审候选，你批准后会出现在每个项目的对话里。只写你个人的工作习惯，不要写某个仓库的事。'
        : '提交后是待审候选，你批准后才会提供给模型。批准后可设置范围和优先级。请勿重复 AGENTS.md 已有的通用规则。'}</small>
      {error && <small className="bmp-error" role="alert">{error}</small>}
      <div className="bmp-form-foot">
        <button type="submit" className="is-primary" disabled={busy || !title.trim()}>提交为待审</button>
      </div>
    </form>
  );
}

/** The person's own layer travels between machines as a pasted JSON; imports land as pending candidates. */
function TransferPreferences({ run, busy, hasGlobal, ownPending }: { run: Run; busy: boolean; hasGlobal: boolean; ownPending: number }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="bmp-transfer">
      {ownPending > 1 && (
        <div className="bmp-transfer-row">
          <span>{ownPending} 条你自己的全局偏好待审</span>
          <button type="button" className="bmp-link" disabled={busy} title="先预览全部条目，再输入预览码确认" onClick={() => void run('/brain me approve all')}>整批批准…</button>
        </div>
      )}
      <div className="bmp-transfer-row">
        <span>全局偏好</span>
        <button type="button" className="bmp-link" disabled={busy || !hasGlobal} title={hasGlobal ? '导出已批准的全局偏好，复制到另一台机器' : '还没有已批准的全局偏好'} onClick={() => void run('/brain me export')}>导出</button>
        <button type="button" className="bmp-link" disabled={busy} onClick={() => { setOpen((value) => !value); setError(null); }}>{open ? '取消导入' : '导入…'}</button>
      </div>
      {open && (
        <form
          className="bmp-form"
          onSubmit={(event) => {
            event.preventDefault();
            const built = importCommand(text);
            if (!built.ok) return setError(built.error);
            setError(null);
            void run(built.command).then((ok) => { if (ok) { setText(''); setOpen(false); } });
          }}
        >
          <textarea value={text} rows={4} disabled={busy} aria-label="导出的 JSON" placeholder="粘贴另一台机器上导出的 JSON" onChange={(e) => setText(e.currentTarget.value)} />
          <small className="bmp-hint">导入的每一条都是待审偏好，你逐条批准后才生效。</small>
          {error && <small className="bmp-error" role="alert">{error}</small>}
          <div className="bmp-form-foot"><button type="submit" disabled={busy || !text.trim()}>导入为待审</button></div>
        </form>
      )}
    </div>
  );
}

function statusHint(item: BrainOverviewItem): string {
  if (item.card.status === 'pending') return item.batch ? '待审 · 属于批量候选，请打开批次一起审' : '待审 · 批准前不会提供给模型';
  if (item.review) return '需复核 · 依据的代码已变化，复核前不会提供给模型';
  if (item.active) return '生效中 · 当前会话的相关回合会附带这条记忆';
  if (item.card.status === 'confirmed') return '已确认 · 当前会话不在它的适用范围内，或依据无法核验';
  if (item.card.status === 'revoked') return '已撤销 · 不会提供给模型，修订历史保留';
  return '已停用 · 不会提供给模型';
}

export function BrainMemoryPanel({
  target, state, focus, onConsumeFocus,
}: {
  target: BrainTarget | null;
  state: BrainOverviewState;
  focus?: { entryId?: string; filter?: BrainFilter; nonce: number } | null;
  onConsumeFocus?: (nonce: number) => void;
}) {
  const { overview, error, loading, refresh } = state;
  const owner = target ? JSON.stringify(target) : '';
  const [filter, setFilter] = useState<BrainFilter | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [running, setRunning] = useState(false);
  const brain = useBrainReceipt(target, undefined, undefined, undefined, { confirmInput: true, onRan: refresh });
  const run: Run = async (command) => {
    setRunning(true);
    try {
      return await brain.run(command);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    setSelectedId(null);
    setComposing(false);
    setFilter(null);
  }, [owner]);
  useEffect(() => {
    if (!focus) return;
    setSelectedId(focus.entryId ?? null);
    if (focus.filter) {
      setFilter(focus.filter);
      setQuery('');
    }
    setComposing(false);
    onConsumeFocus?.(focus.nonce);
    // `focus` is keyed by its nonce.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);

  if (!target) {
    return (
      <div className="wrp-empty">
        <Brain size={22} />
        <p>打开一个对话后，这里显示该项目的记忆</p>
        <small>项目记忆按仓库保存。在中间区域选择一个本人发起的对话即可管理。</small>
      </div>
    );
  }
  if (error) {
    return (
      <div className="wrp-empty" role="alert">
        <Brain size={22} />
        <p>无法打开项目记忆</p>
        <small>{error}</small>
        <button type="button" className="bmp-retry" onClick={refresh}>重试</button>
      </div>
    );
  }
  if (!overview) return <div className="wrp-hint">{loading ? '正在读取项目记忆…' : '项目记忆不可用。'}</div>;

  const shownFilter = filter ?? defaultBrainFilter(overview);
  const items = filterBrainItems(overview.items, shownFilter, query);
  const changes = filterBrainChanges(overview.changes, shownFilter, query);
  const selected = selectedId ? overview.items.find((item) => item.card.id === selectedId) ?? null : null;
  const selectedChange = selectedId && !selected ? overview.changes?.find((row) => row.change.id === selectedId) ?? null : null;
  const busy = running;
  const maintenance = overview.maintenance === true;

  let main: ReactNode;
  if (selectedChange) {
    const { change } = selectedChange;
    const hint = changeHint(selectedChange, maintenance);
    main = (
      <div className="bmp-detail">
        <button type="button" className="bmp-back" onClick={() => setSelectedId(null)}><ArrowLeft size={13} />返回列表</button>
        <p className={`bmp-status${hint.tone === 'plain' ? '' : ' is-' + hint.tone}`}>{hint.text}</p>
        <BrainChangeView change={change} onOpenEntry={setSelectedId} />
        {change.status === 'pending' && (
          <ReviewChange key={change.id + '@' + change.revision} row={selectedChange} run={run} busy={busy} maintenance={maintenance} onWording={brain.clear} />
        )}
        <div className="bmp-actions">
          <button type="button" disabled={busy} onClick={() => setSelectedId(change.target.id)}>查看原条目</button>
        </div>
      </div>
    );
  } else if (selectedId) {
    main = selected ? (
      <div className="bmp-detail">
        <button type="button" className="bmp-back" onClick={() => setSelectedId(null)}><ArrowLeft size={13} />返回列表</button>
        <p className={`bmp-status${selected.review ? ' is-review' : selected.active ? ' is-active' : ''}`}>{statusHint(selected)}</p>
        {/* The review form below carries a single candidate's wording. */}
        <BrainEntryCard card={selected.card.status === 'pending' && !selected.batch ? { ...selected.card, body: undefined } : selected.card} />
        {selected.card.status === 'pending' && !selected.batch && (
          <ReviewPending key={selected.card.id + '@' + selected.card.revision} item={selected} run={run} busy={busy} />
        )}
        {brainUsageText(selected, Date.now()) && <p className="bmp-usage">使用情况：{brainUsageText(selected, Date.now())}</p>}
        <ActionButtons
          busy={busy}
          run={run}
          actions={[
            // A single candidate is settled in the review form below.
            ...selected.actions.filter(() => Boolean(selected.batch) || selected.card.status !== 'pending'),
            { label: '修订历史', command: (selected.global ? '/brain me history ' : '/brain history ') + selected.card.id },
            { label: '永久清除…', command: (selected.global ? '/brain me purge ' : '/brain purge ') + selected.card.id, confirm: '预览清除' },
          ]}
        />
        {selected.card.status === 'revoked' && restoreAction(selected) && (
          <small className="bmp-hint">恢复会新建一条内容相同的待审候选，你批准后才会再次生效；这条记忆的修订历史不变。</small>
        )}
        {maintenance && selected.review && selected.card.status === 'confirmed' && !selected.global && (
          <LinkCandidate key={'link:' + selected.card.id + '@' + selected.card.revision} item={selected}
            candidates={linkCandidates(overview.items, selected)} run={run} busy={busy} onOpen={setSelectedId} />
        )}
        {selected.card.status === 'confirmed' && (selected.edit || selected.global) && (
          <ContentForm key={'content:' + selected.card.id + '@' + selected.card.revision} item={selected} run={run} busy={busy} />
        )}
        {selected.edit && <EditForms key={selected.card.id + '@' + selected.card.revision} item={selected} run={run} busy={busy} />}
      </div>
    ) : (
      <div className="bmp-detail">
        <button type="button" className="bmp-back" onClick={() => setSelectedId(null)}><ArrowLeft size={13} />返回列表</button>
        <p className="bmp-status">{loading ? '正在读取…' : '这条记忆或修改建议不存在、已处理，或不属于当前项目。'}</p>
      </div>
    );
  } else {
    main = (
      <>
        {overview.status === 'new' && !composing && (
          <div className="bmp-intro">
            <p>这个仓库还没有项目记忆。</p>
            <small>把团队约定、做过的取舍记下来，批准后相关对话会自动附带给模型。</small>
            <div className="bmp-intro-actions">
              <button type="button" disabled={busy} onClick={() => setComposing(true)}><Plus size={13} />记一条</button>
              <button type="button" disabled={busy} title="从最近的提交和设计文档里找候选，逐条由你勾选批准" onClick={() => void run('/brain seed')}>从仓库提取候选</button>
            </div>
          </div>
        )}
        {changes.length > 0 && (
          <section className="bmp-group">
            <h3 className="bmp-group-head">修改建议 · 针对已确认记忆<span>{changes.length}</span></h3>
            <ul className="bmp-list" aria-label="修改建议">
              {changes.map(({ change }) => (
                <li key={change.id} className={`bmp-row is-pending${change.status === 'pending' ? '' : ' is-review'}`}>
                  <button type="button" className="bmp-row-main" onClick={() => setSelectedId(change.id)} title="查看修改前后对比并审核">
                    <span className="bmp-row-title">{changePrefix(change)}{change.target.title}</span>
                    <span className="bmp-row-meta">
                      <span className={`brain-badge is-${change.status === 'pending' ? 'pending' : 'rejected'}`}>{change.statusLabel}</span>
                      {change.evidence?.state === 'review' && <span className="brain-badge is-ev-review">原条目需复核</span>}
                      {change.preview && (maintenance || !isMaintenanceChange(change)) && <span className="bmp-flag" title="采纳前需输入预览码确认">需预览码</span>}
                      {!maintenance && isMaintenanceChange(change) && <span className="bmp-flag is-muted" title="维护功能已关闭，只能查看或驳回">维护已关闭</span>}
                      <span className="bmp-proposer" title="模型提议，采纳前原条目不变">模型提议 · {changeProposer(change)}</span>
                      <span className="bmp-id">{change.short}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {groupBrainItems(items).map((group) => (
        <section key={group.heading ?? 'all'} className="bmp-group">
        {group.heading && <h3 className="bmp-group-head">{group.heading}<span>{group.items.length}</span></h3>}
        <ul className="bmp-list" aria-label={group.heading ?? '记忆条目'}>
          {group.items.map((item) => (
            <li key={item.card.id} className={`bmp-row is-${item.card.status}${item.review ? ' is-review' : ''}`}>
              <button type="button" className="bmp-row-main" onClick={() => setSelectedId(item.card.id)} title="查看详情与编辑">
                <span className="bmp-row-title">{item.card.title}</span>
                <span className="bmp-row-meta">
                  <span className={`brain-badge is-${item.card.status}`}>{item.card.statusLabel}</span>
                  {item.review && <span className="brain-badge is-ev-review">需复核</span>}
                  {item.idle && <span className="bmp-flag" title="60 天内没有提供给任何模型">久未使用</span>}
                  {item.card.flags.map((flag) => <span key={flag} className="bmp-flag">{flag}</span>)}
                  <span>{item.card.scope}</span>
                  {item.proposedBy && <span className="bmp-proposer" title="模型提议，批准前不会生效">模型提议 · {item.proposedBy}</span>}
                  <span className="bmp-id">{item.card.short}</span>
                </span>
              </button>
              {(item.card.status === 'pending' || item.review) && <ActionButtons actions={item.actions} run={run} busy={busy} />}
            </li>
          ))}
        </ul>
        </section>
        ))}
        <TransferPreferences run={run} busy={busy} hasGlobal={overview.items.some((item) => item.global && item.active)} ownPending={ownPendingPreferences(overview.items)} />
        {items.length === 0 && changes.length === 0 && overview.status !== 'new' && (
          <div className="bmp-intro">
            <p>{query ? `没有匹配「${query}」的条目。` : `「${BRAIN_FILTERS.find((f) => f.id === shownFilter)?.label}」里没有条目。`}</p>
            {query && <button type="button" className="bmp-link" onClick={() => setFilter('all')}>在全部条目中搜索</button>}
          </div>
        )}
      </>
    );
  }

  return (
    <div className="brain-panel">
      <div className="bmp-toolbar">
        <label className="bmp-search">
          <Search size={13} aria-hidden="true" />
          <input value={query} placeholder="搜索标题、正文、标签" aria-label="搜索项目记忆" onChange={(e) => { setQuery(e.currentTarget.value); setSelectedId(null); }} />
          {query && <button type="button" className="bmp-icon" aria-label="清除搜索" onClick={() => setQuery('')}><X size={12} /></button>}
        </label>
        <button type="button" className="bmp-new-btn" disabled={composing} onClick={() => { setComposing(true); setSelectedId(null); }}>
          <Plus size={13} />新建
        </button>
      </div>
      <div className="bmp-filters" role="tablist" aria-label="按状态筛选">
        {/* Queues that are empty stay out of the way; five labels do not fit a narrow panel. */}
        {BRAIN_FILTERS.filter((f) => (f.id !== 'review' && f.id !== 'idle') || overview.counts[f.id] > 0 || shownFilter === f.id).map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={shownFilter === f.id}
            title={f.hint}
            className={`bmp-filter${shownFilter === f.id ? ' is-active' : ''}${(f.id === 'pending' || f.id === 'review') && overview.counts[f.id] > 0 ? ' is-warn' : ''}`}
            onClick={() => { setFilter(f.id); setSelectedId(null); }}
          >
            {f.label}<span className="bmp-count">{overview.counts[f.id]}</span>
          </button>
        ))}
      </div>
      {overview.notice && <p className="bmp-notice">{overview.notice}</p>}
      <div className="bmp-scroll">
        {composing && <NewDecision run={run} busy={busy} onDone={() => setComposing(false)} />}
        {brain.card}
        {main}
      </div>
      <p className="bmp-foot">仅本地可见。这里的操作与对话里输入 /brain 命令等效，高影响改动仍需你输入预览码确认。</p>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Info, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import {
  CEILING_DESCRIPTIONS,
  CEILING_LABELS,
  GIT_DELIVERY_CEILINGS,
  PUSH_APPROVAL_OPTIONS,
  PUSH_NEVER_ASKS_HINT,
  checkDeliveryDraft,
  deliverySettingsView,
  draftFromSnapshot,
  type GitDeliveryDraft,
} from '../lib/git-delivery-ui-model';
import { gitDeliveryClient, gitScopeKey, type GitScopeId } from '../lib/git-delivery-client';
import type { GitDeliveryCeiling, GitDeliverySnapshot } from '../types';
import { IconButton } from './GitChangesPanel';
import { LoadingSpinner, SelectBox } from './ui';

/** Reads (and keeps fresh) the managed delivery snapshot of a Workstream / Swarm. */
export function useGitDelivery(scope: GitScopeId | null) {
  const key = scope ? gitScopeKey(scope) : '';
  const subscribe = useCallback(
    (listener: () => void) => (scope ? gitDeliveryClient.subscribeScope(scope, listener) : () => {}),
    // key stands for scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const entry = useSyncExternalStore(subscribe, () => gitDeliveryClient.entry(scope));
  useEffect(() => {
    if (!scope) return;
    // A scope on screen keeps its entry even after it drops out of the live list (archived / completed).
    const release = gitDeliveryClient.pin(scope);
    void gitDeliveryClient.refresh(scope);
    return release;
    // key stands for scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return entry;
}

/** Header chip that opens the delivery settings; shows the effective goal. */
export function GitDeliveryChip({ scope, open, onToggle }: { scope: GitScopeId | null; open: boolean; onToggle: () => void }) {
  const entry = useGitDelivery(scope);
  if (!scope) return null;
  const view = deliverySettingsView(entry?.snapshot ?? null);
  return (
    <button
      type="button"
      className={`gds-chip ${open ? 'is-active' : ''} ${entry?.snapshot?.readOnly ? 'is-locked' : ''}`}
      aria-expanded={open}
      title={view.label}
      onClick={onToggle}
    >
      <ShieldCheck size={12} />
      <span>{entry?.snapshot ? view.summary : '受管交付'}</span>
    </button>
  );
}

const LIST_FIELDS: Array<{ key: keyof Pick<GitDeliveryDraft, 'allowedRepos' | 'allowedRemotes' | 'allowedTargetBranches' | 'protectedBranches'>; label: string; placeholder: string }> = [
  { key: 'allowedRepos', label: '允许的仓库', placeholder: '留空 = 本任务的仓库' },
  { key: 'allowedRemotes', label: '允许的远程', placeholder: '例如 origin' },
  { key: 'allowedTargetBranches', label: '允许的目标分支', placeholder: '例如 main, release/1.2' },
  { key: 'protectedBranches', label: '受保护分支', placeholder: '例如 main' },
];

export function GitDeliverySettings({
  scope,
  snapshot: injected,
  onClose,
  onNotify,
}: {
  scope: GitScopeId;
  /** Harness / tests only; normally read through the client. */
  snapshot?: GitDeliverySnapshot | null;
  onClose: () => void;
  onNotify?: (message: string) => void;
}) {
  const entry = useGitDelivery(injected === undefined ? scope : null);
  const snapshot = injected === undefined ? entry?.snapshot ?? null : injected;
  const loadError = injected === undefined ? entry?.error ?? null : null;
  const [draft, setDraft] = useState<GitDeliveryDraft>(() => draftFromSnapshot(snapshot));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Another Workstream / Swarm: the draft of the previous one must never be saved onto it.
  const scopeKey = gitScopeKey(scope);
  const [draftScope, setDraftScope] = useState(scopeKey);
  if (draftScope !== scopeKey) {
    setDraftScope(scopeKey);
    setTouched(false);
    setError(null);
    setDraft(draftFromSnapshot(snapshot));
  }

  useEffect(() => {
    if (!touched) setDraft(draftFromSnapshot(snapshot));
  }, [snapshot, touched]);

  const view = deliverySettingsView(snapshot, draft);
  const check = useMemo(() => checkDeliveryDraft(draft), [draft]);
  const disabled = view.disabled || busy;
  const edit = (patch: Partial<GitDeliveryDraft>) => {
    setTouched(true);
    setError(null);
    setDraft((current) => {
      const next = { ...current, ...patch };
      // Picking a ceiling means wanting it; a lower goal can still be chosen below.
      if (patch.ceiling) next.goal = null;
      return next;
    });
  };

  const save = async () => {
    if (!check.update || disabled) return;
    setBusy(true);
    setError(null);
    const res = await gitDeliveryClient.update(scope, check.update);
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setTouched(false);
    onNotify?.('已保存受管交付设置');
    onClose();
  };

  return (
    <form
      className="gds-form"
      aria-label="受管交付设置"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="gds-head">
        <strong>{view.label}</strong>
        <IconButton label="关闭受管交付设置" onClick={onClose}>
          <X size={13} />
        </IconButton>
      </div>
      {!snapshot && !loadError && (
        <p className="wrp-hint">
          <LoadingSpinner size={12} /> 正在读取…
        </p>
      )}
      {loadError && <p className="wrp-inline-error">{loadError}</p>}
      {view.notices.map((notice) => (
        <p key={notice.text} className={`gds-notice is-${notice.tone}`}>
          {notice.tone === 'warn' ? <TriangleAlert size={12} /> : <Info size={12} />}
          <span>{notice.text}</span>
        </p>
      ))}
      <fieldset className="gds-ceilings" disabled={disabled}>
        <legend>交付上限</legend>
        {GIT_DELIVERY_CEILINGS.map((value) => (
          <label key={value} className={`gds-ceiling ${draft.ceiling === value ? 'is-on' : ''}`}>
            <input type="radio" name="gds-ceiling" checked={draft.ceiling === value} onChange={() => edit({ ceiling: value })} />
            <span>
              <strong>{CEILING_LABELS[value]}</strong>
              <small>{CEILING_DESCRIPTIONS[value]}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="wrp-field">
        <span>本次任务目标（不高于上限）</span>
        <SelectBox
          disabled={disabled}
          value={draft.goal ?? ''}
          onChange={(event) => edit({ goal: (event.target.value || null) as GitDeliveryCeiling | null })}
        >
          {view.goalOptions.map((option) => (
            <option key={option.value ?? ''} value={option.value ?? ''} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </SelectBox>
      </label>
      {LIST_FIELDS.map((field) => (
        <label key={field.key} className="wrp-field">
          <span>{field.label}</span>
          <input
            disabled={disabled}
            value={draft[field.key]}
            placeholder={field.placeholder}
            spellCheck={false}
            onChange={(event) => edit({ [field.key]: event.target.value } as Partial<GitDeliveryDraft>)}
          />
        </label>
      ))}
      {['push-branch', 'deliver-target'].includes(draft.goal ?? draft.ceiling) && (
        <label className="wrp-field">
          <span>推送前询问</span>
          <SelectBox
            disabled={disabled}
            value={draft.pushApproval}
            onChange={(event) => edit({ pushApproval: event.target.value as GitDeliveryDraft['pushApproval'] })}
          >
            {PUSH_APPROVAL_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </SelectBox>
        </label>
      )}
      {draft.pushApproval === 'never' && ['push-branch', 'deliver-target'].includes(draft.goal ?? draft.ceiling) && (
        <p className="gds-notice is-warn"><TriangleAlert size={12} /><span>{PUSH_NEVER_ASKS_HINT}</span></p>
      )}
      {check.errors.map((text) => (
        <p key={text} className="wrp-inline-error">{text}</p>
      ))}
      {check.warnings.map((text) => (
        <p key={text} className="gds-notice is-warn">
          <TriangleAlert size={12} />
          <span>{text}</span>
        </p>
      ))}
      {error && <p className="wrp-inline-error">{error}</p>}
      <div className="wrp-form-actions">
        <button type="button" className="wrp-btn" onClick={onClose}>
          取消
        </button>
        <button type="submit" className="wrp-btn is-primary" disabled={disabled || !check.update || (!touched && !snapshot?.legacy)}>
          {busy && <LoadingSpinner size={12} />}
          保存
        </button>
      </div>
    </form>
  );
}

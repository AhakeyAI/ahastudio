import { useEffect, useRef, useState, type FormEvent } from 'react';

export interface IntegrationIssue {
  title: string;
  message: string;
  identity?: { dispatchId?: string; runId?: string; repoPath?: string };
}

export function IntegrationIssueDialog({ issue, onClose, onSaved }: {
  issue: IntegrationIssue;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.vibeMeet.orchestration?.setIntegrationIdentity;
    if (!issue.identity || !api) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const res = await api({
        dispatchId: issue.identity.dispatchId, runId: issue.identity.runId,
        name: String(data.get('name') ?? ''), email: String(data.get('email') ?? ''),
      });
      if (!res.ok) setError(res.error);
      else onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }

  return <dialog className="obp-integration-dialog" ref={dialog} onClose={onClose}
    aria-labelledby="obp-integration-issue-title">
    <h2 id="obp-integration-issue-title">{issue.title}</h2>
    <pre>{issue.message}</pre>
    {issue.identity && <form onSubmit={save} className="collaboration-form">
      {issue.identity.repoPath && <p>{issue.identity.repoPath}</p>}
      <label>Git 提交姓名<input name="name" required maxLength={256} /></label>
      <label>Git 提交邮箱<input name="email" type="email" required maxLength={320} /></label>
      {error && <pre role="alert">{error}</pre>}
      <button type="submit" className="wrp-btn is-primary" disabled={busy}>保存到当前仓库</button>
    </form>}
    <button type="button" className="wrp-btn" disabled={busy} onClick={() => dialog.current?.close()}>关闭</button>
  </dialog>;
}

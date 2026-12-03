import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { CollaborationSettingsView } from '../types';

export function CollaborationSettingsPanel() {
  const api = window.vibeMeet.collaboration;
  const orchestrationSettings = window.vibeMeet.orchestrationSettings;
  const [view, setView] = useState<CollaborationSettingsView>();
  const [defaultCrossDevice, setDefaultCrossDevice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [registering, setRegistering] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  useEffect(() => {
    let current = true;
    const refresh = () => void api.getState().then(value => {
      if (current) setView(value);
    }, () => {});
    refresh();
    const timer = setInterval(refresh, 1000);
    return () => { current = false; clearInterval(timer); };
  }, [api]);

  useEffect(() => {
    if (!orchestrationSettings) return;
    const refresh = () => void orchestrationSettings.get().then(
      settings => setDefaultCrossDevice(settings.defaultCrossDevice === true),
      failure => setError(failure instanceof Error ? failure.message : String(failure)),
    );
    refresh();
    return orchestrationSettings.onChanged(refresh);
  }, [orchestrationSettings]);

  async function run(operation: () => Promise<CollaborationSettingsView | undefined>) {
    setBusy(true);
    setError('');
    try {
      const updatedView = await operation();
      if (updatedView) setView(updatedView);
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }

  function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get('password') ?? '');
    if (registering && password !== data.get('confirmPassword')) {
      setError('两次输入的密码不一致。');
      return;
    }
    const passwordInput = form.elements.namedItem('password') as HTMLInputElement;
    passwordInput.value = '';
    const input = { hubUrl: String(data.get('hubUrl') ?? ''), login: String(data.get('login') ?? ''), password };
    if (!registering) {
      void run(() => api.signIn(input));
      return;
    }
    (form.elements.namedItem('confirmPassword') as HTMLInputElement).value = '';
    void run(async () => {
      const result = await api.registerAccount(input);
      setRegistering(false);
      setCopyStatus('');
      setRecoveryCode(result.recoveryCode);
      setError(result.connectionError ?? '');
      return result.view;
    });
  }

  async function copyRecoveryCode() {
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setCopyStatus('恢复码已复制。');
    } catch {
      setCopyStatus('复制失败，请选中恢复码后手动复制。');
    }
  }

  if (!view) return <p role="status">正在读取协作状态…</p>;
  return (
    <div className="settings-panel">
      <div className="settings-panel-heading"><h2>跨设备协作</h2></div>
      {orchestrationSettings && <section className="settings-card">
        <label>
          <input type="checkbox" checked={defaultCrossDevice} disabled={busy} onChange={event => {
            const enabled = event.target.checked;
            void run(async () => {
              const result = await orchestrationSettings.set({ defaultCrossDevice: enabled });
              if (!result.ok) throw new Error(result.error);
              setDefaultCrossDevice(result.settings.defaultCrossDevice === true);
              return undefined;
            });
          }} /> 新建 Run 默认开启跨设备编排
        </label>
      </section>}
      <section className="settings-card">
        <div className="settings-row">
          <div>
            <h3>{view.status.loginRequired === 'register' ? '本机设备需要重新登录以登记设备' :
              view.status.loginRequired === 'sign-in' ? '需要重新登录' :
                view.status.connected ? 'Hub 已连接' :
                  view.status.hubUnreachable ? 'Hub 未连接，正在重试' : 'Hub 未连接'}</h3>
            {view.status.account && <p>{view.status.account.hubUrl}</p>}
          </div>
          {view.status.deviceId && <button className="settings-button" type="button" disabled={busy} onClick={() => void run(() => api.disconnect())}>断开连接</button>}
        </div>
        {(!view.status.account || view.status.loginRequired) && !recoveryCode && <form onSubmit={authenticate}>
          <fieldset disabled={busy} className="collaboration-form">
            <label>Hub 地址<input name="hubUrl" type="url" required defaultValue={view.configuredHubUrl} /></label>
            <label>账号<input name="login" autoComplete="username" required /></label>
            <label>密码<input name="password" type="password"
              autoComplete={registering ? 'new-password' : 'current-password'} required /></label>
            {registering && <label>确认密码<input name="confirmPassword" type="password" autoComplete="new-password" required /></label>}
            <button className="settings-button is-primary" type="submit">{registering ? '注册并连接' : '登录并连接'}</button>
            <button className="settings-button" type="button" onClick={(event) => {
              const password = event.currentTarget.form?.elements.namedItem('password') as HTMLInputElement;
              password.value = '';
              setError('');
              setRegistering(!registering);
            }}>{registering ? '返回登录' : '注册账号'}</button>
          </fieldset>
        </form>}
        {recoveryCode && <div className="collaboration-form">
          <h3>请保存账号恢复码</h3>
          <p>恢复码仅在本次注册后显示。请复制到密码管理器或受保护的备份中。</p>
          <input aria-label="账号恢复码" value={recoveryCode} readOnly />
          <button className="settings-button" type="button" onClick={() => void copyRecoveryCode()}>复制恢复码</button>
          <button className="settings-button" type="button" onClick={() => setRecoveryCode('')}>已保存，关闭</button>
          {copyStatus && <p role="status">{copyStatus}</p>}
        </div>}
      </section>
      {view.status.deviceId && !view.status.loginRequired && <>
        {view.publicationFailures.length > 0 && <section className="settings-card">
          <div className="settings-row"><h3>成果推送失败</h3></div>
          {view.publicationFailures.map(({ taskId, attemptId, message }) => (
            <div className="settings-row" key={attemptId}>
              <p>{message}</p>
              <button className="settings-button" type="button" disabled={busy}
                onClick={() => void run(() => api.retryPublication({ taskId, attemptId }))}>重试推送</button>
            </div>
          ))}
        </section>}
        <section className="settings-card">
          <label>
            <input type="checkbox" checked={view.acceptingTasks} disabled={busy} onChange={event => {
              const acceptingTasks = event.target.checked;
              void run(() => api.configureDevice({ acceptingTasks }));
            }} /> 接受远端任务
          </label>
        </section>
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

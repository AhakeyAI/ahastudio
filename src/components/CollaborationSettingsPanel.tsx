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

  function configure(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run(() => api.configureDevice({
      acceptingTasks: data.has('acceptingTasks'), maxConcurrency: Number(data.get('maxConcurrency')),
    }));
  }

  function authorize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const pushInput = form.elements.namedItem('allowRemotePush') as HTMLInputElement;
    pushInput.checked = false;
    (form.elements.namedItem('allowOriginApproval') as HTMLInputElement).checked = false;
    void run(() => api.authorizeProject({
      projectId: String(data.get('projectId') ?? ''), allowRemotePush: data.has('allowRemotePush'),
      allowOriginApproval: data.has('allowOriginApproval'),
    }));
  }

  function configureAutoPrepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run(() => api.configureAutoPrepare({
      enabled: data.has('enabled'), directory: String(data.get('directory') ?? ''),
      allowRemotePush: data.has('allowRemotePush'), allowOriginApproval: data.has('allowOriginApproval'),
    }));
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
        <form className="settings-card" onSubmit={configure} key={`${view.acceptingTasks}/${view.maxConcurrency}`}>
          <fieldset disabled={busy} className="collaboration-form">
            <label><input name="acceptingTasks" type="checkbox" defaultChecked={view.acceptingTasks} /> 接收远端任务</label>
            <label>并发上限<input name="maxConcurrency" type="number" min="1" max={view.maxLocalWorkers} required defaultValue={view.maxConcurrency} /></label>
            <button className="settings-button" type="submit">保存接单设置</button>
          </fieldset>
        </form>
        <form className="settings-card" onSubmit={configureAutoPrepare} key={view.autoPrepare.revision}>
          <fieldset disabled={busy} className="collaboration-form">
            <label><input name="enabled" type="checkbox" defaultChecked={view.autoPrepare.enabled} /> 自动准备新仓库</label>
            <p>自动准备使用本机 GitHub 账号自有的私有仓库。</p>
            <label>托管目录<input name="directory" type="text" required defaultValue={view.autoPrepare.directory} /></label>
            <label><input name="allowRemotePush" type="checkbox" defaultChecked={view.autoPrepare.allowRemotePush} /> 默认允许成果推送</label>
            <label><input name="allowOriginApproval" type="checkbox" defaultChecked={view.autoPrepare.allowOriginApproval} /> 默认允许发起设备审批</label>
            <button type="submit" className="settings-button">保存自动准备设置</button>
          </fieldset>
        </form>
        <section className="settings-card">
          <div className="settings-row"><h3>项目授权</h3></div>
          {view.projects.length ? <form onSubmit={authorize}>
            <fieldset disabled={busy} className="collaboration-form">
              <label>共享仓库<select name="projectId" required>{view.projects.map(project =>
                <option key={project.projectId} value={project.projectId}>{project.name}</option>)}</select></label>
              <label><input name="allowRemotePush" type="checkbox" /> 允许把成果推送到 <code>aha/remote/</code> 分支</label>
              <label><input name="allowOriginApproval" type="checkbox" /> 允许发起设备审批</label>
              <button className="settings-button" type="submit">选择本机仓库并授权</button>
            </fieldset>
          </form> : <p className="collaboration-empty">当前账号没有共享仓库项目</p>}
          {view.projects.filter(project => project.binding || project.preparation).map(project => (
            <div className="settings-row" key={project.projectId}>
              <div>
                <h3>{project.name}</h3>
                {project.binding && <p>{project.binding.path}</p>}
                {project.binding && <p>{project.binding.authorized ? '已授权' : '已撤权'} · {project.binding.allowRemotePush ? '允许推送' : '推送关闭'}
                  {project.binding?.allowOriginApproval && ' · 允许发起设备审批'}
                  {project.binding?.pending && ' · 待上报'}</p>}
                {!project.binding && project.preparation && <p>
                  {project.preparation.status === 'preparing' ? '正在准备仓库' : project.preparation.reason}
                </p>}
              </div>
              {(project.binding?.authorized || project.preparation?.status === 'preparing') && <button className="settings-button" type="button" disabled={busy}
                onClick={() => void run(() => api.revokeProject(project.projectId))}>撤销授权</button>}
            </div>
          ))}
        </section>
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

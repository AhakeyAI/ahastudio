import { useEffect, useState } from 'react';
import { RemoteTaskList } from './RemoteTaskList';
import type { FormEvent } from 'react';
import type { CollaborationSettingsView } from '../types';

const devicePaths = { 'lan-direct': '局域网直连', 'p2p-direct': 'P2P 直连', 'hub-ws-relay': 'Hub 中继' };

export function CollaborationSettingsPanel() {
  const api = window.vibeMeet.collaboration;
  const orchestrationSettings = window.vibeMeet.orchestrationSettings;
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof api.storage>>>();
  const [view, setView] = useState<CollaborationSettingsView>();
  const [defaultCrossDevice, setDefaultCrossDevice] = useState(false);
  const [savedBranch, setSavedBranch] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [allowPush, setAllowPush] = useState(false);
  const [error, setError] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [registering, setRegistering] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [allowOriginApproval, setAllowOriginApproval] = useState(false);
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
      await (window.vibeMeet.writeClipboardText?.(recoveryCode) ?? navigator.clipboard.writeText(recoveryCode));
      setCopyStatus('恢复码已复制。');
    } catch {
      setCopyStatus('复制失败，请选中恢复码后手动复制。');
    }
  }

  if (!view) return <p role="status">正在读取协作状态…</p>;
  const { storage } = view;
  const manageStorage = (action: 'choose' | 'default' | 'open' | 'usage', index?: number) => run(async () => {
    const result = await api.storage({ action, index });
    if (action !== 'open') setUsage(result);
    return api.getState();
  });
  const projects = view.projects;
  return (
    <div className="settings-panel">
      <div className="settings-panel-heading"><h2>跨设备协作</h2></div>
      {storage && <section className="settings-card collaboration-storage" style={{ overflowWrap: 'anywhere' }}>
        <h3>协作文件位置</h3>
        {storage.recoveryCount > 0 && <p role="status">已隔离备份中的 {storage.recoveryCount} 组协作记录。旧设备授权、待发送任务和目录不会自动启用。请重新登录并核对位置。</p>}
        {storage.error && <p role="alert">{storage.error}</p>}
        <p>{storage.selected}</p>
        {storage.active !== storage.selected && <p>重启后生效 · 当前 {storage.active}</p>}
        <p>新仓库、执行和审查目录在重启后使用新位置。已有数据留在原处，请勿手动移动。</p>
        <p>{Object.entries({ repos: '托管仓库', workers: '执行', reviews: '审查' }).map(([key, label]) =>
          label + (usage?.root === storage.selected ? ' ' + (usage.sizes[key] / 1048576).toFixed(1) + ' MB' : '')
        ).join(' · ')}</p>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={busy} onClick={() => void manageStorage('open')}>打开</button>
          <button className="settings-button" type="button" disabled={busy} onClick={() => void manageStorage('choose')}>更改位置</button>
          <button className="settings-button" type="button" disabled={busy || storage.selected === storage.defaultRoot} onClick={() => void manageStorage('default')}>恢复默认</button>
          <button className="settings-button" type="button" disabled={busy} onClick={() => void manageStorage('usage')}>刷新占用</button>
        </div>
        {!!storage.previous.length && <details><summary>以前的位置</summary>
          {storage.previous.map((path, index) => <p key={path}>{path} <button className="settings-button" type="button" disabled={busy}
            onClick={() => void manageStorage('open', index)}>打开</button></p>)}
        </details>}
      </section>}
      {view.status.connected && <details className="settings-card outgoing-tasks">
        <summary>本机发起 · 全部项目与旧审查目录清理</summary>
        <p>仅可在当前成果已导入且任务尚未释放时清理旧审查目录，所有成果分支均保留。</p>
        <RemoteTaskList global onNotify={setNotice} />
      </details>}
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
          }} /> 允许派发到远端设备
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
            <label>Hub 地址<input className="settings-input" name="hubUrl" type="url" required defaultValue={view.configuredHubUrl} /></label>
            <label>账号<input className="settings-input" name="login" autoComplete="username" required /></label>
            <label>密码<input className="settings-input" name="password" type="password"
              autoComplete={registering ? 'new-password' : 'current-password'} required /></label>
            {registering && <label>确认密码<input className="settings-input" name="confirmPassword" type="password" autoComplete="new-password" required /></label>}
            <div className="settings-actions">
              <button className="settings-button is-primary" type="submit">{registering ? '注册并连接' : '登录并连接'}</button>
              <button className="settings-button" type="button" onClick={(event) => {
                const password = event.currentTarget.form?.elements.namedItem('password') as HTMLInputElement;
                password.value = '';
                setError('');
                setRegistering(!registering);
              }}>{registering ? '返回登录' : '注册账号'}</button>
            </div>
          </fieldset>
        </form>}
        {recoveryCode && <div className="collaboration-form">
          <h3>请保存账号恢复码</h3>
          <p>恢复码仅在本次注册后显示。请复制到密码管理器或受保护的备份中。</p>
          <input className="settings-input" aria-label="账号恢复码" value={recoveryCode} readOnly />
          <button className="settings-button" type="button" onClick={() => void copyRecoveryCode()}>复制恢复码</button>
          <button className="settings-button" type="button" onClick={() => setRecoveryCode('')}>已保存，关闭</button>
          {copyStatus && <p role="status">{copyStatus}</p>}
        </div>}
      </section>
      {view.status.deviceId && !view.status.loginRequired && <>
        <section className="settings-card">
          <div className="settings-row"><h3>在线接单设备</h3></div>
          {view.remoteDevices.devices.length === 0 && <p>{view.remoteDevices.reason ?? '暂无在线接单设备。'}</p>}
          {view.remoteDevices.devices.map(device => (
            <div className="settings-row" key={device.deviceId}>
              <div>
                <h4>{device.name}</h4>
                <p title={device.deviceId}>{device.deviceId.slice(0, 8)} · 在线 · {devicePaths[device.transportPath]}</p>
                <p>可用槽位 {device.availableSlots}/{device.maxSlots} · {device.agents.join('、') || '暂无可用智能体'}</p>
              </div>
              <button className="settings-button" type="button" onClick={() => {
                void (window.vibeMeet.writeClipboardText?.(device.deviceId) ?? navigator.clipboard.writeText(device.deviceId)).catch(() => setError('无法复制设备 ID。'));
              }}>复制 ID</button>
            </div>
          ))}
        </section>
        <section className="settings-card">
          <div className="settings-row">
            <h3>纯本地共享项目</h3>
            <button type="button" className="settings-button" disabled={busy || !view.status.connected}
              onClick={() => void run(() => api.prepareLocalProject())}>选择并准备目录</button>
          </div>
        </section>
        <section className="settings-card">
          <label>
            <input type="checkbox" checked={view.acceptingTasks} disabled={busy} onChange={event => {
              const acceptingTasks = event.target.checked;
              void run(() => api.configureDevice({ acceptingTasks }));
            }} /> 接受远端任务
          </label>
          <label>　并发上限 <select value={view.maxConcurrency} disabled={busy} onChange={event => {
            const maxConcurrency = Number(event.target.value);
            void run(() => api.configureDevice({ maxConcurrency }));
          }}>
            {Array.from({ length: view.maxLocalWorkers }, (_, i) => <option key={i}>{i + 1}</option>)}
          </select></label>
          <p>远端仅支持可验证工具隔离的 Codex。待命保留会话并占用名额，停止后不可追问。调低上限不会中断任务。</p>
        </section>
        {savedBranch && <p role="status">已保留到本地分支 <code>{savedBranch}</code></p>}
        {!!view.receivedTasks?.length && <details className="settings-card">
          <summary>本机接单 · 占用 {view.receivedTasks.filter(task => task.occupied).length}/{view.maxConcurrency}</summary>
          <label><input type="checkbox" checked={showHistory} onChange={e => setShowHistory(e.target.checked)} /> 显示已结束记录</label>
          {view.receivedTasks.filter(task => showHistory || task.occupied || task.protectedResult || task.releaseRequested).map(task => {
            const verify = task.status === 'stop-unconfirmed';
            const operation = task.releaseRequested ? 'release' : verify ? 'verify' : 'stop';
            return <div className="settings-row" key={task.id}>
              <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <b title={task.id}>{task.title} · {task.id.slice(-8)}</b>
                <div>{task.project} · 来自 {task.source}</div>
                <div>{receivedStatus[task.status] ?? task.status} · 已交付 {task.delivered} 轮</div>
                {verify && <small>请重启本机后核验退出。中断的改动仅在本机保留，请再保全到分支。</small>}
                {task.error && <small>{task.error}</small>}
              </div>
              {task.peer && (task.occupied || task.releaseRequested) &&
                <button className="settings-button" type="button" disabled={busy || !view.status.connected}
                  onClick={() => {
                    if (busy || (operation === 'stop' && !window.confirm('停止本机接单任务？停止后将无法继续追问。'))) return;
                    void run(() => api.manageWorker(task.id, task.attempt, operation));
                  }}>
                  {task.releaseRequested ? '重试释放' : verify ? '核验退出' : '停止'}
                </button>}
            </div>;
          })}
        </details>}
        {view.pendingResults?.map(({ id, attempt, name, recovery, saved, waitingDirect }) => recovery ? (
          <div className="settings-row" key={id}>
            <span>已停止 · {saved ? '已保留到本地分支' : '待保留'} · {name} · <code>{recovery}</code></span>
            <button type="button" className="settings-button" disabled={busy || saved}
              onClick={() => void run(async () => {
                const updated = await api.retainResult(id, attempt);
                setSavedBranch(recovery);
                return updated;
              })}>保留到本地分支并允许释放</button>
          </div>
        ) : (
          <div className="settings-row" key={id}>
            <span>{waitingDirect ? '成果超出 Hub 上限，等待直连' : '成果待回传'} · {name}</span>
            <button type="button" className="settings-button" disabled={busy || waitingDirect || !view.status.connected}
              onClick={() => void run(() => api.retryDelivery(id, attempt))}>重传成果</button>
          </div>
        ))}
        {projects.length > 0 && <section className="settings-card">
          <div className="settings-row"><h3>协作仓库授权</h3></div>
          {projects.some(project => !project.binding?.authorized) && <label>
            <input type="checkbox" checked={allowOriginApproval} disabled={busy}
              onChange={event => setAllowOriginApproval(event.target.checked)} /> 允许发起设备回复原生审批和提问
          </label>}
          {projects.some(project => project.provider === 'github' && !project.binding?.authorized) && <label>
            <input type="checkbox" checked={allowPush} disabled={busy}
              onChange={event => setAllowPush(event.target.checked)} /> 允许使用本机凭据推送 GitHub 成果分支
          </label>}
          {projects.map(({ projectId, name, binding, provider }) => {
            const authorize = (useExisting: boolean) => void run(() =>
              api.authorizeProject({ projectId, allowRemotePush: provider === 'github' && allowPush, allowOriginApproval, useExisting }));
            const disabled = busy || !view.status.connected;
            return <div className="settings-row" key={projectId}>
              <div>
                <h4>{name} · {provider === 'github' ? 'GitHub' : '本地'}</h4>
                {binding?.authorized && <p title={binding.path}>{binding.pending ? '授权待同步' : binding.path}</p>}
              </div>
              {binding?.authorized
                ? <button className="settings-button" type="button" disabled={busy}
                    onClick={() => void run(() => api.revokeProject(projectId))}>撤销授权</button>
                : <div>
                    {provider === 'none' && <button className="settings-button" type="button" disabled={disabled}
                      onClick={() => authorize(false)}>授权并同步</button>}
                    <button className="settings-button" type="button" disabled={disabled}
                      onClick={() => authorize(true)}>选择已有仓库</button>
                  </div>}
            </div>;
          })}
        </section>}
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

const receivedStatus: Record<string, string> = {
  offered: '排队中', received: '已接单', pending: '执行完成 · 未交付', running: '运行中', 'snapshot-ready': '待命', stopped: '已停止',
  'stop-unconfirmed': '退出待确认', released: '已释放', failed: '失败', rejected: '已拒绝', reconcile: '待核对',
};

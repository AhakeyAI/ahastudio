import { useEffect, useState } from 'react';
import { SelectBox } from './ui';
import type { CodexRuntimeReport, RuntimeState } from '../../electron/orchestration/codex-runtime-types';
import type { AgentSessionInfo } from '../types';

const labels: Record<RuntimeState, string> = {
  'not-installed': '未安装', 'not-enabled': '未启用', 'dependency-missing': '依赖缺失',
  'authentication-required': '需要认证', 'permission-required': '需要系统授权',
  'host-unsupported': '宿主不支持', configured: '已配置·待验证', verified: '只读验证通过',
  unverified: '尚未验证', error: '检查未完成',
};

function folderName(cwd: string): string {
  const parts = cwd.replace(/[\\/]+$/u, '').split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

function activeCodexSessions(sessions: AgentSessionInfo[]): AgentSessionInfo[] {
  return sessions
    .filter((session) => session.provider === 'codex' && session.status !== 'closed')
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function CodexRuntimePanel({
  sessionId,
  running = false,
  refreshToken = 0,
}: {
  sessionId?: string;
  running?: boolean;
  refreshToken?: number;
}) {
  const api = window.vibeMeet.agentSessions;
  const [codexSessions, setCodexSessions] = useState<AgentSessionInfo[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [report, setReport] = useState<CodexRuntimeReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (sessionId || !api?.list) return;
    let alive = true;
    const sync = (sessions: AgentSessionInfo[]) => {
      if (!alive) return;
      const open = activeCodexSessions(sessions);
      setCodexSessions(open);
      setSelectedSessionId((prev) => {
        if (prev && open.some((item) => item.id === prev)) return prev;
        return open[0]?.id ?? '';
      });
    };
    const load = async () => {
      try {
        const res = await api.list();
        if (res.ok) sync(res.sessions);
      } catch {
        // Ignore transient list errors; the user can still inspect the default project folder.
      }
    };
    void load();
    const offChanged = api.onChanged?.(sync);
    const onFocus = () => { void load(); };
    window.addEventListener('focus', onFocus);
    return () => {
      alive = false;
      offChanged?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [api, sessionId, refreshToken]);

  if (!api?.runtime) return null;

  const selectedSession = sessionId ? undefined : codexSessions.find((item) => item.id === selectedSessionId);
  const activeSessionId = sessionId ?? selectedSession?.id;
  const sessionRunning = sessionId
    ? running
    : Boolean(selectedSession && (selectedSession.status === 'running' || selectedSession.status === 'starting' || selectedSession.handoff));

  const inspect = async (probe: boolean) => {
    setBusy(true); setMessage('');
    try {
      const result = await api.runtime!({ id: activeSessionId, probe });
      if (result.ok) setReport(result.report); else setMessage(result.error);
    } catch { setMessage('检查未完成，请稍后重试。'); }
    finally { setBusy(false); }
  };

  const reload = async () => {
    if (!activeSessionId || !api.reloadTools) return;
    setBusy(true); setMessage('');
    try {
      const result = await api.reloadTools({ id: activeSessionId });
      setMessage(result.ok ? '已请求在原线程重读工具配置，下轮生效；如仍不可用，请重新检查。不会重载外部 harness 的启动脚本。' : result.error);
    } catch { setMessage('重载未完成，原会话保留。请正常退出后从历史恢复，勿同时打开两个入口。'); }
    finally { setBusy(false); }
  };

  return (
    <details className="settings-runtime-details">
      <summary className="settings-runtime-summary">
        <span>Codex 工具与启动检查</span>
        {!sessionId && codexSessions.length > 0 && (
          <span className="settings-runtime-badge">{codexSessions.length} 个活跃会话</span>
        )}
      </summary>
      <div className="settings-runtime-body">
        <p className="settings-runtime-hint">
          终端脚本可能选择不同的工具配置。这里使用原生 Codex 检查当前项目，不导入登录、会话或其他配置，也不会自动改变权限。
        </p>

        {!sessionId && codexSessions.length > 0 && (
          <label className="settings-field settings-runtime-target">
            <span>检查与重载目标</span>
            <SelectBox
              className="settings-select"
              value={selectedSessionId}
              disabled={busy}
              onChange={(e) => {
                setSelectedSessionId(e.target.value);
                setReport(null);
                setMessage('');
              }}
            >
              {codexSessions.map((session) => {
                const label = session.title.trim() || 'Codex 会话';
                const stateNote = session.status === 'running' || session.status === 'starting'
                  ? '（运行中）'
                  : session.handoff
                    ? '（已转交终端）'
                    : '';
                return (
                  <option key={session.id} value={session.id}>
                    {`${label} · ${folderName(session.cwd)}${stateNote}`}
                  </option>
                );
              })}
              <option value="">当前项目默认目录</option>
            </SelectBox>
          </label>
        )}

        <div className="settings-runtime-actions">
          <button type="button" className="settings-button" disabled={busy} onClick={() => void inspect(false)}>检查配置</button>
          <button type="button" className="settings-button" disabled={busy} onClick={() => void inspect(true)}>验证 Computer Use（只读）</button>
          <button type="button" className="settings-button" disabled={busy} onClick={() => void api.revealRuntimeConfig?.()}>打开用户配置位置</button>
          {activeSessionId && (
            <button
              type="button"
              className="settings-button"
              disabled={busy || sessionRunning}
              title={sessionRunning ? '请等待当前会话回合结束后再重载工具' : undefined}
              onClick={() => void reload()}
            >
              本轮结束后重载工具
            </button>
          )}
        </div>

        <p className="settings-runtime-hint">
          验证会连接已配置的服务，仅调用经确认的官方应用列表工具，不操作应用。插件可能还需要官方宿主；其他 Agent 的兼容性需分别检查。
        </p>

        {busy && <p className="settings-runtime-status" role="status">正在检查，请稍候…</p>}
        {message && <p className="settings-runtime-status" role="status">{message}</p>}

        {report && (
          <div className="settings-runtime-report">
            <p className="settings-runtime-meta">{report.separateProfile ? '独立工具配置' : '本机工具配置'} · 项目：{report.cwd}</p>
            <ul className="settings-runtime-findings">
              {report.findings.map((finding, i) => (
                <li key={i}>
                  <strong>{finding.name} · {labels[finding.state]}</strong>
                  <span>{finding.detail}</span>
                </li>
              ))}
            </ul>
            <details className="settings-runtime-diag">
              <summary>诊断详情</summary>
              <p>CLI：{report.cli ?? '未找到'}</p>
              <p>用户配置：{report.configFile}</p>
              <p>项目或组织规则可能覆盖用户配置。以下来源与是否生效由 Codex 返回，不会在这里修改信任或批准规则。</p>
              <ul>
                {report.configSources.map((source, i) => (
                  <li key={i}>{source.kind} · {source.active ? '已加载' : '已跳过'}{source.path ? ` · ${source.path}` : ''}</li>
                ))}
              </ul>
            </details>
            {activeSessionId && (
              <p className="settings-runtime-hint">
                以上检查使用新连接，当前线程可能仍保留旧配置。请等回合和待批准请求结束再重载；不支持热重载时，正常退出后从历史恢复同一会话，只保留一个入口。
              </p>
            )}
          </div>
        )}
      </div>
    </details>
  );
}

import { RotateCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { AgentHookCliId, AgentHookCliStatus } from '../types';
import type { Tone } from '../lib/cli-management-model';
import { BackendAvatar } from './BackendAvatar';
import { TonePill } from './LocalToolsPage';
import { SpinnerFrame } from './ui';

const STATE_VIEW: Record<AgentHookCliStatus['state'], { label: string; tone: Tone }> = {
  'not-installed': { label: '未启用', tone: 'muted' },
  installed: { label: '已启用', tone: 'ok' },
  outdated: { label: '需要更新', tone: 'warn' },
  conflict: { label: '存在冲突', tone: 'warn' },
  error: { label: '读取失败', tone: 'bad' },
};

export function AgentHooksPanel() {
  const api = window.vibeMeet.agentHooks;
  const [statuses, setStatuses] = useState<AgentHookCliStatus[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<AgentHookCliId | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!api) return;
    setRefreshing(true);
    try {
      const res = await api.status();
      if (res.ok) {
        setStatuses(res.statuses);
        setError(null);
      } else {
        setError(res.error);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshing(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!api) return null;

  const run = async (cliId: AgentHookCliId, action: 'install' | 'uninstall') => {
    setBusy(cliId);
    setError(null);
    try {
      const res = await api[action]({ cliId });
      if (!res.ok) setError(res.error);
      const next = res.status;
      if (next) setStatuses((prev) => prev.map((s) => (s.cliId === cliId ? next : s)));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="cli-hooks-panel">
      <div className="settings-card-title settings-heading-with-action">
        <div>
          <h3>Agent 状态上报 · Hooks</h3>
          <p>
            在各 CLI 的用户配置中加入转发 hook，让终端标签实时显示“运行中 / 等待确认 / 已完成”。
            仅在本应用终端里运行时上报，需要可用的 Node.js（自动使用「运行环境」中选定的程序）。
          </p>
        </div>
        <button
          type="button"
          className="settings-button"
          disabled={refreshing || busy !== null}
          onClick={() => void refresh()}
        >
          <SpinnerFrame spinning={refreshing}><RotateCw size={14} aria-hidden /></SpinnerFrame>
          重新检测
        </button>
      </div>
      {error && (
        <div className="settings-error" role="alert">
          {error}
        </div>
      )}
      <ul className="cli-mgr-rows">
        {statuses.map((s) => {
          const view = STATE_VIEW[s.state];
          const enabled = s.state === 'installed' || s.state === 'outdated';
          const canInstall = s.state !== 'conflict' && s.state !== 'error';
          return (
            <li key={s.cliId} className="cli-mgr-row cli-hooks-row" data-hook-cli={s.cliId} data-state={s.state}>
              <div className="cli-mgr-row-head">
                <BackendAvatar iconId={s.cliId} size={26} className="cli-mgr-avatar" />
                <div className="cli-mgr-row-info">
                  <div className="cli-mgr-row-title">
                    <strong>{s.label}</strong>
                    <TonePill tone={view.tone}>{view.label}</TonePill>
                  </div>
                  <div className="cli-mgr-row-meta">
                    <span className="cli-mgr-path" title={s.configPath}>{s.configPath}</span>
                  </div>
                  {s.detail && <p className={s.state === 'error' ? 'cli-mgr-problem' : 'cli-mgr-note'}>{s.detail}</p>}
                </div>
                <div className="cli-mgr-row-actions">
                  {canInstall && (
                    <button
                      type="button"
                      className={s.state === 'not-installed' || s.state === 'outdated' ? 'settings-button is-primary' : 'settings-button'}
                      disabled={busy !== null}
                      onClick={() => void run(s.cliId, 'install')}
                    >
                      {busy === s.cliId
                        ? '处理中…'
                        : s.state === 'outdated'
                          ? '更新'
                          : s.state === 'installed'
                            ? '重新安装'
                            : '启用'}
                    </button>
                  )}
                  {enabled && (
                    <button
                      type="button"
                      className="settings-button"
                      disabled={busy !== null}
                      onClick={() => void run(s.cliId, 'uninstall')}
                    >
                      {busy === s.cliId ? '处理中…' : '移除'}
                    </button>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="cli-mgr-note">
        目前支持 Claude Code、Antigravity、Codex、Gemini CLI、Qwen Code、Grok。新开的 CLI 会话生效，已在运行的会话需重启 CLI；
        若修改了「运行环境」里的 Node.js 路径，可在此处更新已安装的 hook。
      </p>
    </div>
  );
}

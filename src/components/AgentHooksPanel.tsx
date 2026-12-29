import { RotateCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { AgentHookCliId, AgentHookCliStatus, SettingsSection } from '../types';
import { BackendAvatar } from './BackendAvatar';
import { SettingsGroup, SettingsPage } from './settings/SettingsLayout';
import { Badge, Button, SpinnerFrame, Switch, type BadgeTone } from './ui';

const STATE_VIEW: Record<AgentHookCliStatus['state'], { label: string; tone: BadgeTone }> = {
  'not-installed': { label: '未启用', tone: 'neutral' },
  installed: { label: '已启用', tone: 'success' },
  outdated: { label: '需要更新', tone: 'warning' },
  conflict: { label: '存在冲突', tone: 'warning' },
  error: { label: '读取失败', tone: 'danger' },
};

export function AgentHooksPanel({ onOpenSection }: { onOpenSection?: (section: SettingsSection) => void }) {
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

  if (!api) {
    return <SettingsPage title="状态上报"><p className="settings-empty">当前环境暂不支持状态上报。</p></SettingsPage>;
  }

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
    <SettingsPage
      title="状态上报"
      description="让终端标签实时显示“运行中 / 等待确认 / 已完成”。"
      actions={(
        <Button variant="outline" size="sm" disabled={refreshing || busy !== null} onClick={() => void refresh()}>
          <SpinnerFrame spinning={refreshing}><RotateCw size={13} aria-hidden="true" /></SpinnerFrame>
          重新检测
        </Button>
      )}
    >
      {error && <div className="settings-notice" data-tone="danger" role="alert">{error}</div>}
      <SettingsGroup
        settingId="hooks-list"
        footer={(
          <>
            开启后会在该 CLI 的用户配置里加入一个转发 hook，只在本应用的终端里上报。新开的会话生效，运行中的会话需要重启 CLI。上报需要 Node.js，自动使用
            {onOpenSection
              ? <button type="button" className="settings-inline-link" onClick={() => onOpenSection('environment')}>运行环境</button>
              : '「运行环境」'}
            里选定的程序；改过它的路径后，请重新安装 hook。
          </>
        )}
      >
        <ul className="settings-list">
          {statuses.map((s) => {
            const view = STATE_VIEW[s.state];
            const enabled = s.state === 'installed' || s.state === 'outdated';
            const blocked = s.state === 'conflict' || s.state === 'error';
            return (
              <li key={s.cliId} className="settings-row" data-hook-cli={s.cliId} data-state={s.state}>
                <BackendAvatar iconId={s.cliId} size={28} className="settings-row-icon" />
                <div className="settings-row-text">
                  <div className="settings-row-title">
                    {s.label}
                    {(blocked || s.state === 'outdated') && <Badge tone={view.tone}>{view.label}</Badge>}
                  </div>
                  <p className="settings-row-path" title={s.configPath}>{s.configPath}</p>
                  {s.detail && <p className={s.state === 'error' ? 'settings-row-error' : 'settings-row-desc'}>{s.detail}</p>}
                </div>
                <div className="settings-row-control">
                  {enabled && (
                    <Button
                      variant={s.state === 'outdated' ? 'outline' : 'ghost'}
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => void run(s.cliId, 'install')}
                    >
                      {busy === s.cliId ? '处理中…' : s.state === 'outdated' ? '更新' : '重新安装'}
                    </Button>
                  )}
                  <Switch
                    checked={enabled}
                    disabled={busy !== null || blocked}
                    aria-label={`${s.label} 状态上报：${view.label}`}
                    onCheckedChange={(checked) => void run(s.cliId, checked ? 'install' : 'uninstall')}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </SettingsGroup>
    </SettingsPage>
  );
}

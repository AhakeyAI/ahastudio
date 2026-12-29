import { RotateCw } from 'lucide-react';
import { localToolsStore } from '../lib/local-tools-store';
import type { EnvironmentItem } from '../types';
import { useLocalTools } from './LocalToolsPage';
import { SettingsGroup, SettingsPage } from './settings/SettingsLayout';
import { Badge, Button, SpinnerFrame, type BadgeTone } from './ui';

const STATE: Record<EnvironmentItem['state'], { label: string; tone: BadgeTone }> = {
  ok: { label: '可用', tone: 'success' },
  missing: { label: '未找到', tone: 'danger' },
  problem: { label: '需要处理', tone: 'warning' },
};

function EnvironmentRow({ item, busy }: { item: EnvironmentItem; busy: boolean }) {
  const state = STATE[item.state];
  const version = item.version ?? (item.versionPhase === 'checking' ? '正在检测版本…' : null);
  return (
    <li className="settings-row" data-env-id={item.id} data-state={item.state}>
      <div className="settings-row-text">
        <div className="settings-row-title">
          {item.label}
          <Badge tone={state.tone}>{state.label}</Badge>
          {item.source === 'chosen' && <Badge>你选择的</Badge>}
        </div>
        {version && <p className="settings-row-desc">{version}</p>}
        {item.path && <p className="settings-row-path" title={item.path}>{item.path}</p>}
        {item.problem && <p className="settings-row-error">{item.problem}</p>}
        {item.state !== 'ok' && item.affects && <p className="settings-row-desc">影响：{item.affects}</p>}
        {item.state !== 'ok' && item.fix && <p className="settings-row-desc">处理：{item.fix}</p>}
      </div>
      <div className="settings-row-control">
        {item.guideUrl && item.state !== 'ok' && (item.id === 'git' || item.id === 'node') && (
          <Button size="sm" onClick={() => void localToolsStore.openGuide(item.id, 'install')}>官方下载页</Button>
        )}
        {item.choosable && item.source === 'chosen' && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void localToolsStore.reset(item.id)}>恢复自动查找</Button>
        )}
        {item.choosable && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void localToolsStore.choose(item.id)}>选择程序</Button>
        )}
        {item.id === 'shell' && item.state === 'ok' && (
          <Button variant="outline" size="sm" onClick={() => void localToolsStore.openTerminal('shell', 'open')}>打开终端</Button>
        )}
      </div>
    </li>
  );
}

export function EnvironmentSettingsPanel() {
  const state = useLocalTools();
  return (
    <SettingsPage
      title="运行环境"
      description="缺少某一项只影响依赖它的功能，其他功能照常可用。"
      actions={(
        <Button variant="outline" size="sm" disabled={state.refreshing} onClick={() => void localToolsStore.refreshEnvironment()}>
          <SpinnerFrame spinning={state.refreshing}><RotateCw size={13} aria-hidden="true" /></SpinnerFrame>
          重新检测
        </Button>
      )}
    >
      {state.error && (
        <div className="settings-notice" data-tone="danger" role="alert">
          <span>{state.error}</span>
          <button type="button" className="settings-inline-link" onClick={() => localToolsStore.clearError()}>知道了</button>
        </div>
      )}
      {!state.environment && <p className="settings-empty" role="status">正在检查运行环境…</p>}
      {state.environment && (
        <SettingsGroup settingId="environment-list">
          <ul className="settings-list">
            {state.environment.map((item) => <EnvironmentRow key={item.id} item={item} busy={Boolean(state.busy[item.id])} />)}
          </ul>
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}

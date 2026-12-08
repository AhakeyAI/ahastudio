import { RotateCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  LocalCliInventoryEntry,
  OrchestrationSettings,
  OrchestrationSettingsPatch,
} from '../types';
import { isPermissionAgentId } from '../lib/agent-permissions';
import { AgentHooksPanel } from './AgentHooksPanel';
import { AgentPermissionRow, AgentPermissionsSettingsSection, useAgentPermissionsSettings } from './AgentPermissionsSettingsSection';
import { SwarmSettingsPanel } from './SwarmSettingsPanel';
import { CodexRuntimePanel } from './CodexRuntimePanel';
import { SpinnerFrame } from './ui';

/**
 * CLI detection plus the collaboration-platform switches. The v1 orchestration review /
 * publication / verification settings are retired with the runtime (W4b / ADR D7): the host
 * never verifies, merges, or publishes, so there is nothing left to configure for it.
 */
export function CliAgentSettingsPanel() {
  const orchApi = window.vibeMeet.orchestrationSettings;
  const [clis, setClis] = useState<LocalCliInventoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);

  const [orchSettings, setOrchSettings] = useState<OrchestrationSettings>({});
  const [orchSaving, setOrchSaving] = useState(false);
  const [orchError, setOrchError] = useState<string | null>(null);
  const permissions = useAgentPermissionsSettings();

  const loadOrchestrationSettings = useCallback(async () => {
    if (!orchApi) return;
    try {
      const next = await orchApi.get();
      if (next) {
        setOrchSettings(next);
        setOrchError(null);
      }
    } catch (cause) {
      setOrchError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [orchApi]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.vibeMeet.cliInventory.list();
      if (result.ok) setClis(result.clis);
      else setError(result.error);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
    await loadOrchestrationSettings();
    setRefreshToken((n) => n + 1);
  }, [loadOrchestrationSettings]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!orchApi?.onChanged) return;
    return orchApi.onChanged(() => {
      void loadOrchestrationSettings();
    });
  }, [orchApi, loadOrchestrationSettings]);

  const persistOrchestrationPatch = useCallback(
    async (patch: OrchestrationSettingsPatch): Promise<boolean> => {
      if (!orchApi) return false;
      setOrchSaving(true);
      setOrchError(null);
      try {
        const res = await orchApi.set(patch);
        if (!res.ok) {
          setOrchError(res.error);
          return false;
        }
        setOrchSettings(res.settings);
        return true;
      } catch (cause) {
        setOrchError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        setOrchSaving(false);
      }
    },
    [orchApi],
  );

  return (
    <div className="settings-panel">
      <div className="settings-panel-heading settings-heading-with-action">
        <div>
          <h2>CLI 与 Agent</h2>
          <p>查看本机 CLI 检测结果，配置 Workstream / Swarm 协作与状态上报集成。</p>
        </div>
        <button
          type="button"
          className="settings-button"
          disabled={loading}
          onClick={() => void refresh()}
        >
          <SpinnerFrame spinning={loading}><RotateCw size={14} aria-hidden /></SpinnerFrame>
          重新检测
        </button>
      </div>

      {orchError && (
        <div className="settings-error" role="alert">
          {orchError}
        </div>
      )}
      <AgentPermissionsSettingsSection model={permissions} />
      {orchApi && (
        <SwarmSettingsPanel settings={orchSettings} saving={orchSaving} onSave={persistOrchestrationPatch} />
      )}

      <section className="settings-card">
        <div className="settings-card-title">
          <h3>本机 CLI</h3>
          <p>各 CLI 继续使用自己的模型和认证配置；Swarm 与 Workstream 在启动成员时逐个指定模型。每个 CLI 可以单独设置权限和终端启动参数。</p>
        </div>
        {error && (
          <div className="settings-error" role="alert">
            {error}
          </div>
        )}
        {!error && clis.length === 0 && loading && <p className="settings-muted">正在检测…</p>}
        <div className="settings-cli-list">
          {clis.map((cli) => (
            <div className="settings-cli-row" key={cli.id}>
              <div className="settings-cli-row-header">
                <div className="settings-cli-info">
                  <div className="settings-cli-name">
                    <strong>{cli.label}</strong>
                    <span className={cli.installed ? 'settings-status is-ok' : 'settings-status'}>
                      {cli.installed ? '已检测' : '未检测'}
                    </span>
                  </div>
                  <div className="settings-path" title={cli.binaryPath ?? cli.command}>
                    {cli.binaryPath ?? `命令：${cli.command}`}
                  </div>
                </div>
              </div>
              {isPermissionAgentId(cli.id) && <AgentPermissionRow agent={cli.id} model={permissions} />}
            </div>
          ))}
        </div>
      </section>

      <section className="settings-card settings-hooks-card">
        <AgentHooksPanel />
      </section>

      <section className="settings-card">
        <CodexRuntimePanel refreshToken={refreshToken} />
      </section>
    </div>
  );
}

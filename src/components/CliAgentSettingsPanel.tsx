import { RotateCw } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type {
  LocalCliInventoryEntry,
  LocalToolSummary,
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
function toolStatus(tool: LocalToolSummary): { text: string; ok: boolean } {
  if (tool.problem === 'chosen-missing') return { text: '所选程序不存在', ok: false };
  if (tool.problem === 'not-found') return { text: '未找到', ok: false };
  if (tool.problem) return { text: '无法启动', ok: false };
  return { text: '可用', ok: true };
}

function LocalToolRow({
  tool,
  busy,
  onChoose,
  onReset,
  children,
}: {
  tool: LocalToolSummary;
  busy: boolean;
  onChoose: () => void;
  onReset: () => void;
  children?: ReactNode;
}) {
  const status = toolStatus(tool);
  const shownPath = tool.path ?? tool.chosenPath;
  return (
    <div className="settings-cli-row" data-tool-id={tool.id}>
      <div className="settings-cli-row-header">
        <div className="settings-cli-info">
          <div className="settings-cli-name">
            <strong>{tool.label}</strong>
            <span className={status.ok ? 'settings-status is-ok' : 'settings-status'}>{status.text}</span>
            {(tool.source === 'chosen' || tool.path) && (
              <span className="settings-tool-source">{tool.source === 'chosen' ? '你选择的' : '自动找到'}</span>
            )}
          </div>
          <div className="settings-path" title={shownPath ?? tool.command}>
            {shownPath ?? `命令：${tool.command}`}
          </div>
          {tool.problemText && <div className="settings-tool-problem">{tool.problemText}</div>}
        </div>
        <div className="settings-cli-controls">
          <button type="button" className="settings-button" disabled={busy} onClick={onChoose}>
            选择程序
          </button>
          {tool.source === 'chosen' && (
            <button type="button" className="settings-button" disabled={busy} onClick={onReset}>
              恢复自动查找
            </button>
          )}
        </div>
      </div>
      {children}
    </div>
  );
}

export function CliAgentSettingsPanel() {
  const orchApi = window.vibeMeet.orchestrationSettings;
  const toolsApi = window.vibeMeet.localTools;
  const [tools, setTools] = useState<LocalToolSummary[] | null>(null);
  const [busyTool, setBusyTool] = useState<string | null>(null);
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
      if (toolsApi) {
        const result = await toolsApi.refresh();
        if (result.ok) setTools(result.tools);
        else setError(result.error);
      } else {
        const result = await window.vibeMeet.cliInventory.list();
        if (result.ok) setClis(result.clis);
        else setError(result.error);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
    await loadOrchestrationSettings();
    setRefreshToken((n) => n + 1);
  }, [loadOrchestrationSettings, toolsApi]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!toolsApi) return;
    return toolsApi.onChanged((next) => setTools(next));
  }, [toolsApi]);

  const changeTool = useCallback(
    async (id: string, action: 'choose' | 'reset') => {
      if (!toolsApi) return;
      setBusyTool(id);
      setError(null);
      try {
        const result = action === 'choose' ? await toolsApi.choose(id) : await toolsApi.reset(id);
        if (result.ok) setTools(result.tools);
        else setError(result.error);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusyTool(null);
      }
    },
    [toolsApi],
  );
  const cliTools = tools?.filter((tool) => tool.kind === 'cli') ?? [];
  const runtimeTools = tools?.filter((tool) => tool.kind === 'runtime') ?? [];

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
        {!error && (tools ? tools.length === 0 : clis.length === 0) && loading && <p className="settings-muted">正在检测…</p>}
        {tools && (
          <div className="settings-cli-list">
            {cliTools.map((tool) => (
              <LocalToolRow
                key={tool.id}
                tool={tool}
                busy={busyTool !== null}
                onChoose={() => void changeTool(tool.id, 'choose')}
                onReset={() => void changeTool(tool.id, 'reset')}
              >
                {isPermissionAgentId(tool.id) && <AgentPermissionRow agent={tool.id} model={permissions} />}
              </LocalToolRow>
            ))}
          </div>
        )}
        {!tools && (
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
        )}
      </section>

      {runtimeTools.length > 0 && (
        <section className="settings-card">
          <div className="settings-card-title">
            <h3>运行环境</h3>
            <p>协作功能和部分 CLI 需要 Node.js；Git 用于工作区和代码变更。</p>
          </div>
          <div className="settings-cli-list">
            {runtimeTools.map((tool) => (
              <LocalToolRow
                key={tool.id}
                tool={tool}
                busy={busyTool !== null}
                onChoose={() => void changeTool(tool.id, 'choose')}
                onReset={() => void changeTool(tool.id, 'reset')}
              />
            ))}
          </div>
        </section>
      )}

      <section className="settings-card settings-hooks-card">
        <AgentHooksPanel />
      </section>

      <section className="settings-card">
        <CodexRuntimePanel refreshToken={refreshToken} />
      </section>
    </div>
  );
}

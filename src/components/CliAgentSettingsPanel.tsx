import { useCallback, useEffect, useState } from 'react';
import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';
import { isPermissionAgentId } from '../lib/agent-permissions';
import { installStatus } from '../lib/cli-management-model';
import { AgentHooksPanel } from './AgentHooksPanel';
import { AgentPermissionRow, AgentPermissionsSettingsSection, useAgentPermissionsSettings } from './AgentPermissionsSettingsSection';
import { BackendAvatar } from './BackendAvatar';
import { LocalToolsPage, TonePill, useLocalTools } from './LocalToolsPage';
import { SwarmSettingsPanel } from './SwarmSettingsPanel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/Tabs';

/**
 * CLI 与 Agent: local tools (discovery, versions, sign-in, guides, defaults), permissions and
 * collaboration, and status reporting. The v1 orchestration review / publication / verification
 * settings are retired with the runtime (W4b / ADR D7): there is nothing left to configure for it.
 */
export type CliAgentTab = 'tools' | 'collaboration' | 'hooks';

/** A deep link from the quick start; `nonce` remounts the panel for each request. */
export interface CliAgentFocus {
  tab: 'tools' | 'collaboration';
  toolId?: string;
  nonce: number;
}

function PermissionsAndCollaboration() {
  const orchApi = window.vibeMeet.orchestrationSettings;
  const tools = useLocalTools();
  const permissions = useAgentPermissionsSettings();
  const [orchSettings, setOrchSettings] = useState<OrchestrationSettings>({});
  const [orchSaving, setOrchSaving] = useState(false);
  const [orchError, setOrchError] = useState<string | null>(null);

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

  useEffect(() => {
    void loadOrchestrationSettings();
  }, [loadOrchestrationSettings]);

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

  const cliTools = tools.tools.filter((tool) => tool.kind === 'cli' && isPermissionAgentId(tool.id));
  return (
    <>
      {orchError && (
        <div className="settings-error" role="alert">
          {orchError}
        </div>
      )}
      <AgentPermissionsSettingsSection model={permissions} />
      {orchApi && <SwarmSettingsPanel settings={orchSettings} saving={orchSaving} onSave={persistOrchestrationPatch} />}
      {window.vibeMeet?.agentPermissions && (
        <section className="settings-card" aria-labelledby="cli-perm-rows-title">
          <div className="settings-card-title">
            <h3 id="cli-perm-rows-title">每个 CLI 的个性化配置</h3>
            <p>可以为单个 CLI 设置不同于默认值的权限，以及在终端启动时附加的参数。</p>
          </div>
          {!tools.loaded && <p className="settings-muted">正在读取本机 CLI…</p>}
          <ul className="cli-mgr-rows">
            {cliTools.map((tool) => {
              const install = installStatus(tool);
              return (
                <li key={tool.id} className="cli-mgr-row cli-perm-row" data-tool-id={tool.id}>
                  <div className="cli-mgr-row-head">
                    <BackendAvatar iconId={tool.id} size={24} className="cli-mgr-avatar" />
                    <div className="cli-mgr-row-info">
                      <div className="cli-mgr-row-title">
                        <strong>{tool.label}</strong>
                        <TonePill tone={install.tone}>{install.label}</TonePill>
                      </div>
                      {isPermissionAgentId(tool.id) && <AgentPermissionRow agent={tool.id} model={permissions} />}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}

export function CliAgentSettingsPanel({
  initialTab = 'tools',
  focusTool,
  onOpenQuickStart,
}: {
  initialTab?: CliAgentTab;
  /** Expands and scrolls to this CLI on the tools tab. */
  focusTool?: string;
  /** Only inside the main window, where the quick start lives. */
  onOpenQuickStart?: () => void;
}) {
  const [tab, setTab] = useState<CliAgentTab>(initialTab);
  return (
    <div className="settings-panel cli-agent-panel">
      <div className="settings-panel-heading settings-heading-with-action">
        <div>
          <h2>CLI 与 Agent</h2>
          <p>管理本机的编程 CLI、权限与协作方式，以及状态上报集成。</p>
        </div>
        {onOpenQuickStart && (
          <button type="button" className="settings-button" onClick={onOpenQuickStart}>快速开始</button>
        )}
      </div>
      <Tabs value={tab} onValueChange={(value) => setTab(value as CliAgentTab)}>
        <TabsList aria-label="CLI 与 Agent" className="cli-agent-tabs">
          <TabsTrigger value="tools">本机工具</TabsTrigger>
          <TabsTrigger value="collaboration">权限与协作</TabsTrigger>
          <TabsTrigger value="hooks">状态上报</TabsTrigger>
        </TabsList>
        <TabsContent value="tools" className="cli-agent-tab-panel">
          <LocalToolsPage {...(focusTool ? { focusTool } : {})} />
        </TabsContent>
        <TabsContent value="collaboration" className="cli-agent-tab-panel">
          <PermissionsAndCollaboration />
        </TabsContent>
        <TabsContent value="hooks" className="cli-agent-tab-panel">
          <section className="settings-card settings-hooks-card">
            <AgentHooksPanel />
          </section>
        </TabsContent>
      </Tabs>
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';
import { AgentModelDefaultsPanel } from './AgentModelDefaultsPanel';
import { AgentHooksPanel } from './AgentHooksPanel';
import { LocalToolsPage } from './LocalToolsPage';
import { SwarmSettingsPanel } from './SwarmSettingsPanel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/Tabs';

/**
 * CLI 与 Agent: unified local tools page (discovery, versions, updates, permissions, launch args,
 * default env, sign-in, guides, defaults), collaboration scheduling, and status reporting hooks.
 */
export type CliAgentTab = 'tools' | 'collaboration' | 'hooks';

/** A deep link from the quick start; `nonce` remounts the panel for each request. */
export interface CliAgentFocus {
  tab: 'tools' | 'collaboration';
  toolId?: string;
  nonce: number;
}

function CollaborationSettings({ manage }: { manage: (id?: string) => void }) {
  const orchApi = window.vibeMeet.orchestrationSettings;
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

  return (
    <>
      {orchError && (
        <div className="settings-error" role="alert">
          {orchError}
        </div>
      )}
      {orchApi ? (
        <>
          <AgentModelDefaultsPanel manage={manage} settings={orchSettings} onSave={persistOrchestrationPatch} />
          <SwarmSettingsPanel settings={orchSettings} saving={orchSaving} onSave={persistOrchestrationPatch} />
        </>
      ) : (
        <section className="settings-card">
          <p className="settings-muted">当前环境暂不支持修改协作与调度设置。</p>
        </section>
      )}
      <p className="cli-mgr-note">
        所有 Agent 默认权限以及单个 CLI 的权限覆写、启动参数和默认环境变量，请在「本机工具」标签页中设置。
      </p>
    </>
  );
}

export function CliAgentSettingsPanel({
  initialTab = 'tools',
  focusTool,
  onOpenQuickStart,
  quickStartLabel = '快速开始',
}: {
  initialTab?: CliAgentTab;
  /** Expands and scrolls to this CLI on the tools tab. */
  focusTool?: string;
  /** Only inside the main window, where the quick start lives. */
  onOpenQuickStart?: () => void;
  quickStartLabel?: string;
}) {
  const [focus, setFocus] = useState(focusTool);
  const [tab, setTab] = useState<CliAgentTab>(initialTab);
  return (
    <div className="settings-panel cli-agent-panel">
      <div className="settings-panel-heading settings-heading-with-action">
        <div>
          <h2>CLI 与 Agent</h2>
          <p>管理本机编程 CLI、启动配置与更新检测、协作调度，以及状态上报集成。</p>
        </div>
        {onOpenQuickStart && (
          <button type="button" className="settings-button" onClick={onOpenQuickStart}>{quickStartLabel}</button>
        )}
      </div>
      <Tabs value={tab} onValueChange={(value) => setTab(value as CliAgentTab)}>
        <TabsList aria-label="CLI 与 Agent" className="cli-agent-tabs">
          <TabsTrigger value="tools">本机工具</TabsTrigger>
          <TabsTrigger value="collaboration">协作与调度</TabsTrigger>
          <TabsTrigger value="hooks">状态上报</TabsTrigger>
        </TabsList>
        <TabsContent value="tools" className="cli-agent-tab-panel">
          <LocalToolsPage focusTool={focus} />
        </TabsContent>
        <TabsContent value="collaboration" className="cli-agent-tab-panel">
          <CollaborationSettings manage={id => { setFocus(id); setTab('tools'); }} />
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

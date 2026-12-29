import { useOrchestrationSettings } from '../hooks/useOrchestrationSettings';
import { SettingsGroup, SettingsPage, SettingsSwitchRow } from './settings/SettingsLayout';

export function MemorySettingsPanel() {
  const { available, settings, error, save } = useOrchestrationSettings();
  return (
    <SettingsPage title="记忆与组件" description="Agent 能记住什么，以及能在对话里展示什么。">
      {error && <div className="settings-notice" data-tone="danger" role="alert">{error}</div>}
      {!available && <p className="settings-empty">当前环境暂不支持修改这些设置。</p>}
      {settings && (
        <>
          <SettingsGroup
            title="记忆"
            footer="你写的规则、偏好、决策和无日期行，模型与定期整理都不能改。关闭后，已保存的记忆保留不动。"
          >
            <SettingsSwitchRow
              settingId="auto-memory"
              title="自动记忆"
              description="会话开始时加载项目的 MEMORY.md（前 200 行）和跨项目偏好。模型可以直接增删记忆，每次修改都记入右侧「记忆 › 历史」，可以撤回。默认开启。"
              checked={settings.autoMemoryEnabled !== false}
              onCheckedChange={(checked) => void save({ autoMemoryEnabled: checked })}
            />
          </SettingsGroup>
          <SettingsGroup
            title="交互组件"
            footer="组件在隔离的框里运行，碰不到你的文件和账号，默认不联网，发消息前由你确认。已打开的对话要重新加载工具后才生效；关闭后，已有组件仍可查看。"
          >
            <SettingsSwitchRow
              settingId="html-widgets"
              title="允许在对话中显示交互组件"
              description="图表、对比、表单和可点击的界面原型。默认开启。"
              checked={settings.htmlWidgetsEnabled !== false}
              onCheckedChange={(checked) => void save({ htmlWidgetsEnabled: checked })}
            />
          </SettingsGroup>
        </>
      )}
    </SettingsPage>
  );
}

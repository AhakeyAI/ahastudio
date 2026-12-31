import type { SettingsSection } from '../types';

export type SettingsGroupId = 'general' | 'agents' | 'app';

export interface SettingsSectionInfo {
  id: SettingsSection;
  group: SettingsGroupId;
  label: string;
  /** Other words a person may type for this page. */
  keywords: readonly string[];
}

export const SETTINGS_GROUPS: ReadonlyArray<{ id: SettingsGroupId; label: string }> = [
  { id: 'general', label: '通用' },
  { id: 'agents', label: 'Agent' },
  { id: 'app', label: '应用' },
];

export const SETTINGS_SECTIONS: readonly SettingsSectionInfo[] = [
  { id: 'appearance', group: 'general', label: '外观', keywords: ['appearance', 'theme', '主题', '颜色'] },
  { id: 'terminal', group: 'general', label: '终端', keywords: ['terminal', 'shell'] },
  { id: 'voice-input', group: 'general', label: '语音输入', keywords: ['voice', 'asr', '麦克风'] },
  { id: 'cli-agents', group: 'agents', label: '本机 CLI', keywords: ['cli', 'codex', 'claude', 'grok', 'opencode', 'antigravity', 'pi', '登录', '本机工具'] },
  { id: 'agent-defaults', group: 'agents', label: '模型与权限', keywords: ['model', 'permission', '默认'] },
  { id: 'collaboration', group: 'agents', label: '协作与调度', keywords: ['swarm', 'workstream', '组队', '并发'] },
  { id: 'memory', group: 'agents', label: '记忆与组件', keywords: ['memory', 'widget', '自动记忆', '交互组件'] },
  { id: 'environment', group: 'agents', label: '运行环境', keywords: ['node', 'git', 'environment', '依赖'] },
  { id: 'hooks', group: 'agents', label: '状态上报', keywords: ['hooks', '状态'] },
  { id: 'forge', group: 'app', label: '代码托管', keywords: ['github', 'pr', 'pull request', 'forge', 'git'] },
  { id: 'updates', group: 'app', label: '应用更新', keywords: ['update', '版本', '升级'] },
  { id: 'about', group: 'app', label: '关于与诊断', keywords: ['about', '版本', '日志', '诊断'] },
];

export interface SettingsSearchEntry {
  /** Matches the row's `data-setting-id`; absent for a whole page. */
  settingId?: string;
  section: SettingsSection;
  title: string;
  keywords: readonly string[];
}

const ROWS: readonly SettingsSearchEntry[] = [
  { settingId: 'theme', section: 'appearance', title: '主题', keywords: ['深色', '浅色', '跟随系统', 'dark', 'light', '夜间'] },
  { settingId: 'visual-style', section: 'appearance', title: '配色预设', keywords: ['视觉风格', 'catppuccin', 'orca', '石墨', 'preset'] },
  { settingId: 'custom-colors', section: 'appearance', title: '自定义颜色', keywords: ['种子色', '强调色', '背景', '气泡', 'color'] },
  { settingId: 'layout-mode', section: 'appearance', title: '布局模式', keywords: ['掌机', '桌面', '触屏', 'handheld'] },
  { settingId: 'terminal-font-size', section: 'terminal', title: '终端字号', keywords: ['字体', '大小', 'font'] },
  { settingId: 'voice-asr', section: 'voice-input', title: '语音识别', keywords: ['讯飞', 'asr', 'appid', 'api key', '密钥'] },
  { settingId: 'voice-polish', section: 'voice-input', title: '语音整理', keywords: ['润色', '书面语', 'api key', 'base url', '模型'] },
  { settingId: 'voice-lock', section: 'voice-input', title: '声纹锁', keywords: ['录入声纹', '只听我', 'voice lock'] },
  { settingId: 'cli-list', section: 'cli-agents', title: 'CLI 列表与登录', keywords: ['检测', '安装', '检查更新', '账号', '启动参数', '环境变量', '默认 agent'] },
  { settingId: 'agent-models', section: 'agent-defaults', title: 'Agent 模型', keywords: ['协调者', 'task agent', '思考等级', '备用', '任务类型', 'model', 'skill', 'sop', '技能'] },
  { settingId: 'default-permission', section: 'agent-defaults', title: '默认权限', keywords: ['审批', '询问', '完全访问', '代审', 'permission'] },
  { settingId: 'swarm-auto-team', section: 'collaboration', title: '普通对话自动组队', keywords: ['swarm', 'teamwork'] },
  { settingId: 'workstream-auto-team', section: 'collaboration', title: 'Workstream 自动组队', keywords: ['swarm', 'orchestrator'] },
  { settingId: 'swarm-auto-cleanup', section: 'collaboration', title: '自动清理工作树', keywords: ['worktree', '清理'] },
  { settingId: 'max-running-agents', section: 'collaboration', title: '同时运行的子 Agent', keywords: ['并发', '上限', '排队'] },
  { settingId: 'max-running-agents-per-cli', section: 'collaboration', title: '每个 CLI 同时运行', keywords: ['并发', '限额', '额度'] },
  { settingId: 'agent-stall-warning', section: 'collaboration', title: '卡住提醒', keywords: ['超时', '分钟', '无输出'] },
  { settingId: 'auto-memory', section: 'memory', title: '自动记忆', keywords: ['memory.md', '偏好', 'memory'] },
  { settingId: 'html-widgets', section: 'memory', title: '交互组件', keywords: ['图表', '表单', 'widget', 'html'] },
  { settingId: 'widget-canvas', section: 'memory', title: '成果画布', keywords: ['canvas', '固定', '标注', '导出', 'widget'] },
  { settingId: 'agent-browser', section: 'memory', title: 'Agent 本地网页验证', keywords: ['浏览器', 'browser', '网页', 'localhost', '截图'] },
  { settingId: 'environment-list', section: 'environment', title: '运行环境检测', keywords: ['node.js', 'git', 'shell', 'mcp'] },
  { settingId: 'hooks-list', section: 'hooks', title: '各 CLI 的状态上报', keywords: ['hook', '运行中', '等待确认'] },
  { settingId: 'forge-account', section: 'forge', title: 'GitHub 登录', keywords: ['gh', '账号', '连接'] },
  { settingId: 'forge-token', section: 'forge', title: 'GitHub Token', keywords: ['pat', '密钥', '访问令牌'] },
  { settingId: 'check-update', section: 'updates', title: '检查更新', keywords: ['新版本', '下载'] },
  { settingId: 'update-channel', section: 'updates', title: '更新渠道', keywords: ['稳定版', '测试版', 'beta'] },
  { settingId: 'auto-check', section: 'updates', title: '自动检查更新', keywords: ['后台'] },
  { settingId: 'auto-download', section: 'updates', title: '自动下载更新', keywords: ['后台'] },
  { settingId: 'app-version', section: 'about', title: '版本信息', keywords: ['electron', '系统', '复制'] },
  { settingId: 'diagnostics-bundle', section: 'about', title: '导出诊断包', keywords: ['日志', '反馈', '问题'] },
  { settingId: 'logs-dir', section: 'about', title: '打开日志目录', keywords: ['日志', 'log'] },
];

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  ...SETTINGS_SECTIONS.map((section) => ({ section: section.id, title: section.label, keywords: section.keywords })),
  ...ROWS,
];

export function settingsSectionLabel(id: SettingsSection): string {
  return SETTINGS_SECTIONS.find((section) => section.id === id)?.label ?? '';
}

export function isSettingsSection(value: unknown): value is SettingsSection {
  return SETTINGS_SECTIONS.some((section) => section.id === value);
}

/** Every word must match; a title match ranks above a keyword or page-name match. */
export function searchSettings(query: string): SettingsSearchEntry[] {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [];
  const scored: Array<{ entry: SettingsSearchEntry; score: number; index: number }> = [];
  SETTINGS_SEARCH_ENTRIES.forEach((entry, index) => {
    const title = entry.title.toLowerCase();
    const rest = [...entry.keywords, settingsSectionLabel(entry.section)].join('\n').toLowerCase();
    let score = 0;
    for (const word of words) {
      if (title.startsWith(word)) score += 3;
      else if (title.includes(word)) score += 2;
      else if (rest.includes(word)) score += 1;
      else return;
    }
    scored.push({ entry, score, index });
  });
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map(({ entry }) => entry);
}

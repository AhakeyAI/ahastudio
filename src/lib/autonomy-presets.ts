// The one autonomy choice of a new Workstream. A preset only fills in settings that already exist (tool
// permission, network, Git delivery); each of them can still be changed on its own afterwards.

import type { GitDeliveryCeiling, GitDeliveryTargetConfig } from '../types';
import type { AgentPermissionChoice } from './agent-permissions';

export const AUTONOMY_PRESET_IDS = ['supervised', 'standard', 'autonomous'] as const;
export type AutonomyPresetId = (typeof AUTONOMY_PRESET_IDS)[number];
export const DEFAULT_AUTONOMY_PRESET: AutonomyPresetId = 'standard';

export interface AutonomyPreset {
  id: AutonomyPresetId;
  label: string;
  description: string;
  permissionMode: AgentPermissionChoice;
  network: boolean;
  level: 1 | 2 | 3;
}

export const AUTONOMY_PRESETS: Readonly<Record<AutonomyPresetId, AutonomyPreset>> = {
  supervised: {
    id: 'supervised', label: '谨慎', permissionMode: 'accept-edits', network: false, level: 1,
    description: '改文件自动通过，运行命令前先问你。子 Agent 不提交，改动留给你审阅。',
  },
  standard: {
    id: 'standard', label: '标准', permissionMode: 'auto', network: true, level: 2,
    description: '在独立工作树里自由改文件、运行命令、联网和本地提交。推送前先问你，合入目标分支由你决定。',
  },
  autonomous: {
    id: 'autonomous', label: '高自治', permissionMode: 'auto', network: true, level: 3,
    description: '在标准之上，把开发分支推送到你指定的远程时也不再询问。合入目标分支仍由你决定。',
  },
};

export interface AutonomySetup {
  permissionMode: AgentPermissionChoice;
  network: boolean;
  gitDelivery: { config: Partial<GitDeliveryTargetConfig>; goal: GitDeliveryCeiling };
}

/** `remotes`: where the autonomous preset may push; without any it cannot push at all. */
export function autonomySetup(id: AutonomyPresetId, remotes: readonly string[] = []): AutonomySetup {
  const { permissionMode, network } = AUTONOMY_PRESETS[id];
  const delivery = (level: GitDeliveryCeiling, extra: Partial<GitDeliveryTargetConfig> = {}) => ({ config: { ceiling: level, ...extra }, goal: level });
  switch (id) {
    case 'supervised': return { permissionMode, network, gitDelivery: delivery('keep-changes') };
    // The person sees the remote and the branch in every request, so `origin` needs no setup first.
    case 'standard': return { permissionMode, network, gitDelivery: delivery('push-branch', { allowedRemotes: ['origin'], pushApproval: 'always' }) };
    case 'autonomous': return { permissionMode, network, gitDelivery: delivery('push-branch', { allowedRemotes: [...remotes], pushApproval: 'never' }) };
  }
}

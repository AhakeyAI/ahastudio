import { normalizeVerificationSettings, type VerificationRepoConfig } from './verification-config.js';
import {
  isDefaultPermissionPolicy,
  normalizePermissionPolicy,
  type PermissionPolicySettings,
} from './permission-policy.js';
import { normalizeReviewPolicySetting, type ReviewPolicySetting } from './review-policy.js';

export const ORCHESTRATION_CONFIRM_MODES = ['chat-and-guard', 'always-ui', 'auto'] as const;
export type OrchestrationConfirmMode = (typeof ORCHESTRATION_CONFIRM_MODES)[number];

export const ORCHESTRATION_PEER_MESSAGING_MODES = ['controlled-p2p', 'hub-only'] as const;
export type OrchestrationPeerMessagingMode = (typeof ORCHESTRATION_PEER_MESSAGING_MODES)[number];

export const ORCHESTRATION_TASK_KINDS = [
  'architecture',
  'implementation',
  'debug',
  'tests',
  'review',
  'research',
  'docs',
] as const;
export type OrchestrationTaskKind = (typeof ORCHESTRATION_TASK_KINDS)[number];

export interface OrchestrationAgentProfile {
  enabled?: boolean;
  specialty?: string;
  defaultModel?: string;
  defaultEffort?: string;
}

export interface OrchestrationSettings {
  /** `auto` resolves per repository from its host verification settings (review-policy.ts). */
  reviewPolicy: ReviewPolicySetting;
  /**
   * Marks a pinned `strict`: a plain saved `strict` predates `auto` and reads as `auto`. Older
   * builds ignore this field and read `auto` as `strict`.
   */
  reviewPolicyPinned?: true;
  /**
   * Opt-in: the Coordinator may finalize a Run into its local target branch without a person's
   * confirmation once every machine gate passed. Never pushes. Edited only in the settings UI.
   */
  autoPublish?: boolean;
  /** Swarm: plain main conversations decide on their own when to start a team (default on; stored only when off). */
  swarmAutoTeam?: false;
  /** Swarm: end members and remove their worktrees after publishing (default on; stored only when off). */
  swarmAutoCleanup?: false;
  /** Workstreams platform (W2a); `false` rolls the desktop back to plain S2 conversations. Default on; stored only when off. */
  workstreamsEnabled?: false;
  confirmBeforeDispatch: OrchestrationConfirmMode;
  defaultWorktree: boolean;
  peerMessagingMode: OrchestrationPeerMessagingMode;
  codexAppServerPilot?: boolean;
  agentProfiles: Record<string, OrchestrationAgentProfile>;
  /** Host verification per repository root (`verificationRepoKey`), edited only in the settings UI. */
  verification?: Record<string, VerificationRepoConfig>;
  /** Worker permission whitelist and unattended mode (red line 13), edited only in the settings UI. */
  permissionPolicy?: PermissionPolicySettings;
}

export const DEFAULT_ORCHESTRATION_SETTINGS: OrchestrationSettings = {
  reviewPolicy: 'auto',
  confirmBeforeDispatch: 'chat-and-guard',
  defaultWorktree: true,
  peerMessagingMode: 'controlled-p2p',
  agentProfiles: {},
};

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function normalizeOrchestrationSettings(
  raw?: Partial<OrchestrationSettings> | null,
): OrchestrationSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      reviewPolicy: DEFAULT_ORCHESTRATION_SETTINGS.reviewPolicy,
      confirmBeforeDispatch: DEFAULT_ORCHESTRATION_SETTINGS.confirmBeforeDispatch,
      defaultWorktree: DEFAULT_ORCHESTRATION_SETTINGS.defaultWorktree,
      peerMessagingMode: DEFAULT_ORCHESTRATION_SETTINGS.peerMessagingMode,
      agentProfiles: {},
    };
  }

  const confirmBeforeDispatch: OrchestrationConfirmMode =
    raw.confirmBeforeDispatch === 'chat-and-guard' ||
    raw.confirmBeforeDispatch === 'always-ui' ||
    raw.confirmBeforeDispatch === 'auto'
      ? raw.confirmBeforeDispatch
      : DEFAULT_ORCHESTRATION_SETTINGS.confirmBeforeDispatch;

  const defaultWorktree =
    typeof raw.defaultWorktree === 'boolean'
      ? raw.defaultWorktree
      : DEFAULT_ORCHESTRATION_SETTINGS.defaultWorktree;

  const peerMessagingMode: OrchestrationPeerMessagingMode =
    raw.peerMessagingMode === 'controlled-p2p' || raw.peerMessagingMode === 'hub-only'
      ? raw.peerMessagingMode
      : DEFAULT_ORCHESTRATION_SETTINGS.peerMessagingMode;

  const agentProfiles: Record<string, OrchestrationAgentProfile> = {};
  if (raw.agentProfiles && typeof raw.agentProfiles === 'object' && !Array.isArray(raw.agentProfiles)) {
    for (const [rawKey, rawProfile] of Object.entries(raw.agentProfiles)) {
      const cliId = rawKey.trim();
      if (!cliId || FORBIDDEN_RECORD_KEYS.has(cliId)) continue;
      if (!rawProfile || typeof rawProfile !== 'object' || Array.isArray(rawProfile)) continue;
      const cleaned: OrchestrationAgentProfile = {};
      if (typeof rawProfile.enabled === 'boolean') cleaned.enabled = rawProfile.enabled;
      if (typeof rawProfile.specialty === 'string') {
        const sanitizedSpecialty = rawProfile.specialty.replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
        if (sanitizedSpecialty) cleaned.specialty = sanitizedSpecialty;
      }
      if (typeof rawProfile.defaultModel === 'string') {
        const trimmedModel = rawProfile.defaultModel.trim();
        if (
          trimmedModel &&
          trimmedModel.length <= 128 &&
          !trimmedModel.startsWith('-') &&
          !/[\s\r\n\0]/.test(trimmedModel)
        ) {
          cleaned.defaultModel = trimmedModel;
        }
      }
      if (typeof rawProfile.defaultEffort === 'string') {
        const trimmedEffort = rawProfile.defaultEffort.trim();
        if (trimmedEffort && trimmedEffort.length <= 32 && !/[\s\r\n\0]/.test(trimmedEffort)) {
          cleaned.defaultEffort = trimmedEffort;
        }
      }
      if (Object.keys(cleaned).length > 0) {
        agentProfiles[cliId] = cleaned;
      }
    }
  }

  return {
    ...reviewPolicyFields(normalizeReviewPolicySetting(raw.reviewPolicy, raw.reviewPolicyPinned)),
    ...(raw.autoPublish === true ? { autoPublish: true } : {}),
    ...(raw.swarmAutoTeam === false ? { swarmAutoTeam: false as const } : {}),
    ...(raw.swarmAutoCleanup === false ? { swarmAutoCleanup: false as const } : {}),
    ...(raw.workstreamsEnabled === false ? { workstreamsEnabled: false as const } : {}),
    confirmBeforeDispatch,
    defaultWorktree,
    peerMessagingMode,
    ...(typeof raw.codexAppServerPilot === 'boolean' ? { codexAppServerPilot: raw.codexAppServerPilot } : {}),
    agentProfiles,
    ...(raw.verification && Object.keys(normalizeVerificationSettings(raw.verification)).length > 0
      ? { verification: normalizeVerificationSettings(raw.verification) } : {}),
    ...permissionPolicyField(raw.permissionPolicy),
  };
}

export function reviewPolicyFields(policy: ReviewPolicySetting): Pick<OrchestrationSettings, 'reviewPolicy' | 'reviewPolicyPinned'> {
  return policy === 'strict' ? { reviewPolicy: 'strict', reviewPolicyPinned: true } : { reviewPolicy: policy };
}

function permissionPolicyField(raw: unknown): { permissionPolicy?: PermissionPolicySettings } {
  if (raw === undefined) return {};
  const policy = normalizePermissionPolicy(raw);
  return isDefaultPermissionPolicy(policy) ? {} : { permissionPolicy: policy };
}

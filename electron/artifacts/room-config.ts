import { z } from 'zod';
import { AGENT_DRIVER_IDS, driverCapabilities } from '../agent-drivers/driver-capabilities.js';
import { modelIdProblem } from '../agent-runtime/model-settings.js';

import type { RoomProvider } from './room-model-state.js';
const allowed = ['codex', 'claude', 'pi', 'opencode'] as const;
export const roomDrivers = AGENT_DRIVER_IDS.filter(
  (id): id is RoomProvider => allowed.some((x) => x === id) && driverCapabilities(id).supportsReadOnly,
);
export const roomModelConfig = z
  .discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('global') }),
    z.strictObject({
      mode: z.literal('custom'),
      cliId: z.enum(allowed),
      model: z.string().min(1).max(128).nullable().optional(),
      effort: z
        .string()
        .regex(/^[a-z][a-z0-9_-]{0,31}$/)
        .nullable()
        .optional(),
    }),
  ])
  .superRefine((v, ctx) => {
    if (v.mode === 'global') return;
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (!roomDrivers.includes(v.cliId)) fail('该驱动不能保证只读');
    if (v.model) {
      const problem = modelIdProblem(v.model);
      if (problem) fail(problem);
      if (v.cliId === 'pi' && !/^[^/]+\/.+/.test(v.model)) fail('Pi 模型 ID 需写作 provider/model');
    }
    if (v.effort && !driverCapabilities(v.cliId).efforts) fail('当前驱动不支持思考档位');
  });
export type RoomModelConfig = z.infer<typeof roomModelConfig>;

export const roomPermissionTier = z.enum(['ask', 'auto', 'full-access']);
export type RoomPermissionTier = z.infer<typeof roomPermissionTier>;
export const roomMemberConfig = z.strictObject({
  modelConfig: roomModelConfig.optional(),
  permission: roomPermissionTier.optional(),
});
export type RoomMemberConfig = z.infer<typeof roomMemberConfig>;
export const roomMemberConfigs = z.record(z.string().regex(/^(main|dev|design|guest-[1-3])$/), roomMemberConfig);
export const memberUpdate = roomMemberConfig.extend({ member: z.string().min(1).max(20) })
  .refine(v => (v.member === 'main' || !v.permission) && !!(v.permission || v.modelConfig));

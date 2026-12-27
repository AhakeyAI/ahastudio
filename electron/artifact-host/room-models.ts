import { z } from 'zod';
import { AGENT_DRIVER_IDS, driverCapabilities } from '../agent-drivers/driver-capabilities.js';
import { modelIdProblem, effortProblem, type AgentModelRequest } from '../agent-runtime/model-settings.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';

import type { RoomProvider, RoomModel } from '../artifacts/room-model-state.js';
export type { RoomModel } from '../artifacts/room-model-state.js';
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
export type RoomEnvironment = {
  installed: readonly string[];
  coordinator?: AgentModelRequest | null;
  preferred?: string | null;
  models?: (id: RoomProvider) => CodexModelOption[];
};
export function resolveRoomModel(
  config: RoomModelConfig | undefined,
  demo: boolean,
  env: RoomEnvironment,
): RoomModel {
  const custom = !demo && config?.mode === 'custom' ? roomModelConfig.parse(config) : undefined;
  const chosen = custom?.mode === 'custom' ? custom : undefined;
  const available = (id: string) => env.installed.includes(id);
  // Match globalSetting() in the settings card. A previous coordinator's model
  // belongs to that CLI only, even when the current default is unavailable.
  const desired = env.preferred || env.coordinator?.cliId;
  const global = env.coordinator?.cliId === desired ? env.coordinator : undefined;
  // OpenCode can be an explicit room default, never an implicit writable fallback.
  // Workstream coordinator eligibility remains independent of the room resolver.
  // A broken read-only selection must not silently become a writable session.
  const preferred = desired === 'opencode'
    ? 'opencode'
    : [desired, 'codex', 'claude', 'pi'].find((id): id is RoomProvider =>
        roomDrivers.some((driver) => driver === id && available(driver)),
      );
  const requested = roomDrivers.find((driver) => driver === desired);
  const provider = demo ? 'codex' : (chosen?.cliId ?? preferred ?? requested ?? 'codex');
  const caps = driverCapabilities(provider);
  const configured = chosen ?? (!demo && global?.cliId === provider ? global : undefined);
  const model = configured?.model ?? null;
  const effort = caps.efforts ? (configured?.effort ?? null) : null;
  roomModelConfig.parse({ mode: 'custom', cliId: provider, model, effort });
  const error = !available(provider)
    ? demo
      ? '演示房需安装 Codex 才能启用离线只读沙箱'
      : '所选 CLI 未安装或已停用，请在设置中管理 CLI 与模型'
    : effortProblem(provider, model, effort, env.models?.(provider) ?? []);
  return {
    mode: chosen ? ('custom' as const) : ('global' as const),
    provider,
    model,
    effort,
    error,
    images: caps.images,
    efforts: caps.efforts,
    supportsSteer: caps.supportsSteer,
    network: caps.network,
    readOnly: demo || provider === 'opencode',
    drivers: roomDrivers.map((id) => ({
      id,
      installed: available(id),
      efforts: driverCapabilities(id).efforts,
    })),
  };
}

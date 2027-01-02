import { driverCapabilities } from '../agent-drivers/driver-capabilities.js';
import { effortProblem, type AgentModelRequest } from '../agent-runtime/model-settings.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import type { RoomProvider, RoomModel } from '../artifacts/room-model-state.js';
import { roomDrivers, roomModelConfig, type RoomModelConfig } from '../artifacts/room-config.js';
export { roomDrivers, roomModelConfig, type RoomModelConfig };
export type { RoomModel } from '../artifacts/room-model-state.js';
export type RoomEnvironment = {
  installed: readonly string[];
  disabled?: readonly string[];
  unavailableChoices?: readonly string[];
  checking?: readonly string[];
  programId?: (id: RoomProvider) => string | undefined;
  contextId?: (id: RoomProvider) => string | undefined;
  dispatchIssue?: (id: RoomProvider, model: string | null, effort: string | null) => string | undefined;
  codexAuthProblem?: string;
  historyOwner?: (id: RoomProvider, contextId?: string) => string | undefined;
  coordinator?: AgentModelRequest | null;
  preferred?: string | null;
  // A launcher choice persisted by the user, as distinct from a discovery hint.
  preferredExplicit?: boolean;
  models?: (id: RoomProvider) => CodexModelOption[];
};
// Record only the global choice that selected a provider. Installation checks and
// launcher switches are availability changes, not new user preferences.
export type RoomGlobalEngine = { preference: string; provider: RoomProvider };
export function roomPreference(env: RoomEnvironment) {
  const preferred = env.preferred || null;
  const choice = !preferred || env.coordinator?.cliId === preferred ? env.coordinator : null;
  return JSON.stringify([preferred, choice?.cliId, choice?.model, choice?.effort, !!env.preferredExplicit]);
}
export function resolveRoomModel(
  config: RoomModelConfig | undefined,
  demo: boolean,
  env: RoomEnvironment,
  existing?: RoomGlobalEngine,
): RoomModel & { programId?: string; contextId?: string } {
  const custom = !demo && config?.mode === 'custom' ? roomModelConfig.parse(config) : undefined;
  const chosen = custom?.mode === 'custom' ? custom : undefined;
  const available = (id: string) => env.installed.includes(id) && !env.disabled?.includes(id);
  // Match globalSetting() in the settings card. A previous coordinator's model
  // belongs to that CLI only, even when the current default is unavailable.
  const desired = env.preferred || env.coordinator?.cliId;
  const global = env.coordinator?.cliId === desired ? env.coordinator : undefined;
  // OpenCode is the final fallback and always read-only.
  // Workstream coordinator eligibility remains independent of the room resolver.
  // Selecting the engine default deliberately stores null model and effort.
  // Only unconfirmed recommendations can be replaced after discovery.
  const explicit = !!global?.cliId || !!(env.preferred && env.preferredExplicit);
  const pinned = roomDrivers.find(id => id === desired && (explicit || id === 'opencode' ||
    env.disabled?.includes(id) || env.unavailableChoices?.includes(id)));
  // A pending higher-priority probe is not a miss. Open the room immediately,
  // but do not dispatch or remember a lower-priority result until it settles.
  const preferred = [desired, 'codex', 'claude', 'pi', 'opencode'].find((id): id is RoomProvider =>
    roomDrivers.some((driver) => driver === id && (available(driver) || env.checking?.includes(driver))),
  );
  const requested = roomDrivers.find((driver) => driver === desired);
  const retained = existing?.preference === roomPreference(env) ? existing.provider : undefined;
  const provider = demo ? 'codex' : (chosen?.cliId ?? pinned ?? retained ?? preferred ?? requested ?? 'codex');
  // A workbench-only global choice must never turn into a room dispatch
  // through the first installed engine. Keep the preference recoverable.
  const blocked = !demo && !chosen && (desired === 'antigravity' || desired === 'grok') ? desired : undefined;
  const caps = driverCapabilities(provider);
  const configured = chosen ?? (!demo && global?.cliId === provider ? global : undefined);
  const model = configured?.model ?? null;
  // A previously stored workbench preference can carry a level or ID the
  // room driver cannot represent. Preserve it and require an explicit change.
  const effort = configured?.effort ?? null;
  const compatible = roomModelConfig.safeParse({ mode: 'custom', cliId: provider, model, effort });
  const checking = !available(provider) && !!env.checking?.includes(provider);
  const error = checking ? '正在检测所选引擎，请稍后发送或选择已就绪的引擎。' : !available(provider)
    ? demo
      ? '演示房需安装 Codex 才能启用离线只读沙箱'
      : '所选 CLI 未安装或已停用，请在设置中管理 CLI 与模型'
    : !compatible.success ? '已存模型或思考档位不适用于当前引擎，请在选择器中核对或改选引擎默认。'
    : effortProblem(provider, model, effort, env.models?.(provider) ?? []);
  const programId = env.programId?.(provider);
  const contextId = env.contextId?.(provider);
  return {
    ...(programId ? { programId } : {}),
    ...(contextId ? { contextId } : {}),
    mode: chosen ? ('custom' as const) : ('global' as const),
    provider,
    model,
    effort,
    error: blocked ? (blocked === 'antigravity' ? 'Antigravity' : 'Grok') + ' 仅工作台可用，讨论室尚不能验证工具限制，请明确选择其他引擎。' : error,
    ...(blocked ? { blockedSource: blocked } : {}),
    ...(checking ? { checking } : {}),
    images: caps.images,
    efforts: caps.efforts,
    supportsSteer: caps.supportsSteer,
    network: !blocked && !checking && caps.network,
    readOnly: !!blocked || demo || provider === 'opencode',
    drivers: roomDrivers.map((id) => ({
      id,
      installed: available(id),
      ...(id === 'pi' && env.models?.(id).length ? { connected: true } : {}),
      efforts: driverCapabilities(id).efforts,
    })),
  };
}

import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import type { OrchestrationPersistedState } from './orchestration-types.js';

/** Retain the original snapshot separately from the rolling crash-recovery backup. */
export function backUpLegacyDispatchLocations(
  filePath: string,
  raw: string,
  dispatches: OrchestrationPersistedState['dispatches'] | undefined,
): boolean {
  if (!Array.isArray(dispatches) || !dispatches.some((dispatch) =>
    typeof dispatch?.id === 'string' && dispatch.executionLocation == null
  )) {
    return false;
  }
  const backup = `${filePath}.pre-dispatch-location.bak`;
  writeFileDurableSync(durableWriteTempPath(backup), backup, raw, 0o600);
  return true;
}

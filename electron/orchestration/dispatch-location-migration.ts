import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import { remoteDispatchHandle } from './dispatch-location-types.js';
import type { OrchestrationDispatchRecord } from './orchestration-types.js';

export function migrateDispatchLocation(dispatch: OrchestrationDispatchRecord): OrchestrationDispatchRecord {
  if (typeof dispatch?.id !== 'string') return dispatch;
  if (dispatch.executionLocation == null) return { ...dispatch, executionLocation: 'local' };
  if (dispatch.executionLocation !== 'remote') return dispatch;

  const { targetDeviceId, requestId } = dispatch;
  const assigneeHandle = targetDeviceId && requestId
    ? remoteDispatchHandle(targetDeviceId, requestId)
    : dispatch.assigneeHandle;
  if ((dispatch.remoteState as string | undefined) === 'pending_sync') {
    // The older snapshot did not retain the last confirmed state.
    const migrated = { ...dispatch, assigneeHandle, remoteSyncStale: true };
    delete migrated.remoteState;
    return migrated;
  }
  return assigneeHandle === dispatch.assigneeHandle ? dispatch : { ...dispatch, assigneeHandle };
}

/** Retain the original snapshot separately from the rolling crash-recovery backup. */
export function backUpOrchestrationMigration(
  filePath: string, raw: string, migration: 'dispatch-location' | 'remote-proposal',
): void {
  const backup = `${filePath}.pre-${migration}.bak`;
  writeFileDurableSync(durableWriteTempPath(backup), backup, raw, 0o600);
}

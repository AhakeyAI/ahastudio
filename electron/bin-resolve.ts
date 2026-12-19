// Compatibility facade: every lookup goes through the shared local-tools service so all callers agree.
import { localTools } from './local-tools/service.js';

/** PATH for child processes: the inherited PATH plus standard install folders. */
export function augmentedPath(): string {
  return localTools.augmentedPath();
}

/** Where a command is found (a program the person chose wins for catalog tools), or null. */
export function resolveBinaryFromPath(binaryName: string): string | null {
  return localTools.resolveCommand(binaryName);
}

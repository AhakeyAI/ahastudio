import { join } from 'node:path';

/**
 * Every path the app owns under `<userData>`. Business data lives only in `profiles/default`;
 * per-run files (discovery endpoints, PTY daemon, Chromium session data, launch shims) live in
 * `runtime/`. Nothing else under `<userData>` is read, written, migrated or deleted, so files
 * left there by retired builds stay exactly as they are.
 */
export function appPaths(userData: string) {
  const profiles = join(userData, 'profiles');
  const profile = join(profiles, 'default');
  const runtime = join(userData, 'runtime');
  return {
    userData,
    profiles,
    profile,
    memory: join(profile, 'memory'),
    snapshots: join(profile, 'snapshots'),
    attachments: join(profile, 'attachments'),
    backups: join(profile, 'backups'),
    bootstrap: join(profile, 'bootstrap'),
    runtime,
    artifactCache: join(runtime, 'artifact-cache'),
    sessionData: join(runtime, 'session-data'),
    gpuMarker: join(runtime, '.gpu-init-marker'),
    paneKey: join(runtime, 'orchestration-pane.key'),
    hookEndpoint: join(runtime, 'agent-hook-endpoint.json'),
    terminalDaemon: join(runtime, 'terminal-daemon'),
    agentRuntime: join(runtime, 'agent-runtime'),
    /** Programs the person chose in Settings (CLI, Node.js, Git); a per-machine choice, not Profile data. */
    localTools: join(runtime, 'local-tools.json'),
    /** Short-lived scripts that open the clean sign-in / install terminal window. */
    terminalScripts: join(runtime, 'terminal-scripts'),
    /** Per-machine record of the latest in-flight / completed app update attempt for startup failure recovery. */
    updateState: join(runtime, 'app-update-state.json'),
    /** Rolling, redacted per-process logs (`main.log`, `terminal-daemon.log`, `renderer-errors.log`). */
    logs: join(runtime, 'logs'),
    /** Crashpad minidumps; local only, never uploaded. */
    crashDumps: join(runtime, 'crash-dumps'),
    /** JSONL trail of fatal errors, gone processes, hangs and quit timeouts. */
    breadcrumbs: join(runtime, 'logs', 'crash-breadcrumbs.jsonl'),
    /** Abnormal GPU process exits and the person's software-rendering choice. */
    gpuHealth: join(runtime, 'gpu-health.json'),
  };
}

export type AppPaths = ReturnType<typeof appPaths>;

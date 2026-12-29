/** Every local program AhaStudio looks for: the coding-agent CLIs plus the runtimes they need. */

export const LOCAL_CLI_IDS = ['codex', 'claude', 'opencode', 'qoder', 'kimi', 'qwen', 'pi', 'antigravity', 'grok', 'gemini'] as const;
export type LocalCliId = typeof LOCAL_CLI_IDS[number];
export const RUNTIME_TOOL_IDS = ['node', 'git'] as const;
export type RuntimeToolId = typeof RUNTIME_TOOL_IDS[number];
export const LOCAL_TOOL_IDS = [...LOCAL_CLI_IDS, ...RUNTIME_TOOL_IDS] as const;
export type LocalToolId = typeof LOCAL_TOOL_IDS[number];

export interface NpmNativeTarget {
  /** Platform optional dependency package name (e.g. `@openai/codex-win32-x64`). */
  packageName: string;
  /** Target triple directory under `vendor/` (e.g. `x86_64-pc-windows-msvc`). */
  triple: string;
  /** Candidate binary paths relative to `vendor/<triple>/`, newest layout first. */
  binaryPaths: readonly string[];
  /** Optional legacy helper directory under `vendor/<triple>/` (prepended to PATH when present). */
  legacyPathDir?: string;
}

export interface NpmNativeBinarySpec {
  /** Main npm package name (e.g. `@openai/codex`). */
  packageName: string;
  /** Relative JS launcher entry inside `packageName` (e.g. `bin/codex.js`). */
  entrySubpath: string;
  /** Map of `${platform}:${arch}` to platform subpackage and vendor binary layout. */
  targets: Readonly<Partial<Record<string, NpmNativeTarget>>>;
  /** Environment variables the JS wrapper normally sets for the native binary. */
  env?: Readonly<Record<string, string>>;
  /** Env var set to the resolved main package root directory (e.g. `CODEX_MANAGED_PACKAGE_ROOT`). */
  packageRootEnv?: string;
}

export const CODEX_NPM_NATIVE: NpmNativeBinarySpec = {
  packageName: '@openai/codex',
  entrySubpath: 'bin/codex.js',
  targets: {
    'win32:x64': {
      packageName: '@openai/codex-win32-x64',
      triple: 'x86_64-pc-windows-msvc',
      binaryPaths: ['bin/codex.exe', 'codex/codex.exe'],
      legacyPathDir: 'path',
    },
    'win32:arm64': {
      packageName: '@openai/codex-win32-arm64',
      triple: 'aarch64-pc-windows-msvc',
      binaryPaths: ['bin/codex.exe', 'codex/codex.exe'],
      legacyPathDir: 'path',
    },
    'darwin:x64': {
      packageName: '@openai/codex-darwin-x64',
      triple: 'x86_64-apple-darwin',
      binaryPaths: ['bin/codex', 'codex/codex'],
      legacyPathDir: 'path',
    },
    'darwin:arm64': {
      packageName: '@openai/codex-darwin-arm64',
      triple: 'aarch64-apple-darwin',
      binaryPaths: ['bin/codex', 'codex/codex'],
      legacyPathDir: 'path',
    },
    'linux:x64': {
      packageName: '@openai/codex-linux-x64',
      triple: 'x86_64-unknown-linux-musl',
      binaryPaths: ['bin/codex', 'codex/codex'],
      legacyPathDir: 'path',
    },
    'linux:arm64': {
      packageName: '@openai/codex-linux-arm64',
      triple: 'aarch64-unknown-linux-musl',
      binaryPaths: ['bin/codex', 'codex/codex'],
      legacyPathDir: 'path',
    },
  },
  env: { CODEX_MANAGED_BY_NPM: '1' },
  packageRootEnv: 'CODEX_MANAGED_PACKAGE_ROOT',
};

export interface LocalToolSpec {
  id: LocalToolId;
  kind: 'cli' | 'runtime';
  label: string;
  /** The bare command name searched on PATH. */
  command: string;
  aliases?: readonly string[];
  /**
   * The package's JS entry under the npm prefix's node_modules, used when a `.cmd` shim cannot be
   * read (Codex has always been started this way).
   */
  npmEntry?: string;
  /** Optional direct native binary layout inside an npm package (skips the Node.js wrapper shim). */
  npmNative?: NpmNativeBinarySpec;
}

export const LOCAL_TOOLS: Readonly<Record<LocalToolId, LocalToolSpec>> = {
  codex: { id: 'codex', kind: 'cli', label: 'Codex', command: 'codex', npmEntry: '@openai/codex/bin/codex.js', npmNative: CODEX_NPM_NATIVE },
  claude: { id: 'claude', kind: 'cli', label: 'Claude Code', command: 'claude' },
  opencode: { id: 'opencode', kind: 'cli', label: 'OpenCode', command: 'opencode' },
  qoder: { id: 'qoder', kind: 'cli', label: 'Qoder CLI', command: 'qoder', aliases: ['qodercli'] },
  kimi: { id: 'kimi', kind: 'cli', label: 'Kimi', command: 'kimi' },
  qwen: { id: 'qwen', kind: 'cli', label: 'Qwen Code', command: 'qwen' },
  pi: { id: 'pi', kind: 'cli', label: 'Pi', command: 'pi' },
  antigravity: { id: 'antigravity', kind: 'cli', label: 'Antigravity', command: 'agy' },
  grok: { id: 'grok', kind: 'cli', label: 'Grok', command: 'grok' },
  gemini: { id: 'gemini', kind: 'cli', label: 'Gemini CLI', command: 'gemini' },
  node: { id: 'node', kind: 'runtime', label: 'Node.js', command: 'node' },
  git: { id: 'git', kind: 'runtime', label: 'Git', command: 'git' },
};

/** Shells the terminal can open; found on PATH but never chosen by the person. */
export const WINDOWS_SHELL_COMMANDS = ['pwsh', 'powershell', 'cmd'] as const;

export function isLocalToolId(value: unknown): value is LocalToolId {
  return typeof value === 'string' && (LOCAL_TOOL_IDS as readonly string[]).includes(value);
}

export function isLocalCliId(value: unknown): value is LocalCliId {
  return typeof value === 'string' && (LOCAL_CLI_IDS as readonly string[]).includes(value);
}

/** The catalog entry for a command name (`agy` is Antigravity), or null for a command outside the catalog. */
export function toolIdForCommand(command: string): LocalToolId | null {
  const wanted = command.trim().toLowerCase();
  for (const id of LOCAL_TOOL_IDS) if (LOCAL_TOOLS[id].command === wanted || LOCAL_TOOLS[id].aliases?.includes(wanted)) return id;
  return null;
}

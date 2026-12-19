import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AGENT_HOOK_CLI_IDS = ['claude', 'antigravity', 'codex', 'gemini', 'qwen', 'grok'] as const;
export type AgentHookCliId = typeof AGENT_HOOK_CLI_IDS[number];

export const RELAY_FILE_NAME = 'aha-agent-hook.cjs';

export type AgentHookInstallState = 'not-installed' | 'installed' | 'outdated' | 'conflict' | 'error';

export interface AgentHookCliStatus {
  cliId: AgentHookCliId;
  label: string;
  configPath: string;
  configExists: boolean;
  state: AgentHookInstallState;
  detail?: string;
}

export interface AgentHookInstallerOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Directory that receives the relay script. Defaults to ~/.ahastudio/agent-hooks. */
  relayDir?: string;
  /** Source of the relay script shipped with the app. */
  relaySourcePath?: string;
  nodeCommand?: string | (() => string);
}

const LABELS: Record<AgentHookCliId, string> = {
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  grok: 'Grok',
};

const CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS = 130;
const CODEX_PERMISSION_HOOK_TIMEOUT_SECONDS = 130;
const GEMINI_PERMISSION_HOOK_TIMEOUT_MS = 130_000;
const GEMINI_LIFECYCLE_HOOK_TIMEOUT_MS = 5_000;

const JSON_HOOK_EVENTS: Record<Exclude<AgentHookCliId, 'antigravity' | 'grok'>, readonly string[]> = {
  claude: [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'Notification',
    'PermissionRequest',
    'Stop',
    'SubagentStop',
  ],
  codex: [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PermissionRequest',
    'PostToolUse',
    'SubagentStart',
    'SubagentStop',
    'Stop',
    'Interrupt',
  ],
  gemini: ['BeforeAgent', 'AfterAgent', 'BeforeTool', 'AfterTool'],
  qwen: [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'PostToolUseFailure',
    'Notification',
    'PermissionRequest',
    'Stop',
    'StopFailure',
    'SubagentStart',
    'SubagentStop',
  ],
};

const ANTIGRAVITY_DIRECT_EVENTS = ['PreInvocation', 'PostInvocation', 'Stop'] as const;
const ANTIGRAVITY_TOOL_EVENTS = ['PreToolUse', 'PostToolUse'] as const;
const ANTIGRAVITY_ALL_EVENTS = [...ANTIGRAVITY_DIRECT_EVENTS, ...ANTIGRAVITY_TOOL_EVENTS] as const;

const GROK_TOOL_MATCHER = '.*';
const GROK_DIRECT_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'StopCancelled',
  'StopFailure',
  'SessionEnd',
  'Notification',
] as const;
const GROK_TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const;
const GROK_ALL_EVENTS = [...GROK_DIRECT_EVENTS, ...GROK_TOOL_EVENTS] as const;

const HOOK_NAME = 'ahastudio-agent-status';
/** Name hooks were installed under before the AhaStudio rename. Grok names its hook file after it, so that file is cleaned up on its own. */
const LEGACY_HOOK_NAME = 'ahastation-agent-status';

function defaultRelaySource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = join(here, 'agent-hook-relay.cjs');
  const unpacked = bundled.replace(/\.asar([\\/])/, '.asar.unpacked$1');
  const source = resolve(here, '..', '..', 'electron', 'agent', 'agent-hook-relay.cjs');
  if (existsSync(source)) {
    if (existsSync(bundled)) {
      try {
        const content = readFileSync(source, 'utf8');
        if (readFileSync(bundled, 'utf8') !== content) {
          writeAtomic(bundled, content);
        }
      } catch {
        /* non-fatal; callers still read from source */
      }
    }
    return source;
  }
  return existsSync(unpacked) ? unpacked : bundled;
}

export class AgentHookInstaller {
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly relayDir: string;
  private readonly relaySourcePath: string;
  private readonly nodeCommand: () => string;

  constructor(opts: AgentHookInstallerOptions = {}) {
    this.home = opts.homeDir ?? homedir();
    this.env = opts.env ?? process.env;
    this.relayDir = opts.relayDir ?? join(this.home, '.ahastudio', 'agent-hooks');
    this.relaySourcePath = opts.relaySourcePath ?? defaultRelaySource();
    const nodeOpt = opts.nodeCommand;
    this.nodeCommand = typeof nodeOpt === 'function' ? nodeOpt : () => nodeOpt ?? 'node';
  }

  get relayPath(): string {
    return join(this.relayDir, RELAY_FILE_NAME);
  }

  get sourcePath(): string {
    return this.relaySourcePath;
  }

  isRelayUpToDate(): boolean {
    if (!existsSync(this.relayPath)) return false;
    try {
      return readFileSync(this.relayPath, 'utf8') === readFileSync(this.relaySourcePath, 'utf8');
    } catch {
      return false;
    }
  }

  /** Forward slashes keep the path valid in bash, cmd and PowerShell alike. */
  private relayArgPath(): string {
    return this.relayPath.replace(/\\/g, '/');
  }

  private resolvedNode(): { raw: string; posix: string } {
    const raw = (this.nodeCommand() || '').trim() || 'node';
    return { raw, posix: raw.replace(/\\/g, '/') };
  }

  commandFor(cliId: AgentHookCliId, eventName?: string): string {
    const suffix = eventName ? ` ${eventName}` : '';
    const relayArg = this.relayArgPath();
    const node = this.resolvedNode();
    const unsafe = /[\s"'&|<>()^;]/;
    if (cliId === 'antigravity') {
      // Antigravity tokenizes `hooks.json` command strings on whitespace without shell quote
      // stripping, so wrapping `relayArg` in `"` passes literal quotes to `node` on Windows.
      if (!unsafe.test(relayArg) && !unsafe.test(node.posix)) {
        return `${node.posix} ${relayArg} antigravity${suffix}`;
      }
      if (process.platform === 'win32') {
        const psLiteral = `'${this.relayPath.replace(/'/g, "''")}'`;
        const psScript = `& '${node.raw.replace(/'/g, "''")}' ${psLiteral} antigravity${suffix}; exit $LASTEXITCODE # ${RELAY_FILE_NAME}`;
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
      }
      const quoteSh = (v: string) => (unsafe.test(v) ? `'${v.replace(/'/g, `'\\''`)}'` : v);
      return `${quoteSh(node.posix)} ${quoteSh(relayArg)} antigravity${suffix}`;
    }
    const nodeToken = unsafe.test(node.posix) ? `"${node.posix.replace(/"/g, '\\"')}"` : node.posix;
    return `${nodeToken} "${relayArg}" ${cliId}${suffix}`;
  }

  private grokHomeDir(): string {
    const raw = this.env.GROK_HOME?.trim();
    if (!raw) return join(this.home, '.grok');
    if (raw === '~') return this.home;
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(this.home, raw.slice(2));
    return isAbsolute(raw) ? raw : resolve(this.home, raw);
  }

  private codexHomeDir(): string {
    return this.env.CODEX_HOME || join(this.home, '.codex');
  }

  private codexLegacyConfigPath(): string {
    return join(this.codexHomeDir(), 'config.toml');
  }

  configPath(cliId: AgentHookCliId): string {
    switch (cliId) {
      case 'claude':
        return join(this.env.CLAUDE_CONFIG_DIR || join(this.home, '.claude'), 'settings.json');
      case 'antigravity':
        return join(this.home, '.gemini', 'config', 'hooks.json');
      case 'codex':
        return join(this.codexHomeDir(), 'hooks.json');
      case 'gemini':
        return join(this.env.GEMINI_CLI_HOME || join(this.home, '.gemini'), 'settings.json');
      case 'qwen':
        return join(this.home, '.qwen', 'settings.json');
      case 'grok':
        return join(this.grokHomeDir(), 'hooks', `${HOOK_NAME}.json`);
    }
  }

  /** Refresh the relay script when hooks already reference it (e.g. after an app update). */
  refreshRelayIfInstalled(): void {
    const anyInstalled =
      existsSync(this.relayPath) ||
      AGENT_HOOK_CLI_IDS.some((cliId) => {
        const state = this.status(cliId).state;
        return state === 'installed' || state === 'outdated';
      });
    if (!anyInstalled) return;
    try {
      this.writeRelay();
    } catch {
      /* stale relay keeps working; next install retries */
    }
  }

  listStatus(): AgentHookCliStatus[] {
    return AGENT_HOOK_CLI_IDS.map((id) => this.status(id));
  }

  status(cliId: AgentHookCliId): AgentHookCliStatus {
    const configPath = this.configPath(cliId);
    const base = { cliId, label: LABELS[cliId], configPath, configExists: existsSync(configPath) };
    try {
      const state =
        cliId === 'codex'
          ? this.codexState(configPath)
          : cliId === 'antigravity'
            ? this.antigravityState(configPath)
            : cliId === 'grok'
              ? this.grokState(configPath)
              : this.jsonState(cliId, configPath);
      if (state.state === 'installed') {
        if (!existsSync(this.relayPath)) {
          return { ...base, state: 'outdated', detail: '转发脚本缺失，重新安装即可修复' };
        }
        if (!this.isRelayUpToDate()) {
          return { ...base, state: 'outdated', detail: '转发脚本已更新，重新安装即可生效' };
        }
      }
      return { ...base, ...state };
    } catch (error) {
      return { ...base, state: 'error', detail: error instanceof Error ? error.message : String(error) };
    }
  }

  install(cliId: AgentHookCliId): AgentHookCliStatus {
    const configPath = this.configPath(cliId);
    this.writeRelay();
    if (cliId === 'codex') this.installCodex(configPath);
    else if (cliId === 'antigravity') this.installAntigravity(configPath);
    else if (cliId === 'grok') this.installGrok(configPath);
    else this.installJson(cliId, configPath);
    return this.status(cliId);
  }

  uninstall(cliId: AgentHookCliId): AgentHookCliStatus {
    const configPath = this.configPath(cliId);
    if (cliId === 'codex') {
      this.uninstallCodex(configPath);
    } else if (cliId === 'grok') {
      if (existsSync(configPath)) this.uninstallGrok(configPath);
      this.removeLegacyGrokHooks();
    } else if (existsSync(configPath)) {
      if (cliId === 'antigravity') this.uninstallAntigravity(configPath);
      else this.uninstallJson(configPath);
    }
    return this.status(cliId);
  }

  private writeRelay(): void {
    mkdirSync(this.relayDir, { recursive: true });
    const content = readFileSync(this.relaySourcePath, 'utf8');
    if (existsSync(this.relayPath) && readFileSync(this.relayPath, 'utf8') === content) return;
    writeAtomic(this.relayPath, content);
  }

  // ---- JSON settings (Claude / Gemini / Qwen) ----

  private isOurCommand(command: unknown): boolean {
    if (typeof command !== 'string') return false;
    if (command.includes(RELAY_FILE_NAME)) return true;
    const encMatch = /-EncodedCommand\s+([A-Za-z0-9+/=]+)\s*$/.exec(command);
    if (encMatch) {
      try {
        return Buffer.from(encMatch[1]!, 'base64').toString('utf16le').includes(RELAY_FILE_NAME);
      } catch {
        return false;
      }
    }
    return false;
  }

  private expectedJsonTimeout(
    cliId: Exclude<AgentHookCliId, 'antigravity' | 'grok'>,
    event: string,
  ): number {
    if (cliId === 'claude') {
      return event === 'PermissionRequest' ? CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS : 5;
    }
    if (cliId === 'codex') {
      if (event === 'PermissionRequest') return CODEX_PERMISSION_HOOK_TIMEOUT_SECONDS;
      if (event === 'Interrupt') return 3;
      return 5;
    }
    if (cliId === 'gemini') {
      return event === 'BeforeTool' ? GEMINI_PERMISSION_HOOK_TIMEOUT_MS : GEMINI_LIFECYCLE_HOOK_TIMEOUT_MS;
    }
    return 5;
  }

  private jsonState(
    cliId: Exclude<AgentHookCliId, 'antigravity' | 'grok'>,
    configPath: string,
  ): { state: AgentHookInstallState; detail?: string } {
    if (!existsSync(configPath)) return { state: 'not-installed' };
    const settings = readJsonSettings(configPath);
    const hooks = isRecord(settings.hooks) ? settings.hooks : {};
    const expected = this.commandFor(cliId);
    let found = 0;
    let exact = 0;
    for (const event of JSON_HOOK_EVENTS[cliId]) {
      const expectedTimeout = this.expectedJsonTimeout(cliId, event);
      const groups = hooks[event];
      const commands = collectCommands(groups).filter((c) => this.isOurCommand(c));
      if (commands.length > 0) found += 1;
      const hasExactHook =
        Array.isArray(groups) &&
        groups.some(
          (g) =>
            isRecord(g) &&
            Array.isArray(g.hooks) &&
            g.hooks.some(
              (h) =>
                isRecord(h) &&
                h.command === expected &&
                h.timeout === expectedTimeout,
            ),
        );
      if (commands.length === 1 && hasExactHook) exact += 1;
    }
    const anyOurs = Object.values(hooks).some((groups) =>
      collectCommands(groups).some((c) => this.isOurCommand(c)),
    );
    if (!anyOurs) return { state: 'not-installed' };
    if (exact === JSON_HOOK_EVENTS[cliId].length && found === exact) return { state: 'installed' };
    return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
  }

  private installJson(cliId: Exclude<AgentHookCliId, 'antigravity' | 'grok'>, configPath: string): void {
    const exists = existsSync(configPath);
    const settings = exists ? readJsonSettings(configPath) : {};
    if (settings.hooks !== undefined && !isRecord(settings.hooks)) {
      throw new Error(`${configPath} 中的 hooks 字段不是对象，已停止修改`);
    }
    const hooks: Record<string, unknown> = { ...(isRecord(settings.hooks) ? settings.hooks : {}) };
    stripOurHooks(hooks, (c) => this.isOurCommand(c));
    const command = this.commandFor(cliId);
    for (const event of JSON_HOOK_EVENTS[cliId]) {
      const timeout = this.expectedJsonTimeout(cliId, event);
      const entry: Record<string, unknown> =
        cliId === 'qwen'
          ? { type: 'command', command, name: HOOK_NAME, timeout }
          : { type: 'command', command, timeout };
      const group: Record<string, unknown> =
        cliId === 'claude' && event === 'PermissionRequest'
          ? { matcher: '*', hooks: [entry] }
          : { hooks: [entry] };
      const groups = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
      groups.push(group);
      hooks[event] = groups;
    }
    const next = { ...settings, hooks };
    if (exists) backupOnce(configPath);
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  private uninstallJson(configPath: string): void {
    const settings = readJsonSettings(configPath);
    if (!isRecord(settings.hooks)) return;
    const hooks: Record<string, unknown> = { ...settings.hooks };
    if (!stripOurHooks(hooks, (c) => this.isOurCommand(c))) return;
    const next: Record<string, unknown> = { ...settings };
    if (Object.keys(hooks).length === 0) delete next.hooks;
    else next.hooks = hooks;
    backupOnce(configPath);
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  // ---- Grok Build (~/.grok/hooks/ahastudio-agent-status.json) ----

  private legacyGrokConfigPath(): string {
    return join(this.grokHomeDir(), 'hooks', `${LEGACY_HOOK_NAME}.json`);
  }

  private legacyGrokHasOurHooks(): boolean {
    const legacyPath = this.legacyGrokConfigPath();
    if (!existsSync(legacyPath)) return false;
    try {
      const settings = readJsonSettings(legacyPath);
      const hooks = isRecord(settings.hooks) ? settings.hooks : {};
      return Object.values(hooks).some((groups) => collectCommands(groups).some((c) => this.isOurCommand(c)));
    } catch {
      return false;
    }
  }

  /** Strips our hooks from the pre-rename Grok hook file, deleting it when nothing else is left. */
  private removeLegacyGrokHooks(): void {
    if (this.legacyGrokHasOurHooks()) this.uninstallGrok(this.legacyGrokConfigPath());
  }

  private grokState(configPath: string): { state: AgentHookInstallState; detail?: string } {
    if (this.legacyGrokHasOurHooks()) {
      return { state: 'outdated', detail: '发现旧名称下的 hook 文件，重新安装即可清理' };
    }
    if (!existsSync(configPath)) return { state: 'not-installed' };
    const settings = readJsonSettings(configPath);
    const hooks = isRecord(settings.hooks) ? settings.hooks : {};
    const anyOurs = Object.values(hooks).some((groups) =>
      collectCommands(groups).some((c) => this.isOurCommand(c)),
    );
    if (!anyOurs) return { state: 'not-installed' };

    const expected = this.commandFor('grok');
    const expectedEventSet = new Set<string>(GROK_ALL_EVENTS);
    for (const [event, groups] of Object.entries(hooks)) {
      const ours = collectCommands(groups).filter((c) => this.isOurCommand(c));
      if ((!expectedEventSet.has(event) && ours.length > 0) || ours.some((c) => c !== expected)) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
    }

    const hasGroup = (groups: unknown, matcher?: string): boolean =>
      Array.isArray(groups) &&
      groups.some(
        (group) =>
          isRecord(group) &&
          (matcher === undefined ? !group.matcher : group.matcher === matcher) &&
          Array.isArray(group.hooks) &&
          group.hooks.some((hook) => isRecord(hook) && hook.command === expected),
      );

    for (const event of GROK_DIRECT_EVENTS) {
      if (!hasGroup(hooks[event])) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
    }
    for (const event of GROK_TOOL_EVENTS) {
      if (!hasGroup(hooks[event], GROK_TOOL_MATCHER)) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
    }
    return { state: 'installed' };
  }

  private installGrok(configPath: string): void {
    const exists = existsSync(configPath);
    const settings = exists ? readJsonSettings(configPath) : {};
    if (settings.hooks !== undefined && !isRecord(settings.hooks)) {
      throw new Error(`${configPath} 中的 hooks 字段不是对象，已停止修改`);
    }
    const hooks: Record<string, unknown> = { ...(isRecord(settings.hooks) ? settings.hooks : {}) };
    stripOurHooks(hooks, (c) => this.isOurCommand(c));
    const entry = { type: 'command', command: this.commandFor('grok'), timeout: 5 };
    for (const event of GROK_DIRECT_EVENTS) {
      const groups = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
      groups.push({ hooks: [{ ...entry }] });
      hooks[event] = groups;
    }
    for (const event of GROK_TOOL_EVENTS) {
      const groups = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
      groups.push({ matcher: GROK_TOOL_MATCHER, hooks: [{ ...entry }] });
      hooks[event] = groups;
    }
    const next = { ...settings, hooks };
    if (exists) backupOnce(configPath);
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
    this.removeLegacyGrokHooks();
  }

  private uninstallGrok(configPath: string): void {
    const settings = readJsonSettings(configPath);
    if (!isRecord(settings.hooks)) return;
    const hooks: Record<string, unknown> = { ...settings.hooks };
    if (!stripOurHooks(hooks, (c) => this.isOurCommand(c))) return;
    const next: Record<string, unknown> = { ...settings };
    if (Object.keys(hooks).length === 0) delete next.hooks;
    else next.hooks = hooks;
    if (Object.keys(next).length === 0) {
      rmSync(configPath, { force: true });
      return;
    }
    backupOnce(configPath);
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  // ---- Antigravity (~/.gemini/config/hooks.json bundle) ----

  private antigravityState(configPath: string): { state: AgentHookInstallState; detail?: string } {
    if (!existsSync(configPath)) return { state: 'not-installed' };
    const root = readJsonSettings(configPath);
    const bundle = root[HOOK_NAME];
    const hasLegacyOutside = Object.entries(root).some(
      ([key, value]) => key !== HOOK_NAME && recordHasOurAntigravityCommand(value, (c) => this.isOurCommand(c)),
    );
    const hasOursInBundle = recordHasOurAntigravityCommand(bundle, (c) => this.isOurCommand(c));
    if (!hasLegacyOutside && !hasOursInBundle) return { state: 'not-installed' };
    if (hasLegacyOutside || !isRecord(bundle)) {
      return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
    }

    const expectedEventSet = new Set<string>(ANTIGRAVITY_ALL_EVENTS);
    for (const [event, defs] of Object.entries(bundle)) {
      if (!expectedEventSet.has(event) && collectAntigravityCommands(defs).some((c) => this.isOurCommand(c))) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
    }

    for (const event of ANTIGRAVITY_DIRECT_EVENTS) {
      const expected = this.commandFor('antigravity', event);
      const defs = bundle[event];
      if (!Array.isArray(defs)) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
      const hasExact = defs.some((def) => isRecord(def) && def.command === expected);
      const hasStale = collectAntigravityCommands(defs).some((c) => this.isOurCommand(c) && c !== expected);
      if (!hasExact || hasStale) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
    }

    for (const event of ANTIGRAVITY_TOOL_EVENTS) {
      const expected = this.commandFor('antigravity', event);
      const defs = bundle[event];
      if (!Array.isArray(defs)) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
      const hasExact = defs.some(
        (def) =>
          isRecord(def) &&
          Array.isArray(def.hooks) &&
          def.hooks.some((hook) => isRecord(hook) && hook.command === expected),
      );
      const hasStale = collectAntigravityCommands(defs).some((c) => this.isOurCommand(c) && c !== expected);
      if (!hasExact || hasStale) {
        return { state: 'outdated', detail: '已安装的 hook 与当前版本不一致，重新安装即可更新' };
      }
    }

    return { state: 'installed' };
  }

  private installAntigravity(configPath: string): void {
    const exists = existsSync(configPath);
    const next: Record<string, unknown> = exists ? { ...readJsonSettings(configPath) } : {};
    for (const [key, value] of Object.entries(next)) {
      if (key === HOOK_NAME || !isRecord(value)) continue;
      const clone = { ...value };
      if (stripAntigravityHandlers(clone, (c) => this.isOurCommand(c))) {
        if (Object.keys(clone).length === 0) delete next[key];
        else next[key] = clone;
      }
    }
    const bundle: Record<string, unknown> = {};
    for (const event of ANTIGRAVITY_DIRECT_EVENTS) {
      bundle[event] = [{ type: 'command', command: this.commandFor('antigravity', event), timeout: 10 }];
    }
    for (const event of ANTIGRAVITY_TOOL_EVENTS) {
      bundle[event] = [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: this.commandFor('antigravity', event), timeout: 10 }],
        },
      ];
    }
    next[HOOK_NAME] = bundle;
    if (exists) backupOnce(configPath);
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  private uninstallAntigravity(configPath: string): void {
    const root = readJsonSettings(configPath);
    const next: Record<string, unknown> = { ...root };
    let changed = false;
    if (Object.hasOwn(next, HOOK_NAME)) {
      delete next[HOOK_NAME];
      changed = true;
    }
    for (const [key, value] of Object.entries(next)) {
      if (!isRecord(value)) continue;
      const clone = { ...value };
      if (stripAntigravityHandlers(clone, (c) => this.isOurCommand(c))) {
        changed = true;
        if (Object.keys(clone).length === 0) delete next[key];
        else next[key] = clone;
      }
    }
    if (!changed) return;
    backupOnce(configPath);
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  // ---- Codex (~/.codex/hooks.json, with cleanup of legacy config.toml `notify`) ----

  private hasLegacyCodexNotify(): boolean {
    const legacyPath = this.codexLegacyConfigPath();
    if (!existsSync(legacyPath)) return false;
    try {
      const { lines, notifyIndex } = parseCodexTopLevel(readFileSync(legacyPath, 'utf8'));
      return notifyIndex >= 0 && lines[notifyIndex]!.includes(RELAY_FILE_NAME);
    } catch {
      return false;
    }
  }

  private stripLegacyCodexNotify(): void {
    const legacyPath = this.codexLegacyConfigPath();
    if (!existsSync(legacyPath)) return;
    const raw = readFileSync(legacyPath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const { lines, notifyIndex } = parseCodexTopLevel(raw);
    if (notifyIndex < 0 || !lines[notifyIndex]!.includes(RELAY_FILE_NAME)) return;
    lines.splice(notifyIndex, 1);
    backupOnce(legacyPath);
    writeAtomic(legacyPath, lines.length ? `${lines.join(eol)}${eol}` : '');
  }

  private codexState(configPath: string): { state: AgentHookInstallState; detail?: string } {
    const jsonStatus = this.jsonState('codex', configPath);
    const hasLegacy = this.hasLegacyCodexNotify();
    if (jsonStatus.state === 'installed' && hasLegacy) {
      return {
        state: 'outdated',
        detail: '检测到旧版 config.toml notify，重新安装即可清理并完全迁移至 hooks.json',
      };
    }
    if (jsonStatus.state === 'not-installed' && hasLegacy) {
      return {
        state: 'outdated',
        detail: '当前使用旧版 config.toml notify，重新安装即可升级为无冲突的 hooks.json',
      };
    }
    return jsonStatus;
  }

  private installCodex(configPath: string): void {
    this.installJson('codex', configPath);
    this.stripLegacyCodexNotify();
  }

  private uninstallCodex(configPath: string): void {
    if (existsSync(configPath)) {
      const settings = readJsonSettings(configPath);
      if (isRecord(settings.hooks)) {
        const hooks: Record<string, unknown> = { ...settings.hooks };
        if (stripOurHooks(hooks, (c) => this.isOurCommand(c))) {
          const next: Record<string, unknown> = { ...settings };
          if (Object.keys(hooks).length === 0) delete next.hooks;
          else next.hooks = hooks;
          if (Object.keys(next).length === 0) {
            rmSync(configPath, { force: true });
          } else {
            backupOnce(configPath);
            writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
          }
        }
      }
    }
    this.stripLegacyCodexNotify();
  }
}

function parseCodexTopLevel(raw: string): { lines: string[]; notifyIndex: number } {
  const lines = raw.length ? raw.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let notifyIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) break;
    if (/^\s*notify\s*=/.test(lines[i])) {
      notifyIndex = i;
      break;
    }
  }
  return { lines, notifyIndex };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readJsonSettings(path: string): Record<string, unknown> {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${path} 不是标准 JSON（可能含注释），为避免破坏配置未做修改`);
  }
  if (!isRecord(parsed)) throw new Error(`${path} 顶层不是 JSON 对象，未做修改`);
  return parsed;
}

function collectCommands(groups: unknown): string[] {
  if (!Array.isArray(groups)) return [];
  const out: string[] = [];
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    for (const hook of group.hooks) {
      if (isRecord(hook) && typeof hook.command === 'string') out.push(hook.command);
    }
  }
  return out;
}

function collectAntigravityCommands(definitions: unknown): string[] {
  if (!Array.isArray(definitions)) return [];
  const out: string[] = [];
  for (const def of definitions) {
    if (!isRecord(def)) continue;
    if (typeof def.command === 'string') out.push(def.command);
    if (Array.isArray(def.hooks)) {
      for (const hook of def.hooks) {
        if (isRecord(hook) && typeof hook.command === 'string') out.push(hook.command);
      }
    }
  }
  return out;
}

function recordHasOurAntigravityCommand(value: unknown, isOurs: (command: unknown) => boolean): boolean {
  if (Array.isArray(value)) return collectAntigravityCommands(value).some(isOurs);
  if (!isRecord(value)) return false;
  return Object.values(value).some((defs) => collectAntigravityCommands(defs).some(isOurs));
}

function stripAntigravityHandlers(bundle: Record<string, unknown>, isOurs: (command: unknown) => boolean): boolean {
  let changed = false;
  for (const [event, defs] of Object.entries(bundle)) {
    if (!Array.isArray(defs)) continue;
    const nextDefs: unknown[] = [];
    for (const def of defs) {
      if (!isRecord(def)) {
        nextDefs.push(def);
        continue;
      }
      if (Array.isArray(def.hooks)) {
        const kept = def.hooks.filter((hook) => !(isRecord(hook) && isOurs(hook.command)));
        if (kept.length !== def.hooks.length) {
          changed = true;
          if (kept.length > 0) nextDefs.push({ ...def, hooks: kept });
          continue;
        }
        if (isOurs(def.command)) {
          changed = true;
          continue;
        }
        nextDefs.push(def);
      } else if (isOurs(def.command)) {
        changed = true;
      } else {
        nextDefs.push(def);
      }
    }
    if (nextDefs.length === 0) delete bundle[event];
    else bundle[event] = nextDefs;
  }
  return changed;
}

/** Removes our hook entries in place; returns true when anything changed. */
function stripOurHooks(hooks: Record<string, unknown>, isOurs: (command: unknown) => boolean): boolean {
  let changed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const nextGroups: unknown[] = [];
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const kept = group.hooks.filter((hook) => !(isRecord(hook) && isOurs(hook.command)));
      if (kept.length === group.hooks.length) {
        nextGroups.push(group);
        continue;
      }
      changed = true;
      if (kept.length > 0) nextGroups.push({ ...group, hooks: kept });
    }
    if (nextGroups.length === 0) delete hooks[event];
    else hooks[event] = nextGroups;
  }
  return changed;
}

function backupOnce(path: string): void {
  const backup = `${path}.ahastudio.bak`;
  if (!existsSync(backup)) copyFileSync(path, backup);
}

function writeAtomic(linkOrPath: string, content: string): void {
  // Write through symlinks (dotfile managers) instead of replacing the link.
  const path = existsSync(linkOrPath) ? realpathSync(linkOrPath) : linkOrPath;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

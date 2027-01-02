// Read-only control frames only. No prompt, login, resume, permission answer or tool response.
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { lstatSync } from 'node:fs';
import { hasOpenCodeDatabase } from '../local-tools/opencode-source.js';
import { parseClaudeModels } from '../agent-drivers/claude/claude-protocol.js';
import { parsePiListModelsOutput } from '../agent-drivers/pi/pi-models.js';
import type { LocalCliId } from '../local-tools/catalog.js';
import { compareSemver } from '../local-tools/cli-updates.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import { catalogEnvironment } from '../local-tools/clean-env.js';
import { catalogChild, openCodeModels, type Exchange } from './catalog-child.js';
import { CatalogProblem, catalogRestrictions, geminiRows, inCatalogDirectory, type CatalogOrigin } from './room-catalog.js';

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => x && typeof x === 'object' && !Array.isArray(x) ? x as Obj : {};
const arr = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
const str = (x: unknown) => typeof x === 'string' ? x.trim() : '';
const unsupported = (reason: string): never => { throw new CatalogProblem(reason); };
const commandName = (origin: CatalogOrigin) => origin.command ?? '';
const versionOf = (origin: CatalogOrigin) => origin.version || '未知版本';

export function catalogRestriction(id: LocalCliId, version?: string, command?: string) {
  if (!version) return catalogRestrictions[id as keyof typeof catalogRestrictions] ?? '尚未核实程序版本。';
  if (id === 'kimi' && ![0, 1].includes(compareSemver(version, '2.5.0') ?? -1))
    return 'Kimi ' + version + '，独立列模需要 2.5.0 或更高版本。';
  if (id === 'qoder' && command !== 'qoder' && command !== 'qodercli')
    return '所选命令不是 qoder 或 qodercli，不能套用 qoderclicn 的参数。';
  if (id === 'kimi') return 'Kimi ' + version + ' 的 provider list 会初始化配置并返回完整提供商字段，未核实只读模型接口，已停止。';
  if (id === 'gemini') return '独立 Gemini CLI ' + version + (compareSemver(version, '0.67.0') === -1
    ? ' 未提供 0.67.0 起的 models / --list-models，无法保证销毁临时会话。'
    : /^0\.(?:70\.0|74\.1)$/.test(version)
      ? ' 有无聊天 models 命令，但会初始化存储并可能刷新认证，JSON 的 modelId 不能区分账号目录和认证失败后的默认列表，未采信。'
      : ' 有无聊天 models 命令，但会初始化存储，配置生成的 modelId 不足以核实当前账号可用的模型，未采信。');
  if (id === 'opencode' && !/^[12]\./.test(version)) return 'OpenCode ' + version + ' 尚未验证该版本的独立协议。';
  if (id === 'dsh' && command === 'dsh' && /^0\.2\./.test(version))
    return 'dsh ' + version + ' 仅提供配置宿主，未提供独立列模。加载配置会启动插件，未执行。';
  if (id === 'zcode' && /^0\.16\./.test(version))
    return 'zcode ' + version + ' 仅提供会话内 /model，app-server 未证实可无会话列模或彻底销毁会话。';
}

function model(id: string, name = ''): CodexModelOption {
  return { id, model: id, displayName: name && name.length <= 160 && !/[\u0000-\u001f]/.test(name) ? name : id,
    description: '', isDefault: false, images: false, efforts: [], defaultEffort: null };
}

function dataRows(list: unknown): CodexModelOption[] {
  return arr(list).flatMap(item => {
    const entry = obj(item);
    if (entry.disabled || entry.available === false || entry.enabled === false) return [];
    const id = str(item) || str(entry.modelId) || str(entry.modelID) || str(entry.id) || str(entry.value) || str(entry.model);
    return id ? [model(id, str(entry.displayName) || str(entry.name))] : [];
  });
}

// A list command may emit a JSON array, a table with a named ID column or a slug per line.
// Do not treat arbitrary log messages, descriptions or a help page as models.
export function commandRows(output: string, provider: LocalCliId) {
  const text = output.trim();
  if (/^[{\[]/.test(text)) {
    try {
      const json = JSON.parse(text);
      const rows = obj(json).models ?? obj(json).data ?? json;
      return dataRows(rows);
    } catch { return []; }
  }
  if (provider === 'kimi') return [];
  const lines = text.split(/\r?\n/).map(l => l.trim());
  if (provider === 'opencode') {
    return lines.filter(line => /^[\w.-]+\/[\w./:@+-]+$/.test(line)).map(id => model(id));
  }
  const header = lines.findIndex(line => /^(?:model(?:[ _-]?id)?|id|name|模型(?:名称| ID)?)\s{2,}/i.test(line));
  const rows: CodexModelOption[] = [];
  for (const line of lines.slice(header + 1)) {
    if (!line || /^[-=─ ]+$/.test(line)) continue;
    const match = /^(?:[-*•]\s+)?([a-zA-Z0-9][\w.:/+@-]*)(?:\s{2,}(.+))?$/.exec(line);
    if (!match || /^(?:error|warning|models?|name|usage|default|id|available|none|null|undefined)$/i.test(match[1])) continue;
    if (header < 0 && /^(?:error|warning|info|debug|trace|fatal|usage|http|https)[:.]/i.test(match[1])) continue;
    if (header < 0 && !/[./_-]/.test(match[1]) && (provider !== 'qoder' || !/^[a-z0-9]+$/.test(match[1]))) continue;
    rows.push(model(match[1], match[2]));
  }
  return rows;
}

function claudeExchange(version: string): Exchange {
  let id = randomUUID();
  let listed = false;
  const frame = (subtype: string) => ({ type: 'control_request', request_id: id, request: { subtype, supportedDialogKinds: [] } });
  return {
    first: frame('initialize'),
    receive(line) {
      if (line.type === 'control_request') return unsupported('控制通道请求权限或工具，已停止查询。');
      if (line.type !== 'control_response') return;
      const response = obj(line.response);
      if (response.request_id !== id) return;
      if (response.subtype !== 'success') return unsupported('Claude Code ' + version + ' 未接受无会话列模控制请求。');
      const value = obj(response.response);
      if (arr(value.models).length || listed) return { done: value };
      listed = true;
      id = randomUUID();
      return { next: frame('list_models') };
    },
  };
}

// Only provider IDs whose key is in the actual launch environment may contribute rows.
// Never infer availability from a bundled/default catalog or copy a user's state into a probe.
const keys: Record<string, string> = {
  openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', google: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY', mistral: 'MISTRAL_API_KEY', groq: 'GROQ_API_KEY', xai: 'XAI_API_KEY',
};

function isolatedEnvironment(directory: string, source: NodeJS.ProcessEnv, id: LocalCliId) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_ALL|LC_CTYPE|TMP|TEMP|TMPDIR|PWD|CI|NO_COLOR|MISE_OFFLINE|MISE_AUTO_INSTALL|AQUA_DISABLE_LAZY_INSTALL|COREPACK_ENABLE_NETWORK|NPM_CONFIG_OFFLINE|DISABLE_AUTOUPDATER|DISABLE_TELEMETRY|HTTPS?_PROXY|NO_PROXY)$/i.test(key)) env[key] = value;
  }
  const accepted = id === 'claude' ? ['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL'] : Object.values(keys);
  for (const key of accepted) {
    if (!source[key]?.trim()) continue;
    // Dropping a custom endpoint but keeping its key would silently select another provider.
    const provider = key.replace(/_API_KEY$/, '');
    if (id !== 'claude' && (source[provider + '_BASE_URL'] || source[provider + '_API_BASE'] ||
        source[provider + '_API_URL'] || (provider === 'GEMINI' && source.GOOGLE_GEMINI_BASE_URL))) continue;
    env[key] = source[key];
  }
  return Object.assign(env, { HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
    XDG_DATA_HOME: join(directory, 'data'), XDG_CONFIG_HOME: join(directory, 'config'), XDG_CACHE_HOME: join(directory, 'cache'),
    XDG_STATE_HOME: join(directory, 'state'), XDG_RUNTIME_DIR: directory, XDG_CONFIG_DIRS: join(directory, 'config') });
}

// Inspect names and metadata only. Unreadable settings cannot prove an environment-only source.
function mayExist(path: string) {
  try { return !!lstatSync(path, { throwIfNoEntry: false }); } catch { return true; }
}

function piFileSource(source: NodeJS.ProcessEnv) {
  const home = source.HOME || source.USERPROFILE;
  if (!home) return true;
  const agent = source.PI_CODING_AGENT_DIR?.replace(/^~(?=\/|$)/, () => home) || join(home, '.pi', 'agent');
  return !isAbsolute(agent) || ['models.json', 'auth.json', 'settings.json', '.env'].some(name => mayExist(join(agent, name)));
}

function hasFileSource(source: NodeJS.ProcessEnv) {
  const home = source.HOME || source.USERPROFILE;
  if (!home || source.OPENCODE_CONFIG || source.OPENCODE_CONFIG_DIR || source.OPENCODE_CONFIG_CONTENT ||
    source.OPENCODE_AUTH_CONTENT || source.OPENCODE_SERVER_URL) return true;
  const data = source.XDG_DATA_HOME || join(home, '.local', 'share');
  const config = source.XDG_CONFIG_HOME || join(home, '.config');

  // Metadata only. A file identity or custom provider could override the inherited API key.
  return [join(data, 'opencode', 'auth.json'),
    ...['opencode.json','opencode.jsonc','config.json','config.jsonc'].map(f => join(config, 'opencode', f)),
    join(home, '.opencode', 'opencode.json'), join(home, '.opencode', 'opencode.jsonc')].some(mayExist);
}

function matchingModels(rows: CodexModelOption[], env: NodeJS.ProcessEnv, version: string) {
  const models = rows.filter(row => {
    const provider = row.model.split('/')[0];
    return Object.hasOwn(keys, provider) && !!env[keys[provider]];
  });
  if (!models.length) return unsupported(version + ' 未返回能与当前环境授权匹配的模型，未使用默认目录。');
  return { models, partial: models.length !== rows.length };
}

export async function probeCatalog(id: LocalCliId, origin: CatalogOrigin, signal: AbortSignal, path: string) {
  const version = versionOf(origin);
  const restriction = catalogRestriction(id, origin.version, origin.command);
  if (restriction) return unsupported(restriction);
  return inCatalogDirectory('', async directory => {
    signal.throwIfAborted();
    const source: NodeJS.ProcessEnv = catalogEnvironment(directory, path, origin.env);
    const env = id === 'opencode' || id === 'claude' || id === 'pi' ? isolatedEnvironment(directory, source, id) : source;
    const run = (args: string[], exchange?: Exchange) => catalogChild(origin, directory, env, args, signal, exchange);
    const read = async (args: string[]) => {
      const valid = (text: string) => id === 'antigravity' ? geminiRows(text).length > 0
        : id === 'pi' ? parsePiListModelsOutput(text).length > 0 : commandRows(text, id).length > 0;
      return (await catalogChild(origin, directory, env, args, signal, undefined, id === 'antigravity' ? 15_000 : undefined, valid)).text;
    };
    if (id === 'claude') {
      if (compareSemver(version, '2.1.81') === -1 || compareSemver(version, '2.1.81') == null)
        return unsupported('Claude Code ' + version + ' 不支持 2.1.81 起的 --bare 隔离，未加载用户配置。');
      if (!env.ANTHROPIC_API_KEY || (origin.authMethod && origin.authMethod !== 'api-key') ||
          source.ANTHROPIC_AUTH_TOKEN || source.CLAUDE_CODE_OAUTH_TOKEN ||
          Object.keys(source).some(k => /^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)/.test(k) && source[k]))
        return unsupported('Claude Code ' + version + ' 的 --bare 无法复用订阅、OAuth 或云平台登录，未确认同源 API Key。');
      env.CLAUDE_CONFIG_DIR = join(directory, 'claude');
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
      const response = await run(['--print', '--bare', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--settings',
        '{"disableAllHooks":true}', '--permission-mode', 'dontAsk'], claudeExchange(version));
      return { models: parseClaudeModels(response.reply?.models) };
    }
    if (id === 'pi') {
      // Pi runs migrations and resolves command-backed settings even for offline listing.
      if (piFileSource(source)) return unsupported('Pi ' + version + ' 原 agentDir 可能含自定义端点或文件授权，无法核实同源。请在同域活会话查看。');
      if (!Object.values(keys).some(key => !!env[key]))
        return unsupported('Pi ' + version + ' 未确认可隔离复用的环境授权，未读取原 agentDir 或执行配置命令。可在同域活会话核对模型。');
      env.PI_CODING_AGENT_DIR = join(directory, 'agent');
      env.PI_OFFLINE = '1';
      const text = await read(['--offline', '--no-mcp', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--list-models']);
      const rows = parsePiListModelsOutput(text).map(row => ({ ...row, efforts: [] }));
      if (piFileSource(source)) return unsupported('Pi 授权或配置已变化，请在同域活会话查看。');
      return matchingModels(rows, env, 'Pi ' + version);
    }
    if (id === 'opencode') {
      if (origin.storedProvider || (version.startsWith('2.') && hasOpenCodeDatabase(source)))
        return unsupported('OpenCode ' + version + ' 有文件登录、已存授权或自定义数据库，无法确认与环境密钥同源。未使用默认目录。');
      if (hasFileSource(source) || !Object.values(keys).some(key => !!env[key]))
        return unsupported('OpenCode ' + version + ' 无法在隔离目录核实文件登录或自定义提供商。未加载原配置或默认来源。');
      Object.assign(env, { OPENCODE_ENABLE_QUESTION_TOOL: 'false', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_AUTO_INSTALL: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: '{"permission":"deny","plugin":[],"mcp":{}}' });
      if (version.startsWith('2.') && !/^2\.(?:5|7)\./.test(version))
        return unsupported('OpenCode ' + version + ' 未核实该版本的私有服务启动、连接和回收方式。');
      const output = version.startsWith('1.') ? await read(['models', '--verbose'])
        : await openCodeModels(origin, directory, env, signal);
      if (hasFileSource(source) || (version.startsWith('2.') && hasOpenCodeDatabase(source))) return unsupported('OpenCode 登录或配置已变化，未采信本次目录。');
      return matchingModels(commandRows(output, id), env, 'OpenCode ' + version);
    }
    if (id === 'codex' || id === 'gemini') return unsupported('该来源不支持此查询方式。');
    // Positional words can be prompts. Never infer a command from another edition or a slash command.
    const help = (await run(['--help'])).text;
    const flag = /^\s*(?:-\w,\s+)?--list-models(?:\s|$)/m.test(help);
    const subcommand = /^\s*models\s{2,}(?:list|show|display|列出|显示)/im.test(help);
    const args = flag && id !== 'antigravity' ? ['--list-models'] : subcommand && id !== 'qoder' ? ['models'] : null;
    if (!args) return unsupported(commandName(origin) + ' ' + version + (id === 'qoder'
      ? ' 未声明 --list-models，未套用 qoderclicn 的参数。'
      : ' 未声明无会话列模命令，无法确认临时会话可完整销毁，未启动会话。'));
    const output = await read(args);
    return { models: id === 'antigravity' ? geminiRows(output) : commandRows(output, id) };
  });
}

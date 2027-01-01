import type { RoomEngineIssue, RoomModel, RoomProvider } from '../artifacts/room-model-state.js';

const names = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi', opencode: 'OpenCode' };

// Provider diagnostics can contain full commands, stack traces or credentials. Keep only
// a closed code and a trusted provider id on the way to the IPC reply and room history.
export class RoomEngineError extends Error {
  readonly issue: RoomEngineIssue;
  constructor(provider: RoomProvider, code: RoomEngineIssue['code'], demo = false) {
    const name = names[provider];
    super(code === 'engine-auth'
      ? name + ' 尚未登录或认证已失效，请重新登录后再发送。'
      : demo ? '演示房需安装 Codex 才能启用离线只读沙箱，请检查程序路径。'
      : name + ' 未安装或程序路径已失效，请安装引擎或重新选择程序路径。');
    this.issue = { code, provider };
  }
}

export function requireRoomModel(model: RoomModel, demo = false) {
  if (model.blockedSource) throw Error(model.error || '讨论室暂不支持 Antigravity');
  if (model.disabled) throw Error(names[model.provider] + ' 已停用，请重新启用或更换引擎后重发。');
  if (!model.error) return;
  if (model.checking) throw Error(model.error);
  if (model.drivers.some((driver) => driver.id === model.provider && !driver.installed))
    throw new RoomEngineError(model.provider, 'engine-missing', demo);
  throw Error(model.error);
}

// Match at engine boundaries only. In particular, command output, assistant messages,
// workspace errors, quota failures and generic HTTP 403s are not login evidence.
const missing = [
  /\bspawn(?:Sync)?\s+[^\r\n]+?\s+(?:ENOENT|ENOTDIR|EACCES|ENOEXEC)\b/i,
  /(?:command not found|not recognized as an internal or external command)[^\r\n]{0,50}\b(?:codex|claude|pi|opencode)\b/i,
  /\b(?:codex|claude(?: code)?|pi|opencode|cli|executable|binary)\b(?:\s+(?:cli|executable|binary|command))?[:\s]+(?:is )?(?:command not found|not found|not installed|missing|not executable|ENOENT)/i,
  /(?:没有找到|未找到|找不到)\s*(?:codex|claude|pi|opencode|CLI)\b|(?:CLI|引擎|程序)(?:\s*未安装|路径已?失效|已不存在或不能启动)|请先安装并登录对应 CLI/i,
];
const auth = [
  /\b(?:unauthenticated|unauthori[sz]ed|not (?:logged|signed) in|not authenticated|invalid_grant|invalid_token|invalid_api_key)\b/i,
  /(?:\b(?:http(?:\/[\d.]+)?|status(?:\s*code)?|error|response)[:=\s]+401\b|^401(?:\s|$))/i,
  /\b(?:auth(?:entication)?|login|sign[- ]?in)[ _-](?:error|required|expired|failed|failure|invalid)\b/i,
  /\b(?:please (?:run (?:[\w-]+ )?)?\/?(?:log ?in|sign in)|requires? (?:authentication|login)|re-?authenticate)\b/i,
  /\b(?:token|credentials?|api[ _-]?key)(?: (?:is|has|was))?[ _-](?:expired|invalid|revoked|missing|not found|is not set)\b/i,
  /\b(?:session (?:has )?expired|(?:log|sign) in again|token (?:refresh failed|could not be refreshed|was already used))\b/i,
  /\b(?:expired|invalid|incorrect|missing|revoked|no)[ _-](?:(?:access|refresh|auth|oauth|bearer)[ _-])?(?:token|credentials?|api[ _-]?key)\b/i,
  /(?:尚?未登录|请(?:先|重新)?登录|需要(?:先|重新)?登录|(?:登录|认证|鉴权|令牌|凭证|密钥|token)\s*(?:状态|信息|凭据)?(?:已)?(?:过期|失效|失败|无效|错误))/i,
];

export function engineFailure(provider: RoomProvider, cause: unknown, launch = false) {
  if (cause instanceof RoomEngineError) return cause;
  const info = cause && typeof cause === 'object'
    ? cause as { code?: unknown; status?: unknown; message?: unknown; syscall?: unknown } : {};
  const message = String(info.message ?? cause ?? '').slice(0, 8192);
  const missingProgram = launch && (info.code === 'ENOENT' || /^ENOENT\b/.test(message))
    && (!info.syscall || /^spawn/.test(String(info.syscall)))
    && !/,\s*(?:open|stat|read|realpath|scandir|access|lstat)\b/.test(message);
  if (missingProgram || missing.some((pattern) => pattern.test(message)))
    return new RoomEngineError(provider, 'engine-missing');
  if (info.status === 401 || auth.some((pattern) => pattern.test(message) || pattern.test(String(info.code))))
    return new RoomEngineError(provider, 'engine-auth');
  return undefined;
}

export function actionError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  if (!/[\u4e00-\u9fff]/.test(message) || /Error:|[\r\n]|\bat \S+ \(.+:\d+:\d+\)/i.test(message))
    return '操作未完成，请重试或重新打开讨论室';
  return message.slice(0, 180);
}

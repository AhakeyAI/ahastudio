// The picker may keep a preference and display discovery results without a
// verified recipient. This gate is independent of model and permission checks.
// Codex has a separate live account binding in the room pilot. No other
// current adapter can bind a service + account (or attest a local, accountless,
// non-forwarding endpoint) before restoring a thread or releasing its input.
export function roomRecipientIssue(provider: string): string | undefined {
  switch (provider) {
    case 'codex': return;
    case 'pi': return 'Pi 仅能核对供应商和模型，无法核实收件账号或免登录本地服务。请改选已核准的引擎。';
    case 'opencode': return 'OpenCode 仅能核对会话选项，无法核实收件账号或免登录本地服务。请改选已核准的引擎。';
    case 'claude': return 'Claude Code 尚无法在恢复前核实收件账号和服务。请改选已核准的引擎。';
    default: return '尚无法核实收件账号和服务。请改选已核准的引擎。';
  }
}

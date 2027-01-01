import type { RoomState } from './room-model';

export const readOnlyNotice: Record<RoomState['model']['provider'], string> = {
  codex: 'Codex · 只读回合使用操作系统沙箱，每轮断网。',
  claude: 'Claude Code · 只读回合使用 plan 模式，禁用写入、终端、MCP 与联网工具，不提供系统级断网。',
  pi: 'Pi · 只读回合仅开放读取和查找，禁用写入、终端、MCP 与联网工具，不提供系统级断网。主助手默认没有显式联网调研工具。',
  opencode: 'OpenCode · 受限只读、不保证严格离线。plan 模式拒绝工具权限请求，无工具白名单。',
};

export function RoomModelGuide({ manage }: { manage: () => void }) {
  return (
    <section className="room-model">
      <h4>模型与权限</h4>
      <p>各助理的模型与权限请在输入框底部切换</p>
      {Object.entries(readOnlyNotice).map(([id, notice]) => <p key={id}>{notice}</p>)}
      <button className="link" onClick={manage}>管理 CLI 与模型</button>
    </section>
  );
}

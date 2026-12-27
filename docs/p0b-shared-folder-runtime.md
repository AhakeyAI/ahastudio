# P0b 非 Git 工作区运行时设计、接口与验收

## 范围与基线

本批基于 `a53a6b9` 和已过审的 P0a 工作树，在 `feat/p0b-shared-folder-mutex` 上继续开发。P0a 的探测、Schema v2、快照及项目记忆文件保持原样；本批只接 Workstream、Swarm、写锁、回合快照和结果恢复。用户目录探测与创建不写 `.git`、`.aha` 或配置文件，元数据和快照仍在 Profile 中。

## 能力态与创建

`main.ts` 的 `resolveWorkspace` 调用 `inspectWorkspaceDirectory(path, { checkSelectable: true, userData })`。不可访问、受限或 Git 状态异常以带结构化原因的 `WorkstreamError` 拒绝。`workstream:create` 与 `bind-repo` 将 `kind`、`gitState` 和可空 `defaultBranch` 传入 Store。`spawnAgent` 在分配工作区前重新探测并持久化能力变化：Git ready 保持原有 worktree 隔离；普通文件夹及 unborn Git 仓的可写 task-agent 采用 `shared-folder`，只读 Agent 保持 `inherit`。独立和嵌套 Swarm 采用同一探测规则，folder 模式的 `targetBranch` 为 `null`，创建时在公告板说明串行写锁和自动快照。

显式 worktree 或 integration 请求在 folder/unborn 中拒绝；worker placement 和 companion CLI 均按目录状态返回错误，普通文件夹为 `folder_no_git_worktree`，空 Git 仓为 `git_unborn_head`，真错保留探测错误码。Workstream 和 Swarm 的托管 Git 工具在 folder/unborn 中返回 `git_capability_unavailable`。Git ready 路径继续走既有 D7.1 工具和 worktree 逻辑。

## R7 状态透传

- `workstream:create` 和 `workstream:bind-repo` 由主进程调用 `resolveWorkstreamWorkspace`。探测失败返回 `ok: false`、`code: invalid_argument` 和 `data.reason`，例如 `dubious-ownership` 或 `permission-denied`。未授权的 IPC 请求仍由主窗口校验先拒绝。
- Workstream 绑定保留 `kind/gitState/defaultBranch`。Swarm 摘要与详情带 `workspaceKind`，包括嵌套 Swarm。普通文件夹和空 Git 仓都使用 `workspaceKind: folder`。
- Workstream Agent、Swarm 成员的渲染器快照带 `workspaceMode`，等待写锁时带 `queuedFor: write-lock` 和可用时的 `writeLockHolder`，等待用户确认时可带 `parked: true`。工具 ListAgents 和 Swarm status 的 `queuedFor` 仍为可读说明。宿主在审批暂停时发布公告，已有中断接口仍然可用。
- `lastSnapshotId` 表示最近一次写回合的起点，允许为空。令牌仅由宿主核验，渲染器不会收到 `outcomeInspection`。

## 目录写锁接口

`agent-runtime/workspace-write-mutex.ts` 提供 `writeScopeKey(rootPath)`、`tryAcquire`、`holderOf`、`waitingOf`、`forceReleaseByHolder`、`runExclusive` 和 `snapshotExclusive`。锁键取 native realpath；macOS/Windows 按小写 POSIX 路径归一。`AgentAdmission` 的可选 `writeScopeKey` 只由可写 `shared-folder` 回合传入，等锁显示 `write-lock`，只读 Agent 与 Git worktree 不受目录写锁限制。等待者按优先级及入队时间唤醒；释放幂等。

回合结束后先完成 `post-turn` 快照，再释放锁。审批暂停期间保留锁；异常、强杀或超时留下的进程经 OS 退出确认后才触发最终快照及释放。宿主主动 stop 的确认路径也显式执行同一收尾，避免只监听 `onExited` 时漏放锁。快照管理器的外锁用于 restore/reclaim。已有写者或轮到排队者时立即返回 `workspace_write_locked`，防止回滚与写回合交错。

普通直接对话（包括开启自动组队但尚未绑定 Swarm 的会话）的可写回合通过 `AgentSessionManager.beginDirectFolderTurn` 进入同一把锁，并保存 `pre-turn`/`post-turn`。后台写者持锁时，直接对话的投递收到明确拒绝原因；直接对话持锁时，后台写者进入 `write-lock` 队列。直接对话异常退出的锁等待驱动进程 OS 退出确认。此路径的单元测试覆盖互斥，真实 Electron 多会话并发仍待 P0c 验收。

## 快照与 I4 结果恢复

可写 shared-folder 回合在投递前记录 `pre-turn`，把 `lastSnapshotId` 持久化至 Agent；完成或 OS 退出确认后记录 `post-turn`。无文件变化时快照管理器复用同一内容 ID；有变化时 Diff 的文件路径进入公告板与 `FileOverlapTracker`。`measureOutcome` 对 shared-folder 调用 `measureWorkingDigest`，用当前文件树摘要、`lastSnapshotId` 和时间线序号签发 `ackToken`，不调用 Git status/diff。Store 的比较包含 `snapshotId`；目录再变化时旧令牌失效。

## 验收

四组定向用例、IPC、兼容回归与构建顺序见[实施与验收记录](p0b-implementation-report.md)。普通目录的写锁归单个 Electron 主进程管理。外部应用与其他宿主进程的写入不在互斥范围内。UI 徽标、快照面板、Office 临时文件过滤和真机交互由 P0c 验收。

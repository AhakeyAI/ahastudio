# Workstream × Swarm 运行时统一方案

> **状态**：U0、U1、U3、U2、U4（存储归属合并）已落地；U5 部分完成（`feat/runtime-unify-u0`），其余为已拍板的推进顺序。基线 `main @ 03d1b33`。

## 1. 目标与不做的事

**统一**：Agent 运行时内核、唤醒通道、控制面（HTTP / MCP / token），最后视门禁结果统一数据模型。

**保留**：网状协作语义（看板 + `@mention` + ring breaker + `/teamwork` 蓝图）与星型协作语义（Task + `SendMessage` + `AskUser`）作为两种协作方式并存；对外继续使用 `/swarm`、`/teamwork` 入口，内部统一称“协作组 / mesh”。

**不变量不动**：D7、单写者与 OS 级退出栅栏、仅人本人回合确认、Schema 前向安全 / 旧文件零触碰。统一的意义是让每条不变量只剩一份实现。

## 2. 现状与动因

| 能力 | Swarm (`electron/swarm/`) | Workstream (`electron/workstream/`) |
|---|---|---|
| 子 Agent 运行时 | `SwarmService` 内部 member runtime | `WorkstreamAgentRunner` |
| 实体 | `SwarmMember` | `WorkstreamAgent`（`swarm-member` 为镜像） |
| 存储 | `swarm-state.json` | `workstreams/<id>/workstream.json` |
| 事件流 | `SwarmPost` | `WorkstreamBoardEvent`（`swarm-post` 为投影） |
| 控制面 | `swarm-http.ts` + `swarm-mcp-server.cjs` | `workstream-http.ts` + `workstream-mcp-server.cjs` |
| 协调者唤醒 | `SwarmCoordinatorBridge` | `WorkstreamWakeQueue` |
| 权限 | `swarm-autonomy.ts` | 复用，但经 `as unknown as SwarmSession` 强转（U1a 已移至 `agent-runtime/autonomy.ts` 并去掉强转） |

`WorkstreamSwarmBridge` 是双引擎并存带来的胶水层（镜像成员、投影帖子、转发唤醒）。两份实现已出现分歧：U0 之前 Swarm 的 `stopRuntime` 无上限等待 `exitConfirmed`，且驱动未提供 `exitConfirmed` 时直接释放 runtime，违背 OS 级退出栅栏。

## 3. 推进顺序

`U0 → U1 → U3 → U2 → [Go/No-Go 门禁] → U4 → U5`

U0 / U1 / U3 / U2 不改持久化格式，随时可止步；U4 是唯一不可逆的一步。

### U0 退出栅栏一致性（已完成）

- `waitForProcessExit` 与 `EXIT_CONFIRM_MS` 移入 Golden Kernel `electron/orchestration/agent-session-driver.ts`，Runner 与 Swarm 共用。
- `SwarmService.stopRuntime` 对齐 Runner 语义：有界等待；OS 未确认时保持 runtime 注册（写入栅栏关闭）并抛 `stop_unconfirmed`；OS 确认后由 `releaseExited` 释放并补投挂起的唤醒。
- `deliver` 内的重启停止（tier 变化 / ceiling 下调）未确认时只保留唤醒，不刷屏 `[launch failed]`；`dispose` 用 `allSettled`；传输断开路径不再产生未处理的 rejection。
- 测试：`tests/driver-exit-confirmation.test.mjs` 同时覆盖 Runner 与 Swarm 两侧（未确认不释放、无退出信号不算退出、本轮中断线标记结果未知且不重发）；Swarm 测试假驱动补齐 `exitConfirmed`，与真实驱动一致。

### U1 抽取 `electron/agent-runtime/`

只放**无状态执行原语**，不放 store 读写与业务规则：

- 权限 / 天花板纯函数：按 `{ ceiling, readOnly, policyCap }` 输入，去掉 `SwarmSession` / `SwarmMember` 强转；
- OS 退出栅栏与 `hasLiveWriter`；
- driver 投递队列、`steer`、休眠、timeline 落盘；
- worktree 清理、I4 结果测量。

`scripts/check-architecture.mjs` 增加 `electron/agent-runtime/` 边界：只能依赖 Golden Kernel 白名单，禁止反向引用 `electron/workstream/` 与 `electron/swarm/`。

分片推进：

- **U1a（已完成）**：`swarm-autonomy.ts` → `electron/agent-runtime/autonomy.ts`，入参改为结构化的 `CeilingSource` / `AgentCaps`，Runner 直接传 `WorkstreamAutonomyConfig` 与 agent，删除 `as unknown as SwarmSession` 强转；`check-architecture` 新增 1c' 规则与对应夹具测试。
- **U1b（已完成）**：`agent-runtime/writer-fence.ts`（`WriterFence`）：登记、有界停止、`stop_unconfirmed` 保持栅栏、传输断开等 OS 退出、`closeAll`、`hasLiveWriter`。Runner 与 SwarmService 共用；Swarm 成员也能感知无传输通知的静默退出，被栅栏挡住的唤醒只在 OS 退出后补投，不会形成崩溃重启循环。
- **U1c（已完成）**：`agent-runtime/turn-delivery.ts`（`startTurnClassified` 的 I4 分类、`resolveSteerTurn`、`deliverSteer`）与 `agent-runtime/worktree.ts`（`removeAgentWorktree`：按分支当前 tip 做 `git branch -d`）。Swarm 的 `startTurn` 抛错从“启动失败”改为“结果未知、不重发”，与 Runner 一致；kill 后已合并的成员分支会被清理。休眠、timeline 落盘与 I4 ackToken 测量仍是 Workstream 专有，留待 U4 合表后由同一 Runner 承担。

### U3 统一唤醒（已完成）

落地形态：`electron/agent-runtime/wake-queue.ts` 的 `SystemWakeQueue` 是全应用唯一的系统回合唤醒队列，`main.ts` 只建一个实例。队列键即唤醒目标：Workstream Orchestrator 用 `workstreamId`（无前缀），普通对话的 Swarm 协调者用 `swarm-coordinator:<sessionId>`，因此默认 Workstream 下多个普通对话各自的 `/swarm` 互不串台，也不会误唤醒 Orchestrator。各平台通过 `addResolver` 注册目标（标题、忙闲、挂起、投递、溢出转存、I4 未知结果处理），单飞、2 秒聚合窗、16/4 KiB 预算与无损溢出、`unknown_acceptance` 不重发全部共用一份实现。`SwarmCoordinatorBridge` 已删除，由 `SwarmCoordinatorWakes`（队列适配器）取代；嵌套 Swarm 与普通 Swarm 共用 `coordinatorWakeEvents` 生成唤醒事件。唤醒正文统一为 `[Workstream|Swarm <title> · system wake]`，前端 `parseWorkstreamWake` 两种都能解析。`WorkstreamWakeQueue` 保留为只服务 Orchestrator 的兼容子类（独立使用与测试）。

原计划：

- 下线 `SwarmCoordinatorBridge`，所有协调者唤醒进入 `WorkstreamWakeQueue`。
- **队列键从 `workstreamId` 泛化为目标协调会话（`workstreamId + sessionId`）**：默认 Workstream 下可能同时有多个普通对话各自运行 `/swarm`，按 `workstreamId` 建队会串台或误唤醒 Orchestrator。`isBusy` / `deliverWake` / `notifySessionIdle` 同步改为按会话。
- lobby 改为普通会话携带 `start_swarm` 工具。

### U2 统一控制面（已完成）

落地形态：
- `agent-runtime/control-plane.ts`（`AgentControlPlaneServer`）：全应用一个回环 HTTP 端点，Swarm（`/swarm/<tool>`）与 Workstream（`/workstream/<tool>`）作为挂载点各自提供鉴权、分发与错误映射；请求体上限、Bearer 解析、客户端中止信号与 token 脱敏只有一份。`SwarmHttpServer` / `WorkstreamHttpServer` 保留为单挂载包装（独立服务与测试）。
- `agent-runtime/token-table.ts`（`AgentTokenTable`）：全应用一张内存 token 表（256 位、SHA-256 查找、常量时间比较、从不落盘），按平面隔离：Swarm token 在 Workstream 平面 401，反之亦然；清空一个平面不影响另一个。
- `agent-runtime/agent-mcp-server.cjs`：唯一的 stdio MCP server，`AHA_AGENT_URL` / `AHA_AGENT_TOKEN` / `AHA_AGENT_PLANE` 选择平面与工具定义（`WORKSTREAM_TOOL_DEFS` / `SWARM_TOOL_DEFS`，两者对 `post_message` 等同名工具的说明不同）；旧 `AHA_SWARM_*` / `AHA_WS_*` 变量仍可用。旧的 `swarm-mcp-server.cjs` / `workstream-mcp-server.cjs` 已在 U5 删除。`check-architecture` 改为核对 `WORKSTREAM_TOOL_DEFS` 与 `WORKSTREAM_TOOL_NAMES`。
- `agent-runtime/driver-launcher.ts`（`launchAgentDriver` / `agentMcpEnv`）：两套几乎相同的 CLI 启动器合一；`main.ts` 只部署一份 MCP server 到 userData，协调者与子 Agent 都用 `AHA_AGENT_*` 环境。`AHA_WS_TOKEN` / `AHA_AGENT_TOKEN` 加入 `ahaMcpSecrets` 脱敏。

原计划：

单一 HTTP 端点、单一 MCP server、单一 token 表；角色 → 工具矩阵（orchestrator / coordinator / task-agent / member / listener / lobby），工具名保持兼容（`swarm(action=...)`、`CreateTask` 等），补齐越权 403 测试。`workstream-mcp-server.cjs` 已能按需暴露 Swarm 工具，U3 先撤掉特殊回调后 U2 复杂度更低。

### Go/No-Go 门禁

U0 + U1 + U3 已覆盖主要工程收益（栅栏一致、去强转、单内核、单唤醒）。跑稳后按实际痛点（Playbooks、多仓联动、看板 / 成员双源维护成本）决定是否进入 U4。

### U4 合并数据模型（已完成存储归属合并；记录类型合并未做）

落地形态（Workstreams 开启时）：
- 每个 Swarm 都归属一个 Workstream：嵌套 Swarm 归列出它的 Workstream；普通对话的 Swarm 归协调它的那个对话所在的 Workstream（D1），找不到时归「未分类 Workstream」。
- Swarm 的 session / 成员 / 帖子写入归属 Workstream 自己的目录 `workstreams/<id>/swarms.json`（同一套 `VersionedSnapshotRepository`，备份目录 `swarms-backups/`）。Swarm 随 Workstream 一起归档（挂起成员）、一起删除（先退役成员、移除记录、`forgetWorkstream` 停写，再删目录），并继承 Workstream 的只读规则：新版本 Workstream 的 Swarm 只读加载，记录被冻结，任何修改报 `state_read_only`，也不做重启恢复。
- 旧 `<userData>/swarm-state.json` 只读导入一次（视图式加载：不迁移、不轮转备份、不写），导入结果记在 `workstreams/swarm-legacy-import.json`，之后永不再导入，也永不改写或删除原文件。
- `workstreamsEnabled: false` 时仍用单文件 `swarm-state.json`（回滚路径不变）。
- 顺带修复：`main.ts` 自 S2 起从未调用 `swarmStore.load()`，重启后 Swarm 状态不加载，且第一次修改会用空状态覆盖 `swarm-state.json`。现在两种布局都在启动时加载；导入发生在任何写入之前。

未做（需单独决策）：把 `SwarmMember` 并入 `WorkstreamAgent`、`SwarmPost` 并入 `WorkstreamBoardEvent` 的记录类型合并。它需要在 Workstream 记录之上重写 `SwarmService` 的状态模型、迁移约 100 个 Swarm 测试，并改造渲染层的 Swarm 视图模型；在那之前 `WorkstreamSwarmBridge` 仍负责把嵌套 Swarm 投影成 Workstream 的成员行与看板事件（只读投影，权威数据在 `swarms.json`）。

原计划：

Workstream 快照升版本：`SwarmSession` → Workstream 下的协作组，`SwarmMember` 并入 `Agent`（可选 mesh 成员信息：name、channels、lastSeenSeq、pendingWakeSeqs），`SwarmPost` 并入 `BoardEvent`。旧 `swarm-state.json` 一次性只读导入、原文件不动；新版本快照只读打开。需要迁移、回滚与真实 Git E2E 全覆盖。

### U5 收尾（部分完成）

已做：删除 `swarm-mcp-server.cjs` / `workstream-mcp-server.cjs` 兼容入口，测试、验收脚本与 README 统一指向 `agent-runtime/agent-mcp-server.cjs`；构建只再复制这一个 MCP server。

暂缓（等 U4 在真实数据上验证后再决定）：
- 移除 `workstreamsEnabled: false`：它是 U4 存储迁移唯一的回滚路径（关掉后回到单文件 `swarm-state.json`，且该文件从未被 U4 改写）。
- 删除 `WorkstreamSwarmBridge` / `SwarmStore` 单文件布局 / 单挂载 HTTP 包装：依赖记录类型合并（见 U4“未做”）。
- 渲染层 swarm / workstream client 与 view-model 合并：需要配合视觉回归，不在本轮。

原计划：

删除 `WorkstreamSwarmBridge`、`swarm-store`、`swarm-http`、`swarm-mcp-server.cjs`；renderer 合并 swarm / workstream client 与 view-model；`workstreamsEnabled: false` 回滚开关在此一并移除（U0–U3 期间保留兜底）。

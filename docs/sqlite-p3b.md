# SQLite P3B：统一编排运行时

基线 `feat/sqlite-v3` / `8b0258c`。本阶段把 [P3A 的领域端口](sqlite-p3a.md) 接到桌面应用；[P2 的会话及历史](sqlite-p2.md) 与编排共用 Profile 的 `runtime.db`。没有 JSON 导入、迁移、双写、删除或设置回退路径。`swarmAutoTeam` 和 `swarmAutoCleanup` 仍是独立行为设置，不因使用 SQLite 自动提高权限。

## 启动与数据所有权

- `electron/main.ts` 注入 `profile.orchestration`。只有 SQLite Worker 内的 `runtime-orchestration.ts` 执行同步 SQL。缺少 `swarms.nested` / `retired` 的预发布库会被判为 `INCOMPATIBLE`，不会就地升级；测试应使用新的空 Profile，勿删除原库或 WAL。
- `WorkstreamStore.load()` 先运行恢复事务，再加载索引、仓库、Agent、任务、待答卡片和每个 Workstream 最近 100 条 Board。首次启动在 `ws_default` 原位创建并绑定 Orchestrator。普通会话使用指定或当前 Workstream，缺省归入默认项；仅明确的 Orchestrator 身份可挂载 Workstream MCP。
- `RuntimeSwarms` 取代活动对象代理。`SwarmStore` 只提供协议工作集，不打开文件。每个团队有一条 `swarms` 记录，成员是 `workstream_agents` 表中的 `swarm-member`，协议字段在 `mesh`；每条帖子是一个带 `swarm_seq` 的 Board 事件。协议变更按差异提交，所属 Agent 的结果核验和 Git 状态同步回成员。普通团队的 `owner` 不等于嵌套关系：只有 `nested` 团队唤醒 Orchestrator；普通团队唤醒绑定的对话。退役团队不再水合。
- `Shared Space` 正文在 `shared-space/<workstreamId>/`，文档、评论、文件操作意图在库中。写入遵循意图、文件发布、结算三步，启动执行恢复；观察到外部正文修改后在无待结算操作且版本匹配时登记新版本。正文不是 SQLite BLOB，数据库提交和文件系统操作不是同一个原子事务。

## 命令、派发与退出

`WorkstreamStore` 在主线程维护同步领域工作集。修改时复制类型化编辑，在微任务或显式 `flushDurable()` 时按顺序送交 Worker；`commitRuntime` 用同一个 `BEGIN IMMEDIATE` 执行一批，检查版本、序号及核验结果。跨 `await` 的操作不自动合并为同一事务；例如嵌套组队先做 Git 检查，再复核任务与权限，最后一起提交团队、归属、任务和 Board。进程、Git 和文件操作不在数据库事务内执行。

Workstream 通知在提交后发布。IPC、控制面和派发路径等待持久化；遇到失败，不把乐观内存状态当成成功，不重放整批，停止后续写入。内存工作集不是自动回滚的副本，失败后需重开 Profile 从已提交状态重建。会话 timeline journal 与编排使用同一个库、不同的写入批次。

- 派发前提交运行标记，再检查身份、写者和权限；重启将未结束的运行标记转为结果未知，并清除上次检查凭据。原有 `InspectAgentOutcome`、一次性 `ackToken`、快照复核和本人确认规则继续生效。Orchestrator 不能自行确认。聊天批准仍取决于本人最初提交时间，不接受系统回合冒充。
- 单写者仍由 `WriterFence` 和驱动的 `processExited` / `exitConfirmed` 决定。终端交接必须等原进程退出，打开终端到绑定 PTY 期间不能收回；已绑定的 PTY 仍存活时禁止收回。D7.1 的五个托管 Git 工具仍在副作用前持久化操作记录。
- 删除拒绝默认项、未关闭的普通会话、正在创建的协调器及未确认退出的写者。先阻止新派发，停下子 Agent 和所有所属团队，关闭 Orchestrator，排空历史并分离 timeline sink，等待 Shared Space 操作，最后删除数据库记录及正文目录。强制删除仍保留脏 worktree，不删除绑定仓库。关闭失败时可核查后重试；若数据库删除后文件系统清理失败，可能留有孤立正文目录。

## 分页与边界

`workstream:board-since` 接受互斥的 `since` / `before`，按 Workstream、序号及可选频道查询；`workstream:ask-page` 按 `(created_at, id)` 向前翻页，可过滤状态。两者都返回 `more` 和 `cursor`。实时 snapshot 最多带 50 条待答卡片，角标使用完整待答计数。`WorkstreamHistory` 独立浏览历史，切换 Workstream 重置游标。Board 和提问历史不按数量删除。启动仍加载任务与全部待答卡片，Swarm 协议只缓存最近 2,000 帖；这不是全域按需加载或容量压测。

未实现 P4 的跨请求 `mutationId`、持久化 Wake / Outbox 和整组恢复，不承诺跨崩溃恰好一次。没有改造 P2 隔离单测显式注入的旧会话文件夹具；桌面主进程只注入 SQLite history。未验证真实付费 CLI、完整桌面交互、打包安装或跨平台行为。

## 第一轮独立复核修复

基于 `3449c47` 完成 7 项修复并补齐回归测试（`tests/sqlite-p3b.test.mjs` 新增 `P3B R1-1` 至 `P3B R1-7`，均确认在 `3449c47` 上复现失败、修复后通过）：

1. **解绑仓库后的任务更新与嵌套 Swarm 加成员**：`WorkstreamTaskStore.updateTask` 仅在 `repoId` 相对原值发生变化时才校验并提交 `repoId`（Worker `updateTask` / `updateAgent` 同步只在相对旧行变化时执行 `checkBoundRepo`）；`RuntimeSwarms.agentFor` 仅在任务 `repoId` 仍处于当前已绑定仓库列表时继承，否则置 `null`。
2. **外键参数前置同步校验**：`AskUserQueue.enqueue`、`WorkstreamService.askUserQuestions`、`WorkstreamStore.insertAgent` / `insertAgentRecord` / `updateAgent` / `appendBoardEvent` / `linkSwarmSession`、`WorkstreamTaskStore.createTask` / `updateTask` 在修改内存与 `stage()` 之前同步校验 `repoId` / `taskId` / `swarmSessionId` 等外键归属（且拒绝通过 `updateAgent` 补丁受保护或未知字段），非法入参以 `WorkstreamError` 拒绝，不再流入 Worker 熔断 Profile。
3. **Profile 熔断后的只读降级与错误保真**：`WorkstreamStore` 与 `SwarmRepository` 区分写路径 `flushDurable()` 与只读排空 `settleForRead()`；`workstream:*` / `swarm:*` IPC 及 `workstream-http` / `swarm-http` 控制面不再在 `finally` 无条件 `flushDurable()`，只读入口及异常路径仅排空而不重抛历史写错，写入口保留原始错误（如 `state_read_only`）；`buildWorkstreamSnapshot` 在熔断后继续返回只读快照并透出 `persistenceHealth`（`write_failed`）；`LocalSharedSpaceProvider.getDoc` 在只读/熔断状态下遇到外部编辑文档时跳过 `observe()`，直接返回磁盘内容与已提交元信息。
4. **`archiveAgent` 与 `RuntimeSwarms` 状态同步**：强制归档运行中 Agent 时将 `error` 一并提交给 Worker 并在内存同步清空 `outcomeInspection`；归档与恢复 `swarm-member` 时同步更新 `mesh` 并回调 `memberChanged` / `RuntimeSwarms.refreshMember`，且在 `RuntimeSwarms.runMutation` 拒绝唤醒 `computer-deleted` 或未知结果成员，避免后续触发 `CONFLICT` 熔断。
5. **`RuntimeSwarms.removeSession` 与 `forgetWorkstream`**：`WorkstreamStore` 新增同步 `unlinkSwarmSession(workstreamId, swarmId, binding)` 由 `RuntimeSwarms.removeSession` 调用，同步清理内存 `workstream.swarmSessionIds`；`RuntimeSwarms` 覆写 `forgetWorkstream(workstreamId)` 清理该 Workstream 对应的内存 `sessions` / `members` / `posts` / `owners` / `revisions`。
6. **`RuntimeSwarms.runMutation` 抛错回滚**：在执行 `fn()` 与差异校验前保存原对象引用与克隆快照，全部校验通过后再统一 `stage()` 与递增 `revisions`；任意抛错均把原地修改的 `session` / `member` 恢复到进入前状态。
7. **`deleteWorkstream` 失败无半销毁残留**：`DurableTimelines` 新增 `cancelDetach(workstreamId)` 与 `confirmDetach(workstreamId)`；`WorkstreamService.deleteWorkstream` 先执行 `store.removeWorkstream`（DB 删除），失败时取消 Shared Space 与 Timeline 分离且未提前写入 `swarms.retired=1` 或删除工作树；仅在 DB 删除确认成功后才清理干净工作树并释放 Swarm 内存态。

## 第二轮独立复核修复

基于 `2966820` 完成 4 项修复并补齐回归测试（`tests/sqlite-p3b.test.mjs` 新增 `P3B R2-1` 至 `P3B R2-4`，均经实机探针确认修复前复现、修复后通过）：

1. **`updateAgent` 的 `waitingOn` 前置守卫**：`WorkstreamStore.updateAgent` 与 Worker `runtime-orchestration.ts` 的 `updateAgent` 同步拒绝在 `lastOutcomeUnknown` 或 `computer-deleted` 状态下写入非空 `waitingOn`（并校验 `waitingOn` 合法枚举），避免运行中审批竞态（`workstream-agent-runner.ts`）撞 SQLite `CHECK` 约束熔断整个 Profile；清空 `waitingOn: null` 仍允许。
2. **`deleteWorkstream` 失败回滚与目标分支快照**：`removeWorkstream` / `space.forget` 失败时恢复 `ws.status`（不改变 `beforeRemove` 退出未确认时保持 `archived` 的安全语义），且 `LocalSharedSpaceProvider.forget()` 保留 `spaces` 缓存直到 `removeBodies()` 才清理，避免 `cancelRemoval()` 后同步读方法（`collectSetupNotes`、`resolveReadableLocalPath`、`listDocVersions`）丢失文档缓存；成功删除路径在 `removeWorkstream` 前快照各嵌套 Swarm 的 Workstream `deliveryTarget`，透传给 `cleanupDeletedMemberWorktree` / `cleanupMember`，保证已合入 Workstream 目标分支的成员分支可正常清理。
3. **`RuntimeSwarms.runMutation` 未知结果守卫**：修复原先因 `syncAgent` 强制 `next.status = 'idle'` 导致的死代码守卫，改为直接拒绝 `lastOutcomeUnknown` 成员转为 `member.state === 'working'`（同时保留协调者/人给未知结果成员排队 `pendingWakeSeqs` 的既有语义），并补齐 `computer-deleted` 成员的 `pendingWakeSeqs` 拒绝。
4. **`RuntimeSwarms.runMutation` 复合写入回滚**：在 `runMutation` 内部调用 `insertSession`、`insertMember`、`appendPost` 时延迟向 `WorkstreamStore` 提交并快照 `posts` / `owners` / `revisions`；若回调或后续校验抛错，完整回滚内存且不向 SQLite 入队残留帖子或成员。

## 复验（Windows / PowerShell）

```bash
npm run typecheck
npx vite build
npm run test:fast
npm run test:e2e
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron.exe --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
node scripts/sqlite-p3b-smoke.cjs
```

本地结果：`typecheck`（含 `check:arch`）和 `npx vite build` 生产构建（2,757 modules）通过；快速测试 992 项，986 通过、6 项平台跳过、0 失败；E2E 7/7 通过（权限跨层 5 项、真实 Git 2 项）。SQLite P0–P3B 加 timeline 分页模型在系统 Node 26.12.1、Electron 45.3.1 内置 Node 24.22.2 各 91/91 通过。真实 Electron 冒烟写入 PID 16656、读回 PID 2592，均正常退出。

两个 `npm run test:*` 均会重建 `dist-electron`，不能并行执行。`tests/sqlite-p3b.test.mjs` 共 18 项，覆盖真实重开、损坏旧文件不变、2,333 条 Board 与 215 张提问卡、I4 核验、两种团队归属、拒绝关闭时保留数据、CAS 整批回滚、迟到输出以及第一、二轮复核共 11 项回归。冒烟脚本启动两个独立的真实 Electron 主进程，使用临时 Profile 和实际 Worker / 服务，首进程写入、退出，次进程读回 Workstream、Task、Board、AskUser、文档和评论；不启动完整产品窗口。

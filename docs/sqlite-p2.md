# SQLite P2：会话、子 Agent 时间线与分页历史

开发分支 `feat/sqlite-p2`，基于集成分支 `feat/sqlite-v3`。仍是 **SQLite 预览环境**（userData 指向 `<原 userData>/sqlite-preview`，Profile 在 `profiles/default/`）。P2 不导入旧数据，不双写 JSON，不清理旧目录。P0/P1 时期创建、缺少 P2 运行表的实验库会以 `Missing runtime table: …` 拒绝打开，测试请另选空目录。

## 归属模型

`runtime.db` 新增的表全部由 `electron/persistence/sqlite/runtime-sessions.ts` 在 SQLite Worker 中建表和读写，主进程只通过 `profile.history`（`sqlite/client.ts` 的异步端口）访问，`check:arch` 禁止主线程直接使用 `node:sqlite`。

| 表 | 内容 |
| --- | --- |
| `agent_sessions` | 一行一个时间线：直接会话（`direct`，ID 为 `agent-session-<uuid>`）、Workstream 子 Agent（`workstream-agent`，`workstream:<agentId>`）、Swarm 成员（`swarm-member`，`swarm:<memberId>`）。`workstream_id` 外键指向 `workstreams`；没有所属 Workstream 的会话归入默认 Workstream `ws_default`，其他 Workstream 先写入最小行（标题即 ID，P3A 再迁移完整 Workstream）。`payload` 只用于直接会话的恢复元数据，`closed_at` 表示已关闭但历史保留。 |
| `agent_provider_identities` | Provider 线程身份。同一行的 CLI 或线程 ID 变化（跨 CLI 交接、Rollover、`/clear` 新线程）时 `epoch` 加一，旧身份写 `superseded_at`；排队期间连续变化的线程按顺序保留，不会只剩最后一个。尚无线程 ID 时不建身份。可按 `(provider, thread_id)` 反查会话。 |
| `session_turns` | 每轮一行，`ordinal` 按首次写入递增；`epoch` 取该轮开始时绑定的线程（开始时还没有线程的首轮归入第一个线程）。 |
| `session_items` | 每个过程项一行，`ordinal` 按首次出现递增，保存实时上限内的项（输出 64K、参数 4K 等）。 |
| `session_blobs` | 超出实时上限字段的完整文本，按 64K 字符分块，`offset` 可定位。覆盖命令输出与命令、工具输出与参数、推理、消息、通知、计划、结算差异与摘要、审批输入、文件差异，以及超过 16K 的用户消息（`item_id` 为空）。 |
| `session_attachment_claims` | 附件引用（相对 `attachments/` 的路径）。会话关闭时释放；在已关闭会话上补写的引用直接记为已释放。 |

所有写入都是按稳定 ID 的幂等 upsert，提交结果未知或失败的批次可原样重试，不会重复行。

## 写入、排空与失败可见性

- `WorkerTimeline` 在实时上限与淘汰生效前把每次变化交给历史接收器：轮次和过程项状态，以及超限字段的完整文本。完整文本先经过 CLI 的脱敏函数，并保留最近 16K 字符滚动重扫，拆在两段流式片段之间的密钥也会被替换后才落库。
- `electron/agent-runtime/timeline-journal.ts` 的 `TimelineJournal` 为所有时间线合批（默认 100ms、512 项或 4 MiB），轮次结束立即提交。失败的批次合并回队列，按退避重试；`stats()` 记录 `peakPendingBytes`。
- 写入持续失败时：直接会话的 `info.storageError` 显示原因（输入框上方提示“会话记录暂时无法保存（…），正在重试；恢复前不会发送新消息”），新建会话和发送新消息都会被拒绝（`会话记录暂时无法保存（…），请处理后重试`），不会悄悄丢弃。写入恢复后提示自动消失。子 Agent 时间线的写入失败同样重试，但只在日志中可见，P2 不拒绝子 Agent 的新轮次。
- 退出：停止生产者后，`stopPlatform` 先把 Workstream 与 Swarm 时间线缓冲中的输出尾部交给日志，再 `await timelineJournal.close()` 排空，最后才关闭 Profile。超时（5 秒）仍未写完时报告“会话记录有 N 项未能保存：…”。
- 启动：`recoverHistory` 把仍为 `running` 的轮次标为 `interrupted`，其中运行中的过程项标为 `failed`，不把历史运行状态当作仍在运行。

## 读取与分页

- 启动时只读会话行（直接会话：未关闭；子 Agent：含已关闭，用于让重建的时间线继续生成号，永不复用轮次键），不读轮次。会话数不再有 20 个的上限，JSON 时期的 `MAX_SAVED_SESSIONS` 只剩独立测试用的文件存储路径在用。
- 视图第一次打开某个时间线时读取最新一页：最多 50 轮且约 1 MiB。单轮超过预算时只返回该轮最新的过程项并带 `itemsBefore`，用 `beforeItem` 继续读取该轮更早的项。完整文本（BLOB）不随页读取，只在展开“查看完整…（共 N 字符）”时按 256K 字符分片读取。
- 有持久化历史时，实时快照（2 MiB）不再截短文字：先整轮移出最旧的轮次（`olderHistory`），单轮仍过大时只移出该轮最旧的过程项（`itemsBefore`），都可以再分页读回。
- IPC `agent-sessions:timeline-page` / `agent-sessions:timeline-text` 按时间线句柄（会话、`workstream:`、`swarm:`）读取，读取前先排空日志队列，单次返回不超过一页或 256K 字符，从不发送整个大会话。
- Renderer：`src/lib/timeline-history-model.ts`（纯函数）与 `src/hooks/useTimelineHistory.ts` 把旧页拼在实时窗口前面，加载更早记录时保持滚动位置；实时窗口前移时丢弃已加载旧页以免出现空缺。`AgentSessionView` 与 `SwarmMemberSessionView`（Workstream 子 Agent 与 Swarm 成员）共用“加载更早的记录”“加载本轮更早的过程记录”“查看完整输出/消息”控件（`src/components/agent-session/timeline-history.tsx`）。

## 已知限制

- `ReadAgentTranscript` 只读取已加载的时间线窗口（首次读取会加载最新一页）；更早轮次在会话记录中，返回附注“更早的回合保存在会话记录里，这里只列出最近加载的部分。”。
- 交接简报（HandoffAgent）同样只基于已加载窗口。
- 日志队列没有背压：合成负载以约 65 MB/s 持续产出 100 MB 时队列峰值约 57 MB（UTF-16 字节计）；真实 CLI 流速远低于此，但长时间高速输出时内存占用会随写入延迟增长。
- 附件目录改为 `<profile>/attachments/<sessionId>/`。打开中的会话不清理；其他文件在所有引用释放且超过 24 小时宽限期后删除，从未被引用的文件按修改时间判断。

## 验收

```bash
npm run typecheck
npm run test:fast
npm run test:e2e
# 复测：先构建主进程
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p2.test.mjs tests/timeline-history-model.test.mjs
node --import ./tests/register-electron-stub.mjs scripts/sqlite-p2-bench.mjs 10 100
```

`tests/sqlite-p2.test.mjs`（种子 0xA1A0）覆盖：3 MB 输出完整落库、跨片段密钥脱敏与实时副本上限；100K 用户消息完整保存，121 轮分页每页 ≤ 50 轮 / ≈1 MiB 且不重不漏；80 项超大轮次的 `beforeItem` 续读；持久化快照整轮/前缀移出而不截短文字；22 个会话经 `AgentSessionManager` 重启后全部恢复且首次查看才读取历史；写入失败时会话显示错误、拒绝新消息与新会话、恢复后幂等补写；日志关闭排空 31 轮与无法写入时的报告；启动恢复中断轮次，跨 CLI / Rollover / `/clear` 的身份 epoch、轮次 epoch 与按线程反查，重建时间线不复用轮次键；附件引用释放与宽限期清理；分页、过程项、完整文本、线程反查和打开会话查询的 `EXPLAIN QUERY PLAN` 均使用索引。`tests/timeline-history-model.test.mjs` 覆盖 Renderer 侧旧页合并、窗口前移重置和轮内续读。

`scripts/sqlite-p2-bench.mjs`（本机 Windows，Node 24，同一会话，每项输出逐 16K 片段写入，每项后让出事件循环）：

| 指标 | 10 MB | 100 MB |
| --- | --- | --- |
| 轮次 / 写入耗时 | 23 / 214 ms | 383 / 1499 ms |
| 日志队列峰值（`peakPendingBytes`，UTF-16） | 7.3 MB | 57.2 MB |
| 写入期间主线程事件循环延迟（最大） | 19 ms | 21 ms |
| 首屏页（轮次 / 字节 / 耗时） | 7 / 948,299 B / 4.9 ms | 7 / 948,334 B / 5.1 ms |
| 全部分页（页数 / 最大页字节 / 最慢页） | 5 / 1,014,223 B / 5.1 ms | 56 / 1,014,223 B / 7.9 ms |
| 读取一段 128K 完整输出 | 0.6 ms | 0.7 ms |
| `runtime.db` 大小 | 13.6 MiB | 152.8 MiB |

首屏代价与会话总大小无关。仍需 macOS/Linux、真实 Electron 冒烟中的大会话 UI 滚动、以及 P3 之后 Workstream 完整迁移后的复测。

本地结果（Windows）：`npm run typecheck`、`npx vite build` 通过；`npm run test:fast` 983 项，977 通过、0 失败、6 跳过；`npm run test:e2e` 7 项全部通过；SQLite P0/P1/P2 + 分页模型专项 34/34 在系统 Node 与 Electron 45 内置 Node 24 下均通过。Renderer 控件（加载更早的记录、加载本轮更早的过程记录、查看完整消息/输出及继续加载、保存失败提示）在本地 Vite 预览（模拟 IPC）中逐项点击验证，未在真实 CLI 会话中验证。

## 复核修复记录（第一轮）

- **轮次与过程项稳定排序**：`WorkerTimeline` 为每轮与每个过程项分配单调稳定 `ordinal` 透传至 `TimelineJournal` / `runtime-sessions.ts`（`writeTurn`/`writeItem` 直接入列，`take()` 排序，`restore()` 保留原始顺序），解决同批长文本前置与失败重试导致的轮次/过程项倒序。
- **`TimelineJournal.close()` 排空与定时器生命周期**：入口先封锁新写入；超时检查同时覆盖队列与在途批次（不再静默 resolve）；保存并清除退避重试定时器，防止关闭后继续写库。
- **流式完整文本保护**：`codexItemUpdate` 忽略空 `aggregatedOutput`，`WorkerTimeline.replaceFull` 拒绝用短于流式累计长度的完成包覆盖 `session_blobs`；`ShellRowDetail`/`ToolDetail` 在流式运行期不再提前挂载 `FullTextLoader`。
- **存储失败可见性与拒发闭环**：共享日志写失败时向所有打开的直接会话同步 `storageError` 横幅；`enqueue` / `adopt` / `runGoal` / `compactSession` / `rolloverSession` / `wakeSession` 统一接入 `storageRefusal()`，`drainQueue` 遇到存储失败时暂停队列并保留消息不再丢弃。
- **退出竞态与附件 GC 排空**：`AgentSessionManager` 在 `create`/`connect`/`adopt` 边界校验 `disposing` 防止退出时泄漏未关闭 driver；`agent-sessions:*` 有界状态写 IPC 接入 `stateWrite: true`；`agent-sessions:close` 触发附件清理前先 `await journal.flush()`（失败则跳过本次 GC）。
- **分页、完整文本入口与 `epoch` 归属**：最旧单轮超大不再误报 `more: true`；为 `ExploreRow`、`FileEditRow`（含 `files.<n>.diff` 与回退 `ToolDetail` `turnKey`）、`ReasoningRow`、`ApprovalRow`、`PlanBlock`、`SessionNoticeRow`、`SettlementBlock` 和追加用户消息补齐 `FullTextLoader`；`useTimelineHistory` 清理残留滚动锚点并就近显示轮内加载错误；`session_turns.epoch` 优先按轮次绑定的 `(provider, thread_id)` 与 `freshContext` 解析，修复延迟上报线程 ID 及同毫秒 `/clear` 的 epoch 错归。

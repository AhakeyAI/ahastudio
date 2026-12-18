# SQLite P4：投递与恢复

基线 `feat/sqlite-v3` / `a2e8285`（P0–P3B）。本阶段补齐 `database_upgrade_plan.md` §4.2 的 `system_wakes`、`mutation_receipts`、`outbox`，§5.1–5.3 的幂等与崩溃恢复，§7 的整组备份与恢复。仍不读取、不导入、不双写、不删除任何旧数据；Schema 仍是未发布的 v1，P3B 时期创建的测试 Profile 缺少新表或触发器，打开时以 `INCOMPATIBLE` 拒绝，请换空目录。同步 SQL 只在 Worker 内执行（新增的 `runtime-delivery.ts` 已列入 `check:arch` 的 Worker 私有模块）。

## DDL（`electron/persistence/sqlite/runtime-delivery.ts`）

| 表 / 触发器 | 关键约束 |
| --- | --- |
| `mutation_receipts`（改） | 主键 `(caller_scope, mutation_id)`；`state ∈ pending/completed/failed`，`pending ⇔ result IS NULL ⇔ settled_at IS NULL`；`receipts_age(state, created_at)` 供保留期清理 |
| `system_wakes` | `id`、`queue_key`、全局 `seq`、`priority`、`kind`（镜像 `WakeEvent['kind']`，测试解析源码比对）、`text`、`dedupe_key`、`state ∈ queued/sending/accepted/confirmed/unknown/dropped`、`delivery_id`、`target_generation`、`attempts`、`lease_until`、`epoch`。`sending/accepted/confirmed/unknown ⇔ 有 delivery_id`；`sending ⇔ 有 lease_until`；同队列待发 `dedupe_key` 唯一 |
| `outbox` | `kind ∈ cli-launch/cli-turn/git-action/shared-space-write`，`recovery ∈ verify/receiver-dedupe/manual`，`state ∈ pending/sending/acked/failed/unknown/cancelled`，`UNIQUE(kind, dedupe_key)`；`unknown ⇔ review IS NOT NULL`（`open/resolved`），`resolved ⇔ reviewed_at`；可关联 `(caller_scope, mutation_id)`；`workstream_id` 删除时置空以保留审计 |
| `outbox_git_*` 触发器 | `workstream_agents.git_pending_action`、`workstreams/swarms.git_integration.pendingAction` 的 `operationId` 变化时，在**同一语句**内登记 `git-action`（`sending`, `verify`）或把旧操作结为 `acked`（`wal_settled`）。D7.1 的 WAL 仍是 Git 的唯一事实来源 |
| `outbox_space_*` 触发器 | `file_operations` 插入即登记 `shared-space-write`；删除时按文档是否已到新版本结为 `acked` 或 `cancelled`；转冲突结为 `failed(conflict)` |
| `domain_revisions` 新行 | `delivery-epoch`：每次恢复递增，行记录写入时的 epoch；`restore-pending`：仅出现在备份副本中 |

## 1. MCP 幂等

- **身份**：`agent-mcp-server.cjs` 每个 `tools/call` 生成一次 `mutationId`（客户端可在 `params._meta["aha/mutationId"]` 自带），经 `x-aha-mutation-id` 发送，**重试复用**。JSON-RPC `id`、令牌和参数摘要都不作身份。
- **重试**：连接被拒（未到达宿主）可重试；连接重置、回包丢失等**可能已执行**的失败，只有在宿主响应过 `x-aha-idempotency: mutation-id-v1` 后才用同一 ID 重试；最长 30 s（`MCP_RETRY_WINDOW_MS`），客户端取消即停。其余情况把“可能已执行”写进错误文本，不宣称去重。
- **宿主**（`control-plane.ts` + `mutation-guard.ts`）：鉴权后、读调用之外，按 `receiptScope(caller)` 查收据。作用域取稳定身份：`workstream:<ws>:<agentId|user>`、`swarm:<swarm>:<member|role>[:<session>]`、`swarm-lobby:<session>`、`brain:<session>`，不含可轮换令牌。action 为 `<plane>/<tool>`，摘要为排序键后的参数 SHA-256。
  - 同键同参：`completed` 返回原结果（≤ 256 KiB，否则返回省略标记），`failed` 返回原拒绝；响应带 `mutation: { id, replayed: true }`。
  - 同键异参：`409 mutation_conflict`。仍为 `pending`（进程崩溃、存储失败或 5xx）：`409 mutation_outcome_unknown`，**不再执行**。
  - 同进程并发重复请求等待第一次的结果。
- **事务**：只写 runtime.db 的工具（`CreateTask`、`UpdateTask`、`AskUser`、`post_message` 等）期间暂停 Store 的自动提交，认领、业务变更、Board / Wake 与结果在挂载点最后一次 `flushDurable()` 中**同一事务**提交（测试检查批次内容）。会触及进程、工作树、Git、文件或 Memory 的工具（`SpawnAgent`、`SendMessage`、`InterruptAgent`、`HandoffAgent`、`ArchiveAgent`、`SpaceDoc`、`StartTaskSwarm`、Swarm `add/kill`、`start_swarm`、五个 Git 工具、Memory 写入）先单独提交认领再执行；中途崩溃时收据停在 `pending`，即“结果未知”。
- **保留期**：已结收据 7 天（远大于 30 s 重试窗），`pending` 30 天；启动恢复与每小时定时清理。

## 2. 持久化 Wake（`wake-queue.ts` 的 `WakeJournal`）

队列键与合并规则不变（`workstreamId` / `swarm-coordinator:<sessionId>`，2 s 窗口、单发在途、字节预算）。

```text
enqueue ──record(同批次)──> queued ──claim(提交后才调用目标)──> sending ──accepted──> accepted ──目标空闲──> confirmed
                              ^                                    │ not_accepted（明确未接收）
                              └────────────────────────────────────┘
                                                                   └ 抛错/超时/崩溃 ─> unknown（不重发，I4）
queued ── stale / 目标删除 / 恢复自备份 ──> dropped
```

- `claim` 记录投递 ID、目标 generation（`AgentSessionManager.wakeGeneration`：进程代次 + Provider 线程）、领取期限（10 分钟）和尝试次数；超时从不当作未发送。`not_accepted` 的批次在行重新入队之后才解除在途，避免二次领取竞争。
- 结果为 `unknown` 时先同步标记目标结果未知（暂停后续唤醒），再提交结果；Swarm 帖子的游标提交与结果同批次。
- 关闭进程（`forget(key)` 不带原因）保留排队行；删除 Workstream、协调对话改绑时带原因丢弃。启动时排队行回到队列，`reviveCoordinatorWake` 为 Swarm 帖子重新挂上游标回调（已读则丢弃）。

## 3. Outbox 与崩溃对账

| 副作用入口 | 意图何时落库 | 结算 |
| --- | --- | --- |
| 子 Agent / 成员 CLI 启动（`cli-launch`） | 启动前提交 | 打开成功 `acked`（会话 ID）；失败且进程已确认退出 `failed`；仍登记为写者 `unknown` |
| 子 Agent / 成员回合（`cli-turn`） | 与 `running` / `working` 标记同事务 | `accepted` → `acked`（Provider turnId）；`not_accepted` → `failed`；其它 → `unknown`；标记后未发出 → `cancelled` |
| 托管 Git（`git-action`） | 触发器随 WAL 写入 | WAL 清除 → `acked`；由 D7.1 恢复核验 |
| Shared Space（`shared-space-write`） | 触发器随 `file_operations` 意图 | 发布/未变/冲突（P3A 恢复按哈希判定） |
| 系统 Wake | `system_wakes` 即其 outbox | 见上节 |
| Memory | app-state.db 的 `file_operations`（P1，同库事务，按哈希恢复） | 跨库，不进 runtime outbox；备份时作为待发布写入检查 |

**启动对账**（`recoverDelivery`，一个事务，先于 Store 加载）：新 epoch；旧 epoch 中 `sending` 的 Wake → `unknown`，Workstream 目标的 Orchestrator 标记结果未知，Swarm 帖子推进协调游标（与内存队列一致，不重发）；`manual` 且 `sending` → `unknown` + 待人工核查 + 相关 Agent 标记结果未知 + Board「[恢复核查]」；`manual` 且 `pending` → `cancelled`；`receiver-dedupe` 且 `sending` → `pending`；`verify` 留给所属恢复。Shared Space 与 Git 恢复之后 `sweepDelivery` 把仍未结算的旧 `verify` 行转为 `unknown` 待核查。人工核查（IPC `delivery:resolve-review`）只把 `review` 标为 `resolved`，行保持 `unknown`，永不转为重发。

数据库状态不替代 `WriterFence`：结果未知只会**阻止**派发（`checkAgentWake`），释放写者仍只认 `processExited` / `exitConfirmed`。系统 Wake、恢复与重放都不能构成本人确认，也不改变权限上限或 D7.1 边界。

## 4. 整组备份与恢复（`electron/persistence/profile-backup.ts`）

- **备份**：`quiesce`（桌面端：控制面挂起新写调用，排空 Store 批次、Timeline 日志与 Memory 历史）→ Worker 一条命令对两库 `backup()`、转 `DELETE` 日志、`quick_check` / `foreign_key_check` / 表结构校验，并在 runtime 副本写入 `restore-pending` 标记 → 复制 `memory/`、`shared-space/`、`attachments/`（跳过 `.staging`、`*.aha-guarded`、`*.tmp`），每个文件复制前后比哈希 → 用快照自身核对 Shared Space 哈希、附件声明和待发布写入。有写入在途或复制期间被改则重试（默认 3 次），仍不一致则发布为 `-incomplete` 代；`manifest.json` 持久写入后改名发布。默认保留 5 个完整代，可设字节预算，最新完整代从不为腾空间删除。
- **恢复**：`verifyBackup` 重算全部哈希（拒绝多余、缺失与改动）→ `prepareRestore` 在 `profiles/.restore-<id>` 隔离目录里由 Worker 校验并发布两库，再复制并复核资产；新版 Schema 以 `INCOMPATIBLE` 拒绝，未完成代需显式同意；失败只删除这个未使用的隔离目录。IPC `profile-backup:restore` 先弹原生确认（恢复时间、会丢失之后的改动、备份边界），再 `requestRestore` 写入标记并重启；退出流程停止写者后，下次启动在打开 Profile 前 `applyPendingRestore`：原目录改名为 `default.before-restore-<时间>`（损坏的也原样保留），隔离目录改名为 `default`，备份目录随迁。每步可在崩溃后重复。
- **不复活旧授权**：首次恢复事务看到 `restore-pending` 后：排队 Wake → `dropped`；`pending` outbox → `cancelled`；`sending` outbox → `unknown` 待核查；清除一次性 `ackToken` 检查令牌与 Swarm 一次性授权（`grants` / `grantRequests`）；所有 Git 整合 `paused`（`restored_from_backup`，已由本人接管的保留原因）；运行中的 Agent 照 P3B 规则转为结果未知。之后删除标记，只执行一次。

## 已知限制

- 认领先行的工具与跨 `await` 的处理器（P3B 规则）可能分多个事务提交；崩溃后只会得到“结果未知”，不会重复执行。
- 令牌不持久化，进程重启后旧 MCP 进程无法续用同一身份；跨重启的价值在于收据可查、恢复不重放。没有 `_meta` 身份的客户端自行重发不能去重。
- 桌面 IPC（本人在界面上的操作）与本人直接发起的对话回合不经收据 / outbox；系统回合由 `system_wakes` 覆盖。
- `receiver-dedupe` 回退路径已实现并测试，但当前没有使用它的副作用种类，也没有自动重发器；重新排队的行等待所属代码处理。
- Wake 的领取期限只用于恢复判定，进程内不因过期而重发。
- 备份期间不暂停桌面 IPC 写入（两库仍是同一 Worker 命令内的一致快照）；外编的 Shared Space 正文会让该代标记为不完整。备份不含 Git 工作树、仓库、CLI 自有历史、`search.db` 与缓存。没有渲染端备份 / 核查界面（IPC 与 preload 已提供）；结果未知以 Board 事件呈现。
- 只在 Windows 验证；未验证 macOS / Linux、打包安装、真实断电（强杀不等于断电）。

## 复验（Windows）

```bash
npm run typecheck
npx vite build
npm run test:fast
npm run test:e2e
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron.exe --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
node scripts/sqlite-p4-smoke.cjs
```

`tests/sqlite-p4.test.mjs`（11 项）：镜像、触发器与保留期；**提交前失败**（Worker 层整批回滚 + 控制面注入批次失败后重开重试恰好执行一次、同事务批次检查、异参冲突、失败重放、无 ID 不宣称去重）；**提交后回包前**（TCP 代理在宿主提交后丢弃回包，MCP 代理以同一 ID 重试并重放，任务只有一条，JSON-RPC id 不作身份）；**发送后 ACK 前**（子进程在 Wake / CLI 回合在途时 SIGKILL：重启后转 `unknown`，Orchestrator / Agent 结果未知，不重发、不重派，核查后仍为 `unknown`；进程内 Wake 状态机与去重）；**Worker 崩溃**（连续收据批次中途 SIGKILL 进程及其 Worker：任务号连续，收据、任务、意图一一对应，被打断的批次无残留；认领已提交而结果未提交的调用重启后报告结果未知且不再执行）；Git / Shared Space 镜像与清扫；整组备份、篡改拒绝、隔离恢复、原目录逐字节保留与授权清理；新版 / 不完整代拒绝、轮转与预算、损坏 Profile 保全。冒烟脚本启动三个真实 Electron 主进程：写入并在 outbox 在途时自杀 → 重启对账、重放收据并布置恢复 → 切换后核对恢复内容与清理。

本地结果（Windows，提交前最后一轮）：`typecheck`（含 `check:arch`）与 `npx vite build`（2,757 modules）通过；`test:fast` 1,003 项，997 通过、6 项平台跳过、0 失败（P3B 基线 992 + P4 11）；`test:e2e` 7/7；SQLite P0–P4 加 timeline 分页模型在系统 Node 26.12.1 与 Electron 45.3.1 内置 Node 24.22.2 下各 102/102。Electron 模式下被 SIGKILL 的子进程偶尔在测试结束后数秒内仍占用临时 Git 仓库目录，清理改为重试后告警，不影响结果。冒烟：写入进程（PID 9988）自杀，恢复进程（PID 19416）重放收据并布置恢复，第三个进程（PID 9004）切换后核对通过，原目录保留为 `default.before-restore-*`。另用临时 `--user-data-dir` 启动完整桌面应用，确认启动路径执行了 `recoverDelivery`（`delivery-epoch = 1`）。

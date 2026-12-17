# SQLite P3A：Workstream 编排数据进入 runtime.db

开发分支 `feat/sqlite-p3a`，基于集成分支 `feat/sqlite-v3`（`93a78a0`，P0+P1+P2）。P3A 只交付 `runtime.db` 中的编排表、Worker 内的领域命令和主进程的类型化端口；**应用中的 Workstream / Swarm / 任务 / Board / AskUser / Shared Space 服务仍使用原有 JSON 存储，尚未切换（P3B）**。P3A 不读取、不导入、不双写、不删除任何旧 JSON 文件。

Schema 仍为未发布的 v1（`user_version` 保持 1）。P2 构建创建的测试 Profile 中 `workstreams` 只是占位表，打开时以 `INCOMPATIBLE`（`Pre-release runtime layout; create a new test profile`）拒绝，不做原地改表；请换一个空目录。

## 归属模型

所有表由 `electron/persistence/sqlite/runtime-orchestration.ts` 在 SQLite Worker 中建表和读写（`profile.ts` 的 `initialize` 在 P2 运行表之前调用 `createOrchestrationTables`，`inspectDb` 先 `verifyOrchestrationTables`）。主进程只能经 `openProfile(...).orchestration`（`sqlite/client.ts`，每个方法都是一条 `{ type: 'orchestration', call: { method, args } }` Worker 消息）访问，不传 SQL 或回调。`check:arch` 把 `runtime-orchestration` 列入只允许 Worker 引用的 SQLite 模块。

枚举（Workstream 状态、Agent 角色/状态/归档、策略上限、任务状态/执行模式/交付目标/链接类型、Board 事件类型与引用类型、AskUser 状态、Shared Space MIME、Swarm 模式/阶段/成员状态、Git 交付上限）在该文件中有镜像常量，并写入 `CHECK`。持久化层不能引用 `electron/workstream/` 或 `electron/swarm/`，因此由 `tests/sqlite-p3a.test.mjs` 直接解析源类型，断言镜像与 `workstream-types.ts`、`swarm-types.ts`、`GIT_DELIVERY_CEILINGS`、`AGENT_PERMISSION_MODES` 完全一致。

## 表

全部为 `STRICT`；时间为 UTC 毫秒；JSON 列有 `json_valid` 与类型检查。

| 表 | 主键 / 关键约束 | 内容 |
| --- | --- | --- |
| `workstreams` | `id`（1–128 字符） | 标题、目标、状态（`archived` ⇔ `archived_at`）、排序、`is_default` / `provisional`、主仓库与 Orchestrator（复合 FK 到本 Workstream 的仓库/Agent，`DEFERRABLE`）、自治设置（`member_ceiling` 检查 `policy` / `network`）、Git 交付配置/目标/集成、`next_task_number`、`next_board_seq`、`revision`。唯一索引保证只有一个默认行；触发器禁止删除默认行或改动 `is_default`。 |
| `workstream_app_meta` | 单行 | 当前活动 Workstream（删除后置空）与 `revision`。 |
| `workstream_repos` | `(workstream_id, repo_id)` | 绑定的仓库；`removed_at` 软解绑，ID 不复用；同一 Workstream 内活动 `root_key` 唯一（Windows 下按小写比较）。 |
| `swarms` | `id`，`UNIQUE(workstream_id, id)` | Swarm 会话：模式、阶段、频道、预算、`next_seq`、协调者、蓝图（`approvedBy` 只能是 `person`，且与 `approvedAt` 同时存在）、成员上限、Git 字段。 |
| `workstream_agents` | `id`，`UNIQUE(workstream_id, id)` | Orchestrator / 任务 Agent / Swarm 成员 / Listener。仓库、Swarm、任务均为 `(workstream_id, …)` 复合外键，不能引用其他 Workstream 的记录。未删除工作区的 Agent 之间 `handle` 唯一；Orchestrator 不可归档，也不能持有检查令牌；`computer-deleted` 必须空闲且无检查令牌；I4：`last_outcome_unknown=0` 时不能有检查令牌或时间，`last_outcome_unknown=1` 时必须空闲（`idle`、无 `waiting_on`）。仓库只能引用仍绑定（未软解绑）的仓库。 |
| `tasks` | `(workstream_id, number)`，`task_id = 'TASK-' || number` | 任务字段、`version`（CAS）、`completed_at`、`deleted_at`（软删除）。负责人、Swarm、仓库为复合外键。 |
| `board_events` | `(workstream_id, seq)`，`WITHOUT ROWID` | Board 事件；`swarm-post` ⇔ 有 `swarm_seq`，`(swarm_id, swarm_seq)` 唯一；任务与 Swarm 复合外键。没有条数上限，也没有清理。 |
| `ask_user_items` | `id`，`UNIQUE(workstream_id, id)` | 1–4 个问题；`pending` ⇔ 无 `answered_at`；`superseded` ⇔ 有 `superseded_by_id`（同 Workstream 复合外键）；只有 `answered` 可带答案。提问 Agent 必须属于同一 Workstream。 |
| `shared_space_docs` | `id`，`UNIQUE(workstream_id, path_key)` | 文档元数据：路径、MIME、大小（≤ 50 MiB）、`version`、`sha256`。正文在 `<profile>/shared-space/<workstreamId>/<path>`。 |
| `shared_space_comments` | `id` | 评论；复合外键到文档，文档删除时级联。 |
| `file_operations` | `id`；每个目标最多一条 `pending` | 文档写入意图：`before_sha`（新建为空）、`after_sha`、`base_version`、暂存文件名、待写入的 Board 事件、`pending` / `conflict` 状态、冲突副本与磁盘哈希。 |
| `mutation_receipts` | `(caller_scope, mutation_id)` | 幂等回执：动作名、规范化参数摘要、结果 JSON。 |
| `domain_revisions` | `domain` | `workstreams`（列表级）与 `ws:<id>`（单个 Workstream 内任何变化）的修订号。 |

P2 的 `agent_sessions.workstream_id` 外键指向 `workstreams`。会话指向尚未创建的 Workstream 时，`writeSession` 插入 `provisional=1` 的占位行（标题即 ID，不能有仓库或 Orchestrator）。占位行不出现在 `appMeta` / `listWorkstreams`（除非 `includeProvisional`），拒绝一切写命令和 `setActiveWorkstream`；`createWorkstream` 以同一 ID 把它补成完整 Workstream。

## 命令与事务边界

- 每个写命令是**一个** `BEGIN IMMEDIATE` 事务（`kernel.ts` 的 `immediate`），内部只有同步 SQLite 调用：没有 `await`、子进程、网络或文件写入。查回执 → 执行 → 写回执 → `COMMIT` 一起成功或一起回滚；延迟外键在 `COMMIT` 时失败也整体回滚。
- **编号分配**：任务号与 Board 序号由 `UPDATE workstreams SET next_…=next_…+1 … RETURNING` 在同一事务中分配，按 Workstream 独立递增，不复用（软删除的任务号也不复用）。`swarm-post` 同时在 `swarms.next_seq` 上分配 Swarm 内序号。
- **CAS**：`updateTask` / `deleteTask` 使用 `expectedVersion`，并在 `UPDATE … WHERE version=?` 中再次检查，另一连接的并发写不能插入其间；`updateWorkstream` / `deleteWorkstream` / `updateSwarm` / `setActiveWorkstream` 使用修订号。过期版本返回 `CONFLICT`，不合并。
- **回执**：带 `mutation: { scope, id }` 的命令在同一事务内写回执。同一回执 ID、同一动作和相同参数（不含 `at`）的重试直接返回原结果并标记 `replayed: true`；参数不同则 `CONFLICT`。回执不清理（见限制）。
- **修订号**：只在有实际变化的命令中递增，并随事务提交；无变化的命令（例如已删除任务再删、已解决评论再解决、未归档 Agent 恢复、结果已知时清除未知标记）返回当前修订号，不递增。失败或回滚的命令不改变修订号。
- **AskUser**：`enqueueAskUser` 先插入新卡，再把 `supersedes` 列出的、或（`replacePending`）同一提问者同一任务的待答卡标为 `superseded`；`settleAskUser` 只能结算 `pending` 卡，`withdrawn` 只能由提问者执行。
- **I4 结果未知**（与 `WorkstreamStore` 一致）：`markOutcomeUnknown` 设置粘性标记、置为 `idle` 并丢弃旧检查令牌；标记期间不能改为 `running` / `pending`，不能恢复归档。`issueOutcomeInspection` 拒绝 Orchestrator。`clearOutcomeUnknown` 需要证据：一次性 `ackToken` 且新测量（`worktreeHead` / `dirtyHash` / `timelineSeq`）与检查时相同（Orchestrator 不接受令牌），或人员 UI 操作，或晚于标记时间提交的人员消息。令牌路径的拒绝是**提交的**结构化结果（`cleared: false, code`：`not_unknown` / `person_ack_required` / `agent_deleted` / `not_inspected` / `ack_token_mismatch` / `outcome_changed`），令牌不符或测量变化时同时销毁检查记录，旧令牌不能重试；早于标记的人员消息仍以 `CONFLICT` 拒绝。清除时一并清空 `last_error`。强制归档运行中的 Agent 会标记结果未知（未给出原因时保留原 `last_error`）并丢弃检查令牌；归档本身从不清除该标记；`computer-deleted` 的 Agent 不能恢复，也不能再运行。
- **严格补丁**：`updateWorkstream`（含 `autonomy`）、`updateAgent`、`updateSwarm`、`updateTask` 遇到未知字段一律 `CONSTRAINT`，不静默忽略。
- **占位转正**：`createWorkstream` 把占位行补成正式 Workstream 时写入新的排序位置（排在已有 Workstream 之后），并拒绝把占位行设为默认。
- **删除 Workstream**：仍有未关闭的直接会话（`kind='direct'`）时以 `CONFLICT` 拒绝（服务层在 `beforeRemove` 中先关闭 Orchestrator 对话）；已关闭的直接会话改挂默认 Workstream（`owner_workstream` 置空），历史保留；子 Agent 与 Swarm 成员时间线（含轮次、过程项、完整文本、附件引用）随 Workstream 级联删除，与 JSON 存储删除 Workstream 目录的效果一致。返回 `movedConversations` / `removedTimelines`。
- 错误码：约束失败 `CONSTRAINT`（新增，SQLite errcode 19 也映射为它），找不到 `MISSING`，版本/状态冲突 `CONFLICT`。

### Shared Space 文件写入

`electron/persistence/sqlite-shared-space.ts`（主进程）在两条 Worker 命令之间完成文件操作，任何文件写入都不在事务内：

1. `beginSharedWrite`（事务）：校验路径（`shared-space-paths.ts`：无 `..`、绝对路径、保留名、设备名、`.staging` / `.conflicts` / `.versions` / `*.aha-guarded`）与 Workstream ID；按 `expectedVersion` 做 CAS（不符返回 `version_conflict`，不写意图）；写入 `pending` 意图，记录旧哈希与新哈希。
2. 主进程把正文写入 `.staging/<opId>` 并 fsync，再发布：新文档用硬链接（目标已存在则失败，不覆盖）；替换时先用暂存文件探测目标目录能否建立硬链接，再把目标改名为 `<file>.aha-guarded`，确认其哈希等于旧哈希后再发布并删除旧文件；不支持硬链接时在移动原文件之前就失败。路径上任何符号链接都被拒绝。同一目标的写入在主进程中排队。
3. 发布成功 → `finishSharedWrite`（事务）：更新文档行、版本加一、写入意图里的 Board 事件、删除意图。
4. 发布失败或任一步抛错时，**只按磁盘字节判断**：磁盘是新哈希（且新旧哈希不同）→ `finishSharedWrite`；仍是旧哈希（或新文档仍不存在）→ `abortSharedWrite('unchanged')`（不改变修订号）；其他内容 → 外部修改：保留磁盘上的文件，我们的暂存字节移到 `.conflicts/<dir>/<stem>.conflict-<意图创建时间>-<id8><ext>`，`abortSharedWrite('conflict')` 以 `host-recovery` 把磁盘内容记为新版本，意图留作冲突记录（`sharedConflicts`）。冲突副本名只由意图决定：移动后若 `abortSharedWrite` 失败，重试或重启恢复会找到同一副本（哈希等于新哈希）并记录它。新旧内容相同的写入在崩溃后无法从磁盘判断是否已发布，一律按未变化取消，不升版本、不写 Board。如果判断本身也失败，意图与暂存文件保持原状，等待恢复。
5. 启动时 `recover()` 用同一规则结算所有 `pending` 意图（包括中途改名留下的 `.aha-guarded`），然后删除没有意图引用的暂存文件。

## 已知限制

- **未切换服务（P3B）**：`WorkstreamStore`、`WorkstreamTasks`、`AskUserQueue`、`LocalSharedSpace`、Swarm 存储和 IPC 仍读写 JSON；应用里尚无代码调用 `profile.orchestration` 或 `sqliteSharedSpace`。端口只由测试与基准脚本驱动。
- P2 时期的测试 Profile 以 `INCOMPATIBLE` 拒绝，不迁移。
- `deleteWorkstream` 只删除数据库行（级联），不删除 `shared-space/<id>/` 下的正文与附件文件（附件由 P2 的引用清理按宽限期处理）。调用方需先排空时间线日志：删除后再写入该 Workstream 的会话会重新建立占位行。
- `mutation_receipts` 永不清理（有 `receipts_age` 索引，保留策略留给 P4）。
- 外部修改导致冲突且磁盘文件已被删除时，文档行保持原版本（不记录“删除”），正文缺失由 `read().matches=false` 体现。
- 已归档（`archived`）的 Workstream 仍可写入；归档只是状态。
- 发布依赖同一卷上的硬链接；不支持硬链接的文件系统（如部分网络盘、FAT）上新建与更新文档都会失败而不是退化为覆盖写。该探测路径只在 NTFS 上运行过，未在真正不支持硬链接的文件系统上验证。
- `listTasks` 按状态过滤时沿 `(workstream_id, number)` 主键顺序扫描并过滤（见查询计划），在“大量已完成、少量未完成”的超大 Workstream 中，首页可能需要跨过较多行；1,000 任务时仍在 1 ms 内。
- 只在 Windows 上验证；未在 macOS / Linux、打包后的应用中验证。

## 验收

```bash
npm run typecheck
npm run test:fast
npm run test:e2e
# 复测：先构建主进程
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test tests/sqlite-p3a.test.mjs
node --import ./tests/register-electron-stub.mjs scripts/sqlite-p3a-bench.mjs
# Electron 45 内置 Node 24（PowerShell；必须经管道输出，否则不会等待进程结束）
$env:ELECTRON_RUN_AS_NODE='1'; & ./node_modules/electron/dist/electron.exe --import ./tests/register-electron-stub.mjs --test tests/sqlite-p3a.test.mjs 2>&1 | Out-File p3a.txt
```

`tests/sqlite-p3a.test.mjs`（11 项）覆盖：默认 Workstream 固定不可删、只能有一个；P2 会话创建占位 Workstream 并可被正式创建；缺少 P3A 列的库以 `INCOMPATIBLE` 拒绝；枚举镜像与源类型一致。并发分配：同一端口 `Promise.all` 与 4 个 `worker_threads` 各自独立连接同一 WAL 库并发建 200 个任务，任务号与 Board 序号恰为 1..200。约 35 种非法枚举、跨 Workstream 引用（仓库、Agent、Swarm、任务、AskUser 提问者与替代卡）均以 `CONSTRAINT` 拒绝，行数、计数器与修订号不变，所有合法枚举值都能写入。任务 CAS、软删除不复用编号、回执重放与参数不同的回执冲突。事务中途失败（`createWorkstream` 后段 Board 失败、`COMMIT` 时延迟外键失败、任务 Board 失败、AskUser 替代回滚）不留下任何行、计数器、回执或修订号。Board / 任务 / AskUser 键集分页不重不漏，`EXPLAIN QUERY PLAN` 均为索引搜索（无 `TEMP B-TREE`、无全表扫描）。Agent 结果未知、归档/恢复（已删工作区或结果未知时拒绝）、令牌一次性与测量比对、Orchestrator 只能由人解除、结果未知时拒绝运行、handle 唯一。删除用过的 Workstream（未关闭会话拒绝、已关闭会话改挂默认、子 Agent 时间线级联）。已解绑仓库不能再被 Agent / 任务引用、占位转正的排序与默认拒绝、按状态筛选时 `includeDeleted` 生效、未知补丁字段拒绝、丢弃未发布意图不改修订号。AskUser 替代、单次结算、只有提问者能撤回。Shared Space：意图先于字节、CAS、路径拒绝、外部修改保留双方、崩溃 A–D（已发布未提交、未发布、他人先写、改名中途）与孤立暂存文件的恢复、二进制正文、评论、发布后存储不可用时意图与暂存字节保留并由恢复补完；`abortSharedWrite` 失败一次（同次写入内重试）或两次（重启恢复）后冲突副本仍被记录、没有孤立副本；新旧内容相同的写入崩溃后按未变化取消。

`scripts/sqlite-p3a-bench.mjs`（本机 Windows；一个 Workstream 10,000 条 Board 事件与 1,000 个任务，另一个 Workstream 5,000 条事件作干扰；1,000 张 AskUser 卡，其中 1/4 已回答；全部经 Worker 端口计时，单位 ms）：

| 指标 | 系统 Node 26.12.1 P50 / P95 | Electron 45 Node 24.22.2 P50 / P95 |
| --- | --- | --- |
| 建任务（含 Board 事件，1,000 次） | 0.52 / 0.69 | 0.50 / 0.74 |
| 追加 Board 事件（9,000 次） | 0.47 / 0.87 | 0.43 / 0.72 |
| 新增 AskUser（1,000 次） | 0.45 / 0.75 | 0.47 / 0.67 |
| Board 最新 50 条（200 次） | 0.34 / 0.54 | 0.17 / 0.23 |
| Board 第 5,000 条之前 50 条 | 0.35 / 0.61 | 0.18 / 0.23 |
| Board 第 9,000 条之后 50 条 | 0.34 / 0.58 | 0.18 / 0.21 |
| 任务首页 50 个 | 0.54 / 1.82 | 0.24 / 0.33 |
| 未完成任务首页 50 个 | 0.57 / 0.83 | 0.50 / 1.15 |
| 待答 AskUser 首页 50 张 | 0.42 / 0.94 | 0.37 / 0.63 |
| 从最新到最旧翻完 10,000 条（200 页） | 79 ms 合计 | 75 ms 合计 |
| Shared Space 写入 1 KB（50 次） | 4.46 / 10.79 | 6.60 / 23.20 |
| Shared Space 写入 1 MB（20 次） | 7.07 / 9.48 | 23.53 / 27.89 |

数据取自复核修复后的最终代码。计划 §8.1 目标（首屏 50 条 P95 < 30 ms）在两种运行时下均满足，最慢的首页 P95 为 1.82 ms；各读取的单次最大值不超过 11.5 ms。复核前的一次运行中出现过一次 31 ms 的单次最大值（系统 Node，Board 中段页），推测为 WAL 检查点或 GC，之后未再出现。各次运行之间有明显的机器噪声（同一指标可相差 2 倍）。`runtime.db` 约 3.5 MiB。查询计划：

```
board 最新/之前:  SEARCH board_events USING PRIMARY KEY (workstream_id=? AND seq<?)
board 之后:       SEARCH board_events USING PRIMARY KEY (workstream_id=? AND seq>?)
任务:             SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 (workstream_id=? AND number>?)
任务按状态:       同上 + LIST SUBQUERY (json_each) + BLOOM FILTER
待答 AskUser:     SEARCH ask_user_items USING INDEX ask_user_status (workstream_id=? AND status=? AND (created_at,id)>(?,?))
```

本地结果（Windows，复核修复后）：`npm run typecheck` 通过；`npm run test:fast` 994 项，988 通过、0 失败、6 跳过（P2 基线 983 项 + P3A 11 项）；`npm run test:e2e` 7 项全部通过；SQLite P0–P3A + 分页模型专项 73/73 在系统 Node 26.12.1 与 Electron 45.3.1 内置 Node 24.22.2 下均通过。新增与改写的 P3A 用例在修复前的代码（`09868cd`）上有 4 项失败，修复后全部通过。

## 复核修复记录（第一轮）

- **删除用过的 Workstream**：原实现只要有任何会话行（含已关闭的 Orchestrator 对话和子 Agent 时间线）就永久拒绝删除。现只在有未关闭的直接会话时拒绝；已关闭的直接会话改挂默认 Workstream，子 Agent / Swarm 成员时间线随删。
- **冲突副本指针丢失**：原冲突副本名含当前时间，副本移动后 `abortSharedWrite` 失败会让重试与恢复都找不到副本并记录 `conflictCopy: null`、留下孤立文件。现副本名由意图（创建时间 + ID）决定，重试与恢复复用已移动的副本。
- **I4 与归档绕过**：`restoreAgent` 拒绝已删工作区和结果未知的 Agent；`issueOutcomeInspection` 与令牌清除拒绝 Orchestrator；令牌不符或测量变化时提交销毁检查记录（不再因回滚保住旧令牌）；结果未知时拒绝改为 `running` / `pending`，并在 DDL 中要求结果未知的 Agent 处于空闲；`markOutcomeUnknown` 与 JSON 存储一样置为空闲。
- **发布前硬链接探测与相同内容恢复**：替换已有文档前先探测硬链接，避免原文件被移到 `.aha-guarded` 后无法放回；新旧内容相同的写入崩溃后不再被误判为已发布。
- **其他**：已解绑仓库不能再被 Agent / 任务引用；占位转正写入排序位置并拒绝设为默认；`listTasks` 按状态筛选时 `includeDeleted` 生效；丢弃未发布意图不再递增修订号；强制归档未给原因时保留 `last_error` 并丢弃检查令牌；`updateWorkstream` 拒绝未知字段（含 `autonomy` 子字段）。

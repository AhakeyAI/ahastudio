# SQLite 存储、检索与恢复契约

本文档整合了 AhaStudio SQLite Profile 架构（原 P0–P6 阶段实现）的现行目录布局、数据库 Schema、投递与崩溃恢复、全文检索、整组备份恢复及 Schema 升级合同。生产环境当前版本为 **Schema v2**。

---

## 1. 数据目录边界与身份

`<userData>` 由 `electron/app-identity.ts` 在读取任何数据与获取单实例锁之前确定：

- **安装版**：系统应用数据目录下的 `AhaStudio`（Windows `%APPDATA%\AhaStudio`、macOS `~/Library/Application Support/AhaStudio`、Linux `$XDG_CONFIG_HOME/AhaStudio` 或 `~/.config/AhaStudio`）；
- **开发态**：同级 `AhaStudio-dev`，与安装版隔离；
- **显式指定**：启动参数 `--user-data-dir` 或测试夹具先行的 `app.setPath('userData')` 优先。

`electron/app-paths.ts` 是唯一路径映射，严格区分 **Profile 业务资产** 与 **本机运行态文件**：

```text
<userData>/
├── profiles/default/               # 权威业务 Profile（整组备份范围见 §6）
│   ├── profile.json                # Profile ID、生命周期状态、权威库 ID 与升级元数据
│   ├── .profile.lock.db            # BEGIN IMMEDIATE 单实例互斥锁（不含业务数据，不进备份）
│   ├── app-state.db                # 应用设置、布局、密文凭据、工作树信任、记忆元数据与历史
│   ├── runtime.db                  # 会话、完整时间线、Workstream/Swarm、任务、看板、投递账本
│   ├── search.db                   # 可丢弃重建的 FTS5 全文索引（不进备份）
│   ├── caches/                     # 可重建缓存（如 model-catalog.db，不进备份）
│   ├── memory/                     # Markdown 自动记忆（USER_MEMORY.md、<projectId>/MEMORY.md 等）
│   ├── attachments/                # 应用托管的附件字节
│   ├── shared-space/               # Workstream 共享文档正文（<workstreamId>/<path>）
│   ├── backups/                    # 整组备份代与 manifest.json
│   ├── bootstrap/                  # 可丢弃首帧小缓存
│   └── upgrade/                    # 升级前备份与回滚保留的 failed-*
└── runtime/                        # 本机每次运行的非 Profile 文件（不进备份）
    ├── session-data/               # Chromium session data
    ├── terminal-daemon/            # 终端守护进程端点与状态
    ├── agent-runtime/              # 运行期 MCP 代理与启动脚本
    ├── local-tools.json            # 本机 CLI / Node / Git 路径选择
    ├── terminal-scripts/           # 临时登录/安装终端脚本
    ├── app-update-state.json       # 最近一次应用更新尝试状态
    ├── logs/                       # 滚动脱敏日志与 crash-breadcrumbs.jsonl
    ├── crash-dumps/                # 本地 Crashpad 转储（不上传）
    ├── gpu-health.json             # GPU 异常退出与软件渲染选择
    ├── agent-hook-endpoint.json    # Hook 环回端口发现
    ├── .gpu-init-marker            # GPU 启动探测标记
    └── orchestration-pane.key      # 终端窗格密钥
```

### 旧文件零触碰红线

AhaStudio **绝不读取、写入、迁移、`stat` 或删除**退休版本遗留在 `<userData>` 下的旧业务文件（包括 `orchestration-state.json`、`brain.json`、`swarm-state.json`、`agent-sessions.json`、`workspace-state.json`、`sqlite-preview` 等），也不存在 JSON 双写或回退开关。`scripts/check-architecture.mjs` 禁止退休模块与文件名回归；`tests/helpers/legacy-access-sentinel.cjs` 在主线程及所有嵌套 Worker 中拦截并验证零访问。

---

## 2. Worker 隔离与连接契约

持久化内核位于 `electron/persistence/sqlite/`，基于 Node 内置 `node:sqlite`，不引入 ORM 或额外原生 SQLite 模块：

- **唯一入口**：主进程仅通过 `openProfile(directory)`（`sqlite/client.ts`）暴露的类型化异步端口（`profile.appState`、`profile.history`、`profile.orchestration`、`profile.delivery`）访问数据库；`check:arch` 禁止主线程直接导入 `node:sqlite`，也不允许通过 IPC 传递数据库路径或原始 SQL。
- **进程与线程模型**：
  - 权威写 Worker（`worker.ts`）串行持有 `app-state.db` 与 `runtime.db` 的写连接，内部以 `BEGIN IMMEDIATE` 执行同步领域命令；事务回调内禁止 `await`、启动子进程、网络请求或业务文件写入。
  - 全文检索 Worker（`search-worker.ts`）仅由 `profile.startSearch()` 在持有 Profile 排他锁且可写时启动，对两库以 WAL `query_only` 只读连接消费增量变更，独立写入 `search.db`。
- **连接加固**：权威库新建时启用 `auto_vacuum=INCREMENTAL`、WAL、`synchronous=FULL`、`foreign_keys=ON`、`mmap_size=0`、`checkpoint_fullfsync` 与有界锁等待；POSIX 目录权限 `0700`、文件 `0600`。
- **只读与高版本探测**：干净库以 `immutable=1` 探测；存在非空 WAL/日志时复制到私有临时目录后再判读，避免遗漏未 checkpoint 提交且不修改原库。遇到未知更高版本时返回只读诊断状态，不启动任何业务或恢复写入。
- **失败熔断**：编排持久化写入失败后会熔断后续写操作并在界面展示 `persistenceHealth`（`write_failed`），只读查询仍可排空查看已提交状态，防止内存与磁盘长期分叉。

---

## 3. 数据库表模型

所有业务表均启用 `STRICT` 与外键/枚举约束，时间戳统一为 UTC 毫秒。

### 3.1 `app-state.db`（`electron/persistence/sqlite/app-state.ts`）

| 表 | 职责与核心约束 |
| --- | --- |
| `state_documents` / `state_document_parts` | 设置、工作区布局（按窗口分片 + `ordinal`）、记忆日志水位（`memory:journal`）、抢救状态（`memory:salvage:<projectId>`）与单个 Workstream 的模型设置（`agent-models:<workstreamId>`，包含被暂停和被人换过模型的子 Agent）和目标（`objective:<workstreamId>`），后两者随 Workstream 删除，支持 `(domain, revision)` CAS |
| `app_secrets` | 系统 `safeStorage` 密文凭据（如语音密钥）；拒绝明文降级与 Linux `basic_text` |
| `worktree_setups` | 每仓库工作树初始化脚本，以规范化 `commonDir` 为键，保存命令、修订号与 `trusted_head`（每次修改撤销旧信任） |
| `memory_projects` | 项目 UUID 与 Git `commonDir`、文件系统身份绑定（同一仓库所有 Worktree 共享） |
| `memory_history` | Auto Memory 完整变更历史（按 `(scope, seq)` 倒序分页读，不按时间或条数裁剪；含脱敏凭据的行不可撤回） |
| `file_operations` | Markdown 记忆文件发布意图（旧/新 SHA-256、历史与 salvage 联动，用于崩溃后按磁盘字节对账） |
| `memory_tidy_up_state` / `memory_tidy_up_runs` | 定期记忆整理水位、连续失败计数（连续 10 次自动停用）与历史运行记录 |
| `search_changes` | 事务内由触发器写入的增量检索变更流（定期按游标窗口收缩，不影响业务数据） |

另有可丢弃的派生库 `caches/model-catalog.db`（缓存各 CLI 模型目录，损坏或不兼容时仅重建该库）。

### 3.2 `runtime.db`

由三个 Worker 私有模块共同维护：

1. **会话与时间线（`runtime-sessions.ts`）**：
   - `agent_sessions`：直接会话（`direct`）、Workstream 子 Agent（`workstream-agent`）与 Swarm 成员（`swarm-member`）的时间线主表，外键归属 `workstreams`（无上限，不再截断旧会话）。
   - `agent_provider_identities`：Provider 线程身份与递增 `epoch`（跨 CLI 交接、Rollover、`/clear` 时保留旧身份，支持按 `(provider, thread_id)` 反查）。
   - `session_turns` / `session_items` / `session_blobs`：按稳定 `ordinal` 存储轮次、实时上限内过程项与按 64K 字符分片的完整大文本（命令/工具输出、推理、消息、Diff、超长用户输入）。
   - `session_attachment_claims`：会话附件引用声明；会话关闭且释放后超过 24 小时宽限期由 `attachment-gc.ts` 回收。
2. **Workstream 与 Swarm 编排（`runtime-orchestration.ts`）**：
   - `workstreams`、`workstream_app_meta`、`workstream_repos`、`swarms`、`workstream_agents`、`tasks`、`board_events`（`WITHOUT ROWID`，无条数上限）、`ask_user_items`、`shared_space_docs`、`shared_space_comments`、`file_operations`、`domain_revisions`。
   - 全部跨表引用均采用 `(workstream_id, ...)` 复合外键，杜绝跨 Workstream 串引；默认 Workstream 受触发器保护不可删除；I4 未知结果标记与检查令牌受 `CHECK` 约束保护。
3. **投递账本与恢复（`runtime-delivery.ts`）**：
   - `mutation_receipts`：MCP 写操作幂等收据（`pending` / `completed` / `failed`）。
   - `system_wakes`：协调者与子 Agent（`task-agent:<id>`）持久化唤醒队列（`queued` / `sending` / `accepted` / `confirmed` / `unknown` / `dropped`）。
   - `outbox`：外部副作用账本（`cli-launch` / `cli-turn` / `cli-steer` / `git-action` / `shared-space-write`），配合触发器自动镜像 Git WAL 与 Shared Space `file_operations`。
   - `search_changes`：供 `search-worker.ts` 消费的增量检索游标表。

---

## 4. 时间线分页、背压与文件发布

### 4.1 持久化时间线与流式背压

- `TimelineJournal`（`electron/agent-runtime/timeline-journal.ts`）对所有会话与子 Agent 时间线做合批落盘（100ms / 512 项 / 4 MiB），轮次结束立即刷盘，写入前经过密钥脱敏（含 16K 滚动窗口防跨分片泄漏）。
- **背压**：排队与在途估算达 **8 MiB** 时暂停 Codex 与 JSONL 驱动 stdout，降至 **4 MiB** 后恢复，防止高速输出耗尽内存。
- **分页读**：首次打开时间线通过 `agent-sessions:timeline-page` 读取最新一页（≤ 50 轮 / ~1 MiB），超大单轮支持 `beforeItem` 轮内翻页；完整大文本经 `agent-sessions:timeline-text` 按 256K 分片按需展开。
- **写失败可见性**：直接会话持久化失败时展示横幅并拒绝新消息/新建会话，恢复后幂等补写；退出前排空队列并报告未落盘项。

### 4.2 Shared Space 与 Memory 文件发布协议

Shared Space 正文（`electron/persistence/sqlite-shared-space.ts`）与 Memory Markdown 文件均采用**三步文件意图发布**，文件 IO 绝不放在 SQLite 事务内：

1. 事务内校验路径安全与 CAS 版本并写入 `file_operations`（`pending`，含前后 SHA-256）；
2. 主进程将新字节写入暂存文件并 fsync，使用同卷硬链接与 `<file>.aha-guarded` 原子替换（拒绝符号链接，替换前复核旧哈希）；
3. 事务内推进版本/历史并清除意图。若中途崩溃，启动恢复**严格按磁盘实际字节哈希判断**：等于新哈希则补结算、等于旧哈希则取消意图、均不匹配则视为外部修改并保留磁盘文件（Shared Space 另存冲突副本至 `.conflicts/`，Memory 提示人工选择继续暂停或保留现状）。

---

## 5. 投递幂等与崩溃对账

由 `runtime-delivery.ts` 与 `workstream/runtime-delivery-ledger.ts` 实现：

- **MCP 幂等**：`agent-mcp-server.cjs` 为每次 `tools/call` 生成 `x-aha-mutation-id`（允许客户端在 `_meta["aha/mutationId"]` 传入）并在 30 秒重试窗内复用；宿主 `mutation-guard.ts` 对同键同参重放原结果、同键异参返回 `409 mutation_conflict`、仍为 `pending` 返回 `409 mutation_outcome_unknown` 且绝不二次执行。
- **启动对账**：启动时先于 `store.load()` 运行 `recoverDelivery`（推进 `delivery-epoch`，将上一代 `sending` 的 Wake/Outbox 标为 `unknown`、挂起对应 Agent 派发、标记待人工核查）；Shared Space 与 Git WAL 恢复完成后运行 `sweepDelivery` 结算残留验证项。人工在 UI 审核未知调用（`delivery:resolve-review`）仅标记 `resolved`，永不自动重发。
- **保留策略**：`recoverDelivery` 与每小时定时任务清理超过 30 天（`DELIVERY_RETENTION_MS`）的已结 Wake（`confirmed`/`dropped`/`accepted`）与已结 Outbox（`acked`/`failed`/`cancelled`），以及过期的收据（已结 7 天、`pending` 30 天）；开放行、所有 `unknown` 行与最新 Wake（用于序号分配）永久保留。

---

## 6. 全文检索（`search.db`）

- 界面入口位于主窗口「全局搜索」（`ProfileSearchDialog`），经本人专属 `profile-search:*` IPC 查询与维护（支持重建索引与清理模型目录缓存），不向 Agent / MCP 开放。
- 索引范围：非系统 Prompt、用户/助手消息正文、任务标题与备注、Board 摘要、Memory 与 Shared Space 文本；**不索引**设置、`app_secrets`、附件、原始工具参数与命令输出。
- 分词策略：`unicode61`（含路径/驼峰拆词与汉字一/二元词）+ 连续三字以上 `trigram`，支持取消令牌；每次命中均回源复核可见性（排除已关闭会话、已删除/占位 Workstream、已软删任务与过期正文）并执行凭据脱敏。
- 资源保护：可用磁盘低于 256 MiB 或权威库遇 `DISK_FULL` / `IO` / `PERMISSION` / `CORRUPT` 时自动暂停索引与缓存写入，不删除业务数据或备份。

---

## 7. 整组备份、恢复与 Schema 升级

### 7.1 整组备份与恢复（`electron/persistence/profile-backup.ts`）

- **备份内容**：静默暂停写入口并排空队列后，在 Worker 单命令内备份两库（转为 `DELETE` 日志并跑 `quick_check` / `foreign_key_check` / 写入 `restore-pending` 标记），复制并逐文件比对哈希 `memory/`、`shared-space/`、`attachments/`，发布 `manifest.json`。默认保留 5 个完整代。**不包含** `search.db`、`caches/`、Git 工作树/仓库及各 CLI 自身会话历史。
- **恢复与防复活**：`ProfileBackupSection`（全局搜索对话框的「存储」区域）提供立即备份、查看完整/不完整代、恢复并重启与未知调用审核。恢复先在 `profiles/.restore-<id>` 完整验签，重启后由 `applyPendingRestore` 原子重命名切换，原目录保留为 `default.before-restore-*`。首次打开带 `restore-pending` 的恢复 Profile 时，自动丢弃排队 Wake、取消待发 Outbox、清空一次性 `ackToken` 与 Swarm `grants`、暂停全部 Git 集成，防止旧授权复活。

### 7.2 Schema v1 → vN 升级合同（`sqlite/upgrade.ts`）

生产环境当前为 `SCHEMA_VERSION = 2`。v1 → v2 为 `workstream_agents` 增加远端设备、来源、任务、执行尝试、撤权和去重字段。远端成员不走本机排队和进程恢复。设备状态与目录分别使用 `app-state.db` 的 `collaboration:devices`、`collaboration:storage` 文档，按版本独立写入。两库之间没有原子提交，派发必须先持久化成员，再按来源和请求标识核对回执。

生成独立快照时，仅在副本中将两份协作文档移到 `recovery:collaboration:<代次>:devices|storage`。恢复的旧凭据、任务和路径不再自动生效。主进程可用 `readCollaborationRecovery(代次)` 只读核对原记录，代次从 1 开始。设置界面仅显示隔离记录组数。

未来新增迁移步骤时遵守以下合同：

1. 升级前在同一 Worker 中对两库制作可校验的整组备份至 `upgrade/v<from>-<uuid>/`，并将 `profile.json` 置为 `upgrading`；
2. 每库、每版本在独立同步 `BEGIN IMMEDIATE` 事务中执行迁移、更新 `user_version` 并校验；
3. 任一步失败返回 `UPGRADE_FAILED` 且不启动服务，下次可断点续升或整组回滚（失败库移入 `upgrade/failed-<uuid>/` 保留诊断，随后退出提示使用旧版）；
4. 更高版本或目标版本更高的未完成升级保持整组只读、零副作用。

### 7.3 启动诊断与恢复（`electron/persistence/profile-startup.ts`）

- **空 Profile**：弹出选择「新建工作区 / 从备份恢复… / 退出」，确认前不建库。
- **已初始化 Profile 缺库**：缺任一权威库报 `MISSING` 并拒绝启动，绝不建空库覆盖。
- **损坏 / 锁冲突 / 磁盘满 / 打开后加载失败**：展示具体原因，提供重试、从备份恢复、打开数据目录或导出只读诊断副本，所有破坏性确认默认聚焦「取消」。

---

## 8. 专项测试与冒烟命令

```bash
# 单元与集成回归（先构建主进程）
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs

# 性能基准
node --import ./tests/register-electron-stub.mjs scripts/sqlite-p2-bench.mjs 10 100
node --import ./tests/register-electron-stub.mjs scripts/sqlite-p3a-bench.mjs
node scripts/sqlite-p5-bench.mjs

# 真实 Electron 进程冒烟（注意取消 ELECTRON_RUN_AS_NODE）
node scripts/sqlite-p1-smoke.mjs
node scripts/sqlite-p3b-smoke.cjs
node scripts/sqlite-p4-smoke.cjs
node scripts/sqlite-p5-smoke.mjs

# Windows app.asar 打包冒烟（需先 npm run build && npx electron-builder --win dir --x64 --publish never）
node scripts/sqlite-p6-packaged-smoke.mjs
```

# SQLite P0：持久化契约与验收

第二轮复核基线 `main@0aa03df`。本阶段只交付可独立验证的内核，不从 `electron/main.ts` 打开真实用户目录。P1–P6 之前只使用临时 Profile。不要将 P0 的空业务表当作生产格式，也不要让现有服务同时写入两个后端。

## 接口与边界

- 唯一入口 `electron/persistence/sqlite/client.ts`：`await openProfile(absoluteDirectory[, snapshotDirectory])`。目录由可信宿主选择，必须是专属、本地、非共享位置，POSIX 已有目录须为 0700；Windows 沿用父目录 ACL（现有 `grantDirAcl` 是空实现，并非额外加固）。禁止从 IPC 接收路径或 SQL。
- P0 一个 Worker 串行操作两个库，没有跨库 SQL 事务。`profile.json` 固定 `profileId`、`ids` 以及 `initializing → ready` 或 `restoring → ready`。Profile 内 `.profile.lock.db` 只持有 `BEGIN IMMEDIATE` 互斥锁，不含业务数据，不随备份复制。不要在使用中移动 Profile 或删除锁文件。新建库在建表前设置 `auto_vacuum=INCREMENTAL`；已有库不自动执行 `VACUUM`。写连接开启 `checkpoint_fullfsync`，POSIX 目录 0700，文件 0600。
- `schema_meta(singleton, profile_id, db_kind, db_id)` 和 `user_version=1` 识别库；`runtime.db` 先建 `workstreams(id,title,is_default,status)` 和唯一默认记录。首次正式发布前完成其余 v1 表。未来升级须先备份再引入逐版本迁移；当前只接受 v1，较低或无法判读的版本报错，较高版本只返回 `readOnly: true`，不提供写操作或自动恢复。
- 干净库用 `immutable=1` 探测，不创建侧车。存在非空 WAL 或回滚日志时，先在私有临时目录复制主库和日志并交给 SQLite 判读，以免漏掉未 checkpoint 的提交；需预留最大单库加日志的临时空间。遇到未知新版时不访问该库的业务表，但仍检查另一库，缺库或损坏优先报错；完成诊断后释放锁。临时副本清理失败会重试，最终失败告警，不覆盖探测结果。P2 大会话落地前，需测量跨盘复制和 `/tmp` 容量不足场景，评估同盘暂存或减少复制。`readOnly` 仅表示诊断模式，不保留可查询连接。
- `snapshot(newDirectory)` 逐库 `backup()` 后转换为 `journal_mode=DELETE`，只允许两个自包含 DB、`profile.json` 和最后发布的 `snapshot.json`。清单严格校验前三个文件的 SHA-256，不接受侧车、额外文件或旧 P0 试验快照。哈希不提供来源认证，只恢复可信快照。此阶段不包括外部资产及备份轮转。
- 恢复先验证来源再建目标。空目标进入 `restoring`，写入原始摘要；临时文件校验后逐个原子发布，再切 `ready`。中断后正常打开返回 `RESTORE_REQUIRED`，用同一快照重试，复核已发布文件后只补缺项。初始化和恢复都不覆盖现有库，未完成的快照不可恢复。
- 失败按 `errors.ts` 中 `StorageCode` 分支，例如 `BUSY`、`PERMISSION`、`DISK_FULL`、`INCOMPATIBLE`、`CORRUPT`、`INVALID_SNAPSHOT`。底层 `nativeCode` 和 `errcode` 供诊断。不得把打开失败解释成允许重建用户数据。`await close()` 逐库尝试 checkpoint（锁等待 250 ms）并独立释放句柄。默认 10 秒超时返回 `CLOSE_TIMEOUT`、列出未完成命令并请求终止 Worker，不能视为已确认退出或已排空。
- `probe()` 用 TEMP 表验证安全整数、事务、FTS5、fts5vocab；`trigram` 对应「数据库」，不支持 1–2 字 MATCH。`shortQuery` 单独验证 `instr(text, ?) > 0` 命中「迁移」。P5 短词检索先限定授权范围与候选数量，再做字面子串匹配，截断时提示范围；P0 不声称已达到检索召回率或延迟目标。

## 数据模型冻结清单

字段与枚举的源码依据：`electron/workstream/workstream-types.ts`、`electron/swarm/swarm-types.ts`、`electron/orchestration/worker-timeline.ts` 和 `agent-session-manager.ts`。下表为后续阶段的最低保真要求，未列字段不能默认丢弃。业务时间统一 UTC 毫秒，序号无损传输。每阶段新增表必须补全编解码往返与约束测试。

| 域 / 目标阶段 | 关键身份、字段和合法状态 |
| --- | --- |
| 应用 P1 | 设置按 `(domain,revision)` CAS；布局 `(domain,part_key,ordinal)`；密文隔离；仓库配置保存 `commonDir/trustedHead/revision`，不推断历史信任 |
| 记忆 P1 | `projectId/commonDir/isolated`，历史按 `scopeKey/createdAt/id`，保留 `undoable/redacted/undoneAt`、受保护行与整理失败计数 |
| 会话 P2 | `sessionId/workstreamId/agentId/swarmId/cliId/epoch`；Provider 身份按服务、账户、CLI 与线程定位，保留旧映射；普通会话属于默认 Workstream |
| 时间线 P2 | `sessionId/epoch/turn.key` 为本地唯一键，`dispatchId` 可重复，`turnId` 可空；保留 `generation/origin/freshContext/commandKind/usage`。Turn：`running/completed/interrupted/failed`；Item：`running/completed/failed/declined`。Item 按 Turn 内 ID 去重，排序键独立，大输出与附件引用分离 |
| Workstream P3A | `active/paused/archived`；补 `goal/hostId/repos/primaryRepoId/orchestratorAgentId/orchestratorCwd/autonomy/nextTaskNumber/nextBoardSeq`；默认记录不可删除 |
| 任务、Board、问答 P3A | 任务号及 Board `seq` 各自在 Workstream 内唯一；保留任务字段、链接、软删、版本和 `todo/in_progress/in_review/done/canceled`；问答 `pending/answered/superseded/dismissed/withdrawn`；共享文档含版本、哈希、评论 |
| Agent P3B | `orchestrator/task-agent/swarm-member/listener`；`idle/pending/running`；独立保存 `waitingOn`、归档、`handle`、`readOnly`、`policyCap`、`workspaceMode=worktree/inherit/none`、分支所有权、mesh、结果未知及检查证据 |
| Swarm P3B | `swarm/teamwork`；`scoping/executing/completed`；成员 `working/waiting/stopped/killed`，不同于 Agent 状态；保存 coordinator、计划本人确认、成员上限、channels、budget、seenSeq |
| 投递 P4 | `callerScope/mutationId/action/argsDigest`、收据与过期窗口；Wake 保存 queueKey、目标 generation、领取期限、attempt、ACK；Outbox 记录意图、外部定位符、可核查结果和未知状态 |

## 命令事务清单

| 命令 | 单次提交的最小集合 | 事务外动作及恢复 |
| --- | --- | --- |
| 更新设置 / 布局 | `app-state` 域 CAS、变更分片、revision | 提交后推送；授权仍按最新上限核验 |
| Memory / Space 文件发布 | 所属库先提交意图与预期哈希，发布后另一次提交引用、历史、完成状态 | 同目录 CAS；冲突不覆盖，按哈希续作 |
| 创建编排 / 成员 | `runtime` 中归属、Agent、Session、Board、收据和启动意图 | 提交后启动；再绑定 Provider ID；未知结果不重启 |
| 写时间线 / 切换上下文 | Turn、Item、BLOB 引用、timeline revision；切换时保留旧 epoch 和身份 | 最终状态确认前排空流式队列；分页读新快照 |
| 建任务 / 发布 Board / 回答问题 | 计数器、目标行、版本、相关 Board、Wake、收据 | 冲突整组回滚，提交后通知 |
| Handoff / Rollover / 中断 | 记录切换意图与 generation；确认退出后另一次提交绑定与状态 | `writer-fence.ts` 的 OS 退出证据不可用数据库状态代替；结果未知禁止盲重派 |
| MCP 写 / Wake | 权限与本人来源校验后，同事务提交变更、收据、投递意图 | ACK 丢失时按 ID 对账，不能证实时转人工；Git 按 D7.1 受控交付，副作用之前持久化 WAL，禁止恢复时盲目重放 |

## 验证与后续测量基线

```bash
npm run typecheck
npm run test:fast
# 单独复测
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p0*.test.mjs
# 真实 Electron 主进程 + Worker，在仓库根目录执行
unset ELECTRON_RUN_AS_NODE
node_modules/.bin/electron scripts/sqlite-electron-probe.mjs
```

本机 Windows / i7-12700H，系统 Node 26.12.1 / SQLite 3.54.0，Electron 45.3.1 内置 Node 24.22.2 / SQLite 3.53.4。Electron 的 Node 模式不替代 CI 独立 Node 24。用本地临时文件，不读取用户数据。P0 覆盖未 checkpoint 的真实 WAL 强杀、第二库发布 ENOSPC、关闭故障、超时和初始化断点，不等于断电测试。另用含 `dist-electron/`、`node_modules/zod`、探针入口的最小 `app.asar` 在 Windows Electron 45.3.1 验证了 Worker 加载、备份与恢复；未验证完整安装包、macOS、Linux 或独立 Node 24 CI。

P2/P5 可复现实验约定：固定种子 `0xA1A0`，10/100 MiB 同构历史、10 万消息、1 万 Board、1 千任务；记录机器、运行时和存储介质。冷启动为新进程首次读取（不称清空 OS 缓存），暖测预热 10 次后测 100 次；对照无并发及 4 个流式会话与索引重建并发。记录端到端与 SQL 分项 P50/P95、峰值 RSS、事件循环延迟、队列字节与 WAL 峰值。首屏上限 50 Turn / 1 MiB；暖索引普通查询前 50 条 SQL P95 目标 <30 ms。未接业务前不报告模拟收益。

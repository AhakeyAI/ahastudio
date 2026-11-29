# AhaStudio 编排模块演进规划 v8：可靠性地基、验证门与执行优化（`main @ 9e11b71`）

> **定位**：v7（[`orchestration-upgrade-roadmap.md`](./orchestration-upgrade-roadmap.md)）的 Stage 0–4 已全部合入，v7 保留为历史记录，本文接棒。
> v7 解决的是"协作能跑通、能自愈、能续接"；v8 解决三件事：**状态不会丢**、**合入的东西确实被验证过**、**执行更省更快**。
>
> **依据与局限**：
> - 仓库实地读码，`main @ 9e11b71`，2026-11-29（含 PR #13–#34）。**只做了静态阅读，没有运行测试**。
> - Orca 一侧只读了目录结构和抽样文件（`src/main/runtime/orchestration/`），没有通读，对比结论以此为限。
> - 标注"待核实"的条目是读码时没有确认的事实，见 §10，动手前先确认。

---

## 1. 基线

### 1.1 已完成与在途

- **已合入**：v7 的 Stage 0 / 1A / 1B / 2A / 2B / 3A / 3B-1 / 3B-2a / 3B-2b / 3C-a / 3C-b / 4B / 4C，以及 #32（清理人工处置）、#33（audit-p1）。
- **在途（未提交）**：`fix/orchestration-audit-p2` worktree，内容是
  - 幂等扩展到 `delegate-task` / `role-message` / `role-manage`，`RequestReceipts` 支持中止和 `shouldCache`；
  - `scripts/check-architecture.mjs` + `tests/architecture-boundaries.test.mjs`（子服务/子 Store 仅类型导入）；
  - 会话视图的休眠/常驻徽标。

  v8 的 5C、5E 以它为起点，**不重复实现**。先把它提交合入。

### 1.2 关键文件体量（`9e11b71`）

| 文件 | 行数 | 对比 v7 基线 |
| --- | --- | --- |
| `electron/orchestration/orchestration-service.ts` | 5,147 | 5,032 → 5,147 |
| `electron/orchestration/worker-lifecycle-service.ts` | 3,245 | 2,580 → 3,245 |
| `electron/orchestration/orchestration-lifecycle-store.ts` | 2,363 | 2,080 → 2,363 |
| `electron/orchestration/worker-git-integration.ts` | 2,259 | 2,251 → 2,259 |
| `electron/orchestration/board-service.ts` | 1,313 | 1,116 → 1,313 |
| `electron/orchestration/integration-service.ts` | 1,312 | — |

2B 拆分之后没有体量守门，三个核心文件都在回涨。

### 1.3 当前运行参数

| 参数 | 值 | 位置 |
| --- | --- | --- |
| 启动确认超时 | 60s | `electron/main.ts` `startConfirmationTimeoutMs` |
| 心跳超时 | 300s | `heartbeatTimeoutMs` |
| 无进展提醒 | 900s | `staleWarningTimeoutMs` |
| 巡检间隔 | 15s | `staleSweepIntervalMs` |
| 停摆阈值 | 25s | `stallThresholdMs` |
| 空闲休眠 | 5 分钟 | `headlessWorkerDormancyMs` |
| 同时活跃 Worker | 8（全局） | `DEFAULT_MAX_ACTIVE_WORKERS` |
| 熔断 | 3 次失败 | `DISPATCH_CIRCUIT_BREAK_FAILURES` |
| 评审轮数上限 | 2 | `MAX_ADVERSARIAL_REVIEW_ROUNDS` |
| 消息容量 | 200 / Run，1000 总 | `orchestration-store.ts` |
| Run 容量 | 50 | 同上 |
| 观测事实 | 400 / Run，4000 总 | `orchestration-lifecycle-store.ts` |
| 幂等收据 | 500 条 / 24h，仅内存 | `request-idempotency.ts` |

这些都是经验值，目前没有数据支撑调整（见 7F）。

---

## 2. 红线

v7 §2 的 10 条全部沿用，零退化。v8 新增 4 条：

11. **状态不静默丢失**：读到无法识别的版本或损坏的状态文件时，原文件原样保留，编排进入只读降级并告知用户，绝不用空状态覆盖。
12. **验证结果绑定快照**：一条验证记录只对它的 `snapshotOid` 和当时的验证配置有效，任一变化即失效。合入与终验只认宿主执行的记录，不认 Worker 自述。
13. **宿主执行的命令必须经人授权**：验证和工作区准备命令由用户在应用侧确认，Coordinator 与 Worker 不能新增或改写被执行的命令。
14. **结果未知不重跑**：重启后发现"已开始、无结果"的写请求，返回"结果未知"交人核对，不自动重新执行。与红线 2（`unknown_acceptance` 不重发）同一原则。

---

## 3. 缺陷清单

每条带编号，§6–§8 的 PR 按编号对应。

### 3.1 流程（派发 → 执行 → 回报 → 验证 → 合入）

| 编号 | 缺陷 | 证据 | 后果 |
| --- | --- | --- | --- |
| A1 | 没有确定性验证门 | `OrchestrationTaskContext.acceptance` 是自由文本；`workerIntegrate` 的门禁只看 `reviewStatus` 和评审快照 OID | typecheck / test 是否跑过、是否通过，完全取决于 Worker 和评审者自觉 |
| A2 | `report_done` 没有结构化证据 | MCP schema 只有 `outcome / summary / verdict / findings` | 协调者只能读自述文字，无法机器判断 |
| A3 | Run 级终验只有 LLM 评审 | `runFinalizeIntegration` 只看 `runReviewStatus` | 多个 Worker 的改动合到 `aha/run/<runId>` 之后，没有人在合并结果上跑过测试 |
| A4 | 工作区没有准备步骤 | `prepareWorkerWorktreePlacement` 和 `createDetachedReviewWorktree` 只做 `git worktree add`，未发现 setup 钩子 | 新 worktree 没有依赖。评审提示词要求"运行检查来核实"，但多数项目在裸快照里跑不起来 |

A1 是整条流程最大的缺口：现在唯一的质量门是一个 LLM 评审者。

### 3.2 可靠性地基

| 编号 | 缺陷 | 证据 | 后果 |
| --- | --- | --- | --- |
| B1 | 快照没有迁移框架，版本不符即清空 | `OrchestrationStateRepository.load()` 只接受 `version === 1`；不符时主文件和 `.bak` 都判为不可读，主文件改名 `.corrupt-*` | 一旦升版本，降级安装或并行跑旧构建会让全部编排状态消失 |
| B2 | `.bak` 不是上一代 | `AtomicSnapshotWriter` 在主文件写成功后立即写入同样内容 | 只能防写一半的损坏，防不了逻辑写坏 |
| B3 | `runMutation` 无回滚 | v7 2A 已决策；回调中途抛错后内存是半更新状态，随后被落盘 | 影响面未知，需要 5B 实测 |
| B4 | 未 flush 的变更有崩溃窗口 | `persist()` 是异步合并写；全目录 `flushDurable()` 调用点约 20 处 | 结算、发帖等没有显式 flush 的路径，崩溃可能丢最近的变更 |
| B5 | 容量截断 | 见 §1.3 | 长 Run 里 `#seq` 引用可能指向已被裁掉的帖子 |
| B6 | 写盘失败和备份恢复用户不可见 | 写失败只有 `console.error`；`store.lastLoadRecovery` 只有测试在读 | 磁盘满或状态被恢复过，用户不知道 |
| B7 | 幂等收据只在内存 | `RequestReceipts` | 应用重启后同一 `requestId` 重试会再执行一次 |
| B8 | 停摆唤醒预算只在内存 | v7 1B 落地说明 | 重启后预算清零，可能再次唤醒已提醒 3 次的 Run |
| B9 | 没有结构化日志和诊断导出 | 编排目录约 33 处 `console.*`，无日志文件 | 用户报问题时没有可回溯的材料 |
| B10 | 测试缺三类 | 无崩溃点注入、无旧快照升级 fixture、无真实 CLI 冒烟；测试文件按阶段命名（`phases-6-to-11`、`phase5-fixes`） | 恢复路径的正确性靠推理；按不变量找测试困难 |
| B11 | 体量回涨无守门 | §1.2 | 2B 的拆分成果在流失 |

### 3.3 执行效率

| 编号 | 缺陷 | 证据 | 后果 |
| --- | --- | --- | --- |
| C1 | 排队只按创建时间 | `scheduleQueuedLaunches` 遍历 `listTasks()`（按 `createdAt` 排序）；任务有 `priority` 字段但不参与 | 关键路径上的任务可能排在后面 |
| C2 | 并发上限不分 CLI | `getRemainingDispatchCapacity()` 是全局计数 | 无法限制"同一 CLI 同时最多 N 个"来避开单家限额 |
| C3 | 限额不参与选人 | `workerGoalLimits` 只在内存，经 getter 暴露；`selectAgentForTask` 按亲和度、异构、空闲打分 | 可能把新任务派给刚被限额的 CLI |
| C4 | 文件所有权只靠提示词 | `coordinator-prompt.ts` 里一句"split file ownership"；`taskContext.files` 只是提示 | 并行 Worker 改同一文件要到合入时才发现 |
| C5 | 冲突后没有一步式返工 | 合入检查返回 `conflictFiles` 或"Re-review or rebase"；未发现宿主侧的同步基线操作 | 协调者要自己组织语言让 Worker 处理，容易多绕几轮 |
| C6 | 失败不分类 | `failDispatch` 一律 `failureCount + 1`，3 次熔断 | 限额、启动超时、进程崩溃、沙箱拒绝走同一条重试路径；限额会白白消耗熔断次数 |
| C7 | 评审先于验证 | 没有验证门，所以评审者可能在编译都不过的快照上花一整轮 | 浪费评审 Token，且 2 轮上限很容易耗尽 |
| C8 | 没有 Run 级用量和耗时汇总 | `WorkerTimeline` 每个 turn 有 `usage`，`run-overview.ts` 不聚合 | 不知道一个 Run 花了多少、慢在哪 |
| C9 | 没有执行指标 | 观测事实有时间戳，但没有派生的排队时长、返工次数、评审轮数 | §1.3 的阈值无从调整 |

---

## 4. 与 Orca 的差距和取舍

| 维度 | Orca | Aha | v8 取舍 |
| --- | --- | --- | --- |
| 存储 | SQLite WAL，51 版迁移，版本偏斜探测，savepoint 回滚 | 单 JSON 快照，无迁移，无回滚 | 学**迁移框架和版本偏斜处理**（5A）；不换存储引擎 |
| 幂等 | 收据持久化，`BEGIN IMMEDIATE`，区分 started / pending / completed，有恢复命令 | 内存收据 | 学**两态持久化**（5C） |
| 结局判定 | 观测按 facet 建模，可得出 `outcome_unknown` / `finished_unverified` | 事实日志只做审计 | 暂缓，见 Stage 8 |
| 诊断 | 崩溃上报、主线程卡死监测、事件循环探针 | 无 | 只做**本地日志和诊断包**（5D），不做上报服务 |
| 质量守门 | 约 30 个棘轮、`check:reliability-gates`、golden E2E、带评分的编排评测 | `check:arch` 在途 | 学**棘轮思路**（5E），数量控制在个位数 |
| 评审与合入 | 抽样范围内未见 | 不可变快照评审、异构回避、集成分支、CAS 清理 | Aha 独有，验证门（Stage 6）只能自己设计 |

不学的部分：SQLite（`node:sqlite` 在 Node 24 仍是实验 API）、联邦/远程、全量事件溯源。理由与 v7 §5 相同。

---

## 5. 推进图

```mermaid
flowchart LR
    P0["阶段 0: 合入 audit-p2"] --> S5A["5A 迁移 + 滚动备份 + 降级可见"]
    P0 --> S5B["5B 崩溃点故障注入测试台"]
    P0 --> S5E["5E 守门棘轮"]
    S5A --> S5C["5C 持久化幂等收据"]
    S5B --> S5C
    P0 --> S5D["5D 结构化日志 + 诊断包"]
    S5A --> S6A["6A 验证配置 + 工作区准备"]
    S6A --> S6B["6B 宿主验证执行器"]
    S5B --> S6B
    S6B --> S6C["6C 合入门禁 + Run 级终验"]
    S6C --> S6D["6D 回报证据 + 评审上下文"]
    S5D --> S7F["7F 指标与 Run 回顾"]
    P0 --> S7A["7A 调度: 优先级 / 按 CLI 并发 / 限额感知"]
    P0 --> S7D["7D 失败分类"]
    S6C --> S7B["7B 文件重叠预检"]
    S6C --> S7C["7C 同步基线一步化"]
    S6C --> S7E["7E 评审成本"]
    S7F -. "有数据后" .-> S8["Stage 8 按需项"]
```

5A、5B、5D、5E、7A、7D 互不依赖，可以并行。Stage 6 是主线。

---

## 6. Stage 5：可靠性地基

### 阶段 0：收尾

- 提交并合入 `fix/orchestration-audit-p2`。
- 验收：`npm run typecheck`、`npm run test:fast`、`npm run test:e2e` 全过。

### PR 5A：快照版本迁移、滚动备份、降级可见（B1 / B2 / B6）

**目标**：升级可迁移，降级不清空，持久化出问题时用户看得见。

**改动范围**
- 新增 `electron/orchestration/orchestration-state-migrations.ts`。
- `orchestration-state-repository.ts`（`load()`、健康状态）。
- `orchestration-types.ts`（`OrchestrationPersistedState.version` 改为 `number`；`OrchestrationSnapshot` 增加持久化健康字段）。
- `orchestration-service.ts` / `orchestration-http-router.ts` / `electron/ipc/orchestration.ts`（只读降级时拒绝写动作）。
- 渲染侧一个全局横幅（不属于某个 Run，所以不放进 `RunAttention`）。

**设计要点**
1. `CURRENT_VERSION` + `migrations[]`，下标即源版本，逐级执行。迁移前把原文件复制为 `orchestration-state.v<N>.json` 保留一份。
2. 读到 `version > CURRENT_VERSION`：不 hydrate、不改名、不写盘。Store 标记 `read_only: newer_snapshot`，所有写入口返回明确错误，UI 提示"状态文件来自更新的版本"。
3. JSON 损坏：沿用现有 `.corrupt-<ts>` 隔离和备份恢复，但结果要进健康字段。
4. 代际备份：每次启动成功加载后，把读到的原始内容另存为带时间戳的备份，保留最近 5 份。现有 `.bak` 行为不变。
5. 健康状态 `ok | write_failed | recovered_from_backup | read_only`，取代无人读取的 `lastLoadRecovery`。
6. **本 PR 不提升版本号**，只铺机制。规则写进 `AGENTS.md`：新增可选字段不升版本；只有旧代码读了会出错或丢语义的变更才升。原因是已发布的旧构建遇到 v2 文件仍会隔离清空，要等 5A 发布一个周期后再第一次升版本。

**验收**
- `tests/fixtures/` 下放 v1 样本（含 `resumeClaims`、`cleanupOutbox`、`observationFacts`），加载后内容等价。
- 构造一个假的 v1→v2 迁移，测试迁移、迁移前备份、迁移失败时原文件不变。
- 高版本文件启动后**字节不变**，写动作被拒绝，快照带 `read_only`。
- 注入写失败后快照带 `write_failed`，恢复后回到 `ok`。
- 备份只保留 5 份。

**验证**：`npm run typecheck && npm run test:fast`；触及 Store 持久化边界，加跑 `npm run test:e2e`。

### PR 5B：崩溃点故障注入测试台（B3 / B4 / B10）

**目标**：把"重启后不会出现第二份 Worker、不丢已结算、不重发"从推理变成测试。

**改动范围**
- 新增 `tests/helpers/crash-harness.mjs` 和 `tests/orchestration-crash-recovery.test.mjs`。
- `orchestration-state-repository.ts` 增加仅测试使用的持久化钩子（生产默认不设）。

**设计要点**
1. 钩子在 `persist()` 调度和 `flushDurable()` 前后触发，带标签。测试让钩子在指定标签第 N 次出现时抛出 `SimulatedCrash`。
2. 模拟崩溃后**丢弃 service 实例，不调用 `close()`**（`close()` 会 `flushSync`，那就不是崩溃了），再用同一目录重建。现有 `tests/orchestration-cleanup-outbox.test.mjs` 的 `restart()` 夹具是可复用的起点。
3. 写一个不变量检查器，每次重启后统一调用：
   - 每个 task 至多一个活跃 dispatch；
   - 状态迁移符合 `orchestration-lifecycle-graph.ts`；
   - 每个目录至多一个非 stale 的 `ResumeClaim`；
   - 拥有的 worktree 和分支都能在状态里找到归属；
   - 没有残留的 `claimed` 队列项；
   - `needs_reconciliation` 的 dispatch 没有被再次投递。

**场景矩阵**

| 路径 | 崩溃点 | 期望 |
| --- | --- | --- |
| 排队启动 | `claimed` 落盘后、`workerStart` 前 | 重启后 `needs_reconciliation`，不自动拉起 |
| Worker 启动 | dispatch 创建后、prompt 发出前 | 不投递第二次；状态可人工核对 |
| 回报结算 | 结算后、落盘前 | 重启后 dispatch 仍活跃；Worker 重发 `report_done` 只结算一次 |
| 单 Worker 合入 | `IntegrationIntent` 落盘后，Git 发布前 / 发布后 | `recoverGitPublications` 收敛到唯一结果 |
| Run 收尾 | 同上 | 同上，`finalizedBatches` 不重复 |
| 跨 CLI 接力 | `pending` 落盘后、`active` 前 | `needs_attention`，没有第二份 Worker |
| 休眠复活 | claim 落盘后、进程启动前 | claim 变 `stale`，确认进程已退出后才放行 |
| 清理 | 已有用例 | 并入本测试台 |
| `runMutation` | 回调中途抛错 | 不变量检查器通过，或暴露出具体的半更新问题 |

**产出**：每个暴露的问题单独开修复 PR。B3 要不要加"变更前拷贝、抛错即还原"，B4 要不要在结算路径补 `flushDurable()`，都由这里的结果决定，不预先下结论。

**验收**：矩阵全部有用例；`npm run test:fast` 仍可在 `--test-concurrency=2` 下稳定通过。

### PR 5C：持久化幂等收据（B7，红线 14）

**前置**：5A（要往状态里加字段）、5B（要用测试台验证重启行为）、audit-p2 已合入。

**设计要点**
1. 收据落盘，两态：`started`（执行副作用**之前**写入并 `flushDurable()`）、`completed`。
2. `completed` 只存脱敏后的小结果：状态码加关键 ID（`dispatchId` / `runId` / 提交 OID）。重放返回 `replayed: true` 和这些 ID，不存完整响应体。
3. 重启后遇到 `started` 的收据：同一 `requestId` 重试返回 409 `request_outcome_unknown`，带当时的动作和目标 ID，提示核对。不重跑。
4. 容量和 TTL 沿用 500 条 / 24h，裁剪并入 `security.prune()`。
5. 收据键目前是 `(action, callerPaneId, requestId)`。**待核实** `callerPaneId` 跨重启是否稳定；不稳定就改用持久的调用方指纹（Orca 的 `mutation_caller_identities` 是这个做法）。

**验收**：重启后重放不重复执行；`started` 返回结果未知；同 ID 异载荷返回 `request_mismatch`；收据里没有凭证。

### PR 5D：结构化日志与诊断包（B9）

**改动范围**
- 新增 `electron/orchestration/orchestration-log.ts`（纯 Node，日志目录由 `main.ts` 注入）。
- 替换编排目录内的 `console.*`。
- 一个导出诊断包的 IPC 和设置页入口。

**设计要点**
1. JSONL，按天分文件，单文件超 5MB 轮转，保留有限份数。
2. 固定字段：`ts / level / event / runId / dispatchId / workerId / requestId / durationMs / error`。所有字符串过 `secret-redaction.ts`。
3. 事件最小集：
   - `state.loaded / state.recovered / state.write_failed`
   - `dispatch.created / dispatch.settled / dispatch.failed`
   - `delivery.result`（accepted / not_accepted / unknown_acceptance）
   - `review.started / review.verdict`
   - `verify.started / verify.result`（Stage 6 接入）
   - `integrate.intent / integrate.published / integrate.blocked`
   - `cleanup.attempt`、`stall.detected`、`claim.acquired / claim.stale`
4. 诊断包输出为一个文件夹（不引入压缩依赖）：脱敏状态（去掉 `capabilities`）、观测事实、最近日志、`git worktree list --porcelain`、版本信息。导出后在文件管理器中显示。

**验收**：用现有脱敏测试样本确认凭证不进日志和诊断包；轮转生效；`electron/orchestration/` 仍不导入 `electron`。

### PR 5E：守门棘轮（B11）

以 audit-p2 的 `check-architecture.mjs` 为基础补三条：
1. `electron/orchestration/**` 禁止导入 `electron`。
2. 文件行数棘轮：把 §1.2 的当前值记为上限，只许降不许升；新文件有统一上限。
3. 禁用依赖（`effect`、`tailwindcss`、`@tiptap/*`、`@base-ui/*`）。

另外：
- 新增 `npm run check` = typecheck + `check:arch` + `test:fast`，接入 `ci.yml`。
- 单独一个纯重命名 PR，把按阶段命名的测试文件改成按不变量命名。优先级低。

---

## 7. Stage 6：确定性验证门

这是 v8 的主线，对应 A1–A4 和 C7。

### PR 6A：验证配置与工作区准备（A4，红线 13）

**配置放哪**：应用侧设置，按仓库根路径存，UI 填写。不放仓库内文件，因为 Worker 能改仓库里的任何文件。（从仓库内的建议文件导入、经用户确认后生效，可以作为后续增强。）

**配置内容**
- `setup[]`：工作区准备命令，例如本仓库是 `npm ci` 加 `node node_modules/electron/install.js`。
- `verify[]`：验证命令，每条有 `name / command / timeoutMs / required`，例如 `npm run typecheck`、`npm run test:fast`。
- 策略：`required | advisory | off`，默认 `off`，不影响现有用户。
- 配置整体算一个 `configHash`，验证记录绑定它。

**工作区准备**
1. Worker worktree 创建后执行 `setup`。失败则本次启动失败，归类为可重试的 `setup_failed`（见 7D），不投递 prompt。
2. 常驻 Worker 原地切新分支续波次时，仅当 `setup` 声明的缓存键文件（如 `package-lock.json`）变化才重跑。
3. 验证用的 worktree 同样执行 `setup`。
4. **评审 worktree 第一版不执行 `setup`**（已决策，§10）：有了宿主验证，评审者不再需要自己跑全量测试，只读代码和宿主给的验证结果；也不动篡改检测（红线 5）。`detectReviewWorktreeMutation` 用 `git status` 判断，被 `.gitignore` 忽略的产物不算变更，但 `setup` 产生未忽略文件时会被判为篡改——若以后评审者确实需要跑定向检查，再单独设计。

**验收**：`setup` 成功后 Worker 能在 worktree 内运行项目测试；`setup` 失败不投递；配置变化后 `configHash` 变化。

### PR 6B：宿主验证执行器与验证记录（A1，红线 12）

**改动范围**
- 新增 `electron/orchestration/verification-service.ts`（沿用 `*Host` 接口模式，仅类型导入 service）。
- 新增 `electron/orchestration/verification-runner.ts`（纯执行：启动进程、超时、回收进程树、输出截尾脱敏）。
- `orchestration-types.ts` 增加验证记录；`OrchestrationObservationFactKind` 增加 `verification`。
- `cleanup-outbox.ts` 增加 `verify_worktree.cleanup`。

**设计要点**
1. **在哪跑**：专用的 detached worktree，检出到待验证的 `snapshotOid`，复用 `createDetachedReviewWorktree` 的机制，用独立前缀。不在 Worker 的 worktree 里跑：Worker 可能还在写，而且验证要对不可变快照负责。
2. **记录**：`id / runId / dispatchId / scope(worker|run) / snapshotOid / configHash / results[] / status / 起止时间`。`results[]` 每项是 `name / exitCode / durationMs / timedOut / outputTail`（脱敏，限长）。都是可选字段，不升状态版本。
3. **进程回收**：复用现有 Windows job 对象和 POSIX 进程组，超时后整棵树回收。
4. **并发**：验证串行排队，默认同时 1 个，避免和 Worker 抢 CPU。
5. **崩溃恢复**：重启后发现 `running` 的记录，标为 `error: interrupted`，允许重跑。这和红线 14 不冲突：验证不产生 Worker 侧副作用。前提是在配置 UI 里写明 `verify` 命令不能有外部副作用。
6. **触发**：策略为 `required` 或 `advisory` 时，`report_done(completed)` 结算后自动排队；另提供 `verify_worker` 工具和 UI 按钮手动触发。
7. **通知**：结果发一条看板帖给 `@coordinator`，只发一次，不自动唤醒 Worker。遵守红线 10。

**验收**
- 通过、失败、超时、被中断四种结果都有记录。
- 快照变化或配置变化后，旧记录不再被视为有效。
- 输出里的凭证被脱敏。
- 5B 测试台覆盖"验证进行中崩溃"。

### PR 6C：合入门禁与 Run 级终验（A1 / A3 / C7）

**设计要点**
1. `workerIntegrate`：策略为 `required` 时，要求存在一条 `passed` 记录，且 `snapshotOid` 等于待合入快照、`configHash` 等于当前配置。否则 `operation_rejected`，原因 `verification_required`，带失败项和输出尾部。
2. 绕过规则沿用现有的 `manualUserOverride`（只有 UI 上的人工操作可以 `force`，MCP 和 CLI 不行），并记一条观测事实。
3. **验证先于评审**：策略为 `required` 时，验证未通过不启动对抗评审。直接解决 C7。
4. L0 豁免的是评审，不豁免验证。
5. `runFinalizeIntegration`：在 `aha/run/<runId>` 的顶端提交上跑一次 Run 级验证，通过后才发布到目标分支。记录绑定集成分支的头提交。
6. Overview 的交付行显示验证状态，和评审状态并列。

**验收**
- 验证失败拦截合入和收尾。
- Worker 在验证后又改了东西，旧验证失效。
- 人工强制放行有审计记录。
- 加进 `tests/orchestration-adversarial-review.test.mjs`：验证失败时评审不启动；验证通过后评审、合入照常。

**验证**：触及 review / integration / worktree，必须跑 `npm run test:e2e`。

### PR 6D：回报证据与评审上下文（A2）

1. `report_done` 增加可选的 `checks[]`（`command / exitCode / note`）。这是 Worker 自述，UI 和文本视图里明确标注"未经宿主验证"。
2. 评审 brief 增加一段"宿主验证结果"。这是宿主事实，不是作者自述，不违反评审防火墙（红线 6）。评审者可以不再自己跑全量测试，专注逻辑缺陷。
3. 协调者收到的结算帖带一行验证摘要。

---

## 8. Stage 7：编排执行优化

### 8.1 现在就能做的（不改代码）

这几条靠使用方式就能生效：

1. **把验证命令写进 `acceptance`**。在验证门上线前，这是唯一能把"跑什么、期望什么结果"传给 Worker 和评审者的地方。写具体命令，不写"确保测试通过"。
2. **派发可写 Worker 时填 `files`**，并让各 Worker 的文件集合不相交。宿主现在不检查重叠，全靠这一步。
3. **返工发给原来的 `@role`**（`message_worker`），不新开 Worker。休眠的 Worker 能凭原会话复活，上下文不用重建。
4. **只读任务标 `taskKind: research` 或 `review`**，让 Codex / Claude 走只读沙箱，省掉工作区准备和合入环节。
5. **按改动面从小到大合入**，无重叠的先合。后合入的 Worker 冲突概率最低。
6. **多波次任务用 `integrate_worker(keepResident=true)`**，同一角色续接下一波，不重新派发。

### PR 7A：调度——优先级、按 CLI 并发、限额感知（C1 / C2 / C3）

- `scheduleQueuedLaunches` 的遍历顺序改为先 `priority` 后 `createdAt`。
- 设置项"单个 CLI 同时最多 N 个 Worker"，默认不限。全局上限 8 不变。
- 限额状态从内存里的 `workerGoalLimits` 提升为按 CLI 记录、带过期时间的状态；`selectAgentForTask` 对受限 CLI 排除或降权；回执里说明"因限额跳过了某 CLI"。
- 验收：高优先级任务先启动；达到单 CLI 上限时排队而非报错；受限 CLI 不被自动选中，显式指定时给出警告。

### PR 7B：文件重叠预检与合入顺序建议（C4）

- 启动可写 Worker 前，把它的 `files` 和同 Run 内活跃可写 Worker 的 `files` 比对，有重叠就在回执里提示。只提示，不阻断。
- Worker 结算时宿主已有 `changedFiles`。和其他活跃 Worker 的已变更文件求交集，有交集就发一条看板帖给 `@coordinator`，建议先合谁、后同步谁。
- `team_status` 和 `inspect_run_diff` 输出推荐的合入顺序。
- 验收：重叠时提示出现且只出现一次；不改变任何既有门禁。

### PR 7C：同步基线一步化（C5）

- 新增 `manage_worker action="sync_base"`。
- 前提：Worker 空闲，拿到 `ResumeClaim`（红线 9）。
- 宿主先用 `merge-tree` 预检。干净就在 Worker 的 worktree 里把目标分支的最新提交并入；有冲突就不动工作区，生成一份列出冲突文件的 follow-up 交给该 Worker。
- 快照变了，旧的评审和验证记录自动失效（红线 12），需要重新走验证。
- 验收：干净同步后快照前进；冲突时工作区原样；旧记录失效。

### PR 7D：失败分类与重试策略（C6）

给失败加一个 `failureClass`：

| 类别 | 计入熔断 | 建议动作 |
| --- | --- | --- |
| `limit`（限额） | 否 | 建议接力到其他 CLI |
| `delivery_not_accepted` | 否 | 按现有规则可回落 PTY |
| `setup_failed` | 否 | 修配置后重试 |
| `start_timeout` | 是 | 重试一次 |
| `process_exit` | 是 | 带退出码，重试 |
| `heartbeat_timeout` | 现状是挂起任务，保持 | 人工查看 |
| `worker_reported` | 是 | 不自动重试 |
| `interrupted_by_restart` | 否 | 走核对流程 |

- `unknown_acceptance` 不在此表内，继续走 `needs_reconciliation`，不重试（红线 2）。
- 验收：限额不消耗熔断次数；类别出现在快照、看板帖和日志里。

### PR 7E：评审成本（C7）

1. 验证先于评审（已在 6C）。
2. 评审 brief 带宿主验证结果（已在 6D）。
3. **第 2 轮评审附上"两轮快照之间的增量范围"作为宿主事实，同时仍给完整 diff**（已决策，§10）。不带上一轮评审者的结论，保持评审者一次性、防锚定的设计。第 2 轮的评审者是新的，不知道上一轮指出了什么，不给增量范围它会把整份 diff 重审一遍，2 轮上限很容易耗尽。7F 有了评审轮数的数据后再定是否保留。
4. `classifyReviewTier` 的阈值（6 个文件 / 300 行）先不动，等 7F 有数据再调。

### PR 7F：指标与 Run 回顾（C8 / C9）

- 从观测事实派生每个 dispatch 的：排队时长、启动到首个 turn 的延迟、turn 数、返工次数、评审轮数、验证耗时、合入被拦次数。
- 聚合 `WorkerTimeline` 各 turn 的 `usage`，得到每个 Worker 和每个 CLI 的用量。
- Overview 增加一行"本轮耗时和用量"；`run-finalize` 后发一条回顾帖。
- 有了这些数据再回头调整 §1.3 的阈值，不凭感觉改。

---

## 9. Stage 8：按需项

触发条件没到不做。

| 项目 | 触发条件 | 做法 |
| --- | --- | --- |
| 消息和事实拆 append-only JSONL（B5） | 用户撞到 200 条截断，或状态文件超过约 2MB（2026-11-26 实测约 300KB） | v7 Stage 4A 路径 A |
| 事实驱动的结局判定 | 7F 的指标显示启发式误判频繁 | 从事实派生 `finished_unverified` / `outcome_unknown`，参考 Orca 的 facet 建模 |
| 停摆预算持久化（B8） | 出现"重启后被重复提醒"的反馈 | 预算进状态文件 |
| 真实 CLI 冒烟评测（B10） | Stage 6 上线后 | 手动或每晚跑 3–5 个带评分的场景，限制成本 |
| `node:sqlite` | 多实体联合恢复成为痛点，且 API 稳定 | v7 Stage 4A 路径 B，发布门槛不变 |

继续暂缓：全量事件溯源、多频道、联合回滚、多机联邦（v7 §5）。

---

## 10. 待核实与已决策

动手前先确认的事实：

1. `callerPaneId` 跨应用重启是否稳定（影响 5C 的收据键）。
2. 回报结算路径在回执返回前是否已经落盘（影响 B4 的严重程度，由 5B 回答）。
3. `runMutation` 抛错后半更新状态的实际影响面（由 5B 回答）。
4. 是否存在本文没有发现的 setup 或同步基线机制（A4、C5 的前提是"未发现"）。

设计决策（2026-11-29 已定）：

1. **只读降级的范围**（5A）：读到高版本文件时**只禁写、允许查看历史**。用户降级安装后至少能看到自己的 Run 和 worktree 在哪，手动收尾有依据；全不可用和清空在用户眼里差别不大。
2. **验证配置的存放**（6A）：**只放应用侧**。Worker 能改仓库里任何文件，配置若在仓库内，它可以把 `verify` 改成 `exit 0` 再报告完成，验证门形同虚设。从仓库文件"导入并经用户确认"作为后续增强，第一版不做。
3. **评审 worktree 不执行 `setup`**（6A）：第一版不做。有了宿主验证，评审者不再需要自己跑全量测试，只读代码和宿主给的验证结果；同时避免触碰篡改检测（红线 5）。
4. **第 2 轮评审给增量范围**（7E）：给，同时仍给完整 diff；不带上一轮评审者的结论。7F 有了评审轮数的数据后再定是否保留。
5. **验证失败只通知协调者**（6B）：不自动唤醒 Worker。自动唤醒会绕过协调者判断（失败可能是环境问题而非代码问题），也会在红线 10 的克制唤醒之外多开一条唤醒路径；协调者一句 `message_worker` 就能转给原 Worker，成本很低。

---

## 11. 里程碑

| 里程碑 | 包含 | 达成标准 |
| --- | --- | --- |
| M1 状态不丢 | 阶段 0、5A、5B、5E | 高版本文件原样保留；崩溃矩阵全绿；棘轮进 CI |
| M2 可追溯 | 5C、5D | 重启后重试不重复执行；用户能导出诊断包 |
| M3 验证门 | 6A–6D | 开启 `required` 后，未通过宿主验证的快照无法合入和收尾 |
| M4 执行优化 | 7A–7F | 限额不消耗熔断；重叠有提示；Run 有耗时和用量汇总 |

M1 先于其他。M2 和 M3 可以交错推进。M4 里 7A、7D 不依赖 Stage 6，可以提前。

---

## 12. 交付门禁

沿用 v7 §6：

1. 在 `../ahastation-local-cli.aha-worktrees/<branch>` 独立 worktree 开发，从 `main` 切出。
2. 补对应的回归测试。
3. `npm run typecheck` + `npm run test:fast`（5E 合入后改为 `npm run check`）。触及 review / integration / worktree / 生命周期 / Store 持久化边界时加跑 `npm run test:e2e`。
4. 逐条核对 14 条红线。
5. 从 Orca 移植的逻辑保留署名头并登记到 `THIRD_PARTY_NOTICES.md`。
6. 新增的持久化记录预留 `hostId`（默认 `'local'`）和 `actor`，路径用仓库相对的 POSIX 形式（v7 §6 的远程控制前瞻约束）。

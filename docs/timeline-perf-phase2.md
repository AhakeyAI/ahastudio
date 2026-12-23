# 第二期性能验证 · 多 Agent 并发、后台标签与内存管理

基线为第一期含修复提交 `0792a88`（位于 `perf-phase1` 工作树），本机为 Windows、i7-12700H、Node v26.12.1、Electron 45.3.1。性能对照使用离线合成负载与临时 Profile，不调用真实模型，仅衡量同一脚本、同一负载下的指定链路表现。

## 改动与边界

- **会话列表增量通知与按会话订阅**：`AgentSessionManager` 为每次会话变更分配递增版本号 `sessionRevision`，并通过 `onSessionChange` 仅克隆并发送发生变更的单条记录或移除列表（共享存储故障/恢复仍广播全量列表）；仅影响会话详情视图的 `goal` 与 `contextUsage` 变更标记为 `detailOnly: true`。渲染端 `agentSessionClient` 改用 `Map` 维护状态，提供 `subscribeSession(id)`、`getSession(id)` 与稳定的 `getOverview()`，并对版本乱序、断档与首读竞态做有界重放（上限 128 条）和权威全量刷新兜底。
- **可见性订阅门控与活动摘要分离**：主进程在 `IpcContext` 中维护统一的 `timelineWatches` 集合（页面刷新或会话关闭时清理），preload 提供按句柄引用计数的 `agentSessions.watchTimeline(id)`（分屏或同句柄多视图共用一次订阅，重复释放幂等）。直连会话、Swarm 成员（`swarm:*`）和 Workstream 子 Agent（`workstream:*`）的 `WorkerTimelinePatchCoalescer` 均只向已订阅的可见视图发送详情补丁，后台流式输出在合批前即丢弃，同时仍负责在命令结束或项移除时释放 `LiveCommandOutputs`。
- **后台活动中心与审批即时送达**：新增轻量 `agent-sessions:activity` 查询与推送通道及 `WorkerTimeline.activity()`，仅携带最近 2 轮且裁剪命令输出、文件 Diff 与长文本（保留 `activityFileCount`、完整待处理审批、错误提示及最多 512 字符助手摘要）。后台隐藏会话的审批变更与轮次结束立即推送摘要，常规进度按 150 ms 合并；会话切入后台时也会补发一次最新摘要。`useActivityFeed` 改用 `openActivity` / `getActivity`，活动摘要与详情缓存严格分离，不污染详情快照。
- **后台标签保活边界（草稿、滚动与分屏）**：隐藏的 `AgentSessionView` 释放详情订阅并暂停会话/Workstream/模型目录/额度轮询、计时器（`LiveTimer`、`TurnTimestamp`）及实时命令预览轮询，同时保留输入框挂载以保存草稿。处于跟随底部（`following`）的后台标签释放对话 DOM 并在切回后从缓存或新快照重建；已上翻阅读历史的标签通过 `holdAnchor` 固定详情快照并保留 DOM 与滚动位置，`useTimelineScroll` 忽略隐藏态零高度滚动事件，`RetainedStageHost` 在隐藏时清理已卸载节点的滚动书签。`SwarmMemberSessionView` 统一使用 `followTimeline` + `createTimelineReplay`（128 条 / 4 MiB 上限，溢出后自动重读权威快照），并在切换到 Diff 标签时释放时间线订阅。
- **主进程与渲染端内存上限**：主进程 `WorkerTimeline` 在接入持久化 `history` 时启用 4 MiB（UTF-16 估算）留存预算 `retainedBytes`，通过 `releaseOlderTurns()` 释放较早的已结算轮次（始终保留至少最近 2 轮，永不丢弃包含待审批项的轮次），保留 `olderHistory = true` 以支持从 SQLite 按需翻页，并用 `WeakMap` 缓存已结算轮次大小避免热路径重复计算；未接入持久化的内存时间线行为不变。渲染端 `timelineSnapshotStore` 的详情缓存新增 12 MiB 字节预算（`TIMELINE_CACHE_BYTES`），通过共享 `WeakMap` 的 `timelineBytes()` 计量，优先淘汰未固定（非可见/非分屏/非历史锚点）的旧条目；`reconcileTimelineHistory` 在父轮次离开实时窗口与已加载历史后释放对应的 `extras` 分页。

## 核心性能对照（优化前 `0792a88` vs 优化后）

使用 `scripts/perf-phase2-bench.mjs` 分别加载基线（`perf-phase1` 源码与 `0792a88` 编译产物）与当前工作树，在相同负载下测得以下结果（体积为 Node V8 序列化估算，堆增量为显式 GC 后差值）：

| 场景与指标 | 基线 (`0792a88`) | 第二期 | 变化 |
|---|---:|---:|---:|
| 1,000 会话单次目标变更耗时（中位数 / P95） | 8.052 / 8.984 ms | 0.011 / 0.016 ms | 减少 99.9% / 99.8% |
| 1,000 会话单次通知载荷（V8 估算） | 704,943 B | 796 B | 减少 99.9% |
| 单次变更在渲染端替换的会话行 | 1,000 行 | 1 行 | 减少 99.9% |
| `detailOnly` 变更触发的列表/总览刷新（110 次变更） | 110 次 | 0 次 | 减少 100% |
| 15 标签 + 4 路并发流式：可见标签更新 / 后台标签详情更新 | 13 / 39 次 | 13 / 0 次 | 后台详情减少 100% |
| 4 路并发流式：详情 IPC 补丁总数（其中后台补丁） | 52（后台 39） | 13（后台 0） | 总数减少 75.0% |
| 4 路并发流式：详情 IPC 体积 + 活动摘要体积 = 合计 | 1,502,280 + 0 = 1,502,280 B | 375,570 + 7,989 = 383,559 B | 合计减少 74.5% |
| 4 路 × 200 轮长对话主进程堆增量（每轮 2 × 64 KiB） | 99.54 MiB | 8.12 MiB | 减少 91.8% |
| 每路主进程常驻轮次 / 首次快照返回轮次 | 200 / 15 轮 | 16 / 15 轮 | 常驻减少 92.0%，首屏不变 |
| 24 个 ~1.5 MiB 会话依次打开关闭后的渲染端缓存条目 / 体积 | 24 条 / 36.02 MiB | 7 条 / 10.50 MiB | 体积减少 70.8% |

## 真实 Electron 交互与后台标签对照

使用 `scripts/perf-phase2-smoke.mjs` 在隐藏的真实 Electron 45.3.1 窗口中加载真实 `preload.cjs`、主进程 IPC、`RetainedStageHost`、`AgentSessionView` 与 `SwarmMemberSessionView`（React 开发态 Profiler 计数）：

| 检查项 | 基线 (`0792a88`) | 第二期 |
|---|---:|---:|
| 4 个会话并发输出期间，活跃标签 `b` 的 React 提交次数 | 42 | 38 |
| 同期 3 个后台标签（`a` + `c` + `d`）的 React 提交次数 | 128（42 + 43 + 43） | 3（1 + 1 + 1，减少 97.7%） |
| 隐藏标签 `a` 切回分屏后的草稿（`保留我的草稿`） | 保留 | 保留 |
| 上翻历史后的滚动位置（`scrollTop`） | 220 → 220 px | 220 → 220 px |
| 后台审批产生/处理、后台轮次完成送达活动摘要且无详情 IPC | — | 通过 |
| 分屏双可见会话（`a` + `b`）同时接收实时补丁 | 通过 | 通过（`watches.size === 2`） |
| Workstream 与 Swarm 成员视图切换 Diff 暂停订阅、切回补齐 | — | 通过 |

同时运行第一期 `scripts/timeline-perf-smoke.mjs` 与 `scripts/sqlite-p5-smoke.mjs`，均在真实 Electron 45.3.1 下通过。

## SQLite 四路并发写入与第一期微基准复查

- **四路并发写入对照**（`scripts/sqlite-p5-bench.mjs --compare`，同一已关闭种子 Profile 副本交替执行 `0792a88` 与第二期，共 20 轮，取各组中位数）：

| 模式（每版轮次） | 流式写完 `streamMs` | 写入期 `writeMs` | 进程 RSS |
|---|---:|---:|---:|
| 纯写入（各 4 轮，120 MiB） | 1,596.5 → 1,525.5 ms（−4.4%） | 1,447.5 → 1,389.5 ms（−4.0%） | 411.0 → 361.3 MiB（−12.1%） |
| 并发翻页 + 控制（各 4 轮，120 MiB） | 1,534.5 → 1,530.5 ms（−0.3%） | 1,395.5 → 1,387.0 ms（−0.6%） | 465.7 → 404.2 MiB（−13.2%） |
| 并发索引重建（各 2 轮，400 MiB） | 5,809.0 → 5,449.5 ms（−6.2%） | 5,379.0 → 5,036.5 ms（−6.4%） | 1,056.5 → 605.8 MiB（−42.7%） |

- **第一期微基准复核**（`scripts/timeline-perf-bench.mjs`）：10 / 50 / 100 / 200 轮快照输出与 16 / 64 / 256 批线缆字节完全一致，256 / 1024 / 4096 B 流式延迟基本持平或略优。综合脚本中紧随快照分配后的 16 KiB 单项（每轮 16 片、总计 ~1.4 ms）曾出现小样本 GC 波动；单独隔离 16 KiB 分片并按正反顺序交替运行 6 组（每组预热 50 次、采样 201 次）后，基线与第二期各组中位数分别为 1.375 ms 与 1.387 ms（差值 ~0.01 ms / +0.9%，P95 在 6 组中各有 3 组占优），未见稳定回退。

## 回归测试与复现

在 `codex/perf-phase2` 工作树中完成以下验证，全部通过：

- `npm run typecheck`（渲染端 TS、主进程 TS、`check:arch` 架构边界检查）
- `npm run build:electron` 与 `npx vite build`
- 全仓快速回归 `node scripts/run-tests.mjs --fast`：144 个测试文件、1,494 项测试（1,484 通过 / 0 失败 / 10 项 POSIX/macOS 专属用例按平台跳过），包含新增的 `tests/perf-phase2.test.mjs`（7 项）及扩展后的 `tests/preload-bridge-contract.test.mjs`、`tests/sqlite-p2.test.mjs`（重启后逐条校验 48 轮 96 条已从内存释放的 64 KiB 边界内外日志）和 `tests/timeline-history-model.test.mjs`
- 全仓长 E2E 回归 `node scripts/run-tests.mjs --e2e`：2 个测试文件（`workstream-swarm-git-e2e.test.mjs`、`permission-cross-layer-e2e.test.mjs`），7 / 7 通过
- 真实 Electron 冒烟：`scripts/perf-phase2-smoke.mjs`（对照与当前）、`scripts/timeline-perf-smoke.mjs`、`scripts/sqlite-p5-smoke.mjs`

复现命令（对照命令需传入第一期工作树及其预编译 `dist-electron` 目录）：

```powershell
npm run typecheck
npm run build:electron
npx vite build
node scripts/run-tests.mjs --fast
node scripts/run-tests.mjs --e2e
node --expose-gc --import ./tests/register-electron-stub.mjs scripts/perf-phase2-bench.mjs "<perf-phase1工作树>" "<0792a88编译目录>"
node --expose-gc --import ./tests/register-electron-stub.mjs scripts/perf-phase2-bench.mjs
node scripts/perf-phase2-smoke.mjs "<perf-phase1工作树>" "<0792a88编译目录>"
node scripts/perf-phase2-smoke.mjs
node scripts/timeline-perf-smoke.mjs
node scripts/sqlite-p5-smoke.mjs
```

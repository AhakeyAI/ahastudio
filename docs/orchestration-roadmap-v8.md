# AhaStudio 编排模块演进规划 v8：可靠性地基、验证门与执行优化（`main @ 9e11b71`）

> **定位**：v7（[`orchestration-upgrade-roadmap.md`](./orchestration-upgrade-roadmap.md)）的 Stage 0–4 已全部合入，v7 保留为历史记录，本文接棒。
> v7 解决的是"协作能跑通、能自愈、能续接"；v8 解决三件事：**状态不会丢**、**合入的东西确实被验证过**、**执行更省更快**。
>
> **依据与局限**：
> - 仓库实地读码，`main @ 9e11b71`，2026-11-29（含 PR #13–#34）。**只做了静态阅读，没有运行测试**。
> - Orca 一侧只读了目录结构和抽样文件（`src/main/runtime/orchestration/`），没有通读，对比结论以此为限。
> - 标注"待核实"的条目是读码时没有确认的事实，见 §10，动手前先确认。
>
> **2026-11-30 修订（`main @ e132b84`）**：第一次真实多 Worker 试跑后调整优先级。
> - 可靠性地基到 #41 为止已够用，见好就收：5C、5E 暂缓（理由见 §6），5D 只做轻量版。
> - 试跑暴露的最大问题不是状态丢失，而是**协调者不能自主运用这套系统**：不会判断要不要协作、不会选模型和强度、不能决定要不要评审、每一步都要人确认。新增 **Stage U：协调者自主与使用体验**（§6.5），作为当前主线，排在 Stage 6 之前。
> - 后续 PR 由试跑记录驱动，不再按静态审计清单逐项推进。
>
> **2026-12-01 补充（`main @ f8f3700`）**：对齐“**过程全自动到隔离集成分支、最后进 `main` 留一键确认**”的自治形态，并补齐协调者与执行者的三层智能增强：
> - **近期锁定（MU 主线）**：
>   - **U1a（#45 已合入）**：评审策略 + **放开集成分支 `aha/run/<runId>` 免审批合入**（进 `main` 保留人工一键确认）+ Agent 能力卡 + 协调者智能分诊、异构双盲诊断与“一键进 `main`”缝隙验收简报。
>   - **U1b（#46 已合入）**：**扩展 `handoff` 支持同任务一键换更强模型 / 异构 CLI 接力**（附踩坑交接笔记）+ **宿主唤醒结构化态势摘要与返工轮数提示** + **执行者增强**（领地地图注入、开干前 30 秒质疑权与 3 行计划、`report_done` 自报不确定点、卡壳自报）。
>   - **U1c（2026-12-02 新增，轻量收尾）**：吸收 Stanford CS329Z 经验，落盘**默认单 Agent 分诊阶梯（确定性工具/S0 → S1 单 Worker 纵向提档 → 多 Agent）**与**三类组织失败否决门**，并补齐自动选人的只读沙箱与限额信号。
>   - **U2 + 7C（提前）**：合入引导与中文提示，加上 `sync_base` 一步同步基线与冲突自动返工，打通“少打扰人 + 自动跑完返工和解冲突”的闭环。
> - **多 Agent 平行拓扑定位（2026-12-02 明确）**：将**中心化（Orchestrator-Worker）**、**受控混合（Hybrid）**与**去中心化（Swarm）**保留为三种平行的协作模式——常规编码并行默认走通信成本最低的星型中心化，局部接口微调按规则开启受控 Hybrid，开放探索与自组织多点攻关可选用 Swarm；所有模式统一守住单写者 worktree、评审防火墙（红线 6）与 `main` 人工一键确认。
> - **后半程保持候选**：恪守 11-30 的试跑驱动原则，第二层宿主“机械智能”（原地打转探测器、领地越界预警、契约底座并行扇出、动态负载均衡提示）、第三层跨 Run 协作记忆（Repo Playbook + 决策卡 UI）、**Swarm 模式完备化**（共享任务账本原子认领与收敛护栏），以及 Stage 6 最小版、7A / 7D / 7F 均保留为**候选方向**，待 MU 试跑记录后再定顺序。
>
> **2026-12-02 修订二（`main @ e9d3b54`）**：横向对照 Paseo（同类开源 ADE，代码级通读）并复审服务端强制链路后调整顺序。U1c 已由 #48 合入。
> - **顺序倒挂**：U1a 已允许 `协调者决定` 跳审并免审批合入 `aha/run/<runId>`，但宿主验证（Stage 6）仍是候选，跳审的 L1/L2 快照可以在没有任何确定性检查的情况下进入集成分支；决策 3（评审 worktree 不跑 `setup`）的前提"有宿主验证"也尚未成立，评审者实际只能静态读码。**6B + 6C 最小版提进 MU**，排在 U1c 之后，与 U2 + 7C 并行（§7）。
> - **新增 U1d：协调者策略单一事实源**（§6.5）：分诊阶梯、否决门、双盲诊断、交接模板、返工升级等策略文本从 `coordinator-prompt.ts`、Worker preamble、内置 skill 三处收敛为 `playbooks/*.md`，prompt 只留红线与指针，根治 D9 类漂移。
> - **评审有效性补丁**（A5–A8）：P2-only 的 explicit reject 降级、跳审率可见直接做；第 2 轮 findings 回归清单与 `uncertainties` 对评审者可见列为待拍板（§10 P1–P3）。
> - **借鉴 Paseo 的落点**：白名单权限代答（新候选 U5）、等待传递性与 `steer` 注入（并入第二层机械智能）、`min_reader_version`（5A 首次升版时采用），见 §4.1。
> - **降级**：Swarm 完备化从 M4 移出，只留 Stage 8 按需项；移动端、远程、跨主机明确不做。
>
> **2026-12-02 修订三（目标：尽量交给 LLM 判断，尽量减少人的参与）**：
> - **原则**：每拿掉一个人工检查点，必须有机器检查或可逆性顶上。LLM 判断 + 宿主验证可以替换人；只有 LLM 判断、没有机器验证，人就走不开（Paseo 即此形态：过程自动，质量与合入仍靠人看 diff）。
> - **人工接触点清单**（§6.5）：派发、权限、跳审、评审轮次耗尽、结果未知、进 `main` 逐项改为协调者判断 + 机器兜底；目标形态是人只做两件一次性的事：**配一次验证命令**、**授权一次目标**。
> - **已拍板**：红线 15 正式生效；第 2 轮评审附上一轮 findings 位置清单（改决策 4）；`uncertainties` 对评审者可见（只给位置）；红线 14 放宽为"可由协调者凭证据裁定"；决策 11 增加 opt-in 的"全自动发布到 `main`"。
> - **U5 提进 MU**，并加上无人值守权限策略（白名单外自动拒绝并附指引）；新增 **U6 无人值守收尾**。

---

## 1. 基线

### 1.1 已完成与在途

- **已合入**：v7 的 Stage 0 / 1A / 1B / 2A / 2B / 3A / 3B-1 / 3B-2a / 3B-2b / 3C-a / 3C-b / 4B / 4C，以及 #32（清理人工处置）、#33（audit-p1）。
- **v8 已合入（截至 2026-12-04）**：
  - #35 audit-p2（阶段 0）：幂等扩展到 `delegate-task` / `role-message` / `role-manage`，架构边界检查，休眠/常驻徽标。
  - #39 5A：快照迁移、只读降级、代际备份、持久化健康状态。
  - #40 5B：崩溃点故障注入测试台。
  - #41 5B 后续：Worker 启动的持久化归属、Outbox 清理完成原子化。
  - #42 U0：停摆唤醒退避与"用户在场"抑制；评审分级收窄（测试/文档免审、整词匹配、L2 默认一个评审、`.txt` 不再免审）。
  - #45 U1a：评审策略（`协调者决定` 跳审需理由并留审计）、集成分支 `aha/run/<runId>` 免审批合入（进 `main` 保留人工确认）、Agent 能力卡、协调者分诊与 4 段缝隙验收简报。
  - #46 U1b：`manage_worker(action="handoff")` 支持 `model` / `effort`（同 CLI 原地升级）、`stopIfActive`（结果未知时拒绝，停机前校验模型/强度）与 ≤5 行踩坑笔记 `notes`；协调者唤醒消息附 Run 态势摘要（新事件 `#seq`、各 Worker 状态、L0/L1/L2、评审轮次、按波次返工轮数、不确定点、当前策略下可接受的下一步）；`report_done` 增加可选 `uncertainties[]`（脱敏，仅特权读与接力运行时简报可见，严格隔离兄弟 Worker 与评审者）；Worker preamble 注入兄弟领地地图与质疑权 / 3 行计划 / 卡壳自报规则。
  - #47 `feat/live-steer`：Codex / Claude Code / Pi 会话层支持进行中 turn 的实时 `steer` 注入（为第二层 `message_worker` 可选 `steer` 铺好底层能力）。
  - #48 U1c：协调者 Step 0 分诊阶梯、三否决门与多 Agent 平行拓扑策略；`selectAgentForTask` 补齐只读沙箱加权与限额规避；只读启动保障与跨兄弟作用域加固。
  - #49 `codex/audit-fixes`：全仓审计 F-01 至 F-20 修复与架构守门加固。
  - **#50 U1d（`4d364c7` 已合入）**：新增 `orchestration-playbooks.ts` 作为 6 篇策略 playbook（`triage-ladder` / `advisor` / `dual-blind` / `review-verify` / `handoff-briefing` / `rework-escalation`）单一事实源；`SKILL.md` 与 `coordinator-prompt.ts` 瘦身去重并加字符预算/防重复回归测试；`orchestration-skill-sync.ts` 基于 `.aha-skill-digests.json` 保护用户改动、区分第三方（如 Orca）占用并上报 `updatesAvailable`。
  - **6B + 6C 最小版（`abfd97f` 已合入）**：应用侧按仓库配置宿主验证（`verification-config.ts` / `VerificationSettingsPanel.tsx`，守红线 13，含安全拷贝 `copyIgnored` 与 `configHash`）；串行执行器在独立 detached `_verify-*` worktree 上跑验证、超时回收进程树、脱敏截尾、崩溃重启标 `interrupted`、结果仅通知 `@coordinator` 一次并经 `CleanupOutbox` 清理（守红线 12）；`required` 策略拦截单 Worker 评审启动、合入（含 L0）与 Run 级终验发布，UI 强制放行留审计；**红线 15 正式落地**（`协调者决定` 下跳审 L1/L2 无论验证策略均需该快照的 `passed` 验证记录）；补齐 `verify_worker` MCP 工具、`aha worker-verify` CLI 与看板总览验证状态芯片。
  - **#51 U5（`490c304` 已合入）**：应用侧可配 Worker 权限白名单与无人值守模式（`permission-policy.ts` / `PermissionPolicySettingsPanel.tsx`，守红线 13），仅对拥有独立 worktree（`ownsWorktree`）的 Worker 放行受限只读检查命令/只读工具与逐字匹配的已配置验证命令，封堵反斜杠转义、长短选项缩写/合并、PowerShell 参数前缀、软链与 `..` 逃逸；无人值守（默认关闭）下白名单外自动拒绝并向 Worker 附指引、写脱敏 `permission_auto` 观测事实与审批记录、连续被拒达阈值进态势摘要并告警协调者；新增声明式内置 MCP 工具权限元数据表（`mcp-tool-permissions.ts`）统一驱动工具暴露、headless 放行与 HTTP 路由动作集合，`aha-mcp-server.cjs` 对缺失工具列表 fail-closed。
  - **#53 U6（`89257c4` 已合入）**：无人值守收尾闭环——评审策略默认改为 `auto`（按仓库宿主验证配置解析为 `coordinator` 或 `strict`，保留显式固定 `strict`/`coordinator` 且兼容旧配置迁移）；2 轮评审耗尽先允许一次挽救接力（`salvage` handoff，多 1 轮返工+评审并附宿主策展的脱敏 `WorkerTimeline` 摘要，已发起评审在返工/挽救后保持约束力且新波次重置 `reviewRound`）；新增 `reconcile_worker`（`inspect` 脱敏只读证据 → `decide` 一次落盘 `continue`/`restart`/`abandon` 观测事实与看板帖，前置校验 `restart` 基线并拦截 `message_worker`/续做绕过）；新增仅限应用设置页编辑的 opt-in「自动发布到本地目标分支」（`AutoPublishSettingsPanel.tsx`，守红线 13），仅在 Run 级宿主验证通过、评审门满足且目标分支干净未漂移时免确认合入本地主分支（永不推远端）并贴出四段复盘帖。
  - **#54 U2 + 7C（`a9ea268` 已合入）**：MU 收官——新增 `manage_worker(action="sync_base")`（MCP / HTTP / `aha orchestration worker-sync-base` CLI）与内存 `git merge-tree` 预检引擎（`worker-base-sync.ts`）：按 `Run 集成锁 → 评审启动锁 → Worker 资源锁` 串行，干净时将 `HEAD` 前移到目标基线并保留未提交改动，冲突时零改动工作区并返回冲突文件清单，支持 `rework=true` 一步转交原 `@role`、按文件+目标累积 `pendingConflicts` 杜绝部分解决/连环冲突死循环（且跨波次不串扰）；同步作废旧评审通过态并退回一轮（`Math.max(1, reviewRound - 1)`，保约束力且不耗尽轮次上限）、自然失效旧验证、记录脱敏 `base_sync` 观测事实；看板补齐合入引导（`orchestration-merge-guidance.ts`）：按有效评审策略、当次派发风险分级与评审轮次切换按钮与跳审理由输入、完整中文显示拦截原因、清晰区分单 Worker 合入 `aha/run/<runId>` 与 Run 级发布到主分支。
  - **`playbooks/swarm-teamwork.md`（`feat/orchestration-swarm-playbook`）**：零内核侵入吸收 `/teamwork` 与 `/swarm` 实战策略——新增第 7 篇 playbook，固化两阶段锁契约启动、协调者短回合防瓶颈、波次与评审配比、`@role` 门铃纪律与 `#seq` 零拷贝引用（保留红线 6 评审防火墙）、`allowSubWorkers` 探索护栏与孤儿子助手清理，并如实注明当前无自动共享任务账本的边界。
- **试跑中**：用编排系统自身完成轻量版 5D（W1 日志模块、W2 替换 `console.*`、W3 诊断包导出），同时记录使用摩擦。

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
| 停摆阈值 | 25s，重复唤醒退避到 2 分钟、10 分钟（#42） | `stallThresholdMs`、`stall-watchdog.ts` |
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

v7 §2 的 10 条全部沿用，零退化。v8 新增 5 条：

11. **状态不静默丢失**：读到无法识别的版本或损坏的状态文件时，原文件原样保留，编排进入只读降级并告知用户，绝不用空状态覆盖。
12. **验证结果绑定快照**：一条验证记录只对它的 `snapshotOid` 和当时的验证配置有效，任一变化即失效。合入与终验只认宿主执行的记录，不认 Worker 自述。
13. **宿主执行的命令必须经人授权**：验证和工作区准备命令由用户在应用侧确认，Coordinator 与 Worker 不能新增或改写被执行的命令。
14. **结果未知不重跑**：重启后发现"已开始、无结果"的写请求，返回"结果未知"，不自动重新执行。与红线 2（`unknown_acceptance` 不重发）同一原则。**2026-12-02 修订三**：禁止的是宿主机械重发；裁定者从"人"放宽为"协调者或人"：协调者必须先读取 Worker 时间线、diff 与工作区状态等证据，再决定续做、重开或放弃，决定与证据摘要记为观测事实（U6）。宿主自身仍不自动重发。
15. **跳审以宿主验证为前提**（2026-12-02 修订三正式生效）：`协调者决定` 策略下，L1/L2 快照跳过对抗评审合入集成分支，必须存在绑定该 `snapshotOid` 与当前 `configHash` 的 `passed` 宿主验证记录。确定性检查通过后，LLM 才能决定省掉一次 LLM 评审。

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

2026-12-02 复审新增（评审有效性）：

| 编号 | 缺陷 | 证据 | 后果 |
| --- | --- | --- | --- |
| A5 | 评审轮次之间没有发现连续性 | `buildAdversarialReviewTask` 入参只有原始 spec、diff、`reviewFocus`、round，第 2 轮评审者看不到第 1 轮 findings（决策 4 有意为之） | 没人确认第 1 轮的问题是否修复；两轮各自重新发现，不收敛，2 轮上限后升级给人的可能是新冒出的问题 |
| A6 | P2-only 的 explicit reject 直接生效 | `evaluateAdversarialVerdict` 只把带 P0/P1 的 pass 升为 reject，不把只有 P2 的 reject 降级；评审提示却写明 "P2 is advisory only" | 一轮返工可能被细节意见耗掉 |
| A7 | 评审者按原始需求验收 | 评审 brief 取原始 `targetTaskSpec` 与原始 coordinator background | 中途经 `message_worker` 协商的范围变更，评审者不知情，误报或漏报 |
| A8 | 跳审率不可见 | `skipReviewReason` 记为观测事实，但看板与验收简报没有汇总 | 逃逸口可能逐渐变成主路而无人察觉 |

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

### 3.4 协调者自主与使用体验（2026-11-30 试跑新增）

| 编号 | 缺陷 | 证据 | 后果 |
| --- | --- | --- | --- |
| D1 | 协调者被引导成"凡事都派人" | `coordinator-prompt.ts`："delegate research, builds, and tests"、"Do not do the delegated work yourself" | 小任务也被拆成多个 Worker，不会判断要不要协作、协作几个 |
| D2 | 协调者不知道能选什么模型和强度 | `delegate_task` 已支持 `model` / `effort`，但 Agent 列表只有 CLI 名和一句写死的介绍；`effort` 必须和 `model` 一起传（`worker-launch-catalog.ts`） | 实际全部沿用 CLI 自身默认（本机 Codex 为 `gpt-6.2-sol` + `xhigh`），机械改动也用最高强度 |
| D3 | 选 Agent 的依据太少 | 指定 `agent` 本身可行（`agent-roster.ts`）；但看不到只读能力、MCP 就绪、当前负载、限额状态 | 可能把只读任务派给没有只读模式的 CLI，或派给刚被限额的 CLI（同 C3） |
| D4 | 评审不能由协调者决定 | 非 L0 一律服务端强制评审（`integration-service.ts`） | 协调者无法按风险取舍；试跑中每个 Worker 都卡在评审 |
| D5 | 确认粒度太细 | `chat-and-guard` 按"角色 + 任务"逐个匹配，且必须在紧邻的上一轮登记，任一字段变化即新提案（`dispatch-proposals.ts`） | 一个 3 Worker 的计划确认了 3 轮；用户自己提的修改也要再确认 |
| D6 | 停摆唤醒太死板 | 固定 25s 阈值，不感知"协调者在等用户" | 协调者说"已暂停"后 33 秒又被唤醒。**#42 已修** |
| D7 | 评审分级过宽 | 高风险路径按子串匹配，测试和 UI 文件也命中；L2 默认建议 1–2 个并行评审 | 评审次数过多。**#42 已修** |
| D8 | 合入按钮误导 | 评审状态为 `none` 的 L1/L2 Worker，「合入」按钮仍可点，点了必然被拦；拦截提示是英文且被截断 | 用户看不出要先评审 |
| D9 | 协调者不遵守评审流程 | 内置 skill 写明 L1/L2 先评审，协调者却让用户去面板合入 | 把用户引向必然失败的路径 |
| D10 | 唤醒缺少全局态势摘要 | `mailbox-pointer-delivery.ts` 唤醒只发“有 N 条新消息请调 `read_board`”，不带全局状态、返工轮数与合法动作 | 多花 2–3 轮无效查询，易漏收尾或给出违背流程的引导，也缺防死磕信号 |
| D11 | 合入审批一刀切阻塞过程自治 | `codex-app-server-pilot.ts` / `orchestration-service.ts` 在 `workspace-write` 下每次 `integrate_worker` / `manage_worker` 都弹审批，`full-auto` 下直接禁止 `integrate_worker`；且 `targetBranch="auto"` 在 `main` 干净时直接改写 `main` | 过程无法免打扰跑完；在隔离集成分支内合入也要步步等人点（或 `full-auto` 直接卡死） |
| D12 | 模型升级与冲突返工缺一步式宿主工具 | `manage_worker action="handoff"`（`worker-lifecycle-service.ts`）不支持传 `model` / `effort`、拒绝同 CLI 升模型/升强度；冲突后无 `sync_base` | 遇限额、卡壳或打回时无法一键升模型/换异构 CLI 接力；合入冲突需多轮手工组织返工 |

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

### 4.1 与 Paseo 的对照（2026-12-02，代码级通读 `getpaseo/paseo` 0.19.0-beta.1）

Paseo 是同生态位的开源 ADE（桌面 / 移动 / Web / CLI，多 Provider）。它的编排是"机制在代码里，策略在 prompt 里"：daemon 提供持久化消息队列、完成订阅和跨主机路由，但没有协调者实体、任务 DAG、评审流水线、验证门或合入门禁，编排模式（committee / handoff / advisor）全部是 SKILL.md 文本。

| 维度 | Paseo | Aha | 取舍 |
| --- | --- | --- | --- |
| 消息 | SQLite 按收件人有序队列；`queue / steer / interrupt` 三档；2s 静默聚合窗（`collecting`）+ `Stop` 暂留（`held`）；回执自带状态感知行动指引（`guidance.ts`）；fingerprint 幂等；pending receipt 抛 `agent_request_outcome_unknown` 不重发 | JSON 快照 mailbox + cursor + waiter；`not_accepted` / `unknown_acceptance` | 两边独立得出"结果未知不重跑"；学 **`steer` 注入**、**唤醒聚合窗 / `Stop` 暂留**与**回执状态指引**（第二层） |
| 完成判定 | 无显式协议：turn 结束 + pending work 分析 + follow 窗口 + `awaitsDelegates` 等待链 + `report-tracker`（已汇报且无新工具时抑制重复唤醒） | 只认 `report_done` | 保留 `report_done`；学**等待传递性**与**冗余唤醒抑制**（第二层） |
| 权限 | 子 Agent 的权限请求通知父 Agent，可 `respond_to_permission` 代答（无服务端白名单）；插件也可经异步事件代答；Hub 无人值守任务（`owner.kind === "daemon"`）直接自动拒绝并附改写指引（`unattended-permission-policy.ts`）；内置工具由 `tool-metadata.ts` 声明 `{ group, scope, permission }` 统一裁剪 | 全部上人；工具暴露边界分散 | 学**白名单代答 + 无人值守自动拒绝附指引 + 声明式工具权限表**（U5，守红线 13） |
| 策略文本 | 机制手册与模式 playbook（`committee / handoff / advisor`）分层；sha256 漂移检测，但更新现有文件时直接覆盖，仅删旧文件/退役旧目录时按 `.paseo-managed-files.json` 保留用户修改 | 一份大 skill + prompt + preamble 三处重复 | 学**分层、manifest hash 追踪与 `advisor` 轻量单顾问模式**，并补齐“更新前比对上次写入 hash、用户改过的不覆盖”（U1d）；**不学**"硬规则只写在 prompt 里" |
| 接力与工作区环境 | `activity-curator` 从 timeline 自动策展接力上下文；用户级 `Agent Profiles`（带 `notes`）；`worktree-include` 安全拷贝被忽略文件（`COPYFILE_FICLONE` + 防 symlink 逃逸）+ 服务端口隔离 | 接力靠前任报告 + 手写 5 行笔记；能力卡按 CLI 粒度；无忽略文件拷贝与端口分配 | 学 **timeline 自动策展**（U6）、**应用侧受控忽略文件安全拷贝**（6B/6A，守红线 13）、**角色档位预设**（U4）与**端口隔离**（6A 按需） |
| 迁移 | SQLite append-only migrations + `min_reader_version` | 迁移框架就绪，尚无 step；新版本只读降级 | 学 **`min_reader_version`**：附加式变更不触发只读降级（5A 首次升版时） |
| 评审 / 验证 / 合入 | 未发现自动化评审、验证门或合入门禁（有基于仓库内 `paseo.json` 的 worktree setup 和人工 diff 评论 UI） | 快照评审、防火墙、L0–L2、集成分支、CAS 清理 | Aha 独有；setup/验证配置坚持放应用侧（守红线 13），不信仓库内文件 |
| 跨主机 / 移动端 | 一等能力（`serverId` 路由、E2EE relay、iOS / Android） | 无 | **不做**，把单机自治做透是差异化 |
| 存储 | 生产使用 `node:sqlite` | JSON 快照 | 结论不变；"实验 API"这条理由在变弱，Stage 8 重评时参考 |

观察项：Paseo `packages/workflows`（durable 状态机 + YAML + 人工 gate，Slice 1，仓库内尚无调用方）若接上其云端 Hub，可能从"云端触发、本地执行"一侧切入同一场景，每季度看一次。

### 4.2 与 Antigravity 多模式编排的对照与"减摩擦、做弹性"原则（2026-12-04）

Antigravity 将复杂协作拆成 `/grill-me` + `/plan`（前置锁边界）、`/goal`（不验完不停）、`/boost`（纵向深算）、`run_workflow`（Python 异步脚本 + 强 JSON schema 批量扇出）、`/swarm`（共享看板 + `@name` 门铃 + `narrator`/`monitor` 后台角色 + `channels`/`fork`/`tasks`）与 `/teamwork`（两阶段里程碑框架）。

- **已领先且死守的底线**：AhaStudio 用零 Token 确定性宿主代码（`run-overview.ts`、`stall-watchdog.ts`、`coordinator-situation.ts`）替代了持续烧模型的 `narrator`/`monitor`；跨厂商异构盲审（红线 6）、应用侧不可变快照验证（红线 12/13/15）、内存 `merge-tree` 预检与崩溃恢复构成了生产无人值守的核心护城河。
- **反观代价与后续准则（减摩擦、做弹性）**：硬底座已到复杂度甜点区上沿，后续不再惯性叠新状态机，转向：
  1. **策略优先薄层化**：新协作范式先落 `playbooks/*.md`（如 `playbooks/swarm-teamwork.md` 吸收两阶段启动、`@role` 门铃纪律、`#seq` 零拷贝与孤儿子助手回收），不把可变策略写死进内核；
  2. **优先削掉现有门禁的误伤**：下一批代码优先做 **6D + 7E（P2-only reject 降级、宿主验证事实与需求变更注入评审 brief、第 2 轮 findings 回归清单）+ 7D（限额/setup 失败不计熔断）**，把"防错"变成"少误杀、少绕弯"；
  3. **宿主参考候选**：批量分片扇出（类似 `run_workflow` / `swarm.tasks`）、热上下文 `fork` 与大群频道视野裁剪继续留在 Stage 8 按需池，由真实试跑痛点触发。

---

## 5. 推进图

```mermaid
flowchart LR
    P0["阶段 0: audit-p2（已合入）"] --> S5A["5A 迁移 + 滚动备份 + 降级可见（已合入）"]
    P0 --> S5B["5B 崩溃点故障注入测试台（已合入）"]
    P0 -.-> S5E["5E 守门棘轮（暂缓）"]
    S5A -.-> S5C["5C 持久化幂等收据（暂缓）"]
    S5B -.-> S5C
    P0 --> S5D["5D 轻量日志 + 诊断包（试跑中）"]
    S5B --> U0["U0 唤醒退避 + 评审分级（#42 已合入）"]
    U0 --> U1A["U1a 放权 + 集成分支免审 + 能力卡 + 验收简报（#45 已合入）"]
    U1A --> U1B["U1b 接力升级 + 唤醒态势摘要 + Worker 智能增强（#46 已合入）"]
    U1B --> U1C["U1c 协调者分诊阶梯 + 组织否决门 + 选人信号（#48 已合入）"]
    U1C --> U1D["U1d 策略单一事实源（playbooks，#50 已合入）"]
    U1C --> U2["U2 合入引导与提示（已完成）"]
    U1C --> S7C["7C 同步基线一步化（提前，冲突自愈，已完成）"]
    U1C -. "仍用逐个确认的用户需要时" .-> U3["U3 整套计划一次确认"]
    U1C -. "试跑后候选（第三层）" .-> U4["U4 项目协作记忆 + 角色简介"]
    S7F -. "Stage 8 按需" .-> SWARM["Swarm 模式（共享任务账本 / 自主认领 / 收敛护栏）"]
    S7C -. "试跑后候选（第二层）" .-> HM["宿主机械智能（打转探测 / 越界预警 / 契约底座 / 负载均衡）"]
    U1C --> S6B["6B 宿主验证执行器（最小版，已合入）"]
    S5B -.-> S6B
    S5A -. "按需补全" .-> S6A["6A 验证配置 + 工作区准备"]
    S6A -.-> S6B
    S6B --> S6C["6C 合入门禁 + Run 级终验 + 跳审需验证（最小版，已合入）"]
    S6C --> U5["U5 白名单权限代答 + 无人值守权限策略 + 工具权限表（#51 已合入）"]
    S6C --> U6["U6 无人值守收尾（自动策略 / 挽救接力 / 结果未知裁定 / opt-in 全自动发布，#53 已合入）"]
    S6C -. "按需补全" .-> S6D["6D 回报证据 + 评审上下文"]
    S7C -. "试跑后候选" .-> S7A["7A 调度: 优先级 / 按 CLI 并发 / 限额自切换"]
    S7C -. "试跑后候选" .-> S7D["7D 失败分类（限额不计熔断）"]
    S5D -. "试跑后候选" .-> S7F["7F 指标 + Run 软预算与回顾"]
    S6C -. "试跑后候选" .-> S7B["7B 文件重叠预检"]
    S6C -. "试跑后候选" .-> S7E["7E 评审成本"]
    S7F -. "有数据后" .-> S8["Stage 8 按需项"]
```

~~5A、5B、5D、5E、7A、7D 互不依赖，可以并行。Stage 6 是主线。~~

2026-12-02 起主线锁定近期步骤：**U1a（#45）→ U1b（#46）→ U1c（分诊阶梯与选人信号）→ U2 + 7C（合入引导与冲突自愈闭环）**。所有虚线节点（Swarm 模式完备化、第二层宿主机械智能、第三层 Repo Playbook 与决策卡 UI、Stage 6 最小版、7A / 7D / 7F、6A / 6D、U3）均为**试跑后候选方向**，不提前写死先后顺序，等 MU 真实试跑后按摩擦记录排序。

> **2026-12-04 进度**：**MU 主线已全部完成**——U0（#42）→ U1a（#45）→ U1b（#46）→ U1c（#48）→ U1d（#50）+ 6B/6C 最小版（`abfd97f`）→ U5（#51）→ U6（#53）→ U2 + 7C（`feat/orchestration-u2-7c`）；后续所有候选方向（M3/M4 与 Stage 8 按需项含 Swarm）由真实试跑摩擦记录驱动排序。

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

> **2026-11-30：暂缓。** 收益比预估小，B7 降为"已知、低优先级"：
> 1. 主要调用方碰不到这个场景。MCP 每次工具调用都新生成 `randomUUID()` 作为 `requestId`（`aha-mcp-server.cjs` `resolveRequestId`），重启后 Agent 重试带的是新 ID，持久化收据匹配不上。只有人在 CLI 里用 `--retry-request <id>` 才会跨重启复用同一 ID。
> 2. 最危险的副作用已有业务层防线：合入和收尾有 `integrationIntent` + `recoverGitPublications`，Worker 启动有 `workerLaunchIntent` + `needs_reconciliation`（#41），`report_done` 按 dispatch 状态只结算一次且不走收据，跨 CLI 接力的 `pending` 重启后变 `needs_attention`。
> 3. §10 第 1 条已核实（`callerPaneId` 跨重启稳定），以后真要做时可沿用现有键。
>
> 下面的设计保留，作为将来重启时的起点。

**前置**：5A（要往状态里加字段）、5B（要用测试台验证重启行为）、audit-p2 已合入。

**设计要点**
1. 收据落盘，两态：`started`（执行副作用**之前**写入并 `flushDurable()`）、`completed`。
2. `completed` 只存脱敏后的小结果：状态码加关键 ID（`dispatchId` / `runId` / 提交 OID）。重放返回 `replayed: true` 和这些 ID，不存完整响应体。
3. 重启后遇到 `started` 的收据：同一 `requestId` 重试返回 409 `request_outcome_unknown`，带当时的动作和目标 ID，提示核对。不重跑。
4. 容量和 TTL 沿用 500 条 / 24h，裁剪并入 `security.prune()`。
5. 收据键目前是 `(action, callerPaneId, requestId)`。**待核实** `callerPaneId` 跨重启是否稳定；不稳定就改用持久的调用方指纹（Orca 的 `mutation_caller_identities` 是这个做法）。

**验收**：重启后重放不重复执行；`started` 返回结果未知；同 ID 异载荷返回 `request_mismatch`；收据里没有凭证。

### PR 5D：结构化日志与诊断包（B9）

> **2026-11-30：只做轻量版，并作为第一次试跑的任务。** 范围缩到三件事：按天滚动的落盘日志（单文件 5MB、目录总量 50MB）、把 `electron/orchestration/` 下 TS 文件的 `console.*` 换成日志调用（`.cjs` 里的 CLI/MCP 输出不动）、设置页"导出诊断包"。下面的固定字段和事件最小集先不做，等有排障需求再补。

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

> **2026-11-30：暂缓。** 等改编排核心明显变吃力、或体量回涨开始影响开发时再做。

以 audit-p2 的 `check-architecture.mjs` 为基础补三条：
1. `electron/orchestration/**` 禁止导入 `electron`。
2. 文件行数棘轮：把 §1.2 的当前值记为上限，只许降不许升；新文件有统一上限。
3. 禁用依赖（`effect`、`tailwindcss`、`@tiptap/*`、`@base-ui/*`）。

另外：
- 新增 `npm run check` = typecheck + `check:arch` + `test:fast`，接入 `ci.yml`。
- 单独一个纯重命名 PR，把按阶段命名的测试文件改成按不变量命名。优先级低。

---

## 6.5 Stage U：协调者自主与使用体验（2026-11-30 起的主线）

**目标**：用户授权一次，协调者在范围内自己决定要不要协作、派谁、用什么模型和强度、要不要评审和验证，过程全自动推进到隔离集成分支 `aha/run/<runId>`，最后进 `main` 留人工一键确认。对应 D1–D12。

**原则**
- 把"每个动作都问人"改成"授权一次，范围内自主，超出才问"。
- 协调者的每个自主决定都留一条带理由的审计记录，在看板上可见。
- 红线 1–15 不动。评审一旦发起，红线 6 的防火墙一条都不放松；放开的只是"要不要评审"（且受红线 15 约束）。
- 新增策略一律默认保持现行为，用户主动选择才生效，换机器或新用户不会悄悄变成不审。

### PR U0：唤醒退避与评审分级（D6 / D7，#42 已合入）

- 停摆唤醒：重复唤醒按 25s → 2 分钟 → 10 分钟退避；协调者在 Run 最后一次进展之后收到过用户真实输入，就不唤醒，有新进展再恢复。
- 评审分级：高风险路径按整词匹配；纯测试/文档 diff 为 L0；L2 默认一个评审，涉及鉴权、权限、审批、持久化时才建议第二个；`.txt`（依赖或构建清单）不再享受任何免审。
- 已知取舍：纯测试改动不再评审，Worker 可能削弱测试而不被审到。若不可接受，可收窄为只对文档免审。

### PR U1：协调者与执行者闭环自治（拆分为 U1a / U1b 连续合入，D1–D4、D9–D12）

> 落地粒度：拆为 **U1a**（1、2、3、6、7 项：放权、集成分支免审、能力卡、协调者智能分诊与验收简报）和 **U1b**（4、5、8 项：`handoff` 升模型/异构接力、唤醒态势摘要、执行者智能增强），两个连续小 PR 落地，先让 U1a 立即可用。

1. **评审策略**（D4，U1a）
   - 新增设置"评审策略"：`强制评审`（现行为，默认）/ `协调者决定`。
   - `协调者决定` 时，未评审的快照也能合入；协调者必须给出跳过理由，记为观测事实并发看板帖，交付行显示"未评审（协调者判断：理由）"。
   - `integrate_worker`、`finalize_run_integration` 和面板「合入」按钮按同一策略处理。
   - 2026-11-30 用户决策：自己使用时选 `协调者决定`，不设服务端底线。接受的风险：未经评审的代码可直接合入，出问题事后从审计记录追查。
2. **过程自治到集成分支，进 `main` 留一键确认**（D11，U1a，2026-12-01 决策）
   - 解决 `codex-app-server-pilot.ts` / `orchestration-service.ts` 对合入与管理动作一刀切拦审批、`full-auto` 下直接禁止 `integrate_worker` 的硬阻塞。
   - 隔离集成分支边界：在协调者自主/免确认模式下，`integrate_worker` 默认合入隔离集成分支 `aha/run/<runId>`（而非 `main` 干净时直接改写 `main`）；对写入 `aha/run/<runId>` 的 `integrate_worker` 以及 `manage_worker`（含 `handoff`、后续 `sync_base`）放开会话审批弹窗（`full-auto` 下同样可用）。
   - 主分支闸门：**`finalize_run_integration`（以及显式 `targetBranch="main"`）保留人工一键确认**，协调者完成整轮集成后汇总 diff 与检查结果，由用户在面板或确认卡片一键合并进 `main`。
3. **Agent 能力卡**（D2 / D3，U1a）
   - `list_coding_agents` 和协调者提示词给出每个 CLI 的：介绍、能力（是否支持只读沙箱、headless 还是终端、MCP 是否就绪）、当前负载、是否被限额、默认模型（读 AhaStudio 设置，没有则读 CLI 自身配置）、可用模型、强度档位。
   - 允许只传 `effort` 不传 `model`（用 CLI 默认模型）。先逐个核实各 CLI 是否支持，不支持的给明确报错。
   - 限额状态只展示，不持久化（持久化归 7A）。
4. **一键换更强模型 / 异构 CLI 接力**（D12，U1b，2026-12-01 决策）
   - 基于现有 `manage_worker action="handoff"`（`worker-lifecycle-service.ts`）做实宿主能力，不靠提示词让协调者手工关旧开新：
     - MCP schema 与服务端新增可选参数 `model`、`effort`，并接入 `startFollowUp` 已预留的 `handoff.model` / `handoff.effort` 字段；
     - 放开同 CLI 接力限制：当 `model` 或 `effort` 发生变化时，允许同一 CLI 原地升级/切换模型或强度（例如低强度升 `xhigh`、轻量模型升旗舰模型）；
     - 若目标 Worker 仍在运行中，允许通过显式标志（如 `stopIfActive`）先安全停机再接力，减少多轮往返；
     - 交接上下文保留 5 行精简**“防重踩坑笔记”**（已排除思路、精确卡点、剩余风险），接力者不重走死胡同；
     - 严格沿用现有静默快照校验（红线 9）与 `authorCliIds` 累加（红线 6），确保同 worktree 单写者且后续评审仍避开所有经手过的 CLI。
5. **结构化唤醒态势摘要与返工轮数提示**（D9 / D10，U1b，2026-12-01 决策）
   - 改 `mailbox-pointer-delivery.ts` 的协调者直投唤醒文本（不再只发一句“有 N 条新消息请调 `read_board`”），在系统唤醒消息中自动附带紧凑的当前 Run 态势摘要：
     - 刚发生的关键事件与对应 `#seq`；
     - 各 Worker 当前状态（运行中 / 已结算待合入 / 待评审 / 待回答问题 / 限额或失败）、风险分级（L0/L1/L2）、**当前已返工轮数**以及 Worker 自报的不确定点摘要（在 7F 之前先提供最轻的防死磕刹车信号）；
     - 当前策略下每个待处理 Worker 允许的下一步合法动作（例如 `可合入集成分支` / `需先评审` / `需回答问题` / `可一键发布到 main`）。
   - 让协调者醒来第一眼掌握全局，减少多轮 `team_status` / `read_board` 查询，并从源头消除把用户引向必然被拦路径的幻觉。
6. **协调者智能分诊、双盲诊断、自治边界与缝隙验收简报**（D1 / D9 / D11 / D12，U1a）
   - **先探路再拆分**：单文件或改动明确的小任务自己做或只派一个 Worker；复杂任务先由协调者自己或 1 个轻量只读 Worker 摸清真实文件与依赖边界，确认能并行且文件不重叠再拆多个可写 Worker。把"Do not do the delegated work yourself"改为"小任务和轻量探路可以自己处理"。
   - **异构双盲诊断 / 方案竞速**：遇到根因不明的疑难 Bug 或高风险架构选型时，充分利用本机多 CLI 优势，并行派 2 个异构只读 Worker 独立排查或给方案，对比共识与分歧后再定实现方案。
   - **动态选 Agent、模型和强度**：只读任务优先用支持只读沙箱的 CLI；被限额的 CLI 不选（用户指定除外）；机械改动/初稿用低强度，设计和排查用高强度；遇到限额、卡壳或评审打回时直接调用增强后的 `manage_worker(action="handoff", agent/model/effort)` 升模型或换异构 CLI 接力；评审仍严格避开所有经手过的 CLI（红线 6）。
   - **常规异常自愈闭环**：评审打回、合入冲突（7C 后）、限额与卡壳由协调者自行组织返工、接力或同步基线，并自动合入到 `aha/run/<runId>`，不打断用户。
   - **明确“只在 3 类情况问人”**：① 需求或架构存在真实歧义；② 涉及高风险/破坏性操作或越权；③ 返工/失败触及上限。
   - **“一键进 `main`”缝隙验收简报**：所有 Worker 合入 `aha/run/<runId>` 完成后、请用户一键确认进 `main` 之前，协调者调 `inspect_run_diff` 重点复核跨 Worker 接线遗漏与重复逻辑，并输出 4 段精简交付简报（① 原始需求逐条对照完成度；② 跳过评审的项与理由；③ 已跑过的检查；④ 最值得人工扫一眼的 1–2 个风险点）。
   - 评审：按风险决定审不审、审几轮；`强制评审` 策略下 L1/L2 必须先评审再合入，不能把用户引到必然失败的合入路径。
   - 验证：Stage 6 之前，需要时派一个只读 Worker 跑测试；Stage 6 之后，宿主验证作为协调者可选的模式。
   - Worker 复用：见下方"Worker 生命周期策略"。
7. **确认**（D5，U1a）：用户选择"不确认"，直接用现有设置「派活前确认 → 自动派发免确认」（`auto`），不改代码。保留限制：协调者仍不能自行启动 `full-auto` 权限的 Worker。
8. **执行者（Worker）智能增强**（U1b，2026-12-01 决策）
   - **领地地图注入**：派发时在 `worker-dispatch-preamble.ts` 自动附带同 Run 活跃兄弟 Worker 的 `@role + files` 边界，要求跨领地改接口先在看板发契约变更、不私改他人文件。
   - **开干前 30 秒质疑权（Pushback）与 3 行计划**：动手前核实前置假设，发现明显更优方案或假设错误立刻 `ask_coordinator` 建议改道；中大型任务先发 3 行改动计划到看板，不等批准继续干，便于协调者中途纠偏。
   - **`report_done` 自报不确定点**：增加可选 `uncertainties[]` 字段，让 Worker 显式申报拿不准的边界或受环境限制未跑通的检查，仅供**协调者与接力模型**精准聚焦高危处（不传入对抗评审者，守住红线 6 防锚定防火墙）。
   - **卡壳自报**：同一报错连续 2 轮无进展时，携带“已排除思路 + 精确卡点”主动 `blocked` 或申请协调者 `handoff` 升模型/换异构 CLI，不硬刚到超时。

**验收**：两种评审策略下各跑一遍 `tests/orchestration-adversarial-review.test.mjs`；`协调者决定` 时，没有理由的跳过评审被拒绝，有理由的留下审计记录；在 `workspace-write` 与 `full-auto` 会话下，合入隔离集成分支 `aha/run/<runId>` 免弹窗且成功，而合入 `main` 仍需人工确认；`manage_worker(action="handoff")` 支持跨 CLI 与同 CLI 升级 `model`/`effort` 且 `authorCliIds` 正确累加；系统唤醒消息带结构化态势摘要、返工轮数与不确定点摘要且不含凭证；Worker preamble 包含兄弟领地地图；用一次试跑确认协调者能自主探路分诊、常规返工不打断用户、最终汇总到 `aha/run/<runId>` 并给出 4 段缝隙验收简报等人一键确认进 `main`。

### PR U1c：协调者分诊阶梯、三否决门与选人信号补齐（D1 / D2 / D3，2026-12-02 新增）

**目标**：把 U1a/U1b 零散的派发提示升级为连贯的**“默认单 Agent、按信号分级、三否决门防乱拆、按任务性质选平行拓扑”**决策框架，避免对强耦合或小任务盲目扇出导致 token 浪费与信息不对齐。

**改动范围（百行级、零新状态机）**
1. **重构 `electron/orchestration/coordinator-prompt.ts`**：
   - 将 **Step 0 任务分诊与拓扑阶梯** 提到首段，取代开头偏向“优先派活”、文末才补一句“小任务自己做”的偏置结构；
   - 压缩写入四维判断（任务类型 / 确定性 / 耦合度与可拆性 / 风险等级）、**三条组织失败否决门**（通信轮次 > 1 否决并行、边界不自包含否决拆分、无法局部独立验证优先单 Worker）、**纵向 `handoff` 提档优先于横向加人**、以及进入多 Agent 时默认先用星型中心化、按需开局部契约 Hybrid 边的约束；控制总 token 占用不膨胀。
2. **精修 `aha-mcp-server.cjs` 的 `delegate_task` 字段说明**：强调并行可写 Worker 必须提供互不重叠的 `files`、存在前置接口依赖时使用 `codeDeps`、并填写可独立执行的 `acceptance` 命令。
3. **透明分诊短说明**：约定协调者在首次进入多 Worker 协作前，用 1–2 句极短说明交代“为何不单做、选用的协作模式、各角色边界与契约”（纯透明与自检，不增加审批卡点）。
4. **补齐 `agent-roster.ts` `selectAgentForTask` 的两个低垂信号**：只读 `research` / `review` 优先加权 `readOnlySandbox=true` 的 CLI；自动选人避开内存态 `limitSignal` 已限额的 CLI（限额持久化与按 CLI 并发上限仍归 7A）。

**验收**：单测覆盖 `coordinator-prompt.ts` 关键分诊顺序与 `selectAgentForTask` 的只读沙箱/限额加权；结合 5 类典型任务（单点小改、强耦合大重构、疑难根因排查、无重叠多模块并行、接口未定跨模块需求）在试跑中验证分诊命中率。

### PR U1d：协调者策略单一事实源（2026-12-02 新增，紧随 U1c）

**问题**：同一套策略散在 `coordinator-prompt.ts`、`worker-dispatch-preamble.ts` 与 `orchestration-skill-sync.ts` 内置 `SKILL.md` 三处。D9（skill 写明先评审，协调者却引导用户去面板合入）就是三处文本不一致的结果。协调者自主权越大，策略文本越是决策质量的本体。

**改动范围**
1. 内置 skill 分层：`SKILL.md` 瘦身为机制索引 + 红线摘要 + playbook 索引；`references/*.md` 仍是机制手册；新增 `playbooks/`：`triage-ladder.md`（分诊阶梯与三否决门）、`advisor.md`（单异构只读顾问给第二意见与转发 skill，介于 S0 与双盲之间、省一半成本，借鉴 Paseo `paseo-advisor`）、`dual-blind.md`（异构双盲诊断）、`review-verify.md`（评审与验证纪律）、`handoff-briefing.md`（交接模板，扩展 U1b 的 5 行笔记）、`rework-escalation.md`（返工轮数与升级给人）。
2. `coordinator-prompt.ts` 与 Worker preamble 只保留红线和指向 playbook 的一句话指针，删除重复正文；总 token 不增。
3. 同步加漂移检测：用 manifest 记录每个受管文件上次写入的 sha256，更新前比对磁盘当前 hash，用户改过的文件不覆盖、只提示有新版本（借鉴 Paseo `orchestration-skills/internal/operations.ts` + `sync.ts` 的 manifest hash 思路，并补齐其 `syncDirectoryFiles` 更新现有文件时仍会覆盖的缺口）。
4. **边界**：违反后会出事故的规则（结算、投递、防火墙、合入门禁、快照绑定）留在服务端代码；playbook 只承载"怎么做更好"，不承载"必须做"。

**验收**：三处不再出现同一策略的重复正文；用户改过的 playbook 在应用升级后保持不变；U1c 的 5 类典型任务试跑中，协调者引用的策略与 playbook 一致。

### PR U5：白名单权限代答与无人值守权限策略（2026-12-02 修订三提进 MU，排在验证门之后）

1. **白名单代答**（借鉴 Paseo 父 Agent 的 `respond_to_permission`）：Worker 的权限请求先到协调者，属于服务端白名单的低风险类别（例如 worktree 内只读命令、已授权的验证命令）由协调者代答并留审计。
2. **无人值守权限策略**（借鉴 Paseo `unattended-permission-policy.ts` 对 Hub 无人值守任务“直接拒绝并附改写指引”的思路，并叠加白名单分层）：新增设置"无人值守"；开启后，白名单外的请求不再挂起等人，而是**自动拒绝并附指引**（说明被拒原因与可行替代做法），让 Worker 换路径完成；连续被拒达到阈值时进态势摘要，由协调者决定换 Worker / 换 CLI / 升级给人。
3. **声明式工具权限元数据表**（借鉴 Paseo `tool-metadata.ts`）：用统一元数据表声明内置 MCP 工具的 `{ group, scope, permission }`，按调用方角色（协调者 / 可写 Worker / 只读 Worker / 评审者）统一裁剪暴露给模型的工具列表，并为后续角色级外部 MCP 隔离打底。
4. 红线 13 不动：宿主执行的命令仍须经人授权，白名单与无人值守开关只能由用户在应用侧配置。

**验收**：白名单内请求零人工完成；无人值守下白名单外请求不阻塞 Run，拒绝原因写回 Worker；所有代答与自动拒绝都有审计记录。

### PR U6：无人值守收尾（2026-12-02 修订三新增）

1. **验证就绪后默认 `协调者决定`**：仓库已配置验证命令时，新 Run 的评审策略默认 `协调者决定`（受红线 15 约束）；未配置时保持 `强制评审`。
2. **评审轮次耗尽先自动接力**：2 轮评审仍未通过时，不直接升级给人，先由协调者用 `manage_worker(action="handoff")` 换更强模型或异构 CLI 再做一轮（含返工与评审），仍不通过再升级给人。接力只发生一次，计入返工轮数与 7F 软预算。同时增强接力上下文：宿主从 `WorkerTimeline` 自动策展最近改动文件、失败命令与报错尾部（过滤冗长外部工具入参、按字符预算倒序保留，借鉴 Paseo `handoff-context.ts` + `activity-curator.ts`），不完全依赖前任 `report_done` 或手工笔记。
3. **结果未知由协调者裁定**（红线 14 修订）：`needs_reconciliation` 的 dispatch 进态势摘要，协调者调用只读检查（Worker 时间线、diff、工作区状态）后选择续做 / 重开 / 放弃，决定与证据摘要记为观测事实；宿主不自动重发。
4. **opt-in 全自动发布到 `main`**（决策 11 修订）：新增设置"全自动发布"，默认关闭。开启后，`aha/run/<runId>` 的 Run 级宿主验证通过，且 Run 评审通过（或按策略有理由跳过）时，协调者可直接 `finalize_run_integration`，免人工确认。只合入本地目标分支、不推远端，可 `git revert` 回滚；发布后发一条带 4 段验收简报的回顾帖。
5. **可选（试跑后）**：借鉴 Paseo 的 heartbeat（长任务定时唤醒协调者继续推进）与 PR/CI 订阅（CI 失败、新评论自动喂回协调者返工）。

**验收**：配置好验证命令并开启无人值守与全自动发布后，一个包含 2 个可写 Worker 的典型 Run 从授权到进 `main` 零人工接触；任一机器检查失败时 Run 不发布并给出汇报。

### 人工接触点清单（2026-12-02 修订三）

| 人工接触点 | 现状 | 改为 | 用什么顶替人 |
| --- | --- | --- | --- |
| 派发确认 | `auto` 模式已免确认 | 不变 | — |
| 权限审批（频率最高） | 全部上人 | 白名单由协调者代答；白名单外在无人值守下自动拒绝并附指引（U5） | 白名单 + 自动拒绝兜底 |
| 跳不跳评审 | 默认 `强制评审` | 配了验证命令后默认 `协调者决定`（U6） | 红线 15：宿主验证 |
| 评审 2 轮耗尽 | 直接升级给人 | 先自动 `handoff` 接力一轮（U6） | U1b 接力能力 + 软预算 |
| 结果未知 | 交人核对 | 协调者凭证据裁定并留审计（U6，红线 14 修订） | 证据 + 审计 |
| 验证命令授权 | 每仓库配一次 | 协调者从 `package.json` 等推荐，人确认一次；**保留**人工 | 一次性成本；防 Worker 把验证改成 `exit 0` |
| 进 `main` | 必须一键确认 | opt-in 全自动发布（U6，默认关） | 验证门 + 可逆性（本地合入、不推远端） |
| 卡住 / 预算耗尽 | 升级给人 | 7F 软预算先自行收敛，再汇报 | 预算护栏 |

目标形态：人只做两件一次性的事，**配一次验证命令**、**授权一次目标**；日常 Run 零接触跑完。

### PR U2：合入引导与提示（D8，与 7C 紧邻推进）

- `强制评审` 策略下，评审状态为 `none` 的 L1/L2 Worker：「合入」按钮改为"需先评审"，或直接引导到「异构审查」。
- 拦截原因改为中文并完整显示。
- 面板清晰区分“已合入集成分支 `aha/run/<runId>`”与“一键合并到 `main`”动作。
- 与提前至本阶段的 **PR 7C（`sync_base` 一步同步基线）** 配合，补齐“合入引导清晰 + 冲突自动同步/转交返工”的闭环。

### PR U3：整套计划一次确认（D5，按需）

用户已改用 `auto`，此项只服务仍用 `chat-and-guard` 的用户，优先级下调。方向：一次确认覆盖整套计划，依赖写成角色名（`@w1`），启动时再解析成任务 ID；用户在确认时提的修改直接按修改后的版本生效；用绑定 `proposalId` 的提案卡片代替自由文本确认。注意：现在只有 `pty` / `session` 来源算用户回合，回答原生提问不算，接 ask 类工具时要一并处理。

### PR U4：项目协作记忆（Repo Playbook）与角色简介（跨 Run 复利，候选）

触发条件：试跑中反复出现"每次都要给新 Worker 重新解释项目/环境坑/个人偏好"。把原“角色简介”升级为更通用的仓库级协作档案（项目构建与测试坑、高冲突目录、各 CLI 在本仓库的实测强项、个人偏好与角色简介）：每次 Run 结束后从本次返工与排查自动提炼 1–2 条极短教训，经用户一键确认后沉淀，新 Run 自动注入。同步支持用户级**角色档位预设（Agent Profile）**（在 CLI 能力卡之上配置 `名称 + CLI + 模型 + 强度 + 适用场景 notes`，供协调者按场景选档位，借鉴 Paseo `list_profiles`）。做法与下方第 3 层保持一致（纯文本/结构化档案，不持久化长会话）。

### 智能增强三层演进清单（2026-12-01 补充）

把“协调者 + 执行者 + 宿主确定性感知”的智能增强按改造成本拆为三层，确保全量保留且不拖慢近期交付：

| 层级 | 包含项 | 落点与节奏 |
| --- | --- | --- |
| **第一层：顺手带走**（极低成本，无重型状态机） | 异构双盲诊断/方案竞速、“一键进 `main`”4 段缝隙验收简报；Worker 领地地图注入、开干前 30 秒质疑权与 3 行计划、`report_done` 自报 `uncertainties[]`、卡壳自报与 5 行踩坑交接笔记 | 直接并入 **U1a / U1b**（近期锁定） |
| **第二层：宿主“机械智能”小模块**（百行级确定性感知） | ① **原地打转探测器（Thrashing Detector）**：监测 `WorkerTimeline`，同文件反复改且命令持续失败 ≥ 3 轮即在态势摘要亮黄灯，配合 `handoff` 自动升模型破局；② **领地越界实时预警**：可写 Worker 动到兄弟声明的 `files` 时实时轻量提醒（与 7B 合并）；③ **契约底座并行扇出**：允许新 Worker 直接基于 `aha/run/<runId>` 的类型/接口底座 commit 切 worktree 并行开跑；④ **动态负载均衡提示**：态势摘要标出“空闲常驻 Worker vs 长尾卡顿 Worker”，提示协调者分流收尾；⑤ **等待传递性**（2026-12-02，借鉴 Paseo `awaitsDelegates`）：Worker 在等兄弟 Worker 时不判停摆，停摆判定跟随被等待者；⑥ **`message_worker` 可选 `steer`**（2026-12-02，#47 已铺底层）：协调者纠偏时注入进行中的 turn，不必等 turn 结束；⑦ **唤醒聚合窗、`Stop` 暂留与回执状态指引**（2026-12-03，借鉴 Paseo `delivery.ts` / `guidance.ts` / `report-tracker.ts`）：2s 静默窗合并短时间内连续到达的多个 Worker 结算/验证唤醒，人工 `Stop` 后队列进入 `held` 暂留，`message_worker` / `delegate_task` 回执附带接收方实时状态与下一步指引（防重复催单与盲目轮询），已显式汇报且无新工具活动时抑制冗余唤醒 | **试跑后候选**，随 U2 + 7C 之后按真实摩擦逐个插拔 |
| **第三层：跨 Run 复利与决策 UI** | ① **项目协作记忆（Repo Playbook）**：Run 结束自动提炼 1–2 条教训，一键确认沉淀（并入 U4 / 7F）；② **面板一键合入决策卡 UI**：将协调者的 4 段缝隙验收简报直接渲染为面板确认卡，点击即触发 `finalize_run_integration` 进 `main`（承接 U2） | **试跑后候选**，配合 U4 / 7F / U2 迭代 |

### Worker 生命周期策略（2026-11-30 决策）

现状：同一 Run 内 Worker 已按角色常驻——结算后空闲不耗资源，`message_worker` 在原会话续做；空闲 5 分钟后进程休眠，`providerSessionId` 落盘，下次凭 `ResumeClaim` 原地复活（重启后也可以）；`keepResident=true` 合入后保留角色续做下一波。角色范围是单个 Run（`findRunWorkerByRole(runId, role)`），跨 Run 没有持久角色。

| 层 | 策略 | 理由 |
| --- | --- | --- |
| 评审、验证 Worker | 永远一次性 | 防锚定是评审有效的前提（红线 6） |
| 实现类 Worker | Run 内常驻，跨 Run 丢弃（现机制，不加代码） | 保留上下文；跨 Run 长会话会上下文腐化，CLI 自动压缩可能丢信息 |
| 跨 Run 的长期角色与项目记忆 | 不持久化会话，持久化提炼出的**项目协作记忆（Repo Playbook）与角色简介**（构建坑、CLI 强项、负责目录、项目约定、踩过的坑），每次注入新 Run / 新 Worker | 无上下文腐化、人可读可改、不加持久化状态机、跨 CLI 通用 |

协调者的复用规则（并入 U1）：后续任务和原来的文件、上下文相同就复用原 `@role`；换了主题或会话已经很长就开新 Worker。是否做第 3 层，等 7F 能量化"冷启动花了多少轮、多少 token"后再定。

### 协调者分诊与多 Agent 平行拓扑策略（2026-12-02 决策，参考 Stanford CS329Z）

核心原则：**复杂性单向递增，默认 Single-Agent**（能用确定性工具不用 Agent，能单 Agent 不盲目拆多 Agent；确认需要多 Agent 后，在三种平行的协作拓扑中按任务性质选用）。

#### 1. 四维分诊信号（替代一维“简单/复杂”）
- **任务类型**：探路/问答（`research`）、疑难排障（`debug`）、架构选型（`architecture`）、确定性实现/测试/文档（`implementation` / `tests` / `docs`）、独立审查（`review`）。
- **确定性**：根因、改动边界与共享接口是否已明确；不明确时禁止直接拆可写 Worker，先只读探路收敛。
- **耦合度与可拆性**：改动是否集中在强共享状态/同一调用链；能否切出文件集不相交、接口已锁定的子块（决定单 Agent 还是并行多 Agent 的核心分水岭）。
- **风险与成本收益比**：是否触及 L2 核心边界（状态机/持久化/并发/鉴权）；并行或职责隔离的收益是否大于冷启动与对齐成本。

#### 2. 成本递增决策阶梯与三条否决门

| 层级 | 执行形态 | 适用条件 | 模型 / 强度与防失控规则 |
| --- | --- | --- | --- |
| **Level 0** | **确定性工具 / S0 协调者直做** | 一条命令能直接核实的事实（`rg`、`git diff`、`tsc`、定向测试），或需求清晰、1–3 个紧耦合文件的小改动 | 零派发开销；绝不派 LLM 去猜命令可直接给出的事实 |
| **Level 1** | **S1 单 Worker 深做**（+ 按风险配 **M1 一次性异构独立评审**） | 改动体量大或难度高，但**强耦合 / 共享上下文紧密**，或需要独立 worktree / 专用编码 CLI | **纵向提档优先于横向加人**：遇难调高 `effort`、换强模型或用 `handoff` 接力；L2 必配异构评审 |
| **Level 2+** | **Multi-Agent（三种平行拓扑按任务选用）** | 必须先通过下方**三条组织失败否决门**，再按任务特性在中心化 / 混合 / Swarm 中三选一 | 统一遵守单写者 worktree、评审防火墙（红线 6）与 `main` 人工一键确认 |

**三条组织失败否决门（防烧 Token 与核心信息不对齐）**：
1. **通信轮次否决**：若预估子任务在实现中需超过 1 轮接口来回对齐 → 否决直接并行写，合并回 **S1** 或改**契约先行再扇出**。
2. **边界自包含否决**：若说不清各角色的文件边界、输入契约与结束标准 → 否决拆分，先探路收敛。
3. **可独立验证否决**：若子任务无法局部独立验证、必须全拼在一起才能测 → 优先 **S1**。

#### 3. 三种平行的 Multi-Agent 协作拓扑

| 拓扑模式 | 协作机制 | 典型适用场景 | 成本特征与工程护栏 |
| --- | --- | --- | --- |
| **模式 A：中心化（Orchestrator-Worker / 星型）** | 协调者统一拆解、下发契约与集成；Worker 之间默认**零横向对话**，只向协调者 `report_done` | **默认多 Agent 起点**：无重叠分区并行（M3）、异构只读双盲诊断（M2）、契约先行再扇出（M4）、实现 + 独立评审（M1） | 通信开销最低、上下文最干净；缺点是协调者承担中枢调度 |
| **模式 B：受控混合（Hybrid）** | 中央协调者掌全局进度与集成；有依赖的 Worker 按领地地图规则点对点 `@owner` 同步接口微调；无关/评审节点保持红叉隔离 | 跨模块并行但局部共享契约在实施中可能小幅演进 | 兼顾全局秩序与局部灵活性；通信与规则复杂度高于星型，仅按需开启局部 `@owner` 边，禁止全员刷屏 |
| **模式 C：去中心化（Swarm，平行模式）** | 成员基于共享看板与任务账本自主认领任务、点对点 `@role` 接力、按需受控派生子助手（`allowSubWorkers`）并自组织推进 | 开放式大规模探索、多维度并行调研、动态发现子问题的攻关任务，或用户显式启用 Swarm 自主协作 | 消除中央调度瓶颈、探索弹性最高；**必须配套护栏**：可写节点仍独占 worktree、评审仍走红线 6 防火墙、防环形 `@mention` 刷屏与 Run 软预算收敛、最终仍经 `aha/run/<runId>` 与人工一键确认发布进 `main` |

> **演进节奏**：近期 MU（U1c + U2 + 7C）先把 Level 0/1 分诊、中心化星型与受控 Hybrid 跑透；**Swarm 模式完备化**（共享任务账本原子认领、Peer 自驱交接与防环形刷屏收敛护栏、Run 级 `centralized | hybrid | swarm` 平行模式切换）列入试跑后候选池，与第二层宿主机械智能、7F 软预算协同落地。

---

## 7. Stage 6：确定性验证门（候选方向，待 U1 + 7C 试跑后排序）

~~这是 v8 的主线，对应 A1–A4 和 C7。~~ 对应 A1–A4 和 C7。2026-12-01 起作为**试跑后候选方向**排在 MU（U1 + U2 + 7C）之后。如果试跑表明“协调者跳过评审后，Worker 自称完成但实际不过编译/测试”成为主要痛点，就先做最小版（6B + 6C 核心，验证配置先放设置里，不做 `setup`），失败时把脱敏后的失败尾部报给协调者由其自动打回返工；6A、6D 视试跑结果再补。

> **2026-12-02 修订二**：**6B + 6C 最小版提进 MU**，排在 U1c 之后、与 U2 + 7C 并行，不再等痛点出现。理由：U1a 已允许跳审并免审批合入集成分支，全自动模式下编译失败要到最后进 `main` 才暴露，"等试跑出现痛点"这个触发条件在自主模式下失效。最小版范围不变（验证配置放应用侧设置，不做 `setup`）；6C 增加一条：`协调者决定` 策略下跳审合入必须有 `passed` 验证记录（红线 15，修订三已生效）。6A、6D 仍按需。

### PR 6A：验证配置与工作区准备（A4，红线 13）

**配置放哪**：应用侧设置，按仓库根路径存，UI 填写。不放仓库内文件，因为 Worker 能改仓库里的任何文件。（从仓库内的建议文件导入、经用户确认后生效，可以作为后续增强。）

**配置内容**
- `setup[]`：工作区准备命令，例如本仓库是 `npm ci` 加 `node node_modules/electron/install.js`。
- `copyIgnored[]`（按需，借鉴 Paseo `worktree-include/copy.ts`，配置放应用侧以守红线 13）：允许从主仓复制到新建 worktree 的本地未追踪忽略文件（如 `.env.local`），严格校验源与目标均被 gitignore、逐段禁止 symlink 逃逸，优先使用 `COPYFILE_FICLONE`（写时复制）。
- `verify[]`：验证命令，每条有 `name / command / timeoutMs / required`，例如 `npm run typecheck`、`npm run test:fast`。
- 策略：`required | advisory | off`，默认 `off`，不影响现有用户。
- 配置整体算一个 `configHash`，验证记录绑定它。

**工作区准备**
1. Worker worktree 创建后执行 `setup`（以及按需的 `copyIgnored` 与并行服务端口防冲突环境变量分配，借鉴 Paseo `worktree-bootstrap.ts`）。失败则本次启动失败，归类为可重试的 `setup_failed`（见 7D），不投递 prompt。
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
1. **在哪跑**：专用的 detached worktree，检出到待验证的 `snapshotOid`，复用 `createDetachedReviewWorktree` 的机制，用独立前缀。不在 Worker 的 worktree 里跑：Worker 可能还在写，而且验证要对不可变快照负责。（最小版在 6A `setup` 尚未落地前，可先支持应用侧配置的少量忽略文件/只读依赖安全复制，复用 `COPYFILE_FICLONE` 与 symlink 防逃逸校验，避免裸 worktree 因缺 `.env` 或依赖直接跑不起来。）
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
5. `runFinalizeIntegration`：在 `aha/run/<runId>` 的顶端提交上跑一次 Run 级验证，通过后再供用户一键确认发布到目标分支 `main`。记录绑定集成分支的头提交。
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
4. **（2026-12-02，A7）** 评审 brief 增加"协调者确认的需求变更"一段，只接受协调者来源（服务端校验发送者不属于作者 lineage），作者自述仍被防火墙挡住。
5. **（2026-12-02 修订三，P3 已定）** `report_done.uncertainties` 按 `reviewFocus` 的方式转给评审者：只给位置与一句话主题，附"忽略其中关于已测试、已验证的结论性说法"规则；对兄弟 Worker 继续隔离。U1b"严格隔离评审者"的约定相应修订。

---

## 8. Stage 7：编排执行优化（除 7C 提前外，均为试跑后候选方向）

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

- 启动可写 Worker 前，把它的 `files` 和同 Run 内活跃可写 Worker 的 `files` 比对，有重叠就在回执里提示（作为否决门 ② 的宿主护栏：提醒协调者考虑合并回单 Worker S1 或改为契约先行再扇出）。只提示，不阻断。
- Worker 结算时宿主已有 `changedFiles`。和其他活跃 Worker 的已变更文件求交集，有交集就发一条看板帖给 `@coordinator`，建议先合谁、后同步谁。
- `team_status` 和 `inspect_run_diff` 输出推荐的合入顺序。
- 验收：重叠时提示出现且只出现一次；不改变任何既有门禁。

### PR 7C：同步基线一步化（C5 / D12）

> **2026-12-01：提前至 U1 之后（与 U2 紧邻）。** 这是实现“合入冲突自动解、不打扰人”闭环的关键拼图，不必等 Stage 6 完成再做。

- 新增 `manage_worker action="sync_base"`（与 `handoff` 一样，过程免审批弹窗）。
- 前提：Worker 空闲，拿到 `ResumeClaim`（红线 9）。
- 宿主先用 `merge-tree` 预检。干净就在 Worker 的 worktree 里把目标分支的最新提交并入；有冲突就不动工作区，直接生成列出冲突文件清单的返工指令并可选一步派发给该 `@role`，减少协调者手工组织语言和多轮往返。
- 快照变了，旧的评审和验证记录自动失效（红线 12），需要重新走验证。
- 验收：干净同步后快照前进；冲突时工作区原样且冲突清单直达原 Worker；旧记录失效。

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
5. **（2026-12-02，A5 / A6）** P2-only 的 explicit reject 降级为"通过 + 附建议"，P2 findings 转给作者作为非阻塞改进项；第 2 轮评审附上一轮 findings 的位置清单（只给位置与标题，不给 verdict 与措辞），作为"是否修复"的回归确认，与独立审查分开（修订三 P2 已定，修订决策 4）。

> **2026-11-30**：#42 已经降低了一部分评审成本（纯测试/文档免审、整词匹配、L2 默认一个评审），阈值本身没动。U1 的"协调者决定"策略进一步让评审变成可选。

### PR 7F：指标、Run 软预算与回顾（C8 / C9）

- 从观测事实派生每个 dispatch 的：排队时长、启动到首个 turn 的延迟、turn 数、返工次数、评审轮数、验证耗时、合入被拦次数，以及**组织协同指标**（Worker 间横向消息轮次、合并冲突/返工占比），用于量化复盘多 Agent 协同税并作为 Swarm 模式收敛预算底座。
- 聚合 `WorkerTimeline` 各 turn 的 `usage`，得到每个 Worker 和每个 CLI 的用量。
- **Run 级软预算提示（2026-12-01 新增）**：在协调者的唤醒态势摘要里附带本轮已用轮数、返工次数与耗时，接近软预算上限时提醒协调者主动收敛并向用户汇报，防止自主模式死磕烧 Token。
- Overview 增加一行"本轮耗时和用量"；`run-finalize` 后发一条回顾帖。
- 有了这些数据再回头调整 §1.3 的阈值，不凭感觉改。
- **（2026-12-02，A8）先做跳审率**：本 Run 跳审占比显示在看板与 4 段验收简报里。**无人值守连续运转时长**（从授权到需要人介入）作为对外北极星指标。

> **2026-11-30 / 2026-12-01**：7F 与 7A、7D 一起作为 MU 试跑后的**高优先候选方向**（限额自切换 + 失败分类 + Run 级软预算与回顾），等 U1 + 7C 真实试跑后，结合摩擦记录与 Stage 6 最小版共同排序。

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
| **Swarm 模式完备化（平行拓扑）** | MU 试跑稳固后，开放式探索 / 自组织多点攻关成为高频需求 | 新增 Run 级协作模式选择（`centralized \| hybrid \| swarm`）、共享任务账本原子认领、Peer 自驱交接与防环形 `@mention` 刷屏/软预算收敛护栏；写节点仍守单写者 worktree、红线 6 与 `main` 人工确认 |
| 按依赖组裁剪看板视野 | 单 Run 并行可写 Worker 常态 ≥ 5 个、广播噪音明显 | 在评审防火墙之外支持按任务/依赖组过滤 `listBoardPosts` 视野，实现动态“红叉”降噪 |
| 角色级外部 MCP 工具白名单 | 接入高危外部 MCP（数据库/浏览器/部署等）需最小权限隔离 | 按角色配置可用工具子集，补齐 Specialization 的 `tools` 隔离维度 |

继续暂缓：全量事件溯源、多频道、联合回滚、多机联邦（v7 §5）。

---

## 10. 待核实与已决策

动手前先确认的事实：

1. `callerPaneId` 跨应用重启是否稳定（影响 5C 的收据键）。
   **已核实（2026-11-30）**：字符串本身稳定，但不代表同一个进程。
   - 终端 pane：ID 是 `local-${terminalId}`，daemon ID 由它确定性派生；pane 密钥落盘在 `userData/orchestration-pane.key`，重启后 token 不变。daemon 存活就重新 attach 同一进程，daemon 没了则同一 ID 下起新进程。
   - headless Worker：`${cli}-worker-${uuid}`，复活时沿用原 ID；`workerKey` 每次启动重新随机，旧 token 失效（旧进程本来也随应用退出）。
   - Agent session：`agent-session-${uuid}`，随会话载入；`sessionKey` 每次启动重新随机。
   - 结论：`requestId` 是随机 UUID，误撞概率可忽略，5C 若重启可沿用现有键。未核实：未命名 shell 的 ptyId 是 `shell-${randomUUID()}`，重建后会变，这类 pane 能否调用编排写操作。
2. 回报结算路径在回执返回前是否已经落盘（影响 B4 的严重程度，由 5B 回答）。
   **已回答**：5B 用例确认 `report_done` 成功返回时，task、dispatch 和回报都已落盘。
3. `runMutation` 抛错后半更新状态的实际影响面（由 5B 回答）。
   **已回答**：5B 暴露的具体半更新是 Cleanup Outbox 完成时释放所有权和写 `done` 分两步，#41 改为 `completeCleanupEntry` 原子完成。没有引入通用的 `runMutation` 回滚。
4. 是否存在本文没有发现的 setup 或同步基线机制（A4、C5 的前提是"未发现"）。

设计决策（2026-11-29 已定）：

1. **只读降级的范围**（5A）：读到高版本文件时**只禁写、允许查看历史**。用户降级安装后至少能看到自己的 Run 和 worktree 在哪，手动收尾有依据；全不可用和清空在用户眼里差别不大。
2. **验证配置的存放**（6A）：**只放应用侧**。Worker 能改仓库里任何文件，配置若在仓库内，它可以把 `verify` 改成 `exit 0` 再报告完成，验证门形同虚设。从仓库文件"导入并经用户确认"作为后续增强，第一版不做。
3. **评审 worktree 不执行 `setup`**（6A）：第一版不做。有了宿主验证，评审者不再需要自己跑全量测试，只读代码和宿主给的验证结果；同时避免触碰篡改检测（红线 5）。
4. **第 2 轮评审给增量范围**（7E）：给，同时仍给完整 diff；不带上一轮评审者的结论。7F 有了评审轮数的数据后再定是否保留。
5. **验证失败只通知协调者**（6B）：不自动唤醒 Worker。自动唤醒会绕过协调者判断（失败可能是环境问题而非代码问题），也会在红线 10 的克制唤醒之外多开一条唤醒路径；协调者一句 `message_worker` 就能转给原 Worker，成本很低。

设计决策（2026-11-30 已定）：

6. **可靠性地基见好就收**：5C、5E 暂缓，5D 只做轻量版。后续 PR 由试跑记录驱动。
7. **评审由协调者决定**（U1）：新增"评审策略"设置，默认 `强制评审`；用户自己选 `协调者决定`，不设服务端底线，跳过评审必须写理由并留审计记录。红线 6 不受影响。
8. **派发不再逐个确认**（U1）：用现有 `auto` 模式；整套计划一次确认（U3）降为按需。
9. **协调者自由选择 Agent、模型和强度**（U1）：通过能力卡提供依据；评审仍必须避开作者用过的 CLI（红线 6）。
10. **Worker 生命周期**：评审/验证一次性；实现类 Run 内常驻、跨 Run 丢弃；跨 Run 只持久化角色简介，不持久化会话（§6.5）。

设计决策（2026-12-01 已定）：

11. **自动化边界：过程到集成分支全自动、进 `main` 留一键确认**（U1）：在自主模式下，协调者合入 Worker 默认走隔离集成分支 `aha/run/<runId>`，且合入集成分支与 `manage_worker`（含 `handoff` / `sync_base`）免弹窗、在 `full-auto` 下同样可用；合并发布到 `main`（`finalize_run_integration` / 显式 `targetBranch="main"`）保留人工一键确认。
12. **同任务一键换更强模型 / 异构 CLI 接力作为宿主能力**（U1）：扩展现有 `manage_worker action="handoff"`，支持传入 `model` / `effort` 并允许同 CLI 升级模型或强度，保留静默快照校验（红线 9）和 `authorCliIds` 累加（红线 6），不靠纯提示词手工重派。
13. **唤醒附带结构化态势摘要与返工轮数提示**（U1）：在 `mailbox-pointer-delivery.ts` 的协调者直投消息里附带全局态势、合法动作和各任务返工轮数；明确协调者只在“需求/架构歧义、高风险越权、触及返工上限”3 类情况问人，常规冲突（提前 7C）、打回、限额自行闭环。
14. **保持试跑驱动，后半程保留为候选方向**：近期只锁定 MU（U1a → U1b → U2 + 7C）；第二层宿主“机械智能”模块、第三层跨 Run 协作记忆与决策卡 UI、Stage 6 最小版、7A / 7D / 7F 等均作为候选方向，待 MU 试跑记录后再排下一批优先级。
15. **协调者与执行者智能增强分三层落地**（§6.5）：第一层（领地地图、质疑权与 3 行计划、`uncertainties[]`、卡壳自报与踩坑交接笔记、异构双盲诊断、4 段缝隙验收简报）直接并入 U1a/U1b；第二层宿主“机械智能”（原地打转探测器、领地越界实时预警、契约底座并行扇出、动态负载均衡提示）与第三层（Repo Playbook、一键合入决策卡 UI）纳入试跑后候选池，避免单 PR 膨胀。

设计决策（2026-12-02 已定）：

16. **默认单 Agent、分诊阶梯与三否决门（参考 Stanford CS329Z）**（U1c / §6.5）：协调者按“确定性工具/S0 → S1 单 Worker（纵向 `handoff` 优先于横向加人）→ Multi-Agent”递增选择，拆多 Worker 前必须过通信轮次、边界自包含、可独立验证三条否决门。宿主只补客观信号与护栏（只读沙箱/限额选人、7B 重叠预警、7F 协同税指标），不写死替代 LLM 语义判断的硬编码规则引擎。
17. **保留中心化 / 受控混合 / 去中心化 Swarm 为三种平行多 Agent 模式**（§6.5 / §9）：不砍掉 Swarm，而是把 `centralized`（星型默认低开销）、`hybrid`（局部契约 `@owner` 点对点）、`swarm`（共享任务账本自主认领与 Peer 自驱协作）定位为平行模式，按任务特性选用；所有模式统一守住单写者 worktree、红线 6 评审防火墙、软预算收敛护栏与 `main` 人工一键确认。

设计决策（2026-12-02 修订二已定）：

18. **自主放权以确定性验证为前提**：6B + 6C 最小版提进 MU（§7）；MU 达成标准增加"自主合入集成分支的每个快照都有宿主验证记录"。
19. **策略单一事实源**（U1d）：服务端强制"必须做"，playbook 承载"怎么做更好"；判别标准是违反后会不会出事故。
20. **P2-only reject 降级**（7E）与**跳审率可见**（7F）直接做，不等数据。
21. **Swarm 完备化移出 M4**，只保留为 Stage 8 按需项（决策 17 的平行定位不变，只调整节奏）；移动端、远程、跨主机不做（§4.1）。

设计决策（2026-12-02 修订三已定，目标：尽量交给 LLM 判断、尽量减少人的参与）：

22. **（原 P1）红线 15 正式生效**：跳审以宿主验证为前提。它不增加人工步骤，是"验证就绪后默认 `协调者决定`"能安全成立的前提。
23. **（原 P2）修订决策 4**：第 2 轮评审附上一轮 findings 的位置清单作为回归确认，不带上一轮 verdict 与措辞（7E）。
24. **（原 P3）`uncertainties` 对评审者可见**：只给位置与主题，对兄弟 Worker 继续隔离（6D）。
25. **修订决策 11**：进 `main` 默认仍一键确认；新增 opt-in"全自动发布"，以 Run 级宿主验证 + Run 评审（或有理由跳过）+ 可逆性为前提（U6）。
26. **修订红线 14**：结果未知仍不由宿主自动重发，但裁定者可以是协调者，前提是先读取证据并留审计（U6）。
27. **U5 提进 MU** 并加入无人值守权限策略；评审轮次耗尽先自动接力一轮再找人（U6）。
28. **保留的人工点**：验证命令授权（红线 13，一次性）、目标授权、白名单与无人值守 / 全自动发布开关的配置。理由：这些是防止 Worker 自证清白（把验证改成 `exit 0`）与越权的最后一道人控，成本是一次性的。

---

## 11. 里程碑

| 里程碑 | 包含 | 达成标准 |
| --- | --- | --- |
| M1 状态不丢 | 阶段 0、5A、5B（5E 暂缓） | 高版本文件原样保留；崩溃矩阵全绿。**已达成**（#35、#39、#40、#41） |
| M2 可追溯 | 轻量 5D（5C 暂缓） | 用户能导出诊断包 |
| MU 协调者与执行者闭环自主（主线已收官） | **已合入/完成**：U0（#42）、U1a（#45）、U1b（#46）、U1c（#48）、U1d（#50）、6B + 6C 最小版（`abfd97f`）、U5（#51）、U6（#53）、U2 + 7C（`feat/orchestration-u2-7c`） | 授权一次后，协调者按四级阶梯理性分诊（强耦合不硬拆、常规任务不盲目并行烧 token），协调者与执行者按第一层智能规范闭环协作：自主探路分诊、异构双盲诊断、一键升级模型/换异构 CLI 接力、领地感知与不确定点自报、自动跑完返工和解冲突并免审合入 `aha/run/<runId>`，最后产出 4 段缝隙验收简报由人一键确认进 `main`；每个自主决定有审计记录；自主合入集成分支的每个快照都有宿主验证记录；开启无人值守与全自动发布后，典型 Run 从授权到进 `main` 零人工接触（人只做一次性的验证配置与目标授权）。**已达成** |
| M3 确定性验证门补全（候选） | 6A、6D 视试跑补（6B + 6C 最小版已合入） | 开启 `required` 后，未通过宿主验证的快照无法合入和收尾 |
| M4 宿主机械智能、平行拓扑与复利（候选） | 第二层宿主探测器（打转/越界/契约底座/负载均衡）、第三层（Repo Playbook + 决策卡 UI）、7A / 7D / 7F，7B / 7E 按需 | 原地打转自动预警破局、限额不消耗熔断并自动接力、Run 软预算与组织指标回顾自动沉淀为跨 Run 项目协作记忆，并支持中心化 / 受控混合按需切换（Swarm 见 Stage 8） |

2026-12-04 进度：MU 主线（U0–U1d、6B/6C 最小版、U5、U6、U2 + 7C）已全部收官，M2 随试跑推进；**M3 与 M4（以及 Stage 8 按需项）均保持为候选方向**，待 MU 真实试跑后根据摩擦记录决定下一批先做哪项。

---

## 12. 交付门禁

沿用 v7 §6：

1. 在 `../ahastation-local-cli.aha-worktrees/<branch>` 独立 worktree 开发，从 `main` 切出。
2. 补对应的回归测试。
3. `npm run typecheck` + `npm run test:fast`（5E 合入后改为 `npm run check`）。触及 review / integration / worktree / 生命周期 / Store 持久化边界时加跑 `npm run test:e2e`。
4. 逐条核对 15 条红线。
5. 从 Orca 移植的逻辑保留署名头并登记到 `THIRD_PARTY_NOTICES.md`。
6. 新增的持久化记录预留 `hostId`（默认 `'local'`）和 `actor`，路径用仓库相对的 POSIX 形式（v7 §6 的远程控制前瞻约束）。

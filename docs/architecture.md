# AhaStudio 架构概览

本文档描述 AhaStudio（`ahastation-local-cli`）的现行架构、模块边界与核心运行不变量。相关专题文档：

- 持久化、全文检索与升级恢复：[SQLite 存储与恢复契约](./sqlite-storage.md)
- 自动记忆与后台整理：[Auto Memory 自动记忆](./auto-memory.md)
- 对话里的生成式界面：[HTML 组件](./html-widgets.md)
- 多 Agent 受控 Git 交付：[ADR D7.1: Person-scoped managed Git delivery](./adr-d7-1-managed-git-delivery.md)
- 视觉与交互规范：[AhaStudio UI 规范](./UI-STYLEGUIDE.md)

---

## 1. 系统分层总览

AhaStudio 基于 **Electron 45 + React 18 + Vite 6 + TypeScript + 纯 CSS** 构建，不引入 Tailwind、Effect-TS、React 19、Base UI 或 TipTap。桌面端作为本机可信宿主，驱动用户已安装并登录的 Coding Agent CLI，统一承载直接会话、Workstreams、Swarm 2.0、自动记忆、Git 工作区、持久化终端与语音输入。

```mermaid
flowchart LR
    subgraph Renderer["Renderer (React 18 + Vite 6 + xterm.js)"]
        STAGE["LocalTerminalWorkspace<br/>主舞台 / 分屏 / 快捷键 / 全局搜索"]
        CHAT["AgentSessionView<br/>原生会话 / 权限选择 / 时间线分页"]
        COORD_UI["Workstream / Swarm / Activity UI<br/>任务 / 看板 / AskUser / Git 审批"]
        RIGHT["WorkspaceRightPanel<br/>UnifiedDiffView / 文件 / Worktree / Memory"]
    end

    subgraph Main["Electron 45 Main Process"]
        IPC["Typed IPC (Strict Zod, Person-Only)"]
        ASM["AgentSessionManager & Drivers<br/>Codex / Claude / ACP / Pi"]
        RUNTIME["electron/agent-runtime/<br/>Control Plane / Wake Queue / Admission / WriterFence"]
        WS_SWARM["WorkstreamService & SwarmService<br/>任务 / 共享空间 / 网状协作 / D7.1 Git"]
        MEM["AutoMemory & TidyUpRunner<br/>Markdown 记忆 / 历史 / 后台整理"]
        OPS["LocalTools / Onboarding / Diagnostics / Updater"]
        DAEMON["Terminal Daemon & Agent Hooks<br/>node-pty / xterm-headless / Hook Server"]
    end

    subgraph Storage["SQLite Profile (Worker-Only)"]
        DB["app-state.db & runtime.db<br/>(node:sqlite 串行 Worker)"]
        FTS["search.db<br/>(独立 FTS5 Worker)"]
    end

    subgraph CLIs["Local Coding Agent CLIs"]
        MCP["agent-mcp-server.cjs<br/>(无状态 stdio MCP 代理)"]
        AGENTS["Codex / Claude / Antigravity / Grok /<br/>OpenCode / Pi / Gemini / Qwen / Qoder / Kimi"]
    end

    STAGE <--> IPC
    CHAT <--> IPC
    COORD_UI <--> IPC
    RIGHT <--> IPC
    IPC <--> ASM
    IPC <--> WS_SWARM
    IPC <--> MEM
    IPC <--> OPS
    IPC <--> DAEMON
    WS_SWARM <--> RUNTIME
    MEM <--> RUNTIME
    ASM <--> DB
    WS_SWARM <--> DB
    MEM <--> DB
    DB -. "search_changes" .-> FTS
    ASM <--> AGENTS
    DAEMON <--> AGENTS
    AGENTS <--> MCP
    MCP <--> RUNTIME
```

---

## 2. 依赖边界与架构守门

`scripts/check-architecture.mjs`（由 `npm run typecheck` 自动执行）固化了主进程、渲染进程与持久化层的单向边界：

| 目录 | 定位 | 关键约束 |
| --- | --- | --- |
| `electron/orchestration/` | 18 个保留共享内核文件（v1 编排运行时与旧查看器已完全退役） | 含多 CLI 会话管理、Codex App Server、权限策略、Worktree 放置与协作设置；其中 12 个 Golden Kernel 模块与 2 个内部纯辅助模块对外暴露给 `agent-runtime/`、`swarm/` 与 `workstream/` |
| `electron/agent-runtime/` | Workstream 与 Swarm 共用的**无状态子 Agent 执行原语** | 仅允许依赖 Golden Kernel 白名单；**禁止**反向导入 `electron/swarm/` 或 `electron/workstream/`，也**不直接读写任何存储** |
| `electron/swarm/` | Swarm 2.0 协议与网状协作内核 | 仅允许依赖 Golden Kernel 与 `agent-runtime/`，**禁止**导入 `electron/workstream/` |
| `electron/workstream/` | Workstreams 顶层编排平台与运行时数据适配器 | 组合 `agent-runtime/` 与 `swarm/` 协议能力，通过 `WorkstreamStore` / `RuntimeSwarms` 对接 `runtime.db` |
| `electron/project-brain/` | Auto Memory 自动记忆与 Tidy-Up 引擎 | 独立于 Swarm / Workstream；经由 `electron/project-brain-mcp.ts`、`project-brain-host.ts` 与 `main.ts` 接入 |
| `electron/persistence/sqlite/` | `node:sqlite` 数据库 Worker 与类型化端口 | 禁止主线程直接导入 `node:sqlite` 或向 Renderer 暴露 SQL；同步 SQL 仅在专用 Worker 内执行；拒绝一切已退役 JSON 存储模块与旧文件名的回归 |

---

## 3. 核心运行不变量

以下不变量贯穿整个运行时，不得被任何新功能削弱：

1. **ADR D7.1（人工定界的受控 Git 交付）**：宿主不运行自动化验证流水线、不执行出口盲审，也不恢复已退役的 v1 `sync` / `land` / `publish_to_main` 流程。受管 Git 仅通过 5 个 MCP 工具（`GitCommit`、`GitPush`、`GitMergePreview`、`GitMerge`、`GitCleanup`）按每次调用重新计算有效权限上限执行，副作用前先写持久化 WAL；子 Agent 在自己分支上的提交直接执行；推送按 `pushApproval` 询问，仓库 Git Hook 每个仓库由人信任一次（内容变化后重新询问）。Agent 的工作树边界是防误操作的护栏，不是沙箱。详见 [ADR D7.1](./adr-d7-1-managed-git-delivery.md)。
2. **单写者与 OS 级退出栅栏**：无论是子 Agent 停止/归档/中断、跨 CLI 热接力（`HandoffAgent`），还是原生会话与交互终端之间的热接管（`handoffToTerminal` / `reclaim`），写者槽位（`WriterFence`）**仅在驱动确认 OS 进程已退出（`processExited` / `exitConfirmed`）后才释放**，绝不因传输断连或 `close()` 超时提前释放。有活写者时拒绝 `InspectAgentOutcome`；强杀中断将结果标为未知（I4）。
3. **仅人工可确认与权限天花板继承**：高影响确认（`/teamwork` 蓝图审批 `swarm(action="approve_plan")`、一次性越界授权 `swarm(action="grant")`）仅在由用户本人消息启动的回合内（校验 `submittedAt` / 原始 `queuedAt`）有效，系统唤醒或宿主组装回合永远不可代为确认。Worktree 边界与主机归属 Git 命令（`commit`/`reset`/`rebase`/`checkout`/`merge`/`push`/`stash`）永不可经 `grant` 放行。子 Agent 始终继承协调者/Orchestrator 对话权限作为上限且只降不升。
4. **Schema 前向安全与旧文件零触碰**：所有业务数据仅存于 `<userData>/profiles/default/`，单次运行态文件存于 `<userData>/runtime/`。AhaStudio 绝不读取、写入、迁移、`stat` 或删除历史遗留 JSON 存储；高版本或未完成的高版本升级保持整组只读且零副作用；编排持久化提交失败立即熔断后续写入。详见 [SQLite 存储与恢复契约](./sqlite-storage.md)。

---

## 4. 多 CLI 原生驱动与权限体系

### 4.1 驱动能力矩阵

驱动层位于 `electron/agent-drivers/` 与 `electron/orchestration/codex-app-server-pilot.ts`，统一以 `driver-capabilities.ts` 描述各 CLI 真实支持的能力，界面按能力开关渲染，不向用户提供无效控件：

- **6 款原生无头会话驱动**：
  - **Codex**（App Server）：支持完整编排、实时转向（Steer）、网络控制、压缩、模型/强度、历史、技能、插件与终端续接。
  - **Claude Code**（Stream-JSON）：支持完整编排、实时转向、压缩、模型/强度、历史、技能/命令、插件、重命名与终端续接。
  - **Antigravity**（ACP）：支持完整编排、实时转向、压缩、模型/强度、历史、技能/命令、插件、图片与终端续接。
  - **Grok**（ACP）：支持完整编排、压缩、模型/强度与终端续接。
  - **OpenCode**（ACP）：支持完整编排、实时转向、压缩、模型、历史、技能/命令、图片与终端续接。
  - **Pi**（RPC）：支持完整编排、实时转向、压缩、模型/强度、图片、重命名、终端续接与无工具后台记忆整理。
- **4 款终端托管 CLI**：**Gemini CLI**、**Qwen Code**、**Qoder CLI**（`qoder` / `qodercli`）、**Kimi**，经持久化 PTY 终端运行，其中 Gemini CLI 与 Qwen Code 额外支持终端 Agent Hooks 状态感知。

### 4.2 5 档权限模型与双轨边界

`electron/orchestration/agent-permissions.ts` 与 `electron/agent-runtime/autonomy.ts` 实现两层权限治理：

- **直接对话（Direct）**：支持 `own`（沿用 CLI 自身配置）、`ask`、`accept-edits`、`auto`、`full-access` 五档，配合独立 `readOnly` 开关。启动参数与用户自定义参数经词法防冲突解析，避免静默覆盖。
- **编排子 Agent（Workstream `task-agent` / Swarm `member`）**：有效权限取协调者天花板、角色上限与只读标记的交集，永远不授予无沙箱的 `full-access`；`full-auto` 下仅自动放行工作树内的常规读写/检查，越界写入、主检出/兄弟工作树写入及原生 Git 写命令一律由宿主硬拦截（Codex 保持 OS 沙箱开启，无沙箱 CLI 降为 `workspace-write` 并由宿主代答合规请求）。对不能强制只读的 CLI（Grok、Antigravity）请求只读 Task agent 时，宿主改为在独立 worktree 里运行并要求它只检查不改文件（`inspectOnly`，存于 `agentControls`），绝不放进主检出；隔离关闭、天花板只读、没有仓库或角色是 listener 时拒绝。

---

## 5. 统一运行时原语（`electron/agent-runtime/`）

Workstream 与 Swarm 共享同一套执行底座，避免双份状态机漂移：

| 模块 | 职责 |
| --- | --- |
| `control-plane.ts` + `token-table.ts` + `agent-mcp-server.cjs` + `tool-defs.ts` | 全应用唯一的 `127.0.0.1` 回环控制面与内存 256-bit Bearer Token 表（按 `workstream` / `swarm` / `brain` 平面隔离，SHA-256 常量时间比对，从不落盘）。`agent-mcp-server.cjs` 是无状态纯代理，启动时通过 `_context` 向宿主拉取调用方可见的完整工具定义，并为每次 `tools/call` 生成稳定的 `x-aha-mutation-id` |
| `driver-launcher.ts` + `agent-process.ts` | 统一子 Agent 进程启动、先恢复原会话失败后起新进程的重试策略、单一存活判定与传输断开保留栅栏 |
| `writer-fence.ts` | 单写者槽位管理、有界停机、未确认退出（`stop_unconfirmed`）保持栅栏、OS 退出确认后补投挂起消息 |
| `turn-delivery.ts` + `turn-failure.ts` | I4 投递结果分类（`accepted` / `not_accepted` / `unknown`）、`steer` 实时注入路由，以及仅依据驱动 `stopReason` / `error` 的失败分类（识别限额错误） |
| `wake-queue.ts` | 全应用唯一的 `SystemWakeQueue`：Workstream Orchestrator 以 `workstreamId` 为键，普通对话的 Swarm 协调者以 `swarm-coordinator:<sessionId>` 为键；统一单飞投递、2 秒聚合窗、字节预算与无损溢出、90 秒投递上限、`target.prepare`（5 分钟）与拒绝退避重试（5s / 30s / 2m / 10m）。事件可带 `stale`（投递前已不成立就丢弃）与 `held`（等同一回合里紧随其后的汇报：任务 `in_review` 后等子 Agent 的报告或回合结束再合并为一次唤醒；重启后不再等待） |
| `admission.ts` + `file-overlap.ts` | 跨 Workstream 与 Swarm 的全局并发准入控制（默认全局最多 4 个运行中子 Agent、单 CLI 最多 4 个，均可在设置中配置，0 为关闭）、按任务优先级与等待老化（5 分钟升一档）调度、只读的排队预测（`forecast`，`SpawnAgent` 用它返回 `queuedFor`）、限额冷却期、审批等待停泊与答复后高优回队列（优先级 `-1`）；`FileOverlapTracker` 在两名活写者改到同一文件后发出非阻塞 `[overlap]` 提示 |
| `mutation-guard.ts` + `delivery-ports.ts` | MCP 写调用幂等重放、异参拒绝（409）与未完成调用 `unknown` 拦截 |
| `timeline-journal.ts` + `attachment-gc.ts` | 统一批量落盘时间线（100ms / 512 项 / 4 MiB 合批，8 MiB 暂停 / 4 MiB 恢复 CLI stdout 背压）与基于引用声明的附件回收 |
| `git-delivery-policy.ts` + `git-delivery-tools.ts` + `git-delivery-approvals.ts` + `worktree.ts` | D7.1 权限交集、5 个受管 Git 工具引擎、人工 ASK 审批/会话信任与统一工作树安全清理证明（`git-merge-proof.ts`） |

---

## 6. Workstreams 与 Swarm 2.0 协同平台

| | Workstream | Swarm |
| --- | --- | --- |
| 管什么 | 一摊长期的事：多个任务、多个仓库 | 一个任务 |
| 怎么干 | Orchestrator 把任务分别派给子 Agent，子 Agent 只向它汇报 | 成员在消息板上边做边互相讨论、互相检查 |
| 何时结束 | 一直在，直到你归档 | 任务做完就解散 |

判断只看一条：**干活的人之间需不需要互相讨论？** 需要就为那个任务组 Swarm；不需要，任务再多、再大也是分别派给子 Agent。做完之后再找人审一遍也不算需要讨论。

Orchestrator 的分派规则（`buildWorkstreamOrchestratorInstructions`）与 `StartTaskSwarm` 的工具说明按同一条标准书写；改动前后用 `npm run eval:workstream` 的 Swarm 场景（`parallel-independent`、`many-modules`、`review-after-change`、`cross-checking-team`、`coupled-negotiation`）对比。

### 6.1 统一数据归属模型

所有 Swarm 都归属某个 Workstream（普通对话的 Swarm 归对话所属 Workstream，缺省归默认 Workstream `ws_default`），统一存储于 `runtime.db`：

- 协作团队存为 `swarms` 表记录；
- Swarm 成员即是 `workstream_agents` 表中 `role = 'swarm-member'` 的行（协议专有字段存放在 `mesh` 列）；
- Swarm 看板帖子即是 `board_events` 表中带 `swarm_seq` 的 `swarm-post` 事件。

`RuntimeSwarms`（`electron/workstream/runtime-swarms.ts`）提供纯协议工作集；`main.ts` 通过 `workstreamService.swarmHooks(...)` 接线，使嵌套 Swarm 将 `@coordinator` 唤醒路由至所属 Workstream Orchestrator，而普通对话的 Swarm 通过 `SwarmCoordinatorWakes` 唤醒对应主对话。

### 6.2 Workstreams 能力与工具面

Workstream 提供长期目标、多仓库绑定、常驻 Orchestrator、一等任务（支持 `blockedBy` 依赖阻断与 `priority` 优先级）、版本化共享文件空间（`Shared Space`，支持分段读取、编辑、评论与二进制发布）及非阻塞人工决策队列（`AskUser`）。

`WORKSTREAM_TOOL_NAMES` 共包含 29 个受控工具（外加挂载的 3 个 Auto Memory 工具）：

- **任务管理**：`SpawnAgent(taskTitle)` 一次完成建任务和派发（简报即任务说明）；`CreateTask`（稍后才开始或有依赖的任务）、`ListTasks`、`ReadTask`、`UpdateTask`、`DeleteTask`
- **子 Agent 生命周期与热接力**：`SpawnAgent`（可写 Agent 立即返回并异步后台建工作树 `workspacePending`，失败自动退场并唤醒 `[spawn-failed]`）、`ListAgents`、`ReadAgentTranscript`、`InspectAgentOutcome`、`SendMessage`（含实时 `steer`）、`InterruptAgent`、`HandoffAgent`（同 Worktree / 分支跨 CLI 接力）、`RenameAgent`、`ArchiveAgent`
- **人机协同与共享空间**：`AskUser`、`WithdrawAskUser`、`RequestAttention`、`SpaceDoc`
- **目标**：`ReportObjective`（仅 Orchestrator；读取目标、提议目标、在人同意后开始或继续、附逐条证据报告完成、或说明无法继续）
- **嵌套 Swarm**：`StartTaskSwarm` + 4 个 Swarm 原语（`swarm`、`post_message`、`read_board`、`board_wait`；多个未完成嵌套 Swarm 时须显式传 `swarmId`）。4 个原语从一开始就在 Orchestrator 的工具列表中列出（与普通 Swarm 一致），不依赖 CLI 中途处理 `tools/list_changed`，重启恢复多个活跃 Swarm 时也不会丢失工具；挂载前调用仍被宿主以 `no_swarm` 拒绝
- **D7.1 受管 Git**：`GitCommit`、`GitPush`、`GitMergePreview`、`GitMerge`、`GitCleanup`

此外，`workstream-rollover.ts` 结合 `context-watermark.ts` 监控 Orchestrator 上下文水位，支持空闲自动压缩与无状态换脑交接；`sweepStalled` / `sweepStalledWakes` 在达到 `agentStallWarningMinutes`（默认 10 分钟）与 2× 时长时发出停滞提醒（不自动强杀）。

**目标**：人可以给 Workstream 写明目标、验收标准和预算，宿主让它在空闲时继续推进。规则在 `workstream/workstream-objective.ts`，宿主接线在 `workstream-service.ts`，`main.ts` 每 60 秒检查一次。

- 两种来源：人在设置里写；或在对话里说要做到什么，协调者用 `ReportObjective(status="propose")` 提议（`draft`，不改 `Workstream.goal`，不开始）。人在设置里点同意，或在对话里回复同意后开始。已有未完成的目标时不能提议，只有人能改。
- 对话里的同意和继续：协调者调用 `ReportObjective(status="start")`，只在人亲自发来的、晚于提议 / 暂停 / 完成报告的那条消息的轮次里有效（`requirePersonTurnConfirmation`）。等人发话期间，人的每条消息前会附一行宿主说明（`personTurnNote`），因为协调者的规则在启动时就固定了。
- 状态：`draft`（提议，等人同意）、`active`（推进中）、`proposed`（协调者报告达成，等人确认）、`achieved`、`paused`（人暂停 / 上一轮被中断 / 预算用完 / 没有新进展 / 协调者报告受阻 / 子 Agent 收不到消息 / 应用重启后等人确认）。只有人能确认达成。宿主只检查每条标准都附了证据，不验证证据内容（ADR D7.1）。
- 空闲检查：协调者和全部子 Agent 都空闲、没有等人处理的事项、没有排队的唤醒，并持续 2 分钟后，给协调者发一次系统唤醒（按检查间隔，实际约 2 到 4 分钟）。推进次数先落盘再唤醒。任务状态、子 Agent 轮次和共享文档连续 3 次检查都没有变化时暂停。
- 送不出去的消息：剩下的子 Agent 都只是排着没有任何途径能送达的消息，并且第二次停滞提醒已发出（关闭提醒时按 20 分钟算）、协调者处理完后仍没恢复，就暂停目标并写明是哪个 Agent。还有子 Agent 在工作时不暂停。
- 预算：自动推进次数（默认 10）、钟表时间（默认 8 小时）、子 Agent 轮次（默认不限）；不是金额上限。继续或退回时接着用剩下的部分，停下的时间不计入用时（`stoppedAt`）；已经有一项用完时才重新计算。编辑时保留。人继续时可以附一句说明，随唤醒交给协调者。
- 因人暂停、中断、预算用完或应用重启而停止时，协调者在非人发起的轮次里不能派发新工作（`SpawnAgent`、`SendMessage`、`HandoffAgent`、`StartTaskSwarm`、Swarm 加成员和发帖），返回 `objective_stopped`。正在运行的轮次和已启动的嵌套 Swarm 不会被打断；人暂停目标时可以选「一并暂停子 Agent」（见下）。
- 进度：设置里显示目标开始后（`createdAt`）的任务完成数，以及进行中和接下来的任务，来自 Workstream 自己的任务状态。
- 只在应用打开时工作。重启后默认暂停，等人点「继续推进」；`resumeOnRestart` 打开时保持推进，已用预算保留，旧的目标唤醒被丢弃，由下一次空闲检查重新发出。

**暂停子 Agent**：人可以单独暂停一个子 Agent，或在暂停目标时把正在工作的一起停下。记录在 `agent-models:<workstreamId>` 文档的 `agentControls[agentId].paused`（先落盘再中断），应用重启后仍然保持。暂停或空闲时，人还可以换它的模型。

- 暂停：当前回合马上停下，会话、工作区和排队消息保留，执行器（runner）在继续之前不启动它。CLI 停不下回合时强制结束进程，结果标为未知，人先「确认并继续」才能让它接着做。
- 继续：人点「继续」、直接给它发消息，或人把它接力到另一个 CLI 并开始。上一轮被打断时，会先收到一条「上一轮被人暂停」的说明，再处理排队消息。
- 协调者发给它的消息只排队，等它继续后再处理；接力、中断和归档返回 `paused_by_person`，人在对话里说也不行。其他子 Agent 和协调者照常工作。
- 随目标停下的（`withObjective`）在目标继续时一起继续；人单独暂停的不会。目标被移除或完成后仍停着的，以及结果未知、没能一起继续的，改由人逐个继续。
- 暂停的子 Agent 不算在工作，也不会触发停滞提醒。其他都空闲而它还有没做完的事时，目标等人处理。
- 嵌套 Swarm 的成员不能暂停，也不随目标停下。

**Agent 模型设置**：人可以为协调者、Task agent 和 Swarm 成员分别指定 CLI、模型和思考等级。规则在 `agent-runtime/model-settings.ts`（纯函数），按 Workstream 保存与解析在 `workstream/workstream-agent-models.ts`。

- 取值顺序（逐项）：固定值 > 协调者传入的值 > 默认值 > CLI 自己的默认。先看当前 Workstream 的设置，没有才用全局默认（`OrchestrationSettings.agentModels`）；Swarm 成员默认跟随 Task agent。
- `SpawnAgent`、整合 Agent、协调者的 `HandoffAgent` 和 `swarm(action="add")` 都经过同一个解析。被忽略的参数写在返回的 `modelNotes` 里；固定配置用不了时明确报错，不会悄悄换成别的。改动只影响之后新建的 Agent。
- Task agent 和 Swarm 成员可以再设一个备用配置（`fallback`，必须是另一个 CLI，因为额度按 CLI 计算）。主配置的 CLI 处于 `AgentAdmission` 的用量冷却时，新建的 Agent 改用备用，并在 `modelNotes` 和看板里标明「因额度切换到备用」；冷却结束后新建的又用回主配置。备用也在冷却、未安装或不满足权限档位时仍用主配置排队，并说明原因。已有的 Agent 和 `HandoffAgent` 不受影响。冷却只来自子 Agent 遇到的限额，保存在内存里，重启后清空。
- Task agent 可以再按任务类型（调研与规划、审查、测试、整合冲突）单独设置，存为 `task:<类型>`。类型由协调者在 `SpawnAgent` 的 `kind` 里给出，整合 Agent 由宿主识别；没有给出或没有单独设置时使用 Task agent 的配置。顺序是：当前 Workstream 的该类型 > 当前 Workstream 的 Task agent > 全局的该类型 > 全局的 Task agent。每个 Agent 的类型记在同一份设置文档的 `agentKinds` 里，协调者交接它时按该类型判断。
- 人可以在全局设置里另加最多 8 个自定义类型（名称和「什么时候用」），存为 `OrchestrationSettings.taskKinds`，所有 Workstream 共用。协调者按名称填 `kind`，填了不存在的名称会被拒绝，错误里列出现有类型。删除后读取立即忽略它，随后清掉各 Workstream 的相关设置，已建的 Agent 按普通 Task agent 处理。协调者的规则在进程启动时固定，所以模型设置或类型改变后，运行中的协调者会在下一轮收到一次更新说明（`changedModelGuidance`）。
- 每个任务类型（含内置的调研与规划、审查、测试、整合冲突、默认 Task agent 与自定义类型）还可独立绑定一个 `SKILL.md` SOP（`OrchestrationSettings.taskSkills` 全局默认，单 Workstream 可通过 `workstream:set-task-skill` 覆盖或显式关闭，不跨类型误继承；`electron/agent-runtime/skill-bundle.ts` 按项目 `.agents/skills` / `.claude/skills` 等优先、全局目录兜底解析，支持人指定的本地目录）。协调者亦可在 `SpawnAgent(skill="<名称>")` 为单个子 Agent 临时指定技能名（拒绝路径）。派发时宿主在首轮消息中自动注入去除了 frontmatter 的 `SKILL.md` 与 `references/**`（Codex 48 KiB / 其他 CLI 64 KiB 字节预算截断，拦截符号链接越界，不进入 CLI 命令行参数，也不污染时间线正文），并在 `HandoffAgent` 换 CLI 后继续生效。
- 协调者的模型和思考等级从下一轮生效。中途换 CLI 走 `AgentSessionManager.switchProvider`：只在空闲时允许，旧进程确认退出后才启动新 CLI，对话 ID 和聊天记录不变，新 CLI 从空白上下文加交接简报开始；启动失败时旧对话仍可继续。
- 只有人能改这些设置（`workstream:set-agent-model` 与应用设置 IPC）；已归档或只读的 Workstream 不可修改。

### 6.3 Swarm 2.0 协作模式

- **入口**：主对话使用 `/swarm` 直接协作，或 `/teamwork` 先进入 `scoping` 制定分工蓝图、经用户本人回合 `swarm(action="approve_plan")` 确认后再启动成员；设置中显式开启 `swarmAutoTeam`（默认关，只管普通对话）后，普通对话进入 lobby 模式，可在回合中调用 `start_swarm` 零重启组队。Workstream 的自动组队由另一个开关 `workstreamAutoTeam`（默认开）控制，映射到每个 Workstream 的 `autonomy.autoTeamForComplexTasks`；拆分前保存的 `swarmAutoTeam: false` 读作 `workstreamAutoTeam: false`。
- **协作机制**：成员 4 态（`working` / `waiting` / `stopped` / `killed`），回合自然结束即零成本回到 `waiting`；支持多频道、`@name` / `@coordinator` / `@#channel` 唤醒、`#seq` 引用、环形互 `@` 限速熔断、实时 `steer` 纠偏与 `swarmAutoCleanup`（默认开启，自动清理完成且通过统一合并证明的干净成员工作树）。

---

## 7. 桌面端配套子系统

| 子系统 | 核心模块 | 职责说明 |
| --- | --- | --- |
| **持久化终端与 Hooks** | `electron/terminal-daemon/`、`electron/agent/`、`electron/shell-integration/` | 独立守护进程（`node-pty` + `xterm-headless`）托管多窗格 PTY，应用重载/重启自动重连并恢复屏幕快照（Windows 启用 Named Pipe ACL）；结合 OSC 7501 与本地 `127.0.0.1` Hook 服务（支持 Claude / Codex / Antigravity / Grok / Gemini / Qwen）展示实时运行/等待审批状态，外部终端静默跳过 |
| **本地 CLI 管理与首次引导** | `electron/local-tools/`、`electron/onboarding.ts`、`src/components/LocalToolsPage.tsx`、`src/components/onboarding/` | 统一发现 10 款 CLI 与 Node.js / Git 运行时，持久化本机程序选择（`<userData>/runtime/local-tools.json`，不进 Profile），提供账号状态检查、更新检查、按 CLI 自定义环境变量/入口控制与可跳过的首次启动引导（仅在本次运行新建空 Profile 时自动弹出） |
| **崩溃防护与脱敏诊断** | `electron/diagnostics/`、`electron/ipc/diagnostics.ts`、`src/lib/renderer-diagnostics.ts` | 主进程与终端守护进程共用 `process-guards.ts`（忽略良性 `EIO`/`EPIPE`、致命异常写记录后有序退出）、窗口崩溃恢复与 GPU 健康降级（`window-recovery.ts`）、滚动脱敏日志（`runtime/logs/{main,terminal-daemon,renderer-errors}.log`）、Crashpad 本地转储（不上传）与一键导出脱敏诊断包 |
| **受控应用更新** | `electron/updater/`、`electron/ipc/app-update.ts`、`src/components/AppUpdate{Banner,SettingsPanel}.tsx` | 基于 `electron-updater` 检查与下载安装包，校验来源与完整性；支持在有活任务时安排“空闲后安装”（`busy-work.ts`），并通过 `runtime/app-update-state.json` 在下次启动核对更新失败恢复 |
| **Git 工作台与工作树初始化** | `electron/git/`、`src/components/Git{Changes,Worktrees}Panel.tsx`、`src/components/diff/UnifiedDiffView.tsx` | 封装非交互 Git 执行器、操作锁、远程 fetch/ff-pull/push、AI 生成脱敏提交说明（复用无工具 CLI 执行器）、每仓库工作树初始化脚本（`worktree_setups`，带 revision 信任校验、`AHA_WORKTREE_PATH` / `AHA_WORKTREE_PORT` 与 10 分钟超时）以及全应用唯一的 `UnifiedDiffView` 渲染器 |
| **GitHub PR / Issues** | `electron/forge/`、`electron/ipc/forge.ts`、`src/components/forge/` | 仅支持 `github.com`；除本人在对话里要求提交 PR、点击「推送修复」外只读。凭据按“应用内 Token > 环境变量 > gh”取用，应用内 Token 用 `safeStorage` 加密存入 `app_secrets`，不会返回给界面；提供「代码审查」页（PR 列表、说明、活动、检查与差异）和 Git 面板的当前分支 PR 状态。本人在普通对话里说「提交 PR」，由对话里的 Agent 写标题和说明并调用 `PullRequestCheck` / `PullRequestCreate`（`forge-mcp.ts`），默认草稿；宿主核对这一轮确实是本人发来并要求 PR，子 Agent 和 Swarm 成员不可用。对 Workstream 的协调者说同样的话，则从整合分支向交付目标提交，受保护分支也可以；合入后整合记录写入 `deliveredByPr`（不等于 `finalizedOid`，不允许据此推送目标分支），Squash / Rebase 用实时查询到的 PR 合并时提交证明分支可以清理。创建时先查已有 PR，再推送并确认 GitHub 上的提交，最后只发送一次创建请求；超时或断线后重新查询，查不到就显示「结果未知」，不自动重试。对话与 PR 的关联由 `forge-watch.ts` 管理：在对话里创建的 PR 自动关联，已有的由本人在 Git 面板点击关联；只有独占一个独立工作树的对话才按分支自动关联。`state_documents`（`forge:link:*`）只存引用，状态按 25 秒 / 90 秒 / 3 分钟读取，失焦或断网时暂停，合并或关闭后停止。「代码审查」页的 PR 详情列出关联的对话和 Workstream，可跳转、取消或新增关联；`forge-places.ts` 判断哪些对话在同一仓库工作，跳转后标题栏的返回胶囊回到原来的 PR。「让 Agent 修复」把失败检查的标注与日志、未解决的评审整理成脱敏、限长、带围栏的请求，只填入已关联、同仓库或新建（PR 分支的工作树）对话的输入框，由本人发送，外部用户的评论默认不选；修好后由本人点「推送修复」，只把所见的那个提交快进推送到 PR 的来源分支，分叉或有对话正在运行时拒绝。新的失败检查和未解决评审在活动中心各提醒一次，重启后不重复。Issue 列表与详情由 `github-issues.ts` 读取，可从 Issue 建立默认分支上的独立工作树、填入新对话或已有对话的草稿，或通过仅限本人的 IPC 按 URL 去重导入 Workstream 任务；专属 Issue 分支建 PR 时会补上 `Closes #N`（跨仓库为 `owner/repo#N`），目标不是默认分支时提示不会自动关闭。GitHub 上的文字按不可信内容渲染：不执行 HTML、不加载图片、只打开网页链接 |
| **流式语音与声纹锁定** | `electron/asr/`、`electron/asr-polish.ts`、`src/hooks/use{Asr,VoiceLock,VoiceCapture}.ts` | 讯飞 IAT 流式 WebSocket 转写 + 浏览器端 Silero VAD + 本地 ONNX 声纹嵌入比对过滤旁人语音 + 可选提示词润色；凭据强制存 `app_secrets`（系统 `safeStorage` 密文） |

---

## 8. 质量门禁与验证矩阵

- **静态与架构门禁**：`npm run typecheck` 同时执行渲染进程 TS 检查、主进程 TS 检查与 `scripts/check-architecture.mjs`。
- **单元测试与集成测试**：`npm run test:fast`（快速测试集）与 `npm test`（全量 `node:test` 套件），CI 在 `.github/workflows/ci.yml` 中覆盖 Windows / macOS / Linux 三平台。
- **真实 Git 与权限跨层 E2E**：`npm run test:e2e` 运行 `tests/workstream-swarm-git-e2e.test.mjs` 与 `tests/permission-cross-layer-e2e.test.mjs`（`.github/workflows/e2e-adversarial-review.yml`）。
- **真实 Electron UI E2E**：`npm run test:e2e:ui` 通过 Playwright 驱动构建产物执行黄金路径界面回归（`.github/workflows/e2e-ui.yml`）。
- **可选真实 CLI 评测（消耗额度，不进入默认测试/CI）**：
  - Orchestrator 行为评测：`npm run eval:workstream -- --agent claude|codex|agy`
  - 对比 Workstream 手册：加 `--suite coverage --playbook none --playbook current=template:engineering-core --playbook next=<文件> --results <文件>.json`，结果旁会生成 HTML 报告；中断后加 `--resume` 继续
  - Auto Memory 实测：`node --import ./tests/register-electron-stub.mjs scripts/memory-acceptance.mjs --cli codex`、`node scripts/project-brain-acceptance.mjs`
  - Swarm 实测：`node scripts/swarm-acceptance.mjs`
  - 驱动隔离探针：`node scripts/verify-git-driver-isolation.mjs`
- **发布打包**：`.github/workflows/release.yml` 在 `v*` 标签上构建 Windows NSIS、macOS arm64 DMG 与 Linux AppImage；应用路径统一经 `scripts/packaged-app.mjs` 从 `electron-builder.json` 推导。

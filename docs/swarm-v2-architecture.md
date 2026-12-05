# AhaStudio 编排 2.0 架构设计：跨 CLI 原生 `/swarm` 与 `/teamwork` 工作台

> **状态**：架构蓝图定版（2026-12-05，基于 `main @ 5f705ba`；S0 黄金核解耦、S1 内核 MVP、S1.5 边界加固已合入，S2 UI 已对齐 Antigravity 右侧 4-Tab 面板方案）  
> **定位**：取代 v1–v8 延续下来的“重流程任务工单机”范式，将 AhaStudio 编排体系全面转向 **Antigravity `/swarm` + `/teamwork` 风格的自由看板协作模型**，同时保留并抽纯 AhaStudio 独有的 **4 块黄金安全底座**（跨厂商多 CLI 混编、无损 Git 隔离、应用侧确定性验证、崩溃级持久化）。

---

## 1. 第一性原理切换：为什么要彻底重构

### 1.1 旧架构（v1–v8）的结构性包袱

截至 `main @ a9ea268`，`electron/orchestration/` 已累积 **72 个文件、约 3.8 万行代码**（仅 `orchestration-service.ts` 5,575 行、`worker-lifecycle-service.ts` 3,950 行、`orchestration-lifecycle-store.ts` 2,587 行、`integration-service.ts` 1,625 行），前端编排视图也有约 8,500 行。

这套代码虽然在安全性与容错上达到了极高水准，但其根基是 **“任务工单流水线（Task → Dispatch → FollowUp 链表 → Settlement → Single-Worker Review → Integration）”**：

1. **成员被拆碎成工单链表**：同一个人续做或返工要不断派生 `FollowUpTask` + `FollowUpDispatch`，引入复杂的 `followUpOfDispatchId` 血缘链、custody transfer、`keepResident` 与跨波次特判。
2. **过程门禁过密**：`report_done` 强制结算（忘调即卡死）、单 Worker 逐个 `L0/L1/L2` 分级、单 Worker 2 轮评审上限 + `salvage` 特殊态 + `skipReviewReason`、禁止兄弟 `@role` 唤醒待命兄弟（[board-service.ts](../electron/orchestration/board-service.ts) L687–691），导致大量轮次消耗在“过宿主流程”而不是解决问题。
3. **工具面过重**：协调者需要驾驭 15 个碎片化 MCP 工具，新加一个动作就要和锁序、评审轮次、验证过期、常驻波次等十余条状态排列组合对齐。

### 1.2 新架构（编排 2.0）的核心信条

> **过程像 `/swarm` + `/teamwork` 一样极简自由；底座和出口保留 AhaStudio 最硬的工程护城河。**

相比 Antigravity 原生 `/swarm` + `/teamwork`，AhaStudio 2.0 的不可替代优势在于：
- **跨厂商多 CLI 混编**：同一个 Swarm 里可以让 Claude 当 `architect`、Codex 当 `backend`、Antigravity / Grok 当 `verifier`；任一模型撞限额时可原地切模型或跨厂商无缝接力。
- **零 Token 确定性观测**：用宿主确定性代码替代持续烧 Token 的 `narrator` 与 `monitor`，长程任务再按需辅以轻量语义巡检。
- **无损 Git 隔离与合并**：每可写成员独占 worktree，同步与落盘走内存 `git merge-tree` 预检，绝不让模型直接 `reset`/`rebase` 破坏仓库。
- **应用侧真实测试门 + 出口跨 CLI 盲审**：过程中允许团队高速自由迭代，只在合并进 `main` 的出口守住确定性验证与跨厂商冷眼盲审。

---

## 2. 不变量收束：从 15 条过程红线收敛为 6 条铁底线

### 2.1 永久死守的 6 条硬底线

| 编号 | 铁底线 | 理由 |
| --- | --- | --- |
| **I1** | **单写者 Worktree 隔离** | 任何同时写代码或构建的成员独占独立 Git worktree 与单写者 `ResumeClaim`；两个 Agent 永不同时写同一工作树。 |
| **I2** | **内存 `merge-tree` 无损同步与落盘** | 同步最新基线（`sync`）与合入集成分支（`land`）必须先在内存试合并；冲突与忽略文件碰撞时工作区零字节改动，交回作者在板上解决。 |
| **I3** | **宿主命令与权限只信应用侧配置** | 验证命令（`verify`）与权限白名单仅由人在应用设置页维护，Agent 与仓库内文件永不可改写或绕过。 |
| **I4** | **崩溃状态不静默丢失，写操作不盲目重发** | 原子写入 + 代际备份 + 高版本只读降级；所有写入口幂等；重启后结果未知的写动作标为 `unknown_outcome`，经读证确认后再决定继续或重开，宿主绝不机械重发。 |
| **I5** | **出口跨 CLI 盲审隔离（仅 P0/P1 阻断）** | `blind: true` 出口盲审者永远一次性、不挂载队内讨论频道、强制避开所有碰过代码的作者 CLI；只看最终目标 + 总 diff + 宿主验证报告；仅 P0/P1 阻断，P2 一律降级为非阻塞建议。 |
| **I6** | **`main` 唯一总闸门（永不自动推远端）** | 过程合入均落在隔离集成分支 `aha/run/<id>`；合入本地 `main` 必须通过宿主验证（已配置时）+ 策略要求的出口盲审 + 人工一键确认（或用户显式开启的本地 opt-in 自动发布，且永不 `git push`）。 |

### 2.2 正式废除 / 降级的 5 项过程高摩擦机制

1. **废除 `report_done` 强制结算锁**：成员跑完一个 turn 即自动回到 `waiting`（零成本待命），看板发 `[done]` 表示该项成果完成；不再因忘调 `report_done` 阻塞整条流水线。
2. **废除 `FollowUpTask` / `FollowUpDispatch` 血缘链表**：一个命名成员从 `add` 活到 `kill`，同一条持久化会话、同一个 `memberId`、同一个 worktree 贯穿多轮对话与波次。
3. **废除单 Worker 过程评审官僚体系**：去掉单 Worker 过程 L0/L1/L2 强制审批、单 Worker 2 轮上限、`salvage` 特殊状态机与 `skipReviewReason` 表单；过程内由队内常驻 `verifier` 直接 `@author` 高速互动迭代。
4. **废除“兄弟不可唤醒待命兄弟”限制**：全员平等 `@name` 门铃唤醒（防失控交给环形限速熔断 + 软预算）。
5. **废除碎片化 15 工具面**：对外 MCP 收敛为 5 个核心原语（`swarm` / `post_message` / `read_board` / `board_wait` / `verify` + `publish_to_main`）。

---

## 3. 代码复用边界：4 块黄金安全核 vs 新建层 vs 退场清债

采用 **Strangler Fig（绞杀者）架构**：在 `electron/swarm/` 建立全新的轻薄 Swarm 2.0 运行时（目标总规模 **< 4,000 行**），直接复用现有 4 块经过数百条测试与故障注入验证的黄金模块，不重写基础设施、不反向耦合旧 `orchestration-service.ts`。

```mermaid
flowchart TB
    subgraph UI["前端：主对话 + 右侧 4-Tab Swarm 面板"]
        Entry["中栏主对话：直聊 / /swarm / /teamwork 两阶段（始终与 Coordinator 对话）"]
        BoardUI["右侧 Swarm 面板（替换原协作 tab）：总览 / 看板 / 成员 / 图谱 + 侧边 Worker 会话"]
        GateUI["底部唯一出口闸门：verify + 出口盲审 + publish_to_main"]
    end

    subgraph SwarmV2["新建轻薄层：electron/swarm/（目标 < 4,000 行）"]
        Engine["swarm-service.ts（会话 / 成员 4 态 / 唤醒调度）"]
        Board["swarm-board.ts（频道 / #seq / @门铃 / 防环形熔断 / 2s 聚合窗）"]
        Teamwork["teamwork-blueprint.ts（Phase 1 访谈蓝图 / 里程碑跟踪）"]
        Landing["swarm-landing.ts（sync / land / 出口盲审 / LandingGate）"]
        McpBridge["swarm-mcp-tools.ts（5 个极简工具 + 声明式权限矩阵）"]
    end

    subgraph Kernel["直接复用：4 块黄金安全核（零重写）"]
        K1["核 1：多 CLI 会话与进程引擎（agent-drivers / codex-pilot / timeline / roster / steer）"]
        K2["核 2：Git 无损安全核（worker-git-integration / worker-base-sync / cleanup-outbox）"]
        K3["核 3：应用侧验证与权限核（verification-* / permission-policy / approvals）"]
        K4["核 4：崩溃级持久化核（AtomicSnapshotWriter / migrations / request-idempotency）"]
    end

    UI --> SwarmV2
    SwarmV2 --> Kernel
```

### 3.1 直接复用的 4 块黄金核（现有真实文件）

| 黄金核 | 复用模块 | 接入前的轻量解耦动作 |
| --- | --- | --- |
| **核 1：多 CLI 会话 & 进程** | `electron/agent-drivers/*`、`agent-session-driver.ts`、`codex-app-server-pilot.ts`、`headless-workers.ts`、`agent-roster.ts`、`worker-launch-catalog.ts`、`codex-catalog.ts`、`worker-timeline.ts`、`handoff-timeline-digest.ts`、`windows-codex-job.ts`、`orchestration-bin-shim.ts` | 保持纯驱动接口，确保启动会话不强依赖旧 `OrchestrationDispatchRecord` |
| **核 2：Git 无损安全** | `worker-git-integration.ts`、`worker-base-sync.ts`、`worker-worktree-placement.ts`、`cleanup-outbox.ts`、`cleanup-git.ts` | 已有纯函数化（`previewWorkerBaseSync` / `applyWorkerBaseSync` / `captureWorkerSnapshotOid` / `createDetachedReviewWorktree`），直接调用 |
| **核 3：验证 & 权限安全** | `verification-config.ts`、`verification-runner.ts`、`verification-service.ts`、`permission-policy.ts`、`permission-approvals.ts`、`worker-native-questions.ts`、`adversarial-review.ts`（裁剪复用 P0/P1 裁决与盲审 brief） | `verification-service.ts` 通过窄 `*Host` 接口复用，无需改动 runner；`adversarial-review.ts` 补齐 P2-only reject 降级与宿主验证结果注入 |
| **核 4：崩溃级持久化** | `electron/persistence/atomic-snapshot-writer.ts`、`durable-file-write.ts`、`request-idempotency.ts` | `electron/swarm/` 使用独立的 `swarm-state.json` + 复用 `AtomicSnapshotWriter` 代际备份机制，与旧 `orchestration-state.json` 零冲突 |

### 3.2 阶段性退场与清债目标（Phase S4 完成）

待 2.0 实战稳定并切为默认后，整批下线以下旧工单层代码（预计净削减 **12,000–15,000 行**）：
- 旧工单调度与血缘链：`delegation-service.ts`、`dispatch-proposals.ts`、`worker-turn-stops.ts`、`turn-start-observation.ts`、`orchestration-lifecycle-graph.ts`；
- 旧重型单 Worker 过程编排：旧版 `orchestration-service.ts`（5,575 行）、`worker-lifecycle-service.ts`（3,950 行）、`integration-service.ts`（1,625 行）、`review-service.ts`（479 行）、`orchestration-lifecycle-store.ts`（2,587 行）；
- 旧工单式看板 UI：`OrchestrationBoardPanel.tsx`（2,710 行）、`OrchestrationCrewPanel.tsx`（1,218 行）、`orchestration-board-model.ts`（1,201 行）、`orchestration-merge-guidance.ts`（244 行）。
- **保留历史只读查看器**：旧 `orchestration-state.json` 保留只读迁移/归档读取，确保老用户历史 Run 可见不丢。

---

## 4. 极简领域模型（4 个核心对象）

所有新增持久化记录遵循远程前瞻规范：预留 `hostId: 'local'`、`actor`，路径统一仓库相对 POSIX 形式。

```ts
export type SwarmMode = 'swarm' | 'teamwork';
export type SwarmPhase = 'scoping' | 'executing' | 'landing' | 'completed';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmMemberRoleKind = 'member' | 'blind-reviewer';
export type SwarmWorkspaceMode = 'worktree' | 'inherit';

/** 1. 协作空间（对应一次 /swarm 或 /teamwork 会话） */
export interface SwarmSession {
  id: string;
  mode: SwarmMode;
  phase: SwarmPhase;
  title: string;
  objective: string;
  repoRootPath: string;
  targetBranch: string;                 // e.g. "main"
  integrationBranch: string | null;     // e.g. "aha/run/<id>"
  integrationBaseCommit: string | null; // targetBranch head when created
  coordinatorSessionId: string;
  blueprint?: TeamworkBlueprint;        // Only for mode === 'teamwork'
  milestones: SwarmMilestone[];
  channels: SwarmChannel[];             // Always includes "main"
  landingGate: SwarmLandingGate;
  budget: {
    maxTurnsWarning: number;            // Soft warning threshold, never hard-kills work
    totalTurns: number;
    startedAt: string;
  };
  createdAt: string;
  updatedAt: string;
  hostId: 'local';
}

/** 2. 持久命名成员（从 add 活到 kill，无 follow-up 链表） */
export interface SwarmMember {
  id: string;
  swarmId: string;
  name: string;                         // Unique lowercase role, e.g. "parser", "verifier", "audit-1"
  groupName?: string;                   // Shared prefix when spawned via tasks[] or n, e.g. "audit"
  roleKind: SwarmMemberRoleKind;        // 'member' (default) | 'blind-reviewer' (one-shot, isolated)
  state: SwarmMemberState;              // working | waiting | stopped | killed
  cliId: string;                        // codex | claude | antigravity | grok | ...
  model: string | null;
  effort: string | null;
  authorCliHistory: string[];           // Accumulated across model/CLI switches for blind-reviewer avoidance
  readOnly: boolean;                    // true for verifiers, scouts, blind-reviewers
  allowHelpers: boolean;                // Can spawn sub-members (helpers)
  parentMemberId: string | null;        // Non-null for helpers; drives cascade kill
  workspaceMode: SwarmWorkspaceMode;    // 'worktree' for writers; 'inherit' for readers/verifiers
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  pendingConflicts?: Array<{ file: string; targetCommit: string; snapshotOid: string }>;
  channels: string[];                   // Subscribed channels (always implicitly sees "main" unless blind-reviewer)
  providerSessionId: string | null;     // For zero-loss dormancy resurrection
  lastSeenSeq: number;                  // Board cursor
  lastOutcomeUnknown?: boolean;         // Set on crash mid-turn (I4)
  turnCount: number;
  createdAt: string;
  updatedAt: string;
  killedAt: string | null;
}

/** 3. 频道与共享看板帖子 */
export interface SwarmChannel {
  name: string;                         // "main", "backend", "ui"
  topic: string;
  createdBy: string;
  archived: boolean;
  createdAt: string;
}

export interface SwarmPost {
  seq: number;                          // Monotonic per SwarmSession (#1, #2, ...)
  swarmId: string;
  channel: string;                      // Default "main"
  from: string;                         // "coordinator" | "user" | member.name
  text: string;
  mentions: string[];                   // Parsed @name / @group / @all
  channelMentions: string[];            // Parsed @#channel
  refs: number[];                       // Parsed #seq citations
  isDone: boolean;                      // Starts with [done] (after optional @mention)
  replyToSeq?: number;
  blindScopeMemberId?: string;          // Isolates blind-reviewer reports from team chatter
  createdAt: string;
}

/** 4. Teamwork 蓝图、里程碑与唯一出口闸门 */
export interface TeamworkBlueprint {
  summary: string;
  inScope: string[];
  outOfScope: string[];
  acceptanceChecks: string[];
  initialRoster: Array<{ name: string; responsibility: string; cliId?: string; readOnly?: boolean }>;
  approvedAt: string | null;
  approvedBy: 'person' | null;
}

export interface SwarmMilestone {
  id: string;
  title: string;
  acceptance: string;
  status: 'pending' | 'in_progress' | 'verifying' | 'done';
  verificationId: string | null;
  completedAt: string | null;
}

export interface SwarmLandingGate {
  status: 'idle' | 'verifying' | 'blind_reviewing' | 'ready' | 'published';
  headCommit: string | null;            // Snapshot on integrationBranch being gated
  verificationId: string | null;
  verificationStatus: 'none' | 'queued' | 'running' | 'passed' | 'failed' | 'stale';
  blindReviewRequired: boolean;
  blindReviewMemberId: string | null;
  blindReviewStatus: 'none' | 'running' | 'passed' | 'rejected' | 'skipped';
  blindReviewFindings: Array<{ severity: 'P0' | 'P1' | 'P2'; location: string; title: string; evidence: string; fix?: string }>;
  publishedCommit: string | null;
  publishedAt: string | null;
}
```

---

## 5. 六大核心运行机制

### 5.1 成员 4 态生命周期与自然休眠

```mermaid
stateDiagram-v2
    [*] --> working: "swarm(add) 首条 brief 直投"
    working --> waiting: "turn 自然结束（无需强制 report_done）"
    waiting --> working: "收到 @name / @group / @#channel / @all 唤醒"
    waiting --> stopped: "空闲超时休眠或应用重启（保留 providerSessionId）"
    stopped --> working: "收到 @name 唤醒，凭 ResumeClaim 原地复活"
    working --> waiting: "收到 steer 实时纠偏（不中断会话，本轮内生效）"
    waiting --> killed: "swarm(kill) 永久销毁并级联清理 helpers"
    stopped --> killed: "swarm(kill) 永久销毁"
    killed --> [*]
```

- **彻底告别“忘调 `report_done` 卡死”**：成员每次发言/改完代码后结束 turn，宿主立即把其置为 `waiting`（零 Token 消耗、立刻可响应下一次 `@name` 或 `sync`/`land`）。
- **防崩溃未知结果（守 I4）**：若应用在 `working` 期间崩溃退出，重启后成员标记 `lastOutcomeUnknown = true` 且不自动重发；协调者先看 `swarm(status)` + 成员 diff/timeline 证据，再决定发新消息续做或 `kill` 重建。
- **限额不伤状态机**：若 turn 因限额/网络报错失败，成员回 `waiting` 并在 `status` 标明 `lastErrorClass: 'limit'`（绝不计入熔断销毁），协调者直接 `swarm(action="model")` 换模型或跨 CLI 接力即可恢复。

### 5.2 全员平等 `@role` 门铃唤醒与 4 道轻量护栏

任何人（`coordinator`、`user` 或任意非盲审 `member`）调用 `post_message`：
- `@parser` → 立即唤醒 `parser`（无论它当前是 `waiting` 还是 `stopped`；若正在 `working`，消息排队到其本轮结束或经 `steer: true` 实时注入）；
- `@audit`（组名）→ 唤醒 `audit-1..k` 整组；
- `@#backend` → 唤醒 `#backend` 频道全部订阅成员（取代粗暴 `@all`）；
- `@all` → 仅限 `coordinator` 与 `user` 触发全员唤醒（普通成员发 `@all` 仅记录帖子不惊动全员）。

**4 道防失控轻量护栏（极低代码量，杜绝 Swarm 失控烧钱）**：
1. **盲审隔离墙**：普通成员永远无法 `@` 唤醒 `blind-reviewer`，`blind-reviewer` 也看不见任何队内频道历史（守 I5）。
2. **环形互 `@` 限速熔断**：任意两名成员（或闭环）在无 Coordinator/User 介入的情况下连续互唤醒达到阈值（默认 6 次，复用 `peerPingPong` 计数器），宿主自动阻断下一跳唤醒并改投 `@coordinator [ping-pong limit]` 由协调者裁决。
3. **2 秒唤醒聚合窗**：多个成员在短窗口内连续给同一接收者（尤其是 `coordinator`）发帖时，宿主合并为单次唤醒投递，消除碎片化打断。
4. **软预算提醒**：会话累计 turn 或耗时触达软预算线时，在协调者下一次唤醒头部附带预算提示，引导主动收敛（不粗暴杀进程丢代码）。

### 5.3 双层质检模型：队内常驻 `verifier` + 出口一次性跨 CLI `blind-reviewer`

| 层次 | 创建方式 | CLI 选择 | 看板视野 | 生命周期 | 拦截力度 |
| --- | --- | --- | --- | --- | --- |
| **过程内 `verifier`** | `swarm(add, name="verifier", readOnly=true, workspace="inherit")` | **软偏好异构**（默认选不同于主力作者的 CLI，单 CLI 不报错） | 订阅所属频道，直接 `@author` 双向互动返工 | 常驻（`working/waiting`） | 非阻塞（加速团队自我修正） |
| **出口 `blind-reviewer`** | `swarm(add, name="gate-review", blind=true)` 或 `publish_to_main` 自动触发 | **强异构**（强制避开 `authorCliHistory` 全部 CLI；全本机仅 1 家 CLI 时显式标 `single-cli`） | **零队内频道视野**，仅得：最终目标 + 不可变总 diff + **宿主验证结果** | 永远一次性（审完即 `killed`） | **仅 P0/P1 阻断**；P2 降级为非阻塞建议附在报告里 |

**策略弹性**：
- 在 `aha/run/<id>` 内部，团队完全自由协作；
- 最终 `publish_to_main` 时：
  - 若仓库配置了宿主验证（`required`），**必须**对该头提交跑通宿主验证（守 I3/I6）；
  - 若开启出口盲审（`/teamwork` 里程碑、高风险核心文件、未配置宿主验证的仓库、或开启自动发布本地 `main` 时默认开启），自动执行一次 `blind: true` 异构盲审；简单纯文档/测试改动或人工显式确认放行时可跳过盲审（留审计记录）。

### 5.4 无损 Worktree 同步与落盘（复用 `worker-base-sync.ts`）

- **单写者规则**：所有 `workspace: "worktree"` 的成员各自从 `integrationBranch`（或初始 `targetBranch`）切出独立 worktree。
- **`swarm(action="sync", name="parser")`**：调用现有 `previewWorkerBaseSync` + `applyWorkerBaseSync`（内存 `merge-tree` + `pendingConflicts` 跨轮次累积），干净则把成员 `HEAD` 前移到最新集成分支并保留未提交改动；有冲突则工作区零改动，把冲突文件与目标提交发到成员所在频道 `@parser` 就地解决。
- **`swarm(action="land", name="parser")`**：将成员 worktree 的当前快照经内存 `merge-tree` 预检后 squash 合入 `aha/run/<id>`（过程免弹窗！），同时累加成员的 `authorCliHistory` 到 `SwarmSession` 供出口盲审避让；成员本身**保持常驻不销毁**，可直接 `sync` 到新头继续下一波。
- **`publish_to_main`**：在 `LandingGate` 全绿后，将 `aha/run/<id>` 合并进本地 `targetBranch`（需人一键确认，或在用户显式开启 opt-in 自动发布且目标分支干净未漂移时自动本地合入；**永不自动 `git push`**）。

### 5.5 `/teamwork` 两阶段协议

```mermaid
sequenceDiagram
    actor User as 用户
    participant Coord as Coordinator
    participant Team as Swarm 团队（Architect / Builders / Verifier）
    participant Host as 宿主（Verify + Blind Gate）

    User->>Coord: "/teamwork 完成某某大型重构"
    Note over User,Coord: Phase 1 — Scoping Interview（防盲目开工）
    Coord->>User: 聚焦问答（1–2 轮，每问带推荐项）+ 只读探仓
    Coord->>User: 产出 TeamworkBlueprint（目标 / 不做什么 / 里程碑 / 验收命令 / 队形）
    User->>Coord: 点击「启动团队」授权执行

    Note over Coord,Host: Phase 2 — 全自主里程碑推进（零日常打扰）
    loop 每个里程碑
        Coord->>Team: swarm(add) 并行派活 + 分配频道/领地
        Team-->>Team: 看板 @role 自由流转（author <-> verifier）
        Coord->>Host: swarm(sync/land) 落盘到 aha/run/<id> + verify
    end

    Note over Coord,Host: Landing Gate — 唯一出口总闸门
    Coord->>Host: Run 级 verify + 一次性跨 CLI blind-reviewer
    Host-->>Coord: 全部绿灯 + 四段复盘简报
    Coord->>User: 一键发布到 main（或 opt-in 本地自动合入）
```

### 5.6 跨 CLI 原地换档与热接力（`swarm(action="model")`）

- **同 CLI 换 `model`/`effort`**：在成员处于 `waiting`/`stopped` 时，直接在原会话上切换模型/推理强度，保留完整上下文，并唤醒继续。
- **跨 CLI 换 `agent`（如 Codex 撞限额切 Claude）**：自动用现有 `handoff-timeline-digest.ts` 抽取脱敏时间线摘要 + 当前 worktree diff 概况，在**同一个 worktree、同一个成员名**下无缝起新 CLI 会话接班，并将新 CLI 记入 `authorCliHistory`。从看板视角看，成员身份不裂变、不产生新 lineage 节点。

---

## 6. 极简 5 个 MCP 工具协议与最小权限矩阵

### 6.1 工具清单

| 工具 | 核心动作 / 参数 | 说明 |
| --- | --- | --- |
| **`swarm`** | `action`: `title \| status \| models \| add \| model \| channel \| sync \| land \| kill` | 统一团队与工作区管理。`add` 支持单成员、`tasks[]` 批量分片或 `n` 同质副本、指定 `cli`/`model`/`effort`/`workspace`/`readOnly`/`channels`/`allowHelpers`/`blind`；`kill` 支持单名或组名，默认级联清理 helpers。 |
| **`post_message`** | `text`, `channel?` (默认首订阅频道/`main`), `replyTo?`, `steer?` | 看板发帖与 `@name` / `@group` / `@#channel` 门铃唤醒；`steer: true` 在目标 `working` 时实时注入纠偏（仅协调者/父成员可用）。 |
| **`read_board`** | `channel?` (`"*"` 读全部), `since?`, `seqs?`, `limit?` | 按游标、频道或 `#seq` 零拷贝回看历史。 |
| **`board_wait`** | `since`, `channel?`, `mentions_only?` (默认 `true`), `timeoutMs?` | 零成本休眠等待下一条唤醒消息（协调者可设 `mentions_only: false` 看全局）。 |
| **`verify`** / **`publish_to_main`** | `verify(scope: "member" \| "integration", name?)`；`publish_to_main(summary, skipBlindReviewReason?)` | 触发应用侧宿主验证；全部门禁绿灯后发起 `main` 最终发布（UI 弹窗确认或 opt-in 自动本地合入）。 |

### 6.2 声明式角色权限矩阵（沿用 `mcp-tool-permissions.ts` 范式）

| 角色 | `read_board` / `board_wait` | `post_message` | `swarm` | `verify` | `publish_to_main` |
| --- | --- | --- | --- | --- | --- |
| **Coordinator** | 全部频道 | 全员唤醒 + `@all` + `steer` | 全部动作 | 允许 | 允许（经出口闸门） |
| **Member（普通成员）** | 仅 `main` + 订阅频道 | 唤醒同频道/兄弟 `@name`（禁 `@all` 唤醒、禁唤醒 `blind-reviewer`） | `status` / `models` / 切自身 `model`；仅 `allowHelpers=true` 时可 `add`/`kill` 自己的 helpers | 允许（触发自己快照验证） | 禁止 |
| **Blind-Reviewer（出口盲审）** | **仅读自身盲审简报**（隔离队内频道） | 仅提交结构化评审结论（`verdict` + `findings`）给 `@coordinator` | 禁止 | 只读查看宿主验证结果 | 禁止 |

---

## 7. 新一代 Swarm UI 蓝图（对齐 Antigravity 右侧 4-Tab 面板）

沿用 AhaStudio 现有技术栈（React 18 + Plain CSS + 现有 `AgentSessionView.tsx` + 中文 UI），与 Antigravity 原生 Swarm UI 的三区心智完全一致，**不另起抢占主画布的独立全幅三栏**：

1. **三区原位融合（不挤占主对话与代码工具）**：
   - **左栏**：保留现有项目 / 会话树不变；
   - **中栏**：始终保留用户与主 Agent（`@coordinator`）的 [AgentSessionView.tsx](../src/components/AgentSessionView.tsx) 主对话，支持直聊、`/swarm`（一句话直接拉起团队）以及 `/teamwork`（Phase 1 在对话内呈现结构化蓝图确认卡，用户确认后再拉起 Swarm）；
   - **右栏（`WorkspaceRightPanel`）**：保留原有 `变更`、`文件`、`工作树` 三个 tab，将旧版 v1 `协作`（`board`）tab **原位替换为 `Swarm` tab**（界面不再并存两套协作入口；支持拖拽拉宽及一键宽屏展开）。
2. **`Swarm` 面板内部 4-Tab 结构**（顶部保留 Swarm 标题 + 右侧 `• Live` 实时状态）：
   - **`总览 (Overview)`**：
     - 启动态展示简洁的“中心协调者分发到各 Worker”状态引导与 `团队` 栏；
     - 运行/完成态展示顶部 `目标 (GOAL)` 摘要卡、可折叠任务进度卡（已完成数 + 任务进展一句话 + 右侧成员徽章）、按产出目标分组的 `工作组 (Threads)` 折叠进度条（支持由轻量计划元数据驱动，无计划时从成员/频道兜底推导），以及底部 `团队 (The team)` 快捷头像栏（区分活跃绿点 / 休眠待命 / 待确认状态）。
   - **`看板 (Board <数量>)`**：
     - 顶部提供搜索与筛选（频道 / 成员 / 盲审隔离帖）；
     - 紧凑时间流列表（不采用笨重聊天气泡）：成员图标 + **`@发送者 → @接收者`** + 右侧 `#seq · 时间`，正文高亮代码片与可点击 `#seq` 引用徽章（点击跳回原帖），长消息折叠展开，清楚标识宿主事件（`[landed]`、`[sync conflict]`、`[verify]`、`[blind review]`）与出口盲审隔离帖；
     - 底部输入框支持人类直接向当前频道发帖或 `@指定成员` 插话纠偏。
   - **`成员 (Members <活跃数>)`**：
     - 顶部按名称搜索；活跃成员置顶（包含 `@coordinator`），显示角色/工作区摘要、CLI/模型、最新 `#seq` 与最近发言摘要，并提供 `sync` / `land` / `kill` 等快捷控制；
     - 已终止/退场成员收纳进可折叠的 **`已退场 (RETIRED)`** 分区，保留历史摘要。
   - **`图谱 (Graph)`（协作过程可视化与回放）**：
     - 顶部提供**时间轴回放条**（回到起点 / 上一步 / 播放暂停 / 下一步 / 进度滑块 / 倍速 / `• Live`），按 `#seq` 逐步回放全员协作流转；
     - 提供两种固定几何布局（不使用无序抖动的力导向图）：
       - **`蜂巢 (Hive)`**：中心为 `Coordinator`，周围六边形单元对应各工作组 `Threads` 及成员，连线区分“已完成 / 刚发消息 / 等待中”；
       - **`互 @ 关系 (Mentions)`**：成员按固定圆环排布，有向箭头粗细与数字标注成员间互 `@` 频次，支持“隐藏不活跃”与“展开 `@all`”。
3. **右侧就地 Worker 会话透视**：
   - 在 `总览` / `成员` / `团队` 点击任意成员时，在右侧面板以可关闭的临时标签/视图直接打开该成员的 [AgentSessionView.tsx](../src/components/AgentSessionView.tsx)（渲染其来自 `electron/swarm/` 的实时时间线与 Worktree Diff，支持单写者人工接管），实现“中间跟协调者聊、右边看某个 Worker 实时干活”，随时一键切回 `Swarm` tab。
4. **底部常驻「出口总闸门 (`Landing Gate`)」条**：
   - 固定在 `Swarm` 面板底部，聚合展示 3 个状态芯片：**集成分支改动**、**宿主验证状态**、**出口跨 CLI 盲审状态**（P0/P1 阻断与 P2 建议分离展示）；
   - 当门禁进入 `awaiting_confirmation` 且目标 `headCommit` 明确时，展示提交摘要与一键「确认合入主线」（复用现有 `AutoPublishSettingsPanel`、`VerificationSettingsPanel`、`PermissionPolicySettingsPanel` 设置页）。

---

## 8. 绞杀者（Strangler）分期落地计划

每期控制在可独立评审、独立跑 E2E 验证的粒度，**不破坏现有 `main` 可用性**，绝不大爆炸烂尾。

| 阶段 | 代号 | 状态 | 核心交付 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **S0** | **黄金核解耦** | 已完成（PR #57） | 抽纯 4 块黄金核对外接口，确保 `electron/swarm/` 可纯接口调用多 CLI 驱动、`worker-base-sync.ts`、`verification-service.ts`、`VersionedSnapshotRepository`；在 `scripts/check-architecture.mjs` 落闭环门禁。 | `npm run typecheck`、`check:arch`、全量 `test:fast` 与 `test:e2e` 全绿。 |
| **S1** | **Swarm 2.0 内核 MVP** | 已完成（PR #58） | 新建 `electron/swarm/`：`SwarmSession` / `SwarmMember`（4 态）/ `SwarmChannel` / `SwarmPost` + 持久化 `swarm-state.json` + 全员 `@role` 唤醒与环形熔断 + 自然 `waiting` + `swarm` 5 工具 MCP 桥接 + `sync`/`land` + 出口 `blind-reviewer` + `publish_to_main`。 | 脚本化 MCP 内核测试 + 真实多 CLI 验收脚本通过，3-OS CI 全绿。 |
| **S1.5** | **内核边界加固** | 已完成（PR #59） | 补齐盲审原始 findings fail-closed、同 Swarm/成员 Git 并发互斥、Gate 完整重置与无验证不自动合入、`lastOutcomeUnknown` 唤醒阻断与恢复清除、写权限白名单、新成员初始游标与首频道简报。 | 6 项不变量均有回归测试覆盖，CI 全绿。 |
| **S2** | **`/swarm` & `/teamwork` 入口与右侧 4-Tab Swarm 面板** | 已实现（待真实 CLI 验收） | 接入 `main.ts` 与并行 `SwarmTransport`（含成员时间线推送）；主对话支持 `/swarm` 与 `/teamwork` 两阶段确认并挂载 `swarm-mcp-server.cjs`；右侧面板原位替换老 `协作` tab 为 Antigravity 同款 4-Tab Swarm 面板（总览 / 看板 / 成员 / Hive+Mentions 图谱回放）、右侧可关闭 Worker `AgentSessionView` 标签与底部 `Landing Gate` 条。 | Electron 界面真实跑通 `/swarm` 与 `/teamwork` 会话，主对话与 `变更/文件/工作树` 无退化，界面中仅保留 Swarm 2.0 单一协作入口，直达出口确认合入 `main`。 |
| **S3** | **大群规模与丝滑度打磨** | 待实施 | 补齐 `tasks[]`/`n` 批量分片与 `@group` 组播、`channels` 分区与 `@#channel`、`post_message(steer=true)` 实时纠偏 + 2 秒唤醒聚合窗、`swarm(model)` 同 CLI 热切与跨 CLI 摘要接力、父停级联清理 helpers、限额错误不触发熔断。 | 8+ 成员并发分频道演练通过；跨 CLI 限额热切换不断工作区；孤儿 helper 零残留。 |
| **S4** | **旧工单后端清债与归档** | 待实施 | 经过实战试跑稳定后，下线旧工单 lineage/custody、单 Worker 过程评审状态机与残留旧编排组件，仅保留旧 `orchestration-state.json` 历史只读读取。 | 编排层代码体量净减 40%–50%+，全量 `test:fast` 与新 Swarm E2E 全绿。 |

---

## 9. 刻意不做与防烂尾纪律

1. **不做全量事件溯源 / SQLite 迁移**：继续用 `AtomicSnapshotWriter` + 代际备份（单机吞吐足够，不把架构切换和存储引擎切换混在同一个周期）。
2. **不做移动端 / 跨主机联邦**：保持单机多 CLI 极致自治，沿用 `hostId` / 相对路径前瞻约束即可。
3. **不在 Phase S1–S2 提前做复杂语义 LLM `monitor`**：先靠确定性 4 态视图 + 唤醒聚合 + 环形熔断跑通；只有真实试跑暴露出高频“语义级互相踢皮球”痛点时，再加按需触发的轻量语义巡检。
4. **UI 单入口先行，后端存储隔离至 S4 清债**：S2 起右侧面板直接以 Swarm 2.0 替换旧 `协作` tab（界面不并存两套协作入口）；同时后端状态文件（`swarm-state.json` vs `orchestration-state.json`）保持物理隔离，待 S2 实战稳定后在 S4 独立 PR 中一次性干脆清理旧工单后端代码。

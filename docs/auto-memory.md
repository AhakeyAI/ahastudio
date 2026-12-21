# Auto Memory 自动记忆

AhaStudio 的自动记忆系统位于 `electron/project-brain/` 与 `electron/project-brain-mcp.ts`，1:1 对齐 Orca 的 Markdown 自动记忆设计：**无审批队列**——模型确认有价值的长期事实后直接写入可读 Markdown 文件，并在对话中提供轻量折叠回执与一键撤回。旧版 Project Brain v1/v2 的审批流、预览码与 `brain.json` 已彻底退役。

---

## 1. 存储布局与项目绑定

每个 Git 仓库按规范化 `commonDir` 与文件系统身份在 `app-state.db` 的 `memory_projects` 表中绑定唯一 `projectId`，同一仓库下的所有 Worktree 共享同一份项目记忆：

```text
<userData>/profiles/default/memory/
├── USER_MEMORY.md                  # 跨项目个人长期偏好（scope="user"）
└── <projectId>/
    ├── MEMORY.md                   # 项目核心索引（前 200 行随新对话自动加载）
    ├── memory/
    │   ├── <topic>.md              # 按主题拆分的详细笔记
    │   ├── archive.md              # 被整理移出/替代的归档行
    │   └── journal/YYYY-MM.md      # 确定性任务/Swarm 完成日志
```

- **串行写入与历史**：`auto-memory.ts` 为门面，所有写入经 `memory-record.ts`（每份记忆独占串行队列、CAS 校验与 `removedSince` 追踪）并经 `app-state.db` 的 `file_operations` 意图保护发布，每笔改动记入 `memory_history` 表（分页读取，不按数量或时间裁剪）。
- **凭据脱敏与防撤回泄漏**：落盘前通过 `memory-secrets.ts` 拦截/脱敏疑似凭据；包含脱敏替换的历史行标记为不可撤回，防止撤回操作还原敏感占位或引发歧义。
- **保护行（`memory-line-kinds.ts`）**：人类手写的无日期行、`Rule:` / `Prefers:` / `Decided:`（及中文 `规则` / `偏好` / `决策`）前缀行和祈使类长期约束行受系统保护，**`MemoryForget` 与后台 Tidy-Up 永远无权删除或降级**，只能由用户本人在面板或外部编辑器修改。

---

## 2. 对话集成、召回与回合末守卫

### 2.1 MCP 工具与角色边界

宿主通过 `agent-mcp-server.cjs` 在 `workstream`、`swarm` 与独立 `brain` 平面暴露 3 个精简工具（描述均 < 1 KB）：

| 工具 | 作用 | 可写角色 |
| --- | --- | --- |
| `MemoryRemember` | 立即记录一条长期事实（支持 `fact`、`topic`、`ref`、`replaces` 与 `scope: "project" \| "user"`） | Direct 对话、Orchestrator、Workstream `task-agent` |
| `MemoryForget` | 按精确原文移除过时/错误行（命中保护行时拒绝并返回原行供模型向人说明冲突） | 同上 |
| `MemoryRead` | 列出 `memory/` 主题与 `journal/YYYY-MM`、读取指定主题或按关键词/路径检索（`scope: "project" \| "user" \| "all"`） | 以上全部 + Swarm 成员（Swarm 成员只读） |

> 记忆内容永远只作为参考笔记，不授予任何文件系统、Shell 或 Git 执行权限。

### 2.2 加载、增量同步与零模型召回

`memory-session-sync.ts`（`BrainPromptLoader`）负责会话上下文同步：

1. **线程首轮加载**：新线程启动时注入当前项目 `MEMORY.md` 前 200 行（`MEMORY_INDEX_LINE_CAP`）与 `USER_MEMORY.md`。
2. **后续轮次增量同步**：仅在发生外部改动（面板编辑、文件外编、其他会话写入）时通过 `correction` 增量提示，不重复重发全文；本轮自身写入折叠为一条带 `memory` 标记的系统回执（`MemoryUpdatedRow`）。
3. **零模型召回与保存轻推（`memory-recall.ts`）**：用户后续消息会运行零模型稀有词与 `ref` 路径/符号匹配，召回最多 3 条尚未展示过的相关存储行（每线程去重，约 1 KiB 预算）；当消息语义像纠正或决策时，附带温和的保存提醒。

### 2.3 文件监听与回合末守卫

- `memory-watcher.ts` 监听记忆目录，用户外部编辑器保存的修改实时入 `memory_history` 并刷新面板；运行中回合触发的文件变更暂缓至回合结束处理（`turnSince`）。
- `memory-turn-end.ts` 仅在对话回合的工具调用确实触达记忆文件时于 `onTurnEnded` 运行（可证明只读的读取工具/命令不触发，下一轮最多等待 2 秒）：自动恢复被意外抹掉的保护/既有事实、挡住近期已删条目的回弹重加（`ReaddGuard`）、记录 `chat` / `kept` 历史行，并将补救回执合并进本轮的 `MemoryUpdatedRow`。

---

## 3. 后台无工具整理（Tidy-Up）、日志与抢救

### 3.1 Tidy-Up（`tidy-up*.ts`、`memory-tidy-up-cli.ts`）

- **调度与并发**：默认开启，每晚本地时间 `03:00` 自动运行（可在设置中切换每晚/每周、时刻与 CLI），支持手动点击「立即整理」。跨项目全局最多 2 个并发任务，手动整理优先（`tidy-up-slots.ts`）。连续 10 次失败自动关闭定时计划。
- **无工具执行器**：通过 `electron/shared/toolless-cli.ts` 调用关闭全部工具的 **Codex / Claude Code / Pi** 单轮执行（Grok / OpenCode / Antigravity 无法禁用全部工具，不参与整理）。
- **两段式策略**：`MEMORY.md` 在 120 行以内支持 Draft 整理；超出后先执行无模型状态行迁移，再由模型产出 `L<n>#<hash>` 精简操作。始终先写 `memory/*` 与 `archive.md`，再 CAS 更新 `MEMORY.md`，整次整理记为 1 条可一键撤回的 `tidy-up` 历史行。保护行、用户保留行与抢救留存行（`exempt`）免疫移出与降级。

### 3.2 确定性日志（`memory-journal.ts`）

`electron/memory-journal-host.ts` 监听 Workstream 任务关闭与无任务的 Swarm 完成事件，每个已结事件向 `memory/journal/YYYY-MM.md` 追加一行摘要，并在重启后根据 `state_documents` 中的 `memory:journal` 水位自动补写（按日期与任务引用去重）。

### 3.3 周期性抢救（Salvage，`memory-salvage*.ts`）

状态迁移会自动保留语义上属于“用户亲自拍板”（中英文模式 + `git user.name`）和用户保留的行；其余被移出的行记入 `memory:salvage:<projectId>`，每周在面板的 `SalvageSection` 提出最多 20 条候选（14 天过期，输入框上方同步以 `SalvageLine` 提示）。用户仅通过面板回复框输入 `all`、`none` 或编号（如 `1 3 5`，`memory:salvage-answer`）即可原字恢复到标题与导语下方，记为 1 条可撤回的 `person` 历史行。

---

## 4. 本地命令、IPC 与桌面界面

- **斜杠命令**：在会话输入框本地执行（不发给模型），`/memory` 与 `/brain` 等效：
  - `/memory`：打开右侧记忆面板
  - `/memory 记住 <内容>` / `/memory 规则 <内容>`：追加带日期事实或受保护规则
  - `/memory 忘记 <原文>`：移除指定行
  - `/memory 整理`：立即触发后台整理
  - 加 `me` 前缀操作跨项目偏好（如 `/memory me 记住 回复用中文`）
- **IPC 与 UI**：`electron/ipc/project-brain.ts` 提供严格 Zod 校验的本人专属 `memory:*` IPC；前端组件位于 `src/components/brain/`（双页签 `MemoryPanel`「已记住 / 历史」、`TidyUpSection`、`TidyUpReviewDialog`、`SalvageSection`）与 `src/components/agent-session/{MemoryUpdatedRow,TidyUpLine,SalvageLine}.tsx`。

---

## 5. 测试与验收

```bash
# 离线单测与 UX 回归
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/auto-memory*.test.mjs tests/memory-ux-pack-a.test.mjs

# 离线 MCP + 整理验收脚本（默认 0 额度；--live codex|claude|pi 消耗本机 CLI 额度）
node scripts/project-brain-acceptance.mjs

# 真实 CLI 对话读写记忆验收（消耗 2 轮短对话额度）
node --import ./tests/register-electron-stub.mjs scripts/memory-acceptance.mjs --cli codex
```

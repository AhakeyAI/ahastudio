<div align="center">

# AhaStudio

**面向本机多 Coding Agent 协作的桌面工作台：原生会话、Swarm 2.0、Workstreams、自动记忆与持久化终端**

简体中文 | [English](./README.en.md)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)]()

直接驱动你本机已安装、已登录的 Coding Agent CLI（Codex、Claude Code、Antigravity、Grok、OpenCode、Pi、Gemini CLI 等），在统一的桌面工作台中完成原生对话、Swarm 多 Agent 协同、Workstreams 任务编排、Markdown 自动记忆、受控 Git 交付与 Diff 审查、SQLite 全文检索、持久化多窗格终端及声纹锁定语音输入。

</div>

---

## 核心特性

### 1. 原生多 CLI Agent 会话工作台
AhaStudio 不接管你的模型密钥，直接以原生协议驱动本机已登录的 Coding Agent CLI，在统一的会话界面（`AgentSessionView`）中提供一致体验：
- **6 款原生无头会话驱动**：支持 Codex（App Server）、Claude Code（Stream-JSON）、Antigravity（ACP）、Grok（ACP）、OpenCode（ACP）与 Pi（RPC）。
- **统一操控与斜杠命令**：支持模型与思考强度（Effort）切换、会话恢复与历史分页、图片粘贴，以及 `/model`、`/clear`、`/history`、`/rename`、`/swarm`、`/teamwork`、`/memory`（别名 `/brain`）与各 CLI 技能 / 扩展命令。
- **5 档权限模型 + 独立只读开关**：支持 `own`（沿用 CLI 自身配置）、`ask`、`accept-edits`、`auto`、`full-access` 五档权限与独立 `readOnly` 模式，按各驱动真实能力自动收敛，避免提供无效选项。
- **终端热接管（Terminal Handoff）**：支持在原生会话与交互式终端之间切换并恢复同一上下文，由单写者锁保证不会同时写入同一工作区。

### 2. Workstream 还是 Swarm
| | Workstream | Swarm |
| --- | --- | --- |
| 管什么 | 一摊长期的事：多个任务、多个仓库 | 一个任务 |
| 怎么干 | Orchestrator 把任务分别派给子 Agent，子 Agent 只向它汇报 | 成员在消息板上边做边互相讨论、互相检查 |
| 何时结束 | 一直在，直到你归档 | 任务做完就解散 |

判断只看一条：**干活的人之间需不需要互相讨论？** 需要就为那个任务组 Swarm；不需要，任务再多、再大也是分别派给子 Agent。做完之后再找人审一遍也不算需要讨论。

### 3. Swarm 2.0 多 Agent 协同
通过本地无状态 stdio MCP 代理 `agent-mcp-server.cjs` 的 Swarm 平面，在支持编排的对话中拉起协作小队：
- **即时组队与蓝图模式**：支持 `/swarm` 直接协作，或 `/teamwork` 先制定工作范围与分工蓝图，经由你在本人对话回合确认（`approve_plan`）后再创建成员；开启「普通对话自动组 Swarm」（`swarmAutoTeam`，默认关）后，普通对话也可在回合中途调用 `start_swarm` 零重启组队。
- **共享消息板与按需唤醒**：成员通过 `post_message`、`read_board`、`board_wait` 在共享频道协作，支持 `@成员`、`@coordinator`、`@#channel` 定向唤醒、`#seq` 引用与防环形互 `@` 熔断。
- **运行中实时转向（Live Steer）**：协调者可在不打断子 Agent 当前回合的前提下将补充指令直接注入正在运行的会话（不支持的 CLI 自动退回排队唤醒）。
- **权限上限继承与一次性授权**：所有成员自动继承主对话权限上限且只降不升；越界请求经人工本人回合一次性授权（`grant`）。完成且通过统一合并证明的干净成员工作树支持自动清理（`swarmAutoCleanup`）。

### 4. Workstreams 任务流与编排平台
面向跨仓库、长周期工程协作的顶层编排工作空间（基于同一 `agent-mcp-server.cjs` 的 Workstream 平面）：
- **常驻 Orchestrator 与任务系统**：内置任务生命周期管理（`CreateTask` / `ListTasks` / `ReadTask` / `UpdateTask` / `DeleteTask`，支持 `blockedBy` 依赖阻断与 `priority` 优先级）与版本化共享文件空间（`SpaceDoc`，支持文本分段读取、编辑、评论及图片/PDF/ZIP 等二进制发布）。
- **子 Agent 全生命周期与后台建树**：支持派生独立任务 Agent 或只读监听器（`SpawnAgent` 异步创建 Worktree 立即返回），并提供消息通信与实时转向（`SendMessage`）、软中断（`InterruptAgent`）、翻阅历史回合（`ReadAgentTranscript`）、崩溃后状态核查（`InspectAgentOutcome`）及归档复活（`ArchiveAgent`）。
- **嵌套 Swarm 与跨 CLI 热接力**：某个任务需要成员边做边互相讨论时，Orchestrator 可在不重启的前提下为它挂载嵌套 Swarm（`StartTaskSwarm`；由「Workstream 自动组 Swarm」`workstreamAutoTeam` 控制，默认开）；当子 Agent 撞限额、卡死或需更换工具能力时，`HandoffAgent` 可在等待旧进程 OS 级退出后保留当前 Worktree、分支与未提交改动，无缝移交给另一款本机 CLI 继续执行。
- **上下文水位换脑、非阻塞决策与全局调度**：支持 Orchestrator 空闲自动压缩与无状态换脑交接；`AskUser` 支持 1–4 个结构化人工决策卡且不阻塞其他并行分支；全局准入调度（默认并发上限 4、单 CLI 上限 2）提供优先级老化、限额冷却、静默停滞告警与文件重叠提示。

### 5. Auto Memory 自动记忆
基于可读 Markdown 文件的零审批流自动记忆（详见 [docs/auto-memory.md](./docs/auto-memory.md)）：
- **项目共享与个人偏好**：按 Git `commonDir` 绑定项目，同一仓库所有 Worktree 共享 `MEMORY.md`（前 200 行自动注入）、`memory/<topic>.md` 与 `memory/journal/YYYY-MM.md`，另有跨项目 `USER_MEMORY.md`。
- **即时落盘 + 一键撤回 + 保护行**：Agent 通过 `MemoryRemember` / `MemoryForget` / `MemoryRead`（Swarm 成员只读）直接写入并在对话中显示轻量折叠回执；所有改动记入 `app-state.db` 的 `memory_history` 随时一键撤回；人类无日期行与 `Rule:` / `Prefers:` / `Decided:` 规则受保护，模型与整理均不可删改。
- **零模型召回与无工具后台整理**：用户后续消息触发零模型稀有词/代码引用召回与保存提醒；回合末守卫防误删与防已删条目回弹；内置每晚/每周无工具后台 Tidy-Up（Codex / Claude Code / Pi）与每周抢救提案，本地支持 `/memory` 命令快捷管理。

### 5. 受控 Git 交付（ADR D7.1）与统一 Diff 视图
- **人工定界的受控交付（ADR D7.1）**：所有可写子 Agent 严格隔离在独立 Git Worktree，宿主不运行自动化验证或盲审流水线；在用户设定的交付上限（`keep-changes` / `local-commit` / `push-branch` / `deliver-target`）、角色边界与持久化 WAL 约束下，通过 5 个受管工具（`GitCommit`、`GitPush`、`GitMergePreview`、`GitMerge`、`GitCleanup`）支持分支提交、推送与宿主隔离集成工作树（`aha/integration/<id>`）整合。在驱动沙箱隔离尚未通过实测前，子 Agent 提交/推送走非阻塞人工 ASK 审批或会话信任。详见 [docs/adr-d7-1-managed-git-delivery.md](./docs/adr-d7-1-managed-git-delivery.md)。
- **统一 Diff 渲染器**：右侧 `Changes` 预览、会话内 Diff 块与成员 Worktree Diff 共用 `UnifiedDiffView`，支持将代码评审片段直接投递至指定会话、Orchestrator 或终端窗格。
- **工作区导航**：右侧面板集成文件树、Git 变更、Worktree 与自动记忆管理，提供 `Ctrl/Cmd+K` 全局快速跳转、`Ctrl+Shift+A` 活动中心与 `Ctrl+Shift+R` 代码审查（浏览 GitHub PR）；在对话里说「提交 PR」，由 Agent 写好标题和说明、推送分支并创建草稿 PR。

#### 在 Changes 中提交和同步

- 在右侧 Changes 里选择文件暂存。已有暂存内容时，主按钮只提交暂存区。切换分支或工作树时，提交草稿和“修改上次提交”选项分别保留在当前窗口内。
- 可选 Codex 或 Claude Code，点击「AI 生成」会使用对应 CLI 的额度。输入包含脱敏的暂存补丁和最近五条提交标题，补丁过大时附加统计并截断。脱敏无法识别所有机密，请先检查暂存内容。生成结果只填入草稿。
- 点击云朵选择远程，执行获取、仅快进拉取或推送。「发布分支」会在首次推送成功后设置上游。多个远程无法确定目标时需要选择。分叉不会自动合并或强推。分支菜单只能删除已合入当前分支、未被工作树占用的本地分支。
- 报错时选择当前对话或编排者，点击「交给 Agent 修复」发送 Git 状态与错误摘要。Direct 沿用原有权限。工作台的操作锁只覆盖经过宿主执行器的操作，外部终端和 Agent 原生命令完成后请核对刷新结果。

#### 工作树自动初始化

在右侧「工作树」面板点击扳手，填写一条非交互命令（如 `npm ci` 或 `node scripts/setup.cjs`）并保存。设置仅保存在本机，同一仓库的工作树共享。默认关闭，清空命令并保存即可停用。

手动、CLI、Workstream 和 Swarm 新建工作树后都会在新目录中运行命令，成功后才继续启动。已有工作树、复用和交接不重复执行。首次执行、重新保存或起始提交变化时需本人确认。确认时可选「此仓库始终信任」：主检出已包含的版本不再询问，Agent 新写的提交、修改过的命令仍会询问，可在扳手里撤销。命令使用当前用户权限和系统环境，Windows 使用 cmd，其他平台使用 /bin/sh。仅信任已审阅的代码，避免填写密钥。

脚本可读取 `AHA_WORKTREE_PATH` 和 `AHA_WORKTREE_PORT`（探测时空闲的本地端口，不持续占用）。需要后续使用时请由脚本写入被 Git 忽略的本地配置。请让脚本可重复执行，检查失败时返回非零状态。单次限时 10 分钟，失败时可查看输出末尾并原地重试。取消会停止本次启动，保留工作树及其分支，供手动检查或移除。

### 6. SQLite 持久化、全文检索与桌面运维能力
- **SQLite Profile 与无上限分页历史**：使用内置 `node:sqlite` 在专用 Worker 中管理 `<userData>/profiles/default/` 下的 `app-state.db` 与 `runtime.db`；完整保留会话与子 Agent 输出并按页加载（流式背压 8 MiB / 4 MiB）；支持整组备份、原子切换恢复、启动诊断及前向安全的 Schema 升级合同（详见 [docs/sqlite-storage.md](./docs/sqlite-storage.md)）。
- **全局全文检索（FTS5）**：独立 `search.db` Worker 索引对话、任务、看板、记忆与共享文档，支持中英文混合查询、回源可见性校验与一键重建。
- **CLI 管理中心与首次引导**：统一发现 10 款本机 CLI 与 Node.js / Git，提供登录态与更新检查、按 CLI 自定义环境变量及可跳过的首次使用引导。
- **崩溃防护、脱敏诊断与受控更新**：内置主进程/守护进程崩溃守卫、窗口恢复与滚动脱敏日志（可一键导出脱敏诊断包），并支持空闲后自动安装的受控应用更新。

### 7. 持久化多窗格终端工作台
- **Terminal Daemon 断线续连**：独立终端守护进程（`node-pty` + `xterm-headless`）托管 PTY 生命周期，应用重载或重启后自动重连并恢复屏幕快照，Windows 下启用 Named Pipe ACL 加固。
- **多窗格与增强交互**：支持水平 / 垂直分屏、主舞台左右分屏（`Mod+\`）、终端搜索、可点击的文件路径/行号与 URL 链接。
- **实时状态与权限感知**：结合 OSC 7501 协议与 Agent Hooks 回调，实时展示每个终端窗格的运行/等待/完成/错误状态并在后台需要审批时发出桌面提醒。

### 8. 语音输入与声纹锁定
- **流式语音转写**：内置讯飞语音听写（IAT）WebSocket 通道与浏览器端 Silero VAD 语音活动检测。
- **本地声纹锁定（Voice Lock）**：通过本地 ONNX 声纹模型提取并比对声纹，过滤环境旁人语音干扰。
- **可选语音润色**：支持配置独立润色模型将口语转为结构化提示词直达会话或终端，敏感凭据强制经由系统 `safeStorage` 加密存储。

---

## 支持的本机 Coding Agent CLI

AhaStudio 直接复用你本机已安装、已登录的 CLI 与原有账单配置：

| Agent CLI | 命令 | 原生会话驱动 | Swarm / Workstream MCP 编排 | 实时转向（Steer） | 终端 Agent Hooks |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **Codex** | `codex` | App Server | 协调者 / 子 Agent | 支持 | 支持 |
| **Claude Code** | `claude` | Stream-JSON | 协调者 / 子 Agent | 支持 | 支持 |
| **Antigravity** | `agy` | ACP | 协调者 / 子 Agent | — | 支持 |
| **Grok** | `grok` | ACP | 协调者 / 子 Agent | — | 支持 |
| **OpenCode** | `opencode` | ACP | 仅直接会话 | — | — |
| **Pi** | `pi` | RPC | 仅直接会话 | 支持 | — |
| **Gemini CLI** | `gemini` | 终端（PTY） | — | — | 支持 |
| **Qwen Code** | `qwen` | 终端（PTY） | — | — | 支持 |
| **Qoder CLI** | `qoder` / `qodercli` | 终端（PTY） | — | — | — |
| **Kimi** | `kimi` | 终端（PTY） | — | — | — |

---

## 架构概览

```mermaid
flowchart LR
    subgraph Renderer["Renderer UI (React 18 + Vite 6 + xterm.js)"]
        STAGE["LocalTerminalWorkspace<br/>多标签 / 分屏 / 快速跳转 / 全局搜索"]
        SESSION["AgentSessionView<br/>原生多 CLI 会话 / 权限控制 / 分页历史"]
        SWARM_UI["Workstream / Swarm / Activity UI<br/>任务 / 消息板 / AskUser / Git 审批"]
        PANEL["WorkspaceRightPanel<br/>UnifiedDiffView / 文件 / Worktrees / Memory"]
    end

    subgraph Main["Electron 45 Main Process"]
        IPC["Typed IPC & Ops<br/>Zod 校验 / CLI 管理 / 诊断 / 更新"]
        ASM["AgentSessionManager & Drivers<br/>Codex / Claude / ACP / Pi"]
        RUNTIME["agent-runtime/<br/>Control Plane / Wake Queue / Admission / D7.1 Git"]
        COORD["WorkstreamService / SwarmService / AutoMemory"]
        DAEMON["Terminal Daemon & Hooks<br/>node-pty / xterm-headless / Hook Server"]
    end

    subgraph Storage["SQLite Profile (Worker-Only)"]
        DB["app-state.db & runtime.db"]
        FTS["search.db (FTS5)"]
    end

    subgraph Agents["Local Coding Agent CLIs"]
        MCP["agent-mcp-server.cjs (stdio MCP 代理)"]
        CLI["Codex / Claude / Antigravity / Grok /<br/>OpenCode / Pi / Gemini / Qwen ..."]
    end

    STAGE <--> IPC
    SESSION <--> IPC
    SWARM_UI <--> IPC
    PANEL <--> IPC
    IPC <--> ASM
    IPC <--> COORD
    IPC <--> DAEMON
    COORD <--> RUNTIME
    ASM <--> DB
    COORD <--> DB
    DB -. "search_changes" .-> FTS
    ASM <--> CLI
    DAEMON <--> CLI
    CLI <--> MCP
    MCP <--> RUNTIME
```

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/architecture.md](./docs/architecture.md) | 系统分层、模块依赖边界、`agent-runtime` 统一执行原语、Workstreams / Swarm 2.0 与桌面配套子系统 |
| [docs/sqlite-storage.md](./docs/sqlite-storage.md) | SQLite Profile 目录边界、数据库表模型、时间线分页与背压、投递恢复、FTS5 检索、整组备份与 Schema 升级合同 |
| [docs/html-widgets.md](./docs/html-widgets.md) | 生成式界面：对话里的图表、表单和原型，沙箱、确认发送、联网开关与代理工具 |
| [docs/auto-memory.md](./docs/auto-memory.md) | Markdown 自动记忆、保护行与撤回历史、MCP 工具、零模型召回、后台无工具 Tidy-Up 与抢救机制 |
| [docs/adr-d7-1-managed-git-delivery.md](./docs/adr-d7-1-managed-git-delivery.md) | ADR D7.1：人工定界的 5 工具受控 Git 交付、ASK 审批与会话信任、隔离实测记录 |
| [docs/UI-STYLEGUIDE.md](./docs/UI-STYLEGUIDE.md) | 视觉令牌、主题派生、层级材质、组件原语与动效规范 |
| [AGENTS.md](./AGENTS.md) | 面向开发者与 Coding Agent 的常用命令、环境注意事项、运行不变量与代码地图 |

---

## 快速开始

### 环境要求
- **Node.js**：推荐 `20+`（CI 与 `@types/node` 基于 Node 24）
- **Git**：用于变更检测、Diff 视图与 Agent 独立 Worktree 隔离
- **系统要求**：macOS 13+（Electron 45 最低要求）、Windows 10/11 或主流 Linux 发行版
- **本机 Coding Agent CLI**：至少安装一款受支持的 CLI（如 `codex`、`claude`、`agy`、`grok`、`opencode`、`pi` 等）

### 安装与启动

```bash
# 1. 克隆仓库
git clone https://github.com/AhakeyAI/ahastudio.git
cd ahastudio

# 2. 安装依赖
npm install

# 3. 启动桌面端开发模式（自动拉取可选声纹模型、编译 Electron 主进程并启动 Vite）
npm run dev:electron
```

> **Windows 提示**：Electron 45 采用按需下载二进制文件机制。如果全新 `npm install` 后提示缺少 `electron.exe`，请先执行一次 `node node_modules/electron/install.js`。

### 常用脚本

| 命令 | 说明 |
| :--- | :--- |
| `npm run dev:electron` | 启动 Electron + Vite 热更新开发环境 |
| `npm run dev:vite` | 仅启动渲染进程 Vite 开发服务器 |
| `npm run typecheck` | 执行渲染进程、主进程 TypeScript 类型检查及架构边界校验（`check:arch`） |
| `npm run build:electron` | 仅编译 Electron 主进程代码到 `dist-electron/` |
| `npm run build` | 构建生产版前端静态资源与 Electron 主进程代码 |
| `npm run test:fast` | 编译主进程并运行全部快速单元测试 / 集成测试（排除长耗时 E2E） |
| `npm run test:e2e` | 运行真实 Git 与权限跨层端到端测试 |
| `npm run test:e2e:ui` | 运行基于 Playwright 的真实 Electron UI 黄金路径测试（需先 `npm run build`） |
| `npm test` | 编译主进程并运行完整 `node:test` 测试套件（含真 Git E2E） |
| `npm run eval:workstream -- --agent claude\|codex` | 可选真实 CLI Orchestrator 行为评测（消耗 CLI 额度，不进 `npm test`） |
| `npm run dist` | 打包当前平台的桌面安装包（输出到 `release/`） |
| `npm run dist:dmg` | 构建 macOS arm64 `.dmg` 并校验签名 |

没有 Developer ID 证书的 macOS 构建会自动改用 ad-hoc 签名，产物可在本机或测试机上运行但不适合作为正式分发版；正式发布需配置签名与公证凭据。CI/CD 发布流水线位于 `.github/workflows/release.yml`，支持 Windows NSIS、macOS arm64 DMG 与 Linux AppImage。

---

## 常用快捷键

> `Mod` 在 macOS 上为 `Cmd`，在 Windows / Linux 上为 `Ctrl`。

| 快捷键 | 功能 |
| :--- | :--- |
| `Mod+K` | 打开全局快速跳转（Workstreams / 项目目录 / 已打开标签） |
| `Mod+N` | 用默认 Agent 直接新建对话 |
| `Mod+B` | 展开 / 收起左侧边栏 |
| `Mod+,` | 打开 / 关闭设置界面 |
| `Mod+\` | 切换主舞台左右分屏 |
| `Mod+[` / `Mod+]` | 在访问过的标签页历史中后退 / 前进 |
| `Ctrl+Shift+G` | 展开 / 收起右侧面板（Git 变更 / 文件树 / Worktrees / 记忆） |
| `Ctrl+Shift+A` | 展开 / 收起活动中心（审批 / 提问 / 运行动态） |
| `Ctrl+Shift+R` | 展开 / 收起代码审查（GitHub PR 列表、说明、检查与差异） |
| `Ctrl+Shift+PageUp` / `PageDown` | 切换到上一个 / 下一个标签页 |
| `Ctrl+Shift+W` | 关闭当前标签页或分屏窗格 |
| `Ctrl+Shift+D` / `Ctrl+Shift+E` | 终端水平 / 垂直分屏 |
| `Ctrl+Shift+[` / `Ctrl+Shift+]` | 在终端分屏窗格之间切换焦点 |
| `Mod+F` | 终端内容搜索 |
| `Ctrl+B`（Swarm 视图内） | 切换 Swarm 列表 / 看板视图 |
| `Ctrl+Enter`（Git 变更面板） | 提交已暂存更改 |
| `Space`（开启麦克风时） | 快速静音 / 取消静音 |

---

## 目录结构

```text
.
├── docs/                         # 架构概览、SQLite 存储契约、自动记忆、ADR D7.1 与 UI 规范
├── electron/                     # Electron 主进程与核心运行时
│   ├── agent/                    # 终端 Agent 状态存储、Hook 中继与环回服务
│   ├── agent-drivers/            # 多 CLI 无头驱动层（Claude / ACP / Pi / 能力矩阵 / 密钥脱敏）
│   ├── agent-runtime/            # Workstream 与 Swarm 共用的无状态执行原语、控制面、调度与 D7.1 Git 引擎
│   ├── asr/                      # 讯飞流式 ASR 客户端与 PCM16 音频处理
│   ├── diagnostics/              # 进程崩溃守卫、窗口恢复、滚动脱敏日志与诊断包导出
│   ├── git/                      # Git 命令封装、Porcelain 解析、受控提交/合并、Worktree 管理与初始化
│   ├── ipc/                      # 按域拆分的严格 Zod IPC 处理器
│   ├── local-tools/              # 本机 CLI 与运行时发现、环境配置、账号与更新检测
│   ├── orchestration/            # 18 个保留共享内核（会话管理、Codex App Server、权限策略、Worktree 放置）
│   ├── persistence/              # SQLite Profile Worker（sqlite/）、整组备份恢复、启动诊断与文件原子发布
│   ├── project-brain/            # Auto Memory 自动记忆、历史、召回、后台 Tidy-Up、日志与抢救
│   ├── shared/                   # 主进程共享基础模块（无工具 CLI、环回端口、终端协议等）
│   ├── shell-integration/        # Shell 集成脚本
│   ├── swarm/                    # Swarm 2.0 协议内核（消息板、权限矩阵、协调唤醒桥接）
│   ├── terminal-daemon/          # 持久化终端守护进程与 headless 仿真器
│   ├── updater/                  # 受控应用更新与空闲安装调度
│   └── workstream/               # Workstreams 平台（任务、共享空间、子 Agent 调度、热接力、换脑）
├── src/                          # React 18 + TypeScript 渲染进程（纯 CSS）
│   ├── components/
│   │   ├── activity/             # 活动中心与待审批聚合视图
│   │   ├── agent-session/        # 原生会话输入器、权限选择器、记忆回执与分页时间线组件
│   │   ├── brain/                # Auto Memory 面板、定期整理与抢救卡片
│   │   ├── diff/                 # UnifiedDiffView 统一 Diff 渲染器
│   │   ├── launcher/             # 新建会话与工作区启动器
│   │   ├── onboarding/           # 首次启动快速引导
│   │   ├── shell/                # 窗口控件与外壳组件
│   │   ├── sidebar/              # 项目与会话侧边栏
│   │   ├── swarm/                # Swarm 概览、消息板与成员视图
│   │   ├── ui/                   # 基于 Radix 无样式原语的纯 CSS 基础组件
│   │   ├── workspace/            # 工作台主舞台与标签栏
│   │   └── workstream/           # Workstream 看板、关系图与 AskUser 交互卡片
│   ├── hooks/                    # ASR、声纹锁定、时间线分页、窗格与偏好设置 Hooks
│   └── lib/                      # 会话/Swarm/Workstream/Memory/CLI 客户端、时间线与快捷键模型
├── scripts/                      # 开发启动、架构校验、测试/UI E2E/评测运行、SQLite 冒烟与打包脚本
├── tests/                        # node:test 单元/集成/真 Git E2E 与 Playwright UI E2E（tests/e2e-ui/）
├── .github/workflows/            # 3 平台 CI、真 Git E2E、UI E2E 与 Release 自动打包工作流
└── electron-builder.json         # 跨平台安装包配置（Windows / macOS / Linux）
```

---

## 安全与隔离设计

- **仅环回通信与分角色令牌**：统一控制面与 Agent Hook 本地 HTTP 服务均仅监听 `127.0.0.1`，每个会话与成员持有独立的内存 256-bit Bearer Token（按平面隔离），所有工具权限由宿主端强制裁决，MCP 代理进程不保存状态。
- **Worktree 边界与 D7.1 受控 Git 保护**：所有可写子 Agent 强制隔离在专属 Git Worktree 内；即使在 `full-auto` / `auto` 模式下，宿主仍拒绝向 Worktree 外部、主检出目录或兄弟 Worktree 写入，并永远禁止子 Agent 执行原生 `git commit`、`reset`、`rebase`、`checkout`、`merge`、`push`、`stash`；受管 Git 工具按每次调用重算权限上限、先写持久化 WAL，在驱动隔离未实测通过时需本人 ASK 审批或会话信任。
- **单写者与 OS 级退出栅栏**：终端接管、子 Agent 停止/归档以及跨 CLI 热接力，均仅在收到驱动的 OS 级进程退出确认后才释放写者所有权，杜绝并发写坏工作区。
- **仅人工可确认的关键动作**：Swarm 蓝图审批（`approve_plan`）、一次性越界授权（`grant`）与 Git ASK 审批仅由本人触发/确认，系统消息或宿主自动唤醒绝不可代为确认。
- **不污染外部终端、凭据加固与前向安全存储**：Hook 中继脚本仅在检测到 AhaStudio 环境变量时生效，外部终端静默跳过；敏感凭据强制存 `app_secrets`（系统 `safeStorage` 加密）；Windows 终端守护进程管道启用 ACL 校验；高版本 SQLite Profile 以只读模式打开且零副作用，绝不触碰退休版本的旧 JSON 文件。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。部分移植或集成的第三方代码与资源遵循各自原始开源协议（MIT / ISC / CC0），详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 及 [src/assets/cli-icons/THIRD-PARTY-LICENSE.txt](./src/assets/cli-icons/THIRD-PARTY-LICENSE.txt)。

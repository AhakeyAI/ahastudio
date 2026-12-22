<div align="center">

# AhaStudio

**面向本机多 Coding Agent 协作的桌面工作台：原生会话、Swarm 2.0、Workstreams 与持久化终端**

简体中文 | [English](./README.en.md)

[产品说明文档](docs/product-room/product-spec.md) · [产品讨论室 · 开发框架 V3.1](docs/product-room/README.md) · [启动和体验](room-a/README.md) · [离线阅读版](docs/product-room/index.html)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)]()

直接驱动你本机已安装、已登录的 Coding Agent CLI（Codex、Claude Code、Antigravity、Grok、OpenCode、Pi、Gemini CLI 等），在统一的桌面工作台中完成原生对话、Swarm 多 Agent 协同、Workstreams 任务编排、Git Worktree 隔离审查、持久化多窗格终端与声纹锁定语音输入。

</div>

---

## 核心特性

### 1. 原生多 CLI Agent 会话工作台
AhaStudio 不接管你的模型密钥，直接以原生协议驱动本机已登录的 Coding Agent CLI，在统一的会话界面（`AgentSessionView`）中提供一致的交互体验：
- **6 款原生无头会话驱动**：支持 Codex（App Server）、Claude Code（Stream-JSON）、Antigravity（ACP）、Grok（ACP）、OpenCode（ACP）与 Pi（RPC）。
- **统一操控与斜杠命令**：支持模型与思考强度（Effort）切换、会话恢复与历史列表、图片粘贴、以及 `/model`、`/clear`、`/history`、`/rename`、`/swarm`、`/teamwork` 与各 CLI 技能 / 扩展命令。
- **5 档权限模型 + 独立只读开关**：支持 `own`（沿用 CLI 自身配置）、`ask`、`accept-edits`、`auto`、`full-access` 五档权限与独立 `readOnly` 模式，按各驱动真实能力自动收敛，避免提供无效选项。
- **终端热接管（Terminal Handoff）**：支持在原生会话与交互式终端之间切换并恢复同一上下文，由单写者锁保证不会同时写入同一工作区。

### 2. Swarm 2.0 多 Agent 协同
通过本地 stdio MCP 服务 `agent-mcp-server.cjs` 的 Swarm 平面，在任意支持编排的对话中拉起协作小队：
- **即时组队与蓝图模式**：支持 `/swarm` 直接协作，或 `/teamwork` 先制定工作范围与分工蓝图，经由你在对话中确认（`approve_plan`）后再创建成员；开启 `swarmAutoTeam` 后，普通对话也可在回合中途按需调用 `start_swarm` 组队。
- **共享消息板与按需唤醒**：成员通过 `post_message`、`read_board`、`board_wait` 在共享频道协作，支持 `@成员`、`@coordinator`、`@#channel` 定向唤醒与 `#序号` 引用。
- **运行中实时转向（Live Steer）**：协调者可在不打断子 Agent 当前回合的前提下，将补充指令直接注入正在运行的会话（不支持的 CLI 自动退回排队唤醒）。
- **权限上限继承与一次性授权**：所有成员自动继承主对话权限上限且只降不升；遇到越界审批时在面板或对话中由人工一次性授权（`grant`）。结束且工作树干净的成员支持自动清理（`swarmAutoCleanup`）。

### 3. Workstreams 任务流与编排平台
面向跨任务、长周期工程协作的顶层编排工作空间（基于 `agent-mcp-server.cjs` 的 Workstream 平面）：
- **常驻 Orchestrator 与任务系统**：内置任务生命周期管理（`CreateTask` / `ListTasks` / `ReadTask` / `UpdateTask` / `DeleteTask`）与版本化共享文件空间（`SpaceDoc`，支持文本分段读取、编辑、评论及图片/PDF/ZIP 等二进制文件发布）。
- **子 Agent 全生命周期调度**：支持派生独立任务 Agent 或只读监听器（`SpawnAgent`），并进行消息通信与实时转向（`SendMessage`）、软中断（`InterruptAgent`）、翻阅历史回合（`ReadAgentTranscript`）、崩溃后状态核查（`InspectAgentOutcome`）及归档复活（`ArchiveAgent`）。
- **嵌套 Swarm**：复杂任务可在不重启 Orchestrator 的前提下原地挂载嵌套 Swarm（`StartTaskSwarm`）。
- **跨 CLI 同 Worktree 热接力（`HandoffAgent`）**：当某个子 Agent 触发额度上限、卡死或缺少特定能力时，可在保留当前 Worktree、分支与未提交改动的前提下，等待旧进程 OS 级退出后无缝移交给另一款本机 CLI 继续执行。
- **非阻塞人工决策队列（`AskUser`）**：Agent 可随时提出 1–4 个结构化决策问题并继续推进其他工作，人工答复后自动高优唤醒。

### 4. 人在回路的 Git 工作区与统一 Diff 视图
- **严格隔离、人工把关（D7 设计）**：无论是 Workstream 子 Agent 还是 Swarm 成员，均在各自的独立 Git Worktree 中工作，**主机不执行自动合并、重置或推送**；所有改动保留在各自 Worktree 中，供你在右侧面板统一审阅、提交与合并。
- **统一 Diff 渲染器**：右侧 `Changes` 预览、会话内 Diff 块与成员 Worktree Diff 共用 `UnifiedDiffView`，支持将代码评审片段直接投递至指定会话、Orchestrator 或终端窗格。
- **工作区导航**：右侧面板集成文件树、Git 变更、Worktree 管理，并提供 `Ctrl/Cmd+K` 全局快速跳转。

#### 在 Changes 中提交和同步

- 在右侧 Changes 里选择文件暂存。已有暂存内容时，主按钮只提交暂存区。切换分支或工作树时，提交草稿和“修改上次提交”选项分别保留在当前窗口内。
- 可选 Codex 或 Claude Code，点击「AI 生成」会使用对应 CLI 的额度。输入包含脱敏的暂存补丁和最近五条提交标题，补丁过大时附加统计并截断。脱敏无法识别所有机密，请先检查暂存内容。生成结果只填入草稿。
- 点击云朵选择远程，执行获取、仅快进拉取或推送。「发布分支」会在首次推送成功后设置上游。多个远程无法确定目标时需要选择。分叉不会自动合并或强推。分支菜单只能删除已合入当前分支、未被工作树占用的本地分支。
- 报错时选择当前对话或编排者，点击「交给 Agent 修复」发送 Git 状态与错误摘要。Direct 沿用原有权限。工作台的操作锁只覆盖经过宿主执行器的操作，外部终端和 Agent 原生命令完成后请核对刷新结果。

#### 工作树自动初始化

在右侧「工作树」面板点击扳手，填写一条非交互命令（如 `npm ci` 或 `node scripts/setup.cjs`）并保存。设置仅保存在本机，同一仓库的工作树共享。默认关闭，清空命令并保存即可停用。

手动、CLI、Workstream 和 Swarm 新建工作树后都会在新目录中运行命令，成功后才继续启动。已有工作树、复用和交接不重复执行。首次执行、重新保存或起始提交变化时需本人确认。命令使用当前用户权限和系统环境，Windows 使用 cmd，其他平台使用 /bin/sh。仅信任已审阅的代码，避免填写密钥。

脚本可读取 `AHA_WORKTREE_PATH` 和 `AHA_WORKTREE_PORT`（探测时空闲的本地端口，不持续占用）。需要后续使用时请由脚本写入被 Git 忽略的本地配置。请让脚本可重复执行，检查失败时返回非零状态。单次限时 10 分钟，失败时可查看输出末尾并原地重试。取消会停止本次启动，保留工作树及其分支，供手动检查或移除。

### 5. 持久化多窗格终端工作台
- **Terminal Daemon 断线续连**：独立终端守护进程（`node-pty` + `xterm-headless`）托管 PTY 生命周期，应用重载或重启后自动重连并恢复屏幕快照，Windows 下启用 Named Pipe ACL 加固。
- **多窗格与增强交互**：支持水平 / 垂直分屏、终端搜索、可点击的文件路径/行号与 URL 链接。
- **实时状态与权限感知**：结合 OSC 7501 协议与 Agent Hooks 回调，实时展示每个终端窗格的运行/等待/完成/错误状态并在后台需要审批时发出桌面提醒。

### 6. 语音输入与声纹锁定
- **流式语音转写**：内置讯飞语音听写（IAT）WebSocket 通道与浏览器端 Silero VAD 语音活动检测。
- **本地声纹锁定（Voice Lock）**：通过本地 ONNX 声纹模型提取并比对声纹，过滤环境旁人语音干扰。
- **可选语音润色**：支持配置独立润色模型将口语转为结构化提示词直达会话或终端，敏感凭据强制经由系统级加密存储。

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
| **Qoder CLI** | `qodercli` | 终端（PTY） | — | — | — |
| **Kimi** | `kimi` | 终端（PTY） | — | — | — |

---

## 架构概览

```mermaid
flowchart LR
    subgraph Renderer["Renderer UI (React 18 + Vite 6 + xterm.js)"]
        STAGE["LocalTerminalWorkspace<br/>多标签 / 分屏终端 / 快速跳转"]
        SESSION["AgentSessionView<br/>原生多 CLI 会话 / 权限控制"]
        SWARM_UI["Swarm & Workstream UI<br/>消息板 / 任务看板 / AskUser"]
        PANEL["WorkspaceRightPanel<br/>UnifiedDiffView / 文件树 / Worktrees"]
    end

    subgraph Main["Electron 45 Main Process"]
        IPC["Typed IPC & Persistence<br/>Zod 校验 / 版本化原子快照"]
        ASM["AgentSessionManager & Drivers<br/>Codex / Claude / ACP / Pi"]
        SWARM["SwarmService & HTTP<br/>Swarm 2.0 协调与权限门控"]
        WS["WorkstreamService & HTTP<br/>任务 / 共享空间 / 热接力"]
        DAEMON["Terminal Daemon & Hooks<br/>node-pty / xterm-headless / Hook Server"]
    end

    subgraph Agents["Local Coding Agent CLIs"]
        SMCP["agent-mcp-server.cjs · Swarm plane (stdio MCP)"]
        WMCP["agent-mcp-server.cjs · Workstream plane (stdio MCP)"]
        CLI["Codex / Claude / Antigravity / Grok /<br/>OpenCode / Pi / Gemini / Qwen ..."]
    end

    STAGE <--> IPC
    SESSION <--> IPC
    SWARM_UI <--> IPC
    PANEL <--> IPC
    IPC <--> ASM
    IPC <--> SWARM
    IPC <--> WS
    IPC <--> DAEMON
    ASM <--> CLI
    DAEMON <--> CLI
    CLI <--> SMCP
    CLI <--> WMCP
    SMCP <--> SWARM
    WMCP <--> WS
```

---

## 快速开始

### 环境要求
- **Node.js**：推荐 `20+`（CI 与类型定义基于 Node 24）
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
| `npm run test:fast` | 编译主进程并运行全部快速单元测试 / 集成测试（排除真 Git E2E） |
| `npm run test:e2e` | 运行真实 Git 环境的 Workstream + 嵌套 Swarm 端到端测试 |
| `npm test` | 编译主进程并运行完整测试套件（79 个测试文件，含真 Git E2E） |
| `npm run dist` | 打包当前平台的桌面安装包（输出到 `release/`） |
| `npm run dist:dmg` | 构建 macOS arm64 `.dmg` 并校验签名 |

没有 Developer ID 证书的 macOS 构建会自动改用 ad-hoc 签名，产物可在本机或测试机上运行但不适合作为正式分发版；正式发布需配置签名与公证凭据。CI/CD 发布流水线位于 `.github/workflows/release.yml`，支持 Windows NSIS、macOS arm64 DMG 与 Linux AppImage。

---

## 常用快捷键

> `Mod` 在 macOS 上为 `Cmd`，在 Windows / Linux 上为 `Ctrl`。

| 快捷键 | 功能 |
| :--- | :--- |
| `Mod+K` | 打开全局快速跳转（Workstreams / 项目目录 / 已打开标签） |
| `Mod+N` | 新建会话、Agent 或终端 |
| `Mod+B` | 展开 / 收起左侧边栏 |
| `Mod+,` | 打开 / 关闭设置界面 |
| `Ctrl+Shift+G` | 展开 / 收起右侧面板（Git 变更 / 文件树 / Worktrees） |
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
├── electron/                     # Electron 主进程与核心运行时
│   ├── agent/                    # 终端 Agent 状态存储、Hook 中继与环回服务
│   ├── agent-drivers/            # 多 CLI 无头驱动层（Claude / ACP / Pi / 能力矩阵 / 密钥脱敏）
│   ├── asr/                      # 讯飞流式 ASR 客户端与 PCM16 音频处理
│   ├── git/                      # Git 命令封装、Porcelain 解析、Worktree 管理与防越界环境
│   ├── ipc/                      # 按域拆分的 IPC 处理器（会话 / Swarm / Workstream / 终端 / Git / ASR）
│   ├── orchestration/            # 共享内核（会话管理、Codex App Server、权限策略、Worktree 放置）
│   ├── persistence/              # 原子文件写入与版本化快照仓库（向后前向安全）
│   ├── shared/                   # 主进程共享基础模块
│   ├── shell-integration/        # Shell 集成脚本
│   ├── swarm/                    # Swarm 2.0 内核（消息板、权限上限、协调桥接、stdio MCP 服务）
│   ├── terminal-daemon/          # 持久化终端守护进程与 headless 仿真器
│   └── workstream/               # Workstreams 平台（任务、共享空间、子 Agent 调度、热接力、stdio MCP）
├── src/                          # React 18 + TypeScript 渲染进程
│   ├── components/
│   │   ├── agent-session/        # 原生会话输入器、权限选择器与时间线组件
│   │   ├── diff/                 # UnifiedDiffView 统一 Diff 渲染器
│   │   ├── launcher/             # 新建会话与工作区启动器
│   │   ├── shell/                # 窗口控件与外壳组件
│   │   ├── sidebar/              # 项目与会话侧边栏
│   │   ├── swarm/                # Swarm 概览、消息板与成员视图
│   │   ├── ui/                   # 通用基础 UI 原语
│   │   ├── workspace/            # 工作台主舞台与标签栏
│   │   └── workstream/           # Workstream 看板、关系图与 AskUser 交互卡片
│   ├── hooks/                    # ASR、声纹锁定、窗格与偏好设置 Hooks
│   └── lib/                      # 会话/Swarm/Workstream 客户端、时间线模型、快捷键与 Diff 模型
├── scripts/                      # 开发启动、架构校验、测试运行、声纹模型拉取与打包脚本
├── tests/                        # 基于 node:test 的单元测试与真 Git E2E 测试套件
├── .github/workflows/            # CI（3 平台测试）、对抗审查 E2E 与 Release 自动打包工作流
└── electron-builder.json         # 跨平台安装包配置（Windows / macOS / Linux）
```

---

## 安全与隔离设计

- **仅环回通信与分角色令牌**：Swarm、Workstream 与 Agent Hook 的本地 HTTP 服务均仅监听 `127.0.0.1`，每个会话与成员持有独立的 Bearer Token，所有工具权限由宿主端强制裁决，MCP 进程本身不保存状态。
- **Worktree 边界与主机 Git 保护**：所有可写子 Agent 强制隔离在专属 Git Worktree 内；在 `full-auto` / `auto` 模式下，宿主仍会拒绝向 Worktree 外部、主检出目录或兄弟 Worktree 写入，且永远禁止子 Agent 执行 `commit`、`reset`、`rebase`、`checkout`、`merge`、`push`、`stash` 等主机归属 Git 操作。
- **单写者与 OS 级退出栅栏**：无论是终端接管、子 Agent 停止/归档，还是跨 CLI 热接力，运行时仅在收到驱动的 OS 级进程退出确认后才释放写者所有权，杜绝并发写坏工作区。
- **仅人工可确认的关键动作**：Swarm 蓝图审批（`approve_plan`）与一次性越界授权（`grant`）仅在用户本人发送消息触发的当前回合内生效，系统消息或宿主自动唤醒绝不可代为确认。
- **不污染外部终端与凭据加固**：Hook 中继脚本仅在检测到 AhaStudio 环境变量时生效，外部终端静默跳过；ASR 凭据使用系统级安全存储加密；Windows 终端守护进程管道启用 ACL 校验；高版本持久快照以只读模式安全打开，防止跨版本降级写坏状态。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。部分移植或集成的第三方代码与资源遵循各自原始开源协议（MIT / ISC / CC0），详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 及 [src/assets/cli-icons/THIRD-PARTY-LICENSE.txt](./src/assets/cli-icons/THIRD-PARTY-LICENSE.txt)。

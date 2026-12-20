<div align="center">

# AhaStudio

**A Local Multi-Coding-Agent Desktop Workbench: Native Sessions, Swarm 2.0, Workstreams & Persistent Terminals**

[简体中文](./README.md) | English

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)]()

Drive the coding-agent CLIs already installed and signed in on your machine (Codex, Claude Code, Antigravity, Grok, OpenCode, Pi, Gemini CLI, and more) in one desktop workbench—combining native agent sessions, Swarm 2.0 teamwork, Workstreams orchestration, Git worktree isolation, persistent multi-pane terminals, and speaker-verified voice input.

</div>

---

## Key Features

### 1. Native Multi-CLI Agent Sessions
AhaStudio never takes over your API keys or billing—it launches the CLIs already authenticated on your machine through native protocols inside a unified session UI (`AgentSessionView`):
- **6 Native Headless Drivers**: Codex (App Server), Claude Code (Stream-JSON), Antigravity (ACP), Grok (ACP), OpenCode (ACP), and Pi (RPC).
- **Unified Composer & Slash Commands**: Switch models and reasoning effort, resume past sessions, attach images, and use `/model`, `/clear`, `/history`, `/rename`, `/swarm`, `/teamwork`, plus provider-specific commands and skills.
- **5-Choice Permission Model + Independent Read-Only**: Choose between `own` (use the CLI's own config), `ask`, `accept-edits`, `auto`, and `full-access`, paired with an independent `readOnly` toggle. Capabilities are clamped honestly per driver so no unsupported control is offered.
- **Terminal Handoff**: Hand a native conversation off to an interactive terminal pane and reclaim it back under a single-writer lock.

### 2. Swarm 2.0 Multi-Agent Collaboration
Powered by the Swarm plane of the local stdio MCP server (`agent-mcp-server.cjs`), any orchestration-capable conversation can coordinate a team of agents:
- **Direct Swarm & Blueprint Teamwork**: Start immediately with `/swarm`, or use `/teamwork` to scope a blueprint that requires explicit human confirmation in chat (`approve_plan`) before spawning members. When `swarmAutoTeam` is enabled, plain conversations can also spin up a team mid-turn via `start_swarm` without restarting.
- **Shared Board & Targeted Wakeups**: Teammates collaborate via `post_message`, `read_board`, and `board_wait`, with `@member`, `@coordinator`, and `@#channel` wakeups plus `#seq` post citations.
- **Live Steer**: Coordinators can inject guidance directly into a running teammate's active turn (`steer: true`) without interrupting it (falling back to a queued wake when the CLI is idle or non-steerable).
- **Autonomy Ceiling & One-Time Grants**: Members inherit the coordinator conversation's permission ceiling and can only be lowered. Blocked requests can be approved once by the user (`grant`), and finished members with clean worktrees can be cleaned up automatically (`swarmAutoCleanup`).

### 3. Workstreams Orchestration Platform
A higher-level workspace for multi-task, long-lived engineering flows backed by the Workstream plane of the same stdio MCP server (`agent-mcp-server.cjs`):
- **Resident Orchestrator & Task Tracking**: Manage tasks (`CreateTask`, `ListTasks`, `ReadTask`, `UpdateTask`, `DeleteTask`) alongside a versioned Shared File Space (`SpaceDoc`) supporting paginated reads, edits, comments, and binary file publishing (images, PDFs, ZIPs).
- **Sub-Agent Lifecycle Management**: Spawn standalone task agents or read-only listeners (`SpawnAgent`), send messages or live steers (`SendMessage`), soft-interrupt turns (`InterruptAgent`), inspect transcripts (`ReadAgentTranscript`), recover after crashes (`InspectAgentOutcome`), and archive/revive agents (`ArchiveAgent`).
- **Nested Swarms**: Mount a nested Swarm directly on a complex task (`StartTaskSwarm`) without restarting the Orchestrator.
- **Cross-CLI Hot Handoff (`HandoffAgent`)**: Hand an idle sub-agent over to a different installed CLI on the exact same Git worktree and branch—preserving uncommitted changes, task binding, and timeline after waiting for the old process's OS-level exit.
- **Non-Blocking Human Decisions (`AskUser`)**: Agents can queue 1–4 structured decision cards for the user and keep working; answers wake the agent with high priority.

### 4. Human-in-the-Loop Git Workspace & Unified Diff
- **Strict Isolation, Human Landing (ADR D7)**: Neither Workstream sub-agents nor Swarm members run host-side verification, auto-merge, or `git push`. Agents leave edits uncommitted in their own isolated Git worktrees so you review, commit, and merge on your own terms.
- **Unified Diff Renderer**: Right-panel `Changes`, in-session diff blocks, and member worktree diffs all share `UnifiedDiffView`, with one-click delivery of diff review context to conversations, the Orchestrator, or terminal panes.
- **Workspace Navigation**: Integrated file tree, Git changes, Worktrees panel, and a global `Ctrl/Cmd+K` Quick Jump palette.

#### Commit and sync in Changes

- Stage the files you want to commit. With a partial selection, Commit uses the index only. Drafts and Amend are kept separately per worktree and branch in the current window.
- AI generation uses the selected Codex or Claude Code CLI quota. It sends a redacted staged patch and up to five recent commit subjects, with a summary and truncation for large patches. Review staged content for sensitive data first. The result only fills the draft.
- Open the cloud menu to fetch, pull (fast-forward only), or push. Publish sets upstream after the initial push. Choose a remote if ambiguous. The branch menu only deletes local branches already contained in the current branch and unused by other worktrees.
- Send a failure summary to the selected conversation or Orchestrator for repair. Direct keeps its existing permissions. Only host operations participate in the workbench locks. Recheck state after external terminal or native agent commands.

#### Automatic worktree setup

Use the wrench in Worktrees to save a non-interactive command such as `npm ci` for this repository on this machine. Clear and save to disable. Manual, CLI, Workstream and Swarm creation wait for setup in the new directory before launch. Existing worktrees and handoffs skip it. Confirm the first run, a changed starting commit or a newly saved command. Only trust reviewed code. Commands run as your user via cmd on Windows or /bin/sh elsewhere.

Scripts receive `AHA_WORKTREE_PATH` and `AHA_WORKTREE_PORT` (a suggested free port, not reserved). Use an idempotent script that exits nonzero on failure. Each attempt times out after 10 minutes. Retry in place or cancel to stop launch and leave the tree and branch for inspection.

### 5. Persistent Multi-Pane Terminal Workbench
- **Terminal Daemon Reconnect**: An independent daemon (`node-pty` + `xterm-headless`) owns PTY lifecycles, restoring screen snapshots and scrollback across reloads/restarts with Windows Named Pipe ACL hardening.
- **Splits & Enhanced Links**: Horizontal/vertical split panes, in-terminal search, and clickable file paths, line numbers, and URLs.
- **Live Status & Permission Alerts**: Combines OSC 7501 with Agent Hooks to display real-time `working` / `waiting` / `done` / `error` badges and desktop notifications when approval is needed.

### 6. Streaming Voice Input & Voice Lock
- **Streaming ASR**: Built-in iFlytek IAT streaming WebSocket client paired with browser-side Silero VAD.
- **Local Voice Lock**: On-device ONNX speaker embedding verification filters out background voices.
- **Optional Prompt Polishing**: Configure a dedicated polishing model to turn spoken input into structured prompts; all sensitive credentials use OS-level encrypted storage.

---

## Supported Local Coding Agent CLIs

AhaStudio launches the CLIs already installed and signed in on your machine, keeping your existing configs and billing:

| Agent CLI | Command | Native Session Driver | Swarm / Workstream MCP | Live Steer | Terminal Hooks |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **Codex** | `codex` | App Server | Coordinator & Sub-Agent | Yes | Yes |
| **Claude Code** | `claude` | Stream-JSON | Coordinator & Sub-Agent | Yes | Yes |
| **Antigravity** | `agy` | ACP | Coordinator & Sub-Agent | — | Yes |
| **Grok** | `grok` | ACP | Coordinator & Sub-Agent | — | Yes |
| **OpenCode** | `opencode` | ACP | Direct Session Only | — | — |
| **Pi** | `pi` | RPC | Direct Session Only | Yes | — |
| **Gemini CLI** | `gemini` | Terminal (PTY) | — | — | Yes |
| **Qwen Code** | `qwen` | Terminal (PTY) | — | — | Yes |
| **Qoder CLI** | `qodercli` | Terminal (PTY) | — | — | — |
| **Kimi** | `kimi` | Terminal (PTY) | — | — | — |

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Renderer["Renderer UI (React 18 + Vite 6 + xterm.js)"]
        STAGE["LocalTerminalWorkspace<br/>Tabs / Split Terminals / Quick Jump"]
        SESSION["AgentSessionView<br/>Native Multi-CLI Sessions / Permissions"]
        SWARM_UI["Swarm & Workstream UI<br/>Board / Tasks / AskUser Cards"]
        PANEL["WorkspaceRightPanel<br/>UnifiedDiffView / Files / Worktrees"]
    end

    subgraph Main["Electron 45 Main Process"]
        IPC["Typed IPC & Persistence<br/>Zod Validation / Versioned Snapshots"]
        ASM["AgentSessionManager & Drivers<br/>Codex / Claude / ACP / Pi"]
        SWARM["SwarmService & HTTP<br/>Swarm 2.0 Coordination & Grants"]
        WS["WorkstreamService & HTTP<br/>Tasks / Shared Space / Handoff"]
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

## Quick Start

### Prerequisites
- **Node.js**: `20+` recommended (CI and `@types/node` target Node 24)
- **Git**: Required for change detection, diff viewing, and isolated agent worktrees
- **OS**: macOS 13+ (minimum for Electron 45), Windows 10/11, or Linux
- **Local Coding Agent CLI**: At least one supported CLI installed and signed in (e.g., `codex`, `claude`, `agy`, `grok`, `opencode`, `pi`)

### Install & Run

```bash
# 1. Clone the repository
git clone https://github.com/AhakeyAI/ahastudio.git
cd ahastudio

# 2. Install dependencies
npm install

# 3. Start desktop dev mode (fetches optional speaker model, compiles Electron main, starts Vite)
npm run dev:electron
```

> **Windows Note**: Electron 45 downloads its binary lazily rather than in `postinstall`. If a fresh `npm install` leaves `node_modules/electron/dist/electron.exe` missing, run `node node_modules/electron/install.js` once.

### Common Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev:electron` | Start Electron + Vite HMR development app |
| `npm run dev:vite` | Start the renderer Vite dev server only |
| `npm run typecheck` | Run renderer & Electron TypeScript checks plus architecture boundary checks (`check:arch`) |
| `npm run build:electron` | Compile Electron main process to `dist-electron/` |
| `npm run build` | Build production renderer bundle and Electron main process |
| `npm run test:fast` | Build main process and run all fast unit/integration tests (excludes real-Git E2E) |
| `npm run test:e2e` | Run the real-Git Workstream + nested Swarm end-to-end test suite |
| `npm test` | Build main process and run the full `node:test` suite (79 test files, including real-Git E2E) |
| `npm run dist` | Package an installer for the current platform (output in `release/`) |
| `npm run dist:dmg` | Build and verify a macOS arm64 `.dmg` |

macOS builds without a Developer ID certificate automatically fall back to ad-hoc signing (suitable for local testing, not public distribution). Automated release workflows live in `.github/workflows/release.yml` for Windows NSIS, macOS arm64 DMG, and Linux AppImage.

---

## Keyboard Shortcuts

> `Mod` is `Cmd` on macOS and `Ctrl` on Windows / Linux.

| Shortcut | Action |
| :--- | :--- |
| `Mod+K` | Open Quick Jump palette (Workstreams, project folders, open tabs) |
| `Mod+N` | Open New Conversation / Agent / Terminal launcher |
| `Mod+B` | Toggle left sidebar |
| `Mod+,` | Open / close Settings |
| `Ctrl+Shift+G` | Toggle right panel (Git Changes / Files / Worktrees) |
| `Ctrl+Shift+PageUp` / `PageDown` | Switch to previous / next tab |
| `Ctrl+Shift+W` | Close current tab or split pane |
| `Ctrl+Shift+D` / `Ctrl+Shift+E` | Split terminal horizontally / vertically |
| `Ctrl+Shift+[` / `Ctrl+Shift+]` | Focus previous / next split terminal pane |
| `Mod+F` | Search inside terminal |
| `Ctrl+B` (in Swarm Overview) | Toggle Swarm List / Board view |
| `Ctrl+Enter` (in Git Changes) | Commit staged changes |
| `Space` (while mic is active) | Mute / unmute voice input |

---

## Directory Structure

```text
.
├── electron/                     # Electron main process & background services
│   ├── agent/                    # Terminal agent status store, hook relay & loopback server
│   ├── agent-drivers/            # Headless CLI drivers (Claude / ACP / Pi / capabilities / redaction)
│   ├── asr/                      # Streaming iFlytek ASR client & PCM16 audio pipeline
│   ├── git/                      # Git wrappers, porcelain parsing, worktree lifecycle & guards
│   ├── ipc/                      # Domain-scoped IPC handlers (sessions / swarm / workstream / terminal / git / asr)
│   ├── orchestration/            # Shared kernel (session manager, Codex App Server, permissions, worktree placement)
│   ├── persistence/              # Atomic snapshot writer & versioned forward-safe repositories
│   ├── shared/                   # Shared main-process utilities
│   ├── shell-integration/        # Shell integration scripts
│   ├── swarm/                    # Swarm 2.0 kernel (board, autonomy ceilings, coordinator bridge, stdio MCP)
│   ├── terminal-daemon/          # Persistent terminal daemon & xterm-headless emulator
│   └── workstream/               # Workstreams platform (tasks, shared space, runner, handoff, stdio MCP)
├── src/                          # React 18 + TypeScript renderer
│   ├── components/
│   │   ├── agent-session/        # Native session composer, permission picker & timeline views
│   │   ├── diff/                 # UnifiedDiffView shared diff renderer
│   │   ├── launcher/             # New conversation & workspace launcher
│   │   ├── shell/                # Window controls & shell chrome
│   │   ├── sidebar/              # Project & session sidebar
│   │   ├── swarm/                # Swarm overview, board & member session views
│   │   ├── ui/                   # Reusable UI primitives
│   │   ├── workspace/            # Main stage & tab bar
│   │   └── workstream/           # Workstream board, graph & AskUser cards
│   ├── hooks/                    # ASR, Voice Lock, pane & preference hooks
│   └── lib/                      # Session/Swarm/Workstream clients, timeline, shortcuts & diff models
├── scripts/                      # Dev launcher, architecture check, test runner, model fetch & packaging scripts
├── tests/                        # node:test unit, integration & real-Git E2E test suite
├── .github/workflows/            # 3-OS CI, adversarial E2E review & tag-triggered release workflows
└── electron-builder.json         # Cross-platform packaging config (Windows / macOS / Linux)
```

---

## Security & Isolation Design

- **Loopback-Only HTTP & Role-Scoped Tokens**: Swarm, Workstream, and Agent Hook loopback servers bind strictly to `127.0.0.1`. Each session or member receives an isolated bearer token; the stateless stdio MCP shims forward calls to the host, which enforces every role and permission boundary.
- **Worktree Confinement & Host-Owned Git Guards**: Writable sub-agents are confined to their own Git worktrees. Even under `full-auto` / `auto`, the host blocks writes outside the member's worktree (including the main checkout and sibling worktrees) and never grants host-owned Git commands (`commit`, `reset`, `rebase`, `checkout`, `merge`, `push`, `stash`).
- **Single-Writer & OS-Level Exit Fence**: Terminal handoffs, agent stops/archives, and cross-CLI hot handoffs release writer ownership only after OS-level process exit confirmation—never on transport drop or timeout.
- **Person-Only Confirmations**: High-impact approvals such as Swarm blueprint confirmation (`approve_plan`) and one-time permission grants (`grant`) are accepted only within a turn initiated by the human user's own message, never by system or host-composed wakes.
- **Non-Intrusive Hooks, Encrypted Secrets & Forward-Safe Snapshots**: Hook relays activate only inside AhaStudio terminals (silent no-op in external terminals); ASR/polishing credentials use OS-level encryption; Windows daemon named pipes enforce ACL restrictions; and versioned snapshots from newer schemas open read-only to prevent data corruption.

---

## License

This project is licensed under the [Apache License 2.0](./LICENSE). Third-party code and icon assets adapted or bundled in this repository retain their respective licenses (MIT / ISC / CC0); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [src/assets/cli-icons/THIRD-PARTY-LICENSE.txt](./src/assets/cli-icons/THIRD-PARTY-LICENSE.txt).

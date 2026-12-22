<div align="center">

# AhaStudio

**A Local Multi-Coding-Agent Desktop Workbench: Native Sessions, Swarm 2.0, Workstreams, Auto Memory & Persistent Terminals**

[简体中文](./README.md) | English

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)]()

Drive the coding-agent CLIs already installed and signed in on your machine (Codex, Claude Code, Antigravity, Grok, OpenCode, Pi, Gemini CLI, and more) in one desktop workbench—combining native agent sessions, Swarm 2.0 teamwork, Workstreams orchestration, Markdown auto memory, managed Git delivery and diff review, SQLite full-text search, persistent multi-pane terminals, and speaker-verified voice input.

</div>

---

## Key Features

### 1. Native Multi-CLI Agent Sessions
AhaStudio never takes over your API keys or billing—it launches the CLIs already authenticated on your machine through native protocols inside a unified session UI (`AgentSessionView`):
- **6 Native Headless Drivers**: Codex (App Server), Claude Code (Stream-JSON), Antigravity (ACP), Grok (ACP), OpenCode (ACP), and Pi (RPC).
- **Unified Composer & Slash Commands**: Switch models and reasoning effort, resume past sessions with paged history, attach images, and use `/model`, `/clear`, `/history`, `/rename`, `/swarm`, `/teamwork`, `/memory` (alias `/brain`), plus provider-specific commands and skills.
- **5-Choice Permission Model + Independent Read-Only**: Choose between `own` (use the CLI's own config), `ask`, `accept-edits`, `auto`, and `full-access`, paired with an independent `readOnly` toggle. Capabilities are clamped honestly per driver so no unsupported control is offered.
- **Terminal Handoff**: Hand a native conversation off to an interactive terminal pane and reclaim it back under a single-writer lock.

### 2. Workstream or Swarm
| | Workstream | Swarm |
| --- | --- | --- |
| Covers | An ongoing area of work: many tasks, many repositories | One task |
| How work runs | The Orchestrator hands each task to its own sub-agent, which reports only to it | Members discuss and check each other's work on a shared board as they go |
| Ends | When you archive it | When the task is done |

One question decides: **do the agents doing the work need to discuss with each other?** If so, start a Swarm for that task. If not, give each piece to its own sub-agent, however many or large they are. A review after the work is finished does not count as discussion.

### 3. Swarm 2.0 Multi-Agent Collaboration
Powered by the Swarm plane of the stateless local stdio MCP proxy (`agent-mcp-server.cjs`), any orchestration-capable conversation can coordinate a team of agents:
- **Direct Swarm & Blueprint Teamwork**: Start immediately with `/swarm`, or use `/teamwork` to scope a blueprint that requires explicit human confirmation in chat (`approve_plan`) before spawning members. When `swarmAutoTeam` is enabled (off by default), plain conversations can also spin up a team mid-turn via `start_swarm` without restarting.
- **Shared Board & Targeted Wakeups**: Teammates collaborate via `post_message`, `read_board`, and `board_wait`, with `@member`, `@coordinator`, and `@#channel` wakeups, `#seq` post citations, and ring-breaker limits.
- **Live Steer**: Coordinators can inject guidance directly into a running teammate's active turn (`steer: true`) without interrupting it (falling back to a queued wake when the CLI is idle or non-steerable).
- **Autonomy Ceiling & One-Time Grants**: Members inherit the coordinator conversation's permission ceiling and can only be lowered. Blocked requests can be approved once by the user (`grant`), and finished members whose worktrees pass the unified merge proof can be cleaned up automatically (`swarmAutoCleanup`).

### 4. Workstreams Orchestration Platform
A higher-level workspace for multi-repo, long-lived engineering flows backed by the Workstream plane of `agent-mcp-server.cjs`:
- **Resident Orchestrator & Task Tracking**: Manage tasks (`CreateTask`, `ListTasks`, `ReadTask`, `UpdateTask`, `DeleteTask` with `blockedBy` dependencies and `priority` ordering) alongside a versioned Shared File Space (`SpaceDoc`) supporting paginated reads, edits, comments, and binary publishing (images, PDFs, ZIPs).
- **Sub-Agent Lifecycle & Background Worktrees**: Spawn standalone task agents or read-only listeners (`SpawnAgent` returns immediately while creating the worktree in the background), send messages or live steers (`SendMessage`), soft-interrupt turns (`InterruptAgent`), inspect transcripts (`ReadAgentTranscript`), recover after crashes (`InspectAgentOutcome`), and archive/revive agents (`ArchiveAgent`).
- **Nested Swarms & Cross-CLI Hot Handoff**: When a task's workers must discuss as they go, the Orchestrator mounts a nested Swarm on it (`StartTaskSwarm`, no restart; `workstreamAutoTeam`, on by default). When a sub-agent hits usage limits or needs another CLI's strengths, `HandoffAgent` waits for OS-level exit and hands off the exact same worktree, branch, and uncommitted edits to another installed CLI.
- **Context Rollover, Non-Blocking Decisions & Scheduling**: Tracks Orchestrator context occupancy for idle auto-compaction / stateless rollover; queues 1–4 structured `AskUser` decision cards without blocking parallel work; enforces global & per-CLI running-turn admission caps (defaults 4 / 2), usage-limit cool-downs, stall warnings, and file-overlap notices.

### 5. Auto Memory
Zero-approval-queue Markdown memory aligned with Orca's auto-memory design (see [docs/auto-memory.md](./docs/auto-memory.md)):
- **Shared Per-Repo & Cross-Project Notes**: Repositories bind by Git `commonDir` so every worktree shares `MEMORY.md` (first 200 lines auto-loaded), `memory/<topic>.md`, and `memory/journal/YYYY-MM.md`, alongside personal cross-project `USER_MEMORY.md`.
- **Immediate Save + One-Click Undo + Protected Lines**: Agents write directly via `MemoryRemember` / `MemoryForget` / `MemoryRead` (Swarm members are read-only) with a collapsed in-chat receipt; every write lands in `app-state.db` (`memory_history`) for one-click Undo. Undated lines and `Rule:` / `Prefers:` / `Decided:` directives are protected from model edits and tidy-ups.
- **Zero-Model Recall & Background Tool-Less Tidy-Up**: Subsequent user messages get lightweight zero-model recall and save nudges; a turn-end guard prevents accidental deletions or re-adding deleted facts; scheduled nightly/weekly tool-less Tidy-Up (Codex / Claude Code / Pi) and weekly salvage keep memory concise, complemented by `/memory` local slash commands.

### 5. Managed Git Delivery (ADR D7.1) & Unified Diff
- **Person-Scoped Managed Delivery (ADR D7.1)**: Writable sub-agents remain confined to their own isolated Git worktrees with no host-side verification or blind-review pipeline. Within the person's ceiling (`keep-changes` / `local-commit` / `push-branch` / `deliver-target`), role bounds, and durable WAL, five managed tools (`GitCommit`, `GitPush`, `GitMergePreview`, `GitMerge`, `GitCleanup`) enable own-branch commits/pushes and integration in a host-owned `aha/integration/<id>` worktree. While driver sandbox isolation remains unverified, sub-agent commits and pushes go through non-blocking person ASK approval or session trust. See [docs/adr-d7-1-managed-git-delivery.md](./docs/adr-d7-1-managed-git-delivery.md).
- **Unified Diff Renderer**: Right-panel `Changes`, in-session diff blocks, and member worktree diffs all share `UnifiedDiffView`, with one-click delivery of diff review context to conversations, the Orchestrator, or terminal panes.
- **Workspace Navigation**: Integrated file tree, Git changes, Worktrees, and Auto Memory panels, plus `Ctrl/Cmd+K` Quick Jump and `Ctrl+Shift+A` Activity Center.

#### Commit and sync in Changes

- Stage the files you want to commit. With a partial selection, Commit uses the index only. Drafts and Amend are kept separately per worktree and branch in the current window.
- AI generation uses the selected Codex or Claude Code CLI quota. It sends a redacted staged patch and up to five recent commit subjects, with a summary and truncation for large patches. Review staged content for sensitive data first. The result only fills the draft.
- Open the cloud menu to fetch, pull (fast-forward only), or push. Publish sets upstream after the initial push. Choose a remote if ambiguous. The branch menu only deletes local branches already contained in the current branch and unused by other worktrees.
- Send a failure summary to the selected conversation or Orchestrator for repair. Direct keeps its existing permissions. Only host operations participate in the workbench locks. Recheck state after external terminal or native agent commands.

#### Automatic worktree setup

Use the wrench in Worktrees to save a non-interactive command such as `npm ci` for this repository on this machine. Clear and save to disable. Manual, CLI, Workstream and Swarm creation wait for setup in the new directory before launch. Existing worktrees and handoffs skip it. Confirm the first run, a changed starting commit or a newly saved command. Only trust reviewed code. Commands run as your user via cmd on Windows or /bin/sh elsewhere.

Scripts receive `AHA_WORKTREE_PATH` and `AHA_WORKTREE_PORT` (a suggested free port, not reserved). Use an idempotent script that exits nonzero on failure. Each attempt times out after 10 minutes. Retry in place or cancel to stop launch and leave the tree and branch for inspection.

### 6. SQLite Persistence, Full-Text Search & Desktop Operations
- **SQLite Profile & Unbounded Paged History**: Uses built-in `node:sqlite` inside dedicated Workers for `<userData>/profiles/default/` (`app-state.db` + `runtime.db`), preserving full session and sub-agent outputs with paged loading, streaming stdout backpressure (8 MiB / 4 MiB), whole-Profile backup & atomic restore, startup diagnostics, and a forward-safe Schema upgrade contract (see [docs/sqlite-storage.md](./docs/sqlite-storage.md)).
- **Global Full-Text Search (FTS5)**: A disposable `search.db` Worker indexes chats, tasks, board events, memory, and shared docs with mixed CJK/English tokenization, live source visibility checks, and one-click index rebuild.
- **CLI Management Center & First-Run Onboarding**: Unified discovery of all 10 local CLIs plus Node.js and Git, account & update checks, per-CLI environment/surface controls, and a skippable first-run quick-start guide.
- **Crash Guards, Redacted Diagnostics & Guarded Auto-Updater**: Process crash guards, window/GPU recovery, rolling redacted logs with one-click diagnostics bundle export, and guarded application updates with defer-until-idle installation.

### 7. Persistent Multi-Pane Terminal Workbench
- **Terminal Daemon Reconnect**: An independent daemon (`node-pty` + `xterm-headless`) owns PTY lifecycles, restoring screen snapshots and scrollback across reloads/restarts with Windows Named Pipe ACL hardening.
- **Splits & Enhanced Links**: Horizontal/vertical terminal splits, main-stage side-by-side split (`Mod+\`), in-terminal search, and clickable file paths, line numbers, and URLs.
- **Live Status & Permission Alerts**: Combines OSC 7501 with Agent Hooks to display real-time `working` / `waiting` / `done` / `error` badges and desktop notifications when approval is needed.

### 8. Streaming Voice Input & Voice Lock
- **Streaming ASR**: Built-in iFlytek IAT streaming WebSocket client paired with browser-side Silero VAD.
- **Local Voice Lock**: On-device ONNX speaker embedding verification filters out background voices.
- **Optional Prompt Polishing**: Configure a dedicated polishing model to turn spoken input into structured prompts; sensitive credentials are stored strictly via OS `safeStorage` encryption.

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
| **Qoder CLI** | `qoder` / `qodercli` | Terminal (PTY) | — | — | — |
| **Kimi** | `kimi` | Terminal (PTY) | — | — | — |

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Renderer["Renderer UI (React 18 + Vite 6 + xterm.js)"]
        STAGE["LocalTerminalWorkspace<br/>Tabs / Splits / Quick Jump / Global Search"]
        SESSION["AgentSessionView<br/>Native Multi-CLI Sessions / Paged History"]
        SWARM_UI["Workstream / Swarm / Activity UI<br/>Tasks / Board / AskUser / Git Approvals"]
        PANEL["WorkspaceRightPanel<br/>UnifiedDiffView / Files / Worktrees / Memory"]
    end

    subgraph Main["Electron 45 Main Process"]
        IPC["Typed IPC & Ops<br/>Zod / CLI Management / Diagnostics / Updater"]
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
        MCP["agent-mcp-server.cjs (stdio MCP proxy)"]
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

## Documentation

| Document | Scope |
| :--- | :--- |
| [docs/architecture.md](./docs/architecture.md) | System layers, module boundaries, shared `agent-runtime`, Workstreams & Swarm 2.0, and desktop subsystems (Chinese) |
| [docs/sqlite-storage.md](./docs/sqlite-storage.md) | SQLite Profile paths, schemas, timeline paging/backpressure, delivery ledger, FTS5 search, backup/restore & upgrade contract (Chinese) |
| [docs/auto-memory.md](./docs/auto-memory.md) | Markdown Auto Memory, protected lines & Undo history, MCP tools, zero-model recall, tool-less Tidy-Up & salvage (Chinese) |
| [docs/adr-d7-1-managed-git-delivery.md](./docs/adr-d7-1-managed-git-delivery.md) | ADR D7.1: Person-scoped 5-tool managed Git delivery, ASK approvals, session trust, and driver isolation measurements |
| [docs/UI-STYLEGUIDE.md](./docs/UI-STYLEGUIDE.md) | Design tokens, theme derivation, elevation/materials, UI primitives, and motion rules (Chinese) |
| [AGENTS.md](./AGENTS.md) | Developer and coding-agent guide: commands, environment gotchas, runtime invariants, and code map |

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
| `npm run test:fast` | Build main process and run all fast unit/integration tests (excludes long E2E suites) |
| `npm run test:e2e` | Run the real-Git Workstream + nested Swarm and cross-layer permission E2E suites |
| `npm run test:e2e:ui` | Run real-Electron Playwright golden-path UI specs (requires `npm run build` first) |
| `npm test` | Build main process and run the full `node:test` suite (including real-Git E2E) |
| `npm run eval:workstream -- --agent claude\|codex` | Opt-in real-CLI Orchestrator evaluation (spends CLI quota; excluded from `npm test`) |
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
| `Mod+\` | Toggle main-stage side-by-side split |
| `Mod+[` / `Mod+]` | Navigate back / forward through visited tabs |
| `Ctrl+Shift+G` | Toggle right panel (Git Changes / Files / Worktrees / Memory) |
| `Ctrl+Shift+A` | Toggle Activity Center (approvals, questions, live activity) |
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
├── docs/                         # Architecture, SQLite storage contract, Auto Memory, ADR D7.1 & UI styleguide
├── electron/                     # Electron main process & background services
│   ├── agent/                    # Terminal agent status store, hook relay & loopback server
│   ├── agent-drivers/            # Headless CLI drivers (Claude / ACP / Pi / capabilities / redaction)
│   ├── agent-runtime/            # Stateless execution primitives shared by Workstreams & Swarm (control plane, scheduling, D7.1 Git)
│   ├── asr/                      # Streaming iFlytek ASR client & PCM16 audio pipeline
│   ├── diagnostics/              # Process crash guards, window recovery, rolling redacted logs & diagnostics export
│   ├── git/                      # Git wrappers, porcelain parsing, controlled commit/merge, worktree lifecycle & setup
│   ├── ipc/                      # Domain-scoped strict-Zod IPC handlers
│   ├── local-tools/              # Local CLI & runtime discovery, env config, account status & update checks
│   ├── orchestration/            # 18 kept shared kernel files (session manager, Codex App Server, permissions, placement)
│   ├── persistence/              # SQLite Profile Workers (sqlite/), whole-Profile backup/restore, startup recovery & atomic file publish
│   ├── project-brain/            # Auto Memory, history, recall, background tool-less Tidy-Up, journal & salvage
│   ├── shared/                   # Shared main-process utilities (tool-less CLI, loopback port, terminal protocol)
│   ├── shell-integration/        # Shell integration scripts
│   ├── swarm/                    # Swarm 2.0 protocol kernel (board, role matrix, coordinator wake adapter)
│   ├── terminal-daemon/          # Persistent terminal daemon & xterm-headless emulator
│   ├── updater/                  # Guarded application updates & defer-until-idle installation
│   └── workstream/               # Workstreams platform (tasks, shared space, runner, handoff, rollover)
├── src/                          # React 18 + TypeScript renderer (plain CSS)
│   ├── components/
│   │   ├── activity/             # Activity Center & approval aggregation views
│   │   ├── agent-session/        # Native session composer, permission picker, memory receipts & paged timeline views
│   │   ├── brain/                # Auto Memory panel, tidy-up controls & salvage cards
│   │   ├── diff/                 # UnifiedDiffView shared diff renderer
│   │   ├── launcher/             # New conversation & workspace launcher
│   │   ├── onboarding/           # First-run quick-start guide
│   │   ├── shell/                # Window controls & shell chrome
│   │   ├── sidebar/              # Project & session sidebar
│   │   ├── swarm/                # Swarm overview, board & member session views
│   │   ├── ui/                   # Plain-CSS UI primitives over unstyled Radix components
│   │   ├── workspace/            # Main stage & tab bar
│   │   └── workstream/           # Workstream board, graph & AskUser cards
│   ├── hooks/                    # ASR, Voice Lock, timeline paging, pane & preference hooks
│   └── lib/                      # Session/Swarm/Workstream/Memory/CLI clients, timeline, shortcuts & diff models
├── scripts/                      # Dev launcher, architecture check, test/UI E2E/eval runners, SQLite smokes & packaging
├── tests/                        # node:test unit/integration/real-Git E2E & Playwright UI E2E (tests/e2e-ui/)
├── .github/workflows/            # 3-OS CI, real-Git E2E, UI E2E & tag-triggered release workflows
└── electron-builder.json         # Cross-platform packaging config (Windows / macOS / Linux)
```

---

## Security & Isolation Design

- **Loopback-Only HTTP & Role-Scoped Tokens**: The unified control plane and Agent Hook loopback servers bind strictly to `127.0.0.1`. Each session or member receives an isolated in-memory 256-bit bearer token scoped to its plane; the stateless stdio MCP proxy forwards calls to the host, which enforces every role and permission boundary.
- **Worktree Confinement & D7.1 Managed Git Guards**: Writable sub-agents are confined to their own Git worktrees. Even under `full-auto` / `auto`, the host blocks writes outside the member's worktree (including the main checkout and sibling worktrees) and never grants native host-owned Git commands (`commit`, `reset`, `rebase`, `checkout`, `merge`, `push`, `stash`). Managed Git tools recompute ceilings on every call, persist WAL records before side effects, and require person ASK approval or session trust while driver isolation is unverified.
- **Single-Writer & OS-Level Exit Fence**: Terminal handoffs, agent stops/archives, and cross-CLI hot handoffs release writer ownership only after OS-level process exit confirmation—never on transport drop or timeout.
- **Person-Only Confirmations**: High-impact approvals such as Swarm blueprint confirmation (`approve_plan`), one-time permission grants (`grant`), and Git ASK approvals are accepted only from the human user, never from system or host-composed wakes.
- **Non-Intrusive Hooks, Encrypted Secrets & Forward-Safe Storage**: Hook relays activate only inside AhaStudio terminals (silent no-op in external terminals); sensitive credentials are stored strictly in `app_secrets` via OS `safeStorage`; Windows daemon named pipes enforce ACL restrictions; newer-schema SQLite Profiles open read-only with zero side effects, and retired legacy JSON stores are never touched.

---

## License

This project is licensed under the [Apache License 2.0](./LICENSE). Third-party code and icon assets adapted or bundled in this repository retain their respective licenses (MIT / ISC / CC0); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [src/assets/cli-icons/THIRD-PARTY-LICENSE.txt](./src/assets/cli-icons/THIRD-PARTY-LICENSE.txt).

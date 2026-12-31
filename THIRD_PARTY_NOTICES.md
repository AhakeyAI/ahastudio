# Third-Party Notices

This project (AhaStudio, package `ahastudio`) is licensed under the **Apache License, Version 2.0** (see [LICENSE](./LICENSE)).
Certain ported, adapted, or bundled components retain their original upstream copyright notices and permissive licenses as listed below.

---

## 1. Orca (`https://github.com/stablyai/orca`)

- Browser interaction design adapted from Orca `9632b2a32d1`, `src/renderer/src/components/browser-pane/`: `assemble-chrome/toolbar`, `new-tab/BrowserNewTabPage.tsx`, `annotate/palette/{BrowserAnnotateToolPalette,MarkupPaletteTools,palette-placement}`, `agent-cursor/{agent-cursor-glyph,agent-cursor-elements}` `components/native-chat/tools/runs/NativeChatBrowserPageButton.tsx` and `components/artifacts/ArtifactCollection.tsx`. Local adaptations live in `src/components/browser/`, `src/components/markup/MarkupEditor.tsx`, `src/components/widgets/WidgetCanvas.tsx` and `electron/browser/{picker-palette,agent-page}.ts` (Copyright (c) 2026 Lovecast Inc., MIT).

- `electron/browser/grab-guest.ts` and `src/lib/browser-selection.ts` adapt bounded text, accessibility, selectors, styles, overlay, React component hints and multi-selection from Orca `9632b2a32d1`, `src/main/browser/element-grab/grab-guest-{foundation,content,element-context,overlay,react}-script.ts` and `src/renderer/src/components/browser-pane/annotate/grab/browser-multi-selection.ts`. The native input gate, isolated-world lifecycle and feedback delivery are AhaStudio integrations.

- **License:** MIT License
- **Copyright:** Copyright (c) 2026 Lovecast Inc.
- **Full license text:** See [src/assets/cli-icons/THIRD-PARTY-LICENSE.txt](./src/assets/cli-icons/THIRD-PARTY-LICENSE.txt) and the MIT License section below.
- **Ported / adapted files in this repository:**
  - `src/lib/markup/markup-*.ts`, `useMarkupEditor.ts`, `useMarkupPointerHandlers.ts` (drawing model, hit testing, gestures, cached canvas rendering, screenshot composition and pointer editing adapted from Orca `9632b2a32d1`, `src/renderer/src/components/browser-pane/annotate/{drawing,capture}`; AhaStudio adds crop, scaled editing and local shortcuts).
  - `electron/shared/**` (terminal escape/protocol/replay/appearance/link helpers, `osc7-path-text.ts`, `powershell-command-encoding.ts`, `windows-retry-file-operations.ts`, `wsl-paths.ts`, `osc-title-extraction.ts`, `node-file-content-equality.ts`)
  - `src/lib/shared/**` (`cross-platform-path.ts`, `longest-non-overlapping-matches.ts`, `own-retained-string.ts`, `owned-utf16-suffix.ts`, `prose-url-boundary.ts`, `wsl-paths.ts`, `file-links/*`, `native-chat/*`, `terminal/links/*`, `terminal/output/*`)
  - `src/lib/session-turn-model.ts`, `src/lib/session-work-log-model.ts`, `src/lib/session-file-link-checker.ts` (live turn activity and status helpers, live reasoning disclosure, semantic tool-run summaries, and batched file-link existence adapted from `src/shared/native-chat/**`)
  - `src/hooks/useSharedNow.ts` (visibility-gated shared second clock adapted from `use-native-chat-elapsed-seconds.ts`)
  - `src/components/agent-session/session-disclosure-store.tsx`, `useSessionPacedText.ts`, `SessionPacedMarkdown.tsx`, `SessionTurnChrome.tsx`, `SessionTurnView.tsx`, `SessionMarkdown.tsx`, `SessionCode.tsx`, `SessionWorkLog.tsx`, `src/components/AgentSessionView.tsx`, `src/components/agent-session-view.css` (paced streaming text reveal, word-fade settling, inline workspace file path references, streaming bounded reasoning disclosure, semantic tool runs, file target pills, notice cards, and restrained assistant controls adapted from `src/renderer/src/components/native-chat/**` and `comment-markdown/**`)
  - `electron/persistence/atomic-file-publication.ts`, `durable-file-write.ts`, `permission-errors.ts`
  - `electron/terminal-daemon/emulation/*`, `electron/terminal-daemon/protocol/terminal-modes.ts`, `electron/terminal-daemon/protocol/terminal-snapshot.ts`, `electron/terminal-daemon/windows-conpty-warmup.ts`
  - `electron/shell-integration/bash-prompt-command-composition.ts`, `electron/shell-integration/powershell-bootstrap.ts`
  - `electron/ipc/launchable-file-type.ts`, `electron/ipc/linked-file-inspection.ts`
  - `electron/agent/agent-prompt-delivery.ts`, `electron/agent/program-status-osc.ts` (adapted portions)
  - `electron/git/git-exec.ts` (non-interactive Git environment adapted from Orca `9632b2a32d1` `src/main/git/command-runner/git-environment/git-no-prompt-env.ts`)
  - `electron/git/git-remotes.ts` and `src/lib/git-primary-action.ts` (remote synchronization, push target selection and UI action priorities adapted from Orca `9632b2a32d1` `src/main/git/remotes/remote.ts`, `src/shared/git/remotes/git-push-target-resolution.ts` and `src/shared/source-control/decisions/source-control-primary-action-decision.ts`)
  - Orchestration patterns adapted from Orca's orchestration subsystem
  - `scripts/workstream-eval.mjs`, `scripts/workstream-eval/**` (real-CLI Orchestrator benchmark: stand-in host that records the agent's calls, resumed multi-turn threads with scripted wakes, outcome grading checks, infrastructure-failure separation, held-out scenarios, the Wilson interval and the report layout, adapted from Orca `9632b2a32d1` `src/cli/bot-orchestration-eval/**` and `src/cli/bot-automation-eval/bot-automation-eval-host.ts`)
  - `src/lib/document-theme.ts` (root `data-appearance` application and system-theme binding adapted from `src/renderer/src/lib/document-theme.ts`)
  - `src/styles/tokens.css` (token layering, scrollbar recipes, and theme-transition lock adapted into plain CSS from `src/renderer/src/assets/main.css` and `docs/styleguide/**`)
  - `src/components/TerminalBrandIcons.tsx` (adapted SVG brand icon components: `OpenAIIcon`, `ClaudeIcon`, `OpenCodeIcon`, `PiIcon`, `GrokIcon`)
  - `src/components/launcher/AgentLaunchPicker.tsx` (one-row-per-agent launch list with search, keyboard navigation, terminal action and default star adapted from `src/renderer/src/components/agent/AgentLaunchPicker.tsx` and `launch-menu/*`), `src/components/launcher/WorkspaceLanding.tsx` (empty-workspace landing layout adapted from `onboarding/landing/Landing.tsx` and `landing-layout.tsx`), `src/components/launcher/QuickJumpPalette.tsx` (cmdk jump palette grouping and row anatomy adapted from `worktree-jump/WorktreeJumpPalette.tsx`), and `src/components/launcher/launcher.css` (their visuals, rewritten as plain CSS on AhaStudio tokens)
  - `src/assets/cli-icons/antigravity.png`, `src/assets/cli-icons/qoder.png`
  - `electron/agent-drivers/jsonl-rpc.ts` (JSON-lines framing and call correlation adapted from `src/main/jsonl-rpc/peer.ts`, `peer-reply.ts`, and `src/main/acp/transport/acp-json-rpc-peer.ts`)
  - `electron/agent-drivers/acp/acp-session-driver.ts`, `acp-dialects.ts`, `acp-form-elicitation.ts` (ACP session setup, permission answering, timeline translation, the Antigravity / Grok / OpenCode dialects and launch specs, and form elicitation adapted from `src/main/acp/**`, `src/main/antigravity/antigravity-acp-launch-spec.ts`)
  - `electron/agent-drivers/pi/pi-session-driver.ts` (`pi --mode rpc` protocol, message/tool mapping, extension dialogs, and launch arguments adapted from `src/main/pi/rpc/**`)
  - `electron/agent-drivers/claude/claude-protocol.ts`, `claude-session-driver.ts` (Claude Code stream-json control protocol, model/settings parsing, permission mode fallback ladder, `can_use_tool` / `AskUserQuestion` handling, streamed thinking/text block reconciliation, image block ordering, and parent-session env scrubbing adapted from `src/main/claude/**`, `src/shared/agent-session/options/model-catalog/claude-model-list-probe.ts`, and `src/shared/agent-launch/startup/parent-agent-session-env.ts`)
  - `electron/orchestration/agent-permissions.ts` (5-choice permission model, legacy-policy migration, per-agent settings resolution and clamping, terminal permission flag recipes, custom-argument lexing and permission lifting, Claude root bypass fallback, Codex permission projection, auto-review sandbox projection, and auto-review denial parsing adapted from `src/shared/agent-launch/permissions/**`, `src/shared/agent-launch/startup/tui-agent-startup-shell.ts`, `src/shared/source-control/ai/generation/commit-message-prompt.ts`, `src/main/codex/structured/launch/codex-structured-auto-sandbox.ts`, and `src/shared/agent-session/requests/approvals/codex-auto-review-denial.ts`), plus the live permission switching and auto-review denial approval in `electron/orchestration/codex-app-server-pilot.ts`, `electron/agent-drivers/claude/claude-session-driver.ts`, and `electron/agent-drivers/acp/acp-session-driver.ts` (adapted portions)
  - `src/lib/agent-permissions.ts` (renderer mirror of the permission kernel above, plus Chinese permission labels and copy), `src/components/AgentPermissionsSettingsSection.tsx` (all-agents permission control, per-agent permission row, custom-argument permission warning and lift, and the follow-all override notice adapted from `src/renderer/src/components/settings/agents/permissions/AllAgentsPermissionSetting.tsx`, `AgentRowPermissions.tsx`, and `agent-permission-override-notice.tsx`)
  - `electron/agent-drivers/driver-capabilities.ts` (`terminalResumeArgs`, adapted from `src/shared/agent-launch/startup/agent-resume-argv.ts`)
  - `electron/window-chrome.ts`, `src/components/shell/WindowControls.tsx`, `src/components/shell/window-controls.css` (frameless / integrated titlebar options per platform, macOS traffic-light inset, and renderer-drawn minimize / maximize / close controls adapted from `src/renderer/src/app-shell/chrome/desktop-window-chrome.ts` and `WindowControls.tsx`)
  - `src/components/ui/**` (`Dialog`, `Popover`, `DropdownMenu`, `ContextMenu`, `Tooltip`, `Button`, `Input`, `Badge`, `Card`, `Switch`, `Tabs`, `ShortcutChip`, `Toast`, `overlay-guard.ts`, `ui.css`: primitive behavior, IME-safe overlay Escape, no-drag floating surfaces, and visuals adapted into plain CSS from `src/renderer/src/components/ui/**`, `src/renderer/src/lib/text-input/ime/ime-overlay-escape.ts`, and `docs/styleguide/components.md`)
  - `src/components/ui/LoadingSpinner.tsx` (`LoadingSpinner`, `AgentWorkingSpinner`, `SpinnerFrame`: stepped rotation and reduced-motion hourglass adapted from `src/renderer/src/components/ui/LoadingSpinner.tsx` and `src/renderer/src/components/agent/status/AgentWorkingSpinner.tsx`), `src/components/ui/shared-animation-clock.ts` (phase-aligned spinners adapted from `src/renderer/src/components/ui/shared-animation-clock.ts`), `src/lib/offscreen-animation-pause.ts` (one shared IntersectionObserver that pauses offscreen spinners, adapted from `src/renderer/src/lib/window-activity/offscreen-animation-pause.ts`)
  - `src/components/workspace/RetainedStageHost.tsx`, `src/lib/keep-alive-pool.ts` (keep-alive pattern for recently shown panes: hidden with `display:none` + `inert` + `aria-hidden`, LRU eviction, adapted from Orca's retained pane host)
  - `electron/project-brain/memory-{fences,anchors,lines,line-kinds,quick-add,line-words,history,record,readd-guard,topics,secrets}.ts` (Markdown auto memory: fence-aware fact lines, put-back anchors, owner-protected line kinds with added Chinese rule words, quick add, key-word matching with Han pairs, external undoable history, the serialized guarded-write record, the 14-day re-add guard, topic/archive files, and secret-like redaction, ported from Orca `9632b2a32d1` `src/shared/bot-memory-*.ts`, `src/shared/bots/bot-memory-{history,archive}.ts`, `src/main/bots/bot-memory-{line-words,history,record,readd-guard}.ts`, `tidyUpFileText` in `bot-memory-tidy-up-draft.ts`, and `redactSecretLike` in `src/shared/crash-reporting/crash-report-redaction.ts`)
  - `electron/project-brain/memory-session-sync.ts`, `tidy-up.ts`, `tidy-up-draft.ts`, `tidy-up-ops.ts`, `tidy-up-apply.ts`, `tidy-up-runner.ts` (per-turn MEMORY.md / topic-file update notices, the tool-less tidy-up with draft and `L<n>#<hash>` ops formats, the model-free status move, guarded memory/-first apply, schedule and failure turn-off, ported from Orca `9632b2a32d1` `src/main/bots/bot-turn-memory-update.ts`, `src/shared/bots/bot-tidy-up.ts`, `src/main/bots/bot-memory-tidy-up*.ts`, `bot-memory-ops*.ts`, `bot-memory-status-migration.ts`)
  - `electron/project-brain/memory-journal.ts`, `memory-turn-end.ts` (the monthly `memory/journal/YYYY-MM.md` close lines with one-close dedupe and the catch-up watermark, and the conversation turn end that puts back lost facts, keeps out re-added lines and records `chat` / `kept` History rows, plus the bounded 2s wait in `electron/orchestration/agent-session-manager.ts` before the next turn reads memory, ported from Orca `9632b2a32d1` `src/main/bots/bot-memory-journal.ts`, `bot-memory-journal-runtime.ts`, `bot-turn-end-memory.ts`, `bot-turn-given.ts` `createBotTurnEndWait`)
  - `electron/project-brain/tidy-up-slots.ts`, `memory-salvage.ts`, `memory-salvage-store.ts`, `memory-owner-names.ts` (at most two tidy-ups at once across projects with 立即整理 first, and salvage of the person's decisions the status move took out of MEMORY.md: candidate patterns with added Chinese ones, the superseded note, exact-form answers, the per-project record and the host's owner names, ported from Orca `9632b2a32d1` `src/main/bots/bot-tidy-up-slots.ts`, `src/shared/concurrency/priority-semaphore.ts`, `src/main/bots/bot-memory-salvage.ts`, `bot-memory-salvage-store.ts`, `bot-owner-names.ts`)
  - `src/lib/memory-panel-model.ts`, `src/components/brain/{MemoryPanel,MemoryHistory,TidyUpSection,TidyUpReviewDialog}.tsx`, `src/components/brain/memory-panel.css`, `src/components/agent-session/{MemoryUpdatedRow,TidyUpLine}.tsx`, `memory-receipt.css` (the 2-tab memory panel, History rows and copy, memory receipt and tidy-up line, adapted into React 18 + plain CSS from Orca `9632b2a32d1` `src/renderer/src/components/settings/bots/BotMemory{Panel,List,History}.tsx`, `BotTidyUpSection.tsx`, `src/renderer/src/components/bots/BotTidyUp{Review,Line}.tsx`, `src/renderer/src/components/native-chat/NativeChatMemoryUpdatedRow.tsx`, `src/shared/bots/bot-memory-{history-copy,updated-note}.ts`)
  - `tests/fixtures/orca-acp/*.jsonl`, `tests/fixtures/orca-pi/*.jsonl`, `tests/fixtures/orca-claude/*.jsonl` (recorded protocol sessions copied unchanged from `src/main/acp/fixtures/`, `src/main/pi/rpc/__fixtures__/`, and `src/main/claude/__fixtures__/`)

## 2. Visual Studio Code (`https://github.com/microsoft/vscode`)

- **License:** MIT License
- **Copyright:** Copyright (c) Microsoft Corporation
- **Ported / adapted files:**
  - `src/lib/shared/terminal/links/terminal-links.ts` (local path and word link detection logic ported via Orca from `terminalLocalLinkDetector.ts` and `terminalWordLinkDetector.ts`)

## 3. Simple Icons (`https://simpleicons.org/`)

- **License:** CC0 1.0 Universal
- **Used in:**
  - `src/components/TerminalBrandIcons.tsx` (`QwenIcon` SVG path)

## 4. Bundled Voice Activity Detection (VAD) Assets (`public/vad/`)

- **ONNX Runtime Web** (`public/vad/ort-wasm-simd-threaded*.mjs`, `*.wasm`): MIT License, Copyright (c) Microsoft Corporation (`https://github.com/microsoft/onnxruntime`)
- **@ricky0123/vad-web** (`public/vad/vad.worklet.bundle.min.js`): ISC License (`https://github.com/ricky0123/vad`)
- **Silero VAD** (`public/vad/silero_vad_v5.onnx`): MIT License (`https://github.com/snakers4/silero-vad`)

## 5. T3 Code (`https://github.com/pingdotgg/t3code`)

- **License:** MIT License
- **Copyright:** Copyright (c) 2026 T3 Tools Inc.
- **Ported / adapted files in this repository:**
  - `src/lib/timeline-scroll-anchoring.ts` (`resolveDisclosureRevealScrollDelta`, ported from `apps/web/src/components/chat/timelineScrollAnchoring.ts`)
  - `src/components/agent-session-view.css`, `src/components/agent-session/*` (chat surface layout, work-log row and composer presentation adapted from `apps/web/src/components/chat/WorkLog.tsx`, `ComposerSurface.tsx` and `apps/web/src/index.css`)
  - `src/lib/image-compression.ts` (attached-image downscaling and re-encoding, adapted from `apps/web/src/lib/imageCompression.ts`)
  - `src/lib/composer-tokens.ts` (`isCurrencyAmount`, `isPathWord`, and `isSameTrigger`, adapted from `packages/shared/src/composerTrigger.ts` and `apps/web/src/components/chat/useComposerTriggerState.ts`)
  - `src/lib/search-ranking.ts` (ranked prefix/boundary/subsequence search, ported from `packages/shared/src/searchRanking.ts`)
  - `src/lib/composer-slash-commands.ts` (slash command search, skill source resolution, highlight tracking, and `/clear`/`/compact`/`/usage-limits`/`/goal`/`/feedback` command parsers, adapted from `apps/web/src/components/chat/composerSlashCommandSearch.ts`, `composerMenuHighlight.ts`, `apps/web/src/providerSkillSearch.ts`, `packages/client-runtime/src/providerSkills.ts`, `packages/client-runtime/src/state/composerDispatch.ts`, `packages/client-runtime/src/state/threadFeedback.ts`, `packages/contracts/src/orchestrationV2.ts`, `packages/shared/src/composerTrigger.ts`, and `packages/shared/src/usageLimits.ts`)
  - `src/components/agent-session/ComposerCommandMenu.tsx` (composer slash/skill/file menu and skill source badges, adapted from `apps/web/src/components/chat/ComposerCommandMenu.tsx`)
  - `src/components/agent-session/ComposerBanners.tsx` (fresh-session, usage-limits, goal, and feedback inline banners, adapted from `apps/web/src/components/chat/ComposerFreshSession.tsx`, `ComposerUsageLimits.tsx`, and `packages/client-runtime/src/state/threadFeedback.ts`)
  - `src/components/agent-session/SessionTurnView.tsx` (`FreshSessionDivider`, adapted from `FreshSessionRow` in `apps/web/src/components/chat/V2LifecycleRow.tsx`)
  - `electron/ipc/agent-sessions.ts` (attachment paths stated in the message text, adapted from `packages/provider-core/src/server/attachmentPrompt.ts`)
  - `src/lib/turn-changes.ts` (changed-file tree and compact diff counts, adapted from `apps/web/src/lib/turnDiffTree.ts` and `apps/web/src/components/chat/DiffStatLabel.tsx`)
  - `src/lib/markdown-incremental.ts` (incremental streaming remark parser prefix cache, ported and extended from `apps/web/src/markdown-incremental.ts`)
  - `src/lib/offscreen-animation-pause.ts` (document visibility pause integration adapted from `apps/web/src/lib/visibleAnimation.ts`)
  - `src/lib/document-activity.ts` (shared document visibility/focus activity and return hooks, ported and adapted from `apps/web/src/lib/documentActivity.ts`)
  - `src/lib/code-syntax-highlight-client.ts` (idle syntax-highlight worker termination to reclaim WASM memory, adapted from `apps/web/src/components/DiffWorkerPoolProvider.tsx`)
  - `src/lib/sidebar-{layout,status,list-model,visits,undo}.ts`, `src/components/sidebar/{sidebar.css,SidebarHeader.tsx,SidebarProjectScopeMenu.tsx,SidebarRow.tsx,SidebarProjectFolderHeader.tsx,SidebarArchivedShelf.tsx,SidebarFooterBar.tsx,SidebarFolderDrop.tsx,SidebarResizeHandle.tsx}`, and `src/components/workspace/WorkspaceSidebar.tsx` (sidebar composite header, project scope picker, unified status hierarchy and visual recession, card/folder row anatomy, in-place undo footer, OS folder drop filtering, viewport-clamped resize bounds, and keyboard/jump-hint navigation adapted into React 18 + plain CSS + Radix UI from `apps/web/src/components/Sidebar.tsx`, `AppSidebarLayout.tsx`, `threadSidebarWidth.ts`, `sidebar/*`, `ui/sidebar.tsx`, and `packages/client-runtime/src/state/thread{List,Status}.ts`)

## 6. Catppuccin (`https://github.com/catppuccin/catppuccin`)

- **License:** MIT License
- **Copyright:** Copyright (c) 2021 Catppuccin
- **Used in:**
  - `src/styles/tokens.css` (Latte / Mocha seed colors)
  - `src/lib/terminal-appearance.ts` (Latte / Mocha terminal ANSI palettes)
  - Shiki `catppuccin-latte` / `catppuccin-mocha` themes (bundled by the `shiki` package)

## 7. Geist (`https://github.com/vercel/geist-font`)

- **License:** SIL Open Font License 1.1
- **Copyright:** Copyright (c) 2023-2024 The Geist Project Authors (Vercel, in collaboration with basement.studio)
- **Full license text:** See [src/assets/fonts/OFL.txt](./src/assets/fonts/OFL.txt)
- **Bundled file:** `src/assets/fonts/Geist-Variable.woff2` (copied unchanged via Orca `src/renderer/src/assets/fonts/`)

## 8. Pi Roam html-widgets plugin (`https://github.com/earendil-works/pi`, `apps/roam/plugins/html-widgets/`)

- **License:** MIT License
- **Copyright:** Copyright (c) 2026 Earendil Inc.
- **Used in:**
  - `electron/widgets/` (sandboxed page and CSP, script bridge, state operations, versions, open windows, tool set and guide)
  - `src/lib/widget-bridge.ts` (frame message validation and state ordering)

## 9. AutoSaddler (`https://github.com/microsoft/AutoSaddler`)

- **License:** MIT License
- **Copyright:** Copyright (c) 2026
- **Ported / adapted files in this repository:**
  - `scripts/workstream-eval/optimizer/{records,component-map,policies,run-store,evaluations,sessions,components,orchestrator}.mjs` (the V3 optimization loop: content-addressed candidates, epoch-shuffled training batches, strict-improvement gate, development ranking, resumable event log, retried agent sessions and deferred reflection, ported to JavaScript from AutoSaddler `cdaab12` `src/autosaddler/v3/{core,harness,storage,foundation,components,orchestrator,methods}/**`)
  - `scripts/workstream-eval/optimizer/history.mjs`, `playbook-scenario.mjs` (the history bundle, training evidence and session prompts, adapted from `src/autosaddler/v3/prompting/history.py` and `plugins/clawmark/{prompt_pack,evidence}.py`)
  - `scripts/workstream-eval/optimizer/prompts/methodology/*.md` (copied unchanged from `src/autosaddler/v3/prompting/methodology/**`)
  - `tests/helpers/fake-optimizer.mjs` (adapted from `src/autosaddler/v3/plugins/fake.py` and `providers/fake.py`)
  - `tests/fixtures/autosaddler/*.json` (recorded event logs from `tests/v3/regression/golden/`, unchanged except for whitespace)

---

## License Texts

### MIT License (Orca / Microsoft / T3 Code / Pi / AutoSaddler)

Applies to the Orca, Visual Studio Code, ONNX Runtime Web, Silero VAD, T3 Code, Pi, and AutoSaddler components listed above (with the respective upstream Copyright notices).

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

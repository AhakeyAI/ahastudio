# 跨设备统一编排交接与审查

更新日期为 2026-11-27。第 7–9 轮以[跨设备协作方案](<C:/aha/ahastudio-main/docs/cross-device-collaboration-plan.md>)的已定决策和第 9、10 节为准。安装、部署及现场验收步骤见[双机验收指南](./cross-device-acceptance-guide.md)。

## 1. 交付范围

A、B 使用同一版本客户端。在每条任务中，A 指发起端，B 指执行端，角色可以互换。两端主动连同一 Hub，HTTPS 传递命令和事件补拉，WSS 通知更新。Hub 同步派发正文、必要上下文、状态、协作消息和脱敏后的只读终端输出。设备从 GitHub 获取仓库和成果，Hub 记录分支与提交。完整对话留在发起端。

| 范围 | 已实现能力 |
| --- | --- |
| 基线及 6b | 本机编排，跨设备发现、账号注册、授权、接单、停止、撤权、接管与交还、只读终端、结果拉取和本机评审与合入。此前的修复和包见指南的历史提交 `e9d89b9`。 |
| 第 7 轮 | MCP 按格式接受 `remote-agent:<deviceId>/<agentId>`。远端待确认提案立即返回并按内容去重，用户在协作板逐条批准。提案、拒绝、过期和失败持久化，自动调度继续跳过这些任务。 |
| 第 8 轮 | 新 Run 默认关闭跨设备编排。开关开启后，隐式 `auto` 使用本机及远端候选，复用任务类型打分。同分优先本机，同为远端时优先剩余名额更多的设备。显式目标保持原行为，评审和指定终端在本机执行。聊天确认前后重新选人，目标变化时重新确认。 |
| 第 9 轮 | A 一键创建私有 GitHub 仓库，建库、推送分别由用户确认，之后沿用 Hub 项目登记。B 一次配置后自动核对仓库、克隆和授权。A 可看到准备中、就绪或具体失败原因。 |

工作位置为 [App worktree](<C:/aha/ahastation-local-cli.aha-worktrees/cross-device>) 与 [Hub worktree](<C:/aha/ahastation-local-cli.aha-worktrees/hub-dispatch>)。交付记录、版本和 SHA-256 见[指南第 0 节](./cross-device-acceptance-guide.md#0-核对交付文件)。

## 2. 本地提交与实现位置

| 轮次 | Worktree | 提交 | 实现 |
| --- | --- | --- | --- |
| 7.1 | App | `b687bcd` | MCP 选人参数和动态名册，`electron/orchestration/aha-mcp-server.cjs:249` |
| 7.2 | App | `8959474` | 立即返回、去重和审批消息，`electron/orchestration/remote-dispatch.ts:417`、`electron/orchestration/dispatch-proposals.ts:241` |
| 7.3 | App | `5cb5841` | 任务持久化和本机调度排除，`electron/orchestration/orchestration-store.ts:1652`、`electron/orchestration/coordinator.ts:492` |
| 7.4 | App | `36d3e67` | 已部署 Hub 升级，指南 1.5；真实旧 Hub 验证，`tests/collaboration-outbox.test.mjs` |
| 8.1 | App | `604d5ec` | Run 开关、全局默认、IPC、HTTP 与 MCP 上下文，`electron/orchestration/orchestration-service.ts:7859`、`electron/ipc/orchestration.ts`、`src/components/OrchestrationBoardPanel.tsx` |
| 8.2 | App | `89af72b` | 本机与远端候选、打分和确认，`electron/orchestration/agent-roster.ts:66`、`electron/orchestration/agent-roster.ts:254` |
| 8.3 | App | `c61dd59` | 自动调度按设备名额选择，`electron/orchestration/coordinator.ts:492`；混合与反向派发，`tests/remote-dispatch-origin.test.mjs` |
| 8 打包 | App | `5758fd5`、`846c246` | `.3` 安装包，指南 S21–S23，沿用 `.2` Hub |
| 9.1 | Hub、App | Hub `9e8d81c`，App `a852402` | 准备状态契约与拒绝码，Hub `services/remote/device/collaboration_store.py:938` 及两份 `v2.schema.json` |
| 9.2 | App | `e6b1a65` | 默认关闭和 GitHub 登录校验，`electron/collaboration/configuration.ts:53` 与 `github-cli.ts` |
| 9.3 | App | `9ee7fc5` | 私有同账号仓库核验、克隆和现有绑定，`electron/collaboration/repository-preparation.ts:93` |
| 9.4 | App | `634b7c8`、`f2e4a16` | 持久状态、取消、撤权、恢复和网络超时退避，`electron/collaboration/repository-preparer.ts:32` 与 `electron/collaboration/repository-preparation.ts:17` |
| 9.5 | App | `1de3c2f` | 发起端名册的准备状态，`electron/orchestration/remote-dispatch.ts:98` |
| 9.6 | App | `bdeac9a` | 建库和推送确认，`electron/collaboration/repository-creation.ts:30`、`electron/orchestration/remote-dispatch.ts:337`、`src/components/RemoteDispatchForm.tsx:65` |
| 9 打包 | App、Hub | App `176b2de`，Hub `9e8d81c` | `.4` App 和 Hub 构建，指南第 0 节和 S24 |

提交对应的全部改动文件可用 `git show --stat <SHA>` 查看。

## 3. 验证与现场准备

| 范围 | 结果 |
| --- | --- |
| 第 7 轮 App | typecheck 通过，fast 388 通过、0 失败，远端专项 13 通过、0 失败。Codex CLI 0.172.0 和 Claude Code 2.1.332 都在本机 MCP 探针上用新版 schema 发送了远端句柄。 |
| 第 8 轮 App | typecheck 通过，fast 391 通过、0 失败，E2E 27 通过、0 失败，远端专项 15 通过、0 失败。 |
| 第 9 轮 Hub | `Ran 302 tests in 482.454s`，`OK (skipped=18)`。导出包已从自己的内容加载派发、终端流和 WSS 路由，并用隔离 SQLite 核对健康、就绪和构建标识。 |
| 第 9 轮 App | typecheck 通过。最终 fast **399 通过、0 失败**，E2E 在打包提交上复跑 **27 通过、0 失败**，远端专项 **24 通过、0 失败**。双 Electron 夹具验证了 B 准备、恢复、撤权、关闭和超时退避，以及只操作 A 的建库、派发、成果拉取和合入。 |

App 先在 PowerShell 进程内设置 `GIT_CONFIG_COUNT=1`、`GIT_CONFIG_KEY_0=core.autocrlf`、`GIT_CONFIG_VALUE_0=false`。执行 `npm.cmd run typecheck`、`npm.cmd run test:fast`、`npm.cmd run test:e2e`。远端专项先执行 `npm.cmd run build:electron`，再用 `node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2` 运行以下文件。

- `tests/remote-dispatch-origin.test.mjs`、`tests/collaboration-outbox.test.mjs`、`tests/remote-worker-recovery.test.mjs`、`tests/dispatch-terminal-view.test.mjs`
- `tests/orchestration-remote-dispatch.test.mjs`、`tests/collaboration-projects.test.mjs`、`tests/collaboration-repository-preparation.test.mjs`、`tests/collaboration-repository-creation.test.mjs`

Hub 在 `services/remote` 清除进程级 `GIT_CONFIG_*`，用交接指定的 Python 执行 `-B -m unittest discover -s tests -v`。仓库夹具使用真实本机 Hub、两个 Electron 进程和本机 Git 远端。GitHub CLI 调用由测试实现提供。

App 用 `npm.cmd run build` 构建，随后以 `electron-builder --win nsis --x64 --publish never` 生成安装包并用 `node scripts/stage-release-artifacts.mjs` 整理产物。首次下载中断，重试使用构建机上相同版本的 Electron 45.3.1。Hub 使用 `services/remote/scripts/package_hub.py` 生成 ZIP，再用 `scripts/verify-hub-source.py` 校验。核对 App 的包内版本，以及两份源码、App 构建目录内 ASAR 和 Hub ZIP 内契约的 SHA-256。

Hub ZIP 的校验报告记录 `productionRoutesImport=true`、`isolatedStartup=true`、`buildIdentityVerified=true` 和 `containerBuilt=false`。云托管容器构建及真实 MySQL 上的部署由现场验收人员执行。 [Hub 包验证报告](<C:/Users/79142/AppData/Local/Temp/aha-crossdevice4-hub-626f92e749ac48c18320a107cc935b66/evidence/deployment-verification.json>)

第 9 轮最终结果原文。 [App 本机日志目录](<C:/Users/79142/AppData/Local/Temp/aha-crossdevice4-tests-c7c729cafa9e4391bbce81cb33792956>) · [Hub 全量测试日志](<C:/Users/79142/AppData/Local/Temp/aha-hub-crossdevice4-tests-402d30b2a3d648b99a73943b9e95551d.log>)

```text
test:fast
ℹ tests 399
ℹ pass 399
ℹ fail 0
ℹ duration_ms 401314.5305

test:e2e
ℹ tests 27
ℹ pass 27
ℹ fail 0
ℹ duration_ms 384264.6583

远端专项
ℹ tests 24
ℹ pass 24
ℹ fail 0
ℹ duration_ms 258211.3951

Hub unittest
Ran 302 tests in 482.454s
OK (skipped=18)
```

现场先升级或部署配套的 `.4` Hub，A、B 安装同版 App。已运行 schema 2 的 Hub 保留数据库和 `HUB_SECRET`，核对 `/v2/version` 的源码提交。两台均用同一个 Hub 正式账号和同一个 GitHub 个人账号。在 B 开启接单及自动准备，核对托管目录和推送／发起端审批默认值。按指南验收 S21–S24，保留只读终端开关和断线各 10 次、撤权 10 次独立运行。

## 4. 实现口径与边界

- 新增仓库准备状态存放在现有 binding 实体内，无数据库结构迁移。派发需要 ready。旧 Hub `05c1010` 对 `dispatchInputPrompt` 返回 HTTP 400，B 从 outbox 移除该条并继续发送后续成果。
- 待批准提案在 App 进程内保持 30 分钟。重启后无有效批准的旧提案保留为已过期，原任务仍不回退到本机。审批编号和派发请求身份沿用持久化路径。
- 自动准备检查当前 Hub 会话和同一帐户的快照，确认 GitHub 个人账号与仓库所有者一致、仓库为私有且可推送。B 的同名目录仅在标记和 Git 身份匹配时复用。非 GitHub 的原 `origin` 会保留为另一条远端。取消推送后，已批准创建的空仓库保留。
- 现场双机验收由用户执行。本地夹具证据与现场证据分别记录。之前现场的 PTY 限流来源仍待定位，远端只读终端边界沿用第 5 轮。
- 夹具恢复用例先让首次登记的 Electron 正常退出，使 Chromium 写入设备凭据所用的本机密钥，再模拟进程崩溃。一键建库的夹具使用现成 Node Worker 运行时及终端清理逻辑。两处调整后定向用例通过。
- 早期旧 Hub 测试解除目录占用前清理失败，保留了临时目录 `C:/Users/79142/AppData/Local/Temp/aha-outbox-5irbwL`、`C:/Users/79142/AppData/Local/Temp/aha-outbox-Yyw6ok`。修正夹具退出顺序后，新的运行自行清理。上述目录和 `C:/Users/79142/AppData/Local/Temp/aha-mcp-schema-11656fe9547a4e5aafa36edbcd37d95c` 的清理命令被执行环境拦截。

## 5. 给其他 AI 的审查提示词

```text
请审查第 7–9 轮实现，只读检查。方案以 C:/aha/ahastudio-main/docs/cross-device-collaboration-plan.md 的已定决策和第 9、10 节为准。App worktree 为 C:/aha/ahastation-local-cli.aha-worktrees/cross-device，Hub worktree 为 C:/aha/ahastation-local-cli.aha-worktrees/hub-dispatch。第 7 轮起点为 App e9d89b9、Hub 6d1e6f4。先读本交接和验收指南，避免连接真实 Hub 或 GitHub。

1. 追踪 MCP 名册和 delegate_task，核对句柄、远端确认、去重和持久化。重点检查拒绝、超时、重启和丢回执时会不会重复运行或被本机接走。
2. 核对 Run 开关、候选排序和自动调度。给出本机并发、设备并发、显式目标、本机评审与 A/B 互换的代码依据。
3. 追踪 A 建私有库、推送、登记，以及 B 验证、克隆和绑定。核对两次确认、同 GitHub 账号的私有仓库范围、同 Hub 账号、已有目录、停用或撤权竞态和恢复。
4. 核对两份 v2 schema、Hub readiness、派发拒绝码、打包内容及测试证据。指出仍需现场验收的项目。

按严重程度列有证据的问题。每条给出具体文件与行号、触发条件、影响、最小修复及验证方式。将推断和已复核的事实分开。
```

## 6. 按提交核对改动文件

| Worktree 与提交 | 改动文件 |
| --- | --- |
| App b687bcd | electron/orchestration/aha-mcp-server.cjs、tests/fixtures/collaboration-electron.cjs、tests/orchestration-mcp-and-gate.test.mjs、tests/remote-dispatch-origin.test.mjs |
| App 8959474 | electron/orchestration/aha-mcp-server.cjs、electron/orchestration/dispatch-proposals.ts、electron/orchestration/orchestration-http-router.ts、electron/orchestration/orchestration-service.ts、electron/orchestration/remote-dispatch.ts、src/components/RemoteDispatchForm.tsx、src/types.ts、tests/dispatch-terminal-view.test.mjs、tests/fixtures/collaboration-electron.cjs、tests/remote-dispatch-origin.test.mjs、tests/remote-worker-recovery.test.mjs |
| App 5cb5841 | electron/orchestration/coordinator.ts、electron/orchestration/dispatch-location-migration.ts、electron/orchestration/orchestration-service.ts、electron/orchestration/orchestration-store.ts、electron/orchestration/orchestration-types.ts、electron/orchestration/remote-dispatch.ts、src/components/OrchestrationBoardPanel.tsx、src/types.ts、tests/orchestration-remote-dispatch.test.mjs、tests/remote-dispatch-origin.test.mjs |
| App 36d3e67 | docs/cross-device-acceptance-guide.md、tests/collaboration-outbox.test.mjs、tests/fixtures/collaboration-harness.mjs |
| App 604d5ec | electron/ipc/orchestration.ts、electron/ipc/settings.ts、electron/main.ts、electron/orchestration/aha-mcp-server.cjs、electron/orchestration/orchestration-http-router.ts、electron/orchestration/orchestration-service.ts、electron/orchestration/orchestration-store.ts、electron/orchestration/orchestration-types.ts、electron/preload.cjs、electron/store.ts、src/components/CollaborationSettingsPanel.tsx、src/components/OrchestrationBoardPanel.tsx、src/types.ts、tests/agent-roster-and-mcp-installer.test.mjs、tests/orchestration-remote-dispatch.test.mjs |
| App 89af72b | electron/ipc/orchestration.ts、electron/orchestration/agent-roster.ts、electron/orchestration/aha-mcp-server.cjs、electron/orchestration/dispatch-proposals.ts、electron/orchestration/orchestration-http-router.ts、electron/orchestration/orchestration-service.ts、electron/orchestration/orchestration-types.ts、electron/orchestration/remote-dispatch.ts、src/components/OrchestrationBoardPanel.tsx、src/types.ts、tests/agent-roster-and-mcp-installer.test.mjs |
| App c61dd59 | electron/orchestration/coordinator-runtime.ts、electron/orchestration/coordinator.ts、electron/orchestration/orchestration-service.ts、tests/fixtures/collaboration-electron.cjs、tests/remote-dispatch-origin.test.mjs、tests/settings-contracts.test.mjs |
| App 5758fd5 | package-lock.json、package.json |
| App 846c246 | docs/cross-device-acceptance-guide.md |
| App a852402 | electron/collaboration/v2.schema.json |
| App e6b1a65 | electron/collaboration/configuration.ts、electron/collaboration/github-cli.ts、electron/collaboration/service.ts、electron/collaboration/state.ts、electron/ipc/collaboration.ts、electron/preload.cjs、src/components/CollaborationSettingsPanel.tsx、src/types.ts、tests/collaboration-projects.test.mjs、tests/fixtures/collaboration-electron.cjs |
| App 9ee7fc5 | electron/collaboration/configuration.ts、electron/collaboration/repository-preparation.ts、electron/collaboration/repository-preparer.ts、electron/collaboration/service.ts、electron/collaboration/state.ts、electron/git/git-exec.ts、electron/orchestration/remote-result-git.ts、tests/collaboration-repository-preparation.test.mjs、tests/fixtures/collaboration-electron.cjs、tests/fixtures/collaboration-git.mjs |
| App 634b7c8 | electron/collaboration/configuration.ts、electron/collaboration/github-cli.ts、electron/collaboration/repository-preparation.ts、electron/collaboration/repository-preparer.ts、electron/collaboration/service.ts、electron/collaboration/state.ts、electron/git/git-exec.ts、src/components/CollaborationSettingsPanel.tsx、src/types.ts、tests/collaboration-repository-preparation.test.mjs、tests/fixtures/collaboration-electron.cjs |
| App 1de3c2f | electron/orchestration/remote-dispatch.ts、tests/collaboration-repository-preparation.test.mjs |
| App bdeac9a | electron/collaboration/repository-creation.ts、electron/ipc/orchestration.ts、electron/main.ts、electron/orchestration/orchestration-service.ts、electron/orchestration/remote-dispatch.ts、electron/preload.cjs、src/components/RemoteDispatchForm.tsx、src/types.ts、tests/collaboration-repository-creation.test.mjs、tests/dispatch-terminal-view.test.mjs、tests/fixtures/collaboration-electron.cjs、tests/fixtures/collaboration-harness.mjs、tests/fixtures/collaboration-worker-cli.cjs |
| App f2e4a16 | electron/collaboration/repository-preparation.ts、electron/collaboration/repository-preparer.ts、tests/collaboration-repository-preparation.test.mjs、tests/fixtures/collaboration-electron.cjs |
| Hub 9e8d81c | contracts/collaboration/v2.schema.json、services/remote/device/collaboration_store.py、services/remote/tests/test_station_collaboration.py |
| App 176b2de | package.json、package-lock.json |

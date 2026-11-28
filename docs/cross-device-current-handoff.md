# 跨设备协作交接｜crossdevice.8 实机状态与下一版修复

更新时间为 2026-11-29（上海时间）。本文件记录当前 worktree、实机故障和已确认的下一版范围。早期各轮的设计和测试记录见[跨设备协作方案](<C:/aha/ahastudio-main/docs/cross-device-collaboration-plan.md>)、[第 7–9 轮交接](./cross-device-orchestration-handoff.md)和[双机验收指南](./cross-device-acceptance-guide.md)。

## 1. 交付目标

A、B 是单条任务的发起端和执行端，同一个 Windows x64 客户端支持两种角色。最终由两台设备安装**同一个新版完整安装包**，使用同一个 Hub 账号和有仓库访问权限的 GitHub 身份。B 完成一次设备级配置后，日常派发全程在 A 操作。

1. A 打开有初始提交的本地 Git 仓库，在当前 Agent 终端创建协作 Run。可从客户端创建私有 GitHub 仓库、推送当前分支并登记 Hub 项目。已有共享仓库可直接使用。
2. B 在线接单，按一次性设置核对仓库所有者、私有状态、权限和 Git 身份，自动克隆并准备工作树。A 的名册显示 B 是否就绪。
3. A 在同一 Codex 对话安排任务，本机和远端 Agent 可在统一名册中选择。远端目标使用 `remote-agent:<deviceId>/<agentId>`，生成提案后由 A 用户批准。
4. B 自动启动 Worker、接受任务、在隔离工作树执行，通过 `report_done` 报告。A 可查看状态、脱敏只读终端、报告和成果 diff，然后按现有规则在本机评审及合入。
5. Hub 经 HTTPS/WSS 同步任务、状态、审批和必要消息。GitHub 承载仓库及成果分支。派发、接管、交还、停止和发布都按当前尝试的身份和授权核对。

本轮两项改动是 **B 端 Codex 无人值守启动**和**原 Worker 继续后代次恢复**。从空文件夹自动初始化 Git、创建首次提交并一键完成全部建仓确认，是此前明确暂放的产品需求，当前验收仍以已有初始提交的本地仓库为起点。

## 2. 工作区和构建产物

| 项目 | 当前状态 |
| --- | --- |
| App | `C:/aha/ahastation-local-cli.aha-worktrees/cross-device`，分支 `feat/cross-device-collaboration`，上游基线 `2c1d29c`。当前 HEAD 为 `0ee78cdb13be51e4fd94a4881af47d5ea4ec261e`。 |
| Hub | `C:/aha/ahastation-local-cli.aha-worktrees/hub-dispatch`，分支 `feat/hub-dispatch-create`，当前 HEAD 为 `a0991a3`，工作区干净。 |
| 旧工作区 | `C:/Users/79142/.codex/worktrees/collaboration-baseline-upload/station-ctrl`，只读，用于查历史和使用已有 Python 夹具环境。 |
| App 与 Hub 契约 | App `electron/collaboration/v2.schema.json` 和 Hub `contracts/collaboration/v2.schema.json` 的 SHA-256 均为 `CA611086D87785147DD2684BBAD60CF2C2776D172F3895707792279CC0C3A758`。 |
| 最新 App 包 | [AhaStation Local CLI 0.1.0-crossdevice.8 Windows x64 安装包](<../release/crossdevice.8/windows/AhaStation Local CLI Setup 0.1.0-crossdevice.8.exe>)。192,907,214 字节，SHA-256 `F0E7AF942032899B288D371FB3600B0923CF18B8FC8525F9FFF5972E880F08FE`，未签名。 |
| 最近的 Hub 包 | [crossdevice.5 Hub 源码包](../release/crossdevice.5/hub/ahastation-hub-source.zip)。SHA-256 `5CFB6CEF26F436A3482408E55503AE1C232934122BD434EBCB64FFAABB1E0D43`。两项待修复目前都指向 App。 |
| 实机组合 | 本次故障发生在 **A .8、B .5**。这是之前为减少测试变量采用的临时组合。**下一版交付和验收要求 A、B 安装同一个新版完整包**，候选版本暂定 `.9`。 |

重要基线是 **App HEAD 加上现有未提交改动**。打 `.7`、`.8` 时，通过 electron-builder 覆盖包内版本。仓库的 `package.json` 仍写 `0.1.0-crossdevice.4`。仅 checkout HEAD 或按 `package.json` 推断包内容都会遗漏已经交付的修复。

当前已有的九个 App 修改文件须一并保留：

- 发布记录与错误展示：`electron/collaboration/repository-creation.ts`、`electron/orchestration/remote-dispatch.ts`、`src/components/RemoteDispatchForm.tsx`、`src/components/orchestration-board-panel.css`、`src/types.ts`、`tests/collaboration-repository-creation.test.mjs`。
- 创建 Run 与当前终端归属：`src/components/OrchestrationBoardPanel.tsx`、`src/lib/orchestration-board-model.ts`、`tests/orchestration-board-ui.test.mjs`。

## 3. 修改历史

| 阶段 | 已完成内容与 Git 锚点 |
| --- | --- |
| 第 1–4 轮 | App 从 `27211f3` 起实现派发状态、账号设备连接、持久化回放和 outbox、审批派发及 B 幂等接单。成果与评审见 `3e52ff3`，停止与撤权见 `29b34f3`，远端工具审批见 `0ebade5`，接管与交还见 `8f0c0ae`。Hub 相应锚点为 `e19f5c4`。 |
| 第 5–6a 轮 | 只读终端的脱敏、增量及查看界面分别见 App `286f0e6`、`4035212`，Hub 转发见 `05c1010`。App `56af7ca` 调整恢复验收等待。首版打包与首次部署指南见 `d32383e`、`42a4f81`、`38908ce`。 |
| `.2` | 对应双机冒烟修补。App 加入 Hub 注册与双机校验、MCP 远端名册、Codex PTY Worker 合同工具审批、等待输入状态、成果拉取重试和合入署名检查。关键提交为 `de45a6d`、`cda4147`、`8216069`、`698fa70`、`57f8dc5`、`9075a45`、`35f5ff8`。交付记录见 `e9d89b9`。 |
| `.3` | 运行内统一编排。MCP 远端句柄、待确认提案、Run 开关、统一候选排序和按名额调度分别见 `b687bcd`、`8959474`、`604d5ec`、`89af72b`、`c61dd59`。交付记录见 `846c246`。 |
| `.4` | AhaStation 内发布已初始化的本地仓库。B 可按一次性设置自动验证、克隆和绑定，A 可看到准备失败原因。App 关键提交为 `a852402`、`e6b1a65`、`9ee7fc5`、`634b7c8`、`1de3c2f`、`bdeac9a`、`f2e4a16`。Hub 仓库准备状态见 `9e8d81c`，交付记录见 App `357af5f`。 |
| `.5` | App `03e2a5a` 修复设置窗口授权，`eafac6b` 修复 Hub 会话恢复重试，`5b0704b` 补 Worker 投递不确定时的恢复，`d0b7c77` 修 Codex 远端提示词提交确认。Hub `a0991a3` 允许满足条件的待核对任务提交成果。 |
| `.6` | App `0ee78cd` 修复启动时设置迁移导致的 Hub 配置丢失。 |
| `.7` | 现有未提交改动记录「仓库已创建、首次推送未完成」及「分支已推送、Hub 登记未完成」，保留脱敏错误。实机捕获 GitHub `GH007`，原因是首次提交会公开账号的私人邮箱。现场已改用 GitHub 的 `noreply` 提交邮箱。 |
| `.8` | 在 `.7` 上加入「创建协作 Run」按钮，绑定当前 Agent 终端，切换项目时区分正在查看的 Run 和当前终端所属 Run。仓库与任务可以继续走原有建仓、派发入口。该包的 156 个 Electron 后端文件与 `.7` 逐字节一致。 |

## 4. 已验证的实机证据

### 4.1 已走通的路径

测试仓库 `aha-crossdevice-07-smoke` 已成功发布，A 的 `main` 和本地远端跟踪引用 `origin/main` 均指向首次提交 `8e767e1`，Hub 上 A、B 的项目状态均为 `ready`。当前 Run 下已产生提案并在 A 批准。B 已自动克隆、创建工作树并修改 `README.md`，`git diff --check` 通过。实机最后一步 A 拉取成果尚未通过。

两台的 Git 提交署名、GitHub 登录和代理是独立的设备级配置。测试中 GitHub HTTPS 代理端口为 `7897`，Git 用 URL 级配置，`gh` 使用其进程的 `HTTPS_PROXY`。提交署名使用 GitHub 账号提供的 `noreply` 邮箱。旧提交会保留创建时的署名。

### 4.2 回传阻塞的定位

同一任务的锚点为 A Run `run_510e107ae2b7`、A 任务 `task_111410c6f372`、A 代理记录 `ctx_d2767ae484be`、B Worker `ctx_cd7a5f53a252`。B 第一次修改完成后停在输入提示，协作板报告 `stopped (needs-input) without calling task-done/worker-done`。后来用户在 B 的同一个对话要求补报，`aha.report_done` 返回 `Completion report recorded as #2`，B 已本地完成。

| 观测位置 | 实际结果 |
| --- | --- |
| B 接单记录 | `phase = reconcile`，`failure.code = UNKNOWN_ACCEPTANCE`，详细原因「无法复核原 Worker 的执行身份」，`processGeneration = 1`。 |
| B 编排记录 | 同一个 Worker `status = completed`，`processGeneration = 2`，`startObservation = observed`，`promptSentAt` 为空。 |
| A 与 Hub 缓存 | A 显示「待核对」，Hub 状态 `reconcile`，报告数与快照数均为 0。Hub 输出还保留首次投递的「无法确认 Worker 的提示词已送达」。 |
| 控制与成果 | B 和 Hub 的 `controlEpoch` 均为 `4`，`takenOver = false`。快照尚未生成，未进入 Git 推送或 A 拉取。 |

同一个 Worker 恢复工作时，`worker-turn-stops.ts` 会更新执行代次。当前 `remote-worker.ts` 只在已确认阶段为绑定窗格补记新代次。启动仍待核对时，接单代次与 Worker 代次不一致会进入 `reconcile`；已有正式完成报告也没有后续恢复入口。控制代次独立存在，交还已同步。比较过 `.5`、`.8` 安装包，Worker 回传实现、编排核心和 v2 协议一致。仓库已准备成功，版本差异、未建库和未交还均可排除为这次回传阻塞的直接原因。

`Trust folder` 可能影响首次自动投递确认，其影响还需要复现。此次直接可证的是代次不匹配后完成报告无法发布。

## 5. 待实现的两项修复

### 5.1 远端 Codex 工作树无人值守启动

- 在 `electron/main.ts` 的 `spawnWorkerPty` 和 `electron/local-cli.ts` 的启动参数附近接入。以现有远端 `launchKey` 区分派发 Worker，把策略限定为 **Codex + 本次远端工作树的绝对路径**。
- 策略为显式 `projects.<path>.trust_level = "untrusted"`、`workspace-write`、保留既有 AhaStation MCP 及 Worker 工具审批设置。根据 Windows 参数传递规则处理反斜杠、空格和引号，沿用既有启动链路。优先采用启动级覆盖，避免写入 Codex 用户全局配置。
- 已在 A 上以 Windows Codex CLI `0.172.0`、临时 Git 仓库和隔离配置验证：显式 `untrusted`、`workspace-write` 可以进入交互输入界面。该探针未执行真实模型任务，不能替代 B 的端到端验证。
- `untrusted` 跳过仓库自带的 Codex 配置、hooks 和 MCP。Worker 在工作区沙箱允许范围内仍可修改文件、运行构建和测试。此次按默认策略实现，涉及启用仓库自带 hooks 或 MCP 的信任策略另行决定。 [Codex 项目信任配置](https://learn.chatgpt.com/docs/config-file/config-reference)

### 5.2 续接原 Worker 的执行代次并回传

- 在 `electron/orchestration/remote-worker.ts` 的 `process`、`sameWorker` 和成果发布路径附近处理。覆盖实时从 `possible` 到继续工作，以及升级后重读已经持久化为 `reconcile` 的旧记录。
- 回传前验证原账户与执行设备、Hub `taskId/attemptId`、本机 `localDispatchId/remoteWorkerKey`、原终端和工作树身份、当前仓库授权与 `bindingRevision`。使用本地被正式接受的 `worker_done` 记录与完成状态作为证据，核对其中的 `taskId`、`dispatchId` 和 `outcome`。相关事件的构造在 `electron/orchestration/orchestration-service.ts`。只是终端出现「已完成」文字或只有工作树差异时，保持原状态。
- 所有证据匹配后，持久化单调前进的执行代次，恢复确认状态。等 Hub 确认状态迁移，再复用现有报告转发、快照和 Git 发布逻辑。现有待送达的补充和返工按原顺序处理。重复事件和重启复用原 Worker、报告、快照与幂等身份。
- 保留更换 Worker、旧尝试、撤权、授权代次变化、停止或释放时的拒绝规则。对本次现场，升级后应直接使用 B 保存的状态和原工作树恢复，避免第二次启动或重复修改文件，也避免手工改 JSON。

## 6. 续作验证和交付

| 验证 | 通过标准 |
| --- | --- |
| 自动启动 | 用一个全新工作树，从 A 批准派发，B 自动进入 Codex、在沙箱内做 README 修改和检查并完成正式回报。全程在 A 操作。验证项目侧 Codex 配置不会被加载，AhaStation 的 `report_done` 仍可用。 |
| 实机形态回归 | 模拟首次自动投递未确认、接单代次 `1`、原 Worker 代次 `2`、`promptSentAt` 为空，但 B 已正式完成。用既有双 Electron、真实本机 Hub 和本机 Git 夹具验证 Hub 最终收到一条报告和一个成果，A 拉到同一个 Worker 的修改。已有恢复用例覆盖了不同形态，其初次 `promptSentAt` 有值，不能替代本项。 |
| 既有记录和安全边界 | 保留已经持久化的 `reconcile` 记录，验证重启后恢复。重复通知、断线重连仍只出现一份成果。替换 Worker、错误工作树、授权变化、停止或释放继续拒绝发布。 |
| 正式包实机验收 | 从当前 `.8` 基线构建一个新版 Windows x64 NSIS 完整包。核对包内版本、启动策略、恢复代码和 SHA-256，**A、B 使用同一个包**。先验收现场原任务恢复，再用另一个全新工作树跑一单无人值守派发。现有契约下预计沿用 Hub。 |

已有结果须如实沿用：

- `.7` 的 `typecheck` 与 `test:fast` 通过，快速测试 **409 通过、0 失败**。 [本机日志](<C:/Users/79142/AppData/Local/Temp/aha-crossdevice-publication-fast.log>)
- `.8` 的 `typecheck`、Windows 构建、包内容检查和 Electron 界面点击验证通过。点击测试验证空协作板创建 Run 后出现建仓入口，以及切换项目时使用当前终端。全量快速测试 **408 通过、1 失败**。失败项为 `A confirms repository creation and push separately, then dispatches and integrates with no action on B`，在等待 A 得到远端成果时超时，单独复跑仍有相同超时。该测试的超时尚未证实与现场代次分歧同根。 [本机日志](<C:/Users/79142/AppData/Local/Temp/aha-crossdevice.8-fast.log>)

接手后先读仓库 `AGENTS.md`，保留现有改动。App 测试设置进程级 `core.autocrlf=false`，先跑类型检查和远端恢复、仓库发布专项，再跑全量快速测试。专项依赖 `dist-electron`，先用 `npm.cmd run build:electron`。两项改动按真实本机 Hub 夹具验证，沿用 `tests/remote-worker-recovery.test.mjs`、`tests/collaboration-repository-creation.test.mjs` 和 `tests/fixtures/collaboration-harness.mjs`。涉及评审、集成或 worktree 逻辑时，按 `AGENTS.md` 运行 `test:e2e`。

App 构建沿用 `npm.cmd run build`、`electron-builder --win nsis --x64 --publish never` 和 `scripts/stage-release-artifacts.mjs`。先核对未提交内容和两份契约。真实 Hub、真实 GitHub 仓库及两台实机的操作由用户负责。本地续作以夹具为验证环境。提交与发布按用户后续授权处理。

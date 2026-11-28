# AhaStation 跨设备协作与远端 Worker 无人值守使用指南

本指南介绍如何从零开始配置两台设备（**A 端：控制/协调设备**，**B 端：远端执行设备**），完成本地与 GitHub 仓库绑定、开启协作 Run、派发远端 Codex Worker 无人值守执行，并将远端产出的代码一键集成回 A 端本地仓库。

---

## 一、前置条件

开始前请确认两台设备满足以下条件：

1. **AhaStation 版本一致**：A 端与 B 端均安装最新跨设备版本（建议 `0.1.0-crossdevice.12` 及以上）。
2. **Git 与 GitHub 权限就绪**：
   - A 端和 B 端都已安装 `git`，且都具备对同一 GitHub 仓库的读写权限（建议提前完成 `gh auth login` 或配置好 Git Credential Manager）。
3. **远端 CLI 已就绪**：
   - B 端已安装目标编程 Agent CLI（例如 `codex`），且在本机至少登录运行过一次，确保无首次登录引导。
4. **连接同一 Hub**：
   - A 端和 B 端在 AhaStation 跨设备设置中已登录并连接到同一个 Hub 账号，状态均显示在线。

---

## 二、一次性配置 B 端（配置完成后无需再操作 B 设备）

在 **B 端** 的 AhaStation 中打开跨设备协作设置：

1. 开启 **「接收远端任务」**（Accepting Tasks）。
2. 设置 **「最大并发数」**（建议设为 `2` 或 `3`，避免单条历史任务未释放时立刻占满名额）。
3. 确认可用 Agent 列表中 `codex`（或其他要使用的 CLI）状态为 **可用**。
4. 保持 B 端 AhaStation 处于运行状态即可；后续派活时无需再操作 B 端键鼠。

> **无人值守说明**：B 端启动远端 Codex Worker 时，AhaStation 会自动传入面向该工作树的信任配置与无人值守参数（`--sandbox workspace-write --ask-for-approval never`），跳过 `Folder access` 信任弹窗与交互式审批弹窗，并在粘贴提示词后自动提交执行。

---

## 三、在 A 端新建本地 Git 仓库并推送到 GitHub

跨设备协作通过 GitHub 远程仓库同步代码与成果快照，因此项目必须是已关联 GitHub 远端的 Git 仓库。

### 1. 新建本地 Git 仓库（PowerShell）

在 **A 端** 打开 PowerShell 执行（将仓库名替换为你自己的名称）：

```powershell
$repo = "$env:USERPROFILE\Desktop\my-crossdevice-demo"
New-Item -ItemType Directory -Force -Path $repo | Out-Null
Set-Location $repo
git init -b main
Set-Content -Path README.md -Value "# my-crossdevice-demo" -Encoding UTF8
git add README.md
git commit -m "chore: initial commit"
```

### 2. 创建 GitHub 远程仓库并推送

- **方式 A（已安装 `gh` CLI，推荐）**：

```powershell
gh repo create my-crossdevice-demo --private --source=. --remote=origin --push
```

- **方式 B（手动在 GitHub 网页建空仓库）**：

```powershell
git remote add origin https://github.com/<你的用户名>/my-crossdevice-demo.git
git push -u origin main
```

### 3. 在 A 端打开仓库

在 **A 端** AhaStation 左侧项目栏点击 **「+ 添加目录」**，选择刚刚创建的 `my-crossdevice-demo` 目录。

---

## 四、在 A / B 两端绑定项目并授权推送

1. 在 **A 端** 将 `my-crossdevice-demo` 添加/关联到跨设备协作项目。
2. 在 **B 端** 收到或看到该项目后，完成克隆与本地目录绑定，并**开启允许推送成果分支（远程推送授权）**。
3. 确认该项目在两端的状态均显示为 **就绪（ready）**。

> 每个新仓库只需在 B 端完成一次克隆与授权；之后该仓库内的所有远端任务都会自动在 B 端创建隔离的 `.aha-worktrees\remote-<id>` 工作树执行。

---

## 五、在 A 端创建协作 Run 并开启跨设备编排

1. 在 **A 端** 左侧选中 `my-crossdevice-demo`，点击项目旁的 **`+`** 打开一个新的终端（例如 **Codex**），作为本轮协调者（Coordinator）。
2. 点击窗口右上角的 **「协作」** 按钮展开右侧协作面板。
3. 如果面板提示 **「当前终端未加入 run」**，点击 **「创建协作 run」**，将当前终端设为协调者。
4. 在协作面板顶部确认：
   - 状态指示灯为绿色 **`Live`**。
   - **「跨设备编排：开」** 已打开。
   - （可选）**「免确认审查」**：该开关仅控制本轮 Run 后续的异构审查与整体验收是否自动放行，**不影响**远端派发前的安全审批。

---

## 六、向远端设备派发任务

在 **A 端** 协调者终端中直接用自然语言下达任务，并明确要求派发到远端设备即可。

### 1. 连通性验证提示词（首次联调推荐）

```text
请向远端设备派发一个新的 Codex Worker（角色名 @connectivity-smoke），不要在我本机执行。
任务内容：在当前仓库根目录创建文件 connectivity-check.txt，内容写一行 "remote worker ok"，完成后直接调用 report_done 汇报结果（不需要手动执行 git commit 或 git push）。
```

### 2. 日常开发任务提示词模板

```text
请向远端设备派发一个 Codex Worker（角色名 @backend-fix），不要在我本机执行。
任务内容：<描述需要修改的模块、目标与验证方式>。
要求：仅在分配的工作树内修改代码并运行相关测试，完成后通过 report_done 汇报修改摘要与测试结果，不要手动执行 git commit 或 git push。
```

> **为什么不要求 Worker 自己 `git commit`？**  
> 远端 Codex Worker 运行在 `--sandbox workspace-write --ask-for-approval never` 无人值守沙箱中，Codex 沙箱会保护 `.git` 目录为只读以防篡改 Git 配置/钩子。Worker 只需完成文件修改并调用 `report_done`，**B 端 AhaStation 宿主进程（沙箱外）会自动将工作树中所有改动打包提交并推送到成果快照分支**。

---

## 七、在 A 端审批并在本机一键集成远端代码

1. **在 A 端点击「批准」**：
   - 协调者创建远端派发提案后，A 端协作板会出现待审批卡片。出于跨设备安全策略，每次向远端设备派发任务都需在协作板显式点击 **「批准」**。
2. **全程无人值守执行**：
   - 点击「批准」后无需操作 B 端。B 端会自动拉起隔离工作树与 Codex Worker、自动粘贴并提交任务提示词、执行改动，并在完成后调用 `report_done`。
3. **自动回传快照并在 A 端集成**：
   - Worker 调用 `report_done` 后，B 端宿主会自动将所有改动（含未暂存/未提交的新文件）推送到 GitHub 分支 `aha/worker/remote-mirror-<id>`。
   - A 端协作板会出现类似 **`可集成当前 snapshot · aha/worker/remote-mirror-... · 1 file changed`** 的记录。
   - 在 **A 端** 点击查看变更（Diff），确认无误后点击 **「集成 / 合并」**，B 端产出的代码就会直接合并进 A 端本地仓库。
4. **释放名额**：
   - 任务完成或不再需要某条旧任务时，在协作板对该 Worker 点击 **「停止 / 释放」**，释放 B 端的并发名额。

---

## 八、常见问题排查（FAQ）

### 1. A 端提示「Worker 名额已满」或「设备已满额」，但 B 端已经没有运行中的终端
- **原因**：Hub 会将仍处于 `reconcile`（需核对）或未终结状态的旧任务继续计入 B 设备的占用名额；B 端默认并发上限为 `1`。
- **解决**：
  1. 在 A 端右侧协作栏顶部（绿色 `Live` 左侧下拉框）切回旧的 Run，对旧任务点击 **「停止 / 释放」**；
  2. 或在 B 端跨设备设置中将「最大并发数」调大到 `2` 或 `3`。

### 2. 已经打开「免确认审查：开」，为什么派发远端 Worker 还是要点击批准？
- **原因**：「免确认审查」只控制本轮 Run 后续的异构代码审查与整体验收；向另一台物理设备派发任务属于独立的安全边界，始终需要在 A 端协作板上由用户点击「批准」。

### 3. Worker 汇报 `git add` / `index.lock` `Permission denied`，是不是远端失败了？
- **判断方法**：查看协作板是否已收到 **`可集成当前 snapshot`（`aha/worker/remote-mirror-...`）**。
- **原因**：如果任务提示词里要求 Worker 自己运行 `git add` / `git commit`，会触发 Codex `workspace-write` 沙箱对 `.git` 的只读保护；但只要 Worker 写好了代码并调用 `report_done`，B 端宿主会自动打包并上传快照，A 端仍可直接集成，不影响实际交付。后续在提示词里去掉“让 Worker 自己 `git commit`”即可消除该报错。

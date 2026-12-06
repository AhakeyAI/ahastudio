# 实体双机首测三项修复施工方案（2026-12-03）

> **适用工作树**：`C:/aha/ahastation-local-cli.aha-worktrees/cross-device`（分支 `feat/cross-device-sync-main`，当前基线 `9eed7f2` + 未提交的硬件监控、私有仓一键初始化优化）
> **范围红线**：严禁改动 `feat/cross-device-unattended-worker`（`4e47771`）、`hub-dispatch`（`a0991a3`）、`hub-transport-m1`（`b9f7c47`），不改动上游历史清理 UI，不改动 `DEFAULT_ORCHESTRATION_SETTINGS.defaultCrossDevice = false`，未经明确指令不得 `git commit` 或 `git push`。

---

## 修复一：远端 Codex worktree 授予 `<gitCommonDir>` 写权限（`--add-dir`）

### 根因
- `electron/local-cli.ts` (`resolveRemoteWorkerLaunchArgs`, L104–L120) 为远端 Codex 传入 `--sandbox workspace-write --ask-for-approval never`。
- Git linked worktree 的 `.git` 元数据位于兄弟目录 `<主仓库>/.git/worktrees/<name>`，在 worktree 工作目录之外，导致 Codex 写代码/跑命令正常，但执行 `git commit` 时被沙箱拒绝（实测报错「原隔离工作树的 Git 元数据目录不可写」）。
- 已确认本机 `codex` CLI 支持 `--add-dir <DIR>`。

### 实施方案
1. **扩展 `electron/local-cli.ts` (`resolveRemoteWorkerLaunchArgs`)**：
   - 签名扩展为 `resolveRemoteWorkerLaunchArgs(cliId: OrchestrationCliId, cwd?: string, extraWritableDirs?: string[]): string[]`。
   - 保留原有 `-c projects={"<absCwd>"={trust_level="trusted"}}`、`--sandbox workspace-write`、`--ask-for-approval never`。
   - 对 `extraWritableDirs` 去重（过滤空值及已等同或包含于 `absoluteCwd` 的路径），逐个追加 `'--add-dir', resolve(dir)`。
2. **更新 `electron/main.ts` (`spawnWorkerPty`, L403–L424)**：
   - 仅当 `(launchKey || remoteWorker)` 且 `cliId === 'codex'` 时，对 `targetCwd = launchKey?.worktreePath ?? cwd` 执行只读 `runGitCommand(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: targetCwd, readOnly: true })`。
   - 若解析成功且 `gitCommonDir` **不在** `targetCwd` 目录内部（即 linked worktree 场景），将 `[gitCommonDir]` 传入 `resolveRemoteWorkerLaunchArgs(cliId, targetCwd, [gitCommonDir])`。
   - **安全边界**：只放开该仓库的 `.git` 元数据目录，绝不放开主工作区源码或上级目录。

### 验收点
- 普通主仓库（`.git` 在 `cwd` 内部）：不追加 `--add-dir`。
- Linked worktree（`.git` 在兄弟主仓库内）：精确追加 `--add-dir <mainRepo/.git>`，且原 `trust_level="trusted"`、`--sandbox workspace-write`、`--ask-for-approval never` 保持不变。

---

## 修复二：跨设备 GitHub 联网命令统一自动重试 + Windows `schannel` 回退

### 根因
- `electron/orchestration/remote-result-git.ts`（`publishResult` / `fetchResult` / `deleteResultBranches`）、`electron/collaboration/repository-creation.ts`（首次 `push`）、`electron/collaboration/repository-preparation.ts`（`cloneRepository`）及 `electron/orchestration/remote-worker.ts`（B 端 `fetch` `baseCommit`）均单次直连 GitHub；Windows Git 默认 `http.sslBackend = schannel` 偶发 `schannel: failed to receive handshake, SSL/TLS connection failed` 时直接抛错。

### 实施方案
1. **在 `electron/git/git-exec.ts` 新增 `runNetworkGitCommand(args, opts)`**：
   - 新增辅助判定 `isTransientGitNetworkError(stderr: string): boolean`（匹配 `schannel`、`SSL/TLS`、`SSL_ERROR`、`SEC_E_`、`TLS`、`connection (?:was )?(?:reset|closed|refused)`、`failed to connect`、`could not resolve host`、`HTTP/2`、`unexpected EOF`、`timed? out`、`超时`）与 `isSchannelTlsError(stderr: string): boolean`。
   - **首次尝试**：原样调用 `runGitCommand(args, opts)`（保留用户本机默认配置，兼容依赖 Windows 根证书库的企业内网）。
   - **重试策略**：
     - 若 `!isGitAuthenticationError(stderr)` 且命中 `isTransientGitNetworkError(stderr)`（或命令超时抛错），最多重试 2 次（默认退避 `800ms`、`2000ms`，支持参数覆盖便于单测）；
     - 每次重试前检查 `opts.signal?.aborted`，已中止则立即抛出；
     - 在 Windows（`process.platform === 'win32'`）上若上次失败命中 `isSchannelTlsError(stderr)`，重试时**仅对当次命令**临时前置 `['-c', 'http.sslBackend=openssl', '-c', 'http.version=HTTP/1.1', ...args]`（不修改用户 `~/.gitconfig`）；
     - 若重试报错 `Unsupported SSL backend 'openssl'`，后续重试回退为不带 `http.sslBackend=openssl` 的参数；
     - 支持可选 `beforeRetry?: () => Promise<void> | void` 回调（用于 `clone` 失败重试前清理残留目标目录）。
2. **统一接入以下联网 Git 调用点**：
   - `electron/orchestration/remote-result-git.ts`：`publishResult`（`push`、`ls-remote`）、`fetchResult`（`fetch`）、`deleteResultBranches`（`ls-remote`、`push :ref`）；
   - `electron/collaboration/repository-creation.ts`：首次 `git push --porcelain origin ...`；
   - `electron/collaboration/repository-preparation.ts`：`cloneRepository`（通过 `beforeRetry` 清理半拉残留的 `checkout` 目录后再重试）；
   - `electron/orchestration/remote-worker.ts`：检查并替换 B 端拉取 `baseCommit` 的 `git fetch` 调用。

### 验收点
- 单测覆盖：`schannel` 错误触发 Windows 临时 `openssl + HTTP/1.1` 重试并成功；普通网络错误退避重试成功；认证/hook 拒绝等非网络错误不重试；`AbortSignal` 立即中止；`Unsupported SSL backend` 优雅降级。

---

## 修复三：只读终端快照安全裁剪、刷新补齐与两端 Unicode 宽字符对齐

### 根因
1. `electron/collaboration/dispatch-stream.ts` (`tail()`, L34–L39；`attached()`, L103–L107；`frame()`, L154–L160) 使用 64 KiB 原始字节偏移硬切，会拦腰切断超过 64 KiB 的 `screenSnapshot` 中的 ANSI CSI/OSC 转义序列或 `\x1b[?1049h\x1b[2J\x1b[H`。
2. `dispatch-stream.ts` 在 `changedSize` 触发快照重建（L309）或 `history.output` 滚动溢出产生缺口（L155）时，可能未先 `refresh()` 而直接把残缺 TUI 增量片段做 `tail()` 拼接发送；且 `electron/ipc/shell-pty.ts`（L320）仅给 `daemonService` 注册了 `setSnapshotReader`，未覆盖 `localService`。
3. `electron/terminal-daemon/emulation/headless-emulator.ts`（L67）调用了 `activateAhaTerminalUnicodeProvider(this.terminal)`，而渲染端 `src/lib/terminal-session.ts`（L148）仅设 `activeVersion = '11'`，未激活同一 provider，导致宽字符/ZWJ 符号在两端列宽不一致。

### 实施方案
1. **重构 `electron/collaboration/dispatch-stream.ts` 的快照拼装与预算裁剪**：
   - 新增行边界与 ANSI 安全的截断辅助函数（替代对完整快照的 raw `tail()`）：
     - 从行边界（`\r\n` / `\n`）向后保留最新行，避免从 CSI（`\x1b[...`）或 OSC（`\x1b]...`）转义序列中间截断；若必须丢弃更早内容则在头部补齐 `\x1b[0m` 属性重置；
     - 构造 `screenSnapshot` 帧数据时，优先完整保留可视屏 `snapshotAnsi + rehydrateSequences + (pendingEscapeTailAnsi ?? '')`；
     - 在 `alternateScreen` 模式下，仅用剩余字节预算按行边界裁剪 `scrollbackAnsi`（预算不足则省略 `scrollbackAnsi`，确保 `\x1b[?1049h\x1b[2J\x1b[H` + 完整 `snapshotAnsi` 绝不被切坏）；
     - 在普通屏幕模式下，若 `snapshotAnsi` 自身超过 `MAX_FRAME_DATA`，同样仅按行边界裁剪最旧的顶部滚回行，绝不切坏 ANSI 序列。
   - 修复 `RemoteTerminalPublisher` 刷新逻辑（L305–L318）：当 `changedSize` 为真或 `frame.kind === 'snapshot'` 且尚未刚刷新时，先执行 `await this.output.refresh(binding.ptyId)` 拉取最新干净 `screenSnapshot` 再取帧，避免用溢出后的残缺增量缓冲拼快照。
2. **补齐 `localService` 快照源**（`electron/ipc/shell-pty.ts`、`electron/local-terminal-sessions.ts`）：
   - 为 `localService` 提供只读 `readRemoteSnapshot(ptyId)`（返回与 `Snapshot` 兼容的 `screenSnapshot`、`cols`、`rows`、`sequence`），在 `shell-pty.ts` 中对 `daemonService ?? localService` 均绑定 `remoteOutput?.setSnapshotReader(...)`。
3. **对齐两端 Unicode 宽字符宽度**（`src/lib/terminal-session.ts`）：
   - 引入 `../../electron/shared/terminal/appearance/terminal-unicode-provider`（纯 TS，仅依赖 `@xterm/xterm` 类型），在加载 `Unicode11Addon` 后调用 `activateAhaTerminalUnicodeProvider(this.terminal)`，与 `HeadlessEmulator` 保持 1:1 列宽一致。

### 验收点
- 新增/扩展 `tests/dispatch-terminal-output.test.mjs` 与 `tests/terminal-session.test.mjs`：
  - 超 64 KiB `screenSnapshot`（含长 `scrollbackAnsi` + 高彩 ANSI CSI/OSC）裁剪后不出现半截转义序列，且完整保留 `\x1b[?1049h\x1b[2J\x1b[H` 与可视屏内容；
  - `changedSize` 触发时会先刷新快照再发 `RESIZE` + 完整 `SNAPSHOT`；
  - 渲染端 `TerminalSession` 激活 `aha-11-zwj` Unicode provider。

---

## 全量验证与打包清单（Windows PowerShell 5.1）

> 注意：PowerShell 5.1 不支持 `&&`，统一用 `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE };` 串联。

1. `npm run typecheck`
2. `npm run build:electron`
3. `npx vite build`
4. 临时设置 `GIT_CONFIG_COUNT=1`、`GIT_CONFIG_KEY_0=core.autocrlf`、`GIT_CONFIG_VALUE_0=false` 运行相关单测：
   - 新增的 `resolveRemoteWorkerLaunchArgs` / `runNetworkGitCommand` 单测
   - `tests/dispatch-terminal-output.test.mjs`
   - `tests/dispatch-terminal-view.test.mjs`
   - `tests/terminal-session.test.mjs`
   - `tests/repository-creation-auto-init.test.mjs`
   - `tests/settings-contracts.test.mjs`
   - `tests/remote-dispatch-origin.test.mjs`
5. 清除 `GIT_CONFIG_*` 环境变量后运行 `git diff --check`（0 报错）。
6. **暂不执行 `npm run dist` 打包**，也不执行 `git commit` / `git push`；汇总改动文件清单、设计取舍与测试输出并同步更新 `C:/aha/cross-device-handoff.md`，等待审查通过后再统一打包。

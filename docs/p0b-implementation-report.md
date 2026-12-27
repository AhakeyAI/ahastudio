# P0b 实施与验收记录

## 工作区纪律

- 基线：`a53a6b9`。起始分支 `feat/p0a-workspace-snapshot-core`，带 P0a 已过审但未提交的工作树成果。
- 通过 Orca agent 状态确认 P0a worker 已结束，未见其他 worker 在同目录写入。按原任务的「不自行提交」要求，携带未提交成果切到 `feat/p0b-shared-folder-mutex`；没有提交、推送、重置或丢弃任何 P0a 文件。
- 只读查阅 `../ahastudio-room-a/docs/product-room/phase1-non-git-workspace-plan.md`。未修改方案仓。测试只使用系统临时目录中的合成目录及文件。

## 实现摘要

1. Workstream 创建和绑定通过 selectable 工作区探测放行 folder/unborn，真错保留错误码与中文原因；spawn 前复检并持久化能力态变化。Git ready 的 worktree 分支维持原路径。
2. Swarm 独立及嵌套创建按能力态选择 folder 模式，持久化 `workspaceKind`；可写成员默认 `shared-folder`，显式 worktree/integration 及 Git 工具调用以结构化错误拒绝。
3. `WorkspaceWriteMutex` 与同一 `AgentAdmission` 连接，按 realpath 目录键、优先级和入队时间排队；Workstream、Swarm 及普通直接对话回合使用同一把锁。pre-turn 持久化快照基线，post-turn 完成后释放，OS 退出未确认时保持锁。restore/reclaim 使用同一外锁。
4. 非 Git `measureOutcome` 使用文件树摘要、快照 ID 和时间线序号；Store 的 `ackToken` 比对包含快照 ID，旧令牌在外部改动后拒绝。Swarm 状态透传 `workspaceKind` 与写锁排队原因。

## 调度与退出验证

- Workstream 用例使用临时 SQLite Profile、真实快照对象和模拟驱动。第一位写者写入部分文件后等待审批，第二位写者的视图返回 `queuedFor: write-lock` 与 `writeLockHolder: @first`。只读 Agent 同时执行。恢复与回收确认均收到 `workspace_write_locked`。强停等待 5 秒超时后第二位仍未执行，显式确认进程退出后再人为阻塞 post-turn，第二位仍未执行。放开快照后第二位自动启动。无变化的第二回合结束后共保留两份快照。
- Swarm 模拟投递结果未知和强停超时。事件顺序为 `pre-turn → first → OS exit → post-turn → pre-turn → second → post-turn`。首位成员保留未知结果标记。普通目录与 unborn 的嵌套会话从 SQLite 重新加载后仍处于 folder 模式。
- 外部改写测试先使用宿主测量签发令牌，修改文件后用新测量校验旧令牌得到 `outcome_changed`，重新检查并签发后可确认。异常退出和令牌测试分别控制退出事件和未知结果标记。
- IPC 用例覆盖真实空目录创建、unborn 绑定、模拟 Git 权限和所有权错误拒绝，检查失败后注册数与目录内容。两个运行时拒绝四种托管 Git 写工具，显式 worktree 覆盖成员添加、worker placement、companion CLI。

## 命令、时序和结果

均在目标仓执行，日志位于 `/tmp/aha-p0b-<名称>-resume.log`。完整命令使用下列缩写。

```sh
run_p0b_tests() {
  node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 "$@"
}
run_p0b_tests tests/workstream-folder-lifecycle.test.mjs tests/swarm-folder-lifecycle.test.mjs tests/workspace-write-mutex.test.mjs tests/folder-turn-snapshot-and-outcome.test.mjs tests/workstream-ipc-transport.test.mjs
run_p0b_tests tests/workstream-*.test.mjs tests/swarm-*.test.mjs tests/git-*.test.mjs tests/workspace-inspect.test.mjs tests/workspace-snapshots.test.mjs tests/memory-folder-projects.test.mjs tests/sqlite-*.test.mjs
```

| 阶段 | 实测 |
|---|---|
| 恢复前记录 | 上轮默认并发 fast 共 1517 项，1498 通过、16 跳过、3 失败。两项 Codex 模拟初始化超时，一项缺失 turnId。恢复后单独运行 agent-session-composer-catalog、agent-session-manager、kept-kernel-contracts 三文件，60/60 通过，见 `/tmp/aha-p0b-flaky-isolated.log`。 |
| 兼容回归首次运行 | `compat` 共 520 项，518 通过，1 个 Windows 专用用例跳过，1 个 IPC 测试文件加载失败。运行期间加入的测试引用旧构建尚未导出的 resolveWorkstreamWorkspace。两个真实 Git E2E 均通过。期间独立并行运行了定向用例和无输出的类型检查。 |
| 重建与检查 | 兼容测试退出后，`npm run build:electron` 与 `npm run typecheck` 并行，均退出 0。后者包含 renderer、electron、`npm run check:arch`。见 `build2` 与 `typecheck2`。 |
| 定向与 IPC | 重建完成后启动，和类型检查尾段重叠。`targeted2` 四组 14 项与 IPC 13 项全部通过，共 27/27，16.85 秒。 |
| 快速回归与排查 | 定向及类型检查退出后运行 `AHA_TEST_CONCURRENCY=2 npm run test:fast`。`fast2` 运行 321.11 秒，共 1522 项，1504 通过、16 跳过、2 失败。两个记忆测试使用空目录模拟已提交仓，实时探测后缺少写锁。改用隔离的临时 Git 仓。此轮期间并行复跑 `auto-memory-agent-integration.test.mjs` 8/8 通过，见 `memory`。随后并行复跑 `memory-ux-pack-a.test.mjs` 和 `workstream-swarm-git-e2e.test.mjs` 14/14 通过，见 `memory-e2e`。 |
| 最终门禁 | 前述进程全部退出后独占运行 `AHA_TEST_CONCURRENCY=2 npm run test:fast`，见 `fast3`。152 个文件共 1522 项，1506 通过、16 跳过、0 失败、0 取消，测试耗时 285.16 秒，退出 0。结合单独通过的两个真实 Git E2E，覆盖全量 workstream-*、swarm-*、git-* 与 P0a 回归。最终 `git diff --check` 通过。 |

快速套件使用 `scripts/run-tests.mjs --fast` 发现全部顶层测试文件，排除两份长 E2E。其中唯一符合本批兼容范围的 `workstream-swarm-git-e2e.test.mjs` 用以下命令单独覆盖，真实 Git 测试仅写合成仓和本地临时裸仓。测试中预期的 `stop_unconfirmed` 日志来自故意延迟 OS 退出的驱动。

```sh
run_p0b_tests tests/auto-memory-agent-integration.test.mjs
run_p0b_tests tests/memory-ux-pack-a.test.mjs tests/workstream-swarm-git-e2e.test.mjs
```

## 待核边界

- 真机多 CLI 进程同时编辑同一普通目录、用户直接对话与后台成员跨进程抢锁，需要 P0c Electron 验收。锁为同一宿主进程内的协调器；用户在应用外直接改目录不受此锁控制，I4 摘要会识别其变化。
- `snapshotManager.capture` 失败时按 fail closed 阻止未有基线的投递；`post-turn` 失败会记录日志并释放已结束写者的锁，需人工核查快照故障后再依赖历史恢复。

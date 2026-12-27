# P0a 实施与验收报告

## 基线与范围

- 开工前确认 `main` 干净，HEAD 为 `a53a6b92b7b76bf2fc848d1bb26f9d26c2c42713`。
- 独立工作分支：`feat/p0a-workspace-snapshot-core`。未推送，改动留在分支工作区供审阅。
- 仅修改 `Aha-studio-base`；`ahastudio-room-a/docs/product-room/phase1-non-git-workspace-plan.md` 仅只读参考。
- 本批次仅含计划 §二模块 1、2、5、6 和 §三 P0a；未实现 P0b 调度与目录写锁、P0c UI 或其他产品动线迁移。

## 逐项证据

| 要求 | 实现位置 | 合成验收证据 |
| --- | --- | --- |
| 四态工作区探测、Git 错误与缺失 Git 降级、受限路径及软链守卫、空目录零写 | `electron/git/workspace-inspect.ts`、`electron/ipc/git.ts`、`electron/preload.cjs` | `workspace-inspect.test.mjs` 覆盖普通目录、已提交与未提交 Git、结构化错误、路径限制和零写；既有 Git 测试验证 `inspectGitRepo` 兼容。 |
| 显式受控 Git 初始化 | `electron/ipc/git.ts` | `git:init` 先校验选择路径及普通目录状态，仅显式 IPC 执行。 |
| Schema v1→v2 标准事务、历史与外键 | `electron/persistence/sqlite/{app-state,runtime-orchestration,profile,upgrade,schema-version}.ts` | `sqlite-v2-upgrade.test.mjs` 使用带实际项目、任务、Repo、Swarm、Agent 行的 v1 Profile 升级；检查历史、外键、局部唯一索引、全新 v2 Profile。既有 sqlite-p* 套件随 `test:fast` 执行。 |
| 无 Git 通用快照、对象/清单/缓存、限额及凭据 ignore | `electron/snapshots/`、`electron/persistence/sqlite/app-state.ts` | `workspace-snapshots.test.mjs` 覆盖空 v0、强制 ignore、diff、stat cache 与软链路径；使用临时合成目录。32 MiB、20,000 文件及 2 GiB 限额已实现，但未做边界体量实测。 |
| 安全恢复、pin、两阶段回收、九命令主窗 IPC | `electron/snapshots/`、`electron/ipc/snapshots.ts`、`electron/main.ts`、`electron/preload.cjs` | 快照测试覆盖恢复前保护快照、忽略路径保持、置顶及回收确认时再查置顶状态；preload 合约测试覆盖接线。 |
| 普通目录项目记忆与原地 Git 升级 | `electron/project-brain/memory-projects.ts`、`electron/main.ts`、`electron/ipc/project-brain.ts` | `memory-folder-projects.test.mjs` 覆盖最长已登记父根、记忆读写及 `git init` 后 `projectId` 和历史保持。 |

## 检查与边界

- `git diff --check`：通过。
- `npm run typecheck`：通过，含架构检查。
- `AHA_TEST_CONCURRENCY=2 npm run test:fast`：1500 项，1484 通过、16 跳过、0 失败；并行数为 2 以避免多个 Electron 构建测试同时覆盖输出。
- 所有新增验收均仅使用临时合成数据。未对真实用户目录执行快照、恢复或 Git 初始化；未做真实 Electron GUI 手工验收。
- 快照 IPC 已接主窗，但快照的 P0b Agent 调度触发、目录级写锁、P0c 可视界面仍按阶段边界待后续批次。

详细实现说明见 `docs/p0a-workspace-snapshot-core.md`。

## 本轮复审修复（2026-12-24）

- 路径安全：工作区探测复用有跳数上限及 UNC/设备路径检查的符号链接链守卫，允许 macOS `/tmp`、`/var` 系统别名；`workspace:inspect` 和 `git:init` 从主窗 IPC 获取真实 `userData` 根，PTY 的运行目录仍为 `runtime`。另按 `realpath(homedir())` 拒绝家目录，并用平台适配的路径边界判断 Windows 父根。
- 回收：`objects/orphans.json` 原子持久化首次孤立时间，以注入时钟判断七天期限并钳位时钟回拨；损坏账本先备份重计，本轮不删除对象。回收从 SQLite 全量快照记录装载引用清单，保护当前基线和 pin，令牌先校验工作区再消费，取消 500 条截断并跳过危险对象路径。
- 恢复和写入：整库恢复先扫描当前非忽略文件，删除快照外新增文件和空父目录，保留后来被忽略的路径，ENOENT 不计删除；`backupCurrentFirst` 两种取值均覆盖。清单、恢复文件、孤立账本用 durable rename，临时文件在 `finally` 清理；同一工作区的写操作串行，预留可选外部锁钩子，P0b 不注入。
- 其他：v2 启动表校验检查 `memory_projects.kind` 和 `folder_root`；统一 diff 增加 `diff --git` 头；`main.ts` 和普通目录记忆父根使用平台路径边界。
- 合成回归：新增真实 IPC 调用路径检查、macOS `/tmp` 别名、v0 恢复与两种备份、首次孤立和回拨、坏账本、超过 500 条记录、v2 缺列、跨工作区令牌与 diff 头。所有新增测试使用临时合成目录。

### 本轮实际命令

- `TMPDIR=/tmp/aha-p0a-worker-tmp npm run typecheck`：通过。
- `TMPDIR=/tmp/aha-p0a-worker-tmp npm run build:electron`：通过。
- `TMPDIR=/tmp/aha-p0a-worker-tmp node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/workspace-inspect.test.mjs tests/sqlite-v2-upgrade.test.mjs tests/sqlite-p0-integrity.test.mjs tests/sqlite-p3a.test.mjs tests/preload-bridge-contract.test.mjs tests/workspace-snapshots.test.mjs tests/memory-folder-projects.test.mjs`：最终复跑 39 项通过，0 失败。
- `TMPDIR=/tmp/aha-p0a-worker-tmp node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-v2-upgrade.test.mjs tests/memory-folder-projects.test.mjs`：5 项通过，0 失败（补入 v2 缺列回归后）。
- `TMPDIR=/tmp/aha-p0a-worker-tmp AHA_TEST_CONCURRENCY=2 npm run test:fast`：首次运行与另一轮 `build:electron` 重叠，测试中 `dist-electron` 被清理，出现模块找不到；已排除该并行干扰并独占重跑，结果见下方最终记录。
- `TMPDIR=/tmp/aha-p0a-worker-tmp AHA_TEST_CONCURRENCY=2 npm run test:fast`：独占重跑 1507 项，1487 通过、16 跳过、4 失败；失败均在 `agent-session-manager.test.mjs`，为高并发下模拟握手超时与等候状态未到位，单文件复跑 34/34 通过。
- `TMPDIR=/tmp/aha-p0a-worker-tmp AHA_TEST_CONCURRENCY=1 npm run test:fast`：最终通过，1507 项，1491 通过、16 跳过、0 失败。
- `git diff --check`：通过。

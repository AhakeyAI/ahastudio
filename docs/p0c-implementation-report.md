# P0c 实现与验收记录

[复审修订与当前边界](p-review-fixes.md) 更新了回滚、预览、权限、语音及证据规则。与早期实现记录冲突处以复审修订为准。

2026-12-25，在 Aha-studio-base 的 `feat/p0c-folder-ui-snapshots` 接续开发。main、P0a、P0b 与本分支 HEAD 均为 `a53a6b9`。启动时只有当前工作树，进程检查未发现其他写者。保留未提交的三批改动，未提交、推送或改动方案仓。产品定稿与接口见 [P0c 设计说明](p0c-folder-ui-snapshots.md)。

## 变更与审查重点

- 快速开始和新建 Workstream 共用目录探测，区分 Git ready、空 Git 仓、普通目录和访问异常。项目面板按能力切换，Workstream 保留代理、任务、关系图、设置。普通目录和空 Git 仓隐藏工作树、变更与无效分支操作。
- SnapshotsPanel 接入保存、刷新、历史、置顶、当前差异、单文件恢复、整库回滚、反悔、两阶段回收及显式 Git 初始化。快照差异复用原预览和舞台编码。R5 将活动基线与最新入库时间分离，恢复后重读状态使用目标版本。Office 临时锁在扫描和恢复时统一跳过。
- 侧栏登记和记忆查询复用目录安全检查。macOS 临时目录别名按真实路径比较，普通符号链接仍拒绝。Git 子目录按登记目录授权后解析共享项目记忆。直接对话按驱动去重退出监听，后台写者和公告板显示排队，回合后快照失败提示隐藏底层路径和错误。

## 命令和证据

运行环境为 macOS arm64、Node 25.8.1、Electron 45.3.1。日志位于目标仓忽略目录 `screenshot/p0c/`。下列命令从仓库根运行。定向测试依赖已编译的 Electron 输出。

```sh
npm run typecheck
npx vite build
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 --test-force-exit tests/{quick-start-and-right-panel-folder,quick-start,right-panel-tabs-model,stage-preview*,workspace-snapshots,workspace-inspect,memory-folder-projects,folder-turn-snapshot-and-outcome,swarm-folder-lifecycle,workstream-folder-lifecycle,workspace-write-mutex,agent-session-manager,preload-bridge-contract}.test.mjs
node scripts/run-tests.mjs --e2e
AHA_TEST_CONCURRENCY=4 npm run test:fast
AHA_TEST_CONCURRENCY=4 npm test
TMPDIR=/private/tmp npm run test:e2e:ui
git diff --check
```

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 渲染端、主进程类型与架构 | 通过 | types3 |
| Vite 生产构建 | 通过，存在大分块警告 | vite3 |
| 定向与兼容 | 101 项通过 | target3 |
| 真实 Git 和权限跨层回归 | 7 项通过 | long |
| fast | 154 个文件，1,512 项通过，16 项跳过，0 失败 | fast2 |
| npm test | 156 个文件，1,519 项通过，16 项跳过，0 失败 | all |
| Electron Playwright | 6 项全部通过，含 Git ready 的实际暂存和提交 | ui5 |
| 空白字符检查 | git diff --check 通过，另扫描新增文件 | 本地命令 |

fast 通过后补充 Git 子目录授权的渲染端调整和测试。全量测试运行期间完成这项调整，随后重新执行定向 101 项、类型与架构检查、生产构建及全部 UI 测试。最终 UI 日志中，协调进程 99028 的两次 CreateTask 和 SpawnAgent 均返回 200，写入事件顺序为 `99371 begin first → 99371 end first → 99805 begin second → 99805 end second`。

首次默认并发 fast 有两项失败。侧栏项目根别名问题已修复并补测。代码高亮等待用例在并发 4 的 fast 中通过，未改其实现或断言。首次全量 UI 中 01、03、04 因系统临时目录过长，终端守护进程监听 Unix socket 返回 EINVAL。使用短临时路径后重跑，无需改动 PTY。首次 UI 及失败诊断分别见 ui2 和测试工具的本地忽略目录。

## Electron 验证边界

Playwright 用独立 HOME、Profile 和合成空目录启动真实 Electron。06 用本地 Codex app-server 协议替身，调用本机回环接口创建两个任务和后台成员。每个成员为独立进程。第一个写者持锁时，第二个在代理卡和公告板排队，直接对话通过 preload 发送写请求并被拒绝，第二个文件和直接对话文件均未产生。释放后才出现第二次写入。测试检查两种视图默认工具、空目录零写入、项目记忆、真实差异行、回滚 v0、保护快照反悔、置顶、单文件恢复、回收确认、显式初始化及首次提交后 Git 工具和记忆。06 在 Windows 跳过 POSIX 替身。

真实供应商 CLI 未联调。当前 PATH 只发现 agy，未发现 codex、claude、grok、opencode 或 pi。未调用外部模型、账号或真实项目。负责人过审后按以下六步独立验收，自动化结果不替代人工签收。

1. 创建空项目和 Workstream，分别检查快照及代理默认激活、无工作树，并确认目录仍为空。
2. 写入项目记忆，退出重启后确认可读。
3. 真实 CLI 同目录并发、直接对话与后台成员竞争，核对排队、前后快照、Diff、回滚 v0 与反悔。
4. 检查无提交 Git 仓徽标及 Workstream、Swarm 创建。
5. 在快照面板确认初始化 Git，首提交后验证 Git 工具和原项目记忆。
6. 使用隔离的权限异常或所有权异常目录，验证阻断及修复指引。

# SQLite P1：应用状态、仓库信任与 Memory

基线 `main@b55dbe0`，开发分支 `feat/sqlite-p1`（合入集成分支 `feat/sqlite-v3`）。这是 **SQLite 预览环境**，不是可对外发布的混合存储版本。P1 不启动旧数据导入，不清理旧目录，不迁移 P0 的临时测试库。P0/P1 都是尚未正式发布的 Schema v1；缺少 P1 表的旧实验库会拒绝打开，测试应另选空目录。

## 运行路径与边界

- `electron/main.ts` 在初始化应用服务前把 Electron userData 指向 `<原 userData>/sqlite-preview`。在其下创建 `profiles/default/`。Profile 无法打开、只读或必要投影无法加载时，不启动业务平台。未切换的会话、编排和附件只在预览根工作；P2、P3 前不要将它当作正式实例。
- `electron/persistence/sqlite/app-state.ts` 定义建表 SQL、域命令和查询。表与 `schema_meta` 同事务创建，正常打开前核对必需表。`profile.appState` 为主进程唯一应用数据库端口，不向 Renderer 暴露 SQL。P1 复用 P0 的串行 Worker，后续大规模会话写入前须重新测量排队延迟。
- 主进程在注册 IPC 前加载布局、设置、仓库记忆索引。写成功以 Worker 提交回执为准，再更新内存和广播。退出先拒绝新的状态写 IPC，等待已接收请求（含 Git 探测）和启动流程结束，再停止生产者（含中止在途 Worktree 初始化脚本并阻止延迟审批落库）并排空布局、设置、项目绑定、工作树信任写入、记忆队列，最后关闭 Profile；长耗时初始化脚本不再阻塞退出。启动中途退出也等待 Worker 关闭。独立运行旧单测/工具仍可显式构造文件 Store，主进程已接入的域不双写；P6 清理未使用的旧实现。

## 持久化映射与恢复

| 入口 | 存储和保障 |
| --- | --- |
| `persistence/workspace-state-store.ts` | `state_documents` 保存布局版本、活动窗口和 revision；`state_document_parts` 按窗口 ID 分片，保留 ordinal 和子树。增删改、排序与 revision CAS 同事务。重复 ID 和陈旧版本回滚，不更新已提交投影。 |
| `store.ts`、`ipc/settings.ts`、`ipc/desktop.ts` | 设置按域串行合并；`app_secrets` 只保存系统 `safeStorage` 密文。拒绝明文降级和 Linux `basic_text`。提交后缓存密文；仅凭据变化或缺少密文时加密。无法解密时提示重新配置，不回填明文，修改无关设置时保留密文。 |
| `git/worktree-setup.ts` | `worktree_setups` 以规范化 commonDir 为键。每次保存生成新 revision 并撤销旧信任；批准用 revision CAS，执行前重查命令、头提交和工作区状态。没有旧授权继承。 |
| `project-brain/memory-projects.ts` | `memory_projects` 保留项目 UUID、Git commonDir、文件系统身份和最近活动时间。并发绑定串行，路径与身份不一致时拒绝复用。 |
| `project-brain/sqlite-memory.ts` | `memory_history` 按 scope、seq 倒序，每次读取 100 行；保留原始时间、作者、脱敏差异、Undo 状态。保留所有历史，不再按 90 天或 1000 条删除。现有 Memory API 为 Undo 和 ReaddGuard 仍会合并完整列表，尚未做面板虚拟滚动。 |
| `project-brain/tidy-up-runner.ts` | `memory_tidy_up_state` 版本化保存水位、停用原因和摘要；`memory_tidy_up_runs` 保留运行记录，调度只读取最近 30 次。新增运行逐条插入，按 seq 结束，不以时间戳去重。停机或启动恢复将未结束项标为中断，不前移水位，不计入连续 10 次失败；实际超时仍计失败。 |
| `orchestration/agent-session-manager.ts` | Provider 模型由 `caches/model-catalog.db` 缓存，不再写入预览会话 JSON。校验版本和表结构，丢失、损坏或不兼容时只重建该派生库，Windows 文件占用时有限重试。实时 Agent 状态仍来自活进程，不将历史活跃状态恢复成授权或运行证据。 |

`memory/USER_MEMORY.md`、`memory/<projectId>/MEMORY.md` 与主题、归档和日志文件仍可外编。每个文件写入前将相对路径、旧/新 SHA-256 和可选的脱敏历史回执写入 `file_operations`；同路径串行执行文件 CAS，成功后在一个事务内完成历史与操作收尾。整理先写主题文件，后发布索引。写入抛错和启动恢复共用哈希核对逻辑：已应用则补回执，未应用则取消意图，不盲目重放；双方都不匹配则保留当前文本与待核对意图，提示冲突并阻止该路径后续写入。没有自动冲突合并功能。P0 快照只含数据库，不能替代包含 Markdown 和附件的完整备份。

## 验收

```bash
npm run typecheck
npm run test:fast
npm run test:e2e
# 复测：先构建主进程
npm run build:electron
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs
node scripts/sqlite-p1-smoke.mjs
```

`tests/sqlite-p1.test.mjs` 覆盖提交前不可见、布局冲突和回滚、凭据失败、信任撤销、项目重开、记忆撤销/保护/外编、文件意图恢复、1001 条同时间历史、整理中断/失败停用及模型缓存损坏。`tests/sqlite-p1-review.test.mjs` 补充 12 项复核回归，覆盖文件异常及同进程重试、钥匙串锁定、同毫秒批量整理、停机与超时、缓存结构不兼容、写入排空及 Worktree 初始化脚本停机中止与延迟审批拦截。`scripts/sqlite-p1-smoke.mjs` 使用独立临时 HOME、userData、真实 Electron 主进程和 preload，验证启动中途退出、空白测试页 IPC 写入偏好/凭据/布局、保存偏好时退出并重启读回，逐次确认 Worker 正常退出；不代表完整 Renderer UI、安装包或三平台验证。

本机 Windows（基线 `main@b55dbe0`）：类型与架构检查、Vite 构建通过；快速测试 957 通过、0 失败、6 跳过，E2E 7 通过；系统 Node 与 Electron 内置 Node 24 SQLite 专项均 42/42 通过；真实 Electron 冒烟通过。快速测试中仍见 `worker-audit` 的 `git status` ENOENT 告警，测试未失败。仍需独立 Node 24 CI、macOS/Linux、完整打包、Windows ACL 和 P2 大库临时空间验证。

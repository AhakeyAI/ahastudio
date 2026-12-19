# SQLite P6 退场与发布

基于 `feat/sqlite-v3@fe9849f`，在 `feat/sqlite-p6` 完成 `database_upgrade_plan.md` 第 2、2.1、7、8、8.1、8.2 节的退场与发布阶段。生产 Schema 仍为 **v1**；本阶段不导入、不迁移、不双写、不自动删除任何旧业务 JSON，也不把旧文件当作兜底来源。

## 1. 清理清单与正式目录

删除仅服务于旧 JSON 后端的实现、一次性导入器、回滚开关及其专测，包括：

- `electron/persistence/atomic-snapshot-writer.ts`、`versioned-snapshot-repository.ts`；
- `electron/settings-migration.ts`、`electron/project-brain/memory-legacy-import.ts`、`project-brain/snapshot.ts`；
- 旧设置、工作区、会话、Swarm、Workstream 和项目脑 JSON 存储及 `workstream:import-legacy` 渲染器入口；
- 仅为旧后端服务的测试和文档中的现行操作说明。

保留 `durable-file-write.ts`、`atomic-file-publication.ts`、`windows-directory-acl.ts`、`windows-retry-file-operations.ts`、Markdown Memory、Shared Space 正文和启动缓存。`scripts/check-architecture.mjs` 现在同时拒绝退休模块文件、退休文件名/标识符及旧导入 IPC 的回归；`tests/architecture-boundaries.test.mjs` 有对应门禁测试。

`electron/app-paths.ts` 是唯一路径映射：

```text
<userData>/
├── profiles/default/
│   ├── profile.json
│   ├── app-state.db
│   ├── runtime.db
│   ├── search.db                 # 可重建，不进入整组备份
│   ├── caches/                   # 可重建缓存
│   ├── memory/                   # Markdown Memory 与历史引用的资产
│   ├── attachments/
│   ├── shared-space/
│   ├── backups/                  # P4 整组备份代
│   ├── bootstrap/                # 可丢弃首帧小缓存
│   └── upgrade/                  # 升级前快照与回滚保留的 failed-*
└── runtime/                      # 每次运行的非 Profile 资产
    ├── session-data/             # Chromium session data
    ├── terminal-daemon/
    ├── agent-runtime/
    └── 发现端点、PTY、GPU 标记等运行文件
```

PTY 守护进程发现文件不属于 Profile 资产。除了上述 `profiles/` 和 `runtime/`，AhaStudio 不读取、写入、迁移、`stat` 或删除 `<userData>` 下退休构建留下的文件；`orchestration-state.json` 也在禁止访问之列。

## 2. 启动、诊断与恢复

`electron/persistence/profile-startup.ts` 在不使用 SQLite 的主进程中读取 Profile 自身描述、数据库文件头（含 `user_version`）和备份清单，输出诊断，不创建或修复目录。`main.ts` 用原生对话框串起恢复动作，所有改变数据的确认默认按钮为“取消”。

- **空 Profile**：只显示“新建工作区 / 从备份恢复… / 退出”。在用户明确选择前不创建数据库。全部文件丢失与首次安装无法可靠区分，因此始终提供显式“选择已有备份”入口，不声称能自动辨别。
- **已初始化 V3 Profile 缺库**：与空 Profile 分开处理。`app-state.db` 或 `runtime.db` 任一缺失都报 `MISSING`，拒绝启动，不创建空库、不覆盖另一库；缺 `profile.json` 或目录有不明内容同样拒绝初始化。
- **损坏、权限、锁、磁盘满、I/O、格式不兼容**：分类显示原因，保留原数据库、WAL/SHM 和诊断信息，提供重试、恢复、打开数据目录或导出诊断；不静默删除、不用旧 JSON 或空库兜底。
- **更高版本或目标版本更高的未完成升级**：整组只读，禁止 DDL、自修复、唤醒、CLI 重启、记忆整理和文件回收；只提供诊断、导出副本、打开目录和退出。
- **升级失败**：可重试（从各库已提交的版本继续），或整组回滚到升级前备份。回滚把失败留下的数据库及 sidecar 移到 `upgrade/failed-<uuid>/`，不删除。
- **恢复**：`prepareRestore` 在隔离目录验证整组备份，`requestRestore` 记录下次启动切换，`applyPendingRestore` 只用 rename 切换；原目录保留为 `default.before-restore-*`，不会删除。恢复不会自动重发未确认的外部调用，旧一次性授权需要重新确认。

“导出诊断与数据库副本”写入用户选择的新目录，包含 `diagnostics.json`、Profile 描述和存在的数据库及 sidecar；只读源 Profile。备份和恢复提示均明确：**备份包含两个数据库、Memory、Shared Space 和附件，不包含 Git 工作树与仓库，也不包含各 CLI 自己保存的会话历史**；`search.db` 与缓存也不进入备份。

主窗口「全局搜索与存储 → 存储」新增 `ProfileBackupSection`：立即备份、查看完整/不完整代、确认后恢复并重启，以及查看和标记待确认的未知外部调用。IPC 仍是本人专属的 `profile-backup:*`、`delivery:*`，渲染器只传代 ID/审查 ID，不传任意路径或 SQL。

## 3. Schema v1 → vN 升级合同

实现位于 `electron/persistence/sqlite/schema-version.ts`、`upgrade.ts`、`layout.ts` 和 `profile.ts`；Worker/Client 增加 `rollbackUpgrade`。生产 `SCHEMA_VERSION = 1`、`SCHEMA_PLAN.steps = []`，没有为了测试而发布 v2。

未来版本必须提供从 2 到 target 的连续 `SchemaStep`：

1. 打开前校验 Profile 身份、两库完整性、基础表和搜索变更Feed；低版本先由同一 Worker 对两库做独立、可校验的升级前快照，写入 `upgrade/v<from>-<uuid>/` 及哈希。
2. 发布 `profile.json` 的 `upgrading` 状态，记录 `from/to/backup/hashes`。每个库、每个版本步骤各自在一个同步 `BEGIN IMMEDIATE` 事务中执行 `migrate`、设置 `user_version` 并运行基础与步骤验证；事务回调不得 `await`、启动进程或改其他业务文件。
3. 任一步失败回滚该库当前步骤，错误为 `UPGRADE_FAILED`，消息包含库和 `vX→vY`；另一库已提交的步骤保留，服务不启动。下次打开从已提交版本续升，不重复已完成步骤。
4. 两库都达到 target 并再次检查后才发布 `ready`，随后才允许业务 IPC、Runner、MCP 和后台任务。旧升级快照按规则清理，当前升级前的快照保留。
5. `rollbackUpgrade` 在持锁 Worker 中核对备份身份和哈希，整组恢复两库；失败文件移到 `upgrade/failed-*` 供诊断。更高版本快照拒绝恢复，旧快照恢复后按同一合同升级并另留升级前备份。

`tests/fixtures/sqlite-schema-v2.mjs` 仅用于测试：app-state 增加 `upgrade_notes`，runtime 给 `workstreams` 增加 `v2_label`，可注入 runtime 步骤失败。`tests/sqlite-p6.test.mjs` 覆盖成功、步骤中失败与续升、整组回滚、更高版本零副作用、旧快照恢复升级和计划顺序校验。

## 4. §8.1 隔离与缺库测试

`tests/helpers/legacy-access-sentinel.cjs` 通过 `--require` 在主线程和每个 Worker 线程加载，包装同步/fs.promises API，记录所有指向旧路径的访问；嵌套 SQLite/search Worker 也在覆盖范围内。正向控制证明 ESM 命名导入、Promise API 和 Worker 访问确实会被记录，避免“哨兵从未触发”的假通过。

测试在临时 userData 放置有效、损坏及带旧授权样本的 `orchestration-state.json`、`brain.json`、`swarm-state.json`、`agent-sessions.json`、设置/工作区/项目脑/Workstream 文件和 `sqlite-preview` 内容，运行真实启动、首次新建、备份、搜索和重启流程，断言没有 touch 事件且旧树哈希/时间不变。另一组独立测试分别删除两个权威库，验证已初始化 Profile 拒绝空库启动；两组场景不混用。

## 5. Windows 打包验证（§8.2）

在独立工作树执行：

```powershell
npm run build
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
npx electron-builder --win dir --x64 --publish never
node scripts/sqlite-p6-packaged-smoke.mjs
```

实测使用 Electron **45.3.1**（内置 Node **24.22.2**）和真实 `release/win-unpacked/resources/app.asar`，临时 `--user-data-dir`，不是开发树或真实用户目录：

- 空 Profile 弹出首次启动页，选择“新建工作区”后才创建两库；
- `worker.js`、`search-worker.js` 从 app.asar 加载，`node:sqlite`、FTS5 中文查询命中 `任务 TASK-1`；
- 渲染器创建完整整组备份，确认“恢复并重启”后新进程读到恢复前状态，备份后写入的语音凭据不再存在，旧目录保留；
- 退出码为 0，应用进程全部退出，Profile 目录可重命名（无残留句柄）；
- 六种旧路径样本字节和内容不变；不需要新增 `asarUnpack`。

本次是未签名 Windows `dir` 包验证，不等同 NSIS 安装器安装/卸载验证。`.github/workflows/release.yml` 仍负责 Windows NSIS、macOS arm64 DMG、Linux AppImage 的构建；macOS/Linux 的打包、FTS5、Worker 退出和安装后恢复未在本机执行，需在对应 CI/机器补跑同一冒烟或平台等价检查。未验证真实断电、恶意外部程序不遵守 Profile 锁、长期运行和所有 CLI 配额场景。

## 6. 复测命令与历史文档边界

```bash
npm run typecheck
npm run build
npm test
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron.exe --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
```

Windows 另运行 `node scripts/sqlite-p1-smoke.mjs`、`node scripts/sqlite-p5-smoke.mjs` 与上面的 packaged smoke。PowerShell 直接启动 GUI 子系统 Electron 不会等待测试进程，双运行时复验需用 Node `spawnSync` 等待并检查退出码（本次使用临时 wrapper，参数与上面相同）。P6 专测当前为 15 项。提交前最终复测（Windows）：`npm run typecheck`、`npm run build` 通过；`npm test` 共 1044 项，1038 通过、0 失败、6 跳过；上述 SQLite 集合在 Node 26.12.1 与 Electron 45.3.1（Node 24.22.2）下各 149/149 通过；P1、P5 与 packaged smoke 均通过。

`docs/sqlite-p0.md`–`docs/sqlite-p5.md` 记录各阶段当时的设计和预览路径；其中 `sqlite-preview`、旧 JSON 只读导入、`AtomicSnapshotWriter`、`VersionedSnapshotRepository` 等描述均已被本阶段取代，不是现行操作指引。`docs/workstream-swarm-unification.md`、`swarm-v2-architecture.md`、`project-brain-v1-design.md` 及 orchestration roadmap 中的同类内容同样是历史设计记录；现行规则以本文件、P0–P5 的 SQLite 实现和 `AGENTS.md` 的 P6 段落为准。旧文件本身不因此获得任何读取或迁移权限。

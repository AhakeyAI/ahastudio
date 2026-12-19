# SQLite P6 退场与发布

基于 `feat/sqlite-v3@fe9849f`，在 `feat/sqlite-p6` 完成 `database_upgrade_plan.md` 第 2、2.1、7、8、8.1、8.2 节的退场与发布阶段。生产 Schema 仍为 **v1**；不导入、不迁移、不双写、不自动删除 SQLite Profile 之前的旧业务 JSON，也不把这些文件当作兜底来源。

## 1. 清理清单与正式目录

删除仅服务于旧 JSON 后端的实现、一次性导入器、回滚开关及其专测，包括：

- `electron/persistence/atomic-snapshot-writer.ts`、`versioned-snapshot-repository.ts`；
- `electron/settings-migration.ts`、`electron/project-brain/memory-legacy-import.ts`、`project-brain/snapshot.ts`；
- 旧设置、工作区、会话、Swarm、Workstream 和项目脑 JSON 存储及 `workstream:import-legacy` 渲染器入口；
- 仅为旧后端服务的测试和文档中的现行操作说明。

保留 `durable-file-write.ts`、`atomic-file-publication.ts`、`windows-directory-acl.ts`、`windows-retry-file-operations.ts`、Markdown Memory、Shared Space 正文和启动缓存。`scripts/check-architecture.mjs` 现在同时拒绝退休模块文件、退休文件名/标识符及旧导入 IPC 的回归；`tests/architecture-boundaries.test.mjs` 有对应门禁测试。

`<userData>` 由 `electron/app-identity.ts` 在读取任何数据和取得单实例锁之前确定：安装版为系统应用数据目录下的 `AhaStudio`（Windows `%APPDATA%\AhaStudio`，macOS `~/Library/Application Support/AhaStudio`，Linux `~/.config/AhaStudio`），开发态为 `AhaStudio-dev`；显式 `--user-data-dir` 或测试夹具先行的 `app.setPath('userData')` 优先。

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

### Memory 状态与崩溃恢复

- 整理移出的行、保留决定和待答提案按项目存入 `app-state.db` 的 `state_documents`（`memory:salvage:<projectId>`）。任务日志的补写时间存入同表的 `memory:journal`。Markdown 正文仍在文件中。日志先按日期和任务引用去重写入，成功后再推进时间，崩溃后可重复补写。
- 首次打开尚无 `memory:journal` 记录的可写 v1 Profile 时，只接收该 Profile 内原来仍在用的 `memory/salvage/<projectId>.json` 和 `memory/journal-state.json`。若原写入在替换过程中中断，正式文件缺失时读取同名的 `.aha-guarded` 原件。全部校验成功后在一个事务中写入，原件保留，之后不再用作状态来源。任一文件不可读或格式错误时不提交，提示修复后重试或恢复备份。不会访问 Profile 外已退役的存储。
- 整理移出或本人恢复行时，`file_operations` 同时保存文件哈希、历史收据和对应的 salvage 变更。发布前核对版本，待确认期间禁止其他操作覆盖该版本。先刷新临时文件，再用硬链接发布，尽可能同步目录（部分系统不支持），最后在同一事务中提交历史、salvage 和清除意图。`memory_history` 分页读取，不按时间或条数裁剪。
- 启动核对时，文件与写后内容一致就补记收据，与写前内容一致就放弃未生效的操作。两者均不匹配时逐文件询问，默认“继续暂停”，下次启动再问，期间备份标为不完整。“保留现状并恢复写入”只放弃对应未确认操作，不改文件、不补记成功。确认期间文件又变化则维持暂停。

## 2. 启动、诊断与恢复

`electron/persistence/profile-startup.ts` 在不使用 SQLite 的主进程中读取 Profile 自身描述、数据库文件头（含 `user_version`）和备份清单，输出诊断，不创建或修复目录。`main.ts` 用原生对话框串起恢复动作，所有改变数据的确认默认按钮为“取消”。

- **空 Profile**：只显示“新建工作区 / 从备份恢复… / 退出”。在用户明确选择前不创建数据库。全部文件丢失与首次安装无法可靠区分，因此始终提供显式“选择已有备份”入口，不声称能自动辨别。
- **已初始化 V3 Profile 缺库**：与空 Profile 分开处理。`app-state.db` 或 `runtime.db` 任一缺失都报 `MISSING`，拒绝启动，不创建空库、不覆盖另一库；缺 `profile.json` 或目录有不明内容同样拒绝初始化。
- **损坏、权限、锁、磁盘满、I/O、格式不兼容**：分类显示原因，保留原数据库、WAL/SHM 和诊断信息，提供重试、恢复、打开数据目录或导出诊断；不静默删除、不用旧 JSON 或空库兜底。
- **打开数据库后加载失败**：包括工作区布局、记忆恢复、交付记录或工作流加载失败。停止已启动的服务并关闭 Profile 后，提供重试、从备份恢复、打开目录和导出诊断。重试或恢复成功会重启应用，避免在原进程重复注册 IPC 或启动服务。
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
- 外部改动和待处理意图冲突时，选择“保留现状并恢复写入”，外部改动保留，下一份备份完整；
- 工作区布局损坏但 `quick_check` 仍通过时，启动恢复对话框能从备份恢复，应用重启后搜索可用，保留损坏的原目录；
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

Windows 另运行 `node scripts/sqlite-p1-smoke.mjs`、`node scripts/sqlite-p5-smoke.mjs` 与上面的 packaged smoke。PowerShell 直接启动 GUI 子系统 Electron 不会等待测试进程，双运行时复验需用 Node `spawnSync` 等待并检查退出码（本次使用临时 wrapper，参数与上面相同）。P6 专测当前为 22 项（含第 7 节的 7 项复核回归）。第一轮复核修复后最终复测（Windows）：`npm run typecheck`、`npm run build` 通过；`npm test` 共 1051 项，1045 通过、0 失败、6 跳过；上述 SQLite 集合在 Node 26.12.1 与 Electron 45.3.1（Node 24.22.2）下各 156/156 通过；重新打包 Windows `dir` 包后 `node scripts/sqlite-p6-packaged-smoke.mjs` 通过。

`docs/sqlite-p0.md`–`docs/sqlite-p5.md` 记录各阶段当时的设计和预览路径；其中 `sqlite-preview`、旧 JSON 只读导入、`AtomicSnapshotWriter`、`VersionedSnapshotRepository` 等描述均已被本阶段取代，不是现行操作指引。`docs/workstream-swarm-unification.md`、`swarm-v2-architecture.md`、`project-brain-v1-design.md` 及 orchestration roadmap 中的同类内容同样是历史设计记录；现行规则以本文件、P0–P5 的 SQLite 实现和 `AGENTS.md` 的 P6 段落为准。旧文件本身不因此获得任何读取或迁移权限。

## 7. 第一轮独立复核修复记录

基于 `02c9e4b` 的独立复核发现 7 项问题，均已修复；`tests/sqlite-p6.test.mjs` 新增 7 项回归用例，修复前在同一构建方式下 7/7 失败，修复后通过。

| 编号 | 问题 | 修复 | 回归用例 |
| --- | --- | --- | --- |
| C1 | `Profile.rollbackUpgrade()` 不拒绝 `upgrade.from > plan.target` 的升级，且忽略快照 `inspect` 结果；`inspectDb` 对更高版本跳过身份、完整性与表校验，旧版构建会移走 `v2→v3` 未完成升级的库，并用未经校验的 v2 快照写回 `ready`。 | 改动任何文件前要求 `upgrade.from <= plan.target`，且快照两库 `inspect(..., true) <= plan.target`，否则抛 `INCOMPATIBLE`，不产生任何文件副作用。 | v1 构建对 `v2→v3` 失败升级回滚报 `INCOMPATIBLE`、目录树不变；v2 构建可正常整组回滚到 v2。 |
| H1 | `applyPendingRestore()` 吞掉所有异常，截断的 `restore-pending.json` 被忽略后直接启动旧 Profile；失效标记指向不完整的 `.restore-*` 时，启动恢复里重新选择备份会被 `RESTORE_CONFLICT` 永久挡住。 | 只有 `ENOENT` 视为"没有待恢复"，其他读取/解析/校验错误抛 `INVALID_BACKUP`（启动归类为 `restore`）。关闭态的 `restoreAtStartup()` 先校验所选备份，再显式丢弃永远无法应用的标记（孤立的 `.restore-*` 由准备流程清除），然后准备并切换；运行期 `prepareRestore` 的互斥和 `RESTORE_CONFLICT` 不变。 | 截断标记启动失败为 `restore`/`INVALID_BACKUP`，之后可从备份恢复；指向不完整副本的标记可被启动恢复脱困，恢复后任务数据完整。 |
| H2 | `recoverAtStartup()` 回滚成功后返回 `retry`，同一新版程序立即对回滚好的旧库重跑同一失败升级。 | 新增 `rollbackUpgradeAtStartup()`：回滚后返回 `quit` 和提示文案（失败副本保留在 `upgrade/failed-*`，请用旧版本打开）；`main.ts` 弹窗后退出。 | 真实回滚后返回 `next: 'quit'` 及提示；`main.ts` 使用该决定。 |
| H3 | 无锁预检中，`isFuture()` 对 `upgrading` 且 `to > target` 直接返回只读，掩盖缺库。 | 预检先确认两库都存在，缺库时进入持锁检查并报 `MISSING`。 | 删除锁文件和 `runtime.db` 后打开报 `MISSING`，不创建空库。 |
| H4 | 回滚中途崩溃（库已移到 `failed-*`、快照未拷回）停在 `upgrading` 且缺库，被归为 `missing`，隐藏了"整组回滚到升级前"。 | `upgrading` 且 `to <= SCHEMA_VERSION`，或 `from <= SCHEMA_VERSION` 且升级前备份仍在 `upgrade/` 时，`MISSING` 也归为 `upgrade-failed`；更高版本的升级缺库、或缺少备份时仍为 `missing`。 | 模拟中途崩溃后归为 `upgrade-failed`，回滚完成且数据完整；分类边界单独断言。 |
| M1 | 客户端 `rollbackUpgrade()` 不监听 Worker `exit`、没有超时，Worker 异常退出后 `finally` 中的 `close` 请求永久挂起。 | 在途请求在 `exit` 时立即失败，已退出就跳过 `close`；关闭和退出等待有超时（默认 10 秒），超时后 `terminate()`。回滚本身不设超时，不会中途杀掉拷贝。 | Worker 收到请求即退出时立即报 `INTERNAL`；Worker 不响应 `close`、不退出时，200 ms 后被终止，原错误照常抛出。 |
| M2 | 升级步骤写连接没有确认 `synchronous=FULL`；`ready` 后清理 `upgrade/` 时不能容忍目录缺失；启动恢复按按钮文字查找备份，同一秒的两代备份会撞车。 | 步骤连接先调用 `configureWriter(db)`（WAL + `synchronous=FULL` 等设置校验）；清理时忽略 `ENOENT`；`main.ts` 改为按对话框按钮下标定位备份。 | 由现有升级、续升与恢复用例覆盖。 |

`tests/fixtures/sqlite-schema-v2.mjs` 增加仅用于测试的 `schemaV3`（v2 之上再加一步，可注入失败）和 `schemaPlan` 选择器。客户端 `rollbackUpgrade(directory, { closeTimeoutMs, worker })` 的第二个参数只用于测试注入，生产调用不传。

### 复验中发现的测试时序问题

全量复测时 `W2a: InterruptAgent ...` 和 `E2E star flow ...` 偶发失败。根因在测试：Runner 先持久化 `running`，再等一次 `flushWorkstreamDurable`，然后才把回合交给 driver。测试一看到 `running` 就中断、模拟断连或读回合内写入的文档，落在这段派发窗口时，回合尚未开始（中断返回 `via: 'none'`、丢弃排队消息，文档尚不存在）。这是 Runner 的既定行为（派发前的中断只取消派发），不是产品缺陷。

在 `flushWorkstreamDurable` 前注入 100 ms 延迟可稳定复现：修复前 3/3 失败，修复后 3/3 通过。修复只改测试的等待条件，改为等 driver 真正进入回合（`busy`/`hung`、回合内的首个写入或文档写入信号）。涉及 `tests/workstream-runtime-mcp.test.mjs`（InterruptAgent、人工接管、star flow）、`tests/driver-exit-confirmation.test.mjs` 和 `tests/workstream-swarm-git-e2e.test.mjs`。

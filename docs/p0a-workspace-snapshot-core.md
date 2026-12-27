# P0a 工作区探测、快照与项目记忆底座

[复审修订与当前边界](p-review-fixes.md) 更新了回滚、预览、权限、语音及证据规则。与早期实现记录冲突处以复审修订为准。

基于 `a53a6b9` 的 `feat/p0a-workspace-snapshot-core` 分支。本批次只接入底层能力；普通目录 Workstream/Swarm 调度、目录级 Agent 写锁和快照 UI 属于后续批次。

## 工作区探测

`inspectWorkspaceDirectory(cwd, { checkSelectable, userData })` 返回普通目录、已提交 Git 仓、未提交 Git 仓或结构化错误。Git 未安装时普通目录仍可使用；`dubious ownership`、权限故障和损坏仓不会降级。选目录检查拒绝系统根目录、家目录和应用数据目录。`workspace:inspect` 与显式 `git:init` 都由主窗安全 IPC 暴露；后者只有用户主动调用且探测确认普通目录、Git 可用时才写入 `.git`。

原有 `inspectGitRepo` 继续供 Git 专属路径使用，并对真正的 Git 错误返回失败。探测不写入所选目录。

## Schema v2

`upgrade.ts` 的 `to: 2` 步在现有 `BEGIN IMMEDIATE` 边界内迁移 `app-state.db` 和 `runtime.db`。Runtime 的 `workstream_repos`、`swarms`、`workstream_agents` 用新表、回填、删除旧表、重命名并重建索引和触发器。该步在事务开始前临时关闭当前连接的外键执行，在事务内执行 `foreign_key_check`，提交后恢复外键执行；既有行及引用保持完整。App State 增加项目种类与 `folder_root` 局部唯一索引，以及 `snapshot_workspaces`、`snapshot_records`、`snapshot_stat_cache`。Profile 启动前的整组备份和失败恢复沿用既有机制。

快照索引只通过 SQLite worker 的 `AppState` RPC 访问，主进程和快照模块不直接打开数据库。

## 快照存储与 API

对象位于 `<userData>/profiles/default/snapshots/objects/sha256/`，清单位于 `manifests/<workspaceId>/`。快照扫描使用异步流，内容对象由 SHA-256 寻址；清单中的相对路径不允许遍历。单文件 32 MiB、单扫描 20,000 文件、对象库 2 GiB。超限单文件列为 `skippedLarge`；快照支持空 `v0`。`mtimeNs` 和 size 的缓存保存在 SQLite，纳秒值以 64 位整数存储。

`.git`、构建产物、依赖目录及常见凭据文件强制忽略，同时读取已有 `.gitignore` 和 `.ahaignore`。九个 `snapshots:*` 主窗 strict IPC 命令提供列表、创建、状态、Diff、只读文件、恢复、置顶和两阶段回收。恢复前默认保存 `pre-restore` 内容快照；恢复只删除最新快照追踪且目标快照缺失的文件，并在每次写入前拒绝符号链接路径。置顶记录和 7 天宽限期内的对象不回收。

## 项目记忆

`MemoryProjects.bind` 现在以普通文件夹或 Git 仓定位项目。普通目录的子目录匹配最长已登记父目录，主进程还提供 Workstream 文件夹根目录解析。用户后来显式初始化 Git 时，同一项目记录原地更新 `common_dir` 和 `identity`，保持 `projectId` 与 Profile 内 `MEMORY.md`、主题文件和历史不变。

## 验收

新增 `workspace-inspect.test.mjs`、`sqlite-v2-upgrade.test.mjs`、`workspace-snapshots.test.mjs`、`memory-folder-projects.test.mjs`，只使用临时合成目录和 Profile。运行 `npm run typecheck`、`npm run test:fast`，以及独立 v1→v2、Git 兼容和快照恢复用例。

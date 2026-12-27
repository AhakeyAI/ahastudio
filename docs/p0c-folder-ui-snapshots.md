# 普通目录与版本快照

新建对话、快速开始和 Workstream 按选中的目录逐项调用 `workspace.inspect({ cwd, checkSelectable: true })`。目录探测不写入工作区。未选择、检查中、不可访问或受限的目录均不能创建 Workstream。CLI 就绪、权限和只读状态仍独立检查。遇到 Git 所有权异常时，用户可在核实所有者后复制指定目录的修复命令。应用不会执行该命令。

| 目录 | 项目视图初始工具 | Workstream 初始工具 | 启动器与写入方式 |
| --- | --- | --- | --- |
| 普通文件夹、空 Git 仓 | 快照、文件、记忆，激活快照 | 代理、任务、关系图、设置，激活代理 | 可打开快照、文件、记忆。隐藏变更和工作树。可写成员按真实目录排队 |
| 已有提交的 Git 仓库 | 变更、文件、记忆 | 代理、任务、关系图、设置 | 保留变更、工作树与 Git 交付。可选快照 |

右侧面板跟随当前 Workstream 的匹配目录，未匹配时使用首个项目根。项目视图跟随当前窗格或所选目录。仅在普通目录且 Git 可用时显示初始化入口，二次确认后调用 `git.init({ cwd })`。首次提交后刷新探测即可解锁 Git 工具。选择目录、创建 Workstream、查看快照和写入项目记忆均不会在项目中初始化 Git 或放置应用元数据。

## 接口与状态

- 主窗口通过 `workspace.registerRoots({ roots })` 更新侧栏项目根，最多 500 项。宿主在检查受限路径和符号链接后比较规范路径。`{ kind: 'workspace', id: rootPath }` 记忆目标只接受已登记的根或 Workstream 根。会话子目录选择最长匹配根。原地初始化 Git 后沿用项目 ID 和已有记忆。
- `window.vibeMeet.snapshots` 通过主窗口授权和严格参数校验访问快照。所有操作都带 `cwd`。失败返回 `ok: false`、错误信息及可用的错误码。界面用 `snapshots-client.ts` 统一处理失败。
- `list` 取最近 500 条记录，置顶项优先展示。`create` 保存可选备注。`status` 返回 `baseSnapshotId` 和当前文件变化。`diff` 使用 `fromSnapshotId` 和 `toSnapshotId`，起点为 null 时从空清单开始，终点可为 working。指定相对路径时提供单文件差异，二进制文件显示提示。`readFile` 读取快照内文件。
- `snapshot-diff` 的身份包含目录、两个版本和文件路径。右侧、主舞台、分屏沿用 PanelPreview 和 UnifiedDiffView 的选区发送方式，保留旧 file、diff 布局解析。
- `restore` 必须经界面确认，传入 `backupCurrentFirst: true`。整库恢复成功后将目标设为活动基线，单文件恢复传入 `paths` 并保留原基线。基线存于应用数据库的 `snapshot:active:<workspaceId>`，旧数据回退到最新记录。恢复到空版本后状态干净。保护快照不抢占基线，反悔使用返回的 `backupSnapshotId`。已有相同内容时复用原记录并保留其触发源，面板标出本次保护版本。
- 任意层级的 Office 临时锁文件 `~$*` 不进入清单、状态和差异，恢复时跳过。`pin` 保留指定历史。`reclaimPreview` 生成目录限定的令牌，确认后由 `reclaimConfirm` 回收超过七天的未置顶历史和符合条件的孤立对象，保留活动基线。
- 后台写者等待时，成员卡和公告板展示排队及当前持锁人。直接对话遇到写锁即时拒绝，可在释放后重试。恢复和回收确认遇到 `workspace_write_locked` 时提示等待。直接对话按驱动复用退出监听，已结束回合从待结算集合移除。Workstream 和 Swarm 的回合后快照失败会在公告板显示固定提示，避免泄露原始错误和路径。

进一步参见 [快照底座](p0a-workspace-snapshot-core.md)、[写锁与异常退出](p0b-shared-folder-runtime.md) 和 [验收记录](p0c-implementation-report.md)。

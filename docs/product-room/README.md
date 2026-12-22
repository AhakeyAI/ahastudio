# AhaStudio 产品讨论室 · 开发框架与验收设计

**V3.4　｜　源码基线 cc26eac　｜　完整 C 批次代码审查阻塞已清零，当前 P1 进行中（真机体验热修收口），随后推进 M / D1 / D2**

打开项目，直接进入围绕一份产物的讨论室。用户与主 Agent 讨论，可以点名成员、查看依据、切换版本。按产品负责人最新拍板（**D-08**，2026-12-22 事项 26 修订），**用户绑定目录项目（`p-*`，含空项目与已有产物项目，目录有效态）中，主助手在绑定项目工作区（`product.folder`）内具备写文件与本地命令的直接执行权限（`workspace-write` 沙箱、免逐次弹窗），并仅对用户绑定项目工作区放开联网（`networkAccess=true`）与网络搜索（`web_search` 可用）以支持外部资料调研与按需装包，同时取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录），项目指定目录外保持只读访问权限**，改写后自动重捕不可变版本快照并刷新预览；**网页预览安全策略保持现行离线/无外链 CDN/无第三方 npm 包构建边界不变**（外链 CDN 与用户自带第三方 npm/Vite 依赖预览留待 D2 `trusted-web` 阶段重评）；**内置演示房（`web` / `desktop` / `d-*`）与绑定目录失效态继续保持离线且严格只读**，绝不指向应用自身源码仓库。原 C1 方案确认与 C2 隔离副本写回代码审查阻塞已清零，现转为历史兼容与可选只读审查/存储回收能力，不再作为用户绑定项目的强制主路径。当前 **P1 进行中（真机体验热修收口，对齐[产品说明文档 V1.3](product-spec.md)）**，随后推进 M / D1 / D2。

本文是独立副本的现行设计。**文中严格区分“当前代码已实现行为”与“P1 收口及后续批次开发与验收要求”**；现行代码行为以本仓库源码与测试为准，历史方案用于追溯。产品定位与产物定义见[产品说明文档 V1.3](product-spec.md)，协议入口见[生成的 IPC 表](ipc.md)，操作步骤见[讨论室使用说明](../../room-a/README.md)。

## 01　版本基线与开发决策

旧副本在 `7ffec77` 基础上加入了 `e453a8a` 的讨论室。以用户提供的本地 `Aha-studio-base` 的 `cc26eac` 为目标，将共同祖先之后 166 个提交、485 个文件的差异合入独立分支 `feat/product-room-a`。本地合并提交为 `f023781`。讨论室后续适配、合并前已有的本地改动和本设计随当前工作区交付，单独检出该合并提交不包含完整的 C1。应用自身源码仓库与内置演示房均不承担助手写入；用户绑定的项目工作区按 D-08 沙箱边界由助手受控直接操作。

| 议题 | 现行决定 | 边界 |
| --- | --- | --- |
| 产品入口 | 项目 → 产物讨论室 → 话题。主 Agent 默认接话，点头像、@ 或明确点名可干预 | 普通单 Agent 与 Workstream 是后台能力。原工作台仍可独立启动 |
| 项目入口演进（P1 进行中·真机体验热修收口，对齐[产品说明文档 V1.3](product-spec.md)） | **基础入口与工作区直写已接入，本轮 P1 进行真机体验热修收口**：新建项目必填本地文件夹（原生选择器开启 `createDirectory` 支持现场新建）并与项目严格 1:1 绑定；分支 A 识别可视化产物必选后首屏直达；分支 B 明确告知「未识别到有效产物」、建项/打开瞬间零自动写入、居中主对话流由助手直接生成首个产物并自动切屏；全项目产物默认开启自动关联源码 | 本轮 P1 热修最小收口覆盖工作区联网/搜索与临时目录修复、默认 `medium` 推理与超时续期/一键解锁、`onTimeline` 实时进度、空项目上下文/提示词边界与格式校验放宽、`promoteFirstArtifact`/`refreshActiveArtifact` 显式报错去空转、`preflight.ts`/`versions.ts`/`plan-check.mjs` 预检误杀修复（详见第 09 节） |
| Agent 与工具（D-08） | **用户绑定项目（`p-*`，目录有效态）**：主助手以绑定目录 `product.folder` 为 `cwd`，使用 `executionScope=sandboxed-worker` + `permissionMode=full-access`（映射为 `sandbox=workspace-write, approvalPolicy=never`），免逐次弹窗直接执行项目内文件新建/修改/删除与本地构建/脚本命令；**仅对用户绑定项目工作区放开联网（`networkAccess=true`）与网络搜索（`web_search` 可用）**以支持外部资料调研与按需装包，并**取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录）**避免阻塞 `bash`/`zsh` heredoc 与常用脚本；同时保留 `aha_focus` 与 `room_focus` / `room_find_evidence` / `room_read_evidence` 视觉取证工具；**内置演示房（`web` / `desktop` / `d-*`）与绑定目录失效态**：保持离线（禁用联网与 `web_search`）且严格只读与独立临时目录 | 项目指定目录外仅保留只读访问权限，**严禁默认使用无沙箱全机写权限（`danger-full-access`）**；解除 `roomTools` 与 `visualOnly`/`readOnly` 的硬耦合；多成员协作仍按项目串行写锁（或仅主助手可写、协作成员只读）防止并发踩踏；内置演示房绝不指向应用自身源码仓库 |
| 预览与刷新 | Web 与已适配的 AhaStudio 工作台使用同一窗口内的 WebContentsView。用户绑定项目在助手写盘/回合结束或目录变化后，自动按持久化 `product.entry` 重捕不可变快照并无弹窗刷新预览；**网页预览安全策略保持现行离线、无外链 CDN、无第三方 npm 包构建边界不变** | 对比版本仅运行隔离渲染层。版本下拉框继续保留历史快照与对比点回看对比。外链 CDN 与用户自带第三方 npm / Vite 依赖预览留待 D2 `trusted-web` 阶段重评；外部 Electron、主进程热替换、任意 CDP 附着不在本阶段 |
| 版本 | 快照清单及文件字节的 SHA-256 是唯一内容基线。对比点单独引用该基线 | 每次自动刷新或显式更新均留存不可变快照并同步 `latest` / `lastKey` / `bindingHash`；对象库与 R1 空间回收机制继续有效 |
| 存储 | 两个独立 SQLite Profile 共用同一套 worker 实现。工作台与讨论室各有一个写入者 | 讨论室主数据进入 app-state.db，Workstream 运行态进入 runtime.db，图片和版本为文件资产 |
| 语音 | 第一阶段验证 macOS，本机中文优先，讯飞由用户单独启用，系统 Tingting 播报 | 无本机模型或授权时可用文字。此处不承诺 Windows、Linux 语音等价 |
| 修改与历史兼容 | 用户绑定项目以 D-08 工作区沙箱直写 + 自动快照刷新为主路径；原 C1 方案确认与 C2 隔离副本写回保留历史兼容、可选只读审查回看与 R1 存储回收能力，不再作为用户绑定项目的强制主路径 | 不得因原目录发生修改或助手写入而误阻断工作区直写主流程；内置演示房仍维持只读，不得改写应用源码仓库 |

**当前状态（2026-12-22）：完整 C 批次代码审查阻塞已清零；P1 进行中（真机体验热修收口，见第 09 节）。**

## 02　新版能力在哪里生效

| 上游能力 | 本次接入点 | 对讨论室的影响 |
| --- | --- | --- |
| SQLite P0–P6、备份、搜索 | [Profile 启动](../../electron/persistence/profile-startup.ts)、[SQLite 客户端](../../electron/persistence/sqlite/client.ts)、[讨论室状态](../../electron/product-room/documents.ts) | 讨论室使用独占锁、版本检查、冲突检测和关闭等待。工作台全局搜索、备份和恢复仍只覆盖工作台自身 |
| Workstream 与 Swarm | [主进程](../../electron/main.ts)、[WorkstreamStore](../../electron/workstream/workstream-store.ts)、[讨论室调度](../../electron/product-room/team-runtime.ts) | 复用新任务、成员、看板、共享文档和异常状态。常规编排的唤醒、额度、任务依赖和托管执行由工作台服务负责，视觉通道保持独立 |
| Git Workflow 2.0 | [交付规则](../adr-d7-1-managed-git-delivery.md)、[面板适配](../../room-a/panel-data.mjs) | 工作台保留托管 Git 能力。讨论室面板只读展示 Changes 和 Worktrees，用户绑定项目直写后自动重捕快照并同步可见文件与变更状态；历史 C2 复用锁、指纹和回执 |
| Auto Memory | [项目绑定](../../electron/project-brain/memory-projects.ts)、[工作台记忆](../../electron/project-brain/auto-memory.ts)、[关联信息](../../room-a/activities.jsx) | 新增 Memory 页签。显示当前话题固定问答与本工作台 Profile 中已登记的同一 Git 仓库项目记忆。读取不注册项目，不创建记忆文件，不显示个人层，不自动附给模型 |
| 本机 CLI 管理 | [工具发现](../../electron/local-tools/service.ts)、[Codex 驱动](../../electron/orchestration/codex-app-server-pilot.ts) | 驱动按新版工具中心找到用户选择的程序和启动参数。保留结构化输出与视觉取证工具，并在用户绑定项目目录有效态下通过 `workspace-write` 沙箱放开工作区读写与命令执行。设备页同步显示工具中心的自动发现或手动选择状态 |
| 品牌、首次使用、更新 | [应用标识](../../electron/app-identity.ts)、[路径](../../electron/app-paths.ts)、[设置窗口](../../electron/ipc/settings-window.ts) | 使用 AhaStudio 标识和新版五项设置。讨论室专用空工作台自动初始化，跳过工作台首次引导。开发版不做真实升级验证 |
| 新界面与评测 | [工作台](../../src/components/workspace/WorkspaceStage.tsx)、[评测脚本](../../scripts/workstream-eval.mjs) | 保留工作台分屏、活动中心、待办和新版会话视图。真实 CLI 编排评测需另行选用，常规回归不消耗模型额度 |

### 主进程装配

```text
room-a/start.mjs
  ├─ boot.mjs 或 qa-host.mjs → 注册 FrameFactory 与 RoomLifecycle
  └─ electron/main.ts → 单实例锁 → 工作台 Profile → 常规服务
       ├─ default   → WorkstreamService、Swarm、Auto Memory、工具与更新
       └─ prepare   → discussion Profile → Catalog + History + Team
            └─ BrowserWindow
                 ├─ 讨论室主框架 → 专用 preload 与受限 IPC
                 ├─ Web / Electron 产物 → 独立 WebContentsView
                 └─ 浮层和只读关联信息 → 显示状态与转发用户操作
```

普通桌面启动没有注册讨论室工厂，保留上游启动流程。内嵌时，原生窗口负责系统对话框、任务栏和聚焦，工作台子视图的 webContents 才是工作台 IPC 的身份。设置子视图有单独身份。只有可信工作台当前版本使用原版 preload。历史版本、导入项目和浮层都不能冒用工作台权限。

保留 `room-a/` 作为启动、视图、音频、传输与自动验收适配层。目录、状态、证据、场景、队列和团队已移入 [electron/product-room](../../electron/product-room/)。正式工作台内的统一 ProductRoomStage 仍为后续界面整合项。新业务协议与执行逻辑只接受类型检查覆盖的实现，边界由 [check-architecture](../../scripts/check-architecture.mjs) 约束。

## 03　身份、版本与隔离

```text
Project 1 ── N Artifact ── 1 Room ── 1 Workstream ── N Member
                             ├─ N Conversation ── N Turn ── N Job
                             ├─ N ViewKey ── 1 Build ── N Evidence
                             └─ N Change ── N Revision ── N Execution（规划）
```

| 领域字段 | 当前对应值 | 校验职责 |
| --- | --- | --- |
| projectId | catalog.projects[].id | 同项目可有多份产物。当前 C 批次允许不同项目导入相同来源；自 P1 起改为项目与本地文件夹严格 1:1 绑定且 `projectId` 独立于目录路径（详见第 09 节） |
| artifactId、roomId | product.id，现阶段一对一，相同值 | 产品入口、成员、归档和同意设置的隔离键。旧壳 active、history.kind 对应这个值 |
| conversationId | History 中的话题 UUID | 旧壳 state.roomId 和请求 roomId 实际传话题 ID。主进程先校验当前产物再核对话题，禁止直接拿去查询 Workstream |
| workstreamId、memberId | product.ws、members[handle].id | 从已校验的目录解析，模型和界面不能指定任意工作流 |
| turnId、jobId、taskId、revision | 用户轮次、成员子任务、工作流任务、任务修订 | 干预需指向同一成员和任务。新轮用 turnId 串联 traceId，不能充当权限凭证 |
| runId、documentId、viewKey、buildId | 进程、文档、视图键、64 位内容摘要 | 同一构建可以有多个对比点。对比点 UUID 不作内容摘要 |
| focusRef、targetId | focus.token、候选 ID 或 selection | 仅在当前选区内有效，模型不能返回任意脚本或选择器 |
| changeId、revision、executionId、mutationId | [变更契约](../../electron/product-room/changes.ts) 中的变更、版本、尝试与幂等身份 | 供历史兼容的 C1/C2 方案核对与隔离执行使用；用户绑定项目默认走 D-08 工作区沙箱直写，按项目串行写锁（或仅主助手可写、协作成员只读）防止多成员并发踩踏 |

[ProductRoomService](../../electron/product-room/service.ts) 按产物串行执行短命令。切房、切版、现场失效会使旧令牌失效。模型长任务与长耗时预检（如 `checkWeb`）在队列外运行，停止和干预仍能到达。迟到结果保存在原话题，重新进入同一产物也要匹配生成序号、文档、视图与选区才能高亮和播报。面板读取在异步请求前后各核一次范围。

## 04　SQLite、历史迁入与恢复

```text
.room-a/
  local/embedded/
    profiles/default/        工作台 app-state.db、runtime.db、可重建搜索索引
    profiles/discussion/     讨论室 app-state.db、runtime.db
      products/images/       按摘要索引的选区图
      products/coordination/ 共享文档文件
      products/rooms/        每房独立的编排元数据与内置演示房只读目录
    runtime/                 浏览器会话、工具配置、临时 Agent 工作目录
    product-rooms-v2/         旧讨论室原件，仅首次迁入时读取指定文件
  versions/                  不可变快照、对比点、示例工作副本
```

**为什么要分两个 Profile。** 新版 WorkstreamStore.load 会恢复所在数据库的运行任务，普通工作台还会同步自主级别和启动常规 Agent。将同一 runtime.db 交给两个 Store 会造成重复恢复和权限混用。讨论室由 Catalog 独占自己的 SQLite worker，使用同一版编排接口，按房间类型区分权限上限：内置演示房（`web` / `desktop` / `d-*`）与绑定目录失效态显式锁定只读和离线（禁用联网与 `web_search`）；用户绑定目录项目（`p-*`，目录有效态）主助手按 D-08 授予限定于 `product.folder` 内的 `workspace-write` 沙箱执行权限，放开联网（`networkAccess=true`）与网络搜索（`web_search` 可用）并取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录），项目指定目录外仅保留只读访问，不挂载通用工作台编排控制面。调用模型服务所需的传输独立于 Agent 的工具网络权限。

- [状态仓库](../../electron/persistence/sqlite/app-state.ts) 用 state_documents 的 product-rooms 域保存版本和修订，state_document_parts 按 catalog、preferences、话题 UUID 分行。每批写入在同一事务中核对旧修订，仅更新脏记录。当前按话题整体保存，长话题的事件分段与按需加载在 D2 评估。
- [目录](../../electron/product-room/catalog.ts) 保留 v1 结构，[话题](../../electron/product-room/history.ts) 保留 v2 结构，场景使用 v1。目录和话题提交前等待任务持久化。跨库没有原子提交保证。运行态异常要停止新任务并对账，送达未知的轮次不自动重发。
- 旧资料只接收讨论室自己的 catalog、preferences、UUID 话题以及哈希一致的引用图片。首次创建新目录时保留项目、产物、话题、问答、固定项、邀请成员和源码偏好。重新建立工作流与成员 ID（内置演示房保持只读，用户绑定项目按 D-08 校验绑定目录权限），清除旧线程的可续用状态和待派发信息。旧任务和旧看板不当成新任务续跑。新库已有目录时不再导入。
- 不读取、转换或删除上游 P6 已停用的旧工作台 JSON 存储。旧工作台配置、登录凭据和业务记录不会随讨论室迁移。缺失的截图仅失去预览，格式超前、引用路径异常或哈希不符时不能静默覆写。
- 退出先停止接收新状态请求，等待已接收的 IPC，取消录音和模型任务，等待状态队列和两个 Profile 正常关闭。应用异常退出后保留待核对状态。启动失败应先检查磁盘、目录锁和 Profile 版本，禁止以删除数据库作为修复手段。讨论室目录打开失败时，直接提示 discussion 路径并退出，避免误用工作台的恢复入口。
- 工作台的单独备份不含 discussion 和 versions。完整备份须在正常退出后同时保留两个 Profile、版本与图片。旧目录单独保留，不受新话题删除操作影响。截图默认 30 天，可选关闭、7 天或 90 天。

## 05　每轮怎样获取上下文

1. **用户消息**记录问题原话、话题、时间、附件索引与明确引用。历史以用户问题、成员答复和状态展示，不展示重复拼接的系统提示。
2. **选区与证据**按当前 buildId 索引。先看文件行范围、组件调试坐标与唯一文本，再追踪事件、处理函数、样式和 IPC。样例专用扩展放在 evidence-adapters.ts。无定位依据时标明候选或请求补充，不声称任意位图都能定位。
3. **会话与增量**由 [SourceContextManager](../../electron/product-room/source-context.ts) 和 [本轮规划器](../../electron/product-room/context.ts) 判断。源码开关是产品范围上限：**自 P1 起按[产品说明文档 V1.3](product-spec.md) D-06 统一为所有项目产物默认开启自动关联源码**（保留用户手动关闭开关且关闭后严格拒绝新源码读取，并继续维持凭据过滤、路径白名单、符号链接与敏感黑名单拦截等全部既有安全底线）。普通轮按需发送，纯视觉问题可跳过。已确认送达的同版本证据可复用，换版分别保留会话。引用过往建议带上来源，跨版引用不能用作当前源码。
4. **模型回复与事件**分开保存 answer、say、references、targetId、任务状态和分工建议。解析后再验证成员、选区和已读证据。模型可以建议派工，确认分工后才实际创建任务。语音歧义、并列称呼、冲突对象保留为待确认输入。

> “按刚才的建议改”在当前有效线程中可以引用前文。若换了线程或版本，需要明确引用或恢复摘要。旧建议缺失或有歧义时，先复述目标并请求澄清。

主线程按上报占用 78% 尝试压缩，压缩后仍达 85% 时换线程。无可靠用量时使用本地估算。常规与实现类初始附证目标约 2,000 / 4,800 个字符，工具总返回预算分别约 5,400 / 12,000 个字符。总窗口还包括模型端历史、图片和输出约束。最多 6 名成员，空闲子会话池默认保留 2 个、60 秒过期，按工作流、产物、话题、成员、线程、构建和源码策略分隔。

讨论室保留 `room_focus`、`room_find_evidence`、`room_read_evidence` 视觉取证工具与 `aha_focus` 上下文，并按 **D-08** 解耦 `roomTools` 与 `visualOnly`/`readOnly` 的硬绑定：在用户绑定项目（`p-*`，目录有效态）中，主助手可在同一会话中兼顾视觉选区定位与 `workspace-write` 沙箱内的文件读写、本地构建、脚本执行、联网（`networkAccess=true`）与网络搜索（`web_search` 可用），取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录）并取消对 `turn/diff/updated` 非空的拒收限制（项目指定目录外仅保留只读访问）；空项目可写态不再注入 `sourceAccess=false`，并放宽可写回合的严格 JSON 字数/格式强校验以降低对共享 Codex 线程的干扰；在内置演示房（`web` / `desktop` / `d-*`）与绑定目录失效态下，仍保持离线、严格只读与禁用执行工具。更换驱动前需验证图片、结构化回复、限定工具、沙箱边界、恢复和中断。

## 06　预览、安全与场景恢复

[启动入口](../../room-a/start.mjs) 先归档可信工作台，再打开本地服务。工作台当前预览使用本次仓库的 Git 跟踪文件。原 B2 的 desktop/source 保留，cc26eac 使用独立的 desktop/source-cc26eac 目录。Web 示例仍用 web/source。已有工作目录不会被启动程序重写。用户绑定项目在助手直写或目录内容变化后，按持久化的 `product.entry` 自动重捕不可变版本快照并无弹窗刷新预览，旧版本与对比点继续保留在版本下拉框以便双向回看对比（不回退 Git）。内置演示房保持只读，不向仓库源码写入。

| 运行模式 | 允许范围 | 失败处理 |
| --- | --- | --- |
| 当前内置 Web | 含受支持 HTML 入口（`index.html` 或选定/晋升的 `product.entry`，支持 `.html`/`.htm` 及根目录/`src`/`assets`/`public`/`js`/`css`/`styles`/`components`/`pages`/`static` 静态资源子目录）的静态或极简 Vite / React 入口。最多 3,000 文件、单文件 16 MB、共 80 MB。**网页预览安全策略保持现行离线、无外链 CDN、无第三方 npm 包构建边界不变**（宿主内置依赖转换、TS 类型检查降级为非阻断告警、渲染探针兼容可见 DOM/Canvas/SVG/Img 页）；用户绑定项目工作区助手可按 D-08 联网调研与按需装包，但网页预览仍通过不可变离线快照隔离渲染 | 缺插件、外链 CDN、第三方 npm 依赖、后端或路由时显式展示真实构建/预检原因（不静默吞错）；快照预检失败时保留当前可用预览或空项目提示，外链 CDN 与用户自带第三方 npm/Vite 依赖预览留待 D2 `trusted-web` 阶段重评 |
| 规划中的 trusted-web（D2） | 用户单独确认启动命令、依赖锁文件、环境、网络与测试数据范围；**外链 CDN 与用户自带第三方 npm / Vite 依赖的预览支持留待本阶段重评**。干净临时目录、独立回环端口、限时就绪探测和进程树回收 | 配置摘要变更需重新信任。缺少隔离条件时只允许内置离线预览模式或静态审阅 |
| 当前适配的 Electron | 主窗口内保留工作台真实交互，旧版和副本仅恢复前端 | 涉及主进程、preload、IPC 或真实服务时不签发验收成功，需另行启动验证 |

[探针](../../room-a/probe.js) 在隔离世界读取元素。宿主校验候选、坐标、文档身份和截图前后测量，密码、敏感标记、疑似凭据或采集期间页面发生变化时拒绝不可靠的画面。自动源码片段在截断前检查凭据，拒绝命中的行段。检测无法覆盖所有业务隐私。用户主动加入的附件单独计入发送范围，不受自动源码开关控制。

[场景适配器](../../electron/product-room/scene-adapter.ts) 通过宿主确认身份和版本，限定 `captureState` 与 `restoreState` 的结构。通用适配只保存滚动与定位，票务适配允许票数 1–6，工作台适配仅允许已知标签值。采集和恢复默认分别限时 1.6 秒和 2 秒。带真实权限的工作台不自动回放打开弹窗的点击。无法确定位置就提示手动重选，不自动提交表单。新增项目适配需要版本、字段白名单、额外脱敏规则和失败测试，网页不能注册可执行权限。

## 07　C1 单主 Agent 方案确认

> **V3.3 定位说明（对齐 D-08）**：自 V3.3 起，用户绑定项目（`p-*`）默认采用 D-08 工作区沙箱直写 + 自动快照刷新主链路；原 C1 方案确认与第 08 节 C2 隔离副本写回**不再作为用户绑定项目的强制主路径**，保留作为历史兼容、可选只读方案审查/回看与 R1 存储回收能力，且**不得因原目录已发生修改或助手写入而误阻断工作区直写主流程**。以下保留 C1 已完成实现的完整契约与历史验收记录。

**当前进度**　Web 可从选区生成、预检、修订、确认和回看方案。工作台渲染层方案安排在 D1。

**C2a 前置（本轮）**　话题 schema 对已确认方案按实际持久化字段校验，并保留未来扩展字段；旧话题可没有 `proposals`。损坏的确认记录会阻止话题回读并保留原件，不能当成空记录覆盖。退出先中止方案生成，再等待在途生成、确认保存、任务取消与资源释放结束，最后关闭 catalog。此处仍无原生授权、WAL 或受控写入；真机 Codex 原文读取需独立验收。

### 实现入口与数据流

| 环节 | 入口 | 关键约束 |
| --- | --- | --- |
| 请求与预览 | [侧栏](../../room-a/plan-ui.js)、[协议](../../electron/product-room/commands.ts) | plan-preview 返回本地范围。明确点击发送才启动模型，普通聊天和语音同意都不能确认 |
| 主 Agent | [方案会话](../../room-a/plans.mjs)、[会话驱动](../../room-a/agent.mjs) | 每版使用独立的只读线程和本房主 Agent 任务。建议摘要只取同版本、非控制记录的有效主回答；有 jobs 时不回退到轮次回答。带入目标、已补充的要求和可选诊断。文件选区不发截图。每版最多 32 段，按需读取或用户核对后直接附原文 |
| 候选 | [字节替换与任务校验](../../electron/product-room/proposal.ts) | 只接受已实际读取的范围。新建只支持用户勾选后在自有 Web 根或 src 子目录预留一个 room-change.css；分配与冻结都按 Unicode 归一化、小写及目录前缀检查碰撞。禁止输入任意路径 |
| 构建 | [独立 Node 预检](../../electron/product-room/preflight.ts) | 内存快照，esbuild 和 TypeScript，不加载用户插件和构建脚本。受限入口支持本地文件和内置 React 依赖。不能替代项目原生发布构建 |
| 探针 | [无 preload 的隔离窗口](../../room-a/plan-check.mjs) | 每次独立临时浏览器分区，拒绝外部资源、弹窗、下载和权限。票务样例检验 1、2、3、6 张及确认提示。自有页面只检查基础渲染，业务验收步骤由用户另行核对 |
| 确认 | [宿主](../../room-a/host.mjs)、[摘要](../../electron/product-room/changes.ts) | 确认按产物串行；保存前核对话题对象身份、选区、版本、任务与修订。保存成功后仅清理对应草案；失败时恢复话题 proposals 并保留草案供核对。SQLite 话题的 proposals 保存确认快照、差异、报告和时间。旧记录只读，未确认内容仅驻留内存 |

### 方案生成规则

1. **锁定请求。** 用 changeScope 绑定项目、产物、话题、工作流、成员、任务修订、进程、文档、视图、内容哈希、焦点、生成序号和源码授权版本。只接受主 Agent 在当前状态下产生的候选。源码未获授权时保留产品级建议。
2. **建立原文范围表。** [source-ranges.ts](../../electron/product-room/source-ranges.ts) 只接受本轮目录内唯一的证据 ID。宿主存储 file、buildId、fileDigest、行号、startByte、endByte、sourceDigest。行号从 1 开始，字节范围为左闭右开。保留空格、缩进、CRLF、末尾换行与未改动的 BOM。仅允许限定的 UTF-8 源码。原文总预算 12,000 字节，最多 8 次调用，每次至多 4 个 ID。
3. **验证模型通道。** 优先复用现有只读工具，按 turnKey 重新核验当前授权、线程、版本和焦点。真实驱动测试应只使用合成样例并单独计费。若工具不可用，宿主预览带范围 ID 的精确原文块，用户确认后发送。摘要不能拿来直接替换。
4. **生成候选。** 模型只能返回 `replace(rangeId, replacement)` 和 `create(slotId, content)`。新建路径由宿主在批准的目录和文件类型中预分配且必须不存在。拒绝路径穿越、大小写碰撞、符号链接、秘密文件、重叠区间、删除、重命名和任意命令。候选上限为 12 个操作、8 个文件。
5. **隔离预检。** 宿主根据基线重算前像，按字节偏移倒序试应用，生成每文件后像和差异。先检查基线可构建，再做候选语法、所需 TypeScript 类型检查、构建和验收探针。缺必要检查时不可冻结。构建错误仅回传脱敏诊断，最多两次修订后交由用户决定。预检产物不能写入当前工作副本。
6. **冻结方案。** 用户先看到目标、影响范围、精确差异、创建项、验证结果、风险与验收步骤。确认后由宿主用 [mutationDigest](../../electron/agent-runtime/mutation-guard.ts) 绑定修订、完整范围、检查输入、运行配置、前后像和报告摘要。更改任何一项即使旧确认失效。摘要仅用于比较，不能授予权限。

**C1 出口**　对「仅第二张半价」可解释显示、计算和确认提示之间的联系。第二张与第二张起有歧义时先澄清。故障用例需覆盖旧版引用、重复文本、CRLF、无调试信息、关闭源码、预检失败、成员改向、切换版本和缺失构建依赖。整个 C1 不允许改写原工程或当前工作副本。

## 08　C2 受控写入、验收与交付

> **V3.3 定位说明（对齐 D-08）**：自 V3.3 起，用户绑定项目（`p-*`）已切换为 D-08「项目目录 `workspace-write` 沙箱直接执行 + 自动快照刷新」主路径；原 C2 隔离副本授权写回机制保留历史兼容、已持久化执行记录回看与 R1 内容寻址存储/空间回收能力，**不再作为用户绑定项目的强制主路径**，且原目录因用户或助手直写变更后（含重定位更新 `bindingHash` 使旧 C2 基线失效），不得阻断工作区直写与自动刷新流程。以下保留 C2 历史实现与恢复契约。

**当前实现范围。** 已确认且冻结摘要、基线、预检证明一致的 Web 方案可从主框架发起 `c2-apply`。宿主按房间在 Profile 私有目录建立临时 Git 仓库，复制已核验的快照文件并提交基线，记录来源和可读取的源 HEAD；模型无执行接口。主框架 IPC 在原生顶层窗口展示原目录、副本、文件数、基线、目标与风险，本人确认后签发 60 秒内仅可消费一次的进程内授权。发布时锁住仓库与文件路径、复核 HEAD、未变文件及逐文件前像、候选后像，将逐步状态写入刷盘日志并同步到讨论室 SQLite，写入阶段回执落稳后才执行首个文件副作用，再用同目录临时文件刷盘并逐文件替换。重启可观察全部前像、全部后像或混合状态；混合结果拒绝自动重试。全部后像可重建、重新预检并在新版本验收；原版保留在版本菜单。验收后可由原生目录选择导出 Patch，或经再次原生确认在后像未变时反向撤销。接受后的下一轮会把上一轮结果提交为私有仓库新基线。版本文件现在由 SHA-256 对象硬链接和逐版清单保存；私有 Git 副本库与版本对象库各有独立的 1 GiB 容量上限与空间用量显示（两库独立计额，合计上限约 2 GiB）。执行状态页提供七天宽限期回收预览，保护当前版、对比点、活跃视图及 SQLite 文档引用；回收令牌只可消费一次且执行前重查引用。已验收的导入项目首轮可再次通过原生窗口授权写回原目录；多轮变更提示导出 Patch 人工核对；宿主重查源 HEAD（包括初始无 HEAD 时仍必须无 HEAD）、基线清单和逐文件前后像，并在独立 WAL 与 SQLite 回执落稳后逐文件发布。中断或冲突不自动重放，原目录恢复所需基线版本保持受保护。

| 阶段 | 宿主职责 | 禁止行为 |
| --- | --- | --- |
| 准备副本 | 按已核验清单复制到每房独占的临时 Git 仓库，提交基线，记录来源与原始 HEAD。未跟踪或未提交文件只按用户确认的清单纳入 | 在用户原目录执行初始化、清理或重置 |
| 授权 | 原生可信顶层窗口再次展示目标、副本、文件数量、运行配置与风险。本人确认后签发短时、一次性、进程内凭据 | 模型、子框架、文本同意、语音转写、旧发送批准或自动分工替代用户授权 |
| 执行 | 使用 [withGitLocks](../../electron/git/git-lock.ts) 锁定仓库和路径，核对真实路径、HEAD、配置、前像和冻结摘要。在副作用前消费凭据并记录 mutationId 与 WAL | 把幂等回执当成授权，在未知结果时重新执行 |
| 发布 | 停止 watcher 与旧服务，使用同目录临时文件、刷盘、逐项发布和后像校验。全部通过后构建新的不可变版本 | 将部分 HMR 或单文件写入成功当成整体完成 |
| 验收 | 在新实例检查就绪、场景和实际行为。保留原版实例及前像，版本菜单可双向切换 | 仅凭截图变化就标记通过，定位失败时重复写入 |
| 交付 | 用户选择保留副本或导出 Patch。后续可在独立交付分支检查原仓库、显式路径、基线、冲突和分支归属，再单独确认写回 | 自动推送、自动合并、覆盖用户新增修改、对原目录执行整仓撤销 |

C2 复用 [受控提交](../../electron/git/git-controlled-commit.ts) 的路径、指纹与预期 HEAD 检查，沿用 [Git 比较](../../electron/git/git-compare.ts) 和 [合并证明](../../electron/git/git-merge-proof.ts) 的归属检查。托管 Git 的五项工具仍受工作台交付策略限制，不暴露给视觉 Agent。不能用已删除的旧项目脑授权模块。

### 故障与恢复

```text
prepared → writing → written → building → locating → review → accepted
     └──────────── 遇到部分写入或不明结果 → needs-check
```

执行状态与逐文件收据计划保存在 discussion 的 SQLite 运行态，凭据本身不落盘。文件系统和数据库之间不能保证一次事务完成。每次恢复先读磁盘并匹配前后像。

- 全部为前像且刚进入写入阶段，标为未生效，不能沿用旧授权重新执行。
- 全部为后像但未验收，只允许从构建或定位复核开始。已确认验收的后像可保持已验收。
- 观测缺失、混合状态、外部变更或日志矛盾，进入待核对。展示每个文件与差异，不能静默重试或撤销。
- 撤销只在本轮后像仍匹配时生成反向变更，重新确认。新建文件只能撤销本轮创建且没有再被编辑的内容。
- 高频改码前引入按内容寻址的文件对象与版本清单。保护当前版、已采用版、引用对比点、未结变更、验收与撤销所需版本。先统计引用再回收，提供预览和宽限期，配额不足暂停新增版本。现已采用对象库和版本清单；对象由硬链接数及宽限期保护，回收前再次核对引用。

## 09　P1 新建项目与空目录入口体验（插队批次）

**状态说明：进行中（真机体验热修收口）。** 新建项目基础入口与 D-08 工作区直写闭环已接入生产代码；根据产品负责人真机体验反馈与事项 26 拍板边界，本轮 **V3.4** 围绕「工作区联网/搜索与临时目录放行 + 保持现行离线网页预览安全边界不变」两条底线，以最小改动快速收口沙盒临时目录、超时锁死、黑盒进度、静默吞错与预检/白名单误杀等真机阻塞问题，并完成回归验证与 `dist-electron` 重编。

**真机热修与阻塞清理补记（2026-12-22）**：第一轮已修复目录受限路径环境空值与 `profiles/discussion` 根保护、预加载失配释放视图、`orphans.json` 原子写/非软链校验，以及原审查 #3/#4/#5/#6 与 R-01 ~ R-05 阻塞项；本轮 V3.4 按事项 26 拍板追加两项边界修订与 8 条真机体验热修最小收口要求（见下文「本轮 P1 真机热修最小收口要求」与「P1 可复测出口」）。

### 目标与依据

承接已定稿的[产品说明文档 V1.3](product-spec.md)（**D-01 ~ D-08**），在完整 C 批次（C1 + C2a + C2b）代码审查阻塞清零后推进并收口 P1：
1. 打通「新建项目 → 必填选择并 1:1 绑定本地文件夹（支持已有/空/现场新建）→ 目录扫描与两分支创建流（分支 A 有可视化产物必选直达 / 分支 B 无有效产物明确告知、建项零自动写入、居中主对话流起步）」的项目入口体验；
2. 落地 **D-08 工作区直写与自动刷新新主链路（事项 26 修订）**：在用户绑定目录项目（`p-*`，目录有效态）中，主助手以 `product.folder` 为 `cwd`，通过 `workspace-write` 沙箱与免逐次弹窗直接执行模式，**放开联网（`networkAccess=true`）与网络搜索（`web_search` 可用）并取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录）**，支持外部资料调研、按需装包、文件新建/修改/删除及本地构建/脚本命令，项目指定目录外仅保留只读访问；空项目由助手生成首个有效可视化产物后自动预检切屏，已有产物项目写盘后按 `product.entry` 自动重捕不可变快照并无弹窗刷新预览；**网页预览安全策略保持现行离线/无外链 CDN/无第三方 npm 包构建边界不变**；
3. 统一切换全项目产物默认开启「自动关联源码」（D-06），补齐重定位二次确认（D-04），完成本轮 P1 真机体验热修最小收口（①–⑧）与 C 批次前置技术债清理（R1、R2 与 3 项小修），为后续 M / D1 / D2 奠定稳定底座。

### 权限与沙箱新主链路（D-08）

| 房间 / 状态 | `cwd` | 驱动与权限配置 | 允许操作与安全红线 |
| --- | --- | --- | --- |
| **用户绑定项目（`p-*`，含空项目与已有产物项目，目录有效态）** | `product.folder`（每次启动/发轮前校验 `bindingAvailable` 与受限路径） | 主助手：`executionScope: 'sandboxed-worker'` + `permissionMode: 'full-access'`（映射为 Codex `sandbox: 'workspace-write', approvalPolicy: 'never'`），**`networkAccess: true`、`web_search` 可用**，**取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录）**避免阻塞 `bash`/`zsh` heredoc 与常用脚本；推理档位默认 `medium`；解除 `roomTools` 与 `visualOnly`/`readOnly` 硬耦合，保留 `aha_focus` 与三个视觉取证工具，取消对 `r.diff` 非空的拒收，接入 `onTimeline` 实时进度 | 免逐次弹窗在绑定项目目录内新建/修改/删除文件、执行本地构建/脚本命令、联网调研外部资料及按需装包；**项目指定目录外仅保留只读访问权限，严禁默认使用无沙箱全机写权限（`danger-full-access`）**；多成员协作仍按项目串行写锁（或仅主助手可写、协作成员只读）防止并发踩踏；**网页预览仍保持离线/无外链 CDN/无第三方 npm 包隔离构建边界** |
| **绑定目录失效态（`bindingUnavailable`）** | 不得指向失效目录 | 立即降级为离线只读并拒绝写入、命令执行与联网 | 显式阻断写入、命令执行、联网与工作区更新，保留既有快照与历史话题只读回看，引导「重定位文件夹」 |
| **内置演示房（`desktop` / `d-desktop-*` / `web` / `d-web-*`）** | 隔离临时目录（`rooms/<id>`），**绝不指向应用自身源码仓库** | `policy: 'read-only'`、`readOnly: true`、`network: false`、`web_search: 'disabled'` | 保持离线且严格只读，禁止改写应用源码仓库或触碰特权工作台 preload 边界 |

### 新建项目两分支创建流与自动刷新主流程

```text
点击「新建项目 ＋」→ 居中弹窗（选择本地文件夹为必填；原生选择器开启 createDirectory 支持已有 / 空目录 / 现场新建）
  ├─ 校验失败（受限路径 / 无读权限 / 顶层软链 / 1:1 重复绑定）→ 阻断新建并提示原因（重复绑定引导打开已有项目；父子嵌套显式告警）
  └─ 校验通过 → 只读扫描目录概况（Git 基线、纳入/跳过清单）与受支持的可视化产物候选列表（建项瞬间零写入原目录）
       ├─ 分支 A：识别到可作为可视化产物的文件
       │    → 列出候选可视化产物列表（未选定初始产物前禁止完成创建）
       │    → 选定初始可视化产物（持久化 product.entry）、确认项目名（D-06 自动关联源码默认开启）→ checkWeb 长预检在短队列外执行（透传 exitSignal）→ 短队列落盘完成创建
       │    → 进入项目首屏：主屏幕直接展示所选产物视图，主对话流位于右侧边栏 / 交互浮层
       │    → 后续助手在 product.folder 内直接改码/跑构建后：自动按 product.entry 重捕不可变快照、无弹窗刷新预览并同步 latest/lastKey/bindingHash，版本下拉框保留历史快照对比
       └─ 分支 B：空目录或未识别到有效可视化产物
            → 明确告知「未识别到有效产物」（非空目录仍透明展示目录概况与纳入/跳过清单）
            → 建项与打开瞬间严格零自动写入（不创建模板/占位文件、不自动 git init、元数据仅存宿主 discussion Profile）
            → 用户确认完成创建（D-06 自动关联源码默认开启）→ 进入项目首屏：主对话流居中主屏幕（抽屉与关联信息/重定位入口完整可用）
            → 居中对话响应用户指令，助手在 product.folder 内直接生成首个有效可视化产物
            → 预检与预加载就绪后按方案 B 后台短队列（service.runPinned）落盘、持久化 product.entry、清理虚拟空视图并同步 latest/rows；仅在前台未切离且非 importing 时自动切屏并收回右侧边栏
```

### 核心产品与交互约束（对齐 D-01 ~ D-08）

| 决策项 | P1 行为与交互约束 | 边界与安全底线 |
| --- | --- | --- |
| **D-01 / D-02** 目录必填、现场新建与 1:1 绑定 | 新建项目必须选择本地文件夹，系统原生目录选择器必须开启 `createDirectory`（`['openDirectory', 'createDirectory']`），支持选择已有目录、空目录或现场新建文件夹，弹窗标题与文案同步更新（不再写死「含 `index.html`」）；选中后回显完整路径与「更换」入口，未手改时按目录名自动预填项目名称；1 个项目与 1 个本地文件夹严格 **1:1 绑定**并做查重；移除「新建讨论室」中与 1:1 锁定冲突的「从其他 Web 目录添加」旧按钮；`projectId` 独立于目录路径 | 统一经 `realpath` 规范化；`inspectProject` 与 `Catalog.relocate` 领域层均须显式注入 `userData` 根并拦截 `/`、`HOME`、`ROOM_ARCHIVE`、`.room-a`、`userData`、`profiles/default`、`profiles/discussion`、无读权限目录及顶层/内部软链；不存在目录返回友好中文错误而非裸 `ENOENT`；重复绑定阻断并引导打开已有项目；父子嵌套给出显式作用域重叠告警 |
| **D-05** 分支 A：可视化产物扫描、必选、`product.entry` 持久化与自动刷新 | 选择目录后只读扫描并列出可视化产物候选列表，未选定初始产物前禁止提交；选定后持久化 `product.entry`（无论是否为 `index.html`），`checkWeb` 长预检放在短命令队列外执行并透传退出 `AbortSignal`，创建完成首屏直达所选产物视图；后续助手直写或手动点击工作区更新均按 `product.entry` 重捕不可变快照、无弹窗刷新并同步 `latest` / `lastKey` / `bindingHash` | 选中至确认期间目录指纹变化须拦截并要求核对最新清单；超过快照阈值（3,000 文件 / 单文件 16 MB / 共 80 MB）给出明确超限原因与子目录/忽略建议 |
| **D-03** 分支 B：空目录起手、抽屉可用与方案 B 自动切屏 | 目录为空或无受支持可视化产物时，明确告知「未识别到有效产物」并允许确认创建；进入后主对话流居中主屏幕，**且居中态下设置抽屉（含 D-06 开关）、邀请、语音设置、成员与任务、关联信息及失效重定位入口全部正常可达不白屏**；助手响应用户指令在 `product.folder` 生成首个有效可视化产物后，按**方案 B（`service.runPinned(id)` 后台落盘 + 清理虚拟空 surface + 同步 `latest`/`rows` + 仅前台未切离且非 `importing` 时切屏）**自动切换为主屏幕产物视图并收回右侧边栏 | **建项与打开瞬间严格零自动写入**：系统不自动执行 `git init`，不擅自生成模板/占位文件或项目配置文件，元数据仅存于宿主 `discussion` Profile；仅在对话中响应用户指令时由助手写盘 |
| **D-04** 正常态只读锁定与失效重定位（含内容变化二次确认） | 项目创建后正常态锁定绑定目录不可随意改绑；原目录被移动、重命名、删除或失权时标示「绑定目录不可用」、立即禁用助手写入/命令执行与工作区更新，保留快照与历史只读回看；开放「重定位文件夹」入口（按钮防连点 + 原生弹窗互斥 + 提交阶段入 `service.run` 短队列串行）：**目录哈希一致时直接放行；因本地修改或助手写入导致内容变化时，弹窗明确提示差异风险，允许用户二次确认后完成重定位并刷新 `bindingHash`（同时使旧 C2 基线失效），同步检查并提示父子目录重叠（`overlaps`），全程保留原 `projectId`** | 失效态严禁写入或命令执行；重定位完整复用 1:1 查重、受限路径校验（含 `userData` 根）与软链拒绝；重定位成功后清理失效标记并恢复目录状态 |
| **D-06** 默认开启自动关联源码 | 自 P1 起，所有项目产物（含新建与导入的自有 Web 产物）默认开启「自动关联源码」 | 保留用户手动关闭开关（在空项目居中态设置抽屉亦须可操作），关闭后严格拒绝新源码读取；凭据守卫、敏感文件黑名单、软链拒绝与配额安全红线全部保持不变 |
| **D-08** 用户绑定项目工作区直接执行、联网调研与自动刷新 | 用户绑定目录项目（`p-*`，含空项目与已有产物项目，目录有效态）中，主助手以 `product.folder` 为 `cwd`，按 `sandboxed-worker + full-access -> workspace-write + approvalPolicy=never` 在项目目录内直接新建/修改/删除文件、执行本地构建/脚本命令，**放开联网（`networkAccess=true`）与网络搜索（`web_search` 可用）并取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录）**；改写后自动按 `product.entry` 重捕不可变快照并无弹窗刷新预览；版本下拉框继续保留历史快照与对比点回看对比 | 项目指定目录外仅保留只读访问权限，严禁默认无沙箱全机写权限；内置演示房与绑定目录失效态保持离线且严格只读，绝不指向应用源码仓库；多成员协作仍按项目串行写锁（或仅主助手可写、协作成员只读）；**网页预览保持现行离线/无外链 CDN/无第三方 npm 包构建边界不变**（外链 CDN 与用户自带第三方 npm/Vite 依赖预览留待 D2 `trusted-web` 重评）；原 C1/C2 退居历史兼容与 R1 存储回收，不得因原目录变更误阻断直写主流程 |
| **D-07** 多产物形态重评节点 | P1 聚焦 Web 与代码文件闭环，不提前引入非 Web 渲染器 | 待 P1 验收落地后按实际反馈重评基本工作软件（Word、PPT、Excel）与通用软件程序产物扩展排期 |

### 本轮 P1 真机热修最小收口要求（V3.4，对齐事项 26）

**实现核对（2026-12-22）**：有效绑定 `p-*` 主助手通过 `workspace-write`、`networkAccess=true`、可用 `web_search` 与工作区内 `TMPDIR` 执行任务；演示房与协作者保持离线只读，失效绑定由派工前及运行中校验阻断。可写回合使用 `medium`、420 秒活动续期与自由文本回答；时间线按回合归属显示命令、文件变更及脱敏错误摘要，异常结果可在气泡确认解锁。晋升与刷新按内容哈希抑制重复失败，预检保留构建错误并将 TS 诊断作为告警，扫描与图形探针扩大至本节列出的安全范围。隔离合成目录的[真实 Codex app-server 验收记录](p1-real-workspace-qa.json)确认项目写入、heredoc、`mktemp`、同级目录普通写入被拒且未变、固定公开页面 HTTP 响应与完成的 `web_search` 事件；另有合成回归覆盖打开参数、shell/Node/Python 临时文件、扫描及预检。真实验收复用本机既有登录，没有读取用户项目；网页预览继续保持离线 CSP 与第三方依赖限制。

围绕真机体验暴露的沙盒临时目录受阻、空目录任务超时锁死、黑盒执行进度、晋升静默吞错与预检/白名单误杀问题，在保持网页预览安全边界不变的前提下，本轮 P1 按以下 8 条最小改动收口：

1. **① 推理档位、超时续期与一键解锁**：将可写工作区任务的推理档位默认改为 `medium`（去掉硬编码 `low`）；任务超时放宽至 `300–600s`，且在收到 `onTimeline` 活动事件或用户 `steer` 引导时自动续期；超时后在对话气泡内直接提供一键确认恢复解锁入口（不再仅依赖隐藏抽屉解除 `last_outcome_unknown` 锁死）。
2. **② 接入 `onTimeline` 实时进度**：将 `codex-app-server-pilot.ts` 的 `onTimeline` 事件接入 `room-a/agent.mjs` → `team-runtime.ts` → 讨论室 UI，实时展示命令执行（`commandExecution`）、文件写入（`fileChange`）与报错摘要，消除长任务期间仅停留在「已送达 · 处理中」的黑盒体验。
3. **③ 空项目上下文、提示词边界与格式校验放宽**：空项目可写态下不再向 `aha_focus` 注入误导性的 `sourceAccess=false`；在 `workspaceInstructions` 中明确告知模型当前网页预览引擎边界（禁外链 CDN、无外部 npm 包预览、入口须位于允许目录内的 HTML）；放宽可写回合对严格 JSON 字数（原 `answer <= 6000` / `say <= 500`）与格式的强校验，降低对共享 Codex 线程的干扰。
4. **④ 禁止静默吞错与 2.5s 死循环空转**：`promoteFirstArtifact` 与 `refreshActiveArtifact` 对同一失败目录 `hash` 仅提示一次并在界面明确显示具体失败原因，禁止静默吞错与每 2.5s 对同一失败文件无限重复触发 `checkWeb` 空转。
5. **⑤ 预检报错透明与 TS 非阻断降级**：`preflight.ts` 输出完整**文件名 + 行号 + 诊断原文**，不再将 `compile()` 内的真实失败原因折叠覆盖为笼统文案；将 TypeScript 类型检查由硬阻断降级为非阻断告警，保留 esbuild 语法/构建检查与渲染探针作为阻断门禁。
6. **⑥ 扫描白名单与误杀修复（`versions.ts`）**：将 `package*` / `*config*` / `manifest` 排除规则限定为**仅根目录配置文件**，避免误杀 `src/config.*` 及 `*token*`（如 `tokens.css`、`design-tokens.ts`）等正常源码；放开常见静态资源子目录（`js`、`css`、`styles`、`components`、`pages`、`static`）以及 `.htm` 扩展名。
7. **⑦ 渲染探针兼容（`plan-check.mjs`）**：渲染探针兼容可见 DOM / Canvas / SVG / Img 页面（如存在有效可见渲染元素与非零尺寸区域即可通过），不再仅靠 `document.body.innerText.trim()` 一刀切误杀图形/画布/动画页。
8. **⑧ 明确延后边界**：外链 CDN 资源加载与用户自带第三方 npm / Vite 依赖的预览构建不在本轮 P1 放开，明确留待 **D2 `trusted-web`** 阶段统一重评与隔离落地。

### P1 范围内 vs 延后重评 / 不在 P1 范围（开发执行边界）

| P1 本批收口范围内（必须全部交付） | 延后重评 / 不在 P1 范围（明确排除，禁止提前扩范围） |
| --- | --- |
| **1. D-08 工作区沙箱直写、联网调研与自动刷新闭环**：解耦 `roomTools` 与 `visualOnly`/`readOnly` 硬绑定；用户绑定项目（`p-*` 有效态）主助手以 `product.folder` 为 `cwd` 启用 `workspace-write` + `approvalPolicy=never`、放开 `networkAccess=true` 与 `web_search`、取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录）、允许 `r.diff`、按项目串行写锁（或仅主助手可写）；内置演示房与失效态保持离线只读；已有产物写盘后按 `product.entry` 自动重捕快照并无弹窗刷新，空项目由助手生成首个产物后自动切屏；解除旧 C1/C2 对直写主流程的误阻断 | **1. 外链 CDN 与第三方 npm/Vite 依赖预览（事项 26 明确延后）**：网页预览保持现行离线/无外链 CDN/无第三方 npm 包构建边界不变，外链 CDN 与用户自带第三方 npm/Vite 依赖预览留待 **D2 `trusted-web`** 阶段重评 |
| **2. 本轮真机热修最小收口（①–⑦）**：推理档位默认 `medium`、任务超时 `300–600s` 且 `onTimeline`/`steer` 自动续期、超时后对话气泡一键确认恢复解锁；接入 `onTimeline` 展示命令执行/文件写入/报错摘要；空项目可写态不注 `sourceAccess=false`、`workspaceInstructions` 写明预览边界、放宽可写回合强 JSON 字数/格式校验；`promoteFirstArtifact`/`refreshActiveArtifact` 同失败 `hash` 仅报一次并在界面显式提示（禁吞错与 2.5s 死循环）；`preflight.ts` 输出文件名+行号+原文不折叠真实报错、TS 降级为非阻断告警；`versions.ts` 仅根目录排除 `package/config/manifest`、避免误杀 `src/config.*` 与 `*token*`、放开 `js/css/styles/components/pages/static` 与 `.htm`；`plan-check.mjs` 兼容可见 DOM/Canvas/SVG/Img 页 | **2. R6 / R7（延后重评项）**：R6（同一已绑定文件夹建项后二次添加不同可视化产物入口及分支 B 纯代码只读索引）留待 P1 后重评；R7（抽取统一房名正则适配 `desktop`/`d-desktop-*`）延后至 D1 同步收口 |
| **3. 空项目 UI 可用性、方案 B 防白屏与 D-01/D-02/D-04/D-05 收口修复**：空项目下 `<aside hidden>` 不吞噬 `#drawer` 与 `#info`；`promoteFirstArtifact` 方案 B（`service.runPinned(id)` 后台落盘 + 清理虚拟空视图 + 仅前台且非 `importing` 切屏）；原生选择器 `createDirectory`、持久化 `product.entry`、移除「从其他 Web 目录添加」旧按钮、`inspectProject`/`Catalog.relocate` 拦截 `userData` 根及 `profiles/default`、重定位风险弹窗二次确认/`bindingHash` 刷新/`overlaps` 告警/防连点互斥与入队 | **3. 非 Web / 办公与通用程序渲染器（D-07）**：不引入 Word / PPT / Excel 或外部软件程序渲染器与探针 |
| **4. 队列隔离、R1/R2 完善与自动化测试补齐**：`create` 长耗时 `checkWeb` 移出 `changes` 短队列并透传 `exitSignal.signal`；`orphans.json` 去 `.max(Date.now())`（未来时间戳钳位为 `now`）及损坏备份安全重建 7 天宽限期；补齐出口 5 的 3 条技术债自动化测试与本轮真机热修回归测试并重编 `dist-electron` | **4. 建项自动脚手架与 M / D1 / D2 能力**：严禁在新建/打开空目录瞬间自动写入模板或 `git init`；不提前做 M 多成员方案汇总与冲突裁决、D1 工作台渲染层改码、D2 正式舞台与 `trusted-web` 运行器 |

### P1 前置技术债清理（承接 C 批次拍板延后项）

1. **R1（对象回收安全与磁盘 WAL 保护）**：版本对象库 7 天宽限期以 `orphans.json` 原子记录对象的**首次孤立时间**满 7 天后再允许删除，保留非软链与 5 MiB 路径校验；去掉 `.max(Date.now())` 避免时钟回拨误判（未来时间戳钳位为 `now`），JSON/Schema 损坏时备份隔离旧账本并安全重建 7 天宽限期（本轮 0 删除，防止 1 GiB 配额永久死锁）；回收令牌按产物 `kind` 隔离；`protectedVersions()` 补扫磁盘 `c2/*/journal.json` 与 `baseline.json` 并补齐自动化回归测试。
2. **R2（退出收尾顺序与探测中止）**：将 `surfaces.close()` 迁入主退出 `drain()` 并在 `stopStateIpc()` 之后执行；所有 `checkWeb` 调用（含 `host.mjs` 与 `room-host.mjs` 的 `create` 分支 A 预检）统一透传退出 `AbortSignal`，保证退出时及时中止在途探测。
3. **3 项非阻塞小修（含补齐自动化测试）**：
   - [host.mjs](../../room-a/host.mjs) 中 `base()` / `origin()` 显式传入固定 `roomId`，避免异步操作期间受切房影响；
   - 内置 `web` 产物重启后同步 `surfaces.latest.web` 并补齐自动化测试；
   - [controlled-apply.ts](../../electron/product-room/controlled-apply.ts) 判定多轮归档时排除纯 `reverted` 归档记录并补齐自动化测试。

### 技术落点与契约边界

- **权限、沙盒与执行引擎（[codex-app-server-pilot.ts](../../electron/orchestration/codex-app-server-pilot.ts)、[agent.mjs](../../room-a/agent.mjs)、[team-runtime.ts](../../electron/product-room/team-runtime.ts)、[context.ts](../../electron/product-room/context.ts)、[agent.ts](../../electron/product-room/agent.ts)）**：解耦 `roomTools` 与 `visualOnly`/`readOnly` 的硬约束；按房间类型与绑定状态注入 `cwd` 与沙箱策略——用户绑定有效房主助手启用 `workspace-write`、`approvalPolicy=never`、`networkAccess=true`、`web_search` 可用，取消 `excludeTmpdirEnvVar`/`excludeSlashTmp` 封锁（或提供可控临时目录），默认 `effort: 'medium'`，任务超时放宽至 `300–600s` 并由 `onTimeline`/`steer` 自动续期，接入 `onTimeline` 推送命令/文件写入/错误实时摘要，超时气泡提供一键确认解锁；空项目可写态不再注入 `sourceAccess=false`，在 `workspaceInstructions` 明确预览边界并放宽可写回合强 JSON 字数/格式校验；内置演示房与失效态保持离线只读；按项目串行写锁（或仅主助手可写）隔离多成员写并发。
- **目录、绑定与入口模型（[catalog.ts](../../electron/product-room/catalog.ts)）**：持久化 `product.entry`；在 `inspectProject` 与 `Catalog.relocate` 领域层显式注入 `userData` 根并拦截受限目录与软链；支持重定位内容变化二次确认并刷新 `bindingHash`（使旧 C2 基线失效）及 `overlaps` 校验；允许用户绑定项目工作流解除全只读硬断言，内置演示房继续强制离线只读。
- **协议与串行校验（[commands.ts](../../electron/product-room/commands.ts)、[ipc.ts](../../electron/product-room/ipc.ts)、[room-host.mjs](../../room-a/room-host.mjs)）**：将 `create` 的 45s `checkWeb` 预检移出 `changes` 短队列并透传 `exitSignal.signal`；为 `relocate-folder` 增加原生弹窗互斥与提交入队；原生目录选择器开启 `createDirectory`；协议变更同步生成并校验 [ipc.md](ipc.md)。
- **主屏切换、抽屉可用性与显式预检反馈（[host.mjs](../../room-a/host.mjs)、[creation.js](../../room-a/creation.js)、[shell.js](../../room-a/shell.js)、[surfaces.mjs](../../room-a/surfaces.mjs)、[people.js](../../room-a/people.js)）**：修复空项目下 `<aside hidden>` 吞噬 `#drawer`/`#info`；`promoteFirstArtifact` 按方案 B 纳入 `service.runPinned(id)` 后台落盘与虚拟空视图清理；`promoteFirstArtifact` 与 `refreshActiveArtifact` 对同一失败 `hash` 仅提示一次并在界面明确展示失败原因（禁止静默吞错与 2.5s 死循环空转）；已有产物写盘后按 `product.entry` 自动重捕快照并无弹窗刷新预览；对话气泡展示 `onTimeline` 进度摘要与超时一键解锁按钮；移除与 1:1 锁定冲突的「从其他 Web 目录添加」按钮。
- **预检、扫描白名单与对象存储（[preflight.ts](../../electron/product-room/preflight.ts)、[plan-check.mjs](../../room-a/plan-check.mjs)、[versions.ts](../../electron/product-room/versions.ts)）**：`preflight.ts` 输出完整文件名 + 行号 + 原文、不再折叠 `compile` 真实错误，并将 TypeScript 类型检查降级为非阻断告警（保留 esbuild 语法/构建与探针阻断）；`plan-check.mjs` 渲染探针兼容可见 DOM/Canvas/SVG/Img 页；`versions.ts` 将 `package`/`config`/`manifest` 排除限定为仅根目录配置文件、避免误杀 `src/config.*` 与 `*token*` 正常源码，放开 `js`/`css`/`styles`/`components`/`pages`/`static` 子目录与 `.htm`；保持 `orphans.json` 原子写、非软链硬拦截、去 `.max(Date.now())` 及损坏安全重建 7 天宽限期。所有新增业务协议、目录绑定与权控逻辑均落于 [electron/product-room](../../electron/product-room/) 领域层，受 `npm run typecheck` 与 [check-architecture](../../scripts/check-architecture.mjs) 边界检查覆盖。

### P1 可复测出口（验收标准）

1. **出口 1 · 分支 B 空目录起手、工作区直写与方案 B 自动切屏**：原生目录选择器支持 `createDirectory` 现场新建；选定空目录或无有效可视化产物目录时明确告知「未识别到有效产物」并确认创建，建项与打开瞬间目录前后清单与 SHA-256 完全一致（**严格零自动写入**）；进入后主对话流居中主屏幕，**且设置抽屉（含 D-06 开关）、邀请、语音设置、成员任务、关联信息与重定位入口全部可见可用不白屏**；用户在居中对话发出指令后，助手直接在 `product.folder`（`workspace-write` 沙箱、免逐次弹窗）生成首个有效可视化产物，触发方案 B 后台短队列落盘、持久化 `product.entry`、清理虚拟空视图并自动切回产物主屏与右侧栏，**`flush()` 期间切房再切回不出现白屏死锁**。
2. **出口 2 · 分支 A 必选直达、非 `index.html` 持久化与已有产物自动刷新**：扫描列出候选可视化产物，未选前完成按钮禁用；选定任意候选（含非 `index.html`）并持久化 `product.entry` 后首屏直达，`create` 长耗时 `checkWeb` 不阻塞当前房切房/取消且响应退出 `AbortSignal`；助手在 `product.folder` 直接修改文件或执行构建后，主舞台按 `product.entry` 自动重捕不可变快照并无弹窗刷新预览、同步 `latest`/`lastKey`/`bindingHash`，版本下拉框可切回历史快照对比；手动「检查并加载工作区更新」对非 `index.html` 入口同样可用；原 C1/C2 历史兼容机制不误阻断直写主流程。
3. **出口 3 · 1:1 绑定锁定、重定位二次确认与并发安全**：未选文件夹禁止创建；重复绑定拦截并引导打开已有项目；移除了与 1:1 锁定冲突的「从其他 Web 目录添加」旧按钮；正常态锁定绑定目录；目录移位/删除/失权后标示不可用、立即禁用助手写入/命令执行与工作区更新并保留快照历史只读回看；重定位具备按钮防连点、原生弹窗互斥与 `service.run` 入队，哈希一致直接放行，因本地修改或助手写入导致内容变化时弹窗提示风险并支持二次确认完成重定位与刷新 `bindingHash`（使旧 C2 基线失效），同步给出父子目录 `overlaps` 告警且不改 `projectId`。
4. **出口 4 · D-06 默认关联源码与安全红线守门**：所有项目产物默认开启「自动关联源码」且手动关闭（含空项目居中态）严格生效；用户绑定项目严禁越出 `product.folder` 写入（项目目录外仅只读、不使用 `danger-full-access`），多成员写操作不并发踩踏；内置演示房（`web`/`desktop`/`d-*`）与绑定目录失效态保持离线（禁用联网与 `web_search`）且严格只读，绝不指向应用源码仓库；网页预览保持现行离线/无外链 CDN/无第三方 npm 包构建边界不变；`inspectProject` 与 `Catalog.relocate` 领域层显式拒绝 `/`、`HOME`、`ROOM_ARCHIVE`、`.room-a`、`userData`、`profiles/default`、`profiles/discussion`、顶层/内部软链及凭据/配额越界。
5. **出口 5 · 前置技术债完善、自动化测试补齐与构建一致**：R1（`orphans.json` 原子写、非软链硬拦截、去 `.max(Date.now())` 防时钟回拨、JSON/Schema 损坏安全重建 7 天宽限期、按 `kind` 隔离令牌、`protectedVersions()` 磁盘 `c2/*/journal.json` 与 `baseline.json` 保护新增测试）、R2（`drain()` 在 `stopStateIpc()` 后 `surfaces.close()`，全处 `checkWeb` 透传 `exitSignal`）及 3 项小修（含内置 `web` 重启同步 `surfaces.latest.web` 与 `controlled-apply.ts` 排除纯 `reverted` 归档的新增自动化测试）全部通过；重新编译 `dist-electron` 后 `npm run typecheck`、`npm run test:room` 与 P1 桌面回归全绿，且不引入 R6/R7/D-07/M/D1/D2 范围外项。
6. **出口 6 · 真机体验热修最小收口验收（V3.4）**：① 用户绑定项目有效态主助手可正常联网调研（`networkAccess=true`、`web_search` 可用）与执行 `bash`/`zsh` heredoc 及本地脚本（无 `excludeTmpdirEnvVar`/`excludeSlashTmp` 阻塞），内置演示房与失效态保持离线只读；② 推理档位默认 `medium`，超时放宽至 `300–600s` 且有 `onTimeline` 活动或 `steer` 时自动续期，超时后对话气泡可直接一键确认解锁；③ 运行中实时展示 `onTimeline` 命令执行、文件写入与报错摘要；④ 空项目可写态不注入 `sourceAccess=false`，`workspaceInstructions` 明确预览边界且放宽可写回合强 JSON 字数/格式校验；⑤ `promoteFirstArtifact` 与 `refreshActiveArtifact` 对同一失败 `hash` 仅提示一次并显式展示真实原因，无静默吞错与 2.5s 死循环；⑥ `preflight.ts` 输出完整文件名+行号+原文且不折叠 `compile` 报错，TS 错误降级为非阻断告警；⑦ `versions.ts` 正常纳入 `src/config.*`、`*token*`、`js/css/styles/components/pages/static` 与 `.htm`（仅根目录排除 `package/config/manifest`）；⑧ `plan-check.mjs` 渲染探针通过纯 Canvas/SVG/Img 可见页面，同时外链 CDN 与第三方 npm/Vite 依赖预览仍维持拦截并明确延后至 D2 `trusted-web`。

## 10　多成员汇总与 D 批次

### 多成员意见进入方案

现有成员按需工作，新增助手按当轮有效名单生成回复约束。主 Agent 只能建议本房的有效成员。对于改向、撤回、排队与重新分配，旧建议会失去原有依据。在 D-08 工作区直写主链路下，多成员协作按项目串行写锁（或仅主助手可写、协作成员只读）防止并发踩踏；待 P1 收口后再于 M 批次开放多成员结构化汇总与冲突裁决。

- 汇总时记录 memberId、taskId、revision、buildId、证据和公开回复的摘要。等待相关成员完成，或由用户明确排除未完成项，不采纳未知与过期结果。
- 设计与开发建议落在同一范围且无法合并时，列出不同结果与影响，由用户决策后由主助手统一执行。
- 串行写锁期间只接受安全停止，不允许第二条并发写路径同时修改同一项目工作区。

### 分批门槛与估算

以下按 V3.4 最新批次进度更新单人开发估算：完整 C 批次（C1 + C2a + C2b）代码审查阻塞已清零，不再计入剩余开发人日；当前 **P1 进行中（真机体验热修收口，剩余开发 1–2 人日）**，随后按 **M（3–5 人日）→ D1（5–8 人日，可与 M 并行）→ D2（8–12 人日）** 推进。估算不包含跨平台适配、外部 Electron 或企业协同服务，以一套内置 Web 和已适配工作台为范围。

| 批次 | 主要工作与当前状态 | 可复测出口 | 剩余开发人日 |
| --- | --- | --- | --- |
| C1（代码清零，转历史兼容） | 真机原文验证、宿主范围解析、差异 UI、隔离预检、确认失效。**代码审查阻塞已清零，自 V3.3 起转为历史兼容与可选只读审查能力** | 类型错误无法冻结，旧选区不可复用，不误阻断 D-08 直写主流程 | 0（原估 6–9） |
| C2a（代码清零，转历史兼容） | 副本基线、锁、原生授权、WAL、受控多文件发布。**代码审查阻塞已清零，自 V3.3 起转为历史兼容能力** | 重复点击和中断不重复执行，不误阻断 D-08 直写主流程 | 0（原估 7–11） |
| C2b（代码清零，转历史兼容） | 重建、原位验收、反向变更、Patch、原目录首轮写回与 R1/对象库空间治理。**代码审查阻塞已清零，R1 存储回收持续生效** | 对象去重、7 天宽限期回收与隔离副本验收逻辑完备 | 0（原估 5–8） |
| P1（进行中·真机体验热修收口） | 对齐产品说明 V1.3（D-01 ~ D-08）与事项 26 拍板：用户绑定项目工作区放开 `networkAccess=true`/`web_search` 与取消临时目录封锁、默认 `medium` 推理与 `300–600s` 续期超时/气泡一键解锁、接入 `onTimeline` 实时进度、修复空项目 `sourceAccess=false`/提示词边界/格式校验、`promoteFirstArtifact`/`refreshActiveArtifact` 同 `hash` 单次显式报错禁吞错、`preflight.ts` 完整报错与 TS 非阻断告警、`versions.ts` 白名单修复、`plan-check.mjs` 兼容 Canvas/SVG/Img 探针，并完成既定入口/自动刷新/重定位与 R1/R2 回归 | 第 09 节 6 条可复测出口全部通过：空项目零写入建项→居中对话可联网调研/无临时目录阻塞直写并实时展示进度→生成首产物自动切屏或显式报错；已有项目按 `product.entry` 自动刷新；预检与白名单不再误杀合法静态/TS 工程；演示房与目录外保持离线/只读安全红线；网页预览保持离线边界；全量回归通过 | 1–2 |
| M（待开发） | 多成员修订汇总、冲突裁决、采纳清单与协作写锁深化 | 一次主汇总决策，改向使旧建议失效，无并发写踩踏 | 3–5 |
| D1（待开发，可与 M 并行） | 内嵌 Electron 渲染层专属变更与恢复（同步收口 R7 房名正则抽取） | 只把中间「新建单 Agent 对话」入口上下内边距各从 12px 调到 16px，其余入口不变 | 5–8 |
| D2（待开发） | 正式舞台、受信任 Web 运行器（**重评外链 CDN 与第三方 npm/Vite 依赖预览**）、长历史、恢复与发布回归（按需重评 R6） | 任务异常、重启、存储压力、只读升级和进程回收全部验证 | 8–12 |

**剩余工时汇总（精确核对）**：开发前 C0 全量历史口径为 34–53 人日（此前另计 34–56 人日）；当前完整 C 批次代码阻塞已清零（不计入剩余开发人日；模拟进程中断仍不构成物理断电证明）。剩余待开发批次为 **P1（1–2）+ M（3–5）+ D1（5–8，可与 M 并行）+ D2（8–12）**，单人基础开发总计 **`1 + 3 + 5 + 8 = 17` 至 `2 + 5 + 8 + 12 = 27` 人日（17–27 人日）**；叠加 **15%–20%** 安全复核与故障注入缓冲并向上取整，下限 `ceil(17 × 1.15) = 20` 人日，上限 `ceil(27 × 1.20) = 33` 人日（统一 15% 为 **20–32 人日**，统一 20% 为 **21–33 人日**），**缓冲后剩余总区间为 20–33 人日**。若 M 与 D1 双线并行，日历工期可相应压缩，但不减少总开发人日。

D1 以 [WorkspaceLanding](../../src/components/launcher/WorkspaceLanding.tsx) 与 [launcher.css](../../src/components/launcher/launcher.css) 为入口，按组件标识确认作用域。三行共用 .wl-action，不能直接全局加高。切换聊天、聚焦输入或打开设置后，产物仍嵌在原窗口中。对比旧版和当前版均要量取三行高度。

## 11　运行、回归与后续升级

在独立项目根目录执行以下命令。使用仓库锁文件与匹配版本的 Electron，启动前退出旧讨论室实例，避免被单实例锁转交旧进程。

```bash
npm run room:c1
```

| 验证 | 命令 | 覆盖范围 |
| --- | --- | --- |
| 类型与架构 | `npm run typecheck` | 渲染层、主进程、SQLite 边界、讨论室依赖检查 |
| 讨论室 | `npm run test:room` | 新旧协议、迁入、SQLite、任务、场景、取证、冻结与对账 |
| 桌面 | `npm run room:b -- --check` | 真实窗口、真实 Web / Electron 页面、模拟模型、模拟麦克风、可用时增加合成语音本机转写 |
| 全库 | `npm test -- --concurrency=2` | 默认单元测试及真实临时 Git 仓库和权限端到端测试 |
| 前端生产构建 | `npx vite build` | 工作台渲染资源与打包入口 |
| 文档同步 | `npm run docs:room` | 先编译主进程，再从协议生成 IPC 清单，汇总生成离线阅读版。讨论室测试会检查两份文件是否过期 |

### C1 本地验收

2026-12-21 弹层抓帧复核：创建弹层时先在预览视图上方安装原生输入遮挡层，保留预览显示面直到安全抓帧完成或超时，再隐藏预览；关闭或重入时按本次遮挡层清理，避免交错请求误清下一层。常规 QA 的首次 shell 截图现在等待显示面可抓且非空，超过限定时间仍失败，不放宽弹层安全图断言。修改后一次完整 `npm run room:c1 -- --check` 通过 `PANEL PASS`、`ROOM C1 PASS`、`ROOM A2 PASS` 与 `ROOM B PASS`；`npm run test:room` 为 78/78 通过。这是一次实测通过，不代表此前偶现故障已完成跨环境复现与根因证明。C2 的受控写入与交付尚未实施。

后续在同日完成两项隔离 Profile 真实 Electron + Codex QA：[票务规则记录](c1-real-desktop-ticket-qa.json)核对真实 `room_read_evidence`、源码 diff、1 / 2 / 3 / 6 张的 ¥198 / ¥297 / ¥495 / ¥1089 探针、方案确认与 SQLite 重启回看；[样式槽位记录](c1-real-desktop-create-qa.json)核对同一工具读取、合法 `src/room-change.css` 新建 diff、基础渲染探针、确认与重启回看。两份合成原目录的根与 `src` 清单及前后 SHA-256 均一致且未新增文件。样式用例的 `fs.watch` 有四条来源未知的通知，不能从取样哈希相同推出全过程没有瞬时写入。两个入口均为 `ROOM_QA_CASE=ticket|create node scripts/qa-desktop-c1.mjs`。新增 C2 私有副本定向测试覆盖多文件发布、一次性授权、Patch、新建文件撤销、混合后像拒绝和接受后再建基线；真实原生授权弹窗和断电故障注入尚未完成端到端验收。

C2 定向验收入口为 `npm run room:c2`，覆盖 16 项协议、隔离副本、IPC 原生确认调用、SQLite 重启回看、并发与恢复测试；原生确认在 Node 测试中由 Electron stub 响应，不能替代真人在真实窗口中的授权验收。

本轮最终回归：`npm run typecheck` 通过，`npm run test:room` 为 85/85，`npm run room:c1 -- --check` 通过 `PANEL`、`ROOM C1`、`ROOM A2`、`ROOM B`，`npm run room:c2` 为 16/16，`npm test -- --concurrency=2` 为 1382 通过、13 跳过、0 失败，`npm run build` 通过。全仓前两次运行暴露共享空间评论在同毫秒创建时按随机 ID 排序的既有波动，已改为同毫秒按 SQLite 插入顺序，最终全仓复测通过。`git diff --check` 与文档生成一致性检查需在交付前再次执行。

2026-12-21 真机 Codex CLI 专项：临时目录内生成仅含 `index.html` 与 `src/main.ts` 的磁盘产品，未读取用户产品。真实 app-server 调用 `room_read_evidence`，读取第 2 行 89 字节，字节范围 `[27,116)`；返回的 `replace.rangeId` 与已读 ID 相同。宿主 `materialize` 接受候选，基线与候选独立 esbuild / TypeScript 预检通过。磁盘完整清单和前后 SHA-256 相同；文件监听期间收到 `change` / `rename` 通知，不能据此证明全程零瞬时写入，只能证明取样时内容一致。期间事件见[脱敏验收记录](c1-real-cli-qa.json)。复测入口为[临时 QA 脚本](../../scripts/qa-real-c1.mjs)。同日[独立桌面 QA](c1-real-desktop-qa.json)用正式 `Catalog.prepare` 在隔离 Profile 预导入同一合成 TS 目录；随后在真实 Electron UI 中选择源码第 2 行并发送方案。真实 app-server 调用 `room_read_evidence` 读取范围 ID `f1125ccabadd07072`，界面显示原文与候选 diff、基线与候选 TypeScript 预检及无 preload 沙箱基础渲染探针；点击「确认方案，不执行修改」后，关闭并用同一 Profile 重启，界面回看与 SQLite 话题记录一致。产品目录根与 `src` 的完整清单、前后 SHA-256 相同；`fs.watch` 在首次启动近旁收到四条 `change` / `rename` 通知，来源未知，事件时的采样哈希不变。无模型 `Catalog.prepare` 对照在监听启动后 12–13 毫秒复现同名四条通知，前后哈希、大小、mtime、ctime、inode 均不变；延迟 150 毫秒再监听的对照没有通知。这支持样例创建后延迟送达的解释，不能证明过程中从无瞬时写入。原生目录选择器及导入点击未覆盖；此 TS 样例只验基础渲染，不验票务计价规则。`npm run test:room` 为 78/78 通过。常规 `npm run room:c1 -- --check` 曾在 `verify-shell.mjs` 的 `modal backdrop` 等待处退出，后来一次完整运行以退出码 0 通过 `PANEL PASS`、`ROOM C1 PASS`、`ROOM A2 PASS`、`ROOM B PASS`；文档复核时单次重跑以退出码 1 停在更早的 `wc.capturePage()`，报 `Current display surface not available for capture`，未到弹层或 C1。弹层断言要求安全预览图，但前次拒绝发生在图像生成、IPC、加载还是解码阶段仍未知；该失败不能由后续通过倒推根因。脱敏日志摘要及无模型监听对照见[常规回归记录](c1-regular-qa.json)。独立真实桌面链路不依赖该弹层图。C1 票务业务规则和故障用例仍待复核；未启动 C2a 写入。复测入口为[独立桌面 QA 脚本](../../scripts/qa-desktop-c1.mjs)。

顺序实测 `npm run test:room` 与 `node scripts/run-tests.mjs --room --concurrency=2` 均为 78/78 通过。前者先清理并编译 `dist-electron`；若两命令并行，裸 runner 可能在清理期间因 `ERR_MODULE_NOT_FOUND` 失败。本次未复现 77 项计数，当前源码下两者的选择范围相同。

`npm run room:c1 -- --check` 设计为在独立测试目录覆盖真实页面、模拟 Agent 工具取证、价格预检、二次修订、只读确认与历史；一次完整运行通过这些阶段，另一单次重跑因初始显示表面截图不可用提前退出。原页面的两张票仍为 ¥396，候选两张 ¥297、三张 ¥495。专项测试包含 BOM、CRLF、相同文本的不同位置、重叠替换、受限新建及名称与前缀碰撞、同版本有效主回答选择、失败任务收尾、过期现场、TypeScript 类型错误、语法错误与缺失依赖。以下全仓数字仅对应 C0 基线。

同一命令还会继续运行 A2 与 B 的图形验收。B 看板用可见面板中的 Board 搜索框定位讨论记录，录音取消在 `ROOM_TEST=1` 或 `ROOM_TRACE=1` 时仅记录触发源、产物标识、窗口焦点和采样数量，不记录音频、转写或源码；若出现取消，可据触发源区分窗口失焦、导航和宿主停止，未出现日志时不能推断触发源。

### C0 接入验收记录

本次在本机开发环境检查，以下结果用于复核这次升级。后续每轮发布需重新执行上表命令。

| 范围 | 结果 | 能够确认的行为 |
| --- | --- | --- |
| 全仓回归 | 1,374 项中 1,361 项通过、13 项按条件跳过、0 失败 | 包括工作台和讨论室。跳过项涉及 Windows 及终端守护进程等环境条件 |
| 讨论室专项 | 65 项全部通过，已包含在全仓范围中 | 旧数据迁入、线程与证据复用、并发隔离、场景恢复、版本、成员、协议与方案约束 |
| 数据恢复 | 首次导入和重新打开均为 2 个产物、5 个话题、7 轮问答 | 以旧目录作只读输入，新库写入临时目录。分别核对话题 ID、轮数、成员数与工作流身份。损坏目录演练不触发工作台恢复 |
| 桌面交互 | A2、B 验收通过 | 真实页面在同一窗口切换。圈选「Workstream 编排」定位到 [NewConversationModal.tsx](../../src/components/launcher/NewConversationModal.tsx) 第 301 行和上层组件。验证版本双向切换、中文转写、任务干预、导入及附件 |
| 构建 | 主进程、类型、架构检查与 Vite 构建通过 | 前端仍有超过 500 kB 的分块告警，后续按加载耗时评估拆分 |

桌面验收使用模拟麦克风、合成中文样本和测试 Agent。未调用收费模型、未实测真人麦克风或讯飞在线转写，也没有安装应用更新。真实模型回答准确率、任意外部 Electron 接入和授权改码都不属于这次验收结论。

### 运维与后续升级

**排障。** 可开启 `ROOM_TRACE=1` 记录短命令 traceId、阶段、生成序号与耗时，日志不附原始提问、附件、截图、凭据和源码。后续为 Agent 首字、工具读取、授权、构建和定位补充分段指标。QA 的用户数据与截图使用独立临时目录，预览构建使用项目内独立临时目录以解析依赖，正常结束后清理。

**升级检查。** 记录新上游提交与共同祖先，检查主窗口身份、设置、更新退出、Profile 版本、驱动实验能力和 Git 策略。保留独立分支及旧目录。在临时目录复演导入和第二次打开，核对产物、话题、轮次、引用图片和源码开关。不要将通过模拟驱动的结果当成线上模型验证，也不要在普通回归中自动调用收费评测。

### C 批次增量验证记录（2026-12-22）

- 内容寻址：合成目录测试核对同内容跨版本只存一个对象、硬链接身份、宽限期预览、回收令牌单次消费及仍引用对象的读取。对象配额达 1 GiB 时暂停新增版本。
- 原目录写回：仅合成源目录测试核对独立授权单次消费、基线冲突拒绝、完整写入与重启状态。真实用户产品目录未用于测试。
- WAL：隔离子进程分别在 prepared 与 writing 的文件 WAL、SQLite 回执，以及首个和末个文件发布点退出；重启后核对混合状态停止自动重试、完整后像只进入验证。此项为进程中断注入，未模拟存储设备掉电。
- 原生授权：Node IPC 测试使用 Electron stub；真人在真实原生窗口确认、拒绝和重复点击尚未取得证据，不能以 stub 代替。可重复启动的隔离合成目录入口、窗口标志、人工步骤和脱敏取证见 [C2 原生授权人工验收](c2-native-manual-qa.md)；入口 smoke 仅证明真实 Electron 窗口启动且未自动打开授权窗口。

**C2 复审边界（2026-12-22）。** 发布和撤销先固定产物 ID 与目标版本；切到其他房间时只静默归档，不抢前景布局，回到该房再载入最新版。长时间 Web 检查与预览加载在短命令队列外完成；磁盘写入和目录记录按产物串行，写入后检查失败明确提示从 `c2-rebuild` 继续。同房原生授权窗口互斥。原目录写回只支持首轮；第二轮及以后请导出 Patch 人工核对。真人授权和物理断电仍未验证。

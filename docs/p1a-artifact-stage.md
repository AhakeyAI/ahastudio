# P1a 网页产物舞台

在项目或 Workstream 的文件面板中，单击 HTML 行末的「预览」打开静态页。也可输入已启动的本地 HTTP 服务地址，单击「预览本地服务」。有会话或终端时默认在第二窗格打开。舞台宽度小于 880 CSS 像素时沿用已有上下分屏规则。

## 版本和数据

- 静态入口只读冻结到内存，刷新重新读取，沿用 P0 忽略规则且不修改活动基线。读取已有版本直接传入快照 ID。快照按所选目录建立，即使它位于 Git 仓库内部也不会扩大到父目录。
- 静态资源由随机回环端口提供。请求须同时匹配精确 Host 和私有分区添加的随机请求头，仅允许 GET 和 HEAD。资源有 MIME 白名单，来自已校验清单和 SHA-256 对象，每个对象最多 32 MiB。资源不存在或校验失败不会回退到工作树。换版先加载新视图，再替换旧视图并关闭旧端口。
- 本地 B/S 只接入已经运行的服务。支持 HTTP 回环主机 127.0.0.1、localhost、[::1] 和本地 WebSocket。应用不会启动构建、装包或改写项目。本地服务本身处理用户交互时仍可能改变自己的数据。
- 产物标签和元数据不持久化。每次打开均重新验证目录和入口，创建新的隔离分区。关闭标签、主窗口重载或渲染进程退出时清理视图和静态服务。

## 实现边界

`electron/artifacts/` 是纯 Node 模块。注册中心目前只注册 WebSurfaceAdapter。目录探测复用 inspectWorkspaceDirectory 和禁选检查。ArtifactWorkspaceBinding 提供列版本和捕获快照原语，ArtifactViewHost.switchVersion 协调滚动现场与视图替换。

`electron/artifact-host/` 托管 sandbox、contextIsolation、禁用 Node 的临时分区，不向网页暴露主框架 preload。禁止新窗口、下载、外部重定向和权限申请。主窗口安全头保持原状。探针脚本随 copy-preloads 分发，仅在世界 1012 注入。

`electron/ipc/artifacts.ts` 使用主窗口发送方校验和严格 schema。artifacts 提供 detect、open、dispose、switchSnapshot，artifactView 提供 setStageRect、setBounds、setOverlayHidden、command、onState。开关圈选、清除、校验、定位和恢复都经该桥接。选区校验绑定实例和一次性生成的 token。

## 证据与讨论室挂点

- StageLayerHost 将产物插入底层。仅主进程可调用 registerFloatingOverlay，传入受信任的 file、preload、尺寸和可选 instanceId。透明控件使用 room-controls 分区，返回 resize、dragTo、dispose，拖动接收窗口内容坐标，按舞台可移动范围保存相对比例。WorkspaceStage 提供隔离侧槽 sideOverlaySlot 和只读舞台矩形。遮罩通过 StageOverlayCoordinator 计数，同时隐藏两层。
- 选区命中密码、已填写的敏感控件、不可检查表面或可疑文本时拒绝截图。截图前后对比几何、视口、DOM 修订和缩放。返回 v1 数据包，含 DOM 锚点、位置、短标签、PNG 缩略图和摘要。Web 选区没有可靠的源码行映射，excerpts 为空。
- 主进程 ArtifactEvidenceService 仅向消费者提供副本。渲染端 artifactEvidenceBus 支持读取、订阅、校验、高亮和在已打开的产物上回溯。点击「发送到对话」重新校验租约，通过 PanelPreview 的 deliverPrompt 将结构化选区摘要、快照 ID 和截图哈希发送至所选 Agent 或桌面会话。截图字节留在预览，不注入纯文本通道。
- 统一版本下拉、跨形态历史恢复、Mock 浮窗合约验收留在后续批次。本批没有讨论室业务、办公文档、CLI 适配或原生窗口捕获。

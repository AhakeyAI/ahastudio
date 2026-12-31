# 生成式界面（HTML 组件）

助手可以在对话里直接给出一个能操作的界面：图表和对比、选方案或填参数的表单、可点的界面原型。每个组件是一份完整的 HTML，在沙箱里运行。功能参照 Pi Roam 的 `html-widgets` 插件实现（MIT，见 `THIRD_PARTY_NOTICES.md`）。

## 使用

- 直接对助手说要看什么、选什么即可。Codex、Claude Code、Pi 等带 MCP 的对话都有这组工具；Workstream 编排对话和 Swarm 协调对话也有，子 Agent 和 Swarm 成员没有。
- `/widget`：列出这个对话的组件，或粘贴一段 HTML 新建。`@` 可以在消息里引用组件。
- 卡片上可以切换版本、放大、看源码、重新加载、允许联网、删除。
- 在[成果画布](browser-p4.md)中可固定组件、展开预览、对比源码、恢复历史、标注和导出。画布开关为 `widgetCanvasEnabled`，默认开启。
- 设置里有独立开关（`htmlWidgetsEnabled`，默认开）。它不依赖自动记忆和自动组队。已经打开的对话要重启 CLI 后才能看到工具。

## 只有本人能做的事

| 动作 | 规则 |
| --- | --- |
| 发消息 | `aha.send` 只在组件外弹出确认条，以字段列出内容（结构太复杂时显示 JSON），本人点「发送」才发出；消息以「[组件「…」第 N 版发来]」开头，不会被当成命令。也不算授权：蓝图确认、权限放行、目标开始这些需要本人确认的操作，主进程会拒绝用这种消息充数（`electron/agent-runtime/widget-message.ts`） |
| 填输入框 | `aha.fill` 只写进输入框，不发送 |
| 联网 | 默认关闭；本人按组件允许，只放行 https。助手改出新版本后先断开，卡片上重新问一次。对话自己没有联网权限时，助手不能在联网的组件里运行代码或改它的状态 |
| 固定、读取工作区、删除 | 只能在界面上点；助手的工具里没有这些操作 |

`aha.send` 和 `aha.fill` 只在组件拥有键盘焦点时有效，刚加载或在后台运行的组件不能主动弹出。

## Workstream 面板

组件有两种归属（记录里的 `scope`）：

| 归属 | 怎么来的 | 什么时候删除 |
| --- | --- | --- |
| `session`（默认，旧记录没有这个字段） | 对话里做的、`/widget` 粘贴的 | 对话关闭 |
| `workstream` | 协调者用 `WidgetMake(scope="workstream")`；本人在卡片上点「固定到 Workstream」；在「面板」里粘贴；模板的 `initialWidgets` | 删除 Workstream，或本人删除组件 |

- 右侧「面板」标签显示已固定的组件，可以收起、换版本（在「…」菜单里）、放大、看源码、重新加载、删除。有固定组件的 Workstream 会自动带上这个标签。
- 「固定到 Workstream」保留全部版本和 `aha.state`。「取消固定」只是不再展开显示，组件仍归 Workstream，在「未固定」列表里。
- 卡片、放大窗口和面板是同一个组件的不同窗口，`aha.state` 和 `aha.presence` 共享。
- 面板里的 `aha.send` 和 `aha.fill` 都交给当前的协调者对话，仍要本人在组件外点「发送」。

### 读取工作区（`aha.workspace`）

只有归 Workstream、并且打开了「读取工作区」的组件才有 `aha.workspace`：`watch`（马上给一次，之后有变化再推，500ms 内合并成一次）、`get`、`readDoc`。没有任何写入或执行的方法。

- 开关只有本人能切换。协调者建的面板默认打开，本人固定或粘贴的默认关闭；主进程每次请求都重新检查，关掉后立即失效。
- `needsPerson` 是等本人处理的数量，和活动中心同一口径：权限请求、提问、结果未知的代理，以及目标、蓝图、合并这类决定。
- 快照逐个字段挑选（`electron/widget-workspace-host.ts`）：不含工作目录、工作树、令牌。标题和目标是自由文本，里面的本机绝对路径换成 `<路径>`，像凭据的内容打码。
- `readDoc` 只读共享空间里的文本文档，路径用共享空间自己的规则校验，单次最多 64 KiB，超出就拒绝。正文原样返回，不打码。
- 同时允许联网和读取工作区的组件能把读到的内容发出去，打开第二个开关时会再问一次。
- `electron/widgets/` 不导入 `electron/workstream/`：接口在 `widget-workspace.ts`，由 `main.ts` 接上。

## 沙箱

- 每个窗口通过 `aha-widget://<随机主机名>/` 加载，iframe 只有 `allow-scripts allow-forms allow-modals`，来源为 `null`：拿不到应用文件、存储、预加载桥接和父页面。
- 响应自带 CSP（`electron/widgets/widget-frame.ts`）：默认 `connect-src 'none'`，禁止嵌套框架、表单外提和 `<base>`。
- CSP 管不到 WebRTC，所以主窗口开启 `nodeIntegrationInSubFrames`，让 `preload.cjs` 在子框架里只做一件事：删掉 WebRTC 构造器。桥接只在主框架暴露。
- `allow-forms` 是必需的：没有它，表单的 `submit` 事件不会触发。真正外提仍被 `form-action 'none'` 拦下。

## 脚本接口

`aha.state`（跨版本和重启保存的 JSON，最多 1 MiB）、`aha.send`、`aha.fill`、`aha.theme`、`aha.presence`，Workstream 面板另有 `aha.workspace`。完整说明就是助手读到的 `WidgetRead(what="guide")`，正文在 `electron/widgets/widget-mcp.ts`。

## 外观

- 没写样式的 HTML 默认就和应用一致：`electron/widgets/widget-base-style.ts` 给标题、按钮、输入、表格等定了样式，另有一小套 `aha-` 类（`aha-options`、`aha-stat`、`aha-bar`、`aha-table` 等），助手从指南里学到。
- 这些规则全部写在 `:where()` 里，优先级为零，组件自己的样式总能盖过它们。新增规则也必须这样写，有单元测试检查。
- 颜色由 `src/lib/widget-client.ts` 按当前主题算好后传进去。图表用 `--aha-chart-1` 到 `--aha-chart-6`（`tokens.css` 的 `--chart-*`），状态色只表示状态。
- 确认条和发出去的消息共用 `WidgetValue`；助手收到的仍是 JSON 原文。

## 代理工具

| 工具 | 作用 |
| --- | --- |
| `WidgetMake` | 新建；返回版本，以及它在屏幕上跑出的错误 |
| `WidgetEdit` | 写下一版：整份 HTML 或精确替换，要么全成要么不动 |
| `WidgetRead` | 指南、列表、源码、状态、错误、打开的窗口 |
| `WidgetState` | 改保存的状态，打开的窗口立即更新 |
| `WidgetRun` | 在打开的窗口里运行一段代码并取回结果 |

组件后来才出的错，会在本人下一条消息时告诉助手一次；Workstream 的面板出错时告诉协调者。

谁能碰哪些组件：普通对话只有自己的；Workstream 协调者有当前对话的，加上所属 Workstream 的全部面板（换对话、换脑、换 CLI 之后也一样）。对话的组件一旦固定到 Workstream，就只归协调者管，原来的普通对话不能再读写它，因为在组件里运行的代码能读到工作区。

## 存储

组件保存在 `app-state.db` 的 `state_documents` 中，没有改 Schema。每个组件有 `widget:<id>` 记录和 `widget-state:<id>` 当前数据，归属是记录里的可选字段。每版源码用 `widget-html:<id>:<版本>` 保存，离开版本的数据快照用 `widget-snapshot:<id>:<版本>` 保存。时间线只存引用。删除时机见「Workstream 面板」；启动时清理漏删的。单份 HTML 最多 1 MiB。

## 已知限制

- 卡片高度最多 900px，更高的内容在卡片内滚动。
- 「放大」和画布会接管对话卡片的交互，切换显示位置会重新加载，没写进 `aha.state` 的输入不会带过去。Workstream「面板」里的那一份不受影响，两边共享 `aha.state`。
- 历史版本离线只读，只能读取自己的数据快照。
- 装回没有 Workstream 面板的旧版本时，旧版本把面板当成普通组件，会在来源对话关闭后删掉它们。
- 离开屏幕很远的组件会卸载；动过的最多保留 6 个。很长的对话会回收远处的卡片，没写进 `aha.state` 的输入会丢。

## 验证

```bash
node --import ./tests/register-electron-stub.mjs --test tests/html-widgets.test.mjs
node scripts/widget-sandbox-smoke.cjs      # 需先 npm run build:electron；真实 Electron，统计每个连接和数据包
npm run test:e2e:ui -- 06                  # 需先 npm run build
node --import ./tests/register-electron-stub.mjs scripts/widget-acceptance.mjs --cli codex   # 真实 CLI，消耗额度
```

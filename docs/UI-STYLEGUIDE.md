# AhaStudio UI 规范

本文件规定 AhaStudio 渲染层的视觉与交互规则。令牌的取值以 `src/styles/tokens.css` 为唯一权威来源；本文只描述**角色与规则**，不重复数值。规则参考 Orca 的 `docs/STYLEGUIDE.md` 与 `docs/styleguide/ux-rules.md`（MIT），按 AhaStudio 的纯 CSS 约束改写。

整体气质：**安静、克制、界面退居内容之后**。色彩只留给强调（选中、焦点、主按钮）和状态（运行、待拍板、错误、未读）。拿不准时：

- 先用 `--ink-muted` / `--bg-hover` / `--border-subtle`，再考虑颜色；
- 先用 CSS 变量，绝不写新的 hex；
- 先用 `src/components/ui/` 里的原语，再写自定义 CSS。

## 1. 主题源

- 主题只由 `<html data-appearance="light|dark">` 决定，由 `src/lib/document-theme.ts` 根据 `terminalSessionStore` 的外观偏好写入。主窗口、设置页、Portal 浮层全部只认这一个属性。
- **禁止**在组件 CSS 中使用 `@media (prefers-color-scheme: ...)` 或给某个容器单独打 `data-appearance`。需要深色专属值时写 `:root[data-appearance="dark"] .your-component { ... }`，并且优先改成两套主题都成立的派生写法（`color-mix()`），让覆盖块根本不需要存在。
- 切换主题时 `document-theme.ts` 会临时加上 `.theme-transition-disabled`，所有过渡被关闭一帧，避免调色板分段变色。不要给颜色变量写会跨主题切换生效的长过渡。
- Electron 冷启动底色（`electron/renderer-security.ts` 的 `themeBackgroundColor`）必须等于 `--bg-canvas`，否则启动会闪白/闪黑。

## 2. 颜色

### 2.1 种子色与派生

只有 4 个种子色，其余表面、边框、悬停、柔和底色全部用 `color-mix(in srgb, ...)` 从种子派生：

| 种子 | 浅色（Catppuccin 护眼定制） | 深色（Catppuccin Mocha） |
| --- | --- | --- |
| `--seed-accent` | `#8839EF` | `#CBA6F7` |
| `--seed-bg` | `#F2F5EF` | `#1E1E2E` |
| `--seed-fg` | `#4C4F69` | `#CDD6F4` |
| `--seed-user-bubble` | `#DCE0E8` | `#313244` |

需要新的浅底色时：`color-mix(in srgb, var(--某令牌) N%, var(--bg-canvas))`，不要发明新 hex，这样浅深两套自动一致，后续用户自定义种子色也不会割裂。

### 2.2 角色

| 令牌 | 用途 | 不要用于 |
| --- | --- | --- |
| `--bg-canvas` | 主画布、对话区、终端底 | — |
| `--bg-sidebar` / `--bg-chrome` | 左栏、顶栏、右栏底 | 卡片 |
| `--bg-surface` / `--bg-popover` / `--bg-input` | 卡片、浮层、输入框 | 大面积背景 |
| `--bg-hover` / `--bg-hover-subtle` | 列表行、幽灵按钮的悬停 | 选中态 |
| `--bg-selected` | 持续的“当前项” | 悬停 |
| `--ink-primary` / `--ink-strong` | 正文 / 标题 | — |
| `--ink-muted` / `--ink-faint` | 次要信息 / 占位、时间戳 | 正文 |
| `--accent` + `--accent-ink` | 主按钮填充及其文字、开关开启、活跃指示条 | 装饰、悬停、次要按钮 |
| `--accent-soft` / `--accent-text` | 轻强调胶囊底色 / 链接与强调文字 | 主按钮 |
| `--focus-ring` | `:focus-visible` 轮廓 | 常驻装饰 |
| `--chat-user-bubble` | 对话中用户气泡 | 其他卡片 |
| `--border-subtle` / `--border-strong` | 1px 分割线 / 控件描边 | — |

### 2.3 语义状态色

`--status-success` / `--status-warning` / `--status-danger` / `--status-info`，各带 `-soft`（底色）与 `-ink`（小字号文字安全版）。

- 只表达状态：成功/运行、待拍板/授权提醒、错误、未读。**严禁当装饰色。**
- 文字一律用 `-ink` 变体：浅色下原色对小字对比度不足。
- **取消、手动停止、关闭不是错误，不能用红色。** 只有删除、丢弃等不可逆操作和真正的错误状态用 `danger`。
- Git 装饰只用 `--git-*` 与 `--diff-*`，不要拿来表达别的状态。

## 3. 层级（Elevation）

严格 3 档，不允许第 4 档：

1. **1px hairline 边框**（`--border-subtle`）：几乎所有东西的默认。
2. **`--shadow-xs`**：描边按钮、嵌入卡片、分段控件的选中块。
3. **`--shadow-floating`**：浮层、菜单、弹窗、Toast、Tooltip。

觉得需要比 floating 更重的阴影时，你要的通常是焦点环。

材质细节（不是新的层级，只是这三档的做工）：

- **顶部内高光 `--highlight-top`**：一条 1px 的受光边，已并入 `--shadow-xs` 与 `--shadow-floating`。单独使用只限于不带阴影的色块（用户气泡、代码块、图标底）。
- **实心按钮**（主按钮、危险按钮）用“顶部亮线 + 底部暗线 + 贴地小阴影”，不用渐变。
- **浮层材质**：`Popover` / 菜单 / `Toast` / 命令面板 / 输入框上方的选择器用 `--bg-floating`（半透明）并且**必须同时**写 `backdrop-filter: var(--blur-floating)`；没有模糊的地方继续用不透明的 `--bg-popover`。`Dialog` 与 `Tooltip` 保持不透明，正文区不使用模糊。
- **遮罩**用 `--overlay-scrim`，最多叠 2px 模糊。
- `Tooltip` 用更轻的 `--shadow-tooltip`（floating 的轻量变体）。
- **同心圆角**：外层圆角 = 内层圆角 + 内边距。菜单外壳用 `--radius-menu`（10 = 条目 6 + 内边距 4）。
- **焦点**：按钮与行是 2px `--focus-ring` 轮廓；输入类控件是 `--focus-ring` 细边加 3px 柔光（`color-mix(in srgb, var(--accent) 16%, transparent)`），用过渡浮现。

## 4. 字体与字阶

- 无衬线：`--font-sans`（`Geist` 优先，中文回落到 PingFang SC / Microsoft YaHei UI / Noto Sans SC）。不要再按平台硬编码 `Segoe UI`。
- 等宽：唯一的 `--font-mono`。路径、代码、终端相关 UI、字面量都用它。xterm 无法读取 CSS 变量，使用 `src/lib/terminal-appearance.ts` 里与之保持一致的 `TERMINAL_FONT_FAMILY`。
- 字阶：

| 令牌 | 字号 | 场景 |
| --- | --- | --- |
| `--fs-body` | 14px | 正文、对话、默认按钮 |
| `--fs-dense` | 13px | 侧栏、列表、密集行 |
| `--fs-meta` | 12px | 辅助信息、路径 |
| `--fs-label` | 11px | 分组标签（`font-weight: 600`、`letter-spacing: 0.05em`） |

- 会跳动的数字（计时、百分比、计数）加 `.tnum`（`tabular-nums`），避免横向抖动。

## 5. 圆角

`--radius-xs`(4) / `--radius-sm`(6) / `--radius-md`(8，按钮与输入框) / `--radius-menu`(10，菜单与 Toast 外壳) / `--radius-lg`(12，卡片与弹窗) / `--radius-pill`（徽标）。照着最近的原语选，不新增圆角值。

## 6. 滚动条

只有 3 种，不写第 4 种：

1. **默认**：全站自动生效（`tokens.css` 的全局 `::-webkit-scrollbar`）。
2. **`.scrollbar-editor`**：代码、Diff、终端等需要更宽抓取区域的编辑面板。
3. **`.scrollbar-sidebar`**：侧栏，仅悬停时显示滑块，内容放得下时不留槽。

注意：只使用 `::-webkit-scrollbar` 系列；一旦设置标准的 `scrollbar-width` / `scrollbar-color`，Chromium 会忽略伪元素样式。

## 7. 组件与原语

- 优先使用 `src/components/ui/` 的原语：`Button`（`default` / `secondary` / `outline` / `ghost` / `ghost-inset` / `destructive`）、`Input`、`Select`（含 `SelectBox`）、`Segmented`、`Badge`、`Tabs`、`Switch`、`Card`、`Collapse`、`LoadingSpinner`、`Toast`、`ShortcutChip`、`TitleTooltips`，以及基于 Radix 的 `Dialog` / `Popover` / `DropdownMenu` / `ContextMenu` / `Tooltip`。
- 原语的交互底层来自无样式的 `@radix-ui/react-*`，视觉 100% 由纯 CSS 和本文令牌提供；不引入 Tailwind、CVA 或任何带样式的 UI 框架。
- 选型：
  - `Tooltip` 只给图标按钮命名，不放交互内容或关键信息；**不再使用浏览器原生 `title`**。仍写着 `title` 的元素由根部的 `TitleTooltips` 接管，显示为同一种应用内气泡，系统原生气泡不会出现。
  - `DropdownMenu` 点击菜单；`ContextMenu` 右键菜单；`Popover` 点击展开的表单/选择器；`Dialog` 只用于必须先做决定的阻塞场景。
  - 短暂反馈走全局 `toast`（`src/lib/toast.ts`），持续状态用行内文字 + `Badge`。
  - 不使用原生 `<select>`：单选下拉用 `Select`（已有 `<option>` 写法的地方用同形的 `SelectBox`），两三项互斥切换用 `Segmented`（选中项为深色块）。
- **按钮**：`default` 是一个流程里唯一的肯定操作；旁边的次要操作用 `secondary`；工具栏用 `outline`；图标按钮和行内触发用 `ghost`；滚动容器内部用 `ghost-inset`（焦点环收在内部）；`destructive` 永远不用于“取消”。
- **快捷键提示**一律用 `ShortcutChip`，自动在 macOS 显示 `⌘`、其他平台显示 `Ctrl+`；文案必须与真实绑定一致，不出现在“取消/关闭”上。
- 所有浮层：挂到 Portal，`-webkit-app-region: no-drag`，输入法组合态下按 Esc 不关闭浮层，打开时让原生浏览器视图让位。

**设置页**：一律用 `src/components/settings/SettingsLayout.tsx` 的 `SettingsPage` / `SettingsGroup` / `SettingsRow` / `SettingsSwitchRow`。相关的设置放进同一张卡片，行与行之间只用细线；左边是名称和一句说明，右边是控件；适用于整组的说明写在卡片下方。立即生效的设置用开关或分段控件，不加保存按钮；需要一起提交的文本（如密钥）才在卡片底部放保存。

## 8. 加载与反馈节奏

| 耗时 | 表现 |
| --- | --- |
| `< 100ms` | 什么都不显示，不闪烁 |
| `100ms – 1s` | 只禁用触发控件 |
| `≥ 1s` | 延迟 `--loading-reveal-delay`（200ms）后再显示 spinner |

- 按钮进入加载态时预留宽度（spinner 替换图标而不是插入文字），防止布局跳动。
- 文案不夸大：没有真实结果数据前用中性的过程措辞（“正在检查…”），“已跳过 / 已完成 / 已验证”这类结果词只在拿到真实结果后使用。

## 9. 动效

动效只表达三件事：操作被接收了、东西从哪里来、状态变了。数值全部来自 `tokens.css`，不手写毫秒和贝塞尔。

| 令牌 | 用途 |
| --- | --- |
| `--ease-standard` | 悬停、颜色、小的状态变化 |
| `--ease-out-expo` | 入场、展开、指示器到位 |
| `--ease-spring-soft` | 开关拇指、滑块、对勾、徽标弹出（只用于 `transform`） |
| `--ease-in-out` | 在两个位置之间移动的面板 |
| `--ease-exit` | 退场（加速离开） |
| `--dur-1`(100ms)，别名 `--dur-micro` / `--dur-fast` | 按压、图标切换、悬停、焦点、所有退场 |
| `--dur-2`(180ms)，别名 `--dur-base` | 浮层入场、开关、展开折叠 |
| `--dur-3`(240ms)，别名 `--dur-panel` | 弹窗、侧栏内容、视图切换、空态入场 |
| `--press-scale` / `--pop-offset` | 按压缩放量 / 浮层位移量 |

时长只有这三档。组件 CSS 里不写毫秒数，一律引用令牌（错峰入场的 `animation-delay` 除外）。

规则：

- **只动 `transform`、`opacity`、`filter`**（以及 `.aha-collapse` 的网格行高）。不对宽高、边距、`top/left` 做过渡。
- **浮层**：入场 `aha-ui-pop-in`（按 Radix 的 `data-side` 从触发点方向展开，`transform-origin` 用 Radix 变量），退场写在 `[data-state="closed"]` 上并带 `forwards`，Radix 会等动画结束再卸载。退场永远比入场快。
- **按压**：按钮 `scale(var(--press-scale))`，图标按钮 `scale(0.9)`；列表行只换底色不缩放。
- **选中指示**：`Tabs` 原语自带滑动指示器；自绘的标签条用 `::after` 加 `scaleX` 展开。
- **展开折叠**：用 `Collapse` 原语（`.aha-collapse`）。**对话时间线里的行只做淡入淡出**，不对盒子做过渡，保证滚动锚定和回合置顶测量不变；收起时先原地淡出（`useDisclosureExit`），再一次性移出布局。
- **过程分组**（`groupTimelineItems`，所有 CLI 共用）：读取、搜索、列目录单条也折叠；命令和工具调用连续两条起折叠。失败、被拒绝的步骤，以及文件修改、审批、消息和 Workstream 卡片始终单独显示，不藏进分组。
- **新内容**：`.aha-rise-in`（上移 4px 淡入）；多块内容用 `animation-delay` 依次 40ms 错开，最多 4 级。
- **状态**：运行中用 `aha-ui-breathe`（只动透明度）；待拍板只提醒一次，不循环；错误不抖动。
- **拖拽调宽**：悬停高亮延迟 `--loading-reveal-delay`，拖拽中不加任何过渡；栏宽变化不做动画（终端只重排一次），由栏内内容淡入承接。
- **降级**：`tokens.css` 已全局压缩过渡与动画；循环动画和位移类动画还要在各自的 `@media (prefers-reduced-motion: reduce)` 里显式 `animation: none`。
- 主题切换期间 `.theme-transition-disabled` 会关掉全部过渡，颜色过渡不要超过 `--dur-base`。

## 10. 终端与代码区

- xterm 主题（`TERMINAL_THEMES`）：浅色为 Catppuccin Latte ANSI 色表、底色 `#F2F5EF`；深色为 Catppuccin Mocha。
- Shiki 代码高亮使用 `catppuccin-latte` / `catppuccin-mocha`，代码块底色由 CSS 令牌提供，确保与画布融为一体，不出现一块生硬的纯白或纯黑。
- 改动这些调色板时，同步更新 `tokens.css` 的 `--bg-canvas` 与 `themeBackgroundColor`。

## 11. 视觉验收

每个 UI 改动都要在 `screenshot/` 下跑工作台预览（浅色 + 深色 + 960px 窄宽），逐项核对对比度、对齐、溢出与交互态，再参考 Orca 的 `docs/styleguide/ux-review-rubric.md` 逐屏走查。截图目录已被 gitignore，不提交截图。

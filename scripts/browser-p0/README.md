# AhaStudio 浏览器与画布 P0 验证记录

**补测结论：保留 WebContentsView，Windows 单屏范围的补充用例通过。** 原型已经能修复丢失的尺寸更新、拒绝过期截图，并在连接前检查实际目标地址。原始停帧的底层原因仍未确定。网络验证限于可观察的客户端与受控服务，未证明不透明代理的最终出口。按要求停在 P0，不进入 P1。

## P0 补充验证

在工作树根目录运行 `node scripts/browser-p0/supplement.cjs`，或在后面指定 `resize software`、`isolation`。每个任务在独立临时目录运行。原有回归命令仍为 `node scripts/browser-p0/run.cjs --compare`。以下链接指向本机保留的原始结果，不随 Git 提交。

### 150% 停帧和截图恢复

[修订前基线](../../screenshot/browser-p0/verify-u35nmn/baseline.json) 当次 17 次检查没有复现偶发停帧，所以将正常压力测试和故障注入分开。当前 [页面承载](page.cjs) 在拖动和抓帧时短时关闭后台节流，停止操作 300 毫秒后恢复原设置，隐藏和解除挂载时立即释放。依据 [Electron 后台节流说明](https://www.electronjs.org/docs/latest/api/web-contents#contentsbackgroundthrottling)，同一窗口其他页面也可能受到这段短暂调整的影响。未改变应用全局 GPU 策略。

拖动结束后在隔离环境核对实际视口与目标尺寸。丢失更新时重新应用最新边界并请求重绘，最多修复两次。仍失败时向宿主报告并暂停截图。截图按当前显示缩放核对图像尺寸，单次等待不超过 750 毫秒，临时合成错误最多尝试三次。页面切换或多次失败时返回空结果，调用方应保留实时网页并放弃本次覆盖层。

| [压力测试](resize.cjs) | 正常尺寸匹配 | 有效截图 | 拖动事件 | 遮挡循环 / 重新挂载 | 观测最大尺寸等待 | 退出残留 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [硬件合成](../../screenshot/browser-p0/verify-KR37nx/resize.json) | 52/52 | 42/42 | 64 | 5 / 10 | 33 ms | 0 |
| [强制软件合成](../../screenshot/browser-p0/verify-KR37nx/software.json) | 52/52 | 42/42 | 64 | 5 / 10 | 35 ms | 0 |

两种模式分别通过八个恢复检查。故意改变原生尺寸但保留原目标时，无需截图即可恢复。持续返回错误视口时，宿主收到停帧信号且截图被拒绝。其余检查覆盖错误尺寸图片、临时和持续 UnknownVizError、截图不返回、重挂时丢弃迟到截图、恢复正常抓帧及节流。记录中的三次布局修复来自主动制造的故障。拖动由 Electron 输入事件驱动，只有一台显示器。不能从这些结果推断驱动缺陷已消失。

### 外部网页出站隔离

[隔离用例](isolation.cjs) 使用独立 Session 和 [出站验证模块](egress.cjs)。[原始结果](../../screenshot/browser-p0/verify-wwg19j/isolation.json) 记录解析与连接决定。原先的限定网址用例保留用于回归，未把这些测试模块接入正式应用。

- 请求前拒绝非网页协议、带凭据的 URL、本机名称、回环、局域网、链路本地和保留地址。受控分区先完成固定代理设置、关闭旧连接、检查代理路由才创建页面。验证进程关闭 QUIC，网页限制非代理 UDP。参考 [Electron Session](https://www.electronjs.org/docs/latest/api/session#sessetproxyconfig)。
- 建立出站连接时复核所有 A/AAAA 结果。混合公网和私网、空结果、解析错误均拒绝。通过检查后只交付数字地址，TLS 证书验证仍由 Chromium 执行。测试网关另设独立的目的地限制，仅允许对 Electron 官方文档发起真实外连，合成来源仅在进程内响应，避免开放转发。
- 本机受控 DNS 对同一 flip.test 连续返回公网地址与回环地址，第二次收到拒绝。通过真实 UDP DNS 查询验证变化，第一次 HTTP 响应是合成数据，没有向示例 IP 发出连接。
- 直连及通过本机 HTTP 上游代理均实际加载 [Electron Session 文档](https://www.electronjs.org/docs/latest/api/session) 并校验 URL 与正文标题。直连 TCP 对端等于批准的 IP。上游代理收到数字 CONNECT 目标，客户端无法独立验证代理再向外建立的连接。代理必须属于可信部署边界。
- 两条路径都验证了跨来源重定向、子框架、图片、WebSocket、私有目标、混合解析和网关关闭后拒绝回退。IPv4 与 IPv6 测试服务先通过正向连通检查，再清零，最终 TCP 连接、HTTP 请求、升级请求均为 0。后台 Worker 的关闭后请求由原始限定来源套件覆盖。
- 尚未验证所有网站、全部第三方代理、实际局域网其他设备、全协议 UDP 或应用内真实账号。普通 HTTP 与 WebSocket 的负向用例用受控服务，真实公网正向验证使用 HTTPS。本轮证据不能用于放宽正式产品的外网授权。

### 回归与停止点

[重新运行原 P0 套件](../../screenshot/browser-p0/run-lfeAlp/results.json) 六个进程共 205 次断言通过，覆盖四档 DPI、登录重启、清除数据、后台请求与循环销毁。所有 CJS 脚本语法检查、npm run typecheck 和 check:arch 通过。只修改 scripts/browser-p0 内的原型和记录。下方保留首次实验记录，以便比较。

## 范围和复现

基于 main 1c38643，Windows、Electron 45.3.1、Node 26.12.1。独立原型只使用 Electron、Node 和已有 ws 依赖。没有接入工作台、真实控制面、正式 Profile、浏览历史或真实网站账号。运行时短暂显示测试窗口。先关闭依赖屏幕焦点的交互再测。

在工作树根目录运行 `node scripts/browser-p0/run.cjs --compare`。需要 Electron 可执行文件、IPv4/IPv6 回环和对 www.electronjs.org 的 HTTPS 访问。该脚本访问一次 [Electron 的 WebContentsView 文档](https://www.electronjs.org/docs/latest/api/web-contents-view)，其余测试使用受控页面。每轮用全新的临时目录，轮内多进程复用 runtime/session-data，结束后删除临时目录。输出写入独立的 screenshot/browser-p0/run-* 目录，受 Git 忽略。下方链接为这台机器上的本轮记录。

- [run.cjs](run.cjs) 启动各档缩放的进程并聚合结果。省略 --compare 时仅运行前四组。
- [page.cjs](page.cjs) 实现挂载、卸载、尺寸、显示、焦点、导航、截图和关闭，按文档与布局代次丢弃过期截图。
- [fixtures.cjs](fixtures.cjs) 提供测试登录页、模拟热更新通道、Service Worker、代理替身和双栈接收端。
- [probe.cjs](probe.cjs) 建立两个原生视图、临时分区和宿主对话框，运行断言并记录 PNG 与 JSON。

## 首轮对照记录

[原始结果](../../screenshot/browser-p0/run-PtZMFi/results.json) 共 205 次断言通过，包含不同进程重复执行的相同检查。设置缩放参数模拟 DPI，并非跨物理显示器拖动。

| 进程 | DPR | 合成状态采样 | Cookie 服务端判断 | 460 × 520 视口截图像素 | 通过数 |
| --- | ---: | --- | --- | --- | ---: |
| seed | 1 | GPU 启用 | 已登录 | 460 × 520 | 38 |
| restore | 1.25 | 软件 | 重启后已登录，随后执行清除 | 575 × 650 | 34 |
| cleared | 1.5 | GPU 启用 | 未登录 | 690 × 780 | 33 |
| stress | 2 | GPU 启用 | 未登录 | 920 × 1040 | 34 |
| dpi-repeat | 1.5 | GPU 启用 | 未登录 | 690 × 780 | 33 |
| dpi-software | 1.5 | 强制软件 | 未登录 | 690 × 780 | 33 |

- **承载。** 左侧实际加载 HTTPS 官方文档并核对 URL 与正文标题，右侧加载本地模拟项目。程序将分隔位置依次设为 340、390、580、460，最后一轮两页宽度均在 45 毫秒内观测到目标值。重新挂载后保留输入。测试了网页焦点、隐藏视图后宿主弹窗获取焦点、返回网页和拒绝页面弹窗。真实 React 菜单和键盘输入法仍待集成验证。
- **截图。** [双页分层合成](../../screenshot/browser-p0/run-PtZMFi/seed-split-layers.png) · [宿主弹窗](../../screenshot/browser-p0/run-PtZMFi/seed-modal.png) · [原始本地页](../../screenshot/browser-p0/run-PtZMFi/seed-page.png) · [冻结标注](../../screenshot/browser-p0/run-PtZMFi/seed-frozen-layers.png)。宿主 capturePage 不含原生子视图，双页图片由分别捕获的网页按布局坐标合成，不能证明实际桌面层级没有遮挡。右侧用固定矩形检验 Canvas 叠加，后台页面改色后冻结图仍保留原色。尚无交互式绘图工具。
- **登录。** 测试服务设置 10 分钟有效的 HttpOnly Cookie。相同分区跨进程保持，另一个内存分区未共享，清理后重启不再携带。未测第三方 OAuth、真实工作台启动清理或 Profile 恢复。
- **隔离。** 每个进程先验证两个测试接收端各能收到一次请求，再清零计数。对受限目标的 fetch、IPv6、图片、子框架、重定向、WebSocket、后台 Worker 及源标签关闭后的延迟请求测试中，接收端 TCP 连接、HTTP 请求、协议升级均为 0。允许的本地 WebSocket 收到模拟更新。测试页没有 Node 和工作台桥接。没有运行真实 Vite 热更新或向真实服务发送探测。
- **释放。** 200% 下额外创建并销毁 20 个视图，存活 webContents 数回到基线。每轮关闭宿主后剩余 0 个。该指标不能替代长期内存曲线。
- **检查。** 四个脚本 node --check 与 npm run typecheck（含 check:arch）通过。无生产路径改动，未运行全量应用测试和付费 CLI。

## 首轮遗留问题与失败证据（补测结果见上文）

1. **150% 偶发停帧。** [第一次宽度超时](../../screenshot/browser-p0/run-Bty2xp/cleared.json) 后将固定等待改为最多 1.5 秒观测。[另一轮失败记录](../../screenshot/browser-p0/run-OKqxOc/cleared.json) 显示两页仍停在 340/580，连续三次改变尺寸未生效，随后截图报 UnknownVizError。最后一轮加记原生宽度、页面可见性、GPU 与崩溃事件后，三组 150% 通过。尚不能确定根因，也没有证据证明禁用硬件加速能修复。不建议更改应用全局 GPU 配置。下一步对照实际拖动、窗口遮挡、跨屏切换和持续重挂，记录首次偏离的原生与渲染尺寸、进程事件与截图状态。验证失败时能退出冻结模式且不显示旧图。持续复现再按方案对比替代承载。
2. **任意外站的网络隔离未证明。** 本机 HTTPS 经环境代理。原型仅允许指定站点与测试来源；多数受限请求来自受控回环页面，另有 route.test 合成来源。模拟代理用预设的文档地址和回环地址做两次判定，不进行真实 DNS 切换或转发。它不能证明系统代理、最终解析结果、真实局域网和通用公网访问都受约束。下一步在受控网络中验证实际出站目标与策略一致，包含代理和无代理两条路径、私网、跨来源重定向、后台请求和默认拒绝。完成前不得把测试白名单放宽为任意网址。

未覆盖 macOS、Linux、真实多屏和工作台集成。原型仅用于 P0，未引入 P1 功能。

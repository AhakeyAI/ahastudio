# Windows 单窗口预览与 C01–C03 修订

本轮在第三轮固定版基础上增加 Windows 生产路径，并修订目录快照。下文为当前实现边界。验证使用模拟窗口、合成像素和隔离文件，未运行真实采集。原交付记录仍保留在阶段报告中。

## Windows 操作与信任边界

1. 在文件面板查找桌面来源，进入 Windows 单窗口舞台。点击“列出可授权的单窗口”，辅助程序枚举可见、未最小化且未隐藏的候选，排除当前应用及桌面外壳。进程号只用于排除自身。此时没有创建取帧池或开始捕获。
2. 对每个候选只在枚举时调用 [IGraphicsCaptureItemInterop.CreateForWindow](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow)，取得并持有 Windows.Graphics.Capture 的 GraphicsCaptureItem。入口只接受单窗口，不调用显示器接口、浏览器显示媒体或旧观察脚本。每次列表最多 128 项，随机令牌仅在本次子进程管道有效。列表显示对象提供的名称，不保留窗口号。重名、敏感、空白或无法判定的选项不展示。
3. 用户选中标题后点击“仅授权选中窗口”。辅助程序消费一次性令牌，主进程再次检查票据期限、目录、实例和可见性，确认后才发送开始指令。列表、授权和捕获共用同一个系统对象。创建 [自由线程帧池](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.direct3d11captureframepool.createfreethreaded?view=winrt-26100) 后仅将该对象传给 CreateCaptureSession。窗口号、标题、延时和关闭事件都不用于重新识别或换源。若原窗口退出，无路径自动转去同名窗口。
4. 只预览画面，不录音、不远控、不读无障碍树。帧尺寸须与池一致，原始宽高各不超过 8192，最多 16,777,216 像素。每次请求最多返回一张 1600 × 1200 以内的 PNG，首帧前不接受空闲消息。10 秒未出现首帧或收到非法数据即停止。静态窗口可在首帧后报告空闲。窗口名只作显示和隐私筛查，辅助程序会在编码前后检查系统对象所报的显示名，无法保证系统实时更新标题或画面始终不含敏感信息。没有 OCR。请在内容不明时停止。仅主动圈选、核对隐私并确认的裁片可保存并关联快照。
5. 首授沿用原 60 秒票据。取消、隐藏、切换、关闭、过期、不可用或断开后终止管道与子进程，旧列表和迟到帧失效，须重新选源。窗口尺寸变化需重新选择。禁止退回屏幕、音频、句柄轮询或事件推断。

## 构建与验证

Windows 构建要求 .NET 10 SDK。应用运行端使用自包含组件，支持 Windows 10 2004（19041）及以上 x64 和 ARM64，并要求 WGC 可用、D3D11 硬件设备可用且系统允许捕获。缺少组件、系统或权限不满足会明确拒绝。scripts/copy-preloads.mjs 在 Windows 调用 scripts/build-windows-capture.mjs，匹配当前构建架构，构建失败会阻断出包。electron-builder.json 解包 single-window.exe，.NET 许可及第三方说明随构建复制。发布流水线既有 Windows 目标仍为 NSIS x64。

可用 `node scripts/build-windows-capture.mjs x64 <临时输出目录>` 与 `arm64` 交叉发布，同时运行共享对象目录的合成测试。构建脚本核对 PE 架构。隔离验证还检查通过 ASAR 解包前后可执行文件摘要。交叉发布和模拟不覆盖 Windows 上启动、DWM/驱动、权限、真实取帧、官方签名及完整安装器。macOS 仍使用系统选择器，仅选择时核验标题。旧版同 PID 的 SIGSEGV 已有证据，根因未明。

- native/window-capture-tests 复用生产 WindowCatalog，验证正确原对象、同号同名替换、通知迟到或丢失、交接替换、取消、错误令牌、过期及二次消费。
- artifact-windows-item、artifact-window-authorization、artifact-native 验证显示器和旧编号拒绝、正常授权、隐藏、销毁、目录归属失效、首帧门禁、无请求多帧、无音频与浏览器取流、异常输出及超时。Electron 10 只运行合成模拟器路径。

## 快照修订

- **C01** 按卷实际查找规则文件，并用目录项原始拼写、设备号、文件编号和同一份内容完成当前扫描及复查。v3 清单摘要覆盖逻辑规则名到实际文件名的映射。历史恢复通过映射读取并校验目标对象。上级规则只记录相对层级、实际名称及摘要。歧义、规则变化、旧版清单无法证明缺项时拒绝删除。测试包含嵌套大小写、整库和局部恢复、同内容替换、真实卷与模拟大小写查找。
- **C02** Git 模式按 UTF-8 字节消费通配符，兼顾规范化路径，并保守合并既有字符匹配。明确的 core.ignorecase 分别处理，未知时合并两种排除结果。以 git check-ignore 对照中文、重音、组合字符、表情、祖先规则和普通 ASCII。仍保留安全排除，可能多排除部分文件。
- **C03** 获锁后先比较期望摘要，实际保存时再次比较。预写记录与活动基线分离，首份保护记录也不会替代空基线。派发前拒绝、取消或撤权只释放锁。退出早于驱动回执时仅保留保护记录。正常已执行的回合结束再更新活动基线。永久测试断言零派发、基线和脏项不变、锁可重取、显式回滚仍保留新增文件，另测重开及 PTY 提交重试失效。

第三轮脚本 edge、edgepartial、utf、rejected 和 rejected3 在额外隔离副本回放，核对文件实际存在性、基线、差异、派发计数和退出码。最终固定摘要、逐次自动化结果和所有跳过项保存在交接报告所在目录。

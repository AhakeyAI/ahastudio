# 硬件语音键（AhaKey）：固件 / 驱动要求与软件对接

本文是 5.5 寸 Gole2 Pro（F2 Pro）内置语音键的**接口契约**：固件按这里实现，AhaStudio 按这里解析。结构、PCB、外观的完整方案见方案文档（Canvas「5.5寸 Gole2 Pro 硬件语音键改装方案」）。

## 1. 已确认的决策

| 项 | 决定 |
| --- | --- |
| 主板资料 | 拿不到 ODM 原理图；USB 拓扑和空闲内部 USB 口由我们自己确认（第 2 节） |
| 短按 | 进入**通话模式**，再次短按结束通话 |
| 按住 | **按住说话**，松手发送 |
| 双击 | 打断当前回复 |
| 指示灯 | 不做；状态全部显示在屏幕上（AhaStudio 顶部状态条） |
| 关窗行为 | AhaStudio 关窗后常驻托盘，按键随时唤起窗口 |

原来考虑的「长按 2 秒」不单独做手势：按住说话没有时长上限，2 秒阈值会把 0.3–2 秒的短句（「好的」「继续」）误判成别的动作。长按的判定阈值定为 300ms，录音从按下的瞬间就开始，所以不会丢掉第一个字。

## 2. 没有原理图时，如何确认 USB 拓扑和空闲内部口

目标：确认短边两个 USB‑A 口是走 Hub 还是直连 CPU（PCH），以及板上有没有可以直接接小板的空闲内部 USB 口（4 针座或未贴片焊盘）。

### 2.1 软件法（Windows，不拆机，10 分钟）

1. 下载 Uwe Sieber 的 **USB Device Tree Viewer**（USBTreeView.exe，免安装）。
2. 把一个 U 盘依次插到短边上、下两个 USB‑A 口，以及长边两个口，每次刷新（F5）后记下它挂在哪个节点下：
   - 挂在 `Intel(R) USB 3.x eXtensible Host Controller` 的 Root Hub 某个端口下：**直连 PCH**。
   - 先经过一个 `Generic USB Hub` / `USB 3.x Hub` 再到 U 盘：**走 Hub**。在 Hub 节点上看 VID，`05E3` 为 Genesys（GL850G / GL3510 / GL3523），`2109` 为 VIA（VL817），`0BDA` 为 Realtek（RTS5411），`1A40` 为 Terminus（FE1.1s）。
3. 找空闲内部口：展开 Root Hub 和每个 Hub 的全部端口（包括没插设备的）。每个端口的详情里有 ACPI 给出的 `PortConnectorIsUserConnectable`（或 `ConnectionIndex` 对应的 `_UPC/_PLD` 信息）：
   - `UserConnectable: no` 且挂着设备：内部设备，常见是触摸屏控制器、AX201 蓝牙、HDMI IN 采集芯片。
   - `UserConnectable: no` 且**没有设备**：大概率是板上预留但没贴座子的内部口，或者走到未贴片焊盘。这正是我们要找的。
   - Hub 的下行口没有设备、外壳上也找不到对应插口：同样是候选的空闲口。
4. 也可以用下面的 PowerShell 一次导出所有 USB 设备及其父节点，结果发给结构 / 硬件同事：

```powershell
Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'USB\*' } | ForEach-Object {
  $parent = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName DEVPKEY_Device_Parent).Data
  $location = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName DEVPKEY_Device_LocationInfo).Data
  [pscustomobject]@{ Name = $_.FriendlyName; Id = $_.InstanceId; Location = $location; Parent = $parent }
} | Sort-Object Parent, Location | Format-Table -AutoSize | Out-File usb-topology.txt -Width 300
```

### 2.2 硬件法（拆机，配合 2.1 交叉确认）

1. **认芯片**：放大镜看主板丝印，找 Hub 芯片（GL3523 / GL3510 / GL850G / VL817 / RTS5411 / FE1.1s，QFN 封装，靠近 USB 口）。照片里网口旁边那颗带「2020 / 2407」字样的芯片需要近拍确认，可能是网卡或 Hub。
2. **追走线**：断电，万用表蜂鸣档，从短边 USB‑A 母座的 pin2（D−）、pin3（D+）出发，量到哪颗芯片的引脚导通。导通到 Hub 芯片就是走 Hub；没有中间芯片、只经过共模电感 / ESD 器件消失在 SoC 方向就是直连。
3. **找空闲座 / 焊盘**：寻找丝印为 `USB`、`J*`、`CN*` 的未贴片 4–5 针焊盘（1.25mm、2.0mm 或 2.54mm 间距）。判别方法：
   - 上电量对地电压：VBUS 约 5V，GND 为 0V，D+/D− 空闲时约 0V（有设备枚举后 D+ 约 3.3V 上拉）。
   - 断电二极管档量对地：D± 读数约 0.4–0.7V（接到了芯片的 ESD 二极管），悬空则无读数。
4. **判定**：

| 结果 | 接法 | 改动量 |
| --- | --- | --- |
| 找到空闲内部座 / 焊盘 | 小板 4 线直接接上（焊 SH1.0 / GH1.25 座或直接焊线），短边 USB‑A 可以保留也可以拆 | 最小，首选 |
| 短边口走 Hub | 拆一个 USB‑A，在它的 USB2 焊盘焊 4 线（pin1 VBUS、pin2 D−、pin3 D+、pin4 GND），SuperSpeed 焊盘悬空 | 小 |
| 短边口直连 PCH | 同上，电气上没有区别 | 小 |

小板只用 USB 2.0 全速（12Mbps）、电流不到 15mA，接在 Hub 下行口还是 PCH 根口都可以。

## 3. 手势与快捷指令映射

时序（固件和 AhaStudio 必须一致）：

| 参数 | 值 |
| --- | --- |
| 消抖 | 按下连续 5ms 稳定、松开连续 10ms 稳定才确认 |
| 长按阈值 | 300ms（按住超过即进入按住说话） |
| 双击窗口 | 250ms（第一次松开后 250ms 内再次按下） |
| 心跳周期 / 掉线判定 | 1000ms / 3000ms |

| 手势 | AhaStudio 在运行（收到心跳） | AhaStudio 未运行（固件兜底，键盘接口输出） |
| --- | --- | --- |
| 按下瞬间 | 唤起窗口（含托盘隐藏的窗口）并开麦预热 | — |
| 短按 | 进入通话模式：持续听写，默认每说完一句自动发送给当前会话；再次短按结束通话，麦克风转为静音待命 | `Win+H`：打开 / 关闭 Windows 自带语音输入 |
| 按住 ≥300ms | 按住说话；松手时立即收尾当前这句，等识别结果写入后发送（等同按 Enter）；通话中按住同样适用，松手后继续通话 | 按住时发 `Win+H` 开始听写；松手发 `Win+H` 结束，800ms 后发 `Enter`（可配置关闭） |
| 双击 | 打断当前回复（会话：中断本轮；终端：发 `Esc`） | `Esc` |

AhaStudio 内的补充规则：

- 识别结果写入当前标签页：会话标签进输入框，终端标签直接写入终端；终端里的「发送」是回车。
- 静音待命 60 秒没有任何按键后自动关闭麦克风、释放设备；下次按键重新打开（首次打开麦克风有约 0.3–1 秒初始化，这段语音会丢）。
- 「通话模式自动发送」可以在 设置 → 语音输入 → 硬件语音键 里关闭，关闭后通话中的识别结果只写入输入框。
- 在工具栏关掉麦克风会立刻结束通话或按住说话。

## 4. 固件 / 驱动要求

### 4.1 USB 设备

| 编号 | 要求 |
| --- | --- |
| U1 | USB 2.0 全速设备；`bcdUSB = 0x0200`；`bMaxPower` ≤ 50mA；配置描述符置 Remote Wakeup 位 |
| U2 | VID `0x1A86`；工程阶段 PID `0xFE5A`，量产 PID 向沁恒申请后同步修改本文、`electron/voice-button.ts` 和 `src/lib/voice-button-protocol.ts` |
| U3 | 字符串：Manufacturer `AhaStation`，Product `AhaKey Voice Button`，Serial 为芯片唯一 ID 的十六进制串；`bcdDevice` = 固件版本（BCD，如 1.2 → `0x0102`） |
| U4 | 复合设备两个 HID 接口，均为标准 HID 类，**不需要任何自定义驱动或 INF**，Windows 10/11 自带 `hidusb.sys` / `hidclass.sys` / `kbdhid.sys` 即可；macOS、Linux 同样免驱 |
| U5 | 上电到枚举完成 < 500ms；工作电流 < 15mA；USB 挂起时 < 2.5mA，挂起状态下按键触发 Remote Wakeup |
| U6 | 开看门狗；任何异常复位后重新枚举，不需要拔插 |

### 4.2 接口 0：键盘兜底（AhaStudio 未运行时使用）

- `bInterfaceSubClass = 1`（Boot），`bInterfaceProtocol = 1`（Keyboard），中断 IN 端点 8 字节，`bInterval = 1`。
- 不使用报告 ID：标准 8 字节 Boot 键盘报告（修饰键、保留、6 个键码），BIOS 下也能识别。
- 只在**主机离线**（3 秒未收到心跳）时输出第 3 节表格右列的按键序列；组合键按下保持 20ms 后释放。

### 4.3 接口 1：厂商集合（AhaStudio 使用）

报告描述符（无报告 ID）：

```text
06 31 FF   Usage Page (Vendor 0xFF31)
09 01      Usage (0x01)
A1 01      Collection (Application)
15 00 26 FF 00 75 08
95 08 09 02 81 02   Input   8 字节
95 08 09 03 91 02   Output  8 字节
95 20 09 04 B1 02   Feature 32 字节（配置）
C0         End Collection
```

中断 IN / OUT 端点各 8 字节，`bInterval = 1`。

**Input（设备 → 主机）**：

| 字节 | 按键事件（type 0x01） | 设备信息（type 0x02，回应 0x30 命令） |
| --- | --- | --- |
| 0 | `0x01` | `0x02` |
| 1 | `1` 按下 / `2` 松开（消抖后的边沿） | 固件主版本 |
| 2 | 序号，每个事件 +1，回绕 | 次版本 |
| 3–4 | 松开时：本次按住时长 ms（小端，封顶 65535）；按下时为 0 | 修订号 |
| 5–6 | 设备运行时间 ms 低 16 位（小端） | 字节 4：当前模式（0 自动 / 1 只发厂商 / 2 只发键盘） |
| 7 | bit0：本次按压已经输出了键盘兜底 | 保留 |

- 厂商事件**始终发送**（无论主机是否在线），手势判定由 AhaStudio 完成。
- 主机在线时键盘接口**不得**输出任何按键，避免和 AhaStudio 重复触发。

**Output（主机 → 设备）**：

| 字节 0 | 含义 | 参数 |
| --- | --- | --- |
| `0x10` | 心跳 | 字节 1：主机状态（0 待命 / 1 通话 / 2 按住说话 / 3 发送中，仅用于诊断）；字节 2：掉线判定秒数（AhaStudio 发 3） |
| `0x30` | 读取设备信息 | 设备回一条 type 0x02 Input |
| `0x7E` | 进入 Bootloader | 字节 1–4 必须是 ASCII `BOOT`，否则忽略 |

**Feature（32 字节配置，存 DataFlash，掉电保存）**：

| 偏移 | 字段 | 默认 |
| --- | --- | --- |
| 0 | 配置版本 | 1 |
| 1 | 模式：0 自动（按心跳切换）/ 1 只发厂商 / 2 只发键盘 | 0 |
| 2–3 | 长按阈值 ms | 300 |
| 4–5 | 双击窗口 ms | 250 |
| 6 | 掉线判定秒数 | 3 |
| 7 | 兜底按住松手后是否追加 Enter | 1 |
| 8–9 | 追加 Enter 的延迟 ms | 800 |
| 10–31 | 保留，写 0 | — |

### 4.4 在线 / 离线状态机

- 收到心跳即刷新「最后心跳时间」；超过「掉线判定秒数」没有心跳视为离线。
- **一次按压期间不切换模式**：按下时是什么状态，就按什么状态处理到松开，避免一半走厂商一半走键盘。
- 离线时固件自行做手势判定（时序同第 3 节）并输出键盘序列，同时照常发送厂商边沿事件，并在对应的松开事件上置 bit0。

### 4.5 升级与生产

- 产线：PCBA 阶段用 WCH 下载器或 USB Bootloader 烧录（`wchisp` / WCHISPTool）。
- 现场升级：主机发 `0x7E BOOT` → 固件跳转芯片内置 Bootloader → 通过同一条内部 USB 刷写，不拆机。
- 救砖：板上保留 Bootloader 进入方式（UDP 上拉 10k 到 V33 的焊接跳线，或按所用 CH552 Bootloader 版本规定的引脚）。

## 5. AhaStudio 对接实现

| 文件 | 作用 |
| --- | --- |
| `electron/voice-button.ts` | VID/PID；WebHID 权限只放行受信页面 + 语音键；`voice-button:reveal` 唤起窗口 |
| `electron/tray.ts` | 托盘常驻：关窗隐藏到托盘，托盘菜单「显示 / 退出」；托盘创建失败时退回关窗即退出 |
| `src/lib/voice-button-protocol.ts` | 第 4.3 节报告的编解码 |
| `src/lib/voice-button-modes.ts` | 手势识别（300 / 250ms）与模式状态机（待命 / 通话 / 按住说话） |
| `src/hooks/useVoiceButton.ts` | WebHID 连接、热插拔、心跳、执行状态机的副作用 |
| `src/hooks/useVoiceCapture.ts` | `flushSegment()`：松手时立即收尾当前这句并等待识别结果 |
| `src/components/VoiceButtonHud.tsx` | 屏幕状态条：通话中（计时 + 音量）/ 按住说话 / 正在发送 |
| `src/components/VoiceInputSettingsPanel.tsx` | 连接状态、手势说明、通话模式自动发送开关 |

开发调试没有硬件时，在开发模式（`npm run dev:electron`）的主窗口 DevTools 里调用 `window.__ahaVoiceButton.down()` / `up()` 模拟按下和松开。

## 6. 验收清单

- [ ] USBTreeView 中设备枚举为两个 HID 接口，设备管理器无黄标，未安装任何驱动。
- [ ] AhaStudio 运行时：短按进入 / 结束通话，按住说话松手发送，双击打断；状态条显示正确。
- [ ] AhaStudio 关窗（托盘）后按键：窗口被唤起，手势照常生效。
- [ ] 退出 AhaStudio 3 秒后：短按触发 `Win+H`，按住松手听写并回车，双击 `Esc`。
- [ ] 一次按压期间杀掉 / 启动 AhaStudio：该次按压不重复触发。
- [ ] 500 次冷启动 / 重启枚举成功；S3 / 现代待机唤醒后自动重新枚举，按键可唤醒（BIOS 开启 USB 唤醒）。
- [ ] 发 `0x7E BOOT` 进入 Bootloader 并完成升级；升级中断电后可从 Bootloader 恢复。

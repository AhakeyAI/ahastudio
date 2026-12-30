# AhaKey 硬件语音键小板（v0.1）

装在 5.5 寸 Gole2 Pro 机壳内、替换短边两个 USB‑A 口的按键小板：CH552E 把按键做成免驱的 USB HID 设备，通过 4 根线接回主板原 USB‑A 口的 USB2 焊盘。固件和 AhaStudio 之间的接口约定见 `docs/hardware-voice-button.md`。

> 状态：设计完成，ERC / DRC 全部通过，**尚未打样验证**。第一批建议只下 1 次最小数量。

![正面（朝外壳）](fab/ahakey-top.png)
![背面（焊线面）](fab/ahakey-bottom.png)
![3D](fab/ahakey-3d.png)

## 工程文件

| 文件 | 用途 |
| --- | --- |
| `ahakey.kicad_pro` / `.kicad_sch` / `.kicad_pcb` | KiCad 9 工程（原理图 + PCB），可直接打开修改 |
| `lib/` | 自建库：CH552E、USBLC6-2SC6 符号，SKRPACE010 开关封装，焊线焊盘封装 |
| `fab/ahakey-schematic.pdf` | 原理图 PDF |
| `fab/ahakey-panel-gerber.zip` | **嘉立创下单用**：2×3 拼板 Gerber + 钻孔（72.1 × 26.6 mm，每板 6 片） |
| `fab/ahakey-panel-bom-jlc.csv` | **嘉立创贴片 BOM**（含立创商城编号） |
| `fab/ahakey-panel-cpl-jlc.csv` | **嘉立创贴片坐标** |
| `fab/ahakey-single-*` | 单板 Gerber / BOM / 坐标：只做光板时用（单板 28×7.5 mm 小于经济型贴片的 10×10 mm 下限，贴片必须用拼板） |
| `fab/erc.rpt` / `drc.rpt` / `drc-panel.rpt` | 检查报告 |
| `generate.py` | 生成以上全部文件的脚本（原理图、PCB、BOM 来自同一份网表） |

用的是开源的 KiCad 9，不是立创 EDA。嘉立创下单只需要 Gerber 压缩包、BOM 和坐标文件，与用什么软件画的无关。如果想在嘉立创 EDA 专业版里改：文件 → 导入 → KiCad，选 `ahakey.kicad_pro`。

## 规格

| 项 | 值 |
| --- | --- |
| 尺寸 | 28 × 7.5 × 1.0 mm，圆角 R0.8 |
| 层数 | 2 层，正反面整面 GND 铺铜 |
| 线宽 / 间距 | 0.2 / 0.15 mm（嘉立创常规工艺即可） |
| 过孔 | 0.3 mm 孔 / 0.5 mm 焊盘 |
| 贴片 | 只贴正面，0603 + MSOP-10 + SOT-23-6 + 4.2×3.2 轻触开关 |
| 手焊 | 背面 J1（4 线到主板）、J2（可选外接薄膜开关）、JP1（BOOT 焊盘） |
| 拼板 | 2 列 × 3 行，邮票孔连接，左右各 5 mm 工艺边 |

## 在嘉立创下单

1. 嘉立创下单页 → PCB 打样，上传 `fab/ahakey-panel-gerber.zip`，系统会识别出 72.1 × 26.6 mm。
2. PCB 参数：
   - 板子层数 2，板厚 **1.0 mm**，数量 5（= 30 片小板）。
   - 出货方式：**按客户拼板出货**（文件里已经拼好、带邮票孔和工艺边），拼板款数 1。
   - 阻焊颜色随意；焊盘喷镀选**沉金**更稳（MSOP-10 是 0.5 mm 间距），无铅喷锡也可以。
   - 过孔工艺：过孔盖油。
   - 工艺边上的 `JLCJLCJLCJLC` 是给嘉立创印订单号的位置，选“指定位置加客编”。
3. 勾选 **SMT 贴片** → **经济型** → 贴片面选**顶层**，贴片数量 = 拼板数量。
4. 上传 BOM：`fab/ahakey-panel-bom-jlc.csv`；坐标文件：`fab/ahakey-panel-cpl-jlc.csv`。
5. 元件确认页逐个核对型号，再在贴片预览里看 **U1（CH552E）、U2（USBLC6）的 1 脚**是否对上丝印三角标记：KiCad 和嘉立创库对某些封装的 0° 定义不同，偏了就在预览里旋转 90° / 180°。嘉立创工程师下单后也会人工确认方向。
6. CH552E、USBLC6-2SC6、SKRPACE010 是扩展库料，每种会收一次换料费，以下单页报价为准。

## BOM

| 位号 | 型号 | 封装 | 立创编号 | 说明 |
| --- | --- | --- | --- | --- |
| U1 | CH552E | MSOP-10 | C967938 | USB 单片机；P1.5 接按键（支持低电平唤醒） |
| U2 | USBLC6-2SC6 | SOT-23-6 | C7519 | USB D± / VBUS ESD 保护 |
| SW1 | SKRPACE010 | 4.2×3.2×2.5 mm | C139797 | 轻触开关，由外壳键帽按压；1、2 脚取对角焊盘，与内部触点配对无关 |
| C1、C2 | 100nF | 0603 | C14663 | VCC、V33 去耦 |
| C3 | 10µF | 0603 | C19702 | VCC 储能 |
| C4 | 10nF | 0603 | C57112 | 按键 RC 滤波 |
| R1 | 10k | 0603 | C25804 | BOOT 上拉（经 JP1 接 D+） |
| R2 | 1k | 0603 | C21190 | 按键串联电阻 |
| R3 | 10k | 0603 | C25804 | 按键上拉 |
| J1、J2、JP1 | — | 背面焊盘 | — | 不贴片，手焊 |

## 装配

- **J1 接主板**：28AWG 硅胶线，长 40–60 mm，D+/D− 两根绞一下。按丝印从左到右（背面朝自己）是 `5V D- D+ G`，对应主板原 USB‑A 母座的 pin1 VBUS、pin2 D−、pin3 D+、pin4 GND；SuperSpeed 焊盘不用接。
- **装入机壳**：小板竖装、平行于短边侧壁，**元件面朝外壳**。两端白框是垫块区（2.1 mm 宽，不走线），各贴一块约 3.2 mm 厚的垫块（PC 片或 3D 打印件 + 3M VHB），让开关顶面距外壳内壁约 0.7 mm，留给键帽法兰（0.6 mm）和间隙；键帽从外壳 CNC 孔里按下 SW1。
- **高度约束**：板高 7.5 mm 是按原 USB‑A 口的高度定的，装之前请用卡尺确认主板面到后盖内面的空间 ≥ 8 mm。
- **薄膜开关**：嘉立创 CLB 系列的成品 1 键薄膜约 20×25 mm，放不进 7.5 mm 高的空间，所以这一版默认用 SW1。如果要用薄膜：BOM 里删掉 SW1，定制宽度 ≤ 7 mm 的薄膜，尾线接背面 J2（`SW G`）。

## 烧录

- 新的 CH552E 首次上电默认进入 USB 下载模式，可直接用 WCHISPTool 或开源的 `wchisp` / `chprog` 写入固件。
- 写过固件之后要重新进下载模式：断电，用镊子短接背面 **BOOT（JP1）**，再接通 USB 上电（D+ 经 R1 10k 上拉到 V33），松开即可下载。
- 也可以由 AhaStudio 发命令让固件跳回下载模式，不用拆机（见接口文档的 `0x7E BOOT`）。
- 注意：CH552 下载时必须是 5V 供电，从主板 USB 取电正好满足。

## 重新生成

依赖：KiCad 9（含 `kicad-cli` 和 pcbnew Python 模块）、Java 21、[Freerouting 2.1.0](https://github.com/freerouting/freerouting/releases/tag/v2.1.0)、`pip install kikit`。

```bash
python3 generate.py --freerouting /path/to/freerouting-2.1.0.jar
```

脚本依次执行：建库 → 原理图 → 摆件 → Freerouting 自动布线（取第一个“全部连通且 DRC 为 0”的结果）→ GND 铺铜 → ERC、DRC、原理图与 PCB 一致性检查、网表逐焊盘比对 → 导出 Gerber / BOM / 坐标 → KiKit 拼板并做拼板 DRC → 渲染预览图。任何一项检查不过都会中止。改元件或网络时只改脚本顶部的 `PARTS` 表。

## 已知限制

- 未打样，焊接良率、按键手感、装配高度都要第一批样板验证。
- WCH 手册注明 CH552E“新设计不建议选用”（立创现货充足）；它只有 4 个 GPIO，以后要加第二个键或 LED 需换 CH552G / CH32X035 并加大板子。
- 嘉立创库的封装旋转方向需在贴片预览里确认（见下单第 5 步）。

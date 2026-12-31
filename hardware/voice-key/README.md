# Voice Key v0.1 — 按键板样机

一块 14 × 16 mm 的 USB HID 按键板：一头用 4 芯线接 Gole2 Pro 主板上拆掉的 USB-A 焊盘（USB 2.0），一头接薄膜按键。固件在 `firmware/voice-key/`。

## 文件

| 文件 | 内容 |
| --- | --- |
| `voice-key.kicad_pro` / `.kicad_sch` / `.kicad_pcb` | KiCad 9 工程，可直接打开修改 |
| `voice-key.kicad_sym` | 项目符号库（CH32X035F8U6） |
| `fab/voice-key-gerbers.zip` | 嘉立创打板文件（Gerber + 钻孔） |
| `fab/voice-key-bom-jlcpcb.csv` | 嘉立创贴片 BOM（含立创料号） |
| `fab/voice-key-cpl-jlcpcb.csv` | 嘉立创贴片坐标 |
| `fab/voice-key-schematic.pdf` | 原理图 |
| `fab/voice-key-assembly-*.pdf/png` | 装配图（正面器件位号、背面测试点） |
| `fab/preview-*.png` | 正反面预览 |
| `fab/reports/` | ERC / DRC 报告（均为 0 问题，含原理图与 PCB 一致性检查） |
| `gen/` | 生成脚本，`design.py` 是唯一数据源 |

## 电路要点

- 主控 CH32X035F8U6（QFN-20），3.3 V 供电，USB 全速设备，内置 1.5k D+ 上拉，不需要晶振。
- USB：J1 → USBLC6-2SC6（ESD）→ MCU PC16/PC17，直通走线。
- 电源：J1 5 V → ME6211 3.3 V LDO，C1 4.7 µF / C2 1 µF / C3 100 nF。
- 按键：J2（薄膜）与板载 SW1（B3U-1000P）并联，经 R4 100 Ω 到 PA0，D2 ESD 保护；PA0 用内部上拉，按下为低。
- 调试：背面测试点 3V3 / GND / DIO / CLK / 5V，接 WCH-LinkE；调试打印也走 SWDIO 单线，不占串口。
- 烧录模式：闭合背面 BOOT 焊盘跳线（JP1）后上电，PC17 经 R3 10k 拉高，进入芯片内置 USB ISP。

| J1（到主板） | 信号 | 主板 USB-A 脚 |
| --- | --- | --- |
| 1 | 5V | 1 VBUS |
| 2 | D− | 2 |
| 3 | D+ | 3 |
| 4 | GND | 4 |

J2：1 = KEY，2 = GND，薄膜不分极性。J1 线缆从板子上边插入，J2 从下边插入。

## 嘉立创下单

1. PCB：上传 `fab/voice-key-gerbers.zip`，2 层，板厚 0.8 mm，最小线宽/线距 0.15 mm，过孔 0.3/0.6 mm，沉金。
2. 贴片：只贴正面；上传 BOM 和 CPL。下单页的 3D 预览里核对 U1、U2、D1、J1、J2 的方向（1 脚标记见装配图），嘉立创对部分封装的旋转角定义和 KiCad 不同。
3. 另做一根 SH1.0 4P ↔ USB-A 公头的测试线，板子直接插电脑调试。

## 重新生成

需要 KiCad 9（`kicad-cli` 和 `pcbnew` Python 模块）、Java 21：

```bash
cd hardware/voice-key/gen
./build.sh   # 原理图 → ERC → 布局 → Freerouting 自动布线 → DRC → 出板文件
```

改器件、网络或布局只改 `gen/design.py`。USB 和 MCU 电源这几条关键线在 `design.py` 的 `PREROUTES` 里手工定义并锁定，其余由 Freerouting 布线。

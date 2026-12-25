# 实体语音键硬件（EVT-A）

5.5 寸 N5105 主机的实体语音键由两块板组成，用 2 芯线连接：

- **主板**：放在主机内部，CH552T 作为 USB 复合 HID 设备，接主板的一路 USB 2.0。
- **按键板**：放在正面药丸键背后，Ø4 mm 金属锅仔片。

两块板都已完成布线，有 KiCad 9 和嘉立创EDA专业版两套工程，可以直接在嘉立创下单。

| 目录 | 内容 |
| --- | --- |
| `jlceda/` | 嘉立创EDA专业版工程：`voicekey-main.eprj2`、`voicekey-key.eprj2`，DRC 已通过，器件已填好立创商城编号 |
| `fab/` | 从嘉立创EDA导出的生产文件：Gerber 压缩包、BOM、坐标文件（贴片用） |
| `main/` | KiCad 主板工程 `voicekey-main`：48 × 14 × 0.8 mm |
| `key/` | KiCad 按键板工程 `voicekey-key`：20 × 6.5 × 1.0 mm，同时作为键帽的刚性背板 |
| `lib/` | KiCad 工程库：`CH552T` 符号、展平的 `USBLC6-2SC6` 符号、锅仔片焊盘 / M1.6 安装孔 / 焊线焊盘封装 |
| `tools/` | 生成、布线、检查脚本，以及导入嘉立创EDA后的修正脚本（见文末） |

## 在嘉立创下单

**方式一（推荐）**：用嘉立创EDA专业版客户端打开 `jlceda/voicekey-main.eprj2`（菜单“文件 → 打开”），点右上角“PCB/FPC下单”。登录后，Gerber、BOM 和坐标文件会自动带到下单页。按键板 `voicekey-key.eprj2` 同样操作。

**方式二**：在嘉立创下单页上传 `fab/voicekey-main_Gerber.zip`。如果要贴片，再上传 `fab/voicekey-main_BOM.csv` 和 `fab/voicekey-main_PickAndPlace.csv`。

| 参数 | 主板 | 按键板 |
| --- | --- | --- |
| 层数 / 板厚 | 2 层 / 0.8 mm | 2 层 / 1.0 mm |
| 尺寸 | 48 × 14 mm | 20 × 6.5 mm |
| 表面处理 | 沉金（推荐） | **必须沉金**（锅仔片接触面） |
| 阻焊 | 哑黑（任意颜色均可） | 同左 |
| 最小线宽 / 线距 / 过孔 | 0.15 / 0.15 mm，过孔 0.32 / 0.6 mm | 同左 |
| 贴片 | 只贴顶面，12 个器件 / 11 种料（BOM 里全部带立创编号） | 只有背面 1 个 J1，建议手焊或选择“底面贴片” |

- **下单时请在贴片预览里核对器件方向**，重点看 U1 的第 1 脚、U2、J1、J3。这些封装来自 KiCad 库，导入后的旋转零位可能和嘉立创库不一致。D1 是双向 TVS，没有方向。
- **默认不贴的器件**：SW1（调试按键）、J4（薄膜键针座）、J5、D2、R3、C4、C5（备用的第二路按键），已从 BOM 中排除，焊盘保留。SW1 的料号 KMR231GLFS（C99271）库存很少，需要时手焊。
- **锅仔片不在 BOM 里**，按键板贴片完成后手工贴上。
- 立创编号是 2026-12-14 在立创商城核对过的。CH552T（C111367）和 USBLC6-2SC6（C7519）库存只有一两千，量产前请重新确认库存。

## 尺寸与余量

实测可用空间为电池旁 75 × 18 mm 的长条，短边 USB 口进深 16 mm。主板取 48 × 14 mm，宽度方向两边各留约 2 mm，长度方向剩约 27 mm。器件全部放在正面，限高 3.0 mm；背面只有测试焊盘。可用空间的轮廓画在 PCB 的 User.Drawings 层上。

按键板的高度（6.5 mm）和孔距（16 mm）是按前框下巴估算的。量出下巴内侧尺寸后，需要先改板框和孔位，再下单。

## 引脚分配

| 信号 | CH552T 引脚 | 说明 |
| --- | --- | --- |
| USB D+ / D- | 14 (P3.6/UDP) / 15 (P3.7/UDM) | 直连，不串电阻；内部 1.5 kΩ 上拉 |
| KEY1 | 11 (P3.3/INT1) | 低电平可以把芯片从睡眠中唤醒，用于 USB 远程唤醒；接 J3（按键板线缆）、J4（薄膜键压接针）、SW1（调试按键） |
| KEY2（备用） | 2 (P1.4) | 同样支持低电平唤醒；J5 |
| UART 调试 | 9 (P3.1/TXD) / 10 (P3.0/RXD) | 背面测试点 TP7 / TP8 |
| 备用 GPIO | 3 / 4 / 5 / 8 | 背面 J6 焊盘 |
| Bootloader | — | 正常升级由固件跳转到 0x3800；救砖时短接 SJ1 后上电（D+ 经 10 kΩ 拉到 V33） |

主板接线（J1 SH1.0 4P，或者直接焊 J2 焊盘）：1 = VBUS，2 = D-，3 = D+，4 = GND，对应主板 USB-A 焊盘的 1–4 脚，USB3 的 5–9 脚悬空。按键板 J1 与主板 J3 用 SH1.0 2P 同向线连接。

## KiCad 工程与检查

用 KiCad 9 打开 `main/voicekey-main.kicad_pro` 和 `key/voicekey-key.kicad_pro`。

```bash
hardware/voice-key/tools/check.sh   # ERC + DRC（含原理图一致性检查）
```

当前结果：两块板 ERC 0 错误、DRC 0 违规、0 未连接。主板一致性检查剩 6 条 `net_conflict` 警告，属于有意为之，见下一节第 2 条。

主板的走线由 Freerouting 自动布线：USB D+ 有 1 个过孔，D- 有 2 个，对全速 USB 没有影响。按键板的走线由脚本画出：信号从锅仔片两只脚焊盘之间引出，再打孔到背面。正式量产前，建议在 KiCad 里人工检查一遍走线。

## 导入嘉立创EDA时的已知问题（已在工程里处理）

1. **PWR_FLAG 会被合并成一个全局网络**，把 VBUS、+5V、GND 短接在一起。所以原理图不使用 PWR_FLAG，并在 KiCad 工程里关闭了 ERC 的“电源引脚未驱动”检查。
2. **未连接引脚的网络**：KiCad 会把未连接引脚的网络命名为 `unconnected-(...)`，嘉立创EDA的原理图里没有这类网络。所以 PCB 里这些焊盘不分配网络，这就是上面那 6 条警告的来源。
3. **网络名前缀**：本地网络标签生成的网络名带 `/` 前缀，嘉立创EDA会原样保留。所以原理图改用全局标签。
4. **元件属性被合并**：导入器按“符号 + 封装”把元件合并成同一个器件，PCB 上同类元件的值、料号会变成同一个。导入后执行一次“从原理图导入变更”即可恢复（`tools/jlceda/import-changes.js`）。
5. **异形焊盘被压扁**：导入器会把用圆弧画的异形焊盘变成一个小圆点。所以锅仔片的 GND 接触面改为在四只脚的位置各放一个普通圆焊盘（45° / 135° / 225° / 315°），信号从 0° 方向引出。
6. **过孔规则误报**：这一版客户端（V4.1.128）的默认过孔规则会把孔径小于 0.5 mm 的过孔都报为违规。`tools/jlceda/fix.js` 按嘉立创的实际工艺能力，把规则改为孔径 ≥ 0.3 mm、外径 ≥ 0.5 mm，同时写入每个器件的供应商编号和 BOM 标记。

修改 KiCad 工程后，重新生成嘉立创工程的步骤：

```bash
python3 hardware/voice-key/tools/jlceda_parts.py /tmp/voicekey-jlceda   # 生成每块板的器件参数
```

1. 在 KiCad 里用“文件 → 归档工程”打包，或者直接把工程目录压缩成 zip。
2. 在嘉立创EDA开始页选择“导入KiCad”，取消“自动关联封装 / 3D模型”，保存为新的 eprj2 工程。
3. 用客户端自带的命令行依次运行下面三个脚本：

```bash
lceda-pro invoke --session <id> --code-file tools/jlceda/import-changes.js
lceda-pro invoke --session <id> --code-file tools/jlceda/fix.js --args "$(cat /tmp/voicekey-jlceda/voicekey-main.json)"
lceda-pro invoke --session <id> --code-file tools/jlceda/import-changes.js   # 补齐空属性，消除最后一条网表差异
lceda-pro invoke --session <id> --code-file tools/jlceda/export.js --args '{"prefix":"voicekey-main","dir":"/abs/out/"}'
```

## 重新生成 KiCad 工程（会覆盖手工修改）

```bash
python3 hardware/voice-key/tools/generate.py                                  # 原理图、库、摆件
FREEROUTING_JAR=/path/freerouting.jar python3 hardware/voice-key/tools/route.py  # 布线 + 地过孔（需要 Java 25+）
```

`generate.py` 和 `route.py` 只用于生成初版。开始在 KiCad 里手改之后，就不要再运行它们。

## 下一步

1. 量出前框下巴的内侧高度和凸台位置，更新按键板的板框和孔位，然后重新导入嘉立创。
2. 主板可以先下单打样（尺寸已按实测空间确定）。到板后，按 `main/` 原理图里的测试点验证 USB 枚举、按键和远程唤醒。

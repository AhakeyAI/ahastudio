# Voice Key 固件 v0.1

运行在按键板（`hardware/voice-key/`）的 CH32X035F8U6 上。板子枚举成一个 USB HID 复合设备，Windows / Linux / macOS 都不需要驱动。

## 设备接口

| 接口 | 用途 |
| --- | --- |
| 0：厂商自定义 HID（Usage Page 0xFF00） | 上报按键事件；接收主机心跳、代发快捷键命令、配置 |
| 1：标准启动键盘 | 发送快捷键组合（樱桃唤醒键、Win+H 等） |

VID/PID 目前是 pid.codes 的测试号 `1209:0001`，量产前要换成正式分配的号。序列号取自芯片 UID。

### 报告（每个报告第 1 字节是报告 ID）

| ID | 方向 | 内容 |
| --- | --- | --- |
| 0x01 | 输入 | 按键事件：`state, event, seq, t_ms(u32 LE)`；event：1 按下、2 松开、3 单击、4 双击、5 长按开始、6 长按结束 |
| 0x03 | 输出 | 心跳：`counter, flags`。主机每秒发一次，超过 3 秒没收到就认为没有主机程序在运行 |
| 0x07 | 输出 | 立刻发送第 N 组快捷键：`slot, 0` |
| 0x04 | 特性（读/写） | 配置，15 字节，见 `protocol.h` 的 `vk_config_t` |
| 0x05 | 特性（只读） | 版本信息：协议版本、固件版本、硬件版本、是否有主机心跳 |

### 默认行为

- 按下和松开事件立刻上报，主机可以直接拿来做“按住说话”，不用等手势判断。
- 手势参数：去抖 8 ms，双击窗口 250 ms，长按阈值 300 ms。
- 快捷键槽位：#0 = Shift+Y（樱桃 AI 默认唤醒键），#1 = Win+H（Windows 语音输入），#2 / #3 空。
- **没有主机心跳时**，按键板按兜底映射自己发键：单击和长按发 #0，双击发 #1。
- **有心跳时**，只上报事件；快捷键由主机发 0x07 让按键板代发，所以樱桃收到的始终是真实键盘输入。
- 配置目前只保存在内存里，断电后恢复默认值（下一版写入 Flash）。

如果樱桃没有在运行，Shift+Y 会在当前输入框里打出一个大写 “Y”。建议在樱桃设置里把唤醒键改成 Ctrl+Alt+Shift+F13 之类平时按不到的组合，然后：

```bash
python3 tools/voicekey.py config set --slot0 ctrl+alt+shift+f13
```

## 编译

依赖：`gcc-riscv64-unknown-elf`、`libnewlib-dev`、`make`（Ubuntu 24.04 直接 apt 安装）。ch32fun 固定在 `scripts/fetch-ch32fun.sh` 里的版本。

```bash
cd firmware/voice-key
make deps     # 拉取固定版本的 ch32fun 到 .deps/
make build    # 生成 voice-key.bin / .hex / .elf，约 6.6 KB
make test     # 电脑上跑按键状态机、USB 描述符、测试工具的单元测试
make lint     # 用 -Wall -Wextra -Werror 检查本项目源码
```

## 烧录

两种方式任选：

1. **WCH-LinkE（推荐）**：夹板子背面的 3V3 / GND / DIO / CLK 测试点，然后 `make flash`（ch32fun 自带的 minichlink）或用 WCH-LinkUtility 烧 `voice-key.hex`。调试打印用 `minichlink -T` 查看。
2. **USB ISP**：短接背面 BOOT 焊盘跳线（JP1）后插 USB，芯片进入内置 USB 烧录模式，用 WCHISPTool 烧 `voice-key.bin`；烧完把跳线断开。

## 板子插电脑后的测试

```bash
pip install hidapi
python3 tools/voicekey.py list                    # 应看到接口 0（usage page 0xff00）和接口 1
python3 tools/voicekey.py info
python3 tools/voicekey.py monitor                 # 按板载 SW1，看事件；带心跳
python3 tools/voicekey.py monitor --no-heartbeat  # 不发心跳，单击应在记事本里触发 Shift+Y
python3 tools/voicekey.py combo 1                 # 让板子代发 Win+H
```

Linux 上普通用户访问需要 udev 规则：

```
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="1209", ATTRS{idProduct}=="0001", MODE="0660", TAG+="uaccess"
```

## 文件

| 文件 | 内容 |
| --- | --- |
| `voice-key.c` | 主循环、USB 回调、事件队列、快捷键发送、心跳兜底 |
| `button.c/.h` | 去抖和手势状态机（与硬件无关，可在电脑上测试） |
| `protocol.h` | 报告 ID、长度、事件码、配置结构（主机程序也照这个实现） |
| `usb_config.h` | USB 描述符 |
| `tools/voicekey.py` | 台架测试工具 |
| `tests/` | 单元测试 |

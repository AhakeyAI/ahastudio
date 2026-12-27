# P1c 终端、版本与讨论室挂点实施记录

2026-12-25，Aha-studio-base，分支 `feat/p1c-artifact-cli-hooks`。沿用 P1b 工作树全部未提交成果。未提交、推送、开 PR 或自行送审。同步更新参考仓 docs/product-room/README.md 和 phase2-p1c-hooks.md，未修改 room-a 业务源码。

## 开发范围

- 新增 TerminalProgramAdapter 和 TerminalArtifactView。文件页的「产物与运行中终端」列出绑定目录的普通本地终端。主进程依据 TerminalRuntimeTracker 的可见 xterm 缓冲区生成彩色帧，仅传递可打印单元格和生成的前景色控制码，敏感行整行隐藏。输入沿用 shell-pty，禁止向历史画面输入。选择行段时主进程核验帧修订和边界，重建终端摘录，经过既有证据总线和会话发送通道。
- 新增 artifacts:terminal-frame、artifacts:capture-checkpoint、artifacts:list-versions 三个主窗口专用接口。复用 P0 快照和置顶机制，版本下拉按置顶优先展示。快照历史卡片展开后按版本清单直接打开文件。保存现场包含 Web 滚动、文档滚动、页码、表签和缩放。仅当前实例有效的选区可发送，换版撤销旧租约。Web 本机开发服务器保持 P1a 实时限制。
- StageLayerHost 以随机独立分区托管透明视图，绑定实例关闭后同步卸载，拖动按相对位置记录，缩放后钳制到容器边界。工作区绑定的换版调用会把新版本同步回主窗口。测试专用主进程引用仅在未打包隐藏 E2E 进程设置。Mock 浮窗的 IPC 收发完全在测试夹具中注册。
- 09 测试启动真实 shell，执行输出彩字与表格的本机脚本，拖选行号，模拟 CLI 收到含两行摘录的终端证据。保存对比点后增加输出，再切回只读画面。Web 侧测试真实 WebContentsView 的独立分区、顶层可见性、拖动、样式隔离、圈选缩略图与标签、带角色名的高亮、旧版本返回及视图销毁。初测修正了夹具鼠标离开手柄后收不到松开事件的问题，并保留 WebContents 引用以核验窗口销毁后的状态。

## 边界

- 快照内容与置顶状态由 P0 持久化。现场元数据和终端帧仅在当前应用进程中保存，最多 256 个现场和 64 帧，工作区文件内容不变时同一终端同一快照按独立帧号保留各次画面。不反向重放终端命令，不保存原始控制序列。终端预览为主进程可见屏幕的文本与前景色镜像，不复制终端滚动历史、所有图形协议或完整排版。
- macOS arm64 本地验收。未开展 Windows、Linux、发行包、真实付费 CLI、真实讨论室业务或 P2 硬件验收。未改变主窗口安全头，未改变被忽略构建目录的扫描或预览规则。负责人尚未明确的多角色语音与浮窗合入、原生窗口流和手机模拟器只提供过草案，未提前实现。
- 方案第三、四节规定的运行记录保存在忽略目录 `screenshot/p1c/`。审查需同时查看未跟踪文件。

## 运行记录

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| npm run typecheck | 渲染端、主进程与 check:arch 通过 | typecheck-final |
| npm run build | 完整构建通过，Vite 有大分块提醒 | build-final |
| AHA_TEST_CONCURRENCY=1 npm run test:fast | 1,529 通过、16 跳过、0 失败，603.76 秒 | fast |
| TMPDIR=/private/tmp npm run test:e2e:ui | 01–09 全通过，0 跳过，99.13 秒 | ui-final |
| 产物、舞台、preload、快照、终端与右栏差异定向单测 | 104 通过、0 跳过、0 失败，15.67 秒 | target-final |
| AHA_TEST_CONCURRENCY=4 npm test | 含真实 Git 与权限长链路，1,536 通过、16 跳过、0 失败，229.83 秒 | full |
| git diff --check | 主仓已跟踪改动与参考仓框架索引通过，另查新增文件行尾空白 | 本地执行 |

定向复跑命令如下。

```sh
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=1 --test-force-exit tests/{artifact-*,stage-artifact-window,stage-preview-snapshot-diff,preload-bridge-contract,ui-phase4-right-panel-diff,workspace-snapshots,shell-integration-links-panes,terminal-session,terminal-sessions,stage-split-model,terminal-emulation-contracts}.test.mjs
```

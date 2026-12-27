# P1a 实现与验证记录

[12 月 26 日构建预览与项目室架构、实现及验收矩阵](p-room-build-review.md) 更新了默认两栏入口、只读构建服务、工单、写锁和重定位。下文为前期记录。

[复审修订与当前边界](p-review-fixes.md) 更新了回滚、预览、权限、语音及证据规则。与早期实现记录冲突处以复审修订为准。

2026-12-25 · 待只读审查。实现仓库 Aha-studio-base，分支 `feat/p1a-artifact-stage-web-probe`，从 `feat/p0c-folder-ui-snapshots` 的 `a53a6b92b7b76bf2fc848d1bb26f9d26c2c42713` 切出。P0 的 95 个已改或未跟踪文件均保留在工作树，包含本批接续修改的文件。无提交、推送或 PR。审查请同时查看未跟踪文件，单看 git diff 会遗漏新增模块。

## 交付内容

- [架构与使用说明](p1a-artifact-stage.md) 和 [主框架索引](architecture.md)。参考仓仅同步 docs/product-room/README.md 和 phase2-p1a-host.md。
- electron/artifacts 纯 Node 内核、Web 适配器与严格探针协议，接入 check-architecture。P0 WorkspaceSnapshotManager.readSnapshotBuffer 校验相对路径、清单、大小与 SHA-256 对象。静态页使用只读 127.0.0.1 服务，实时服务仅允许回环，互相隔离。
- electron/artifact-host 原生视图、透明浮窗槽、世界 1012 探针、双重测量与租约失效机制。主进程和 preload 接入严格 IPC，copy-preloads 复制脚本。未改 renderer-security.ts。
- 文件面板 HTML 预览和本地地址入口、保活分屏、标签布局恢复、遮罩引用计数、侧槽、选区 v1、回溯与发送到现有会话。发送内容为选区摘要及截图哈希，截图留在预览。无源码节选，未向项目写入预览缓存。

## 命令与证据

macOS arm64，Node v25.8.1，实际安装 Electron 45.3.1。原始日志保存在仓库忽略目录 `screenshot/p1a/`。

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run typecheck` | 渲染端、主进程、check:arch 均通过 | typecheck |
| `npm run build` | 通过，有 Vite 大分块警告。cmp 确认编译输出与探针源文件一致 | build |
| `AHA_TEST_CONCURRENCY=1 npm run test:fast` | 157 个文件，1,518 通过，16 跳过，0 失败，613.49 秒 | fast |
| 下方定向命令 | 91 通过，含新增 3 组 6 项和原 preload、快照、分屏、终端、发送链路 | target |
| `TMPDIR=/private/tmp npm run test:e2e:ui` | 01–07 全部通过，0 跳过，68.69 秒 | ui |
| `git diff --check` | 通过。另查新增文件行尾空白 | 本地执行 |

```sh
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=1 --test-force-exit tests/{artifact-probe-guard,artifact-static-server,stage-artifact-window,preload-bridge-contract,ui-phase4-right-panel-diff,factory-stage-tabs-and-archive,shell-integration-links-panes,terminal-session,workspace-snapshots,stage-split-model}.test.mjs
```

串行 fast 启动后继续补强了 HiDPI 缩略图、租约失效、视图清理、回环地址校验及侧栏图标。随后对最终代码重跑类型与架构、构建、定向 91 项和完整 7 项 UI，未再次跑全量 fast。

07 用真实 Electron 和本机模拟 CLI。左侧 Workstream 会话、右侧原生视图 (788,114,522,778)，敏感密码框拒绝截图。普通选区锚点 `BUTTON:Buy now`，PNG 800×134，快照 `752cde3671d00d8276310b3df8954b24b0f80d58a0408f53b8344759c0ade06a`。验证了页面主世界不可见桥与探针，菜单和新建对话框隐藏再恢复视图，模拟 CLI 收到锚点与快照 ID，DOM 变化与换版使原选区失效，读取历史页面、关闭视图释放端口、本机 B/S 打开关闭和工作区无新增文件。

## 待确认与验证边界

- 未验证 Windows、Linux、真实付费 CLI、安装包或完整讨论室挂载。没有运行 P1c 的 Mock 浮窗合约及两个长链路测试。未涉及 P1b/P1c、讨论室业务或 P2。
- 下一步由协调人处理待确认项并统一安排只读审查、抄送 PM，放行前不进入 P1b。

# C 批次交付核对（2026-12-22）

| 条目 | 实现与实测 | 边界 |
| --- | --- | --- |
| C1 只读方案与原文 | 既有隔离 Profile 真机 Codex 原文、差异、预检和确认记录保留；本轮完整测试 1394 通过、13 跳过 | 历史真机记录只针对两项合成样例 |
| C2 隔离副本 | 私有 Git 基线、受控多文件发布、原生 IPC 入口、一次性进程内凭据、重建、验收、反向撤销及 Patch；定向测试通过 | Node IPC 用 Electron stub；真人原生授权未验收 |
| 内容寻址与空间 | SHA-256 对象硬链接、版本清单、私有 Git 副本与对象库各自 1 GiB 配额、七天宽限期预览和单次回收令牌；当前版、对比点、活跃视图、SQLite 文档引用均进入保护集。3 项存储测试通过 | 老版本的完整目录兼容读取；空间回收只针对已到宽限期且无保护引用的版本 |
| 原目录写回 | 框架第 08 节 C2 交付和原规划均允许单独明确授权写回。已接入独立原生授权、源 HEAD（包括初始无 HEAD 后出现 HEAD）与清单前像冲突拒绝、独立 WAL 与 SQLite 回执、逐文件写入及混合结果停止重放。3 项合成原目录测试通过 | 本轮没有写真实用户产品；真人原生写回授权未验收 |
| WAL 故障注入 | 8 个隔离子进程断点覆盖 prepared、writing 的文件 WAL 和 SQLite 回执，以及首个和末个文件发布；重启核对前像、后像、混合态与回执。8/8 通过 | 模拟进程退出，未进行物理断电测试 |
| 原生窗口人工验收入口 | `npm run room:c2:native` 创建系统临时合成项目及独立 Profile，窗口标题 `QA-C2-SYNTHETIC`；首次及 `--reuse` smoke 均启动并在没有授权弹窗时退出。人工步骤和脱敏取证命令见 [c2-native-manual-qa.md](c2-native-manual-qa.md) | 负责人尚未安排真人点击；拒绝、授权、重复点击的真实窗口证据仍未验证，不能豁免 |
| 回归与构建 | `npm test`：1407 项中 1394 通过、13 跳过、0 失败；随后类型检查、Electron 构建、Vite 构建、14 项增量定向测试及离线页生成检查通过 | 全套回归早于最后增加的人工 QA 入口；该入口另以真实 Electron 首次和复用 smoke 验证 |

本批保留既有修改，未提交、推送或触碰真实用户产品目录。脱敏机器证据见 [c2-isolated-evidence.json](c2-isolated-evidence.json)。

## 统一复审修复补记

- SQLite 讨论室键严格允许 `c2-source-writeback:` 加合法房间 ID；真实 Profile 与 RoomDocuments 回执、后续写入、重启和非法键拒绝已测试。
- 发布和撤销按指定产物同步 `latest` 与 `lastKey`，保存 catalog 后刷盘；后台只归档，回到产物后载入最新版。
- C2 原生弹窗同房互斥；短写与记录按产物串行，长 Web 检查在队列外，授权队列内复核租约和时效。
- 原目录写回只支持首轮，多轮已验收后提示导出 Patch。无 HEAD 原目录后来出现 HEAD 仍拒绝写回。

### PM 最终边界复核（2026-12-22）

- #1：真实 Profile + RoomDocuments 写回回执、后续普通写入、重启及非法键拒绝通过；同等 roomId 正则限制。
- #2：`published` / `reverted` 固定 roomId，后台仅归档并同步该产物的 `latest` 和 `lastKey`；真实 `Surfaces.layout` 前景隔离和 Profile 重启持久化已定向测试。目录先 `catalog.save()` 再 `flush()`。
- #3：同房原生窗口互斥；授权后短写按产物串行，Web 检查和预加载在短队列外完成，续接复核租约和版本；写入后检查失败提示使用 `c2-rebuild`。取消、过期、队列互斥、旧租约与重叠弹窗测试通过。
- R3：原目录写回限定首轮；两轮已验收后明确引导导出 Patch。初始无 HEAD 而后出现 HEAD 的冲突测试通过。
- 最终门禁：`npm run typecheck` 通过；`npm run test:room` 111/111 通过，随后新增的真实 Profile 重启持久化测试单独通过；离线页与接口表生成检查、`git diff --check` 通过。此前串行 C1/C2 和全仓测试 1402 通过、13 跳过、0 失败，Vite 构建通过；这些发生在 PM 最终边界调整前，不能替代本次 111 项房间回归。
- 未验证：真人原生点击和物理断电仍待负责人安排；R1/R2/#4/R4 按 PM 要求延后。

### 版本预加载遮蔽修复

- 复现：真实 `Surfaces` 实例保留 Electron `this.preload` 脚本路径时，调用旧版本预加载方法失败，`TypeError: surfaces.preload is not a function`。新增回归先因缺少独立 `preloadVersion` 方法失败，再将版本方法与生产调用统一改为 `preloadVersion`，脚本路径保持不变。
- 验证：真实实例执行内容归档与版本预加载路径，断言脚本路径未被覆盖；IPC 集成测试核对 apply、rebuild、reverse 三条流程都调用共享方法。真人原生授权仍未执行。
- 本轮门禁：`npm run typecheck` 通过，`npm run test:room` 113/113 通过，`npm run room:c2` 17/17 通过，真实 Electron 合成窗口 `--smoke` 启动并在未弹授权窗时退出；`git diff --check` 通过。未进行真人授权。

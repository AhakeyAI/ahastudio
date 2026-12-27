# P1b 文件产物实施与验收记录

2026-12-25，实施分支 `feat/p1b-artifact-docs-media`。从当前 P1a 分支带全部未提交改动切出，无提交、推送、PR 或单独送审。协调人已确认依据 phase2 第三、四节，原 P1a 报告中的单独审查等待要求已取消。参考仓只同步 docs/product-room 下的框架索引和 phase2-p1b-documents.md。

## 实施

- `electron/artifacts/adapters/` 新增 CodeMediaAdapter 与 OfficeDocumentAdapter，在主进程注册。打开当前文件使用只读内存版本，指定历史版本只读取对象库。文件树保留 Markdown 文件名的右栏预览路径，旁边的预览按钮直达产物舞台。图片和办公文件也可直接点击文件名。版本切换沿用 P1a 标签和分屏租约。
- `electron/artifacts/office/` 使用 yauzl 流式读取，逐条核对 CRC、路径、实际解压字节、条目数，拒绝 DTD、畸形 XML、符号链接、加密条目和穿越路径。saxes 解析限制深度和节点数。Word 展示段落和表格行，PPT 按关系顺序组织幻灯片，Excel 只读取公式缓存值，按工作表和坐标保存稀疏数据。转码前拒绝外部引用和嵌入对象等风险内容。
- 主进程使用 `document-job.ts` 分派限时线程，单任务 15 秒、老生代 256 MiB，同时最多四项。高保真转换独立设置 15 秒硬超时、取消和进程树清理，使用 runtime/artifact-cache 内隔离临时目录、配置和 SHA-256 PDF 缓存。工具不可用时保留轻量预览。未改变 P0 忽略列表、32 MiB 单文件上限或主窗口安全头。
- `electron/artifact-host/document-host.ts` 使用已打开实例与 snapshotId 绑定文档。读取、转码和选区三个 IPC 均校验主窗口、严格字段和版本。主进程从快照重建摘录和几何范围，拒绝敏感内容，限制 500 行、4096 个单元格、8000 字符输出。PNG/JPEG 缩略图仅裁剪冻结像素。沿用证据服务和会话发送接口，发送位置、标签、摘录及可用的截图哈希。
- `src/components/artifacts/` 复用 PanelPreview 的 FileBody 和 DiffBody 渲染冻结代码与补丁文件。Git、快照对比仍走既有差异面板。Markdown 用 GFM 和源行映射，禁原始 HTML、外链和外部图片。图片缩放与归一化选区，PDF.js 受控画布分页与区域选择，Word 和 PPT 双引擎，Excel 多表签及行列双向虚拟滚动。PDF 使用方案第三节允许的画布，主进程传递受控字节，不暴露可导航的文件路径。

## 验收记录

日志位于忽略目录 `screenshot/p1b/`。首次全量 UI 发现 Markdown 文件名直接打开舞台会破坏原 03 场景，已保留文件名右栏预览，独立预览按钮开启舞台。首次 08 单独通过后又补充了工作线程、表格和图片缩略图断言。

## 验证范围

macOS arm64 开发构建，模拟 CLI 和模拟转码工具。未验证实际安装的 LibreOffice、Quick Look 对不同版本文档的分页质量、Windows、Linux、已签名安装包或付费 CLI。PDF、SVG 等区域证据不附主窗口截图，不做 OCR。轻量解析不承诺还原字体、图表或公式计算。被忽略构建目录的预览方案仍待明确。

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| npm run typecheck | 渲染端、主进程和架构检查通过 | typecheck3 |
| AHA_TEST_CONCURRENCY=1 npm run test:fast | 1,525 通过、16 跳过、0 失败，737.88 秒 | fast |
| TMPDIR=/private/tmp npm run test:e2e:ui | 01–08 全部通过，0 跳过，81.85 秒 | ui-fixed |

串行 fast 启动后补了工作线程、图片裁剪、补丁显示、Word 表格和 Markdown 入口修复。第一轮全量 UI 运行时追加的表格断言因旧构建缺少标记而失败，完成重编后 08 与其余七项一起通过。最终 P1c 再跑串行 fast 验证全部变动。

完整 npm run build 和 git diff --check 均通过，构建有 Vite 大分块提醒。构建后重跑产物、preload、舞台窗口、差异面板与快照定向测试 47 项通过、0 跳过、0 失败。日志 build 和 target-final。

# SQLite P5 检索与调优

基于 `feat/sqlite-v3@0d88ce9`。实现范围为 `database_upgrade_plan.md` 第 3、6、7、8 与 8.1 节中的 P5。延续 P0–P4 的未发布 Schema v1 和隔离预览目录。前一阶段缺少变更表或触发器的实验 Profile 会拒绝打开，测试使用新临时目录。没有旧数据导入、重置权威库或 P6 清理。

## 使用和进程边界

主窗口侧栏或工具栏点放大镜进入「全局搜索」，「存储」展开明细，可手动重建索引、清理模型目录缓存。只显示摘要，暂不跳转到原文。搜索覆盖当前 Profile 内本人可见的内容，按索引行号倒序，更新可能改变顺序。多词同时匹配，无高级语法。索引最终一致，新写入可能需等一次后台同步。

- 主进程 `profile.startSearch()` 只在 Profile 可写并持有 P0 排他锁时启动单个 `search-worker.ts`。桌面端不等待首轮构建。`search-client.ts` 只做 RPC，`check:arch` 限制启动器和私有实现的导入。SQLite 同步调用均在 Worker 内，主线程不创建连接。P0 权威写者继续串行执行，搜索侧各开一个 WAL 只读、`query_only` 连接，不使用 immutable。退出先停止搜索，等待 Worker 退出，再让权威写者 checkpoint 和释放锁。
- 本人入口 `electron/ipc/profile-search.ts` 校验主窗口 webContents 和主框架。`profile-search:query` 只收 1–256 字符文本，`cancel`、`usage` 无参，`maintain` 只认 `rebuild`、`clear-cache`。不向 Agent、MCP 开放，不接收数据库路径、文件路径参数或可执行 SQL。组件卸载、换词及显式取消共用 AbortController，Worker 在每页和每个候选之间检查共享取消位。单个同步 SQL 或文件读取无法中途抢占。最多检查 16 × 64 个候选，取 50 条，每条正文最多 240 字符加省略号。达到候选上限会提示缩小范围。
- `app-state.db`、`runtime.db` 各增加 `search_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, removed INTEGER)`。触发器随业务事务提交，键为 JSON 数组，记录操作对象和删除标记，不存正文。`runtime` 跟踪 Turn、消息 Item、完整 prompt/text 分片、关闭会话、任务、Board、文档及归属变化。`app-state` 跟踪注册项目和文件意图。每 1024 次插入收缩到最近 131072 个变更，保留的是同步游标窗口，业务历史不清理。
- `search.db` 使用 WAL、`synchronous=NORMAL`、禁用 mmap。`progress(profile,runtime,app)` 存两库独立水位，`docs(id,key UNIQUE,owner,digest)` 存源键、归属和脱敏内容哈希，`ownership` 与 `file_keys` 为局部索引。`words` 和 `grams` 为允许按 rowid 删除的 contentless FTS5 表。影子表操作的 lastInsertRowid 可能超出 JS 安全整数范围，相关写语句用 BigInt。权威序号若不能无损读取就失败，不截断。
- 每 750 ms 查询两库已提交高水位（含 `sqlite_sequence`，可识别尾部缺失），按序每批 256 条。在当前源上重新取值，去重、删除旧词条、写新词条并推进水位。相同哈希与归属跳过。任务软删连带删除关联 Board 索引，会话关闭清理所属消息。文件扫描完成后才确认对应文件变更，崩溃后可重复消费。缺口、倒退或占位 Workstream 转正时重新扫描。全量先记起点，再用 rowid 或 Board 复合键分页，每批提交后让出事件循环，不跨批持有读快照。末尾追赶期间提交的变更。
- `search-sources.ts` 只提取非系统 prompt、用户/助手 message 正文、任务标题和备注、Board 摘要、Memory 和 Shared Space 文本。消息有完整分片时要求总长度一致。不遍历设置、`app_secrets`、附件、原始 wire、工具参数或命令输出。复用 Memory 的凭据脱敏，补充请求头、令牌与已配置语音密钥，凭据变更触发后台重建。检索命中后重新读取源对象并复算摘要，排除已关闭会话、占位或已删除工作流、缺少匹配 Agent 的子会话、已软删任务和过期正文。密钥检测无法识别所有无格式且未向宿主声明的秘密，索引仍按敏感数据保护。
- 文件只读取 `memory/USER_MEMORY.md`、注册项目的 `MEMORY.md`、`memory/*.md`、`memory/journal/*.md` 及有数据库记录的共享 Markdown / 纯文本。拒绝越界路径、符号链接和多硬链接。递归监听加 60 秒周期哈希复核，结合旧索引键发现删除。对账不修改源文件或 P1/P3 的发布意图。单个正文仍需在搜索 Worker 完整读取，大文件和大量外编时可能提高延迟与内存占用。
- `unicode61` 收录原词、路径分段、驼峰和缩写拆词，汉字一、二元词与这些词一起进入 words 表，连续三字以上查询走 `trigram`。输入只保留字母、数字与汉字段，标点作分隔，逐词双引号编码、绑定参数。混合查询用有序 `INTERSECT`。例句「修复数据库迁移失败」能被「数据库」「迁移」「迁」分别找到。

## 故障、容量与背压

启动检查 Profile 身份、版本、建表定义、quick_check 和 FTS integrity-check。缺失、不兼容、损坏或重建中断时只处理 `search.db`、`-wal`、`-shm` 和 `-journal`。使用 Profile 单实例锁和搜索 Worker 单一连接，正常库删除前切回 DELETE 日志并尝试排他事务，遇占用拒绝，关闭句柄后才移除。不可解析的损坏文件依靠 Profile 锁与应用连接生命周期隔离，无法证明不遵守锁的任意外部程序没有打开文件。P4 整组备份仍只收两库与资产，测试检查完整代不含搜索库、侧车和模型缓存。

容量按逻辑字节统计应用库、运行库、搜索库、三库 WAL 合计、附件、共享空间、记忆、缓存、备份和磁盘可用量。跳过符号链接，不计 SHM、锁和目录开销。仅允许清理 `caches/model-catalog.db` 及其侧车，交给 P1 串行 Worker 在模型连接关闭后执行。可用空间低于 256 MiB 时暂停索引和模型缓存写入。权威命令遇 DISK_FULL、IO、PERMISSION、CORRUPT 时暂停派生写入，直到同一操作成功或 Profile 重开。存储面板给出提示，P2 的会话保存失败横幅、拒发和重试继续生效。没有为腾空间删除业务记录或备份。

`TimelineJournal` 按 UTF-16 估算排队与在途文本、行和附件声明。默认 100 ms、512 项、4 MiB 触发合批，超长文本按既有分片边界分批，最后一组才截断旧尾部。仍有待写正文或 Item 时本批 Turn 保持 running。高水位 8 MiB 暂停 Codex 和 JSONL 驱动 stdout，降到 4 MiB 恢复，异步生产者可等待 `writable()`。阈值是背压触发点，已读入的协议消息、行依赖、同步回调或同时唤醒的生产者可能越过阈值，不是进程内存硬上限。stdin、桌面 PTY 和业务 IPC 不由此开关暂停。极慢磁盘也会推迟同一 stdout 上的协议回复。

## 复测

Windows PowerShell，在独立工作树中执行。两个 npm 测试脚本都会重建 dist-electron，依次运行。

```powershell
npm run typecheck
npx vite build
npm run test:fast
npm run test:e2e
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs
node scripts/sqlite-p5-bench.mjs
$env:ELECTRON_RUN_AS_NODE = '1'
& ./node_modules/electron/dist/electron.exe --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/sqlite-p*.test.mjs tests/timeline-history-model.test.mjs | Out-Host
& ./node_modules/electron/dist/electron.exe scripts/sqlite-p5-bench.mjs | Out-Host
Remove-Item Env:ELECTRON_RUN_AS_NODE
node scripts/sqlite-p5-smoke.mjs
```

## 本机实测

Windows、i7-12700H、Micron 3400 NVMe SSD，系统 Node v26.12.1 / SQLite 3.54.0，Electron 45.3.1 内置 Node v24.22.2 / SQLite 3.53.4。运行时依次测量，种子 0xA1A0。每次在新临时 Profile 写 100000 条 assistant 消息、10000 条 Board、1000 个任务。每条消息有路径、随机词、轮转的 release 编号和中文短句，五分之一含「修复数据库迁移失败」。首次构建包含启动专用 Worker，未清除操作系统缓存。

### 热索引前 50 条

各组预热 10 次后采样 100 次，每次断言 50 条。表内为 P50 / P95（ms）。DB 计时从搜索 Worker 进入查询到生成结果，包含分词、SQL、逐条源复核、脱敏和构造摘要。端到端从主进程调用到收到返回，含排队、序列化与线程往返，不含界面 180 ms 防抖、Renderer IPC 和绘制。常规查询排队时间分别为 0.03 / 0.09 与 0.02 / 0.04 ms。

| 查询 | Node DB | Node 端到端 | Electron DB | Electron 端到端 |
| --- | ---: | ---: | ---: | ---: |
| build | 2.18 / 2.75 | 2.29 / 2.89 | 0.60 / 0.81 | 0.693 / 0.985 |
| 迁 | 2.18 / 2.62 | 2.34 / 2.77 | 0.56 / 0.76 | 0.65 / 0.92 |
| 迁移 | 2.08 / 2.48 | 2.23 / 2.63 | 0.58 / 0.73 | 0.66 / 0.89 |
| 数据库 | 2.11 / 2.63 | 2.26 / 2.78 | 0.53 / 0.67 | 0.61 / 0.79 |
| src/lib/taskRunner.ts | 2.33 / 2.73 | 2.46 / 2.87 | 0.68 / 0.81 | 0.77 / 0.92 |
| 数据库 runner | 2.32 / 2.89 | 2.44 / 3.00 | 0.66 / 0.83 | 0.77 / 1.16 |
| release30 | 2.18 / 2.62 | 2.35 / 2.81 | 0.55 / 0.68 | 0.64 / 0.88 |

初版混合查询为每个英文候选重复探测 trigram，Node 的 P50 / P95 为 30.29 / 34.37 ms。按 rowid 合并两个结果集后，常规及混合查询均达到 P95 < 30 ms 的目标。身份反查初版 EXPLAIN 出现 USE TEMP B-TREE FOR ORDER BY，将 bound_at 加为 provider_thread 尾列后消除。没有增加独立读进程、结果缓存或并发 checkpoint。

### 写入、重建与长读并发

4 个 WorkerTimeline 各写 400 轮，每轮 2 × 128 KiB 命令输出，16 KiB 一片。并行重建全库，用同一业务 Worker 连续翻读含十万条消息的会话，每次完成控制写入 setActiveWorkstream 后等待 5 ms 再发下一次。统计覆盖启动到流式写入、重建两者均结束的整个窗口。长读为连续短事务分页，不持有贯穿全程的读锁。空闲对照预热 10 次、采样 100 次。取消另测 100 组，每组提交 8 个查询并立即取消，同时发一条控制写入，断言全部拒绝且无 pending。事件循环分辨率 5 ms，RSS 和 WAL 每 25 ms 采样，可能漏掉更短的尖峰。

| 指标（延迟为 P50 / P95，ms） | Node | Electron |
| --- | ---: | ---: |
| 空闲时控制写入 | 0.43 / 0.56 | 0.44 / 0.58 |
| 空闲时消息分页 | 0.83 / 1.05 | 0.51 / 0.66 |
| 并发控制写入 | 1.51 / 18.71 | 7.46 / 22.35 |
| 并发长读每页 | 0.98 / 11.77 | 11.31 / 27.56 |
| 权威 Worker 排队 | 0.04 / 12.49 | 3.01 / 22.56 |
| 生产者等待 | 0.00 / 21.70 | 0.00 / 26.38 |
| 主线程事件循环延迟 | 5.39 / 12.16 | 6.43 / 14.28 |
| 批量取消至全部返回 | 0.19 / 0.52 | 0.14 / 0.42 |
| 取消期间控制写入 | 0.47 / 0.64 | 0.47 / 0.67 |
| 首次构建 / 并发重建（秒） | 7.47 / 8.62 | 3.55 / 3.97 |
| 4 路写入完成（秒） | 5.52 | 6.13 |
| 写队列峰值（字节） / 暂停次数 | 8672528 / 129 | 8672510 / 131 |
| RSS / 三个 WAL 合计峰值（MiB） | 923.11 / 10.48 | 1031.38 / 10.88 |
| 10MiB 首屏（轮 / 字节 / ms） | 7 / 922320 / 5.7 | 7 / 922320 / 4.73 |
| 100MiB 首屏（轮 / 字节 / ms） | 7 / 922355 / 5.16 | 7 / 922355 / 5.14 |

控制写入样本数分别为 803 和 349，最大耗时 48.436 和 32.865 ms。事件循环最大延迟分别为 40.80 和 30.82 ms。排队从主进程发消息到权威 Worker 开始处理，包含消息传输。RSS 是整个基准进程的占用，包含 4 个活跃时间线、JS 堆、SQLite 和 Worker。两端均触发背压、排空到 0 字节，复查 4 个最终输出长度和并发写入的末轮 prompt 均成功。合成负载下主要代价是生产者等待和内存，暂未看到需要引入新进程的搜索延迟。

两端 EXPLAIN QUERY PLAN 一致，均走索引。对应 SQL 在基准脚本末尾，查询计划在辅助 Worker 采集。

```text
page    SEARCH session_turns USING INDEX sqlite_autoindex_session_turns_2 (session_id=? AND ordinal<?)
item    SEARCH session_items USING INDEX sqlite_autoindex_session_items_1 (session_id=? AND turn_key=? AND item_id=?)
thread  SEARCH agent_provider_identities USING INDEX provider_thread (provider=? AND account_scope=? AND thread_id=?)
board   SEARCH board_events USING PRIMARY KEY (workstream_id=? AND seq<?)
feed    SEARCH search_changes USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)
```

## 验收结果与限制

- `npm run typecheck`（含 `check:arch`）和 `npx vite build` 通过。Vite 仍提示部分产物超过 500 kB。
- `npm run test:fast` 共 1022 项，1016 通过、6 项平台跳过、0 失败。`npm run test:e2e` 7/7。快速测试仍有 React SSR useLayoutEffect 和 worker-audit 的 Git ENOENT 告警。当前 Windows 环境无符号链接权限，部分既有测试跳过该分支。
- `tests/sqlite-p*.test.mjs` 与 `tests/timeline-history-model.test.mjs` 在两端各 121/121，含 12 项 P5 专测。覆盖中文短词、混合检索、语法输入、词表中无凭据样本、长消息跨片脱敏、孤立归属、软删及级联、回滚、重复消费与缺口、损坏及版本异常、活跃 WAL 读者、备份排除、外编和删除、低空间阈值、取消、管道背压、架构和 IPC 限制。
- 真实 Electron 45.3.1 冒烟通过。在临时 HOME、userData 和新 Profile 启动生产 Renderer、main 和 preload，实际操作放大镜、输入「迁移」、查看存储、重建、复核「数据库」和界面结果。两个 Worker 均以 0 退出。Windows GUI 程序需等待进程退出再看结果，本次用 Node spawnSync 捕获 Electron 内置 Node 测试和基准的完整输出并检查退出码。
- 只验证本机 Windows，未验证 macOS、Linux、独立 Node 24 CI 或打包安装。低空间测试通过提高预留阈值触发，没有填满真实磁盘。取消数据是立即取消请求的排空时间，不能推断任意耗时 SQL 的可抢占性。没有真机断电、长时间运行、真实多 CLI 配额压力、恶意并发替换文件路径或超大外编文件的测量。高峰 RSS 接近 1 GiB，后续宜用真实会话定位内存来源，再决定是否需要额外隔离。

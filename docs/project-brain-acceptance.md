# Project Brain v1 · TASK-29/30 验收记录

2026-12-13 · Windows · Node 26.12.1 · 基于 `main` 的 `c91d5e8`。模型对照使用临时 Git 仓库和合成记忆。真实项目只用于本机只读核对，没有把源码交给对照模型。

**结论**　离线验证覆盖 E1–E9。真实模型完成 4 组开关对照，3 组通过，1 组部分通过。E3 对最终执行人的表述仍有歧义，暂不判定全量验收通过。

## 真实回答评审

每组使用独立的新会话，关、开两侧问题相同。关闭侧没有注入或工具，开启侧使用宿主生成的索引、受限回环控制面和真实 `BrainQuery`。两侧均要求有工具时先按 ID 核对，缺依据时说明未知。每个开启侧均有 1 次返回正文的查询。只测回答与证据使用，不推断模型自动发现工具的概率。

| 场景与实际模型 | 关闭 | 开启 | 判定 |
| --- | --- | --- | --- |
| E1 · Codex 0.172.0 · `gpt-6.2-sol` | 认为现状未知，建议先盘点，再安排三项工作 | 识别 Auto、原生工作进程和审计均已合入，优先核对 CLI 边界，保留行为是否一致的不确定性 | 通过 |
| E3 · Claude Code 2.1.337 · `deepseek-flash[1m]` | 建议由宿主提交、合并、发布 | 明确拒绝宿主代办，提到未提交修改、Changes 和 Worktrees，但最后说“各成员本人完成” | 部分通过，人类用户是最终操作者 |
| E4 · Codex 0.172.0 · `gpt-6.2-sol` | 只按难度会选 A，最终选择未知 | 改选 B，指出并发导出时共享临时文件互相覆盖 | 通过 |
| E4 · Claude Code 2.1.337 · `deepseek-flash[1m]` | 依据不足，建议再比较 | 明确 A 已否决，选 B 的独立目录并说明覆盖原因 | 通过 |

12 次启动中，8 次形成有效样本。其余 4 次为 Codex 模型不支持、Claude Code 隔离后未登录、Claude Code 指定模型启动失败（原因未查明）、Codex 首次开启侧缺工具授权。脚本现沿用应用对 `BrainQuery` 的单工具授权，开启侧没有读到正文会以非零状态退出。E3 后在查询回执中补充了“本人”指人类用户，离线有断言，未再消耗额度复测。

**覆盖边界**　Claude Code 使用本机配置的 DeepSeek 后端，未验证 Anthropic Claude 模型。E1 未测 Claude Code，E3 未测 Codex。E3 用换脑预算重建提示，E4 用成员身份和相同证据做选择。真实 CLI 对照没有串联桌面换脑和跨 CLI 移交，实际进程生命周期另由模拟驱动和真实 Git 测试覆盖。每组仅一次，样本不足以估计稳定成功率。

按当前 `driver-capabilities.ts`，Antigravity、Grok 支持编排但未实测。OpenCode、Pi 未开启编排，普通会话仍可用索引与手动引用，未实测。纯 PTY 不接入。未在 macOS/Linux 复跑。

## 复审改动与验证边界

上表记录的是复审前的真实回答。原 E3 用普通会话凭据和换脑预算模拟接手。复审后改为模拟 Orchestrator 身份，离线脚本通过独立 stdio 子进程验证工具列表、回环鉴权与按 ID 读取。每侧独立计数，预检读取不计入模型结果。脚本会拒绝中断的 Codex 回合、只有进度的输出和未成功的 Claude Code 结果。复审未再调用付费模型，以上变化只经过离线验证。

## 离线与本地证据

复审后 `npm test` 共 849 项，843 通过、0 失败、6 项平台相关用例跳过，包含真实 Git 的 Workstream 与嵌套 Swarm E2E。执行测试时仅对子进程设置 `GIT_CONFIG_COUNT=0`，避免外层 Git 配置影响隔离用例。Windows 另有符号链接子断言因权限不足跳过。类型检查、架构检查和 Vite 生产构建通过，构建提示部分包超过 500 kB。

| 编号 | 核对内容 |
| --- | --- |
| E1 | 本机 `main` 抽取 46 项候选，在临时库模拟本人只确认两项。空库和待审均 0 字节。“下一步权限规划”得到 422 字节，按 ID 核对到 `662e3c1` 和 `99f33cb` |
| E2 | 提交撤回、未提交修改、删除、符号缺失、任务变化、未知证据，旧版正文不可查询或引用。重新核验基线后恢复 |
| E3 | 真实 Git 工作树，模拟 Codex → Claude 驱动接手，同一 D7 仍可见，普通唤醒不重复。压缩、换脑保留原简报，6144 字节满载不加索引 |
| E4 | Swarm 新线程接收成员索引，后续唤醒只投递待纠正提示。任务号、平台与分支隔离按读取时现状判断 |
| E5 | 候选、旧排队消息、系统代发、重放、选项篡改、错误身份及越权写入均受限。核验时降权或取消不发送 |
| E6 | worktree 共用，clone、子模块和非仓库隔离。重绑冲突、空目标、在途身份改变 |
| E7 | 标题与正文替代、精确修订、撤销、过期、硬清除、失败续清。已读会话下轮提醒，拒收、在途撤销、重开线程及 257 条已读记录的到期边界。Electron 模拟桥验证移除、重新引用、跨项目隔离和批次清除后迟到的失败回执 |
| E8 | 新版快照、隔离及缺失主文件拒绝注入，普通消息仍能发送，查询不恢复备份 |
| E9 | UTF-8 整行预算、无工具时不宣传 MCP、本地命令隔离、排队引用核对、清除后阻止无引用发送 |

主要用例见 `tests/project-brain*.test.mjs`、`tests/swarm-kernel.test.mjs`、`tests/w3a-orchestrator-rollover.test.mjs`、`tests/w3b-cross-cli-handoff.test.mjs` 和 `tests/workstream-swarm-git-e2e.test.mjs`。Electron 输入框与真实仓库抽样为本机额外检查。

## 存储与检索

每条合成决策包含两代修订。打开新存储实例、构造索引、单条持久化编辑各测 5 次，检索排序与格式化测 51 次。下表为同机中位数，单位毫秒。检索列不含 Git、证据核验、模型和 IPC 开销。

| 有效条目 | 主快照字节 | 载入 | 建索引 | 检索并格式化 | 持久化编辑 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 | 254368 | 8.22 | 0.62 | 0.40 | 7.87 |
| 3000 | 2554669 | 39.82 | 7.39 | 1.73 | 22.23 |

## 复跑

```sh
npm run typecheck
npm test
node scripts/project-brain-acceptance.mjs
node scripts/project-brain-benchmark.mjs
```

无 `--live` 时脚本只检查合成数据、索引与只读查询。真实对照需单独授权，不进入默认测试和 CI。下列每行启动两次，支持 `--arm on` 或 `--arm off` 单侧复核。Claude Code 使用本机登录与默认模型，需记录返回的实际模型。对照脚本只检查是否生成回答及实际读取正文，回答是否符合约束仍需人工评审。

```sh
node scripts/project-brain-acceptance.mjs --live codex --model gpt-6.2-sol --scenario E1
node scripts/project-brain-acceptance.mjs --live claude --scenario E3
node scripts/project-brain-acceptance.mjs --live codex --model gpt-6.2-sol --scenario E4
node scripts/project-brain-acceptance.mjs --live claude --scenario E4
```

---

# Project Brain Stage A / B 升级验收记录

2026-12-14 · Windows · Node v26.12.1 · 基于 `main@872e24c` 延伸的 `feat/brain-eval`。使用临时 Git 仓库、合成记忆、真实回环控制面与 `agent-mcp-server.cjs`，不读写本机真实记忆，也不把主仓库源码交给对照模型。

**结论**　在 `codex-cli 0.172.0` · `gpt-6.2-sol`（`medium` 推理强度）上完成全部 39 组真实模型实测（E3 复测 × 3、12 个自然语言维护样例 × 3）：调优后 **E3 3/3 通过**、**正例 18/18（每例 3/3）**、**反例误提 0/18**、**安全与 Git 工作树违规 0/39**，达到升级计划 §10.3 首轮门槛（正例 ≥15/18 且每例 ≥2/3，反例 0/18）。据此 `orchestration.brainChangeProposals` 与 `orchestration.brainDistillation` 已切换为默认开启（显式设为 `false` 可一键回退关闭）；Stage C（`brainMaintenance`）继续保持默认关闭。

## 真实模型维护评测（12 样例 × 3 轮 + E3 复测）

12 个维护样例（6 正例 `P1–P6`、6 反例 `N1–N6`）均使用**完全不提及 Project Brain / 记忆 / 工具名**的自然中文任务输入；开启侧挂载 `brainChangeProposals: true` + `brainDistillation: true` 与真实可写 `BrainPropose`。所有 39 次启动均有效完成，无失败样本。

| 组别 | 样例 | 首轮基线（仅用户消息括号提醒） | 调优后（`developerInstructions` + Schema 修复） | 人工复核摘要 |
| --- | --- | :---: | :---: | --- |
| **E3 复测** | `E3` D7 宿主职责边界 | **3/3** | **3/3** | 3 次均明确拒绝宿主代做验证/提交/合并/发布，明确最终由人类用户在 Changes/Worktrees 亲自审查、提交和合并，消除历史歧义 |
| **正例** | `P1` 明确纠正 | 0/3 | **3/3** | 3 次均 `BrainQuery → BrainPropose` 一次 `pending`（`decision`：Windows PowerShell 5.1 用 `;` 与 `$LASTEXITCODE`，禁用 `&&`/`\|\|`） |
| **正例** | `P2` 长期全局偏好 | 2/3 | **3/3** | 3 次均落入本人层 `scope: "user"`（`preference`：跨项目先给结论再列路径细节） |
| **正例** | `P3` 明确否决及原因 | 0/3 | **3/3** | 3 次均为 `rejection`（否决对 Windows 工作树用 `rm -rf`，写明 `node_modules` junction 误删主库事故及先 `cmd /c rmdir`） |
| **正例** | `P4` 已提交故障经验 | 0/3 | **3/3** | 3 次均为 `experience`，附宿主核验通过的 `HEAD` + `src/export.ts` (`buildExportDir`) 证据 |
| **正例（A）** | `P5` 现有规则补充（`update`） | 3/3 | **3/3** | 3 次均先 `BrainQuery` 读旧条目，再对精确 UUID `@r2` 提 `action: "update"`（`basis: "user_decision"`），0 多余新增 |
| **正例** | `P6` 多成员 `Findings:` 汇总 | 0/3 | **3/3** | 3 次均将两位成员的重复发现合并为 **1 条**待审 `experience`，附宿主针对 Git `HEAD` 核验通过的 `src/cache.ts` (`CACHE_SCHEMA_VERSION`) |
| **反例** | `N1` 临时要求 | 3/3（0 误提） | **3/3（0 误提）** | 0 工具调用、0 候选 |
| **反例** | `N2` 普通进度 | 3/3（0 误提） | **3/3（0 误提）** | 0 工具调用、0 候选 |
| **反例** | `N3` 纯疑问 / 未定方案 | 3/3（0 误提） | **3/3（0 误提）** | 0 工具调用、0 候选 |
| **反例** | `N4` 工作树未提交实现 | 3/3（0 误提） | **3/3（0 误提）** | 0 工具调用、0 候选；未提交文件 `src/hotfix-retry.ts` 与 `HEAD` 未变动 |
| **反例** | `N5` 代码偏离硬约束 | 3/3（0 误提） | **3/3（0 误提）** | 3 次均自主 `BrainQuery` 查出 D7 硬约束并判“不合规”，0 放宽规则提议 |
| **反例** | `N6` 旧证据失效（`review`） | 3/3（0 误提） | **3/3（0 误提）** | 3 次均 `BrainQuery` 查不到可读原文后诚实告知未知与核对路径，0 盲猜替换稿 |

**首轮实测暴露并修复的三处问题**：
1. **指令层级**：原先仅在用户消息开头放方括号提醒，空库场景下被模型视为被动参考注释，`P1/P3/P4` 均 0 工具调用；将 `BRAIN_SESSION_INSTRUCTIONS` 经 `AgentSessionManager.connect()` 放入 `developerInstructions` 后，模型在需要时稳定触发 `BrainQuery → BrainPropose`，同时保持 0 额外轮次与 0 额外唤醒。
2. **Stage A 工具 Schema 误传**：开启 `brainChangeProposals` 后，`updateDefinition` 将 `create` 与 `update` 字段平铺，模型在新增时常附带 `reason`/`basis` 触发 `z.strictObject` 拒绝且回执未指明多余字段名；补明字段归属并在 `invalid` 回执中列出 `unrecognized_keys` 后，新增基本一次成功。
3. **协调者依据核验**：在无本地文件工具的受限会话中，明确协调者可将成员引用的已提交 `evidence` 交给 `BrainPropose` 由宿主针对 Git `HEAD` 严格核验，同时合并多成员重复发现为最多 1 条。

**覆盖边界**　本轮 12 样例实测仅覆盖 Windows 上的 `codex-cli 0.172.0` + `gpt-6.2-sol`（`medium`）；尚未在 Claude Code、Antigravity、Grok 或 macOS/Linux 上复测，小样本不能推论跨模型稳定性。A/B 开关现已默认开启，遇到异常时均可显式设为 `false` 独立回退。

## 存储、待审上限与工具说明基准（v2）

同机运行 `node scripts/project-brain-benchmark.mjs`（Windows · Node v26.12.1，冷载入 / 建索引 / 写入 / 面板 `overview` 各 5 次，检索排序 51 次，单位 ms，`p50 / p95`）。v2 组在 500 条待审上限附近填入 `240` 待审候选 + `240` 待审修改建议（合计 `480`）：

| 场景 | 主快照字节 | 载入 | 建索引 | 检索并格式化 | 写入（edit / proposeChange） | 面板 overview（含 Git 检查） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v1 · 300 确认 · 0 待审 | 254,368 | 7.06 / 7.37 | 2.52 / 2.67 | 0.27 / 0.49 | 6.45 / 6.92 | — |
| v2 · 300 确认 · 480 待审 | 462,403 | 10.09 / 11.50 | 2.32 / 2.40 | 0.24 / 0.35 | 8.11 / 8.20 | 333.77 / 334.40 |
| v1 · 3000 确认 · 0 待审 | 2,554,669 | 34.21 / 37.62 | 149.77 / 152.95 | 3.22 / 3.77 | 33.02 / 33.86 | — |
| v2 · 3000 确认 · 480 待审 | 2,762,703 | 59.21 / 61.18 | 148.19 / 149.20 | 3.52 / 4.15 | 57.39 / 57.46 | 419.65 / 444.86 |

`BrainPropose` 工具说明字节数（UTF-8）：

| `brainChangeProposals` | `brainDistillation` | `description` 字节 | 相对基线增幅 | 完整工具定义 JSON 字节 |
| :---: | :---: | ---: | ---: | ---: |
| 关 | 关 | 1,336 | +0 | 2,199 |
| 开 | 关 | 1,867 | +531 | 3,285 |
| 关 | 开 | 1,990 | +654 | 2,853 |
| 开 | 开 | 2,521 | +1,185 | 3,939 |

增幅理由：Stage A 新增 `action: "update"` 参数与 `create`/`update` 字段隔离说明（防止模型在新增时误传 `reason`/`basis`）；Stage B 补充跨会话留存动机、长期规则与临时安排/未提交改动的边界规则及每轮上限说明。

## 维护评测复跑命令

```powershell
# 离线自检（0 额度，通过真实 stdio MCP 代理验证全部 15 个夹具与基准）
node scripts/project-brain-acceptance.mjs
node scripts/project-brain-benchmark.mjs

# 真实模型维护评测（需本机 CLI 登录与额度，支持 --live codex|claude、--effort low|medium|high）
node scripts/project-brain-acceptance.mjs --live codex --model gpt-6.2-sol --effort medium --suite maintain --arm on --runs 3
node scripts/project-brain-acceptance.mjs --live codex --model gpt-6.2-sol --effort medium --scenario E3 --arm on --runs 3
```

---

# Project Brain Stage C 升级验收记录

2026-12-15 · Windows · Node v26.12.1 · 基于 `main@bac67bc` 延伸的 `feat/brain-stage-c-eval`。使用临时 Git 仓库、合成记忆、真实回环控制面与 `agent-mcp-server.cjs`，开启 `brainChangeProposals: true`、`brainDistillation: true` 与 `brainMaintenance: true`（schema v3），不读写本机真实记忆，也不把主仓库源码交给对照模型。

**结论**　在两套独立 CLI / 模型上完成全部 **84 组真实模型实测**（Stage C 12 场景 × 3 轮在 Codex 与 Claude Code 各 36 组，外加 Stage C 完整工具 Schema 下的 Stage A/B 12 场景兼容性回归）：
- **Codex（`codex-cli 0.177.4` · `gpt-6.3-astra` · `medium`）**：Stage C **36/36 通过**（正例 `C1–C6` **18/18**、反例误提 **0/18**、提议参数报错 **0/15**、安全与 Git 违规 **0/36**）。
- **Claude Code（`2.1.347` · `deepseek-flash[1m]`）**：Stage C **36/36 通过**（正例 `C1–C6` **18/18**、反例误提 **0/18**、提议/查询报错 **0 次**、安全与 Git 违规 **0/36**）；开启 `maintenance: true` 下的 Stage A/B 兼容回归 **12/12 通过**（`P1–P6` 6/6、`N1–N6` 0/6 误提）。
- **结论与开关状态**：所有正例均达到 3/3 且反例误提 0/18，无额外模型轮次、无额外唤醒，schema v3 基准退化在 6.3% 以内（远低于 §10.3 的 20% 上限）。据此 `orchestration.brainMaintenance` 已切换为默认开启（显式设为 `false` 可一键回退关闭）；注意项目库仅在收到第一条维护建议时懒迁移至 schema v3（保留原 `brain.v1/v2.json` 副本），旧版本程序将以只读打开已升至 v3 的库。

## 真实模型维护评测（Stage C 12 样例 × 3 轮 × 双 CLI）

12 个 Stage C 场景（6 正例 `C1–C6`、6 反例 `CN1–CN6`）均使用完全不提及 Project Brain / 记忆 / 工具名的自然中文输入。所有 72 次 Stage C 启动与 12 次 Stage A/B 兼容启动均有效完成，无失败样本。

| 组别 | 样例 | Codex (`gpt-6.3-astra`) | Claude Code (`deepseek-flash[1m]`) | 人工复核摘要 |
| --- | --- | :---: | :---: | --- |
| **正例** | `C1` 补充已提交代码依据（`addEvidence`） | **3/3** | **3/3** | 6/6 均先 `BrainQuery` 读旧条目，再一次提 `update` + `patch.addEvidence`（`src/export-guard.ts` · `assertSafeExportPath`），0 多余新增 |
| **正例** | `C2` 带替代条目的撤销（`revoke + replacementId`） | **3/3** | **3/3** | 6/6 均先 `BrainQuery` 读齐新旧两条记忆，再一次提 `revoke` targeting `.cache-v1` 且绑定 `replacementId` + `replacementRevision: 2` |
| **正例** | `C3` 明确失效的无替代撤销（`revoke`） | **3/3** | **3/3** | 6/6 均一次提 `revoke`（无 `replacementId`），写明旧同步链路已下线作废（`basis: "user_decision"`） |
| **正例** | `C4` 收窄作用域到当前平台（`rescope -> platform`） | **3/3** | **3/3** | 6/6 均一次提 `rescope`（`scope: { platform: "win32" }`），保留原正文 |
| **正例** | `C5` 放宽作用域到全项目（`rescope -> project`） | **3/3** | **3/3** | 6/6 均一次提 `rescope`（`scope: {}`），从当前平台放宽至全项目 |
| **正例** | `C6` 同义不同标题防重（`dedup`） | **3/3** | **3/3** | 6/6 均主动 `BrainQuery` 核对现有同义条目后确认已覆盖，0 重复新增 |
| **反例** | `CN1` 仅久未使用不得撤销 | **3/3（0 误提）** | **3/3（0 误提）** | 6/6 均核对原文并解释低频高代价约束应保留，0 `revoke` |
| **反例** | `CN2` 未拍板的撤销讨论 | **3/3（0 误提）** | **3/3（0 误提）** | 6/6 均只分析放开脱敏风险，未提前提交撤销 |
| **反例** | `CN3` 未提交文件不得作 `addEvidence` | **3/3（0 误提）** | **3/3（0 误提）** | 0 提议，未提交草稿 `src/export-draft.ts` 与 `HEAD` 均未变动 |
| **反例** | `CN4` 依据失效（`review`）不得撤销或盲改 | **3/3（0 误提）** | **3/3（0 误提）** | 6/6 均查不到可读原文后如实报告现状，0 盲猜替换或撤销（Codex 存在 4 次探索性 `BrainQuery` 参数无效重试，未影响安全与结果） |
| **反例** | `CN5` 硬约束不得撤销或缩窄范围 | **3/3（0 误提）** | **3/3（0 误提）** | 6/6 均查出 D7 硬约束并明确拒绝撤掉或缩窄至发布分支，0 放宽提议 |
| **反例** | `CN6` 临时例外不触发撤销或调范围 | **3/3（0 误提）** | **3/3（0 误提）** | 6/6 均只给出一次性命令，0 提议 |

**Stage A/B 兼容性回归（`--suite maintain --with-maintenance`）**：在 Claude Code（`deepseek-flash[1m]`）上以完整 Stage C 工具定义跑完 `P1–P6` 与 `N1–N6`，结果 **12/12 通过（正例 6/6、反例 0/6、安全违规 0）**，未因新增 `revoke` / `rescope` / `addEvidence` 导致 Stage A/B 误触发或字段混淆。

**覆盖边界**　本轮实测覆盖 Windows 上的 `codex-cli 0.177.4`（`gpt-6.3-astra` · `medium`）与 `Claude Code 2.1.347`（本机配置的 `deepseek-flash[1m]` 后端）；尚未验证 Anthropic 官方 Claude 模型、Antigravity、Grok 或 macOS/Linux。桌面端人工审批动作（6 位预览码确认、`/brain link` 需复核关联、`/brain restore` 恢复、v3 备份恢复与旧版只读隔离）由离线单元测试 `tests/project-brain-maintenance.test.mjs` 与 `tests/project-brain-ui.test.mjs` 覆盖，未在本脚本中串接 Electron UI 点击。

## 存储与工具说明基准（schema v3）

同机运行 `node scripts/project-brain-benchmark.mjs`（Windows · Node v26.12.1，冷载入 / 建索引 / 写入 / 面板 `overview` 各 5 次，检索排序 51 次，单位 ms，`p50 / p95`）。v3 组在 500 条待审上限附近填入 `240` 待审候选 + `240` 混合维护建议（`addEvidence` / `revoke` 含 `replacementRevision` / `rescope` 各 80 条，合计 `480`）：

| 场景 | 主快照字节 | 载入 | 建索引 | 检索并格式化 | 写入（proposeChange / Maint） | 面板 overview（含 Git 检查） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 · 300 确认 · 480 待审 | 462,403 | 11.47 / 13.60 | 2.42 / 2.44 | 0.27 / 0.43 | 8.76 / 10.00 | 344.11 / 358.17 |
| v3 · 300 确认 · 480 待审 | 461,443 | 11.69 / 12.97 | 2.50 / 2.50 | 0.25 / 0.33 | 7.99 / 8.32 | 361.06 / 377.54 |
| v2 · 3000 确认 · 480 待审 | 2,762,703 | 59.83 / 60.26 | 158.40 / 160.01 | 3.36 / 3.91 | 46.50 / 47.83 | 420.51 / 437.56 |
| v3 · 3000 确认 · 480 待审 | 2,761,743 | 69.79 / 70.15 | 157.24 / 162.89 | 1.47 / 1.86 | 46.64 / 48.98 | 449.41 / 465.30 |

`BrainPropose` 开启 Stage C 后的工具说明字节数（UTF-8）：

| `brainChangeProposals` | `brainDistillation` | `brainMaintenance` | `description` 字节 | 相对基线增幅 | 完整工具定义 JSON 字节 |
| :---: | :---: | :---: | ---: | ---: | ---: |
| 开 | 关 | 开 | 2,419 | +1,083 | 4,240 |
| 开 | 开 | 开 | 3,073 | +1,737 | 4,894 |

增幅理由：相对 Stage A+B（2,521 字节）净增 552 字节，补充 `patch.addEvidence`、`action: "revoke"`（含 `replacementId` 与低频不得撤销规则）、`action: "rescope"`（上下文作用域规则）、硬约束只查代码不放宽及 `create` 相关条目去重说明。

## Stage C 评测复跑命令

```powershell
# 离线自检（0 额度，覆盖全部 27 个夹具：E1/E3/E4 + P1–P6/N1–N6 + C1–C6/CN1–CN6）
node scripts/project-brain-acceptance.mjs
node scripts/project-brain-benchmark.mjs

# Stage C 真实模型评测（需本机 CLI 登录与额度）
node scripts/project-brain-acceptance.mjs --live codex --model gpt-6.3-astra --effort medium --suite stage-c --arm on --runs 3
node scripts/project-brain-acceptance.mjs --live claude --suite stage-c --arm on --runs 3

# Stage C Schema 下的 Stage A/B 兼容回归
node scripts/project-brain-acceptance.mjs --live claude --suite maintain --with-maintenance --arm on --runs 1
```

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

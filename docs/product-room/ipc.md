# 讨论室 IPC 与只读工具表

由 `node scripts/product-room-ipc.mjs` 从编译后的 Zod 注册表生成。修改协议后先执行 `npm run build:electron`。

主窗口通过隔离 preload 发送 `{scope,value}`。下表列出 value 的顶层字段，问号表示可选。嵌套规则、枚举和长度限制见 [commands.ts](../../electron/product-room/commands.ts)。退出等待表示该调用在退出时等待已接收操作结束，不表示允许修改产品。

| 通道 | 字段或类型 | 退出等待 |
| --- | --- | --- |
| `room:command:init` | 无参数 | 是 |
| `room:command:bounds` | x, y, width, height, file? | 是 |
| `room:command:settings` | 无参数 | 是 |
| `room:command:focus-file` | 无参数 | 是 |
| `room:command:acknowledge` | string | 是 |
| `room:command:approval` | roomId, mode | 是 |
| `room:command:ask` | to?, mode?, jobId?, taskId?, materials?, id, roomId, version, scene, token, question, draft?, review?, drop?, delegate?, resume? | 是 |
| `room:command:tab` | string | 是 |
| `room:command:dismiss-draft` | string | 是 |
| `room:command:version` | string / literal / latest / save | 是 |
| `room:command:mode` | operate / area | 是 |
| `room:command:locate` | 无参数 | 是 |
| `room:command:voice` | boolean | 是 |
| `room:command:audio` | string? | 是 |
| `room:command:cancel` | 无参数 | 是 |
| `room:command:new` | 无参数 | 是 |
| `room:command:switch` | string | 是 |
| `room:command:delete` | string | 是 |
| `room:command:import` | string | 是 |
| `room:command:sources` | boolean | 是 |
| `room:command:keep` | literal | 是 |
| `room:command:unquote` | 无参数 | 是 |
| `room:command:clear` | 无参数 | 是 |
| `room:command:pin` | string | 是 |
| `room:command:recall` | string | 是 |
| `room:command:quote` | string | 是 |
| `room:host:plan-preview` | question, scene, inline, create | 是 |
| `room:host:plan-generate` | id, revision, feedback | 是 |
| `room:host:plan-confirm` | id, revision, hash | 是 |
| `room:host:plan-cancel` | id | 是 |
| `room:host:plan-history` | 无参数 | 是 |
| `room:host:c2-apply` | digest | 是 |
| `room:host:c2-status` | 无参数 | 是 |
| `room:host:c2-rebuild` | 无参数 | 是 |
| `room:host:c2-accept` | 无参数 | 是 |
| `room:host:c2-reverse` | 无参数 | 是 |
| `room:host:c2-export` | 无参数 | 是 |
| `room:host:c2-space-preview` | 无参数 | 是 |
| `room:host:c2-space-reclaim` | token | 是 |
| `room:host:c2-source-status` | 无参数 | 是 |
| `room:host:c2-source-write` | 无参数 | 是 |
| `room:host:check-materials` | array | 是 |
| `room:host:invite` | roomId, name, role | 是 |
| `room:host:panel` | active, version, roomId, tool, path?, diff?, staged? | 是 |
| `room:host:creation` | boolean | 是 |
| `room:host:file-range` | active, version, scene, file, start, end, rect | 是 |
| `room:host:files` | active, version | 是 |
| `room:host:file` | active, version, file | 是 |
| `room:host:probe` | 无参数 | 是 |
| `room:host:select-folder` | 无参数 | 是 |
| `room:host:relocate-folder` | 无参数 | 是 |
| `room:host:create-room` | project, base, title, version? | 是 |
| `room:host:create` | project, token, name, title, source, candidate?, confirmEmpty? | 是 |
| `room:host:save-asr` | provider, keys? | 是 |
| `room:host:start` | key, to?, mode?, jobId?, taskId?, materials?, prefix? | 是 |
| `room:host:cancel` | string | 是 |
| `room:host:finish` | id, count | 是 |
| `room:read:preview` | to?, mode?, jobId?, taskId?, materials?, id, roomId, version, scene, token, question, draft?, review?, drop?, delegate?, resume? | 否 |
| `room:read:page` | id, query, before? | 否 |

音频流使用单向通道 `room:frame`，按发言 ID、帧序号和 ArrayBuffer 校验。仅接收讨论室主框架的音频。浮层的 `float:*` 只负责界面事件和绘制。

## 模型工具

- `room_focus`
- `room_find_evidence`
- `room_read_evidence`

以上工具都不接受授权、任意文件路径或命令。回到[开发框架](README.md)。

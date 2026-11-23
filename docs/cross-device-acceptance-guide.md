# 单账号多设备协作 Windows 验收指南

本指南供 Hub 维护者和双机验收人员使用。6a 交付本地候选包和验收材料。现场部署、GitHub 仓库准备和双机操作由验收人员执行。命令中的地址、登录项和文件路径以现场配置为准。

## 0. 核对交付文件

| 文件 | 路径 | 大小（字节） | SHA-256 | 源码提交 |
| --- | --- | ---: | --- | --- |
| Windows x64 NSIS 安装包 | `C:/aha/ahastation-local-cli.aha-worktrees/cross-device/release/crossdevice.1/windows/AhaStation Local CLI Setup 0.1.0-crossdevice.1.exe` | 192972627 | `327c6a8895b03e3a3bf7331984c8b769a19e98a5c4777d9b91b562d041fbbde0` | `d32383e6a3cec3b824537ae62e8656a5f27bb48b` |
| Hub 源码升级包 | `C:/aha/ahastation-local-cli.aha-worktrees/cross-device/release/crossdevice.1/hub/ahastation-hub-source.zip` | 170122 | `2e95351290f1d4dec35c162f860da4b90d89eb1fd072400d532fe93cd128b308` | `05c1010c328ff58d67b0f0e26f3dbc2d0f8c349a` |

- App 版本为 `0.1.0-crossdevice.1`，Windows Authenticode 状态为 `NotSigned`。安装包沿用当前 App 安装标识。安装前保存旧安装包和本机配置备份，A、B 分开保管凭据。
- Hub ZIP 根目录的 `SOURCE-MANIFEST.json` 记录 `version=0.19.0-connection-test.20261102.2`、`gitHead=05c1010c328ff58d67b0f0e26f3dbc2d0f8c349a` 和 `sourceDigest=1bfdc58c955bcfc0d837da2c55322bdde33396f45626ff60f608690d38f20951`。以这些字段及 ZIP 哈希关联安装包和云端版本。
- App 与 Hub 的 `v2.schema.json` SHA-256 均为 `465dcb47a5884041cf8c3c347a6e8c51080773dab1618fa0f461b6045b2a3cf1`。
- 用 PowerShell `Get-FileHash -Algorithm SHA256 -LiteralPath '实际路径'` 分别核对两份交付文件。

## 1. 升级现有 Hub

### 1.1 备份与试恢复

1. 在微信云托管确认现有 `ahastation-hub` 服务、环境和实际 HTTPS 域名。保存旧部署包、版本名、镜像摘要、流量分配、应用及反代配置。离线保存原 `HUB_SECRET` 和数据库连接配置。
2. 通知使用者暂停派发和其他写入，等待旧任务完成，或处理并记录所有未确认的执行。即使使用维护模式，也从任务侧核对没有新写入。
3. 在有数据库访问权的运维机使用与服务端匹配的 MySQL 客户端。以下以 `station_hub` 为例。若数据库要求 TLS，各命令加上现场核实过的 `--ssl-mode=VERIFY_IDENTITY --ssl-ca=CA文件路径`。Navicat 也可使用「转储 SQL 文件 → 结构和数据」。[MySQL 5.7 备份手册](https://dev.mysql.com/doc/refman/5.7/en/mysqldump.html)

```powershell
mysql_config_editor.exe set --login-path=station-hub-backup --host=实际数据库主机 --port=3306 --user=备份账号 --password
$backupDir = 'C:/HubBackup'
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$dump = "$backupDir/station_hub-before-$(Get-Date -Format yyyyMMdd-HHmmss).sql"
& mysqldump.exe --login-path=station-hub-backup --single-transaction --quick --no-tablespaces --set-gtid-purged=OFF --default-character-set=utf8mb4 --result-file="$dump" station_hub
if ($LASTEXITCODE -ne 0) { throw '数据库备份失败，停止升级。' }
if ((Get-Item -LiteralPath $dump).Length -eq 0) { throw '数据库备份为空，停止升级。' }
Get-FileHash -LiteralPath $dump -Algorithm SHA256

$countSql = "SELECT version FROM hub_schema WHERE id=1;
SELECT 'hub_users' AS table_name, COUNT(*) AS row_count FROM hub_users
UNION ALL SELECT 'hub_devices', COUNT(*) FROM hub_devices
UNION ALL SELECT 'hub_credentials', COUNT(*) FROM hub_credentials
UNION ALL SELECT 'hub_tasks', COUNT(*) FROM hub_tasks
UNION ALL SELECT 'collab_entities', COUNT(*) FROM collab_entities
UNION ALL SELECT 'collab_events', COUNT(*) FROM collab_events;"
& mysql.exe --login-path=station-hub-backup --database=station_hub --execute="$countSql"
if ($LASTEXITCODE -ne 0) { throw '预检查询失败，核对现有版本及表。' }
```

保留上面的原库查询输出。若旧库包含业务自建的存储过程或计划事件，备份时另外带上 --routines --events 并在隔离库试恢复。在 Navicat 对原库运行 ZIP 内的只读 SQL `deploy/mysql57-upgrade/01-preflight.sql` 和 `05-verify-text-artifacts.sql`，核对版本、InnoDB、文字分片表、字段和索引。然后在隔离验证实例试恢复。备份未使用 `--databases`，故可导入单独指定的空库。验证账号和主机应指向该隔离实例。

```powershell
mysql_config_editor.exe set --login-path=station-hub-verify --host=隔离验证实例主机 --port=3306 --user=验证账号 --password
$verifyDb = "station_hub_verify_$(Get-Date -Format yyyyMMddHHmmss)"
& mysql.exe --login-path=station-hub-verify --execute="CREATE DATABASE $verifyDb CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
if ($LASTEXITCODE -ne 0) { throw '无法创建隔离验证库。' }
& mysql.exe --login-path=station-hub-verify --database="$verifyDb" --execute="source $dump"
if ($LASTEXITCODE -ne 0) { throw '备份试恢复失败，停止升级。' }
& mysql.exe --login-path=station-hub-verify --database="$verifyDb" --execute="$countSql"
if ($LASTEXITCODE -ne 0) { throw '恢复库核对失败，停止升级。' }
```

确认恢复库与升级前的版本和计数一致，再加密保管 SQL 文件和哈希。从已有完整 schema 2 升级无需 DDL。终端绑定进入 `collab_entities.data`，输出队列驻留内存。若现库仍是 schema 1 或缺文字表，先按包内既有 `deploy/mysql57-upgrade/02` 至 `05` 的迁移与核对流程处理；参见 `docs/MYSQL57_HUB_UPGRADE.md`。保留原账号、设备记录和 `HUB_SECRET`。

### 1.2 上传、反向代理和冒烟

1. 在现有微信云托管服务新建版本，上传已经核对的 Hub ZIP。构建上下文为 ZIP 根 `.`，使用根目录 `Dockerfile`。容器端口为 `8787`，保留现有数据库、应用账号、密钥和已确认的可信代理配置。保持单实例、单 worker、单版本承接流量。
2. HTTPS 各跳需允许 `POST /api/collaboration/v2/dispatch-streams` 的 JSON 请求体达到 **1,048,576 字节（1 MiB）**；普通请求的 Hub 默认上限为 65,536 字节。如果已有负责此路径的 Nginx `location`，在其中增加 `client_max_body_size 1m;`。以下是独立匹配此路径的示例，沿用实际 upstream、请求头及 TLS 配置。其他平台入口按生效配置核对，`/ws/station` 保留 HTTP/1.1 Upgrade 和 Authorization 透传。[Nginx 请求体说明](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size) · [WebSocket 转发说明](https://nginx.org/en/docs/http/websocket.html)

   ```nginx
   location = /api/collaboration/v2/dispatch-streams {
       client_max_body_size 1m;
       proxy_pass http://127.0.0.1:8787;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header Authorization $http_authorization;
       proxy_set_header X-Station-Generation $http_x_station_generation;
   }
   ```

   自管 Nginx 修改后先在代理主机执行 `sudo nginx -t`，通过后执行 `sudo nginx -s reload`。若遇到代理生成的 413，逐跳核对原始 JSON 请求体上限。
3. 新建版本通过构建和启动检查后，在维护窗口整体切流。记录云端版本名、镜像摘要、上传包 SHA-256。核对健康、就绪和版本三项。

   ```powershell
   $hub = (Read-Host '输入已核对的 Hub HTTPS 来源地址').TrimEnd('/')
   Invoke-RestMethod "$hub/health"
   Invoke-RestMethod "$hub/ready"
   (Invoke-RestMethod "$hub/v2/version").hub_build | Format-List
   ```

4. **旧会议冒烟。** 在只有旧会议记录的账号中，用旧 Station 发起会议任务、批准、接单、查看运行、请求并确认停止。记录旧 App 版本、Hub 版本和两端状态。参考 Hub 的 `test_dispatch_binding_push_permission_and_meeting_isolation`、`test_stop_exit_evidence_obsolete_attempt_and_coordinator_offline` 和 `test_plan_dependencies_are_owned_acyclic_and_stable_after_dispatch`。本机回环验证用旧契约校验了这条链路的快照及增量事件。
5. **新派发冒烟。** A、B 用另一个专用账号登录候选版，派一项改 README 的任务，A 批准、B 接单、A 查看输出，随后停止或释放。记录终端流关闭状态。保留旧客户端的会议账号与新派发验收账号隔离。实测旧契约会拒绝含新派发记录的同账号快照和事件，报缺少 `meetingId` 与 `permission`。A、B 之间仍须使用同一个新验收账号。

### 1.3 回滚与恢复

1. 先暂停写入、核对活动运行和停止回执，保存候选版记录及当前库的新备份。记录升级窗口内新增数据，供回滚后核对。
2. 旧包确认可读当前 schema 和记录格式时，恢复旧部署包或原镜像、原配置和反代配置，整体切回旧版本。若旧包不能读新记录、兼容性存疑或业务库须回到升级前，从试恢复过的升级前备份恢复到一个新的空库。保留当前线上库和升级后的备份。
3. 在受控恢复实例使用单独的登录项。重新核对 `$dump` 哈希。以下命令沿用 1.1 的 `$countSql`。

   ```powershell
   mysql_config_editor.exe set --login-path=station-hub-restore --host=受控恢复实例主机 --port=3306 --user=恢复管理员 --password
   $restoreDb = "station_hub_restore_$(Get-Date -Format yyyyMMddHHmmss)"
   Get-FileHash -LiteralPath $dump -Algorithm SHA256
   & mysql.exe --login-path=station-hub-restore --execute="CREATE DATABASE $restoreDb CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
   if ($LASTEXITCODE -ne 0) { throw '恢复库创建失败，继续保持维护状态。' }
   & mysql.exe --login-path=station-hub-restore --database="$restoreDb" --execute="source $dump"
   if ($LASTEXITCODE -ne 0) { throw '恢复失败，继续保持维护状态。' }
   & mysql.exe --login-path=station-hub-restore --database="$restoreDb" --execute="$countSql"
   if ($LASTEXITCODE -ne 0) { throw '无法核对恢复库，继续保持维护状态。' }
   ```

4. 确认恢复库计数与备份前一致，使用平台批准的流程给旧 Hub 应用账号授予最小读写权限。将旧包的 `MYSQL_HOST`、`MYSQL_PORT`、`MYSQL_DATABASE` 和应用账号指向恢复库，使用原 `HUB_SECRET`。旧版本就绪后整体切流并重做旧会议冒烟，逐项处理回滚窗口内的数据和任务。

## 2. 两台 Windows 安装、登录与授权

1. 在 GitHub 创建专用私有空仓库，向 A、B 的 Git 身份授权。A、B 分别克隆。A 创建最小 `README.md` 提交并推送默认分支，B 拉取。核对两端 `origin`、`git rev-parse HEAD` 一致。准备两个不同的 Agent 用于异构评审。
2. 安装同一个 Windows x64 候选包。两台进入「设置 → 跨设备协作」，输入同一个 Hub HTTPS 地址及同一个专用验收账号，点击「登录并连接」。确认都显示「Hub 已连接」，设备 ID 不同。
3. A 打开仓库，从协作板选择远端派发并按提示创建共享项目。B 在「设置 → 跨设备协作」中选择该项目和 B 的本机克隆根目录。代码任务勾选「允许把成果推送到 `aha/remote/` 分支」。只有在要验收 A 侧工具审批时开启「允许发起设备审批」。
4. B 开启接单、保存并发设置，确认所选 Agent 可用。A 选「B · Agent」和项目，经确认提案后派发。收集证据时遮盖敏感内容。

## 3. 用防火墙断开并恢复 B 到 Hub

先在 B 打开候选 App，再以管理员身份打开 PowerShell。规则限定候选 App 的实际 EXE 路径、Hub 地址解析出的 IPv4/IPv6 和 HTTPS 端口。共享 IP 可能同时服务多个域名；此规则只影响该程序到这些 IP 和端口的出站连接。使用出站代理或 DNS 动态切换时，先核对实际 Hub 连接目标。本组测试期间保持 A 在线。[Windows 防火墙规则参数](https://learn.microsoft.com/powershell/module/netsecurity/new-netfirewallrule) · [规则删除参数](https://learn.microsoft.com/powershell/module/netsecurity/remove-netfirewallrule)

```powershell
$hubUri = [Uri](Read-Host '输入 B 当前使用的 Hub HTTPS 来源地址')
if (-not $hubUri.IsAbsoluteUri -or $hubUri.Scheme -ne 'https') {
    throw '请输入已核对的 HTTPS 地址。'
}
$exe = (Get-Item -LiteralPath (Read-Host '输入正在运行的候选 App EXE 完整路径')).FullName
$hubIps = @(foreach ($recordType in 'A','AAAA') {
    Resolve-DnsName -Name $hubUri.DnsSafeHost -Type $recordType -DnsOnly -ErrorAction SilentlyContinue |
        Where-Object IPAddress | Select-Object -ExpandProperty IPAddress
}) | Sort-Object -Unique
if (-not $hubIps) { throw '未解析出 Hub IP，先核对 DNS。' }
$ruleName = 'AhaStudio-CrossDevice-6a-BlockHub-B'
if (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue) {
    throw '发现上次验收的规则，请先用恢复命令删除。'
}
$params = @{
    Name=$ruleName; DisplayName='AhaStudio 验收临时阻断 B 到 Hub'
    Direction='Outbound'; Action='Block'; Enabled='True'; Profile='Any'
    Protocol='TCP'; Program=$exe; RemoteAddress=$hubIps; RemotePort=$hubUri.Port
}
New-NetFirewallRule @params -ErrorAction Stop
Get-NetFirewallRule -Name $ruleName | Get-NetFirewallAddressFilter
```

A 出现「待同步」或终端重新连接提示后，再开始计算断线时长。验证完毕即在 B 删除规则，观察恢复。

```powershell
$ruleName = 'AhaStudio-CrossDevice-6a-BlockHub-B'
Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule -ErrorAction Stop
if (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue) {
    throw '测试规则仍存在，请核对权限和策略。'
}
```


## 4. 验收清单

各项默认使用独立任务。需要命中精确时序、伪造回执或检查 daemon 调用计数的项目，在源码机使用隔离的本机 Hub、双 Electron 和测试 Git 仓库。将「现场」和「源码回归」分开记证据。双机步骤尚未执行时保留空白。

Windows 源码机可用下列命令复跑专项。夹具在本机启动 Hub，并用本机 Git 远端。Hub worktree 和已准备的 Python 解释器路径按现场填写。

```powershell
$env:GIT_CONFIG_COUNT='1'
$env:GIT_CONFIG_KEY_0='core.autocrlf'
$env:GIT_CONFIG_VALUE_0='false'
$env:AHASTUDIO_HUB_WORKTREE='C:/aha/ahastation-local-cli.aha-worktrees/hub-dispatch'
$env:COLLABORATION_PYTHON='夹具 Python.exe 的实际路径'
npm.cmd run build:electron
if ($LASTEXITCODE -ne 0) { throw 'Electron 构建失败。' }
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/remote-dispatch-origin.test.mjs tests/collaboration-outbox.test.mjs tests/remote-worker-recovery.test.mjs tests/dispatch-terminal-view.test.mjs
```

| 编号 | 操作 | 预期结果 | 记录证据 |
| --- | --- | --- | --- |
| S01 | 按第 1 节做两种冒烟，并在 A 本机派一个独立 Worker。用远端派发夹具走手动、委派、自动调度和评审目标分流，切换 auto、启用 Run 评审预授权。 | 本机流程照常；可用远端入口均送同格式的 `dispatch.create` 且需确认；远端评审目标被拒，评审实际在 A。 | 两类冒烟状态、本机 Worker 截图、`remote-dispatch-origin.test.mjs` 摘要。 |
| S02 | 在提案后更换目标设备；另触发一次 B 的指定 Agent 启动失败。 | 原提案失效；显示失败原因；A 和 B 的其他 Agent 均无替代 Worker。 | 提案状态、失败文字、两端窗格清单。 |
| S03 | A 建立 8 个活跃本机 Worker 后派一个远端任务；B 并发设为 1，名额占用期间再派一个。 | A 仍可派远端；B 的第二项被拒。 | A 活跃数、B 接单上限和拒绝码。 |
| S04 | 阻断 B 后新派一次；用本机夹具命中掉线窗口并撤回。另在夹具离线 A 后让 B 重连。 | 已判离线时拒派；窗口内已受理的任务能撤回，B 恢复后不开工；A 离线时保持待接单。 | B 离线提示、撤回回执、启动计数。 |
| S05 | 在夹具断开 A，分别模拟提交前失败、Hub 已提交但响应超时、作废未确认、确认双击和 A 重启。 | 先作废再判失败；迟到请求返回 `REQUEST_CANCELLED`；作废未确认保持待核对；恢复后不偷跑，同一次确认使用同一 `requestId`。 | 命令回执、代理状态、`collaboration-outbox.test.mjs` 摘要。 |
| S06 | A 建未推送提交并尝试派发；在夹具提交 B 无法从远端取得的 `baseCommit`。 | A 提示未推送；B 拒绝缺失基线，未启动 Worker。 | 提示、基线与拒绝状态。 |
| S07 | 用本机夹具以非发起设备请求停止或撤回；发起设备在接单前再撤回。 | 非发起设备被拒；合法撤回由 Hub 处理，B 未启动。 | 拒绝码、撤回回执、启动数。 |
| S08 | 在本机夹具丢派发与接单响应。分别在已接单、launching（含仅找到部分资源）、已绑定运行、可能已送达、注入确认后中止并重启 B。 | 一次 attempt 最多启动、注入各一次；证据不足时保持待核对。 | 恢复夹具摘要、原任务 ID 和启动／注入计数。 |
| S09 | 暂停 A 的发送后重启 A；在本机夹具重启 Hub 再恢复连接。 | A 的 outbox 续发；Hub 从原游标补拉，任务状态与原 attempt 对应。 | 重启前后的任务、游标和回执。 |
| S10 | B 开工后依第 3 节阻断 10 分钟，期间让 B 完成；删规则并恢复。夹具另注入旧 attempt 回执。 | A 显示「待同步」且原状态保留；恢复后补传结果；过时回执被拒。 | 断线起止、待同步与交付文字、旧回执错误码。 |
| S11 | 夹具让停止和自然完成几乎同时发生；再将 attempt1 的停止送到 attempt2 已启动的时点。 | 按原运行退出证据结算，迟到停止不影响新 attempt。 | 两个 attempt ID、退出证据和停止回执。 |
| S12 | B 完成代码并上报 snapshot；A 查看 diff、本机异构评审，按等级完成 L1/L2 审查后 squash 到 main 或 `aha/run/<runId>`，然后释放。 | 完整 SHA 一致；A 计算 diff 和评审等级；两端对应 worktree 及远端分支被清理。 | A/B 完整 SHA、评审状态、集成提交、`git worktree list`、远端分支记录。 |
| S13 | 在成果未拉取时触发 diff、评审和集成；用本机夹具上报分支不符的完整 SHA，以及非祖先 `baseCommit`。 | 先提示远端成果尚未拉取；错误 SHA 和祖先关系被拒。 | A 状态文字及两类拒收日志。 |
| S14 | 做一次评审打回后返工；用本机夹具制造分支推送失败，恢复后从 B 重试推送。 | 产生新 snapshot 和分支并保留旧证据；推送重试复用原 attempt，Worker 不重跑。 | 新旧 SHA、审查记录、推送失败与成功状态。 |
| S15 | 开启发起设备审批。分别用夹具模拟 A 迟到、B 先决定、B 接管及项目撤权。 | A 迟到或 B 已决定时，A 决定作废；接管和撤权使旧待审批失效；仍在本机期限内的待处理项可由 B 决定。 | 两端审批时序、最终结果和失效提示。 |
| S16 | B 接管，A 试发补充与回答；B 人工键入；另用独立任务验证精确停止。原任务交还后用夹具重放旧 epoch，再从 A 发新消息。 | 接管时补充和回答被拒，B 可写，A 可停止对应运行；交还后旧 epoch 被拒，新消息可送达。 | 「B 已接管」、A 错误、B 输出、停止状态和 epoch。 |
| S17 | 让 B Worker 提问，A 回答；再让 B Worker 尝试嵌套派发，并在 A 做一次本机嵌套对照。 | 回答唤醒原等待请求；远端嵌套被拒；本机嵌套照常。 | 问答、恢复运行状态、两类嵌套结果。 |
| S18 | B 在 A 查看前后分别输出一行含合成凭据的短文本，如 `aha_dispatch_11111111-2222-4333-8444-555555555555`。做接管、交还、断线补拉、返工续看；另验证 release、stopped 和非发起设备订阅。 | 快照和增量均遮盖已知凭据；返工续看仍为同一窗格；只有发起设备可看；release 和 stopped 关流并拒绝新订阅。 | 遮盖后的输出、A 查看状态、窗格标识与 Hub 错误码。 |
| S19 | 在同一源窗格让 B 接管。A 打开、关闭各 10 次。用第 3 节断开 B、恢复各 10 次，断线期间在 B 输入每轮唯一标记；A 试键入、粘贴和调整窗口。 | B 始终能在同一窗格输入，重连继续输出；只读链路不向源端发送 input、resize、terminate 或终端回复。 | 10 轮时间、B 标记、A 恢复状态；附 `dispatch-terminal-view.test.mjs` 的 daemon 调用审计。 |
| S20 | 10 次独立运行。每次授权、派新任务、A 查看、B 撤权；等待原 Worker 确认停止，并尝试新订阅。 | 每次关流、新订阅被拒、原 Worker 确认退出；只读清理无 input、resize 或 terminate。停止路径允许自己的 terminate。 | 每次 task/attempt、A 关闭／拒绝状态、B 撤权／停止状态、夹具计数。 |

S19、S20 在备注中分别记录第 1–10 轮。任何一轮失败时保留实际状态和轮次。

## 5. 已知限制

- 终端内容对发起设备可见。B 在发送前遮盖已知凭据，凭据被拆在两段输出时可能漏掉。验收使用合成凭据。
- B 接管期间，A 的补充和回答会被拒绝。B 交还后，A 需要重发。
- Hub 输出队列驻留内存，Hub 重启后查看端会重新同步。B 已淘汰的旧输出可能无法逐帧恢复。
- v1 使用设备 token 和 TLS。若 Hub 被攻破，可能伪造派发、停止及审批请求。B 会按本机项目授权、接管状态和代次做最终校验。
- 保留旧 Station 的会议账号与新派发账号隔离。旧 Station 与新派发混用同一账号前，须先解决旧客户端契约兼容问题。

## 6. 验收记录表

填写后交回。每条证据注明现场或源码、时间、版本及设备代号。截图和日志遮盖密码、令牌、恢复码、连接串和真实凭据。未执行的项目保留空白并在备注写明。

| 验收项 | 结果（通过／失败） | 证据 | 备注 |
| --- | --- | --- | --- |
| S01 本机工作流、派发入口及确认 | | | |
| S02 过期提案与启动失败 | | | |
| S03 两侧并发 | | | |
| S04 离线派发、撤回及接单等待 | | | |
| S05 迟到派发与去重 | | | |
| S06 远端基线 | | | |
| S07 停止与撤回授权 | | | |
| S08 丢响应、重启与防重放 | | | |
| S09 Outbox 与 Hub 重启 | | | |
| S10 B 断线 10 分钟及结果补传 | | | |
| S11 停止竞态与 attempt 防护 | | | |
| S12 成果、评审、集成和清理 | | | |
| S13 无成果及错误成果拒绝 | | | |
| S14 返工与推送重试 | | | |
| S15 审批截止时间与失效 | | | |
| S16 接管、交还和精确停止 | | | |
| S17 问答与嵌套派发 | | | |
| S18 只读输出、脱敏与关流 | | | |
| S19 同一窗格 10 次查看 | | | |
| S20 10 次独立真实撤权 | | | |

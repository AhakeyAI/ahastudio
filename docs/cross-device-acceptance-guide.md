# 单账号多设备协作 Windows 验收指南

本指南供 Hub 维护者和双机验收人员使用，记录 `crossdevice.4` 候选包和跨设备编排验收步骤。现场部署和双机操作由验收人员执行。命令中的地址、登录项和文件路径以现场配置为准。

## 0. 核对交付文件

| 文件 | 路径 | 大小（字节） | SHA-256 | 源码提交 |
| --- | --- | ---: | --- | --- |
| Windows x64 NSIS 安装包 | `C:/aha/ahastation-local-cli.aha-worktrees/cross-device/release/crossdevice.4/windows/AhaStation Local CLI Setup 0.1.0-crossdevice.4.exe` | 192990195 | `45ce136c9d7abfc6b07c012f156afb100461c30e42679213903ff0b2aa981b4d` | `176b2de5e905722e514be582738eda6d90355951` |
| Windows 安装包 blockmap | `C:/aha/ahastation-local-cli.aha-worktrees/cross-device/release/crossdevice.4/windows/AhaStation Local CLI Setup 0.1.0-crossdevice.4.exe.blockmap` | 203873 | `cb8f7cdd61b1eed8f5e66eea3101c7c2f48da622f4d5c55b7e358b9ae0641ca8` | `176b2de5e905722e514be582738eda6d90355951` |
| Hub 源码部署包 | `C:/aha/ahastation-local-cli.aha-worktrees/cross-device/release/crossdevice.4/hub/ahastation-hub-source.zip` | 170765 | `1cec992e2f15c4f5d642855b4c5d1630107ee7a88340136c925d272d94da3356` | `9e8d81c0a024a20f4ab6f4de2fcd5bf47132466e` |

- App 版本为 `0.1.0-crossdevice.4`，Windows Authenticode 状态为 `NotSigned`。两台设备使用表中同一安装包，并连接表中源码包部署的 Hub。A、B 各自保管本机凭据。
- Hub ZIP 根目录的 `SOURCE-MANIFEST.json` 记录 `version=0.19.0-connection-test.20261102.2`、`gitHead=9e8d81c0a024a20f4ab6f4de2fcd5bf47132466e` 和 `sourceDigest=69a0c8aa2ff7615e9dee890b678f64cafa783901c65dc389a41613cbaf28a13d`。部署后用 `/v2/version` 核对 `hub_build.gitHead`。
- App 与 Hub 源码及两个产物内的 `v2.schema.json` SHA-256 均为 `ca611086d87785147dd2684bbad60cf2c2776d172f3895707792279cc0c3a758`。
- 已部署上一候选 Hub 的测试环境可使用现有 schema 2 数据库和原 `HUB_SECRET` 更新程序。本轮扩展现有项目绑定的 JSON 状态，无需数据库结构迁移。
- 用 PowerShell `Get-FileHash -Algorithm SHA256 -LiteralPath '实际路径'` 分别核对表中产物。

## 1. Hub 首次部署

### 1.1 创建空库并初始化 schema 2

1. 在 MySQL 中创建 Hub 专用空库。例如在数据库管理工具执行下列 SQL，并确认目标库中没有表。

   ```sql
   CREATE DATABASE station_hub CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
   ```

2. 在可信运维机运行 `python -c "import secrets; print(secrets.token_urlsafe(48))"` 生成一次 `HUB_SECRET`，存入部署平台的密钥配置并加密备份。导入配置时使用同一个值。更换密钥会影响现有设备凭据和账号恢复码。
3. 解压第 0 节的 Hub 源码包。在能访问 MySQL 的运维环境或一次性容器内，按包内 `requirements-public.txt` 准备依赖。配置 `MYSQL_HOST`、`MYSQL_PORT`、`MYSQL_DATABASE`、`MYSQL_USER`、`MYSQL_PASSWORD` 和 `HUB_SECRET`，用有建表权限的专用初始化账号运行 `python deploy/migrate.py migrate`。此命令初始化完整的 schema 2，包括文字分片表。日常运行改用只有该库读写权限的 Hub 应用账号，运行 `python deploy/migrate.py check`，确认输出 `Hub schema v2 ready`。应用账号和密钥留在服务端。
4. **复用服务器或数据库时**，优先新建专用空库。若必须沿用原库名，先确认旧库仅供已弃用的 Hub 使用，并停止仍连接该库的服务。用数据库管理工具备份完整结构和数据，在隔离库试恢复并核对。确认备份可用后，只清空已核对的 Hub 专用原库，再按第 3 步初始化 schema 2。

### 1.2 启动服务并配置 HTTPS 和 WSS

1. 在微信云托管创建 Hub 服务并上传已核对的 ZIP。使用 ZIP 根目录 `.` 和根目录的 `Dockerfile`，容器端口设为 `8787`。参照包内 `deploy/hub.env.example` 注入应用数据库账号和已保存的 `HUB_SECRET`。设 `WEB_CONCURRENCY=1`，部署单实例、单 worker。
2. 用 Hub 域名的有效证书提供 HTTPS。将 HTTP 请求转发给 Hub，并为 `/ws/station` 配置 WSS 转发，保留 HTTP/1.1 Upgrade、Authorization 和查询参数。所有 HTTPS 入口与代理均须允许派发流请求体至少 **1,048,576 字节（1 MiB）**。Hub 自身对该路由的上限为 1 MiB。下面是放在 Hub 的 Nginx HTTPS `server` 内的示例。普通 HTTP 路由也须转发到同一 Hub 服务。 [Nginx 请求体说明](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size) · [WebSocket 转发说明](https://nginx.org/en/docs/http/websocket.html)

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

   location = /ws/station {
       proxy_pass http://127.0.0.1:8787;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header Authorization $http_authorization;
   }
   ```

   自管 Nginx 时先执行 `sudo nginx -t`，通过后执行 `sudo nginx -s reload`。使用平台托管入口时，在平台核对 HTTPS、WSS 和请求体配置。
3. 启动后检查 `/health`、`/ready` 的 `ok` 均为 `true`，并核对 `/v2/version` 返回的 `hub_build` 与第 0 节清单一致。

   ```powershell
   $hub = (Read-Host '输入已核对的 Hub HTTPS 来源地址').TrimEnd('/')
   Invoke-RestMethod "$hub/health"
   Invoke-RestMethod "$hub/ready"
   (Invoke-RestMethod "$hub/v2/version").hub_build | Format-List
   ```

### 1.3 创建正式账号并做一次派发冒烟

空库没有账号。在 A 打开「设置 → 跨设备协作」，选择「注册账号」，输入核对过的 Hub HTTPS 地址、账号和两次相同的 12–128 字符密码，点击「注册并连接」。恢复码仅显示一次，即使设备连接失败也会显示。点击「复制恢复码」，存到密码管理器或受保护的备份后关闭提示。如果注册成功但设备连接失败，使用已创建的账号登录。

如果客户端没有注册入口，可在可信运维机用以下备用命令注册。将 `$registration.recovery_code` 存到密码管理器或受保护的备份中。注册响应还含有访问令牌，避免把整份响应写进日志或截图。

```powershell
$credential = Get-Credential -Message '输入正式 Hub 账号的用户名和密码'
$registration = Invoke-RestMethod "$hub/v2/auth/register" -Method Post -ContentType 'application/json' -Body (@{
    login = $credential.UserName
    password = $credential.GetNetworkCredential().Password
} | ConvertTo-Json -Compress)
$registration.ok
```

按第 2 节用该正式账号登录 A、B。A 新派一项修改 README 的任务并批准，确认 B 接单、A 能看到只读终端输出。随后停止或释放该任务，确认流关闭，并记录两端状态。

### 1.4 部署失败时清理并重新部署

1. 暂停对外入口或停止失败实例，先保存构建、启动、代理和数据库错误日志。按错误检查端口、证书、WSS、请求体上限、数据库连接及 schema 2 就绪状态。
2. 清理仅为本次失败发布创建、已确认可丢弃的实例或临时资源。若空库初始化中途失败，核对数据库名称及用途后，重新创建专用空库并初始化。若该库已登记正式账号或写入数据，先保留并备份数据库，再处理故障。
3. 保留已生成的 `HUB_SECRET`，修正配置后用同一核验过的源码包重新部署。确认只有一个实例和一个 worker，复查健康、就绪和版本，再做一次新派发冒烟。

### 1.5 从已部署版本升级

1. 备份现有 schema 2 数据库并检查备份可恢复。保留当前数据库和原 `HUB_SECRET`，升级时沿用原连接配置。运行 `python deploy/migrate.py check` 确认数据库已就绪。
2. 停止旧实例，使用第 0 节核对过的新 Hub ZIP 部署。保持单实例、单 worker（`WEB_CONCURRENCY=1`），沿用第 1.2 节的 HTTPS 和 WSS 转发配置。
3. 复查 `/health`、`/ready` 和 `/v2/version`。核对 `hub_build.gitHead` 与新 ZIP 的源码提交一致。沿用现有正式账号，按第 1.3 节的最后一段做一次派发冒烟。

本次 `crossdevice.4` 双机验收使用第 0 节的配套 Hub。此前的 `crossdevice.2` App 要求 Hub 包含提交 `6d1e6f4` 或更新的兼容版本。旧 Hub 对「需执行端处理」的上报（`task.event.dispatchInputPrompt`）返回 HTTP 400。B 会丢弃该条命令并继续发送后续命令，A 上的提示需要升级后才能看到。

## 2. 两台 Windows 安装、登录与授权

两台都先核对第 0 节安装包的 SHA-256，再运行同一份未签名的 Windows x64 安装包。若 Windows SmartScreen 拦截，点击「更多信息 → 仍要运行」。 [Microsoft SmartScreen 说明](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation)

### 2.1 首次配置自动准备

1. A、B 都安装任务所用的 Agent CLI、Git 和 GitHub CLI（`gh`），并在两台设备上完成 Agent 自身的登录和首次启动确认。在「设置 → 跨设备协作」用同一 Hub 地址和同一个正式账号登录。确认两台都显示「Hub 已连接」，设备 ID 不同。
2. A、B 各在 PowerShell 运行 `gh auth login --hostname github.com --git-protocol https`，用同一个 GitHub 个人账号登录。按登录向导授权 Git 使用该账号的凭据。若 Git 已配置其他账号，可运行 `gh auth setup-git --hostname github.com`，再用 `gh auth status --hostname github.com` 核对当前账号。
3. B 在「设置 → 跨设备协作」开启「接收远端任务」和「自动准备新仓库」。确认托管目录，默认是 `%USERPROFILE%\AhaStation\repos`。保留「默认允许成果推送」以执行代码任务，按需打开「默认允许发起设备审批」，保存。如果 App 提示 GitHub 未登录，回到 B 的 PowerShell 完成第 2 步后再保存。
4. A 在 App 打开已有初始提交、尚无 GitHub 远端的本机 Git 仓库。进入该项目的编排 Run，打开协作板，选择「新建私有 GitHub 仓库」，输入名称，分别确认创建和推送，再确认在 Hub 建立共享项目。若已有非 GitHub 的 `origin`，App 会保留它并改名为 `origin-before-ahastation` 或带数字后缀的同名远端。
5. A 等候名册显示执行设备的 Agent 已授权。在当前 Run 开启「跨设备编排」，和主 Agent 确认分工，然后在协作板批准远端提案。新私有仓库归当前 GitHub 个人账号所有时，B 会自动克隆和绑定。B 的托管目录里如已有用户自己的同名目录，A 将显示目标目录已存在，B 保留原目录。
6. A 拉到成果后评审并合入。首次合入时如果弹出「配置 Git 提交身份」，在 A 保存当前仓库的姓名和邮箱，再重试合入。若第 4 步选择暂不推送，可以用提示中的私有仓库地址手工推送及登记。

### 2.2 手动准备和授权

1. A、B 都安装 Node.js，在各自的 PowerShell 运行 `npm.cmd install -g @openai/codex`，用 `where.exe codex` 和 `codex --version` 确认 npm 版 Codex CLI 可用。桌面版自带的 Codex CLI 通常不在 Windows 的 PATH 上，AhaStation 需要能从 PATH 找到 npm 版命令。首次使用时在各设备完成 Codex 登录。在 GitHub 创建专用私有空仓库，向 A、B 的 Git 身份授权。A、B 分别克隆。A 创建最小 `README.md` 提交并推送默认分支，B 拉取。核对两端 `origin`、`git rev-parse HEAD` 一致。准备两个不同的 Agent 用于异构评审。
2. 两台安装后进入「设置 → 跨设备协作」，输入同一个 Hub HTTPS 地址和同一个正式账号，点击「登录并连接」。确认都显示「Hub 已连接」，设备 ID 不同。
3. A 打开仓库，从协作板选择远端派发并按提示创建共享项目。B 在「设置 → 跨设备协作」中选择该项目和 B 的本机克隆根目录。代码任务勾选「允许把成果推送到 `aha/remote/` 分支」。只有在要验收 A 侧工具审批时开启「允许发起设备审批」。
4. B 开启接单、保存并发设置，确认所选 Agent 可用。A 选「B · Agent」和项目，经确认提案后派发。收集证据时遮盖敏感内容。

## 3. 模拟 B 断线并恢复

### 方式一：关闭 B 的网络

在 B 关闭 Wi-Fi，同时拔掉仍在使用的网线，确认 A 保持在线。A 显示「待同步」或终端重新连接提示后开始计时。恢复时重新打开 Wi-Fi 或接回网线，确认 B 显示「Hub 已连接」，再核对 A 上原任务是否补齐状态和输出。该方法同时断开 B 到 GitHub 的连接。若远程桌面依赖 B 的同一网络，需要在 B 旁能恢复网络。

### 方式二：使用防火墙只阻断 B 到 Hub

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

如果已建立的 WSS 长连接仍在传数据，保留阻断规则，在 B 本机管理员 PowerShell 查询网卡并重启正在使用的网卡。网卡重启期间，远程桌面可能断开。

```powershell
Get-NetAdapter -Physical | Select-Object Name, Status, InterfaceDescription
$adapterName = Read-Host '输入 B 当前联网网卡的准确 Name'
Restart-NetAdapter -Name $adapterName -Confirm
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
| S01 | 按第 1 节做一次新派发冒烟，并在 A 本机派一个独立 Worker。用远端派发夹具走手动、委派、自动调度和评审目标分流，切换 auto、启用 Run 评审预授权。 | 本机流程照常；可用远端入口均送同格式的 `dispatch.create` 且需确认；远端评审目标被拒，评审实际在 A。 | 派发冒烟状态、本机 Worker 截图、`remote-dispatch-origin.test.mjs` 摘要。 |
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
| S21 | A 在当前 Run 打开「跨设备编排」，和主 Agent 在同一对话完成两项任务的分工。让两端各有适合其中一项的 Agent，或让本机只剩一个名额。确认分工后在协作板批准远端提案。 | 分工注明执行设备，本机任务在 A 启动，远端提案沿用原正文，B 在看板批准后启动。 | 原聊天分工、两项任务在协作板的状态、批准前后的 B 窗格。 |
| S22 | 保留 A 的同一主 Agent 会话，先让 B 离线，再恢复 B 的连接和项目授权。请主 Agent 更新名册。让本机名额用尽或让 B 有更匹配的 Agent，然后按原对话继续。 | 无需重启会话，B 重新成为可用目标；选中 B 时生成独立待确认提案。 | 同一会话中的名册变化、B 在线状态、待确认提案中的设备名。 |
| S23 | 保留开启自动调度的 Run，拒绝一条远端提案，再腾出本机名额。检查协作板和本机窗格，之后可在协作板取消原任务。 | 看板显示拒绝原因，腾出的本机名额不会启动原任务。改派时主 Agent 新建任务。 | 拒绝原因、A 的本机窗格、取消状态或新任务 ID。 |
| S24 | 按第 2.1 节完成初次配置。选一个 B 上没有同名克隆的新仓库，从 A 创建并推送，登记 Hub 项目。等 B 就绪后，由 A 派发一个 README 修改任务并批准，在 A 查看成果、评审并合入。初次配置完成后，全程仅操作 A。 | 私有仓库和推送分别请求确认。A 可见仓库从准备中变为可派发，B 自动克隆、执行并推送成果。A 拉取后能完成合入。 | A 的确认对话框、A 名册中的就绪状态、远端成果 SHA、A 的合入提交。 |

S19、S20 在备注中分别记录第 1–10 轮。任何一轮失败时保留实际状态和轮次。

## 5. 已知限制

- 终端内容对发起设备可见。B 在发送前遮盖已知凭据，凭据被拆在两段输出时可能漏掉。验收使用合成凭据。
- B 接管期间，A 的补充和回答会被拒绝。B 交还后，A 需要重发。
- Hub 输出队列驻留内存，Hub 重启后查看端会重新同步。B 已淘汰的旧输出可能无法逐帧恢复。
- v1 使用设备 token 和 TLS。若 Hub 被攻破，可能伪造派发、停止及审批请求。B 会按本机项目授权、接管状态和代次做最终校验。

## 6. 验收记录表

填写后交回。每条证据注明现场或源码、时间、版本及设备代号。截图和日志遮盖密码、令牌、恢复码、连接串和真实凭据。未执行的项目保留空白并在备注写明。

| 验收项 | 结果（通过／失败） | 证据 | 备注 |
| --- | --- | --- | --- |
| 1.1–1.3 Hub 部署、正式账号和派发冒烟 | | | 验收发现的问题：客户端缺少账号注册入口，`0.1.0-crossdevice.1` 只能按 1.3 用命令注册正式账号。登记为 `crossdevice.2` 修复项。 |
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
| S21 一次对话混合派发 | | | |
| S22 B 中途上线后入选 | | | |
| S23 拒绝后无本机回退 | | | |
| S24 A 建库至成果合入，B 全程无需操作 | | | |

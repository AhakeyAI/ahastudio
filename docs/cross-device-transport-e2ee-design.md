# AhaStation 跨设备协作：传输层优化（WS 推送压缩）、端到端加密（E2EE）与机会直连接口设计

> **文档状态**：详细设计（待评审与排期实现）  
> **创建日期**：2026-12-03  
> **适用范围**：AhaStation Electron 客户端（Windows / macOS / Linux ARM64 如 RK3588 Debian 掌机）及协作 Hub v2  
> **关联基线提交**：`feat/cross-device-sync-main` @ `f1602f6`

---

## 1. 背景、痛点与总体目标

### 1.1 当前实现的核心痛点（基于现有代码）

结合当前协作传输链路（`electron/collaboration/connection.ts`、`dispatch-stream.ts`、`remote-terminal-view.ts`、`src/components/RemoteTerminalDialog.tsx`），面向真实用户规模化部署存在 4 个核心痛点：

1. **无效 HTTP 短轮询导致高 QPS 成本**：
   - 执行端（Device B）的 `RemoteTerminalPublisher` 只要存在活跃远端 Worker，**即使发起端（Device A）未打开终端弹窗**，也会每 `400ms`（2.5 QPS/设备）向 Hub POST `/api/collaboration/v2/dispatch-streams { operation: 'watch' }`。
   - 发起端打开只读终端弹窗时，每 `300ms`（3.3 QPS/弹窗）向 Hub POST `{ operation: 'read' }`。
   - 1,000 台活跃执行设备仅空轮询就会产生约 **2,500 QPS**（月均约 64 亿次无效 HTTP 请求），服务器计算与请求成本会远早于带宽费成为瓶颈。
2. **终端流体积未压缩且 Base64 膨胀**：
   - `dispatch-stream.ts` 将原始 ANSI 文本做 Base64 编码后放进 JSON（体积额外膨胀 ~33%，首帧上限约 680KB），未使用二进制帧或压缩（ANSI 文本压缩率通常可达 70%–85%）。
3. **业务载荷在 Hub 侧为明文，隐私边界依赖信任服务器**：
   - 任务提示词（`task`）、上下文（`taskContext`）、看板状态/失败消息与终端 ANSI 输出在经由 Hub 转发时仅受传输层 TLS 保护，Hub 服务端可读取业务明文（当前仅依靠客户端侧正则脱敏）。
4. **终端流缺少实时几何尺寸与多用途扩展能力**：
   - 当前终端流仅携带 ANSI 与 `sequence`，不携带实时 `cols×rows` 变化（发起端被迫锁定 `120×32` 规避折行错乱），也无法平滑承载后续的截图、大日志或文件/代码直传。

### 1.2 三层架构演进策略与排期边界

采用 **“控制面与数据面分离 + 中继保底 + 机会直连 + 全链路 E2EE”** 的演进路线，按 ROI 分阶段落地：

- **第一层（M1，可独立先行落地）**：数据面改用 **WebSocket 按需推送 + 统一二进制帧 + 压缩**，彻底消除空轮询，将终端流量降至原来的约 1/5，并原生支持实时 `RESIZE` 帧；同时落地第二层预留接口（`PeerDataChannel` / `DirectTransportProvider` / `SmartPeerChannel`）。不引入任何用户侧恢复码交互。
- **第三层（M2，已定稿，暂缓至对外推广/商业化深化期实施）**：**全链路应用层 E2EE**，覆盖控制面敏感业务字段与数据面二进制帧，实现「Hub 零知识」隐私边界，且密钥体系与底层传输路径解耦。
- **第二层（M3，仅留接口与协议锚点，具体打洞方式悬留）**：预留 **机会直连数据面接口（`DirectTransportProvider` + `SmartPeerChannel` + Hub 通用 `peer.signal` 信令）**，未来可按需无缝接入 LAN 直连、Electron 原生 WebRTC DataChannel 或 `iroh`（QUIC），**上层业务与 E2EE 加解密零改动**。
- **明确非目标**：不用纯 P2P 替代 Hub 控制面。Hub 继续作为单一事实源（Single Source of Truth），负责离线派发信箱、`requestId` 幂等、取消/改派原子裁决（`dispatch.cancel`）、版本号代次（`revision`/`generation`）与授权状态同步。

---

## 2. 总体架构：控制面与数据面分离

### 2.1 分层架构图

```mermaid
flowchart LR
  subgraph DevA["Device A（发起端 / RK3588 掌机 / PC）"]
    AppA["业务层：编排 / 看板 / 只读终端"]
    E2EEA["应用层 E2EE + 压缩引擎"]
    CtrlA["ControlClient (Hub HTTP + /ws/station)"]
    SmartA["SmartPeerChannel (PeerDataChannel 调度器)"]
    RelayA["HubWsRelayChannel (/ws/stream)"]
    DirectA["DirectTransportProvider (第二层预留，打洞方式待定)"]
  end

  subgraph Hub["Collaboration Hub v2（零知识控制面 + 兜底中继）"]
    HubCtrl["控制面：状态机 / 离线信箱 / 设备公钥证书 / peer.signal"]
    HubRelay["数据面中继：按需路由盲转发密文帧（不解密、不落盘）"]
  end

  subgraph DevB["Device B（执行端 PC）"]
    AppB["业务层：RemoteWorker / PTY Daemon"]
    E2EEB["应用层 E2EE + 压缩引擎"]
    CtrlB["ControlClient (Hub HTTP + /ws/station)"]
    SmartB["SmartPeerChannel (PeerDataChannel 调度器)"]
    RelayB["HubWsRelayChannel (/ws/stream)"]
    DirectB["DirectTransportProvider (第二层预留，打洞方式待定)"]
  end

  AppA --> E2EEA
  E2EEA --> CtrlA
  E2EEA --> SmartA
  SmartA --> RelayA
  SmartA -. "第二层热切" .-> DirectA

  CtrlA <--> HubCtrl
  HubCtrl <--> CtrlB
  RelayA <--> HubRelay
  HubRelay <--> RelayB
  DirectA <-. "未来 P2P / LAN 直连（悬留）" .-> DirectB

  RelayB --> SmartB
  DirectB -. "第二层热切" .-> SmartB
  SmartB --> E2EEB
  CtrlB --> E2EEB
  E2EEB --> AppB
```

### 2.2 数据归属划分（Hub 控制面 vs 数据面）

划分原则：**需要离线留存、全局保序或权威裁决的数据走 Hub 控制面；高频或大体积、仅双端同时在线时有意义的实时流走数据面通道（默认 Hub WS 密文中继，未来可机会升级直连）。**

| 归属通道 | 数据类别 | 具体字段 / 内容 | Hub 可见性 |
| :--- | :--- | :--- | :--- |
| **Hub 控制面（明文信封）** | 路由、状态机与风控元数据 | `ownerId`、`deviceId`、`projectId`、`taskId`、`attemptId`、`requestId`、`status`、`revision`、`generation`、`baseCommit`、`binding` 授权状态、设备公钥证书 | 明文可见（供状态机裁决、防重放、限流与鉴权） |
| **Hub 控制面（E2EE 密文字段）** | 离线可读的轻量业务内容 | `task`（提示词）、`taskTitle`、`role`、`taskContext`、补充指令文本、看板状态/报错正文、`dispatchFailure.message`、`deliveryError.message` | **仅见密文信封**，无法解密 |
| **Hub 控制面（信令预留）** | 第二层直连协商信令 | `peer.signal`（路由字段明文，`signalPayload` E2EE 加密，避免向 Hub 暴露内网 IP 拓扑） | 仅见目标 `deviceId` 与 `sessionId` |
| **数据面通道（全帧 E2EE + 压缩）** | 高频实时流与大体积传输 | 实时终端快照（`SNAPSHOT`）、增量 ANSI（`OUTPUT`）、实时尺寸变化（`RESIZE`）、未来远程输入（`INPUT`）、大截图/附件/免 GitHub 代码包（`ARTIFACT_CHUNK`） | 走直连时不经 Hub；走兜底中继时 Hub **仅见加密二进制帧头（路由+长度）与密文体** |

---

## 3. 第一层详细设计：WS 按需推送、二进制帧与压缩

### 3.1 连接拓扑选择：独立数据面 WebSocket（`/ws/stream`）

现有控制面 `/ws/station?protocol=2`（`electron/collaboration/connection.ts`）设置了 `maxPayload: 65_536` 且带有 15s `ping` / 40s `watchdog` 强心跳。若把大体积终端输出直接塞进控制面 WS，单次刷屏可能阻塞心跳导致控制面假断连。

**设计决策**：
- **控制面保留 `/ws/station?protocol=2`**：仅增加轻量 JSON 通知事件（如 `stream_demand`、`peer_signal`），保持小包低延迟与严格心跳。
- **新增数据面按需连接 `/ws/stream?protocol=2`**：
  - **按需建立、空闲自动关闭**：没有任何活跃数据面订阅（既未观看远端终端，也无发起端订阅本机终端）时，客户端**不建立 `/ws/stream` 连接**（节省服务器并发连接数与内存）。
  - 鉴权复用设备 `Bearer token`、`X-Station-Device` 与当前控制面 `X-Station-Generation`，单帧上限提升至 `128 KiB`（逻辑帧上限 `512 KiB`，超过 `32 KiB` 自动分片）。

### 3.2 按需推送生命周期（彻底消灭空轮询）

```mermaid
sequenceDiagram
  participant A as Device A（发起端）
  participant Hub as Collaboration Hub
  participant B as Device B（执行端）

  Note over A,B: 无观看者时：B 端 0 轮询、0 请求、/ws/stream 不建连

  A->>Hub: 控制面 stream.subscribe { subscriptionId, taskId, attemptId, terminalId }
  Hub->>A: 控制面 WS 通知 stream_route { subscriptionId, streamId }
  A->>Hub: 连接 /ws/stream 并用 ACK_FLOW 声明接收游标和窗口
  Hub->>B: 控制面 WS 通知 stream_demand { streamId, activeWatchers: 1, ackedSeq, windowBytes }
  B->>Hub: 按需连接 /ws/stream
  B->>B: 读取本地终端快照（含当前 cols/rows）并按需压缩
  B->>Hub: Binary Frame [SNAPSHOT, seq=105, cols=120, rows=32]
  Hub->>A: 盲转发 Binary Frame [SNAPSHOT]
  A->>A: 解压 → 对齐 cols/rows → 渲染 xterm

  loop 终端持续输出（每 32ms~60ms 合并一次批量帧，或窗口尺寸变化）
    B->>Hub: Binary Frame [OUTPUT / RESIZE, seq=106..]
    Hub->>A: 盲转发 Binary Frame
  end

  A->>Hub: 关窗发送 stream.unsubscribe { subscriptionId }
  Hub->>B: 控制面 WS 推送 { type: "stream_demand", streamId, activeWatchers: 0 }
  B->>B: 立即停止推送；若无其他活跃流，30s 空闲后关闭 /ws/stream
```

- **重连接续**：B 控制面重连时，Hub 为仍活跃的订阅分配新的 `streamId` 并通知 A。A 在数据面确认新路由后，Hub 向 B 补发 `stream_demand`，B 从当前尺寸的快照重新同步。同一终端的订阅各自独立，关闭旧订阅只释放它对应的路由。

**收益量化**：
- 无人看终端时：B 端 QPS 从 **2.5 QPS/设备 → 0 QPS**。
- 有人看终端时：A 端从 **3.3 QPS 轮询 → 0 轮询**，延迟从平均 `350ms`（400ms+300ms 半周期叠加）降至 **< 50ms**。
- 批量合并节流（Coalescing）：B 端对高频 PTY 输出采用 `32ms`（约 30fps）窗口或 `16 KiB` 阈值合帧，防止 `npm install` 刷屏产生风暴帧。

### 3.3 统一二进制帧协议（Wire Frame Format）

数据面传输采用紧凑二进制头，彻底摆脱 JSON + Base64 膨胀：

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|  Magic (0x41 0x48 = "AH")     |  Version (1)  |  FrameType    |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     Flags     |  Reserved     |          HeaderExtLen         |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                      StreamId (16 bytes UUID)                 |
|                              ...                              |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                   Sequence (uint64, big-endian)               |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|      FragIndex (uint16)       |      FragCount (uint16)       |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                    PayloadLen (uint32)                        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|            Payload (N bytes, optional AEAD in M2)             |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

- **明文头（40 字节固定头）**：M1 保留加密扩展位，启用 M2 后，固定头同时作为 AEAD 的 AAD，覆盖流标识、帧类型、序列号和分片号。
- **`FrameType` 定义**：
  - `0x01 SNAPSHOT`：全量/截断屏幕快照，解压后头部携带 `{ cols: uint16, rows: uint16, alternateScreen: uint8, ansiBytes }`。
  - `0x02 OUTPUT`：自上一 `sequence` 起的增量 ANSI 字节流。
  - `0x03 RESIZE`：执行端终端尺寸变更 `{ cols: uint16, rows: uint16 }`（发起端收到后可直接同步调整只读 xterm 尺寸，彻底解除 `120×32` 静态限制）。
  - `0x04 INPUT`（预留）：远程接管键盘输入。
  - `0x05 ARTIFACT_CHUNK`（预留）：大截图、日志或免 GitHub 代码包分片。
  - `0x06 ACK_FLOW`：接收端流控确认 `{ ackedSeq: uint64, windowBytes: uint32 }`，防止慢速掌机被高输出撑爆内存。
  - `0x07 HANDOFF_CUTOVER`（预留）：第二层直连切换时的序号对齐握手帧。
- **`Flags` 位定义**：
  - `bit 0` (`0x01`)：`FLAG_ENCRYPTED`（M1 暂置 `0`，此时帧中省略 16 字节 AEAD AuthTag；M2 启用 E2EE 后置 `1` 并强制携带 16 字节 AEAD AuthTag；M1 解码器收到 `FLAG_ENCRYPTED=1` 时以 `STREAM_ENCRYPTION_UNSUPPORTED` 拒收）。
  - `bit 1` (`0x02`)：`FLAG_COMPRESSED`（明文 > `128` 字节且压缩后更小时置 `1`；解压强制限制最大输出 ≤ `512 KiB` 防压缩炸弹）。
  - `bit 2..3`：压缩算法标识（`00` = 无，`01` = `deflate-raw` [Node/Chromium 全平台零依赖内置]，`10` = `zstd` [按能力协商启用]）。
- **压缩与加密顺序**：严格执行 **先压缩（Compress）、后加密（Encrypt）**。由于终端输出不含跨域攻击者可主动注入的秘密前缀，不会引入浏览器 Cookie 类 CRIME 风险；同时避免压缩随机密文（密文不可压缩）。
- **分片上限**：单物理帧 `PayloadLen <= 32 KiB`，天然兼容 WebSocket、未来 WebRTC `RTCDataChannel` 与 QUIC 数据报，不会触发底层拆包卡顿。

---

## 4. 第三层详细设计：全链路端到端加密（E2EE）

### 4.1 威胁模型与加密算法选型

- **威胁模型**：假设 Hub 服务器为「诚实但好奇（Honest-but-Curious）」，甚至考虑 Hub 数据库泄露或代理层被劫持的场景。
- **安全目标**：
  1. **机密性**：Hub 无法解密任务提示词、上下文、看板消息正文与终端流。
  2. **防中间人（防 Hub 伪造公钥）**：设备公钥必须经过账号根密钥背书验签，Hub 无法悄悄替换或注入冒充设备。
  3. **完整性与防重放**：所有控制面密文与数据面帧均绑定上下文 AAD 与单调序号。
- **原生零依赖密码原语（Node.js 22/24 `node:crypto` 全内置）**：
  - 非对称签名：`Ed25519`
  - 密钥协商：`X25519`（ECDH）
  - 密钥派生：`HKDF-SHA256`
  - 对称认证加密：`ChaCha20-Poly1305`（ARM64 无 AES 硬件加速的弱端表现好，RK3588 与 x64 均有极佳吞吐；也可选 `AES-256-GCM`，RK3588 ARMv8-A 同样具备 AES Crypto 扩展指令）
  - 恢复码口令拉伸：`scrypt`（参数 `N=2^17, r=8, p=1`）

### 4.2 三层密钥体系（客户端独立加密恢复码，与 Hub 账号恢复码严格隔离）

> **关键安全红线（已核实）**：现有 Hub 注册接口 `/v2/auth/register` 返回的账号恢复码 `recovery_code`（`electron/collaboration/service.ts:219`）是由 **Hub 服务端生成并下发**的，且仅在客户端注册页临时展示一次。因此**严禁使用该账号恢复码加密 E2EE 保险箱**，否则 Hub 可直接派生密钥破除零知识假设。

```mermaid
flowchart TD
  ERC["客户端独立加密恢复码<br/>(仅本机随机生成，永不上传 Hub)"] -->|scrypt + HKDF| KEK["Account Key Wrapping Key"]
  AMK["Account Master Key (AMK, 32B 随机)<br/>含账号 Ed25519 根签名公钥/私钥"] -->|KEK 加密托管| Vault["Hub 加密保险箱<br/>account_key_vault（密文）"]
  AMK -->|签发设备证书| DevCertA["Device A 证书<br/>Sign_AMK(ownerId, devA, signPubA, dhPubA)"]
  AMK -->|签发设备证书| DevCertB["Device B 证书<br/>Sign_AMK(ownerId, devB, signPubB, dhPubB)"]
  DevCertA & DevCertB -->|X25519 ECDH + HKDF| PairKey["A↔B 对等密钥"]
  PairKey -->|封装| TaskKey["单任务密钥 taskKey (32B)"]
  TaskKey -->|HKDF streamId| StreamKey["单终端流会话密钥 streamKey (32B)"]
```

1. **账号根密钥（AMK, Account Master Key）与客户端独立加密恢复码**：
   - 保留现有 Hub「账号恢复码」仅用于登录密码找回（未来商业化接入邮箱 / 手机号 / GitHub OAuth 登录后可直接淘汰旧账号恢复码，用户仅需面对一套加密恢复机制）。
   - 启用 E2EE 时，客户端本地随机生成 32B `AMK`、账号签名密钥对 `accountSignKey (Ed25519)`，以及**仅客户端本地生成、永不发往 Hub 的「加密恢复码」**。
   - 用「加密恢复码」经 `scrypt` 派生的密钥加密 `(AMK, accountSignPriv)`，将密文保险箱 `accountKeyVault` 上传 Hub 托管，同时明文上报 `accountSignPub`。
   - **新设备加入与双职责**：新设备解锁 `AMK` 后同时完成两件事：① 给自己签发合法的 `deviceCert` 加入加密信任圈（防止被攻破的 Hub 伪造假设备向执行端派发任务）；② 解密同账号下的历史加密任务与看板消息。
   - **防遗忘与防锁死 UX 必选能力**：
     1. **已登录设备随时可重新查看 / 轮换加密恢复码**：本机安全存储已解锁 `AMK` 时，允许在设置页重新导出或生成新加密恢复码覆写保险箱（避免“仅弹一次、关掉即丢”）。
     2. **旧设备免输恢复码授权新设备（后续增强）**：通过旧设备生成短时二维码 / 6 位配对码直接加密传输 `AMK` 给新设备，覆盖绝大多数换机/加设备场景。
     3. **全设备丢失且遗忘恢复码时的一键「重置端到端加密」兜底**：允许新设备生成全新 `AMK` 与新加密恢复码覆写 Hub 保险箱；旧 Hub 密文历史标记为不可读，**但用户的代码仓库均在 Git/GitHub 中完好无损**，新任务立刻恢复正常加密协作，账号永不锁死。
2. **设备身份密钥对与证书（Device Keypair + Cert）**：
   - 每台设备注册时生成长期 `Ed25519` 签名对与 `X25519` 协商对，私钥存入 `electron/collaboration/device-credential.ts` 保护的 `safeStorage`（**注：RK3588 Debian 掌机需确保 `gnome-keyring`/`libsecret` 可用**）。
   - 用 `accountSignPriv` 对 `{ version: 1, ownerId, deviceId, signPub, dhPub, issuedAt }` 签名，生成 `deviceCert` 随 `device.register` / `device.update` 上报 Hub。
   - 任意设备 A 在给设备 B 加密前，必须先用本地信任的 `accountSignPub` 验签 B 的 `deviceCert`；验签失败直接阻断派发并报错，彻底杜绝 Hub 替换公钥攻击。
3. **任务密钥（`taskKey`）与数据面会话密钥（`streamKey`）**：
   - 发起任务 `dispatch.create` 时，A 生成随机 32B `taskKey`，再生成一次性临时 `X25519` 密钥对 `epk`，计算 `shared = X25519(esk, dhPubB)`，经 `HKDF-SHA256` 派生包装密钥加密 `taskKey`（若需多端可读如 A/C 同看历史，可同时用 `AMK` 再封装一份 `ownerWrappedKey`）。
   - 该任务下所有控制面敏感载荷（初始任务、补充指令、状态回报、报错信息）均使用 `taskKey` + 独立子密钥加密。
   - 打开终端数据流时，A 与 B 从 `taskKey` 与 `streamId` 确定性派生 `streamKey = HKDF-SHA256(taskKey, salt=streamId, info="aha-stream-v1")`，无需额外一轮密钥交换，首帧立即可加密发送。
   - 数据面每帧 Nonce 为 `12 bytes`：`[directionByte(1B, B->A=0x01, A->B=0x02) | fragIndex(3B) | sequence(8B)]`，严格保证同一 `streamKey` 下 Nonce 永不复用。

### 4.3 控制面密文信封格式与严格降级阻断策略

在 `electron/collaboration/v2.schema.json` 中为敏感字段引入可选密文容器 `encryptedPayload`（同时保留明文字段在过渡期兼容）：

```ts
export interface E2eeEnvelopeV1 {
  v: 1;
  alg: 'chacha20-poly1305';
  keyId: string;           // 如 taskId 或 wrappedKey 指纹
  nonce: string;           // base64url, 12 bytes
  ct: string;              // base64url, ciphertext + 16B tag
  wrappedKeys?: {
    target?: { epk: string; nonce: string; ct: string }; // 给目标执行端 B
    owner?: { nonce: string; ct: string };               // 给同账号其他已信任设备查看历史
  };
}
```

- **AAD 绑定**：控制面密文强制传入 AAD = `JSON.stringify([ownerId, entityKind, taskId, attemptId ?? null, fieldGroup])`，防止把任务 A 的密文挪用到任务 B。
- **能力协商与阻断明文降级（防 Downgrade Attack）**：
  - 复用 `electron/collaboration/connection.ts` 的 `X-Station-Features` 头和 `HubSnapshot.capabilities` 新增能力标识：
    - `stream-ws-v1`（支持第一层 WS 按需推送与压缩二进制帧）
    - `e2ee-v1`（支持第三层全链路端到端加密）
  - **已确认产品策略**：账号启用 E2EE 后，**已有进行中的旧明文任务仍可正常完成和查看**；但所有**新发起任务必须校验目标设备具备 `e2ee-v1` 且 `deviceCert` 验签通过**，能力缺失或验签失败时直接阻断派发并给出清晰的升级提示，不提供逐任务明文降级开关（符合“同包双端 + 极简无多余确认”原则，同时彻底防降级攻击）。

---

## 5. 第二层预留接口设计（机会直连 P2P，打洞方式悬留）

为确保未来引入 P2P / 局域网直连时**不重构业务层、不改动二进制帧格式、不改动 E2EE 密钥逻辑**，一期即在客户端固化以下三层抽象：

### 5.1 核心 TypeScript 抽象接口

```ts
export type TransportPathKind = 'hub-ws-relay' | 'lan-direct' | 'p2p-direct';

export interface PeerDataFrame {
  streamId: string;
  frameType: number;      // 0x01 SNAPSHOT | 0x02 OUTPUT | 0x03 RESIZE | ...
  flags: number;          // encrypted / compressed
  sequence: number;
  fragIndex: number;
  fragCount: number;
  payload: Uint8Array;    // 已压缩 + 已 E2EE 加密的二进制帧体（含 AEAD tag）
}

/** 上层（终端流、未来截图/代码同步）唯一依赖的数据面接口 */
export interface PeerDataChannel {
  readonly streamId: string;
  readonly activePath: TransportPathKind;
  send(frame: PeerDataFrame): Promise<void>;
  onFrame(listener: (frame: PeerDataFrame) => void): () => void;
  onPathChange(listener: (path: TransportPathKind) => void): () => void;
  close(): Promise<void>;
}

/** 第二层直连插件接口：具体打洞/传输技术（WebRTC / iroh / LAN TLS）完全隐藏在实现内部 */
export interface DirectTransportProvider {
  readonly id: string;                 // 例如 "webrtc-datachannel" | "iroh-quic" | "lan-tls"
  readonly pathKind: Exclude<TransportPathKind, 'hub-ws-relay'>;
  isSupported(): boolean;
  /** 尝试向对端建立直连通道，超时或穿透失败返回 null，不抛阻断异常 */
  connect(params: {
    streamId: string;
    peerDeviceId: string;
    role: 'initiator' | 'responder';
    sendSignal: (opaqueSignal: Uint8Array) => Promise<void>;
    onSignal: (handler: (opaqueSignal: Uint8Array) => void) => () => void;
    signal: AbortSignal;
  }): Promise<PeerDataChannel | null>;
}
```

### 5.2 Hub 通用信令预留（Transport-Agnostic Signaling）

在 Hub 控制面预留一条**与具体 P2P 技术无关的盲转发信令** `peer.signal`：

```ts
export interface PeerSignalCommand {
  protocol: 2;
  requestId: string;
  action: 'peer.signal';
  payload: {
    sessionId: string;
    toDeviceId: string;
    providerId: string;       // 透传插件标识，Hub 不解析内部协议
    encryptedSignal: E2eeEnvelopeV1; // 内部包含 SDP / ICE / LAN IP / NodeId 等，对 Hub 不可见
  };
}
```

- **设计价值**：无论未来第二层最终选 WebRTC DataChannel（SDP + ICE）、`iroh`（NodeId + Relay Hint）还是纯局域网直连（LAN IP + 临时端口），**Hub 协议完全不需要再改版本**；且由于 `encryptedSignal` 本身经过 A↔B 端到端加密，连用户的局域网 IP 拓扑也不会暴露给 Hub。

### 5.3 `SmartPeerChannel` 调度与无损热切换协议（Cutover）

```mermaid
stateDiagram-v2
  [*] --> RELAY_ONLY: 打开流（立刻走 HubWsRelayChannel 秒出首帧）
  RELAY_ONLY --> PROBING_DIRECT: 若已注册 DirectTransportProvider，后台异步探测
  PROBING_DIRECT --> RELAY_ONLY: 探测超时/打洞失败（周期退避重试）
  PROBING_DIRECT --> CUTOVER_SYNC: 直连通道建立成功
  CUTOVER_SYNC --> DIRECT_ACTIVE: 双方交换 HANDOFF_CUTOVER(lastSeq)，通知 Hub 停转
  DIRECT_ACTIVE --> FALLBACK_RELAY: 直连断开/切网（按 lastSeq 立即切回 Hub 中继补帧）
  FALLBACK_RELAY --> PROBING_DIRECT: 网络稳定后退避重探直连
  RELAY_ONLY --> [*]: close()
  DIRECT_ACTIVE --> [*]: close()
```

**无损热切保证（不丢字、不乱序）**：
1. 接收端维护单一已消费游标 `lastAppliedSeq`，对任意路径（中继或直连）收到的帧均按 `sequence` 去重排序。
2. 切向直连时，发送端在直连通道发送 `HANDOFF_CUTOVER(switchAfterSeq = N)`，中继通道发完 `<= N` 后停止，直连通道从 `N + 1` 起发。
3. 直连意外中断（例如 RK3588 掌机从 Wi-Fi 切换到手机热点）时，接收端立刻通过控制面/中继通道发送 `ACK_FLOW(ackedSeq = lastAppliedSeq)`，发送端立即从本地环形缓存（`RemoteTerminalOutput`）自 `lastAppliedSeq + 1` 经 Hub 中继无缝续传；若超出缓存窗口则下发一帧新 `SNAPSHOT`。

### 5.4 首选推荐承接方案：Electron 原生 WebRTC `RTCDataChannel`（M3-WebRTC）

鉴于主控端（含 RK3588 Debian 掌机）与执行端（PC）均为 Electron 45，且 M1 已搭建 `HubWsRelayChannel`、`SmartPeerChannel` 与 `peer.signal`，第二层首选实现 **`WebRtcTransportProvider`**（零额外依赖、BSD 免费商用、三端免原生编译），具体承接要点如下：

1. **Hub 侧极简补齐（STUN 端口）**：
   - 在现有 Hub 服务器上顺手开启 **UDP `3478` 纯 STUN 服务**（如 `coturn --no-relay` 或轻量 RFC 5389 Binding 应答，绝不依赖国内易丢包的 Google 公共 STUN）。
   - Hub 在快照或能力配置中下发 `iceServers: [{ urls: "stun:<hub-host>:3478" }]`。
2. **Electron 隐藏 WebRTC 桥接窗口 + 零拷贝二进制通道**：
   - 主进程按需拉起独立隐藏窗口 `BrowserWindow({ show: false })`，仅运行极简 WebRTC 桥接脚本（不加载 React/xterm，且主 UI 刷新/关闭不会断开 B 端后台 P2P 连接）。
   - 主进程与该窗口之间使用 Electron 原生 **`MessageChannelMain`**（`MessagePortMain` ↔ `MessagePort`）按 `streamId` 建立直连管道，以 `ArrayBuffer` Transferable 零拷贝传递 `Uint8Array` 二进制帧，禁止走 `ipcRenderer.invoke` JSON 序列化。
3. **`WebRtcTransportProvider` 建连、控流与无感回落**：
   - **Trickle ICE 打洞**：A（`initiator`）创建 `RTCPeerConnection({ iceServers })` 与可靠有序通道 `createDataChannel('aha-stream', { ordered: true })`（`binaryType = 'arraybuffer'`），通过 `peer.signal` 交换 SDP `offer`/`answer` 与增量 ICE Candidate（同局域网优先命中 `host` 候选，通常 < 50ms 打通；跨公网命中 `srflx` 候选）。
   - **热切换复用 M1 机制**：探测超时设为 `6–8s`；一旦 `dc.readyState === 'open'`，`SmartPeerChannel` 执行 `HANDOFF_CUTOVER(lastSeq)` 将后续 40B 二进制帧无缝切至 DataChannel 并通知 Hub 停转。
   - **双重背压与分片安全**：复用 M1 单片 `<= 32 KiB`（或 `16 KiB` 兼容最广 SCTP 上限），发送侧配合 `dc.bufferedAmount`（`bufferedAmountLowThreshold = 64 KiB`）与 M1 `ACK_FLOW` 窗口控流。
   - **切网/断连秒回落**：监听 `iceConnectionState`（`disconnected`/`failed`/`closed`）与 `dc.onclose`，立刻回落至 `HubWsRelayChannel` 按 `lastAppliedSeq + 1` 补帧（保障 RK3588 掌机切换 Wi-Fi/5G 不断流），后台按 `5s → 15s → 30s` 退避重探。
4. **可观测性与验收场景**：
   - 通过 `pc.getStats()` 读取当前命中的 `candidate-pair` 类型并在只读终端标题栏显示路径徽标：`host ↔ host`（局域网直连）、`srflx/prflx`（P2P 公网直连）、未命中（Hub 中继）。
   - 验收四场景：① 同 Wi-Fi 掌机连 PC（命中 LAN 直连，延迟 < 5ms）；② 5G 热点掌机连 PC（命中公网打洞）；③ 观看中切网（回落 Hub 不断字并自动重探恢复直连）；④ 防火墙禁 UDP（静默回落 Hub 中继无报错）。

### 5.5 第二层悬留与备选触发条件（Decision Log）

以下选项在 M1 阶段保持悬留，M1 稳定后按上述 5.4 优先评估 WebRTC，并在出现特定条件时再评估备选：

1. **备选直连插件触发条件**：
   - **`iroh`（Rust QUIC sidecar，MIT/Apache-2.0 双协议免费商用）**：仅当未来需要支持**无界面 Linux 云服务器纯 CLI 执行端**（不装 Electron）或**百兆级免 GitHub 代码直传**时新增 `IrohTransportProvider` 插件，上层业务与 E2EE 零改动。
   - **轻量 LAN / Tailscale IP 直连**：可作为极简补充插件，顺带覆盖已安装 Tailscale 的极客用户。
2. **商业化中继策略**：面向大规模用户时，可对免费用户的 Hub 兜底中继设置合理速率/时长配额，对付费用户提供高速中继节点。

---

## 6. 建议实施路线与涉及模块

### 阶段 M1：第一层落地（数据面抽象 + Hub WS 按需推送压缩）
- **客户端改动**：
  - 新增 `electron/collaboration/peer-data-channel.ts`（`PeerDataChannel`、`DirectTransportProvider`、二进制帧编解码与压缩）及 `smart-peer-channel.ts`（序列号去重、切换握手、回落）。
  - 新增 `electron/collaboration/hub-ws-relay-channel.ts`（`/ws/stream` 按需建连、30s 空闲断开、背压流控）。
  - 改造 `electron/collaboration/dispatch-stream.ts` 与 `remote-terminal-view.ts`：移除 `400ms watch` / `300ms read` 轮询，改为响应控制面 `stream_demand` 按需推送；在 `SNAPSHOT` 与 `RESIZE` 帧携带实时 `cols×rows`。
  - 改造 `src/components/RemoteTerminalDialog.tsx`：支持响应实时 `RESIZE` 帧，消除固定 `120×32` 的长期限制。
- **Hub 侧改动**：
  - 控制面新增 `stream.subscribe` / `stream.unsubscribe` 及 `stream_demand` 通知；新增 `/ws/stream` 二进制盲转发通道（不落盘、按 `streamId` 内存路由）与按订阅绑定的 `peer.signal` 密文容器转发。M1 没有信令加密器，默认仅启用 Hub 中继。App 使用 `stream-ws-v1` 协商，旧 Hub 的终端视图提示升级。
- **验收指标**：无人观看终端时 Hub 终端相关 QPS = `0`；观看终端延迟 `< 80ms`；同等 ANSI 输出流量较原方案下降 `>= 75%`。

### 阶段 M2（暂缓至对外推广/商业化深化期）：第三层落地（全链路 E2EE）
- **Hub 交付隔离策略**：所有 M1/M2 的 Hub 路由、存储和契约改动须从 Hub `a0991a3` 另建隔离分支和工作树，App 测试通过 `AHASTUDIO_HUB_WORKTREE` 指向它，严禁直接改动原 `hub-dispatch` 工作树。
- **客户端改动**：
  - 新增 `electron/collaboration/e2ee.ts`（AMK 保险箱、客户端独立加密恢复码、设备 `Ed25519`/`X25519` 密钥与证书、控制面信封与数据面帧 AEAD 加解密）。
  - 扩展 `electron/collaboration/device-credential.ts` 与 `state.ts` 持久化设备私钥与 `accountSignPub`。
  - 改造 `electron/orchestration/remote-dispatch.ts` 与 `remote-worker.ts` 对敏感字段封装/解封 `E2eeEnvelopeV1`，启用后阻断向未认证/未升级设备发起明文新任务。
  - 扩展设置页支持「已登录设备查看/轮换加密恢复码」与「全丢失时一键重置端到端加密」，以及后续「旧设备配对码授权新设备」。
  - 扩展 `v2.schema.json` 与 `X-Station-Features` 能力协商。
- **Hub 侧改动**：
  - 新增 `account_key_vault` 密文托管接口与设备证书存储字段；允许敏感明文字段在 `e2ee-v1` 模式下置占位或省略。
- **验收指标**：抓包或查看 Hub 数据库，任务提示词、上下文、看板消息正文与终端流全部为不可读密文；篡改 Hub 返回的对端公钥时客户端强制验签拦截；全丢重置后新任务可立即恢复加密协作且 Git 仓库代码不受影响。

### 阶段 M3（与 M2 解耦，M1 完成后可按需先做）：第二层落地（首选 WebRTC）
- **说明**：M3 与 M2 互相解耦——若优先想省公网中继流量、压低延迟，可在 M1 验收后**先做 M3-WebRTC**，等对外推广期再叠加 M2（届时 `peer.signal` 与 40B 帧体自动套上 E2EE，零返工）。
- **核心改动**：按 5.4 节在 Hub 开启 UDP 3478 STUN 端口 + 下发 `iceServers`；客户端新增隐藏 WebRTC 桥接窗口（`MessageChannelMain` 零拷贝）与 `WebRtcTransportProvider`，接入 `SmartPeerChannel` 并完成同网 LAN、跨公网 5G 打洞、切网回落与禁 UDP 四场景实测。

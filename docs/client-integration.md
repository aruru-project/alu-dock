# Client 接入 Protocol V2

本文说明客户端怎样接入 Alu Dock。官方 Desktop/Android Client、TUI、Web backend 和其他自定义 Client 统一使用 Protocol V2 的 instance、conversation、event 和 operation 语义。官方 Client 的实现位于 [`clients/official/`](../clients/official/)。

浏览器不能直接连接 Dock。Web 应用需要由本机后端代为连接：

```text
Browser ── HTTP / WebSocket ── Web backend ─┐
TUI / desktop / other local client ─────────┼── Protocol V2 · private local IPC
                                             ▼
                                      Dock Host Service
                                             │
                                         Agent Worker
```

客户端负责自己的界面、前端鉴权、选择/预哈希文件、本地显示状态和用户反馈。Dock Host 负责 Protocol V2 attachment upload 与永久 bytes；此外还负责 instance、Agent session、operation、Queue、Extension UI 操作权和 Worker lifecycle。客户端不读取 Agent 私有 session 文件，也不接触 Worker IPC 或 runtime object。

## 连接方式

Protocol V2 使用 UTF-8 JSONL；transport 是私有本地 IPC（POSIX Unix socket / Windows Named Pipe），或已配对的 mutual-TLS 端口（见下文「本地 IPC 与远程 TLS 端口」）。每个连接的流程是：

1. 发送 hello，协商版本和 capabilities；
2. hello 成功后发送一个业务 request；
3. 普通 request 收到一个 response 后结束；`session.tree.v2` 成功时先透明重组有界 `response_transfer` records，再得到这一个逻辑 response；
4. `attachment.upload` 在一个 header request 后发送专用多记录 body，再收到一个 terminal response；
5. `deliverable.download` 使用自己的 ready/chunk/complete-or-error 下载 records，不复用 `response_transfer`。
6. `workspace.file.read` 使用独立的 ready/chunk/complete-or-error records，表示打开并顺序读取，而不是下载管理 API。
7. `instance.follow` 和 `interaction.control` 在初始 response 后继续接收 event。
8. [`service.open`](#连接扩展服务) 在成功 response 后把这条独立连接交给扩展服务，后面不再是 Dock 记录。

读取、实时跟随、attachment upload 和 Extension UI 操作使用独立连接。不要在一条连接上发送多个业务 request，也不要把这些用途重新合成一条长连接。Upload body 是 `attachment.upload` 的专用 framing，不是可复用的通用 streaming RPC。

示例 hello：

```json
{"kind":"hello","requestId":"hello-id","versions":[2],"client":{"name":"my-client","version":"1.0.0","clientId":"process-id"},"requiredCapabilities":["core.v2","host.info"]}
```

示例 request：

```json
{"kind":"request","version":2,"requestId":"request-id","type":"host.info","params":{}}
```

客户端必须校验 response 的 request ID、Protocol version、Host epoch 和自己使用的已知字段。Client→Host 的 hello/request 是 closed shape；Host→Client 的 response/event 可以增加未知可选字段，客户端应忽略它们，而不是让连接失败。已有枚举字段出现新值、`settings.get` 列出新的 setting key 也属于可增加的内容：客户端把不认识的枚举值当作“未知”继续显示其余内容，跳过不认识的 setting 项，而不是让整个 response 失败；官方客户端的 Rust core 把这类值映射为 `unrecognized`；Thinking 档位、命令来源这类客户端只显示、并原样送回 Host 的值保留原名。字段删除、既有字段类型或语义改变、以及未知 event type 仍是不兼容变化。单条 JSONL 有 frame 上限；大型 conversation 通过分页和 chunk 传输，不能把 frame 上限误当成内容上限。

`session.tree.v2` 请求固定为 `{instanceId}`，一次逻辑调用返回当前 Pi Session Tree 的完整 compact `{nodes, leafId?}`。compact node 只有 ID/parent/depth、kind/role/displayClass/state、可选 label/timestamp、summary 和 hasChildren；绝不包含 raw Session JSONL、完整 message 或 tool content。客户端不发送 revision、cursor 或 limit，也不拼接 Tree pages。

成功的 Tree response 在 wire 上始终由一组 `response_transfer` JSONL records 承载，即使内容只需一块。record 包含 `version:2 + requestId + hostEpoch + zero-based index + stable count + canonical-base64 data`；data 是正常成功 `ControlResponse` UTF-8 bytes 的 opaque slice。transport 必须验证 identity、连续顺序、count、canonical base64、decoded chunk bound 和 aggregate bound，全部收齐后再解析原 `ControlResponse`；每个合法 frame 刷新读取 idle deadline，断线、超时或缺块都不能返回 partial Tree。错误仍是普通 `response`，其他 request 也不能使用该 framing。Tree 打开后若目标已随 Session 变化而消失，操作返回 `invalid_tree_target`，客户端应重新打开 Tree 让用户选择，而不是沿用旧节点。本地 IPC 与 mTLS 使用同一 Tree success framing，由 transport 层透明重组后交给业务/UI 层。

压缩面板可按 `session.compaction-prompts.v1` 调用 `session.compaction.prompts {instanceId}`，读取 `{system, summarize, update, turnPrefix}` 完整默认模板。该查询没有 snapshot、分页、operation 或文件引用；按需只读显示/复制，不提供替换完整提示的编辑器。补充说明与默认文本分开，须说明动态对话/旧摘要和扩展接管不在这四项里。压缩期间 Model/Thinking 查询与设置继续可用，设置只影响后续调用，不取消或重跑已开始的调用。

New/Switch/Navigate/Fork/Clone/Reload 的成功回执可以携带本次操作的新 runtimeGeneration；Follow 先展示它并不使本次回执失效。客户端同时核对捕获的 Host/Work/选择归属，不接受其他操作产生的较新结果。Clone 使用用户选择的有效节点，不限于当前 leaf，且只在原 Work 内换成新 Session。失败/unknown 也须归到原目标；结果未知时不可自动重放。

Wire shape、capability 名称和 bounds 的定义位于：

- `src/control/protocol.ts`
- `src/control/dock-client.ts`

### 本地 IPC 与远程 TLS 端口

本机 IPC 和网络 TLS 端口承载同一套 Protocol V2 API：

```text
local client ── Unix socket / Named Pipe ─┐
                                          ├─ hello / request / response / event · Protocol V2
paired client ── mutual TLS port ─────────┘
```

根目录 TypeScript `DockClient` 与官方 Client 的 Rust core 都实现本机 Unix socket 或 Windows Named Pipe；官方 Android 和其他远程 Client 使用 TLS transport。无论 transport 和实现语言如何，证书 admission 之后都必须复用本文其余部分定义的同一套 hello、capabilities、request、response、read/follow 和 operation 语义。不得把 Devices、Settings 或证书管理增加为 Protocol V2 request。

需要发现并连接本机 Main 的客户端，可以尝试以下默认本地 IPC endpoint：

- Windows：`\\.\pipe\alu-dock`；
- POSIX：`${XDG_RUNTIME_DIR}/alu-dock/dock.sock`；未设置 `XDG_RUNTIME_DIR` 时使用 `${HOME}/.alu-dock/run/dock.sock`。

连接建立后直接发送普通 Protocol V2 hello；本地 IPC 不执行设备配对，也不使用 TLS 或客户端证书。显式使用自定义 socket path 启动的开发 Host 不属于默认发现范围。SubHost 不提供客户端本地 IPC endpoint。客户端是否自动尝试本机连接、何时展示入口以及是否优先使用本机连接，属于客户端自己的产品行为，不是 Protocol V2 要求。

远程客户端必须长期保存自己生成的 RSA 2048-bit 或更强证书与私钥，并在每次 TLS handshake 中发送该证书。配对后还必须保存 Host 的完整 leaf certificate DER，之后在发送任何应用数据前做精确匹配。地址、域名和端口只负责找到 Host，不参与信任；切换 LAN 地址、外网域名或 NAT 映射端口不触发重新配对。

### 首次配对

配对入口默认不存在。用户必须先在 Host 本机运行 `aludock`，进入 Devices 并显式确认五分钟连接窗口。窗口外，无证书或未知证书连接都会快速关闭；远程客户端不能开启、延长或查询这个本机管理状态。

客户端配对流程如下：

1. 本次尝试在内存中生成客户端证书、私钥、随机四位 PIN 和 16-byte `clientNonce`，只在完整验证成功后持久化连接资料；PIN 只显示给用户，绝不能发送给 Host，也不能发送其 hash/verifier。
2. 使用客户端证书建立 TLS。此时 Host 证书只是 provisional candidate；保存本次看到的完整 DER，并在本次 pairing transaction 的所有后续重连中精确匹配。
3. 发送一条 `pairing.begin.v1`，包含安全设备名和 `clientNonce`。收到 `pairing.pending.v1` 后关闭连接并按 `retryAfterMs` 使用新的短 TLS 连接发送 `pairing.poll.v1`。
4. 用户在本机 Hub 选中该设备并输入客户端屏幕上的 PIN。随后 poll 返回 `pairing.srp-challenge.v1`。
5. 使用 `fast-srp-hap`/HomeKit 参数（3072-bit group、SHA-512、identity `Pair-Setup`）完成 `pairing.srp-proof.v1` 与 `pairing.srp-confirmed.v1`。错误 PIN 必须终止本次 transaction，不能自动尝试下一个 PIN。
6. 用确认出的 64-byte SRP key 完成 `pairing.client-identity.v1` / `pairing.server-identity.v1`。两条 identity record 使用 domain-separated HKDF-SHA-512、ChaCha20-Poly1305 和 RSA-PSS/SHA-256，签名内容绑定 pairing ID、clientNonce、双方完整证书与角色。字段、canonical framing、labels 和 nonce 的代码真相在 `src/control/remote-pairing.ts`；其他语言实现必须逐字匹配，并以 Dock 的 pairing contract tests 做互操作验证。
7. 验证 server identity 后重新建立一条同时发送客户端证书、精确 pin Host 证书的 TLS 连接，并发送正常 Protocol V2 hello。只有最终安全确认成功，官方客户端才保存客户端身份及 exact Host certificate，并报告配对完成。

`pairing.begin`、poll、SRP proof 和 identity exchange 都各自使用一条 request/response TLS 连接；Host 返回 response 后立即关闭。客户端不得期待 long poll、keep-alive、follow 或等待用户输入的连接。重复发送完全相同的 SRP proof 可获得同一 confirmation，用于恢复丢失的 response；其他跳步、重放或字段变化都会使 transaction 失败。官方客户端把配对当作一次用户在场的短授权：失败、取消或退出即结束，不保存待恢复配对，不通过 provisional Host pin 猜测或确认上次授权。Host 成功提交但最终 response 丢失时，用户须显式重新开始，使用新的客户端身份和 PIN；Host 可能留下闲置设备授权，可从现有 Devices 页面移除。取消不代表撤销电脑端已经授予的权限，客户端也不新增自动撤销或补偿协议。

当前读取、跟随和操作连接分别使用：

- `instance.read` / `instance.read.v1`
- `instance.follow` / `events.follow.v2`
- `interaction.control` / `extension_ui.control.v1`

`events.follow.v2` 依赖 `instance.read.v1`。回答 Extension UI 还需要 Host 提供 `extension_ui.v1`；推荐方式另需 `extension_ui.shared-interactions.v1`（见下文 Extension UI），旧方式另需 `extension_ui.control.v1`。

hello 的 `requiredCapabilities` 用于在连接时确认所需能力：Host 缺少任何一项就拒绝连接并列出缺失项，客户端可立即提示 Host 版本要求。Host 对所有客户端返回同一份完整 canonical response，字段内容由实际事实决定。图片、附件、`presentation`、`displayName`、`gitBranch`、`toolsExpanded`、`activeInteraction` 等可选字段是否出现只取决于事实本身（例如没有 git repo 就没有 `gitBranch`），与客户端声明无关；不渲染某个字段的客户端直接忽略它。`attachments.v1` 只用于发起 attachment upload 或提交 attachment IDs。本地 IPC 与 mTLS 上的 wire 完全相同。

## 连接扩展服务

比如手机应用既要搜索助手的记忆，也要把麦克风音频发给独立的语音服务。两者都连同一个 Main：记忆查询照常用 Dock 请求；音频另开一条连接，按[配置的服务名](local-install.md#注册扩展服务)接入。**复用的是 Host 地址和配对身份，不是同一条 TCP 连接。** 不需要创建 Work。

### 先在本机跑通 WebSocket

在本仓库根目录，使用 Node.js ≥ 24.22.1，首次运行先执行 `npm ci`：

```bash
npm run build
node docs/examples/named-service.mjs
```

[完整示例](examples/named-service.mjs)启动一个临时 Main 和一个本机 WebSocket 回声服务，使用临时的 `services.json`，不改动已有 Dock。看到 `voice-demo` 和 `原样收到 1280 字节音频`，就跑通了服务发现、连接、WebSocket 握手和一帧静音的往返。无需麦克风或模型。

接入自己的服务时，只需让它在登记的端口上按自己的协议受理连接。例如 `127.0.0.1:29210` 上已有 `/ws`，就把 `voice-demo` 指向 `29210`。服务端只处理自己的 WebSocket 握手，无需引入 Dock 库。下面是本机客户端连已有 Main 的关键几行，使用本仓库编译出的 `DockClient` 和 `ws` 8.x：

```js
import { DockClient, defaultSocketPath } from "./dist/src/index.js";
import { WebSocket } from "ws";

const dock = new DockClient({ socketPath: defaultSocketPath() });
const tunnel = await dock.openService("voice-demo");
const ws = new WebSocket("ws://localhost/ws", { createConnection: () => tunnel });
```

`createConnection` 把已打开的字节流交给 WebSocket 库，URL 用于构造握手，并不会再拨一次 `localhost`。等 `open` 后按应用协议收发，结束时调用 `ws.close()`。需要展示名称时可另调 `await dock.services()`；已知名称可直接打开，列表不代表在线状态。

跨平台应用请用 WebSocket 帧、长度字段或应用自己的结束消息划分数据。比如上传录音后还要等转写结果，就发一条“录音结束”消息，保留连接等回复。Windows 本机命名管道不支持像 TCP 那样只关闭发送方向。

### 手机或其他语言的客户端

上面的 TypeScript `DockClient` 走本机 IPC。远程应用使用自己的[已配对 TLS 连接](#首次配对)：每次连接都出示客户端证书，在发送数据前核对已保存的 Host 证书完整 DER。不要直接把 Host 端口当成 WebSocket 地址。

1. 在独立连接上发送下面的 hello。每条 JSON 后跟一个 LF（`0x0a`）。检查 `hello_ack` 的 `requestId`、版本和所需能力，记下 `host.hostEpoch`。要打开通道，必须在这次 hello 中要求 `services.v1`，且不要协商 `transport.multiplex.v1`。

```json
{"kind":"hello","requestId":"h1","versions":[2],"client":{"name":"voice-app","version":"1","clientId":"phone"},"requiredCapabilities":["core.v2","services.v1"]}
```

2. 收到 `hello_ack` 后只选一个请求。`service.list` 只查名称，返回的 `result` 如 `{"services":["voice-demo"]}`。查完再打开时，换一条连接重新 hello。已知名称就直接发第二个请求 `service.open`：

```json
{"kind":"request","version":2,"requestId":"list1","type":"service.list","params":{}}
```

```json
{"kind":"request","version":2,"requestId":"open1","type":"service.open","params":{"name":"voice-demo"}}
```

3. `service.open` 只有在 Main 连上本机端口后才会成功。校验 `kind`、`version`、`requestId`、`hostEpoch`、`ok` 和返回的服务名。下面的 `example-epoch` 代表这条连接 hello 中的实际值：

```json
{"kind":"response","version":2,"requestId":"open1","hostEpoch":"example-epoch","ok":true,"result":{"name":"voice-demo"}}
```

4. **成功响应末尾的 LF 是分界线。** 之后在原 TLS 流上直接收发应用字节。一次读取可能只收到半行，也可能同时收到响应和服务首包；只把截至 LF 的部分按 UTF-8 解码，余下字节原样交给应用。WebSocket 客户端在该流上发起 `/ws` 升级，使用能接管现有双向流的库；不再加 Dock 外层、换行或 Base64。

| 遇到的情况 | 客户端怎么处理 |
| --- | --- |
| hello 报 `capability_missing`，缺少 `services.v1` | 提示此 Main 尚不支持扩展服务。其他 Dock 请求照常使用，不把它列为全局必需能力。 |
| `invalid_request` | 检查名称、hello 能力和独立连接。`service.open` 的参数只允许 `name`，不能传主机或端口。 |
| `service_not_found` | 检查大小写和 Main 启动时读到的配置。 |
| `service_unavailable` | 名称存在但本机端口连不上。服务恢复后可重新打开。 |
| 成功后断开 | 不会再收到 Dock 错误帧。按应用协议处理未完成的数据，重新连接时从 hello 开始。移除设备授权也会断开它已打开的远程通道。 |

## 需要分清的身份

客户端会同时看到几种不同的身份：

- `hostEpoch`：当前 Host 进程；
- `instanceId`：一个 Dock 工作实例；
- optional instance key：业务入口到 instance 的稳定映射；
- Agent session identity：当前 Worker 内的原生 session；
- `runtimeGeneration`：instance 内当前 runtime/session generation；
- `operationId`：一次 mutation 意图，也是后续异步事件回到发起界面区域的关联锚点；
- event cursor：read/follow 和重连的位置。

不要用 instance name、cwd、Agent session ID 或文件路径代替 `instanceId`。Snapshot 的可选 `name` 表示当前 Agent session name；始终存在的 `displayName` 是 Dock 已经清洗和兜底的人类展示标签。实例列表直接渲染 `displayName`，点击、连接和 mutation 仍传 `instanceId`，客户端不要再自行实现 `name/key/id` fallback。

## 建立并跟随一个 Work

常见流程如下：

1. 调用 `host.info`，确认 Host 和 capabilities；
2. 通过全局 instance key 查询或确保固定业务 Work，也可以使用 instance catalog；`get_by_key` 不接受 `hostId`，ensure 的可选 `hostId` 只在全局 miss 时选择首次创建位置，省略时使用 Main 本机；
3. 第一次打开时调用 `instance.read`，并使用 `replay: "conversation_bootstrap"`；
4. 用 read response 中的 snapshot、history、Queue 和 `page.events` 建立本地画面；
5. 使用 read response 的 `page.latest` 作为 `since`，调用 `instance.follow`；
6. 先处理 follow 初始 response 里的 `page.events`，再顺序消费同一连接上的 live event；
7. 每接受一个事件，都保存它对应的 cursor；
8. 准备处理 Extension UI 的客户端在 read/follow 上加 `interactions: "shared"`，在同一条跟随里收到问题（见下文 Extension UI）。

首次读取示例：

```json
{"kind":"request","version":2,"requestId":"read-id","type":"instance.read","params":{"instanceId":"instance-id","replay":"conversation_bootstrap"}}
```

Read result 包含 `instance`、`page`、`recentHistory`、`historyRevision`、`historyTruncated` 和 `pendingMessages`。它是普通 response，不会在这条连接上继续推送事件。

`recentHistory` 是当前 branch 的 canonical persisted records。Conversation bootstrap 的 `page.events` 只包含尚未被 persistence checkpoint 覆盖的 active message/tool frames，以及当前仍有效的 interaction；它不是一份“最近 event log”。客户端应先投影 persisted records，再按 sequence 应用 active frames。

实时跟随请求中的 `since` 必须是完整 cursor：

```json
{"kind":"request","version":2,"requestId":"follow-id","type":"instance.follow","params":{"instanceId":"instance-id","since":{"hostEpoch":"host-epoch","instanceId":"instance-id","runtimeGeneration":3,"sequence":42}}}
```

Follow result 只包含 `page`。Read 和 follow 之间发生的事件会出现在 follow 的初始 event page 中；处理完这页以后，再消费后续 live event。同一 Host/Work/runtimeGeneration 内的 sequence 要递增，但不要求相邻：controller-only 事件从公共 Follow 过滤后保留原 journal 序号，合法跳号不是丢失会话。

## 按标签接入助手

Main 自己维护默认助手。第三方客户端要用独立上下文、模型、人设或工具时，在 Main 上准备一个[专用目录](local-install.md#带标签的助手)，用全局 instance key 注册。插件处理自己的业务；聊天仍走同一套 Work 请求。此入口使用已受信任的客户端连接，标签只是地址，不是登录凭证或权限隔离。

### 创建或找回

注册时在 hello 中要求 `instance.keys.v1` 和 `assistant.workspaces.v1`。下面是完整的业务请求示例；工作目录必须已经存在，实际使用时替换路径和请求、操作编号。

```json
{"kind":"request","version":2,"requestId":"register-1","type":"instance.ensure","params":{"operationId":"open-story-1","key":"故事","cwd":"/srv/alu/story","assistant":true}}
```

按插件这次要做的事选接口：

| 目的 | Protocol V2 | DockClient |
| --- | --- | --- |
| 打开助手，没有就创建 | 上面的 `instance.ensure` | `client.ensureAssistant("故事", cwd)` 返回 `{created,instance}` |
| 断线后只找回原 Work | `instance.get_by_key {"key":"故事"}` 返回 `{instance?}` | `client.getByKey("故事")` 返回实例或 `undefined` |

同一标签还在使用时，带原目录再次注册会得到同一个 Work，`created: false`。**只想重连时，用 `get_by_key` 查询。** 主人停止后，再发起 `instance.ensure` 会创建新 Work。若查到的 `instance.id` 和断线前不同，说明标签已被复用，不要把旧会话的待发消息发给新 Work。

- 注册只接受示例里的四个参数，不传 `hostId`、`workerConfig` 或目录默认。标签区分大小写，长度 1–128 个 UTF-16 单位，不含首尾空白、控制字符或未配对的代理项。`default` 留给 Main 的默认助手。标签已被普通 Work 使用、同一标签换目录、不同标签共用助手目录都会被拒绝，不会替换已有 Work。
- 展示用 `instance.displayName`，聊天、换模型等操作使用 `instance.id`。识别助手看 `executor.kind === "dock-assistant"`，区分场景看 `assistantKey`。从 `instance.list` 里找 `assistantKey: "default"` 的助手；旧 Host 上没有这个字段的助手运行实例是默认助手。不要从普通 `key`、显示名或会话文件推断身份。
- 找到 Work 不等于它正在运行。故障时，若列表显示 `reopenable: true`，用 `instance.reopen`（`client.reopen(instance.id)`）继续原 Work。断开客户端不停止 Work。主动 Stop 或移除带标签的助手后，原绑定解除，再注册得到新 ID；默认助手的 Stop 则是原地重启。普通 Work 创建方式不变，`instance.create` 和 `dock_create` 不负责注册助手。

### 从头聊天与共享记忆

- 在支持 `assistant.workspaces.v1` 的 Main 上，用 `session.commands.v1` 的 `session.new {operationId,instanceId}`（`client.newSession(instance.id)`）为当前助手开空白会话。按普通会话替换处理回执和重新跟随。New 不带入旧原话或交接摘要，保留手选模型、长期记忆、未到期提醒和未完成委托。历史仍能通过 `assistant.search` 检索，搜索命中的 `session.assistantKey` 和记忆出处的 `assistantKey` 标明当时的场景。故障助手的当前恢复文件仍由它使用；New 换下或移除后，主人可用普通 Work 恢复旧文件，只获得普通上下文。
- 助手设置仍用 `assistant.v1`。支持 `assistant.workspaces.v1` 时，`assistant.settings.get` 的 `memorySources` 列出主人勾选的来源。默认助手用固定值 `"default"`，其他助手用 **Work ID**，不是标签。主人在设置里切换一项时，发送 `assistant.settings.set {operationId,memorySource:{id,enabled}}`。处理保存中的状态和迟到回执也用该 ID，不能把旧选择转给同名新 Work。注册本身不代替主人勾选。
- 文档读写、预览和滚动整理设置面向默认助手。带标签助手使用自己目录里的文件。哪些原话可以提炼、哪些记忆保留，见[记忆和备份](local-install.md#记忆和备份)。

## 断线与重建

如果客户端仍保有完整的本地 conversation，就用最后接受的 cursor 和 `replay: "event_log"` 再做一次 `instance.read`，然后从新的 `page.latest` 继续 follow。这条连续重连路径只补事件，不能重新应用 history。

出现以下任一情况时，本地画面已经不能安全续接：

- `truncated` 表示 event ring 不再覆盖所需范围；
- `epochChanged` 表示 Host 已改变；
- `generationChanged` 表示 runtime/session generation 已改变；
- 客户端进程、页面或本地状态已经丢失原 conversation。

此时清空旧 conversation，使用同一次读取的 snapshot 和 conversation bootstrap 重建，保持历史与实时内容的边界一致。

一次 history scan 必须始终使用同一个 `historyRevision`。`instance.read` seed 和后续 `session.history` page 的 revision 不一致时，放弃整次 scan 并重新 bootstrap。History page 不会拆开 persisted Assistant tool call 与已经存在的对应 tool results；`limit` 是目标 record 数，完整工具语义单元可以使实际条目数超过 limit。客户端继续使用既有 `toolCallId` 关联，不需要额外的 persisted owner identity。

Event overlap 只按完整事件身份（`runtimeGeneration + sequence`）处理。不得按 role、text、thinking、tool arguments/result、custom details 或它们的 hash 合并；完全相同的内容也可能是两次真实发生的事实。

客户端不发送 conversation ACK。页面刷新、进程重启或本地状态丢失时，直接重新 bootstrap。Read、follow 或 Extension UI 操作连接断开，都不表示 Agent runtime 失败，也不会停止 instance。

同一个旧订阅触发的恢复合并为一个在途任务；每次 await 后再确认原 Host/Work/选择及任务归属，真正的新边界仍须处理。同 Work 恢复可以阻止不安全的发送，但不能禁用或反复聚焦正在编辑的输入框；按钮、Enter、展开编辑的提交共用同一准入，草稿/selection/IME 与输出同步分别管理。

## 创建前浏览工作目录

需要让用户选择 cwd 时，客户端统一通过 `workspace.list.v1` 取得 Host 目录结果。`workspace.list` 接收 Host 文件系统中的绝对 `path` 以及可选分页 cursor，返回规范 `path`、可选 `parent`、目录条目和继续读取所需事实。客户端可以用键盘列表、点击列表或自己的视觉组件呈现同一份结果。

浏览初始位置可使用所选 `machine.list` 项的 `homePath`。跨文件系统导航使用同一项中 Host 权威提供的 `workspaceRoots`：客户端可以投影 `Computer` 或盘符选择页，但该虚拟位置不是 Host path；用户选择某个 root 后，再将该原生绝对路径传给 `workspace.list.v1`。Windows 客户端不得从 `C:\` 的 parent 猜测其他盘符，也不得自行扫描 A–Z；旧 Host 未提供 roots 时仍可保留绝对路径输入。

浏览范围就是 Dock Host 运行用户已有的文件系统权限。目录不可读、已经消失或符号链接不可用时，Host 返回可恢复错误；客户端显示错误并允许修改路径。浏览不会创建目录、读取文件正文、改变进程 cwd 或授予 project trust。已有目录用 `instance.create(cwd)`；收到 `workspace_not_found` 时可让用户明确选择创建该目录和 Work，再要求 `instance.create.directory.v1` 并发送 `instance.create {cwd,operationId,createDirectory:true}`。目标 Host 创建缺少的各级目录，再做普通创建校验；这次新建的目录直接以已信任打开，不会再收到信任挑战。权限或连接错误不是目录缺失。

## Adapter-owned Worker 创建配置

需要在创建时传递目标 Agent adapter 原生选项的客户端先要求 hello capability `instance.worker-config.v1`，再在 `instance.create` 增加可选 `workerConfig` JSON object：

```json
{"kind":"request","version":2,"requestId":"create-id","type":"instance.create","params":{"operationId":"create-operation","cwd":"/absolute/workspace","workerConfig":{"excludeTools":["bash"]}}}
```

示例里的字段只是当前 Pi adapter 能识别的 Pi-native create option，不是 Dock 定义的跨 Agent 字段。客户端负责知道所选 adapter 的 contract；Host 只验证通用 JSON bounds，将对象随 operation、Machine route 和 durable reopen 原样交给 adapter，不返回 projection，也不允许它替换 Worker identity、transport 或 Session ownership。未知/无效字段由 adapter/native runtime 决定忽略或报错，客户端不得根据 Host 当前实现发明兼容映射。

不需要 adapter options 时省略该字段并继续只要求普通 instance catalog capability。`instance.ensure`、adopt、reopen 和 Agent-facing `dock_create` 没有该输入；reopen 自动复用最初 create 已持久化的对象。

默认规则由实际创建 Worker 的 Host 执行，不要求客户端先查 system 列表。客户端省略 system 选择时，新 Host 依次使用目录默认、该机器的默认和 Pi 原生行为；选中的默认损坏则报错。显式选择优先于两级默认。`system.catalog.defaultSource` 区分 `directory`、`host`、`pi`；旧 Host 可省略此字段。按机器读写默认用 `system.host-default.v1`，与目录默认分开，见[创建前 system 选择](agent_maps/control.md#创建前-system-选择)。

system 查询的相关 `capability_missing` 及 `missing` 明细必须从 Rust/路由保留到界面，不能改说成网络不可达或空文件列表。仅首次目录创建且明确只缺 system 列表能力时可走普通创建；分页已开始、刷新、正文读取、显式选择、其他读取失败和结果未知均不能触发这条分流。只有成功读到空列表才显示“没有可用 system”。

## 读取 active Work 的 workspace 文件

要求 `workspace.files.v1`。`workspace.entry.list {instanceId,path,cursor?,limit}`、`workspace.entry.get {instanceId,path}` 和 `workspace.file.read {instanceId,path}` 的 path 都相对受理时 instance snapshot 的 cwd，根为 `.`。这与创建前接受 Host absolute path 的 `workspace.list.v1` 是两项不同能力。

list/get metadata 至少包含 `path/name/kind/hidden`。`kind` 为 `file | directory | symlink`；symlink 只公开 `targetKind: file | directory | unavailable`，不公开 raw target。隐藏条目正常返回。contained file 与 file symlink 带 `sizeBytes`；contained directory symlink 可以继续遍历。外部、断链或 loop symlink 会列出为 unavailable，但不能打开；absolute path、`..` 和逃出 workspace 的遍历会被拒绝。

文件正文读取使用独立连接。ready 先给开始观察到的 entry metadata；之后是从零连续的 canonical-base64 chunks，terminal complete 给实际发送的 `chunks/sizeBytes/sha256`。它是 cat 语义：Host 顺序读到 EOF，因此 ready 的 size 可以与 complete 的实际 size 不同。开始时已超过 100 MiB 会在 ready 前拒绝；读取中增长超过上限会在 ready 后收到 terminal error，调用方丢弃 provisional result。DockClient 的 `readWorkspaceFile` 逐块交给 callback，不落盘、不判断格式，并接受单次读取的 `AbortSignal`。外部客户端若需要 10 MiB 预览提醒，应在自己的界面实现，不能把它作为 Host 读取上限。

只有受理时 active 的 instance 可以使用这项能力。stop 后的新请求会失败；成功 reopen 后按普通 active instance 重新使用，不需要额外恢复分支。

## Instance 与 Agent session

Host control 提供 workspace list、instance create、ensure、list、get/get-by-key、read、follow、stop、reopen、adopt、forget、catalog prune 和 persisted-session inventory。Inventory 的 session 可带有界 `firstUserMessage`，供客户端在没有 session name 时显示可辨认摘要；还可带 `lastActivityAt`（最后一条 user/assistant 消息的时间，没有消息时是 session 开始时间；改名或复制文件不会改变它，不同于按文件修改时间的 `updatedAt`）和 `costTotal`（该 session 文件内全部调用已记录费用之和，分叉或复制来的记录照算，只作辨认参考、不是账单；没有任何费用记录时省略）。这些都是 Host→Client 的可选新增字段，不使用它们的客户端按通用规则忽略。

Inventory 按 `lastActivityAt` 从新到旧分页。不带 `cursor` 的请求就是第一页，内容和返回格式与不分页时一致；还有后续时结果带 `nextCursor`。要继续读，把它原样作为 `cursor`（连同原来的 `cwd`、`scope`、`hostId`）再次请求，并在这次连接的 hello 里要求 `session.inventory.pages.v1`；直到结果不再带 `nextCursor`。每页的 `total` 都是整个范围的总数。`nextCursor` 是不透明的字符串，不要解析或拼装；翻页期间有新对话的 session 会移到最前面，重新读第一页才能看到它的新位置。`sessionFile` 和 tree `entryId` 仍是客户端选中后提交的协议值，不应直接作为人类选择界面的标题或命令参数。

Agent session 能力包括 prompt、abort、Queue、conversation、model、thinking、持续模式、tools、settings、resources、session replacement、tree、compaction 和 Extension UI。实际可用能力以 hello capability negotiation 为准。

想像 Pi 按 Esc 那样“中止并把排队消息放回输入框”的客户端，调用 `command.abort_restore_queue`（`run.abort-restore-queue.v1`）。它在 Host 一步完成取回与中止，结果与 `queue.dequeue` 相同：把 `receipt.restored` 按顺序放回输入框，`receipt.inFlight` 是已被 Agent 取走、会出现在对话里的消息。不要先调 `queue.dequeue` 再调 `command.abort`：两次请求之间可能只成功一半，或让别处刚排进来的消息在中止后开始执行。只调 `command.abort` 时，Queue 中的消息会在当前回复停下后继续执行。

Agent session replacement 会保留 `instanceId`，但推进 `runtimeGeneration`。旧 generation 的 event、cursor 和 interaction response 不能继续使用。Tool、setting、resource 和 command catalog 也是 generation-scoped projection；客户端若缓存它们，观察到 generation 改变后必须丢弃旧缓存，并按需重新读取相应 Protocol V2 能力。清空旧显示后，新 generation 的 catalog 处于待读取状态；只有 Host 返回空结果时才显示为空。

### 持续模式与选择器

- 新建时，只有明确开启才传 `workerConfig.persistent: true`，额外要求 `persistent.v1`。恢复原会话由 Worker 读取保存的选择，不重放创建参数。已打开的 Work 用 `persistent.set {instanceId, operationId, enabled, expectedRuntimeGeneration?}`，返回 `{instance}`。不支持开启时报告 `persistent_unsupported`，不能静默改回普通创建。
- 模型列表上的 `persistent` 是能力；活动 Work 的 `executor.persistent` 才是实际状态。缺省表示当前不可用，`enabled: false` 表示能用但没开。`persistent.changed` 和 `model.changed` 到达时用 `data.persistent` 整体替换旧状态，字段缺省也要清掉旧值。断线、停止后不要继续显示正在等待。可选的 `deadline` 和 `waitingUntil` 是 UTC 时间，分别表示本轮可续的预算和当前等待；不是费用上限或应用强制停止时间。
- `enabled && overridesThinking` 时，普通档位不是主对话实际推理方式。仍要允许修改它，编码内置压缩也会用到。速度是独立选择。
- 把操作绑定到打开控件时的 Host、Work 和会话。对 `persistent.set` 直接带上当时的 `runtimeGeneration` 作为 `expectedRuntimeGeneration`。目标快照有 `supportsSessionTarget: true` 时，`command.submit`（例如 `/persistent`）、`model.set`、`thinking.set` 和 `tool.set_active` 也可带此选项，并要求 `session.target.v1`。遇到 `stale_runtime_generation` 时保留草稿，请用户确认现在的会话；不要去掉条件重发。见[控制层](agent_maps/control.md#持续模式与会话代次)。

## Mutation

每个新的 mutation 意图都使用新的 `operationId`。在同一个 Host epoch 中，重复 ID 只能表示同一个意图，不能换一组参数继续使用。

`operationId` 同时是异步渲染的关联锚点。由某次 mutation 引发的后续事件携带发起者的 `operationId`：`message.submitted`、`run.started`、`run.settled`、`compaction.started/completed`，以及执行期间的 `extension.notification`。Web 这类界面用它把异步更新定位回发起控件的显示区域：提交时本地记住 ID，事件到达时按 ID 收敛对应区域，而不是按文本或时间猜归属。这个关联由 Host 权威解析——包括 deferred 队列消费和 extension 发起的 run，Worker 不知道客户端的 operation 身份；runtime 自主发起、无外部 mutation 的 run 以 `runtime-initiated` 标记。它是关联字段，不是展示文本；界面不应把 ID 本身渲染给用户。

Mutation 发出后如果发生 timeout、断线或 correlation error，结果可能未知。客户端不能自动生成新的 operation 并重放。Worker 在接受副作用之前失联，与接受之后失联，会得到不同错误：前者是普通失败；`effect_unknown` 表示副作用可能已经发生，再试可能重复。怎样呈现由客户端自己决定，协议不要求保存或追查这个未知结果；是否生效以 instance、conversation 和 events 为准。

## Conversation

`instance.read` 的 conversation bootstrap 和普通 history 提供有界 preview。完整内容通过 conversation history/content 分页读取。

每个 persisted record 使用：

- `recordId`
- 原生或 Worker 合成的稳定 `entryId`
- `kind`
- `source`
- `visibility`
- `content`
- 可选 metadata

客户端按这些结构处理 `message`、`custom_message`、`bash_execution`、`compaction_summary`、`branch_summary` 和 metadata records；record 的种类与来源以结构化字段为准。Entry 的 `contentRef` 用于继续读取 text、thinking、tool call/result 和 structured image block。

Live `messageId` / `toolCallId` 属于当前 event lifecycle，与 persisted `recordId` / `entryId` 分别管理，不建立跨来源的身份匹配。在线 completion 原位收尾并留在本地画面；fresh rebuild 从 persisted records 重新生成组件。

客户端必须保持同一次读取的 revision、content ref、instance 和 generation 一致。Session、branch 或 generation 改变后，旧 cursor/ref 失效，应重新开始读取。

Data URI、base64 和长文本都是普通内容。客户端根据结构处理 image block，不从普通文本猜测内容类型。

一个工具在运行中自己调用的其他工具（例如 codemode 脚本里调用的 MCP 工具）不会成为模型的 tool call，也没有自己的 `tool.started`/`tool.completed`。它们以可选的 `nestedCalls {calls, complete}` 出现在调用它们的那个工具上：`tool.output_updated` 携带当前完整清单（运行中实时增加），`tool.completed` 携带最终清单，history preview 的 `tool_result` block 携带会话记录里的同一份清单。每项是 `toolName`、可选 `argumentsJson`（调用参数的 JSON 文本，与 Pi 会话记录逐字一致）、`status`（`running` 只在实时出现；`ok`、`error`，以及调用方结束时仍未完成的 `unfinished`）、可选 `durationMs` 和失败时截短的 `error`。上限只有 Pi 会话记录自己的那一套（最多 256 项；单项参数 8 KiB、全部参数 32 KiB；错误 500 字符）：参数要么完整，要么整份省略，不会截短；`complete: false` 表示有调用未完成、有参数被省略，或之后的调用超出条数没有保留。调用方工具因运行停止而没有 `tool.completed` 时，客户端把清单里仍为 `running` 的项显示为未完成。history 页预算不足时，清单和 `presentation` 一样从 preview block 中移除并在 `omittedFields` 记录 `/nestedCalls`（`contentComplete` 随之为 false）；`conversation.content` 在完成该 `tool_result` block 的那一个 chunk 上带回完整清单。不渲染此字段的客户端直接忽略它。

### Work 消息与结果回执

实时读 `message.completed.data.workMessage`（事件角色为 `system`），重建读记录上的 `workMessage`（`custom_message`，`customType: "dock-work-message"`）。这是 Work 来信，不是系统指令或用户发言。初始任务也能作为一轮的开头；收信不会让 `queue.dequeue` 或 `command.abort_restore_queue` 多出一条草稿。

- `kind` 区分 `task`、`message`、`progress`、`result` 和 `stopped`。`from` 有 `id`、`name` 及 `relation`（`parent`、`child` 或 `peer`）。按身份区分同名来源，不从标题或正文补猜来源。`stillOwed: true` 表示较新的任务仍待答复。长文依次连接文字块，`preview: true` 时提示用户按历史记录读取全文。通过 `dock_wait` 接收的报告只出现在工具结果中。
- 发件方的最终送达状态用 `tool.completed.data.workResult`（`delivered` 或 `unconfirmed`）。历史工具记录的 `metadata` 可能直接带 `workResultDelivered: true` 或 `workResultUnconfirmed: true`，即使外层脚本随后失败也要保留回执。普通未裁剪的直接调用读成功工具结果的 `type: "work_message", to: "parent"`，`done: true` 表示确认，`unconfirmed: true` 且 `done` 非 false 表示未确认。进度不等于完成；未确认时先核对接收方会话，不能自动重发。

## 图片

图片 prompt 可以来自 Host/Worker 同一 UID 可读的本机绝对路径 descriptor，也可以来自聊天消息中已经上传的 `image/*` attachment。远程客户端不提交自己的本机路径：它只上传附件并在 `command.submit.attachments` 中引用 fileId，Dock 在 Agent 私有边界 resolve 后自动加入同一条原生图片输入。

进入 Agent session 后，Pi 原生 structured image content 在普通 event/history 中携带 MIME type、可选 opaque `contentRef`，以及图片来自聊天附件时的可选 `fileId`。完整 bytes 由客户端显式调用 `conversation.content` 分页恢复；`fileId` 关联同一消息的 canonical `AttachmentDto`，不替代 image block 或 attachment。客户端可以据此只显示一个附件缩略图，但不得删除底层任一事实。

Dock 内建的 `show_image` 只负责把本机文件发布给用户界面显示，不把图片注入模型 context（模型要看图时使用 `read`）。成功的 tool result 在 live、history preview 与 `conversation.content` 的完整 tool-result block 中携带同一个 path-free `publishedFile`：`presentation: "image" + fileRef + name + sizeBytes + optional mediaType`。客户端使用 authenticated `file.read` 按 offset 获取最多 256 KiB 的 base64 chunk；文件被删除、改写、session replacement 或 Worker dispose 后返回 `file_unavailable`，界面应提示用户让 Agent 重新发布。`toolCallId` 只用于 tool 关联，客户端不得从 tool text/path 猜 metadata，也不得把 `fileRef` 当路径。

Web 应用通常由后端接收浏览器上传、保存为受控本机文件，再向 Dock 提交 path descriptor；浏览器本身不能把自己的文件路径交给 Dock。本地 IPC 与 mTLS 使用完全相同的 `file.read` route。

## Instance 临时交付文件

要求 `instance.deliverables.v1`。`deliverable.list {instanceId}` 返回 path-free tray：每项 `DeliverableDto` 只有 opaque `deliveryRef`、显示 `name` 和 `sizeBytes`。它是 Agent 通过 owner-enabled `dock_deliver_file({path})` 登记的 Host 内存状态，不是 attachment storage：Host 不复制、不上传、不持久化，source 改写/删除、instance stop 或 Host restart 后可能不可用。单文件最大 **104857600 bytes（100 MiB，含边界）**；没有 delete、claim、TTL、ack 或 management request。

下载必须另开一个 authenticated Protocol V2 connection，发送 `deliverable.download {instanceId,deliveryRef}`。ready 前失败是普通 response error；ready 包含同一 DTO，之后是 zero-based contiguous `deliverable_download_chunk`（canonical base64），最后是 `deliverable_download_complete {chunks,sizeBytes,sha256}`。ready 后 source 消失、改变或 read 失败时收到 `deliverable_download_error`，sink 必须丢弃 provisional result。客户端逐块写 sink、独立计算 SHA-256，并验证每帧的 request/Host/instance/ref identity、index、总字节数和 lowercase terminal digest 后才提交成功；不得在内存缓存完整 100 MiB。断线是普通 failed read，不是 mutation `effect_unknown`，不要求 resume。

这与 `show_image` 的 `published-files.v1/file.read` 不同：后者仍是 inline image、Worker session/generation scoped。临时交付的 bytes 由 Host 直接流向客户端，不经 Worker、不使用 attachment store，也不复用 Tree `response_transfer`。没有新 Dock event；客户端可在 initial/open/run 边界重新 list。

## 附件

附件由 Host 永久保存，所有文件类型和客户端共用本文定义的上传与存储机制。Host 不扫描、转换、强制 MIME、自动提取或设置 TTL；最大 decoded file size 是 **536,870,912 bytes（512 MiB / 0.5 GiB）**。本机 IPC 与配对后的 mTLS client 使用同一个由 Host 本机 Settings 配置的 storage directory。聊天消息中的 `image/*` attachment 仍使用同一永久附件机制，同时由 Agent adapter 作为原生视觉输入交给 runtime。

客户端应使用一个新的、独立的 authenticated Protocol V2 connection，并在 hello 中要求 `attachments.v1`。先本地读取文件，计算确切 `sizeBytes` 与 lowercase SHA-256；之后发送 header。`instanceId` 可选：省略时上传到 Main 本机 storage，提供 Main ID 时路由到该 Work 所在的 SubHost：

```json
{"kind":"request","version":2,"requestId":"upload-request","type":"attachment.upload","params":{"operationId":"upload-operation","instanceId":"main-instance-id","name":"报告 final.pdf","sizeBytes":123456,"mediaType":"application/pdf","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}
```

TypeScript `DockClient` 保持 source-first 调用：`uploadAttachment(source, operationId?, instanceId?)` 与 `uploadFile(path, mediaType?, operationId?, instanceId?)`。

新的 operation 收到 readiness：

```json
{"kind":"attachment_upload_ready","version":2,"requestId":"upload-request","hostEpoch":"host-epoch","maxChunkBytes":524288}
```

按顺序发送从 0 开始的 canonical-base64 chunks。每块 decoded bytes 不得超过 `maxChunkBytes`；当前 512 KiB 上限让 encoded JSONL frame 保持在 1 MiB control record limit 内。客户端必须对 socket backpressure 停止读取 source，而不是把 512 MiB 全部放进内存。

```json
{"kind":"attachment_chunk","version":2,"requestId":"upload-request","index":0,"data":"...canonical base64..."}
{"kind":"attachment_complete","version":2,"requestId":"upload-request","chunks":1}
```

Host 独立计数并计算 SHA-256。只有 declared/received size 和 client/Host digest 都一致才原子发布；断开、超时或验证失败不会创建 metadata。完成 response 的 result 是：

```json
{
  "attachment": {
    "fileId": "123e4567-e89b-42d3-a456-426614174000",
    "name": "报告 final.pdf",
    "sizeBytes": 123456,
    "mediaType": "application/pdf",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "storedAt": "2026-08-16T00:00:00.000Z"
  },
  "status": "stored"
}
```

`status` 只有 `stored | reused`，表示本次是否创建底层 content bytes。相同 content digest 只保存一份，但 display metadata 是独立的：不同的清洗后 name 或 media type 会得到不同 `fileId` 和各自的 `AttachmentDto`，完全相同的 digest/name/media type 可以复用既有逻辑附件。因此 `reused` 仍可能伴随一个新的 `fileId`。`name` 只用于显示；Host 保留 Unicode、空格、扩展名和常见标点，只 neutralize separator/NUL/control；物理文件重名不会给公开 name 添加序号。客户端必须保存 Host 返回的 DTO，不能从 `status` 推断 identity，也绝不能期待 absolute Host path。

Upload header 的 `operationId` 遵守普通 mutation identity。相同 ID 和相同 header 的并发/重连可以直接收到进行中或已完成 receipt，此时 Host 不发送 readiness，客户端不得发送 body；同一 ID 换 header 会得到 `operation_conflict`。发送 `attachment_complete` 后 transport 失败属于结果未知：先以同一 operation/header 重连恢复；如果 Host 已不保留 receipt，可用新 operation 重新发送相同 bytes，content digest 会返回 `reused`。发送 body 前失败可以安全修复连接后重试同一 operation。

提交给 Agent 时不发送 path，也不把文件名拼到 prompt：

```json
{"kind":"request","version":2,"requestId":"prompt-request","type":"command.submit","params":{"operationId":"prompt-operation","instanceId":"instance-id","message":"请检查附件","attachments":["123e4567-e89b-42d3-a456-426614174000"],"delivery":"auto"}}
```

每个 command 最多 32 个 unique `fileId`。Host 在接受命令前解析全部 ID；任一 missing/corrupt ID 使整个提交失败。Canonical `AttachmentDto[]` 会出现在 pending Queue、`message.queued`、`message.submitted`、user `message.completed` 和 persisted user conversation record 中，也会由 `queue.dequeue` 随完整 queued message 返回。实现附件展示的客户端用同一 attachment card renderer 处理这些位置，并继续按 event identity/revision 去重；附件直接来自结构化 metadata。无需附件 UI 的客户端照常显示文本并忽略可选字段；Host 保留完整响应和共享 Queue 语义。

如果 attachment 的 canonical media type 是 `image/*`，客户端仍只提交 fileId。Agent adapter 会自动把它加入原生 image input，同时保留已认证附件上下文；Agent 不需要先调用 read 才能看到图片。Pi/其他 Agent runtime 决定当前模型如何处理视觉能力，Dock 不做 model/provider capability 判断。之后的 user image block 通过 `fileId` 指向同一附件；两项都属于预期协议事实，是否合并显示是客户端职责。

Agent 通过 Host reverse capability 和 `dock_attachment_resolve` 获取私有路径。图片附件已经作为视觉输入时，resolve 只在 Agent 还需要原始文件路径进行复制、转换、OCR 或其他工具处理时使用。外部 Protocol V2 conversation 会固定遮蔽 resolve tool 的 path；客户端没有、也不需要 attachment path API。网页下载或预览需要明确的产品能力支持，不得从 metadata 推断 Host path。

## Extension UI

等待回答的问题属于 Work，不属于某条连接。准备处理问题的客户端在 `instance.read` / `instance.follow` 的 params 加 `"interactions": "shared"`，并在 hello 的 `requiredCapabilities` 加 `extension_ui.shared-interactions.v1`：

- 这条 read/follow 会收到 `interaction.requested`、`extension.title_set` 与 `extension.editor_text_set`。打开 Work 时已在等待的问题包含在 `conversation_bootstrap` 的 `page.events` 里，即使它早于事件窗口。同一问题可能被再次发布（另一个旧客户端取得操作连接时），按 `interactionId` 去重。`controllerId` 只是旧方式的定向标记，可能缺省，这种客户端忽略它。
- 回答时 `interaction.respond` 不带 `leaseToken`。所有客户端的回答以第一个为准；随后相同的回答返回 `already_resolved`，不同的回答或问题已结束返回 `interaction_expired` / `interaction_not_found`，界面说明问题已在别处处理即可。问题结束由 follow 上的 `interaction.resolved` / `interaction.cancelled` 通知所有客户端。
- `extension.widget_viewport.set` 不带 `leaseToken`，最后一次报告的宽度生效。
- 编辑器文字和标题只在实时到达时应用；断线期间错过的不补：重连时 follow 初始页里补收的、页面重建时回放的都不再应用，以免盖掉用户此间写的草稿。同一批里先后到达的编辑器文字和标题都要应用。
- 一个 Work 同时只开放一个问题：收到不同 `interactionId` 的新问题时，屏幕上的旧问题已经结束（它的结束通知可能在同一批里稍后才到），直接换成新问题；整页重新读取后没有的问题也已结束，关掉它。
- 这种客户端不必打开 `interaction.control`，也不应打开：取得操作连接会顶掉仍用旧方式的客户端。

Work 所在 Host（远程机器上的 Work 是它的 SubHost）缺少这项能力时，hello 或请求返回 `capability_missing`，`missing` 含该能力。客户端去掉 `interactions` 重试同一 read/follow，并改用下面的旧方式。

旧方式：只读的 `instance.read` 和 `instance.follow` 不取得 Extension UI 操作权，客户端另开 `interaction.control` 连接。

请求示例：

```json
{"kind":"request","version":2,"requestId":"control-id","type":"interaction.control","params":{"instanceId":"instance-id"}}
```

`interaction.control` 的初始 response 只包含 `instanceId`、`runtimeGeneration`、`leaseToken` 和 `controllerId`，不包含 snapshot 或 event page。随后，同一连接接收定向的 `interaction.requested`、title 和 editor text event。

`leaseToken` 是回答凭证，应只留在负责操作的 client process；Web 场景中只留在后端。`controllerId` 用来核对定向 event，不是回答凭证。

新的操作连接会立即接替旧连接，但不会关闭普通 follow。若已有问题等待回答，Host 会把同一个 `interactionId` 重新发送给新连接。客户端用同一 `interactionId` 恢复原来的交互。操作连接断开只释放操作权，不回答也不取消 pending interaction。没有任何操作连接时问题照样开放，Work snapshot 的 `activeInteraction` 照样显示。

客户端使用当前 `leaseToken + interactionId` 发送 `interaction.respond`。其他客户端可能已用推荐方式先回答，此时返回 `interaction_expired`。只有 Host 明确确认 response 后，才能关闭交互状态；传输结果未知时不自动重发，问题是否还在等待回答以 Host 重新发来的交互为准。

客户端按实际支持情况实现 Extension UI capability。尚未支持的 custom surface 只在该客户端不可用，Worker、Pi extension 和其他客户端继续运行；客户端不得代替用户返回默认答案。

已注册的 Extension command 继续使用 `command.submit`。如果 command handler 在执行期间调用 `ui.notify`，对应的 `extension.notification` 会携带该提交已有的 `operationId`；客户端可以把它与自己发起的命令关联并选择显示位置。没有 `operationId` 的 notification 是被动通知。这个字段不是订阅 token，也不会把 notification 变成 Conversation、Run 或 Queue 内容；handler 返回后的后台通知不再带该 ID。

## Project trust

Create、实际创建新 instance 的 ensure、adopt、reopen 或跨项目 session 操作，可能要求明确的 project trust decision。Challenge 与原 operation 和 canonical cwd 绑定。客户端应把用户选择作为原 mutation 的明确继续步骤，不能自行猜测信任结果。

## 面向人的反馈

如果客户端有用户界面，Protocol 字段和错误码只用于关联状态。界面不要直接展示 admission、projection、controller、lease、cursor、generation、mutation、UUID 或异常类名；应说明发生了什么，以及用户现在能做什么。任何操作超过一秒仍未完成，都应提示还在处理或正在恢复连接。

机器客户端也应保留结构化错误和 operation identity，不能把一次未知结果简化成“失败后自动重试”。

## Web 平台补充

Web backend 负责浏览器鉴权、HTTP/WebSocket ingress、逐块读取与预哈希、页面状态和用户可见反馈。浏览器只连接 Web backend，不接触 Dock socket；backend 再用上述 Protocol V2 upload stream 把 bytes 交给 Host，不长期建立第二份应用私有附件库。`leaseToken`、Host attachment path 和其他本机凭证不能发送给浏览器；浏览器只接收 path-free `AttachmentDto`。

浏览器 reload/F5 会丢失本地 conversation，因此按 fresh bootstrap 处理。某个浏览器页面不支持某项 capability，只是这个客户端的能力边界，不影响 Dock 或其他客户端。

## 当前边界

Protocol V2 当前不提供：

- Browser 直连 Dock；
- 多用户或跨 UID 认证；
- arbitrary PTY / remote shell；
- Redis/Pi RPC compatibility；
- 隐式 service install、start 或 restart。

新增客户端能力以真实产品需要为依据。尚未实现的 UI 或 interaction 留在该客户端的 backlog；Host、Worker 和其他客户端已有能力继续可用。

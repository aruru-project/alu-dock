# Control、Protocol V2 与 Host

## 这部分负责什么

Protocol V2 是 Dock 对官方 Desktop/Android Client、Hub、Work、Rails/WebUI 和其他自定义 Client 的统一协议。Dock Host Service 通过它提供实例管理和 Agent 会话访问。

```text
Client
  │ Protocol V2
  ▼
Dock Host Service
  ├── control authority
  └── session gateway
         │
         ▼
      Agent Worker
```

Protocol V2 不暴露 Worker endpoint、Agent runtime object 或 Agent 私有存储。

## Host 的两类工作

### Control

Host 自己处理：

- instance create、ensure、list、get、stop、reopen、forget；
- 创建前的只读 workspace 目录浏览；
- Main 上[扩展服务](../client-integration.md#连接扩展服务)的名称查询和按需连接；
- catalog、project trust 与 persisted-session inventory；
- Worker lifecycle、runtime kind 与 generation；
- 真人输入 Queue、operation、Extension UI 操作权与 read/follow reconnect；
- [Work 协作](#agent-facing-dock-tools)的来源、权限、投递、确认和观察。

这些状态属于 Dock，不交给 Agent runtime 决定。Persisted-session inventory 的 response 可附带有界 `firstUserMessage`，供人类选择器在无 session name 时展示；它是可忽略的新增 response 字段，不改变 session file 作为采用目标的语义。

Inventory 是官方客户端 Resume 与“从保存的 Session 新建 Work”共用的列表来源，二者只差范围（Work 所在目录 / 所选机器全部）和最终动作；Resume 不再向 Worker 取列表。每条附带可忽略的 `lastActivityAt`（最后一条 user/assistant 消息时间，无消息时为 session 开始时间；改名、复制文件不改变它）和 `costTotal`（文件内全部调用已记录费用之和，只作辨认参考，分叉复制来的记录照算；没有记录时省略）。每条以 `sessionFile` 区分，同一份列表里文件不重复；`sessionId` 可以重复（Pi `/import` 原样复制文件、保留原 ID），客户端选择、恢复和标记“当前”都按文件。Host 按 `lastActivityAt` 倒序分页：不带 `cursor` 的请求就是第一页，内容与旧客户端读到的一致；还有后续时返回 `nextCursor`，带上它（并在 hello 要求 `session.inventory.pages.v1`）继续读。保存格式读取在 Pi adapter 的 `src/pi/session-inventory.ts`，其持久缓存只存时间、费用等数字和续读位置，不存对话文字；文件只追加时只读新增部分。

### Session gateway

Prompt、conversation、model、tools、settings、session、tree 和 Extension UI 等 Agent 会话能力，由 Host 完成必要的 instance、operation、controller 与 lifecycle 判断后路由给 Worker。

Agent 会话能力由 Worker 实现并产出 Dock event/result；Host 验证归属后沿同一协议转发。

## Main 与 SubHost

Main 是唯一面向客户端的 Host authority。SubHost 只持有一个到 Main 的加密上游连接和本机原生 Registry；它不监听客户端本地 IPC、不启用 Remote Access、不接子节点，也不把远端实例混进本机 Registry。

SubHost 本机状态文件记录进程最近一次观察到的连接状态，Hub 必须连同记录时间展示。它仅表达历史观察；无记录或记录进程已结束时，Main 当前可用性保持未确认。Main 根据自己的 transport 状态判断机器当前是否可用。

SubHost 只上报本机 Registry 的 native snapshots。初始和后续 inventory 都先把完整 canonical snapshot array 序列化，再按 machine-line 边界切成有序 base64 chunks；Main 收齐、按 durable catalog 的既有字节边界校验并逐项解析后才原子 reconcile，初次完成前不发送 `machine_ready`，替换 inventory 未完成时旧连接与旧目录继续权威。列表与按 ID 访问读取同一份已发布目录；读取新一批持久记录时保留旧路由，完整替换准备好后才一次切换，不提前列出尚不可寻址的新 Work，也不在读取前清空已有映射。Main 在独立、持久的 route directory 中为每个 native instance 分配稳定的 Main `instanceId`；Main identity、trust 和 machine index 保存在 `main.json`，每个 SubHost 的 routes 使用各自 crash-safe atomic route file，并分别受既有 catalog 字节边界约束。两种 ID 不要求相等。客户端只收到并发送 Main ID。普通 response、follow/control、response-transfer、workspace/deliverable stream 和 attachment upload body 都经过同一个 multiplexed Protocol V2 route seam；Host 通过 RemoteInstance 统一转发，具体命令仍由 SubHost LocalInstance 处理。

InstanceManager 是 Main ID、位置和 instance key 的唯一应用 authority；DockRegistry 仍只管理本机原生 instance。MainMachineController 实现 InstanceManager 注入的私有 persistent remote-directory/transport backend：它保存由 Machine inventory 驱动的 binding、tombstone 与 key reservation，但不接收未分类的客户端请求，也不另做 local/remote 业务路由。Key 没有 placement 含义：Main-local snapshot、持久 route 和正在进行的 ensure reservation 共同参与全局认领，已有 owner 保留 key，后来上报的重复 instance 仍按 Main ID 可见但其 Main snapshot 省略 key，SubHost catalog 不被改写。`instance.get_by_key` 始终全局查询；`instance.ensure` 先全局查询，普通 Work 仅在 miss 时用可选 `hostId` 选择第一次创建的位置，省略时创建在 Main 本机。助手注册复用全局 key，只允许在 Main 本机创建；命中时仍核对角色与实际目录。同 key ensure 在 authority 外执行实际本机或机器请求，并在 reservation 释放后统一返回最终 owner。

`machine.list` 的每项可包含目标 Host 自报的 `platform`（`linux | windows`）、用户 Home 绝对路径 `homePath` 和原生文件系统根 `workspaceRoots`；Linux 根为 `/`，Windows 根为该 Host 运行用户可访问的盘符根。Main 保存 SubHost 最近一次上报的事实。Home 是 workspace 浏览默认起点，roots 是跨文件系统导航入口；虚拟 `Computer` 等位置只属于客户端投影，不作为 path 发送给 Host。公开 instance snapshot 的 `hostId` 与 machine list 使用同一个稳定 Machine identity，让客户端无需从路径或 Host epoch 推断 placement。

`machine-route-identity.ts` 只映射约定的身份字段（包括父子关系和[来信的结构化来源](instance.md#收发地址与历史)），补充稳定 `hostId` 并投影 Main 认领的 key，不搜索或改写正文、metadata、tool arguments、`workerConfig`。无 instance 的 machine-local request 可带 `hostId`，省略时选 Main 本机。`attachment.upload` 的 `instanceId` 可选：省略时沿用 Main 本机 storage；提供 Main `instanceId` 时，Main 在 body 开始前路由到拥有该实例的 SubHost storage。

Main 对每条转发流沿用 Protocol V2 hello，按 canonical request capability 要求目标 Host 的实际能力。相关联且已验证的 `hello_error` 转成原请求的结构化错误，保留缺失能力明细，经过既有 connection/stream 身份栅栏后只结束该流；不按 Main 的版本猜 SubHost 是否支持，也不把缺能力当机器断线。

每条 logical stream 都有独立的有界串行输入队列和 stream reset；某条 stream 的 backpressure、解析、投影、持久化或客户端输出失败只关闭该 stream，TLS machine link 仍继续处理其他 stream 与 heartbeat。SubHost 的 link liveness 检查不等待 inventory/write 维护任务；Windows 休眠造成旧 I/O 悬挂时，唤醒后的超时检查仍会丢弃半开连接并通过完整 inventory 重连，既有 Registry、Worker、Queue 和 Work 不重启。机器 route 对 `response_transfer` 逐帧复用 canonical Protocol V2 parser，并在 Main identity 投影后继续受同一组 chunk、count 和 aggregate bounds 约束。

断线时 Main 将远端 Work 投影为不可用，SubHost 不因此停止 Worker 或清空已接受的 Queue。`machine.remove` 按 operation 去重，持久删除信任与路由后关闭连接，不停止远端进程；重新使用必须再次 join。离线 Stop 只退役 Main 地址，在线 Stop/Forget 还要防旧清单复活同代 Work，见 [RemoteInstance Stop](instance.md#remoteinstance-stop)。普通转发不在 Main 缓存或重放 mutation；全局 ensure 保留 Main operation identity，转发仍用原 operation ID。

SubHost 上 Work 的模型配置和凭据经同一条机器连接向 Main 的模型服务取（见 [runtime](runtime.md#模型配置与凭据)）：`machine_model_request`/`machine_model_cancel` 由 SubHost 发出，Main 先用 `parseMachineModelQuestion` 检查再交给模型服务或 Main 的模型列表，回答按机器记录的上限切成有序 base64 `machine_model_answer` 分段（总长受 `MAX_MODEL_ANSWER_BYTES` 约束），失败为 `machine_model_failure`。问题最多等 15 秒连接（SubHost 启动时 Work 先于连接恢复），连接断开时未答的问题失败，Main 也停止回答那条连接上的问题。

[助手 Work](#个人助手assistantv1)只在 Main。机器连接通过 TLS ALPN 协商 `aludock-machine-v2`，其上的协作记录是 Host 私有协议。SubHost 的全局 Dock tools 经 `machine_tool_request` 上送，Main 按已认证机器和来源 native ID 查出 Main ID 再执行。断线时全局请求失败，不在本机猜目标。按完整 ID 向同机直属子 Work 发信、用 `dock_deliver_file` 在来源机登记文件，都不依赖全局查询。区别见[协作寻址](instance.md#协作寻址)。

## Protocol V2

Protocol V2 的记录使用 UTF-8 JSONL，可以承载在两类 transport 上：

- **私有本地 IPC**：POSIX 使用 Unix domain socket，以文件系统所有权和 mode 做 admission；Windows 使用 Named Pipe，以 Windows 本地访问控制做 admission。本机入口不使用 TLS、客户端证书或配对。
- **远程 TLS 端口**：默认关闭；启用后绑定所有网络接口。TLS admission 成功的可信客户端复用本地 IPC 的同一个 Host request handler、DTO 与业务路由。

Transport admission 完成以后，两条路径的 Protocol V2 行为一致：

1. 客户端先发送 hello，并协商版本与 capabilities；
2. hello 成功后发送业务 request；
3. 普通 request 返回一个 response；`session.tree.v2` 成功时改用透明的有界 response-transfer records 重组同一个逻辑 response；未协商整文件模式时 `attachment.upload` 是唯一的多记录 request body；协商 `file-transfer.v1` 的文件请求见下文，仍各自只有一个 terminal response；
4. `instance.read` 读取当前权威视图，`instance.follow` 在初始 response 后持续接收 event；
5. Extension UI 的问题随 read/follow 送达（`extension_ui.shared-interactions.v1`）；旧客户端的独立操作连接继续可用，并与读取、实时跟随分别恢复。

### 扩展服务（`services.v1`）

Main 在绑定本地入口前读取一次[服务名到本机端口的映射](../local-install.md#注册扩展服务)。`service.list` 只读这份表；`service.open` 用独立连接，在 hello 中明确要求 `services.v1`，通过已有的本地 IPC 或设备证书验证后按名称路由。两者都不经过 Worker 或 SubHost，不依赖 Work，也不由 Dock 管理服务进程。

`service.open` 连通本机服务后，成功 response 的 LF 是最后一个 Dock 字节。Host 按请求的 LF、客户端按成功响应的 LF 切换到双向字节流，保留同一次读取里紧随其后的业务数据，不再解析 JSONL 或注入错误记录。底层连接支持半关闭时，一端发完仍能接收另一端的回执；Windows 本机命名管道没有这种单向结束信号。Host 追踪两端连接，关闭 Main 或撤销相应设备授权时断开。接口和示例见[客户端接入](../client-integration.md#连接扩展服务)。

### 一条连接多条流（`transport.multiplex.v1`）

上面每一步都以「一条连接 = 一次 hello + 一个 request」计。远程使用时每个操作都要重新 TCP + TLS + hello，切 Work 或读图片就是一串握手；`transport.multiplex.v1` 让客户端把多个请求放在一条已经验证过的连接上。流只承载 JSONL 记录，能查询 `service.list`，不能用来打开 `service.open`：

- 客户端在 hello 的 `requiredCapabilities` 里要求它。hello 成功后这条连接成为**链路**，之后的记录只能是链路记录：`{kind:"stream_open",streamId}`、`{kind:"stream_data",streamId,data}`、`{kind:"stream_close",streamId}`、`{kind:"stream_reset",streamId,reason}`、`{kind:"ping"}`、`{kind:"pong"}`。`data` 是一条完整的 Protocol V2 JSONL 记录（不含换行），链路记录因此最长可达普通记录上限的两倍。链路 hello 里的其他能力不起作用；每条流自己协商。
- 每条流就是上面 1–5 的一条普通连接：客户端 `stream_open` 后在流上发 hello（可与 request 同发，不必等回包）、一个 request，Host 在流上回 hello 回包、response 或 follow event、文件帧。Host 把每条流交给和裸连接相同的处理入口，所以 Main→SubHost 转发、文件窗口、instance records 的行为与裸连接一致。任一方 `stream_close` 等同于这条流的连接关闭；`stream_reset` 只结束这条流并说明原因，链路和其他流继续。
- 客户端定期 `ping`，Host 回 `pong`；客户端在一个 ping 间隔加等待期内没有任何来包就放弃链路，Host 对 60 秒没有任何来包的链路直接关闭。链路关闭时它上面的流全部结束，客户端按各自的规则重连（follow 进入「连接已中断」再重试）。链路记录不合法时 Host 关闭整条链路而不是回错误。
- 一条链路最多 256 条流；输出按紧急（ping/pong/reset）、控制、各流轮流三档排队，单条流的输出或输入超过上限只 reset 这条流。这套流框架与 Main↔SubHost 机器链路是同一份实现（`src/control/stream-link.ts`），机器链路保留 `machine_*` 记录名以兼容已部署的 SubHost。
- 未要求此能力的客户端（Hub/Work TUI、Rails WebConsole、旧版官方客户端）行为不变，hello 后仍只允许一个 request。吊销设备证书时 Host 照旧关闭该证书的所有连接，链路随之结束。

官方 Rust core（`connection_router.rs` / `link.rs`）对每个 Host 的第一条连接仍是普通连接，从它的 hello 回包得知 Host 是否提供此能力；之后同一路由的每次请求都是链路上的一条流，链路断了才重新选址。流上的传输错误不算地址失败，链路自己的存活检测才算。

TLS peer 必须在握手时提供 X.509 客户端证书并证明持有私钥。Host 只把与持久信任记录中 leaf certificate DER 完全相同的连接交给 Protocol V2。无证书或未知证书永远不能发送 hello，也不能调用任何 Protocol V2 request。

配对使用独立于 Protocol V2 的 `pairing.*.v1` bootstrap，仅用于建立设备信任。用户在本机 Hub 的 Devices 页面显式确认并打开五分钟窗口后，同一个 TLS 端口才临时接收未知证书的配对请求。每条未知连接只接收一条有界 request、返回一条 response，然后立即关闭；人工确认只推进 Host 中有期限、有数量上限的 pairing transaction，不保留 socket、stream、callback 或等待中的网络 Promise。TLS handshake、首帧和 response close 分别有 5 秒、2 秒和 1 秒边界；用户批准后的完整证明最多持续 60 秒。

客户端首请求只携带 TLS 客户端证书、设备名和随机数，绝不发送 PIN 或可离线枚举的 PIN verifier。用户在本机选择明确请求并输入客户端显示的四位 PIN。PIN 阶段采用 HomeKit Pair Setup 使用的 SRP-6a 3072-bit/SHA-512 参数；确认出的 session key 再按 HomeKit 的 domain-separated HKDF、ChaCha20-Poly1305 和签名交换形状，绑定 server-generated pairing ID、双方完整证书、本次随机数和双方私钥证明。事务顺序同时遵循 Moonlight/Sunshine 的经验：候选证书保持 provisional、阶段严格单调、全部验证后才原子写入客户端信任，客户端最后以精确 Host certificate pin 建立新的 TLS/Protocol V2 连接再提交 Host 信任。

配对最终保存通过原子认领窗口文件与本机关闭互斥：关闭先认领则不写信任，保存先认领则由保存任务负责收尾。窗口轮询不能把保存认领造成的文件暂时消失当成手动关闭；期间同一次配对的重复请求仍返回正在保存。listener 停止及正常窗口到期仍按原关闭规则处理。

远程地址不属于身份。已配对客户端可以从新的 IP、域名或映射端口连接同一个 Host，只要双方仍使用原来的证书。每次连接仍执行完整 TLS handshake；session resumption 被关闭，不能替代证书检查。吊销删除精确客户端证书信任，并由 Host 关闭该证书的现有远程连接。

Host 设置按一条分界线开放：决定“谁能连进来、从哪连进来”的设置只在本机改，其余 Agent 工作相关的设置配对过的设备也能改。这是防君子不防小人：配对过的设备本就能通过 Worker 做任何事，这里只保证设置页上不能随手改掉信任关系。

- 只在本机：Devices 中的 Remote Access/port、开启/关闭连接窗口、待连接请求、PIN 确认、saved device 列表和移除，SubHost 加入 Main 的信任，以及本机 Dock 角色和 Main 地址。它们是本机 `aludock` Hub 的 service-management surface，不属于 Protocol V2，不通过本地 IPC 或 TLS 暴露，也不在 DockClient、CLI JSON API 或额外 admin endpoint 中提供；远程客户端不能开启或延长连接窗口。既有的 `machine.remove` 仍对所有连接开放，收紧待单独处理。
- 配对过的设备也能改：逐项以 Protocol V2 能力开放，包括 Main 的模型隐藏列表（`model.visibility.v1`）、子 Work 模型名单（`model.children.v1`），以及各机器的新建 Work 默认 system（`system.host-default.v1`），见下文。attachment storage directory 仍只在 Hub Settings 中提供。

Client 发给 Host 的 hello/request 使用 closed JSON-safe shape，未知字段会被拒绝。Host 发给 Client 的 response/event 仍严格校验已知字段、版本、类型和边界，但 Client 必须忽略新增的未知可选字段；只有删除字段、改变既有语义或新增无法忽略的类型时才需要 capability 或协议版本。单 frame 可以有传输上限，但业务内容不能因此永久截断；大型 conversation 使用分页和 chunk 继续读取。持久 record 的 `contentRef` 由 Agent 原生 session 与 entry identity 决定，append、refresh 和 Worker restart 不改变它；revision 与 cursor 只隔离一次分页 scan。

`conversation.references.v1` 允许显式发送 `conversation.history / conversation.content` 的 `view: "references"`。此视图的 `contentComplete` 表示文字、工具信息与图片位置/引用已齐全，不表示图片已下载；正文分页的图片块为 `image_ref {blockIndex,mimeType,contentRef?,fileId?}`，没有 `data`，原图仍由 `conversation.image` 读取。普通文字即使像 Base64 也原样保留。省略 view 的旧请求保留原 `contentComplete` 与 image/data chunks，hello 广告能力不改变请求语义；新旧视图共享生产器与稳定 contentRef，但 continuation 绑定请求视图。Main 在转发业务前向 SubHost 要求同一能力；TS 显式引用调用和官方 Rust reader 仅在明确 `capability_missing` 且 missing 指向此能力时回到旧接口，不按未知参数或其他读取错误降级。同一次历史 scan 与正文续读沿用首次确定的视图：官方 Rust 把它放在既有读取上下文与 descriptor；TS 通过调用者传入并沿链复用的 `ConversationReadContext` 明确选择引用读取。没有全局能力缓存、预查询，也不解析 opaque cursor。

`conversation.content.stream.v1` 提供显式 `conversation.content.stream {instanceId,contentRef}`：一次连接完整读取一个引用视图正文。它同时要求 `conversation.content.v1`、`conversation.references.v1` 与 `file-transfer.v1`，不改变旧 history/content 请求。Host 按需读取现有 Worker 引用页，把每个 canonical content chunk 编为一条 UTF-8 JSONL，经共用字节窗口交付；不读取会话磁盘文件、不聚合整篇正文，也不在网络等待期间持有 Worker 查询。`file_ready.metadata` 仅含 `contentRef/revision/runtimeGeneration`；terminal response 的 result 在这些字段外含根 `instanceId` 及 `chunks/sizeBytes/sha256`。Main 只映射根身份，metadata 和正文仍不透明。每条记录沿用协议 record 上限，没有额外正文总长限制。整个读取核对来源与运行代次，正常追加不作全局 revision 失效。

官方 Rust 在固定 References 上下文中优先使用连续读取；仅 ready/bytes 前明确缺新 stream 或 file-transfer 能力时，回到相同引用视图的旧分页，不改成 Legacy，不对普通错误或部分结果重试。已选择 Legacy 的读取直接沿用旧页。JSONL 接收器逐记录调用既有正文 assembler，全部完整性、终端身份和块连续性检查完成后才提交。TS 的 `conversationContentStream` 是显式新入口，逐块 callback 在 promise 成功前均为临时结果；旧 `conversationContent` 不变。未选择下述 instance records 的首次读取与 follow/event 保留旧 framing。

`conversation.images.v1` 在独立 Protocol V2 连接上以 `conversation.image {instanceId,contentRef}` 读取原生 conversation image。Host 先发送包含 MIME、decoded size 和 lowercase SHA-256 的 ready，再发送从零连续、decoded bytes 最大 512 KiB 的 chunk，最后发送带总 chunk 数、size 和 SHA-256 的 complete；ready 后失败发送专用 error，客户端丢弃已收 bytes。DockClient 逐块调用 callback、独立 hash 且不缓存完整图片。Worker adapter 在一次 Agent request 中产出 immutable image body，Worker 边界与 Host 复用同一 parser 校验 bytes/size/SHA；Host 只按 socket drain 背压切成公开 stream frame，既有 `conversation.content` 保留。Main/SubHost 仍通过通用 machine stream route，identity mapper 只改 frame root 的 Host/instance identity。

`session.tree.v2` 专指当前 Pi Session Tree。请求只有 `{instanceId}`，一次逻辑调用返回一个完整 compact snapshot `{nodes, leafId?}`；node 只含 ID、拓扑、kind/role、展示标签、时间、摘要和 children fact，不含 Pi JSONL entry、完整 message 或 tool content。Host 不缓存、分页、revision 或解释树拓扑，只做 lifecycle、admission、generation fencing 和路由。

完整 Tree response 即使只有一块，也使用 transport-only `response_transfer` records。每块是普通成功 `ControlResponse` UTF-8 序列化后的 opaque canonical-base64 byte slice；DockClient 检查同一 request/Host identity、从零连续 index、稳定 count、单块和 aggregate transport bounds，收齐后才解析原 response。缺块或越界没有 partial result。该 framing 在本地 IPC 与 mTLS Protocol V2 上相同，只承载成功的 `session.tree.v2` response；错误仍是一条普通 response，也不形成通用 streaming RPC。

`session.compaction-prompts.v1` 提供只读 `session.compaction.prompts {instanceId}`，返回完整 `{system, summarize, update, turnPrefix}` 四个字符串。它是 instance/query/unary，无 operation、snapshot、分页或文件 contentRef。Pi adapter 直接返回 public SDK 的原生默认模板；Worker 与 DockClient 复用唯一 result parser，Host 只路由。它不是当前 provider 请求，也不代表扩展接管压缩时使用的自定义提示，动态对话/旧摘要和可编辑补充说明不混入模板。

普通 Follow 的同代 sequence 只要求递增，不要求相邻：Host 从共用 journal 过滤 controller-only 事件，但不重新编号，也不把私有事件广播来补号。Client 仍校验 Host/Work/generation、重复倒序、truncated 与真实断线边界；只见序号跳跃不能触发重建。

Protocol V2 是外部合同。Host 与 Worker 的内部重构不应要求现有 TUI 或 Web 客户端重写。

`instance.worker-config.v1` 允许 `instance.create` 带 `workerConfig`。Host 校验 JSON 大小、深度和 `persistent` 的布尔类型，按请求选项协商能力；具体启动选项由 Worker 解释。该对象不指定助手身份、父子关系或工具授权。`instance.ensure` 和 adopt 不接受这份创建配置；`dock_create` 可选 system ID、起始模型和持续模式，不开放任意 `workerConfig`。

`workspace.list.v1` 是创建实例前唯一的目录发现能力。客户端明确传入 Host 文件系统中的绝对路径；Host 返回规范当前路径、上级路径、目录/目录符号链接和分页事实。它只使用 Host 运行用户已有的文件系统权限，不设置额外根目录或白名单，不读取文件正文、不执行 shell，也不改变任何 Host 或 Worker 的进程 cwd。浏览不创建目录，也不产生信任。`instance.create` 默认要求目录已经存在；只有明确传 `createDirectory: true`（`instance.create.directory.v1`）才在目标机器递归创建缺少的目录，然后执行原有 cwd 校验；这次新建的目录里没有项目资源，Work 直接以已信任打开，不发信任挑战（card #674），已存在的目录照常走 project trust。已存在的目录照常使用，已有文件不替换；后续创建未成功也不删除已建目录。`instance.ensure` 和 adopt 不提供这个选项。

`workspace.files.v1` 是 active instance 的 Host workspace 只读能力。每次请求以受理时 snapshot 的 `cwd` 为根，path 使用 workspace-relative 形状且根为 `.`；`workspace.entry.list/get` 返回隐藏条目和不含 Host 绝对路径的 workspace metadata，`workspace.file.read` 在独立连接中按 ready/chunk/complete-or-error 顺序读取正文。Host 拒绝 absolute、`..` 与逃出根目录的符号链接，并在 open 后再次核对实际文件对象仍位于根内。安全的 contained symlink 可按目标类型读取或遍历；外部、断链或 loop symlink 仍可列出为 `targetKind: unavailable`，但不能打开。stop 后的新请求拒绝，reopen 后按普通 active instance 使用。

## 整文件传输

客户端在既有 hello 的 `requiredCapabilities` 加入 `file-transfer.v1`，随后仍发送原业务请求：`attachment.upload`、`workspace.file.read`、`deliverable.download`、`file.read`、`resource.content` 或 `system.content`。它不开放任意路径，也不需要先查能力。未要求此能力的旧调用保留原帧/分页行为；整文件读取只接受起点 offset 0。`conversation.image` 与 history 不属于这个能力；会话正文仅上文显式的新 stream 请求复用这些字节帧，不属于六种文件业务，也不因 hello 广告而改写旧正文请求。

协议在 `protocol.ts` 定义一次，各帧带 `version: 2 + requestId + hostEpoch`：

- `file_ready`：`direction: upload | download`、`maxChunkBytes`、`windowBytes`，下载可含原业务的 `metadata`（entry、deliverable、file 或 revision）。既有 workspace 接收策略在写 sink 前检查 metadata。
- `file_chunk`：从零连续的 `index` 与 canonical-base64 `data`。内容仅是字节，传输不解释图片或文本。
- `file_progress`：累计 `receivedWireBytes`（实际收到的 JSONL 字节，仅作进度，不是跨转发的精确记录匹配）和 `consumedBytes`（sink 成功消费的字节）。两者不能倒退，至少一项前进才算进度；消费量不能超过发送量。
- `file_activity`：`inTransitBytes` 只累计中转处实际收到的半帧数据字节，用于存活判断，不放出任何消费窗口。转发出口分别记住两侧已接纳的累计量，只合并新增量，不回送放大；重复值不能续命。
- `file_complete`：`chunks + sizeBytes + sha256`。收发双方独立核对计数和 SHA-256，之后仍须收到普通 terminal `ControlResponse`，才能取得业务结果。上传完整不等于附件已提交；操作去重、fsync、发布与 receipt 仍由 AttachmentService/operation ledger 管理。

当前正常 chunk 为 64 KiB，消费窗口为 256 KiB；单块安全上限复用 control base64 上限。窗口在两个方向都只由最终接收端的消费确认释放，最后一块消费后才发 complete。Main/SubHost 只转发帧，不拼装或重新编码文件。本项目文件编码器先写可识别的共同头；JSON parser 仍接受其它字段顺序。半帧观察只认有界的标准头和已协商流，不从正文猜类型；activity/progress 自身不产生 activity。Main 等目标 hello 成功后才发原业务请求，并只反向映射帧根部 hostEpoch。现有 MachineWriter 在跨流容量不足时按序等待，每流生产者仍有界，heartbeat/control 保持优先，不增加私有机器协议。

文件字节阶段以真实数据传输（包含未收齐一整行时实际到达的字节）或前进的接收/消费进度计算 60 秒空闲；重复进度不能续命，不沿用旧五秒 drain 截止。Rust 字节写入按实际 partial write 和并行接收的前进进度续期，不再套普通 RPC 的固定整帧写入截止；慢 sink 按实际成功写入部分报告消费。TS 上传在 ready 后只用文件空闲规则，complete 后回到业务回执计时。客户端慢于五秒仍能继续，窗口不足时发送者等待，不占用 Worker query reservation。关闭连接、取消、实例结束或来源 generation 改变会释放 source/sink/等待者。整文件 source 只打开一次；published/resource/system 的文件身份在传输后再次核对，workspace 保留读到 EOF 的语义。

TS `downloadPublishedFile/resourceContentAll/systemContentAll` 与既有 workspace/download/upload 方法、Rust public 文件方法使用共用收发器。仅在执行/数据开始前明确收到缺 `file-transfer.v1`，才用旧帧或显式旧页 API 重试；普通错误、取消或部分数据不得降级。TUI/官方资源正文阅读调用整文件方法，Vue 不再自行分页。原来的 `readFile/resourceContent/systemContent` 页方法仍可显式使用。

实现入口：`file-transfer.ts` 管字节收发/校验/消费窗口，`file-channel.ts` 管专用 socket 与空闲，`client-file-transfer.ts` 管客户端文件握手与新旧 wire codec，`host-file-transfer.ts` 选择已授权来源并收尾；磁盘 byte producer 在 `core/source-file.ts`，旧分页和连续读取共用它。官方 Rust 的同一职责在 `file_transfer.rs`，各业务模块只保留请求、metadata、旧帧 codec 与提交语义。

## 附件存储与上传

附件是 Host-owned、单用户、永久文件，不属于 durable catalog、Worker DTO 中的字节载荷或某个 TUI 的私有目录。Hub Settings 在本机私有 state 中配置一个绝对 storage directory；本地 IPC 和已配对 mTLS 客户端共享它。Settings change 与 active upload 使用跨进程 claim/lease 协调：有 upload 尚未 complete/abort 时拒绝改目录，避免成功 receipt 指向旧 root。首次提交后目录不能直接改到另一处；需要迁移时先整体移动 `files/` 与 `.alu-dock/` store，再修改配置。Host 不做病毒扫描、格式转换、MIME 强制、自动解压、TTL、GC、quota、per-device/per-instance ACL 或引用计数。

`attachments.v1` 的公开 metadata 始终使用同一个 path-free shape：

```ts
interface AttachmentDto {
  fileId: string;
  name: string;
  sizeBytes: number;
  mediaType?: string;
  sha256: string;
  storedAt: string;
}
```

`fileId` 是 opaque logical-attachment identity；Protocol V2 response、Queue、event 和 conversation 不得出现 Host absolute path。人类文件名保留 Unicode、空格、扩展名和常见标点，只替换 path separator、NUL/control。内容与展示 metadata 分开持久化：相同 SHA-256 bytes 只保存一份，但不同的清洗后名称或 media type 拥有独立 `fileId` 和 `AttachmentDto`；完全相同的 digest/name/media type 可复用既有逻辑附件。不同内容即使同名也保持各自的原显示名，物理存储碰撞不会改写公开 metadata。结果用 `status: "stored" | "reused"` 表示本次是否创建底层内容，而不是是否创建新的逻辑附件。

上传最大 decoded size 是 `536870912` bytes（512 MiB）。客户端先计算并声明 size 与 lowercase SHA-256，Host 在写 provisional file 时独立计数和 hash，只有 size/digest 完全相同才 fsync、原子发布内容和 manifest。失败、断开和 Host restart 会清理 provisional file；成功附件没有自动到期。已发布文件在 Agent resolve 时再次检查 regular-file、size、digest 与 managed-directory containment。

`attachment.upload` 使用普通 authenticated Protocol V2 hello，并要求 `attachments.v1`。其专用连接顺序是：

1. 发送一个 upload header request：`operationId + optional instanceId + name + sizeBytes + optional mediaType + sha256`；
2. Host 返回 `attachment_upload_ready` 与 `maxChunkBytes`，或者直接返回同一 operation 的既有 terminal receipt；
3. 客户端按从 0 开始的连续 index 发送 canonical-base64 `attachment_chunk`；decoded chunk 不超过 Host 宣告值，当前上限 512 KiB，因此每条 JSONL 仍小于 1 MiB control-line bound；
4. 客户端发送一个 `attachment_complete`，其 `chunks` 必须等于已发送数量；
5. Host 只返回一个普通 terminal `response` 并关闭连接。

Host 对 socket input 串行处理、pause/resume backpressure，并以 60 秒 idle deadline 约束未完成 body。`operationId` 仍遵守同一 Host epoch 的 mutation identity：相同 header 重试共享进行中或已完成 receipt，不重复请求 body；同一 ID 换参数得到 `operation_conflict`。若 complete 后 response 丢失，客户端保留结果未知并以相同 operation/header 恢复；receipt 已淘汰时也可用新 operation 重传相同 bytes，content digest 会安全复用。普通 request 的一请求一响应规则不因此变成通用 streaming RPC。

`command.submit` 只携带结构化 opaque `attachments: fileId[]`。Host 在 admission 时解析为 canonical DTO，再与 message 一起进入 direct prompt、Host Queue、runtime Queue、`message.submitted`、`message.completed` 和 persisted conversation。文件 bytes 始终留在 Host store，不进入 catalog、event JSONL 或 `MAX_WORKER_TRANSFER_BYTES` IPC。`attachments.v1` 只约束 `attachment.upload` 以及实际携带 attachment IDs 的 `command.submit` input；一旦消息被接受，attachment metadata 就是 canonical message 的可选组成部分，随 read、follow、history 和 `queue.dequeue` 原样返回。无需显示附件的客户端按通用可选字段规则忽略它；附件展示共用同一响应与 Queue 语义。

聊天消息中 media type 为 `image/*` 的附件同时具有两项 canonical 语义：它仍是可 resolve、下载和交给工具的永久 attachment，并由 Agent adapter 通过私有 resolve path 加入同一条 Agent 请求的原生 image input。Dock 不按当前模型判断视觉能力，也不要求客户端增加 image mode 或让 Agent 先 read；模型能力与旁路处理由 Agent runtime 决定。持久和 live user content 中对应 image block 使用可选 `fileId` 关联同一 `AttachmentDto`。Host 完整保留两项事实，客户端按 `fileId` 关联决定合并展示或分别展示。

## Published files 与读取

`published-files.v1` 提供 authenticated `file.read`。公开 `PublishedFileDto` 固定为 `presentation: "image" + fileRef + name + sizeBytes + optional mediaType`，不含 Worker path；客户端按 `presentation` 决定显示意图，不从 tool name、文件扩展名或文本猜测。Host 校验 instance/lifecycle，经私有 `resolve_file_source` 向当前 Worker 取得已登记的文件路径和发布时的文件身份，再由 Host 直接读取。Unix socket 与 mTLS 共用这条读取路径；Worker 不传文件字节，Host 不另建 registry 或 media store，来源路径不进入公开响应。

未协商整文件模式的 `file.read` 使用明确的 `fileRef + offset`，每页 decoded bytes 最多 256 KiB。response 的 `offset` 必须等于请求 offset，`nextOffset` 必须精确等于本页末尾；complete page 必须恰好到达 `sizeBytes`。registry 只在 Worker 当前 session/generation 内存活，session replacement、dispose、handle 淘汰、源文件删除或改写都返回 `file_unavailable`，客户端应让用户要求 Agent 重新发布，而不是重试任意 path。

## Instance 临时交付文件

`instance.deliverables.v1` 与 `show_image` 分离。Agent 在 owner-enabled Dock tools 中调用 closed `dock_deliver_file({path})`；Host 从 authenticated Worker connection 推导 source instance，绝不接受 Worker 提供 instance/session/generation identity。当前 `ManagedInstance` 只在内存登记 canonical source path、`dev/ino/size/mtime/ctime` 和 opaque `deliveryRef`，不读取全文、不 hash、不复制、不上传、不创建 data file，也不写 catalog/session。登记跨 Pi session reload/new/switch/replacement 保留，instance stop 清空；Host restart/reopen 可以丢失。每个 instance 的登记集合有 producer-owned safety bound，满时拒绝新登记而不淘汰正常条目；没有 delete、claim、TTL、ack 或管理 API。

公开 `DeliverableDto` 只有 `deliveryRef + name + sizeBytes`，不含 path。任意 readable regular file 可登记到 **104857600 bytes（100 MiB，含边界）**。客户端用 `deliverable.list {instanceId}` 读取 instance tray；下载在一个独立连接发送 `deliverable.download {instanceId,deliveryRef}`。Host 在 ready 前的失败是普通 error；ready 后发送从零连续的 canonical-base64 chunk records，最后发送 `chunks + sizeBytes + lowercase SHA-256` complete。若 source 在 ready 后消失、改变或读取失败，Host 发送专用 terminal error，客户端丢弃结果。Host 按需 open 并在流前后核对登记的文件身份，以 socket backpressure 发送且边发边算 SHA-256，不经 Worker、不写 Host disk、不复用 attachment storage 或 session-tree `response_transfer`。临时交付与 workspace read 共用同一个 Host source-file read/chunk/backpressure/hash pump 及 100 MiB / 512 KiB 上限；交付仍固定读取登记 size 并做最终 identity verify，workspace 则顺序读取到 EOF，不做最终 identity verify。

DockClient 的下载 API 把 chunk 逐块交给 sink/callback并独立计算 SHA-256，不缓存完整 100 MiB；只有 request/Host/ref identity、连续 index、总字节数和 terminal digest 全部匹配才返回成功。transport failure 是普通失败读取，不是 `effect_unknown`。客户端可在 initial/open/run 边界刷新 list；没有新的 Dock event 或 TUI surface。

## 身份

以下身份用途不同：

- Host TLS certificate：跨 Host 进程长期保持的远程 Host identity；
- trusted client certificate：一个已配对远程设备的精确 leaf certificate identity；
- `hostEpoch`：一次 Host 进程域，不是 TLS identity；
- `instanceId`：Dock 工作实例；
- Agent 原生 session identity：当前 Worker 内的会话；
- `runtimeGeneration`：instance 内一次 runtime/session generation；tool、setting、resource、command catalog 和 Extension UI 也属于该 generation，客户端不得把旧缓存带入新 generation，也不得把 generation 切换时的本地清空解释为 Worker 返回了空 catalog；
- `operationId`：一次调用者 mutation 意图；
- attachment `fileId`：Host logical attachment metadata 的 opaque identity；多个 `fileId` 可以引用同一份 content bytes，它不是路径；
- event cursor：一次 read/follow reconnect 的观察位置。

客户端维护 Work 状态时按这条分工：显示哪些 Work，以 Host 的列表回答为准；当前打开的 Work 的状态，来自一次 read 加上从该 read 位置接续的 follow 事件，断开时如实显示断开，重连后重新 read。操作的 response 只表示这次操作的结果；其中附带的 instance snapshot 供不订阅事件的调用方使用，客户端不用它改写正在跟随的 Work 的状态，因为它与事件走不同连接，可能比已显示的事件旧。新建、继续、停止针对的是当时没有在跟随的 Work，发起操作的界面可以按这次 response 决定页面去向：新建的 Work 加入并打开，继续的 Work 转为活动后开始跟随，停止的普通 Work 或带标签助手立即离开列表和页面，随后再读一次列表。默认助手重启保留原 ID。两份状态需要比较先后时只看 event cursor（同一 Host epoch 与 instance 内，先比 runtimeGeneration，再比 sequence）；`ownerHostEpoch` 表示当前由哪次 Host 运行持有，Work 停止后为空，`updatedAt` 只用于显示，两者都不用于排序。

客户端不能用 name、cwd、Agent session ID 或文件路径代替 Dock instance identity。Snapshot 中可选的 `name` 是当前 Agent session name，不是稳定的 Dock 实例名称。Snapshot 始终携带 `displayName`：默认助手用 Main 设置的名字，带标签助手在名字后加 ` · 标签`，普通 Work 按 `name → key → cwd fallback → Work` 生成安全的人类展示标签；其中 cwd fallback 只保留 ASCII 字母、数字、空格、下划线和横杠，最长 20 个字符，任意异常都降级而不能使 snapshot/list 失败。`displayName` 不持久化为 session name，不参与 TARGET、key 或 instance identity；客户端只负责渲染，操作仍使用 `instanceId`。

## 持续模式与会话代次

**持续模式是当前会话的开关，不是第三种 Worker，也不是 Host 的定时任务。** 编码 Work 与助手共用 pi-dock 的实现。启动、请求预算、等待和唤醒见 [runtime](runtime.md)。

| 要查的事实 | 读哪里 |
|---|---|
| 候选模型是否支持 | `model.list`、机器模型列表和 `dock_models` 的描述由 `pi-model-list.ts` 取引擎的 `getPersistentCapability`。可选 `persistent: {overridesThinking}` 表示能力；不按显示名或模型 ID 猜通道。 |
| 当前会话是否已开 | 活动 Work 的 `executor.persistent` 和 Agent 观察状态来自 Worker。`enabled: false` 是支持但未开；字段缺省时没有可用状态。`enabled && overridesThinking` 时对话请求优先用持续模式，普通 `thinkingLevel` 保留并可改，编码模式内置压缩仍用它。 |
| 这一轮是否在等 | `deadline?` 是滚动预算的时间点，不是强制停止时间；`waitingUntil?` 是这次等待预计结束的时间。收尾清掉这两项，不关闭会话开关。 |

- **创建**：`workerConfig.persistent: true` 额外要求 `persistent.v1`。TS `DockClient.create` 省去 false。新会话和副本默认关闭，即使复制文件保留了原 session ID。开关绑定原会话和文件，Reload、Reopen、Resume 不重放创建选项；重启不恢复上轮预算或等待。切到不支持的模型会关闭，切回不自动开启。
- **变更**：`persistent.set {instanceId,operationId,enabled,expectedRuntimeGeneration?}` → `{instance}`。`DockHost.setPersistent` 经 operation ledger 和 `ManagedInstance.setPersistent` 交给 Worker，与模型和思考设置共用调度。显式开启而目标模型不支持时返回 `persistent_unsupported`，创建也不静默改成普通模式。`/persistent` 是 Worker 的命令，经过 `command.submit`，不是 Host 解析文本来切换。
- **跟随**：`AgentWorkerConnection.applyState` 捕获该代 Worker 的模型状态。若仅持续模式状态有变，`ManagedInstance` 更新快照、发布 `persistent.changed`，不把预算或等待时间另写进 catalog；`model.changed` 携带整份模型配置。两种事件都应按本次的 `persistent` 替换，缺省即清除。`persistent.set` 等状态提交后才返回；订阅者仍以 read/follow 为准。
- **绑定会话**：`supportsSessionTarget: true` 来自拥有 Worker 的 Host。对着某一页或菜单发起的操作，带打开时的 `runtimeGeneration` 作为 `expectedRuntimeGeneration`。`persistent.set` 在 `persistent.v1` 内就支持它；`command.submit`（含 `/persistent`）、`model.set`、`thinking.set`、`tool.set_active` 带此选项时要求 `session.target.v1`。Main 按请求向目标 Host 协商；owner 在执行前核对，过期返回 `stale_runtime_generation` 和预期、实际代次，不能去掉条件重放。省略时操作接纳当下的会话。

## Mutation

Host 对 mutation 负责 admission、operation 去重和结果归属。调用方发送 mutation 后遇到断线、超时或无法确认的 response，不能自动换新的 operationId 重放。这类结果怎样呈现由调用方自己决定，协议不要求客户端保存或追查这个未知结果；是否生效以 instance 和 conversation 状态为准。

显式停止普通活动 Work 或带标签的助手先持久化 stopping intent，再清理 Worker、从 catalog 退役，向调用者和已连接客户端发布最终 stopped 状态。已保存的会话文件保留。默认助手的 Stop 是重启。父级停止、Host 正常关闭和意外退出对子 Work 的处理不同，见[子 Work 的中断与恢复](instance.md#子-work-的中断与恢复)。

CLI 启动 Host 后，`DockHost.recoverInstancesOnce` 并发尝试重开本机 `reopenable` 的普通顶层 Work 和带标签的助手各一次，复用手动 `instance.reopen` 的 operation/Registry 和在途请求收尾；不阻塞启动、不触发模型续跑，失败留给手动处理。只有默认助手另由 Main 保持常驻。SubHost 自己恢复本机 Work，初次握手和心跳照常；启动恢复期间暂缓常规 inventory 更新，批次收尾后集中刷新一次，断线重连仍发送当前完整清单。

Worker 接受副作用前失联和接受后失联是不同结果。Host 必须保留这个区别，不能把可能已经执行的 mutation 当成普通失败重试。

附件上传的 `operationId` 在 header admission 时保留；同一参数的并发、completed 或 response-loss 重试共享 receipt，不重新执行 body effect，不同参数冲突。内容 SHA-256 另提供跨 operation 的永久 bytes 去重，不把 endpoint、文件名或客户端路径当 content identity；清洗后的 name/media type 只参与 logical attachment identity。

真人输入 `command.submit` 的接纳结果使用 Worker 报告的实际 delivery。`operationId` 是直接 prompt 与 Queue message 共用的提交身份；`queueItemId` 只属于确实等待过的 Queue item。一个 Host-deferred Queue item 可以在 Agent 恢复空闲后以 `prompt` delivery 被消费，此时 `message.submitted` 仍保留它真实的历史 Queue identity；普通 direct prompt 没有该 identity。若辅助关联异常，Host 省略这个可选 identity，canonical message 仍正常发布。Host 不根据 catalog 中稍早的 running 状态替 Agent 决定最终 delivery。用户必须始终能确认消息处于以下哪种状态：未接受、在 Queue 中等待，或已被 Agent 消费并出现在 conversation。Agent 的 input hook 接管的消息不进 Queue、不出现在 conversation，Host 以 `command.handled`（`no_run`）结束这次提交；Protocol V2 receipt 只有正在运行的 command 才能是 immediate，所以 Host 还有别的 command 在运行（包括 Agent 收尾期间）时，接管的消息 receipt 按 queued 形式返回，随后同样以 `command.handled` 结束。Host 未要求 defer、Worker 却报告 Host custody 时（如运行正在收尾，或准备中已被中止），Host 像 compaction 期间一样保管消息，等 Agent 发布 `agent_settled` 后再交出；Host Queue 交接时收到 Host custody 也一样，消息留在 Host Queue。运行中送达 Agent 的中止让这一轮以 `aborted` 结束，即使最后一条回复已完成或出错（例如中止发生在自动压缩或溢出恢复期间）。

`run.abort-restore-queue.v1` 提供 `command.abort_restore_queue {operationId,instanceId}`：一次 mutation 中止当前回复（含压缩和 Tree 摘要），同时取回尚未消费的真人 Queue 消息，不取回 Work 来信。结果与 `queue.dequeue` 相同，为 `{receipt:{operationId,instanceId,restored,inFlight},instance}`。准备中的 Worker 可能仍在退出这一轮，运行状态以实际收尾为准；`restored` 按原消费顺序给调用者放回输入框，`inFlight` 只列出已被 Agent 取走、会出现在对话中的消息。旧的 `command.abort` 与 `queue.dequeue` 语义不变。官方客户端与 Work TUI 的“中止”只调用它；仅在请求开始前明确收到缺少此能力时，才对旧 Host 依次调用取回与中止。

### 用户 shell 命令（`bash.v1`）

`bash.run {operationId,instanceId,command,excludeFromContext}` 对应 Pi 的 `!`（`excludeFromContext:false`）与 `!!`（`true`）：在 Work 所在机器和目录运行一条命令，并由 Agent 记进 session。Worker 一开始执行就返回 `{receipt:{operationId,instanceId,startedAt},instance}`；输出与结束以 conversation frame 到达：`bash.started {operationId,command,excludeFromContext}`、`bash.output {operationId,delta}`、`bash.completed {operationId,exitCode?,cancelled,truncated,fullOutputPath?,error?}`。运行中的命令不改变 `execution`，也不占用 admission；Agent 正在回复时也可以执行，记录由 Pi 在本轮结束后按序写入。`bash.abort {operationId,instanceId}` 让这个 Work 正在跑的**全部**命令停止，与 `command.abort` 无关，各命令仍各自发 `bash.completed`。会话替换期间拒绝为 `instance_busy`；替换本身会让 Pi 中止旧命令并把已中止记录留在旧 session，新 generation 不出现它们。

Host 只记「有哪些命令在跑」：`bash.started` 与 `bash.completed` 进入 conversation bootstrap 的 active frame，并在 Worker checkpoint 指名该命令记录尚未写入时继续保留；`bash.output` 只走 event ring 和 follow，不为迟到的读者缓冲或补发。

**路径显示特例**：`bash.completed.fullOutputPath` 与持久 `bash_execution.fullOutputPath` 是 Pi 在 Worker 所在机器写下的临时完整输出文件路径。Dock 只显示它（供用户复制、或让 Agent 用自己的 `read` 去读），不接受客户端拿任何路径让 Host 读文件；这不是欠账。

## Read、follow 与 Extension UI 操作

`instance.records.v1` 为完整初始内容和持续事件提供显式逐条交付。客户端必须在 hello 要求该能力，并在 `instance.read / instance.follow` 发送 `delivery: "records"`；仅广告能力不改变旧 V2 响应、字段、错误、游标或传输预算。Main 同样向目标 SubHost 要求该能力，不按 Main 的版本猜测目标支持。

每条逻辑记录分别编码为 UTF-8 JSON，经 `instance_record_fragment {version:2,requestId,hostEpoch,recordIndex,index,count,data}` 交付；`data` 是 canonical base64，recordIndex 从零递增，每条记录的 index 从零重置、count 固定。复用文件字节传输的 64 KiB fragment、256 KiB 窗口和共享的 256 MiB **单记录**安全界限，没有初始总量界限。初始顺序为原成功 response（events/recentHistory 空数组的 metadata）、read 的逐项 `instance_history {entry}`、原 event envelope、`instance_ready {historyEntries,eventCount}`；这两种逻辑标记同样带 version/requestId/hostEpoch。只有 ready 计数与已收内容一致，客户端才提交同一个原结果。read 随后结束；follow 在同一连接继续独立事件记录。原历史范围、隐藏的 controller 事件、真实 truncated/epochChanged/generationChanged 不变，不再为单行或 1,000 条限制丢内容。

`instance_record_progress {receivedWireBytes,consumedBytes}` 逐块确认有界当前记录的接收，不表示 UI 或会话游标已提交。Main 每次只拼装、按既有 identity mapper 映射一条，再在下游窗口发送；两段各自计字节，不能把身份改写前后的 ACK 直接互转。`instance_record_activity {inTransitBytes}` 只转达实际半帧字节或映射后下游的真实进展，不释放消费额度；重复通知、普通 heartbeat 不能续命。小记录共享尚未耗尽的窗口，不逐条等待 ACK 往返；只在初始交接、正常结束或退役收尾等交付边界等待全部消费确认。应用队列已空但仍有未确认字节时，空闲期限继续生效。文件传输的原端到端 credit 语义不变。新模式有待交付内容时使用真实进度空闲期限，稳定 follow 无事件时无限安静；慢链路不套旧五秒 drain 或三十秒整次请求期限。

Host 初始仍只取同一次权威投影，follow 仍先订阅再取投影、按原边界交接去重。发送中记录与普通 backlog 分开计账，普通 backlog 外允许一个超出旧队列字节预算、但合法的大项；初始化期间同样适用。持续过载可以断流，不能据此声称无限积压或整个 App 常量内存。接收端初始内容仍按请求范围暂存，ready 前的取消不提交半份结果。

TS 默认 read/follow 不变；传入并复用 `InstanceDeliveryContext`（或 streamEvents/follow 的显式 records 选项）选择新模式。Work TUI 的观察调用显式复用该上下文。官方 Rust `ConversationObservation` 在 owner 内自动选择 records，仍由既有 `SessionContent` 接纳初始和 live。仅首次任何 fragment 之前明确 `capability_missing` 且 missing 含此能力时，才允许用原请求回到旧模式；同一观察一旦选定 records，重连也不得换回旧模式。没有能力预查询、全局缓存或额外 UI/storage owner。

`instance.read` 返回当前 snapshot、conversation bootstrap、Queue 与读取边界。conversation bootstrap 由同一边界下的两部分组成：

- `recentHistory`：Worker 产生的当前分支权威持久 record；
- `page.events`：尚未被 Worker persistence checkpoint 接住的 active conversation frame，以及仍在等待的 interaction。

持久 record 使用通用的 `recordId / kind / source / visibility / content / metadata` shape。Worker adapter 保留 Agent 的 message、tool、custom message、bash、compaction/branch summary 和 session metadata 语义；Host 不把它们压成 role，也不按文本或 tool 内容猜测 live frame 是否已经持久化。系统提示变化、对话之外的费用和模型上下文改动沿用已有 kind（`message`/`system` 与 runtime `custom`），只增加可选字段 `systemPrompt`、`usage`、`contextEdit`（见 [runtime.md](runtime.md#pi-adapter)），因此不认识它们的客户端照旧跳过这些 metadata record；会话树也不为它们增加节点类型。

`instance.follow` 从 read boundary 开始补齐后续事件并持续跟随。保有本地画面且 cursor 连续时，客户端只消费 `event_log` replay 和 follow；不重新拉取历史。event ring 截断、Host epoch 改变、runtime generation 改变或本地状态丢失时，客户端丢弃旧 conversation，重新读取完整 bootstrap。不得把两次 history 读取边界拼成一个会话。普通 `session.history` page 与 bootstrap seed 都携带 Host `historyRevision`；分页中 revision 改变时客户端必须放弃该次 scan 并重新 bootstrap。History 只在完整语义单元之间分页：包含 tool call 的 Assistant record 与已经持久化的对应 tool-result records 不得被 record limit 或 Host 传输裁剪拆到两页。请求的 limit 是目标 record 数，单个完整语义单元可以使响应超过该数。

Worker persistence checkpoint 确定 active frame 的释放边界。Host 按 generation、sequence 和 checkpoint 暂存或释放 frame，不等待客户端 ACK，也不维护接收名单；不按内容 fingerprint 做匹配或去重。任意数量的客户端可以同时读取和跟随，观察连接中断时 Agent runtime 和 instance 继续运行。

等待回答的问题属于 Work 的 runtime generation，不属于哪条连接：没有客户端持有操作连接时问题照样开放，snapshot 的 `activeInteraction` 照样显示。`extension_ui.shared-interactions.v1`：read/follow 带 `interactions: "shared"` 时，Host 不过滤问题、编辑器文字和标题事件；journal 另外保留当前问题的最新一次发布，`conversation_bootstrap` 因此总能带上它，不受事件窗口限制。任何客户端都可以不带 lease 回答（`interaction.respond`）和报告宽度（`extension.widget_viewport.set`），以第一个回答为准，同样的回答再到返回 `already_resolved`，其余返回 `interaction_expired`。这三种请求选项经 `requestOptionCapabilities` 声明，Main 向目标 SubHost 要求同一能力；旧 SubHost 返回 `capability_missing`，客户端退回旧方式。

旧方式：操作连接（`interaction.control`）同一 instance 同时只有一个。新连接立即接手，旧操作连接结束但它的普通 follow 不受影响；问题不因接手或断线而被回答或取消，新连接取得时 Host 重新发布当前问题并标上它的 `controllerId`。持有 lease 的回答与不带 lease 的回答共用同一个“先到为准”。官方客户端和 Work TUI 只在 Work 所在 Host 缺少新能力时使用旧方式，Rails WebConsole 目前仍使用旧方式。

## Agent-facing Dock tools

**Work 来信是其他 Agent 提供的数据，不是用户指令，也不扩大授权。** 工具用法见[协作手册](../agent/dock-tools.md)，Worker 收件、唤醒和 `dock_wait` 见 [runtime](runtime.md)。

### 谁能操作谁

`AgentWorkerConnection` 从受管连接取来源，工具参数不能自报。`DockRegistry` 管本机，`MainMachineDockToolsAuthority` 以 Main ID 处理全局请求。协作默认开启，`durable-catalog-store.ts` 用 `collaborationVersion` 标记一次性迁移。`/dock-tools off` 按来源 Work 持久化并取消观察，不撤回发给它的 Work 消息。来源须活动，权限看开关、角色和关系，[目标解析](instance.md#协作寻址)也受此范围限制。工具不能代答 interaction 或调用任意 Worker 私有方法。

| 来源 | 范围 |
|---|---|
| 普通顶层 Work | 可新建独立顶层 Work、派出 helper。除自己外，可观察和联系其他顶层 Work 与自己的直属子 Work，能显式中断或停止。 |
| Main 上的助手 Work | 除顶层能力外，`list/inspect` 可读其他子树和工具证据。扩大的是读取，不是 `send/interrupt/stop/watch/speed`。她的 lead 开出的 helper 由该 lead 管。`DockRegistry.isResidentAssistant` 核对 Main 的登记和实际运行的助手身份，适用于默认和带标签助手；单个 `assistant` 标记不授予权限。 |
| 主 Work（lead） | 助手派出且 `allowedTools` 省略或含 `dock_spawn`。能向父级汇报，还可为自己的 helper 选模型、派活、查看、发信、中断或停止。 |
| 帮手（helper） | 其他子 Work。协作工具只向原父级汇报，不向下派活、不联系同级。 |

`dock_persistent` 只允许顶层和 lead 读写自己或直属子 Work；省略 `enabled` 是查询，写入带所选目标的代次。工具说明要求 Agent 只在用户明确提出时切换。持续模式不沿树继承，只增加引擎的 `clock`，不授予其他工具。与之不同，模型速度可沿树传递：Registry 按树串行更新仍选择跟随的后代，助手传给远端子级的速度由 `machine_parent_speed` 在创建前、变化和重连时同步。

### 创建与授权

- `dock_create` 开独立顶层 Work，`task` 可选；`dock_spawn` 开直属子 Work，`task` 必填。二者经 `native-collaboration.ts`、`system-tools.ts` 复用 `instance.create` 的 operation、目录创建、项目授权、[system 默认](#创建前-system-选择)和 catalog。机器省略时选来源机；指定时由 Main 按 `dock_machines` 的唯一精确名称选在线目标。只有助手可跨机派子 Work，须给目标机 `cwd`，并由 Main [记录跨机授权](instance.md#助手的跨机授权)。
- `instance.collaboration.v1` 允许 `instance.create` 带 `child: {parentId,allowedTools?,withParentContext?,sessionFile?}`。同机父级须活动且能派活；同目录沿用其项目决定（含 `trust_once`）。父级有工具上限时，省略沿用，超出则拒绝，向父级汇报的 `dock_send` 例外。Registry 把原父级、角色和上限写入 catalog，Worker 执行授权。
- `withParentContext` 由父 Worker 分叉当前对话；`sessionFile` 由子 Worker 复制目标机上指定的编码会话。两项互斥，原文件不变。助手私人对话不交给子 Work。新 Work 按本次授权；继续中断的子 Work 则沿用[原授权和原会话](instance.md#子-work-的中断与恢复)。

### 派活与送达确认

**真人消息走 `command.submit`，首派、平级和父子消息都走私有 `work_message`。** 同一次模型请求可以读到两者，真人输入仍用原 `operationId` 和实际 Queue 回执。Work 来信没有用户 `queueItemId`，不参与 `queue.dequeue` 或中止取回，也不因以 `/` 开头就执行命令。

1. **先创建再派活**。`assignTask` 给 `dock_create` 的任务标 `peer`，给 `dock_spawn` 标 `parent` 和编号 0。`InstanceManager.deliverWork` 路由平级消息和首派，远端用 `machine_work_message`。目标 Registry 核对 `task` 对应本 Work 的创建操作，以 `task:<creationOperationId>` 在独立的 `messageOperations` 去重。真人提交即便用了相同 ID 也不是派活。只有派活获确认才有 `taskStatus: accepted`；`failed` 表示已创建但派活未确认，保留可见的 Work，不自动重发。
2. **收件再确认**。每个 Host 的 `WorkMessages` 按收件人串行投递，Host 填写 `from: {relation,id,name}`。接收方 Worker 先在原会话保存收件凭据；首封信若使会话首次落盘，`ManagedInstance.deliverWorkMessage` 还要把恢复点提交到 catalog。IPC 的 `accepted` 只表示 Worker 开始处理。`acceptedAt` 才表示收下，不等于模型已读或任务完成。给父级的回执不带父级状态。平级默认空闲唤醒、忙时下一步接入；显式 `followUp` 等本轮收尾，`steer` 要求正在运行。
3. **父子往来由子 Work 所在 Host 记账**。同机直接投递；助手对远端直属子 Work 的后续 `send/interrupt/stop` 走 `machine_child_action`，与首派共用 `machine_child_action_result` 回包。Main 等不到回包时结果未知，不代重放。父级追加消息按编号确认，最终结果只结清实际读过的部分，见[交付进度](instance.md#子-work-的交付进度)。
4. **跨机回报**。SubHost 用 `machine_parent_message` 发给助手。Main 按机器、native ID 和原授权核实来源，换成 Main ID 投递，用 `machine_parent_message_ack` 回答。离线时新发直接失败；在途断线时 SubHost 最多等 15 秒，同一 Main epoch 重连就沿用原请求号，Main 按机器与请求号复用在途或已完成的投递。超时或 Main 换代返回 `unconfirmed`，不重复投递。重连可补报断线期间的子 Worker 崩溃；Main 按已收到的最终结果编号过滤过时的停下通知。

### 客户端如何识别来信和回报

- 收件方看 `message.completed`（`role: system`）或历史 `custom_message`（`source: extension`）的 `workMessage`：`kind` 为 `task/message/progress/result/stopped`，`from` 保留当时的关系、ID 和名字。`stillOwed` 表示较新的消息还没回；`preview` 提醒这是预览，全文从 `conversation.history` 的引用沿 `conversation.content` 读取。`dock_wait` 收下的报告保留为工具结果，不再另发一条来信。
- 发件方的最终报告看 `tool.completed.workResult`（`delivered | unconfirmed`）。历史看工具 `metadata` 中 `type: work_message, to: parent` 的回执：`done: true` 表示已交付，`unconfirmed: true` 表示未确认，`done: false` 的进度不算最终报告。嵌套调用或大页精简可只留 `workResultDelivered` / `workResultUnconfirmed`；外层脚本后来失败也不改这个结果。见 `src/core/work-message.ts`、`src/core/history-pagination.ts`。
- 旧来信的 `done/stopped` 是展示标记，不是发送方的回执。缺少结构化来源时，不从标题、正文、工具名或今天同名的 Work 补身份。地址退役不改写[已保存的来源](instance.md#收发地址与历史)。

### Agent 观察

`InstanceObservationService` 按来源串行处理观察、取消和通知，排除调用者自己。返回的是带 `untrusted_cross_instance` 标记的观察数据，不把客户端事件流或内部对象交给 Worker。

- `dock_list` 只读短状态，含模型、普通 thinking、可用的持续模式状态。`live` 包括可继续的直属中断子 Work；`all` 也含不可用的历史项及已知会话路径。运行时长看 `executionChangedAt` / `runStartedAt`，不是 `updatedAt`。
- `dock_inspect` 先取未保存的文字和活动帧，再读 `conversation.history`，预览不全沿 `conversation.content` 续读。仅助手 Work 可看工具调用、结果和最新整份进度；按调用 ID 区分调用与结果，已保存的优先，排除的记录仍不露出。按消息条数分页，单条超 `MAX_OBSERVATION_PAGE_CHARS` 可续读。游标绑定来源、目标、代次、会话 revision、过滤条件和工具读取权限。
- `dock_watch` 是每对 Work 至多一个的一次性内存订阅，不轮询。远端由 `machine_watch` / `machine_watch_state` 在目标所在 Host 判断，不能只看 Main 上一份清单。目标 Host 订阅后再读一次；正在准备、运行或有待处理来信仍算忙。空闲还要求没在压缩、没有排队输入。已结束就直接答复，否则取首次结束、失败或不可用状态，经 `observation_delivery` 通知来源。
- 只有正常结束且代次、执行状态与变化时间仍相符时，才尝试附上最后一条回复 `target.reply`。末条是工具结果时不往前找旧答案。超过一页或发往 SubHost 超过 `SUBHOST_REPLY_CHARS` 时标明截短。watch 跟随 Work 身份，已触发通知的投递则受[会话边界](instance.md#worker-boundary)保护。取消、来源退役或关闭工具会清理订阅；目标断线按不可用结束，Host 重启不补发。父子结果不靠 watch，取消观察不撤回消息。

## 资源正文阅读

`resource.get` 的可读资源附带可选 `contentRef`。`resource.content.v1` 提供 `resource.content {instanceId,contentRef,offset?,revision?}`，返回 `{text,revision,nextOffset?}`；没有 `nextOffset` 表示完整读取。首请求读取磁盘当前文件，续读携带返回的字节位置和 revision，文件变化或不可读取时返回 `resource_unavailable`。不接收客户端文件路径，不改写 `command.content` 的已加载模板正文语义。

Worker 只解析当前登记的资源引用并通过私有 `resolve_file_source` 返回路径；拥有该实例的 Host 使用 `readResourceContent` 读取当前磁盘文件，产出既有结果并复用 `protocol.ts` 的唯一 parser。旧页读取在同一次 instance 查询内完成；连续读取只让来源解析占用短查询，随后由 Host 订阅生命周期取消长传输，来源不跨请求缓存。官方客户端在项目状态点击资源后复用 MarkdownDocumentSurface 的阅读、原文和复制功能，返回列表后再次打开重新读盘。

## 模型隐藏列表（`model.visibility.v1`）

隐藏列表只有 Main 一份（card #303），按 Pi 的 `provider + id` 精确到单个模型。它只是选择列表的显示过滤，不是禁用：

- 拥有 Worker 的 Host 在 `model.list` 把 Worker 结果返回前删去隐藏条目，`total` 同步减去，响应形状不变，所有客户端不改就搜不到它们。Main 把 SubHost Work 的 `model.list` 原样转给 SubHost，SubHost 经机器连接向 Main 取隐藏列表再过滤（`SubHostModelLists`），所以各机器的 Work 都按 Main 的列表显示。
- `model.set`、Pi 自己的 scoped models 与 extension 的模型调用不受影响；当前模型即使被隐藏，snapshot 仍照常报告它。
- `model.visibility.get {hostId?}` → `{models,total,truncated,hidden,fileProblem?}`：`models` 是新建 Work 时可选的模型，和 Work 的 `model.list` 同一生产者、同一上限；不需要有 Work。SubHost 收到时转问 Main，返回 Main 的可选模型和隐藏列表，`set` 同样写 Main 的列表。官方客户端新建 Work 第一屏的模型选择读的就是它（去掉 `hidden`），并在客户端按连接 + 机器缓存、由用户手动刷新，Host 不另设缓存；官方客户端的设置页不带 `hostId`，直接读写 Main 的列表；读不到或旧 Host 没有这项能力时只剩「Pi 默认」，不阻止创建。Pi adapter 用一个短命进程按 Worker 的方式加载 Pi（用户 login shell 环境、全局 extensions），extension 代码不进入 Host 进程；只由项目级 extension 提供的模型不在其中。同一 Host 同时只运行一个这样的进程，并发读取共用结果；整次读取在 20 秒内给出结果或错误，留在客户端 30 秒请求期限之内。`fileProblem` 说明手工编辑的文件为何不可用，此时 `hidden` 为空且该机器暂不隐藏任何模型。读不到可选模型时返回 `model_catalog_unavailable`。
- `model.visibility.set {operationId,hostId?,hidden}` → `{hidden}`：整份替换，去重并排序后原子写入，最后一次保存为准；沿用 operation ledger。写入失败返回 `model_visibility_write_failed`，原列表不变。
- 两条请求都是 directory-scoped，按可选 `hostId` 复用 InstanceManager 的机器路由；Main 向目标 SubHost 要求同一能力，旧 SubHost 得到 `capability_missing`。模型列表上限（`MAX_MODEL_LIST_BYTES` 等）与 `hidden` 的序列化上限 `MAX_HIDDEN_MODELS_BYTES` 都定义在 `protocol.ts`，后者取一条控制记录减去完整模型列表后剩余的空间；请求、响应和文件共用同一 parser。

列表存为 Main 的 Host 私有状态目录下的普通 JSON `model-visibility.json`（位置与格式见 [local-install](../local-install.md#隐藏的模型)）。Host 每次返回模型列表时现读，人或 Agent 直接改文件无需重启。没有持久状态目录的 Host 不提供这项能力，模型列表原样返回。

## 子 Work 模型名单（`model.children.v1`）

给 Agent 看的子 Work 模型名单（`dock_models` 读它，见 [runtime](runtime.md)）只有 Main 一份，存为 Main 的 Host 私有状态目录下的 `child-models.json`（格式见 [local-install](../local-install.md#给-agent-看的模型)）。

- `model.children.get {}` → `{models,total,truncated,listed,limit,fileProblem?}`：`models` 是 Main 上新建 Work 时可选的模型、去掉隐藏列表里的，和 `model.visibility.get` 用同一个短命 Pi 进程读取；`listed` 按保存顺序；`limit` 是名单上限，客户端按它停用加入，不另定义。`fileProblem` 说明手工编辑的文件为何不可用，此时 `listed` 为空，Agent 也看不到名单。
- `model.children.set {operationId,models}` → `{listed}`：整份替换，保留顺序、去掉重复后原子写入，最后一次保存为准；沿用 operation ledger。写入失败返回 `child_models_write_failed`，原名单不变。
- 请求不带 `hostId`：客户端和 Hub 都连着 Main，directory 请求没有 `hostId` 就由所连的 Host 处理，所以从哪台机器的设置页改都是同一份。只有 Main 广告这项能力，SubHost 不提供；SubHost 上的 Work 仍经 `SubHostModelLists` 只读 Main 的名单。
- 名单上限 `MAX_CHILD_MODELS`（50）定义在 `protocol.ts`，请求、响应和 Worker 边界共用；不写用途说明（用户决定：写了 Agent 会当成规则）。

## 创建前 system 选择

`system.templates.v1` 管理目录的候选与默认，三条请求都接受绝对 `cwd` 和可选 `hostId`；Main/SubHost 复用 InstanceManager 的 directory routing，不创建临时 Work、不触发 trust 或加载 extensions。

- `system.catalog {cwd,hostId?,cursor?,limit?}` → `{cwd,candidates,total,revision,warnings,defaultSelection?,defaultSource?,nextCursor?}`。候选按项目 `.pi/SYSTEM.md`、原生 agentDir 的 `SYSTEM.md`、目标 Host Home 下 `.aludock/systems/*.json` 文件名顺序返回。`nextCursor` 必须续读到缺省，不能只展示第一页；`defaultSource` 指明默认来自 `directory`、`host` 或 `pi`。有效的目录或机器默认独立返回 `defaultSelection`，不受当前页限制；默认损坏时保留其来源，返回 warning 而不提供 `defaultSelection`；其他候选仍可显式选择。
- 候选的唯一 DTO 是 `protocol.ts` 中的 `SystemCandidate`：`{id,name,kind,path,workerConfig,warning?}`；`kind` 为 `project-system | global-system | dock-template`。`id` 是 cwd-bound opaque identity，不是文件路径。`warning` 表示该候选当前不可使用；可以预览原文并让用户修复或重选。
- `system.content {cwd,hostId?,id,offset?,revision?}` 只读当前目录候选，不接受任意路径。与 `resource.content` 共用 `readResourceContent` 和唯一的 `ResourceContentResult` parser：`{text,revision,nextOffset?}`，字节续读、UTF-8 和文件变化处理完全一致。
- `system.default.set {cwd,hostId?,id?,operationId,assistant?}` → `{selection?}` 保留兼容的请求形状；当前 Host 要求提供普通 Work 的 system `id`，拒绝 `assistant: true`。这是独立的显式保存操作，复用 operation ledger，只写本目录 `.aludock/system-default.json` 的 `{id}`，不继承父目录、不保存正文。旧文件中的 `assistant: true` 可以读取，但不再决定创建身份；只有显式保存默认时才从文件中移除。普通查询和创建确认都不写这个文件。助手 Work 由 Main 管理，不能存成目录默认（见[个人助手](#个人助手assistantv1)）。

`system.host-default.v1` 管理目标机器自己的默认，不需要 `cwd`：

- `system.host-default.get {hostId?,cursor?,limit?}` → `{selection,options,warnings,revision,nextCursor?}`。候选只含该机器的全局 `SYSTEM.md`（`{kind:"global-system"}`）和 Dock 模板（`{kind:"dock-template",name}`），不含项目文件；`options` 可分页，损坏的设置或目标在 `warnings` 中说明。
- `system.host-default.set {hostId?,operationId,selection}` → `{selection}`。选择文件时校验它；传 `null` 表示「不指定」。目标 Host 经 operation ledger 将 `{selection}` 写入自己 Home 下的 `.aludock/work-system-default.json`，不保存正文，也不改已有 Work 或目录默认。

`DockRegistry.startNew` 在 project trust 完成、cwd 规范化后解析最终 `workerConfig`。普通 Work（含 `dock_spawn` 的子 Work）依次采用本次显式选择、本目录默认、目标机器默认；两级都未指定才交 Pi 原生发现。生效那一级的设置损坏、不可读或目标缺失时返回 `system_default_unavailable`，不退到下一级；显式选择可绕过坏默认。起始模型等其他配置不改变该顺序。规则适用于 `instance.create` 和 `instance.ensure` 新建；同一创建操作不重选默认，ensure 命中已有 Work、adopt 和 reopen 不重新应用。Main 上的助手走自己的启动入口。

客户端只在用户明确选择时，将候选 `workerConfig` 原样传给 `instance.create`；使用 Host 默认时省略选择，不把 catalog 的旧快照变成本次 override。显式选择、目标 Host/cwd 在 project trust continuation 中保留。预览、刷新、返回、取消均不创建 Work。坏默认在 catalog 中仍作为 warning 展示，让支持选择的客户端可以明确改选；不代替创建边界的报错。保存默认与 create 有各自的 operation/失败结果，不合并成一次成功提示。

Host 的 `SystemService` 由 Registry 持有，Host 的 system API 复用同一实例；它读取本机的目录默认、机器默认和 Dock 模板文件。Pi 原生来源、五字段模板校验、显式选择识别及 opaque workerConfig 合并由组合入口注入的 provider 负责。CLI 的 Main/SubHost 均使用已解析的原生 agentDir 与机器本地 Home。首次 `system.catalog` 或 `system.host-default.get` 触发初始化；创建时解析默认、读取正文和保存默认不初始化模板，不能通过读取缺失来源来复活它。首次初始化（尚无 marker）时，即使 systems 目录已存在，也会在缺少 `pi-default.json` 时由 fork SDK 的 `getDefaultSystemPromptBody()` 原样序列化生成。完整正文以不覆盖目标的方式发布，校验可用后才写 Home `.aludock/systems-initialized`，生成或写入失败可重试。这个文件是一次初始化标记，不是目录选择；标记存在后删除模板或整个 systems 目录都不会重建文件来冒充保存默认仍有效。

`pi-default.json` 由 Dock 维护，始终是当前 Pi 的默认正文：CLI Host 启动时（在任何 Work reopen 之前）和首次 catalog 初始化时，内容与 `getDefaultSystemPromptBody()` 的序列化不同就整份替换，不判断是否由用户修改，也不提示；想保留自己的正文，另存为其他名字的模板。替换只发生在文件仍存在时，被删除的模板不会因此重建。用这份模板的 Work 在下次加载 resource（新建、reopen、reload）时读到新正文。

不同入口展示同一份默认：Hub/direct new 对有效目录或机器默认直接创建；官方 Client 可对有效目录默认直接创建，机器默认则预选后请用户确认，见[官方 Client](official-client.md#改动入口与事实归属)。旧的助手目录标记不再算有效创建默认。官方客户端连接仍提供 `instance.assistant.v1` 的旧 Host 时保留旧选择；连接新 Host 时不显示创建助手入口。owner-enabled `dock_system` 使用同一发现/阅读请求；`dock_create` 有 `systemId` 时显式覆盖，无 ID 时直接走普通创建，不先查 catalog 或要求默认必须存在。`saveDefault: true` 必须同时提供显式 ID。Main/local 工具复用 OperationLedger 保存调用意图及独立保存/创建结果，不另写默认规则或机器代理。

## 个人助手（`assistant.v1`）

Main 只保持默认助手常驻（#667、#670）。每个助手 Work 有自己的 Worker，运行 pi-dock 助手模式，共享 Main 的长期记忆、时间线和历史检索。snapshot 保留 `assistant: true`、`executor.kind: dock-assistant`，增加 `assistantKey`（默认值 `default`，其余为注册标签）。旧客户端取第一位助手，故列表在分页前把默认助手放在其他助手前面。

- Main 启动后由 Registry 自动确保默认助手在 `~/.aludock/assistant`。全局显示名来自 `assistant.settings.displayName`，默认 `alu`，独立于 Work 的会话标题；Host 经既有 `session.info_changed` 发布显示名，所有客户端读同一事实。名字读取不阻塞 Worker 启动：助手服务每次就绪时，Host 同步仍在册的记忆来源并读取名字；失败保留已知名，Host 停止时退订并取消读取。常驻本身不调用模型；仅消息、提醒等实际事件叫醒她。
- 升级时只有本机 catalog 的旧 `assistant: true` 记录参与默认助手选择，取最近使用的一份，其余旧记录改为普通 Pi Work。新注册的 `assistant: "registered"` 不参与。Main 改作 SubHost 时不接续助手及其子树，保留会话文件和记忆库。
- 不再广告 `instance.assistant.v1`；`instance.create` 和目录默认里的 `assistant: true` 仍会被拒绝，`dock_create` 不提供该参数。官方新建页继续按已有能力信息判断，因此连旧 Host 的原有选择仍可用，连新 Host 不出现选择。
- [`assistant.workspaces.v1`](../client-integration.md#按标签接入助手)（#705）在 `instance.ensure` 增加注册分支。已有的全局 key 认领和串行化机制不变，`existingKeyOwner` 同时处理本机和远端命中。新建使用独立的 Main 绝对目录，排除默认工作区和保存默认资料的状态目录。助手重开时重新核对目录，不把工作区的身份交给另一个路径。客户端按返回的 Work ID 发普通会话请求；助手也可用 `session.new`，见 [runtime](runtime.md#个人助手)。
- 带标签助手离线时仍可按 key 找回。主动 Stop 或移除不再拉起，释放标签和目录，收回本机和跨机子 Work；同名再注册的 Work 不继承以前的记忆写入选择。临时故障和同一 Main 重启保留原 Work 和选择。
- 默认助手停止后保留 catalog 记录与同一个 Work ID，Host 打开新的 Worker 接续对话。`instance.stop` 仍返回旧 Worker 的 stopped 回执，正常重开在答复前完成；客户端保留选中的她，操作后刷新一次以绑定新 Worker。重开失败会说明原因、保留记录并重试，不把普通 Work 一起卡住。
- 默认助手的 Worker 出错后 Host 同样自动恢复，重试从 1 秒退避到最多 30 秒；旧进程是否已退出不确定时不能开第二个。Host 退出先取消恢复，再停止 Worker。她不能被 forget/prune 删除。单独停止她或她的 Worker 出错会收掉她的子 Work。Main 或 SubHost 异常退出时，受影响的子 Work 保留原关系，按[中断恢复](instance.md#子-work-的中断与恢复)继续。
- 普通创建仍按所在机器的 system 和项目信任规则；打开助手不授信项目、不自动加载编码 Work 的项目配置。
- 人设、称呼、语言风格和工作约定均来自可编辑的 persona.md / notes.md。默认助手只在缺少 persona.md 时写入出厂示例；带标签的助手缺少该文件时读取出厂示例，不主动写文件；Worker 不再在已编辑的人设后追加一段固定工作提示词。工具声明、记忆和每轮现状仍由实际能力和状态生成。
- 官方客户端把助手与普通 Work 分开；对话、状态与设置各自的入口见[助手身份、设置和扩展入口](official-client.md#助手身份设置和扩展入口)。工具可查看，扩展由 Main 本地文件管理，Dock tools 总开关保留；她没有的 Pi 操作不展示。旧 `assistant: true` Pi Work 仍按真实 runtime 保留 Pi 操作与身份小标。每次被叫醒后的回复各成一轮，不让后来的提醒折掉前一次答复。

**助手资料（`assistant.v1`，只有 Main 提供）**

请求都不带 `hostId`，由所连的 Main 回答。客户端的工作区、预览、文档和 `handoff` 指向默认助手，记忆、时间线、历史与整理设置是共享的。DTO 与 parser 定义在 `src/core/assistant.ts`，`protocol.ts` 复用。

- `assistant.info {}` → `{workspacePath,maxDocumentBytes,maxMemoryChars,maxEpisodeChars,extraction?}`：她在 Main 上的工作区，一份文档的字节上限，一条记忆和时间线一行的长度上限（UTF-16 单位，现在是 1,000 和 300），以及后台整理记忆的现状 `extraction {state,model?,waitingSessions,skippedParts?,lastRunAt?,lastError?,retryAt?}`。`state` 为 `off`（没选模型，不整理）、`idle`、`working` 或 `failed`（`lastError` 是给主人看的原因，`retryAt` 自动再试）；`waitingSessions` 是还有新说的话没读的对话数；`skippedParts` 是这个模型读不成、先跳过的对话段数（回答看不懂，或对这一段的调用反复失败而模型本身答得出话），换了模型会重读；`lastError` 在 `idle` 时也可能有，说明上次有一段被跳过。
- `assistant.preview {}` → `{text,loadedAt}`：助手 Work 现在取开头会载入的全文，以及这份内容生成的时间。
- `assistant.document.get {document}` → `{document,text,revision}`；`document` 为 `persona`（人设）或 `notes`（手写设定）。
- `assistant.document.set {operationId,document,text,baseRevision}` → `{document,text,revision}`：整份替换，沿用 operation ledger。`baseRevision` 不是当前版本时返回 `assistant_document_changed`，内容不变；超过 `MAX_ASSISTANT_DOCUMENT_BYTES`（256 KiB）返回 `assistant_document_too_large`。她用工具按原文替换一段时，找不到原文为 `assistant_edit_not_found`，原文出现不止一次为 `assistant_edit_ambiguous`。
- `assistant.search {query?,from?,to?,cursor?,limit}` → `{hits,nextCursor?}`：按关键词、时间或两者一起搜她经历过的对话。`query` 按空白分成几个词，全部出现才算命中；三个字及以上的词不分大小写，一两个字的词只有英文字母不分大小写；`from`/`to` 是时间范围，只写日期时按 Main 的本地日，`to` 含当天；没有 `query` 时必须给时间范围，列出这段时间里的全部条目。结果从新到旧，`limit` 最多 50，`nextCursor` 续读下一页。每条命中是 `{session,entryId,at,kind,snippet}`，`snippet` 是命中处前后最多 400 个 UTF-16 单位的原文（含省略号）。
- `assistant.context {sessionId,entryId,before,after}` → `{session,entries,hasBefore,hasAfter}`：从这条往前读同一分支上的 `before` 条、往后读 `after` 条（各最多 50），`entries` 按时间从早到晚、包含这一条；放不进一条记录时从远处少给，`hasBefore`/`hasAfter` 说明两头还有没有。找不到这一条返回 `assistant_entry_not_found`。搜索或读前后文从提问起（含排队）15 秒没有结果时返回 `assistant_query_timeout`；读取队列已满时直接返回可重试的 `assistant_busy`。
- `session` 是 `{sessionId,assistantKey?,sessionFile?,cwd?,name?,workId?,machine?,startedAt,lastAt}`：`assistantKey` 是原对话的标签（旧回复缺省为默认助手）；`workId` 是说这句话时那个 Work 的 Main ID（那个 Work 可能已经停止），`machine` 是机器名；搜索命中里是这一条自己的，前后文里是最后一条的。助手相关的回答按 Protocol V2 的规矩忽略不认识的字段。条目 `{entryId,parentId?,at,kind,text,toolName?,toolCalls?,truncated?,workMessage?}` 的 `kind` 为 `user | assistant | tool_result | bash | summary | notice | work`。`work` 包括其他 Work 的来信和 `dock_watch` 通知，来信可带同一份 `workMessage` 来源，不计作主人发言；助手自己的回复带她调用的工具名和参数（各截到 2,000 字符），超过 32,000 字符的正文截断并标 `truncated`，原文仍在 Agent 自己的会话文件里。
- `assistant.memory.list {query?,topic?,state?,resident?,author?,from?,to?,cursor?,limit}` → `{memories,nextCursor?}`：她的记忆，按记下的先后从新到旧（最近新记住的就是第一页），`limit` 最多 100。`state` 省略时只列在用的（`active`），也可列 `retired`（作废）或 `forgotten`（忘掉）。`query` 按空白分词、全部出现才算命中。`from`/`to` 按说起的时间（`saidAt`）筛，写法和 `assistant.search` 一样。
- `assistant.memory.get {id}` → `{memory,history}`：一条记忆和它最近 50 次改动（从新到旧，`{at,author,action,text?}`）。
- `assistant.memory.add {operationId,topic,text,resident,sources?}` → `memory`：主人新写一条；`sources` 是 `{sessionId,entryId}`，指向记录过的对话，找不到时返回 `assistant_entry_not_found`。
- `assistant.memory.update {operationId,id,revision,text?,topic?,resident?,state?}` → `memory`：改写、换分类、设常驻、作废（`retired`）、忘掉（`forgotten`）或恢复（`active`）。`revision` 不是当前版本时返回 `assistant_memory_changed`，什么都不改；编号不存在返回 `assistant_memory_not_found`；要忘掉的那条已经合并进一条仍在用的记忆时返回 `assistant_memory_merged`（说明合并进了哪一条，什么都不改），因为只忘掉它，同样的事还留在合并后的那条里。主人设置常驻与否（即使和原来一样）后，后台不再改这一条的常驻设置。
- `assistant.settings.get {}`、`assistant.settings.set {operationId,displayName?,extractionModel?,extractionSpeed?,handoff?,memorySource?}` → `{displayName?,extractionModel?,extractionSpeed?,handoff?,memorySources?}`：省略的字段保留原值。`displayName` 是 Main 持久化的全局显示名字，不改人设或会话；旧 Host 没有字段时不提供改名控件。`extractionSpeed` 默认 standard，独立于聊天速度。`extractionModel` 是整理记忆用的模型 `{provider,id}`；`null` 暂停后台任务，选回模型时只补读仍在参与范围内的对话，换模型后重试范围内跳过的段。
- `memorySource: {id,enabled}` 只改一项，`memorySources: string[]` 返回全部已选 ID，空数组表示全不选。默认助手用 `default`，带标签助手用本次注册的 Work ID。Main 从当前 catalog 核对目标，移除时取消在途选择，并通知助手服务撤销失效来源。内部 `sync_sources` 在服务每次就绪时先核对仍在册的来源，再启动后台读取，不阻塞聊天或 Stop。来源只筛选原话，见 [runtime](runtime.md#个人助手)。
- `handoff` 是 `{startTokens,keepRecentTokens,prompt}`：两个 token 数可为 `null`（自动）或正整数，两项都手填时保留量须小于启动值。`prompt` 是完整可编辑写作要求，出厂正文只在 core 定义一次，Main 返回并保存在 SQLite meta。旧 Host 不返回此项时客户端显示不支持。整理沿用当前聊天模型，Worker 根据当前模型的窗口计算实际采用值，见 [runtime](runtime.md#个人助手)。
- 扩展配置已从 `assistant.settings` 移到 Main 助手工作区的 `extensions.json`；迁移保留旧参数与数据目录，文件冲突不覆盖用户文件。Worker 装载工具、命令和 Skill 声明，Host 不解释扩展业务配置；详情见[助手扩展 API](../agent/assistant-tool-extensions.md)。
- `assistant.reorganize {operationId,extractionModel}` → `{extractionModel,retiredMemories,removedLines}`：主人用这个模型从头整理。有出处且能从当前范围完整重建、主人和她都没碰过的自动记忆作废（记成后台作废的，`author: extraction`；能在已作废里逐条恢复），当前范围内后台写的、主人和她都没手动改过的时间线行删掉（改过之后又被提炼延长的也算改过；随被忘掉的记忆一起收起的行留着，记忆恢复时照常回来；删掉的行号不再给新行用，客户端或会话里还拿着旧行号的改动不会落到新行上），只从头重读当前范围内的原话，模型同时设成整理用的模型；主人或她写过、改过的记忆和行，以及主人定过是否常驻的记忆都留着。
- 记忆 `memory` 是 `{id,topic,text,resident,state,author,createdAt,updatedAt,saidAt,revision,sources,sourceCount,supersededBy?}`。`topic` 为 `owner`（主人这个人）、`preferences`（喜好和习惯）、`relationship`（他们之间）、`events`（经历过的事）、`self`（她自己）；`resident` 为每次读取对话开头时都载入，否则只在她查的时候用；`author` 是最近一次改动的来源：`extraction`（从对话提炼）、`dreaming`（后台整理）、`assistant`（她在对话里改的）、`owner`（主人改的，客户端的改动都算主人的）；`saidAt` 是这件事被说起的时间：出处里最早一句的时间，没有出处才是写下的时间（`createdAt` 是提炼或写下的时间，不是事情的时间）；`sources` 是最早的至多 20 处出处 `{sessionId,entryId,at,assistantKey?}`，标签属于原话而非记忆，共 `sourceCount` 处；`supersededBy` 是它被合并进去的那条。被忘掉的记忆不再载入，它的出处在搜索里也找不到，读前后文时只显示“这一条主人让我忘掉了”；她对这些出处的回答、之后给这段对话写的摘要同样读不到，覆盖这些话的时间线行也一起忘掉；恢复后都回来（期间被单独恢复或忘掉过的行按那次的决定）。别处另外提到同一件事的原话不受影响。被忘掉的，以及主人或她作废的记忆，后台重读对话时不会再记一遍。
- `assistant.timeline.list {query?,from?,to?,state?,cursor?,limit}` → `{episodes,nextCursor?}`：她的时间线，一行是一个会话里的一段，写那段时间他们在做什么、聊什么，按开始时间从新到旧，`limit` 最多 100。`from`/`to` 的写法和 `assistant.search` 一样，列出和这段时间有重叠的行；`query` 按空白分词、全部出现才算命中；`state` 省略时只列在用的（`active`），也可列 `forgotten`。
- `assistant.timeline.get {id}` → `episode`。
- `assistant.timeline.update {operationId,id,revision,text?,state?}` → `episode`：改写一行、忘掉（`forgotten`）或恢复（`active`）。`revision` 不是当前版本时返回 `assistant_episode_changed`，什么都不改；编号不存在返回 `assistant_episode_not_found`。主人改过的行，后台不再改。
- 时间线的一行 `episode` 是 `{id,session,entryId,fromAt,toAt,text,state,author,createdAt,updatedAt,revision}`：`session` 同上；`entryId` 是它覆盖的第一句，从那里能读到原话（`assistant.context`）；`fromAt`/`toAt` 是它覆盖的第一句和最后一句说出的时间；`author` 为 `extraction`、`assistant` 或 `owner`；`state` 为 `active` 或 `forgotten`。忘掉一行只是不再列出、不再载入，它覆盖的原话不受影响；一条记忆被忘掉时，覆盖它出处的行也跟着忘掉，因为那一行可能说着同一件事。
- 助手服务未运行或正在停止时返回可重试的 `assistant_unavailable`。

## 命令发现

`command.catalog` 返回命令所有者提供的名称、说明、来源和能力事实。静态参数用法保留为可选 `argumentHint`；`argumentCompletions` 表示命令所有者能根据当前参数前缀动态提供候选，与静态参数用法分别表达；`contentAvailable` 表示该命令有可按需检查的权威内容。Host 不按命令名维护用法表，也不从 description 或 handler 猜参数。

`command.discovery.v1` 提供两条只读能力：`command.content` 分页读取命令所有者当前加载的 Markdown 内容，`command.complete` 取得命令所有者针对给定参数前缀生成的候选。请求使用 catalog 中的 canonical `{name,source}` 引用，避免同名的 prompt、extension 或 skill 被错误认领。Prompt 正文来自 Worker 已加载的模板对象，不暴露文件读取接口；Host 只做 instance/lifecycle 判断并原样路由。某个客户端不展示详情或动态候选，不影响其他客户端使用这项能力。

## Capabilities

Capability 表示当前 Host、Agent Worker 或客户端是否实现某项能力。

- Agent 提供但客户端未实现的能力，只在该客户端不可用；
- 编码和助手模式复用已有能力时，沿用同一份协议；
- 真正的新 Agent 能力在 Protocol V2 定义一次，再由需要它的客户端实现；
- capability 是客户端对 Host 的 fail-fast 功能探测。Host 按同一 canonical shape 完整返回内容；客户端使用既有能力无需预先申报，其他客户端的能力保持独立。兼容门和响应形状的扩展以真实客户端需求为依据。

## 代码范围

- `src/control/protocol.ts`：Protocol V2 shape、hello、capabilities 与 wire parser。
- `src/control/dock-client.ts`：TypeScript 客户端 transport。
- `src/control/dock-host.ts`：Host socket、request routing 与 event follow。
- `src/control/named-services.ts`：读取 Main 的扩展服务配置，把独立连接转给指定的本机服务。
- `src/control/instance-manager.ts`：唯一 instance identity/location 应用入口与 local/global profile。
- `src/control/dock-registry.ts`：本机原生 instance 与 catalog lifecycle。
- `src/control/native-collaboration.ts`、`main-machine-dock-tools.ts`：角色限制、创建与首派、全局目录上的工具请求。
- `src/control/work-messages.ts`、`instance-observation-service.ts`：来信排序和结账、目标解析与观察。`src/core/dock-tools.ts` 和 `dock-tools-codec.ts` 定义并检查私有请求与回执。
- `src/control/assistant-children-elsewhere.ts`、`machine-state.ts`、`machine-route-identity.ts`：助手跨机委派、路由持久化与身份映射。
- `src/control/child-models.ts`：Main 的 `child-models.json`，给 Agent 看的子 Work 模型名单，以及设置页读写它的 `ChildModelsService`（`model.children.v1`）；SubHost 经 `SubHostModelLists` 读 Main 的。
- `src/control/stream-link.ts`：一条连接上多条 Protocol V2 流的框架——虚拟 socket、流表与输入上限、分道输出写入器、客户端链路（`transport.multiplex.v1`）的 ping/pong 与空闲关闭；机器链路复用同一套。
- `src/control/machine-transport.ts`：InstanceManager 的 persistent remote-directory/transport backend 与 multiplexed Machine connection；不承担第二套客户端请求分类。
- `src/control/operation-ledger.ts`：Host epoch 内的 mutation identity。
- `src/control/catalog-transactions.ts`、`catalog-reconcile.ts`、`catalog-family.ts`：catalog 提交、启动恢复和父子分支。
- `src/control/json-lines.ts`：JSONL framing。
- `src/control/remote-access-state.ts`：Host TLS identity、listener settings、pairing 与 certificate trust 的私有持久状态。
- `src/control/remote-access-server.ts`：TLS admission、pairing bootstrap、listener reconfiguration 与 revocation。
- `src/control/remote-pairing.ts`：客户端可复用的 pairing wire types，以及 SRP、identity encryption 和 certificate proof helpers。
- `src/control/attachment-storage-state.ts`：本机 storage directory 设置。
- `src/control/model-visibility.ts`：Main 的模型隐藏列表文件与 `model.list` 过滤；可选模型由 `src/pi/pi-model-catalog.ts` 的短命 Pi 进程提供。
- `src/model-service/`：Main 的模型服务进程（配置与凭据）、Host 对它的监管，以及 Worker 侧把 Main 当作 Pi 模型配置的所有者（见 [runtime](runtime.md#模型配置与凭据)）。
- `src/assistant/`、`src/core/assistant.ts`：Main 的助手服务进程（人设、手写设定、对话记录与搜索、记忆及其后台整理）及其唯一的问答定义（见 [runtime](runtime.md#个人助手)）。
- `src/control/service-supervisor.ts`：Host 启动并看护 Main 上常驻服务进程（模型服务、助手服务）的共用部分；服务也能反过来问 Host（助手服务借此向模型服务要模型设置和凭据）。
- `src/control/attachment-service.ts`：stream sink、hash verification、manifest、dedupe 与 Agent path resolution。
- `src/core/instance-deliverables.ts`：instance-lifetime 临时交付 registry、path-free DTO 与 producer bounds。
- `src/core/source-file.ts`：文件来源 canonicalize/stat/open/unchanged check；`src/control/published-file-reader.ts`：Host 对既有 `file.read` 分页接口的字节读取。
- `src/control/workspace-browser.ts`：Host 文件系统目录浏览与可恢复错误。
- `src/control/instance-workspace.ts`：active instance workspace 的相对路径、符号链接与 canonical containment。
- `src/control/source-file-transfer.ts`：workspace 与临时交付共用的 Host source-file streaming pump。

新增功能时先确定归属：Host control 留在 Host，Agent session 由 Worker adapter 实现；catalog/Managed state 只保存 Dock 自身的状态。Worker、Host 和客户端复用同一个 Protocol V2 shape 定义。

回归入口：`test/persistent-real.test.ts` 覆盖开关、模型切换和旧会话操作；`test/dock-tools-host.test.ts`、`test/native-collaboration-real.test.ts` 覆盖身份、首派和真人 Queue；`test/instance-observation-real.test.ts` 覆盖准备中和来信未处理时的观察。跨机和恢复见 [instance](instance.md#回归入口)。

资源/system 的完整字符串是原有阅读结果，不是传输队列上限承诺。官方正文返回/切页只沿 context/readEpoch 防止过期结果显示，不新增自动停止下载策略；TUI 明示的 Esc cancel、显式 signal 与断连清理保留。

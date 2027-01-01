# Instance、InstanceManager 与命令接纳

## 这部分负责什么

改 Work 的寻址、命令顺序或恢复时，先分清 **哪份工作、哪次运行、谁有权操作**。公开协议和协作入口见 [control](control.md)，会话、收件和工具执行见 [runtime](runtime.md)。

```text
客户端 → Protocol V2 → DockHost → InstanceManager.locate
                                 ├─ 本机：DockRegistry → ManagedInstance → Worker
                                 └─ 远端：RemoteInstance → 机器连接 → SubHost 的同一本机路径
Worker → 私有 Dock tools → 来源 Host / Main 核对关系和目标
                         ├─ 创建和设置等：复用 Host 操作
                         └─ Work 来信：WorkMessages → 本机或跨机 → 收件 Worker
```

## Instance 是什么

**Instance（用户看到的 Work）是 Dock 可独立寻址、托管和控制的工作身份。**

- 一个存活的 Instance 同一时刻最多有一个有效 Worker generation；一个 Worker generation 只属于一个 Instance。
- Worker 是 Instance 当前的执行载体，不是 Instance identity。Worker 意外丢失不代表用户结束 Work；可恢复的 Instance 可以安装新的 Worker generation。
- 普通 Work 和带标签的助手显式 Stop 后退役，释放 key 和注册目录，保留会话文件。顶层 Work 在 Host 中断或 Worker 故障后可沿保存的会话继续；子 Work 要区分[整个 Host 中断和单个 Worker 故障](#子-work-的中断与恢复)。只有 Main 的[默认助手](control.md#个人助手assistantv1)把 Stop 当作重启，保留同一身份和对话。
- 编码和助手是同一引擎的两种模式。引擎和当前会话属于各自的 Worker；Pi session 不构成 Instance identity。切换 Pi session 不创建新的 Instance，从保存的 Pi session 创建 Work 也不恢复一个已经 Stop 的 Instance。
- 客户端只能使用 Main-authoritative `instanceId`。name、cwd、key、Agent session ID、native instance ID、Machine location 和文件路径都不能代替它。

| 要判断的事 | 事实源 |
|---|---|
| 现在向谁操作 | Main 发布的 `instanceId`；远端绑定到 `hostId + nativeInstanceId`。同一绑定跨临时断线和 Worker 重开保留。 |
| 是不是原来创建的 Work | `creationOperationId` 随实例保存，换会话、Reload、Reopen 都不换；普通 `operationId` 只对应一次变更意图。 |
| 能否把操作或观察交给当前会话 | `runtimeGeneration` 随运行或会话替换递增。私有 Worker 连接还核对本机 `hostEpoch`、实例 ID 和进程标识 `workerIncarnation`。 |
| 谁能管理子 Work | owner 的 `parentId + childGrant`；跨机助手还要 Main 的创建授权。`mainIdentity` 是收发地址，`workProgress` 是进度，都不授予权限。 |

## LocalInstance 与 RemoteInstance

- **LocalInstance** 指本机处理路径。拥有 Worker 的 Host（owner）通过 `DockRegistry` 取得 `ManagedInstance`，由它管理本次运行和命令接纳。
- **RemoteInstance** 是 Main 上的转发端点。`MachineRemoteInstance` 拿到一份路由绑定，交给机器连接转发；具体命令仍由 SubHost 的本机路径处理。Main 只保留位置与最近观察结果，不为远端 Worker 再建一份 `ManagedInstance`。

### RemoteInstance Stop

`MainMachineController.dispatchResolvedInstance` 派发前复核机器、native ID 和代次。看停止结果时区分两件事：

- **在线停止了 Work**。owner 执行 Stop。Main 在答复前按 native ID 持久记录退役代次：Stop 取成功快照，Forget 取派发时的绑定。即使父 Work 先从清单消失、子 Work 清理完才回包，也按请求的原 Main ID 交回结果。同代或更旧的清单不能复活它，迟到回执也不移除更新一代。
- **离线退役了地址**。Main 在目录写入前再次核对绑定，只移除这个 Main ID，不等远端进程、不挂起 Stop。那个 native Work 可能还在工作；再上报时要用新地址。这与停止助手时[撤销跨机授权](#助手的跨机授权)是两件事。

## InstanceManager

`src/control/instance-manager.ts` 是客户端请求的唯一位置决策入口。`DockHost` 不自行判断本机还是 SubHost，机器连接也不另按请求名实现一套转发判断。

- 对已有 Work，`locate` 按 `instanceId` 查已发布的远端绑定，未命中就走本机 Registry。只有 Main 注入 `RemoteInstanceDirectory`，由 `MainMachineController` 维护持久路由、退役记录和机器连接。SubHost 只登记本机原生 Work。
- 创建、列表和 key 查找走目录入口。`instance.ensure` 先找全局 key 归属，未命中时普通 Work 才按 `hostId` 决定创建位置。带 `assistant: true` 只在 Main 注册，命中时还要核对角色和实际目录，见[助手接入](../client-integration.md#按标签接入助手)。绑定退役后 key 可复用，旧消息不会因此指向新 Work。目录发布和冲突处理见 [Main 与 SubHost](control.md#main-与-subhost)。
- `deliverWork` 为平级消息与首派选择收件 Host；父子后续消息由子 Work 所在 Host 处理。私有投递不是新增的客户端方法。

## 协作寻址

[Dock tools](control.md#agent-facing-dock-tools) 先按来源和操作筛选候选。`instance-observation-service.ts` 的 `matchToolTarget` 供读取、控制和同机父子消息共用：

1. 完整 ID 优先，同机父子还认当前 Main ID。形如完整 UUID 却已失效的目标到此为止，不能再当成别人的名字或 key。
2. 只有当前列表提供别名：active、stopping，或调用者可继续的中断直属子 Work。其余历史项只按完整 ID 找。
3. 先取精确 key，再在精确 `name` 和 ID 前缀中取唯一匹配。重名或前缀冲突要求完整 ID。`displayName` 用于展示，不参与匹配。

`MainMachineDockToolsAuthority` 在全局目录里选定 ID 再派发，本机同名子 Work 不抢先。SubHost 的 `localToolRoute` 将子 Work 的请求交给本机处理；顶层 Work 按完整 ID 向同机直属子 Work 发信、中断、停止或改模式也不绕 Main。若这些操作用别名命中本机子 Work，`machine_child_alias` 只把来源 ID 与选择串交给 Main 核对是否也命中平级 Work，不发正文。选中平级就固定它的 ID；选中本地就复核仍是同一个子 Work，持续模式还复核代次。无法核对时用完整子 Work ID，不能退回猜名字。

### 收发地址与历史

- `machine-route-identity.ts` 只映射明确的身份字段。先分配整批 Main ID 再投影 `parentId`，清单顺序无关。来信只映射 `workMessage.from` 中同机父子关系的 native ID，覆盖实时事件、bootstrap、历史页和 records 分片重组后的记录。平级地址已是全局 ID。正文、工具参数、回执 metadata 和其他扩展内容保持原样。
- Main 把一对父子地址随首派交给 SubHost，后者在投递前保存 `mainIdentity`，子 Work 即使早于 spawn 回执答复也使用该地址。助手的远端 lead 可直接在本机开 helper；两端用 `helperAddress(lead 的 Main ID, helper 的 native ID, 创建操作)` 得出相同的首个地址，无需等清单。只有 Main 发布的路由可供全局操作。该地址退役时，只要 lead 的授权还在，`machine-state.ts` 就用代次 0 记住已撤下的 helper 首址，只换地址，不阻止真实代次重新上报；在线 Stop 的代次记录更强。
- 重连时 `machine_ready.workIds` 与刚确认的初始清单逐项对应。`CatalogTransactionCoordinator.updateMainAddresses` 只更新已有地址和授权、仍为同机父子且双方创建操作都吻合的记录。普通 Worker 状态提交不得覆盖新地址或改授权。
- **历史按当时的来源，后续操作按现在的地址**。`WorkMessages.changeAddress` 把 `child_address_changed` 排在同一收件人的新旧报告之间；在等的 `dock_wait` 和未结进度随之迁移。未读结果仍保留原作者，旧 ID 也不会变成新操作的别名。父级在途 interrupt/stop 固定受理时收回的编号，完成时按当前地址结账。

### 助手的跨机授权

`AssistantChildrenElsewhere.starting` 暂记目标机器、子 Work 创建操作、助手 ID 和助手的创建操作。Main 只对这次请求放行跨机 `parentId`；`assignRouteFromResponse` 核对连接、请求、Host epoch、父 ID 和子 Work 创建操作后，才把**助手的创建操作**写入路由的 `assistantParentCreation`。SubHost 以 `childGrant.mainParent` 标明父级在 Main。清单、名字、消息和 `assistant` 标记都不能补发授权。

`reportedRoute` 仅为同一绑定、同一子 Work 创建操作和同一父级保留授权。控制或接收报告时，`owns` 还要核对机器和 Main 上创建它的那一个助手 Work。助手 Reload 改变运行代次，不改变这份关系；Host 崩溃后助手尚在恢复时可保留路由，向她送信仍须等她可接收。

助手 Stop、单独的 Worker 故障或 Main 正常关闭时，先取消在途授权、持久撤销已有授权（含离线机器），再发 Stop。移除尚未恢复的助手也按原父 ID 收回远端子 Work，不占着本机目录等待远端回执。机器重新上报完整清单时，`reconciled` 收走已撤销或缺少授权的跨机子 Work，保留清单里同机的父子树。整个 Host 意外退出走[中断恢复](#子-work-的中断与恢复)。

## Protocol request 内部分类

`protocol.ts` 在 canonical request 定义旁边为每种 request 提供唯一的内部分类；客户端不发送、也不能选择这些 metadata。

分类使用三个正交事实：

```text
target:    dock | directory | instance
effect:    query | command
transport: unary | follow | request_stream | response_stream | response_transfer
```

- `target` 决定 DockHost、InstanceManager 或一个既有 Instance endpoint 谁接收请求。
- `effect` 区分查询与变更，供 Host 故障期间的接纳和断线时结果归属使用。不能按有没有 `operationId` 推断。
- `transport` 只描述连接和 framing。一次 attachment upload 同时可以是 command 与 request stream；`session.tree` 仍是 query，只是成功 response 使用透明 transfer frames。

`attachment.upload` 等可选 `instanceId` 的 request 由同一个 canonical classifier 根据已解析参数产生 directory 或 instance target，不在 Host 和 Machine transport 各写一次判断。

示例：

| Request | Target | Effect | Transport |
|---|---|---|---|
| `host.info` | dock | query | unary |
| `instance.create` | directory | command | unary |
| `instance.list` | directory | query | unary |
| `command.submit`、`persistent.set` | instance | command | unary |
| `instance.get` | instance | query | unary |
| `instance.follow` | instance | query | follow |
| `attachment.upload` | directory/instance | command | request_stream |
| `workspace.file.read` | instance | query | response_stream |
| `session.tree` | instance | query | response_transfer |
| `instance.stop` | instance | command | unary |

Capability、wire parser、result parser 和 request classification 各表达不同事实，但同一事实不得在多个层次重复维护。新增 request 时，TypeScript 必须强制补齐 canonical classification。

## Instance command scheduler

`ManagedInstance` 用一个 `InstanceCommandScheduler` 决定当前运行内的命令冲突。`admit` 同步读取状态，决定 `start`、`wait`、`join`、`reject` 或 `preempt`；耗时工作在外面执行，已占的位置和代次由 lease 保留。它与用户输入 Queue、Work 来信的投递顺序、operation 去重各管一件事。`instance.reopen`、`instance.forget` 等目录变更由 Registry 协调，不要求先有一个活 Worker。

### 调度类别

| Class | 产品含义 |
|---|---|
| `terminal` | Stop 结束本次运行，拒绝后续命令；重叠的 Stop 共享收尾。 |
| `interrupt` | 控制当前运行但保留 Instance，例如 Abort。 |
| `exclusive` | Session、Tree 或一般配置变更；同一时刻只允许一个冲突 effect。 |
| `model-settings` | Model、Thinking 和持续模式设置彼此互斥，可与已经进行的压缩并存，不取消或重跑已开始的模型调用。 |
| `input` | Prompt/Steer/Follow-up 的统一输入入口；保持接纳因果，不替 Agent 猜实际 delivery。 |
| `control` | 即时控制或 Queue 操作，例如 Dock tools 开关、取回输入。 |

命令落到拥有 Worker 的 Host 才作最终判断。`submit` 和 `beginConfiguration` 在交给 Worker 前核对调用者指定的 `expectedRuntimeGeneration`；配置操作等前面的读取和提交结束后再检查 lease 与目标代次。旧页面的选择不能落到新会话，协议字段与错误见 [持续模式与会话代次](control.md#持续模式与会话代次)。

### Scheduler 与 Worker acceptance

`command.submit` 由 `InstanceManager` 以 `operationId` 去重，`ManagedInstance.submit` 取得 input 位置。Worker 的 `preflight` 报告这次输入是内容还是命令、实际交付方式和现在由谁保管。Host 按报告提交回执和 Queue 状态，后续事件沿用原操作号。不是根据先前的 `isStreaming` 判断，也不多一次批准往返。

发送前的自动压缩可以早于首条消息的 preflight。Host 立即公开压缩状态；需要输入或 Queue 身份的事件按原顺序等实际接纳。压缩期间后续普通消息可由 Host Queue 保管。取回 Queue（含中止并取回）会纳入已经开始交给 Host 的那条消息，等待这次交接完成，不等待首条消息的摘要。如果首条准备失败而没有 `agent_settled`，Host 撤下已结束的准备状态，并继续交付已接纳的排队消息。

Worker 接受副作用前失联与接受后失联仍是不同结果。Scheduler 不能自动重放 effect-unknown mutation。

### 子 Work 的交付进度

[首派、平级和父子来信](control.md#派活与送达确认)不走上述输入接纳。子 Work 所在 Host 的 `WorkMessages` 为每个子 Work 保存 `workProgress`，只记父级派活的编号，不存正文：

- 首派是 0，追加从 1 起。投递前写 `next`（下一可用编号），失败不复用；收到确认才推进 `handed`。只创建、真人发言、平级来信都不产生欠账。
- `done: true` 带子 Work 实际读到的 `readThrough`，Host 按已发编号限制为 `settlesThrough`。结果送达才推进 `answered`；进度不结账。`handed > max(answered, closed)` 就仍欠结果。各项只前进，所以旧结果结不掉新消息，结果先于派活回执到也有效。
- 父级 interrupt/stop 成功后，`closed` 推进到受理时已发出的末号（含在途）。操作期间暂存停下报告，失败照常判断。`unreported_stop` 表示这一轮未交结果，通知不等于结清；真正离开时，Host 在停下通知轮到投递时重查欠账，避免排在结果后面再报缺失，通知送达才推进 `closed`。
- `next - 1` 高于 `handed`、`answered`、`closed` 和 `checkedThrough` 时，最后一次派活的送达尚未确认。重开时查收件凭据，不据此重派。

## Query 与 stream observation

Worker-backed read/follow 若在本 Work 的 Reopen 已接纳之后到达，Registry 等这次在途启动提交或失败，再走原观察入口；不先返回旧的不可用 Worker。Host 自己持有的 status/list 不等待启动。原生 Continue 丢回复后利用这一次有序读取确认实际结果，不重送 mutation；再次断线就结束等待并保留未知结果。启动超时回收进程、释放占用；已知文件/模型错误给出处理方向，其他扩展异常原文留本机日志，已有 Work 记录保留安全的最近失败说明。

Query 和 stream 不占用 command scheduler 的 exclusive slot；普通模型运行及手动/自动压缩期间 projection read 继续可用。Worker-backed projection read 通过 scheduler 内唯一的 FIFO reservation 串行。手动压缩先等待已进入的读取，调用 Worker 后只释放启动阶段的 projection reservation，exclusive effect lease 仍保留到压缩完成；Model、Thinking 和持续模式设置也通过这条 FIFO，持有自身 reservation 直到设置与相应状态提交结束。不存在第二条兼容队列或特定 query 旁路。

Worker 的单次只读 query 超过既有读取期限时，Host 返回 `query_timeout` 并释放这次读取，不停止 Worker，也不拒绝其它在途操作。迟到答复（包括已在传输中的分段结果）完成校验后整体丢弃，不采用其中的结果或状态；随后仍可再次读取、中止或停止 Work。真正的 IPC/发送故障、进程退出，以及有副作用的请求或私有控制超时，继续按原生命周期规则处理；查询超时不冒充 Worker 失联。

Query 与 generation replacement 必须双向有序：先进入的 query 持有短期 projection reservation，replacement 等它结束；先进入的 replacement 持有 exclusive reservation，后来的 query 等新 generation 提交。Projection reservation 与 command slot 分工不同，复用同一 scheduler 和 generation authority，不另建锁。Abort/Stop 保留对压缩的中止能力，不因同时设置 Model、Thinking 或持续模式而等待压缩自然完成；压缩后的 Queue drain 等已经接纳的设置完成再发送。

每次 instance query/stream 在开始时取得不可混用的 observation binding：

```text
{ instanceId, lifecycle, runtimeGeneration, endpoint/location, committed boundary }
```

- Host projection query 读取同一次 committed snapshot。
- Worker-backed query 的 response 必须仍属于开始时的 generation；generation 改变后丢弃旧结果。
- follow/read 使用同一 snapshot + cursor 边界；不能在其间漏 event。
- Stop、可恢复故障后的 Reopen、会话或运行替换会按 Protocol V2 规则结束或重置旧观察。
- 远端只映射约定的身份字段，见[收发地址与历史](#收发地址与历史)。

因此 command admission 与 observation path 仍是两个不同通道，但 observation path 复用同一个 scheduler 排定与 replacement 的边界，并共享同一个 committed Instance fact 和 generation fence。

## Worker boundary

Host 采用 Worker 上报的运行、准备、压缩、待处理来信与模型状态。Reload 在等待读取或系统选择时可能已有来信唤醒 Work，`replaceRuntime` 在真正开始 Reload 前重查是否忙。

代次改变时，`AgentWorkerConnection` 与 Worker 共用 `workerCallScope` 区分在途调用：

- **本代**：默认范围，包括模型、思考、工具和持续模式设置。旧代请求未被接受和接受后结果未知要分开处理。
- **同一会话**：`work_message` 和 `observation_delivery`。`keepsConversationInbox` 同时核对文件与会话 ID；原地 Reload 或 Resume 同一已保存会话保留在途确认，不重新投递。换到其他对话时撤下旧收件箱的在途通知，不转投新会话。
- **整个 Work**：模型速度设置、子 Work 换址和已退役的结账通知可跨会话。这些不是新输入。

Worker 内的命令、收件和唤醒见 [runtime](runtime.md)。

## Stop

下述 Stop 路径适用于普通 Work 和带标签的助手；默认助手在 Main 监管下接续同一身份。这里的 Stop 是正常、完整地结束 identity，不等于 Abort，也不等于 supervisor hard kill。拥有物理控制能力的 Local/online endpoint 同时负责结束 Worker；离线 RemoteInstance 使用前述不可达条件下的 identity retirement 语义。

Local/online 正常路径：

```text
scheduler terminal admission
→ lifecycle=stopping，拒绝新命令
→ Worker adapter graceful dispose
→ Worker supervisor 确认受管进程树释放
→ 提交 catalog 退役，发布 stopped 快照和事件
→ Registry 等子 Work 收尾，移除运行引用；Main 完成远端地址退役
```

- `stopped` 可以存在于最终 receipt、已连接客户端的 terminal event 和并发 Stop 的 single-flight result 中；它不构成可恢复历史。
- 正常关闭的 Agent-specific cleanup 由 Worker adapter 负责。Instance 不逐项理解 Pi Queue、compaction、interaction 或 session Promise。Terminal admission 不等待可能无限挂起的 input hook 才开始 cleanup；Worker connection 的 disposal 必须让既有 invoke settle/reject，supervisor timeout 则保证 owner release 有界。
- hard kill 是 supervisor 在 graceful shutdown 超时或 Worker 不响应时的异常兜底，不是 Stop 的产品定义。
- Instance Stop 后，project files 和 Agent 自己的持久 session 保留在原位置。
- Stop operation 的 transport/idempotency result 保持 Protocol V2 既有形状。
- Remote offline Stop 使用前述 Main identity retirement 语义。

## 子 Work 的中断与恢复

先看拥有 Worker 的 Host 发生了什么。Main 暂时把离线机器上的 Work 显示为 `host_lost`，不代表 SubHost 已经停了进程。

| 事件 | 处理 |
|---|---|
| 父 Work 进入 `stopping` 或 `runtime_error` | `DockRegistry.retireChildren` 按父 Worker 逐层收走，包括启动中和上次中断的子 Work。父级 Stop 等待本机后代收尾。单个子 Worker 崩溃可收走，不按 Host 中断继续。 |
| 正常关闭 Host | `shutdownAllForHostDrain` 清理本机全部子记录，包括尚未继续的。Main 关闭机器入口前先撤销助手的跨机授权。已保存的对话文件保留。 |
| 本机 Host 崩溃或被强制终止 | `catalog-reconcile.ts` 沿原父链保留当时仍在的分支，包括上次中断未重开的子 Work。SubHost 以 `childGrant.mainParent` 的记录作为本机分支根。已结束的父级不留下孤儿。 |
| SubHost 重连，`mainHostEpoch` 改变 | 新 Main 首批清单暂按中断展示助手分支。仍在运行的 SubHost 在 `mainRestarted` 里先封住整个分支，处理在途启动和重开，以 `host_crash` 收尾并再报清单；本机其他 Work 不受影响。同一 Main 普通重连不做这一步。 |

`catalogReopenSessionFile` 只让 `host_lost + host_crash`、有原授权和已保存会话的子 Work 继续。`ownerReleaseUnconfirmed` 会阻止重开。没有保存点时保留原因，不凭一个预定路径提供 Continue。未退役的子 Work 保留会话文件占用；原地继续不能换文件。助手仍在列表里时也保留当前恢复文件，避免把普通 Work 的新发言写进助手的会话。New 换下的旧文件、助手退役后留下的文件可由主人用普通 Work 恢复。复制对话另建 Work 是新身份和新授权。

启动不重跑子任务。父级发新消息时，`childForMessage` 复用或发起 `reopen`，再投递这条新消息；也可显式 `instance.reopen`。本机父级须仍在运行，跨机父级由 Main 核对原授权。`openRecord` 核对原身份、会话文件和新代次，按原 `childGrant` 恢复角色与工具上限。列出、停止中断的子 Work 不启动 Worker。

**恢复收件与恢复运行分开。** Worker 从原会话核对收件、已显示的消息和已由 `dock_wait` 消费的结果，只补未显示的内容，不触发推理。Host 只接收编号修正，校验归属和已发上限：子级核对 `handed`，查过却没收到也保存 `checkedThrough`；父级核对本机子 Work 的 `answered/closed`。`CatalogTransactionCoordinator.reopen` 将修正和重开同次提交，跳过期间已退役的子 Work。助手跨机的进度由 SubHost 保管，她按自己保存的回执恢复等待状态。

Stop 中断的子 Work 或 Forget 不可用的父级时，`removeWithInterruptedChildren` 同次移除仍中断的后代。若父级仍在打开，发布前用当前地址和退役事实修正等待；切换会话期间的永久停止只结清等待，不把旧通知送进新会话。

## 持久化、generation 与唯一提交

- Catalog 保存 Work identity、lifecycle intent、location 所需事实和 recovery material；不保存 Agent runtime 私有对象。这个 Work 已作出的项目信任决定也随 canonical cwd 保存，`true` 和 `false` 都保留；同 Work、同实际目录恢复时复用，不写成目录的永久信任。旧记录没有决定或目标目录变化时重新询问。Session switch 的新目录、会话和决定同次提交，取消/失败保留旧值。
- 每个 LocalInstance 的 durable transition 与 Worker event projection 只有一个提交顺序。Command scheduler 决定谁可产生 effect，不取代 catalog/event 单写者。
- 每个 active Instance 只有一个有效运行代次。旧代的事件、查询结果、Extension UI 和仅属于旧代的迟到答复不得提交到新代。
- explicit Stop、Worker fault、Host drain 和 runtime replacement 分别记录各自的 intent，按对应的终止或恢复语义处理。
- Main/native identity mapping 与 retirement tombstone 只由 InstanceManager 的持久 location directory 维护；RemoteInstance 持有存活 endpoint 的连接数据。Machine transport 不创建第二份 authority。

## 性能约束

- 普通本机 query/command 不增加网络或 Worker round-trip；需要消除跨机别名冲突的情况见[协作寻址](#协作寻址)；
- InstanceManager resolve 使用内存 identity index，不扫描所有 Machine routes；
- request classifier 是 O(1) canonical metadata lookup；
- query/stream 不等待模型运行或压缩自然完成；手动压缩只持有启动阶段的 projection reservation，后续读取和模型相关设置继续通过同一 FIFO；
- RemoteInstance 继续复用一条 multiplexed Machine connection 和每条 logical stream 的既有背压边界；
- 不创建 remote ManagedInstance 状态副本，不复制 conversation 或 stream body；
- Stop、reload 和所有超过一秒的操作继续满足 STORY.md 的反馈要求。

## 回归入口

- `test/machine-work-messages.test.ts`、`test/pi-dock-tools-real.test.ts`：跨机重名、快速回信、重连换址、丢回执和任一 Host 异常退出。
- `test/child-work-host-crash-real.test.ts`、`test/reopened-work-receipts-real.test.ts`：原父级继续、Stop/Forget、已读与未确认的收件。
- `test/native-collaboration.test.ts`、`test/assistant-children-elsewhere.test.ts`：交错的收回与回报、启动中的 helper、跨机授权归属。验证环境按 [QA](../qa.md) 隔离。

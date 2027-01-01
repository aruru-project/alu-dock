# Hub 与 Session Work TUI

## 这部分负责什么

Alu Dock 的终端界面由两个客户端 surface 组成：

- **Hub**：创建、继续和管理 Dock instance；
- **Session Work**：连接一个 instance，与当前 Agent session 交互。

TUI 随 Alu Dock 同包安装、同版本发布，和 Host 用同一份 Protocol V2 代码；不存在“旧 TUI 连新 Host”的组合。它只连本机 Host：所谓 SSH 使用，是登录到运行 Host 的机器后在那里运行 `aludock`，TUI 本身不走网络、不配对。远程设备是另一件事：Devices 页是 Host 在管理官方 Desktop/Android 等远程客户端的配对，不是 TUI 自己的连接方式。SubHost 上的 Work 在 Main 的 TUI 里出现，是因为本机 Main 按 [instance.md](instance.md) 把请求转发给了 SubHost，TUI 仍然只连本机。

Hub 和 Work 的运行中 Agent 工作能力都通过 DockClient 和 Protocol V2 使用 Host Service，不持有 Agent runtime，也不读取 Agent 私有 session 文件。本机管理页面按事实来源接入：Devices/attachment directory 直接管理当前用户的 Host private state；Settings → Pi 使用随包 Pi 的 public API 管理原生 Pi environment。这些管理操作仅在本机提供，不开放远程 Dock admin 协议；凭据由 Pi 保存。

```text
Hub / Work ───── Protocol V2 ──────── Host control/session gateway ── Worker
Hub Settings/Devices ── local private state ── managed Host network/storage authority
Hub Settings → Pi ───── bundled Pi API ─────── Pi settings/auth/packages
```

## Hub

Main Hub 的主要对象是 Dock instance。它提供 New、Continue、History、persisted sessions、Settings、Devices、Machines 和 Leave 等入口，但打开 Hub 本身不创建 runtime。Dock 按 Main 或 SubHost 角色显示对应界面，未设置时默认为 Main。

Settings 管理 Pi、永久 attachment directory 和下一次启动角色。Pi 页面按 Pi 当前实际环境列出 Providers/models/default，显示非秘密 access 状态，并调用 Pi 原生 API-key 或 OAuth login/logout；secret 输入在终端中遮蔽，OAuth URL/device code/progress 由 Pi flow 提供。凭据仍由 Pi 写入和刷新自己的 `auth.json`，Hub 不显示 secret、不维护 model catalog，也不向 Main/SubHost 之间复制配置。Main 的 Pi 页面另有 Models for child Works：经 DockClient 的 `model.children.v1` 读写 Main 的子 Work 模型名单，先选 provider 再选模型，回车即加入或移出并立即保存；SubHost 的 Hub 没有这一项（名单只在 Main）。Extension 安装使用页面提示的 `aludock pi:install <source>`；已运行 Work 用 `/reload` 采用变化。

首次选择 SubHost 时先导入 Main 创建的一次性 join file；Main 的可达地址和当前 Machine port 随文件带入，本机名称默认使用系统机器名，用户只在确认页明确选择 Edit Details 时才修改这些值。导入会同时保存待完成的 enrollment 与连接设置，并明确提示在 join 有效期内使用普通 Host 入口重启，不再把同一 join file 传给启动进程；若未及时启动，界面要求从同一个 Main 生成新文件并复用原 SubHost identity。选择 Main 只清除 SubHost role override，保留 enrollment 与连接设置；以后切回同一 Main 是一次确认，不再询问地址、端口、名称或 join file。Edit Connection 只修改同一 Main 的连接事实，Connect to a Different Main 才要求新 join file 并明确替换 enrollment。旧版本留下 enrollment 但缺少连接设置时，界面复用已有机器名和默认端口，只询问无法恢复的 Main 地址。确认页取消不修改任何事实；保存后但尚未重启时，Settings 明确显示 `SubHost next start` 并允许选择 `Use as Main Instead` 撤销。角色 change 只在下次 Host 启动生效，不在正在运行的 Host 内热换 Registry 或 authority。附件目录输入必须是 Host 上的绝对路径；设置归 Host storage authority，TUI 不保存上传 bytes，也不向远程 API 暴露设置。已有附件时页面拒绝直接切换到另一空目录，避免让既有 `fileId` 静默失效。

Machines 只在 Main 的完整 Hub 中出现，实时开关 SubHost connections、修改 Machine port、保存一次供新 SubHost 使用的 Main 可达地址、显示 SubHost connected/unavailable 状态、创建一次性 join file，并可在确认后移除 SubHost。可达地址只在首次 Connect 或用户明确选择 Address 时输入；端口直接取 Machines 当前设置。TUI 创建的 join file 同时携带这两个非秘密连接事实，因此另一台电脑不再照抄端口或重复输入地址。Turn On & Connect 会先等待 Host 确认端口已经监听，再创建 join file；绑定失败时留在 Machines 并说明可以更换端口或重试。关闭 connections 会断开 machine links，但保留 trust、routes 和 SubHost 上的 Worker/work；再次打开后已配对 SubHost 可以重连。移除会立即撤销 Main 保存的 trust、断开当前 machine link，并让该 SubHost 的 work 从 Main 消失；SubHost 上的 Worker 和 work 继续运行，重新加入 Main 时须再次 join。SubHost 的本机 TUI 明确显示 `Alu Dock SubHost` 和是否连接 Main，只提供本机 Pi 环境、连接设置与下次切回 Main；它没有 New、Continue、History、Devices 或 Work 入口。Main 断线不让 SubHost 自行升格，也不开放临时客户端 endpoint。

Devices 是唯一远程设备入口：同一页显示 Remote Access 开关、listener 状态、port、五分钟连接窗口、等待请求和已保存设备。Remote Access 默认关闭；用户选择连接新设备后仍必须在本机确认只连接自己持有的设备，才打开五分钟窗口。连接页保持显示时每 200ms 读取 Host-owned private state，倒计时、listener 状态、新请求、checking、成功和失败自动更新；没有 Refresh，也不靠重新进入页面发现变化。更新会按稳定 value 保留当前选择，只有新等待设备或新 terminal result 到来时才把焦点移到最相关动作。

等待设备被选中后直接进入四位 PIN 输入；Enter 即提交最终批准，不再经过“Enter Pairing PIN”或第二次确认。提交后页面先显示 checking，并由 Host 的配对状态文件接收成功/失败结果；窗口在一次成功、证明失败、手动停止、超时、listener disable 或 Host restart 时关闭，provisional 请求被清除。已保存设备选择后只有一次 removal confirmation；设备证书信任一直保留到用户确认移除。

Devices 列表项来自 Host 保存的短期 metadata，不对应等待中的 socket；客户端请求已经响应并关闭。页面只显示 remote access、port、倒计时、设备名、自然结果和下一步动作，不展示证书 fingerprint、pairing ID、SRP、内部 revision 或其他实现状态。

Hub 使用 alternate screen；进入 Work 或离开前恢复 shell screen。Instance lifecycle 和 persisted-session inventory 来自 Host，不由 TUI 自己扫描 runtime。Hub 直接渲染 Protocol V2 的 `displayName`：显式 session name 优先，其次是 Dock instance key，最后才回退到项目目录；首条用户消息只用于 persisted-session inventory 的未命名 session 摘要，不参与当前 Dock instance 的 `displayName`。重名项由项目路径和相对时间区分，Hub 和默认人类列表不再把短 instance ID 当作名称。Continue 与 History 每项的说明以 `provider/id` 模型开头，因为窄终端会从右边截掉说明；终端窄到连模型也放不下时不另做处理，在多个 Work 之间挑选是官方客户端工作列表的事。

Hub 的 Dock New 从启动 `aludock` 时的当前目录打开 workspace 列表，经 `workspace.list.v1` 返回上级和子目录后再确认 cwd。列表支持搜索、分页/跳页、直接输入路径和隐藏目录切换；隐藏目录默认不显示，但直接输入隐藏路径仍可进入。目录符号链接带标记并按 Host 返回的规范目标继续浏览。取消目录、模型或 system 选择返回 Hub。

- **普通新建**：在 `Use this directory` 上按 Enter，直接进入 system 流程，不等模型列表。
- **开启持续模式新建**：进入目标目录后按 Ctrl+P（`Persistent here`），用的是当前目录，不是光标所在的子目录。`new-work-picker.ts` 提供 Pi default 和 `model.visibility.get` 中未隐藏且支持持续模式的模型。默认模型在启动时核实；`persistent_unsupported` 时可重选或明确改用普通模式。`src/interactive.ts` 把 `persistent: true` 和可选的 `model` 合入这次创建的 `workerConfig`，确认项目信任时保留，不写进 system 默认。

两条路径都查询 `system.catalog`：目录默认或机器默认有效时直接创建，不传显式选择，由 Host 在创建时应用当前默认；没有可用默认时必须主动选择，包括存在项目 SYSTEM 的情况。人工选择才传候选配置。Enter 仅本次，Ctrl+S 每次明确保存目录默认并确认，不用列表中的历史默认跳过本次保存；V 阅读原文后返回保留选择。坏默认说明原因并回选择；确认之后才创建 Work，保存成功不在 project trust 续接中重复。直接 `aludock new`、`continue` / `open` 未命中而新建时，不走 Hub 的目录和持续模式选择器，复用同一 system 流程。

**继续与重开**：`dock-hub.ts` 的 Continue 平铺列出活跃和可继续的 Work。活跃项选 Open Work，默认助手和带标签的助手也从这里进入；中断或故障后仅对 Host 标为 `reopenable` 的项提供 Resume saved work。Host 异常退出后保留子 Work 与原父 Work 的关系，父 Work 再发消息可沿原对话继续；正常关停不恢复子 Work。History 里已停止的 Work 若有保存的会话，可进入正在使用该会话的 Work 或以该会话另开 Work。

## Session Work

在助手对话里用 `/new` 会在同一个 Work 里开一段空白会话，与 Hub 中新建 Work 不同。`/reload` 刷新当前助手的资料与扩展，`/compact` 整理当前对话，两者都保留上下文。旧会话可以通过 Hub 作为普通 Work 恢复，不会因此取得助手身份。

Work 的 `/resume`、`/tree` 和 `/fork` 只向用户提供搜索与选择器；session file 和 tree entry ID 只作为 TUI 调用 Protocol V2 时的内部选中值，不属于 Work 命令的人类语法。分支摘要、替换说明和 label 在选中会话点后的动作页面继续配置。

Work 的主要对象是一个已打开的 Dock instance。它负责：

- conversation、thinking、tool、compaction 与 Agent activity 的显示；
- prompt、Queue、model、settings、session/tree 与 Extension UI 的交互；
- 读取当前视图、跟随实时更新；Extension UI 的问题随实时更新到达（Work 所在 Host 不支持时才另开并恢复操作连接）；
- editor、viewport、focus、搜索和本地 modal 状态。

Work 使用可流动的 main buffer 和终端原生 scrollback/selection。Detach 只断开客户端，不停止 Host 中的 instance。

编辑器里的 `!COMMAND` / `!!COMMAND` 是 Pi 的同名前缀：通过 `bash.run` 在 Work 所在机器和目录运行，输出以 tool surface 的样式流入 conversation（头部是 `!`/`!!` 加命令预览，结束后显示退出码、已停止或完整输出路径）。`/abort-shell` 调 `bash.abort`，与 `/abort` 分开；回复结束（`run.settled`）不会把还在跑的命令行标成完成。

系统提示变化、缓存保温等对话之外的费用和模型上下文改动在 conversation 里各占一行，说明改了什么。`/context-changes` 按新到旧列出系统提示变化和模型上下文替换，选中后经 `conversation.history` 找到这条记录、必要时用 `conversation.content` 读完整内容，在 `DocumentReader` 里显示原文；系统提示变化先列出全部改动的段落和工具（不截断），再按 `systemPrompt.blocks` 给每段原文加上它是什么的标题。

Pi Session Tree UI 只做一次逻辑 `session.tree.v2` 调用并得到完整 compact snapshot。搜索、过滤、active-first 顺序和折叠都在这份完整拓扑上本地完成；TUI 不收集业务分页、不维护 revision，也没有 partial/capped Tree 状态。大型 response 的 bounded transport framing 由 DockClient 透明重组，UI 看不到 frame。

### 持续模式（Persistent）与思考档位

- **开关**：Hub → Continue → 选活跃 Work → Turn Persistent on/off；进入 Work 后用 `/settings` → Persistent 或 `/settings persistent on`、`/settings persistent off`。这些入口调 `persistent.set`，不是 `settings.update`。输入框还可发纯文字命令 `/persistent on`、`/persistent off`、`/persistent status`，不带参数则切换（`src/pi/persistent.ts`）。
- **看实际状态**：`/model` 中的 `model.persistent` 说明支持能力；当前开关看 `executor.persistent.enabled`。`snapshot-projection.ts` 按 `persistent.changed` 和 `model.changed` 替换整份持续状态：没有 `persistent` 表示不可用，换回支持的模型也要重新开启。`/status` 显示本轮预算截止 `deadline` 和等待到 `waitingUntil`（如有，UTC）；`run-activity.ts` 恢复等待时不把旧工具调用画成正在请求模型。新消息可以提前唤醒。
- **思考**：持续模式开启时也可用 `/thinking` 调普通档位，选项取 `availableThinkingLevels`，显示模型实际接受的 `thinkingLevel`。只有 `enabled && overridesThinking` 时，持续模式才接管主对话。此时编码 Work 的内置压缩仍用普通档位，窄屏也优先保留 `Persistent · compact high` 这样的提示；助手显示 `regular`。关闭后普通对话用保留的档位。更改模型或档位不重跑已开始的压缩。
- **范围**：开关随当前会话保存，重开原会话沿用，切分支不重置；新会话、复制的会话和新子 Work 不自动继承。`/speed` 单独写 `modelSpeed`，`all` 和 `inherit` 只管速度共享。

## 状态归属

Host/Worker 提供的事实包括：

- instance lifecycle 与 generation；
- Agent run、conversation、tool 与 session event；
- Queue、operation 与 interaction；
- model、settings、resources 和 runtime state。

TUI 只拥有显示状态，例如 viewport、focus、搜索、折叠和未提交的 editor draft。TUI 不根据本地动画或 transport 状态改写 Host/Worker 事实。

Work TUI 显示的 Work 状态只来自进入时的读取和从该位置接续的实时事件。操作回执只用来报告这次操作的结果（成功与否、取回的 Queue、返回的文字等），不改写显示中的 Work 状态：回执和事件走不同连接，到达顺序不固定，而实时事件已经按顺序带来同样的变化。Hub 的 Continue 菜单没有跟随流，切换成功后用回执里的 `instance` 重画菜单。

`dock-tui.ts` 打开 `/model`、`/thinking`、`/tools` 或持续模式选择器时记住 `runtimeGeneration`（助手只允许查看工具，不允许逐个开关）。`stillInSession` 检查选择是否仍属当前会话，换代后提示重开菜单。`persistent.set` 带原 `expectedRuntimeGeneration`；模型、档位、工具和 `/persistent` 按目标 Work 的 `supportsSessionTarget` 带同一限制。已发出的旧请求由 Host 拒绝，不向新会话重发。收到 `session.replaced` 后，`refreshReplacementProjection` 重读会话、设置和命令，重建补全列表。

## Conversation

Conversation 按 Agent 的真实 record kind、source、visibility 和 content structure 显示。首次进入或连续性丢失时，Work 清空旧画面，丢弃未完成的旧分支读取，按 `recentHistory + active page.events` 重建；当前 page 中尚未持久化的 Extension notification/error 也必须恢复，不能因 TUI 重连而丢失命令反馈。加载 earlier history 时只能沿同一次分页边界向前读取。保有本地画面且 cursor 连续的 reconnect 只追加 event replay/follow，不重建历史。

History record 和 live event 分别按各自身份管理，不做文本匹配或跨来源身份关联。在线的 completed component 留在本地画面，fresh bootstrap 时再由持久 record 重建。Bootstrap 与加载期间的 event overlap 只按 `(runtimeGeneration, sequence)` 去重；内容相同的两个 turn 或 tool result 仍是两个事实。generation、Host epoch、ring continuity 或本地状态不一致时，必须 reset 后按同一读取边界 bootstrap。历史分页也固定在 bootstrap 的 `historyRevision`；中途 checkpoint 改变 revision 时放弃该次 scan，不能将新旧 branch snapshot 拼接。

Thinking、tool call/result、custom message、image、attachment、bash、compaction/branch summary 和普通文本是不同内容结构。用户消息中的 attachment card 使用 Protocol V2 `AttachmentDto` 显示清洗后的名称、大小和可选 media type；TUI 不接收或推导 Host storage path。聊天图片附件同时产生 image block 与 attachment，image block 的 `fileId` 指向同一 DTO；两项协议事实都保留，TUI 作为客户端只渲染 attachment 行而不再增加重复的 image 占位。Queue、live event 和 fresh history bootstrap 使用同一 metadata，不把文件名拼进 prompt 文本来猜附件。Queue dequeue 恢复到 editor 时，Work 在本地 draft state 保留 opaque IDs，并在下一次提交继续使用 structured attachments；`/attachments` 可查看、`/attachments clear` 可明确移除，不能静默丢失或转写成普通 prompt 字符串。TUI 可以按 visibility 隐藏 record、折叠或做 preview，但不能修改底层语义；需要完整内容时继续通过 Protocol V2 获取。

### 其他 Work 的来信与回执

初始任务、顶层 Work 互发的消息和父子往来走 [Worker 收件箱](runtime.md)，不进用户 Queue，不能取回到编辑器。`conversation.ts` 在实时 `message.completed`（`role: system`）和历史 `custom_message`（`customType: dock-work-message`）上读 `workMessage`，用 `from` 和 `kind` 标出 Agent、关系、名称和消息类型。用户原样粘贴同一段文字仍是用户消息；来信不代表用户授权。结果带 `stillOwed` 时，说明子 Work 回答了较早的任务，还有新消息未答。

- **读全文**：`preview` 提示用 `/work-messages`。`dock-tui.ts` 的 `showRecordedText` 按当前分支从新到旧列出已记录的来信和 `dock_wait` 工具结果。`dock_wait` 收下的报告只在工具结果里显示。`work-messages.ts` 按发送者 ID 区分同名 Work，列表显示序号。选中后沿同一读取视图的 `conversation.history` → `conversation.content` 在 `DocumentReader` 读全文。
- **核对送达**：子 Work 的最终结果是否送达父 Work，看实时 `tool.completed` 的 `workResult` 或历史工具结果 `metadata`（`src/core/work-message.ts`），包括嵌套调用。`unconfirmed` 标为 `delivery unconfirmed`；工具执行成功不等于送达，收件也不等于对方已回复。

## Extension UI

Extension component 在 Worker 运行。Work TUI 只实现 Dock 已定义的 interaction 或 custom surface：

- 显示 Worker 提供的内容或 frame；
- 把按键、viewport 和用户回答发回；
- 根据 Host 发布的问题、回答结果和会话状态显示或关闭界面。

问题属于 Work：每个打开它的 Work 窗口（以及官方客户端）都会显示，在任一处回答后其余窗口自动关闭；打开 Work 时已在等待的问题在界面就绪后显示。扩展设置的编辑器文字和标题同样到达每个窗口，只在实时到达时应用，断线期间错过的不补。重连后屏幕上的问题若已在别处结束，换成当前问题或直接关掉。关闭窗口、重连或暂时不能操作时，问题仍保持待定。WebUI 是否实现同一 surface 与 Work TUI 无关。

## 视觉实现

Alu Dock 的主题、布局和组件由 `src/tui/` 内的实现负责。修改颜色、控件和布局时，以当前产品资产、实际终端效果和相关 TUI 代码为准；顶层架构文档说明职责与交互边界。

## 代码范围

- `src/interactive.ts`：CLI 到 Hub/Work 的组合入口。
- `src/tui/dock-hub.ts`：Hub，以及本机 Settings/Devices 交互。
- `src/tui/workspace-browser.ts`：Dock New 目录列表、搜索、直接路径与大列表导航。
- `src/tui/dock-tui.ts`：Session Work composition 与输入。
- `src/tui/conversation.ts`：conversation rendering。
- `src/tui/snapshot-projection.ts`、`run-activity.ts`、`persistent.ts`：实时状态、活动行与持续模式提示。
- `src/tui/session-tree*.ts`：Tree UI。
- `src/tui/extension-*.ts`：Extension UI surfaces。
- `src/tui/theme.ts`、`alu-palette.ts`：当前 TUI 主题实现。

验证入口：[TUI 渲染](../../test/tui-conversation.test.ts) 检查窄屏档位和来信标记；[SSH PTY](../../test/dock-control.test.ts) 覆盖换会话后确认旧模型选择、断线重建和读取长报告；[真实 Worker](../../test/persistent-real.test.ts) 检查开关恢复及旧请求被拒。不要在 TUI 中复制 Host lifecycle、读取 Pi JSONL 或直接连接 Worker。

Work `/resources` 对有 `contentRef` 的项沿 `resource.content` 阅读真实正文，与创建前 system 共用 `DocumentReader`。JSON 默认原文，native Markdown 可渲染，r 切换；↑↓/PgUp/PgDn/Home/End 滚动，Esc/q 返回。读取即显示反馈，可随时返回并忽略迟到结果；没有编辑器或最终拼接诊断。Hub 借用自己的 alternate-screen terminal，direct 命令独占一次 alternate screen；Work 只开 main-buffer overlay，不切换 alternate screen。

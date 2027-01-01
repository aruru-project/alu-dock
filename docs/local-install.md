# 本地安装与服务

Linux checkout 使用 npm 本地安装入口及 `systemd --user` Host。Windows 使用现成的当前用户 Setup 安装流程；客户端默认托管本机 Host，可明确关闭自动启动而作为纯客户端使用。X 隐藏到托盘，手动退出才停止所管理的本机后台。

## 位置

```text
~/.local/share/alu-dock/dock/  # package.json、package-lock.json、node_modules 和编译产物
~/.local/bin/aludock
~/.config/systemd/user/alu-dock.service
```

Host 和 Worker 使用安装包自带的 Pi。Linux 服务保存固定的 Host 启动环境；每个 Worker 从用户登录 shell 和自己的 workspace 取得开发环境，内部的 `pi` 与 `aludock` 命令也使用同一安装包。Pi 配置目录在 Host 启动时从用户登录 shell 读取，供会话列表和 Worker 共用。环境构造细节见 [Worker 环境](agent_maps/runtime.md#worker-环境) 与 [Host startup](agent_maps/deployment.md#host-startup)。更新后，Dock History、Pi 会话和已配对设备信息保留在原位置。

默认持久状态位于 `~/.local/state/alu-dock/`；managed service 使用 systemd 提供的同一用户私有 `STATE_DIRECTORY`。`remote-access/identity.json` 是长期 Host TLS identity，`remote-access/trusted/` 是已配对客户端证书。迁移或备份 Host 时必须把这两者作为一个私有状态单元处理；删除或丢失 Host identity 会使客户端已有的 Host pin 失效并需要重新配对。关闭网络监听、更新程序或正常重启服务后，原证书和已配对设备信任继续有效。

附件目录设置保存在同一私有状态目录下的 `attachment-storage.json`。默认文件位置是 `~/.local/share/alu-dock/attachments/`（或 `$XDG_DATA_HOME/alu-dock/attachments/`），也可以在本机 Hub Settings 中设置其他绝对路径。备份或迁移时，必须一起保存 `files/` 和隐藏的 `.alu-dock/` 索引目录，才能恢复已有附件引用；迁移步骤见[永久附件目录](agent_maps/deployment.md#永久附件目录)。上传成功的文件长期保存在附件目录中，程序和服务维护、清理 Dock History 或更改设备连接设置后，文件仍保留在原位置。

## 升级前

Main、全部 SubHost 和客户端一起更新。先让正在做的任务交付，或保存进度再停。**正常关闭 Host 会收回子 Work**，和异常退出后可由原父 Work 继续不同。只想重读资源时使用 Reload，不用为此重启整个 Host。

**已有助手无需重新注册。** 新版服务首次打开记忆库时会自动迁移。原来的对话、记忆、模型和人设继续使用。需要留存升级前的副本时，见[记忆和备份](#记忆和备份)。

[持续模式](../README.md#持续模式)已随引擎提供，不必再装实验插件。旧插件的开关不会迁移，升级后在需要的会话里明确开启。回退程序前先备份会话文件；旧引擎打开只有持续开关、尚未收到回复的会话时，可能把它的原模型换成默认模型。

## Linux 安装或更新

从要安装的工作区执行：

```bash
npm run install:local
aludock service status
```

安装器先核对 checkout 里装的依赖：与 `package-lock.json` 不一致时（例如拉取了新的 Pi 发布）先运行 `npm ci`，一致时不做额外操作。随后构建当前 checkout，在临时目录复制完整根 `package.json` / `package-lock.json` 并运行 `npm ci --omit=dev --ignore-scripts`，再加入 Dock 编译产物和资源。Linux 与 Windows 共用这份物料准备逻辑；只装配已发布的 Pi 资产，不编译或重新打包 Pi。

Linux 将准备好的应用更新到私有安装根的 `dock/`，launcher 直接指向可执行的 `dock/dist/src/cli.js`；更新 user service 后等待 Host ready。旧的外层 npm 依赖目录和锁会移除，旁边的附件及用户资料不动。安装器不运行测试，也不自动回滚。

存在未完成 run、Queue、interaction 或 stopping instance 时，安装默认拒绝。只有明确接受中断这些工作时才使用：

```bash
npm run install:local -- --replace-active
```

替换 Alu Dock 会中断未完成的回答、等待消息和交互；请先完成或停止重要工作。

## Pi 配置与扩展

Alu Dock 自带 Pi。运行 `aludock` 后可在 **Settings → Pi** 查看可用模型，保存 API key 或完成 OAuth 登录。配置继续使用 Pi 原生 `~/.pi/agent/`（或 `PI_CODING_AGENT_DIR`），会话仍保存在其中的 `sessions/`。

模型和登录只在 Main 上配置：Main 的 `models.json`、`auth.json` 和登录，供所有机器上的 Work 使用。每个 Work 每次发请求前向 Main 取一次凭据，订阅账号的登录只在 Main 上刷新；请求本身从 Work 所在的机器发出，用那台机器自己的代理等网络设置。SubHost 上的 `models.json`、`auth.json` 不再被使用，它的 **Settings → Pi** 只管理这台机器的 Pi package。Main 或它的模型服务不可用时，新的请求会报错说明原因，不会改用 SubHost 本机的配置。

两类凭据仍在 Work 所在的机器上读取：只由某个扩展自己定义、Main 上没有的供应商，用扩展自己的密钥（扩展读环境变量的，按扩展的说明在那台机器上配置）；Bedrock 和 Vertex 的云账号（AWS key/profile、Google ADC）由 Pi 在那台机器上读取。所以要用这两家，Main 和 Work 所在的机器都要配好云账号：Main 决定它们能不能选，请求用的是 Work 所在机器的账号。Dock 读一台机器的环境变量时用的是它的登录 shell，所以密钥和代理要写在登录 shell 会读的配置里。

在 `models.json` 里自己加的 `openai-responses` 供应商（比如经 CLIProxyAPI 这类代理转发到 OpenAI 或 Codex），要在供应商一级写上 `"compat": { "supportsStrictMode": true }`：

```json
"my-openai-proxy": {
  "baseUrl": "https://proxy.example.com/v1",
  "api": "openai-responses",
  "compat": { "supportsStrictMode": true },
  "models": [ … ]
}
```

不写时，Pi 发出的工具定义不带 `strict`，OpenAI 会自行把每个工具的所有参数都改成必填，模型就只能给本该省略的参数编一个值，比如给 `dock_create` 编一个不存在的机器名。写上之后，Pi 会按每个工具的定义告诉 OpenAI 哪些参数可以省略。Pi 自带的 `openai-codex` 不用写。改完后，已经运行的 Work 用 `/reload` 生效。

安装 Pi package 使用：

```bash
aludock pi:install <npm、git 或本地 source>
```

命令使用随包 Pi 的 package manager 和 package conventions，写入 Pi global settings，不依赖 `$PATH` 中的 Pi。已经运行的 Work 使用 `/reload` 采用 extension/config 变化。

## 注册扩展服务

让独立应用通过 Main 对接自定义客户端时，在**运行 Main 的用户**家目录创建 `~/.aludock/services.json`（Windows：`%USERPROFILE%\.aludock\services.json`）。例如，假设你的服务在本机监听 `127.0.0.1:29210`：

```json
{
  "voice-demo": 29210
}
```

- 每项是「服务名 → TCP 端口号」，不是 URL。端口是 1–65535 的整数，目标固定为 Main 本机的 `127.0.0.1`。服务名按原文匹配，区分大小写，可以含中文和空格，但不能全为空白。每个名称最多 128 个 UTF-16 代码单元，配置文件最多 1 MiB、2,000 项。
- Main 启动时读一次。没有文件就不注册服务。某个名称或端口无效时，Main 会提醒并跳过该项，其余服务照常注册。文件不可读、不是 JSON 对象或整份配置超限时，Main 会提醒并按空列表启动。
- 增删服务、改名或换端口在 Main 下次启动时生效，Work 的 `/reload` 不会重读。主动重启前请先[安排好运行中的工作](#升级前)。
- **注册不等于在线。** Main 不启动、不探测也不看护这些进程。服务由各自项目管理，在原端口上启动或恢复后，客户端重新连接即可，不用重启 Main。SubHost 上的同名文件不参与转发。

**只登记愿意交给所有受信客户端使用的端口。** 本机有权访问 Dock 的客户端和已配对的远程客户端均可使用全部登记项。Main 不为每个服务另设权限，也不验证占用端口的进程或把设备证书传给它。建议服务只监听回环地址，使用专用端口；若要区分调用者，由应用自己鉴权。登记服务不会开启远程访问，远程接入仍需[启用并配对](../README.md#用手机或远程-desktop-接入)。

这不是 Pi 扩展，不用 `pi:install`。见[客户端接入与可运行的语音示例](client-integration.md#连接扩展服务)。

## 新建 Work 的默认 system

在官方客户端的 **Host 设置 → 默认 system** 选机器，可指定全局 `SYSTEM.md`、一份 Dock 模板，或选「不指定（由 Pi 决定）」。这只影响该机器之后新建的普通 Work，包括助手派出的子 Work。目录保存的默认优先于机器默认，本次明确选择的又优先于目录默认。要看已有 Work 实际用的是哪份，点它的聊天顶栏，在项目状态看「当前 system」。

## 隐藏的模型

模型隐藏列表只有 Main 上一份。列在里面的模型不会出现在任何机器上任何 Work 的模型选择列表和搜索结果里，但模型本身仍可用：Work TUI 输入完整的 `/model provider/模型id` 照样能切换。通常在官方客户端的 **Host 设置** 里管理，在哪台机器的设置页里改都是同一份；也可以直接编辑 Main 的 Host 私有状态目录中的 `model-visibility.json`：

```text
Linux:   ~/.local/state/alu-dock/model-visibility.json（managed service 为 STATE_DIRECTORY 下同名文件）
Windows: %LOCALAPPDATA%\Alu Dock\model-visibility.json
```

```json
{
  "hiddenModels": [
    { "provider": "azure-openai-responses", "id": "gpt-5.6" }
  ]
}
```

`provider` 与 `id` 和 Pi 的写法完全一致（Work TUI 的 `/model` 列表里 `provider/id` 两段）。文件不存在等于什么都不隐藏。Host 每次返回模型列表时现读这个文件，改完不用重启，下次打开模型选择就生效。文件格式写错时，这台机器暂时不隐藏任何模型，Host 设置页会指出问题；在页面上保存一次会写回正确的内容。

## 给 Agent 看的模型

普通 Pi Work 的子 Work 默认沿用父 Work 的模型和 thinking；只有你点名或项目文件写明时才改选。Main 上的助手 Work 采用独立派工策略：可按任务选择可用模型和思考强度，省略模型时用目标机器的正常 Pi 默认，省略 thinking 时用 high，不机械继承聊天的 low 档。模型不支持所选强度时采用最接近的一档，创建结果说明实际选择。速度档位仍须单独获得你的授权。

你说"这次用 deepseek 审查"时，Agent 用 `dock_models` 在一份名单里找到准确的那个模型，而不是在全部模型里猜。名单只有 Main 上一份，SubHost 上的 Work 也读它。通常在官方客户端的 **Host 设置 → 子 Work 模型** 里管理，或者在 Main 上运行 `aludock`，进 **Settings → Pi → Models for child Works**；也可以直接编辑 Main 的 Host 私有状态目录中的 `child-models.json`，和 `model-visibility.json` 在同一个目录：

```json
{
  "models": [
    { "provider": "openai-codex", "id": "gpt-6.1-sol" },
    { "provider": "deepseek", "id": "deepseek-v4-pro" }
  ]
}
```

`provider` 与 `id` 的写法和隐藏列表一样，名单最多 50 个模型，只写模型，不写用途：写给 Agent 的"什么时候用"会被它当成规则，固定的分工请写进项目文件。父 Work 自己的模型总排在第一位；名单里的每个模型会自动附上它支持的 thinking level、上下文长度和能不能看图，这台机器当前用不了的会单独列出。

名单不限制子 Work 能用哪个模型：你点名要的其他模型照样可以用。文件不存在时，父 Work 只会看到它自己的模型。Host 每次被问到时现读这个文件，改完不用重启；格式写错时，Agent 会看到错误原因并可以转告你，设置页也会指出问题，在页面上保存一次会写回正确的内容。

## 模型速度

顶栏「速度 / 持续」里的速度和持续模式分别保存。速度入口读 Main 的支持信息。标准不请求加速，Fast/Ultrafast 可能增加费用；选择模型或思考强度不等于授权加速。可以只设置当前 Work，也可以共享给仍跟随父级的当前和以后子 Work；子 Work 自己的选择优先，恢复跟随后再沿用父级。

支持配置只有 Main 的 Dock 私有状态目录一份：`model-speed-support.json`，不在 Pi 目录。自建代理若使用别的 provider 名称，可显式映射到已登记供应商，例如：

```json
{ "aliases": { "my-proxy": "openai-codex" } }
```

别名只影响速度，不能给代理通道增加持续模式。保存支持文件后，运行中的 Work 在查询或修改速度设置、读取 Pi 模型列表时更新支持信息，不用重建 Work。读取失败保留最近有效信息，不把临时失败当成不支持。修改支持表不会替你选择档位，也不会发模型请求。实际接受哪一档由上游决定；后台整理记忆的速度单独保存在助手设置中。

## 个人助手

Main 启动后自动打开默认助手，不需要新建 Work 或选择助手身份。她使用独立 Worker，不是 Pi 编码 Work，也不自动载入项目的 AGENTS.md 或 Pi 扩展。她能自己读文件、看图片和文本附件、联网、使用启用的业务工具并交付已有文件；改项目、执行命令和长时间施工交给普通 Work。对话长了以后，较早的部分会换成一份交接记录，原话仍然搜得到。

官方客户端从侧栏顶部打开助手聊天、换模型，底部的「助手」管理默认助手的人设、手写设定和滚动整理，也能搜索所有助手的历史、管理共享记忆。没注册其他助手时，侧栏仍只显示原来的名字（初始为 `alu`）。改名由 Main 保存，所有客户端使用同一份，不改会话标题、人设或记忆。

- **中止**只打断这次回答。**重启默认助手**还会停止她的子 Work，但保留同一个 Work、对话和记忆。
- **刷新助手（Reload）**重读当前工作区的配置和扩展，保留对话。默认助手的滚动整理可以在「助手 → 设置」修改启动阈值、保留原话量和完整交接提示词；也可以用命令中心的「立即整理对话」或「立即重试」。滚动整理用当前聊天模型，与长期记忆的整理模型无关。
- **New Session**（或 `/new`）在当前 Work 里从空白开始，不沿用旧对话或交接摘要。模型、思考档位、共享记忆、未到期提醒和未完成委托保留。即使没有发言就重启，打开的也是新会话。[持续模式](../README.md#持续模式)按会话开启，需要时在新会话里再开。

**想找回旧对话时，按用途选择：**

- 只想看当时说了什么，用「助手 → 搜索对话」。New 不会删除历史。
- 想让助手接着故障前的话题聊，从工作列表打开原助手，选择继续或重新启动。
- 想让普通 Work 接着旧上下文做事，选「新建工作 → 恢复保存的 Pi Session…」，或在同一目录的普通 Work 里选 **Resume Session**。如果提示助手仍在使用这段对话，先回到原助手，用 New 开始新会话，再恢复旧档。普通 Work 不会获得助手身份或工具，后续发言也不会写进助手历史。

如果上次的模型不再可用，助手仍可打开，不会自动换通道发送私聊。你可以选择其他模型，或恢复原模型的登录和配置后 Reload。

### 带标签的助手

默认助手的工作区是 Main 上的 `~/.aludock/assistant`。第三方插件可以[按标签创建或找回一个助手 Work](client-integration.md#按标签接入助手)。比如给「故事」准备一个单独的目录，注册后侧栏多出 `alu · 故事`。直接打开它聊天即可，不需要再注册记忆来源。每个助手有自己的对话、起始模型、人设和扩展。目录里的文件都可选：

- `persona.md`、`notes.md`：这个助手的人设和手写设定。缺省使用出厂人设和空白设定，不复制默认助手的私人文件。可以直接改文件，也可以让这位助手自己改。
- `extensions.json`：仅这个助手启用的[工具、命令和手册](agent/assistant-tool-extensions.md)。缺省启用随包联网工具，`[]` 表示不加载扩展。只使用你信任的目录和扩展。
- `assistant.json`：下面是示例，把模型换成 Main 上可用的通道和型号。只需要某一项时，其他字段可以省略。

```json
{
  "model": { "provider": "my-provider", "id": "my-model" },
  "maxReplyTokens": 300,
  "handoff": { "startTokens": 55000, "keepRecentTokens": 12000, "prompt": "写下尚未办完的事和接下来需要的背景。" }
}
```

- `model` 指定首次启动的模型。要给已有的助手换模型，在对话里选；Reload 和 New 都保留当前选择。
- `maxReplyTokens` 是聊天回复预算，填正整数，省略时沿用 Pi 的默认值。开启思考后，Pi 还要为思考和回答预留空间。比如上面的 `300` 不代表正文一定在 300 个 token 处截断。这项设置不限制交接记录或长期记忆整理。
- `handoff` 控制当前对话的滚动整理，省略时用出厂设置。`startTokens` 是开始整理的阈值，`keepRecentTokens` 是要保留的最近原话量。两者都可填 `null` 表示自动，手填时保留量要小于启动值。

修改文件后，在对应助手里 Reload。默认助手只从自己工作区的 `assistant.json` 读取回复预算，模型和滚动整理仍用原来的设置。

带标签的助手按普通 Work 管理。断开客户端不停止它；Main 重启后尝试恢复，故障时可从列表继续或移除。主动停止或移除会收掉子 Work、释放标签和目录，不删除文件和已有记忆。同名再注册是新的 Work，重新选择是否让它参与整理。只有默认助手会被 Main 自动重启。SubHost 不开助手，Main 改为 SubHost 也不接续旧助手，原会话可自行恢复。

### 记忆和备份

默认助手的人设、手写设定以及共享记忆库仍由 Main 助手服务保管。普通 Work 不自动载入这些私人资料：

```text
Linux:   ~/.local/state/alu-dock/assistant/（managed service 为 STATE_DIRECTORY 下的 assistant/）
Windows: %LOCALAPPDATA%\Alu Dock\assistant\
```

- `persona.md`：她的人设。没有这个文件时 Dock 用自带的阿露人设新建一份，之后不再覆盖，升级 Dock 也不动。想换成自己的助手，改它就行。
- `notes.md`：你亲手写的事实和规矩（比如聊天尺度、密钥文件的规矩、本机信息），和别的说法冲突时以这里为准。
- `memory.sqlite`：她经历过的对话（她自己能按关键词和时间搜），从中整理出的记忆和时间线，以及助手设置。Pi 自己的会话文件不动。

她记下的东西分三层：**记忆**是关于你这个人和你们之间的事，少而精；**时间线**是流水账，一段对话一行，写那段时间你们在做什么、聊什么（比如“11月7日 14:00–18:30：在 alu_dock 做助手记忆的后台提炼”），工程上的事也照实写但不写细节；**原话**是全部对话原文。问她“你喜欢什么”用记忆，问“上周我们在干嘛”用时间线，问“当时原话怎么说的”用原话。

在「助手 → 设置 → 参与记忆提炼与整理的助手」里选择后台能读哪些助手的原话。默认助手初始勾选，新增助手要你自己勾选。未勾选的新增助手仍能搜索历史、读取共享记忆，能改自己的人设和手写设定，但不能改共享记忆和时间线。

- **取消勾选**后，后台不再读取该来源的原话。停止或移除带标签的助手也会取消该项。试用、暂停期间的对话照常可搜，不参与提炼、时间线或做梦，也不推迟其他助手的整理。重新勾选只从当时开始，从头整理也不补读。已经形成的记忆仍可查重、合并、整理，出处保留原标签。
- **整理记忆的模型**是另一项设置。没选模型就不整理、不花钱；选「不整理」只暂停后台任务，选回模型后会补读仍在勾选范围内的积压对话。选好模型后，一段对话安静约 10 分钟就开始提炼记忆、写时间线。只读你、助手和别的 Work 说的话，不读工具输出和压缩摘要。安静半小时以上时，后台还会定期把近期记忆和范围内的原话对照、合并。读不成的段会跳过，设置里能看到数量，换模型后会重试。
- **用这个模型从头整理**只重读当前范围内的原话。能完整重建且没人手动调整的自动记忆挪进「已作废」，可逐条恢复；对应的自动时间线重新生成。出处不全在范围内的共享记忆、手动写过或改过的内容都保留。你主动作废或让助手忘掉的事不会因此被记回来。整理期间查询结果可能不完整，费用取决于重读量。也可让助手发起，她会先请你确认。

新记忆可以立即查询。对话开头的常驻记忆和最近一周时间线在 New、Reload、重新打开或交接记录换入时刷新。记错了可在「助手」页改写、作废、删除或恢复，也可直接跟她说。删除记忆会隐藏它的出处、当时紧接着的回答和让她忘掉的那一轮，相关时间线一起收起；别处另说的原话不受影响。单独忘掉时间线的一行不影响原话。你改过的记忆和时间线后台不再改。子 Work 的报告记作 Work 发言，不当成你的原话。

备份用 `aludock assistant:backup 新目录`，在 Main 上运行，不用停 Host。它复制默认助手的两份 Markdown 文件和共享记忆库。带标签助手的整个工作区、默认工作区的扩展与配置、Pi 会话文件请另行备份。不要在 Host 运行时直接复制 `memory.sqlite`，最近的对话可能还在旁边的 `-wal` 文件里。恢复时先停 Host，把备份里的三个文件放回 `assistant/` 状态目录，再启动。

联网作为 `builtin:web` 随 Dock 提供，不要求预装 Pi 扩展。私人业务能力通过工作区的 `extensions.json` 显式配置，保存后在助手空闲时 Reload 生效；旧数据库配置会一次迁移并保留所有参数及扩展数据。普通用户设置页不再放通用 JSON 编辑器。扩展可同时提供工具、主人直接执行的命令和 Skill 声明，详见[助手扩展接口](agent/assistant-tool-extensions.md)。普通 Pi Work 的扩展仍按原方式使用。

助手会发现工作区 `.pi/skills`、向上至仓库根的 `.agents/skills`，以及 Home 下 `.aludock/skills`、`.agents/skills` 和扩展手册。本机扩展没有显式 Skill 声明时，默认发现模块旁的 `skills/` 目录；已有随包手册不必另填路径。提示只列用途和读取位置，匹配任务时再读正文；正常新回复和 Reload 重新发现，不导入整套 Pi 用户身份。点聊天顶栏的名字或对话上方的黄色状态条，可看助手的工具、扩展和手册；有问题时，状态页的 Diagnostics 会列出原因。已有的人设不会被新出厂指导覆盖，若其中写着旧的工具能力或工作分工，需要自行调整。

## Service 命令

```bash
aludock service install [--now]
aludock service start
aludock service stop
aludock service restart
aludock service status
aludock service logs [--lines N] [--follow]
aludock service uninstall
```

Linux 使用 `aludock`、`-c`、`new` 或 `attach` 前，请先用 `aludock service start` 启动后台服务；Windows 日常从客户端托盘管理本机服务。卸载后，Dock History、已保存的 Pi 会话、附件设置和附件文件仍保留在原位置。

需要跨 logout 常驻时，由用户显式启用 linger：

```bash
loginctl enable-linger "$USER"
```

## 排查

```bash
command -v aludock
readlink -f ~/.local/bin/aludock
aludock service status
aludock service logs --lines 200
aludock list --all
```

未经明确授权，不执行安装、替换 active Host 或 service restart。

## Windows 官方发行

在原生 x86_64 Windows 的 Visual Studio Developer terminal 中组装验收包：

```powershell
npm run package:windows
```

完整包构建使用开发机 Node/npm，构建 MSVC Tauri Desktop，安装 Dock production dependencies（其中包含 bundled Pi），检查所有随包 PE 文件的 x64 架构和非系统 DLL 依赖，再生成唯一的 Windows 产物：

```text
clients/official/dist/AluDock-<version>-windows-x86_64-Setup.exe
```

正式构建根据实际改动选择产物。Host/Worker/Pi-only 改动可复用已校验的 `-components.zip` 中的 Desktop/DLL，最终仍交付完整 Setup.exe。

从托盘正常退出 Alu Dock 后运行 Setup，按标准安装器提示完成安装或更新，再从开始菜单打开。构建与安装器的工程边界见[部署文档](agent_maps/deployment.md#本地安装与-windows-发行)。

默认程序目录如下；用户资料仍在原来的带空格目录 `%LOCALAPPDATA%\Alu Dock`，与程序分开。仅启用本机 Dock 时需要满足根 `package.json#engines.node` 的系统 Node.js；纯客户端不需要本机 Node。

```text
%LOCALAPPDATA%\AluDock\AluDock.exe
%LOCALAPPDATA%\AluDock\aludock.cmd
%LOCALAPPDATA%\AluDock\uninstall.exe
%LOCALAPPDATA%\AluDock\dock\
%LOCALAPPDATA%\Alu Dock\logs\host.log
```

Setup 使用每用户模式，维护开始菜单、Windows Apps 与卸载入口。系统 Node.js 由用户安装和维护，Pi 随 Alu Dock 提供。遇到应用未退出或文件被占用的提示时，按安装器指引处理。旧安装方式的用户也使用当前 Setup 流程，命令从程序安装目录调用。

完成 Setup 后，`AluDock.exe` 是日常入口。没有配置时默认随客户端启动本机 Dock；在托盘取消该选择后可只连接远程。本机 Dock 的起停选择独立于当前连接的 Main，因此连接远程 Main 时本机 SubHost 可以继续运行。窗口和托盘先打开，再显示后台的实际起停状态；已有本机或远程连接选择保持不变。

- X 隐藏 Desktop 到托盘，后台工作继续运行。
- **退出 Alu Dock** 正常停止其管理的本机 Host/Worker 后退出界面；有未完成工作时说明原因并保留界面。
- **停止本机 Dock** 只停止本机后台，客户端保留；纯客户端退出不停止远程服务。
- 托盘显示本机真实状态，并只提供该状态下适用的起停操作。
- **更新模型** 调用与 `aludock update model` 相同的 bundled Pi 模型目录刷新能力。
- **随 Windows 登录启动** 保留既有选择；开启后打开同一个客户端，并遵循「随客户端启动本机 Dock」的选择。
- **打开终端设置** 启动随包 `aludock.cmd`；Main/SubHost 角色及连接继续由同一个 TUI Settings 和 Host private state 管理。
- 托盘启动、停止和更新模型会先显示进行中通知，再显示完成或可执行的失败提示；Host 日志仍可从托盘和界面打开。

托盘的「打开终端设置」使用随包命令。也可在程序安装目录使用 PowerShell 调用：

```powershell
.\aludock.cmd
.\aludock.cmd service status
.\aludock.cmd service logs --lines 200
```

Windows 注销或重启会结束当前用户 Host；启用登录启动后，下一次登录由 Desktop 恢复。更新后，`%LOCALAPPDATA%\Alu Dock\` 中的工作记录、机器连接设置、加入 Main 的身份、附件、配对信息和日志均保留，Pi 原生配置和会话仍在原位置。

退出 Alu Dock 后，从 Windows Apps 或安装目录的 `uninstall.exe` 使用标准卸载流程。程序与 Dock/Pi 资料分开存放，卸载后资料保留在原位置。

源码调试可运行 `node dist/src/cli.js host` 与 Tauri dev；日常使用遵循上述客户端和托盘流程。Windows checkout 中的 `npm run install:local` 会构建并运行当前官方 Setup.exe，与最终用户安装使用同一布局和生命周期。Windows Remote Access 使用 TLS 设备配对，本机 Named Pipe 连接无需配对。

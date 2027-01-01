<p align="center">
  <img src="./assets/icon.svg" width="132" alt="Alu Dock 港口徽章">
</p>

<h1 align="center">Alu Dock · 阿露 Dock</h1>

<p align="center">
  <strong>工作留在港口，入口随你切换。</strong><br>
  桌面、Android、SSH，回到同一份 Agent 工作。
</p>

<p align="center">
  开始使用：<a href="#linux-host--ssh">Linux / SSH</a> ·
  <a href="#windows-desktop">Windows</a> ·
  <a href="#用手机或远程-desktop-接入">Android / 远程</a><br>
  <a href="#日常使用">日常使用</a> ·
  <a href="#和助手聊天">和助手聊天</a> ·
  <a href="#持续模式">持续模式</a> ·
  <a href="#开发与接入">开发与接入</a> ·
  <a href="https://github.com/aruru-project/alu-dock/releases">发行包</a> ·
  <a href="./STORY.md">为什么有它</a>
</p>

---

Alu Dock 是你自己的电脑与工作站上的 **Agent 工作港口**。启动一份工作之后，界面只是入口：你可以离开终端，换到桌面或手机，再回来查看、插句话、接着做。

**不只是断开后继续运行，更重要的是：多个入口看到并操作同一份工作，不会因为换入口另开一份副本。** 下文把这份独立托管的工作叫 **Work**。

**[pi-dock](https://github.com/aruru-project/pi/tree/dock/engine) 是 Alu Dock 自主维护的 Agent 引擎。** 编码 Work 与[助手 Work](docs/local-install.md#个人助手) 共用引擎，各自在独立进程中运行。普通 Work 不会因此获得阿露的身份、记忆或私人工具。Alu Dock 面向本机单用户，也能连接你自己的多台机器。

<p align="center">
  <a href="./assets/readme/client-overview.webp">
    <img src="./assets/readme/client-overview.webp" width="100%" alt="官方客户端的桌面与窄屏界面局部预览，展示样例对话、工具和工作列表">
  </a>
</p>

<p align="center">
  <sub>当前官方客户端界面的浏览器设计预览，使用样例数据；不是 Desktop／Android 真机运行截图。</sub><br>
  <sub><a href="./assets/readme/desktop-preview.webp">桌面原图</a> · <a href="./assets/readme/narrow-preview.webp">窄屏原图</a></sub>
</p>

## 能帮你做什么

- **留住工作，随时接手。** 同时推进几个项目，查看各自的运行状态与 Queue；也能通过 Main / SubHost，把你自己的多台机器接到同一入口。
- **让 Agent 把长任务做完。** 支持的模型可以在一轮里执行、等结果、收消息再继续。多个 Work 分别工作，来信会标明是谁发的。
- **继续用 Pi 的能力。** 模型、Thinking、Tools、设置、Session Tree、压缩、扩展交互与项目资源阅读；Pi 的配置和会话仍归 Pi。
- **带入资料，拿走成果。** 上传图片与附件、浏览工作区、下载 Agent 交付文件；明确开启 Dock tools 后，还能让 Agent 帮忙查看其他工作。

各客户端按自己已支持的界面展示能力；一个入口尚未支持的功能，不会因此从 Agent 或其他入口中消失。

## 快速开始

### 先选入口

发行包见 [GitHub Releases](https://github.com/aruru-project/alu-dock/releases)，可用平台与版本以页面实际附件为准。需要自行构建时，见[官方客户端文档](./clients/official/README.md)。

| 使用方式 | 安装或连接方式 | 是否运行本机 Host |
| --- | --- | --- |
| **Linux / SSH** | 从源码安装下方的 Dock Host，运行 `aludock` | 是，使用 `systemd --user` |
| **Linux Desktop · x86_64** | Linux ZIP 中的 `AluDock` 是客户端；另装本机 Host，或连接远程 Host | 按需；ZIP 不包含 Host |
| **Windows Desktop · x86_64** | 使用 `AluDock-<version>-windows-x86_64-Setup.exe` | 默认随客户端启动，也可关闭该选项只连远程 |
| **Android · ARM64** | 安装对应 APK，再与已有 Host 配对 | 否，连接远程 Host |

### Linux Host / SSH

需要 **Node.js ≥ 24.22.1** 和可用的 `systemd --user`。从源码安装：

```bash
git clone https://github.com/aruru-project/alu-dock.git
cd alu-dock
npm ci
npm run install:local
aludock service status
aludock
```

安装会安装或更新当前用户的后台服务，并等待它就绪。找不到 `aludock` 时，检查 `~/.local/bin` 是否在 `PATH` 中；更新前先完成或停止重要工作。

第一次使用，在 Hub 的 **Settings → Pi** 中保存 API key 或完成 OAuth 登录，再选择 **New** 创建工作。创建时可阅读并选择 system（这份 Work 的基础系统提示来源），也可保存为当前目录的默认；已有有效默认时会直接用于创建。

> **需要退出 SSH / 注销后仍常驻？** 由你主动执行 `loginctl enable-linger "$USER"`。仅离开 Work 界面与结束整个用户登录会话不是一回事。安装、更新与资料位置见[本地安装文档](./docs/local-install.md)。

### Windows Desktop

正常退出旧版 Alu Dock 后运行 Setup，按安装器提示安装或更新，再从开始菜单打开 **Alu Dock**。

客户端默认启动本机 Dock。只有启用本机 Host 时才需要 **Node.js ≥ 24.22.1**；在托盘取消“随客户端启动本机 Dock”后，可作为纯客户端连接远程。Pi 随 Alu Dock 提供，不需要另装系统 Pi。

第一次配置 Pi 或连接 SubHost，可从托盘的 **打开终端设置** 进入同一套 Hub 设置。窗口关闭与退出的区别见下方[工作会在什么时候停止](#工作会在什么时候停止)。

### 用手机或远程 Desktop 接入

远程访问**默认关闭**，本机 Desktop 连接不需要配对。

1. 在 Host 本机的 Hub **Devices** 中打开 **Remote Access**，再打开一次五分钟连接窗口。
2. 在远程客户端输入可达的 Host 地址与端口，发起配对。
3. 核对客户端显示的四位 PIN，在本机 Hub 确认。配对后使用双方保存的证书身份连接。

Host 的地址需要能从客户端访问；防火墙与端口映射由你安排。之后换 IP、域名或映射端口，不会改变已经配对的身份。

**多台电脑共同托管工作**是另一条入口：在 Main Hub 的 **Machines** 中连接 SubHost。手机连 Host 与 SubHost 加入 Main 不是同一种配对；具体设置见[多机器部署](./docs/agent_maps/deployment.md#mainsubhost-startup-composition)。

## 日常使用

### 和助手聊天

Main 启动后，默认助手就已经在工作列表里。桌面和手机从侧栏顶部打开她，终端从 **Hub → Continue** 进入。不用新建 Work。

- **换个话题，从头聊。** 在当前助手里选 **New Session** 或输入 `/new`。新会话不带旧对话和交接摘要，模型、长期记忆、未到期提醒和未完成委托保留。想查原话，用「助手 → 搜索对话」。
- **把不同场景分开聊。** 插件[按标签注册助手](./docs/client-integration.md#按标签接入助手)后，侧栏会多出类似 `alu · 故事` 的入口。每个助手可以用不同的模型、人设和扩展，彼此共享长期记忆和历史检索。
- **决定哪些对话用来整理记忆。** 在「助手 → 设置」里勾选来源。新增助手默认不勾选，勾选前的对话仍可搜索，后台不会补读。详见[记忆和备份](./docs/local-install.md#记忆和备份)。

### 在终端里进入工作

```bash
aludock                         # 打开 Hub，选择工作
aludock -c                      # 继续当前目录最近的工作；没有则新建
aludock new --cwd "$PWD" --name demo
# 关闭弹层、清空输入框后按 Ctrl+D，回到 shell，工作继续
aludock attach demo             # 重新进入仍存活的工作
aludock list                     # 查看工作与下一步动作
aludock status demo              # 查看一份工作的状态
```

命令里的工作名称需要精确且唯一。未命名或重名的工作，从 Hub 选择；需要恢复中断的工作时，用 `aludock open demo` 或 Hub 的继续入口，而不是 `attach`。

### 持续模式

离开界面后，**所有 Work 都能继续运行**。持续模式（Persistent）解决的是另一个问题：长任务还没做完时，模型可以在同一轮里等构建、收同伴的报告、继续验证，交付最终答复后结束。它不会在答完后反复请求模型。需要按目标自动开下一轮时，用 [Dock Goal](./docs/agent/plan-goal.md)。

目前支持通过 Codex 订阅直连的 `openai-codex/gpt-6.3-astra`。以模型列表和当前 Work 显示的能力为准，其他通道即使模型同名也可能不支持。普通思考、工具和 Work 协作不要求开启持续模式。

| 想做什么 | 操作 |
| --- | --- |
| 新建时开启 | 官方客户端在新建工作时选择持续模式。终端进 Hub → New，进入要用的目录后按 **Ctrl+P** |
| 修改当前会话 | 官方客户端点顶栏的 **速度 / 持续** 或 **持续模式**。终端用 `/settings persistent`，也可发送 `/persistent on`、`/persistent off` |
| 查询而不切换 | `/persistent status`。单独发送 `/persistent` 会切换开关 |
| 结束等待 | 发消息可以提前唤醒；中止当前回复会取消这次等待。关闭持续模式后，接下来的请求恢复普通思考 |

- **默认关闭，只影响当前 Work 的这段会话。** 重开原会话保留开关，不接着上次的等待或计时。新会话、子 Work、复制对话都不继承。切到不支持的模型会关闭，切回后按需再开。速度单独保存，可以另选是否让子 Work 跟随。
- **思考档位仍可改。** 持续模式接管主对话的推理方式。编码 Work 上的“压缩 high”表示内置压缩和普通对话使用 high；阿露的“普通 high”只表示普通对话偏好，她的滚动整理不用这项设置。
- **等待和预算是两件事。** “等待至”是本次等待预计结束的时间；“本轮预算至”是滚动时间预算，初始 24 小时，每持续工作 12 小时后在下一次请求时续期。任务可以提前结束，这也不是费用上限。完成、取消或异常结束后清除本轮计时。

升级时请将 Main、所有 SubHost 和客户端一起更新。旧实验插件的开关不会自动迁移；升级后在需要的会话重新开启。原生模式不需要另装插件。

### 工作会在什么时候停止

| 操作 | 对工作的影响 |
| --- | --- |
| **离开 Work** | 关闭弹层、输入框为空时按 **Ctrl+D**，只离开终端界面，工作继续 |
| **中止当前回复** | 结束当前回复，把尚未交给 Agent 的本人草稿取回输入框；其他 Work 的来信留在会话里，不会变成你的草稿 |
| **普通 Work 或带标签助手：Stop** | 结束这份 Work（终端示例：`aludock stop demo`），保留文件和已保存的会话。带标签助手还会释放标签和目录，同名再注册是新的 Work |
| **默认助手：重启** | 对默认助手执行 Stop 时，Main 会收回她的子 Work，重新打开同一个助手 Work，保留原对话和记忆 |
| **Reload** | 重读资源，保留会话与子 Work。正在回复时，等这轮完成或中止后再重载 |
| **正常关闭 Host** | 本机 Worker 结束，子 Work 随父 Work 收回。下次启动尝试恢复已保存的顶层 Work，不自动续跑模型回答 |
| **Host 异常退出** | 有可恢复会话的子 Work 仍挂在原父 Work 下，显示“中断，可继续”。父 Work 再发消息时沿原对话继续，跨机器也一样 |
| **Windows 窗口 X** | 隐藏到托盘，本机工作继续；“退出 Alu Dock”会先正常停止它管理的本机后台，停止受阻时保留界面并说明原因 |

> SubHost 离线时，Main 上的 Stop 只永久收回这份 Work 在 Main 上的地址，不会排队重试。远端进程可能仍在运行，重连后可能以新地址出现。需要立即停掉它时，请在那台机器上操作。

`aludock forget demo` 移除一份已停止、中断或出现故障的工作，`aludock prune --stopped` 批量清理已停止的记录。两者都不删除 Pi Session 或项目文件。默认助手不能移除。

### 配置、文件与跨工作协作

- **规划与目标**：`/dock-plan 需求` 先调查，审阅编辑后决定执行或继续讨论；`/dock-goal 目标` 自动推进，裸命令管理暂停、继续与追加轮数。见 [使用说明](docs/agent/plan-goal.md)。

**Pi 配置与扩展。** Hub **Settings → Pi** 管理登录；模型、凭据、packages 和 Session 仍在 Pi 原生目录 `~/.pi/agent/`（或 `PI_CODING_AGENT_DIR`），不需要另装系统 Pi：

```bash
aludock pi:install <source>      # npm、git 或本地 Pi package
aludock update model             # 从上游刷新模型目录，不升级程序
```

这两条命令不要求 Host 正在运行。已运行的 Work 用 **`/reload`** 采用变化；普通 `/reload` 只重读本地模型目录，不为更新目录访问上游。详见 [Pi 配置与扩展](./docs/local-install.md#pi-配置与扩展)。

**文件与成果。** 上传附件永久保存在 Host，图片同时作为 Agent 原生图片输入；工作区浏览直接读取项目文件。Agent 临时交付不复制或永久保存原文件，来源变化、Work Stop 或 Host 重启后可能不可用，请及时下载。存储目录、备份与迁移见[本地安装文档](./docs/local-install.md#位置)。

**让 Agent 协作。** 让它替你新开一份独立工作，用 `dock_create`，可同时交代首个任务；让它为自己的任务找帮手，用 `dock_spawn`。子 Work 列在父 Work 下，只向父 Work 汇报。你能点进去查看、插话或叫停。父 Work 停止时，它的子 Work 一起停。

- 首个任务、来信、进度和最终结果都标明发送者。接收不等于读完或交付；显示“结果送达未确认”时，先核对接收方会话，再决定是否重发。终端用 `/work-messages` 查看长消息和等待收到的报告。
- 协作工具默认开启。普通编码 Work 用 `/dock-tools off` 关闭。工具许可不是系统沙箱，给了 `bash` 就是给了完整 shell。阿露的私聊、记忆和工具授权不随派工复制。
- 有权限的 Agent 可用 `dock_persistent({})` 查询，在你明确要求时修改自己或直属子 Work 的持续开关。具体用法见[协作手册](./docs/agent/dock-tools.md)。

### 出问题时

```bash
aludock service status
aludock service logs --lines 200
aludock diagnostics              # 本机保存的 Agent 运行故障
aludock diagnostics --limit 1 --verbose
```

SubHost 的故障记录在那台机器上查看。服务未启动时显式执行 `aludock service start`；普通 Hub / Work 入口不会偷偷启动或重启服务。

## 工作为什么能留下来

```text
官方 Desktop / Android · Hub / Work TUI · 自定义 Client
                         │
                     Protocol V2
                         │
                  Dock Host Service
              托管工作身份、生命周期与路由
                         │
                   Agent Worker
                 pi-dock（编码 / 助手）
```

**Host 托管工作，Worker 运行 Agent，Client 提供入口。** 客户端不直连 Worker，也不接触 Agent 私有存储；客户端离开或连接中断，不会因此结束工作。正常关闭 Host、Windows 主动退出及明确 Stop 的边界见[日常使用](#工作会在什么时候停止)。

两种模式通过同一条路径启动。各部分的职责以 [STORY.md](./STORY.md) 和[工程入口](./AGENTS.md)为准。

## 开发与接入

**给自定义客户端接入独立服务。** 例如，语音服务仍由自己的项目运行，手机应用通过已配对的 Main 按名称打开语音通道。不用给语音服务另开公网端口，服务没启动也不影响 Dock。见[注册扩展服务](./docs/local-install.md#注册扩展服务)和[客户端接入与 WebSocket 示例](./docs/client-integration.md#连接扩展服务)。

根目录是 Node.js / TypeScript ESM 项目；官方客户端使用独立的 pnpm、Rust / Cargo 与 Tauri 构建边界。

```text
src/                 Host、Worker、TUI 与 Protocol V2
clients/official/    官方 Desktop / Android 客户端
test/                Dock 测试与 Pi SDK 兼容检查
scripts/             构建、安装与开发入口
assets/              产品标识与 README 配图
docs/                接入、架构、验证与部署文档
```

<details>
<summary><strong>从源码运行开发 Host 与 CLI</strong></summary>

准备 Node.js ≥ 24.22.1，在仓库根目录执行 `npm ci`。两个终端连接同一个开发 socket：

```bash
# terminal 1
export ALU_DOCK_SOCKET="${XDG_RUNTIME_DIR:-$HOME/.alu-dock/run}/alu-dock-dev.sock"
npm run serve
```

```bash
# terminal 2
export ALU_DOCK_SOCKET="${XDG_RUNTIME_DIR:-$HOME/.alu-dock/run}/alu-dock-dev.sock"
npm run cli
```

默认是未配置持久状态文件的临时 Host，不具备完整安装后的持久工作记录、永久附件和远程 / 多机器入口。需要这些能力时，为 `serve` 显式提供 `--state`，见[部署文档](./docs/agent_maps/deployment.md)。

开发 socket **不等于用户资料隔离**：创建真实 Pi Worker 仍会使用当前用户与项目的 Pi 环境。测试隔离按 [QA 约定](./docs/qa.md)执行。

```bash
npm run check
npm test                         # 完整改动或合并前，按影响范围运行
npm run test:sdk-upgrade          # 升级 Pi 依赖时的独立兼容检查
```

普通测试不访问外部模型；真实模型 smoke、安装或更换本机运行版本、后台服务起停须单独获得明确授权。

</details>

<details>
<summary><strong>开发、预览与构建官方客户端</strong></summary>

需要 Node.js ≥ 24.22.1、Corepack / pnpm 10、Rust 1.88，以及当前平台的 Tauri 2 构建依赖，详见[客户端开发环境](./clients/official/README.md#开发环境)。

```bash
npm run client:install
npm run client:test              # 前端测试，同时检查 Rust 格式
npm run client:build             # Vue 类型检查与前端构建
npm run client:check             # 合并前一次：完整客户端检查，与发布检查相同
```

浏览器只用于**样例界面预览**，不是可以连接真实 Host 的 Web Client。日常热更新用 `npm run client:dev`；临时验收或截图使用不监听文件的统一入口：

```bash
cd clients/official
corepack pnpm verify:preview
```

真实 Desktop 开发使用 `corepack pnpm tauri dev`。Linux ZIP、Windows Setup 和 Android APK 的环境与构建命令见[官方客户端文档](./clients/official/README.md)。

</details>

## 深入了解

| 你想了解什么 | 从这里读 |
| --- | --- |
| 产品目标与边界 | [STORY.md](./STORY.md) |
| 本地安装、更新、备份与服务 | [本地安装](./docs/local-install.md) · [部署](./docs/agent_maps/deployment.md) |
| 自定义客户端接入 | [Client integration](./docs/client-integration.md) · [Protocol 与 Host](./docs/agent_maps/control.md) |
| Work 身份与 Agent 运行 | [Instance](./docs/agent_maps/instance.md) · [Worker / runtime](./docs/agent_maps/runtime.md) |
| 各种界面的实现与设计 | [官方客户端](./clients/official/README.md) · [Hub / Work TUI](./docs/agent_maps/tui.md) · [客户端设计理念](./docs/client-design-principles.md) |
| 测试与 Pi 升级 | [QA](./docs/qa.md) · [Pi SDK 兼容检查](./docs/pi-sdk-upgrades.md) |
| 参与项目开发 | [AGENTS.md](./AGENTS.md) |

## 许可证

整个仓库采用 [Apache License 2.0](./LICENSE)。

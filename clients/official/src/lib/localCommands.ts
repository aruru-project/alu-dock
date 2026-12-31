import controlCommandNames from '../../../../src/shared/local-control-command-names.json' with { type: 'json' }

export type ControlSection = 'commands' | 'dock-tools' | 'sessions' | 'tree' | 'new-session' | 'rename-session' | 'compact-session' | 'reload-session' | 'models' | 'thinking' | 'speed' | 'tools' | 'resources' | 'settings' | 'quick-buttons' | 'system'
export type LocalControlAction = 'stop' | 'restoreQueue' | 'refresh'

export interface LocalControlCommand {
  readonly id: string
  readonly name: string
  readonly label: string
  readonly keywords: string
  readonly description: string
  readonly section?: ControlSection
  readonly action?: LocalControlAction
}

/** 客户端拥有的控制操作。命令面板和输入框建议共用这一份目录。 */
export const localControlCommands: readonly LocalControlCommand[] = [
  { id: 'session_new', name: controlCommandNames.session_new, label: 'New Session', keywords: '新建会话 work', description: '在当前 Work 开始一段空白 Session', section: 'new-session' },
  { id: 'stop', name: controlCommandNames.stop, label: 'Stop Work', keywords: '停止工作 instance', description: '停止当前 Work；执行前需要确认', action: 'stop' },
  { id: 'reload', name: controlCommandNames.reload, label: 'Reload Session', keywords: '重新加载 resources', description: '保留当前 Session，重新读取已加载资源', section: 'reload-session' },
  { id: 'resume', name: controlCommandNames.resume, label: 'Resume Session', keywords: '恢复会话 pi session', description: '切换到当前 Work 保存的其他 Session', section: 'sessions' },
  { id: 'tree', name: controlCommandNames.tree, label: 'Session Tree', keywords: '会话树 navigate fork clone', description: '浏览、切换或分叉当前会话树', section: 'tree' },
  { id: 'model', name: controlCommandNames.model, label: 'Set Model', keywords: '切换模型', description: '切换当前模型', section: 'models' },
  { id: 'thinking', name: controlCommandNames.thinking, label: 'Set Thinking', keywords: '思考等级', description: '调整思考等级', section: 'thinking' },
  { id: 'speed', name: controlCommandNames.speed, label: '模型速度', keywords: '速度 fast ultrafast 标准', description: '设置当前 Work 或包含子 Work 的速度档位', section: 'speed' },
  { id: 'name', name: controlCommandNames.name, label: 'Rename Session', keywords: '重命名会话', description: '修改当前 Session 名称', section: 'rename-session' },
  { id: 'compact', name: controlCommandNames.compact, label: 'Compact Context', keywords: '压缩上下文', description: '手动压缩当前上下文', section: 'compact-session' },
  { id: 'dequeue', name: controlCommandNames.dequeue, label: 'Restore Queue', keywords: '取回排队消息', description: '把尚未执行的消息取回输入框', action: 'restoreQueue' },
  { id: 'refresh', name: controlCommandNames.refresh, label: '刷新状态', keywords: '刷新 重新连接 reconnect reload status', description: '重新读取工作列表和当前 Work 的状态', action: 'refresh' },
  { id: 'tools', name: controlCommandNames.tools, label: 'Active Tools', keywords: '启用工具', description: '查看或切换可用工具', section: 'tools' },
  { id: 'settings', name: controlCommandNames.settings, label: 'Settings', keywords: '设置', description: '查看或修改 Pi 设置', section: 'settings' },
  { id: 'state', name: controlCommandNames.state, label: 'Project Status', keywords: '当前状态 git branch', description: '查看 Work、Git、Session 与已加载能力', section: 'resources' },
  { id: 'resources', name: controlCommandNames.resources, label: 'Loaded Resources', keywords: '资源 diagnostics skill context', description: '打开 Project Status 的资源与诊断', section: 'resources' },
]

/** Present only for Main's resident assistants. Older Main versions keep one continuous conversation. */
interface AssistantControls { displayName: string; workspaces: boolean }

export function controlSectionAvailable(section: ControlSection, assistant?: AssistantControls): boolean {
  if (!assistant) return true
  if (section === 'new-session') return assistant.workspaces
  return !['sessions', 'tree', 'settings', 'system'].includes(section)
}

export function controlCommandAvailable(name: string, assistant?: AssistantControls): boolean {
  if (!assistant) return true
  if (name === 'fork' || name === 'clone') return false
  const section = localControlCommand(name)?.section
  return !section || controlSectionAvailable(section, assistant)
}

export function workControlCommands(assistant?: AssistantControls): readonly LocalControlCommand[] {
  if (!assistant) return localControlCommands
  return localControlCommands.filter(command => controlCommandAvailable(command.name, assistant)).map(command => {
    if (command.section === 'new-session') return { ...command, description: '空白对话，历史可查，记忆、提醒和委托保留' }
    if (command.name === 'stop') return { ...command, label: `重启${assistant.displayName || '助手'}`, description: '打断当前回复、停止她的子 Work；对话和记忆保留' }
    if (command.name === 'reload') return { ...command, label: '刷新助手（Reload）', description: assistant.workspaces
      ? '重读当前设定、记忆和扩展，保留对话'
      : '重新读入人设、手写设定、记忆和工具扩展，对话接着原来的' }
    if (command.name === 'tools') return { ...command, label: '她能用的工具', description: '查看实际注册的工具、扩展来源和可用状态' }
    if (command.section === 'compact-session') return { ...command, label: '立即整理对话', description: '现在就把较早的对话整理成交接记录，不等对话变长' }
    if (command.name === 'resources') return { ...command, label: '扩展和 Skills', description: '查看她加载的工具扩展、Skills 和加载问题' }
    if (command.section === 'resources') return { ...command, label: '助手状态', description: '查看她的模型、对话用量、工具和可用 Skills' }
    return command
  })
}

export function filterLocalControlCommands(query: string, assistant?: AssistantControls): LocalControlCommand[] {
  const normalized = query.toLowerCase()
  const commands = workControlCommands(assistant)
  if (!normalized) return [...commands]
  return commands
    .flatMap((command, index) => {
      const name = command.name.toLowerCase()
      if (name.startsWith(normalized)) return [{ command, index, rank: 0 }]
      if (name.includes(normalized)) return [{ command, index, rank: 1 }]
      return []
    })
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.command)
}

export function localControlCommand(name: string): LocalControlCommand | undefined {
  return localControlCommands.find((command) => command.name === name)
}

/** 仅把完整、无参数的本地命令识别为客户端操作。 */
export function submittedLocalControl(text: string): LocalControlCommand | undefined {
  const match = text.match(/^\/([^\s/]+)\s*$/)
  return match ? localControlCommand(match[1] ?? '') : undefined
}

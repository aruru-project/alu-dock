<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { Brain, ChevronRight, Cpu, GitFork, History, Info, LayoutList, MousePointerClick, Pencil, Pin, Plus, RefreshCw, RotateCw, Search, Settings, Square, Undo2, Wrench, Zap } from '@lucide/vue'
import {
  getCommandCompletions,
  getCommandContent,
  runCatalogCommand,
  setActiveTools,
  setModel,
  setThinking,
  updateSetting,
} from '../lib/bridge'
import { currentConnectionCall, requireConnectionContext } from '../lib/hostResult'
import type { OperationTarget } from '../lib/operationBinding'
import { userErrorMessage as errorMessage } from '../lib/userError'
import { catalogSourceLabel, commandGoesToComposer, filterCatalogCommands, filterCommandPaletteItems } from '../lib/commandSuggest'
import { dockToolsState } from '../lib/dockTools'
import { localControlCommands, workControlCommands, type ControlSection, type LocalControlCommand } from '../lib/localCommands'
import { settingDescription, settingLabel, settingOptionLabel, settingValueLabel } from '../lib/settingLabels'
import { formatContextUsage, isResidentAssistant, thinkingLabel, workPresence } from '../lib/uiBoundaries'
import SessionManager from './SessionManager.vue'
import QuickButtonsEditor from './QuickButtonsEditor.vue'
import ModelSpeedSetting from './ModelSpeedSetting.vue'
import ResourceDocument from './ResourceDocument.vue'
import WorkPersistent from './WorkPersistent.vue'
import WorkSystemPicker from './WorkSystemPicker.vue'
import { storeToRefs } from 'pinia'
import { useAppStore } from '../stores/app'
import { useCommandCatalogStore } from '../stores/command-catalog'
import { useCommandConsoleStore } from '../stores/command-console'
import { useControlPanelStore } from '../stores/control-panel'
import { useInputStore } from '../stores/input'
import { useQuickButtonsStore } from '../stores/quick-buttons'
import { useWorkActionsStore } from '../stores/work-actions'
import { useSurfacesStore } from '../stores/surfaces'
import { useExtensionUiStore } from '../stores/extension-ui'
import type {
  CommandArgumentCompletion,
  CommandInfo,
  ModelInfo,
  ResourceInfo,
  SettingInfo,
  SettingKey,
  SettingValue,
  ThinkingLevel,
  ToolInfo,
  Work,
} from '../lib/types'

const props = defineProps<{ work: Work; section: ControlSection; compactionPending: boolean }>()
const app = useAppStore()
const panel = useControlPanelStore()
const { models, tools, resources, settings, speedSetting, speedLoading, speedError, loading, loadErrors } = storeToRefs(panel)
const { loadSection } = panel
const catalog = useCommandCatalogStore()
const commandConsole = useCommandConsoleStore()
// Once this panel shows a failure, the Work result entry does not repeat it.
let panelMounted = true
onUnmounted(() => { panelMounted = false })
function showFailure(cause: unknown) {
  error.value = errorMessage(cause)
  if (panelMounted) app.failureShown(cause)
}
const quickButtons = useQuickButtonsStore()
const { runQuickButton, quickButtonDisabled, quickButtonVisible } = useInputStore()
const workActions = useWorkActionsStore()
const { openMachineSettings } = workActions
const surfaces = useSurfacesStore()
const extensionUi = useExtensionUiStore()
const commandQuestion = computed(() => extensionUi.isCurrent(props.work) && !!(extensionUi.activeRequest || extensionUi.activeSummary))
const questionButton = ref<HTMLButtonElement | null>(null)
watch(() => surfaces.answeringOverCommands, async (answering, wasAnswering) => {
  if (!answering && wasAnswering) { await nextTick(); questionButton.value?.focus({ preventScroll: true }) }
})
const commandCancellable = computed(() => commandConsole.hasActiveOperation || commandQuestion.value)
const commandAbortError = ref('')
const commandOutput = ref<HTMLElement | null>(null)
let followingCommandOutput = true
function rememberCommandScroll() {
  const output = commandOutput.value
  if (output) followingCommandOutput = output.scrollHeight - output.scrollTop - output.clientHeight <= 4
}
function showLatestCommandOutput() {
  if (isResidentAssistant(props.work) && followingCommandOutput && commandOutput.value) commandOutput.value.scrollTop = commandOutput.value.scrollHeight
}
watch(() => commandConsole.entries.length, () => { void nextTick(showLatestCommandOutput) })
async function cancelCommand() {
  commandAbortError.value = ''
  const work = props.work
  const context = app.connectionContext
  await workActions.abortCurrentRun(cause => {
    if (!panelMounted || !context || !app.contextMatches(context) || props.section !== 'commands'
      || props.work.id !== work.id || props.work.runtimeGeneration !== work.runtimeGeneration) return false
    commandAbortError.value = errorMessage(cause)
    return true
  })
}
const presence = computed(() => workPresence(props.work))
const thinkingOverridden = computed(() => props.work.executor.persistent?.enabled && props.work.executor.persistent.overridesThinking)
const residentAssistant = computed(() => isResidentAssistant(props.work))
const handoffRetry = computed(() => workActions.handoffRetries.get(props.work.id))
const emit = defineEmits<{
  section: [section: ControlSection]
  prefill: [name: string]
  compact: [customInstructions?: string]
  close: []
  stop: []
  restoreQueue: []
  refresh: []
  title: [title: string, body?: string]
  size: [size: 'default' | 'wide' | 'tree']
}>()

const localControlIcons = {
  session_new: Plus,
  stop: Square,
  resume: History,
  tree: GitFork,
  model: Cpu,
  thinking: Brain,
  speed: Zap,
  name: Pencil,
  compact: Zap,
  reload: RotateCw,
  dequeue: Undo2,
  refresh: RefreshCw,
  tools: Wrench,
  settings: Settings,
  state: Info,
  resources: LayoutList,
  'quick-buttons': Pin, system: LayoutList,
} as const
/** Managing quick buttons lives only in the palette; it is not a slash command. */
const manageQuickButtons: LocalControlCommand = { id: 'quick-buttons', name: '', label: '管理快捷按钮', keywords: '快捷按钮 钉住 自定义 quick button pin', description: '新建、修改、排序或删除输入框下方的快捷按钮', section: 'quick-buttons' }
const switchSystem: LocalControlCommand = { id: 'system', name: '', label: '切换 system', keywords: 'system prompt 模板 系统提示 SYSTEM.md', description: '更换当前 Work 的基础 system 并重新加载', section: 'system' }
const staticCommands = computed(() => [...workControlCommands(surfaces.assistantControls).filter(command => command.id !== 'speed' || panel.speedAvailable), manageQuickButtons, ...(residentAssistant.value ? [] : [switchSystem])].map((command) => ({ ...command, icon: localControlIcons[command.id as keyof typeof localControlIcons] })))

const commandSearch = ref('')
const modelSearch = ref('')
const toolSearch = ref('')
const resourceSearch = ref('')
const settingsSearch = ref('')
const selectedSettingKey = ref<SettingKey | ''>('')
const settingDraft = ref('')
const selectedCommandReferenceId = ref('')
const commandDetailMode = ref<'runner' | 'content' | ''>('')
const commandArguments = ref('')
let commandDraftRevision = 0
watch([commandArguments, selectedCommandReferenceId, commandDetailMode], () => { commandDraftRevision++ }, { flush: 'sync' })
const argumentCompletions = ref<CommandArgumentCompletion[]>([])
const argumentCompletionsLoading = ref(false)
const commandContentText = ref('')
const commandContentLoading = ref(false)
let commandCompletionTimer = 0
let commandCompletionEpoch = 0
let commandContentEpoch = 0
const MAX_VISIBLE_COMMAND_CONTENT_CHARS = 4_000_000
const commandSelectedIndex = ref(0)
const commandSearchInput = ref<HTMLInputElement | null>(null)
const commandArgsInput = ref<HTMLInputElement | null>(null)
const commandRunButton = ref<HTMLButtonElement | null>(null)
const selectedResource = ref<ResourceInfo | null>(null)
const pending = ref('')
let panelTargetRevision = 0
/** What a slow Model, Thinking, tool or setting change is doing while its controls are disabled. */
const pendingChange = computed(() => {
  const [kind, ...rest] = pending.value.split(':')
  const target = rest.join(':')
  if (kind === 'model') return `正在切换 Model 到 ${target}…`
  if (kind === 'thinking') return `正在把思考档位改为 ${target}…`
  if (kind === 'tool') return `正在更新工具 ${target}…`
  if (kind === 'setting') {
    const setting = settings.value?.settings.find((item) => item.key === target)
    return setting ? `正在保存“${settingLabel(setting.key)}”…` : '正在保存设置…'
  }
  return ''
})
const error = ref('')
const dockToolsOperationId = ref('')
// A settings write that fails after the reply is reported by the live event.
onUnmounted(panel.onWriteFailed((message) => { error.value = message }))
// Resources reloaded by the Agent close the open resource document.
watch(resources, (value) => { if (!value) selectedResource.value = null })

const selectedCommand = computed(() => catalog.commands.find((item) => item.referenceId === selectedCommandReferenceId.value) ?? null)
const parameterlessBuiltin = computed(() => {
  const command = selectedCommand.value
  return residentAssistant.value && command?.source.kind === 'built-in' && command.argumentCompletions === false && !command.argumentHint
})
const dockToolsCommand = computed(() => catalog.commands.find((item) => item.name === 'dock-tools') ?? null)
const dockTools = computed(() => dockToolsState(props.work.extensionStatus))
const dockToolsLabel = computed(() => dockTools.value === 'on' ? '已开启' : dockTools.value === 'unavailable' ? '当前不可用' : '已关闭')
const dockToolsBusy = computed(() => pending.value === 'command:dock-tools' || (!!dockToolsOperationId.value && commandConsole.isActive(dockToolsOperationId.value)))
const dockToolsEntries = computed(() => dockToolsOperationId.value
  ? commandConsole.entries.filter((entry) => entry.operationId === dockToolsOperationId.value)
  : [])
const selectedSetting = computed(() => settings.value?.settings.find((item) => item.key === selectedSettingKey.value) ?? null)
const speedPending = ref(false)
let speedSaveRevision = 0
watch(() => panel.workTarget, () => { speedSaveRevision++; speedPending.value = false }, { flush: 'sync' })
const sessionMode = computed(() => props.section as 'sessions' | 'tree' | 'new-session' | 'rename-session' | 'compact-session' | 'reload-session')
const filteredStaticCommands = computed(() => filterCommandPaletteItems(staticCommands.value, commandSearch.value))
const catalogCommands = computed(() => {
  const localNames = new Set(localControlCommands.map((command) => command.name))
  return catalog.commands.filter((item) => !localNames.has(item.name))
})
const filteredCommands = computed(() => filterCatalogCommands(catalogCommands.value, commandSearch.value))
/** Every quick button, including those the row has no room for. */
const filteredQuickButtons = computed(() => filterCommandPaletteItems(
  quickButtons.buttons.filter(quickButtonVisible).map((button) => ({ id: button.text, label: button.name, keywords: button.text, description: '', button })),
  commandSearch.value,
).map((item) => item.button))
const commandSelections = computed(() => [
  ...filteredQuickButtons.value.map((item) => ({ kind: 'quick' as const, item })),
  ...filteredStaticCommands.value.map((item) => ({ kind: 'static' as const, item })),
  ...filteredCommands.value.map((item) => ({ kind: 'catalog' as const, item })),
])
const staticOffset = computed(() => filteredQuickButtons.value.length)
const catalogOffset = computed(() => staticOffset.value + filteredStaticCommands.value.length)
const commandFooter = computed(() => {
  const count = catalogCommands.value.length
  if (residentAssistant.value) {
    if (catalog.state === 'idle' || catalog.state === 'loading') return '正在读取她的可用命令…'
    if (catalog.state === 'failed') return '命令暂时没有读到，其他操作仍可使用'
    return `${count} 个助手命令 · 点击选择 · ↑↓ 移动`
  }
  if (catalog.state === 'idle' || catalog.state === 'loading') return '正在同步当前 Session 的 Extension、Skill 和 Prompt 命令…'
  if (catalog.state === 'truncated') return `显示 ${count} 个 Pi 命令（目录未完整返回）`
  if (catalog.state === 'failed') return 'Pi 命令目录暂时不可用 · Work 操作仍可使用'
  return `${count} 个 Pi 命令 · 点击选择 · ↑↓ 移动`
})
const filteredModels = computed(() => {
  const query = modelSearch.value.trim().toLowerCase()
  return (models.value?.models ?? []).filter((model) => !query || `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(query))
})
const filteredTools = computed(() => {
  const query = toolSearch.value.trim().toLowerCase()
  return (tools.value?.tools ?? []).filter((tool) => !query || `${tool.name} ${tool.description} ${tool.source?.kind ?? ''} ${tool.source?.package ?? ''}`.toLowerCase().includes(query))
})
const currentSystem = computed(() => {
  const source = resources.value?.systemSource
  switch (source?.kind) {
    case 'dock-template': return `Dock 模板 · ${source.name}`
    case 'project-system': return source.otherDirectory ? '其他目录 .pi/SYSTEM.md' : '项目 .pi/SYSTEM.md'
    case 'global-system': return '全局 SYSTEM.md'
    case 'pi-builtin': return 'Pi 内置默认'
    default: return undefined
  }
})
const filteredResources = computed(() => {
  const query = resourceSearch.value.trim().toLowerCase()
  return (resources.value?.resources ?? []).filter((resource) => !query || `${resource.kind} ${resource.name} ${resource.source?.kind ?? ''} ${resource.source?.package ?? ''}`.toLowerCase().includes(query))
})
const resourceGroups = computed(() => ([
  { kind: 'extension' as const, label: 'Extensions' },
  { kind: 'skill' as const, label: '已加载 Skills' },
  { kind: 'prompt' as const, label: 'Prompts' },
  { kind: 'context' as const, label: 'Project Context' },
].map((group) => ({ ...group, items: filteredResources.value.filter((resource) => resource.kind === group.kind) }))
  .filter(group => !residentAssistant.value || group.kind === 'skill' || group.items.length)))
const filteredDiagnostics = computed(() => {
  const query = resourceSearch.value.trim().toLowerCase()
  return (resources.value?.diagnostics ?? []).filter((diagnostic) => !query || `${diagnostic.severity} ${diagnostic.message}`.toLowerCase().includes(query))
})
const filteredSettings = computed(() => {
  const query = settingsSearch.value.trim().toLowerCase()
  return (settings.value?.settings ?? []).filter(setting => setting.key !== 'modelSpeed' || panel.speedAvailable).filter((setting) => !query || `${settingLabel(setting.key)} ${settingDescription(setting.key)} ${settingValueLabel(setting.key, setting.value)} ${setting.key}`.toLowerCase().includes(query))
})

watch(commandSearch, () => { commandSelectedIndex.value = 0 })
watch([commandArguments, selectedCommand], () => scheduleArgumentCompletions())
onUnmounted(() => window.clearTimeout(commandCompletionTimer))
watch(commandSelections, (items) => {
  commandSelectedIndex.value = Math.max(0, Math.min(commandSelectedIndex.value, items.length - 1))
})
watch(commandSelectedIndex, async () => {
  await nextTick()
  document.getElementById(`cmd-opt-${commandSelectedIndex.value}`)?.scrollIntoView({ block: 'nearest' })
})

/** 子面板（Model/Thinking/Tools/Settings）共用一组键盘游标：方向键移动、Enter 激活、跟随滚动。 */
const optionCursor = ref(0)
const thinkingPanel = ref<HTMLElement | null>(null)
watch([filteredModels, filteredTools, filteredSettings], () => { optionCursor.value = 0 })
watch(optionCursor, async () => {
  await nextTick()
  const option = document.getElementById(`cc-opt-${optionCursor.value}`)
  // Thinking has no search input. Keep the focused button and the arrow selection together.
  if (thinkingPanel.value?.contains(document.activeElement)) option?.focus({ preventScroll: true })
  option?.scrollIntoView({ block: 'nearest' })
})

const systemFromStatus = ref(false)
const workTarget = [() => app.activeConnectionId, () => app.connectionContext?.selectionGeneration,
  () => props.work.id, () => props.work.hostId, () => props.work.ownerHostEpoch] as const
watch([...workTarget, () => props.work.runtimeGeneration], (current, previous) => {
  // A successful reload can advance this same Work before its reply returns.
  if (workTarget.some((_, i) => current[i] !== previous[i])) systemFromStatus.value = false
  panelTargetRevision++
  if (pending.value.startsWith('command:')) pending.value = ''
  panel.reset()
  // The choices the user opened belong to that session. Don't silently reload
  // the same buttons for a different session under the pointer or Enter key.
  if (previous.length && ['models', 'thinking', 'tools', 'new-session'].includes(props.section)) {
    surfaces.closeControl()
    return
  }
  selectedResource.value = null
  selectedCommandReferenceId.value = ''
  commandDetailMode.value = ''
  argumentCompletions.value = []
  commandContentText.value = ''
  dockToolsOperationId.value = ''
  commandAbortError.value = ''
  error.value = ''
  void loadSection(props.section)
}, { immediate: true })
watch(() => props.section, (section) => {
  if (section !== 'system') systemFromStatus.value = false
  selectedResource.value = null
  selectedSettingKey.value = ''
  optionCursor.value = 0
  error.value = ''
  void loadSection(section)
  if (section === 'thinking') void nextTick(() => thinkingPanel.value?.focus())
})

async function closeResource() {
  const contentRef = selectedResource.value?.contentRef
  selectedResource.value = null
  await nextTick()
  if (contentRef) document.getElementById(`resource-${contentRef}`)?.focus()
}

const systemTrigger = ref<HTMLButtonElement | null>(null)
function openStatusSystem() {
  systemFromStatus.value = true
  emit('section', 'system')
}
async function leaveSystem() {
  emit('title', '')
  if (!systemFromStatus.value) { emit('close'); return }
  systemFromStatus.value = false
  emit('section', 'resources')
  await nextTick()
  // The dialog's section watcher first sets its normal initial focus.
  window.requestAnimationFrame(() => systemTrigger.value?.focus())
}

function forwardSessionTitle(title: string, body?: string) {
  emit('title', title, body)
}

function sessionActionFinished() { emit('close') }

function forwardSessionCompact(customInstructions?: string) {
  emit('compact', customInstructions)
}

function activateStatic(item: LocalControlCommand) {
  if (item.section === 'quick-buttons') quickButtons.cancelEdit()
  if (item.section) emit('section', item.section)
  else if (item.action === 'stop') emit('stop')
  else if (item.action === 'refresh') emit('refresh')
  else emit('restoreQueue')
}

function activateCommandIndex(index = commandSelectedIndex.value) {
  const selected = commandSelections.value[index]
  if (!selected) return
  if (selected.kind === 'quick') { if (!quickButtonDisabled(selected.item)) void runQuickButton(selected.item) }
  else if (selected.kind === 'static') activateStatic(selected.item)
  else activateCatalogCommand(selected.item)
}

/** 图钉：命令带进快捷按钮表单，文本停在命令名后，可以接着写参数，再保存。 */
function pinCommand(name: string, takesArguments: boolean) {
  quickButtons.edit({ name, text: takesArguments ? `/${name} ` : `/${name}`, mode: 'send' })
  emit('section', 'quick-buttons')
}

/** prompt/skill 命令的本质是发一条消息：草稿空着时直接填进输入框交回对话；
 *  草稿有内容时不覆盖用户文本，留在面板走运行表单。extension 命令有独立输出，始终走运行表单。 */
function activateCatalogCommand(item: CommandInfo) {
  if (commandGoesToComposer(item)) {
    emit('prefill', item.name)
    return
  }
  openCommandRunner(item)
}

/** 子面板键盘处理：方向键移动游标、Enter 激活当前项。 */
function handleOptionKeydown<T>(event: KeyboardEvent, items: readonly T[], activate: (item: T) => void) {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    optionCursor.value = Math.min(optionCursor.value + 1, items.length - 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    optionCursor.value = Math.max(optionCursor.value - 1, 0)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const item = items[optionCursor.value]
    if (item) activate(item)
  }
}

function handleCommandKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    commandSelectedIndex.value = Math.min(commandSelectedIndex.value + 1, commandSelections.value.length - 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    commandSelectedIndex.value = Math.max(commandSelectedIndex.value - 1, 0)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    activateCommandIndex()
  }
}

function openCommandRunner(command: CommandInfo) {
  selectedCommandReferenceId.value = command.referenceId
  commandArguments.value = ''
  argumentCompletions.value = []
  commandDetailMode.value = 'runner'
  followingCommandOutput = true
  void nextTick(() => { (commandArgsInput.value ?? commandRunButton.value)?.focus(); showLatestCommandOutput() })
}

function backToCatalog() {
  commandCompletionEpoch += 1
  commandContentEpoch += 1
  window.clearTimeout(commandCompletionTimer)
  commandDetailMode.value = ''
  argumentCompletions.value = []
  void nextTick(() => commandSearchInput.value?.focus())
}

function scheduleArgumentCompletions() {
  window.clearTimeout(commandCompletionTimer)
  const command = selectedCommand.value
  if (commandDetailMode.value !== 'runner' || !command?.argumentCompletions) {
    commandCompletionEpoch += 1
    argumentCompletions.value = []
    argumentCompletionsLoading.value = false
    return
  }
  const prefix = commandArguments.value
  const epoch = ++commandCompletionEpoch
  argumentCompletionsLoading.value = true
  commandCompletionTimer = window.setTimeout(() => void loadArgumentCompletions(command, prefix, epoch), 160)
}

async function loadArgumentCompletions(command: CommandInfo, prefix: string, epoch: number) {
  try {
    const result = await currentConnectionCall(app, (context) => getCommandCompletions(props.work.id, command.referenceId, prefix, context))
    if (epoch !== commandCompletionEpoch || selectedCommand.value?.referenceId !== command.referenceId || commandArguments.value !== prefix) return
    argumentCompletions.value = result.referenceId === command.referenceId ? result.items ?? [] : []
  } catch (cause) {
    if (epoch === commandCompletionEpoch) {
      argumentCompletions.value = []
      error.value = errorMessage(cause)
    }
  } finally {
    if (epoch === commandCompletionEpoch) argumentCompletionsLoading.value = false
  }
}

function chooseArgumentCompletion(item: CommandArgumentCompletion) {
  commandArguments.value = item.value
  void nextTick(() => commandArgsInput.value?.focus())
}

async function openCommandContent(command: CommandInfo) {
  selectedCommandReferenceId.value = command.referenceId
  commandDetailMode.value = 'content'
  commandContentText.value = ''
  commandContentLoading.value = true
  error.value = ''
  const epoch = ++commandContentEpoch
  try {
    const context = app.connectionContext
    if (!context) return
    let cursor: string | undefined
    let revision = ''
    const seenCursors = new Set<string>()
    let pageCount = 0
    do {
      pageCount += 1
      if (pageCount > 128) throw new Error('Prompt 内容过长，当前客户端无法完整显示。')
      if (cursor) {
        if (seenCursors.has(cursor)) throw new Error('Prompt 内容没有完整读出，请重新打开。')
        seenCursors.add(cursor)
      }
      const page = await currentConnectionCall(app, (captured) => getCommandContent(props.work.id, command.referenceId, cursor, captured))
      if (epoch !== commandContentEpoch || selectedCommand.value?.referenceId !== command.referenceId || commandDetailMode.value !== 'content') return
      if (page.referenceId !== command.referenceId || !page.available) {
        error.value = '这条 Prompt 当前没有可读取的内容。'
        return
      }
      if (revision && page.revision !== revision) throw new Error('Prompt 内容已更新，请重新打开。')
      revision = page.revision
      if (commandContentText.value.length + page.text.length > MAX_VISIBLE_COMMAND_CONTENT_CHARS) {
        throw new Error('Prompt 内容过长，当前客户端无法完整显示。')
      }
      commandContentText.value += page.text
      cursor = page.complete ? undefined : page.nextCursor
      if (page.complete) break
    } while (cursor)
  } catch (cause) {
    if (epoch === commandContentEpoch) {
      commandContentText.value = ''
      error.value = errorMessage(cause)
    }
  } finally {
    if (epoch === commandContentEpoch) commandContentLoading.value = false
  }
}

async function executeCatalogCommand(command: CommandInfo, argumentsText: string): Promise<boolean> {
  if (pending.value) return false
  const operationId = crypto.randomUUID()
  const targetRevision = panelTargetRevision
  const section = props.section
  pending.value = `command:${command.name}`
  error.value = ''
  commandConsole.beginOperation(operationId, command.name, argumentsText)
  if (command.name === 'dock-tools') dockToolsOperationId.value = operationId
  try {
    const target = app.captureOperationTarget(requireConnectionContext(app), props.work.id)
    const result = await runCatalogCommand(target.instanceId, command.name, argumentsText, operationId, target)
    commandConsole.receiveReceipt(operationId, result.receipt)
    return true
  } catch (cause) {
    if (commandConsole.operationSucceeded(operationId)) return true
    const recorded = commandConsole.failOperation(operationId, errorMessage(cause))
    if (recorded && panelMounted && targetRevision === panelTargetRevision && props.section === section
      && commandConsole.entries.some(entry => entry.operationId === operationId && entry.level === 'error')) app.failureShown(cause)
    return false
  } finally {
    if (targetRevision === panelTargetRevision) pending.value = ''
  }
}

async function runSelectedCommand() {
  const command = selectedCommand.value
  if (!command) return
  followingCommandOutput = true
  const revision = commandDraftRevision
  if (await executeCatalogCommand(command, commandArguments.value)
    && panelMounted && revision === commandDraftRevision) commandArguments.value = ''
}

async function toggleDockTools() {
  const command = dockToolsCommand.value
  if (!command || dockTools.value === 'unavailable') return
  await executeCatalogCommand(command, dockTools.value === 'on' ? 'off' : 'on')
}

async function applySessionChoice(key: string, change: (target: OperationTarget) => Promise<unknown>) {
  if (pending.value) return
  const revision = panelTargetRevision
  const current = () => panelMounted && revision === panelTargetRevision
  pending.value = key
  error.value = ''
  try {
    await currentConnectionCall(app, context => change(app.captureOperationTarget(context, props.work.id)))
    if (current()) emit('close')
  } catch (cause) {
    if (current()) showFailure(cause)
  } finally {
    if (current()) pending.value = ''
  }
}

function chooseModel(model: ModelInfo) {
  if (isCurrentModel(model)) return
  return applySessionChoice(`model:${model.provider}/${model.id}`, target => setModel(target.instanceId, model.provider, model.id, target))
}

function chooseThinking(level: ThinkingLevel) {
  if (props.work.executor.thinkingLevel === level) return
  return applySessionChoice(`thinking:${level}`, target => setThinking(target.instanceId, level, target))
}

function toggleTool(tool: ToolInfo) {
  if (!tools.value || tools.value.truncated) return
  const names = tools.value.tools.filter((item) => item.name === tool.name ? !tool.active : item.active).map((item) => item.name)
  return applySessionChoice(`tool:${tool.name}`, target => setActiveTools(target.instanceId, names, target))
}

function settingValueDescription(setting: SettingInfo) {
  return settingValueLabel(setting.key, setting.value)
}

function anthropicExtraUsageWarning(setting: SettingInfo) {
  const value = setting.value
  return value !== null && typeof value === 'object' && (!('anthropicExtraUsage' in value) || value.anthropicExtraUsage !== false)
}

function openSetting(setting: SettingInfo) {
  if (!setting.writable) {
    emit('close')
    return
  }
  selectedSettingKey.value = setting.key
  settingDraft.value = setting.valueType === 'object' ? JSON.stringify(setting.value, null, 2) : String(setting.value ?? '')
  emit('title', settingLabel(setting.key))
  emit('size', 'default')
}

function saveSettingDraft(setting: SettingInfo) {
  let value: SettingValue
  if (setting.valueType === 'integer') {
    const raw = settingDraft.value.trim()
    const label = settingLabel(setting.key)
    if (!/^-?\d+$/.test(raw)) { error.value = `${label}需要填写整数`; return }
    const number = Number(raw)
    if (!Number.isSafeInteger(number)) { error.value = `${label}超出可填写的范围`; return }
    if (setting.min != null && number < setting.min) { error.value = `${label}不能小于 ${setting.min}`; return }
    if (setting.max != null && number > setting.max) { error.value = `${label}不能大于 ${setting.max}`; return }
    value = number
  } else if (setting.valueType === 'object') {
    try { value = JSON.parse(settingDraft.value) as SettingValue }
    catch { error.value = `${settingLabel(setting.key)}的内容格式有误`; return }
  } else {
    value = settingDraft.value
  }
  void saveSetting(setting, value)
}

async function saveSpeed(value: SettingValue) {
  if (!speedSetting.value?.writable || speedPending.value) return
  const revision = ++speedSaveRevision
  const identity = panel.modelIdentity
  const workId = props.work.id
  const section = props.section
  const current = () => panelMounted && revision === speedSaveRevision && identity === panel.modelIdentity
  speedPending.value = true
  error.value = ''
  try {
    const result = await currentConnectionCall(app, context => updateSetting(workId, 'modelSpeed', value, app.captureOperationTarget(context, workId)))
    if (!current()) return
    panel.acceptSpeedSetting(result.setting)
    if (props.section === section) emit('close')
  } catch (cause) {
    if (current()) showFailure(cause)
  } finally {
    if (revision === speedSaveRevision) speedPending.value = false
  }
}

async function saveSetting(setting: SettingInfo, value: SettingValue) {
  if (!settings.value || !setting.writable || pending.value) return
  pending.value = `setting:${setting.key}`
  error.value = ''
  try {
    const result = await currentConnectionCall(app, (context) => updateSetting(props.work.id, setting.key, value, app.captureOperationTarget(context, props.work.id)))
    const current = settings.value
    const index = current?.settings.findIndex((item) => item.key === result.setting.key) ?? -1
    if (current && index >= 0) current.settings[index] = result.setting
    emit('close')
  } catch (cause) {
    showFailure(cause)
  } finally {
    pending.value = ''
  }
}

function runLabel(value: string) {
  return ({ never: '尚未运行', succeeded: '已完成', failed: '失败', aborted: '已中止', interrupted: '已打断' } as Record<string, string>)[value] ?? '状态已更新'
}

function isCurrentModel(model: ModelInfo) {
  const current = props.work.executor.model
  return current?.provider === model.provider && current.id === model.id
}

</script>

<template>
  <div class="control-center-port">
    <div v-if="pendingChange" class="alu-dialog-status" role="status"><span><span class="alu-agent-activity-spinner" /> {{ pendingChange }}</span></div>
    <div v-if="error" class="alu-dialog-error">{{ error }}</div>
    <div v-if="section !== 'resources' && loadErrors[section]" class="alu-dialog-error">{{ loadErrors[section] }}<button type="button" @click="loadSection(section, true)">重试</button></div>
    <div v-if="!['commands', 'dock-tools', 'resources', 'system', 'thinking'].includes(section) && loading.has(section)" class="alu-dialog-loading"><span class="alu-agent-activity-spinner" />正在读取当前工作状态…</div>

    <template v-else-if="section === 'commands'">
      <div v-if="commandAbortError" class="alu-dialog-error">{{ commandAbortError }}<button type="button" class="alu-link-button" :disabled="workActions.aborting" @click="cancelCommand">重试中止</button></div>
      <div v-if="commandCancellable" class="cmd-palette-footer cmd-center-cancel-row" role="status"><span>{{ commandQuestion ? '有问题等待你回答。' : '命令正在执行。' }}</span><button v-if="commandQuestion" ref="questionButton" type="button" class="button secondary" @click="surfaces.showQuestion(true)">{{ surfaces.questionHidden ? '继续回答' : '回答问题' }}</button><button type="button" class="button secondary" :disabled="workActions.aborting" @click="cancelCommand">{{ workActions.aborting ? '中止中…' : '中止命令' }}</button></div>
      <template v-if="!commandDetailMode">
        <div class="cmd-palette-search-wrap">
          <span class="cmd-palette-search-icon"><Search :size="15" /></span>
          <input ref="commandSearchInput" v-model="commandSearch" class="cmd-palette-input" :placeholder="residentAssistant ? '搜索助手操作和命令…' : '搜索 Work 操作、Extension、Skill 和 Prompt…'" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="cmd-palette-list" :aria-activedescendant="commandSelections.length ? `cmd-opt-${commandSelectedIndex}` : undefined" autofocus @keydown="handleCommandKeydown" />
          <kbd class="cmd-palette-kbd">ESC</kbd>
          <button class="cmd-palette-close" aria-label="关闭" @click="$emit('close')">×</button>
        </div>
        <div id="cmd-palette-list" class="cmd-palette-list" role="listbox">
          <template v-if="filteredQuickButtons.length">
            <div class="cmd-palette-group">快捷按钮</div>
            <button v-for="(item, index) in filteredQuickButtons" :key="item.id" :id="`cmd-opt-${index}`" class="cmd-palette-item cmd-palette-quick" :class="{ selected: commandSelectedIndex === index }" role="option" :aria-selected="commandSelectedIndex === index" :disabled="quickButtonDisabled(item)" @mouseenter="commandSelectedIndex = index" @click="runQuickButton(item)">
              <span class="cmd-palette-item-icon"><MousePointerClick :size="13" /></span>
              <span class="cmd-palette-item-copy"><span class="cmd-palette-item-top"><span class="cmd-palette-item-label">{{ item.name }}</span><span class="cmd-palette-item-hint">{{ item.mode === 'send' ? '立即发送' : '填入输入框' }}</span></span><span class="cmd-palette-item-desc">{{ item.text }}</span></span>
            </button>
          </template>
          <div v-if="filteredStaticCommands.length" class="cmd-palette-group">Work 操作</div>
          <div v-for="(item, index) in filteredStaticCommands" :key="item.id" class="cmd-palette-item-row">
            <button :id="`cmd-opt-${staticOffset + index}`" class="cmd-palette-item" :class="{ selected: commandSelectedIndex === staticOffset + index, 'is-important': item.id === 'stop' }" role="option" :aria-selected="commandSelectedIndex === staticOffset + index" @mouseenter="commandSelectedIndex = staticOffset + index" @click="activateStatic(item)">
              <span class="cmd-palette-item-icon"><component :is="item.icon" :size="13" /></span>
              <span class="cmd-palette-item-copy"><span class="cmd-palette-item-top"><span class="cmd-palette-item-label">{{ item.label }}</span></span><span class="cmd-palette-item-desc">{{ item.description }}</span></span>
            </button>
            <button v-if="item.name" type="button" class="cmd-palette-pin" :aria-label="`把 /${item.name} 做成快捷按钮`" title="做成快捷按钮" @click="pinCommand(item.name, false)"><Pin :size="13" /></button>
          </div>
          <template v-if="filteredCommands.length">
            <div class="cmd-palette-group">{{ residentAssistant ? '助手命令' : 'Pi Commands' }}</div>
            <div v-for="(item, index) in filteredCommands" :key="item.referenceId" class="cmd-palette-item-row">
              <button :id="`cmd-opt-${catalogOffset + index}`" class="cmd-palette-item" :class="{ selected: commandSelectedIndex === catalogOffset + index }" role="option" :aria-selected="commandSelectedIndex === catalogOffset + index" @mouseenter="commandSelectedIndex = catalogOffset + index" @click="activateCatalogCommand(item)">
                <span class="cmd-palette-item-icon"><ChevronRight :size="13" /></span>
                <span class="cmd-palette-item-copy"><span class="cmd-palette-item-top"><span class="cmd-palette-item-label">/{{ item.name }}<span v-if="item.argumentHint" class="cmd-palette-item-argument"> {{ item.argumentHint }}</span></span><span class="cmd-palette-item-hint">{{ residentAssistant && item.source.kind === 'built-in' ? '内置' : catalogSourceLabel(item.source.kind) }}</span></span><span class="cmd-palette-item-desc">{{ item.description || 'Dock 未提供说明' }}</span></span>
              </button>
              <button v-if="item.contentAvailable" type="button" class="cmd-palette-content-btn" :aria-label="`查看 /${item.name} 的 Prompt 内容`" @click="openCommandContent(item)">内容</button>
              <button type="button" class="cmd-palette-pin" :aria-label="`把 /${item.name} 做成快捷按钮`" title="做成快捷按钮" @click="pinCommand(item.name, true)"><Pin :size="13" /></button>
            </div>
          </template>
          <div v-if="!filteredQuickButtons.length && !filteredStaticCommands.length && !filteredCommands.length" class="cmd-palette-empty">{{ catalog.state === 'idle' || catalog.state === 'loading' ? '正在读取命令…' : '无匹配命令' }}</div>
        </div>
        <div class="cmd-palette-footer">{{ commandFooter }}<button v-if="catalog.state === 'failed'" type="button" @click="loadSection('commands', true)">重试读取命令</button></div>
      </template>

      <template v-else-if="selectedCommand && commandDetailMode === 'runner'">
        <div class="cmd-center-header"><button class="cmd-center-back" aria-label="返回命令列表" :disabled="!!pending" @click="backToCatalog">←</button><div class="cmd-center-identity"><strong>/{{ selectedCommand.name }}</strong><span>{{ residentAssistant && selectedCommand.source.kind === 'built-in' ? '内置' : catalogSourceLabel(selectedCommand.source.kind) }}</span></div><button class="cmd-palette-close" aria-label="关闭" @click="$emit('close')">×</button></div>
        <div class="cmd-center-description">{{ selectedCommand.description || 'Dock 未提供此命令的说明。' }}</div>
        <form class="cmd-center-command-form" @submit.prevent="runSelectedCommand"><span class="cmd-center-command-prefix">/{{ selectedCommand.name }}</span><input v-if="!parameterlessBuiltin" ref="commandArgsInput" v-model="commandArguments" class="cmd-center-args" :placeholder="selectedCommand.argumentHint || '参数（可留空）'" autocomplete="off" spellcheck="false" /><button ref="commandRunButton" class="cmd-center-run" :disabled="!!pending">{{ pending && !parameterlessBuiltin ? '运行中…' : '运行' }}</button></form>
        <div v-if="argumentCompletionsLoading || argumentCompletions.length" class="cmd-center-completions" role="listbox" aria-label="参数候选">
          <button v-for="(item, index) in argumentCompletions" :key="`${item.value}:${index}`" type="button" class="cmd-center-completion" @click="chooseArgumentCompletion(item)"><strong>{{ item.label }}</strong><span v-if="item.description">{{ item.description }}</span></button>
          <div v-if="argumentCompletionsLoading && !argumentCompletions.length" class="cmd-center-completion-loading">正在读取参数候选…</div>
        </div>
        <div ref="commandOutput" class="cmd-center-output" role="log" aria-live="polite" @scroll="rememberCommandScroll">
          <div v-for="entry in commandConsole.entries" :key="entry.id" class="cmd-center-entry" :class="[`cmd-center-entry-${entry.kind}`, entry.level ? `is-${entry.level}` : '']"><span class="cmd-center-entry-marker">{{ entry.kind === 'command' ? '›' : entry.kind === 'status' ? '·' : entry.level === 'error' ? '!' : entry.level === 'warning' ? '△' : '│' }}</span><div class="cmd-center-entry-text">{{ entry.text }}</div></div>
          <div v-if="!commandConsole.entries.length" class="cmd-center-output-empty">命令结果只显示在这里。</div>
        </div>
        <div class="cmd-palette-footer cmd-center-footer">{{ pending || commandConsole.hasActiveOperation ? '命令正在执行，关闭面板后仍继续运行。' : parameterlessBuiltin ? 'Esc 关闭' : 'Enter 运行 · Esc 关闭' }}</div>
      </template>

      <template v-else-if="selectedCommand && commandDetailMode === 'content'">
        <div class="cmd-center-header"><button class="cmd-center-back" aria-label="返回命令列表" @click="backToCatalog">←</button><div class="cmd-center-identity"><strong>/{{ selectedCommand.name }}</strong><span>Prompt 内容</span></div><button class="cmd-palette-close" aria-label="关闭" @click="$emit('close')">×</button></div>
        <div v-if="commandContentLoading && !commandContentText" class="alu-dialog-loading"><span class="alu-agent-activity-spinner" />正在读取 Prompt…</div>
        <pre v-else class="cmd-center-content">{{ commandContentText }}</pre>
        <div class="cmd-palette-footer cmd-center-footer">内容仅供查看 · 选择命令后仍会回到输入框确认发送</div>
      </template>
    </template>

    <QuickButtonsEditor v-else-if="section === 'quick-buttons'" />

    <section v-else-if="section === 'dock-tools'" class="dock-tools-panel">
      <header class="dock-tools-header">
        <span class="dock-tools-mark"><Wrench :size="18" /></span>
        <div><h3>Dock Tools</h3><p>当前 Work</p></div>
        <span class="dock-tools-state" :data-state="dockTools">{{ dockToolsLabel }}</span>
        <button type="button" class="dock-tools-close" aria-label="关闭 Dock Tools" @click="$emit('close')">×</button>
      </header>
      <div class="dock-tools-explanation">
        <strong>{{ dockTools === 'on' ? 'Agent 可以使用 Dock 能力' : 'Agent 目前不能使用 Dock 能力' }}</strong>
        <p>包括交付文件、联系其他 Work，以及创建新的 Work。</p>
      </div>
      <div v-if="dockTools === 'unavailable'" class="alu-dialog-error">当前 Work 没有提供 Dock Tools。</div>
      <div v-else-if="!dockToolsCommand && (catalog.state === 'idle' || catalog.state === 'loading')" class="dock-tools-loading"><span class="alu-agent-activity-spinner" />正在读取当前 Work 的可用命令…</div>
      <div v-else-if="catalog.state === 'failed'" class="alu-dialog-error">命令暂时没有读到。<button type="button" @click="loadSection('dock-tools', true)">重试读取</button></div>
      <div v-else-if="!dockToolsCommand" class="alu-dialog-error">当前 Work 没有提供 Dock Tools 开关。</div>
      <button v-else type="button" class="dock-tools-toggle" :class="{ active: dockTools === 'on', pending: dockToolsBusy }" :aria-label="dockTools === 'on' ? '关闭当前 Work 的 Dock Tools' : '开启当前 Work 的 Dock Tools'" :aria-pressed="dockTools === 'on'" :disabled="dockToolsBusy" data-modal-initial @click="toggleDockTools">
        <span class="dock-tools-toggle-copy"><strong>{{ dockToolsBusy ? '正在更新…' : '允许当前 Work 使用 Dock Tools' }}</strong><small>{{ dockToolsBusy ? '等待当前 Work 确认' : dockTools === 'on' ? '已开启' : '已关闭' }}</small></span>
        <span class="alu-toggle-track" :class="{ 'is-on': dockTools === 'on' }" aria-hidden="true"><i /></span>
      </button>
      <div v-if="dockToolsEntries.some((entry) => entry.level === 'error')" class="cmd-center-output dock-tools-output" role="log" aria-live="polite">
        <div v-for="entry in dockToolsEntries.filter((item) => item.level === 'error')" :key="entry.id" class="cmd-center-entry is-error"><span class="cmd-center-entry-marker">!</span><div class="cmd-center-entry-text">{{ entry.text }}</div></div>
      </div>
    </section>

    <SessionManager
      v-else-if="['sessions', 'tree', 'new-session', 'rename-session', 'compact-session', 'reload-session'].includes(section)"
      :work="work"
      :mode="sessionMode"
      :compaction-pending="compactionPending"
      @finished="sessionActionFinished"
      @compact="forwardSessionCompact"
      @title="forwardSessionTitle"
      @close="$emit('close')"
    />

    <section v-else-if="section === 'speed' || (section === 'settings' && selectedSettingKey === 'modelSpeed')" class="model-options" :key="panel.workTarget">
      <WorkPersistent v-if="work.executor.persistent" :work="work" />
      <div v-if="speedError" class="alu-dialog-error">{{ speedError }}<button type="button" @click="panel.refreshSpeed()">重试</button></div>
      <div v-if="speedLoading" class="alu-dialog-loading" role="status"><span class="alu-agent-activity-spinner" />正在读取模型速度…</div>
      <ModelSpeedSetting v-if="speedSetting" v-show="panel.speedAvailable || !work.executor.persistent" :setting="speedSetting" :child="!!work.parentId" :pending="speedPending" @save="saveSpeed" />
      <p v-else-if="!work.executor.persistent && !speedLoading && !speedError" class="alu-project-status-note">这台 Dock 尚未提供模型速度设置。聊天和模型选择照常可用。</p>
    </section>

    <section v-else-if="section === 'models'" class="alu-select-panel">
      <p v-if="work.compacting" class="alu-dialog-status">上下文正在压缩。更改 Model 或 Thinking 仅用于后续调用，不会取消或重跑本次压缩。</p>
      <div class="ui-dialog-search-wrap"><input v-model="modelSearch" class="ui-dialog-input ui-dialog-search" placeholder="搜索名称、内容或 ID…" @keydown="handleOptionKeydown($event, filteredModels, chooseModel)" /></div>
      <div class="ui-dialog-options">
        <button v-for="(model, index) in filteredModels" :key="`${model.provider}/${model.id}`" :id="`cc-opt-${index}`" class="ui-dialog-option" :class="{ 'is-current': isCurrentModel(model), 'is-cursor': optionCursor === index }" :disabled="!!pending" @click="chooseModel(model)"><span class="ui-dialog-option-marker">{{ isCurrentModel(model) ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-top"><span class="ui-dialog-option-label">{{ model.provider }}/{{ model.id }}</span><span v-if="isCurrentModel(model)" class="ui-dialog-option-badge">CURRENT</span></span><span v-if="model.name && model.name !== model.id" class="ui-dialog-option-detail"><span>{{ model.name }}</span></span>
          <span v-if="model.persistent" class="ui-dialog-option-detail">支持持续模式{{ model.persistent.overridesThinking ? ' · 开启时替代普通思考档位' : '' }}</span>
          <span v-else-if="app.payload?.host.supportsPersistent || work.executor.persistent" class="ui-dialog-option-detail">{{ work.executor.persistent?.enabled ? '不支持持续模式。切换将关闭，切回需重新开启' : '不支持持续模式' }}</span></span></button>
        <div v-if="models && !filteredModels.length" class="ui-dialog-empty">没有匹配项</div>
      </div>
      <div class="alu-model-visibility-entry"><span>有些模型不常用？</span><button type="button" @click="openMachineSettings()">管理隐藏的模型</button></div>
    </section>

    <section v-else-if="section === 'thinking'" ref="thinkingPanel" class="ui-dialog-options" tabindex="-1" @keydown="handleOptionKeydown($event, models?.availableThinkingLevels ?? [], chooseThinking)">
      <p v-if="thinkingOverridden" class="alu-dialog-status">主对话使用持续模式。{{ residentAssistant ? '关闭后使用以下思考档位。' : '以下档位用于内置压缩，关闭持续模式后也用于普通对话。' }}</p>
      <p v-if="work.compacting" class="alu-dialog-status">上下文正在压缩。更改 Model 或 Thinking 仅用于后续调用，不会取消或重跑本次压缩。</p>
      <p v-if="loading.has(section)" class="alu-dialog-pending" role="status">正在读取思考档位…</p>
      <button v-for="(level, index) in models?.availableThinkingLevels ?? []" :key="level" :id="`cc-opt-${index}`" class="ui-dialog-option" :class="{ 'is-current': work.executor.thinkingLevel === level, 'is-cursor': optionCursor === index }" :disabled="!!pending" @focus="optionCursor = index" @keydown.enter.stop @click="chooseThinking(level)">
        <span class="ui-dialog-option-marker">{{ work.executor.thinkingLevel === level ? '●' : '•' }}</span>
        <span class="ui-dialog-option-content"><span class="ui-dialog-option-top">
          <span class="ui-dialog-option-label">{{ level }}</span>
          <span v-if="work.executor.thinkingLevel === level" class="ui-dialog-option-badge">{{ thinkingOverridden ? residentAssistant ? '普通模式' : '压缩与普通对话' : 'CURRENT' }}</span>
        </span></span>
      </button>
    </section>

    <section v-else-if="section === 'tools'" class="alu-select-panel">
      <div class="ui-dialog-search-wrap"><input v-model="toolSearch" class="ui-dialog-input ui-dialog-search" placeholder="搜索名称、内容或 ID…" @keydown="!residentAssistant && handleOptionKeydown($event, filteredTools, toggleTool)" /></div>
      <p v-if="residentAssistant" class="alu-project-status-note">下面列出助手实际注册的工具。扩展由这个助手工作区内的 extensions.json 管理，修改后用 Reload 载入；每个扩展的加载结果见下方 Diagnostics。</p>
      <div v-if="tools?.truncated" class="alu-project-status-note">{{ residentAssistant ? '工具列表未完整返回。' : '工具列表未完整返回，暂时不能切换工具。' }}</div>
      <div class="ui-dialog-options"><component :is="residentAssistant ? 'div' : 'button'" v-for="(tool, index) in filteredTools" :key="tool.name" :id="`cc-opt-${index}`" class="ui-dialog-option" :class="{ 'is-current': !residentAssistant && tool.active, 'is-cursor': !residentAssistant && optionCursor === index }" :disabled="residentAssistant ? undefined : !!pending || !!tools?.truncated" @click="!residentAssistant && toggleTool(tool)"><span class="ui-dialog-option-marker">{{ tool.active ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-top"><span class="ui-dialog-option-label">{{ tool.name }}</span><span v-if="tool.active" class="ui-dialog-option-badge">{{ residentAssistant ? '可用' : 'ACTIVE' }}</span></span><span class="ui-dialog-option-detail"><span>{{ tool.description }}</span><span v-if="tool.source" class="ui-dialog-option-meta">{{ tool.source.kind === 'extension' ? `extension / ${tool.source.package ?? '扩展'}` : '内置' }}</span></span></span></component></div>
    </section>

    <WorkSystemPicker v-else-if="section === 'system' && !residentAssistant" :work="work" :current-system="currentSystem" :from-status="systemFromStatus" @leave="leaveSystem" />
    <ResourceDocument v-else-if="section === 'resources' && selectedResource" :work="work" :resource="selectedResource" @back="closeResource" />

    <section v-else-if="section === 'resources'" class="alu-project-status">
      <section class="alu-project-status-identity">
        <span class="alu-project-status-signal" :class="`is-${presence.tone}`" />
        <div class="alu-project-status-identity-copy"><strong>{{ residentAssistant ? work.displayName : work.name || work.key || '未命名 Work' }}</strong><span>{{ work.cwd || '—' }}</span></div>
        <div class="alu-project-status-badges"><span class="alu-project-status-badge" :class="{ 'is-running': presence.tone === 'running' }">{{ presence.label }}</span><span v-if="work.gitBranch" class="alu-project-status-badge is-branch"> {{ work.gitBranch }}</span></div>
      </section>
      <section class="alu-project-status-section">
        <h3>Session</h3>
        <dl class="alu-project-status-grid"><div class="alu-project-status-metric"><dt>Model</dt><dd>{{ work.executor.model ? `${work.executor.model.provider}/${work.executor.model.id}` : '—' }}</dd></div><div class="alu-project-status-metric"><dt>Thinking</dt><dd>{{ thinkingLabel(work) }}</dd></div><button v-if="currentSystem && !residentAssistant" ref="systemTrigger" type="button" id="work-current-system" class="alu-project-status-metric current-system is-action" @click="openStatusSystem"><span class="metric-label">当前 system <ChevronRight :size="12" aria-hidden="true" /></span><span class="metric-value">{{ currentSystem }}</span></button><div class="alu-project-status-metric"><dt>Context</dt><dd>{{ formatContextUsage(work.metrics?.context, 'status') }}</dd></div><div class="alu-project-status-metric"><dt>费用</dt><dd>{{ work.metrics?.cost == null ? '—' : `$${Number(work.metrics.cost).toFixed(2)}` }}</dd></div><div class="alu-project-status-metric"><dt>Queue</dt><dd>{{ Number(work.pending.total) || 0 }}</dd></div><div class="alu-project-status-metric"><dt>上次运行</dt><dd>{{ runLabel(work.lastRun) }}</dd></div></dl>
        <WorkPersistent :key="panel.workTarget" :work="work" />
        <div v-if="work.lastError" class="alu-project-status-error">{{ work.lastError }}</div>
      </section>
      <section class="alu-project-status-section">
        <h3>{{ residentAssistant ? '她能用的工具' : 'Active Tools' }} <span v-if="tools" class="alu-project-status-count">{{ tools?.tools.filter(item => item.active).length || 0 }}/{{ tools?.total ?? tools?.tools.length ?? 0 }}</span></h3>
        <div v-if="loadErrors.tools" class="alu-dialog-error">{{ loadErrors.tools }}<button type="button" @click="loadSection('tools', true)">重试读取工具</button></div>
        <div v-else-if="!tools" class="alu-dialog-loading">正在读取工具…</div>
        <div v-if="tools" class="alu-project-status-chips"><span v-for="tool in tools.tools.filter(item => item.active)" :key="tool.name" class="alu-project-status-chip">{{ tool.name }}</span><span v-if="!tools?.tools.some(item => item.active)" class="alu-project-status-empty">当前没有启用工具</span></div>
        <div v-if="tools?.truncated" class="alu-project-status-note">工具列表未完整返回</div>
      </section>
      <section class="alu-project-status-section">
        <h3>Loaded Resources</h3>
        <div v-if="loadErrors.resources" class="alu-dialog-error">{{ loadErrors.resources }}<button type="button" @click="loadSection('resources', true)">重试读取资源</button></div>
        <div v-else-if="!resources" class="alu-dialog-loading">正在读取资源…</div>
        <template v-if="resources">
        <div v-for="group in resourceGroups" :key="group.kind" class="alu-project-status-resource-group"><h4>{{ group.label }} <span class="alu-project-status-count">{{ group.items.length }}</span></h4><div class="alu-project-status-chips"><template v-for="(resource, index) in group.items" :key="resource.contentRef || `${resource.kind}:${resource.name}:${index}`"><button v-if="resource.contentRef" type="button" class="alu-project-status-chip resource-read-button" :id="`resource-${resource.contentRef}`" :aria-label="`阅读 ${resource.name}`" @click="selectedResource = resource">{{ resource.name }} <ChevronRight :size="11" /></button><span v-else class="alu-project-status-chip">{{ resource.name }}</span></template><span v-if="!group.items.length" class="alu-project-status-empty">—</span></div></div>
        </template>
        <div v-if="residentAssistant && work.extensionStatus['滚动整理']" class="alu-project-status-resource-group alu-handoff-retry">
          <span>{{ work.extensionStatus['滚动整理'] }}</span>
          <button type="button" class="alu-link-button" :disabled="handoffRetry?.pending" @click="workActions.retryAssistantHandoff(work)">{{ handoffRetry?.pending ? '正在请求…' : '立即重试' }}</button>
        </div>
        <p v-if="residentAssistant && handoffRetry?.error" class="alu-dialog-error" role="alert">{{ handoffRetry.error }}</p>
        <template v-if="resources">
        <div v-if="filteredDiagnostics.length" class="alu-project-status-resource-group"><h4>Diagnostics <span class="alu-project-status-count">{{ resources?.diagnosticTotal ?? filteredDiagnostics.length }}</span></h4><div v-for="(diagnostic, index) in filteredDiagnostics" :key="index" class="alu-project-status-diagnostic" :class="`is-${diagnostic.severity}`">{{ diagnostic.message }}</div></div>
        <div v-if="resources.resourcesTruncated || resources.diagnosticsTruncated" class="alu-project-status-note">资源或诊断列表未完整返回</div>
        </template>
      </section>
    </section>

    <section v-else-if="!selectedSetting" class="alu-select-panel">
      <div class="ui-dialog-search-wrap"><input v-model="settingsSearch" class="ui-dialog-input ui-dialog-search" placeholder="搜索设置名称或值…" @keydown="handleOptionKeydown($event, filteredSettings, openSetting)" /></div>
      <div class="ui-dialog-options">
        <button v-for="(setting, index) in filteredSettings" :key="setting.key" :id="`cc-opt-${index}`" class="ui-dialog-option" :class="{ 'is-cursor': optionCursor === index }" @click="openSetting(setting)">
          <span class="ui-dialog-option-marker">•</span>
          <span class="ui-dialog-option-content"><span class="ui-dialog-option-top"><span class="ui-dialog-option-label">{{ settingLabel(setting.key) }}</span><span class="ui-dialog-option-badge">{{ setting.writable ? '可修改' : '只读' }}</span></span><span class="ui-dialog-option-detail"><span>{{ settingDescription(setting.key) }}</span><span class="ui-dialog-option-meta">{{ settingValueDescription(setting) }}</span></span></span>
        </button>
        <div v-if="settings && !filteredSettings.length" class="ui-dialog-empty">没有匹配项</div>
      </div>
    </section>

    <section v-else class="alu-session-form alu-setting-editor">
      <div v-if="selectedSetting.key === 'warnings'" class="ui-dialog-options">
        <button class="ui-dialog-option" :disabled="!!pending" @click="saveSetting(selectedSetting, { anthropicExtraUsage: true })"><span class="ui-dialog-option-marker">{{ anthropicExtraUsageWarning(selectedSetting) ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-label">开启 Anthropic 额外用量提醒</span></span></button>
        <button class="ui-dialog-option" :disabled="!!pending" @click="saveSetting(selectedSetting, { anthropicExtraUsage: false })"><span class="ui-dialog-option-marker">{{ !anthropicExtraUsageWarning(selectedSetting) ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-label">关闭 Anthropic 额外用量提醒</span></span></button>
      </div>
      <div v-else-if="selectedSetting.valueType === 'boolean'" class="ui-dialog-options">
        <button class="ui-dialog-option" :disabled="!!pending" @click="saveSetting(selectedSetting, true)"><span class="ui-dialog-option-marker">{{ selectedSetting.value === true ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-label">开启</span></span></button>
        <button class="ui-dialog-option" :disabled="!!pending" @click="saveSetting(selectedSetting, false)"><span class="ui-dialog-option-marker">{{ selectedSetting.value === false ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-label">关闭</span></span></button>
      </div>
      <div v-else-if="selectedSetting.valueType === 'enum'" class="ui-dialog-options">
        <button v-for="value in selectedSetting.allowedValues" :key="String(value)" class="ui-dialog-option" :disabled="!!pending" @click="saveSetting(selectedSetting, value)"><span class="ui-dialog-option-marker">{{ selectedSetting.value === value ? '●' : '•' }}</span><span class="ui-dialog-option-content"><span class="ui-dialog-option-label">{{ settingOptionLabel(selectedSetting.key, value) }}</span></span></button>
      </div>
      <template v-else>
        <textarea v-if="selectedSetting.valueType === 'object'" v-model="settingDraft" class="ui-dialog-editor" rows="8" />
        <input v-else v-model="settingDraft" class="ui-dialog-input" :inputmode="selectedSetting.valueType === 'integer' ? 'numeric' : 'text'" />
        <div class="ui-dialog-form-footer"><button class="ui-dialog-btn ui-dialog-btn-primary" :disabled="!!pending" @click="saveSettingDraft(selectedSetting)">确认</button></div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.model-options { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.model-options .persistent { padding: 6px 16px 14px; }
.model-options .persistent + .model-speed-setting { border-top: 1px solid var(--alu-border); }
.alu-project-status { display: grid; gap: 10px; padding: 14px; }
.alu-project-status-identity {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--alu-border-light);
  border-radius: 11px;
  background: var(--alu-surface);
}
.alu-project-status-signal { width: 9px; height: 9px; border-radius: 50%; background: var(--alu-text-faint); }
.alu-project-status-signal.is-running { background: var(--alu-running); box-shadow: 0 0 9px var(--alu-running-glow); }
.alu-project-status-signal.is-idle { background: var(--alu-idle); }
.alu-project-status-signal.is-waiting { background: var(--alu-waiting); }
.alu-project-status-signal.is-compacting,
.alu-project-status-signal.is-stopping {
  background: var(--alu-warning);
}
.alu-project-status-signal.is-failed,
.alu-project-status-signal.is-error {
  background: var(--alu-danger);
}
.alu-project-status-signal.is-lost { background: var(--alu-accent-dim); }
.alu-project-status-identity-copy { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.alu-project-status-identity-copy strong { overflow: hidden; color: var(--alu-text); font-size: 14px; text-overflow: ellipsis; white-space: nowrap; }
.alu-project-status-identity-copy span { overflow: hidden; color: var(--alu-text-muted); font-size: var(--alu-meta-size); text-overflow: ellipsis; white-space: nowrap; }
.alu-project-status-badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 5px; }
.alu-project-status-badge,
.alu-project-status-count {
  padding: 2px 6px;
  border: 1px solid var(--alu-border);
  border-radius: 999px;
  color: var(--alu-text-muted);
  font-size: var(--alu-micro-size);
  line-height: 1.3;
}
.alu-project-status-badge.is-running { border-color: var(--alu-running-border); color: var(--alu-running); }
.alu-project-status-badge.is-branch { border-color: var(--alu-accent-border); color: var(--alu-accent); }
.alu-project-status-section {
  padding: 12px 14px;
  border: 1px solid var(--alu-border);
  border-radius: 10px;
  background: rgb(var(--alu-bg-raised-rgb) / 0.72);
}
.alu-project-status-section h3,
.alu-project-status-resource-group h4 {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 9px;
  color: var(--alu-text);
  font-size: var(--alu-meta-size);
  letter-spacing: 0.03em;
}
.alu-project-status-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 7px; margin: 0; }
.alu-project-status-metric { min-width: 0; padding: 8px 9px; border-radius: 7px; background: var(--alu-bg); }
.alu-project-status-metric dt, .alu-project-status-metric .metric-label { color: var(--alu-text-faint); font-size: var(--alu-micro-size); }
.alu-project-status-metric.is-action { border: 1px solid var(--alu-border); text-align: left; cursor: pointer; }
.alu-project-status-metric.is-action .metric-label { display: flex; justify-content: space-between; align-items: center; }
.alu-project-status-metric.is-action:hover, .alu-project-status-metric.is-action:focus-visible { border-color: var(--alu-highlight); background: var(--alu-hover); }
.alu-project-status-metric:not(.current-system) dt { text-transform: uppercase; }
.alu-project-status-metric dd, .alu-project-status-metric .metric-value { display: block; margin: 3px 0 0; color: var(--alu-text-dim); font-size: var(--alu-meta-size); }
.alu-project-status-metric:not(.current-system) dd { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.current-system dd, .current-system .metric-value { overflow-wrap: anywhere; }
.alu-project-status-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.alu-project-status-chip { padding: 3px 7px; border: 1px solid var(--alu-border); border-radius: 6px; color: var(--alu-text-dim); background: var(--alu-bg); font-size: var(--alu-micro-size); }
.alu-handoff-retry { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.alu-handoff-retry > span { font-size: var(--alu-meta-size); }
.alu-project-status-resource-group + .alu-project-status-resource-group { margin-top: 12px; }
.alu-project-status-empty,
.alu-project-status-note {
  color: var(--alu-text-muted);
  font-size: var(--alu-meta-size);
}
.alu-project-status-note { margin-top: 10px; color: var(--alu-warning-dim); }
.alu-project-status-error,
.alu-project-status-diagnostic {
  margin-top: 7px;
  padding: 6px 8px;
  border-left: 2px solid var(--alu-danger);
  color: var(--alu-danger);
  background: var(--alu-danger-bg);
  font-size: var(--alu-meta-size);
}
.alu-project-status-diagnostic.is-info { border-left-color: var(--alu-accent); color: var(--alu-accent); background: var(--alu-accent-bg); }
.alu-project-status-diagnostic.is-warning { border-left-color: var(--alu-warning); color: var(--alu-warning); background: rgb(var(--alu-warning-line-rgb) / 0.07); }
.cmd-palette-search-wrap {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 10px;
  min-height: 58px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--alu-border);
}
.cmd-palette-search-icon { flex: 0 0 auto; color: var(--alu-highlight); font-size: 15px; opacity: 0.85; }
.cmd-palette-input {
  min-width: 0;
  flex: 1;
  outline: none;
  border: none;
  background: transparent;
  color: var(--alu-text);
  font: inherit;
  font-size: 14px;
}
.cmd-palette-input::placeholder { color: var(--alu-text-muted); }
.cmd-palette-kbd {
  flex: 0 0 auto;
  padding: 2px 6px;
  border: 1px solid var(--alu-border-light);
  border-radius: 4px;
  color: var(--alu-text-muted);
  font-size: var(--alu-micro-size);
}
.cmd-palette-close {
  display: grid;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 8px;
  color: var(--alu-text-muted);
  font-size: 18px;
}
.cmd-palette-close:hover { background: var(--alu-hover); color: var(--alu-text); }
.cmd-palette-list { min-height: 0; flex: 1 1 auto; overflow-y: auto; padding: 5px; overscroll-behavior: contain; }
.cmd-palette-group { padding: 9px 10px 4px; color: var(--alu-text-faint); font-size: var(--alu-micro-size); font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; }
.cmd-palette-item {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 9px;
  width: 100%;
  min-height: 50px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: pointer;
  text-align: left;
  transition: background 0.08s, border-color 0.08s;
}
.cmd-palette-item-row { display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-columns: max-content; grid-auto-flow: column; align-items: center; gap: 3px; }
.cmd-palette-item:disabled { cursor: not-allowed; opacity: 0.45; }
/* 图钉：命令旁的次要动作，把它做成输入框下方的快捷按钮。 */
.cmd-palette-pin { display: inline-grid; width: 32px; height: 32px; place-items: center; border-radius: 7px; color: var(--alu-text-faint); }
.cmd-palette-pin:hover, .cmd-palette-pin:focus-visible { outline: none; background: var(--alu-hover); color: var(--alu-highlight); }
@media (max-width: 640px) {
  .cmd-palette-pin { width: 40px; height: 40px; }
}
.cmd-palette-item.selected { background: var(--alu-hover); border-color: var(--alu-border); }
.cmd-palette-item.is-important .cmd-palette-item-icon, .cmd-palette-item.is-important .cmd-palette-item-label { color: var(--alu-command-important); }
.cmd-palette-content-btn {
  min-height: 32px;
  padding: 5px 8px;
  border: 1px solid var(--alu-border);
  border-radius: 7px;
  color: var(--alu-text-muted);
  font-size: var(--alu-micro-size);
}
.cmd-palette-content-btn:hover { background: var(--alu-hover); color: var(--alu-text); }
.cmd-palette-item-icon { padding-top: 2px; color: var(--alu-text-muted); font-size: var(--alu-ui-size); text-align: center; }
.cmd-palette-item-copy { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.cmd-palette-item-top { display: flex; min-width: 0; align-items: baseline; gap: 8px; }
.cmd-palette-item-label { overflow: hidden; color: var(--alu-text); font-size: var(--alu-ui-size); text-overflow: ellipsis; white-space: nowrap; }
.cmd-palette-item-argument { color: var(--alu-text-muted); font-weight: 400; }
.cmd-palette-item-desc { overflow: hidden; color: var(--alu-text-dim); font-size: var(--alu-meta-size); text-overflow: ellipsis; white-space: nowrap; }
.cmd-palette-item-hint { flex: 0 0 auto; padding: 1px 5px; border: 1px solid var(--alu-border); border-radius: 999px; color: var(--alu-text-faint); font-size: var(--alu-micro-size); }
.cmd-palette-empty { padding: 44px 14px; color: var(--alu-text-muted); font-size: var(--alu-ui-size); text-align: center; }
.cmd-center-header {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) 36px;
  flex: 0 0 auto;
  align-items: center;
  gap: 10px;
  min-height: 58px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--alu-border);
}
.cmd-center-back {
  display: grid;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 8px;
  color: var(--alu-text-muted);
  font-size: 17px;
}
.cmd-center-back:hover { background: var(--alu-hover); color: var(--alu-text); }
.cmd-center-back:disabled { cursor: not-allowed; opacity: 0.35; }
.cmd-center-identity { display: flex; min-width: 0; align-items: baseline; gap: 9px; }
.cmd-center-identity strong { overflow: hidden; color: var(--alu-text); font-size: 14px; text-overflow: ellipsis; white-space: nowrap; }
.cmd-center-identity span {
  flex: 0 0 auto;
  padding: 1px 6px;
  border: 1px solid var(--alu-border);
  border-radius: 999px;
  color: var(--alu-text-faint);
  font-size: var(--alu-micro-size);
  text-transform: uppercase;
}
.cmd-center-description {
  flex: 0 0 auto;
  padding: 10px 14px 0;
  color: var(--alu-text-dim);
  font-size: var(--alu-meta-size);
  line-height: 1.5;
}
.cmd-center-command-form {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) max-content;
  flex: 0 0 auto;
  align-items: center;
  gap: 0;
  margin: 10px 14px 12px;
  overflow: hidden;
  border: 1px solid var(--alu-border-light);
  border-radius: 9px;
  background: var(--alu-bg);
  box-shadow: 0 0 0 1px rgb(var(--alu-overlay-rgb) / 0.01);
}
.cmd-center-command-form:focus-within { border-color: var(--alu-highlight-border); box-shadow: 0 0 0 2px rgb(var(--alu-highlight-rgb) / 0.09); }
.cmd-center-command-prefix {
  align-self: stretch;
  display: flex;
  align-items: center;
  max-width: 260px;
  overflow: hidden;
  padding: 0 10px;
  border-right: 1px solid var(--alu-border);
  color: var(--alu-highlight);
  font-size: var(--alu-ui-size);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cmd-center-args {
  min-width: 0;
  min-height: 42px;
  padding: 9px 11px;
  outline: none;
  border: 0;
  background: transparent;
  color: var(--alu-text);
  font: inherit;
  font-size: var(--alu-ui-size);
}
.cmd-center-args::placeholder { color: var(--alu-command-args-placeholder); }
.cmd-center-run {
  min-height: 34px;
  margin-right: 4px;
  padding: 6px 13px;
  border: 1px solid var(--alu-highlight-border);
  border-radius: 7px;
  background: var(--alu-highlight-bg);
  color: var(--alu-highlight);
  font-size: var(--alu-meta-size);
  font-weight: 700;
}
.cmd-center-run:hover:not(:disabled) { color: var(--alu-highlight-hover-text); background: var(--alu-highlight-hover-bg); border-color: var(--alu-highlight-hover-border); }
.cmd-center-run:disabled { cursor: wait; opacity: 0.55; }
.cmd-center-completions {
  max-height: 170px;
  flex: 0 0 auto;
  overflow-y: auto;
  margin: -5px 14px 12px;
  padding: 4px;
  border: 1px solid var(--alu-border);
  border-radius: 9px;
  background: var(--alu-bg-raised);
}
.cmd-center-completion { display: flex; width: 100%; flex-direction: column; gap: 2px; padding: 7px 9px; border-radius: 6px; text-align: left; }
.cmd-center-completion:hover { background: var(--alu-hover); }
.cmd-center-completion strong { color: var(--alu-text); font-size: var(--alu-meta-size); font-weight: 600; }
.cmd-center-completion span, .cmd-center-completion-loading { color: var(--alu-text-muted); font-size: var(--alu-micro-size); }
.cmd-center-completion-loading { padding: 8px 9px; }
.cmd-center-content {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  margin: 12px 14px;
  padding: 14px;
  border: 1px solid var(--alu-border);
  border-radius: 9px;
  background: var(--alu-command-output-bg);
  color: var(--alu-text-muted);
  font: inherit;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.cmd-center-output {
  min-height: 0;
  flex: 1 1 240px;
  overflow-y: auto;
  margin: 0 14px 12px;
  padding: 7px 0;
  border: 1px solid var(--alu-border);
  border-radius: 9px;
  background: var(--alu-command-output-bg);
  overscroll-behavior: contain;
}
.cmd-center-output-empty { padding: 46px 16px; color: var(--alu-text-faint); font-size: var(--alu-meta-size); text-align: center; }
.cmd-center-entry {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  gap: 5px;
  padding: 5px 11px;
  color: var(--alu-text-muted);
  font-size: var(--alu-meta-size);
  line-height: 1.55;
}
.cmd-center-entry-marker { color: var(--alu-text-faint); text-align: center; user-select: none; }
.cmd-center-entry-text { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.cmd-center-entry-command .cmd-center-entry-marker { color: var(--alu-highlight); }
.cmd-center-entry.is-warning { color: var(--alu-warning-text); }
.cmd-center-entry.is-warning .cmd-center-entry-marker { color: var(--alu-warning-line); }
.cmd-center-entry.is-error { color: var(--alu-danger-text); }
.cmd-center-entry.is-error .cmd-center-entry-marker { color: var(--alu-danger); }
.cmd-center-footer { min-height: 31px; }
.cmd-center-cancel-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.cmd-center-cancel-row button { flex-shrink: 0; }
.dock-tools-popover-surface > .control-center-port { overflow-y: auto; }
.dock-tools-panel { display: grid; gap: 14px; padding: 16px; }
.dock-tools-header { display: grid; grid-template-columns: 36px minmax(0, 1fr) auto 28px; align-items: center; gap: 10px; }
.dock-tools-mark { display: grid; width: 36px; height: 36px; place-items: center; border: 1px solid var(--alu-accent-border); border-radius: 10px; color: var(--alu-accent); background: var(--alu-accent-bg); }
.dock-tools-header > div { display: grid; gap: 1px; }
.dock-tools-header h3 { margin: 0; color: var(--alu-text); font-size: 14px; letter-spacing: .01em; }
.dock-tools-header p { margin: 0; color: var(--alu-text-faint); font: var(--alu-micro-size)/1.35 var(--font-reading); }
.dock-tools-state { padding: 4px 7px; border: 1px solid var(--alu-border); border-radius: 999px; color: var(--alu-text-faint); font-size: var(--alu-micro-size); font-weight: 750; letter-spacing: .04em; white-space: nowrap; }
.dock-tools-state[data-state="on"] { color: var(--alu-success); border-color: var(--alu-success-border); background: rgb(var(--alu-success-rgb) / .07); }
.dock-tools-state[data-state="unavailable"] { color: var(--alu-text-muted); }
.dock-tools-close { display: grid; width: 28px; height: 28px; place-items: center; border: 0; border-radius: 8px; color: var(--alu-text-muted); background: transparent; font-size: 18px; }
.dock-tools-close:hover { color: var(--alu-text); background: var(--alu-hover); }
.dock-tools-explanation { display: grid; gap: 5px; padding: 12px 13px; border: 1px solid var(--alu-border); border-radius: 11px; background: var(--alu-dock-tools-note-bg); }
.dock-tools-explanation strong { color: var(--alu-text); font-size: var(--alu-meta-size); }
.dock-tools-explanation p { margin: 0; color: var(--alu-text-muted); font: var(--alu-micro-size)/1.55 var(--font-reading); }
.dock-tools-loading { display: flex; min-height: 48px; align-items: center; gap: 9px; padding: 0 12px; border: 1px solid var(--alu-border); border-radius: 11px; color: var(--alu-text-muted); font-size: var(--alu-micro-size); }
.dock-tools-toggle { display: flex; min-height: 58px; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 13px; border: 1px solid var(--alu-border-light); border-radius: 12px; color: var(--alu-text); background: var(--alu-surface); text-align: left; transition: border-color .16s ease, background .16s ease, box-shadow .16s ease; }
.dock-tools-toggle:hover:not(:disabled) { border-color: var(--alu-accent-border); background: var(--alu-accent-bg); }
.dock-tools-toggle:focus-visible { outline: none; border-color: var(--alu-accent); box-shadow: 0 0 0 3px rgb(var(--alu-accent-rgb) / .14); }
.dock-tools-toggle.active { border-color: var(--alu-success-border); background: var(--alu-dock-tools-toggle-on-bg); }
.dock-tools-toggle.pending { cursor: wait; }
.dock-tools-toggle-copy { display: grid; gap: 3px; }
.dock-tools-toggle-copy strong { color: var(--alu-text); font-size: var(--alu-meta-size); font-weight: 680; }
.dock-tools-toggle-copy small { color: var(--alu-text-faint); font-size: var(--alu-micro-size); }
.dock-tools-toggle.pending .alu-toggle-track i { animation: dockToolsSwitchPending .7s ease-in-out infinite alternate; }
.dock-tools-output { max-height: 120px; margin: 0; }
@media (max-width: 640px) {
  .dock-tools-panel { padding: 18px max(16px, env(safe-area-inset-right)) max(18px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left)); }
  .alu-project-status { padding: 10px; }
  .alu-project-status-identity { grid-template-columns: auto minmax(0, 1fr); padding: 12px; }
  .alu-project-status-badges { grid-column: 2; justify-content: flex-start; }
  .alu-project-status-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cmd-palette-search-wrap { min-height: 56px; padding: 8px 10px 8px 12px; }
  .cmd-palette-kbd { display: none; }
  .cmd-palette-close { width: 40px; height: 40px; }
  .cmd-palette-item { min-height: 56px; }
  .cmd-palette-content-btn { min-width: 44px; min-height: 44px; }
  .cmd-center-header { min-height: 58px; padding: 8px 10px; }
  .cmd-center-back { width: 40px; height: 40px; }
  .cmd-center-description { padding: 9px 12px 0; }
  .cmd-center-command-form { margin: 9px 10px 10px; }
  .cmd-center-command-prefix { max-width: 132px; padding: 0 8px; font-size: var(--alu-meta-size); }
  .cmd-center-args { min-height: 48px; padding: 9px; }
  .cmd-center-run { min-height: 40px; padding: 7px 11px; }
  .cmd-center-completion { min-height: 44px; padding: 8px 10px; }
  .cmd-center-output { min-height: 220px; margin: 0 10px 10px; }
  .cmd-center-entry { padding: 7px 9px; font-size: var(--alu-meta-size); }
}
@media (min-width: 1200px) {
  .cmd-palette-item-label {
    font-size: var(--alu-control-size);
  }
  .cmd-palette-item-desc {
    font-size: var(--alu-meta-size);
  }
}
.control-center-port { position: relative; display: flex; min-height: 0; flex: 1 1 auto; flex-direction: column; overflow: hidden; }
.cmd-palette-box > .control-center-port { max-height: min(78dvh, 760px); }
.alu-select-panel { display: flex; min-height: 0; flex: 1 1 auto; flex-direction: column; overflow: hidden; }
.alu-project-status { min-height: 0; overflow-y: auto; }
.alu-project-status-section h3 .alu-project-status-count { margin-left: auto; }
.alu-setting-editor { padding-top: 12px; }
@media (max-width: 640px) {
  .control-center-port { min-height: 0; }
  .cmd-palette-box > .control-center-port { max-height: 92dvh; }
}
.alu-model-visibility-entry { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 8px 14px; border-top: 1px solid var(--alu-border); color: var(--alu-text-muted); font-size: var(--alu-meta-size); }
.alu-model-visibility-entry button { padding: 3px 8px; cursor: pointer; border: 1px solid var(--alu-border-light); border-radius: 7px; color: var(--alu-accent); font-size: var(--alu-meta-size); }
.alu-model-visibility-entry button:hover, .alu-model-visibility-entry button:focus-visible { border-color: var(--alu-accent-border); background: var(--alu-hover); }
.resource-read-button { display: inline-flex; align-items: center; gap: 4px; font-family: inherit; cursor: pointer; }
.resource-read-button:hover, .resource-read-button:focus-visible { color: var(--alu-text); border-color: var(--alu-accent-border); background: var(--alu-hover); }
.resource-read-button:disabled { cursor: default; opacity: .55; }
</style>

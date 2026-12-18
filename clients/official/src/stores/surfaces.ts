import { defineStore } from 'pinia'
import { computed, nextTick, onScopeDispose, ref, shallowReactive, watch } from 'vue'
import { controlSectionAvailable, type ControlSection } from '../lib/localCommands'
import { isResidentAssistant } from '../lib/uiBoundaries'
import { useAppStore } from './app'
import { useExtensionUiStore } from './extension-ui'
export type ImagePreview =
  | { kind: 'conversation'; imageKey: string; url: string; handle?: string; name: string }
  | { kind: 'attachment'; attachmentKey: string; url: string; handle?: string; name: string }
/** Page-only surfaces, history/back, wheel and focus. No native facts or receipts.
 * It also holds the editor's expanded/composition state, because every open
 * surface and the Escape/Back handling depend on it. */
/** Host 设置 sections: the hidden-model list, or Main's child Work model list. */
export type MachineSettingsSection = 'hidden' | 'children' | 'system'
/** The assistant page's sections (card #295). */
export type AssistantSection = 'preview' | 'persona' | 'notes' | 'memories' | 'search' | 'settings'

export const useSurfacesStore = defineStore('surfaces', () => {
  const app = useAppStore()
  const extensionUi = useExtensionUiStore()
  const composerExpanded = ref(false)
  const composerComposing = ref(false)
  /** The New Work dialog is committing; Back and closing wait for it. */
  const directoryBusy = ref(false)
  const questionView = ref<{ id: string; place: 'hidden' | 'over-commands' }>()
  const currentQuestionView = computed(() => questionView.value?.id === extensionUi.activeRequest?.interactionId ? questionView.value?.place : undefined)
  const questionHidden = computed(() => currentQuestionView.value === 'hidden')
  const extensionActive = () => !!extensionUi.activeRequest && !questionHidden.value
  const selected = computed(() => app.selectedWork)
  watch(() => extensionUi.controller?.handle, (handle) => {
    if (!handle) restoreDocumentTitle()
  })
  watch(() => selected.value?.displayName, () => {
    if (!extensionUi.controller) restoreDocumentTitle()
  })

  function restoreDocumentTitle() { document.title = app.selectedWork ? `${app.selectedWork.displayName} · AluDock` : 'AluDock Client' }

  const directoryOpen = ref(false)
  const commandOpen = ref(false)
  const controlSection = ref<ControlSection>('commands')
  /** Navigation intent only; the command center resolves it against the real catalog. */
  const controlTitleOverride = ref('')
  const controlBodyOverride = ref('')
  const controlSizeOverride = ref<'default' | 'wide' | 'tree' | ''>('')
  const confirmDialog = ref<{ title: string; body: string; resolve: (confirmed: boolean) => void } | null>(null)
  type TrustChoice = 'trust_once' | 'trust_and_remember'
  const projectTrustDialog = ref<{ cwd: string; resolve: (choice: TrustChoice | null) => void } | null>(null)
  const appSettingsOpen = ref(false)

  const hostSettingsOpen = ref(false)
  /** Host 设置: the model lists kept on Main (hidden models, child Work models). */
  const machineSettingsOpen = ref(false)
  const machineSettingsSection = ref<MachineSettingsSection>('hidden')
  const machineSettingsTarget = ref<string>()
  /** The page has unsaved changes; closing it asks first. */
  const machineSettingsDirty = ref(false)
  // A room stays underneath the New Work dialog while its invited Work is created.
  const meetingOpen = ref(false)
  let meetingBack: (() => boolean) | undefined
  function openMeeting() {
    rememberModalTrigger()
    meetingOpen.value = true
    app.workDrawerOpen = false
  }
  function onMeetingBack(back: () => boolean) {
    meetingBack = back
    return () => { if (meetingBack === back) meetingBack = undefined }
  }

  /** The assistant's page; her drafts are kept by the assistant store, so closing never asks. */
  const assistantOpen = ref(false)
  const assistantSection = ref<AssistantSection>('preview')
  /** Her page steps back one level inside itself, if it can, before Back closes it. */
  let assistantBack: (() => boolean) | null = null
  function onAssistantBack(stepBack: () => boolean) {
    assistantBack = stepBack
    return () => { if (assistantBack === stepBack) assistantBack = null }
  }

  const imagePreview = ref<ImagePreview | null>(null)
  const messageTextView = ref<{ title: string; text: string; markdown: boolean } | null>(null)
  const imageSaving = ref(false)
  const imageSaveStatus = ref<{ tone: 'success' | 'error'; text: string } | null>(null)

  const deliveryOpen = ref(false)
  const workspaceBrowserOpen = ref(false)

  const dockToolsTrigger = ref<HTMLButtonElement | null>(null)
  const dockToolsPopoverStyle = ref<Record<string, string>>({})
  type Surface = 'meeting' | 'image' | 'text' | 'expanded' | 'control' | 'app-settings' | 'machine-settings' | 'assistant' | 'directory-host' | 'confirm' | 'project-trust'
  const surfaceElements = shallowReactive(new Map<Surface, HTMLElement>())
  const modalSurface = computed(() => {
    for (const key of ['project-trust', 'confirm', 'machine-settings', 'assistant', 'directory-host', 'app-settings', 'control', 'expanded', 'text', 'image', 'meeting'] as const) {
      const element = surfaceElements.get(key)
      if (element) return element
    }
    return null
  })
  function bindSurface(key: Surface, element: unknown) {
    if (element) surfaceElements.set(key, element as HTMLElement)
    else surfaceElements.delete(key)
  }
  let modalTrigger: HTMLElement | null = null

  const otherModalOpen = computed(() => meetingOpen.value || workspaceBrowserOpen.value || deliveryOpen.value || directoryOpen.value || appSettingsOpen.value || hostSettingsOpen.value || machineSettingsOpen.value || assistantOpen.value || composerExpanded.value || !!confirmDialog.value || !!projectTrustDialog.value || !!imagePreview.value || !!messageTextView.value)
  const modalOpen = computed(() => commandOpen.value || otherModalOpen.value)

  // Keep the runner mounted beneath its question. Other dialogs keep their usual priority.
  const answeringOverCommands = computed(() => commandOpen.value && controlSection.value === 'commands'
    && !otherModalOpen.value && currentQuestionView.value === 'over-commands')
  function showQuestion(fromCommands = false) {
    const question = extensionUi.activeRequest
    questionView.value = fromCommands && question ? { id: question.interactionId, place: 'over-commands' } : undefined
    if (fromCommands && !question) closeControl() // Older Hosts may still be opening the question.
  }
  function hideQuestion() {
    if (extensionUi.activeRequest) questionView.value = { id: extensionUi.activeRequest.interactionId, place: 'hidden' }
  }
  watch(commandOpen, open => { if (!open && questionView.value?.place === 'over-commands') questionView.value = undefined })
  watch(() => extensionUi.activeSummary?.id, id => { if (questionView.value?.id !== id) questionView.value = undefined })

  /* Android 返回键走 WebView 浏览历史（wry：canGoBack→goBack，否则退出 app）。
     每一层打开的浮层/抽屉各压入一个占位历史条目，返回键触发 popstate 时只关闭最上面
     那一层；通过 ×/Esc/背景手动关闭时用 history.go 回收对应数量的占位。
     后退完成前不写入新记录，避免新面板的占位被正在进行的后退吞掉。 */
  const dockToolsOpen = computed(() => commandOpen.value && controlSection.value === 'dock-tools')
  const backLayers = {
    drawer: () => app.workDrawerOpen,
    'workspace-browser': () => workspaceBrowserOpen.value,
    delivery: () => deliveryOpen.value,
    meeting: () => meetingOpen.value,
    directory: () => directoryOpen.value,
    control: () => commandOpen.value,
    'app-settings': () => appSettingsOpen.value,
    'host-settings': () => hostSettingsOpen.value,
    'machine-settings': () => machineSettingsOpen.value,
    assistant: () => assistantOpen.value,
    expanded: () => composerExpanded.value,
    image: () => !!imagePreview.value,
    text: () => !!messageTextView.value,
    confirm: () => !!confirmDialog.value,
    'project-trust': () => !!projectTrustDialog.value,
  }
  type BackLayer = keyof typeof backLayers
  const openBackLayers = computed(() => (Object.keys(backLayers) as BackLayer[]).filter((layer) => backLayers[layer]()))
  /** Open layers in the order they appeared; the last one is what Back closes. */
  let backStack: BackLayer[] = []
  let backEntries = 0
  let pendingBackSteps = 0
  function syncBackHistory() {
    const open = openBackLayers.value
    backStack = [...backStack.filter((layer) => open.includes(layer)), ...open.filter((layer) => !backStack.includes(layer))]
    const depth = backStack.length
    // Panels remain interactive; only their history writes wait for the browser
    // to finish the previous traversal. Its destination is already selected.
    if (pendingBackSteps) return
    if (depth > backEntries) {
      for (; backEntries < depth; backEntries++) window.history.pushState({ aluLayer: true }, '')
    } else if (depth < backEntries) {
      pendingBackSteps = backEntries - depth
      window.history.go(-pendingBackSteps)
    }
  }
  watch(openBackLayers, syncBackHistory)

  function closeBackLayer(layer: BackLayer) {
    if (layer === 'project-trust') settleProjectTrust(null)
    else if (layer === 'confirm') settleConfirm(false)
    else if (layer === 'drawer') app.workDrawerOpen = false
    else if (layer === 'workspace-browser') workspaceBrowserOpen.value = false
    else if (layer === 'delivery') deliveryOpen.value = false
    else if (layer === 'meeting') { if (meetingBack?.()) syncBackHistory(); else meetingOpen.value = false }
    else if (layer === 'directory') directoryOpen.value = false
    else if (layer === 'control') commandOpen.value = false
    else if (layer === 'app-settings') appSettingsOpen.value = false
    else if (layer === 'host-settings') hostSettingsOpen.value = false
    else if (layer === 'machine-settings') void closeMachineSettings().then((closed) => { if (!closed) syncBackHistory() })
    // A level stepped back inside her page keeps it open, so it takes its Back entry again.
    else if (layer === 'assistant') { if (assistantBack?.()) syncBackHistory(); else assistantOpen.value = false }
    else if (layer === 'expanded') composerExpanded.value = false
    else if (layer === 'text') messageTextView.value = null
    else {
      imagePreview.value = null
      imageSaving.value = false
      imageSaveStatus.value = null
    }
  }

  function handlePopstate() {
    if (pendingBackSteps) {
      backEntries -= pendingBackSteps
      pendingBackSteps = 0
      syncBackHistory()
      return
    }
    if (!backEntries) return
    // The browser already removed this layer's history entry.
    backEntries--
    const top = backStack[backStack.length - 1]
    if (!top) return
    if (top === 'directory' && directoryBusy.value) {
      syncBackHistory()
      return
    }
    closeBackLayer(top)
  }

  watch(confirmDialog, async (dialog) => {
    if (!dialog) return
    await nextTick()
    if (confirmDialog.value !== dialog) return
    modalSurface.value?.querySelector<HTMLElement>('[data-modal-initial]:not(:disabled)')?.focus()
  })
  function focusModalInitial(surface: HTMLElement | null | undefined) {
    const initial = surface?.querySelector<HTMLElement>('[data-modal-initial]:not(:disabled), [autofocus]:not(:disabled), input:not(:disabled), textarea:not(:disabled)')
      ?? surface?.querySelector<HTMLElement>('button:not(:disabled)')
    if (initial) initial.focus()
    else surface?.focus()
  }
  watch(controlSection, async (section) => {
    if (!commandOpen.value) return
    await nextTick()
    if (!commandOpen.value || controlSection.value !== section) return
    focusModalInitial(modalSurface.value)
  })
  let composerOwnsModalFocus = false
  watch(modalOpen, async (open, wasOpen) => {
    if (open && !wasOpen) {
      composerOwnsModalFocus = composerExpanded.value
      await nextTick()
      if (!modalOpen.value || composerExpanded.value) return
      focusModalInitial(modalSurface.value)
    } else if (!open && wasOpen) {
      const trigger = modalTrigger
      modalTrigger = null
      if (composerOwnsModalFocus) { composerOwnsModalFocus = false; return }
      await nextTick()
      window.requestAnimationFrame(() => {
        if (!modalOpen.value && !extensionActive() && trigger?.isConnected) trigger.focus({ preventScroll: true })
      })
    }
  })

  let confirmationTrigger: HTMLElement | null = null
  function askConfirm(title: string, body = ''): Promise<boolean> {
    confirmationTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return new Promise((resolve) => { confirmDialog.value = { title, body, resolve } })
  }

  function settleConfirm(confirmed: boolean) {
    const dialog = confirmDialog.value
    if (!dialog) return
    confirmDialog.value = null
    dialog.resolve(confirmed)
    const trigger = confirmationTrigger
    confirmationTrigger = null
    void nextTick(() => {
      if (!confirmDialog.value && trigger?.isConnected && (modalOpen.value || !extensionActive())) trigger.focus({ preventScroll: true })
    })
  }

  function askProjectTrust(cwd: string): Promise<TrustChoice | null> {
    rememberModalTrigger()
    return new Promise(resolve => { projectTrustDialog.value = { cwd, resolve } })
  }

  function settleProjectTrust(choice: TrustChoice | null) {
    const dialog = projectTrustDialog.value
    if (!dialog) return
    projectTrustDialog.value = null
    dialog.resolve(choice)
  }
  onScopeDispose(() => settleProjectTrust(null))

  function rememberModalTrigger() {
    if (!modalOpen.value && document.activeElement instanceof HTMLElement) modalTrigger = document.activeElement
  }

  /** Resolves false when the user keeps unsaved Host settings open. */
  async function closeMachineSettings(): Promise<boolean> {
    if (machineSettingsDirty.value && confirmDialog.value) return false
    if (machineSettingsDirty.value && !await askConfirm('放弃未保存的修改？', 'Host 设置的改动还没有保存，关闭后会丢失。')) return false
    machineSettingsOpen.value = false
    machineSettingsDirty.value = false
    return true
  }

  function closeModal() {
    if (projectTrustDialog.value) { settleProjectTrust(null); return }
    if (directoryOpen.value && directoryBusy.value) return
    if (meetingOpen.value && !machineSettingsOpen.value) {
      if (directoryOpen.value) directoryOpen.value = false
      else if (!meetingBack?.()) meetingOpen.value = false
      return
    }
    if (machineSettingsOpen.value && machineSettingsDirty.value) {
      void closeMachineSettings()
      return
    }
    machineSettingsOpen.value = false
    assistantOpen.value = false
    workspaceBrowserOpen.value = false
    deliveryOpen.value = false
    directoryOpen.value = false
    commandOpen.value = false
    appSettingsOpen.value = false
    hostSettingsOpen.value = false
    composerExpanded.value = false
    imagePreview.value = null
    messageTextView.value = null
    imageSaving.value = false
    imageSaveStatus.value = null
  }

  function handleGlobalModalKeydown(event: KeyboardEvent) {
    if (answeringOverCommands.value || !modalOpen.value || event.key !== 'Escape' || event.isComposing || composerComposing.value) return
    event.preventDefault()
    event.stopPropagation()
    if (confirmDialog.value) settleConfirm(false)
    else closeModal()
  }

  function handleModalWheel(event: WheelEvent) {
    const surface = modalSurface.value
    if (!surface || event.ctrlKey) return
    event.preventDefault()
    event.stopPropagation()
    const isScrollable = (element: HTMLElement) => {
      const overflow = window.getComputedStyle(element).overflowY
      return ['auto', 'scroll', 'overlay'].includes(overflow) && element.scrollHeight > element.clientHeight + 1
    }
    let scroller = event.target instanceof HTMLElement ? event.target : null
    while (scroller && scroller !== surface && !isScrollable(scroller)) scroller = scroller.parentElement
    if (!scroller || !surface.contains(scroller) || !isScrollable(scroller)) {
      scroller = [...surface.querySelectorAll<HTMLElement>('*')]
        .filter((element) => element.offsetParent !== null && isScrollable(element))
        .sort((left, right) => right.clientHeight - left.clientHeight)[0] ?? null
    }
    if (!scroller) return
    const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? scroller.clientHeight
        : 1
    scroller.scrollTop += event.deltaY * scale
  }

  /** 命令面板点背景不关闭（防止写一半的命令误点丢失），但给一个明确的"收到但不关"反馈。 */
  function pulseCommandPalette() {
    if (controlSection.value !== 'commands') return
    const box = modalSurface.value
    if (!box) return
    box.classList.remove('cmd-palette-attention')
    void box.offsetWidth
    box.classList.add('cmd-palette-attention')
  }

  function handleModalKeydown(event: KeyboardEvent) {
    if (event.isComposing || composerComposing.value) return
    if (event.key === 'Escape') {
      event.preventDefault()
      closeModal()
      return
    }
    if (event.key !== 'Tab' || !modalSurface.value) return
    const focusable = [...modalSurface.value.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.offsetParent !== null)
    if (!focusable.length) {
      event.preventDefault()
      modalSurface.value.focus()
      return
    }
    const first = focusable[0]!
    const last = focusable[focusable.length - 1]!
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function controlDialogTitle(section: ControlSection) {
    if (section === 'speed' && app.selectedWork?.executor.persistent) return '模型选项'
    if (section === 'thinking' && app.selectedWork?.executor.persistent) return '思考档位'
    if (isResidentAssistant(app.selectedWork)) {
      if (section === 'compact-session') return '立即整理对话'
      if (section === 'reload-session') return '刷新助手（Reload）'
      if (section === 'tools') return '她能用的工具'
      if (section === 'resources') return '助手状态'
    }
    return ({
      commands: '命令中心', 'dock-tools': 'Dock Tools', sessions: '恢复 Session', tree: 'Session Tree', 'new-session': 'New Session',
      'rename-session': '会话名称', 'compact-session': '压缩上下文', 'reload-session': 'Reload Session',
      models: '选择 Model', thinking: 'Thinking Level', speed: '模型速度', tools: 'Active Tools', resources: '项目状态', settings: '设置',
      'quick-buttons': '快捷按钮', system: '切换 system',
    } as Record<ControlSection, string>)[section]
  }

  function controlDialogBody(section: ControlSection) {
    if (section === 'models') {
      const model = app.selectedWork?.executor.model
      return `当前：${model ? `${model.provider}/${model.id}` : '—'}`
    }
    if (isResidentAssistant(app.selectedWork)) {
      if (section === 'reload-session') return '重新读入人设、手写设定和记忆，对话接着原来的。'
      if (section === 'tools') return '她可以读文件和附件、管理记忆和提醒；Dock 工具由顶栏的总开关控制。'
      if (section === 'resources') return '她的模型、对话用量和已提供的工具'
    }
    if (section === 'dock-tools') return '当前 Work 可以交给 Agent 使用的 Dock 能力'
    if (section === 'resources') return '当前 Work、Session、Git 与已加载能力'
    if (section === 'tree') {
      return '浏览、切换或分叉当前会话树'
    }
    if (section === 'sessions') return '从当前目录保存的 Session 继续'
    if (section === 'system') return '选择后将重新加载当前 Session（对话保留）'
    if (section === 'quick-buttons') return '输入框下方的按钮，只保存在这台设备上，所有 Host 共用'
    return ''
  }

  function setControlDialogTitle(title: string, body = '') {
    controlTitleOverride.value = title
    controlBodyOverride.value = body
  }

  function controlDialogClasses(section: ControlSection) {
    const size = controlSizeOverride.value || (section === 'tree' ? 'tree' : ['sessions', 'models', 'tools', 'resources', 'system', 'settings'].includes(section) ? 'wide' : 'default')
    return ['ui-dialog-box', size === 'tree' ? 'ui-dialog-size-tree' : size === 'wide' ? 'ui-dialog-size-wide' : '']
  }

  function openControlCenter(section: ControlSection) {
    if (!app.selectedWork || !controlSectionAvailable(section, isResidentAssistant(app.selectedWork))) return
    rememberModalTrigger()
    controlTitleOverride.value = ''
    controlBodyOverride.value = ''
    controlSizeOverride.value = ''
    controlSection.value = section
    commandOpen.value = true
    directoryOpen.value = false
    appSettingsOpen.value = false
    hostSettingsOpen.value = false
    assistantOpen.value = false
    app.workDrawerOpen = false
  }

  function positionDockToolsPopover() {
    if (!dockToolsOpen.value && controlSection.value !== 'dock-tools') return
    const trigger = dockToolsTrigger.value
    if (!trigger) return
    const bounds = trigger.getBoundingClientRect()
    dockToolsPopoverStyle.value = {
      '--dock-tools-popover-top': `${Math.round(bounds.bottom + 8)}px`,
      '--dock-tools-popover-right': `${Math.max(12, Math.round(window.innerWidth - bounds.right))}px`,
    }
  }

  function openDockTools() {
    if (dockToolsOpen.value) {
      closeModal()
      return
    }
    openControlCenter('dock-tools')
    positionDockToolsPopover()
  }

  function openMessageText(title: string, text: string, markdown = false) {
    if (!text) return
    rememberModalTrigger()
    messageTextView.value = { title, text, markdown }
  }

  function showImagePreview(preview: ImagePreview) {
    rememberModalTrigger()
    imageSaving.value = false
    imageSaveStatus.value = null
    imagePreview.value = preview
  }

  let listening = false
  /** Page-wide Escape, Android Back (popstate) and popover placement. */
  function listenWindow() {
    if (listening) return
    listening = true
    window.addEventListener('keydown', handleGlobalModalKeydown, true)
    window.addEventListener('popstate', handlePopstate)
    window.addEventListener('resize', positionDockToolsPopover)
  }
  onScopeDispose(() => {
    if (!listening) return
    window.removeEventListener('keydown', handleGlobalModalKeydown, true)
    window.removeEventListener('popstate', handlePopstate)
    window.removeEventListener('resize', positionDockToolsPopover)
  })

  function openWorkspaceBrowser() {
    if (app.selectedWork?.lifecycle !== 'active') return
    rememberModalTrigger(); deliveryOpen.value = false; app.workDrawerOpen = false; workspaceBrowserOpen.value = true
  }
  watch(() => JSON.stringify([app.activeConnectionId, app.selectedWorkId]), () => { messageTextView.value = null })
  function closeControl() { commandOpen.value = false }
  function closeDirectory() { directoryOpen.value = false }
  function openDirectory() { rememberModalTrigger(); directoryOpen.value = true; commandOpen.value = false }
  function openHostSettings() {
    rememberModalTrigger(); hostSettingsOpen.value = true; appSettingsOpen.value = false
    directoryOpen.value = false; commandOpen.value = false; app.workDrawerOpen = false
  }
  function openAppSettings() {
    rememberModalTrigger(); appSettingsOpen.value = true; hostSettingsOpen.value = false
    directoryOpen.value = false; commandOpen.value = false; app.workDrawerOpen = false
  }
  /** Opens Host 设置 on one of its sections. */
  function openMachineSettings(section: MachineSettingsSection = 'hidden', targetHostId?: string) {
    machineSettingsTarget.value = targetHostId
    const handoff = modalOpen.value
    rememberModalTrigger(); machineSettingsSection.value = section; machineSettingsDirty.value = false; machineSettingsOpen.value = true
    appSettingsOpen.value = false; hostSettingsOpen.value = false; directoryOpen.value = false; commandOpen.value = false; app.workDrawerOpen = false
    // From another dialog (the model picker) a modal stays open throughout, so the
    // open-watch never moves focus; without this the keyboard stays on the page behind.
    if (handoff) void nextTick(() => { if (machineSettingsOpen.value) focusModalInitial(surfaceElements.get('machine-settings')) })
  }
  /** Opens the assistant's page on the section last shown. */
  function openAssistant() {
    rememberModalTrigger(); assistantOpen.value = true
    appSettingsOpen.value = false; hostSettingsOpen.value = false; directoryOpen.value = false; commandOpen.value = false; app.workDrawerOpen = false
  }
  function openDeliveryTray() { rememberModalTrigger(); app.workDrawerOpen = false; deliveryOpen.value = true }
  function closeWorkPanels() { deliveryOpen.value = false; workspaceBrowserOpen.value = false }
  function retirePreview(kind: ImagePreview['kind'], key?: string) {
    const preview = imagePreview.value
    if (preview?.kind !== kind) return
    if (key && (preview.kind === 'conversation' ? preview.imageKey : preview.attachmentKey) !== key) return
    imagePreview.value = null
  }
  function moveAttachmentPreview(from: string, to: string) {
    const preview = imagePreview.value
    if (preview?.kind === 'attachment' && preview.attachmentKey === from) imagePreview.value = { ...preview, attachmentKey: to }
  }

  function returnFocusTo(element: HTMLElement | null) { modalTrigger = element }
  return { meetingOpen, openMeeting, onMeetingBack, questionHidden, answeringOverCommands, showQuestion, hideQuestion, composerExpanded, composerComposing, directoryBusy, directoryOpen, commandOpen, controlSection, controlTitleOverride, controlBodyOverride, controlSizeOverride, confirmDialog, projectTrustDialog, askProjectTrust, settleProjectTrust, appSettingsOpen, hostSettingsOpen, machineSettingsOpen, machineSettingsSection, machineSettingsTarget, machineSettingsDirty, assistantOpen, assistantSection, imagePreview, messageTextView, imageSaving, imageSaveStatus, deliveryOpen, workspaceBrowserOpen, dockToolsTrigger, dockToolsPopoverStyle, modalOpen, dockToolsOpen, askConfirm, settleConfirm, rememberModalTrigger, closeModal, handleModalKeydown, handleModalWheel, controlDialogTitle, controlDialogBody, setControlDialogTitle, controlDialogClasses, openControlCenter, openDockTools, pulseCommandPalette, openMessageText, showImagePreview, returnFocusTo, listenWindow, openWorkspaceBrowser, bindSurface, closeControl, closeDirectory, openDirectory, openHostSettings, openAppSettings, openMachineSettings, openAssistant, onAssistantBack, openDeliveryTray, closeWorkPanels, retirePreview, moveAttachmentPreview }
})

import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'
import {
  abortRun, abortShellCommands, compactSession, forgetWork, isTauri, listMachines, reopenWork, runCatalogCommand, runShellCommand, sessionContext, stopWork, type CreateWorkContinuation,
} from '../lib/bridge'
import { currentConnectionCall, requireConnectionContext } from '../lib/hostResult'
import { subhostMachineName } from '../lib/machines'
import { replyLost } from '../lib/operationBinding'
import { isResidentAssistant, stopCanStart, stopConfirmationText, stoppedResultIsCorrelated } from '../lib/uiBoundaries'
import { userErrorMessage as errorMessage } from '../lib/userError'
import type { MachineDto, Work } from '../lib/types'
import { useAppStore } from './app'
import { useHostStore } from './host'
import { useObservationStore } from './observation'
import { useSurfacesStore, type MachineSettingsSection } from './surfaces'

/** Work buttons, the Work list and New Work, with their local feedback. Results are claimed by the operations store. */
export const useWorkActionsStore = defineStore('work-actions', () => {
  const app = useAppStore()
  const page = useSurfacesStore()
  const observation = useObservationStore()
  const host = useHostStore()
  const selected = computed(() => app.selectedWork)

  const compactionWorkIds = ref<Set<string>>(new Set())
  const compactionErrors = ref<Record<string, { scope: FeedbackScope; message: string }>>({})

  const pendingWorkActions = ref(new Set<string>())
  const reopening = computed(() => selected.value?.lifecycle !== 'active' && [...app.nativeOperations.values()].some(operation => operation.kind === 'reopen_work'
    && operation.state === 'pending' && operation.connectionId === app.activeConnectionId && operation.instanceId === selected.value?.id
    && operation.hostEpoch === app.payload?.host.hostEpoch && operation.runtimeGeneration === selected.value?.runtimeGeneration))
  const reopenIdentity = computed(() => JSON.stringify([feedbackIdentity.value, 'reopen', selected.value?.runtimeGeneration]))
  const workMutating = computed(() => pendingWorkActions.value.has(feedbackIdentity.value)
    || (selected.value?.lifecycle !== 'active' && (pendingWorkActions.value.has(reopenIdentity.value) || reopening.value)))
  const pendingAborts = ref(new Set<string>())
  const aborting = computed(() => pendingAborts.value.has(feedbackIdentity.value))
  const feedbackIdentity = computed(() => JSON.stringify([app.activeConnectionId, app.connectionContext?.selectionGeneration,
    app.payload?.host.hostEpoch, selected.value?.id]))
  const sessionIdentity = computed(() => JSON.stringify([selected.value?.runtimeGeneration, selected.value?.executor.piSessionId]))
  let feedbackRevision = 0
  type FeedbackScope = Readonly<{ identity: string; revision: number; session?: string }>
  // A notice reports a state (waiting, partly done); an error reports a failed action.
  type FeedbackTone = 'error' | 'notice'
  const feedback = ref<{ scope: FeedbackScope; message: string | null; tone: FeedbackTone } | null>(null)
  function captureFeedback(session = true): FeedbackScope {
    return Object.freeze({ identity: feedbackIdentity.value, revision: feedbackRevision, session: session ? sessionIdentity.value : undefined })
  }
  function feedbackMatches(scope: FeedbackScope) {
    return scope.identity === feedbackIdentity.value && scope.revision === feedbackRevision
      && (scope.session === undefined || scope.session === sessionIdentity.value)
  }
  function reportAction(scope: FeedbackScope, message: string | null, tone: FeedbackTone = 'error') {
    if (feedbackMatches(scope)) feedback.value = { scope, message, tone }
  }
  // A still-lost reply is reported once like any failure. Continue first observes
  // once in native code; if that read also fails, its result offers an explicit state read.
  // The message shows above the composer; once it is on screen there, the Work result
  // entry does not say it again. A stopped Work has no composer: its entry says it.
  function reportFailure(scope: FeedbackScope, cause: unknown) {
    if (!feedbackMatches(scope)) return
    reportAction(scope, errorMessage(cause))
    if (selected.value?.lifecycle === 'active') app.failureShown(cause)
  }
  const currentFeedback = computed(() => feedback.value && feedbackMatches(feedback.value.scope) ? feedback.value : null)
  const actionError = computed(() => currentFeedback.value?.tone === 'error' ? currentFeedback.value.message : null)
  const actionNotice = computed(() => currentFeedback.value?.tone === 'notice' ? currentFeedback.value.message : null)
  watch(feedbackIdentity, () => { feedbackRevision++; feedback.value = null }, { flush: 'sync' })

  const selectedCompactionPending = computed(() => !!selected.value && compactionWorkIds.value.has(selected.value.id))
  const currentCompactionError = computed(() => {
    const connectionId = app.activeConnectionId
    const workId = selected.value?.id
    const entry = connectionId && workId ? compactionErrors.value[compactionErrorKey(connectionId, workId)] : undefined
    return entry && feedbackMatches(entry.scope) ? entry.message : null
  })

  /** One Host step stops the reply and returns the waiting Queue to the editor. */
  async function abortCurrentRun(presentFailure?: (cause: unknown) => boolean) {
    const work = selected.value
    // Extension commands can be running or waiting for confirmation while chat is idle.
    if (!work || work.lifecycle !== 'active' || aborting.value) return
    const feedbackScope = captureFeedback()
    const capturedHost = requireConnectionContext(app)
    pendingAborts.value.add(feedbackScope.identity)
    if (!presentFailure) reportAction(feedbackScope, null)
    try {
      const result = await abortRun(work.id, app.captureOperationTarget(capturedHost, work.id))
      if (!app.contextMatches(capturedHost)) return
      const returned = result.receipt.restored.length
      const kept = result.receipt.inFlight.length
      if (result.instance.execution === 'running') {
        reportAction(feedbackScope, `中止请求已送达。${returned ? `${returned} 条排队消息已放回输入框。` : ''}${kept ? `另有 ${kept} 条已经交给 Agent，会留在对话里。` : ''}`, 'notice')
      } else if (kept) {
        reportAction(feedbackScope, `已中止。${returned ? `${returned} 条排队消息已放回输入框；` : ''}另有 ${kept} 条已经交给 Agent，会留在对话里。`, 'notice')
      } else if (returned) {
        reportAction(feedbackScope, `已中止，${returned} 条排队消息已放回输入框。`, 'notice')
      }
    } catch (cause) {
      if (presentFailure) {
        // A panel owns only its own request's failure. If it has gone away, the
        // native operation result remains available for that Work instead.
        if (feedbackMatches(feedbackScope) && presentFailure(cause)) app.failureShown(cause)
      } else reportFailure(feedbackScope, cause)
    } finally {
      pendingAborts.value.delete(feedbackScope.identity)
    }
  }

  // ── Workspace shell commands (Pi `!` / `!!`) ──
  // The receipt only says the command started; its output and completion are
  // conversation events, so the rows live in the conversation projection and
  // survive closing the workspace panel.
  const pendingShellStarts = ref(new Set<string>())
  const shellStarting = computed(() => pendingShellStarts.value.has(feedbackIdentity.value))
  const pendingShellAborts = ref(new Set<string>())
  const shellAborting = computed(() => pendingShellAborts.value.has(feedbackIdentity.value))
  const shellFeedback = ref<{ scope: FeedbackScope; message: string; tone: FeedbackTone } | null>(null)
  const shellError = computed(() => shellFeedback.value && feedbackMatches(shellFeedback.value.scope) ? shellFeedback.value : null)
  function reportShell(scope: FeedbackScope, message: string | null, tone: FeedbackTone = 'error') {
    if (feedbackMatches(scope)) shellFeedback.value = message === null ? null : { scope, message, tone }
  }
  /** Whether the command ran shows as its row in the conversation, so a lost reply is not told. */
  function reportShellFailure(scope: FeedbackScope, cause: unknown, fallback: string) {
    if (replyLost(cause) || !feedbackMatches(scope)) return
    reportShell(scope, errorMessage(cause, fallback))
    if (page.workspaceBrowserOpen) app.failureShown(cause)
  }

  /** Returns true once the Host says the command started. */
  async function runShell(command: string, excludeFromContext: boolean): Promise<boolean> {
    const work = selected.value
    if (!work || work.lifecycle !== 'active' || shellStarting.value || !command.trim()) return false
    const feedbackScope = captureFeedback()
    const capturedHost = requireConnectionContext(app)
    pendingShellStarts.value.add(feedbackScope.identity)
    reportShell(feedbackScope, null)
    try {
      await runShellCommand(work.id, command, excludeFromContext, app.captureOperationTarget(capturedHost, work.id))
      return app.contextMatches(capturedHost)
    } catch (cause) {
      if (app.contextMatches(capturedHost)) reportShellFailure(feedbackScope, cause, '命令没有开始执行。请检查连接后重试。')
      return false
    } finally {
      pendingShellStarts.value.delete(feedbackScope.identity)
    }
  }

  /** Pi stops every running shell command of the Work at once; each one then reports its own end. */
  async function abortShell() {
    const work = selected.value
    if (!work || work.lifecycle !== 'active' || shellAborting.value) return
    const feedbackScope = captureFeedback()
    const capturedHost = requireConnectionContext(app)
    pendingShellAborts.value.add(feedbackScope.identity)
    reportShell(feedbackScope, null)
    try {
      await abortShellCommands(work.id, app.captureOperationTarget(capturedHost, work.id))
    } catch (cause) {
      if (app.contextMatches(capturedHost)) reportShellFailure(feedbackScope, cause, '没有停下正在运行的命令。请重试。')
    } finally {
      pendingShellAborts.value.delete(feedbackScope.identity)
    }
  }

  async function stopSelectedWork(): Promise<boolean> {
    const work = selected.value
    const capturedHost = app.connectionContext
    if (!isTauri || !capturedHost || !stopCanStart(work, workMutating.value) || !work) return false
    const feedbackScope = captureFeedback(false)
    if (!await page.askConfirm(isResidentAssistant(work) ? `重启${work.displayName || '助手'}？` : '停止当前工作？', stopConfirmationText(work))) return false
    if (!feedbackMatches(feedbackScope) || !app.contextMatches(capturedHost) || selected.value?.id !== work.id || !stopCanStart(selected.value, false)) return false
    pendingWorkActions.value.add(feedbackScope.identity)
    reportAction(isResidentAssistant(work) ? captureFeedback() : feedbackScope, isResidentAssistant(work) ? `正在重启${work.displayName || '助手'}，对话和记忆保留。` : null, 'notice')
    try {
      const result = await stopWork(work.id, app.captureOperationTarget(capturedHost, work.id))
      if (!app.contextMatches(capturedHost)) return false
      if (!stoppedResultIsCorrelated(result, work.id)) throw new Error('停止结果和这个 Work 对不上，请看一下它现在的状态。')
      if (isResidentAssistant(work)) {
        // Stop retires her old process, not her Work. Main restarts her with the same conversation.
        observation.acceptWork(result.instance, capturedHost)
        void observation.refreshCurrent()
      } else {
        // A regular Work is retired: it leaves the list and its page now.
        app.dropStoppedWork(work.id, capturedHost)
        void app.refreshWorksQuietly()
      }
      return true
    } catch (cause) {

      reportFailure(feedbackScope, cause)
      return false
    } finally {
      pendingWorkActions.value.delete(feedbackScope.identity)
    }
  }

  watch([feedbackIdentity, sessionIdentity], () => page.settleProjectTrust(null), { flush: 'sync' })

  async function reopenSelectedWork() {
    const work = selected.value
    if (!isTauri || !work || !work.reopenable || workMutating.value) return
    const capturedHost = requireConnectionContext(app)
    const feedbackScope = captureFeedback(false)
    const pendingIdentity = reopenIdentity.value
    pendingWorkActions.value.add(pendingIdentity)
    reportAction(feedbackScope, null)
    try {
      const unresolved = [...app.nativeOperations.values()].some(operation => operation.kind === 'reopen_work'
        && operation.state === 'unknown' && operation.connectionId === capturedHost.connectionId && operation.instanceId === work.id
        && operation.hostEpoch === app.payload?.host.hostEpoch && operation.runtimeGeneration === work.runtimeGeneration)
      if (unresolved) {
        if (await checkContinuedWork(work.id)) return
        if (!feedbackMatches(feedbackScope) || !await page.askConfirm('上次继续还没有确认结果',
          '暂时没有读到这个 Work 已恢复。它可能仍在启动，也可能没有成功。仍要请求继续同一个 Work 吗？不会另建 Work。')) return
        if (!feedbackMatches(feedbackScope)) return
      }
      const target = app.captureOperationTarget(capturedHost, work.id)
      let continuation: CreateWorkContinuation | undefined
      for (;;) {
        try {
          const continued = await reopenWork(work.id, target, continuation)
          if (!app.contextMatches(capturedHost)) return
          // This Work was not followed while it was lost; the Host's answer opens it now.
          observation.acceptWork(continued, capturedHost)
          if (feedbackMatches(feedbackScope)) void observation.load(work.id, true)
          return
        } catch (cause) {
          if (!feedbackMatches(feedbackScope)) return
          const failure = cause as { code?: string; operationId?: string; details?: { operationId?: string; challengeId?: string; cwd?: string } }
          if (failure?.code !== 'project_trust_required') throw cause
          const operationId = failure.details?.operationId ?? failure.operationId
          const trustChallengeId = failure.details?.challengeId
          const cwd = failure.details?.cwd
          if (!operationId || !trustChallengeId || !cwd || (failure.operationId && failure.operationId !== operationId)) throw cause
          const decision = await page.askProjectTrust(cwd)
          if (!decision || !feedbackMatches(feedbackScope) || !app.contextMatches(capturedHost)
            || selected.value?.runtimeGeneration !== target.expectedRuntimeGeneration) return
          continuation = { operationId, trustChallengeId, projectTrustDecision: decision }
        }
      }
    } catch (cause) {
      // Native Continue already made one ordered read after losing its reply.
      // The unknown result owns its state-read action; do not leave another error
      // above the editor after that read confirms the Work has recovered.
      if (!replyLost(cause)) {
        reportFailure(feedbackScope, cause)
        void app.refreshWorksQuietly()
      }
    } finally {
      pendingWorkActions.value.delete(pendingIdentity)
    }
  }

  /** An explicit read after an unresolved Continue. It never sends another Continue. */
  async function checkContinuedWork(workId: string): Promise<boolean> {
    const context = requireConnectionContext(app)
    if (!await app.refreshWorksQuietly() || !app.contextMatches(context)) return false
    const current = app.works.find((work) => work.id === workId)
    if (!current || current.lifecycle !== 'active') return false
    if (selected.value?.id === workId) void observation.load(workId, true)
    return true
  }

  async function forgetSelectedWork() {
    const work = selected.value
    if (!isTauri || !work || isResidentAssistant(work) || !['stopped', 'host_lost', 'runtime_error'].includes(work.lifecycle) || workMutating.value) return
    const capturedHost = requireConnectionContext(app)
    const feedbackScope = captureFeedback(false)
    if (!await page.askConfirm('从列表移除这条历史记录？')) return
    if (!feedbackMatches(feedbackScope)) return
    pendingWorkActions.value.add(feedbackScope.identity)
    reportAction(feedbackScope, null)
    try {
      await forgetWork(work.id, app.captureOperationTarget(capturedHost, work.id))
      if (!app.contextMatches(capturedHost)) return
      void app.refreshWorksQuietly()
    } catch (cause) {

      reportFailure(feedbackScope, cause)
    } finally {
      pendingWorkActions.value.delete(feedbackScope.identity)
    }
  }

  function compactionErrorKey(connectionId: string, workId: string) {
    return JSON.stringify([connectionId, workId])
  }

  function setCompactionError(connectionId: string, workId: string, message?: string) {
    const key = compactionErrorKey(connectionId, workId)
    const next = { ...compactionErrors.value }
    if (message) next[key] = { scope: captureFeedback(), message }
    else delete next[key]
    compactionErrors.value = next
  }

  function setCompactionPending(workId: string, pending: boolean) {
    const next = new Set(compactionWorkIds.value)
    if (pending) next.add(workId)
    else next.delete(workId)
    compactionWorkIds.value = next
  }

  async function startCompaction(customInstructions?: string) {
    const work = selected.value
    if (!isTauri || !work || compactionWorkIds.value.has(work.id) || work.compacting) return
    const capturedHost = requireConnectionContext(app)
    const scope = sessionContext(capturedHost, work)
    const feedbackScope = captureFeedback()
    page.closeModal()
    setCompactionPending(work.id, true)
    setCompactionError(capturedHost.connectionId, work.id)
    reportAction(feedbackScope, null)
    try {
      await compactSession(app.captureOperationTarget(scope, work.id), customInstructions?.trim() || undefined, crypto.randomUUID())
    } catch (cause) {
      // Whether it compacted is the conversation's to say: a lost reply and a failure it
      // reports add nothing. Anything else is said once, above the composer.
      if (!feedbackMatches(feedbackScope)) return
      const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code || '') : ''
      const followed = observation.active
      const reportedByConversation = observation.connected
        && followed?.connectionId === capturedHost.connectionId
        && followed.selectionGeneration === capturedHost.selectionGeneration
        && followed.instanceId === work.id
        && ['compaction_cancelled', 'compaction_not_needed', 'compaction_failed'].includes(code)
      if (!reportedByConversation && !replyLost(cause)) setCompactionError(capturedHost.connectionId, work.id, errorMessage(cause))
      app.failureShown(cause)
    } finally {
      setCompactionPending(work.id, false)
    }
  }

  // A compaction event reported by the conversation replaces this button's earlier failure.
  onScopeDispose(observation.onCompactionSettled((connectionId, instanceId) => setCompactionError(connectionId, instanceId)))

  // ── Work list and New Work ───────────────────────────────────────────
  const hostMachines = ref<MachineDto[]>([])
  const machineListError = ref('')
  const newWorkMachinesLoading = ref(false)
  const newWorkCompact = ref(true)
  let machineLoadEpoch = 0

  watch(() => Boolean(app.payload && !app.needsPairing && !selected.value), (showList) => {
    if (showList) app.workDrawerOpen = true
  })
  watch(() => app.workDrawerOpen, (open, wasOpen) => {
    if (open) {
      page.closeWorkPanels()
    }
    if (open && !wasOpen) {
      void app.refreshWorksQuietly()
      void refreshHostMachinesQuietly()
    }
  })
  watch(
    () => [app.activeConnectionId, app.connectionContext?.selectionGeneration] as const,
    () => {
      ++machineLoadEpoch
      hostMachines.value = []
      page.closeDirectory()
      machineListError.value = ''
      if (app.workDrawerOpen) void refreshHostMachinesQuietly()
    },
  )

  function workGroup(work: Work) {
    // A lifecycle only a newer Host knows is not history: it stays visible, without a 移除 that cannot act (#356).
    if (work.lifecycle === 'active' || work.lifecycle === 'stopping' || work.lifecycle === 'unrecognized') return 'current'
    if (work.reopenable) return 'continue'
    return 'history'
  }

  const groupedWorks = computed(() => {
    const groups: Record<'current' | 'continue' | 'history', Work[]> = { current: [], continue: [], history: [] }
    // Each resident has a separate child tree; a child may have children of its own.
    const children = (parent: Work): Work[] => app.works.filter(work => work.parentId === parent.id).flatMap(withChildren)
    function withChildren(parent: Work): Work[] { return [parent, ...children(parent)] }
    for (const work of app.works) {
      if (!work.parentId && !isResidentAssistant(work)) groups[workGroup(work)].push(...withChildren(work))
    }
    // A failed cleanup must stay visible even after its parent retired.
    const listedIds = new Set(app.works.map(work => work.id))
    for (const child of app.works.filter(work => work.parentId && !listedIds.has(work.parentId))) groups.current.push(...withChildren(child))
    return [
      ...app.residentAssistants.map(parent => ({ id: `assistant:${parent.id}`, title: `${parent.displayName || '助手'}的子工作`, works: children(parent) })),
      { id: 'current', title: '当前工作', works: groups.current },
      { id: 'continue', title: '可以继续', works: groups.continue },
      { id: 'history', title: '历史工作', works: groups.history },
    ].filter(group => group.works.length)
  })

  /** A child Work whose parent is itself a listed child Work sits one step further in. */
  function isGrandchild(work: Work) {
    const parent = work.parentId ? app.works.find(candidate => candidate.id === work.parentId) : undefined
    return !!parent?.parentId
  }

  function workMachineTag(work: Work) {
    return subhostMachineName(hostMachines.value, work.hostId)
  }

  function selectWork(workId: string) {
    if (workId === selected.value?.id) {
      app.workDrawerOpen = false
      return
    }
    app.selectWork(workId)
  }

  async function reopenFromList(work: Work) {
    app.selectWork(work.id)
    await reopenSelectedWork()
  }

  async function forgetFromList(work: Work) {
    app.selectWork(work.id)
    await forgetSelectedWork()
  }

  async function loadHostMachines() {
    const epoch = ++machineLoadEpoch
    const machines = await currentConnectionCall(app, (context) => listMachines(context))
    if (epoch === machineLoadEpoch) {
      hostMachines.value = machines
      machineListError.value = ''
    }
    return machines
  }

  async function refreshHostMachinesQuietly() {
    const context = app.connectionContext ? { ...app.connectionContext } : null
    try {
      await loadHostMachines()
    } catch {
      if (context && app.contextMatches(context)) machineListError.value = '机器信息暂时没有载入。刷新后重试。'
    }
  }

  async function refreshWorkDrawer() {
    await app.load()
    await refreshHostMachinesQuietly()
  }

  async function openDirectory() {
    if (host.pairingInProgress) return
    page.openDirectory()
    newWorkMachinesLoading.value = true
    page.directoryBusy = false
    newWorkCompact.value = true
    machineListError.value = ''
    try {
      await loadHostMachines()
    } catch (cause) {
      if (page.directoryOpen) machineListError.value = errorMessage(cause, '无法读取可用机器，请检查连接后重试。')
    } finally {
      newWorkMachinesLoading.value = false
    }
  }

  function openMachineSettings(section?: MachineSettingsSection, targetHostId?: string) {
    if (host.pairingInProgress) return
    page.openMachineSettings(section, targetHostId)
  }

  /** The assistant's page; she lives on Main, so no machine is chosen (card #295). */
  function openAssistant() {
    if (host.pairingInProgress) return
    page.openAssistant()
  }

  // The settings page targets the default assistant; a status panel targets its own Work.
  const handoffRetries = ref(new Map<string, { pending: boolean; error?: string }>())
  watch([() => app.activeConnectionId, () => app.connectionContext?.selectionGeneration], () => handoffRetries.value.clear())
  async function retryAssistantHandoff(assistant: Work) {
    const id = assistant.id
    if (handoffRetries.value.get(id)?.pending) return false
    if (assistant.lifecycle !== 'active') {
      handoffRetries.value.set(id, { pending: false, error: '助手目前没有运行。请打开她的对话查看状态，恢复后再重试。' })
      return false
    }
    const context = requireConnectionContext(app)
    handoffRetries.value.set(id, { pending: true })
    try {
      const target = app.captureOperationTarget(context, id)
      await runCatalogCommand(id, 'retry-handoff', '', crypto.randomUUID(), target)
      if (!app.contextMatches(context)) return false
      handoffRetries.value.delete(id)
      return true
    } catch (cause) {
      if (app.contextMatches(context)) handoffRetries.value.set(id, { pending: false, error: errorMessage(cause) })
      return false
    }
  }

  function acceptCreatedWork(work: Work) {
    page.directoryBusy = false
    const machine = work.hostId ? hostMachines.value.find((candidate) => candidate.hostId === work.hostId) : undefined
    if (machine && work.hostId) app.rememberCreatedWorkspace(work.hostId, work.cwd, machine.platform)
    // A new Work is not followed yet, so the Host's answer to this panel opens it.
    app.addCreatedWork(work)
    observation.acceptWork(work)
    app.selectWork(work.id)
    void app.refreshWorksQuietly()
    page.closeDirectory()
  }

  return {
    aborting, workMutating, actionError, actionNotice, selectedCompactionPending, currentCompactionError,
    abortCurrentRun, stopSelectedWork, reopenSelectedWork, checkContinuedWork, forgetSelectedWork, setCompactionError, startCompaction,
    shellStarting, shellAborting, shellError, runShell, abortShell,
    hostMachines, machineListError, refreshHostMachinesQuietly, newWorkMachinesLoading, newWorkCompact, groupedWorks, isGrandchild, workMachineTag, selectWork, reopenFromList, forgetFromList, refreshWorkDrawer, openDirectory, openMachineSettings, openAssistant, retryAssistantHandoff, handoffRetries, acceptCreatedWork,
  }
})

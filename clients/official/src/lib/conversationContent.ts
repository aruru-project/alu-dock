import { computed, reactive, ref, toRaw } from 'vue'
import { conversationEventChanged } from './liveReducer'
import {
  createLiveConversationProjector,
  foldLiveDelta,
  foldableToolEvent,
  mergeLiveEvents,
  liveDeltaKey,
  projectRecordGroups,
} from './conversation'
import type { ConversationBootstrap, ConversationRecord, ConversationItem, ProjectedEvent } from './types'

type LayoutSnapshot = unknown

interface ConversationContentOptions {
  beforeLayoutChange: (preserveText?: boolean, changedIds?: Set<string>) => LayoutSnapshot
  afterLayoutChange: (snapshot: LayoutSnapshot, stickToBottom: boolean) => Promise<void>
  isFollowing: () => boolean
  layoutChanged: () => void
  projected: (items: ConversationItem[]) => void
}

export type ConversationContentChange =
  | { kind: 'record_chunk'; entryId: string; text: string; first: boolean; complete: boolean; contentComplete?: boolean; beforeEntryId?: string }
  /** The view keeps its records up to and including `retainedThrough` (none: no record), then receives the checkpoint's records. */
  | { kind: 'checkpoint_begin'; bootstrap: ConversationBootstrap; replay?: boolean; retainedThrough?: string | null }
  | { kind: 'checkpoint_end' }
  /** The view releases its records older than this one; native keeps them for when they are asked for again. */
  | { kind: 'window'; firstEntryId: string }
  | { kind: 'entry_state'; entryId: string; loading: boolean; error?: string }
  | { kind: 'state'; canLoadEarlier: boolean; loading: boolean; error?: string }

const EMPTY_STREAMING: Set<string> = new Set()

/** Owns the projected conversation plus historical completion and live-fold
 * lifecycle. It only reports layout changes; it never reads or writes the DOM. */
export function useConversationContent(options: ConversationContentOptions) {
  const state = ref<ConversationBootstrap | null>(null)
  const items = ref<ConversationItem[]>([])
  const historyTruncated = ref(false)
  const hydrationActiveEntries = ref<Set<string>>(new Set())
  const hydrationErrors = ref<Record<string, string>>({})
  const historyHydrating = computed(() => hydrationActiveEntries.value.size > 0)
  const seeding = ref(false)
  const historyLoading = ref(false)
  const readError = ref<string | null>(null)
  const historyError = computed({
    get: () => readError.value ?? (Object.keys(hydrationErrors.value).length ? '部分对话内容暂时没有载入，请重试。' : null),
    set: (value: string | null) => { readError.value = value },
  })
  let recordText = ''
  let foldCut = 0
  let freshRead = false
  let replaying = false
  let checkpointOrder: Map<string, number> | null = null
  // Where each record of `state.records` sits; rebuilt after that order changes.
  let positions: Map<string, number> | null = null
  let checkpoint: Pick<ConversationBootstrap, 'historyRevision'> | null = null
  let preserveHandoff = false
  const preparingView = ref(false)
  let historyDirty = false
  let prepending = false

  let projectionFrame = 0
  let live: ReturnType<typeof createLiveConversationProjector> | null = null
  let liveState: ConversationBootstrap | null = null
  let historyItems: ConversationItem[] = []
  let publishedStructure = ''
  const pendingEvents: ProjectedEvent[] = []
  const streamCaches = new WeakMap<ConversationBootstrap, { fold: Map<string, ProjectedEvent>; streaming: Set<string>; tools: Map<string, number> }>()
  const streamingPartIds = computed<Set<string>>(() => state.value ? streamCache(state.value).streaming : EMPTY_STREAMING)

  function streamCache(current: ConversationBootstrap) {
    let cache = streamCaches.get(current)
    if (!cache) {
      cache = { fold: new Map(), streaming: reactive(new Set<string>()), tools: new Map() }
      streamCaches.set(current, cache)
    }
    return cache
  }

  function initializeLive(current: ConversationBootstrap) {
    const previous = live?.snapshot() ?? []
    live = createLiveConversationProjector(current, reactive as <T extends object>(value: T) => T)
    liveState = current
    const cache = streamCache(current)
    cache.fold.clear(); cache.tools.clear(); cache.streaming.clear()
    current.activeEvents.forEach((event, index) => {
      live!.apply(event, true)
      updateStreaming(current, event)
      const key = liveDeltaKey(event.data)
      if (event.sequence > foldCut && event.eventType === 'message.delta' && key) cache.fold.set(key, event)
      if (event.sequence > foldCut && foldableToolEvent(event)) cache.tools.set(`${event.eventType}:${event.data.toolCallId}`, index)
      resetFoldBoundary(current, event)
    })
    live.adoptShellOutput(previous)
    pendingEvents.length = 0
  }

  function publishLive() {
    const structure = live?.structureKey() ?? ''
    if (publishedStructure === structure) return
    publishedStructure = structure
    const next = [...historyItems, ...(live?.snapshot() ?? [])]
    // Text, tool completion and args/output mutate indexed parts in place. Only
    // structural changes replace the list; stable historical objects survive.
    if (next.length !== items.value.length || next.some((item, index) => item !== items.value[index])) items.value = next
  }

  function projectHistory(current: ConversationBootstrap) {
    return reactive(projectRecordGroups(toRaw(current.records)))
  }

  function positionOf(current: ConversationBootstrap, entryId: string) {
    positions ??= new Map(toRaw(current.records).map((record, index) => [record.entryId, index]))
    return positions.get(entryId)
  }
  // Earlier records arrive as a run placed before the same record; the run goes in at once.
  let earlierRun: { before: string; records: ConversationRecord[] } | null = null
  function placeEarlierRun(current: ConversationBootstrap) {
    const run = earlierRun
    earlierRun = null
    const at = run ? positionOf(current, run.before) : undefined
    if (!run || at === undefined) return
    current.records.splice(at, 0, ...run.records)
    positions = null
  }
  /** Records that left the view take their loading and failure marks with them. */
  function keepReadingStatesOf(held: ReadonlySet<string>) {
    if ([...hydrationActiveEntries.value].some(id => !held.has(id))) {
      hydrationActiveEntries.value = new Set([...hydrationActiveEntries.value].filter(id => held.has(id)))
    }
    if (Object.keys(hydrationErrors.value).some(id => !held.has(id))) {
      hydrationErrors.value = Object.fromEntries(Object.entries(hydrationErrors.value).filter(([id]) => held.has(id)))
    }
  }
  function acceptReadCut(sequence: number, latest?: ConversationBootstrap) {
    freshRead = false
    foldCut = Math.max(foldCut, sequence)
    const current = state.value
    if (current) {
      const cache = streamCache(current); cache.fold.clear(); cache.tools.clear()
      if (latest) {
        current.instance = latest.instance
        if (live && liveState === current) {
          drainEvents(current)
          live.reconcileRun(latest.instance)
          publishLive()
          options.layoutChanged()
        }
      }
    }
  }

  function rebuildProjection(current: ConversationBootstrap) {
    if (liveState !== current) initializeLive(current)
    else drainEvents(current)
    placeEarlierRun(current)
    historyItems = projectHistory(current)
    historyDirty = false
    publishedStructure = ''
    publishLive()
    options.projected(items.value)
    options.layoutChanged()
  }

  function resetProjectionSchedule() {
    if (projectionFrame) window.cancelAnimationFrame(projectionFrame)
    projectionFrame = 0
    historyDirty = false
    prepending = false
    pendingEvents.length = 0
    live = null; liveState = null; historyItems = []; publishedStructure = ''
  }

  function updateStreaming(current: ConversationBootstrap, event: ProjectedEvent) {
    const streaming = streamCache(current).streaming
    if (event.eventType === 'message.delta') {
      const id = typeof event.data.messageId === 'string' ? event.data.messageId : `message-${event.sequence}`
      streaming.add(`live-${id}${event.data.block === 'thinking' ? '-thinking' : ''}`)
    } else if (event.eventType === 'message.completed') {
      streaming.delete(`live-${event.data.messageId}`)
      streaming.delete(`live-${event.data.messageId}-thinking`)
    } else if (event.eventType === 'run.settled') streaming.clear()
  }

  function drainEvents(current: ConversationBootstrap) {
    for (const event of pendingEvents) {
      live!.apply(event)
      updateStreaming(current, event)
    }
    pendingEvents.length = 0
  }

  function requestProjectionFrame() {
    if (projectionFrame) return
    projectionFrame = window.requestAnimationFrame(() => {
      projectionFrame = 0
      const current = state.value
      if (!current || (!pendingEvents.length && !historyDirty)) return
      const preserveText = pendingEvents.some((event) => event.eventType === 'message.completed' || event.eventType === 'run.settled')
      const changedIds = new Set<string>()
      for (const event of pendingEvents) {
        for (const id of live!.affectedIds(event)) changedIds.add(id)
        if (event.eventType === 'run.settled') for (const id of streamCache(current).streaming) changedIds.add(id)
      }
      const stick = !prepending && options.isFollowing()
      const snapshot = stick ? null : options.beforeLayoutChange(preserveText, historyDirty ? undefined : changedIds)
      prepending = false
      drainEvents(current)
      const historyChanged = historyDirty
      if (historyDirty) {
        historyDirty = false
        placeEarlierRun(current)
        historyItems = projectHistory(current)
        publishedStructure = ''
      }
      publishLive()
      if (historyChanged) options.projected(items.value)
      options.layoutChanged()
      void options.afterLayoutChange(snapshot, stick)
    })
  }

  function resetFoldBoundary(current: ConversationBootstrap, event: ProjectedEvent) {
    const cache = streamCache(current)
    const tool = (id: unknown) => {
      if (typeof id !== 'string') return
      cache.tools.delete(`tool.args_updated:${id}`)
      cache.tools.delete(`tool.output_updated:${id}`)
    }
    if (event.eventType === 'run.settled') { cache.tools.clear(); cache.fold.clear() }
    if (event.eventType === 'tool.completed' || (event.eventType.startsWith('tool.') && !foldableToolEvent(event))) tool(event.data.toolCallId)
    if (event.eventType === 'message.completed') {
      cache.fold.delete(`${event.data.messageId}:text`)
      cache.fold.delete(`${event.data.messageId}:thinking`)
      if (Array.isArray(event.data.content)) for (const block of event.data.content) {
        if (block && typeof block === 'object' && 'toolCallId' in block) tool(block.toolCallId)
      }
    }
  }

  function applyConversationEvent(current: ConversationBootstrap, event: ProjectedEvent, conversationChanged: boolean) {
    if (!conversationChanged) return
    if (liveState !== current) initializeLive(current)
    freshRead = false
    // A retained handoff builds the new canonical tail in the existing log,
    // while the one live projector keeps the previous rendered surface.
    if (!checkpoint || !preserveHandoff) {
      const previous = pendingEvents.at(-1)
      const merged = previous ? mergeLiveEvents(previous, event) : null
      if (merged) pendingEvents[pendingEvents.length - 1] = merged
      else pendingEvents.push({ ...event, data: { ...event.data } })
    }
    const cache = streamCache(current)
    if (event.eventType === 'message.delta' && liveDeltaKey(event.data)) foldLiveDelta(current.activeEvents, cache.fold, { ...event, data: { ...event.data } })
    else if (foldableToolEvent(event)) {
      const key = `${event.eventType}:${event.data.toolCallId}`
      const index = cache.tools.get(key)
      if (index !== undefined) {
        current.activeEvents[index] = mergeLiveEvents(current.activeEvents[index]!, event)!
      }
      else { cache.tools.set(key, current.activeEvents.length); current.activeEvents.push(event) }
    } else {
      // Images and completion are ordered facts, not replaceable text updates.
      resetFoldBoundary(current, event)
      current.activeEvents.push(event)
    }
    if (!checkpoint || !preserveHandoff) requestProjectionFrame()
  }
  function applyReplayEvent(event: ProjectedEvent) {
    if (!replaying || !state.value) return false
    applyConversationEvent(state.value, event, conversationEventChanged(event))
    return true
  }

  function applyContent(change: ConversationContentChange) {
    const current = state.value
    if (change.kind === 'entry_state') {
      const active = new Set(hydrationActiveEntries.value)
      if (change.loading) active.add(change.entryId)
      else active.delete(change.entryId)
      hydrationActiveEntries.value = active
      const errors = { ...hydrationErrors.value }
      if (change.error) errors[change.entryId] = change.error
      else delete errors[change.entryId]
      hydrationErrors.value = errors
      return
    }
    if (change.kind === 'state') {
      historyLoading.value = change.loading
      historyTruncated.value = change.canLoadEarlier
      if (current) current.historyTruncated = change.canLoadEarlier
      historyError.value = change.error ?? null
      options.layoutChanged()
      return
    }
    if (!current) return
    if (earlierRun && !(change.kind === 'record_chunk' && change.beforeEntryId === earlierRun.before)) placeEarlierRun(current)
    if (change.kind === 'window') {
      const start = positionOf(current, change.firstEntryId)
      if (!start) return
      current.records.splice(0, start)
      positions = null
      keepReadingStatesOf(new Set(toRaw(current.records).map(record => record.entryId)))
      if (!checkpoint || !preserveHandoff) {
        historyDirty = true
        requestProjectionFrame()
      }
      return
    }
    if (change.kind === 'checkpoint_begin') {
      const wasFresh = freshRead
      if (projectionFrame) window.cancelAnimationFrame(projectionFrame)
      projectionFrame = 0; pendingEvents.length = 0; historyDirty = false
      checkpoint = { historyRevision: change.bootstrap.historyRevision }
      replaying = change.replay === true
      preserveHandoff = preparingView.value || (!wasFresh && items.value.length > 0)
      seeding.value = true
      checkpointOrder = new Map()
      if (change.retainedThrough) {
        for (const record of toRaw(current.records)) {
          checkpointOrder.set(record.entryId, checkpointOrder.size)
          if (record.entryId === change.retainedThrough) break
        }
      }
      const tail = replaying ? [] : current.activeEvents.filter(event => event.sequence > change.bootstrap.cursor.sequence)
      current.activeEvents = [...change.bootstrap.activeEvents, ...tail]
      foldCut = change.bootstrap.cursor.sequence
      const cache = streamCache(current)
      cache.fold.clear(); cache.tools.clear()
      for (const [index, event] of current.activeEvents.entries()) {
        if (event.sequence <= foldCut) continue
        const key = liveDeltaKey(event.data)
        if (event.eventType === 'message.delta' && key) cache.fold.set(key, event)
        if (foldableToolEvent(event)) cache.tools.set(`${event.eventType}:${event.data.toolCallId}`, index)
        resetFoldBoundary(current, event)
      }
      recordText = ''; freshRead = false
      return
    }
    if (change.kind === 'checkpoint_end') {
      preparingView.value = false
      seeding.value = false
      if (!checkpoint || !checkpointOrder) return
      const order = checkpointOrder
      const members = toRaw(current.records).filter(record => order.has(record.entryId))
        .sort((a, b) => order.get(a.entryId)! - order.get(b.entryId)!)
      current.records.splice(0, current.records.length, ...members)
      positions = null
      keepReadingStatesOf(new Set(order.keys()))
      current.historyRevision = checkpoint.historyRevision
      checkpoint = null; checkpointOrder = null; replaying = false
      recordText = ''
      const anchor = options.beforeLayoutChange()
      const following = !prepending && options.isFollowing()
      prepending = false
      initializeLive(current)
      rebuildProjection(current)
      void options.afterLayoutChange(anchor, following)
      return
    }
    if (change.first) recordText = ''
    recordText += change.text
    if (!change.complete) return
    const record = JSON.parse(recordText) as ConversationRecord
    if (change.contentComplete !== undefined) record.contentComplete = change.contentComplete
    recordText = ''
    const index = positionOf(current, change.entryId)
    if (checkpointOrder) {
      // A checkpoint names its members in order; checkpoint_end drops the rest and sorts them.
      if (!checkpointOrder.has(change.entryId)) checkpointOrder.set(change.entryId, checkpointOrder.size)
      if (index !== undefined) current.records[index] = record
      else positions!.set(change.entryId, current.records.push(record) - 1)
    } else if (index !== undefined) {
      current.records[index] = record
    } else {
      // Outside a checkpoint a new record is an earlier one placed before a record this view holds.
      const before = change.beforeEntryId
      if (!before || (earlierRun?.before !== before && positionOf(current, before) === undefined)) return
      ;(earlierRun ??= { before, records: [] }).records.push(record)
      prepending = true
    }
    if (!checkpoint || !preserveHandoff) {
      historyDirty = true
      requestProjectionFrame()
    }
  }

  function publish(bootstrap: ConversationBootstrap, prepareView = false) {
    preparingView.value = prepareView
    resetProjectionSchedule()
    checkpoint = null
    seeding.value = prepareView
    recordText = ''
    hydrationActiveEntries.value = new Set()
    hydrationErrors.value = {}
    foldCut = bootstrap.cursor.sequence
    freshRead = true; replaying = false; checkpointOrder = null; positions = null; earlierRun = null
    state.value = bootstrap
    if (!prepareView) rebuildProjection(state.value!)
    historyTruncated.value = bootstrap.historyTruncated
    historyError.value = null
  }

  function clear() {
    preparingView.value = false
    resetProjectionSchedule()
    checkpoint = null
    recordText = ''
    state.value = null
    checkpointOrder = null; replaying = false; freshRead = false; positions = null; earlierRun = null
    seeding.value = false
    hydrationActiveEntries.value = new Set()
    hydrationErrors.value = {}
    readError.value = null
    historyLoading.value = false
    historyTruncated.value = false
    items.value = []
    options.projected([])
    options.layoutChanged()
  }

  function bindingFailed() {
    if (preparingView.value && state.value) rebuildProjection(state.value)
    preparingView.value = false
    seeding.value = false
    recordText = ''
  }

  function dispose() {
    resetProjectionSchedule()
    checkpoint = null
    recordText = ''
  }

  return {
    state, items, streamingPartIds, seeding, preparingView, historyTruncated, historyLoading, historyError,
    hydrationActiveEntries, hydrationErrors, historyHydrating,
    applyConversationEvent, applyReplayEvent, acceptReadCut,
    publish, clear, applyContent, bindingFailed, dispose,
  }
}

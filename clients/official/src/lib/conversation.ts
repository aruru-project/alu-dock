import type {
  AttachmentDto,
  ContentBlock,
  ConversationBootstrap,
  ConversationItem,
  ConversationProcessItem,
  ConversationRecord,
  ConversationTurnItem,
  ConversationTurnStatus,
  NestedToolCall,
  NestedToolCalls,
  ProjectedEvent,
  PublishedFileDto,
  RecordUsage,
  ShellRunItem,
  SystemPromptBlock,
  SystemPromptChange,
  ToolCallPreview,
  WorkMessage,
} from './types'

type ToolItem = Extract<ConversationProcessItem, { kind: 'tool' }>
type ImageItem = Extract<ConversationProcessItem, { kind: 'image' }>
interface ToolProjection {
  item: ToolItem
  args?: unknown
  outputText?: string
  images: ImageItem[]
  omitted: Set<string>
}
interface RecordGroup {
  key: string
  records: ConversationRecord[]
}

/** The extension type also identifies messages saved before WorkMessage was available. */
const WORK_MESSAGE_TYPE = 'dock-work-message'
const COMMAND_PREVIEW_CHARS = 320
const CONTENT_PREVIEW_CHARS = 280
const EDIT_SIDE_PREVIEW_CHARS = 120
/** Live shell output shown in the client keeps its newest characters, like a terminal; Pi's record and the full-output file stay complete. */
export const SHELL_OUTPUT_TAIL_CHARS = 64_000

/** The text a reader hands to the Agent: the same shape Pi puts in the model context for `!`,
 * so a shortened output points at the full file on that machine instead of pretending to be complete. */
export function shellRunQuote(item: ShellRunItem): string {
  const lines = [`Ran \`${item.command}\``]
  lines.push(item.output ? `\`\`\`\n${item.output}\n\`\`\`` : '(no output)')
  if (item.error) lines.push(`(command could not run: ${item.error})`)
  else if (item.status === 'stopped') lines.push('(command cancelled)')
  else if (item.exitCode !== undefined && item.exitCode !== 0) lines.push(`Command exited with code ${item.exitCode}`)
  if (item.truncated && item.fullOutputPath) lines.push(`[Output truncated. Full output: ${item.fullOutputPath}]`)
  return lines.join('\n')
}

function shellStatus(data: { cancelled?: unknown; exitCode?: unknown; error?: unknown }): Pick<ShellRunItem, 'status' | 'exitCode' | 'error'> {
  if (typeof data.error === 'string' && data.error) return { status: 'failed', error: data.error }
  if (data.cancelled === true) return { status: 'stopped' }
  const exitCode = typeof data.exitCode === 'number' && Number.isSafeInteger(data.exitCode) ? data.exitCode : undefined
  return { status: exitCode === undefined || exitCode === 0 ? 'done' : 'failed', ...(exitCode === undefined ? {} : { exitCode }) }
}

/** Pi's record text is `! command` followed by the retained output; the item keeps them apart. */
function shellRecordItem(record: ConversationRecord, id: string): ShellRunItem {
  const command = record.command ?? ''
  const text = blockText(record.content, 'text')
  const prefix = `! ${command}`
  const output = text.startsWith(`${prefix}\n`) ? text.slice(prefix.length + 1) : text === prefix ? '' : text
  return {
    id, kind: 'shell', operationId: record.recordId, command, excludeFromContext: record.excludeFromContext === true,
    output, truncated: record.truncated === true, time: shortTime(record.timestamp),
    ...(record.fullOutputPath ? { fullOutputPath: record.fullOutputPath } : {}),
    ...shellStatus({ cancelled: record.cancelled, exitCode: record.exitCode, error: record.error }),
  }
}
export function toolDetailText(item: ToolItem): string {
  if (item.detailArgs === undefined && item.detailOutputText === undefined && !item.detailOmittedFields?.length && !item.nestedCalls) return item.detail ?? ''
  const sections: string[] = []
  if (item.detailArgs !== undefined) sections.push(`参数\n${JSON.stringify(item.detailArgs, null, 2)}`)
  if (item.nestedCalls) {
    const calls = item.nestedCalls.calls.flatMap((call) => {
      const row = nestedCallRow(call, Number.POSITIVE_INFINITY)
      return [[row.icon, row.name, row.args, row.duration, call.status === 'unfinished' ? row.label : ''].filter(Boolean).join(' '), ...(call.error ? [`    ${call.error}`] : [])]
    })
    if (laterNestedCallsLeftOut(item.nestedCalls)) calls.push(LATER_NESTED_CALLS_LEFT_OUT)
    sections.push(`调用\n${calls.join('\n')}`)
  }
  if (item.detailOutputText !== undefined) sections.push(`结果\n${item.detailOutputText}`)
  if (item.detailOmittedFields?.length) sections.push(`未载入内容\n${item.detailOmittedFields.join('\n')}`)
  return sections.join('\n\n')
}

const COLLAPSED_NESTED_CALLS = 8
const COLLAPSED_NESTED_CALL_ARGS = 80
export const LATER_NESTED_CALLS_LEFT_OUT = '之后的调用太多，没有保留。'
const NESTED_CALL_ARGS_LEFT_OUT = '（参数太大，没有保留）'
const NESTED_CALL_STATUS = {
  running: { icon: '…', label: '运行中' },
  ok: { icon: '✓', label: '成功' },
  error: { icon: '✗', label: '失败' },
  unfinished: { icon: '⊘', label: '未完成' },
} as const

export interface NestedCallRow { key: string; status: NestedToolCall['status']; icon: string; label: string; name: string; args: string; duration: string }

/** The calls shown on the card, newest last as in Pi's terminal; the full list is in the details. */
export function nestedCallRows(calls: NestedToolCalls): { earlier: number; rows: NestedCallRow[]; laterLeftOut: boolean } {
  const shown = calls.calls.slice(-COLLAPSED_NESTED_CALLS)
  const earlier = calls.calls.length - shown.length
  return { earlier, laterLeftOut: laterNestedCallsLeftOut(calls), rows: shown.map((call, index) => ({ key: `${earlier + index}`, ...nestedCallRow(call, COLLAPSED_NESTED_CALL_ARGS) })) }
}

/** Unfinished calls and left-out arguments show on their own rows; anything else missing is later calls. */
function laterNestedCallsLeftOut(calls: NestedToolCalls): boolean {
  return !calls.complete && calls.calls.every((call) => call.status !== 'unfinished' && call.argumentsJson !== undefined)
}

function nestedCallRow(call: NestedToolCall, maximumArgs: number) {
  // Pi keeps every call's arguments unless they are over its size bounds.
  const json = call.argumentsJson ?? NESTED_CALL_ARGS_LEFT_OUT
  const args = json.length > maximumArgs ? `${json.slice(0, maximumArgs - 1)}…` : json
  const duration = call.durationMs === undefined ? '' : call.durationMs < 1_000 ? `${call.durationMs}ms` : `${(call.durationMs / 1_000).toFixed(1)}s`
  // The nested call returning doesn't confirm delivery. Only the outer result carries the receipt.
  const status = call.toolName === 'dock_send' && call.status === 'ok' ? { icon: '·', label: '已返回' } : NESTED_CALL_STATUS[call.status]
  return { status: call.status, ...status, name: call.toolName, args, duration }
}

/** Once the calling tool has ended, a call still shown as running will never finish. */
function settledNestedCalls(nested: NestedToolCalls): NestedToolCalls {
  if (!nested.calls.some((call) => call.status === 'running')) return nested
  return { calls: nested.calls.map((call) => call.status === 'running' ? { ...call, status: 'unfinished' } : call), complete: false }
}

/** Display-only reading of a tool's nested calls; a malformed entry is left out, not guessed. */
function nestedCallsFrom(value: unknown): NestedToolCalls | undefined {
  if (!isRecord(value) || !Array.isArray(value.calls)) return undefined
  const calls = value.calls.flatMap((item): NestedToolCall[] => {
    if (!isRecord(item) || typeof item.toolName !== 'string' || !item.toolName) return []
    const status = item.status === 'running' || item.status === 'ok' || item.status === 'error' || item.status === 'unfinished' ? item.status : undefined
    if (!status) return []
    return [{
      toolName: item.toolName,
      status,
      ...(typeof item.argumentsJson === 'string' ? { argumentsJson: item.argumentsJson } : {}),
      ...(typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) ? { durationMs: item.durationMs } : {}),
      ...(typeof item.error === 'string' && item.error ? { error: item.error } : {}),
    }]
  })
  return { calls, complete: value.complete !== false && calls.length === value.calls.length }
}

export function standardToolCallPreview(toolName: string, args: unknown): ToolCallPreview | undefined {
  if (!isRecord(args)) return undefined
  if (toolName === 'codemode' && typeof args.code === 'string') {
    const script = textPrefix(args.code, COMMAND_PREVIEW_CHARS, 6)
    return { title: '脚本', body: script.text, variant: 'command', truncated: script.truncated }
  }
  if (toolName === 'bash' && typeof args.command === 'string') {
    const command = textPrefix(args.command, COMMAND_PREVIEW_CHARS, 3)
    return {
      title: typeof args.timeout === 'number' ? `timeout ${args.timeout}s` : undefined,
      body: command.text,
      variant: 'command',
      truncated: command.truncated,
    }
  }
  if (toolName === 'read' && typeof args.path === 'string') {
    const range = [
      typeof args.offset === 'number' ? `offset ${args.offset}` : '',
      typeof args.limit === 'number' ? `limit ${args.limit}` : '',
    ].filter(Boolean).join(' · ')
    return { title: args.path, body: range || undefined, variant: 'path', truncated: false }
  }
  if (toolName === 'write' && typeof args.path === 'string' && typeof args.content === 'string') {
    const content = textTail(args.content, CONTENT_PREVIEW_CHARS, 4)
    return { title: args.path, body: content.text, variant: 'content', truncated: content.truncated }
  }
  if (toolName === 'edit' && typeof args.path === 'string' && Array.isArray(args.edits) && args.edits.length > 0) {
    const first = args.edits[0]
    if (!isRecord(first) || typeof first.oldText !== 'string' || typeof first.newText !== 'string') return undefined
    const oldText = textPrefix(first.oldText, EDIT_SIDE_PREVIEW_CHARS, 2)
    const newText = textPrefix(first.newText, EDIT_SIDE_PREVIEW_CHARS, 2)
    return {
      title: `${args.path} · ${args.edits.length} 处`,
      body: `− ${oldText.text}\n＋ ${newText.text}`,
      variant: 'diff',
      truncated: args.edits.length > 1 || oldText.truncated || newText.truncated,
    }
  }
  return undefined
}

function textPrefix(value: string, maximumCharacters: number, maximumLines: number) {
  const window = value.slice(0, maximumCharacters * 2)
  const characters = Array.from(window)
  let text = characters.slice(0, maximumCharacters).join('')
  let truncated = window.length < value.length || characters.length > maximumCharacters
  const lines = text.split('\n')
  if (lines.length > maximumLines) {
    text = lines.slice(0, maximumLines).join('\n')
    truncated = true
  }
  return { text: truncated ? `${text}…` : text, truncated }
}

function textTail(value: string, maximumCharacters: number, maximumLines: number) {
  const window = value.slice(-(maximumCharacters * 2 + 2))
  const characters = Array.from(window)
  let text = characters.slice(-maximumCharacters).join('')
  let truncated = window.length < value.length || characters.length > maximumCharacters
  const lines = text.split('\n')
  if (lines.length > maximumLines) {
    text = lines.slice(-maximumLines).join('\n')
    truncated = true
  }
  return { text: truncated ? `…${text}` : text, truncated }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A run.settled result or a Work's lastRun, as the turn the user sees. */
export function turnStatusFromRunResult(result: unknown): ConversationTurnStatus {
  return result === 'failed' ? 'failed' : result === 'aborted' ? 'aborted' : result === 'interrupted' ? 'interrupted' : 'completed'
}

export function liveDeltaKey(data: Record<string, unknown>): string | null {
  const messageId = typeof data.messageId === 'string' ? data.messageId : ''
  if (!messageId) return null
  return `${messageId}:${data.block === 'thinking' ? 'thinking' : 'text'}`
}

/** 把同一 messageId:block 的 delta 折叠进已入队的第一个事件；回放结果与逐条回放完全一致
 * （相邻文本先追加，收到 message.completed 时再核对完整内容）。
 *  返回 true 表示折叠进了既有事件（activeEvents 未变长）。 */
export function foldLiveDelta(events: ProjectedEvent[], foldMap: Map<string, ProjectedEvent>, event: ProjectedEvent): boolean {
  const key = liveDeltaKey(event.data)
  if (!key) return false
  const previous = foldMap.get(key)
  if (!previous) {
    foldMap.set(key, event)
    events.push(event)
    return false
  }
  previous.data = { ...previous.data, delta: `${typeof previous.data.delta === 'string' ? previous.data.delta : ''}${typeof event.data.delta === 'string' ? event.data.delta : ''}` }
  return true
}

/** Pi emits cumulative text both as text and as public text content blocks. */
export function foldableToolEvent(event: ProjectedEvent) {
  return (event.eventType === 'tool.args_updated' || event.eventType === 'tool.output_updated')
    && typeof event.data.toolCallId === 'string' && Boolean(event.data.toolCallId)
    && event.data.publishedFile === undefined
    && (event.data.content === undefined || (Array.isArray(event.data.content)
      && event.data.content.every((block) => isRecord(block) && block.type === 'text')))
}

/** Coalesce invisible intermediate values, never lifecycle/image/owner boundaries. */
export function mergeLiveEvents(previous: ProjectedEvent, event: ProjectedEvent): ProjectedEvent | null {
  if (previous.eventType !== event.eventType || previous.runtimeGeneration !== event.runtimeGeneration) return null
  if (event.eventType === 'message.delta' && liveDeltaKey(event.data) && liveDeltaKey(previous.data) === liveDeltaKey(event.data)) {
    return { ...event, occurredAt: previous.occurredAt, data: { ...previous.data, ...event.data,
      delta: `${previous.data.delta ?? ''}${event.data.delta ?? ''}` } }
  }
  if (!foldableToolEvent(previous) || !foldableToolEvent(event) || previous.data.toolCallId !== event.data.toolCallId) return null
  const omitted = [...(Array.isArray(previous.data.omittedFields) ? previous.data.omittedFields : []), ...(Array.isArray(event.data.omittedFields) ? event.data.omittedFields : [])]
  return { ...event, occurredAt: previous.occurredAt, data: { ...previous.data, ...event.data,
    ...(omitted.length ? { omittedFields: [...new Set(omitted)] } : {}) } }
}

const toolStagingGroup = (toolCallId: string) => `live-tool-staging:${toolCallId}`

export function projectConversation(bootstrap: ConversationBootstrap): ConversationItem[] {
  const live = createLiveConversationProjector(bootstrap)
  for (const event of bootstrap.activeEvents) live.apply(event)
  return [...projectRecordGroups(bootstrap.records), ...live.snapshot()]
}

const LIVE_TURN_PREFIX = 'live-turn-'
const CONTINUATION_TURN_ID = `${LIVE_TURN_PREFIX}continuation`
/** The turn the live projector opens for the run that starts at this event. */
export const liveTurnId = (sequence: number) => `${LIVE_TURN_PREFIX}${sequence}`
/** A turn still shown from live events; history replaces it with its own id at the same position. */
export const isLiveTurnId = (id: string) => id.startsWith(LIVE_TURN_PREFIX)

/** One canonical live algorithm, used both by bootstrap replay and incremental Follow.
 * Maps retain message/tool ownership; settled history is never revisited by apply. */
export function createLiveConversationProjector(
  bootstrap: ConversationBootstrap,
  observe: <T extends object>(value: T) => T = (value) => value,
) {
  const items = observe<ConversationItem[]>([])
  const messageItems = observe(new Map<string, ConversationItem>())
  const toolItems = observe(new Map<string, ToolProjection>())
  const toolOwners = new Map<string, string>()
  const imageItems = observe(new Map<string, ImageItem>())
  // User shell commands by operationId. They run beside the Agent, not inside its turn.
  const shellItems = observe(new Map<string, ShellRunItem>())
  // The running turn. Items pushed while it is open belong to it; between
  // run.settled and the next run.started, items stand on their own.
  let turn: ConversationTurnItem | undefined
  let turnHasItems = false
  let batchDelivery: 'delivered' | 'unconfirmed' | undefined
  let canWake = false

  function openTurn(id: string, startedAt: string | undefined, continuation: boolean) {
    turn = observe<ConversationTurnItem>({ id, kind: 'turn', turnId: id, status: 'running', ...(startedAt ? { startedAt } : {}), ...(continuation ? { continuation: true } : {}) })
    turnHasItems = false
    batchDelivery = undefined
    items.push(turn)
  }
  /** A running segment seen without run.started turns out to be a new run after all. */
  function adoptTurn(sequence: number, startedAt: string) {
    if (!turn) return
    turn.id = turn.turnId = liveTurnId(sequence)
    turn.startedAt = startedAt
    turn.continuation = false
  }
  function settleTurn(status: ConversationTurnStatus, endedAt?: string, error?: string) {
    if (!turn) return
    turn.status = status === 'completed' && batchDelivery === 'unconfirmed' ? 'unconfirmed' : status
    if (endedAt) turn.endedAt = endedAt
    if (error) turn.error = error
    turn = undefined
  }
  // A read can find the run already in progress: its earlier part is history and
  // its run.started is not replayed, so this segment continues the turn before it.
  // A replay whose first run boundary is a settle also started inside that run,
  // even when the Work has since gone idle.
  const firstRunBoundary = (bootstrap.activeEvents ?? []).find((event) => event.eventType === 'run.started' || event.eventType === 'run.settled')
  function openContinuation(allowOpener = true) {
    const groups = groupRecords(bootstrap.records ?? [])
    const { pending, wakePossible } = historyTurnOpeners(groups)
    canWake = wakePossible
    // A checkpoint can already contain the wake message, but not its reply. The
    // running facts/replay confirm a run; the message alone never creates one.
    const opener = allowOpener && pending !== undefined ? groups[pending] : undefined
    openTurn(CONTINUATION_TURN_ID, opener?.records[0]?.timestamp, !opener)
    if (opener) turn!.openerId = opener.key
  }
  if (bootstrap.instance.execution === 'running' || firstRunBoundary?.eventType === 'run.settled') openContinuation(firstRunBoundary?.eventType !== 'run.started')

  /** `replay` marks events restored from a read rather than followed live. */
  function apply(event: ProjectedEvent, replay = false) {
    const before = items.length
    applyEvent(event, replay)
    if (turn) for (let index = before; index < items.length; index++) {
      const item = items[index]!
      if (item.kind === 'turn' || item.kind === 'shell') continue
      item.turnId = turn.turnId
      turnHasItems = true
    }
  }

  function applyEvent(event: ProjectedEvent, replay: boolean) {
    const data = event.data
    let formattedTime: string | undefined
    const time = () => formattedTime ??= shortTime(event.occurredAt)
    switch (event.eventType) {
      case 'run.started':
        if ((turn?.continuation || turn?.openerId) && !turnHasItems) adoptTurn(event.sequence, event.occurredAt)
        else {
          settleTurn('completed')
          openTurn(liveTurnId(event.sequence), event.occurredAt, false)
        }
        break
      case 'message.submitted': {
        if (turn?.continuation && !turnHasItems && data.delivery === 'prompt') adoptTurn(event.sequence, event.occurredAt)
        const messageId = String(data.messageId || `submitted-${event.sequence}`)
        const item: ConversationItem = {
          id: `live-${messageId}`,
          kind: 'user',
          text: String(data.text || ''),
          time: time(),
          attachments: attachmentArray(data.attachments),
        }
        items.push(item)
        messageItems.set(messageId, item)
        break
      }
      case 'message.delta': {
        const messageId = String(data.messageId || `message-${event.sequence}`)
        const groupId = `live-message:${messageId}`
        const block = data.block === 'thinking' ? 'thinking' : 'text'
        const delta = String(data.delta || '')
        let item = messageItems.get(`${messageId}:${block}`)
        if (!item) {
          item = block === 'thinking'
            ? { id: `live-${messageId}-thinking`, kind: 'thinking', groupId, title: '思考中', text: '', open: true, groupTime: time() }
            : { id: `live-${messageId}`, kind: 'assistant', groupId, text: '', time: time(), groupTime: time() }
          items.push(item)
          messageItems.set(`${messageId}:${block}`, item)
        }
        if (item.kind === 'assistant' || item.kind === 'thinking') item.text += delta
        break
      }
      case 'message.completed': {
        const messageId = String(data.messageId || `message-${event.sequence}`)
        const blocks = Array.isArray(data.content) ? (data.content as ContentBlock[]) : []
        if (data.role === 'system' && data.workMessage) {
          const text = blockText(blocks, 'text')
          if (turn?.continuation && !turnHasItems && canWake) adoptTurn(event.sequence, event.occurredAt)
          const id = `live-${messageId}`
          items.push(projectWorkMessage(id, [{ id: `${id}-text`, kind: 'assistant', groupId: id, text, time: time() }], data.workMessage as WorkMessage))
          break
        }
        if (data.role === 'user') {
          const existing = messageItems.get(messageId)
          const user = projectUserMessage(blocks, attachmentArray(data.attachments), `live-${messageId}`, time())
          if (existing?.kind === 'user') {
            existing.text = user.text
            existing.time = user.time
            existing.attachments = user.attachments
            existing.images = user.images
          } else if (user.text || user.attachments?.length || user.images?.length) {
            const item: ConversationItem = { id: `live-${messageId}`, kind: 'user', ...user }
            items.push(item)
            messageItems.set(messageId, item)
          }
          break
        }

        if (data.role === 'tool') {
          const result = blocks.find((block) => block.type === 'tool_result')
          const toolCallId = result?.type === 'tool_result' ? result.toolCallId : typeof data.toolCallId === 'string' ? data.toolCallId : undefined
          const groupId = toolCallId ? toolOwners.get(toolCallId) ?? toolStagingGroup(toolCallId) : `live-message:${messageId}`
          const contentImages = blocks.map((block, index) => applyLiveContentBlock(block, groupId, `live-${messageId}-content-${index}`, toolItems, toolOwners, imageItems, items, '', toolCallId))
          const tool = toolCallId ? toolItems.get(toolCallId) : undefined
          if (tool) for (const image of contentImages) {
            if (image && !tool.images.some((item) => item.imageKey === image.imageKey)) tool.images.push(image)
          }
          break
        }

        if (data.role !== 'assistant') {
          const text = blockText(blocks, 'text')
          if (text) items.push({ id: `live-${messageId}`, kind: 'notice', tone: data.error ? 'error' : 'info', text })
          break
        }

        batchDelivery = undefined
        const groupId = `live-message:${messageId}`
        const textItem = messageItems.get(`${messageId}:text`)
        const text = blockText(blocks, 'text', textItem?.kind === 'assistant' ? textItem.text : undefined)
        if (textItem?.kind === 'assistant') {
          textItem.text = text
          textItem.groupTime = time()
        } else if (text) {
          const item: ConversationItem = { id: `live-${messageId}`, kind: 'assistant', groupId, text, time: time(), groupTime: time() }
          items.push(item)
          messageItems.set(`${messageId}:text`, item)
        }
        const thinkingItem = messageItems.get(`${messageId}:thinking`)
        const thinking = blockText(blocks, 'thinking', thinkingItem?.kind === 'thinking' ? thinkingItem.text : undefined)
        if (thinkingItem?.kind === 'thinking') {
          thinkingItem.text = thinking
          thinkingItem.groupTime = time()
          thinkingItem.open = false
        } else if (thinking) {
          const item: ConversationItem = { id: `live-${messageId}-thinking`, kind: 'thinking', groupId, title: '思考过程', text: thinking, groupTime: time() }
          items.push(item)
          messageItems.set(`${messageId}:thinking`, item)
        }
        blocks.forEach((block, index) => applyLiveContentBlock(block, groupId, `live-${messageId}-content-${index}`, toolItems, toolOwners, imageItems, items, time()))
        // Live events carry the Host's own block types; a kind this build does not know must not vanish.
        if (blocks.some(isUnrecognizedBlock) && !messageItems.has(`${messageId}:unrecognized`)) {
          const item: ConversationItem = { id: `live-${messageId}-unrecognized`, kind: 'notice', groupId, tone: 'info', text: UNRECOGNIZED_BLOCK_TEXT, groupTime: time() }
          items.push(item)
          messageItems.set(`${messageId}:unrecognized`, item)
        }
        // Inside a run the same error ends it and reaches the turn summary through run.settled.
        if (typeof data.error === 'string' && data.error && !turn) {
          items.push({ id: `live-${messageId}-error`, kind: 'notice', groupId, tone: 'error', text: data.error, groupTime: time() })
        }
        break
      }
      case 'tool.started':
      case 'tool.args_updated':
      case 'tool.output_updated':
      case 'tool.completed': {
        const toolCallId = String(data.toolCallId || `tool-${event.sequence}`)
        const groupId = toolOwners.get(toolCallId) || toolStagingGroup(toolCallId)
        const tool = ensureTool(toolItems, items, toolCallId, String(data.toolName || 'tool'), groupId, `live-tool-${toolCallId}`)
        if (data.toolName) tool.item.name = String(data.toolName)
        if (data.args !== undefined) {
          tool.item.preview = standardToolCallPreview(tool.item.name, data.args)
          if (tool.item.name !== 'show_image') tool.args = data.args
        }
        if (typeof data.text === 'string' && tool.item.name !== 'show_image') tool.outputText = data.text
        const nestedCalls = nestedCallsFrom(data.nestedCalls)
        if (nestedCalls) tool.item.nestedCalls = nestedCalls
        addOmitted(tool, data.omittedFields)
        tool.item.groupTime ||= time()
        const eventContent = Array.isArray(data.content) ? (data.content as ContentBlock[]) : []
        eventContent.forEach((block, index) => {
          if (block.type === 'image') {
            const image = ensureContentImage(block, `live-tool-${toolCallId}-content-${index}`, groupId, items, imageItems)
            image.groupTime ||= time()
            if (!tool.images.some((item) => item.imageKey === image.imageKey)) tool.images.push(image)
          }
        })
        const publishedFile = publishedFileFrom(data.publishedFile)
        if (publishedFile) ensurePublishedImage(tool, publishedFile, items, imageItems)
        if (tool.item.name === 'show_image' && (typeof data.text === 'string' || publishedFile)) {
          tool.outputText = safeShowImageOutput(Boolean(data.isError), publishedFile)
        }
        if (event.eventType === 'tool.completed') {
          const receipt = data.workResult
          if (receipt === 'delivered' || (receipt === 'unconfirmed' && !batchDelivery)) batchDelivery = receipt
          finishTool(tool.item, data.isError === true, receipt === 'unconfirmed')
        }
        renderToolDetail(tool)
        break
      }
      case 'bash.started': {
        const operationId = stringValue(data.operationId) || `shell-${event.sequence}`
        let item = shellItems.get(operationId)
        if (!item) {
          // The Host does not replay shell output, so a replayed start means the output so far is missing here.
          item = observe<ShellRunItem>({ id: `live-shell-${operationId}`, kind: 'shell', operationId, command: '', excludeFromContext: false, status: 'running', output: '', truncated: false, time: time(), ...(replay ? { outputMissing: true } : {}) })
          shellItems.set(operationId, item)
          items.push(item)
        }
        item.command = stringValue(data.command)
        item.excludeFromContext = data.excludeFromContext === true
        break
      }
      case 'bash.output': {
        const item = shellItems.get(stringValue(data.operationId))
        const delta = stringValue(data.delta)
        if (!item || !delta) break
        const output = item.output + delta
        item.output = output.length > SHELL_OUTPUT_TAIL_CHARS ? `…${output.slice(output.length - SHELL_OUTPUT_TAIL_CHARS)}` : output
        break
      }
      case 'bash.completed': {
        const operationId = stringValue(data.operationId)
        const item = shellItems.get(operationId)
        if (!item) break
        Object.assign(item, shellStatus(data))
        item.truncated = data.truncated === true
        const fullOutputPath = stringValue(data.fullOutputPath)
        if (fullOutputPath) item.fullOutputPath = fullOutputPath
        break
      }
      case 'extension.notification': {
        const message = stringValue(data.message)
        if (message) appendLiveNotice(items, event, notificationTone(data.level), message)
        break
      }
      case 'extension.error': {
        const message = stringValue(data.error)
        if (message) appendLiveNotice(items, event, 'error', message)
        break
      }
      case 'resources.reloaded': {
        const count = Array.isArray(data.resources) ? data.resources.length : 0
        appendLiveNotice(items, event, 'info', `资源已重新加载（${count}）`)
        break
      }
      case 'settings.write_failed': {
        const message = stringValue(data.error)
        if (message) appendLiveNotice(items, event, 'error', `${stringValue(data.key) ? `${stringValue(data.key)}：` : ''}${message}`)
        break
      }
      case 'run.retry_started': {
        const attempt = Number(data.attempt)
        const maximum = Number(data.maxAttempts)
        const prefix = Number.isFinite(attempt) && Number.isFinite(maximum) ? `正在重试（${attempt}/${maximum}）` : '正在重试'
        appendLiveNotice(items, event, 'info', `${prefix}${stringValue(data.error) ? `：${stringValue(data.error)}` : '…'}`)
        break
      }
      case 'run.retry_completed': {
        const succeeded = data.success === true
        appendLiveNotice(items, event, succeeded ? 'info' : 'error', succeeded ? '重试已恢复。' : stringValue(data.error) || '重试没有成功。')
        break
      }
      case 'compaction.started': {
        const text = data.reason === 'threshold' ? '上下文接近上限，正在自动压缩…'
          : data.reason === 'overflow' ? '上下文超过模型限制，正在自动压缩…'
          : data.reason === 'manual' ? '正在执行手动压缩…' : '正在压缩上下文…'
        appendLiveNotice(items, event, 'info', text)
        break
      }
      case 'compaction.completed':
        appendLiveNotice(items, event, data.error ? 'error' : data.aborted ? 'warning' : 'info', stringValue(data.error) || (data.aborted ? '上下文压缩已取消。' : '上下文压缩完成。'))
        break
      case 'instance.stopped':
        appendLiveNotice(items, event, Array.isArray(data.cleanupErrors) && data.cleanupErrors.length ? 'error' : 'info', 'Work 已停止。')
        break
      case 'instance.runtime_error':
      case 'instance.error':
      case 'command.rejected': {
        const message = stringValue(data.error) || stringValue(data.reason)
        if (message) appendLiveNotice(items, event, 'error', message)
        break
      }
      case 'run.settled': {
        const result = typeof data.result === 'string' ? data.result : ''
        for (const tool of toolItems.values()) {
          if (tool.item.status !== 'running') continue
          tool.item.status = result === 'succeeded' ? 'done' : 'error'
          tool.item.summary = result === 'succeeded' ? '工具调用完成' : result === 'aborted' ? '工具调用已中止' : '工具调用未完成'
          if (tool.item.nestedCalls) tool.item.nestedCalls = settledNestedCalls(tool.item.nestedCalls)
        }
        toolItems.clear()
        // The turn summary carries the outcome; a separate notice would repeat it.
        settleTurn(turnStatusFromRunResult(result), event.occurredAt, result === 'failed' ? (typeof data.error === 'string' && data.error ? data.error : '运行失败。') : undefined)
        break
      }
    }
  }
  function affectedIds(event: ProjectedEvent): Set<string> {
    const ids = new Set<string>()
    const add = (item?: ConversationItem) => { if (item) ids.add(item.id) }
    const message = (id: string) => {
      add(messageItems.get(id)); add(messageItems.get(`${id}:text`)); add(messageItems.get(`${id}:thinking`))
    }
    const tool = (id: string) => {
      const projection = toolItems.get(id)
      add(projection?.item)
      projection?.images.forEach(add)
      const owner = toolOwners.get(id)
      if (owner?.startsWith('live-message:')) message(owner.slice('live-message:'.length))
    }
    if (typeof event.data.messageId === 'string') message(event.data.messageId)
    if (typeof event.data.toolCallId === 'string') tool(event.data.toolCallId)
    if (event.eventType.startsWith('bash.') && typeof event.data.operationId === 'string') add(shellItems.get(event.data.operationId))
    if (Array.isArray(event.data.content)) for (const block of event.data.content) {
      if (isRecord(block) && typeof block.toolCallId === 'string') tool(block.toolCallId)
    }
    if (event.eventType === 'run.settled') {
      for (const projection of toolItems.values()) if (projection.item.status === 'running') add(projection.item)
      add(turn)
    }
    // Entries without an existing target append at the live tail. Historical
    // layout changes/hydration use the separate unconditional anchor path.
    return ids
  }
  /** A recovery read can confirm completion without replaying run.settled, or
   * find a run in progress whose events were never delivered here. */
  function reconcileRun(instance: ConversationBootstrap['instance']) {
    if (instance.execution === 'running') { if (!turn) openContinuation() }
    // A state only a newer Host knows neither confirms completion nor a run in progress (#356).
    else if (instance.execution !== 'unrecognized') settleTurn(turnStatusFromRunResult(instance.lastRun), undefined, instance.lastError)
  }
  /** A rebuild from a read keeps what this client already saw of every command the record has not
   * taken over yet: output is never replayed, so the rebuilt row starts empty whether the command
   * is still running or finished while Pi holds its record for the current reply. What was seen
   * from the start stays complete; what was seen after joining stays marked as incomplete. */
  function adoptShellOutput(previous: readonly ConversationItem[]) {
    for (const item of previous) {
      if (item.kind !== 'shell') continue
      const current = shellItems.get(item.operationId)
      if (!current) continue
      current.output = item.output
      if (item.outputMissing) current.outputMissing = true
      else delete current.outputMissing
    }
  }
  return { apply, snapshot: () => items, affectedIds, reconcileRun, adoptShellOutput, structureKey: () => `${items.length}` }
}

export function projectRecordGroups(records: ConversationRecord[]): ConversationItem[] {
  const output: ConversationItem[] = []
  const groups = groupRecords(records)
  const turns = historyTurns(groups)
  const byEntryId = new Map(records.map((record) => [record.entryId, record]))
  groups.forEach((group, index) => {
    const turn = turns.get(index)
    if (turn?.opener === index) output.push(turn.item)
    const start = output.length
    projectGroup(group, output, byEntryId)
    // The turn summary already shows the error that ended the turn.
    if (turn?.errorRecordId) {
      const carried = output.findIndex((item, position) => position >= start && item.id === `${turn.errorRecordId}-error`)
      if (carried >= 0) output.splice(carried, 1)
    }
    const entryIds = group.records.map(record => record.entryId)
    for (let index = start; index < output.length; index++) {
      const item = output[index]!
      item.sourceEntryIds = entryIds
      if (turn && item.kind !== 'shell') item.turnId = turn.item.turnId
      if (item.kind === 'record') for (const part of item.parts) part.sourceEntryIds = entryIds
    }
  })
  return output
}

interface HistoryTurn { opener: number; item: ConversationTurnItem; errorRecordId?: string }

/** History has no run boundaries. User prompts and visible wake messages after a
 * completed reply open turns; a wake must have an Agent reply before the next
 * opener. Steers during tool use stay inside the run. Trailing display-only
 * records stand alone, and timestamps measure each reply rather than the wait. */
function historyTurns(groups: RecordGroup[]): Map<number, HistoryTurn> {
  const turns = new Map<number, HistoryTurn>()
  const { openers } = historyTurnOpeners(groups)
  openers.forEach((opener, position) => {
    const next = openers[position + 1] ?? groups.length
    let end = opener
    // A system prompt record before the next prompt is a message too, but it does not belong to this run.
    for (let index = opener + 1; index < next; index++) {
      const first = groups[index]!.records[0]!
      if (first.kind === 'message' && first.visibility === 'conversation' && ['user', 'assistant', 'tool'].includes(first.source)) end = index
    }
    const records = groups.slice(opener, end + 1).flatMap((group) => group.records)
    const start = groups[opener]!.records[0]!
    const lastAssistant = lastWhere(records, (record) => record.kind === 'message' && record.source === 'assistant')
    const endedAt = lastWhere(records, (record) => record !== start && Boolean(record.timestamp))?.timestamp
    const status: ConversationTurnStatus = lastAssistant?.error || lastAssistant?.stopReason === 'error' ? 'failed'
      : lastAssistant?.stopReason === 'aborted' ? 'aborted'
      : finalDelivery(records) ?? (position === openers.length - 1 && (!lastAssistant || lastAssistant.stopReason === 'toolUse') ? 'interrupted' : 'completed')
    const turnId = `turn:${start.recordId}`
    const item: ConversationTurnItem = {
      id: turnId, kind: 'turn', turnId, status,
      ...(start.timestamp ? { startedAt: start.timestamp } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(status === 'failed' ? { error: lastAssistant?.error || '运行失败。' } : {}),
    }
    const turn: HistoryTurn = { opener, item, ...(status === 'failed' && lastAssistant?.error ? { errorRecordId: lastAssistant.recordId } : {}) }
    for (let index = opener; index <= end; index++) turns.set(index, turn)
  })
  return turns
}

/** Keep an unanswered tail candidate separate so a live continuation can adopt it. */
function historyTurnOpeners(groups: RecordGroup[]) {
  const candidates: number[] = []
  let lastMessage: ConversationRecord | undefined
  let lastAssistant: ConversationRecord | undefined
  let finalResult = false
  // A Work can start with a delegated task, or be woken after its final report.
  const readyForWake = () => !lastMessage || finalResult || (lastMessage.source === 'assistant' && lastMessage.stopReason !== 'toolUse')
  groups.forEach((group, index) => {
    const first = group.records[0]!
    if (isUserMessageGroup(group)) {
      if (!candidates.length || lastAssistant?.stopReason !== 'toolUse' || finalResult) {
        candidates.push(index)
        lastAssistant = undefined
        finalResult = false
      }
    } else if (first.visibility === 'conversation' && (first.kind === 'message' || first.kind === 'custom_message')
      && first.source !== 'assistant' && first.source !== 'tool'
      && readyForWake()) {
      candidates.push(index)
      lastAssistant = undefined
      finalResult = false
    }
    for (const record of group.records) {
      if (record.visibility !== 'conversation' || (record.kind !== 'message' && record.kind !== 'custom_message')) continue
      lastMessage = record
      if (record.kind === 'message' && record.source === 'assistant') { lastAssistant = record; finalResult = false }
    }
    if (finalDelivery(group.records)) finalResult = true
  })
  const openers: number[] = []
  let pending: number | undefined
  candidates.forEach((opener, position) => {
    const next = candidates[position + 1] ?? groups.length
    const answered = groups.slice(opener + 1, next).some(group => group.records.some(record => record.kind === 'message' && record.source === 'assistant' && record.visibility === 'conversation'))
    if (isUserMessageGroup(groups[opener]!) || answered) openers.push(opener)
    else if (position === candidates.length - 1) pending = opener
  })
  return { openers, pending, wakePossible: readyForWake() }
}

function deliveryOf(record: ConversationRecord) {
  if (record.source !== 'tool' || !isRecord(record.metadata)) return
  const facts = record.metadata
  if (facts.workResultDelivered === true) return 'completed'
  if (facts.workResultUnconfirmed === true) return 'unconfirmed'
  if (record.isError || facts.type !== 'work_message' || facts.to !== 'parent') return
  if (facts.done === true) return 'completed'
  if (facts.unconfirmed === true && facts.done !== false) return 'unconfirmed'
}

/** A confirmed result anywhere in the final batch counts, regardless of sibling
 * order. A lost acknowledgement is neither delivery nor an interrupted turn. */
function finalDelivery(records: ConversationRecord[]): 'completed' | 'unconfirmed' | undefined {
  let pending = false
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!
    if (record.source === 'assistant') break
    const delivery = deliveryOf(record)
    if (delivery === 'completed') return delivery
    if (delivery === 'unconfirmed') pending = true
  }
  return pending ? 'unconfirmed' : undefined
}

function lastWhere<T>(values: T[], predicate: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index--) if (predicate(values[index]!)) return values[index]
  return undefined
}

function isUserMessageGroup(group: RecordGroup) {
  const first = group.records[0]
  return Boolean(first && first.kind === 'message' && first.source === 'user' && group.records.length === 1)
}

function groupRecords(records: ConversationRecord[]) {
  const groups: RecordGroup[] = []
  const toolOwners = new Map<string, RecordGroup>()
  for (const record of records) {
    if (record.visibility !== 'conversation') {
      // A runtime record stands alone; content it carries never takes over a conversation tool call.
      if (isShownRuntimeRecord(record)) groups.push({ key: `record:${record.recordId}`, records: [record] })
      continue
    }
    const resultOwner = record.content
      .filter((part): part is Extract<ContentBlock, { type: 'tool_result' }> => part.type === 'tool_result')
      .map((part) => toolOwners.get(part.toolCallId))
      .find(Boolean)
    const recordOwner = record.toolCallId ? toolOwners.get(record.toolCallId) : undefined
    let group = resultOwner || (record.source === 'tool' ? recordOwner : undefined)
    if (!group) {
      group = { key: `record:${record.recordId}`, records: [] }
      groups.push(group)
    }
    group.records.push(record)
    if (record.toolCallId && record.source !== 'tool') toolOwners.set(record.toolCallId, group)
    for (const part of record.content) {
      if (part.type === 'tool_call' && part.toolCallId) toolOwners.set(part.toolCallId, group)
    }
  }
  return groups
}

function projectGroup(group: RecordGroup, output: ConversationItem[], byEntryId: ReadonlyMap<string, ConversationRecord>) {
  const first = group.records[0]
  if (!first) return
  if (first.visibility !== 'conversation') {
    output.push(projectRuntimeRecord(first, group, byEntryId))
    return
  }
  if (isUserMessageGroup(group)) {
    output.push({ id: first.recordId, kind: 'user', ...projectUserMessage(first.content, first.attachments ?? [], first.recordId, shortTime(first.timestamp), first.entryId),
      ...(first.contentComplete === false ? { previewEntryId: first.entryId } : {}) })
    return
  }
  if (first.kind === 'compaction_summary' || first.kind === 'branch_summary') {
    output.push(projectPanel(group, first.kind === 'compaction_summary' ? '上下文摘要' : '分支摘要', 'alu-record-summary', true))
    return
  }
  if (first.kind === 'bash_execution') {
    output.push(shellRecordItem(first, group.key))
    return
  }
  if (first.kind === 'custom_message') {
    output.push(first.customType === WORK_MESSAGE_TYPE
      ? projectWorkMessage(group.key, projectRecordContent(group), first.workMessage, first)
      : projectPanel(group, '扩展消息', 'alu-record-extension', false))
    return
  }

  const hasAssistant = group.records.some((record) => record.kind === 'message' && record.source === 'assistant')
  const hasTool = group.records.some((record) => record.source === 'tool' || record.content.some((part) => part.type === 'tool_call' || part.type === 'tool_result'))
  if (hasAssistant) {
    const parts = projectRecordContent(group)
    const groupTime = shortTime(group.records.find((record) => record.timestamp)?.timestamp)
    if (!parts.length) {
      parts.push({ id: `${group.key}-empty`, kind: 'notice', groupId: group.key, tone: 'info', text: group.records.find((record) => record.stopReason)?.stopReason || '没有返回内容。', groupTime })
    } else {
      parts[0]!.groupTime = groupTime
    }
    if (first.contentComplete === false && (!hasTool || parts.some(part => part.kind === 'assistant'))) parts[0]!.previewEntryId = first.entryId
    output.push(...parts)
  } else if (hasTool) {
    output.push(projectPanel(group, '工具', 'alu-record-tool', false))
  } else {
    const title = first.source === 'extension' ? '扩展消息' : first.source === 'system' || first.source === 'runtime' ? '运行记录' : '对话记录'
    output.push(projectPanel(group, title, 'alu-record-system', false))
  }
}

/** Pi records system prompt changes, extra costs and model-context edits outside the chat; Dock shows what each one changed. */
function isShownRuntimeRecord(record: ConversationRecord) {
  return Boolean(record.systemPrompt || record.usage || record.contextEdit)
}

function projectRuntimeRecord(record: ConversationRecord, group: RecordGroup, byEntryId: ReadonlyMap<string, ConversationRecord>): ConversationItem {
  if (record.systemPrompt) {
    // The whole prompt and every tool definition are long: they are read once the reader opens the panel.
    const change = record.systemPrompt
    const detail: ConversationProcessItem = { id: `${record.recordId}-changes`, kind: 'plain', groupId: group.key, label: '这条记录改了什么', text: systemPromptDetail(change) }
    const texts = plainParts(record, group.key, (index) => systemPromptBlockLabel(change.blocks[index]))
    return { id: group.key, kind: 'record', title: systemPromptTitle(change), panelClass: 'alu-record-system', folded: true, parts: [detail, ...texts], readOnOpen: true, entryId: record.entryId }
  }
  if (record.usage) return { id: group.key, kind: 'notice', tone: 'info', text: usageText(record.usage, record.provider, record.modelId) }
  const target = contextEditTarget(record.targetEntryId ? byEntryId.get(record.targetEntryId) : undefined)
  if (record.contextEdit === 'replace') {
    return { id: group.key, kind: 'record', title: `模型上下文：替换了${target}，对话里仍保留原文。展开查看替换后的内容`, panelClass: 'alu-record-system', folded: true, parts: plainParts(record, group.key), readOnOpen: true, entryId: record.entryId }
  }
  return { id: group.key, kind: 'notice', tone: 'info', text: `模型上下文：移除了${target}，对话里仍保留原文。` }
}

/** Recorded text as written: prompt sections, tool definitions or replacement text (the Host sends tool content as text here). */
function plainParts(record: ConversationRecord, groupId: string, label?: (index: number) => string): ConversationProcessItem[] {
  return record.content.flatMap((block, index): ConversationProcessItem[] =>
    (block.type === 'text' || block.type === 'thinking') && block.text ? [{ id: `${record.recordId}-${index}`, kind: 'plain', groupId, text: block.text, ...(label ? { label: label(index) } : {}) }] : [])
}

/** The sections and tools a system prompt record changes, grouped the way Pi records them. */
function systemPromptGroups(change: SystemPromptChange) {
  // Pi declares a tool whose definition changed as removed and added again.
  const changedTools = change.toolsAdded.filter((name) => change.toolsRemoved.includes(name))
  return [
    { label: '更新段落', names: change.sections },
    { label: '移除段落', names: change.removedSections },
    { label: '新增工具', names: change.toolsAdded.filter((name) => !changedTools.includes(name)) },
    { label: '移除工具', names: change.toolsRemoved.filter((name) => !changedTools.includes(name)) },
    { label: '更新工具', names: changedTools },
  ].filter((group) => group.names.length)
}

/** One line; long lists are cut short. */
function systemPromptTitle(change: SystemPromptChange) {
  const list = (names: string[]) => names.length <= 6 ? names.join('、') : `${names.slice(0, 6).join('、')} 等 ${names.length} 项`
  const parts = systemPromptGroups(change).map((group) => `${group.label} ${list(group.names)}`)
  return parts.length ? `系统提示：${parts.join('；')}` : '系统提示更新'
}

/** Every section and tool the record changes, one group per line, nothing cut short. */
function systemPromptDetail(change: SystemPromptChange) {
  const groups = systemPromptGroups(change)
  return groups.length ? groups.map((group) => `${group.label}（${group.names.length}）：${group.names.join('、')}`).join('\n') : '这条记录没有点名任何段落或工具。'
}

function systemPromptBlockLabel(block: SystemPromptBlock | undefined) {
  if (!block) return '记录文本'
  if (block.kind === 'instructions') return '说明文字'
  return block.kind === 'section' ? `段落 ${block.name}` : `工具 ${block.name}`
}

function usageText(usage: RecordUsage, provider?: string | null, modelId?: string | null) {
  const label = usage.kind === 'cache_warm' ? '缓存保温费用' : `额外费用（${usage.kind}）`
  // Dollars as Pi shows them: at least three decimals, up to six.
  const cost = `$${usage.cost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/u, '$1')}`
  return `${label}${usage.note ? `（${usage.note}）` : ''} ${cost} · ${provider || '未知'}/${modelId || '未知'}`
}

function contextEditTarget(target?: ConversationRecord) {
  if (target?.kind === 'custom_message') return '一条扩展消息'
  if (target?.kind !== 'message') return '一条较早的记录'
  if (target.source === 'assistant') return target.error || target.stopReason === 'error' ? '一条失败的回复' : target.stopReason === 'aborted' ? '一条中止的回复' : '一条回复'
  return target.source === 'tool' ? '一条工具结果' : target.source === 'user' ? '你的一条消息' : '一条较早的记录'
}

/** Both live and saved messages retain the compatibility heading in their text.
 * Use it only for a legacy Work card, never to identify who sent a message. */
function projectWorkMessage(id: string, parts: ConversationProcessItem[], message?: WorkMessage, record?: ConversationRecord): Extract<ConversationItem, { kind: 'record' }> {
  const head = parts.find(part => part.kind === 'assistant')
  let title = '来自另一个 Work 的消息'
  if (head) {
    const end = head.text.indexOf('\n')
    if (!message) title = (end < 0 ? head.text : head.text.slice(0, end)).replace(/^\[(.*)\]$/u, '$1')
    head.text = end < 0 ? '' : head.text.slice(end + 1)
  }
  if (message) {
    const source = { parent: '父 Work', child: '子 Work', peer: '其他 Work' }[message.from.relation] ?? 'Work'
    const kind = { task: '任务', message: '消息', progress: '进展', result: '最终结果', stopped: '异常停止' }[message.kind] ?? '消息'
    title = `来自${source}「${message.from.name}」 · ${kind}${message.stillOwed ? '，你后来发的消息它还没回' : ''}`
  }
  const legacy = isRecord(record?.metadata) ? record.metadata : {}
  const stopped = message ? message.kind === 'stopped' : legacy.stopped === true
  const done = message ? message.kind === 'result' : legacy.done === true
  const state = stopped ? ' is-stopped' : done ? ' is-done' : ''
  return {
    id, kind: 'record', title, panelClass: `alu-record-work-message${state}`, folded: false, keep: true,
    sender: message?.from, entryId: record?.entryId, preview: record ? record.contentComplete === false : message?.preview,
    parts: parts.filter(part => part !== head || head.text),
  }
}

function projectPanel(group: RecordGroup, title: string, panelClass: string, folded: boolean): Extract<ConversationItem, { kind: 'record' }> {
  return { id: group.key, kind: 'record', title, panelClass, folded, parts: projectRecordContent(group) }
}

function projectRecordContent(group: RecordGroup) {
  const parts: ConversationProcessItem[] = []
  const tools = new Map<string, ToolProjection>()
  const images = new Map<string, ImageItem>()
  for (const record of group.records) {
    record.content.forEach((block, index) => appendBlock(block, `${record.recordId}-${index}`, group.key, parts, tools, images, record))
    if (record.error) parts.push({ id: `${record.recordId}-error`, kind: 'notice', groupId: group.key, tone: 'error', text: record.error })
  }
  return parts
}

function appendBlock(block: ContentBlock, id: string, groupId: string, output: ConversationProcessItem[], tools: Map<string, ToolProjection>, images: Map<string, ImageItem>, record: ConversationRecord) {
  if (block.type === 'text') {
    output.push({ id, kind: 'assistant', groupId, text: block.text, time: '' })
  } else if (block.type === 'thinking') {
    output.push({ id, kind: 'thinking', groupId, title: '思考过程', text: block.text })
  } else if (block.type === 'image') {
    ensureContentImage(block, id, groupId, output, images, record.entryId)
  } else if (block.type === 'tool_call') {
    const tool = ensureTool(tools, output, block.toolCallId, block.toolName, groupId, id)
    tool.item.preview = standardToolCallPreview(block.toolName, block.args)
    if (block.toolName !== 'show_image') tool.args = block.args
    addOmitted(tool, block.omittedFields)
    renderToolDetail(tool)
  } else if (block.type === 'tool_result') {
    const tool = ensureTool(tools, output, block.toolCallId, block.toolName, groupId, id)
    tool.item.name = block.toolName || tool.item.name
    finishTool(tool.item, block.isError, deliveryOf(record) === 'unconfirmed')
    const publishedFile = publishedFileFrom(block.publishedFile)
    tool.outputText = block.toolName === 'show_image' ? safeShowImageOutput(block.isError, publishedFile) : block.text
    const nestedCalls = nestedCallsFrom(block.nestedCalls)
    if (nestedCalls) tool.item.nestedCalls = nestedCalls
    addOmitted(tool, block.omittedFields)
    if (publishedFile) ensurePublishedImage(tool, publishedFile, output, images)
    renderToolDetail(tool)
  } else if (block.type === 'omitted') {
    output.push({ id, kind: 'notice', groupId, tone: 'info', text: block.description || '这部分内容暂时没有载入。请刷新对话后重试。' })
  } else if (isUnrecognizedBlock(block)) {
    output.push({ id, kind: 'notice', groupId, tone: 'info', text: UNRECOGNIZED_BLOCK_TEXT })
  }
}

const UNRECOGNIZED_BLOCK_TEXT = '这部分内容需要更新客户端才能显示。'
const KNOWN_BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'thinking', 'image', 'tool_call', 'tool_result', 'omitted'])

/** History blocks arrive from the Rust core as 'unrecognized'; live events still carry the Host's own name. */
function isUnrecognizedBlock(block: ContentBlock): boolean {
  return !KNOWN_BLOCK_TYPES.has(block.type)
}

function applyLiveContentBlock(
  block: ContentBlock,
  groupId: string,
  id: string,
  tools: Map<string, ToolProjection>,
  owners: Map<string, string>,
  images: Map<string, ImageItem>,
  output: ConversationItem[],
  groupTime = '',
  owningToolId?: string,
) {
  if (block.type === 'image') {
    const image = ensureContentImage(block, id, groupId, output, images)
    image.groupTime ||= groupTime
    const tool = owningToolId ? tools.get(owningToolId) : undefined
    if (tool && !tool.images.some((item) => item.imageKey === image.imageKey)) tool.images.push(image)
    return image
  }
  if (block.type !== 'tool_call' && block.type !== 'tool_result') return
  if (block.type === 'tool_call') owners.set(block.toolCallId, groupId)
  else groupId = owners.get(block.toolCallId) ?? toolStagingGroup(block.toolCallId)
  const tool = ensureTool(tools, output, block.toolCallId, block.toolName, groupId, `live-tool-${block.toolCallId}`)
  tool.item.groupId = groupId
  tool.item.groupTime ||= groupTime
  for (const image of tool.images) {
    image.groupId = groupId
    image.groupTime ||= groupTime
  }
  if (block.type === 'tool_call') {
    tool.item.name = block.toolName || tool.item.name
    tool.item.preview = standardToolCallPreview(block.toolName, block.args)
    if (block.toolName !== 'show_image') tool.args = block.args
  } else {
    tool.item.name = block.toolName || tool.item.name
    finishTool(tool.item, block.isError, tool.item.status === 'unconfirmed')
    const publishedFile = publishedFileFrom(block.publishedFile)
    tool.outputText = block.toolName === 'show_image' ? safeShowImageOutput(block.isError, publishedFile) : block.text
    const nestedCalls = nestedCallsFrom(block.nestedCalls)
    if (nestedCalls) tool.item.nestedCalls = nestedCalls
    if (publishedFile) ensurePublishedImage(tool, publishedFile, output, images)
  }
  addOmitted(tool, block.omittedFields)
  renderToolDetail(tool)
}

function finishTool(item: ToolItem, failed: boolean, unconfirmed: boolean) {
  item.status = failed ? 'error' : unconfirmed ? 'unconfirmed' : 'done'
  item.summary = unconfirmed ? (failed ? '工具调用失败 · 结果送达未确认' : '结果送达未确认') : failed ? '工具调用失败' : '工具调用完成'
}

function ensureTool(
  tools: Map<string, ToolProjection>,
  output: Array<ConversationItem | ConversationProcessItem>,
  toolCallId: string,
  toolName: string,
  groupId: string,
  id: string,
) {
  let tool = tools.get(toolCallId)
  if (tool) return tool
  const item: ToolItem = { id, kind: 'tool', groupId, toolCallId, name: toolName || 'tool', summary: '正在运行工具', status: 'running' }
  tool = { item, images: [], omitted: new Set() }
  tools.set(toolCallId, tool)
  output.push(item)
  return tool
}

function ensureContentImage(
  block: Extract<ContentBlock, { type: 'image' }>,
  id: string,
  groupId: string,
  output: Array<ConversationItem | ConversationProcessItem>,
  images: Map<string, ImageItem>,
  historyEntryId?: string,
): ImageItem {
  const contentRef = typeof block.contentRef === 'string' && block.contentRef ? block.contentRef : undefined
  const data = typeof block.data === 'string' && block.data ? block.data : undefined
  const imageKey = contentRef ? `conversation:${contentRef}` : `inline:${id}`
  let item = images.get(imageKey)
  if (!item) {
    item = {
      id: contentRef ? `${id}:${contentRef}` : id,
      kind: 'image',
      groupId,
      imageKey,
      mimeType: block.mimeType,
      fileId: block.fileId,
      source: block.nativeMedia
        ? { type: 'native', media: block.nativeMedia }
        : contentRef
        ? { type: 'conversation', contentRef, mimeType: block.mimeType }
        : data
          ? { type: 'inline', data, mimeType: block.mimeType }
          : undefined,
      historyEntryId,
    }
    images.set(imageKey, item)
    output.push(item)
  } else {
    item.groupId = groupId
    item.historyEntryId ||= historyEntryId
  }
  return item
}

function ensurePublishedImage(
  tool: ToolProjection,
  file: PublishedFileDto,
  output: Array<ConversationItem | ConversationProcessItem>,
  images: Map<string, ImageItem>,
): ImageItem {
  const imageKey = `published:${file.fileRef}`
  let item = images.get(imageKey)
  if (!item) {
    item = {
      id: `${tool.item.id}-image:${file.fileRef}`,
      kind: 'image',
      groupId: tool.item.groupId,
      imageKey,
      mimeType: file.mediaType || '',
      name: file.name,
      sizeBytes: file.sizeBytes,
      source: { type: 'published', file },
      groupTime: tool.item.groupTime,
    }
    images.set(imageKey, item)
    output.push(item)
  } else {
    item.groupId = tool.item.groupId
    item.groupTime ||= tool.item.groupTime
  }
  if (!tool.images.some((image) => image.imageKey === item!.imageKey)) tool.images.push(item)
  return item
}

function safeShowImageOutput(isError: boolean, publishedFile?: PublishedFileDto) {
  if (isError) return '图片没有成功发布。'
  return publishedFile ? '图片结果已生成。' : '这张图片已不可用，请让 Agent 重新发布。'
}

function publishedFileFrom(value: unknown): PublishedFileDto | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const file = value as Partial<PublishedFileDto>
  if (file.presentation !== 'image'
    || typeof file.fileRef !== 'string' || !file.fileRef || file.fileRef.length > 128
    || typeof file.name !== 'string' || !file.name || file.name.length > 1024
    || !Number.isSafeInteger(file.sizeBytes) || Number(file.sizeBytes) < 1 || Number(file.sizeBytes) > 512 * 1024 * 1024
    || (file.mediaType !== undefined && (typeof file.mediaType !== 'string' || !file.mediaType || file.mediaType.length > 256))) return undefined
  return file as PublishedFileDto
}

function addOmitted(tool: ToolProjection, value: unknown) {
  if (!Array.isArray(value)) return
  for (const field of value) if (typeof field === 'string' && field) tool.omitted.add(field)
}

function renderToolDetail(tool: ToolProjection) {
  tool.item.detailArgs = tool.args
  tool.item.detailOutputText = tool.outputText
  tool.item.detailOmittedFields = [...tool.omitted]
}

function projectUserMessage(blocks: ContentBlock[], attachments: AttachmentDto[], id: string, time: string, historyEntryId?: string) {
  const projected: Array<ConversationItem | ConversationProcessItem> = []
  const imageMap = new Map<string, ImageItem>()
  const attachmentsById = new Map(attachments.map((attachment) => [attachment.fileId, attachment]))
  const linkedFileIds = new Set<string>()
  blocks.forEach((block, index) => {
    if (block.type !== 'image') return
    const image = ensureContentImage(block, `${id}-image-${index}`, `user:${id}`, projected, imageMap, historyEntryId)
    const attachment = block.fileId ? attachmentsById.get(block.fileId) : undefined
    if (!attachment) return
    linkedFileIds.add(attachment.fileId)
    image.name = attachment.name
    image.sizeBytes = attachment.sizeBytes
  })
  const images = projected.filter((item): item is ImageItem => item.kind === 'image')
  const visibleAttachments = attachments.filter((attachment) => !linkedFileIds.has(attachment.fileId))
  return {
    text: blockText(blocks, 'text'),
    time,
    ...(visibleAttachments.length ? { attachments: visibleAttachments } : {}),
    ...(images.length ? { images } : {}),
  }
}

function blockText(blocks: ContentBlock[], type: 'text' | 'thinking', streamed?: string) {
  const parts = blocks.filter((block): block is Extract<ContentBlock, { type: 'text' | 'thinking' }> => block.type === type).map(block => block.text)
  const text = parts.join('')
  if (!streamed || !text || streamed.length <= text.length) return text

  // Each completed block can be clipped independently. Deltas give us their
  // concatenation, so require a matching start and every later preview in order.
  let offset = 0
  for (const part of parts) {
    if (!part) continue
    const start = streamed.indexOf(part, offset)
    if (start < 0 || (offset === 0 && start !== 0)) return text
    offset = start + part.length
  }
  return streamed
}

function attachmentArray(value: unknown): AttachmentDto[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is AttachmentDto => {
    if (!item || typeof item !== 'object') return false
    const candidate = item as Partial<AttachmentDto>
    return typeof candidate.fileId === 'string' && typeof candidate.name === 'string'
      && typeof candidate.sizeBytes === 'number' && typeof candidate.sha256 === 'string' && typeof candidate.storedAt === 'string'
  })
}

function appendLiveNotice(
  output: ConversationItem[],
  event: ConversationBootstrap['activeEvents'][number],
  tone: 'info' | 'warning' | 'error',
  text: string,
) {
  output.push({ id: `live-notice-${event.sequence}`, kind: 'notice', tone, text })
}

function notificationTone(value: unknown): 'info' | 'warning' | 'error' {
  return value === 'error' ? 'error' : value === 'warning' ? 'warning' : 'info'
}

function stringValue(value: unknown) {
  return typeof value === 'string' ? value : ''
}

const timeFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
function shortTime(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return timeFormatter.format(date)
}

import type { ConversationItem, ConversationProcessItem, ConversationTurnItem, ConversationTurnStatus } from './types'

export type GroupedProcessItem = ConversationProcessItem & { groupId: string }
export type StandaloneConversationRow = Extract<ConversationItem, { kind: 'user' | 'turn' | 'record' | 'shell' }> | Extract<ConversationProcessItem, { kind: 'notice' }>
export type AssistantGroupRow = { id: string; kind: 'assistant-group'; parts: GroupedProcessItem[]; time: string; sourceEntryIds?: string[]; turnId?: string; previewEntryId?: string }
export type ConversationRow = StandaloneConversationRow | AssistantGroupRow

export function assistantMarkdownSource(parts: readonly ConversationProcessItem[]): string {
  return parts
    .filter((part): part is Extract<ConversationProcessItem, { kind: 'assistant' }> => part.kind === 'assistant' && part.text.length > 0)
    .map((part) => part.text)
    .join('\n\n')
}

export function conversationRows(items: readonly ConversationItem[]): ConversationRow[] {
  const rows: ConversationRow[] = []
  const groups = new Map<string, AssistantGroupRow>()
  const senders = new Map<string, Map<string, number>>()
  for (const item of items) {
    if (item.kind === 'record' && item.sender) {
      const { name, id } = item.sender
      const named = senders.get(name) ?? new Map<string, number>()
      if (!named.has(id)) named.set(id, named.size + 1)
      senders.set(name, named)
    }
    if (isGroupedProcessItem(item)) {
      let group = groups.get(item.groupId)
      if (!group) {
        group = { id: item.groupId, kind: 'assistant-group', parts: [], time: '', ...(item.turnId ? { turnId: item.turnId } : {}) }
        groups.set(item.groupId, group)
        rows.push(group)
      }
      group.sourceEntryIds = [...new Set([...(group.sourceEntryIds ?? []), ...(item.sourceEntryIds ?? [])])]
      if (item.previewEntryId) group.previewEntryId = item.previewEntryId
      group.parts.push(item)
      group.time ||= item.groupTime || (item.kind === 'assistant' ? item.time : '')
    } else {
      rows.push(item as StandaloneConversationRow)
    }
  }
  // Distinguish same-name senders in this conversation, including retired Works.
  if (senders.size) rows.forEach((row, i) => {
    if (row.kind !== 'record' || !row.sender) return
    const named = senders.get(row.sender.name)!
    if (named.size > 1) rows[i] = { ...row, title: `${row.title} · 同名来源 ${named.get(row.sender.id)}` }
  })
  return rows
}

function isGroupedProcessItem(item: ConversationItem): item is GroupedProcessItem {
  return item.kind !== 'user' && item.kind !== 'turn' && item.kind !== 'record' && item.kind !== 'shell' && Boolean(item.groupId)
}

/** One turn as the view lays it out: the user or wake message that opened it, its
 * summary line, and the body the summary line expands. Grouping is a pure
 * function of the flat rows; it owns no state. */
export interface ConversationTurnSection {
  kind: 'turn'
  id: string
  status: ConversationTurnStatus
  startedAt?: string
  endedAt?: string
  error?: string
  openers: ConversationRow[]
  body: ConversationRow[]
  toolCalls: number
  failedToolCalls: number
  /** The last Agent message of the turn. Its row stays when the body is collapsed,
   * so its text is visible and an incomplete preview still gets read in full. */
  finalRowId?: string
}
export type ConversationSection = ConversationTurnSection | { kind: 'row'; id: string; row: ConversationRow }

export function conversationSections(rows: readonly ConversationRow[]): ConversationSection[] {
  const sections: ConversationSection[] = []
  const owners = new Map<string, ConversationTurnSection>()
  for (const row of rows) {
    if (row.kind === 'turn') {
      const previous = row.continuation ? lastTurnSection(sections) : undefined
      if (previous) {
        // The live segment continues the history turn: the run is still this
        // one, so anything projected between them is part of its process.
        carryTrailingRows(sections, previous, sections.indexOf(previous) + 1)
        applyTurnFacts(previous, row)
        owners.set(row.turnId, previous)
        continue
      }
      const section: ConversationTurnSection = { kind: 'turn', id: row.turnId, status: row.status, openers: [], body: [], toolCalls: 0, failedToolCalls: 0 }
      applyTurnFacts(section, row)
      const openerIndex = row.openerId ? sections.findIndex(candidate => candidate.kind === 'row' && candidate.id === row.openerId) : -1
      const opener = sections[openerIndex]
      if (opener?.kind === 'row') {
        section.openers.push(opener.row)
        sections.splice(openerIndex, 1, section)
        carryTrailingRows(sections, section, openerIndex + 1)
      } else sections.push(section)
      owners.set(row.turnId, section)
      continue
    }
    const section = row.turnId ? owners.get(row.turnId) : undefined
    if (!section) {
      sections.push({ kind: 'row', id: row.id, row })
      continue
    }
    if (section.body.length === 0 && (row.kind === 'user' || (section.openers.length === 0 && (row.kind === 'record' || row.kind === 'notice')))) section.openers.push(row)
    else section.body.push(row)
  }
  for (const section of sections) {
    if (section.kind !== 'turn') continue
    for (const row of section.body) {
      if (row.kind !== 'assistant-group') continue
      section.finalRowId = row.id
      for (const part of row.parts) {
        if (part.kind === 'tool') {
          section.toolCalls += 1
          if (part.status === 'error') section.failedToolCalls += 1
        }
      }
    }
  }
  return sections
}

/** An observed continuation owns the intervening process, but shell commands run beside it. */
function carryTrailingRows(sections: ConversationSection[], turn: ConversationTurnSection, after: number) {
  for (const section of sections.splice(after)) {
    if (section.kind === 'row' && section.row.kind !== 'shell') turn.body.push(section.row)
    else sections.push(section)
  }
}

function lastTurnSection(sections: ConversationSection[]): ConversationTurnSection | undefined {
  for (let index = sections.length - 1; index >= 0; index--) {
    const section = sections[index]!
    if (section.kind === 'turn') return section
  }
  return undefined
}

function applyTurnFacts(section: ConversationTurnSection, turn: ConversationTurnItem) {
  // A generic run settlement does not confirm that the parent received the result.
  if (!turn.continuation || section.status !== 'unconfirmed') section.status = turn.status
  if (turn.startedAt && !section.startedAt) section.startedAt = turn.startedAt
  if (turn.status === 'running') delete section.endedAt
  else if (turn.endedAt) section.endedAt = turn.endedAt
  if (turn.error) section.error = turn.error
  else if (turn.status !== 'failed') delete section.error
}

/** What a collapsed turn still shows: the reader's own messages, images the Agent
 * produced, warnings and errors, and the final reply. Everything else is process.
 * In the final message every text block and notice stays; only its thinking and
 * tool calls fold. */
export function partVisibleWhenCollapsed(part: ConversationProcessItem, finalRow: boolean): boolean {
  if (finalRow) return part.kind !== 'thinking' && part.kind !== 'tool'
  return part.kind === 'image' || (part.kind === 'notice' && part.tone !== 'info')
}

export function rowVisibleWhenCollapsed(row: ConversationRow, finalRowId: string | undefined): boolean {
  if (row.kind === 'user' || row.id === finalRowId || (row.kind === 'record' && row.keep)) return true
  if (row.kind === 'assistant-group' || row.kind === 'record') return row.parts.some((part) => partVisibleWhenCollapsed(part, false))
  if (row.kind === 'notice') return row.tone !== 'info'
  return false
}

/** The reader's own open/closed choice for a turn outlives the run's settlement
 * and the live→history id change, which lands the same turn at the same position. */
export function reconcileTurnOverrides(
  overrides: Map<string, boolean>,
  before: readonly string[],
  after: readonly string[],
  settled: Iterable<string>,
  awayFromBottom: boolean,
) {
  const landed = (id: string) => turnLanded(id, before, after)
  for (const [id, open] of [...overrides]) {
    if (after.includes(id) || !before.includes(id)) continue
    overrides.delete(id)
    const successor = landed(id)
    if (successor) overrides.set(successor, open)
  }
  // Settling folds the process by default, but not out from under someone reading it.
  for (const id of settled) {
    const target = landed(id)
    if (!target || overrides.has(target)) continue
    if (awayFromBottom) overrides.set(target, true)
  }
}

/** Where a turn known before now lives: itself, or the new id at its position. */
export function turnLanded(id: string, before: readonly string[], after: readonly string[]): string | undefined {
  if (after.includes(id)) return id
  const position = before.indexOf(id)
  const successor = position >= 0 ? after[position] : undefined
  return successor && !before.includes(successor) ? successor : undefined
}

/** The turn whose collapsed body hides the row or part a saved reading position
 * points at; opening it lets the viewport find that element again. */
export function turnHidingAnchor(sections: readonly ConversationSection[], anchorId: string | undefined): ConversationTurnSection | undefined {
  if (!anchorId) return undefined
  for (const section of sections) {
    if (section.kind !== 'turn') continue
    for (const row of section.body) {
      if (row.id === anchorId) return rowVisibleWhenCollapsed(row, section.finalRowId) ? undefined : section
      if (row.kind !== 'assistant-group' && row.kind !== 'record') continue
      const part = row.parts.find((candidate) => candidate.id === anchorId)
      if (!part) continue
      const visible = rowVisibleWhenCollapsed(row, section.finalRowId) && ((row.kind === 'record' && row.keep === true) || partVisibleWhenCollapsed(part, row.id === section.finalRowId))
      return visible ? undefined : section
    }
  }
  return undefined
}

/** Only a running turn is measured against the clock; a settled turn without an
 * end time has no duration. */
export function turnDurationMs(section: Pick<ConversationTurnSection, 'status' | 'startedAt' | 'endedAt'>, now: number): number | undefined {
  if (!section.startedAt) return undefined
  const running = section.status === 'running'
  if (!running && !section.endedAt) return undefined
  const started = Date.parse(section.startedAt)
  const ended = running ? now : Date.parse(section.endedAt!)
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return undefined
  return Math.max(0, ended - started)
}

/** Settled turns read like a measurement (`4m 13s`); a running one ticks like a clock (`0:42`). */
export function formatTurnDuration(milliseconds: number, running: boolean): string {
  const total = Math.floor(milliseconds / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (running) {
    const clock = `${minutes}:${String(seconds).padStart(2, '0')}`
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` : clock
  }
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

export function turnStatusLabel(status: ConversationTurnStatus): string {
  switch (status) {
    case 'running': return '运行中'
    case 'failed': return '失败'
    case 'aborted': return '已中止'
    case 'interrupted': return '未完成'
    case 'unconfirmed': return '结果送达未确认'
    default: return ''
  }
}

export function turnToolCallsLabel(section: Pick<ConversationTurnSection, 'status' | 'toolCalls' | 'failedToolCalls'>): string {
  if (!section.toolCalls) return section.status === 'running' ? '' : '没有工具调用'
  const failed = section.failedToolCalls ? `（${section.failedToolCalls} 次失败）` : ''
  return section.status === 'running' ? `已调用 ${section.toolCalls} 个工具${failed}` : `${section.toolCalls} 次工具调用${failed}`
}

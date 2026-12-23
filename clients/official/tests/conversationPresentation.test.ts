import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectRecordGroups, createLiveConversationProjector, shellRunQuote, standardToolCallPreview, toolDetailText } from '../src/lib/conversation.ts'
import { assistantMarkdownSource, conversationRows, conversationSections, formatTurnDuration, partVisibleWhenCollapsed, reconcileTurnOverrides, rowVisibleWhenCollapsed, turnDurationMs, turnHidingAnchor, turnToolCallsLabel, type ConversationRow, type ConversationSection } from '../src/lib/conversationPresentation.ts'
import type { HistoryRecord, ConversationBootstrap, ConversationProcessItem, ProjectedEvent } from '../src/lib/types.ts'

const parts: ConversationProcessItem[] = [
  { id: 'thinking', kind: 'thinking', groupId: 'group', title: '思考', text: '不要复制这段' },
  { id: 'text-1', kind: 'assistant', groupId: 'group', text: '第一段 **Markdown**', time: '' },
  { id: 'tool', kind: 'tool', groupId: 'group', name: 'bash', summary: '完成', status: 'done', detail: '工具内容' },
  { id: 'text-2', kind: 'assistant', groupId: 'group', text: '```ts\nconst answer = 42\n```', time: '' },
]
assert.equal(
  assistantMarkdownSource(parts),
  '第一段 **Markdown**\n\n```ts\nconst answer = 42\n```',
  '消息原文只拼接 Agent 可见正文并保留 Markdown',
)

assert.deepEqual(standardToolCallPreview('bash', { command: 'rg -n "uploadAttachment" src/', timeout: 30 }), {
  title: 'timeout 30s',
  body: 'rg -n "uploadAttachment" src/',
  variant: 'command',
  truncated: false,
})
assert.deepEqual(standardToolCallPreview('read', { path: 'src/App.vue', offset: 620, limit: 80 }), {
  title: 'src/App.vue',
  body: 'offset 620 · limit 80',
  variant: 'path',
  truncated: false,
})

const writePreview = standardToolCallPreview('write', {
  path: 'src/example.ts',
  content: ['export function example() {', '  const first = 1', '  const second = 2', '  return first + second', '}', 'ignored'].join('\n'),
})
assert.equal(writePreview?.title, 'src/example.ts')
assert.equal(writePreview?.body, '…  const second = 2\n  return first + second\n}\nignored')
assert.equal(writePreview?.truncated, true)
assert.equal(writePreview?.body?.includes('写入'), false, 'write 收起态必须显示原文而不是规模描述')

const editPreview = standardToolCallPreview('edit', {
  path: 'src/App.vue',
  edits: [
    { oldText: 'const oldValue = input', newText: 'const newValue = normalize(input)' },
    { oldText: 'return oldValue', newText: 'return newValue' },
  ],
})
assert.equal(editPreview?.title, 'src/App.vue · 2 处')
assert.equal(editPreview?.body, '− const oldValue = input\n＋ const newValue = normalize(input)')
assert.equal(editPreview?.truncated, true)
assert.equal(standardToolCallPreview('show_image', { path: '/private/image.png' }), undefined)

const projector = createLiveConversationProjector({ instance: { id: 'work', execution: 'running' } } as ConversationBootstrap)
projector.apply(toolEvent(1, 'tool.started', { toolCallId: 'write-1', toolName: 'write', args: { path: 'tmp/result.md', content: '' } }))
const liveTool = projector.snapshot().find((part) => part.kind === 'tool') as Extract<ConversationProcessItem, { kind: 'tool' }>
for (let index = 1; index <= 500; index++) projector.apply(toolEvent(index + 1, 'tool.args_updated', { toolCallId: 'write-1', args: { path: 'tmp/result.md', content: '文'.repeat(index * 10) } }))
for (let index = 1; index <= 200; index++) projector.apply(toolEvent(index + 501, 'tool.output_updated', { toolCallId: 'write-1', text: `output-${index}` }))
assert.equal(projector.snapshot()[0]?.kind, 'turn', 'a projector created while running opens the turn the read found in progress')
assert.equal(projector.snapshot()[1], liveTool, 'tool updates preserve the original part')
assert.equal(liveTool.preview?.body, `…${'文'.repeat(280)}`)
assert.equal(liveTool.detail, undefined, 'full detail is assembled only on explicit expansion')
assert.match(toolDetailText(liveTool), /"content": "文+/)
projector.apply(toolEvent(702, 'tool.completed', { toolCallId: 'write-1', text: '写入完成' }))
assert.equal(projector.snapshot()[1], liveTool, 'completion updates the same indexed tool')
assert.equal(liveTool.status, 'done')
assert.match(toolDetailText(liveTool), /结果\n写入完成/)
assert.match(toolDetailText(liveTool), /参数\n\{/)

function toolEvent(sequence: number, eventType: string, data: Record<string, unknown>): ProjectedEvent {
  return { sequence, runtimeGeneration: 1, occurredAt: '2026-08-25T00:00:00Z', eventType, data }
}

test('长回复结束时，较短的预览不截断已收到的正文和原文', () => {
  // A news digest lost everything after the first 8,000 characters at completion.
  const prefix = '正文'.repeat(4000)
  const tail = '\n\n**第一段结尾**'
  const last = '\n\n第二段'
  function original(stream: string, previews: string[]) {
    const live = createLiveConversationProjector({ instance: { execution: 'running' } } as ConversationBootstrap)
    const messageId = 'digest'
    live.apply(toolEvent(1, 'message.delta', { messageId, block: 'text', delta: prefix }))
    live.apply(toolEvent(2, 'message.delta', { messageId, block: 'text', delta: stream }))
    live.apply(toolEvent(3, 'message.completed', { messageId, role: 'assistant', content: previews.map(text => ({ type: 'text', text })) }))
    live.apply(toolEvent(4, 'run.settled', { status: 'completed' }))
    const row = conversationRows(live.snapshot()).find(row => row.kind === 'assistant-group')
    return row && assistantMarkdownSource(row.parts)
  }
  assert.ok(original(tail, [prefix]) === prefix + tail)
  // Each block has its own preview: the missing part can be in the middle.
  assert.ok(original(tail + last, [prefix, last]) === prefix + tail + last)
  assert.ok(original(tail + last, [prefix, '更正']) === prefix + '更正')
})

// Master-side review: hydration upgraded the source and retired an open image
// by changing its display key, despite identical occurrence/ref identity.
const imageRecord = { entryId: 'entry', recordId: 'entry', kind: 'message', source: 'user', visibility: 'conversation', content: [{ type: 'image', mimeType: 'image/png', contentRef: 'opaque-ref' }] } as HistoryRecord
const imageParts = (record: HistoryRecord) => projectRecordGroups([record]).flatMap(item => item.kind === 'user' ? item.images ?? [] : [])
const beforeImage = imageParts(imageRecord)[0]!
const afterImage = imageParts({ ...imageRecord, content: [{ ...imageRecord.content[0]!, nativeMedia: { handle: 'verified', mimeType: 'image/png', sizeBytes: 10, sha256: 'digest' } }] } as HistoryRecord)[0]!
assert.equal(afterImage.imageKey, beforeImage.imageKey)
assert.equal(afterImage.id, beforeImage.id)
assert.equal(afterImage.source?.type, 'native', 'resource source can improve without retiring the displayed image')

// An ordinary Pi exchange still shows one turn per question and final answer.
const record = (recordId: string, source: string, content: HistoryRecord['content'], extra: Partial<HistoryRecord> = {}): HistoryRecord =>
  ({ recordId, entryId: recordId, kind: 'message', source, visibility: 'conversation', content, ...extra }) as HistoryRecord
const rowText = (row: ConversationRow, finalRowId?: string, collapsed = false): string => {
  if (row.kind === 'user' || row.kind === 'notice') return row.text
  if (row.kind === 'shell') return row.command
  if (row.kind === 'record' || row.kind === 'assistant-group') return row.parts
    .filter(part => !collapsed || (row.kind === 'record' && row.keep) || partVisibleWhenCollapsed(part, row.id === finalRowId))
    .flatMap(part => 'text' in part ? [part.text] : []).join('\n')
  return ''
}
const collapsedText = (section: ConversationSection): string[] => section.kind === 'row' ? [rowText(section.row)] : [
  ...section.openers.map(row => rowText(row)),
  ...section.body.filter(row => rowVisibleWhenCollapsed(row, section.finalRowId)).map(row => rowText(row, section.finalRowId, true)),
]
const historySectionsOf = (records: HistoryRecord[]) => conversationSections(conversationRows(projectRecordGroups(records)))
const timed = (second: number) => new Date(Date.UTC(2026, 10, 13, 0, 0, second)).toISOString()
const said = (id: string, source: string, text: string, second: number, extra: Partial<HistoryRecord> = {}) =>
  record(id, source, [{ type: 'text', text }], { timestamp: timed(second), ...extra })
const wake = (id: string, text: string, second: number, customType = 'dock-work-message') =>
  said(id, 'extension', text, second, { kind: 'custom_message', customType })

// Card #670: in the real Desktop client, the assistant's README result vanished under the
// drink-water reply seven minutes later. Hidden status notes sit between those separate replies.
const assistantReplies = [
  said('owner', 'user', '派个 Work 数一下 README.md 有几行', 0),
  record('spawn', 'assistant', [{ type: 'tool_call', toolCallId: 'spawn', toolName: 'dock_spawn', args: {} }], { timestamp: timed(1), stopReason: 'toolUse' }),
  record('spawned', 'tool', [{ type: 'tool_result', toolCallId: 'spawn', toolName: 'dock_spawn', text: '派出去了', isError: false }], { timestamp: timed(2), toolCallId: 'spawn' }),
  said('sent', 'assistant', '我派它去数了', 3, { stopReason: 'stop' }),
  { ...wake('hidden-1', '内部状态', 4, 'assistant-status'), visibility: 'hidden' },
  wake('child', '[来自子 Work「数行数」]\nREADME.md 有 4 行', 20),
  said('count', 'assistant', 'README.md 有 4 行', 22, { stopReason: 'stop' }),
  { ...wake('hidden-2', '内部状态', 23, 'assistant-status'), visibility: 'hidden' },
  wake('reminder', '提醒：喝口水', 405, 'assistant-reminder'),
  said('drink', 'assistant', '主人，喝口水', 407, { stopReason: 'stop' }),
]

test('card #670：每次回复各自留着最后一句，叫醒它的子 Work 消息、提醒和 watch 通知留在下一轮开头', () => {
  const sections = historySectionsOf([
    ...assistantReplies,
    wake('watch', '盯着的 Work 完成了', 500, 'dock-watch-notification'),
    said('watched', 'assistant', '它完成了，我来验收', 502, { stopReason: 'stop' }),
  ])
  assert.deepEqual(sections.map(collapsedText), [
    ['派个 Work 数一下 README.md 有几行', '我派它去数了'],
    ['README.md 有 4 行', 'README.md 有 4 行'],
    ['提醒：喝口水', '主人，喝口水'],
    ['盯着的 Work 完成了', '它完成了，我来验收'],
  ])
})

test('card #670：每轮单独显示用时和工具次数，等待子 Work 或提醒的时间留在轮外', () => {
  assert.deepEqual(historySectionsOf(assistantReplies).map(section => section.kind === 'turn'
    ? [section.status, turnDurationMs(section, 0), turnToolCallsLabel(section)] : '独立记录'), [
    ['completed', 3000, '1 次工具调用'], ['completed', 2000, '没有工具调用'], ['completed', 2000, '没有工具调用'],
  ])
})

test('card #670：回复中的 steer、子 Work 消息和出错后的自动重试都留在正在进行的同一轮', () => {
  const sections = historySectionsOf([
    said('question', 'user', '检查一下', 0),
    record('checking', 'assistant', [{ type: 'tool_call', toolCallId: 'read', toolName: 'read', args: {} }], { timestamp: timed(1), stopReason: 'toolUse' }),
    wake('progress', '[来自子 Work「复审」]\n还在检查', 2),
    said('steer', 'user', '也看看测试', 3),
    record('checked', 'tool', [{ type: 'tool_result', toolCallId: 'read', toolName: 'read', text: '已读取', isError: false }], { timestamp: timed(4), toolCallId: 'read' }),
    said('retry', 'assistant', '', 5, { stopReason: 'error', error: 'overloaded' }),
    said('answer', 'assistant', '检查好了', 8, { stopReason: 'stop' }),
  ])
  assert.deepEqual(sections.map(section => [collapsedText(section), section.kind === 'turn' && section.status, section.kind === 'turn' && turnDurationMs(section, 0)]), [
    [['检查一下', '还在检查', '也看看测试', 'overloaded', '检查好了'], 'completed', 8000],
  ])
})

test('card #670：两轮之间的摘要、shell 和仅展示的扩展消息各自显示', () => {
  const sections = historySectionsOf([
    ...assistantReplies.slice(0, 4),
    said('summary', 'runtime', '之前的摘要', 10, { kind: 'compaction_summary' }),
    said('shell', 'runtime', '! pwd\n/work', 11, { kind: 'bash_execution', command: 'pwd' }),
    wake('display', '只给你看看', 12, 'extension-note'),
    said('next-user', 'user', '谢谢', 30),
    said('next-answer', 'assistant', '不客气', 31, { stopReason: 'stop' }),
    wake('tail', '下一条仅展示的通知', 32, 'extension-note'),
  ])
  assert.deepEqual(sections.map(section => [section.kind, collapsedText(section)]), [
    ['turn', ['派个 Work 数一下 README.md 有几行', '我派它去数了']],
    ['row', ['之前的摘要']], ['row', ['pwd']], ['row', ['只给你看看']],
    ['turn', ['谢谢', '不客气']], ['row', ['下一条仅展示的通知']],
  ])
})

const historyItems = projectRecordGroups([
  record('u1', 'user', [{ type: 'text', text: '查一下' }], { timestamp: '2026-01-01T00:00:00Z' }),
  record('a1', 'assistant', [{ type: 'text', text: '好' }, { type: 'tool_call', toolCallId: 'c1', toolName: 'read', args: { path: 'a' } }], { timestamp: '2026-01-01T00:00:05Z', stopReason: 'toolUse' }),
  record('t1', 'tool', [{ type: 'tool_result', toolCallId: 'c1', toolName: 'read', text: 'ok', isError: false }], { timestamp: '2026-01-01T00:00:09Z', toolCallId: 'c1' }),
  record('a2', 'assistant', [{ type: 'text', text: '查完了。' }], { timestamp: '2026-01-01T00:04:13Z', stopReason: 'stop' }),
  { recordId: 's1', entryId: 's1', kind: 'compaction_summary', source: 'runtime', visibility: 'conversation', timestamp: '2026-01-01T00:05:00Z', content: [{ type: 'text', text: '摘要' }] } as HistoryRecord,
  record('u2', 'user', [{ type: 'text', text: '再来' }], { timestamp: '2026-01-01T00:06:00Z' }),
  record('a3', 'assistant', [{ type: 'text', text: '开始' }, { type: 'tool_call', toolCallId: 'c2', toolName: 'bash', args: { command: 'ls' } }], { timestamp: '2026-01-01T00:06:03Z', stopReason: 'toolUse' }),
  record('t2', 'tool', [{ type: 'tool_result', toolCallId: 'c2', toolName: 'bash', text: 'aborted', isError: true }], { timestamp: '2026-01-01T00:06:20Z', toolCallId: 'c2' }),
])
const historyTurns = historyItems.filter((item) => item.kind === 'turn')
assert.equal(historyTurns.length, 2, '每条用户消息开启一轮')
assert.ok(historyTurns[0]?.kind === 'turn' && historyTurns[1]?.kind === 'turn')
assert.deepEqual([historyTurns[0].status, historyTurns[0].startedAt, historyTurns[0].endedAt], ['completed', '2026-01-01T00:00:00Z', '2026-01-01T00:04:13Z'], '历史轮用时 = 最后一条记录时间戳 − 用户消息时间戳')
assert.equal(historyItems.find((item) => item.id === 's1')?.turnId, undefined, '两轮之间的上下文摘要是独立行')
assert.equal(historyItems.find((item) => item.kind === 'tool' && item.toolCallId === 'c1')?.turnId, 'turn:u1')
assert.deepEqual([historyTurns[1].status, historyTurns[1].endedAt], ['interrupted', '2026-01-01T00:06:20Z'], '最后一轮停在工具调用上就是未完成')
const historySections = conversationSections(conversationRows(historyItems))
assert.deepEqual(historySections.map((section) => section.kind === 'turn' ? `turn:${section.id}` : `row:${section.id}`), ['turn:turn:u1', 'row:record:s1', 'turn:turn:u2'])
const firstSection = historySections[0]
assert.ok(firstSection?.kind === 'turn')
assert.equal(firstSection.toolCalls, 1)
assert.equal(firstSection.finalRowId, 'record:a2', '最终回复是这一轮最后一条 Agent 消息')

// Card #347: Pi records system prompt changes, extra costs and model-context edits outside the chat;
// each one says what it changed, and a system prompt change opens to its recorded text.
const runtimeItems = projectRecordGroups([
  record('s5', 'system', [{ type: 'text', text: 'Fixture prompt.' }, { type: 'text', text: '{\n  "name": "read"\n}' }], {
    visibility: 'metadata', timestamp: '2026-01-01T02:00:00Z',
    systemPrompt: { sections: ['preamble'], removedSections: [], toolsAdded: ['read', 'bash'], toolsRemoved: ['bash'], blocks: [{ kind: 'section', name: 'preamble' }, { kind: 'tool', name: 'read' }] },
  }),
  record('u5', 'user', [{ type: 'text', text: '试试' }], { timestamp: '2026-01-01T02:00:00Z' }),
  record('a5', 'assistant', [], { timestamp: '2026-01-01T02:00:02Z', stopReason: 'error', error: 'overloaded' }),
  record('e5', 'runtime', [], { kind: 'custom', visibility: 'metadata', contextEdit: 'omit', targetEntryId: 'a5' }),
  record('e6', 'runtime', [{ type: 'text', text: '缩短后的提问' }], { kind: 'custom', visibility: 'metadata', contextEdit: 'replace', targetEntryId: 'u5' }),
  record('a6', 'assistant', [{ type: 'text', text: '好了' }], { timestamp: '2026-01-01T02:00:09Z', stopReason: 'stop' }),
  record('w5', 'runtime', [], {
    kind: 'custom', visibility: 'metadata', provider: 'anthropic', modelId: 'claude',
    usage: { kind: 'cache_warm', tokens: { input: 0, output: 1, cacheRead: 9000, cacheWrite: 0, total: 9001 }, cost: 0.0042 },
  }),
  // Removal only: seven tools and one section go, nothing is added, so the record has no text of its own.
  record('s6', 'system', [], { visibility: 'metadata', timestamp: '2026-01-01T02:10:00Z', systemPrompt: { sections: [], removedSections: ['skills'], toolsAdded: [], toolsRemoved: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'], blocks: [] } }),
  record('u6', 'user', [{ type: 'text', text: '再来' }], { timestamp: '2026-01-01T02:10:00Z' }),
])
const runtimeItem = (id: string) => runtimeItems.find((item) => item.id === `record:${id}`)
const systemPanel = runtimeItem('s5')
assert.ok(systemPanel?.kind === 'record' && systemPanel.folded)
assert.equal(systemPanel.title, '系统提示：更新段落 preamble；新增工具 read；更新工具 bash')
assert.deepEqual([systemPanel.readOnOpen, systemPanel.entryId], [true, 's5'], '整份提示和工具定义展开时才读')
assert.deepEqual(systemPanel.parts.map((part) => part.kind === 'plain' ? [part.label, part.text] : [part.kind]), [
  ['这条记录改了什么', '更新段落（1）：preamble\n新增工具（1）：read\n更新工具（1）：bash'],
  ['段落 preamble', 'Fixture prompt.'],
  ['工具 read', '{\n  "name": "read"\n}'],
], '展开后先列全部改动，再按原文显示每段并标明它是什么')
assert.deepEqual([runtimeItem('e5')?.kind === 'notice' && runtimeItem('e5')?.text, runtimeItem('e5')?.turnId], ['模型上下文：移除了一条失败的回复，对话里仍保留原文。', 'turn:u5'])
assert.equal(runtimeItem('w5')?.kind === 'notice' && runtimeItem('w5')?.text, '缓存保温费用 $0.0042 · anthropic/claude')
const replacement = runtimeItem('e6')
assert.ok(replacement?.kind === 'record' && replacement.folded)
assert.deepEqual([replacement.title, replacement.readOnOpen, replacement.parts.map((part) => part.kind === 'plain' ? part.text : part.kind)], ['模型上下文：替换了你的一条消息，对话里仍保留原文。展开查看替换后的内容', true, ['缩短后的提问']], '展开后按原文显示替换后的内容')
const removalOnly = runtimeItem('s6')
assert.ok(removalOnly?.kind === 'record')
assert.equal(removalOnly.title, '系统提示：移除段落 skills；移除工具 read、bash、edit、write、grep、find 等 7 项', '摘要可以省略')
assert.deepEqual(removalOnly.parts.map((part) => part.kind === 'plain' ? part.text : part.kind), ['移除段落（1）：skills\n移除工具（7）：read、bash、edit、write、grep、find、ls'], '详情不能丢：纯移除记录展开后列全七个工具')
const runtimeTurn = runtimeItems.find((item) => item.kind === 'turn' && item.turnId === 'turn:u5')
assert.equal(runtimeTurn?.kind === 'turn' && runtimeTurn.endedAt, '2026-01-01T02:00:09Z', '下一次提问前的系统提示记录不算进上一轮')
assert.deepEqual(conversationSections(conversationRows(runtimeItems)).map((section) => section.kind === 'turn' ? `turn:${section.id}` : `row:${section.id}`),
  ['row:record:s5', 'turn:turn:u5', 'row:record:w5', 'row:record:s6', 'turn:turn:u6'])

const failedHistoryItems = projectRecordGroups([
  record('u9', 'user', [{ type: 'text', text: '试试' }], { timestamp: '2026-01-01T01:00:00Z' }),
  record('a9', 'assistant', [], { timestamp: '2026-01-01T01:00:02Z', stopReason: 'error', error: 'model failed' }),
])
const failedHistory = failedHistoryItems.find((item) => item.kind === 'turn')
assert.ok(failedHistory?.kind === 'turn' && failedHistory.status === 'failed' && failedHistory.error === 'model failed', '失败的历史轮把错误带到摘要行')
assert.equal(failedHistoryItems.some((item) => item.kind === 'notice'), false, '摘要行已经显示的错误不再重复成一条提示')

// A read that finds the run in progress: the live segment continues the last history turn.
const liveRunning = createLiveConversationProjector({ instance: { id: 'work', execution: 'running' } } as ConversationBootstrap)
liveRunning.apply(toolEvent(30, 'message.delta', { messageId: 'reply', block: 'text', delta: '继续' }))
const midRunHistory = [...historyItems,
  { id: 'record:s2', kind: 'record' as const, title: '上下文摘要', panelClass: 'alu-record-summary', folded: true, parts: [] },
  { id: 'record:x1', kind: 'record' as const, title: '扩展消息', panelClass: 'alu-record-extension', folded: false, parts: [] },
]
const merged = conversationSections(conversationRows([...midRunHistory, ...liveRunning.snapshot()]))
assert.equal(merged.length, 3, '续上的实时段不会多出一轮')
const continued = merged[2]
assert.ok(continued?.kind === 'turn' && continued.status === 'running' && continued.startedAt === '2026-01-01T00:06:00Z' && continued.endedAt === undefined, '合并后用历史的开始时间和实时的运行状态')
assert.deepEqual(continued.body.map((row) => row.id), ['record:a3', 'record:s2', 'record:x1', 'live-message:reply'], '两段之间的摘要和扩展消息并入这轮时保持原来的顺序')
assert.equal(continued.finalRowId, 'live-message:reply')
liveRunning.apply(toolEvent(31, 'run.settled', { result: 'aborted' }))
const settled = conversationSections(conversationRows([...historyItems, ...liveRunning.snapshot()]))[2]
assert.ok(settled?.kind === 'turn' && settled.status === 'aborted' && settled.endedAt === '2026-08-25T00:00:00Z')

assert.equal(formatTurnDuration(253_000, false), '4m 13s')
assert.equal(formatTurnDuration(42_000, true), '0:42')
assert.equal(formatTurnDuration(3_725_000, true), '1:02:05')
assert.equal(formatTurnDuration(3_725_000, false), '1h 02m')
assert.equal(formatTurnDuration(9_000, false), '9s')
assert.equal(turnDurationMs({ status: 'running', startedAt: '2026-01-01T00:00:00Z' }, Date.parse('2026-01-01T00:00:42Z')), 42_000, '运行中的轮按当前时间计时')
assert.equal(turnDurationMs({ status: 'completed', endedAt: '2026-01-01T00:00:42Z' }, 0), undefined, '没有开始时间就不显示用时')
assert.equal(turnDurationMs({ status: 'interrupted', startedAt: '2026-01-01T00:00:00Z' }, Date.parse('2026-01-08T00:00:00Z')), undefined, '没有结束时间的历史轮不拿当前时间充数')

// The reader's own choice for a turn survives settlement and the live→history id change.
const overrides = new Map<string, boolean>([['live-turn-9', false]])
reconcileTurnOverrides(overrides, ['turn:u1', 'live-turn-9'], ['turn:u1', 'live-turn-9'], ['live-turn-9'], true)
assert.equal(overrides.get('live-turn-9'), false, '读者运行中手动收起的轮，结束时不会被强制展开')
overrides.set('live-turn-9', true)
reconcileTurnOverrides(overrides, ['turn:u1', 'live-turn-9'], ['turn:u1', 'live-turn-9'], ['live-turn-9'], false)
assert.equal(overrides.get('live-turn-9'), true, '读者手动展开的轮，在底部结束时不会被收起')
reconcileTurnOverrides(overrides, ['turn:u1', 'live-turn-9'], ['turn:u1', 'turn:u9'], [], false)
assert.deepEqual([...overrides], [['turn:u9', true]], '实时轮变成历史轮后，选择跟到同一位置的新 id')
const untouched = new Map<string, boolean>()
reconcileTurnOverrides(untouched, ['live-turn-10'], ['live-turn-10'], ['live-turn-10'], false)
assert.equal(untouched.size, 0, '没有选择过的轮在底部结束时按默认收起')
reconcileTurnOverrides(untouched, ['live-turn-10'], ['live-turn-10'], ['live-turn-10'], true)
assert.equal(untouched.get('live-turn-10'), true, '读者已离开底部时，结束的轮保持展开')
const handedOff = new Map<string, boolean>()
reconcileTurnOverrides(handedOff, ['turn:u1', 'live-turn-11'], ['turn:u1', 'turn:u11'], ['live-turn-11'], true)
assert.equal(handedOff.get('turn:u11'), true, '结束和实时转历史同时发生时，保持展开落到同一位置的新 id 上')

// A saved reading position inside a collapsed turn's process names the turn to open.
assert.equal(turnHidingAnchor(historySections, 'a1-1')?.id, 'turn:u1', '阅读位置落在折起的工具调用上时，需要展开那一轮')
assert.equal(turnHidingAnchor(historySections, 'a2-0'), undefined, '最终回复本来就可见，不用展开')
assert.equal(turnHidingAnchor(historySections, 'record:a1')?.id, 'turn:u1', '阅读位置落在被折起的中间回复行上时同样展开')
assert.equal(turnHidingAnchor(historySections, 'u1'), undefined, '用户消息不在折叠范围内')
assert.equal(turnHidingAnchor(historySections, undefined), undefined)
assert.equal(turnToolCallsLabel({ status: 'running', toolCalls: 2, failedToolCalls: 0 }), '已调用 2 个工具')
assert.equal(turnToolCallsLabel({ status: 'completed', toolCalls: 3, failedToolCalls: 1 }), '3 次工具调用（1 次失败）')

// Card #336: a user shell command (`!` / `!!`) is its own row beside the Agent's
// turn, streams output, and the same row later comes from its bash_execution record.
{
  const shell = createLiveConversationProjector({ instance: { id: 'work', execution: 'idle' } } as ConversationBootstrap)
  shell.apply(toolEvent(1, 'run.started', { operationId: 'reply' }))
  shell.apply(toolEvent(2, 'bash.started', { operationId: 'sh-1', command: 'git status', excludeFromContext: true }))
  shell.apply(toolEvent(3, 'bash.output', { operationId: 'sh-1', delta: 'On branch ' }))
  shell.apply(toolEvent(4, 'bash.output', { operationId: 'sh-1', delta: 'master\n' }))
  const running = shell.snapshot().find((item) => item.kind === 'shell')
  assert.ok(running?.kind === 'shell')
  assert.equal(running.status, 'running')
  assert.equal(running.output, 'On branch master\n')
  assert.equal(running.turnId, undefined, '命令行不归进正在运行的 Agent 轮')
  shell.apply(toolEvent(5, 'run.settled', { operationId: 'reply', result: 'succeeded' }))
  assert.equal(running.status, 'running', '回复结束不会把还在跑的命令标成结束')
  shell.apply(toolEvent(6, 'bash.completed', { operationId: 'sh-1', exitCode: 0, cancelled: false, truncated: true, fullOutputPath: '/tmp/pi-bash-1.log' }))
  assert.equal(running.status, 'done')
  assert.equal(running.fullOutputPath, '/tmp/pi-bash-1.log')
  const sections = conversationSections(conversationRows(shell.snapshot()))
  assert.deepEqual(sections.map((section) => section.kind), ['turn', 'row'], '命令行是独立行，不在轮里')
  assert.equal(shellRunQuote(running), 'Ran `git status`\n```\nOn branch master\n\n```\n[Output truncated. Full output: /tmp/pi-bash-1.log]', '引用文字与 Pi 给模型的正文同形，截断时带路径')
  shell.apply(toolEvent(7, 'bash.started', { operationId: 'sh-2', command: 'sleep 30', excludeFromContext: false }))
  shell.apply(toolEvent(8, 'bash.completed', { operationId: 'sh-2', cancelled: true, truncated: false }))
  const stopped = shell.snapshot().find((item) => item.kind === 'shell' && item.operationId === 'sh-2')
  assert.ok(stopped?.kind === 'shell')
  assert.equal(stopped.status, 'stopped')
  assert.equal(shellRunQuote(stopped), 'Ran `sleep 30`\n(no output)\n(command cancelled)')

  // Review follow-up: a client that opens the Work mid-command has not seen its output. It must
  // say so rather than show an empty result, while a rebuild keeps what this client did see.
  const late = createLiveConversationProjector({ instance: { id: 'work', execution: 'idle' } } as ConversationBootstrap)
  late.apply(toolEvent(30, 'bash.started', { operationId: 'sh-late', command: 'make', excludeFromContext: true }), true)
  const lateItem = late.snapshot().find((item) => item.kind === 'shell')
  assert.ok(lateItem?.kind === 'shell')
  assert.equal(lateItem.outputMissing, true, '回放的开始事件意味着之前的输出没有到达这里')
  late.apply(toolEvent(31, 'bash.completed', { operationId: 'sh-late', exitCode: 0, cancelled: false, truncated: false }))
  assert.equal(lateItem.outputMissing, true, '完成不会把缺失的输出变成「没有输出」')
  const rebuilt = createLiveConversationProjector({ instance: { id: 'work', execution: 'idle' } } as ConversationBootstrap)
  rebuilt.apply(toolEvent(32, 'bash.started', { operationId: 'sh-1', command: 'git status', excludeFromContext: true }), true)
  rebuilt.adoptShellOutput([{ ...running, status: 'running', output: 'seen so far\n' }])
  const adopted = rebuilt.snapshot().find((item) => item.kind === 'shell')
  assert.ok(adopted?.kind === 'shell')
  assert.equal(adopted.output, 'seen so far\n', '重建后保留这个客户端已经看到的输出')
  assert.equal(adopted.outputMissing, undefined)
  // A command that finished while the agent was replying: Pi holds its record until the reply ends, so
  // the completion-triggered rebuild still shows it as a live row. The output seen must survive that too.
  const heldBack = createLiveConversationProjector({ instance: { id: 'work', execution: 'running' } } as ConversationBootstrap)
  heldBack.apply(toolEvent(33, 'bash.started', { operationId: 'sh-1', command: 'git status', excludeFromContext: true }), true)
  heldBack.apply(toolEvent(34, 'bash.completed', { operationId: 'sh-1', exitCode: 0, cancelled: false, truncated: false }), true)
  heldBack.adoptShellOutput([{ ...running, status: 'done', exitCode: 0, output: 'all of it\n' }])
  const held = heldBack.snapshot().find((item) => item.kind === 'shell')
  assert.ok(held?.kind === 'shell')
  assert.deepEqual([held.status, held.output, held.outputMissing], ['done', 'all of it\n', undefined], '回复结束前记录还没写入，已经看到的完整输出和「发给 agent」不能消失')
  // Joined mid-command, then saw the rest: the part received stays, still marked incomplete.
  heldBack.adoptShellOutput([{ ...running, status: 'done', exitCode: 0, output: 'the rest\n', outputMissing: true }])
  assert.deepEqual([held.output, held.outputMissing], ['the rest\n', true], '中途进入后收到的部分保留，仍然标为不完整')

  const recorded = projectRecordGroups([{
    recordId: 'bash-1', entryId: 'bash-1', kind: 'bash_execution', source: 'runtime', visibility: 'conversation', timestamp: '2026-09-30T08:05:00Z',
    content: [{ type: 'text', text: '! false\nnothing here' }], command: 'false', exitCode: 1, cancelled: false, truncated: false, excludeFromContext: false,
  } as HistoryRecord])
  const record = recorded[0]
  assert.ok(record?.kind === 'shell', '历史里的 bash_execution 记录也是同一种命令行')
  assert.equal(record.command, 'false')
  assert.equal(record.output, 'nothing here', '记录正文里的命令前缀不当作输出')
  assert.equal(record.status, 'failed')
  assert.equal(record.exitCode, 1)
  assert.equal(record.excludeFromContext, false)
}

// Card #666: a message from a parent or child Work is a card titled by its first line, which names that
// Work; a final result and a stop notice are marked. It stays in view when its turn is collapsed.
{
  const workMessage = (recordId: string, text: string, metadata: Record<string, unknown>) => record(recordId, 'extension', [{ type: 'text', text }],
    { kind: 'custom_message', customType: 'dock-work-message', display: true, metadata, timestamp: '2026-11-09T08:00:01Z' } as Partial<HistoryRecord>)
  const items = projectRecordGroups([
    record('u7', 'user', [{ type: 'text', text: '派人复审' }], { timestamp: '2026-11-09T08:00:00Z' }),
    workMessage('w1', '[来自子 Work「Reviewer」]\n要不要加测试？', { from: 'child' }),
    workMessage('w2', '[来自子 Work「Reviewer」· 已完成]\n**没问题**', { from: 'child', done: true }),
    workMessage('w3', '[子 Work「Writer」异常停止]\n原因：被停止了', { from: 'child', stopped: true }),
    record('a7', 'assistant', [{ type: 'text', text: '复审完成' }], { timestamp: '2026-11-09T08:00:09Z', stopReason: 'stop' }),
  ])
  assert.deepEqual(items.flatMap((item) => item.kind === 'record' ? [[item.title, item.panelClass, item.parts.map((part) => part.kind === 'assistant' ? part.text : part.kind)]] : []), [
    ['来自子 Work「Reviewer」', 'alu-record-work-message', ['要不要加测试？']],
    ['来自子 Work「Reviewer」· 已完成', 'alu-record-work-message is-done', ['**没问题**']],
    ['子 Work「Writer」异常停止', 'alu-record-work-message is-stopped', ['原因：被停止了']],
  ], '标题是来源行，正文不再重复它')
  const [turn] = conversationSections(conversationRows(items))
  assert.ok(turn?.kind === 'turn')
  assert.deepEqual(turn.body.filter((row) => rowVisibleWhenCollapsed(row, turn.finalRowId)).map((row) => row.id), ['record:w1', 'record:w2', 'record:w3', 'record:a7'],
    '收起这一轮时，其他 Work 的消息和最终回复都还在')
}

test('其他 Work 唤醒对话，实时、重连和历史显示同一个来源；用户原样转发仍是用户消息', () => {
  const body = '[来自 Work「校对」]\n看一下这里。'
  const workMessage = { kind: 'message', from: { relation: 'peer', id: 'p1', name: '校对' } } as const
  const event = toolEvent(1, 'message.completed', { messageId: 'from-peer', role: 'system', workMessage, content: [{ type: 'text', text: body }] })
  const live = createLiveConversationProjector({ instance: { execution: 'idle' } } as ConversationBootstrap)
  live.apply(event)
  const history = projectRecordGroups([{ ...wake('peer', body, 1), workMessage }, said('reply', 'assistant', '好的', 2)])
  const earlier = [said('u', 'user', '开工', 0), said('a', 'assistant', '前一件事办完了', 1, { stopReason: 'stop' })]
  const reconnect = createLiveConversationProjector({ instance: { execution: 'running' }, records: earlier, activeEvents: [event] } as ConversationBootstrap)
  reconnect.apply(event, true)
  const recovered = conversationSections(conversationRows([...projectRecordGroups(earlier), ...reconnect.snapshot()]))
  assert.deepEqual(recovered.map(collapsedText), [['开工', '前一件事办完了'], ['看一下这里。']], '重新连上时，新一轮要保留前一轮的答复')
  for (const projection of [live.snapshot(), reconnect.snapshot(), history]) {
    const card = projection.find(item => item.kind === 'record')
    assert.ok(card && card.title.includes('校对') && card.title.includes('消息'))
    assert.equal(rowText(card), '看一下这里。')
  }
  const user = projectRecordGroups([said('user', 'user', body, 3)]).find(item => item.kind === 'user')
  assert.equal(user?.text, body)
})

// Astra review of #666: a child Work's turn ends right after it sends its parent the final result, so its
// own history shows that turn as finished, not as cut off.
{
  const turnEndedBy = (metadata: Record<string, unknown>, isError = false) => projectRecordGroups([
    record('u8', 'user', [{ type: 'text', text: '复审 sum.js' }], { timestamp: '2026-11-09T08:00:00Z' }),
    record('a8', 'assistant', [{ type: 'tool_call', toolCallId: 'c8', toolName: 'dock_send', args: { message: '没问题', done: true } }], { timestamp: '2026-11-09T08:00:05Z', stopReason: 'toolUse' }),
    record('t8', 'tool', [{ type: 'tool_result', toolCallId: 'c8', toolName: 'dock_send', text: 'Your final result reached your parent Work.', isError }], { timestamp: '2026-11-09T08:00:06Z', toolCallId: 'c8', isError, metadata }),
  ]).find((item) => item.kind === 'turn')
  assert.equal(turnEndedBy({ type: 'work_message', to: 'parent', done: true })?.status, 'completed', '交了最终结果的一轮是完成的')
  assert.equal(turnEndedBy({ type: 'work_message', to: 'parent', unconfirmed: true })?.status, 'unconfirmed', '断线后没有收到确认的结果单独标明')
  assert.equal(turnEndedBy({ type: 'work_message', to: 'parent' })?.status, 'interrupted', '只发了中途消息就停住的一轮仍是未完成')
  assert.equal(turnEndedBy({ type: 'work_message', to: 'parent', done: false, unconfirmed: true })?.status, 'interrupted', '中途消息丢失确认也不是最终交付')
}

test('子 Work 在同一批工具里先交付再读取，重开对话仍是已完成；新一批另算', () => {
  const batch = (metadata: Record<string, unknown>, name = 'dock_send') => [
    said('task', 'user', '检查文件', 1),
    record('batch', 'assistant', [
      { type: 'tool_call', toolCallId: 'send', toolName: name, args: {} },
      { type: 'tool_call', toolCallId: 'read', toolName: 'read', args: {} },
    ], { stopReason: 'toolUse' }),
    record('sent', 'tool', [{ type: 'tool_result', toolCallId: 'send', toolName: name, text: 'ok', isError: false }], { metadata }),
    record('read', 'tool', [{ type: 'tool_result', toolCallId: 'read', toolName: 'read', text: 'ok', isError: false }]),
  ]
  const status = (records: HistoryRecord[]) => projectRecordGroups(records).find(item => item.kind === 'turn')?.status
  const direct = batch({ type: 'work_message', to: 'parent', done: true })
  assert.equal(status(direct), 'completed')
  assert.equal(status(batch({ workResultDelivered: true }, 'codemode')), 'completed')
  assert.equal(status([...direct, record('next', 'assistant', [
    { type: 'tool_call', toolCallId: 'more', toolName: 'read', args: {} },
  ], { stopReason: 'toolUse' })]), 'interrupted')
})

// A SubHost lost Main's acknowledgement after the parent had received the result.
// The successful run settlement hid the loss, and the next assignment joined the old turn.
test('子 Work 交付未获确认，实时和重开都标明这一轮，下一次派活单独显示', () => {
  const live = createLiveConversationProjector({ instance: { execution: 'idle' } } as ConversationBootstrap)
  live.apply(toolEvent(1, 'run.started', {}))
  live.apply(toolEvent(2, 'tool.completed', { toolName: 'dock_send', toolCallId: 'send', isError: false, workResult: 'unconfirmed' }))
  live.apply(toolEvent(3, 'run.settled', { result: 'succeeded' }))
  live.apply(toolEvent(4, 'run.started', {}))
  live.apply(toolEvent(5, 'message.completed', { role: 'assistant', content: [{ type: 'text', text: '另一个结论' }] }))
  live.apply(toolEvent(6, 'run.settled', { result: 'succeeded' }))

  const reopened = projectRecordGroups([
    wake('parent', '请核对', 0),
    record('task', 'assistant', [{ type: 'tool_call', toolCallId: 'send', toolName: 'report', args: {} }], { stopReason: 'toolUse' }),
    record('sent', 'tool', [{ type: 'tool_result', toolCallId: 'send', toolName: 'report', text: 'ok', isError: false }], { metadata: { workResultUnconfirmed: true } }),
    wake('followup', '再检查一件事', 4),
    said('reply', 'assistant', '另一个结论', 5, { stopReason: 'stop' }),
  ])
  for (const items of [live.snapshot(), reopened]) {
    assert.deepEqual(items.filter(item => item.kind === 'turn').map(item => item.status), ['unconfirmed', 'completed'])
    assert.equal(items.find(item => item.kind === 'tool')?.status, 'unconfirmed')
  }
})

console.log('conversation presentation tests passed')

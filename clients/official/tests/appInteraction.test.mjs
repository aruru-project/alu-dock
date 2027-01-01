// #301/#302: mount the real App and Pinia stores. Only native IPC and the
// browser-only Markdown leaf are fixtures; no extracted recovery handlers.
import assert from 'node:assert/strict'
import { assertSameReference } from './referenceAssertion.mjs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createRenderer, h, nextTick, toRaw } from 'vue'
import { createPinia } from 'pinia'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(process.env.ALUDOCK_TEST_ARTIFACT_DIR ?? root, '.app-check-'))
const filesOnly = process.argv.includes('--files-reading')
const listeners = new Map(), storage = new Map(), calls = []
const consumeFailures = new Set()
const nativeJobs = new Map()
let failPreferences = false, failNativeAppearance = false, holdNativeAppearance = null
let pickedJobs = [], droppedJobs = [], clipboardFiles = null, failStorage = false, jobsRevision = 0, deferJobSnapshot = false, releaseJobSnapshot, uploadNative
const context = { connectionId: 'host', selectionGeneration: 1 }
const work = { id: 'work', displayName: 'Work', name: 'Old Session', cwd: '/work', lifecycle: 'active', extensionStatus: {}, execution: 'idle', compacting: false,
  ownerHostEpoch: 'epoch', runtimeGeneration: 1, executor: { kind: 'pi', piSessionId: 'old' }, pending: { steering: 0, followUp: 0, total: 0 }, updatedAt: '2026-09-19',
  eventCursor: { hostEpoch: 'epoch', instanceId: 'work', runtimeGeneration: 1, sequence: 10 },
  metrics: { messages: { user: 1, assistant: 1, toolCalls: 0, toolResults: 0, total: 2 }, tokens: { input: 100, output: 50, cacheRead: 800, cacheWrite: 100, total: 1050 }, cost: 0.1234, context: { tokens: 76000, contextWindow: 200000, percent: 38 } } }
const cursor = { hostEpoch: 'epoch', instanceId: 'work', runtimeGeneration: 1, sequence: 10 }
const bootstrap = { instance: work, cursor, records: [{ recordId: 'old-message', entryId: 'old-message', kind: 'message', source: 'user', visibility: 'conversation', content: [{ type: 'text', text: 'OLD SESSION MESSAGE' }] }],
  activeEvents: [], queue: [], historyRevision: 1, historyTruncated: true, extensionUi: { status: {}, toolsExpanded: false, events: [] } }
bootstrap.records.push({ recordId: 'native-image', entryId: 'native-image', kind: 'message', source: 'user', visibility: 'conversation', contentComplete: false,
  content: [{ type: 'image', mimeType: 'image/png', contentRef: 'opaque-server-image', fileId: 'standard-image-file-id' }] })
const otherWork = { ...work, id: 'other', eventCursor: { ...work.eventCursor, instanceId: 'other' }, name: 'Other Work', executor: { kind: 'pi', piSessionId: 'other-session', model: { provider: 'openai-codex', id: 'gpt-6-sol-20261001' } } }
const capturedBeforeF5 = { connectionId: 'host', workId: 'work', sessionId: 'old', text: 'F5 draft preserved', textRevision: 'before-f5', attachments: [] }
const nativeResults = new Map(['new_session', 'reload_session', 'set_model'].map(kind => [kind, {
  operationId: kind, kind, connectionId: 'host', instanceId: 'work', hostEpoch: 'epoch', runtimeGeneration: 1, sessionId: 'old',
  editor: capturedBeforeF5, state: 'failed', error: { code: 'busy', outcomeUnknown: false, message: `${kind === 'new_session' ? '新建' : kind === 'reload_session' ? 'Reload' : '模型'}未完成，请从原入口重试。` },
}]))
nativeResults.set('other-failure', { ...nativeResults.get('new_session'), operationId: 'other-failure', kind: 'navigate_session', instanceId: 'other', error: { code: 'busy', outcomeUnknown: false, message: '另一项工作的分支切换未完成。请重新选择。' } })
nativeResults.set('create-failure', { ...nativeResults.get('new_session'), operationId: 'create-failure', kind: 'create_work', instanceId: 'global', editor: null, error: { code: 'busy', outcomeUnknown: false, message: '新建工作未完成，请检查目录后重试。' } })
storage.set('aludock.uiState', JSON.stringify({ schemaVersion: 4, activeConnectionId: 'host', connections: { host: {
  selectedWorkId: 'work', drafts: { work: 'F5 draft preserved', other: 'other draft' }, editorRevisions: { work: 'before-f5' }, attachmentRevisions: {}, attachments: {}, recentWorkspaces: {}, detailMode: true,
} } }))
let startPairingNative, cancelPairingNative, downloadNative
let abortNative, compactNative, stopNative, modelNative, dequeueNative, submitNative, respondNative, sharedRespondNative, catalogNative, runCatalogNative, toolsNative, extensionBinding, allowExtension = false
let binding, failCatalog = false, revision = 0, frames = 0, beforeBatchFrame = 0, immediateAck = false, releaseHistory, saveResult = 'cancelled', restoredImageCount = 0
let savedHosts = ['host', 'spare'], hostCatalogRevision = 1, failHostRemoval = false, failFollowStart = false, failAck = false
let bootstrapNative, hostCatalogNative, deliveryListNative, deliveryPreviewNative
let machinesFixture = [], modelVisibilityNative, saveModelVisibilityNative, childModelsNative, saveChildModelsNative
let modelCapabilitiesNative, saveModelCapabilitiesNative
let hostSystemNative, workSystemNative, settingsNative, updateSettingNative, persistentNative
// Card #295: Main keeps the assistant; the spare Host is an older Main without her.
let assistantNative = (command, args) => {
  if (args.connectionId === 'spare') throw { code: 'capability_missing', details: { missing: ['assistant.v1'] } }
  if (command === 'assistant_info') return { workspacePath: '/home/alu/.aludock/assistant', maxDocumentBytes: 262144, maxMemoryChars: 1000, maxEpisodeChars: 300 }
  throw new Error(`Unexpected assistant call: ${command}`)
}
// The fake Host's Work list: extra records it lists, and Works it has retired.
let extraListed = [], holdWorkCatalog, reopenNative, newSessionNative
const retiredWorks = new Set()
const hostWorks = () => structuredClone([work, otherWork, ...extraListed].filter(item => !retiredWorks.has(item.id)).map(atHost))
const hostCatalog = () => ({ revision: hostCatalogRevision, selectionGeneration: context.selectionGeneration, activeTarget: { kind: 'host', hostId: context.connectionId },
  hosts: savedHosts.map(hostId => ({ hostId, displayName: hostId === 'host' ? 'Host' : 'Spare', profile: { revision: 1, hostId, displayName: hostId === 'host' ? 'Host' : 'Spare', endpoints: hostId === 'host' ? hostEndpoints : [] } })) })
const hostEndpoints = [
  { id: 'home', label: '家里', kind: 'local', endpoint: { host: '192.168.1.8', port: 33781 }, state: 'verified' },
  { id: 'wan', label: '外网域名', kind: 'remote', endpoint: { host: 'dock.example.com', port: 443 }, state: 'verified' },
]
const emit = (name, payload) => listeners.get(name)?.({ payload })
// Fake Host event journal: the latest position each Work has published in each
// session generation. Reads and events move it forward. A Work placed in a reply
// is stamped when the test writes that reply, so a reply delivered after later
// events keeps its older position, as on a real connection.
const journal = new Map([['work:1', 10], ['other:1', 10]])
const journalAt = (instanceId, generation) => journal.get(`${instanceId}:${generation}`) ?? 1
const publish = cut => { const key = `${cut.instanceId}:${cut.runtimeGeneration}`; if ((journal.get(key) ?? 0) < cut.sequence) journal.set(key, cut.sequence) }
const atHost = item => ({ ...item, eventCursor: { hostEpoch: 'epoch', instanceId: item.id, runtimeGeneration: item.runtimeGeneration, sequence: journalAt(item.id, item.runtimeGeneration) } })
const nextCursor = (instanceId = 'work', generation = 1) => {
  const cut = { hostEpoch: 'epoch', instanceId, runtimeGeneration: generation, sequence: journalAt(instanceId, generation) + 1 }
  publish(cut); return cut
}
// A native read reports its Work at the read's own position, as the Rust core does.
const atRead = update => {
  const cut = update.bootstrap?.cursor
  if (!cut) return update
  publish(cut)
  const stamp = item => ({ ...item, eventCursor: { ...cut } })
  return { ...update, bootstrap: { ...update.bootstrap, instance: stamp(update.bootstrap.instance) }, ...(update.target ? { target: stamp(update.target) } : {}) }
}
const observation = update => {
  for (const event of update.events ?? (update.event ? [update.event] : [])) publish(event)
  emit('aludock://observation', { ...binding, revision: ++revision, update: structuredClone(atRead(update)) })
}
const contentChange = change => observation({ kind: 'content', token: 'native-content', change })
const recordChunk = (record, beforeEntryId) => contentChange({ kind: 'record_chunk', entryId: record.entryId, text: JSON.stringify(record), first: true, complete: true, beforeEntryId })
/** New records reach the view as native sends them: in a checkpoint that keeps the records it holds through `retainedThrough`. */
function appendRecords(records, retainedThrough) {
  contentChange({ kind: 'checkpoint_begin', bootstrap: { ...bootstrap, cursor: { ...cursor, sequence: journalAt('work', 1) }, records: [], activeEvents: [] }, retainedThrough })
  for (const record of records) recordChunk(record)
  contentChange({ kind: 'checkpoint_end' })
}
function contentSnapshot() {
  observation({ kind: 'snapshot', bootstrap: { ...bootstrap, cursor: { ...cursor, sequence: journalAt('work', 1) }, records: [] }, contentToken: 'native-content', canLoadEarlier: true, state: 'connected' })
  for (const record of bootstrap.records) recordChunk(record)
  contentChange({ kind: 'checkpoint_end' })
}
const invoke = async (command, args = {}) => {
  calls.push({ command, args })
  if (command === 'acquire_extension_control') {
    if (!allowExtension) throw { code: 'controller_unavailable' }
    extensionBinding = { ...context, handle: crypto.randomUUID(), instanceId: args.instanceId, hostEpoch: args.expectedHostEpoch, runtimeGeneration: args.expectedRuntimeGeneration }
    return extensionBinding
  }
  if (command === 'set_extension_widget_viewport' || command === 'set_shared_widget_viewport') return
  if (command === 'respond_shared_interaction') return sharedRespondNative(args)
  if (command === 'command_catalog') return catalogNative ? catalogNative(args) : { commands: [], diagnostics: [], total: 0, truncated: false }
  if (command === 'run_catalog_command') return runCatalogNative(args)
  if (command === 'list_tools') {
    if (toolsNative) return toolsNative()
    throw { code: 'connection_failed', message: '工具暂时没有读到，请重试。' }
  }
  if (command === 'set_active_tools') return { tools: [{ name: 'read', description: '读取文件', active: false }], total: 1, truncated: false }
  if (command === 'workspace_entries') return { instanceId: args.instanceId, path: args.path, revision: '1', entries: [], total: 0, truncated: false, hostEpoch: 'epoch' }
  if (command === 'clear_workspace_file_state') return
  if (command === 'run_shell_command') return { receipt: { operationId: args.operationId, instanceId: args.instanceId, startedAt: '2026-11-13T10:00:00Z' }, instance: atHost(work) }
  if (command === 'new_session' && newSessionNative) return newSessionNative(args)
  if (command === 'new_session') throw { code: 'busy', message: '这次没有新建 Session，请稍后重试。' }
  if (command === 'host_system_default' || command === 'set_host_system_default') return hostSystemNative(command, args)
  if (workSystemNative && ['system_catalog', 'system_content', 'set_work_system', 'get_resources'].includes(command)) return workSystemNative(command, args)
  if (command === 'get_resources') return { systemSource: { kind: 'dock-template', name: 'loaded.json' }, resources: [{ kind: 'skill', name: 'Available skill' }], diagnostics: [], resourceTotal: 1, resourcesTruncated: false, diagnosticTotal: 0, diagnosticsTruncated: false }
  if (command === 'get_settings') return settingsNative ? settingsNative(args) : { settings: [] }
  if (command === 'update_setting') return updateSettingNative(args)
  if (command === 'respond_extension_interaction') return respondNative(args)
  if (command === 'abort_run') return abortNative(args)
  if (command === 'compact_session') return compactNative(args)
  if (command === 'stop_work') return stopNative(args)
  if (command === 'forget_work') { extraListed = extraListed.filter(work => work.id !== args.instanceId); return }
  if (command === 'dequeue_messages') return dequeueNative(args)
  if (command === 'submit_message') return submitNative(args)
  if (command === 'start_pairing') return startPairingNative(args)
  if (command === 'cancel_pairing') return cancelPairingNative(args)
  if (command === 'get_client_preferences') {
    if (failPreferences) throw { code: 'io_error', message: '这台设备的设置暂时读不到。' }
    return { revision: 1, windowsAwaySupported: false, windowsAwayDelay: 'immediate' }
  }
  if (command === 'set_native_appearance') {
    if (holdNativeAppearance) await holdNativeAppearance
    if (failNativeAppearance === 'splash') throw { code: 'splash_theme_unavailable', message: '下次的启动画面没能跟着换配色。' }
    if (failNativeAppearance === 'title-bar') throw { code: 'title_bar_unavailable', message: '窗口标题栏没能跟着换配色。' }
    if (failNativeAppearance === 'title-bar-next-start') throw { code: 'title_bar_next_start_unavailable', message: '下次打开时的标题栏可能还是原来的深浅。' }
    if (failNativeAppearance) throw { code: 'appearance_unavailable', message: '状态栏没能跟着换配色。' }
    return
  }
  if (command === 'desktop_shell_status') return { supported: false, hostReady: true }
  if (command === 'work_catalog') {
    const list = () => { const instances = hostWorks(); return { ...context, hostEpoch: 'epoch', instances, total: instances.length } }
    return holdWorkCatalog ? holdWorkCatalog.then(list) : list()
  }
  if (command === 'reopen_work') return reopenNative(args)
  if (command === 'get_host_catalog') { const cut = hostCatalog(); return hostCatalogNative ? hostCatalogNative(cut) : cut }
  if (command === 'set_active_host') {
    context.connectionId = args.hostId; context.selectionGeneration++; hostCatalogRevision++
    return hostCatalog()
  }
  if (command === 'remove_saved_host') {
    if (failHostRemoval) throw { code: 'io_error', message: '本机存储暂时无法写入，请重试。' }
    savedHosts = savedHosts.filter(hostId => hostId !== args.hostId); hostCatalogRevision++
    return hostCatalog()
  }
  if (command === 'bootstrap') {
    if (failCatalog) throw { code: 'connection_failed', message: 'offline' }
    const works = hostWorks()
    const cut = { ...context, host: { hostEpoch: 'epoch' }, works, total: works.length, maxAttachmentsPerMessage: 32 }
    return bootstrapNative ? bootstrapNative(cut) : cut
  }
  if (command === 'acknowledge_conversation_follow' && failAck) throw { code: 'connection_failed', message: '更新确认没有送达，请重试。' }
  if (command === 'acknowledge_conversation_follow') { assert.equal(args.update, undefined, 'ACK does not echo the content batch'); if (immediateAck) assert.equal(frames, beforeBatchFrame, 'cached data does not wait for a visible frame'); else assert.ok(frames > beforeBatchFrame, 'ACK follows a projector/display frame'); return }
  // A known route is only answered when it changes; this fixture's never does.
  if (command === 'watch_host_route') return args.seenRouteGeneration == null ? { ...context, routeGeneration: 1, activeEndpointId: 'wan' } : new Promise(() => {})
  if (command === 'start_conversation_follow') { if (failFollowStart) throw { code: 'connection_failed', message: '暂时连不上这项工作，请重试。' }; binding = { ...args }; return }
  if (command === 'list_deliverables') return deliveryListNative ? deliveryListNative(args) : args.instanceId === 'work' ? [{ deliveryRef: 'report', name: 'report.pdf', sizeBytes: 10 }] : []
  if (command === 'download_deliverable') return downloadNative(args)
  if (command === 'preview_deliverable') return deliveryPreviewNative(args)
  if (command === 'restored_image_count') return restoredImageCount
  if (command === 'attachment_snapshot') {
    const cut = { revision: ++jobsRevision, jobs: structuredClone([...nativeJobs.values()].filter(job => job.workId === args.workId)) }
    if (deferJobSnapshot) { deferJobSnapshot = false; return new Promise(resolve => { releaseJobSnapshot = () => resolve(cut) }) }
    return cut
  }
  if (command === 'pick_attachments' || command === 'stage_clipboard_image') return structuredClone(command === 'pick_attachments' ? pickedJobs : pickedJobs[0])
  if (command === 'stage_dropped_files') return structuredClone(droppedJobs)
  if (command === 'stage_clipboard_files') return structuredClone(clipboardFiles)
  if (command === 'upload_attachment') {
    if (uploadNative) return uploadNative(args)
    const job = nativeJobs.get(args.token)
    if (job.workId !== args.workId) throw { code: 'resource_unavailable', message: '该附件不属于当前工作，请重新选择。' }
    job.state = 'uploading'; job.revision++; job.progress = { phase: 'uploading', bytesProcessed: 1, totalBytes: 3 }; return }
  if (command === 'remove_attachment') return nativeJobs.delete(args.token)

  if (command === 'pending_operations') return structuredClone([...nativeResults.values()])
  if (command === 'list_machines') return machinesFixture
  if (command === 'model_visibility') return modelVisibilityNative(args)
  if (command === 'set_model_visibility') return saveModelVisibilityNative(args)
  if (command === 'model_capabilities') return modelCapabilitiesNative()
  if (command === 'set_model_capabilities') return saveModelCapabilitiesNative(args)
  if (command === 'child_models') return childModelsNative(args)
  if (command === 'set_child_models') return saveChildModelsNative(args)
  if (/(^|_)assistant(_|$)/.test(command)) return assistantNative(command, args)
  if (command === 'consume_operation') {
    if (consumeFailures.has(args.operationId)) throw { code: 'io_error', message: 'fixture acknowledgement unavailable' }
    nativeResults.delete(args.operationId); return
  }
  if (command === 'consume_operation' || command === 'stop_conversation_follow' || command === 'release_extension_control' || command === 'reselect_host_route') return true
  if (command === 'list_models') return { instance: atHost(work), models: [{ provider: 'fixture', id: 'model', name: 'model' }], availableThinkingLevels: ['off'], total: 1, truncated: false }
  if (command === 'set_persistent') return persistentNative(args)
  if (command === 'set_model') {
    if (modelNative) return modelNative(args)
    const error = { code: 'busy', outcomeUnknown: false, message: '这次模型设置没有完成，请重试。', operationId: args.operationId }
    const operation = { ...nativeResults.get('set_model'), operationId: args.operationId, editor: args.operationEditor, state: 'failed', error }
    nativeResults.set(operation.operationId, operation); emit('aludock://operation', operation)
    throw error
  }
  if (command === 'system_device_name') return 'test'
  if (command === 'list_commands') return { commands: [], diagnostics: [], instance: atHost(work) }
  if (command === 'published_image') return { handle: 'published-local-handle', mimeType: 'image/png', sizeBytes: 68, sha256: 'local-file-digest' }
  if (command === 'attachment_preview') return { handle: 'imported-local-handle', mimeType: 'image/png', sizeBytes: 68, sha256: 'verified-by-core' }
  if (command === 'conversation_image') return { handle: args.contentRef === 'attached-original' ? 'imported-local-handle' : args.contentRef === 'changed-mime' ? 'different-image-handle' : 'verified-local-handle', mimeType: args.mimeType, sizeBytes: 68, sha256: 'verified-by-core' }
  if (command === 'read_conversation_content') {
    if (args.intent !== 'earlier') return
    contentChange({ kind: 'state', canLoadEarlier: true, loading: true })
    return new Promise(resolve => { releaseHistory = () => {
      recordChunk({ ...bootstrap.records[0], recordId: 'earlier-record', entryId: 'earlier-record', content: [{ type: 'text', text: 'EARLIER NATIVE RECORD' }] }, 'old-message')
      contentChange({ kind: 'state', canLoadEarlier: false, loading: false })
      resolve()
    } })
  }
  if (command === 'save_preview_image') {
    assert.equal(typeof args.handle, 'string')
    assert.equal(typeof args.name, 'string')
    assert.equal(Object.hasOwn(args, 'bytes'), false)
    if (saveResult === 'failed') throw { code: 'io_error', message: '保存位置暂时不可用，请重试。' }
    return saveResult === 'saved' ? { status: 'saved', label: 'test.png' } : { status: 'cancelled' }
  }
  throw new Error(`Unexpected native call: ${command}`)
}
globalThis.__appBoundary = { invoke, listen: async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name) } }
const element = (type, text = '') => ({ get ownerDocument() { return globalThis.document }, type, tagName: type.toUpperCase(), nodeType: type === '#text' ? 3 : 1, text, children: [], parent: null, props: {}, classList: { add() {}, remove() {} }, style: {}, dataset: {}, value: '', selectionStart: 0, selectionEnd: 0,
  scrollHeight: 600, clientHeight: 300, clientWidth: 700, scrollTop: 0, isConnected: true,
  addEventListener(name, fn) { this[`event:${name}`] = fn }, removeEventListener() {},
  focus() { document.activeElement = this }, select() {}, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
  getRootNode() { return document }, getBoundingClientRect() { return { top: 0, bottom: 300, left: 0, right: 700, height: 300, width: 700 } },
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }, querySelectorAll(selector) { return this.children.flatMap(child => [...(focusSelector(child, selector) ? [child] : []), ...(child.querySelectorAll?.(selector) ?? [])]) }, getContext() { return { measureText: () => ({ width: 8 }) } }, contains(item) { return this === item || this.children.some(child => child.contains?.(item)) },
  getAttribute(name) { return this.props[name] }, setAttribute(name, value) { this.props[name] = value }, removeAttribute(name) { delete this.props[name] },
})
// This renderer models only focusable-element lookup, not browser layout/CSS.
const focusSelector = (item, selector) => selector.split(',').some(part => {
  if (part.includes(':disabled') && item.props.disabled) return false
  const tag = part.trim().match(/^(input|textarea|button|select)(?=[:\s]|$)/)?.[1]
  if (tag) return item.type === tag
  if (part.includes('[data-modal-initial]')) return 'data-modal-initial' in item.props
  if (part.includes('[autofocus]')) return 'autofocus' in item.props
  return false
})
const windowEvents = new Map()
// Browser traversal changes position asynchronously; writes made before its
// completion cannot change the destination that Chrome has already selected.
let historyDepth = 0, holdHistoryTraversal = false
const heldHistoryMoves = []
const firePopstate = () => { for (const handler of windowEvents.get('popstate') ?? []) handler({}) }
const traverseHistory = delta => {
  const destination = historyDepth + delta
  const move = () => {
    historyDepth = destination
    if (destination < 0) { window.location.href = 'about:blank'; return }
    firePopstate()
  }
  if (holdHistoryTraversal) heldHistoryMoves.push(move)
  else setTimeout(move, 0)
}
const finishHistoryTraversal = () => { holdHistoryTraversal = false; while (heldHistoryMoves.length) heldHistoryMoves.shift()() }
const systemBack = () => { historyDepth--; firePopstate() }
globalThis.Document = class {}; globalThis.ShadowRoot = class {}; globalThis.HTMLElement = class { static [Symbol.hasInstance](item) { return typeof item?.tagName === 'string' } }; globalThis.Element = class {}; globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
globalThis.document = Object.assign(new Document(), { visibilityState: 'visible', activeElement: null, documentElement: { dataset: {}, style: {} }, body: { offsetHeight: 0 },
  hasFocus: () => true, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [], createElement: tag => element(tag) })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'test', platform: 'Linux' } })
globalThis.window = { __TAURI_INTERNALS__: {}, location: { search: '', href: 'http://fixture/aludock' }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { if (failStorage) throw new Error('fixture storage unavailable'); storage.set(key, value) }, removeItem: key => storage.delete(key) },
  setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: fn => setTimeout(() => { frames++; fn() }, 0), cancelAnimationFrame: clearTimeout,
  addEventListener(name, handler) { const handlers = windowEvents.get(name) ?? new Set(); handlers.add(handler); windowEvents.set(name, handlers) }, removeEventListener(name, handler) { windowEvents.get(name)?.delete(handler) }, history: { pushState() { historyDepth++ }, back() { this.go(-1) }, go: traverseHistory }, getComputedStyle: () => ({ lineHeight: '20px', transitionDelay: '0s', transitionDuration: '0s', animationDelay: '0s', animationDuration: '0s' }) }
globalThis.getComputedStyle = window.getComputedStyle
globalThis.requestAnimationFrame = window.requestAnimationFrame
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
const teleport = element('body')
const detach = item => { if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1) }
const insert = (item, parent, anchor) => { detach(item); item.parent = parent; const index = parent.children.indexOf(anchor); parent.children.splice(index < 0 ? parent.children.length : index, 0, item) }
const renderer = createRenderer({ querySelector: () => teleport, createElement: type => element(type), createText: text => element('#text', text), createComment: text => element('#comment', text), insert, remove: detach,
  setText: (item, text) => { item.text = text }, setElementText: (item, text) => { item.text = text; item.children = [] },
  patchProp: (item, key, _old, value) => { item.props[key] = value; if (key === 'value') item.value = value }, parentNode: item => item.parent,
  nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1] ?? null, setScopeId() {},
  insertStaticContent: (text, parent, anchor) => { const item = element('#static', text); insert(item, parent, anchor); return [item, item] },
})
const find = (item, predicate) => predicate(item) ? item : item.children.map(child => find(child, predicate)).find(Boolean)
// #358: the standalone refresh button is gone; refresh is the connection popover's action and the palette's 刷新状态.
const refreshControl = (view) => find(find(view, item => item.type === 'details' && item.props['aria-label'] === '连接状态'), item => item.type === 'button' && String(item.props.class).includes('alu-status-action'))
const all = (item, predicate) => [...(predicate(item) ? [item] : []), ...item.children.flatMap(child => all(child, predicate))]
const text = item => item.text + item.children.map(text).join('')
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 2)); await nextTick() }
const until = async (predicate, message) => {
  const deadline = Date.now() + 3_000
  while (!predicate()) { assert.ok(Date.now() < deadline, message); await new Promise(resolve => setImmediate(resolve)) }
}
let mounted
try {
  await writeFile(join(directory, 'entry.ts'), `export { default as App } from '${root}src/App.vue'; export { useAppStore } from '${root}src/stores/app'; export { default as InputRegion } from '${root}src/components/InputRegion.vue'; export { default as ConversationView } from '${root}src/components/ConversationView.vue'; export { useConversationContent } from '${root}src/lib/conversationContent'; ${['observation', 'operations', 'work-actions'].map(name => `export * from '${root}src/stores/${name}';`).join(' ')}`)
  await build({ root, configFile: false, logLevel: 'silent', build: { outDir: directory, emptyOutDir: false, minify: false,
    lib: { entry: join(directory, 'entry.ts'), formats: ['es'], fileName: () => 'app.mjs' }, rolldownOptions: { external: ['vue', 'pinia'] } },
    plugins: [{ name: 'native-boundary', enforce: 'pre', resolveId(id) {
      if (id === '@tauri-apps/api/core' || id === '@tauri-apps/api/event' || id === '@tauri-apps/api/window') return `\0${id}`
      if (id.endsWith('/MarkdownContent.vue')) return '\0markdown-leaf'
    }, load(id) {
      if (id === '\0@tauri-apps/api/core') return 'export const invoke = (...args) => globalThis.__appBoundary.invoke(...args); export const convertFileSrc = (handle, scheme) => `http://${scheme}.localhost/${handle}`; export class Channel {}'
      if (id === '\0@tauri-apps/api/event') return 'export const listen = (...args) => globalThis.__appBoundary.listen(...args);'
      if (id === '\0@tauri-apps/api/window') return 'export const getCurrentWindow = () => ({ isFocused: async () => true, onFocusChanged: async handler => { globalThis.__appBoundary.focusChanged = handler; return () => { globalThis.__appBoundary.focusChanged = undefined } }, onDragDropEvent: async () => () => {} });'
      if (id === '\0markdown-leaf') return "import { h } from 'vue'; export default { props: ['source'], render() { return h('div', this.source) } };"
    } }, vue()],
  })
  const compiled = await import(join(directory, 'app.mjs'))
  const { App, useAppStore } = compiled
  const pinia = createPinia(), app = useAppStore(pinia), container = element('root')
  mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
  mounted.mount(container)
  await settle()
  app.selectWork('work'); await settle()
  const cacheStat = find(container, item => String(item.props.class ?? '').split(' ').includes('alu-nav-stat-cache'))
  assert.ok(cacheStat, 'the current Work exposes its existing cache metrics in the top bar')
  assert.equal(text(cacheStat).replace(/\s/g, ''), 'c80%', 'the compact cache label uses the same session ratio as the Work TUI')
  // #306: sending targets a Work, not a ready conversation or unrelated control.
  for (const state of ['pending', 'unknown']) {
    emit('aludock://operation', { ...nativeResults.get('set_model'), operationId: 'independent-model', state, editor: null })
    if (state === 'unknown') observation({ kind: 'status', state: 'disconnected' })
    await settle()
    const send = find(container, item => item.props.class === 'alu-send-btn')
    assert.equal(send.props.disabled, false, 'send is available before the first conversation read and during a model change')
    let submitted
    submitNative = async args => { submitted = args; return { receipt: { queued: true, delivery: 'followUp' }, instance: atHost(work) } }
    await find(container, item => item.type === 'form' && item.props.class === 'alu-input-wrap').props.onSubmit({ preventDefault() {} })
    assert.equal(submitted.instanceId, 'work')
    assert.equal(submitted.message, 'F5 draft preserved')
  }
  emit('aludock://operation', { ...nativeResults.get('set_model'), operationId: 'independent-model', state: 'succeeded', editor: null, result: atHost(work) })
  await settle()
  // #326: a manual compaction waiting for its result must not stop the user queueing a message.
  emit('aludock://operation', { ...nativeResults.get('set_model'), operationId: 'independent-compaction', kind: 'compact_session', state: 'pending', editor: null })
  await settle()
  assert.equal(find(container, item => item.props.class === 'alu-send-btn').props.disabled, false, 'a pending compaction leaves send available')
  assert.equal(text(container).includes('正在等待操作结果'), false, 'a pending compaction is not reported as an error')
  emit('aludock://operation', { ...nativeResults.get('set_model'), operationId: 'independent-compaction', kind: 'compact_session', state: 'succeeded', editor: null, result: atHost(work) })
  await settle()
  const initialSends = calls.filter(call => call.command === 'submit_message').length
  const initialAcknowledgements = calls.filter(call => call.command === 'consume_operation').length
  // #306 pre-merge review: looking at Model must not cancel the editor's command lookup.
  let completeEditorCatalog
  catalogNative = () => new Promise(resolve => { completeEditorCatalog = resolve })
  const initialEditor = find(container, item => item.type === 'textarea')
  initialEditor.props['onUpdate:modelValue']('/side'); await settle()
  find(container, item => String(item.props.class ?? '').includes('alu-nav-selector-model')).props.onClick(); await settle()
  find(container, item => item.type === 'button' && item.props['aria-label'] === '关闭').props.onClick(); await settle()
  completeEditorCatalog({ commands: [{ name: 'side-command', referenceId: 'side-command-ref', source: { kind: 'skill' }, contentAvailable: false }], total: 1, truncated: false })
  await settle()
  assert.equal(app.currentDraft, '/side')
  const commandSuggestion = find(container, item => item.props.id === 'cmd-suggest-0')
  assert.ok(commandSuggestion && text(commandSuggestion).includes('side-command'), 'command completion returns after viewing Model without editing the prefix again')
  commandSuggestion.props.onClick(); await settle()
  assert.equal(app.currentDraft, '/side-command ')
  initialEditor.props['onUpdate:modelValue']('F5 draft preserved'); catalogNative = undefined
  contentSnapshot(); await settle()
  // User report: after a long absence, fresh idle facts must stop the cached
  // running turn without requiring a replayed run.settled or a content reload.
  const runningTurns = () => all(container, item => typeof item.props.class === 'string' && item.props.class.split(' ').includes('alu-turn-summary') && item.props.class.split(' ').includes('is-running'))
  const activityVisible = () => runningTurns().length > 0
  const cachedRunning = { ...bootstrap, instance: { ...work, execution: 'running' }, records: [], activeEvents: [], cursor: { ...cursor, sequence: 20 } }
  observation({ kind: 'snapshot', bootstrap: cachedRunning, contentToken: 'resume-activity', state: 'connected' })
  for (const record of bootstrap.records) observation({ kind: 'content', token: 'resume-activity', change: { kind: 'record_chunk', entryId: record.entryId, text: JSON.stringify(record), first: true, complete: true } })
  observation({ kind: 'content', token: 'resume-activity', change: { kind: 'checkpoint_end' } }); await settle()
  assert.equal(activityVisible(), true)
  const retainedReply = find(container, item => item.props['data-conversation-id'] === 'old-message')
  const freshIdle = { ...cachedRunning, instance: { ...work, execution: 'idle' }, cursor: { ...cursor, sequence: 30 } }
  observation({ kind: 'facts', bootstrap: freshIdle }); await settle()
  assert.equal(app.selectedWork.execution, 'idle')
  assert.equal(activityVisible(), false, 'fresh idle status stops the reply spinner before any history handoff')
  assertSameReference(find(container, item => item.props['data-conversation-id'] === 'old-message'), retainedReply, 'status correction leaves the displayed messages in place')
  observation({ kind: 'content', token: 'resume-activity', change: { kind: 'checkpoint_begin', bootstrap: freshIdle } })
  for (const record of bootstrap.records) observation({ kind: 'content', token: 'resume-activity', change: { kind: 'record_chunk', entryId: record.entryId, text: JSON.stringify(record), first: true, complete: true } })
  observation({ kind: 'content', token: 'resume-activity', change: { kind: 'checkpoint_end' } }); await settle()
  assert.equal(activityVisible(), false, 'finishing the history handoff does not revive an old running status')
  const freshRunning = { ...freshIdle, instance: { ...work, execution: 'running' }, cursor: { ...cursor, sequence: 40 } }
  observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 1, sequence: 40, occurredAt: 'now', eventType: 'run.started', data: {} } }); await settle()
  assert.equal(activityVisible(), true, 'a new run still shows its activity through the existing event path')
  observation({ kind: 'facts', bootstrap: freshIdle }); await settle()
  assert.equal(app.selectedWork.execution, 'running')
  assert.equal(activityVisible(), true, 'an older idle read cannot overwrite a newer running state')
  const textDelta = { instanceId: 'work', runtimeGeneration: 1, sequence: 41, occurredAt: 'now', eventType: 'message.delta', data: { messageId: 'resumed-answer', block: 'text', delta: 'Visible answer' } }
  observation({ kind: 'event', event: textDelta }); await settle()
  assert.equal(activityVisible(), true, 'the turn stays running while its output streams')
  assert.ok(text(container).includes('Visible answer'), 'streamed output shows inside the running turn')
  // Tauri facts deliberately contain no activeEvents, unlike the content seed.
  observation({ kind: 'facts', bootstrap: { ...freshRunning, cursor: { ...cursor, sequence: 42 }, activeEvents: [] } }); await settle()
  assert.equal(runningTurns().length, 1, 'running facts do not add a second turn to the one already running')
  observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 1, sequence: 43, occurredAt: 'now', eventType: 'run.settled', data: { result: 'succeeded' } } }); await settle()
  assert.equal(activityVisible(), false, 'run.settled closes the running turn')
  // #353: a run watched from its start shows its output speed on the turn summary.
  const speedEvent = (sequence, second, eventType, data = {}) => observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 1, sequence, occurredAt: `2026-09-18T12:00:0${second}.000Z`, eventType, data } })
  speedEvent(44, 0, 'run.started'); speedEvent(45, 1, 'message.delta', { messageId: 'speed-answer', block: 'text', delta: 'Speed answer' })
  speedEvent(46, 3, 'message.completed', { messageId: 'speed-answer', role: 'assistant', content: [{ type: 'text', text: 'Speed answer' }] })
  speedEvent(47, 3, 'session.metrics_changed', { metrics: { ...work.metrics, tokens: { ...work.metrics.tokens, output: 250 } } }); await settle()
  assert.ok(runningTurns().some(turn => text(turn).includes('100 tok/s')), 'the running turn shows 200 new output tokens over 2 seconds of output')
  speedEvent(48, 4, 'run.settled', { result: 'succeeded' }); await settle()
  contentSnapshot(); await settle()
  assert.ok(text(container).includes('OLD SESSION MESSAGE'), 'actual ConversationView displays the original Session')
  assert.ok(find(container, item => item.type === 'img' && item.props.src === 'http://aludock-media.localhost/verified-local-handle'), 'descriptor image displays through a native opaque handle while unrelated history/body loading is held')
  const imageCall = calls.find(call => call.command === 'conversation_image')
  assert.equal(imageCall.args.contentRef, 'opaque-server-image')
  assert.equal(imageCall.args.fileId, 'standard-image-file-id', 'standard image association reaches native without a Vue alias')
  assert.equal(imageCall.args.expectedRuntimeGeneration, 1)
  assert.equal(imageCall.args.onChunk, undefined, 'WebView receives a handle, not a second binary transfer')
  // Existing native-URL save capability: real App controls and TS save bridge.
  // URI/CORS is covered by the responder test, not this renderer/native fixture.
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('image save must not fetch pixels into JS') }
  try {
    find(container, item => item.type === 'button' && item.props['aria-label'] === '预览图片结果').props.onClick(); await settle()
    const save = find(container, item => item.type === 'button' && text(item) === '保存图片')
    assert.ok(save)
    // Master-side review: same-image body completion must not retire an open
    // preview when nativeMedia upgrades the descriptor's resource source.
    recordChunk({ ...bootstrap.records[1], content: [{ ...bootstrap.records[1].content[0],
      nativeMedia: { handle: 'verified-local-handle', mimeType: 'image/png', sizeBytes: 68, sha256: 'verified-by-core' } }] })
    await settle()
    assert.ok(find(container, item => item.props['aria-label'] === '关闭图片预览'), 'same-ref hydration keeps the actual App preview open')
    for (const outcome of ['cancelled', 'saved', 'failed']) {
      saveResult = outcome; await save.props.onClick(); await settle()
      assert.equal(text(container).includes('图片已保存到所选位置。'), outcome === 'saved')
      assert.equal(text(container).includes('图片没有保存完成，请重试。'), outcome === 'failed')
    }
    find(container, item => item.props['aria-label'] === '关闭图片预览').props.onClick(); await settle()
  } finally { globalThis.fetch = oldFetch }
  appendRecords([{ recordId: 'published', entryId: 'published', kind: 'message', source: 'tool', visibility: 'conversation', contentComplete: true,
    content: [{ type: 'tool_result', toolCallId: 'image-tool', toolName: 'show_image', text: '', isError: false,
      publishedFile: { presentation: 'image', fileRef: 'published-original', name: 'result.png', mediaType: 'image/png', sizeBytes: 68 } }] }], bootstrap.records.at(-1).entryId); await settle()
  assert.ok(text(container).includes('OLD SESSION MESSAGE'), 'the checkpoint keeps the records the view already holds')
  assert.ok(find(container, item => item.type === 'img' && item.props.src === 'http://aludock-media.localhost/published-local-handle'))
  assert.equal(calls.find(call => call.command === 'published_image').args.onChunk, undefined)
  find(container, item => item.type === 'button' && item.props['aria-label'] === '预览result.png').props.onClick(); await settle()
  saveResult = 'saved'
  await find(container, item => item.type === 'button' && text(item) === '保存图片').props.onClick(); await settle()
  assert.equal(calls.findLast(call => call.command === 'save_preview_image').args.handle, 'published-local-handle')
  assert.equal(calls.findLast(call => call.command === 'save_preview_image').args.name, 'result.png')
  find(container, item => item.props['aria-label'] === '关闭图片预览').props.onClick(); await settle()
  console.log('PASS: actual App published image displays a native handle and saves that handle; ordinary image save cancel/success/failure remains visible without JS bytes')
  if (filesOnly) {
    // Master-side review: a permanent receipt restored from an earlier native
    // run must reach submit_message even though attachment_snapshot has no job.
    nativeJobs.clear()
    const receipt = { fileId: 'permanent-host-file', name: 'saved.txt', mediaType: 'text/plain', sizeBytes: 1, sha256: 'digest', storedAt: 'now',
      localUpload: { ...context, instanceId: 'work', machineHostId: 'host', ownerHostEpoch: 'epoch', runtimeGeneration: 1, jobId: 'previous-run' } }
    assert.equal(app.setCurrentAttachments([receipt]), true)
    let submitted
    submitNative = args => {
      submitted = args
      const result = { instance: atHost(work), receipt: { queued: false, delivery: 'prompt' } }
      emit('aludock://operation', { operationId: args.operationId, kind: 'submit_message', connectionId: args.connectionId, instanceId: args.instanceId,
        hostEpoch: args.expectedHostEpoch, runtimeGeneration: args.expectedRuntimeGeneration, sessionId: 'old', editor: args.operationEditor, state: 'succeeded', result })
      return result
    }
    await settle()
    await find(container, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap')).props.onSubmit({ preventDefault() {} })
    await settle()
    assert.deepEqual(submitted.attachmentFileIds, ['permanent-host-file'])
    assert.equal(app.currentAttachments.length, 0)
    console.log('PASS: actual App submits permanent Host fileId with no current native source job')
  }
  if (!filesOnly) {
  // A native read cut arrives before B, while its content handoff is delayed.
  // Control cursor updates alone must not let the display fold B into pre-cut A.
  const deltaA = { instanceId: 'work', runtimeGeneration: 1, sequence: 51, eventType: 'message.delta', occurredAt: 'now', data: { messageId: 'cut-probe', block: 'text', delta: 'A' } }
  observation({ kind: 'event', event: deltaA }); await settle()
  const cutRead = { ...bootstrap, cursor: { ...cursor, sequence: 51 }, records: [], activeEvents: [structuredClone(deltaA)] }
  observation({ kind: 'facts', bootstrap: cutRead })
  observation({ kind: 'event', event: { ...deltaA, sequence: 52, data: { ...deltaA.data, delta: 'B' } } }); await settle()
  const cutText = () => text(find(container, item => item.props['data-conversation-id'] === 'live-cut-probe'))
  assert.equal(cutText(), 'AB')
  contentChange({ kind: 'checkpoint_begin', bootstrap: cutRead })
  for (const record of bootstrap.records) recordChunk(record)
  contentChange({ kind: 'checkpoint_end' }); await settle()
  assert.equal(cutText(), 'AB', 'actual facts→delta→late handoff keeps all displayed text once')
  // Rebuilt App receives retained native failures, without the original dialog promises.
  const resultEntry = () => { const region = find(container, item => item.props['aria-label'] === '当前 Work 操作结果'); return region && find(region, item => item.type === 'details') }
  assert.equal(app.currentDraft, 'F5 draft preserved')
  assert.equal(app.selectedWorkId, 'work')
  assert.ok(text(resultEntry()).includes('新建 Session没有完成'))
  assert.ok(text(resultEntry()).includes('Reload没有完成'))
  assert.ok(text(resultEntry()).includes('切换模型没有完成'))
  assert.equal(calls.filter(call => call.command === 'consume_operation').length, initialAcknowledgements, 'delivery is not acknowledgement')
  assert.equal(text(container).includes('另一项工作的分支切换未完成'), false)
  // A live initiating panel owns its error UI; the retained entry must not duplicate it.
  find(container, item => String(item.props.class ?? '').includes('alu-nav-selector-model')).props.onClick(); await settle()
  await find(container, item => item.props.id === 'cc-opt-0').props.onClick(); await settle()
  assertSameReference(resultEntry(), undefined, 'do not stack a second error surface on the open operation panel')
  assert.ok(text(container).includes('这次模型设置没有完成'))
  // User decision 2026-10-29: what the panel said is not said again after it closes.
  const panelFailure = calls.filter(call => call.command === 'set_model').at(-1).args.operationId
  assert.equal(nativeResults.has(panelFailure), false, 'the failure the panel showed is released')
  find(container, item => item.props['aria-label'] === '关闭').props.onClick(); await settle()
  assert.ok(resultEntry(), 'results kept from before the restart still have their entry')
  assert.equal(text(resultEntry()).split('切换模型没有完成').length - 1, 1, 'only the kept model failure, not the one the panel showed')
  app.selectWork('other'); await settle()
  assert.equal(app.currentDraft, 'other draft')
  assert.equal(text(resultEntry()).includes('新建 Session'), false)
  const late = { ...nativeResults.get('reload_session'), operationId: 'late-a' }
  nativeResults.set(late.operationId, late); emit('aludock://operation', late); await settle()
  assert.equal(app.selectedWorkId, 'other', 'a late failure never takes selection back')
  assert.equal(app.currentDraft, 'other draft')
  resultEntry().open = true
  await find(resultEntry(), item => item.type === 'button' && text(item) === '知道了').props.onClick(); await settle()
  assert.equal(nativeResults.has('other-failure'), false)
  assert.equal(nativeResults.has('reload_session'), true, 'another Work result is still unconsumed')
  app.selectWork('work'); await settle()
  contentSnapshot(); await settle()
  assert.equal(app.currentDraft, 'F5 draft preserved')
  assert.ok(text(container).includes('OLD SESSION MESSAGE'))
  resultEntry().open = true
  for (const button of all(resultEntry(), item => item.type === 'button' && text(item) === '知道了')) await button.props.onClick()
  await settle()
  assertSameReference(resultEntry(), undefined)
  assert.equal(nativeResults.size, 1, 'directory failure stays separate from the selected Work')
  find(container, item => item.type === 'button' && String(item.props['aria-label'] ?? '').startsWith('打开工作列表，有')).props.onClick(); await settle()
  const workList = find(container, item => item.type === 'aside' && item.props['aria-label'] === '工作列表')
  assert.deepEqual(all(workList, item => item.props.class === 'alu-instance-model').map(text), ['未选择模型', 'openai-codex/gpt-6-sol-20261001'],
    'each Work in the list shows its whole provider/model without opening it')
  const listResult = find(workList, item => item.type === 'details' && item.props['aria-label'] === '操作结果')
  assert.ok(text(listResult).includes('新建 Work没有完成')); listResult.open = true
  await find(listResult, item => item.type === 'button' && text(item) === '知道了').props.onClick(); await settle()
  assert.equal(app.selectedWorkId, 'work', 'directory result acknowledgement does not select a Work')
  assert.equal(nativeResults.size, 0)
  find(workList, item => item.props['aria-label'] === '关闭工作列表').props.onClick(); await settle()
  assert.equal(calls.some(call => ['new_session', 'reload_session', 'navigate_session'].includes(call.command)), false, 'reading/acknowledging results never replays operations')
  for (const scenario of ['send-away', 'send-switch-during-handoff', 'lost-away']) {
    const lost = scenario === 'lost-away'
    const failure = { operationId: scenario, kind: 'submit_message', connectionId: 'host', instanceId: 'work',
      hostEpoch: 'epoch', runtimeGeneration: 1, sessionId: 'old', editor: capturedBeforeF5, state: lost ? 'unknown' : 'failed',
      error: lost ? { code: 'effect_unknown', outcomeUnknown: true, message: 'fixture' } : { code: 'busy', outcomeUnknown: false, message: '这次消息没有发送，请检查后重试。' } }
    if (scenario !== 'send-switch-during-handoff') { app.selectWork('other'); await settle() }
    nativeResults.set(scenario, failure); emit('aludock://operation', failure)
    if (scenario === 'send-switch-during-handoff') app.selectWork('other') // before nextTick/frame handoff
    await settle()
    assert.equal(nativeResults.has(scenario), true, 'an unseen send failure cannot be consumed')
    assert.equal(app.selectedWorkId, 'other'); assert.equal(app.currentDraft, 'other draft')
    assertSameReference(resultEntry(), undefined)
    assert.equal(text(container).includes(lost ? '没收到结果' : '这次消息没有发送'), false, 'do not write the original send error into another Work')
    app.selectWork('work'); await settle(); contentSnapshot(); await settle()
    assert.ok(text(resultEntry()).includes(lost ? '发送消息没收到结果' : '发送消息没有完成')); resultEntry().open = true
    await find(resultEntry(), item => item.type === 'button' && text(item) === '知道了').props.onClick(); await settle()
    assert.equal(nativeResults.has(scenario), false)
    assert.equal(app.currentDraft, 'F5 draft preserved')
  }
  assert.equal(calls.filter(call => call.command === 'submit_message').length, initialSends, 'viewing failure never resends')
  const compact = find(container, item => item.type === 'textarea')
  assert.ok(compact)
  compact.props['onUpdate:modelValue']('continue typing')
  compact.selectionStart = 3; compact.selectionEnd = 8; compact.focus()
  compact.props.onCompositionstart({ type: 'compositionstart', currentTarget: compact })
  const earlierClick = find(container, item => item.type === 'button' && text(item).includes('加载更早记录'))
  earlierClick.props.onClick(); await settle()
  assert.equal(calls.filter(call => call.command === 'read_conversation_content' && call.args.intent === 'earlier').length, 1)
  contentChange({ kind: 'entry_state', entryId: 'slow-record', loading: true })
  recordChunk({ ...bootstrap.records[0], content: [{ type: 'text', text: 'OLD SESSION MESSAGE — COMPLETE BODY' }] })
  await settle()
  assert.ok(text(container).includes('COMPLETE BODY'), 'fast body completion paints while earlier history and another body are held')
  assertSameReference(find(container, item => item.type === 'textarea'), compact)
  assertSameReference(document.activeElement, compact)
  assert.deepEqual([compact.selectionStart, compact.selectionEnd], [3, 8])
  releaseHistory(); await settle()
  assert.ok(text(container).includes('EARLIER NATIVE RECORD'), 'the actual earlier button displays the native increment')
  contentChange({ kind: 'entry_state', entryId: 'slow-record', loading: false, error: '这部分内容暂时无法读取，请重试。' }); await settle()
  await find(container, item => item.type === 'button' && text(item) === '重试读取').props.onClick(); await settle()
  assert.equal(calls.at(-1).command, 'read_conversation_content')
  assert.equal(calls.at(-1).args.intent, 'retry')
  assertSameReference(find(container, item => item.type === 'textarea'), compact)
  failCatalog = true
  observation({ kind: 'status', state: 'disconnected', message: 'offline' })
  const refresh = refreshControl(container)
  await refresh.props.onClick(); await settle()
  const offlineList = find(container, item => item.type === 'aside' && item.props['aria-label'] === '工作列表')
  assert.ok(text(offlineList).includes('工作列表没有刷新'), '#313: a failed refresh is visible in the Work list')
  assert.ok(text(offlineList).includes('Other Work') || all(offlineList, item => item.props.class === 'alu-instance-link').length === 2, 'the list keeps its Works')
  assert.equal(text(offlineList).includes('暂无工作'), false)
  assertSameReference(find(container, item => item.type === 'textarea'), compact)
  assertSameReference(document.activeElement, compact)
  assert.deepEqual([compact.selectionStart, compact.selectionEnd], [3, 8])
  assert.equal(compact.props.disabled, undefined); assert.equal(compact.props.readonly, undefined)
  compact.props['onUpdate:modelValue']('still editing offline'); assert.equal(app.currentDraft, 'still editing offline')
  assert.ok(text(container).includes('OLD SESSION MESSAGE'))
  assertSameReference(find(container, item => String(item.props.class).includes('alu-recovery-notice')), undefined)
  compact.props.onCompositionend({ type: 'compositionend', currentTarget: compact })
  find(container, item => item.props['aria-label'] === '展开编辑').props.onClick(); await settle()
  const expanded = all(container, item => item.type === 'textarea').find(item => item !== compact)
  assert.ok(expanded); expanded.focus(); expanded.selectionStart = 2; expanded.selectionEnd = 6
  expanded.props.onCompositionstart({ type: 'compositionstart', currentTarget: expanded })
  contentChange({ kind: 'entry_state', entryId: 'slow-record', loading: true })
  recordChunk({ ...bootstrap.records[0], content: [{ type: 'text', text: 'OLD SESSION MESSAGE — EXPANDED BODY' }] }); await settle()
  assert.ok(text(container).includes('EXPANDED BODY'))
  assert.ok(all(container, item => item.type === 'textarea').includes(expanded))
  assertSameReference(document.activeElement, expanded); assert.deepEqual([expanded.selectionStart, expanded.selectionEnd], [2, 6])
  observation({ kind: 'facts', bootstrap: { ...bootstrap, records: [], cursor: { ...cursor, sequence: 52 } } }); await settle()
  emit('aludock://observation', { ...binding, revision: 0, update: { kind: 'event', replayToken: 'native-content', event: {
    instanceId: 'work', runtimeGeneration: 1, sequence: 53, eventType: 'message.completed', occurredAt: 'now', data: { messageId: 'native-post-cut', role: 'assistant', content: [{ type: 'text', text: 'NATIVE POST-CUT REPLAY' }] },
  } } }); await settle()
  assert.ok(text(container).includes('NATIVE POST-CUT REPLAY'), 'post-cut seed events are ordered by remote sequence, not discarded by a newer local content revision')
  assert.ok(text(container).includes('OLD SESSION MESSAGE'), 'observation facts do not retire an unproven content prefix')
  observation({ kind: 'status', state: 'connected' }); await refresh.props.onClick(); await settle()
  assert.ok(all(container, item => item.type === 'textarea').includes(expanded))
  assertSameReference(document.activeElement, expanded); assert.deepEqual([expanded.selectionStart, expanded.selectionEnd], [2, 6])
  beforeBatchFrame = frames
  const updates = [
    { revision: ++revision, update: { kind: 'status', state: 'disconnected' } },
    { revision: ++revision, update: { kind: 'status', state: 'connected' } },
  ]
  emit('aludock://observation', { ...binding, revision, deliveryId: 44, update: { kind: 'batch', updates } }); await settle()
  assert.equal(calls.filter(call => call.command === 'acknowledge_conversation_follow' && call.args.deliveryId === 44).length, 1)
  assert.ok(all(container, item => item.type === 'textarea').includes(expanded))
  assert.ok(text(container).includes('OLD SESSION MESSAGE'), 'same-domain batched rebind never clears the current surface')
  emit('aludock://observation', { ...binding, revision: 0, update: { kind: 'binding_error', state: 'content_error', message: 'cannot display content' } }); await settle()
  assert.ok(text(container).includes('对话暂时无法显示'), 'replay errors are visible even below the accepted commit revision')
  const statusEntry = find(container, item => item.type === 'details' && item.props['aria-label'] === '连接状态')
  assert.notEqual(statusEntry.open, true, 'connection/content changes do not auto-open details')
  assert.ok(text(find(statusEntry, item => item.type === 'summary')).includes('正文'), 'intervention has a short visible label, not only a dot')
  statusEntry.open = true // Native details disclosure is a deliberate user action.
  assert.ok(text(statusEntry).includes('重新读取'))
  const readsBeforeAction = calls.filter(call => call.command === 'bootstrap').length
  await find(statusEntry, item => item.type === 'button' && text(item) === '重新读取').props.onClick(); await settle()
  assert.equal(calls.filter(call => call.command === 'bootstrap').length, readsBeforeAction + 1)
  observation({ kind: 'status', state: 'identity_error' }); await settle()
  assert.ok(text(find(statusEntry, item => item.type === 'summary')).includes('身份'))
  assert.ok(find(statusEntry, item => item.type === 'button' && text(item) === '连接与配对'))
  observation({ kind: 'status', state: 'host_changed' }); await settle()
  assert.ok(find(statusEntry, item => item.type === 'button' && text(item) === '刷新状态'))

  assert.ok(text(container).includes('OLD SESSION MESSAGE')); assertSameReference(document.activeElement, expanded)
  observation({ kind: 'status', state: 'connected' }); await settle()
  const captured = app.captureSubmitDraft('host', 'work', [])
  const base = { operationId: 'new-1', kind: 'new_session', ...context, instanceId: 'work', hostEpoch: 'epoch', runtimeGeneration: 1, sessionId: 'old', editor: captured }
  for (const state of ['pending', 'unknown', 'failed']) { emit('aludock://operation', { ...base, operationId: state, state, error: { outcomeUnknown: state === 'unknown' } }); await settle(); assert.ok(text(container).includes('OLD SESSION MESSAGE')) }
  emit('aludock://operation', { ...base, operationId: 'cancelled', state: 'succeeded', result: { instance: atHost(work), cancelled: true } }); await settle()
  assert.ok(text(container).includes('OLD SESSION MESSAGE'))
  // Review regression: a newer header for the same native content must not
  // discard complete rows while the bounded seed waits.
  const oldRow = find(container, item => item.props['data-conversation-id'] === 'old-message')
  const retainedBody = text(oldRow)
  const refreshed = { ...work, name: 'Same Session refreshed' }
  const newerHeader = { ...bootstrap, instance: refreshed, cursor: { ...cursor, sequence: 60 }, records: [] }
  observation({ kind: 'snapshot', target: refreshed, bootstrap: newerHeader, contentToken: 'native-content', canLoadEarlier: false, state: 'connected' })
  await settle()
  assert.ok(text(container).includes(retainedBody), 'newer same-token header keeps the already displayed complete body before any seed')
  assertSameReference(find(container, item => item.props['data-conversation-id'] === 'old-message'), oldRow)
  assert.equal(app.works.find(item => item.id === 'work').name, 'Same Session refreshed', 'newer header control facts still advance')
  assertSameReference(document.activeElement, expanded); assert.deepEqual([expanded.selectionStart, expanded.selectionEnd], [2, 6])
  recordChunk({ ...bootstrap.records[0], recordId: 'earlier-record', entryId: 'earlier-record', content: [{ type: 'text', text: 'EARLIER NATIVE RECORD' }] })
  recordChunk({ ...bootstrap.records[0], content: [{ type: 'text', text: 'OLD SESSION MESSAGE — EXPANDED BODY' }] })
  contentChange({ kind: 'entry_state', entryId: 'old-message', loading: false, error: '这部分内容暂时无法读取，请重试。' })
  recordChunk(bootstrap.records[1])
  recordChunk({ ...bootstrap.records[0], recordId: 'seed-good', entryId: 'seed-good', content: [{ type: 'text', text: 'NEW SEED RECORD' }] })
  contentChange({ kind: 'state', canLoadEarlier: false, loading: false })
  contentChange({ kind: 'checkpoint_end' }); await settle()
  assert.ok(text(container).includes(retainedBody), 'a body-read failure after a retained header cannot erase its complete row')
  assert.ok(text(container).includes('NEW SEED RECORD'))
  assertSameReference(find(container, item => item.type === 'button' && text(item).includes('加载更早记录')), undefined, 'read-to-start remains current after an older truncated checkpoint ends')
  assertSameReference(document.activeElement, expanded); assert.deepEqual([expanded.selectionStart, expanded.selectionEnd], [2, 6])

  observation({ kind: 'snapshot', target: refreshed, bootstrap: { ...newerHeader, cursor: { ...cursor, sequence: 61 } }, contentToken: 'different-native-branch', canLoadEarlier: false, state: 'connected' })
  await settle()
  assert.equal(text(container).includes(retainedBody), false, 'a different native token retires the branch even when runtime and Session IDs match')
  observation({ kind: 'content', token: 'different-native-branch', change: { kind: 'record_chunk', entryId: 'branch-record', first: true, complete: true,
    text: JSON.stringify({ ...bootstrap.records[0], recordId: 'branch-record', entryId: 'branch-record', content: [{ type: 'text', text: 'NEW BRANCH BODY' }] }) } })
  observation({ kind: 'content', token: 'different-native-branch', change: { kind: 'checkpoint_end' } }); await settle()
  assert.ok(text(container).includes('NEW BRANCH BODY'))
  assertSameReference(find(container, item => item.type === 'button' && text(item).includes('加载更早记录')), undefined, 'a fresh native header owns the boundary even without a State before End')
  const replacement = atHost({ ...work, name: 'New Session', runtimeGeneration: 2, executor: { ...work.executor, piSessionId: 'new' } })
  observation({ kind: 'replacement_snapshot', target: replacement }); await settle()
  assert.equal(text(container).includes('OLD SESSION MESSAGE'), false, 'accepted new retires old before any read or Extension cleanup')
  assert.equal(text(container).includes('NEW BRANCH BODY'), false)
  assertSameReference(find(container, item => item.type === 'textarea'), compact)
  expanded.props['onUpdate:modelValue']('later input')
  emit('aludock://operation', { ...base, state: 'succeeded', result: { instance: replacement, cancelled: false } }); await settle()
  assert.equal(app.currentDraft, 'later input', 'event-before-reply cannot consume later input')
  observation({ kind: 'read', bootstrap }); await settle()
  assert.equal(text(container).includes('OLD SESSION MESSAGE'), false, 'late old-session read stays isolated')
  const visibleSendFailure = { ...base, operationId: 'visible-send-failure', kind: 'submit_message', runtimeGeneration: 2, sessionId: 'new', state: 'failed', error: { code: 'busy', outcomeUnknown: false, message: '当前消息没有发送，请检查后重试。' } }
  nativeResults.set(visibleSendFailure.operationId, visibleSendFailure)
  emit('aludock://operation', visibleSendFailure); await settle()
  assert.ok(text(container).includes('当前消息没有发送'))
  assert.equal(nativeResults.has(visibleSendFailure.operationId), false, 'current, still-visible inline failure can acknowledge after a frame')
  assert.equal(app.currentDraft, 'later input')
  // Review of 63b1b31: the sending button's own catch is gone after switching Works and back;
  // a lost reply that then arrives is still reported once, like any failed send.
  const visibleLostSend = { ...visibleSendFailure, operationId: 'visible-lost-send', state: 'unknown', error: { code: 'effect_unknown', outcomeUnknown: true, message: 'fixture' } }
  nativeResults.set(visibleLostSend.operationId, visibleLostSend)
  emit('aludock://operation', visibleLostSend); await settle()
  assert.ok(text(container).includes('连接中断，没收到结果'), 'a lost send reply arriving on its own Work is shown')
  assert.equal(nativeResults.has(visibleLostSend.operationId), false, 'once shown, it is acknowledged like a failed send')
  assert.equal(app.currentDraft, 'later input')
  assert.ok(all(container, item => item.type === 'textarea').includes(expanded))
  // User-reported Queue order: retrieve 1/2/3 before the current draft, together
  // with attachments, in one edit. Both existing event orders use this result.
  const currentWork = JSON.parse(JSON.stringify(app.selectedWork))
  const queueItem = id => ({ queueItemId: id, delivery: 'followUp', text: `text-${id}`, attachments: [], imageCount: 0, acceptedAt: '2026-09-19' })
  const queueAttachment = { fileId: '24077798-dfe5-41e8-9b6c-5216f492c180', name: 'queued.png', mediaType: 'image/png', sizeBytes: 68, sha256: 'a'.repeat(64), storedAt: '2026-09-19T00:00:00Z' }
  const currentAttachment = { ...queueAttachment, fileId: 'fdc6b4d2-4121-40c3-85cf-d82a0040503b', name: 'current.png' }
  let remoteSequence = 100
  for (const ordering of ['receipt-first', 'event-first']) {
    const oldId = `${ordering}-old`, newId = `${ordering}-new`
    const queueWork = { ...currentWork, pending: { steering: 0, followUp: 3, total: 3 }, updatedAt: '2026-09-19' }
    const restored = [{ ...queueItem(oldId), text: 'queued 1', attachments: [queueAttachment] },
      { ...queueItem(`${oldId}-2`), text: 'queued 2' }, { ...queueItem(`${oldId}-3`), text: 'queued 3', imageCount: 1 }]
    const oldIds = restored.map(item => item.queueItemId)
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: queueWork, cursor: { ...cursor, runtimeGeneration: 2, sequence: remoteSequence }, records: [], activeEvents: [], queue: restored }, contentToken: `queue-${ordering}`, state: 'connected' })
    observation({ kind: 'content', token: `queue-${ordering}`, change: { kind: 'checkpoint_end' } })
    compact.props['onUpdate:modelValue']('original editor')
    app.setCurrentAttachments([currentAttachment])
    await settle()
    let resolveQueue, capturedQueue
    dequeueNative = args => { capturedQueue = args; return new Promise(resolve => { resolveQueue = resolve }) }
    const queueButton = find(container, item => item.type === 'button' && item.props.title === '取回 Queue（Alt+↑）')
    assert.ok(queueButton)
    const queueAwait = queueButton.props.onClick()
    await settle()
    assert.equal(capturedQueue.operationEditor, null, 'retrieval does not capture the editor before dispatch')
    if (ordering === 'receipt-first') {
      app.selectWork('other'); await settle()
      assert.equal(find(container, item => item.props.class === 'alu-send-btn').props.disabled, false, 'A retrieving Queue does not block sending to B')
      app.selectWork('work'); await settle()
      observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: queueWork, cursor: { ...cursor, runtimeGeneration: 2, sequence: remoteSequence }, records: [], activeEvents: [], queue: restored }, contentToken: `queue-${ordering}`, state: 'connected' })
      observation({ kind: 'content', token: `queue-${ordering}`, change: { kind: 'checkpoint_end' } })
      await settle()
    }
    const result = { instance: atHost({ ...queueWork, pending: { steering: 0, followUp: 0, total: 0 } }), receipt: { instanceId: 'work', restored } }
    const receipt = { ...base, operationId: capturedQueue.operationId, kind: 'dequeue_messages', runtimeGeneration: 2, sessionId: '', editor: capturedQueue.operationEditor, state: 'succeeded', result }
    const deliverReceipt = () => { restoredImageCount = 1; nativeResults.set(receipt.operationId, receipt); emit('aludock://operation', receipt) }
    const event = (eventType, data) => observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: '2026-09-20T00:00:00Z', eventType, data } })
    if (ordering === 'receipt-first') deliverReceipt()
    else event('queue.cleared', { reason: 'dequeued', queueItemIds: oldIds, steering: 0, followUp: 1, total: 1 })
    event('message.queued', { ...queueItem(newId), images: [] })
    if (ordering === 'receipt-first') event('queue.cleared', { reason: 'dequeued', queueItemIds: oldIds, steering: 0, followUp: 1, total: 1 })
    else {
      compact.props['onUpdate:modelValue']('current editor at success')
      consumeFailures.add(receipt.operationId)
      deliverReceipt()
    }
    event('message.completed', { messageId: ordering, role: 'assistant', content: [{ type: 'text', text: `visible-${ordering}` }] })
    resolveQueue(result); await queueAwait; await settle()
    emit('aludock://operation', receipt); await settle()
    const queuePreview = find(container, item => String(item.props.class).includes('alu-queue-preview'))
    assert.equal(text(queuePreview), `text-${newId}`, 'a receipt never clears later Queue items')
    assert.ok(text(container).includes(`visible-${ordering}`), 'Queue result acceptance never advances past an undisplayed conversation event')
    const expectedDraft = ordering === 'receipt-first' ? 'queued 1\n\nqueued 2\n\nqueued 3\n\noriginal editor' : 'queued 1\n\nqueued 2\n\nqueued 3\n\ncurrent editor at success'
    assert.equal(app.currentDraft, expectedDraft, 'retrieved order precedes the editor contents at success')
    assert.deepEqual(app.currentAttachments.map(item => item.fileId), [currentAttachment.fileId, queueAttachment.fileId])
    assert.ok(text(container).includes('queued.png') && text(container).includes('current.png'))
    assert.ok(text(container).includes('已取回 1 个附件'))
    assertSameReference(find(container, item => item.type === 'button' && text(item) === '追加到编辑器'), undefined, 'retrieval completes without a second editing action')
    if (ordering === 'event-first') {
      assert.equal(nativeResults.has(receipt.operationId), true)
      const retry = find(container, item => item.type === 'button' && text(item) === '重试关闭')
      assert.ok(retry, 'existing acknowledgement retry does not repeat retrieval or insertion')
      const dequeues = calls.filter(call => call.command === 'dequeue_messages').length
      emit('aludock://operation', receipt); await settle()
      consumeFailures.delete(receipt.operationId)
      await retry.props.onClick(); await settle()
      assert.equal(nativeResults.has(receipt.operationId), false)
      assert.equal(calls.filter(call => call.command === 'consume_operation' && call.args.operationId === receipt.operationId).length, 2)
      assert.equal(calls.filter(call => call.command === 'dequeue_messages').length, dequeues)
      assert.equal(app.currentDraft, expectedDraft)
    }
    app.setCurrentAttachments([])
    restoredImageCount = 0
    remoteSequence += 10
  }
  // A click/await result is not the draft claimant. The operation event is, even
  // if the originating view moves to another Work while native execution runs.
  for (const operationId of ['unknown', 'pending']) emit('aludock://operation', { ...base, operationId, state: 'succeeded', result: { instance: atHost(currentWork), cancelled: true } })
  await settle()
  // User report: expanded send succeeds before the native draft-clear event, but the dialog stays open.
  const expandedEditor = () => find(container, item => item.type === 'textarea' && item.props.class === 'ui-dialog-composer-editor')
  for (const outcome of ['receipt-first', 'event-first', 'failed', 'edited']) {
    if (!expandedEditor()) { find(container, item => item.props['aria-label'] === '展开编辑').props.onClick(); await settle() }
    expandedEditor().props['onUpdate:modelValue']('expanded original')
    await settle()
    let submitted, resolveExpanded, rejectExpanded
    submitNative = args => { submitted = args; return new Promise((resolve, reject) => { resolveExpanded = resolve; rejectExpanded = reject }) }
    const footer = find(container, item => String(item.props.class ?? '').includes('ui-dialog-composer-footer'))
    const sendingExpanded = find(footer, item => item.type === 'button' && text(item) === '发送').props.onClick()
    await settle()
    const result = { receipt: { queued: true, delivery: 'followUp' }, instance: atHost(currentWork) }
    const operation = { ...base, operationId: submitted.operationId, kind: 'submit_message', runtimeGeneration: 2, sessionId: 'new', editor: submitted.operationEditor, state: 'succeeded', result }
    if (outcome === 'edited') expandedEditor().props['onUpdate:modelValue']('next unsent message')
    if (outcome === 'event-first') { nativeResults.set(operation.operationId, operation); emit('aludock://operation', operation); await settle() }
    if (outcome === 'failed') rejectExpanded({ code: 'busy', message: '消息未发送，请重试。' })
    else resolveExpanded(result)
    await sendingExpanded; await settle()
    assert.equal(!!expandedEditor(), outcome === 'failed' || outcome === 'edited', 'successful expanded send closes promptly, but failure or later input keeps the editor open')
    if (outcome === 'receipt-first') assert.equal(app.currentDraft, 'expanded original', 'closing the surface does not take over native draft cleanup')
    if (outcome !== 'failed' && outcome !== 'event-first') { nativeResults.set(operation.operationId, operation); emit('aludock://operation', operation); await settle() }
    assert.equal(app.currentDraft, outcome === 'edited' ? 'next unsent message' : outcome === 'failed' ? 'expanded original' : '')
    if (expandedEditor()) {
      const dialog = find(container, item => String(item.props.class ?? '').includes('ui-dialog-box-composer'))
      find(dialog, item => item.props['aria-label'] === '关闭').props.onClick(); await settle()
    }
  }
  compact.props['onUpdate:modelValue']('send original')
  let resolveSend, capturedSend
  submitNative = args => { capturedSend = args; return new Promise(resolve => { resolveSend = resolve }) }
  const sendForm = find(container, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap'))
  const sending = sendForm.props.onSubmit({ preventDefault() {} })
  await settle()
  assert.equal(capturedSend.operationEditor.text, capturedSend.message)
  assert.equal(capturedSend.expectedRuntimeGeneration, 2)
  compact.props['onUpdate:modelValue']('send changed later')
  app.selectWork('other'); await settle()
  assert.equal(find(container, item => item.props.class === 'alu-send-btn').props.disabled, false, 'A pending send does not block sending to B')
  submitNative = async args => {
    assert.equal(args.instanceId, 'other')
    assert.equal(args.message, 'other draft')
    throw { code: 'busy', message: 'B 的消息未发送，请重试。' }
  }
  await find(container, item => item.type === 'form' && item.props.class === 'alu-input-wrap').props.onSubmit({ preventDefault() {} })
  const sendResult = { receipt: { queued: false, delivery: 'prompt' }, instance: atHost(currentWork) }
  const sentOperation = { ...base, operationId: capturedSend.operationId, kind: 'submit_message', runtimeGeneration: 2, sessionId: 'new', editor: capturedSend.operationEditor, state: 'succeeded', result: sendResult }
  consumeFailures.add(sentOperation.operationId); nativeResults.set(sentOperation.operationId, sentOperation)
  emit('aludock://operation', sentOperation); resolveSend(sendResult); await sending; await settle()
  assert.equal(app.selectedWorkId, 'other'); assert.equal(app.currentDraft, 'other draft')
  app.selectWork('work'); await settle()
  assert.equal(app.currentDraft, 'send changed later', 'late native send cannot clear a later revision in the original editor')
  assert.ok(text(container).includes('操作已完成，本机保存或确认尚未完成'), 'automatic success acknowledgement failure is visible on the original Work without implying an unknown operation outcome')
  assertSameReference(find(container, item => item.type === 'button' && text(item) === '追加到编辑器'), undefined, 'a send result has no returned text to append')
  compact.props['onUpdate:modelValue']('edited after automatic claim')
  const sendCount = calls.filter(call => call.command === 'submit_message').length
  emit('aludock://operation', sentOperation); await settle()
  consumeFailures.delete(sentOperation.operationId)
  await find(container, item => item.type === 'button' && text(item) === '重试关闭').props.onClick(); await settle()
  assert.equal(app.currentDraft, 'edited after automatic claim')
  assert.equal(nativeResults.has(sentOperation.operationId), false)
  assert.equal(calls.filter(call => call.command === 'consume_operation' && call.args.operationId === sentOperation.operationId).length, 2)
  assert.equal(calls.filter(call => call.command === 'submit_message').length, sendCount)
  // A Model reply the Host wrote while the Work was idle arrives after the run that
  // started next, in the same millisecond. Event order, not time, decides, so the
  // late reply cannot put the Work back to idle and hide Abort for that run.
  {
    const moment = '2026-10-08T00:00:00.000Z'
    const idleWork = { ...JSON.parse(JSON.stringify(app.selectedWork)), execution: 'idle', updatedAt: moment }
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: idleWork, cursor: { ...cursor, runtimeGeneration: 2, sequence: ++remoteSequence }, records: [], activeEvents: [], queue: [] }, contentToken: 'late-model-reply', state: 'connected' })
    observation({ kind: 'content', token: 'late-model-reply', change: { kind: 'checkpoint_end' } }); await settle()
    const modelReply = atHost(idleWork)
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: moment, eventType: 'run.started', data: {} } }); await settle()
    emit('aludock://operation', { ...base, operationId: 'late-model-reply', kind: 'set_model', runtimeGeneration: 2, sessionId: 'new', editor: null, state: 'succeeded', result: modelReply }); await settle()
    assert.equal(app.selectedWork.execution, 'running', 'the late reply does not put the running Work back to idle')
    const abort = find(container, item => item.type === 'button' && String(item.props.class).includes('alu-stop-run'))
    assert.equal(abort !== undefined && abort.props.disabled === false, true, 'Abort stays available for the running Work')
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: moment, eventType: 'run.settled', data: { result: 'succeeded' } } }); await settle()
    remoteSequence += 10
  }
  console.log('PASS: a late reply in the same millisecond keeps the running Work and its Abort control')
  // User report 2026-10-29: after starting a compaction, leaving and coming back showed
  // '压缩上下文没收到结果' twice and asked to acknowledge it, although the conversation
  // already said the compaction was done. Whether it compacted is the conversation's to say.
  {
    const startCompaction = async () => {
      find(container, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
      const palette = find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心')
      await find(palette, item => item.type === 'button' && String(item.props.class).includes('cmd-palette-item') && text(item).includes('Compact Context')).props.onClick(); await settle()
      await find(container, item => item.type === 'button' && text(item) === '开始压缩').props.onClick(); await settle()
    }
    // The core reports the result first, then the call rejects with the same error, naming its operation.
    const answer = (args, state, reason) => {
      const error = { ...reason, operationId: args.operationId }
      const operation = { ...base, operationId: args.operationId, kind: 'compact_session', runtimeGeneration: 2, sessionId: '', editor: null, state, error }
      nativeResults.set(operation.operationId, operation); emit('aludock://operation', operation)
      throw error
    }
    let lostId
    compactNative = args => { lostId = args.operationId; return answer(args, 'unknown', { code: 'effect_unknown', outcomeUnknown: true, message: '操作中断，没收到结果。' }) }
    await startCompaction()
    assert.equal(text(container).includes('没收到结果'), false, 'a lost compaction reply is told nowhere')
    assert.equal(nativeResults.has(lostId), false, 'nothing is left waiting for 知道了')
    const refused = '这次压缩没有开始，请稍后重试。'
    compactNative = args => answer(args, 'failed', { code: 'busy', outcomeUnknown: false, message: refused })
    await startCompaction()
    assert.equal(text(container).split(refused).length - 1, 1, 'a refused compaction is said once, above the composer')
    assert.equal(text(container).includes('压缩上下文没有完成'), false, 'with no Work result entry repeating it')
    compactNative = undefined
    // A later compaction in the conversation replaces that line.
    for (const eventType of ['compaction.started', 'compaction.completed']) {
      observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: 'now', eventType, data: { reason: 'manual', aborted: false, willRetry: false } } })
    }
    // The real Host follows the completion notice with its authoritative state.
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: 'now', eventType: 'instance.state_changed',
      data: { reason: 'compaction_completed', lifecycle: 'active', execution: 'idle', compacting: false, lastRun: 'succeeded', pending: { steering: 0, followUp: 0, total: 0 } } } })
    await settle()
    remoteSequence += 10
  }
  console.log('PASS: a lost compaction reply is not told; a refused compaction is told once')
  // #326: Abort takes the waiting Queue back in the same native call and inserts it like retrieval.
  // #357: the abort control only exists while the Work is running.
  {
    assert.equal(app.selectedWork.execution === 'running', false)
    assertSameReference(find(container, item => item.type === 'button' && String(item.props.class).includes('alu-stop-run')), undefined, 'an idle Work shows no abort control')
    // 2026-11-17: a reconnect during pre-prompt auto-compaction has only the
    // current snapshot, not the earlier compaction.started conversation notice.
    const abortWork = { ...JSON.parse(JSON.stringify(app.selectedWork)), execution: 'running', compacting: true, pending: { steering: 0, followUp: 2, total: 2 } }
    const restored = [{ ...queueItem('abort-1'), text: 'queued a' }, { ...queueItem('abort-2'), text: 'queued b' }]
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: abortWork, cursor: { ...cursor, runtimeGeneration: 2, sequence: remoteSequence }, records: [], activeEvents: [], queue: restored }, contentToken: 'abort-queue', state: 'connected' })
    observation({ kind: 'content', token: 'abort-queue', change: { kind: 'checkpoint_end' } })
    compact.props['onUpdate:modelValue']('original send waiting for compaction')
    let originalArgs, resolveOriginalSend
    submitNative = args => { originalArgs = args; return new Promise(resolve => { resolveOriginalSend = resolve }) }
    const originalSending = find(container, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap')).props.onSubmit({ preventDefault() {} })
    await settle()
    const preparingSend = { ...base, operationId: originalArgs.operationId, kind: 'submit_message', runtimeGeneration: 2, sessionId: 'new', editor: originalArgs.operationEditor, state: 'pending' }
    nativeResults.set(preparingSend.operationId, preparingSend); emit('aludock://operation', preparingSend)
    compact.props['onUpdate:modelValue']('editor at abort')
    // A lost compaction reply leaves no refresh-to-confirm action, and Abort stays usable.
    const unconfirmedCompaction = { ...base, operationId: 'unconfirmed-compaction', kind: 'compact_session', runtimeGeneration: 2, sessionId: '', editor: null, state: 'unknown', error: { message: '压缩结果尚未确认。', outcomeUnknown: true } }
    emit('aludock://operation', unconfirmedCompaction)
    await settle()
    assertSameReference(find(container, item => item.type === 'button' && /刷新.*确认/.test(text(item))), undefined, 'no refresh-to-confirm action')
    const abortButton = find(container, item => item.type === 'button' && String(item.props.class).includes('alu-stop-run'))
    assert.equal(abortButton.props.disabled, false, 'a pending send or lost reply elsewhere does not disable Abort')
    assert.equal(text(abortButton).includes('压缩中'), true, 'the current compaction is visible after reconnect without its earlier start event')
    const dequeues = calls.filter(call => call.command === 'dequeue_messages').length
    let resolveAbort, abortArgs
    abortNative = args => { abortArgs = args; return new Promise(resolve => { resolveAbort = resolve }) }
    const pendingAbort = abortButton.props.onClick(); await settle()
    assert.equal(abortArgs.operationEditor, null, 'Abort does not capture the editor before dispatch')
    // The Host publishes what Abort did on the Work's live events, then replies.
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: 'now', eventType: 'queue.cleared',
      data: { reason: 'dequeued', queueItemIds: restored.map(item => item.queueItemId), steering: 0, followUp: 2, total: 2 } } })
    // Pi can record cancellation while a preparation extension still finishes.
    // A successful stop request must not pretend that this ongoing step is idle.
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: 'now', eventType: 'compaction.completed', data: { reason: 'threshold', aborted: true, willRetry: false } } })
    const result = { instance: atHost({ ...abortWork, execution: 'running', compacting: false, pending: { steering: 0, followUp: 0, total: 0 } }), receipt: { instanceId: 'work', restored, inFlight: [] } }
    const receipt = { ...base, operationId: abortArgs.operationId, kind: 'abort_run', runtimeGeneration: 2, sessionId: '', editor: null, state: 'succeeded', result }
    nativeResults.set(receipt.operationId, receipt); emit('aludock://operation', receipt)
    resolveAbort(result); await pendingAbort; await settle()
    assert.equal(app.currentDraft, 'queued a\n\nqueued b\n\neditor at abort', 'returned messages precede the editor text')
    assert.equal(calls.filter(call => call.command === 'dequeue_messages').length, dequeues, 'Abort needs no separate Queue retrieval')
    assert.equal(app.selectedWork.execution, 'running', 'an acknowledgement does not invent an idle runtime')
    assert.equal(text(container).includes('中止请求已送达'), true, 'the control reports requested cancellation while preparation remains active')
    assert.equal(text(container).includes('2 条排队消息已放回输入框'), true)
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: ++remoteSequence, occurredAt: 'now', eventType: 'run.settled', data: { result: 'aborted' } } }); await settle()
    assertSameReference(find(container, item => item.type === 'button' && String(item.props.class).includes('alu-stop-run')), undefined, 'the abort control leaves only when the run actually settles')
    // Follow can deliver settlement before the original send's successful reply.
    const originalAccepted = { ...preparingSend, state: 'succeeded', result: { receipt: { queued: false, delivery: 'prompt' }, instance: result.instance } }
    nativeResults.set(originalAccepted.operationId, originalAccepted); emit('aludock://operation', originalAccepted)
    resolveOriginalSend(originalAccepted.result); await originalSending; await settle()
    assert.equal(app.currentDraft, 'queued a\n\nqueued b\n\neditor at abort', 'a late original send receipt cannot erase the new draft or returned Queue')
    assertSameReference(find(container, item => String(item.props.class).includes('alu-agent-activity-spinner')), undefined, 'a late send acknowledgement does not restart a settled turn')
    emit('aludock://operation', { ...unconfirmedCompaction, state: 'succeeded', error: undefined, result: { instance: result.instance } })
    compact.props['onUpdate:modelValue']('later input')
    remoteSequence += 10
    await settle()
  }
  console.log('PASS: Queue insertion and automatic send success / failed confirmation / retry acknowledgement only / Abort returns the Queue in one call')
  // A lost New Work or Stop reply leaves no standing notice in the Work list or the command center.
  {
    const bootstraps = () => calls.filter(call => call.command === 'bootstrap').length
    emit('aludock://operation', { ...base, operationId: 'unconfirmed-create', kind: 'create_work', instanceId: 'global', runtimeGeneration: 0, sessionId: '', editor: null, state: 'unknown', error: { message: '新建结果尚未确认。', outcomeUnknown: true } })
    emit('aludock://operation', { ...base, operationId: 'unconfirmed-stop', kind: 'stop_work', runtimeGeneration: 2, sessionId: '', editor: null, state: 'unknown', error: { message: '停止结果尚未确认。', outcomeUnknown: true } })
    await settle()
    const workList = find(container, item => item.type === 'aside' && item.props['aria-label'] === '工作列表')
    assert.equal(/确认|不要重复/.test(text(workList)), false, 'the Work list keeps no unconfirmed notice')
    find(container, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
    const controlDialog = find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心')
    assertSameReference(find(controlDialog, item => item.type === 'button' && /刷新.*确认/.test(text(item))), undefined, 'the command center has no refresh-to-confirm action')
    controlDialog.parent.props.onKeydown({ key: 'Escape', isComposing: false, preventDefault() {}, stopPropagation() {} }); await settle()
    assertSameReference(find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心'), undefined)
    // #358: without a toolbar refresh button, the palette's 刷新状态 is the refresh entry and closes the palette.
    find(container, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
    const beforePaletteRefresh = bootstraps()
    const paletteDialog = find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心')
    await find(paletteDialog, item => item.type === 'button' && String(item.props.class).includes('cmd-palette-item') && text(item).includes('刷新状态')).props.onClick(); await settle()
    assert.equal(bootstraps(), beforePaletteRefresh + 1, 'the palette entry refreshes the Work list and current Work')
    assertSameReference(find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心'), undefined, 'the palette closes after refresh')
    assertSameReference(find(container, item => item.type === 'button' && item.props.title === '刷新'), undefined, 'no standalone refresh button remains')
  }
  // Review P2: action feedback belongs to its initiating Work, including a
  // failure delivered after selection changes. Native failures stay retained.
  for (const timing of ['failed-before-switch', 'failed-after-switch']) {
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: { ...JSON.parse(JSON.stringify(app.selectedWork)), execution: 'running', pending: { steering: 0, followUp: 0, total: 0 } }, cursor: { ...cursor, runtimeGeneration: 2, sequence: 180 }, records: [], activeEvents: [], queue: [] }, contentToken: `abort-${timing}`, state: 'connected' })
    await settle()
    let rejectAbort, abortArgs
    abortNative = args => { abortArgs = args; return new Promise((_resolve, reject) => { rejectAbort = reject }) }
    const abort = find(container, item => item.type === 'button' && String(item.props.class).includes('alu-stop-run'))
    assert.equal(abort.props.disabled, false)
    const pendingAbort = abort.props.onClick(); await settle()
    if (timing === 'failed-after-switch') { app.selectWork('other'); await settle() }
    const failure = { code: 'busy', message: 'A 的中止未完成，请重试。' }
    const failedOperation = { ...base, operationId: abortArgs.operationId, kind: 'abort_run', runtimeGeneration: 2, sessionId: 'new', editor: abortArgs.operationEditor, state: 'failed', error: failure }
    nativeResults.set(failedOperation.operationId, failedOperation); emit('aludock://operation', failedOperation)
    rejectAbort(failure); await pendingAbort; await settle()
    const composerError = () => find(container, item => String(item.props.class).includes('alu-composer-error'))
    if (timing === 'failed-before-switch') {
      assert.ok(text(composerError()).includes('A 的中止未完成'))
      app.selectWork('other'); await settle()
    }
    assert.equal(Boolean(composerError() && text(composerError()).includes('A 的中止未完成')), false, `${timing}: A action feedback must not enter B's input`)
    assert.equal(nativeResults.has(failedOperation.operationId), true, 'hiding old surface feedback never acknowledges its native result')
    app.selectWork('work'); await settle()
  }
  console.log('PASS: Work action feedback / failure before and after changing Work / native result remains unconsumed')
  // #316: a late download failure stays with the Work whose file panel started it.
  let rejectDownload
  downloadNative = () => new Promise((_resolve, reject) => { rejectDownload = reject })
  const deliveryTray = () => find(container, item => item.props['aria-labelledby'] === 'delivery-tray-title')
  find(container, item => item.props['aria-label'] === '打开文件列表').props.onClick(); await settle()
  {
    const files = [{ deliveryRef: 'note', name: '说明.md', sizeBytes: 8 }, { deliveryRef: 'log', name: '日志.txt', sizeBytes: 7 }]
    deliveryListNative = async () => files
    let finishLog
    deliveryPreviewNative = args => args.deliverable.deliveryRef === 'note'
      ? new TextEncoder().encode('# 交付').buffer
      : new Promise(resolve => { finishLog = () => resolve(new TextEncoder().encode('old log').buffer) })
    const refresh = () => find(deliveryTray(), item => item.props['aria-label'] === '刷新当前 Work 的文件').props.onClick()
    const preview = name => find(deliveryTray(), item => item.props['aria-label'] === `预览 ${name}`)
    refresh(); await settle()
    assert.ok(preview('说明.md'), 'a delivered Markdown document opens without saving it first')
    preview('说明.md').props.onClick(); await settle()
    assert.ok(text(container).includes('# 交付'))
    find(container, item => item.props['aria-label'] === '关闭文件预览').props.onClick(); await settle()
    assert.equal(deliveryTray().props['aria-hidden'], false)
    assert.ok(find(deliveryTray(), item => item.props['aria-label'] === '下载 说明.md'), 'preview does not mark the file downloaded')
    preview('日志.txt').props.onClick(); await settle()
    app.selectWork('other'); await settle()
    finishLog(); await settle()
    assert.ok(!text(container).includes('old log'), 'a late preview stays out of the next Work')
    deliveryListNative = undefined
    app.selectWork('work'); await settle()
    console.log('PASS: preview a delivered file in the App, return to the pending list, and switch Work during another read')
  }
  find(deliveryTray(), item => item.props['aria-label'] === '下载 report.pdf').props.onClick(); await settle()
  app.selectWork('other'); await settle()
  rejectDownload({ code: 'io_error', message: '保存位置暂时不可用，请重试。' }); await settle()
  assert.equal(text(deliveryTray()).includes('没有下载完成'), false, "A's late failure does not appear in B's file panel")
  app.selectWork('work'); await settle()
  assert.ok(text(deliveryTray()).includes('“report.pdf”没有下载完成。'), 'returning to A shows which file failed')
  // 2026-09-30 review: a retained download failure must not hide a later file-list failure.
  deliveryListNative = async () => { throw { code: 'deliverable_list_failed', message: '暂时无法读取文件列表，请重试。' } }
  find(deliveryTray(), item => item.props['aria-label'] === '刷新当前 Work 的文件').props.onClick(); await settle()
  assert.ok(text(deliveryTray()).includes('暂时无法读取文件列表'), 'the failed list refresh is visible beside the retained download failure')
  assert.ok(text(deliveryTray()).includes('“report.pdf”没有下载完成。'), 'reading the list does not erase the original file failure')
  deliveryListNative = undefined
  find(deliveryTray(), item => item.props['aria-label'] === '关闭文件列表' && item.type === 'button' && !String(item.props.class ?? '').includes('scrim')).props.onClick(); await settle()
  // #316: leaving a running Work for a stopped one releases the old observation; the Work itself keeps running.
  const followedBeforeLeaving = { ...binding }
  const stopsBeforeLeaving = calls.filter(call => call.command === 'stop_work' || call.command === 'abort_run').length
  const hostDiagnostic = 'Previous runtime owner release was not confirmed; this instance cannot be reopened'
  extraListed = [{ ...otherWork, id: 'stopped-work', lifecycle: 'stopped', execution: 'idle', ownerHostEpoch: undefined, lastError: hostDiagnostic }]
  await app.refreshWorksQuietly(); await settle()
  app.selectWork('stopped-work'); await settle()
  // #313: the Host's engineering wording stays behind “查看详情” and can be copied; the sentence shown first is ours.
  {
    const stateCard = find(container, item => item.props.class === 'alu-work-state-card')
    assert.ok(text(find(stateCard, item => item.props.class === 'alu-work-state-message')).includes('这是一个已经结束的历史 Work'), 'the stopped Work page leads with our own sentence')
    const details = find(stateCard, item => item.type === 'details')
    assert.ok(details, 'the Host diagnostic has a “查看详情” fold')
    assert.equal(text(find(details, item => item.type === 'summary')), '查看详情')
    assert.equal(text(find(details, item => item.type === 'pre')), hostDiagnostic, 'the Host diagnostic is only inside the details')
    assert.equal(text(stateCard).split(hostDiagnostic).length - 1, 1, 'the diagnostic is not repeated outside the details')
    let copied = ''
    navigator.clipboard = { writeText: async value => { copied = value } }
    await find(details, item => item.type === 'button').props.onClick(); await settle()
    assert.equal(copied, hostDiagnostic, 'copying the diagnostic copies the original Host wording')
    assert.equal(text(find(details, item => item.type === 'button')), '诊断信息已复制')
    delete navigator.clipboard
  }
  assert.ok(calls.some(call => call.command === 'stop_conversation_follow' && call.args.instanceId === 'work' && call.args.subscriptionId === followedBeforeLeaving.subscriptionId), 'the running Work is no longer followed from a stopped Work page')
  assert.equal(calls.filter(call => call.command === 'stop_work' || call.command === 'abort_run').length, stopsBeforeLeaving, 'leaving does not stop or abort the Work')
  app.selectWork('work'); await settle()
  assert.equal(binding.instanceId, 'work')
  assert.notEqual(binding.subscriptionId, followedBeforeLeaving.subscriptionId, 'returning follows the Work again')
  extraListed = []; await app.refreshWorksQuietly(); await settle()
  // Child Works use the existing work list and conversation entry.
  extraListed = [{ ...otherWork, id: 'native-child', parentId: 'work', displayName: 'Native reviewer' }]
  await app.refreshWorksQuietly(); await settle()
  const childRow = find(container, item => String(item.props.class ?? '').includes('is-child') && text(item).includes('Native reviewer'))
  assert.ok(childRow, 'the child is an indented row in the existing list')
  const siblings = childRow.parent.children.filter(item => String(item.props.class ?? '').includes('alu-instance-row'))
  assert.ok(text(siblings[siblings.indexOf(childRow) - 1]).includes('Work'), 'the child follows its parent')
  assert.equal(find(container, item => String(item.props.class ?? '').includes('collaboration-panel')), undefined, 'there is no second message panel')
  extraListed = [{ ...otherWork, id: 'native-child', parentId: 'retired-parent', displayName: 'Native reviewer', lifecycle: 'stopping', execution: 'failed', reopenable: false }]
  await app.refreshWorksQuietly(); await settle()
  const orphan = find(container, item => String(item.props.class ?? '').includes('is-child') && text(item).includes('Native reviewer'))
  assert.ok(orphan, 'a child whose cleanup failed remains visible after its parent disappears')
  assert.ok(text(orphan).includes('仍可查看或停止这个子 Work'))
  assert.ok(find(orphan, item => item.type === 'button' && text(item) === '停止'), 'the remaining child has a cleanup control')
  extraListed = []; await app.refreshWorksQuietly(); await settle()
  assert.equal(find(container, item => String(item.props.class ?? '').includes('is-child') && text(item).includes('Native reviewer')), undefined, 'a retired child disappears with the Host list update')
  // #313: when updates for the current Work cannot start or stop arriving, the page says so; nothing claims to retry.
  {
    const followNotice = () => find(container, item => item.props.class === 'alu-follow-failed')
    const statusDetails = () => text(find(container, item => item.type === 'details' && item.props['aria-label'] === '连接状态'))
    const liveWork = JSON.parse(JSON.stringify(app.selectedWork))
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: liveWork, cursor: { ...cursor, runtimeGeneration: liveWork.runtimeGeneration, sequence: 900 }, records: [], activeEvents: [], queue: [] }, contentToken: 'follow-failure', state: 'connected' })
    const record = { ...bootstrap.records[0], recordId: 'follow-record', entryId: 'follow-record', content: [{ type: 'text', text: 'FOLLOWED MESSAGE' }] }
    observation({ kind: 'content', token: 'follow-failure', change: { kind: 'record_chunk', entryId: record.entryId, text: JSON.stringify(record), first: true, complete: true } })
    observation({ kind: 'content', token: 'follow-failure', change: { kind: 'checkpoint_end' } }); await settle()
    assert.ok(text(container).includes('FOLLOWED MESSAGE'))
    failFollowStart = true
    await refreshControl(container).props.onClick(); await settle()
    failFollowStart = false
    assert.ok(text(container).includes('FOLLOWED MESSAGE'), 'the conversation stays on screen')
    assert.ok(followNotice() && text(followNotice()).includes('暂时连不上这项工作'), 'a failed start is shown over the existing conversation')
    assert.ok(statusDetails().includes('客户端不会自动重试'), 'the status no longer says it reconnects by itself')
    assert.equal(statusDetails().includes('客户端会自动重连'), false)
    const followsBefore = calls.filter(call => call.command === 'start_conversation_follow').length
    find(followNotice(), item => item.type === 'button').props.onClick(); await settle()
    assert.equal(calls.filter(call => call.command === 'start_conversation_follow').length, followsBefore + 1, 'reconnect starts following again')
    observation({ kind: 'status', state: 'connected' }); await settle()
    assertSameReference(followNotice(), undefined)
    failAck = true
    emit('aludock://observation', { ...binding, revision: ++revision, deliveryId: 1, update: { kind: 'status', state: 'connected' } }); await settle()
    failAck = false
    assert.ok(followNotice() && text(followNotice()).includes('更新确认没有送达'), 'a failed acknowledgement, after which no updates arrive, is shown')
    find(followNotice(), item => item.type === 'button').props.onClick(); await settle()
    observation({ kind: 'status', state: 'connected' }); await settle()
    assertSameReference(followNotice(), undefined)
  }
  // #313: a slow Model change says what it is doing while the choices are disabled.
  {
    let finishModel
    modelNative = () => new Promise(resolve => { finishModel = resolve })
    find(container, item => String(item.props.class ?? '').includes('alu-nav-selector-model')).props.onClick(); await settle()
    const modelDialog = find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '选择 Model')
    find(modelDialog, item => item.type === 'button' && text(item).includes('fixture/model')).props.onClick(); await settle()
    assert.ok(text(modelDialog).includes('正在切换 Model 到 fixture/model'), 'the pending change is named')
    finishModel(JSON.parse(JSON.stringify(app.selectedWork))); await settle()
    modelNative = undefined
    assertSameReference(find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '选择 Model'), undefined)
  }
  // The switch follows the selected Work, not our request or the ordinary Thinking preference.
  {
    const original = JSON.parse(JSON.stringify(app.selectedWork))
    const enabled = { enabled: true, overridesThinking: true, waitingUntil: '2026-12-02T06:32:33Z', deadline: '2026-12-02T07:10:15Z' }
    const off = { enabled: false, overridesThinking: true }
    const read = persistent => {
      const instance = { ...original, executor: { ...original.executor, thinkingLevel: 'high', persistent } }
      observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance, cursor: nextCursor(original.id, original.runtimeGeneration) }, state: 'connected' })
    }
    const thinking = () => find(container, item => String(item.props.class ?? '').includes('alu-nav-selector-thinking'))
    const options = () => find(container, item => String(item.props.class ?? '').includes('alu-nav-selector-speed'))
    const toggle = () => find(container, item => item.props.role === 'switch' && item.props['aria-label'] === '持续模式')
    const close = () => find(container, item => item.props['aria-label'] === '关闭').props.onClick()
    read(off); await settle()
    assert.ok(!!options(), 'a Work with no acceleration tiers still has a direct Persistent entry')
    options().props.onClick(); await settle()
    assert.ok(toggle(), 'the top bar opens the Work’s switch without a settings or model list prerequisite')
    let finish
    persistentNative = () => new Promise(resolve => { finish = resolve })
    toggle().props.onClick(); await settle()
    const request = calls.findLast(call => call.command === 'set_persistent').args
    assert.deepEqual([request.instanceId, request.enabled, toggle().props['aria-checked']], [original.id, true, false])
    const changed = persistent => observation({ kind: 'event', event: { ...nextCursor(original.id, original.runtimeGeneration), eventType: 'persistent.changed', occurredAt: '2026-12-02T06:00:00Z', data: { persistent } } })
    changed(enabled); await settle()
    assert.equal(toggle().props['aria-checked'], true)
    assert.ok(text(thinking()).includes('压缩 high') && text(options()).includes('等待至'), '主对话持续等待，顶栏仍显示内置压缩使用的档位')
    assert.ok(text(container).includes('本轮预算至'))
    close(); await settle()
    app.selectWork('other'); await settle()
    finish({ ...original, executor: { ...original.executor, persistent: enabled } }); await settle()
    assert.equal(text(thinking()).includes('压缩 high'), false, '迟到的成功不改变另一项工作')
    app.selectWork(original.id); await settle()
    read(enabled); await settle()
    thinking().props.onClick(); await settle()
    assert.ok(text(container).includes('内置压缩') && text(container).includes('high'), 'the ordinary choice is still editable while Persistent controls the conversation')
    close(); await settle()
    options().props.onClick(); await settle()
    assert.equal(toggle().props['aria-checked'], true)
    persistentNative = async () => { throw { code: 'connection_failed', message: '连接中断。请稍后再试。' } }
    toggle().props.onClick(); await settle()
    assert.deepEqual([calls.findLast(call => call.command === 'set_persistent').args.enabled, toggle().props['aria-checked']], [false, true])
    changed(off); await settle()
    assert.ok(text(thinking()).includes('high'), '关闭后显示保留的普通档位')
    changed({ enabled: true, overridesThinking: false }); await settle()
    assert.ok(toggle().props['aria-checked'] && text(thinking()).includes('high'), '不覆盖思考档位的模型仍用普通档位')
    observation({ kind: 'event', event: { ...nextCursor(original.id, original.runtimeGeneration), eventType: 'model.changed', occurredAt: '2026-12-02T06:00:01Z', data: { provider: 'fixture', id: 'basic' } } })
    await settle()
    assertSameReference(toggle(), undefined, '换到不支持的模型后不能继续使用上一个模型的开关')
    close(); await settle()
    persistentNative = undefined
  }
  // #665: the color theme is chosen in App settings on any device, shows at once,
  // stays on this device for the next start, and Android is asked to match it.
  {
    const settings = () => find(container, item => item.props['aria-labelledby'] === 'app-settings-title')
    const option = label => find(settings(), item => item.type === 'button' && item.props['aria-pressed'] !== undefined && text(item).includes(label))
    assert.equal(calls.findLast(call => call.command === 'set_native_appearance')?.args.theme, 'classic', 'a device that never chose opens in classic and tells Android so')
    find(container, item => item.type === 'button' && item.props['aria-label'] === 'App 设置').props.onClick(); await settle()
    assert.ok(settings(), 'App settings opens on a device without the Windows away setting')
    assert.equal(option('经典').props['aria-pressed'], true)
    option('晨光').props.onClick(); await settle()
    assert.equal(document.documentElement.dataset.theme, 'dawn', 'the page shows dawn at once')
    assert.equal(storage.get('aludock.theme'), 'dawn', 'this device keeps dawn for the next start')
    assert.equal(calls.findLast(call => call.command === 'set_native_appearance')?.args.theme, 'dawn', 'Android is asked to match dawn')
    assert.equal(option('晨光').props['aria-pressed'], true)
    option('经典').props.onClick(); await settle()
    assert.equal(document.documentElement.dataset.theme, 'classic')
    assert.equal(storage.get('aludock.theme'), 'classic')
    find(settings(), item => item.type === 'button' && item.props['aria-label'] === '关闭').props.onClick(); await settle()
    assertSameReference(settings(), undefined, 'closing App settings leaves the chosen theme in place')
    console.log('PASS: App settings switches the color theme at once, this device keeps it, and Android is asked to match')
  }
  // #339: the real App/PageDialogs wiring owns leaving; submitted saves survive the editor.
  {
    const originalWork = JSON.parse(JSON.stringify(app.selectedWork))
    const originalContext = { ...context }
    app.applyWorkSnapshot({ ...originalWork, hostId: 'laptop' })
    machinesFixture = [
      { hostId: 'main', name: '工作站', kind: 'main', available: true },
      { hostId: 'laptop', name: '笔记本', kind: 'subhost', available: true },
    ]
    const models = [
      { provider: 'azure', id: 'one', name: 'Model One' },
      { provider: 'azure', id: 'two', name: 'Model Two' },
      { provider: 'openai', id: 'three', name: 'Model Three' },
    ]
    let hidden = [{ provider: 'retired', id: 'old' }]
    modelVisibilityNative = async () => ({ models, total: 3, truncated: false, hidden })
    const dialog = () => find(container, item => item.props['aria-labelledby'] === 'machine-settings-title')
    const results = () => find(container, item => item.props['aria-label'] === 'Host 设置保存结果')
    const button = (root, label) => find(root, item => item.type === 'button' && (item.props['aria-label'] === label || item.props.title === label || text(item).includes(label)))
    const click = async (root, label) => {
      const target = button(root, label); assert.ok(target, `button exists: ${label}`)
      assert.equal(!!target.props.disabled, false, `${label} is available`)
      target.props.onClick(); await settle()
    }
    const openSettings = async () => { await click(container, 'Host 设置'); assert.ok(dialog()) }
    const escapeSettings = async () => {
      for (const handler of windowEvents.get('keydown') ?? []) handler({ key: 'Escape', isComposing: false, preventDefault() {}, stopPropagation() {} })
      await settle()
    }
    const rowCount = label => all(find(dialog(), item => item.props['aria-label'] === label), item => item.type === 'button' && String(item.props.class).includes('model-row')).length
    // Opening through the real model selector also transfers keyboard focus.
    find(container, item => String(item.props.class ?? '').includes('alu-nav-selector-model')).props.onClick(); await settle()
    await click(container, '管理隐藏的模型')
    // Card #660: Main keeps the only hidden list, so even a SubHost Work's settings choose no machine.
    assert.equal(calls.filter(call => call.command === 'model_visibility').at(-1).args.targetHostId, null)
    assertSameReference(button(dialog(), '选择机器'), undefined)
    assertSameReference(document.activeElement, button(dialog(), '关闭'))
    assert.ok(text(dialog()).includes('当前不可用'))
    const filter = find(dialog(), item => item.props['aria-label'] === '过滤显示中的模型')
    filter.value = 'azure'; filter['event:input']({ target: filter }); await settle()
    await click(dialog(), '隐藏筛选出的 2 个')
    assert.ok(text(dialog()).includes('已改动 2 项'))
    await escapeSettings()
    assert.ok(text(container).includes('放弃未保存的修改？'), 'real PageDialogs forwards dirty state')
    await click(container, '取消')
    let finishSave, rejectSave
    saveModelVisibilityNative = args => new Promise((resolve, reject) => {
      finishSave = () => { hidden = args.hidden; resolve({ hidden: args.hidden }) }
      rejectSave = reject
    })
    await click(dialog(), '保存')
    assert.ok(text(dialog()).includes('关闭设置不会取消保存'))
    await click(dialog(), '关闭')
    assertSameReference(dialog(), undefined, 'closing unmounts the real editor during a save')
    assert.ok(text(results()).includes('隐藏模型') && text(results()).includes('正在保存'))
    await openSettings()
    assert.equal(button(dialog(), '正在保存…').props.disabled, true, 'reopening cannot submit the same pending save twice')
    assert.equal(rowCount('已隐藏的模型'), 3, 'reopening shows the list being saved')
    await escapeSettings()
    assertSameReference(dialog(), undefined, 'a pending save is not an unsaved edit')
    finishSave(); await settle()
    assert.ok(text(results()).includes('已保存'), 'the save reports success after leaving')
    await click(results(), '知道了')

    // Back closes pending saves too. Failed and unknown submissions keep their draft across reopening.
    for (const outcome of ['failed', 'unknown']) {
      await openSettings()
      await click(dialog(), '隐藏 openai/three')
      await click(dialog(), '保存')
      if (outcome === 'failed') { systemBack(); await settle() } else await escapeSettings()
      assertSameReference(dialog(), undefined)
      rejectSave(outcome === 'unknown'
        ? { code: 'effect_unknown', outcomeUnknown: true, message: 'fixture' }
        : { code: 'io_error', message: '保存没有完成，请重试。' })
      await settle()
      assert.ok(text(results()).includes(outcome === 'unknown' ? '没收到保存结果' : '改动已保留'), text(results()))
      assert.equal(find(results(), item => item.props.role === 'alert') !== undefined, outcome === 'failed', 'unknown is not presented as failure')
      const saveCount = calls.filter(call => call.command === 'set_model_visibility').length
      if (outcome === 'unknown') {
        const normalRead = modelVisibilityNative
        let rejectRead
        modelVisibilityNative = () => new Promise((_, reject) => { rejectRead = reject })
        await openSettings(); await click(dialog(), '关闭')
        assertSameReference(dialog(), undefined, 'a pending read does not invent unsaved edits')
        rejectRead({ code: 'connection_failed' }); await settle()
        modelVisibilityNative = async () => { throw { code: 'connection_failed' } }
        await openSettings(); await click(dialog(), '关闭')
        assertSameReference(dialog(), undefined, 'a failed read does not invent unsaved edits')
        modelVisibilityNative = normalRead
      }
      await openSettings()
      assert.equal(rowCount('已隐藏的模型'), 4, 'reopening restores the submitted draft, not only the Host baseline')
      const footer = text(find(dialog(), item => item.type === 'footer'))
      assert.ok(footer.includes('可以再点保存'), 'the editor offers an action available right here')
      assert.equal(footer.includes('可打开 Host 设置'), false)
      assert.equal(calls.filter(call => call.command === 'set_model_visibility').length, saveCount, 'reopening never automatically retries')
      if (outcome === 'failed') {
        await click(dialog(), '恢复显示 openai/three')
        await click(dialog(), '关闭'); await openSettings()
        assert.equal(rowCount('已隐藏的模型'), 3, 'manually reverting the failed edit does not resurrect its old draft')
      } else {
        await click(dialog(), '恢复显示 openai/three')
        await click(dialog(), '关闭')
        assert.ok(text(container).includes('放弃未保存的修改？'), 'edits after an unknown save still need confirmation even at the old baseline')
        await click(container, '取消')
        assert.equal(button(dialog(), '保存').props.disabled, false)
        await click(dialog(), '放弃改动')
      }
      await click(dialog(), '关闭')
    }

    // Review: a fresh matching read settles the desired settings, not the old request outcome.
    await openSettings(); await click(dialog(), '隐藏 openai/three'); await click(dialog(), '保存'); await click(dialog(), '关闭')
    hidden = [...calls.filter(call => call.command === 'set_model_visibility').at(-1).args.hidden].reverse()
    rejectSave({ code: 'effect_unknown', outcomeUnknown: true }); await settle()
    const savesBeforeMatchingRead = calls.filter(call => call.command === 'set_model_visibility').length
    await openSettings()
    assert.ok(text(dialog()).includes('当前设置已与你提交的列表一致'))
    assert.equal(text(dialog()).includes('没收到保存结果'), false)
    assert.equal(text(dialog()).includes('已保存'), false, 'reading current settings does not fabricate a successful save receipt')
    assert.equal(button(dialog(), '保存').props.disabled, true)
    assert.equal(calls.filter(call => call.command === 'set_model_visibility').length, savesBeforeMatchingRead)
    await click(dialog(), '关闭')
    assertSameReference(results(), undefined, 'a matching current read retires the obsolete unknown reminder')
    await openSettings(); await click(dialog(), '恢复显示 openai/three'); await click(dialog(), '关闭')
    assert.ok(text(container).includes('放弃未保存的修改？'), 'later edits still need leave confirmation')
    await click(container, '取消'); await click(dialog(), '保存')
    finishSave(); await settle()
    assert.ok(text(dialog()).includes('已保存'))
    await click(dialog(), '关闭')
    assertSameReference(results(), undefined, 'success already shown in its editor does not demand another acknowledgement outside')

    // An old connection's real success is not relabelled as a failure after switching Hosts.
    const previousCatalogFailure = failCatalog
    failCatalog = false
    await openSettings(); await click(dialog(), '隐藏 openai/three'); await click(dialog(), '保存'); await click(dialog(), '关闭')
    await app.switchHost('spare'); await settle()
    finishSave(); await settle()
    assert.ok(text(results()).includes('Host · 隐藏模型') && text(results()).includes('已保存'))
    assert.equal(text(results()).includes('没有保存成功'), false)
    await click(results(), '知道了')
    await app.switchHost('host'); await settle(); app.selectWork('work'); app.applyWorkSnapshot({ ...app.selectedWork, hostId: 'laptop' }); await settle()

    // Existing user-facing cases stay on the same real entry, not a second hand-wired page.
    modelVisibilityNative = async () => { throw { code: 'capability_missing', details: { missing: ['model.visibility.v1'] } } }
    await openSettings()
    assert.ok(text(dialog()).includes('请更新对应机器上的 Dock'))
    await click(dialog(), '关闭')
    const brokenFile = { models, total: 3, truncated: false, hidden: [], fileProblem: '文件不是有效的 JSON' }
    modelVisibilityNative = async () => brokenFile
    let finishRepair, finishOldRead
    saveModelVisibilityNative = args => new Promise(resolve => { finishRepair = () => resolve({ hidden: args.hidden }) })
    await openSettings(); await click(dialog(), '保存')
    assert.deepEqual(calls.filter(call => call.command === 'set_model_visibility').at(-1).args.hidden, [])
    await click(dialog(), '关闭')
    modelVisibilityNative = () => new Promise(resolve => { finishOldRead = () => resolve(brokenFile) })
    await openSettings()
    finishRepair(); await settle(); finishOldRead(); await settle()
    assert.equal(text(dialog()).includes('文件不是有效的 JSON'), false, 'an older read cannot undo the confirmed repair')
    await click(dialog(), '关闭')
    assertSameReference(results(), undefined, 'the repaired settings result was already shown in the editor')
    machinesFixture = []; app.applyWorkSnapshot(originalWork); failCatalog = previousCatalogFailure
    Object.assign(context, originalContext)
    app.catalog = { ...app.catalog, selectionGeneration: originalContext.selectionGeneration }
    await settle()
    console.log('PASS: Host settings real App wiring / pending close, Esc and Back / scoped late results / failed draft recovery')
  }
  // #659: Main's child Work model list is one list for every machine.
  {
    const dialog = () => find(container, item => item.props['aria-labelledby'] === 'machine-settings-title')
    const results = () => find(container, item => item.props['aria-label'] === 'Host 设置保存结果')
    const button = (root, label) => find(root, item => item.type === 'button' && (item.props['aria-label'] === label || item.props.title === label || text(item).includes(label)))
    const click = async (root, label) => {
      const target = button(root, label); assert.ok(target, `button exists: ${label}`)
      assert.equal(!!target.props.disabled, false, `${label} is available`)
      target.props.onClick(); await settle()
    }
    const openList = async () => { await click(container, 'Host 设置'); await click(dialog(), '子 Work 模型') }
    const rows = label => all(find(dialog(), item => item.props['aria-label'] === label), item => item.type === 'button' && String(item.props.class).includes('model-row'))
    const reads = () => calls.filter(call => call.command === 'child_models').length
    const haiku = { provider: 'claude-sub', id: 'claude-haiku-5-5' }, retired = { provider: 'retired', id: 'old' }, luna = { provider: 'openai-sub', id: 'gpt-6-luna' }
    const models = [
      { provider: 'openai-sub', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { ...luna, name: 'GPT-6 Luna' },
      { ...haiku, name: 'Claude Haiku 5.5' },
    ]
    let listed = [haiku, retired], hiddenNow = [], finishSave, finishHidden
    const offered = () => models.filter(model => !hiddenNow.some(item => item.provider === model.provider && item.id === model.id))
    modelVisibilityNative = async () => ({ models, total: 3, truncated: false, hidden: hiddenNow })
    childModelsNative = async () => ({ models: offered(), total: offered().length, truncated: false, listed, limit: 50 })
    saveChildModelsNative = args => new Promise(resolve => { finishSave = () => { listed = args.models; resolve({ listed: args.models }) } })
    saveModelVisibilityNative = args => new Promise(resolve => { finishHidden = () => { hiddenNow = args.hidden; resolve({ hidden: args.hidden }) } })
    const titles = () => rows('子 Work 模型名单').map(row => row.props.title)

    await openList()
    assert.deepEqual(titles(), ['移出名单 claude-sub/claude-haiku-5-5', '移出名单 retired/old'], 'the list keeps its saved order')
    assert.ok(text(dialog()).includes('已隐藏或不可用'))
    assert.equal(rows('可以加入的模型').length, 2)
    // The order is kept, so moving a model to the end is a change to save or discard.
    await click(dialog(), '移出名单 claude-sub/claude-haiku-5-5'); await click(dialog(), '加入名单 claude-sub/claude-haiku-5-5')
    assert.ok(text(dialog()).includes('已改动 1 项'))
    await click(dialog(), '放弃改动')
    assert.deepEqual(titles(), ['移出名单 claude-sub/claude-haiku-5-5', '移出名单 retired/old'])
    await click(dialog(), '加入名单 openai-sub/gpt-6-luna')
    assert.ok(text(dialog()).includes('已改动 1 项'))
    // A model hidden meanwhile leaves the choices; the unsaved list stays, and its read is not repeated.
    const readsBeforeSwitch = reads()
    await click(dialog(), '模型显示')
    await click(dialog(), '隐藏 openai-sub/gpt-6-astra'); await click(dialog(), '保存')
    await click(dialog(), '子 Work 模型')
    finishHidden(); await settle()
    assert.equal(rows('可以加入的模型').length, 0, 'the newly hidden model is no longer offered')
    assert.equal(rows('子 Work 模型名单').length, 3, 'switching sections keeps the draft')
    assert.equal(calls.filter(call => call.command === 'child_models').length, readsBeforeSwitch + 1, 'only the choices were read again')
    // Its success is shown when its section is shown again, so it is not told again after closing.
    await click(dialog(), '模型显示'); await click(dialog(), '子 Work 模型')
    await click(dialog(), '关闭')
    assert.ok(text(container).includes('放弃未保存的修改？'), 'leaving with an unsaved list asks first')
    await click(container, '取消')
    await click(dialog(), '保存')
    const saved = calls.filter(call => call.command === 'set_child_models').at(-1).args
    assert.deepEqual(saved.models, [haiku, retired, luna], 'new models join the end of the list')
    assert.equal('targetHostId' in saved, false, 'Main keeps the only list, so no machine is chosen')
    // Closing does not cancel the save; the result is told outside and opens this list again.
    await click(dialog(), '关闭')
    assertSameReference(dialog(), undefined)
    assert.ok(text(results()).includes('子 Work 模型名单') && text(results()).includes('正在保存'))
    finishSave(); await settle()
    assert.ok(text(results()).includes('Agent 下次查找模型时生效'))
    await click(results(), '查看设置')
    assert.equal(button(dialog(), '子 Work 模型').props['aria-current'], 'page')
    assert.equal(rows('子 Work 模型名单').length, 3)
    await click(dialog(), '关闭')
    assertSameReference(results(), undefined, 'a success shown in its editor needs no second acknowledgement')

    // The user's limit: a full list can lose models, not gain them.
    listed = Array.from({ length: 50 }, (_, index) => ({ provider: 'fixture', id: `model-${index}` }))
    await openList()
    assert.ok(text(dialog()).includes('名单已满 50 个'))
    assert.equal(button(dialog(), '加入名单 openai-sub/gpt-6-luna').props.disabled, true)
    // A save Main could not write says so in Main's words.
    saveChildModelsNative = async () => { throw { code: 'child_models_write_failed', message: '子 Work 模型名单没有保存成功，原来的名单不变。' } }
    await click(dialog(), '移出名单 fixture/model-0'); await click(dialog(), '保存')
    assert.ok(text(dialog()).includes('原来的名单不变'))
    await click(dialog(), '放弃改动')
    await click(dialog(), '关闭')
    // A Main without this list asks for an update; the hidden models still work.
    childModelsNative = async () => { throw { code: 'capability_missing', details: { missing: ['model.children.v1'] } } }
    await openList()
    assert.ok(text(dialog()).includes('请更新对应机器上的 Dock'))
    await click(dialog(), '模型显示')
    assert.equal(all(find(dialog(), item => item.props['aria-label'] === '显示中的模型'), item => item.type === 'button' && String(item.props.class).includes('model-row')).length, 2)
    await click(dialog(), '关闭')
    console.log('PASS: Host settings child Work models: keeps its draft, saves the list on Main, reports after closing, stops at 50')

    // The two switches are independent, even if another client changes one during a failed save.
    const flag = label => find(dialog(), item => item.props['aria-label'] === `openai-sub/gpt-6-luna · ${label}`)
    app.payload.host.supportsModelCapabilities = true
    modelCapabilitiesNative = async () => ({ models: [{ ...luna, persistent: false, agentMessage: false }], total: 1, truncated: false })
    saveModelCapabilitiesNative = async () => { throw { code: 'model_capabilities_write_failed', message: '模型能力没有保存。' } }
    await click(container, 'Host 设置')
    await click(dialog(), '模型能力')
    flag('持续模式').props.onChange(); await settle()
    await click(dialog(), '保存')
    await click(dialog(), '关闭')
    modelCapabilitiesNative = async () => ({ models: [{ ...luna, persistent: false, agentMessage: true }], total: 1, truncated: false })
    await click(results(), '查看设置')
    assert.equal(flag('持续模式').props.checked, true)
    assert.equal(flag('原生 Agent 消息').props.checked, true)
    saveModelCapabilitiesNative = async () => ({ changes: [{ ...luna, persistent: true }] })
    await click(dialog(), '保存')
    assert.deepEqual(calls.findLast(call => call.command === 'set_model_capabilities').args.changes, [{ ...luna, persistent: true }])
    assert.equal(flag('原生 Agent 消息').props.checked, true)
    // A reply was lost after Main applied the change. Returning to the last
    // known value and saving used to send an empty patch, leaving Main on the opposite setting.
    saveModelCapabilitiesNative = async () => { throw { code: 'effect_unknown', outcomeUnknown: true } }
    flag('持续模式').props.onChange(); await settle()
    await click(dialog(), '保存')
    flag('持续模式').props.onChange(); await settle()
    saveModelCapabilitiesNative = async () => ({ changes: [{ ...luna, persistent: true }] })
    await click(dialog(), '保存')
    assert.deepEqual(calls.findLast(call => call.command === 'set_model_capabilities').args.changes, [{ ...luna, persistent: true }])
    await click(dialog(), '关闭')
    console.log('PASS: retrying a failed or unconfirmed capability save submits the desired switch and keeps another client’s edit')

    machinesFixture = [{ hostId: 'main', name: '工作站', kind: 'main', available: true }, { hostId: 'sub', name: '笔记本', kind: 'subhost', available: true }]
    const chosen = { kind: 'dock-template', name: 'review.json' }
    const savedSystems = new Map([['sub', { kind: 'global-system' }]])
    let supports = true, problem = false
    hostSystemNative = async (command, args) => {
      const key = args.targetHostId ?? 'main'
      if (!supports) throw { code: 'capability_missing', details: { missing: ['system.host-default.v1'] } }
      if (command === 'set_host_system_default') { savedSystems.set(key, args.selection); problem = false; return { selection: args.selection } }
      return { selection: savedSystems.get(key) ?? null, options: [{ selection: chosen }, { selection: { kind: 'global-system' } }], warnings: problem ? ['已保存的 lost.json 无法使用，请重新选择。'] : [], revision: 'r' }
    }
    await click(container, 'Host 设置'); await click(dialog(), '默认 system'); await click(dialog(), '机器'); await click(dialog(), '笔记本')
    assert.ok(text(dialog()).includes('全局 SYSTEM.md'))
    await click(dialog(), '选择默认 system'); await click(dialog(), 'review.json'); await click(dialog(), '保存')
    assert.deepEqual(savedSystems.get('sub'), chosen); assert.equal(savedSystems.has('main'), false)
    assert.ok(text(dialog()).includes('只对之后新建的 Work 生效'))
    await click(dialog(), '选择默认 system'); await click(dialog(), '不指定（由 Pi 决定）'); await click(dialog(), '保存')
    assert.equal(savedSystems.get('sub'), null)
    await click(dialog(), '关闭'); problem = true; savedSystems.set('main', { kind: 'dock-template', name: 'lost.json' })
    await click(container, 'Host 设置'); await click(dialog(), '默认 system'); assert.ok(text(dialog()).includes('lost.json 无法使用'))
    await click(dialog(), '选择默认 system'); await click(dialog(), '不指定（由 Pi 决定）'); await click(dialog(), '保存')
    assert.equal(savedSystems.get('main'), null)
    await click(dialog(), '关闭'); supports = false
    await click(container, 'Host 设置'); await click(dialog(), '默认 system'); assert.ok(text(dialog()).includes('还不支持设置默认 system'))
    await click(dialog(), '关闭'); machinesFixture = []
    await click(container, '查看项目状态'); assert.ok(text(container).includes('当前 system') && text(container).includes('Dock 模板 · loaded.json'))
    await click(find(container, el => el.props.role === 'dialog' && el.props['aria-label'] === '项目状态'), '关闭')
    console.log('PASS: select and clear the SubHost system; inspect the running Work’s actual source')

    const original = app.selectedWork, priorDraft = app.currentDraft
    const editor = find(container, el => el.type === 'textarea' && el.props['onUpdate:modelValue'])
    editor.props['onUpdate:modelValue']('这段草稿还没发')
    const project = { id: 'project', name: 'SYSTEM.md', kind: 'project-system', path: '/here/.pi/SYSTEM.md', workerConfig: {} }
    const global = { ...project, id: 'global', kind: 'global-system', path: '/agent/SYSTEM.md' }
    let loaded = { kind: 'project-system', explicit: true, otherDirectory: true }, unsupported = true, catalogUnavailable = true, unreadable = true
    const resources = () => ({ systemSource: loaded, resources: [], diagnostics: [], resourceTotal: 0, resourcesTruncated: false, diagnosticTotal: 0, diagnosticsTruncated: false })
    workSystemNative = (command, args) => {
      if (command === 'get_resources') return resources()
      if (command === 'system_catalog' && catalogUnavailable) throw { code: 'capability_missing' }
      if (command === 'system_catalog') return { candidates: args.cursor ? [global] : [project], ...(args.cursor ? {} : { nextCursor: { revision: 'r', offset: 1 } }) }
      if (command === 'system_content' && unreadable) throw { code: 'resource_unavailable', message: '正文暂未读到，请重试。' }
      if (command === 'system_content') return { text: 'Original global system document', revision: 'body' }
      if (unsupported) throw { code: 'capability_missing', operationId: args.operationId }
      loaded = args.id === null ? { kind: 'project-system' } : { kind: 'global-system', explicit: true }
      return { instance: { ...original, runtimeGeneration: original.runtimeGeneration + 1 }, ...resources() }
    }
    const control = title => find(container, el => el.props.role === 'dialog' && el.props['aria-label'] === title)
    const picker = () => control('切换 system')
    await click(container, '查看项目状态'); await click(control('项目状态'), '其他目录 .pi/SYSTEM.md')
    assert.ok(text(picker()).includes('这台机器的 Dock 还不支持切换当前 Work 的 system'))
    catalogUnavailable = false; await click(picker(), '重试')
    assert.ok(!text(picker()).includes('CURRENT'), 'a binding from another directory matches neither automatic nor this project')
    const globalRow = () => find(picker(), el => el.type === 'button' && String(el.props.class).includes('choice') && text(el).includes('/agent/SYSTEM.md'))
    globalRow().props.onClick(); app.applyWorkSnapshot({ ...original, execution: 'running' }); await settle()
    assert.equal(button(picker(), '确认并重新加载').props.disabled, true)
    assert.ok(text(picker()).includes('当前正在回复或有排队消息'))
    await click(picker(), '阅读 全局 SYSTEM.md'); assert.ok(text(picker()).includes('正文暂未读到'))
    unreadable = false; await click(picker(), '重试'); assert.ok(text(picker()).includes('Original global system document'))
    await click(picker(), '返回 system 选择'); assert.equal(globalRow().props['aria-pressed'], true)
    app.applyWorkSnapshot({ ...original, execution: 'idle', compacting: false, pending: { steering: 0, followUp: 0, total: 0 } }); await settle()
    await click(picker(), '确认并重新加载'); assert.ok(text(picker()).includes('这台机器的 Dock 还不支持切换当前 Work 的 system'))
    unsupported = false; await click(picker(), '确认并重新加载')
    const current = find(control('项目状态'), el => el.props.id === 'work-current-system')
    assert.ok(text(current).includes('全局 SYSTEM.md')); assertSameReference(toRaw(document.activeElement), current)
    await click(control('项目状态'), '关闭')
    find(container, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
    await click(control('命令中心'), '切换 system'); await click(picker(), '不指定（由 Pi 决定）'); await click(picker(), '确认并重新加载')
    assertSameReference(picker(), undefined); assert.equal(app.currentDraft, '这段草稿还没发')
    assert.equal(calls.filter(c => c.command === 'set_work_system').at(-1).args.operationEditor, null)
    workSystemNative = undefined; app.applyWorkSnapshot(original); app.setCurrentDraft(priorDraft)
    console.log('PASS: switch the open Work system from Project Status or palette, read during a run, keep editor drafts and return focus')
  }
  // Card #295: the assistant's page from the sidebar: what she reads, her persona and notes, her conversations.
  {
    const page = () => find(container, item => item.props['aria-labelledby'] === 'assistant-title')
    const entry = () => find(container, item => item.type === 'button' && item.props['aria-label'] === '助手')
    const button = (root, label) => find(root, item => item.type === 'button' && (item.props['aria-label'] === label || item.props.title === label || text(item).includes(label)))
    const click = async (root, label) => {
      const target = button(root, label); assert.ok(target, `button exists: ${label}`)
      assert.equal(!!target.props.disabled, false, `${label} is available`)
      target.props.onClick(); await settle()
    }
    const editor = () => find(page(), item => item.type === 'textarea')
    const type = async value => { const input = editor(); input.value = value; input.props.onInput({ target: input }); await settle() }
    const typeInto = async (input, value) => { input.value = value; (input.props.onInput ?? input['event:input'])({ target: input }); await settle() }
    const session = { sessionId: 's1', assistantKey: 'studio', name: '早上的闲聊', cwd: '/home/alu/.aludock/assistant', workId: 'other', machine: '工作站', startedAt: '2026-11-06T08:00:00.000Z', lastAt: '2026-11-06T08:30:00.000Z' }
    // Her timeline: one line saying what that morning was about; later parts add a second.
    const lineOf = (id, text) => ({ id, session, entryId: 'e2', fromAt: '2026-11-06T08:00:00.000Z', toAt: '2026-11-06T08:30:00.000Z', text, state: 'active', author: 'extraction', createdAt: '2026-11-06T08:40:00.000Z', updatedAt: '2026-11-06T08:40:00.000Z', revision: 1 })
    const timelineLines = [lineOf('7', '早上聊天气和今天的日程。')]
    // A held reply lands when the test lets it go; while pages are tested, the timeline gives one line a page.
    let holdLineChange, holdPage, holdSearch, failLineChange = false, loseLineReply = false, linesPaged = false
    // Main does a change to a line once per operation; the same operation asked again gets its first answer, a refusal too.
    const lineAnswers = new Map()
    const entryAt = (entryId, kind, text, extra = {}) => ({ entryId, at: '2026-11-06T08:05:00.000Z', kind, text, ...extra })
    let holdPersonaSave, searchBusy = false
    let persona = { document: 'persona', text: '她说话简短。', revision: 'p1' }
    let notes = { document: 'notes', text: '早上先说天气。', revision: 'n1' }
    const fallback = assistantNative
    assistantNative = async (command, args) => {
      if (args.connectionId === 'spare' || command === 'assistant_info') return fallback(command, args)
      if (command === 'assistant_preview') return { text: `${persona.text}\n${notes.text}`, loadedAt: '2026-11-07T09:00:00.000Z' }
      if (command === 'assistant_document') return structuredClone(args.document === 'persona' ? persona : notes)
      if (command === 'set_assistant_document' && args.document === 'notes') {
        // The save lands, but its reply is lost on the way back.
        notes = { document: 'notes', text: args.text, revision: 'n2' }
        throw { code: 'effect_unknown', outcomeUnknown: true, message: 'connection closed' }
      }
      if (command === 'set_assistant_document') {
        if (args.baseRevision !== persona.revision) throw { code: 'assistant_document_changed', message: 'The document changed since it was read.' }
        if (holdPersonaSave) await holdPersonaSave.promise
        persona = { document: 'persona', text: args.text, revision: `${persona.revision}+` }
        return structuredClone(persona)
      }
      if (command === 'assistant_timeline') {
        if (args.filter.query) return { episodes: [] }
        const matching = timelineLines.filter(item => item.state === (args.filter.state ?? 'active'))
        if (!linesPaged) return { episodes: structuredClone(matching) }
        const start = Number(args.cursor ?? 0)
        const answer = { episodes: structuredClone(matching.slice(start, start + 1)), ...(start + 1 < matching.length ? { nextCursor: String(start + 1) } : {}) }
        return args.cursor && holdPage ? new Promise(resolve => holdPage(() => resolve(answer))) : answer
      }
      if (command === 'assistant_episode') return structuredClone(timelineLines.find(item => item.id === args.id))
      if (command === 'update_assistant_episode') {
        const change = () => {
          let first = lineAnswers.get(args.operationId)
          if (!first) {
            try {
              if (failLineChange) throw { code: 'assistant_unavailable', message: 'The assistant service is not running.' }
              const found = timelineLines.find(item => item.id === args.id)
              if (args.revision !== found.revision) throw { code: 'assistant_episode_changed', message: 'The line changed since it was read.' }
              Object.assign(found, args.edit, { author: 'owner', revision: found.revision + 1 })
              first = { line: structuredClone(found) }
            } catch (error) { first = { error } }
            lineAnswers.set(args.operationId, first)
            if (loseLineReply) { loseLineReply = false; throw { code: 'effect_unknown', outcomeUnknown: true, message: 'connection closed', operationId: args.operationId } }
          }
          if (first.error) throw first.error
          return structuredClone(first.line)
        }
        return holdLineChange ? new Promise((resolve, reject) => holdLineChange(() => { try { resolve(change()) } catch (error) { reject(error) } })) : change()
      }
      if (command === 'assistant_search') {
        if (searchBusy) throw { code: 'assistant_busy', message: '助手正在处理很多查询，这次没有排上。请稍后再试。' }
        const answer = args.cursor
          ? { hits: [{ session: { ...session, sessionId: 's0', workId: 'retired', name: undefined }, entryId: 'old', at: '2026-11-01T08:00:00.000Z', kind: 'user', snippet: '上周的天气' }] }
          : { hits: [{ session, entryId: 'e3', at: '2026-11-06T08:05:00.000Z', kind: 'assistant', snippet: '…今天上午有雨…' }], nextCursor: 'c2' }
        if (args.cursor) return holdPage ? new Promise(resolve => holdPage(() => resolve(answer))) : answer
        return holdSearch ? new Promise(resolve => holdSearch(() => resolve(answer))) : answer
      }
      // Reading back asks for nothing after the entry it starts from.
      if (command === 'assistant_context') return args.after === 0
        ? { session, entries: [entryAt('e0', 'user', '早'), entryAt('e1', 'assistant', '早上好')], hasBefore: false, hasAfter: true }
        : { session, entries: [entryAt('e1', 'assistant', '早上好'), entryAt('e2', 'user', '今天天气怎么样？'), entryAt('e3', 'assistant', '今天上午有雨。', { toolCalls: [{ name: 'bash', arguments: '{"command":"weather"}' }] }), entryAt('e4', 'tool_result', '小雨', { toolName: 'bash', truncated: true })], hasBefore: true, hasAfter: true }
      throw new Error(`Unexpected assistant call: ${command}`)
    }
    // An old assistant:true Pi Work remains an ordinary Work, not the resident identity.
    extraListed = [{ ...otherWork, id: 'helper', displayName: 'Helper Work', assistant: true }]
    await app.refreshWorksQuietly(); await settle()
    const helperRow = find(container, item => String(item.props.class ?? '').includes('alu-instance-row') && text(item).includes('Helper Work'))
    assert.ok(!!helperRow, 'the old Pi Work stays in the ordinary list')
    assert.ok(!!find(helperRow, item => String(item.props.class ?? '').includes('alu-instance-assistant-tag') && text(item) === '助手'), 'the old Pi Work keeps its existing assistant identity mark')
    const plainRow = all(container, item => String(item.props.class ?? '').split(' ').includes('alu-instance-row')).find(row => row !== helperRow)
    assertSameReference(find(plainRow, item => String(item.props.class ?? '').includes('alu-instance-assistant-tag')), undefined, 'other Works carry no mark')
    const original = JSON.parse(JSON.stringify(app.selectedWork))
    app.applyWorkSnapshot({ ...original, assistant: true }); await settle()
    assert.equal(!!find(container, item => item.props['aria-label'] === '查看助手状态'), false, 'the legacy role does not turn a Pi conversation into the resident')
    app.applyWorkSnapshot(original); extraListed = []; await app.refreshWorksQuietly(); await settle()

    // An older Main has no assistant, so there is no entry; Main with her has one.
    const previousCatalogFailure = failCatalog, originalContext = { ...context }
    failCatalog = false
    await app.switchHost('spare'); await settle()
    assertSameReference(entry(), undefined, 'a Main without the assistant shows no entry')
    await app.switchHost('host'); await settle(); app.selectWork('work'); await settle()
    assert.ok(entry(), 'Main with the assistant has her entry in the sidebar')
    await click(container, '助手')
    assert.ok(page(), 'the entry opens her page')
    assert.ok(text(page()).includes('她说话简短。') && text(page()).includes('生成于'), 'it starts with the whole text a new session of hers reads')

    // Persona: an unsaved draft survives switching sections and closing the page.
    await click(page(), '人设')
    assert.equal(editor().value, '她说话简短。')
    // (#295 review) Past Main's size limit the save button stayed live and the save was refused. Now the
    // document is not sent, and the page says how short it must get.
    await type('字'.repeat(90000))
    assert.equal(button(page(), '保存').props.disabled, true, 'a document over the limit cannot be saved')
    assert.ok(text(page()).includes('请删到 256 KB 以内'), 'the page says how short it must get')
    await type('她说话简短，先给结论。')
    assert.ok(text(page()).includes('有改动还没有保存'))
    await click(page(), '手写设定')
    assert.equal(editor().value, '早上先说天气。')
    await click(page(), '人设')
    assert.equal(editor().value, '她说话简短，先给结论。', 'switching sections keeps the draft')
    await click(page(), '关闭')
    assertSameReference(page(), undefined, 'closing asks nothing: the draft is kept')
    await click(container, '助手')
    assert.equal(editor().value, '她说话简短，先给结论。', 'reopening shows the draft')

    // Saved elsewhere meanwhile: this save is refused, the draft stays, and the user chooses with the newer version in view.
    persona = { document: 'persona', text: '她说话简短。会用敬语。', revision: 'p2' }
    await click(page(), '保存')
    const firstSave = calls.filter(call => call.command === 'set_assistant_document').at(-1).args
    assert.deepEqual([firstSave.document, firstSave.text, firstSave.baseRevision], ['persona', '她说话简短，先给结论。', 'p1'], 'a save names the version it was edited from')
    assert.ok(text(page()).includes('在别处被改过') && text(page()).includes('草稿还在'), text(page()))
    assert.equal(editor().value, '她说话简短，先给结论。')
    await click(page(), '读取最新内容')
    assert.ok(text(page()).includes('她说话简短。会用敬语。'), 'the version saved elsewhere is shown')
    assert.equal(button(page(), '保存').props.disabled, true, 'saving waits for the user to choose between the two')
    await click(page(), '保留我的草稿')
    await click(page(), '保存')
    assert.equal(calls.filter(call => call.command === 'set_assistant_document').at(-1).args.baseRevision, 'p2', 'the user\'s choice saves over the newer version')
    assert.ok(text(page()).includes('已保存'))
    assert.equal(persona.text, '她说话简短，先给结论。')
    assert.equal(text(entry()).includes('有改动还没有保存'), false)
    const previousPersona = persona.text
    holdPersonaSave = Promise.withResolvers()
    await type('这份正在保存。'); await click(page(), '保存')
    await type(previousPersona)
    holdPersonaSave.resolve(); holdPersonaSave = null
    await until(() => !button(page(), '保存').props.disabled, 'the later draft could not be saved after the first save finished')
    assert.equal(editor().value, previousPersona)
    assert.equal(button(page(), '保存').props.disabled, false, 'reverting to the former base during a save leaves the newer edit available')
    await click(page(), '保存')
    assert.equal(persona.text, previousPersona)
    // A save whose reply is lost is told once; reading the current version settles whether it went through.
    await click(page(), '手写设定')
    await type('早上先说天气，再说日程。')
    await click(page(), '保存')
    assert.ok(text(page()).includes('没收到保存结果') && text(page()).includes('草稿还在'))
    await click(page(), '读取最新内容')
    assert.ok(text(page()).includes('和你的草稿一样'), 'the lost save did go through, and the page says so')
    assert.equal(button(page(), '保存').props.disabled, true, 'nothing is left to save')

    // Searching her conversations, reading around a hit, and opening the Work it happened in.
    await click(page(), '搜索对话')
    const query = find(page(), item => item.props['aria-label'] === '要找的词')
    query.value = '天气'; query['event:input']({ target: query }); await settle()
    find(page(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    const search = calls.filter(call => call.command === 'assistant_search').at(-1).args
    assert.deepEqual([search.query, search.from, search.to, search.cursor], ['天气', null, null, null])
    searchBusy = true
    await find(page(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await nextTick()
    await until(() => text(page()).includes('助手正在处理别的查询，请稍后再试。'), 'the owner did not see why the search was refused')
    searchBusy = false
    await find(page(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await nextTick()
    const results = () => find(page(), item => item.props['aria-label'] === '搜索结果')
    await until(() => !!results() && text(results()).includes('今天上午有雨'), 'no search result arrived after the busy reader recovered')
    assert.ok(text(results()).includes('今天上午有雨') && text(results()).includes('studio') && text(results()).includes('早上的闲聊') && text(results()).includes('工作站'), 'a hit shows where it happened and the text around it')
    await click(page(), '更多结果')
    assert.equal(calls.filter(call => call.command === 'assistant_search').at(-1).args.cursor, 'c2')
    assert.ok(text(results()).includes('上周的天气'))
    // A time range alone lists that time's conversations ("昨天聊了什么").
    query.value = ''; query['event:input']({ target: query })
    const from = find(page(), item => item.props['aria-label'] === '从哪天开始')
    from.value = '2026-11-06'; from['event:input']({ target: from }); await settle()
    find(page(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    const byDay = calls.filter(call => call.command === 'assistant_search').at(-1).args
    assert.equal(byDay.query, null, 'no words are needed with a day')
    assert.ok(byDay.from && byDay.to === null, 'the range starts at that day')
    // Card #295: that time's timeline comes first, saying what the two of them were doing; a line can be rewritten and forgotten here.
    const byDayTimeline = calls.filter(call => call.command === 'assistant_timeline').at(-1).args
    assert.deepEqual([byDayTimeline.filter.from, byDayTimeline.filter.to, byDayTimeline.filter.query, byDayTimeline.cursor], [byDay.from, undefined, undefined, null], 'the timeline is asked for the same time')
    const timeline = () => find(page(), item => item.props['aria-label'] === '时间线')
    const withClass = name => item => String(item.props.class ?? '').split(' ').includes(name)
    const rows = () => all(timeline(), withClass('assistant-timeline-line'))
    assert.ok(text(timeline()).includes('早上聊天气和今天的日程。') && text(timeline()).includes('早上的闲聊'), 'the day\'s timeline shows above the conversations')
    await click(timeline(), '改写')
    await typeInto(find(timeline(), item => item.type === 'textarea'), '早上聊天气，提醒十点的评审。')
    await click(timeline(), '保存')
    const rewrite = calls.filter(call => call.command === 'update_assistant_episode').at(-1).args
    assert.deepEqual([rewrite.id, rewrite.revision, rewrite.edit], ['7', 1, { text: '早上聊天气，提醒十点的评审。' }])
    assert.ok(text(timeline()).includes('早上聊天气，提醒十点的评审。') && text(timeline()).includes('已改写。到她的对话里点“刷新助手（Reload）”后，她按改后的读。') && text(timeline()).includes('你改过'), 'the line shows as rewritten')
    await click(rows()[0], '忘掉')
    const forget = calls.filter(call => call.command === 'update_assistant_episode').at(-1).args
    assert.deepEqual([forget.revision, forget.edit], [2, { state: 'forgotten' }], 'forgetting names the revision just read')
    assert.ok(text(timeline()).includes('已忘掉') && button(timeline(), '恢复'), 'a forgotten line stays until the next search, with its way back')
    await click(timeline(), '恢复')
    assert.deepEqual(calls.filter(call => call.command === 'update_assistant_episode').at(-1).args.edit, { state: 'active' })
    assert.ok(text(timeline()).includes('已恢复'))
    const submitSearch = async () => { find(page(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle() }
    const editorOf = row => find(row, item => item.type === 'textarea')
    const lineChange = () => calls.filter(call => call.command === 'update_assistant_episode').at(-1).args
    const notices = () => all(page(), withClass('assistant-timeline-notice')).map(text)
    // Each part below starts from two lines of its own, freshly searched. A Host never hands out an
    // earlier version of a line under the same number, so each part's lines carry new numbers.
    let lineSets = 0
    const twoLines = async () => {
      lineSets++
      timelineLines.splice(0, timelineLines.length, lineOf(`${lineSets}7`, '早上聊天气和日程。'), lineOf(`${lineSets}8`, '午饭时聊周末去哪。'))
      await submitSearch()
    }
    // (#295 review) A change still on its way when the owner searches again left every line's buttons
    // grey for good and never said what became of it. The new results' other lines stay usable, and
    // the change is told when it lands, done or not: on its line if the new results list it, else
    // above them.
    {
      await twoLines()
      let letGo
      holdLineChange = release => { letGo = release }
      await click(rows()[0], '忘掉')
      await submitSearch()
      assert.equal(!!button(rows()[1], '改写').props.disabled, false, 'another line can be changed while that change is on its way')
      holdLineChange = undefined; letGo(); await settle()
      assert.ok(text(rows()[0]).includes('已忘掉：不再列出'), 'a change the search overtook is told once it is done')
      assert.equal(!!button(rows()[0], '恢复'), true, 'and its line shows as it is now')
      holdLineChange = release => { letGo = release }
      await click(rows()[0], '恢复')
      await submitSearch()
      failLineChange = true; holdLineChange = undefined; letGo(); await settle()
      failLineChange = false
      assert.ok(notices().some(said => said.includes('早上聊天气') && said.includes('恢复没有完成')), 'one that did not work is told too')
    }
    // (#295 review) Searching again while 「更多结果」 or 「更早的时间线」 was still reading left the button
    // on 「正在读取…」 for good. The page on its way is dropped and the buttons read again.
    {
      linesPaged = true
      await twoLines()
      const releases = []
      holdPage = release => releases.push(release)
      await click(page(), '更多结果'); await click(timeline(), '更早的时间线')
      await submitSearch()
      holdPage = undefined; for (const release of releases) release()
      await settle()
      assert.equal(rows().length, 1, 'a page asked for before the new search does not join its results')
      await click(timeline(), '更早的时间线')
      assert.equal(rows().length, 2, 'the next page of the new results joins them')
      await click(page(), '更多结果')
      assert.ok(text(results()).includes('上周的天气'))
      linesPaged = false
    }
    // (#295 review) A rewrite refused because she changed the line meanwhile told the owner to search
    // again, which threw the rewrite away. That line alone is read again and shown, what was typed
    // stays, and it saves from the version now shown.
    {
      await twoLines()
      await click(rows()[1], '改写')
      await typeInto(editorOf(rows()[1]), '午饭时商量周末去爬山。')
      Object.assign(timelineLines[1], { text: '午饭时聊周末的安排。', revision: 2, author: 'assistant' })
      await click(rows()[1], '保存')
      assert.equal(calls.filter(call => call.command === 'assistant_episode').at(-1)?.args.id, timelineLines[1].id, 'that line is read again')
      assert.ok(text(rows()[1]).includes('午饭时聊周末的安排。'), 'the line shows as it is now')
      assert.equal(editorOf(rows()[1])?.value, '午饭时商量周末去爬山。', 'what was typed stays')
      await click(rows()[1], '保存')
      assert.deepEqual([lineChange().revision, lineChange().edit], [2, { text: '午饭时商量周末去爬山。' }], 'saving again names the version just read')
      assert.ok(text(rows()[1]).includes('已改写'))
    }
    // (#295 review) Starting to rewrite a second line, or searching again, dropped the rewrite being typed.
    {
      await twoLines()
      await click(rows()[0], '改写')
      await typeInto(editorOf(rows()[0]), '早上聊天气，写到一半')
      await click(rows()[1], '改写')
      assert.equal(editorOf(rows()[0])?.value, '早上聊天气，写到一半', 'the first line keeps what was typed')
      await submitSearch()
      assert.equal(editorOf(rows()[0])?.value, '早上聊天气，写到一半', 'searching again keeps it too')
      await click(rows()[0], '取消'); await click(rows()[1], '取消')
    }
    // (#295 review) A forgotten line could only be restored from the results it was forgotten in. The
    // timeline now lists the forgotten lines of the same words and days, and restores from there.
    {
      await twoLines()
      await click(rows()[0], '忘掉')
      await submitSearch()
      assert.equal(rows().length, 1, 'a forgotten line is not among those in use')
      await click(timeline(), '已忘掉的')
      const asked = calls.filter(call => call.command === 'assistant_timeline').at(-1).args.filter
      assert.deepEqual([asked.state, asked.from, asked.query], ['forgotten', byDay.from, undefined], 'the forgotten lines of the same days are asked for')
      assert.ok(rows().length === 1 && text(rows()[0]).includes('早上聊天气'))
      await click(rows()[0], '恢复')
      assert.deepEqual([lineChange().id, lineChange().edit], [timelineLines[0].id, { state: 'active' }])
      await click(timeline(), '在用的')
      assert.equal(rows().length, 2, 'the restored line is back among those in use')
    }
    // (#295 review 2) A rewrite sent from this Host, the Host switched away and back, the rewrite typed on:
    // the late answer of that save threw away what was typed since, and said nothing. The save stays
    // shown as on its way on its own Host, clears only the text it was sent with, and is told.
    {
      await twoLines()
      await click(rows()[0], '改写')
      await typeInto(editorOf(rows()[0]), '早上聊天气，提醒带伞。')
      let letGo
      holdLineChange = release => { letGo = release }
      await click(rows()[0], '保存')
      holdLineChange = undefined
      await app.switchHost('spare'); await settle()
      await app.switchHost('host'); await settle(); app.selectWork('work'); await settle()
      if (!page()) await click(container, '助手')
      await submitSearch()
      await typeInto(editorOf(rows()[0]), '早上聊天气，提醒带伞和评审。')
      assert.equal(button(rows()[0], '正在保存…')?.props.disabled, true, 'back on its Host the save still shows as on its way')
      letGo(); await settle()
      assert.equal(editorOf(rows()[0])?.value, '早上聊天气，提醒带伞和评审。', 'what was typed after the save was sent stays')
      assert.ok(text(rows()[0]).includes('早上聊天气，提醒带伞。') && text(rows()[0]).includes('已改写'), 'the line shows what was saved, and the save is told')
      await click(rows()[0], '取消')
    }
    // (#295 review 2) A search whose timeline was already read when a line was rewritten, and whose
    // results arrived after the save: they put the line's older text back over the one just saved.
    // (The other order, the search first and the change after, is the part further up.)
    {
      await twoLines()
      let finishSearch
      holdSearch = release => { finishSearch = release }
      await submitSearch()
      holdSearch = undefined
      await click(rows()[0], '改写')
      await typeInto(editorOf(rows()[0]), '早上聊天气，定了周末爬山。')
      await click(rows()[0], '保存')
      assert.ok(text(rows()[0]).includes('早上聊天气，定了周末爬山。'), 'the saved text shows while the search is still on its way')
      finishSearch(); await settle()
      assert.ok(text(rows()[0]).includes('早上聊天气，定了周末爬山。') && !text(rows()[0]).includes('早上聊天气和日程。'), 'results read before the save do not put the older text back')
    }
    // (#295 review 2) A save Main refused for the moment and whose answer was lost, then the line read
    // again by a new search: saving again repeated the old operation and was answered with the first
    // refusal. The line having been read since, it is a new operation.
    {
      await twoLines()
      await click(rows()[0], '改写')
      await typeInto(editorOf(rows()[0]), '早上聊天气，约了下午茶。')
      failLineChange = true; loseLineReply = true
      await click(rows()[0], '保存')
      failLineChange = false
      assert.ok(text(rows()[0]).includes('连接中断，没收到结果'))
      await submitSearch()
      await click(rows()[0], '保存')
      assert.ok(text(rows()[0]).includes('早上聊天气，约了下午茶。') && text(rows()[0]).includes('已改写'), 'the save is made, not answered with the first refusal')
    }
    // (#295 review 3) The same search still on its way and the line saved, then the lines switched to
    // those forgotten and back: the lines read alone had caught up, and the search's own older lines
    // were taken after all when it was answered.
    {
      await twoLines()
      let finishSearch
      holdSearch = release => { finishSearch = release }
      await submitSearch()
      holdSearch = undefined
      await click(rows()[0], '改写')
      await typeInto(editorOf(rows()[0]), '早上聊天气，订了周五的餐厅。')
      await click(rows()[0], '保存')
      await click(timeline(), '已忘掉的'); await click(timeline(), '在用的')
      assert.ok(text(rows()[0]).includes('早上聊天气，订了周五的餐厅。'), 'the lines read again show the saved text')
      finishSearch(); await settle()
      assert.ok(text(rows()[0]).includes('早上聊天气，订了周五的餐厅。') && !text(rows()[0]).includes('早上聊天气和日程。'), 'the search answered last does not put the older text back')
    }
    // (#295 review 3) A rewrite sent, and before its answer the box typed back to what the line read:
    // once saved, that is a rewrite of the saved text, yet it was dropped as "nothing typed" when
    // its line left the list, before or after the answer.
    {
      await twoLines()
      const first = timelineLines[0].text
      let letGo
      await click(rows()[0], '改写')
      await typeInto(editorOf(rows()[0]), '早上聊天气，改了一版。')
      holdLineChange = release => { letGo = release }
      await click(rows()[0], '保存')
      holdLineChange = undefined
      await typeInto(editorOf(rows()[0]), first)
      letGo(); await settle()
      await click(timeline(), '已忘掉的'); await click(timeline(), '在用的')
      assert.ok(text(rows()[0]).includes('早上聊天气，改了一版。'), 'the line reads as saved')
      assert.equal(editorOf(rows()[0])?.value, first, 'the rewrite back to the earlier text is still there')
      await click(rows()[0], '取消')
    }
    // The same when the line leaves the list before the save is answered.
    {
      await twoLines()
      const second = timelineLines[1].text
      let letGo
      await click(rows()[1], '改写')
      await typeInto(editorOf(rows()[1]), '午饭时聊周末，改了一版。')
      holdLineChange = release => { letGo = release }
      await click(rows()[1], '保存')
      holdLineChange = undefined
      await typeInto(editorOf(rows()[1]), second)
      await click(timeline(), '已忘掉的')
      letGo(); await settle()
      await click(timeline(), '在用的')
      assert.equal(editorOf(rows()[1])?.value, second, 'nor is it dropped when its line leaves the list while the save is on its way')
      await click(rows()[1], '取消')
    }
    // Like a hit, a line leads back to the words it sums up, from the first.
    await click(timeline(), '看原话')
    const lineWords = calls.filter(call => call.command === 'assistant_context').at(-1).args
    assert.deepEqual([lineWords.sessionId, lineWords.entryId], ['s1', 'e2'])
    await click(page(), '返回结果')
    query.value = '天气'; query['event:input']({ target: query })
    from.value = ''; from['event:input']({ target: from }); await settle()
    find(page(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    await click(page(), '更多结果')
    await click(results(), '今天上午有雨')
    const around = calls.filter(call => call.command === 'assistant_context').at(-1).args
    assert.deepEqual([around.sessionId, around.entryId], ['s1', 'e3'])
    const reading = () => find(page(), item => item.props['aria-label'] === '对话前后文')
    assert.ok(text(reading()).includes('今天天气怎么样？') && text(reading()).includes('调用 bash') && text(reading()).includes('只显示前一部分'))
    await click(reading(), '往前再读')
    const earlier = calls.filter(call => call.command === 'assistant_context').at(-1).args
    assert.ok(earlier.entryId === 'e1' && earlier.before > 0 && earlier.after === 0, 'reading back continues from the first entry shown and asks only for earlier ones')
    const said = all(reading(), item => String(item.props.class ?? '') === 'assistant-entry-text').map(text)
    assert.deepEqual(said.slice(0, 3), ['早', '早上好', '今天天气怎么样？'], 'the earlier entry joins once at the top, without repeating the edge')
    assertSameReference(button(reading(), '往前再读'), undefined, 'nothing earlier is left')
    // Android Back leaves the conversation for the results; her page stays and keeps its Back entry.
    const pageEntries = historyDepth
    systemBack(); await settle()
    assert.equal(!!page(), true, 'Back inside her page keeps it open')
    assert.equal(!!reading(), false, 'Back leaves the conversation')
    assert.equal(!!results(), true, 'the results show again')
    assert.equal(historyDepth, pageEntries)
    await click(results(), '今天上午有雨')
    await click(reading(), '打开这个 Work')
    assertSameReference(page(), undefined)
    assert.equal(app.selectedWork.id, 'other', 'the conversation\'s Work, still in the list, opens')
    app.selectWork('work'); await settle()
    assistantNative = fallback; failCatalog = previousCatalogFailure
    Object.assign(context, originalContext)
    app.catalog = { ...app.catalog, selectionGeneration: originalContext.selectionGeneration }
    await settle()
    console.log('PASS: assistant: entry only with Main\'s assistant, Work mark, preview, persona draft kept across sections and closing, a document over the limit not sent, refused save keeps the draft and offers the newer version, a lost save reply settled by reading again, search by words or by day with more results, the day\'s timeline rewritten, forgotten and restored, a line change overtaken by a new search still told, more buttons reading again after a new search, a refused rewrite kept beside the line read again, rewrites kept across lines and searches, forgotten lines listed and restored, a save answered after its Host was left and shown again keeps what was typed since, results read before a save do not undo it, a save refused once is made anew after the line was read again, lines switched during a search do not bring the older text back, a rewrite typed back to the earlier text while its save was on its way is kept, context reading back, opening the Work')
  }
  // Card #295: her memories from the same page: the newest, by topic and those deleted, where one
  // was said, changing, deleting and restoring it, writing one, and the model that makes them.
  {
    const page = () => find(container, item => item.props['aria-labelledby'] === 'assistant-title')
    const button = (root, label) => find(root, item => item.type === 'button' && (item.props['aria-label'] === label || text(item).includes(label)))
    const click = async (root, label) => {
      const target = button(root, label); assert.ok(target, `button exists: ${label}`)
      assert.equal(!!target.props.disabled, false, `${label} is available`)
      target.props.onClick(); await settle()
    }
    const labelled = label => find(page(), item => item.props['aria-label'] === label)
    const type = async (label, value) => { const input = labelled(label); input.value = value; input.props.onInput({ target: input }); await settle() }
    const sent = command => calls.filter(call => call.command === command).at(-1).args
    const list = () => text(labelled('记忆列表') ?? element('none'))
    const rows = () => all(page(), item => item.props.class === 'memory-row-text').map(text)
    const at = '2026-11-07T10:00:00.000Z'
    const memoryOf = (id, topic, text, extra = {}) => ({ id, topic, text, resident: false, state: 'active', author: 'extraction', createdAt: at, updatedAt: at, saidAt: at, revision: 1, sources: [], sourceCount: 0, ...extra })
    const memories = [
      memoryOf('3', 'preferences', '主人不吃香菜。', { resident: true, sources: [{ sessionId: 's1', entryId: 'e2', at, assistantKey: 'studio' }], sourceCount: 1 }),
      memoryOf('2', 'events', '主人下周三要去体检。', { author: 'assistant' }),
      memoryOf('1', 'owner', '主人养了一只猫。', { state: 'forgotten', author: 'owner', revision: 2 }),
      memoryOf('4', 'events', '主人周三体检。', { state: 'retired', author: 'dreaming', revision: 2, supersededBy: '2' }),
    ]
    // Main does a change once per operation; the same operation sent again gets its answer again.
    const answered = new Map()
    let model, loseNextReply = false, startedOver = 0, troubled = false, memoriesPaged = false, holdMemoryPage, holdSettings, delaySettings, holdSettingsRead
    let handoff = { startTokens: null, keepRecentTokens: null, prompt: 'Main 提供的完整交接要求。' }
    let extractionSpeed = 'standard', refuseNextSpeed = false
    const fallback = assistantNative, previousModels = modelVisibilityNative
    assistantNative = async (command, args) => {
      if (command === 'assistant_info') return { workspacePath: '/home/alu/.aludock/assistant', maxDocumentBytes: 262144, maxMemoryChars: 20, maxEpisodeChars: 300, extraction: !model ? { state: 'off', waitingSessions: 1 }
        : troubled ? { state: 'failed', model, waitingSessions: 1, skippedParts: 3, lastRunAt: at, lastError: '模型服务暂时连不上，稍后会自动再试。', retryAt: '2026-11-07T11:00:00.000Z' }
          : { state: 'idle', model, waitingSessions: 1 } }
      if (command === 'assistant_memories') {
        const matching = memories.filter(item => item.state === (args.filter.state ?? 'active') && (!args.filter.topic || item.topic === args.filter.topic) && (!args.filter.query || item.text.includes(args.filter.query)))
        if (!memoriesPaged) return { memories: structuredClone(matching) }
        // While pages are tested, one memory a page; a held page arrives when the test lets it go.
        const start = Number(args.cursor ?? 0)
        const answer = { memories: structuredClone(matching.slice(start, start + 1)), ...(start + 1 < matching.length ? { nextCursor: String(start + 1) } : {}) }
        return args.cursor && holdMemoryPage ? new Promise(resolve => holdMemoryPage(() => resolve(answer))) : answer
      }
      if (command === 'assistant_memory') {
        const found = memories.find(item => item.id === args.id)
        return { memory: structuredClone(found), history: [{ at, author: found.author, action: 'added', text: found.text }] }
      }
      if (command === 'assistant_context') return { session: { sessionId: args.sessionId, name: '午饭闲聊', startedAt: at, lastAt: at }, entries: [{ entryId: 'e2', at, kind: 'user', text: '我不吃香菜哦。' }], hasBefore: false, hasAfter: false }
      if (command === 'update_assistant_memory' || command === 'add_assistant_memory') {
        if (answered.has(args.operationId)) return structuredClone(answered.get(args.operationId))
        let changed
        if (command === 'add_assistant_memory') {
          changed = memoryOf(String(memories.length + 1), args.topic, args.text, { resident: args.resident, author: 'owner' })
          memories.unshift(changed)
        } else {
          changed = memories.find(item => item.id === args.id)
          if (args.revision !== changed.revision) throw { code: 'assistant_memory_changed', message: 'The memory changed since that revision.' }
          const into = memories.find(item => item.id === changed.supersededBy)
          if (args.edit.state === 'forgotten' && into?.state === 'active') throw { code: 'assistant_memory_merged', message: `这条记忆已经合并进 #${into.id}（“${into.text}”），只忘掉它的话，那一条里还留着同样的事。这次没有改动。` }
          Object.assign(changed, args.edit, { author: 'owner', revision: changed.revision + 1 })
        }
        answered.set(args.operationId, structuredClone(changed))
        if (loseNextReply) { loseNextReply = false; throw { code: 'effect_unknown', outcomeUnknown: true, message: 'connection closed', operationId: args.operationId } }
        return structuredClone(changed)
      }
      if (command === 'assistant_settings') {
        const result = { ...(model ? { extractionModel: model } : {}), extractionSpeed, handoff: structuredClone(handoff) }
        return holdSettingsRead ? new Promise(resolve => holdSettingsRead(() => resolve(result))) : result
      }
      if (command === 'set_assistant_settings' || command === 'reorganize_assistant') {
        const done = () => {
          if (answered.has(args.operationId)) return structuredClone(answered.get(args.operationId))
          const edit = command === 'reorganize_assistant' ? args : args.settings
          if (edit.extractionSpeed && refuseNextSpeed) { refuseNextSpeed = false; throw { code: 'busy', message: '速度设置暂时无法保存，请稍后重试。' } }
          if ('extractionModel' in edit) model = edit.extractionModel ?? undefined
          if (edit.extractionSpeed) extractionSpeed = edit.extractionSpeed
          if (edit.handoff) handoff = structuredClone(edit.handoff)
          if (command === 'reorganize_assistant') startedOver++
          const result = command === 'reorganize_assistant' ? { extractionModel: model, retiredMemories: 2, removedLines: 3 } : { ...(model ? { extractionModel: model } : {}), extractionSpeed, handoff: structuredClone(handoff) }
          answered.set(args.operationId, structuredClone(result))
          if (loseNextReply) { loseNextReply = false; throw { code: 'effect_unknown', outcomeUnknown: true, message: 'connection closed', operationId: args.operationId } }
          return result
        }
        // Delayed, the request reaches Main when the test lets it go; held, Main does it now and only its answer waits.
        if (delaySettings) return new Promise((resolve, reject) => delaySettings(() => { try { resolve(done()) } catch (error) { reject(error) } }))
        const result = done()
        return holdSettings ? new Promise(resolve => holdSettings(() => resolve(result))) : result
      }
      return fallback(command, args)
    }
    modelVisibilityNative = async () => ({
      models: [{ provider: 'openai', id: 'gpt-mini', name: 'GPT mini', reasoning: false, speedTiers: ['standard', 'fast', 'ultrafast'] }, { provider: 'openai', id: 'gpt-nano', name: 'GPT nano', reasoning: false, speedTiers: ['standard', 'fast', 'ultrafast'] }, { provider: 'openai', id: 'set-aside', name: 'Set aside', reasoning: false }],
      total: 3, truncated: false, hidden: [{ provider: 'openai', id: 'set-aside' }],
    })

    await click(container, '助手')
    // (#295 review) With no model chosen her page said so only under 「记忆」 and 「设置」, never on the
    // section it opens on. Any section says it now, one step from the setting.
    assert.equal(button(page(), '搜索对话').props['aria-current'], 'page', 'the page opens on the section last shown')
    assert.ok(text(page()).includes('还没选整理记忆的模型'), 'the section it opens on says no model is chosen')
    await click(page(), '去选模型')
    assert.equal(button(page(), '设置').props['aria-current'], 'page', 'one step leads to the setting')
    await click(page(), '记忆')
    assert.deepEqual(sent('assistant_memories').filter, {}, 'the newest in use come first')
    assert.ok(list().includes('主人不吃香菜') && list().includes('体检') && !list().includes('猫'), list())
    assert.ok(list().includes('从对话里记下') && list().includes('她在对话里记下'), 'each says who wrote it')
    assert.ok(text(page()).includes('还没选整理记忆的模型'), 'without a model the page says nothing is made into memories')
    // (#295 review) Refreshing while 「更多」 was still reading left it on 「正在读取…」 for good. The page
    // on its way is dropped and the button reads again.
    {
      memoriesPaged = true
      await click(page(), '刷新记忆')
      let releasePage
      holdMemoryPage = release => { releasePage = release }
      await click(page(), '更多')
      await click(page(), '刷新记忆')
      holdMemoryPage = undefined; releasePage(); await settle()
      assert.equal(rows().length, 1, 'a page asked for before the refresh does not join the refreshed list')
      await click(page(), '更多')
      assert.equal(rows().length, 2, 'the next page of the refreshed list joins it')
      memoriesPaged = false
      await click(page(), '刷新记忆')
    }
    // Finding by words: the list follows them once submitted, and shows everything again when they are cleared.
    const words = labelled('在记忆里找')
    words.value = '体检'; words['event:input']({ target: words }); await settle()
    find(page(), item => item.type === 'form' && item.props.role === 'search').props.onSubmit({ preventDefault() {} }); await settle()
    assert.deepEqual(sent('assistant_memories').filter, { query: '体检' })
    assert.deepEqual(rows(), ['主人下周三要去体检。'])
    words.value = ''; words['event:input']({ target: words }); await settle()
    assert.equal(rows().length, 2, 'clearing the words shows the whole list again')
    await click(page(), '按分类')
    await click(page(), '喜好和习惯')
    assert.deepEqual(sent('assistant_memories').filter, { topic: 'preferences' })
    assert.ok(list().includes('香菜') && !list().includes('体检'))

    // Where it was said, read in the conversation; Android Back returns to the memory.
    await click(labelled('记忆列表'), '主人不吃香菜')
    assert.ok(text(find(page(), item => item.props.class === 'memory-source')).includes('studio'))
    await click(page(), '看原话')
    assert.deepEqual([sent('assistant_context').sessionId, sent('assistant_context').entryId], ['s1', 'e2'])
    assert.ok(text(labelled('对话前后文')).includes('我不吃香菜哦') && text(page()).includes('这条记忆：主人不吃香菜。'))
    systemBack(); await settle()
    assert.equal(!!page(), true, 'Back inside her page keeps it open')
    assert.equal(!!labelled('对话前后文'), false)
    assert.ok(text(labelled('这条记忆')).includes('在哪里说的'), 'Back from where it was said shows the memory')

    // Choosing what it already is keeps the background from changing it; then only her looking
    // finds it. Each change names the version shown.
    await click(labelled('什么时候用'), '每次都带上')
    assert.deepEqual([sent('update_assistant_memory').revision, sent('update_assistant_memory').edit], [1, { resident: true }])
    assert.ok(text(page()).includes('已定下：每次都带上') && text(page()).includes('后台整理不会再改'))
    await click(labelled('什么时候用'), '她查的时候才用')
    assert.deepEqual([sent('update_assistant_memory').id, sent('update_assistant_memory').revision, sent('update_assistant_memory').edit], ['3', 2, { resident: false }])
    assert.ok(text(page()).includes('已改成她查的时候才用：到她的对话里点“刷新助手（Reload）”后，她不再带上它'))
    // Changed by her meanwhile: nothing is changed, the page shows it as it is now and keeps the rewrite.
    await click(page(), '改写')
    await type('改写这条记忆', '主人不吃香菜和葱。')
    Object.assign(memories[0], { text: '主人不吃香菜，点外卖要避开。', revision: memories[0].revision + 1, author: 'assistant' })
    await click(page(), '保存改写')
    assert.ok(text(page()).includes('刚被改过') && text(page()).includes('点外卖要避开'), text(page()))
    assert.equal(labelled('改写这条记忆').value, '主人不吃香菜和葱。', 'the rewrite being typed stays')
    await click(page(), '保存改写')
    assert.deepEqual([sent('update_assistant_memory').revision, sent('update_assistant_memory').edit], [4, { text: '主人不吃香菜和葱。' }])
    assert.ok(text(page()).includes('已改写') && text(page()).includes('你改的'))
    await click(labelled('什么时候用'), '每次都带上')
    assert.ok(text(page()).includes('到她的对话里点“刷新助手（Reload）”后，她会读到它'))
    // A deletion whose reply is lost is said once; sending it again is the same operation, done once.
    loseNextReply = true
    await click(page(), '删除')
    const lost = sent('update_assistant_memory').operationId
    assert.ok(text(page()).includes('连接中断，没收到结果'))
    await click(page(), '删除')
    assert.equal(sent('update_assistant_memory').operationId, lost)
    assert.ok(text(page()).includes('已删除') && !!button(page(), '恢复'), 'the deleted memory can be restored from here')
    await click(page(), '← 返回列表')

    // Restored from those deleted.
    await click(page(), '已删除')
    assert.deepEqual(sent('assistant_memories').filter, { state: 'forgotten' })
    await click(labelled('记忆列表'), '主人养了一只猫')
    await click(page(), '恢复')
    assert.deepEqual([sent('update_assistant_memory').id, sent('update_assistant_memory').edit], ['1', { state: 'active' }])
    assert.ok(text(page()).includes('已恢复'))
    // Set aside as no longer true: she stops using it, and it can be restored.
    await click(page(), '作废')
    assert.deepEqual([sent('update_assistant_memory').id, sent('update_assistant_memory').edit], ['1', { state: 'retired' }])
    assert.ok(text(page()).includes('已作废：') && !!button(page(), '恢复'), 'the page says it is set aside and offers the way back')
    await click(page(), '← 返回列表')
    // One merged into a memory still in use cannot be deleted alone; the page says which in its own
    // words (Main's speak of forgetting, the page of deleting), and that one opens from here.
    await click(page(), '已作废')
    await click(labelled('记忆列表'), '主人周三体检')
    await click(page(), '删除')
    assert.ok(text(page()).includes('合并进 #2') && text(page()).includes('没有删除') && !text(page()).includes('只忘掉它'), text(page()))
    await click(page(), '去看合并后的那一条')
    assert.equal(sent('assistant_memory').id, '2')
    assert.ok(text(page()).includes('主人下周三要去体检。') && text(page()).includes('#2'))
    systemBack(); await settle()
    assert.equal(!!page(), true, 'Back inside her page keeps it open')
    assert.equal(!!labelled('这条记忆'), false)
    assert.equal(!!labelled('记忆列表'), true, 'Back from a memory shows the list')

    // The owner writes one; the newest heads the list.
    await click(page(), '最近记住的')
    await click(page(), '写一条')
    // Main's limit is told while writing; past it nothing is saved until it is short enough.
    await type('要她记住的事', '她答应过每周五下班前提醒主人整理这一周做完的工作。')
    assert.ok(text(labelled('写一条记忆')).includes('超出 5 字') && text(labelled('写一条记忆')).includes('请删到 20 字以内'), text(labelled('写一条记忆')))
    assert.equal(button(labelled('写一条记忆'), '记下').props.disabled, true)
    await type('要她记住的事', '她答应过每周五提醒整理工作。')
    assert.ok(text(labelled('写一条记忆')).includes('14 / 20'))
    await click(labelled('这条的分类'), '她自己')
    await click(labelled('这条什么时候用'), '每次都带上')
    labelled('写一条记忆').props.onSubmit({ preventDefault() {} }); await settle()
    assert.deepEqual([sent('add_assistant_memory').topic, sent('add_assistant_memory').text, sent('add_assistant_memory').resident], ['self', '她答应过每周五提醒整理工作。', true])
    assert.equal(rows()[0], '她答应过每周五提醒整理工作。')
    assert.ok(text(page()).includes('已记下'))

    // The model that makes memories: Main's models less the hidden ones; choosing one starts it.
    await click(page(), '设置')
    await click(page(), '刷新模型列表')
    assert.ok(text(page()).includes('还没选模型') && text(page()).includes('没在整理'))
    await click(page(), '整理记忆的模型')
    const choices = find(page(), item => item.props.role === 'listbox')
    assert.ok(text(choices).includes('GPT mini') && !text(choices).includes('Set aside'), 'hidden models are not offered')
    const choose = async name => {
      if (!find(page(), item => item.props.role === 'listbox')) await click(page(), '整理记忆的模型')
      await click(find(page(), item => item.props.role === 'listbox'), name)
    }
    // (#295 review 2) A choice whose reply was lost left the list on the earlier choice; picking that one
    // again, to take the choice back, sent nothing, and Main went on with the model it had saved.
    {
      loseNextReply = true
      await choose('GPT mini')
      assert.ok(text(page()).includes('连接中断，没收到结果'))
      await choose('不整理')
      assert.equal(model, undefined, 'Main stopped making memories')
      assert.ok(text(page()).includes('已停止整理'))
    }
    // (#295 review) A choice whose reply was lost (Main did save it), then another that was answered:
    // choosing the first again repeated the old operation, so Main kept the other model while the
    // page said the first was saved. It is a new operation now, and Main has what the page says.
    {
      loseNextReply = true
      await choose('GPT mini')
      assert.ok(text(page()).includes('连接中断，没收到结果'))
      await choose('GPT nano')
      await choose('GPT mini')
      assert.ok(text(page()).includes('已保存'))
      assert.deepEqual(model, { provider: 'openai', id: 'gpt-mini' }, 'Main has the model the page says is saved')
    }
    // (#295 review) While a choice is being saved the page says so in words, not only by greying the list.
    {
      let finishSave
      holdSettings = release => { finishSave = release }
      await choose('GPT nano')
      assert.ok(text(page()).includes('正在保存'), 'saving is said while it is on its way')
      holdSettings = undefined; finishSave(); await settle()
    }
    await choose('GPT mini')
    assert.deepEqual(sent('set_assistant_settings').settings.extractionModel, { provider: 'openai', id: 'gpt-mini' })
    assert.ok(text(page()).includes('已保存') && text(page()).includes('1 段对话'), text(page()))
    // #670: the complete instruction comes from Main, and manual values or automatic values save through the same settings entry.
    assert.equal(labelled('交接记录提示词').props.value, 'Main 提供的完整交接要求。')
    await type('开始整理的 token 数', '55000')
    await type('保留最近原话的 token 数', '12000')
    await type('交接记录提示词', '请以小满的口吻交接，只写尚待完成的事。')
    await click(page(), '保存整理设置')
    assert.deepEqual(sent('set_assistant_settings').settings, { handoff: { startTokens: 55000, keepRecentTokens: 12000, prompt: '请以小满的口吻交接，只写尚待完成的事。' } })
    assert.deepEqual(model, { provider: 'openai', id: 'gpt-mini' }, 'editing the hand-over does not change the memory model')
    await click(page(), '恢复自动值')
    await click(page(), '保存整理设置')
    assert.deepEqual(sent('set_assistant_settings').settings.handoff, { startTokens: null, keepRecentTokens: null, prompt: '请以小满的口吻交接，只写尚待完成的事。' })
    // #671 / RC6 review: a late settings read replaced a hand-over saved while the read was in flight.
    {
      let finishRead
      holdSettingsRead = release => { finishRead = release }
      await click(page(), '关闭'); await click(container, '助手')
      holdSettingsRead = undefined
      assert.equal(typeof finishRead, 'function')
      await type('交接记录提示词', '保存的新交接要求。')
      await click(page(), '保存整理设置')
      finishRead(); await settle()
      assert.equal(labelled('交接记录提示词').props.value, '保存的新交接要求。', 'an older read does not replace the confirmed hand-over')
      const handoffSection = () => find(page(), item => item.props['aria-labelledby'] === 'assistant-handoff-settings')
      await type('交接记录提示词', '保存期间仍在编辑。')
      assert.equal(text(handoffSection()).includes('已保存，下一次整理生效'), false, 'a new draft is not labelled saved')
      let finishSave
      holdSettings = release => { finishSave = release }
      await click(page(), '保存整理设置')
      await type('交接记录提示词', '这份后写的草稿要留下。')
      holdSettings = undefined; finishSave(); await settle()
      assert.equal(labelled('交接记录提示词').props.value, '这份后写的草稿要留下。')
      assert.ok(text(handoffSection()).includes('新的修改未保存'))
      await click(page(), '保存整理设置')
    }
    // How making memories goes: the parts it could not read, why the last try failed and when it tries again.
    const extractionSection = () => find(page(), item => item.props['aria-labelledby'] === 'assistant-extraction-status')
    troubled = true
    await click(extractionSection(), '刷新')
    const status = () => text(extractionSection())
    assert.ok(status().includes('没读成') && status().includes('3 段') && status().includes('等着自动再试') && status().includes('下次重试') && status().includes('模型服务暂时连不上'), status())
    troubled = false
    await click(extractionSection(), '刷新')
    // Starting over with it says first what it sets aside and what stays, then reads everything again.
    await click(page(), '用这个模型从头整理')
    assert.ok(text(page()).includes('「GPT mini」') && text(page()).includes('挪进「已作废」') && text(page()).includes('都留着'), text(page()))
    assert.equal(calls.some(call => call.command === 'reorganize_assistant'), false, 'nothing starts over before the owner confirms')
    await click(find(page(), item => item.props.role === 'alertdialog'), '从头整理')
    assert.deepEqual(sent('reorganize_assistant').extractionModel, { provider: 'openai', id: 'gpt-mini' })
    assert.ok(text(page()).includes('读完之前，她能查到的记忆还不全。') && text(page()).includes('2 条记忆') && text(page()).includes('3 行时间线'), text(page()))
    const startOver = async () => { await click(page(), '用这个模型从头整理'); await click(find(page(), item => item.props.role === 'alertdialog'), '从头整理') }
    // (#295 review 2) Starting over still on its way when another model was chosen and saved: the late
    // answer of the start-over put its own model back in the list, though Main had the one chosen after.
    {
      let finishStartOver
      holdSettings = release => { finishStartOver = release }
      await startOver()
      holdSettings = undefined
      await choose('GPT nano')
      assert.ok(text(page()).includes('已保存'))
      finishStartOver(); await settle()
      assert.ok(text(page()).includes('已开始从头整理'), 'the start-over is still told')
      assert.deepEqual(model, { provider: 'openai', id: 'gpt-nano' })
      assert.ok(text(button(page(), '整理记忆的模型')).includes('GPT nano'), 'the list shows the model Main has')
      await choose('GPT mini')
      // The other way round on Main, the choice first and then the start-over with the earlier model:
      // which came last cannot be told from the answers, so the settings are read again, and the
      // page says Main holds another model than the one it reported saved.
      let reachMain
      delaySettings = release => { reachMain = release }
      await startOver()
      delaySettings = undefined
      await choose('GPT nano')
      reachMain(); await settle()
      assert.ok(text(button(page(), '整理记忆的模型')).includes('GPT mini') && text(page()).includes('和刚才保存的不一样'), 'the list follows Main, and the page says the saved choice did not last')
    }
    // (#295 review) Starting over whose reply was lost, asked for again after her settings were read
    // anew (the page was opened again): the old operation was repeated, so Main did not start over
    // while the page said it had. It is a new operation now.
    {
      loseNextReply = true
      await startOver()
      assert.ok(text(page()).includes('连接中断，没收到结果'))
      const before = startedOver
      await click(page(), '关闭'); await click(container, '助手')
      await startOver()
      assert.ok(text(page()).includes('已开始从头整理'))
      assert.equal(startedOver, before + 1, 'Main started over when the page says so')
    }
    // (#295 review 3) A choice or a start-over not yet answered, the Host left and shown again, and a
    // second one begun: the late answer of the first ended the second's "on its way" on the page,
    // freeing the list and the button while the second was still being done.
    {
      const catalogFailed = failCatalog, contextBefore = { ...context }
      failCatalog = false
      const leaveAndReturn = async () => {
        await app.switchHost('spare'); await settle()
        await app.switchHost('host'); await settle(); app.selectWork('work'); await settle()
        if (!page()) await click(container, '助手')
      }
      const held = []
      holdSettings = release => held.push(release)
      {
        await choose('GPT nano')
        await leaveAndReturn()
        await choose('GPT mini')
        held.shift()(); await settle()
        assert.ok(text(page()).includes('正在保存'), 'the second choice still shows as being saved')
        held.shift()(); await settle()
        assert.ok(text(page()).includes('已保存') && text(button(page(), '整理记忆的模型')).includes('GPT mini'))
      }
      {
        await startOver()
        await leaveAndReturn()
        await startOver()
        held.shift()(); await settle()
        assert.equal(button(page(), '正在开始…')?.props.disabled, true, 'the second start-over still shows as on its way')
        held.shift()(); await settle()
        assert.ok(text(page()).includes('已开始从头整理'))
      }
      holdSettings = undefined
      // #671 / RC7: the new speed action lost its failure when its Host was not being viewed.
      let finishSpeed
      delaySettings = release => { finishSpeed = release }
      refuseNextSpeed = true
      await click(page(), '整理记忆的速度')
      await click(find(page(), item => item.props.role === 'listbox'), 'Fast')
      await app.switchHost('spare'); await settle()
      delaySettings = undefined; finishSpeed(); await settle()
      assert.equal(text(page() ?? element('none')).includes('速度设置暂时无法保存'), false, 'the other Host does not receive this outcome')
      await app.switchHost('host'); await settle(); app.selectWork('work'); await settle()
      if (!page()) await click(container, '助手')
      assert.ok(text(page()).includes('速度设置暂时无法保存'), 'the speed outcome remains available on its original Host')
      failCatalog = catalogFailed
      Object.assign(context, contextBefore)
      app.catalog = { ...app.catalog, selectionGeneration: contextBefore.selectionGeneration }
      await settle()
    }
    await click(page(), '整理记忆的模型')
    await click(find(page(), item => item.props.role === 'listbox'), '不整理')
    assert.equal(sent('set_assistant_settings').settings.extractionModel, null, 'choosing none stops making memories')
    // At the top of a section, Back closes her page.
    systemBack(); await settle()
    assertSameReference(page(), undefined, 'Back at the top closes her page')
    assistantNative = fallback; modelVisibilityNative = previousModels
    console.log('PASS: assistant memories: no model said on whichever section opens, newest and by topic, 「更多」 reading again after a refresh, found by words, where one was said, kept as chosen and then for her looking, a rewrite refused after her change keeps the draft, a lost deletion sent again as the same operation, restored from those deleted, set aside, one merged elsewhere refused in the page\'s words with a way to the other, written by the owner within Main\'s length, the model chosen from Main\'s with saving said, the choice shown picked again after a lost reply, a choice and a start-over after a lost reply made anew, a start-over answered after a later choice not putting its model back, a late answer not ending a later choice or start-over still on its way, what could not be read and when it is tried again, started over with after a confirmation, and cleared, Back one level at a time')
  }
  // Normal command/model dialogs cover an Extension answer; they must not
  // destroy it, and dismissal gives that answer priority over the old trigger.
  allowExtension = true
  app.selectWork('other'); await settle(); app.selectWork('work'); await settle()
  const focusWork = { ...currentWork, activeInteraction: { id: 'focus-question', method: 'input' } }
  observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: focusWork, cursor: { ...cursor, runtimeGeneration: 2, sequence: 1000 }, records: [], activeEvents: [], queue: [], extensionUi: { status: {}, toolsExpanded: false, events: [], activeInteraction: focusWork.activeInteraction } }, contentToken: 'focus-test', state: 'connected' })
  observation({ kind: 'content', token: 'focus-test', change: { kind: 'checkpoint_end' } })
  await settle()
  assert.ok(extensionBinding)
  emit('aludock://extension-controller-event', { ...extensionBinding, event: { eventType: 'interaction.requested', data: { interactionId: 'focus-question', method: 'input', issuedAt: '2026-09-19', title: 'Keep this answer' } } })
  await settle()
  const answer = find(teleport, item => item.type === 'input')
  assert.ok(answer)
  answer.props['onUpdate:modelValue']('unfinished extension answer'); await settle(); answer.focus()
  // #315: Escape that only dismisses input-method candidates keeps the question and its answer.
  const answersBeforeComposingEscape = calls.filter(call => call.command === 'respond_extension_interaction').length
  find(teleport, item => item.type === 'section' && item.props.role === 'dialog').props.onKeydown({ key: 'Escape', isComposing: true, preventDefault() {}, stopPropagation() {} }); await settle()
  assert.equal(calls.filter(call => call.command === 'respond_extension_interaction').length, answersBeforeComposingEscape, 'composing Escape does not cancel the question')
  assertSameReference(find(teleport, item => item.type === 'input'), answer)
  assert.equal(answer.value, 'unfinished extension answer')
  const commandsButton = find(container, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心'))
  commandsButton.props.onClick(); await settle()
  assertSameReference(find(teleport, item => item.type === 'input'), answer)
  assert.equal(answer.value, 'unfinished extension answer')
  const commandDialog = find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心')
  assert.ok(commandDialog)
  const escape = () => ({ key: 'Escape', isComposing: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} })
  compact.props.onCompositionstart({ type: 'compositionstart', currentTarget: compact })
  const composingEscape = escape()
  for (const handler of windowEvents.get('keydown') ?? []) handler(composingEscape)
  await settle()
  assert.ok(find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心'), 'page capture Escape respects the active IME composition')
  const commandOverlay = commandDialog.parent
  commandOverlay.props.onKeydown(escape()); await settle()
  assert.ok(find(container, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心'), 'modal ancestor Escape also respects composition')
  compact.props.onCompositionend({ type: 'compositionend', currentTarget: compact })
  find(commandDialog, item => item.type === 'button' && item.props['aria-label'] === '关闭').props.onClick(); await settle()
  assertSameReference(find(teleport, item => item.type === 'input'), answer)
  assert.equal(answer.value, 'unfinished extension answer')
  assertSameReference(toRaw(document.activeElement), answer, 'Extension answer wins focus after a normal modal closes')
  // Work-state events must not apply an unrelated snapshot to the Extension's
  // local answer or reset the conversation's tool-expansion choices.
  observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: 1001, occurredAt: '2026-09-20', eventType: 'session.metrics_changed', data: { metrics: { cost: 1 } } } })
  await settle()
  assertSameReference(find(teleport, item => item.type === 'input'), answer)
  assert.equal(answer.value, 'unfinished extension answer')
  observation({ kind: 'status', state: 'identity_error' }); await settle()
  const connectionStatus = find(container, item => item.type === 'details' && item.props['aria-label'] === '连接状态')
  connectionStatus.open = true
  await find(connectionStatus, item => item.type === 'button' && text(item) === '连接与配对').props.onClick(); await settle()
  const hostDialog = find(container, item => item.props.role === 'dialog' && item.props['aria-labelledby'] === 'host-settings-title')
  // #328: settings names the saved address the connection is using; kinds come from the addresses.
  assert.ok(text(hostDialog).includes('正在使用「外网域名」'), 'the header names the address in use')
  assert.ok(text(hostDialog).includes('广域网 · 正在使用') && text(hostDialog).includes('局域网 · 身份已验证'), 'only the address in use is marked')
  // The Host list names each Host and how many addresses it has. The address in use is only in the
  // details, so the current Host is never shown beside its LAN address while the details say 外网域名.
  const hostRow = name => all(hostDialog, item => item.type === 'article' && String(item.props.class ?? '').split(' ').includes('host-choice')).find(row => text(row).startsWith(name))
  assert.equal(text(hostRow('Host')), 'Host2 个地址当前', 'the current Host lists how many addresses it has')
  assert.ok(text(hostRow('Spare')).includes('没有可用的地址'), 'a Host without a verified address says so')
  const removeHost = find(hostDialog, item => item.props['aria-label'] === '从此设备删除 Host')
  removeHost.focus()
  const removal = removeHost.props.onClick(); await settle()
  const confirmation = find(container, item => item.props.role === 'dialog' && String(item.props['aria-label']).startsWith('从此设备删除'))
  assert.ok(confirmation)
  find(confirmation, item => item.type === 'button' && text(item) === '取消').props.onClick(); await removal; await settle()
  assertSameReference(toRaw(document.activeElement), removeHost, 'cancelling the covering confirmation restores the underlying surface trigger')
  assert.ok(find(container, item => item.props.role === 'dialog' && item.props['aria-labelledby'] === 'host-settings-title'))
  // #315: Android Back closes one layer at a time: the confirmation, then the panel under it.
  const historyWithSettings = historyDepth
  const backRemoval = removeHost.props.onClick(); await settle()
  assert.equal(historyDepth, historyWithSettings + 1, 'the confirmation over Host settings has its own Back entry')
  systemBack(); await backRemoval; await settle()
  assertSameReference(find(container, item => item.props.role === 'dialog' && String(item.props['aria-label']).startsWith('从此设备删除')), undefined, 'first Back closes the confirmation')
  assert.ok(find(container, item => item.props.role === 'dialog' && item.props['aria-labelledby'] === 'host-settings-title'), 'Host settings stays open after the first Back')
  assert.equal(historyDepth, historyWithSettings, 'Host settings still owns a Back entry')
  // #316: removing another saved Host leaves the current Work, its question and its answer in place.
  const bootstrapsBeforeRemoval = calls.filter(call => call.command === 'bootstrap').length
  const releasesBeforeRemoval = calls.filter(call => call.command === 'release_extension_control').length
  const removeSpare = async () => {
    const removing = find(hostDialog, item => item.props['aria-label'] === '从此设备删除 Spare').props.onClick(); await settle()
    find(container, item => item.type === 'button' && text(item) === '确认').props.onClick(); await removing; await settle()
  }
  failHostRemoval = true
  await removeSpare()
  assert.ok(text(hostDialog).includes('“Spare”没有删除。'), 'a failed removal is reported next to the Host list')
  assert.ok(find(hostDialog, item => item.props['aria-label'] === '从此设备删除 Spare'), 'the Host stays listed after a failed removal')
  failHostRemoval = false
  await removeSpare()
  assertSameReference(find(hostDialog, item => item.props['aria-label'] === '从此设备删除 Spare'), undefined, 'the removed Host leaves the list')
  assert.equal(text(hostDialog).includes('没有删除'), false)
  assert.equal(app.selectedWorkId, 'work', 'the current Work stays selected')
  assertSameReference(find(teleport, item => item.type === 'input'), answer, 'the open question stays on screen')
  assert.equal(answer.value, 'unfinished extension answer')
  assert.equal(calls.filter(call => call.command === 'release_extension_control').length, releasesBeforeRemoval, 'the question is not released')
  assert.equal(calls.filter(call => call.command === 'bootstrap').length, bootstrapsBeforeRemoval, 'the current Host is not reloaded')
  // #321: the actual connection form starts one live authorization. Native
  // start/cancel acknowledgements may lag, but old events never own a new form.
  find(hostDialog, item => item.type === 'button' && text(item) === '连接 Host').props.onClick(); await settle()
  const pairingForm = find(hostDialog, item => item.type === 'form' && String(item.props.class).includes('host-pairing-card'))
  const pairingInputs = all(pairingForm, item => item.type === 'input')
  pairingInputs[0].props['onUpdate:modelValue']('127.0.0.1')
  pairingInputs[1].props['onUpdate:modelValue'](4444)
  pairingInputs[2].props['onUpdate:modelValue']('This device')
  let releaseStart, releaseCancel, attemptA, attemptB
  startPairingNative = args => {
    attemptA = args.requestId
    emit('aludock://pairing-status', { requestId: attemptA, stage: 'waiting_for_host', pin: '1111', message: '请在电脑上输入配对码' })
    return new Promise(resolve => { releaseStart = resolve })
  }
  cancelPairingNative = args => {
    emit('aludock://pairing-status', { requestId: args.requestId, stage: 'cancelled', message: '配对已取消；需要连接时请重新开始。' })
    return new Promise(resolve => { releaseCancel = resolve })
  }
  const starting = pairingForm.props.onSubmit({ preventDefault() {} }); await settle()
  assert.ok(text(pairingForm).includes('1111'), 'progress can precede the start acknowledgement')
  const cancelling = find(pairingForm, item => item.type === 'button' && text(item) === '停止等待').props.onClick(); await settle()
  assert.ok(text(pairingForm).includes('正在取消配对'))
  releaseStart(); await starting; await settle()
  assert.ok(text(pairingForm).includes('配对已取消'))
  assert.equal(text(hostDialog).includes('可恢复配对'), false)
  assert.equal(all(hostDialog, item => item.type === 'button' && ['恢复', '丢弃'].includes(text(item))).length, 0)
  startPairingNative = args => {
    attemptB = args.requestId
    emit('aludock://pairing-status', { requestId: attemptB, stage: 'waiting_for_host', pin: '2222', message: '新的配对码' })
  }
  await pairingForm.props.onSubmit({ preventDefault() {} }); await settle()
  assert.notEqual(attemptB, attemptA)
  emit('aludock://pairing-status', { requestId: attemptA, stage: 'failed', error: { message: 'OLD FAILURE' } })
  releaseCancel(true); await cancelling; await settle()
  assert.ok(text(pairingForm).includes('2222'))
  assert.equal(text(pairingForm).includes('OLD FAILURE'), false)
  emit('aludock://pairing-status', { requestId: attemptB, stage: 'failed', error: { message: '配对未完成，请重新开始。' } }); await settle()
  assert.ok(text(pairingForm).includes('配对未完成'))
  const previous = attemptB
  await pairingForm.props.onSubmit({ preventDefault() {} }); await settle()
  assert.notEqual(attemptB, previous, 'retry is a fresh explicit attempt')
  cancelPairingNative = args => {
    emit('aludock://pairing-status', { requestId: args.requestId, stage: 'cancelled', message: '配对已取消。' })
    return true
  }
  await find(pairingForm, item => item.props['aria-label'] === '收起配对表单').props.onClick(); await settle()
  assertSameReference(find(hostDialog, item => item.type === 'form' && String(item.props.class).includes('host-pairing-card')), undefined)
  assert.equal(app.activeConnectionId, 'host', 'cancel/retry does not replace the saved selection')
  console.log('PASS: actual Host form start/cancel/fresh retry/exit; no recovery UI; late progress and cancel cannot alter the next attempt')
  find(hostDialog, item => item.type === 'button' && item.props['aria-label'] === '关闭').props.onClick(); await settle()
  assert.equal(historyDepth, historyWithSettings - 1, 'closing the panel by hand consumes exactly its own Back entry')
  assertSameReference(toRaw(document.activeElement), answer)
  assert.equal(answer.value, 'unfinished extension answer')
  // #306: static commands render before a refreshed catalog; resource/tool reads are independent.
  observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 2, sequence: 1002, occurredAt: 'now', eventType: 'resources.reloaded', data: {} } }); await settle()
  let resolveCatalog, rejectTools
  catalogNative = () => new Promise(resolve => { resolveCatalog = resolve })
  toolsNative = () => new Promise((_resolve, reject) => { rejectTools = reject })
  commandsButton.props.onClick(); await settle()
  assert.ok(find(container, item => item.type === 'button' && text(item).includes('Stop Work')), 'Stop is visible while commands are being read')
  resolveCatalog({ commands: [{ name: 'available', referenceId: 'available-command', source: { kind: 'skill' }, contentAvailable: false }], total: 1, truncated: false }); await settle()
  assert.ok(text(container).includes('/available'), 'ready commands do not wait for other panels')
  find(container, item => item.type === 'button' && text(item).includes('Project Status')).props.onClick(); await settle()
  assert.ok(text(container).includes('Available skill'), 'loaded resources appear while tools are still being read')
  assert.equal(text(container).includes('当前没有启用工具'), false, 'unread tools are not an empty list')
  rejectTools({ code: 'connection_failed', message: '工具暂时没有读到，请重试。' }); await settle()
  assert.ok(text(container).includes('Available skill'))
  assert.ok(find(container, item => item.type === 'button' && text(item) === '重试读取工具'))
  toolsNative = () => ({ instance: atHost(focusWork), tools: [], total: 0, truncated: false })
  catalogNative = undefined
  await find(container, item => item.type === 'button' && text(item) === '重试读取工具').props.onClick(); await settle()
  assert.ok(text(container).includes('当前没有启用工具'))
  toolsNative = undefined
  find(container, item => item.type === 'button' && item.props['aria-label'] === '关闭').props.onClick(); await settle()
  // #306: an old answer receipt must leave the next question's answer usable.
  for (const outcome of ['success', 'failure', 'unknown']) {
    const ask = id => emit('aludock://extension-controller-event', { ...extensionBinding, event: { eventType: 'interaction.requested', data: { interactionId: id, method: 'input', issuedAt: 'now', title: id } } })
    ask(`old-${outcome}`); await settle()
    let resolveReply, rejectReply
    respondNative = () => new Promise((resolve, reject) => { resolveReply = resolve; rejectReply = reject })
    find(teleport, item => item.type === 'input').props['onUpdate:modelValue']('old answer')
    const replying = find(teleport, item => item.type === 'button' && text(item) === '提交').props.onClick()
    await settle(); ask(`new-${outcome}`); await settle()
    const nextAnswer = find(teleport, item => item.type === 'input')
    nextAnswer.props['onUpdate:modelValue']('new answer'); await settle()
    if (outcome === 'success') resolveReply({ interactionId: `old-${outcome}`, state: 'resolved' })
    else rejectReply({ code: 'connection_failed', outcomeUnknown: outcome === 'unknown' })
    await replying; await settle()
    assert.equal(nextAnswer.value, 'new answer')
    const nextSubmit = find(teleport, item => item.type === 'button' && text(item) === '提交')
    assert.equal(nextSubmit.props.disabled, false, `${outcome}: the next question remains usable`)
    let submittedAnswer
    respondNative = async args => { submittedAnswer = args; return { interactionId: args.interactionId, state: 'resolved' } }
    await nextSubmit.props.onClick(); await settle()
    assert.equal(submittedAnswer?.interactionId, `new-${outcome}`)
    assert.equal(submittedAnswer.value, 'new answer')
    assert.equal(calls.filter(call => call.command === 'respond_extension_interaction' && call.args.interactionId === `new-${outcome}`).length, 1)
    assertSameReference(find(teleport, item => item.props.role === 'dialog'), undefined, 'successful answering closes the interaction, not just the submit promise')
  }
  // #306 pre-merge review: background detach/reacquire keeps the same question, not the old connection object.
  for (const outcome of ['success', 'failure', 'unknown']) {
    const id = `resumed-${outcome}`
    const question = { interactionId: id, method: 'input', issuedAt: 'now', title: id }
    const ask = () => emit('aludock://extension-controller-event', { ...extensionBinding, event: { eventType: 'interaction.requested', data: question } })
    ask(); await settle()
    const replyInput = find(teleport, item => item.type === 'input')
    replyInput.props['onUpdate:modelValue']('answer survives background'); await settle()
    let resolveReply, rejectReply
    respondNative = () => new Promise((resolve, reject) => { resolveReply = resolve; rejectReply = reject })
    const replying = find(teleport, item => item.type === 'button' && text(item) === '提交').props.onClick(); await settle()
    const oldHandle = extensionBinding.handle
    globalThis.__appBoundary.focusChanged({ payload: false }); await settle()
    assert.ok(calls.some(call => call.command === 'release_extension_control' && call.args.handle === oldHandle))
    globalThis.__appBoundary.focusChanged({ payload: true }); await settle()
    const resumedWork = { ...currentWork, activeInteraction: { id, method: 'input' } }
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: resumedWork, cursor: { ...cursor, runtimeGeneration: 2, sequence: 1020 }, records: [], activeEvents: [], queue: [], extensionUi: { status: {}, toolsExpanded: false, events: [], activeInteraction: resumedWork.activeInteraction } }, contentToken: 'resumed-interaction', state: 'connected' })
    await settle(); ask(); await settle()
    assert.notEqual(extensionBinding.handle, oldHandle)
    assert.equal(replyInput.value, 'answer survives background')
    assert.equal(replyInput.props.disabled, true, 'reacquiring alone does not permit resending a pending answer')
    if (outcome === 'success') resolveReply({ interactionId: id, state: 'resolved' })
    else rejectReply({ code: outcome === 'failure' ? 'interaction_wrong_lease' : 'connection_failed', outcomeUnknown: outcome === 'unknown' })
    await replying; await settle()
    assert.equal(calls.filter(call => call.command === 'respond_extension_interaction' && call.args.interactionId === id).length, 1, 'recovery does not replay the answer')
    if (outcome === 'success') {
      assertSameReference(find(teleport, item => item.props.role === 'dialog'), undefined, 'the same question closes when its original answer succeeded')
      continue
    }
    if (outcome === 'unknown') {
      // A lost reply reads like any failure: one plain sentence, and the still-open question can be answered again.
      assert.ok(text(teleport).includes('连接中断，没收到结果'), text(teleport))
      assertSameReference(find(teleport, item => item.type === 'button' && /刷新.*确认/.test(text(item))), undefined)
      // Review of 63b1b31: the connection then drops and the Host sends the same question again.
      emit('aludock://extension-controller-status', { ...extensionBinding, state: 'disconnected' })
      await settle()
      assertSameReference(find(teleport, item => item.props.role === 'dialog'), undefined)
      ask(); await settle()
      assert.equal(find(teleport, item => item.type === 'input')?.value, 'answer survives background', 'the typed answer stays with its question')
    }
    const submitAgain = find(teleport, item => item.type === 'button' && text(item) === '提交')
    assert.ok(submitAgain && !submitAgain.props.disabled, 'the same question can be answered after its old reply failed')
    let submittedAnswer
    respondNative = async args => { submittedAnswer = args; return { interactionId: args.interactionId, state: 'resolved' } }
    await submitAgain.props.onClick(); await settle()
    assert.equal(submittedAnswer?.interactionId, id)
    assert.equal(submittedAnswer.value, 'answer survives background')
    assert.equal(submittedAnswer.handle, extensionBinding.handle)
    assertSameReference(find(teleport, item => item.props.role === 'dialog'), undefined)
  }
  console.log('PASS: Model preserves command completion; same-question foreground recovery handles failure/lost reply without replay; successful answers close their dialogs')
  console.log('PASS: ready command/resource sections and independent Extension answers; late success/failure/unknown stays with the original question')
  console.log('PASS: normal command modal / same Extension answer node and value / both Escape layers honor composition / Extension focus priority')
  console.log('PASS: real input Queue and send entrypoints / event-before-receipt and receipt-before-event / later Queue IDs / display events / double-claim / late edited send')
  console.log('PASS: retained failures require scoped visible acknowledgement; footer intervention details are opt-in; actual App/ConversationView/store→native boundary keeps compact and expanded editors through offline refresh; new retires old before read; late receipt/read isolation')
  // 2026-10-13: a web console tab held the operator connection, so this client never showed a
  // kanban plugin's confirmation. With shared questions the question comes with the Work's updates.
  {
    const acquires = () => calls.filter(call => call.command === 'acquire_extension_control').length
    const heldHandle = extensionBinding.handle
    const acquiredBefore = acquires()
    const sharedWork = { ...currentWork, runtimeGeneration: 3, activeInteraction: { id: 'shared-question', method: 'confirm' } }
    const question = { interactionId: 'shared-question', method: 'confirm', title: '删除检查项？', message: '这一项会从卡片上移除。', issuedAt: '2026-10-13T00:00:00.000Z' }
    const at = (sequence, eventType, data) => ({ instanceId: 'work', runtimeGeneration: 3, sequence, occurredAt: 'now', eventType, data })
    observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: sharedWork, cursor: { ...cursor, runtimeGeneration: 3, sequence: 2000 }, records: [], activeEvents: [], queue: [],
      extensionUi: { status: {}, toolsExpanded: false, activeInteraction: sharedWork.activeInteraction, sharedQuestions: true, events: [{ ...at(1999, 'interaction.requested', question) }] } }, contentToken: 'shared-questions', state: 'connected' })
    observation({ kind: 'content', token: 'shared-questions', change: { kind: 'checkpoint_end' } })
    await settle()
    assert.ok(text(teleport).includes('这一项会从卡片上移除。'), 'the question already open when the Work was read is shown')
    assert.equal(acquires(), acquiredBefore, 'this window does not take the question over from other windows')
    assert.ok(calls.some(call => call.command === 'release_extension_control' && call.args.handle === heldHandle), 'an operator connection held from before is let go')
    let answered
    sharedRespondNative = async args => { answered = args; return { interactionId: args.interactionId, state: 'resolved' } }
    await find(teleport, item => item.type === 'button' && text(item) === '确认').props.onClick(); await settle()
    assert.deepEqual([answered?.instanceId, answered?.interactionId, answered?.confirmed, Object.hasOwn(answered ?? {}, 'handle')], ['work', 'shared-question', true, false])
    assertSameReference(find(teleport, item => item.props.role === 'dialog'), undefined, 'answering closes the question')
    // The next question is answered in another window first: the Host's broadcast closes it here.
    observation({ kind: 'event', event: at(2001, 'interaction.resolved', { interactionId: 'shared-question', method: 'confirm' }) })
    observation({ kind: 'event', event: at(2002, 'interaction.requested', { ...question, interactionId: 'answered-elsewhere', title: '另一台设备上的问题' }) })
    await settle()
    assert.ok(text(teleport).includes('另一台设备上的问题'), 'a new question arrives with the live updates')
    observation({ kind: 'event', event: at(2003, 'interaction.resolved', { interactionId: 'answered-elsewhere', method: 'confirm' }) })
    await settle()
    assertSameReference(find(teleport, item => item.props.role === 'dialog'), undefined, 'a question answered elsewhere closes here')
    assert.equal(calls.some(call => call.command === 'respond_shared_interaction' && call.args.interactionId === 'answered-elsewhere'), false)
    // The extension's title and editor text in one update both apply; neither is applied again
    // when cached updates are shown after F5.
    observation({ kind: 'event', events: [at(2004, 'extension.title_set', { title: '扩展设置的标题' }), at(2005, 'extension.editor_text_set', { text: '扩展填入的草稿' })] }); await settle()
    assert.equal(app.currentDraft, '扩展填入的草稿')
    assert.equal(document.title, '扩展设置的标题', 'a title arriving with editor text is not lost')
    compact.props['onUpdate:modelValue']('之后自己改过的草稿'); await settle()
    observation({ kind: 'event', replayToken: 'shared-questions', event: at(2006, 'extension.editor_text_set', { text: '旧的扩展草稿' }) }); await settle()
    assert.equal(app.currentDraft, '之后自己改过的草稿', 'a replayed editor text does not overwrite what the person typed')
    assert.equal(acquires(), acquiredBefore)
    console.log('PASS: shared questions open from the Work read and live updates, answer without taking the operator connection, close when answered elsewhere; replayed editor text keeps the draft')
  }
  // Mount the input region without App/Layout or a conversation view. It reads
  // the real stores and typed native interface, which are enough to edit and submit.
  mounted.unmount(); await settle(); allowExtension = false
  // 2026-09-30 review: switching Hosts must not inherit an old refresh's disabled controls,
  // and a delayed list read must not bring back a Host whose deletion already succeeded.
  {
    const previousCatalog = { context: { ...context }, savedHosts, revision: hostCatalogRevision, failCatalog }
    const previousHistory = { depth: historyDepth, url: window.location.href }
    historyDepth = 0; window.location.href = 'http://fixture/aludock'
    savedHosts = ['host', 'spare']; hostCatalogRevision = 1; failCatalog = false
    Object.assign(context, { connectionId: 'host', selectionGeneration: 1 })
    const switchPinia = createPinia(), switchApp = useAppStore(switchPinia), switchView = element('switch-host-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(switchPinia)
    mounted.mount(switchView); await settle(); switchApp.selectWork('work'); await settle()
    const refreshButton = () => refreshControl(switchView)
    const openHosts = async () => {
      observation({ kind: 'status', state: 'identity_error' }); await settle()
      const details = find(switchView, item => item.type === 'details' && item.props['aria-label'] === '连接状态')
      find(details, item => item.type === 'button' && text(item) === '连接与配对').props.onClick(); await settle()
    }
    try {
      let finishA, finishB
      bootstrapNative = cut => { bootstrapNative = undefined; return new Promise(resolve => { finishA = () => resolve(cut) }) }
      const refreshA = refreshButton().props.onClick(); await settle()
      await openHosts()
      // 2026-09-30 Chrome: the new Work drawer appeared before the old settings
      // panel's history.go completed; selecting its Work then left for about:blank.
      holdHistoryTraversal = true
      await find(switchView, item => item.type === 'button' && item.props.class === 'host-choice-main' && text(item).includes('Spare')).props.onClick(); await settle()
      finishHistoryTraversal(); await settle()
      find(switchView, item => item.type === 'button' && item.props.class === 'alu-instance-link').props.onClick(); await settle()
      assert.equal(window.location.href, 'http://fixture/aludock', 'selecting the new Host Work stays in the App after the old panel closes')
      assert.equal(switchApp.selectedWorkId, 'work')
      assert.equal(switchApp.activeConnectionId, 'spare')
      assert.equal(refreshButton().props.disabled, false, "Host B's refresh is available while Host A is still waiting")
      bootstrapNative = cut => { bootstrapNative = undefined; return new Promise(resolve => { finishB = () => resolve(cut) }) }
      const refreshB = refreshButton().props.onClick(); await settle()
      assert.equal(typeof finishB, 'function', "Host B's refresh reaches its own request")
      assert.equal(refreshButton().props.disabled, true, 'the current refresh prevents duplicate clicks')
      finishA(); await refreshA; await settle()
      assert.equal(refreshButton().props.disabled, true, "Host A finishing does not clear Host B's pending feedback")
      finishB(); await refreshB; await settle()
      assert.equal(refreshButton().props.disabled, false, "Host B's own completion clears its pending feedback")

      let finishCatalogRead
      hostCatalogNative = cut => { hostCatalogNative = undefined; return new Promise(resolve => { finishCatalogRead = () => resolve(cut) }) }
      const lateRefresh = refreshButton().props.onClick(); await settle()
      await openHosts()
      const deleting = find(switchView, item => item.props['aria-label'] === '从此设备删除 Host').props.onClick(); await settle()
      find(switchView, item => item.type === 'button' && text(item) === '确认').props.onClick(); await deleting; await settle()
      const deletedHostButton = () => find(switchView, item => item.props['aria-label'] === '从此设备删除 Host')
      assertSameReference(deletedHostButton(), undefined, 'the deleted Host leaves the settings list')
      const editor = find(switchView, item => item.type === 'textarea')
      editor.props['onUpdate:modelValue']('keep editing on Host B')
      finishCatalogRead(); await lateRefresh; await settle()
      assertSameReference(deletedHostButton(), undefined, 'the late old list does not bring the deleted Host back')
      assert.equal(switchApp.activeConnectionId, 'spare')
      assert.equal(switchApp.selectedWorkId, 'work')
      assert.equal(switchApp.currentDraft, 'keep editing on Host B')
      assertSameReference(find(switchView, item => item.type === 'textarea'), editor, 'accepting the current list preserves the editor')
    } finally {
      mounted.unmount(); await settle()
      holdHistoryTraversal = false; heldHistoryMoves.length = 0
      historyDepth = previousHistory.depth; window.location.href = previousHistory.url
      Object.assign(context, previousCatalog.context); savedHosts = previousCatalog.savedHosts
      hostCatalogRevision = previousCatalog.revision; failCatalog = previousCatalog.failCatalog
      bootstrapNative = undefined; hostCatalogNative = undefined
    }
  }
  console.log('PASS: new Host refresh stays available / each refresh owns its feedback / delayed list cannot undo deletion or editing')
  const standalonePinia = createPinia()
  const standaloneStore = useAppStore(standalonePinia)
  const standaloneContainer = element('standalone-input')
  mounted = renderer.createApp({ render: () => h(compiled.InputRegion) }).use(standalonePinia)
  mounted.mount(standaloneContainer)
  const standaloneObservation = compiled.useObservationStore(standalonePinia), standaloneOperations = compiled.useOperationsStore(standalonePinia)
  await standaloneObservation.listenFocus(); await standaloneObservation.listenNative(); await standaloneOperations.listenNative()
  failCatalog = false
  await standaloneStore.load(); await standaloneOperations.initialize(); await settle()
  contentSnapshot(); await settle()
  const standaloneEditor = find(standaloneContainer, item => item.type === 'textarea')
  assert.ok(standaloneEditor)
  standaloneEditor.props['onUpdate:modelValue']('independently mounted input')
  let standaloneCapture
  submitNative = args => {
    standaloneCapture = args
    const result = { instance: atHost(work), receipt: { queued: false, delivery: 'prompt' } }
    emit('aludock://operation', { operationId: args.operationId, kind: 'submit_message', connectionId: args.connectionId, instanceId: args.instanceId,
      hostEpoch: args.expectedHostEpoch, runtimeGeneration: args.expectedRuntimeGeneration, sessionId: 'old', editor: args.operationEditor, state: 'succeeded', result })
    return result
  }
  standaloneEditor.props.onKeydown({ key: 'Enter', currentTarget: standaloneEditor, preventDefault() {} })
  await settle()
  assert.equal(standaloneCapture.message, 'independently mounted input')
  assert.equal(standaloneCapture.operationEditor.text, standaloneCapture.message)
  assert.equal(standaloneStore.currentDraft, '')
  assertSameReference(find(standaloneContainer, item => item.type === 'textarea'), standaloneEditor)
  console.log('PASS: independently mounted input / real editor owner and native API / Enter sends / operation claims the frozen draft')

  // #301/#302 upload retention: real App/Pinia/controls, native IPC fixture only.
  mounted.unmount(); await settle()
  storage.clear(); nativeResults.clear(); consumeFailures.clear()
  let uploadApp, uploadContainer
  async function rebuildUploadView() {
    mounted?.unmount(); await settle()
    const pinia = createPinia()
    uploadApp = useAppStore(pinia); uploadContainer = element('upload-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
    mounted.mount(uploadContainer); await settle()
    uploadApp.selectWork('work'); await settle(); contentSnapshot(); await settle()
  }
  const job = token => ({ token, name: `${token}.txt`, sizeBytes: 3, mediaType: 'text/plain', connectionId: 'host', workId: 'work',
    revision: 1, state: 'selected', target: { machineHostId: 'host', ownerHostEpoch: 'epoch', runtimeGeneration: 1 } })
  const uploaded = token => ({ attachment: { fileId: `file-${token}`, name: `${token}.txt`, sizeBytes: 3, mediaType: 'text/plain', sha256: 'a'.repeat(64), storedAt: 'now' }, status: 'stored' })
  const publishJob = async (token, update) => {
    Object.assign(nativeJobs.get(token), update)
    emit('aludock://attachment-progress', structuredClone(nativeJobs.get(token))); await settle()
  }
  const uploadEditor = () => find(uploadContainer, item => item.type === 'textarea')
  const uploadButton = label => find(uploadContainer, item => item.type === 'button' && text(item) === label)
  const chooseJob = async token => {
    nativeJobs.set(token, job(token)); pickedJobs = [nativeJobs.get(token)]
    await find(uploadContainer, item => item.type === 'button' && item.props.title === '添加附件').props.onClick(); await settle()
  }
  await rebuildUploadView()
  // Switching Work: show a complete cached view once, while asking for a fresh
  // Host read. Keep this at the actual App/store/IPC entrance, not a second reader.
  uploadApp.selectWork('other'); await settle()
  assert.equal(calls.findLast(call => call.command === 'start_conversation_follow').args.refresh, true)
  assert.equal(calls.findLast(call => call.command === 'start_conversation_follow').args.latest, true, 'entering another Work starts at its latest records')
  // The Host has not answered yet; leaving and returning to the window is the
  // same visit, so it must not narrow what the reader may already have loaded.
  const followsBeforeRefocus = calls.filter(call => call.command === 'start_conversation_follow').length
  globalThis.__appBoundary.focusChanged({ payload: false }); await settle()
  globalThis.__appBoundary.focusChanged({ payload: true }); await settle()
  assert.equal(calls.filter(call => call.command === 'start_conversation_follow').length, followsBeforeRefocus + 1)
  assert.equal(calls.findLast(call => call.command === 'start_conversation_follow').args.latest, false)
  const otherBootstrap = { ...bootstrap, instance: otherWork, cursor: { ...cursor, instanceId: 'other' }, records: [] }
  observation({ kind: 'snapshot', bootstrap: otherBootstrap, contentToken: 'native-content', canLoadEarlier: true, state: 'connected' })
  const cacheRow = (id, value) => ({ ...bootstrap.records[0], recordId: id, entryId: id, content: [{ type: 'text', text: value }] })
  beforeBatchFrame = frames; immediateAck = true
  emit('aludock://observation', { ...binding, revision: ++revision, deliveryId: 701, update: { kind: 'batch', updates: [
    { revision, update: { kind: 'content', token: 'native-content', change: { kind: 'record_chunk', entryId: 'cached-process', first: true, complete: true, text: JSON.stringify(cacheRow('cached-process', 'CACHED PROCESS')) } } },
  ] } }); await settle()
  assert.equal(text(uploadContainer).includes('CACHED PROCESS'), false, 'do not paint intermediate cached history while opening another Work')
  immediateAck = false
  recordChunk(cacheRow('cached-result', 'CACHED RESULT')); contentChange({ kind: 'checkpoint_end' }); await settle()
  assert.ok(text(uploadContainer).includes('CACHED RESULT'), 'the cached view appears without waiting for Host refresh')
  const editorDuringRefresh = uploadEditor()
  editorDuringRefresh.props['onUpdate:modelValue']('keep this draft')
  const fresh = { ...otherBootstrap, cursor: { ...otherBootstrap.cursor, sequence: 20 } }
  observation({ kind: 'facts', bootstrap: fresh })
  contentChange({ kind: 'checkpoint_begin', bootstrap: fresh })
  recordChunk(cacheRow('host-result', 'LATEST HOST RESULT')); await settle()
  assert.ok(text(uploadContainer).includes('CACHED RESULT'), 'existing content remains readable during the asynchronous refresh')
  assert.equal(text(uploadContainer).includes('LATEST HOST RESULT'), false)
  contentChange({ kind: 'checkpoint_end' }); await settle()
  assert.ok(text(uploadContainer).includes('LATEST HOST RESULT'))
  assertSameReference(uploadEditor(), editorDuringRefresh)
  assert.equal(uploadApp.currentDraft, 'keep this draft')
  uploadApp.selectWork('work'); await settle(); contentSnapshot(); await settle()
  console.log('PASS: Work switch displays cached content once / requests latest asynchronously / applies refresh once / editor preserved')
  // #301/#302: native preview handles use the existing actual attachment card,
  // magnification/save controls and projection. Vue must not override a standard
  // image's native decision merely because an editor fileId preview exists.
  const photo = { ...job('photo'), name: 'photo.png', mediaType: 'image/png', sizeBytes: 68 }
  nativeJobs.set('photo', photo); pickedJobs = [photo]
  await find(uploadContainer, item => item.type === 'button' && item.props.title === '添加附件').props.onClick(); await settle()
  const importedUrl = 'http://aludock-media.localhost/imported-local-handle'
  assert.ok(find(uploadContainer, item => item.type === 'img' && item.props.src === importedUrl), 'attachment preview displays the native handle, not a Blob')
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('image save must not fetch pixels into JS') }
  try {
    find(uploadContainer, item => item.type === 'button' && item.props['aria-label'] === '预览图片附件 photo.png').props.onClick(); await settle()
    for (const outcome of ['cancelled', 'saved']) {
      saveResult = outcome
      await find(uploadContainer, item => item.type === 'button' && text(item) === '保存图片').props.onClick(); await settle()
      assert.equal(text(uploadContainer).includes('图片已保存到所选位置。'), outcome === 'saved')
    }
    find(uploadContainer, item => item.props['aria-label'] === '关闭图片预览').props.onClick(); await settle()
  } finally { globalThis.fetch = previousFetch }
  await publishJob('photo', { state: 'succeeded', revision: 4, result: { status: 'stored', attachment: { ...uploaded('photo').attachment, name: 'photo.png', mediaType: 'image/png', sizeBytes: 68 } } })
  let lastShown = bootstrap.records.at(-1).entryId
  for (const [contentRef, mimeType, expectedHandle] of [['attached-original', 'image/png', 'imported-local-handle'], ['changed-mime', 'image/jpeg', 'different-image-handle']]) {
    const before = calls.length
    appendRecords([{ recordId: contentRef, entryId: contentRef, kind: 'message', source: 'user', visibility: 'conversation', contentComplete: true,
      content: [{ type: 'image', mimeType, contentRef, fileId: 'file-photo' }] }], lastShown); await settle()
    lastShown = contentRef
    assert.ok(calls.slice(before).some(call => call.command === 'conversation_image' && call.args.fileId === 'file-photo' && call.args.contentRef === contentRef && call.args.mimeType === mimeType), 'an editor preview cannot bypass the native image request')
    assert.ok(find(uploadContainer, item => item.type === 'img' && item.props.src === 'http://aludock-media.localhost/' + expectedHandle))
  }
  await rebuildUploadView()
  assert.ok(find(uploadContainer, item => item.type === 'img' && item.props.src === importedUrl), 'view reconstruction restores preview via the retained native job/handle')
  await find(uploadContainer, item => item.type === 'button' && item.props['aria-label'] === '移除附件 photo.png').props.onClick(); await settle()
  nativeJobs.clear(); await rebuildUploadView()
  console.log('PASS: imported native attachment handle / actual preview-save controls / standard image.fileId reaches native despite editor preview / MIME reinterpretation is not overridden / preview rebind')
  // Attachment review P1/P2: actual picker/paste returns, then its A query or
  // admission waits while the editor leaves A. Unaccepted imports are discarded.
  const beginAttachmentSelection = mode => mode === 'pick'
    ? find(uploadContainer, item => item.type === 'button' && item.props.title === '添加附件').props.onClick()
    : uploadEditor().props.onPaste({ preventDefault() {}, clipboardData: { items: [{ kind: 'file', type: 'image/png',
      getAsFile: () => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'paste.png', { type: 'image/png' }) }] } })
  for (const [mode, departure] of [['pick', 'B'], ['paste', 'B'], ['pick', 'A/B/A'], ['paste', 'session']]) {
    const token = `held-${mode}-${departure}`
    nativeJobs.set(token, mode === 'paste' ? { ...job(token), name: token + '.png', mediaType: 'image/png', sizeBytes: 8 } : job(token)); pickedJobs = [nativeJobs.get(token)]
    const uploadsBefore = calls.filter(call => call.command === 'upload_attachment').length
    const removalsBefore = calls.filter(call => call.command === 'remove_attachment').length
    deferJobSnapshot = true; releaseJobSnapshot = undefined
    const choosing = beginAttachmentSelection(mode); await settle()
    assert.equal(typeof releaseJobSnapshot, 'function')
    if (departure === 'session') uploadApp.selectedWork.executor.piSessionId = 'replacement-session'
    else {
      uploadApp.selectWork('other')
      // No render tick between these visits: epoch invalidation must be synchronous.
      if (departure === 'A/B/A') uploadApp.selectWork('work')
    }
    await settle()
    if (departure === 'B') {
      uploadEditor().props['onUpdate:modelValue']('B can send while A is choosing files'); await settle()
      assert.equal(find(uploadContainer, item => item.props.class === 'alu-send-btn').props.disabled, false)
    }
    const untouchedDraft = uploadApp.currentDraft
    releaseJobSnapshot(); await choosing; await settle()
    assert.equal(uploadApp.currentPendingAttachments.length, 0)
    assert.equal(uploadApp.currentDraft, untouchedDraft)
    const pending = JSON.parse(storage.get('aludock.uiState')).connections.host.pendingAttachments
    assert.equal(pending.other?.length ?? 0, 0, 'A source must not be persisted as a B selection')
    assert.equal(pending.work?.length ?? 0, 0, 'returning to A does not revive the old handoff')
    assert.equal(calls.filter(call => call.command === 'upload_attachment').length, uploadsBefore)
    assert.equal(calls.filter(call => call.command === 'remove_attachment').length, removalsBefore + 1)
    assert.equal(nativeJobs.has(token), false)
    assert.equal(text(uploadContainer).includes('该附件不属于当前工作'), false)
    uploadApp.selectWork('work'); await settle()
    assert.equal(text(uploadContainer).includes(token), false, 'leaving before selection acceptance does not create a second attachment tray')
    nativeJobs.clear(); await rebuildUploadView()
  }
  for (const roundTrip of [false, true]) {
    const token = `late-reject-${roundTrip}`
    nativeJobs.set(token, job(token)); pickedJobs = [nativeJobs.get(token)]
    let rejectAdmission
    uploadNative = args => { assert.equal(args.workId, 'work'); return new Promise((_resolve, reject) => { rejectAdmission = reject }) }
    await beginAttachmentSelection('pick'); await settle()
    assert.equal(typeof rejectAdmission, 'function')
    assert.equal(uploadApp.currentPendingAttachments[0].jobId, token)
    uploadApp.selectWork('other')
    if (roundTrip) uploadApp.selectWork('work')
    await settle()
    const before = JSON.stringify(uploadApp.currentPendingAttachments)
    const errorText = 'A 的附件接纳失败，请在 A 重新选择。'
    rejectAdmission({ code: 'resource_unavailable', message: errorText }); await settle()
    assert.equal(text(uploadContainer).includes(errorText), false, 'old admission feedback cannot enter B or a newly rebound A view')
    assert.equal(JSON.stringify(uploadApp.currentPendingAttachments), before)
    assert.equal(calls.some(call => call.command === 'upload_attachment' && call.args.token === token && call.args.workId === 'other'), false)
    assert.equal(nativeJobs.has(token), true)
    const pending = JSON.parse(storage.get('aludock.uiState')).connections.host.pendingAttachments
    assert.equal(pending.work[0].jobId, token)
    assert.equal(pending.other?.length ?? 0, 0)
    uploadApp.selectWork('work'); await settle()
    uploadApp.setPendingAttachments([]); nativeJobs.clear(); uploadNative = undefined
    await rebuildUploadView()
  }
  console.log('PASS: picker/paste held query and late upload rejection stay with original Work; A/B/A cannot revive handoff or feedback; unaccepted imports discarded')
  // #650: dropping files on the window, or pasting files copied in a file
  // manager, adds them like picked files. Native holds the paths; the page only
  // names the drop.
  {
    const dropHint = () => find(teleport, item => item.props.class === 'alu-file-drop')
    const uploadedTokens = () => calls.filter(call => call.command === 'upload_attachment').map(call => call.args.token)
    emit('aludock://file-drag', { state: 'over' }); await settle()
    assert.ok(text(dropHint() ?? element('none')).includes('松开添加附件'), 'dragging files over the window says they can be dropped')
    emit('aludock://file-drag', { state: 'left' }); await settle()
    assert.equal(dropHint(), undefined, 'the hint goes away when the drag leaves the window')
    const art = { ...job('art'), name: '角色立绘.gif', mediaType: 'image/gif' }, scene = { ...job('scene'), name: 'scene.psd', mediaType: 'image/vnd.adobe.photoshop' }
    nativeJobs.set('art', art); nativeJobs.set('scene', scene); droppedJobs = [art, scene]
    emit('aludock://file-drag', { state: 'over' }); await settle()
    emit('aludock://file-drag', { state: 'dropped', dropId: 7 }); await settle()
    assert.equal(dropHint(), undefined)
    const dropped = calls.findLast(call => call.command === 'stage_dropped_files')?.args
    assert.equal(dropped?.workId, 'work'); assert.equal(dropped?.dropId, 7)
    for (const name of ['角色立绘.gif', 'scene.psd']) assert.ok(text(uploadContainer).includes(name), `dropped ${name} is in the attachment tray`)
    assert.deepEqual(uploadedTokens().slice(-2).sort(), ['art', 'scene'], 'dropped files start uploading like picked files')
    uploadApp.setPendingAttachments([]); nativeJobs.clear(); await rebuildUploadView()

    // Explorer's Ctrl+C on a sound and a picture: both come in under their own
    // names, the picture as a file rather than as pasted image data.
    const sound = { ...job('sound'), name: 'theme.ogg', mediaType: 'audio/ogg' }, picture = { ...job('picture'), name: '立绘.png', mediaType: 'image/png' }
    nativeJobs.set('sound', sound); nativeJobs.set('picture', picture); clipboardFiles = [sound, picture]
    const imagePastesBefore = calls.filter(call => call.command === 'stage_clipboard_image').length
    let prevented = false
    await uploadEditor().props.onPaste({ preventDefault() { prevented = true }, clipboardData: { items: [
      { kind: 'file', type: '', getAsFile: () => new File([new Uint8Array([79, 103, 103, 83])], 'theme.ogg') },
      { kind: 'file', type: 'image/png', getAsFile: () => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], '立绘.png', { type: 'image/png' }) },
    ] } }); await settle()
    assert.ok(prevented, 'the copied files are not pasted into the text')
    for (const name of ['theme.ogg', '立绘.png']) assert.ok(text(uploadContainer).includes(name), `pasted ${name} is in the attachment tray`)
    assert.equal(calls.filter(call => call.command === 'stage_clipboard_image').length, imagePastesBefore, 'a copied picture keeps its file, not a re-encoded paste')
    assert.deepEqual(uploadedTokens().slice(-2).sort(), ['picture', 'sound'])
    clipboardFiles = null; uploadApp.setPendingAttachments([]); nativeJobs.clear(); await rebuildUploadView()
  }
  console.log('PASS: dropped files and files copied in a file manager become attachments under their own names')
  // Upload-state review P1: storage failure blocked unrelated control buttons.
  // These actions freeze the real target, but never claim or clear this editor.
  const countCalls = command => calls.filter(call => call.command === command).length
  const assertControlTarget = command => {
    const args = calls.findLast(call => call.command === command)?.args
    assert.ok(args, `${command} must reach native even when draft storage is full`)
    assert.deepEqual({ connectionId: args.connectionId, selectionGeneration: args.selectionGeneration, instanceId: args.instanceId,
      expectedHostEpoch: args.expectedHostEpoch, expectedRuntimeGeneration: args.expectedRuntimeGeneration, operationEditor: args.operationEditor },
    { connectionId: 'host', selectionGeneration: 1, instanceId: 'work', expectedHostEpoch: 'epoch', expectedRuntimeGeneration: 1, operationEditor: null })
  }
  const controlResult = (kind, args, result) => {
    const operation = { operationId: args.operationId, kind, connectionId: 'host', instanceId: 'work', hostEpoch: 'epoch', runtimeGeneration: 1,
      sessionId: '', editor: null, state: 'succeeded', result }
    nativeResults.set(operation.operationId, operation); emit('aludock://operation', operation)
    return result
  }
  // What the Host does on Stop: publish the final state on the Work's live
  // events and retire it from its list, then reply.
  const hostStop = args => {
    const sequence = journalAt('work', 1)
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 1, sequence: sequence + 1, occurredAt: 'now', eventType: 'instance.stopped', data: { cleanupErrors: [] } } })
    observation({ kind: 'event', event: { instanceId: 'work', runtimeGeneration: 1, sequence: sequence + 2, occurredAt: 'now', eventType: 'instance.state_changed',
      data: { lifecycle: 'stopped', execution: 'unavailable', compacting: false, pending: { steering: 0, followUp: 0, total: 0 } } } })
    retiredWorks.add('work')
    return controlResult('stop_work', args, { receipt: { operationId: args.operationId, alreadyStopped: false }, instance: atHost({ ...work, lifecycle: 'stopped', execution: 'unavailable', ownerHostEpoch: undefined }) })
  }
  uploadEditor().props['onUpdate:modelValue']('draft must survive control buttons')
  uploadApp.flushLocalState()
  const persistedEditor = storage.get('aludock.uiState')
  observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: { ...work, execution: 'running' }, cursor: nextCursor() }, contentToken: 'storage-controls', state: 'connected' }); await settle()
  failStorage = true
  abortNative = args => controlResult('abort_run', args, { receipt: { instanceId: 'work', restored: [], inFlight: [] }, instance: atHost(work) })
  const abortsBefore = countCalls('abort_run')
  await find(uploadContainer, item => item.type === 'button' && String(item.props.class).includes('alu-stop-run')).props.onClick(); await settle()
  assert.equal(countCalls('abort_run'), abortsBefore + 1)
  assertControlTarget('abort_run')
  assert.equal(uploadApp.currentDraft, 'draft must survive control buttons')
  contentSnapshot(); await settle()
  modelNative = args => controlResult('set_model', args, atHost(work))
  find(uploadContainer, item => String(item.props.class ?? '').includes('alu-nav-selector-model')).props.onClick(); await settle()
  const modelsBefore = countCalls('set_model')
  await find(uploadContainer, item => item.props.id === 'cc-opt-0').props.onClick(); await settle()
  assert.equal(countCalls('set_model'), modelsBefore + 1)
  assertControlTarget('set_model')
  assert.equal(uploadApp.currentDraft, 'draft must survive control buttons')
  const unsavedSendsBefore = countCalls('submit_message')
  await find(uploadContainer, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap')).props.onSubmit({ preventDefault() {} }); await settle()
  assert.equal(countCalls('submit_message'), unsavedSendsBefore, 'ordinary message sending keeps its strong storage gate')
  find(uploadContainer, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
  stopNative = hostStop
  const stopsBefore = countCalls('stop_work')
  find(uploadContainer, item => item.type === 'button' && text(item).includes('Stop Work')).props.onClick(); await settle()
  const stopConfirm = find(uploadContainer, item => item.props.role === 'dialog' && item.props['aria-label'] === '停止当前工作？')
  find(stopConfirm, item => item.type === 'button' && text(item) === '确认').props.onClick(); await settle()
  assert.equal(countCalls('stop_work'), stopsBefore + 1)
  assertControlTarget('stop_work')
  assert.equal(uploadApp.works.some(item => item.id === 'work'), false, 'the stopped Work leaves with the list the Host returns')
  assert.equal(storage.get('aludock.uiState'), persistedEditor)
  // The local /stop shortcut must not reintroduce the same editor-storage gate.
  // That scenario starts from a fresh Host where this Work is running.
  retiredWorks.delete('work')
  await rebuildUploadView()
  uploadEditor().props['onUpdate:modelValue']('/stop')
  const shortcut = find(uploadContainer, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap')).props.onSubmit({ preventDefault() {} })
  await settle()
  const shortcutConfirm = find(uploadContainer, item => item.props.role === 'dialog' && item.props['aria-label'] === '停止当前工作？')
  assert.ok(shortcutConfirm)
  find(shortcutConfirm, item => item.type === 'button' && text(item) === '确认').props.onClick(); await shortcut; await settle()
  assert.equal(countCalls('stop_work'), stopsBefore + 2, 'if optional command-text cleanup cannot be saved, Stop still runs')
  assertControlTarget('stop_work')
  assert.equal(uploadApp.works.some(item => item.id === 'work'), false)
  failStorage = false; modelNative = undefined
  retiredWorks.delete('work')
  await rebuildUploadView()
  console.log('PASS: full storage permits target-only controls and Queue retrieval; ordinary send keeps durable capture')
  const uploadsBefore = calls.filter(call => call.command === 'upload_attachment').length
  await chooseJob('first')
  uploadEditor().props['onUpdate:modelValue']('keep typing while uploading'); await settle()
  const selectUploadingWork = async index => {
    find(uploadContainer, item => item.type === 'button' && String(item.props['aria-label']).startsWith('打开工作列表')).props.onClick(); await settle()
    const link = all(uploadContainer, item => item.type === 'button' && item.props.class === 'alu-instance-link')[index]
    assert.ok(!link.props.disabled, 'an upload does not disable Work navigation')
    link.props.onClick(); await settle()
  }
  await selectUploadingWork(1)
  assert.equal(uploadApp.selectedWorkId, 'other')
  assert.equal(text(uploadContainer).includes('first.txt'), false)
  await selectUploadingWork(0)
  assert.equal(uploadApp.currentPendingAttachments[0].jobId, 'first')
  assert.ok(text(uploadContainer).includes('first.txt'))
  await rebuildUploadView()
  assert.equal(calls.filter(call => call.command === 'upload_attachment').length, uploadsBefore + 1, 'Work A/B/A and rebuilt App read retained progress; neither replays upload')
  assert.equal(uploadApp.currentDraft, 'keep typing while uploading')
  // #306: Stop is a separate intent, not an attachment lifecycle transition.
  find(uploadContainer, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
  find(uploadContainer, item => item.type === 'button' && text(item).includes('Stop Work')).props.onClick(); await settle()
  const uploadingStop = find(uploadContainer, item => item.props.role === 'dialog' && item.props['aria-label'] === '停止当前工作？')
  assert.ok(uploadingStop, 'Stop confirmation is available during upload')
  find(uploadingStop, item => item.type === 'button' && text(item) === '确认').props.onClick(); await settle()
  assert.equal(countCalls('stop_work'), stopsBefore + 3)
  assert.equal(calls.findLast(call => call.command === 'stop_work').args.instanceId, 'work')
  assert.equal(nativeJobs.get('first').state, 'uploading')
  assert.equal(nativeJobs.get('first').workId, 'work')
  // The checks below start again from a Host where this Work is running.
  retiredWorks.delete('work')
  await rebuildUploadView()
  failStorage = true
  await publishJob('first', { state: 'succeeded', revision: 3, result: uploaded('first') })
  assert.equal(uploadApp.currentPendingAttachments.length, 1)
  assert.equal(uploadApp.currentAttachments.length, 0, 'receipt remains native when pending→uploaded JSON cannot be saved')
  failStorage = false
  await find(uploadContainer, item => item.props['aria-label'] === '重试处理 first.txt').props.onClick(); await settle()
  assert.equal(uploadApp.currentAttachments[0].fileId, 'file-first')
  assert.equal(uploadApp.currentPendingAttachments.length, 0)
  assert.equal(calls.filter(call => call.command === 'upload_attachment').length, uploadsBefore + 1, 'retry only saves the retained receipt')
  assert.equal(uploadApp.currentDraft, 'keep typing while uploading', 'text edits do not revoke attachment selection')
  failStorage = true
  await find(uploadContainer, item => item.props['aria-label'] === '移除附件 first.txt').props.onClick(); await settle()
  assert.equal(uploadApp.currentAttachments.length, 1, 'failed removal does not publish a false accepted editor')
  failStorage = false
  deferJobSnapshot = true
  emit('aludock://attachment-progress', nativeJobs.get('first')); await settle()
  await find(uploadContainer, item => item.props['aria-label'] === '移除附件 first.txt').props.onClick(); await settle()
  releaseJobSnapshot(); await settle()
  assert.equal(text(uploadContainer).includes('first.txt'), false, 'an older full snapshot cannot restore an already removed native job')
  // Duplicate old notifications cannot reconstruct a deleted selection.
  nativeJobs.set('first', { ...job('first'), state: 'succeeded', revision: 3, result: uploaded('first') })
  emit('aludock://attachment-progress', nativeJobs.get('first')); await settle()
  assert.equal(uploadApp.currentAttachments.length, 0)
  await chooseJob('second')
  await publishJob('second', { state: 'succeeded', revision: 3, result: uploaded('second') })
  context.selectionGeneration++
  await rebuildUploadView()
  assert.equal(uploadApp.currentAttachments[0].localUpload.selectionGeneration, 1, 'the original receipt is preserved across a new IPC binding')
  assert.equal(uploadApp.connectionContext.selectionGeneration, 2)
  nativeJobs.delete('second') // A permanent Host receipt needs no process-local upload job to send.
  const sendsBefore = calls.filter(call => call.command === 'submit_message').length
  // A full local capture must succeed before native receives any send.
  failStorage = true
  await find(uploadContainer, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap')).props.onSubmit({ preventDefault() {} }); await settle()
  assert.equal(calls.filter(call => call.command === 'submit_message').length, sendsBefore)
  failStorage = false
  submitNative = args => {
    const result = { instance: atHost(work), receipt: { queued: true, delivery: 'followUp' } }
    const operation = { operationId: args.operationId, kind: 'submit_message', connectionId: 'host', instanceId: 'work', hostEpoch: 'epoch', runtimeGeneration: 1,
      sessionId: 'old', editor: args.operationEditor, state: 'succeeded', result }
    failStorage = true; nativeResults.set(operation.operationId, JSON.parse(JSON.stringify(operation))); emit('aludock://operation', operation)
    return result
  }
  await find(uploadContainer, item => item.type === 'form' && String(item.props.class).includes('alu-input-wrap')).props.onSubmit({ preventDefault() {} }); await settle()
  assert.equal(nativeResults.size, 1, 'known send receipt is not consumed when local cleanup fails')
  assert.equal(uploadApp.currentAttachments.length, 1)
  await rebuildUploadView()
  assert.equal(nativeResults.size, 1)
  assert.equal(uploadApp.currentAttachments.length, 1)
  failStorage = false
  await uploadButton('重试关闭').props.onClick(); await settle()
  assert.equal(nativeResults.size, 0)
  assert.equal(uploadApp.currentAttachments.length, 0)
  nativeJobs.set('second', { ...job('second'), state: 'succeeded', revision: 3, result: uploaded('second') })
  await publishJob('second', { revision: 3 })
  assert.equal(uploadApp.currentAttachments.length, 0, 'sent attachments do not return from repeated upload snapshots')
  assert.equal(calls.filter(call => call.command === 'submit_message').length, sendsBefore + 1, 'F5 and acknowledgement retry do not resend')
  // Android incident: sent uploads and unselected native jobs must not create an
  // accumulating, undeletable second tray above the editor, including after F5.
  assert.equal(text(uploadContainer).includes('second.txt'), false)
  nativeJobs.clear(); nativeJobs.set('orphan', job('orphan'))
  await rebuildUploadView()
  assert.equal(uploadApp.currentPendingAttachments.length, 0)
  assert.equal(text(uploadContainer).includes('保留的附件'), false)
  assert.equal(text(uploadContainer).includes('orphan.txt'), false)
  await chooseJob('orphan')
  assert.equal(uploadApp.currentPendingAttachments[0].jobId, 'orphan')
  uploadApp.applyWorkSnapshot(atHost({ ...work, runtimeGeneration: 2, executor: { kind: 'pi', piSessionId: 'changed-session' } })); await settle()
  await publishJob('orphan', { state: 'succeeded', revision: 3, result: uploaded('orphan') })
  assert.equal(uploadApp.currentAttachments.length, 0, 'real Session replacement revokes the old pending selection')
  console.log('PASS: App upload query/progress + A/B/A + reconstructed frontend + later typing + no unsolicited upload-history tray + deletion/queued-send duplicate snapshots + local save failures')

  // Review of the late-reply fix: Stop's final events arrive first; a Model reply
  // the Host wrote while the Work was still running arrives afterwards, both
  // before and after the Host's list drops the Work. It may not bring the Work back.
  {
    storage.clear(); nativeResults.clear(); consumeFailures.clear()
    mounted?.unmount(); await settle()
    const stopPinia = createPinia(), stopApp = useAppStore(stopPinia), stopView = element('stop-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(stopPinia)
    mounted.mount(stopView); await settle()
    stopApp.selectWork('work'); await settle(); contentSnapshot(); await settle()
    const modelReply = { operationId: 'model-before-stop', kind: 'set_model', connectionId: 'host', instanceId: 'work', hostEpoch: 'epoch', runtimeGeneration: 1,
      sessionId: '', editor: null, state: 'succeeded', result: atHost(work) }
    let finishStop, releaseList
    holdWorkCatalog = new Promise(resolve => { releaseList = resolve })
    stopNative = args => new Promise(resolve => { const result = hostStop(args); finishStop = () => resolve(result) })
    find(stopView, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
    find(stopView, item => item.type === 'button' && text(item).includes('Stop Work')).props.onClick(); await settle()
    find(find(stopView, item => item.props.role === 'dialog' && item.props['aria-label'] === '停止当前工作？'), item => item.type === 'button' && text(item) === '确认').props.onClick(); await settle()
    emit('aludock://operation', { ...modelReply }); await settle()
    assert.equal(stopApp.works.find(item => item.id === 'work')?.lifecycle, 'stopped', 'a reply written before Stop does not make the stopped Work active again')
    assertSameReference(find(stopView, item => item.props['aria-label'] === '消息编辑器'), undefined, 'the stopped Work offers no editor')
    finishStop(); releaseList(); holdWorkCatalog = undefined; await settle()
    assert.equal(stopApp.works.some(item => item.id === 'work'), false, 'the stopped Work leaves with the list the Host returns')
    emit('aludock://operation', { ...modelReply, operationId: 'model-before-stop-replayed' }); await settle()
    assert.equal(stopApp.works.some(item => item.id === 'work'), false, 'a late reply cannot put a Work the Host no longer lists back into the list')
    stopNative = undefined; retiredWorks.delete('work')
  }
  console.log('PASS: Stop events first, older reply later: the Work stays stopped and, once the Host drops it, stays out of the list')

  // Continue: the Host's answer makes the lost Work active and followed at once,
  // without waiting for the next list read.
  {
    const lost = { ...otherWork, id: 'lost-work', eventCursor: { ...otherWork.eventCursor, instanceId: 'lost-work' }, lifecycle: 'host_lost', execution: 'unavailable', reopenable: true, ownerHostEpoch: undefined }
    extraListed = [lost]
    storage.clear(); nativeResults.clear(); consumeFailures.clear()
    mounted?.unmount(); await settle()
    const continuePinia = createPinia(), continueApp = useAppStore(continuePinia), continueView = element('continue-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(continuePinia)
    mounted.mount(continueView); await settle()
    continueApp.selectWork('lost-work'); await settle()
    const continued = atHost({ ...lost, lifecycle: 'active', execution: 'idle', reopenable: false, ownerHostEpoch: 'epoch', runtimeGeneration: 2 })
    reopenNative = () => { extraListed = [continued]; return continued }
    let releaseList
    holdWorkCatalog = new Promise(resolve => { releaseList = resolve })
    await find(continueView, item => item.type === 'button' && item.props.class === 'alu-work-state-primary').props.onClick(); await settle()
    assert.equal(continueApp.selectedWork?.lifecycle, 'active', 'the continued Work is active before the list is read again')
    assert.ok(find(continueView, item => item.props['aria-label'] === '消息编辑器'), 'its editor is available at once')
    assert.equal(calls.findLast(call => call.command === 'start_conversation_follow')?.args.instanceId, 'lost-work', 'following starts for the continued Work')
    releaseList(); holdWorkCatalog = undefined; await settle()
    extraListed = []; reopenNative = undefined
  }
  console.log('PASS: Continue opens the Work from the Host answer without waiting for the list')

  // Reopen's missing trust UI (#304): answer on the original Work, or cancel without reopening it.
  {
    mounted?.unmount(); await settle()
    storage.clear(); nativeResults.clear(); consumeFailures.clear()
    const lost = { ...otherWork, id: 'trust-work', displayName: 'Trust Work', cwd: '/original', lifecycle: 'host_lost', execution: 'unavailable', reopenable: true, ownerHostEpoch: undefined }
    extraListed = [lost]
    const pinia = createPinia(), trustApp = useAppStore(pinia), view = element('trust-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
    mounted.mount(view); await settle()
    trustApp.selectWork(lost.id); await settle()
    const dialog = () => find(view, item => item.props.role === 'dialog' && item.props['aria-label'] === '继续 Work 前确认信任')
    const button = label => find(dialog(), item => item.type === 'button' && text(item) === label)
    const start = async () => {
      const entry = find(view, item => item.type === 'button' && item.props.class === 'alu-work-state-primary')
      assert.ok(!!entry); entry.props.onClick(); await settle()
      assert.ok(!!dialog(), 'Continue opens its trust choice instead of sending the user to a terminal')
      assert.ok(text(dialog()).includes('/canonical/project'), 'the directory to be trusted comes from the challenge')
    }
    reopenNative = args => { throw { code: 'project_trust_required', operationId: args.operationId, details: { operationId: args.operationId, challengeId: 'reopen-challenge', cwd: '/canonical/project' } } }
    await start()
    const firstCount = calls.filter(call => call.command === 'reopen_work').length
    button('取消').props.onClick(); await settle()
    assert.equal(calls.filter(call => call.command === 'reopen_work').length, firstCount, 'cancelling sends no trust decision')
    assert.equal(trustApp.selectedWork.lifecycle, 'host_lost')
    for (const dismiss of [
      () => { for (const handler of windowEvents.get('keydown') ?? []) handler({ key: 'Escape', isComposing: false, preventDefault() {}, stopPropagation() {} }) },
      firePopstate,
    ]) {
      await start()
      const count = calls.filter(call => call.command === 'reopen_work').length
      dismiss(); await settle()
      assert.equal(!!dialog(), false, 'Escape and Back cancel the trust choice')
      assert.equal(calls.filter(call => call.command === 'reopen_work').length, count)
    }
    await start()
    const staleCount = calls.filter(call => call.command === 'reopen_work').length
    const staleChoice = button('仅本次信任')
    trustApp.selectWork('other'); await settle()
    assert.equal(!!dialog(), false, 'switching Work dismisses the old trust question')
    staleChoice.props.onClick(); await settle()
    assert.equal(calls.filter(call => call.command === 'reopen_work').length, staleCount, 'an old choice cannot authorize a different page')
    for (const [label, decision] of [['仅本次信任', 'trust_once'], ['信任并继续', 'trust_and_remember']]) {
      const target = { ...lost, id: `trust-${decision}` }
      extraListed.push(target); await trustApp.refreshWorksQuietly(); trustApp.selectWork(target.id); await settle()
      await start()
      const original = calls.findLast(call => call.command === 'reopen_work').args
      reopenNative = args => atHost({ ...target, lifecycle: 'active', execution: 'idle', reopenable: false, ownerHostEpoch: 'epoch', runtimeGeneration: 2 })
      button(label).props.onClick(); await settle()
      const continued = calls.findLast(call => call.command === 'reopen_work').args
      assert.deepEqual([continued.instanceId, continued.operationId, continued.trustChallengeId, continued.projectTrustDecision], [target.id, original.operationId, 'reopen-challenge', decision])
      assert.deepEqual([continued.connectionId, continued.selectionGeneration, continued.expectedHostEpoch, continued.expectedRuntimeGeneration], [original.connectionId, original.selectionGeneration, original.expectedHostEpoch, original.expectedRuntimeGeneration], 'trust continues the frozen original target')
      assert.equal(trustApp.selectedWork.lifecycle, 'active')
      assert.equal(!!dialog(), false)
      reopenNative = args => { throw { code: 'project_trust_required', operationId: args.operationId, details: { operationId: args.operationId, challengeId: 'reopen-challenge', cwd: '/canonical/project' } } }
    }
    extraListed = []; reopenNative = undefined
    console.log('PASS: Continue trust: directory shown, cancel and Work switch leave it stopped, both explicit choices reuse the original operation and target')
  }

  // RC67 Continue: native observation can finish after leaving the page. A second
  // disconnect ends pending and the result offers a read, not another mutation.
  {
    mounted?.unmount(); await settle()
    storage.clear(); nativeResults.clear(); consumeFailures.clear()
    const lost = { ...otherWork, id: 'late-continue', displayName: 'Late Work', lifecycle: 'host_lost', execution: 'unavailable', reopenable: true, ownerHostEpoch: undefined }
    extraListed = [lost]
    const pinia = createPinia(), app = useAppStore(pinia), view = element('late-continue-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia); mounted.mount(view); await settle()
    app.selectWork(lost.id); await settle()
    let finish, operation
    const publish = value => { nativeResults.set(value.operationId, value); emit('aludock://operation', value) }
    reopenNative = args => new Promise(resolve => {
      operation = { operationId: args.operationId, kind: 'reopen_work', connectionId: 'host', instanceId: args.instanceId, hostEpoch: 'epoch',
        runtimeGeneration: 1, sessionId: '', editor: null, state: 'pending' }
      publish(operation); finish = resolve
    })
    find(view, item => item.type === 'button' && item.props.class === 'alu-work-state-primary').props.onClick(); await settle()
    assert.ok(text(view).includes('你可以离开此页'), 'Continue explains that waiting does not require staying on this page')
    assert.equal(find(view, item => item.type === 'button' && item.props.class === 'alu-work-state-primary').props.disabled, true)
    const continued = atHost({ ...lost, lifecycle: 'active', execution: 'idle', reopenable: false, ownerHostEpoch: 'epoch', runtimeGeneration: 2 })
    extraListed = [continued]; await app.refreshWorksQuietly(); await settle()
    // Another entrance has already observed recovery, while this native operation
    // and its original button Promise are both still pending.
    find(view, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle()
    find(view, item => item.type === 'button' && text(item).includes('Stop Work')).props.onClick(); await settle()
    const stopDialog = find(view, item => item.props.role === 'dialog' && item.props['aria-label'] === '停止当前工作？')
    assert.ok(!!stopDialog, 'an old Continue does not prevent stopping the newly active Work')
    find(stopDialog, item => item.type === 'button' && text(item) === '取消').props.onClick(); await settle()
    app.selectWork('other'); await settle()
    const editor = find(view, item => item.props['aria-label'] === '消息编辑器')
    assert.ok(!!editor)
    publish({ ...operation, state: 'succeeded', result: continued }); finish(continued); await settle()
    assert.equal(app.selectedWork.id, 'other', 'late Continue does not take the page from another Work')
    assertSameReference(find(view, item => item.props['aria-label'] === '消息编辑器'), editor, 'another Work keeps its editor')
    app.selectWork(lost.id); await settle()
    assert.equal(app.selectedWork.lifecycle, 'active', 'returning opens the same continued Work')
    assert.equal(calls.findLast(call => call.command === 'start_conversation_follow').args.instanceId, lost.id)

    const unknown = { ...lost, id: 'unknown-continue' }
    extraListed.push(unknown); await app.refreshWorksQuietly(); app.selectWork(unknown.id); await settle()
    reopenNative = args => {
      const error = { code: 'effect_unknown', outcomeUnknown: true, operationId: args.operationId }
      publish({ ...operation, operationId: args.operationId, instanceId: unknown.id, state: 'unknown', error })
      throw error
    }
    await find(view, item => item.type === 'button' && item.props.class === 'alu-work-state-primary').props.onClick(); await settle()
    assert.equal(find(view, item => item.type === 'button' && item.props.class === 'alu-work-state-primary').props.disabled, false, 'another disconnection ends waiting')
    assert.ok(text(view).includes('不要直接重复继续'))
    const count = calls.filter(call => call.command === 'reopen_work').length
    extraListed = [continued, atHost({ ...unknown, lifecycle: 'active', execution: 'idle', reopenable: false, ownerHostEpoch: 'epoch', runtimeGeneration: 2 })]
    await find(view, item => item.type === 'button' && text(item) === '查看当前状态').props.onClick(); await settle()
    assert.equal(calls.filter(call => call.command === 'reopen_work').length, count, 'checking the result does not send Continue again')
    assert.equal(app.selectedWork.id, unknown.id)
    assert.equal(app.selectedWork.lifecycle, 'active')
    assert.equal(!!find(view, item => item.props.class === 'alu-composer-error'), false, 'confirmed recovery must not keep presenting the lost Continue as a new failure')
    extraListed = []; reopenNative = undefined
    console.log('PASS: Continue survives leaving the page; second disconnection ends waiting and checking current state opens the same Work without replay')
  }

  // #359: quick buttons in the input card. Real App, Pinia, palette and editor; only native IPC is a fixture.
  {
    storage.clear(); nativeResults.clear(); consumeFailures.clear(); nativeJobs.clear(); pickedJobs = []
    let quickApp, quickView
    const mountQuickView = async () => {
      mounted?.unmount(); await settle()
      const pinia = createPinia()
      quickApp = useAppStore(pinia); quickView = element('quick-buttons-app')
      mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
      mounted.mount(quickView); await settle()
      quickApp.selectWork('work'); await settle(); contentSnapshot(); await settle()
    }
    const row = () => find(quickView, item => item.props.class === 'alu-quick-buttons')
    const rowNames = () => row() ? all(row(), item => item.type === 'button').map(text) : []
    const quickButton = name => all(row(), item => item.type === 'button').find(item => text(item) === name)
    const editor = () => find(quickView, item => item.type === 'textarea' && item.props.placeholder === '输入消息…')
    const openPalette = async () => { find(quickView, item => item.type === 'button' && String(item.props.title).startsWith('打开命令中心')).props.onClick(); await settle() }
    const closeDialog = async () => { find(quickView, item => item.type === 'button' && item.props['aria-label'] === '关闭').props.onClick(); await settle() }
    const openManager = async () => {
      await openPalette()
      find(quickView, item => item.type === 'button' && String(item.props.class).includes('cmd-palette-item') && text(item).includes('管理快捷按钮')).props.onClick(); await settle()
    }
    const form = () => find(quickView, item => item.type === 'form' && String(item.props.class).includes('quick-button-form'))
    const formText = () => find(form(), item => item.type === 'textarea')
    const sends = () => calls.filter(call => call.command === 'submit_message').length

    catalogNative = () => ({ commands: [{ name: 'codex-fast', referenceId: 'codex-fast-ref', source: { kind: 'extension' }, contentAvailable: false }], total: 1, truncated: false })
    await mountQuickView()
    assert.deepEqual(rowNames(), ['恢复', 'Tree'], 'a device without saved buttons starts with 恢复 and Tree')
    editor().props['onUpdate:modelValue']('half-typed draft')
    await quickButton('恢复').props.onClick(); await settle()
    assert.ok(find(quickView, item => item.props.role === 'dialog' && item.props['aria-label'] === '恢复 Session'), '恢复 is /resume sent at once, which opens the saved Sessions')
    await closeDialog()

    // Pinning a command opens the form with room for an argument; saving adds it to the row.
    await openPalette()
    find(quickView, item => item.type === 'button' && item.props['aria-label'] === '把 /codex-fast 做成快捷按钮').props.onClick(); await settle()
    assert.equal(formText().value, '/codex-fast ', 'the pinned command waits for its argument')
    formText().props['onUpdate:modelValue']('/codex-fast all')
    await form().props.onSubmit({ preventDefault() {} }); await settle()
    assert.deepEqual(rowNames(), ['恢复', 'Tree', 'codex-fast'])
    await closeDialog()

    // 立即发送 sends only the button's text: the half-typed draft, its attachments and retrieved images stay.
    let quickSend
    submitNative = async args => { quickSend = args; return { receipt: { queued: false, delivery: 'prompt' }, instance: atHost(work) } }
    assert.equal(quickButton('codex-fast').props.disabled, false)
    await quickButton('codex-fast').props.onClick(); await settle()
    assert.equal(quickSend?.message, '/codex-fast all', 'the button sends its whole line, argument included')
    assert.equal(quickSend.operationEditor, null, 'the send claims no editor, so its success cannot clear the draft')
    assert.deepEqual([quickSend.attachmentFileIds, quickSend.textOnly], [[], true], 'attachments and retrieved images stay with the editor')
    assert.equal(quickApp.currentDraft, 'half-typed draft')

    // A lost quick-send reply is reported once, like any send, and does not lock the buttons.
    // Native records the send under the Session the request names (an editor send names it in its capture).
    let unconfirmedSend
    const lost = { code: 'connection_failed', message: '连接中断，无法确认是否已发送。', outcomeUnknown: true }
    submitNative = args => {
      unconfirmedSend = args
      emit('aludock://operation', { operationId: args.operationId, kind: 'submit_message', connectionId: args.connectionId, instanceId: args.instanceId,
        hostEpoch: args.expectedHostEpoch, runtimeGeneration: args.expectedRuntimeGeneration, sessionId: args.sessionId, editor: args.operationEditor, state: 'unknown', error: lost })
      return Promise.reject({ ...lost, operationId: args.operationId })
    }
    await quickButton('codex-fast').props.onClick(); await settle()
    assert.equal(unconfirmedSend.sessionId, 'old', 'the quick send names the Session it belongs to')
    assert.ok(text(quickView).includes('连接中断，没收到结果'), 'the lost quick send is reported like any send')
    assert.equal(quickButton('codex-fast').props.disabled, false, 'the quick button stays usable; the conversation shows whether it ran')
    assert.equal(quickApp.nativeOperations.has(unconfirmedSend.operationId), false, 'nothing of the lost send is kept')
    assert.equal(quickApp.currentDraft, 'half-typed draft')

    // Review of 63b1b31: send on A, switch to B and back, then the reply is lost.
    // The button's own catch is fenced off by the switch; the result still says so once.
    let rejectRoundTrip, roundTripArgs
    submitNative = args => {
      roundTripArgs = args
      emit('aludock://operation', { operationId: args.operationId, kind: 'submit_message', connectionId: args.connectionId, instanceId: args.instanceId,
        hostEpoch: args.expectedHostEpoch, runtimeGeneration: args.expectedRuntimeGeneration, sessionId: args.sessionId, editor: args.operationEditor, state: 'pending' })
      return new Promise((_resolve, reject) => { rejectRoundTrip = reject })
    }
    const roundTripSend = quickButton('codex-fast').props.onClick(); await settle()
    quickApp.selectWork('other'); await settle()
    quickApp.selectWork('work'); await settle()
    emit('aludock://operation', { operationId: roundTripArgs.operationId, kind: 'submit_message', connectionId: roundTripArgs.connectionId, instanceId: roundTripArgs.instanceId,
      hostEpoch: roundTripArgs.expectedHostEpoch, runtimeGeneration: roundTripArgs.expectedRuntimeGeneration, sessionId: roundTripArgs.sessionId, editor: roundTripArgs.operationEditor, state: 'unknown', error: lost })
    rejectRoundTrip({ ...lost, operationId: roundTripArgs.operationId }); await roundTripSend; await settle()
    assert.ok(text(quickView).includes('连接中断，没收到结果'), 'the lost send is told once after A/B/A')
    assert.equal(quickApp.nativeOperations.has(roundTripArgs.operationId), false, 'once shown, it is acknowledged')

    // Restarting the client keeps this device's buttons.
    await mountQuickView()
    assert.deepEqual(rowNames(), ['恢复', 'Tree', 'codex-fast'], 'a restarted client keeps the buttons')

    // 填入 puts its text in front of the draft, like a palette command, and sends nothing.
    editor().props['onUpdate:modelValue']('half-typed draft')
    await openManager()
    find(quickView, item => item.type === 'button' && text(item).includes('新建快捷按钮')).props.onClick(); await settle()
    find(form(), item => item.type === 'input' && item.props.placeholder === '留空则用文本').props['onUpdate:modelValue']('审查')
    formText().props['onUpdate:modelValue']('请审查这次改动：')
    find(form(), item => item.type === 'input' && item.props.value === 'insert').props['onUpdate:modelValue']('insert')
    await form().props.onSubmit({ preventDefault() {} }); await settle()
    await closeDialog()
    const sendsBeforeInsert = sends()
    await quickButton('审查').props.onClick(); await settle()
    assert.equal(quickApp.currentDraft, '请审查这次改动：half-typed draft')
    assert.equal(sends(), sendsBeforeInsert, '填入 does not send')

    // More buttons than the row holds: the rest run from the palette, and moving one up brings it into the row.
    storage.set('aludock.quickButtons', JSON.stringify(Array.from({ length: 7 }, (_, index) => ({ id: `seed-${index}`, name: `第${index + 1}`, text: `overflow check ${index + 1}`, mode: 'send' }))))
    await mountQuickView()
    assert.deepEqual(rowNames(), ['第1', '第2', '第3', '第4', '第5', '第6'], 'the row holds the first six')
    let paletteSend
    submitNative = async args => { paletteSend = args; return { receipt: { queued: true, delivery: 'followUp' }, instance: atHost(work) } }
    await openPalette()
    await find(quickView, item => item.type === 'button' && String(item.props.class).includes('cmd-palette-quick') && text(item).includes('第7')).props.onClick(); await settle()
    assert.equal(paletteSend?.message, 'overflow check 7', 'a button without room in the row runs from the palette')
    assertSameReference(find(quickView, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心'), undefined, 'the palette closes once the button is sent')
    await openManager()
    await find(quickView, item => item.props['aria-label'] === '调整「第7」的位置').props.onKeydown({ key: 'ArrowUp', preventDefault() {} }); await settle()
    assert.deepEqual(rowNames(), ['第1', '第2', '第3', '第4', '第5', '第7'], 'the order decides which buttons fit in the row')
    await closeDialog()
    catalogNative = undefined
    console.log('PASS: quick buttons: defaults run local controls; pinned command takes an argument; send keeps draft/attachments; restart keeps buttons; insert fills without sending; overflow runs from palette; order decides the row')
  }

  // RC6/7 speed controls: edits survive remote settings/model updates; replies stay with their Work.
  {
    mounted?.unmount(); await settle()
    storage.clear(); nativeResults.clear(); consumeFailures.clear(); nativeJobs.clear()
    const speed = { key: 'modelSpeed', value: null, source: 'effective', writable: true, valueType: 'object', allowedValues: ['standard', 'fast', 'ultrafast'], reloadRequired: false, hostRestartRequired: false }
    settingsNative = () => ({ settings: [structuredClone(speed), { ...speed, key: 'compactionReserveTokens', valueType: 'integer', value: 1000, allowedValues: undefined }] })
    const pinia = createPinia(), speedApp = useAppStore(pinia), view = element('speed-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
    mounted.mount(view); await settle(); speedApp.selectWork('work'); await settle(); contentSnapshot(); await settle()
    const visibleText = item => item.type === '#comment' ? '' : item.text + item.children.map(visibleText).join('')
    const button = (root, label) => find(root, item => item.type === 'button' && (item.props['aria-label'] === label || visibleText(item) === label))
    const click = async (root, label) => { const target = button(root, label); assert.ok(!!target, `button exists: ${label}`); target.props.onClick(); await settle() }
    const dialog = label => find(view, item => item.props.role === 'dialog' && item.props['aria-label'] === label)
    await click(view, '设置模型速度')
    await click(dialog('模型速度'), '模型速度档位'); await click(dialog('模型速度'), 'Ultrafast')
    await click(dialog('模型速度'), '速度作用范围'); await click(dialog('模型速度'), '当前及子 Work')
    speed.value = { tier: 'fast', scope: 'work' }
    observation({ kind: 'event', event: { ...nextCursor(), occurredAt: 'now', eventType: 'settings.changed', data: { key: 'modelSpeed', value: structuredClone(speed.value) } } }); await settle()
    assert.ok(text(button(dialog('模型速度'), '模型速度档位')).includes('Ultrafast'), 'a remote speed change does not overwrite the tier being edited')
    assert.ok(text(button(dialog('模型速度'), '速度作用范围')).includes('当前及子 Work'), 'a remote speed change does not overwrite the scope being edited')
    assert.ok(text(dialog('模型速度')).includes('已选：Fast'), 'the latest remote selection remains visible beside the draft')
    // PR review P1: a settings read now returns known support immediately. Its later support
    // notification must refresh this open panel, even when the saved selection is unchanged.
    speed.allowedValues = ['standard', 'fast']
    observation({ kind: 'event', event: { ...nextCursor(), occurredAt: 'now', eventType: 'settings.changed', data: { key: 'modelSpeed', value: structuredClone(speed.value) } } }); await settle()
    assert.ok(text(dialog('模型速度')).includes('当前模型列出的档位：标准、Fast。'), 'background support arrives without reopening the panel')
    assert.ok(text(button(dialog('模型速度'), '模型速度档位')).includes('Ultrafast'), 'support notification keeps the unsaved tier')
    assert.ok(text(button(dialog('模型速度'), '速度作用范围')).includes('当前及子 Work'), 'support notification keeps the unsaved scope')
    speed.allowedValues = ['standard', 'ultrafast']
    const newModel = { ...speedApp.selectedWork, executor: { ...speedApp.selectedWork.executor, model: { provider: 'fixture', id: 'next' } } }
    speedApp.applyWorkSnapshot(newModel); await settle()
    assert.ok(text(button(dialog('模型速度'), '模型速度档位')).includes('Ultrafast'), 'changing the model keeps the speed draft')
    assert.ok(text(dialog('模型速度')).includes('当前模型列出的档位：标准、Ultrafast。'), 'model support updates independently')
    await click(dialog('模型速度'), '关闭')

    await click(view, '打开命令中心')
    const settingsEntry = find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('Settings'))
    settingsEntry.props.onClick(); await settle()
    find(dialog('设置'), item => item.type === 'button' && text(item).includes('Compaction 预留 Token')).props.onClick(); await settle()
    const editor = find(dialog('设置'), item => item.type === 'input')
    editor.props['onUpdate:modelValue']('4321'); await settle()
    speedApp.applyWorkSnapshot({ ...newModel, executor: { ...newModel.executor, model: { provider: 'fixture', id: 'third' } } }); await settle()
    assertSameReference(find(dialog('设置'), item => item.type === 'input'), editor, 'speed probing leaves the existing settings editor mounted')
    assert.equal(editor.value, '4321')
    await click(dialog('设置'), '关闭')

    settingsNative = () => { throw { code: 'connection_failed' } }
    speedApp.applyWorkSnapshot({ ...speedApp.selectedWork, executor: { ...speedApp.selectedWork.executor, model: { provider: 'fixture', id: 'temporary-failure' } } }); await settle()
    assert.ok(!!button(view, '设置模型速度'), 'a temporary read failure keeps the known speed entry')
    await click(view, '设置模型速度')
    assert.ok(!!button(dialog('模型速度'), '重试'), 'speed read failure offers retry in place')
    settingsNative = () => ({ settings: [structuredClone(speed)] })
    await click(dialog('模型速度'), '重试')
    assert.ok(!!button(dialog('模型速度'), '模型速度档位'))
    await click(dialog('模型速度'), '关闭')

    let finishSave
    updateSettingNative = args => new Promise(resolve => { finishSave = () => resolve({ setting: { ...speed, value: args.update.value }, instance: atHost(work), reloadRequired: false, hostRestartRequired: false }) })
    await click(view, '设置模型速度')
    await click(dialog('模型速度'), '模型速度档位'); await click(dialog('模型速度'), 'Ultrafast')
    await click(dialog('模型速度'), '保存速度设置')
    speed.value = { tier: 'standard', scope: 'work' }
    speedApp.selectWork('other'); await settle()
    await click(view, '设置模型速度')
    finishSave(); await settle()
    assert.ok(!!dialog('模型速度'), 'an old save reply does not close another Work speed page')
    assert.ok(text(dialog('模型速度')).includes('已选：标准'), 'an old save reply does not change another Work speed')
    await click(dialog('模型速度'), '关闭')

    settingsNative = () => { throw { code: 'connection_failed' } }
    speedApp.selectWork('work'); await settle()
    assert.ok(!!button(view, '设置模型速度'), 'unknown support remains reachable for a retry')
    await click(view, '设置模型速度')
    assert.ok(!!button(dialog('模型速度'), '重试'))
    settingsNative = () => ({ settings: [] })
    await click(dialog('模型速度'), '重试')
    await click(dialog('模型速度'), '关闭')
    assert.equal(!!button(view, '设置模型速度'), false, 'a successful read without modelSpeed hides the entry')
    settingsNative = () => { throw { code: 'connection_failed' } }
    speedApp.applyWorkSnapshot({ ...speedApp.selectedWork, executor: { ...speedApp.selectedWork.executor, model: { provider: 'fixture', id: 'unknown-support' } } }); await settle()
    assert.ok(!!button(view, '设置模型速度'), 'another model is unknown, not still unsupported because the previous model was')
    settingsNative = undefined; updateSettingNative = undefined
    console.log('PASS: speed drafts, current selection and model support update separately; read failures retry locally; slow saves stay with their Work')
  }

  const visibleText = item => item.type === '#comment' ? '' : item.text + item.children.map(visibleText).join('')
  // #670: an older Main has one permanent assistant and does not offer New for her.
  {
    mounted?.unmount(); await settle()
    storage.clear(); nativeResults.clear(); consumeFailures.clear(); nativeJobs.clear()
    storage.set('aludock.quickButtons', JSON.stringify([
      { id: 'resume', name: '恢复', text: '/resume', mode: 'send' },
      { id: 'fork', name: '自选 Fork', text: '/fork old-entry', mode: 'insert' },
      { id: 'compact', name: '压缩', text: '/compact', mode: 'send' },
      { id: 'hello', name: '问候', text: '早上好', mode: 'insert' },
      { id: 'explain', name: '说明', text: '/compact explain this', mode: 'send' },
      { id: 'insert-resume', name: '填入恢复', text: '/resume', mode: 'insert' },
    ]))
    const her = { ...otherWork, id: 'resident-assistant', displayName: 'alu', name: '早晨的对话', assistant: true, runtimeGeneration: 1, executor: { ...otherWork.executor, kind: 'dock-assistant' } }
    const child = { ...otherWork, id: 'her-child', displayName: '她的子 Work', parentId: her.id, execution: 'running' }
    // Card #674: the Work she handed work to may hand parts of it to child Works of its own.
    const grandchild = { ...otherWork, id: 'her-grandchild', displayName: '审查 Work', parentId: child.id, execution: 'running' }
    extraListed = [her, grandchild, child, { ...otherWork, id: 'ordinary-child', displayName: '普通子 Work', parentId: 'work' }]
    const savedAssistant = assistantNative, savedTools = toolsNative, savedModelVisibility = modelVisibilityNative
    modelVisibilityNative = () => ({ models: [{ provider: 'openai', id: 'gpt-mini', name: 'Memory model', reasoning: true, speedTiers: ['standard', 'fast'] }], total: 1, truncated: false, hidden: [] })
    let finishName
    let nameReply = '小满'
    assistantNative = (command, args) => {
      if (command === 'assistant_preview') return { text: '她会记得这段对话。', loadedAt: '2026-11-13T10:00:00Z' }
      if (command === 'assistant_settings') return { displayName: her.displayName, extractionModel: { provider: 'openai', id: 'gpt-mini' }, extractionSpeed: 'standard' }
      if (command === 'set_assistant_settings' && args.settings.displayName !== undefined) return new Promise(resolve => {
        finishName = () => { her.displayName = nameReply; resolve({ displayName: nameReply, extractionSpeed: 'standard' }) }
      })
      if (command === 'set_assistant_settings') return { displayName: '小满', extractionModel: { provider: 'openai', id: 'gpt-mini' }, extractionSpeed: 'fast' }
      return savedAssistant(command, args)
    }
    toolsNative = () => ({ tools: [{ name: 'read', description: '读取文件里的文字和图片。', active: true, source: { kind: 'built-in' } }, { name: 'local_schedule', description: 'Read a local schedule.', active: true, source: { kind: 'extension', package: 'local' } }], total: 2, truncated: false })
    const pinia = createPinia(), assistantApp = useAppStore(pinia), assistantView = element('resident-assistant-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
    mounted.mount(assistantView); await settle()
    const button = (root, label) => find(root, item => item.type === 'button' && (item.props['aria-label'] === label || visibleText(item) === label))
    const click = async (root, label) => {
      const target = button(root, label); assert.ok(!!target, `button exists: ${label}`)
      target.props.onClick(); await settle()
    }
    const dialog = label => find(assistantView, item => item.props.role === 'dialog' && item.props['aria-label'] === label)
    const rowNames = (root = assistantView) => all(root, item => String(item.props.class).split(' ').includes('alu-instance-name')).map(visibleText)
    const group = label => find(assistantView, item => item.type === 'section' && item.props['aria-label'] === label)
    const groupCount = root => text(find(root, item => item.props.class === 'alu-instance-group-title')).match(/\d+$/)?.[0]
    assert.ok(!!group('alu的子工作'), 'moving the assistant out of the ordinary list must keep a visible parent for her children')
    assert.deepEqual(rowNames(group('alu的子工作')), ['她的子 Work', '审查 Work'], 'a child Work of her child Work sits under it')
    assert.equal(groupCount(group('alu的子工作')), '2')
    const rowOf = name => find(group('alu的子工作'), item => String(item.props.class ?? '').split(' ').includes('alu-instance-row') && text(item).includes(name))
    assert.ok(String(rowOf('审查 Work').props.class).includes('is-grandchild') && !String(rowOf('她的子 Work').props.class).includes('is-grandchild'), 'it is set one step further in')
    assert.deepEqual(rowNames(group('当前工作')), ['Work', '普通子 Work', 'Work'], 'ordinary parent/child trees stay together, separate from the assistant children')
    assert.equal(groupCount(group('当前工作')), '3')
    assert.deepEqual(rowNames().slice(0, 4), ['她的子 Work', '审查 Work', 'Work', '普通子 Work'])
    const drawer = find(assistantView, item => item.type === 'aside' && item.props['aria-label'] === '工作列表')
    assert.equal(!!find(drawer, item => item.type === 'button' && /查看状态$/u.test(item.props['aria-label'] ?? '')), false)
    assert.ok(!!find(group('当前工作'), item => item.props.class === 'alu-instance-state is-idle'))
    const identityButton = button(drawer, '打开alu的对话')
    assert.ok(!!find(identityButton, item => item.props.class === 'alu-assistant-icon is-idle'), 'her icon carries her presence')
    assert.equal(!!find(identityButton, item => String(item.props.class).includes('alu-instance-state')), false, 'no separate light next to her name')
    for (const area of ['alu-assistant-name', 'alu-assistant-model', 'alu-assistant-identity']) {
      assistantApp.selectWork('work'); await nextTick()
      button(assistantView, '打开工作列表').props.onClick(); await nextTick()
      const identity = button(drawer, '打开alu的对话')
      assert.equal(all(identity, item => item.type === 'button').length, 1)
      const target = find(identity, item => String(item.props.class).split(' ').includes(area))
      assert.ok(!!target, `the identity has a clickable ${area}`)
      let owner = target
      while (owner && !owner.props.onClick) owner = owner.parent
      assertSameReference(owner, identity, 'the whole identity opens the same conversation')
      owner.props.onClick(); await nextTick()
      assert.equal(assistantApp.selectedWorkId, 'resident-assistant')
      assert.equal(assistantApp.workDrawerOpen, false)
    }
    button(assistantView, '查看助手状态').props.onClick(); await nextTick()
    assert.ok(text(dialog('助手状态')).includes('她能用的工具'))
    assert.equal(!!find(assistantView, item => item.props.id === 'assistant-title'), false)
    button(dialog('助手状态'), '关闭').props.onClick(); await nextTick()
    button(assistantView, '打开工作列表').props.onClick(); await nextTick()
    const assistantEntry = button(drawer, '助手')
    assert.equal(assistantEntry.props.class, 'alu-sidebar-settings-entry')
    assistantEntry.props.onClick(); await nextTick()
    assert.ok(!!find(assistantView, item => item.props.id === 'assistant-title'))
    await click(assistantView, '设置')
    const nameInput = () => find(assistantView, item => item.props.id === 'assistant-name-input')
    const editName = async name => { nameInput().props.onInput({ target: { value: name } }); await settle() }
    await editName('小满')
    const entryHint = () => visibleText(find(button(drawer, '助手'), item => item.type === 'small'))
    assert.equal(entryHint(), '有改动还没有保存')
    find(assistantView, item => item.type === 'form' && !!find(item, child => child.props.id === 'assistant-name-input')).props.onSubmit({ preventDefault() {} }); await settle()
    assert.deepEqual(calls.findLast(call => call.command === 'set_assistant_settings').args.settings, { displayName: '小满' })
    await editName('下一版名字')
    finishName(); await settle()
    assert.equal(nameInput().props.value, '下一版名字', 'typing while the save is pending keeps the newer draft')
    assert.equal(assistantApp.selectedWork.displayName, '小满')
    assert.equal(assistantApp.selectedWork.name, '早晨的对话')
    assert.equal(assistantApp.selectedWork.executor.piSessionId, her.executor.piSessionId)
    assert.equal(text(find(assistantView, item => item.props.id === 'assistant-title')), '小满')
    assert.ok(!!button(assistantView, '打开小满的对话'), 'the identity navigation uses the same saved name')
    assert.deepEqual(rowNames(group('小满的子工作')), ['她的子 Work', '审查 Work'], 'the child group follows her global name, not a second identity')
    child.execution = 'idle'; child.lastRun = 'succeeded'
    assistantApp.applyWorkSnapshot(atHost(child)); await settle()
    assert.deepEqual(rowNames(group('小满的子工作')), ['她的子 Work', '审查 Work'], 'a finished child stays with its parent until it is stopped')
    assert.ok(!!find(assistantView, item => item.props.role === 'status' && text(item).includes('新的修改未保存')), 'the newer draft is not described as saved')
    await editName('小满')
    assert.equal(!!find(assistantView, item => item.props['aria-label'] === '有未保存的改动'), false, 'restoring the saved name clears its draft marker')
    // The save belongs to Main where it began, even if another connection is being viewed.
    nameReply = '远处的小满'
    await editName('远处的小满')
    find(assistantView, item => item.type === 'form' && !!find(item, child => child.props.id === 'assistant-name-input')).props.onSubmit({ preventDefault() {} }); await settle()
    await editName('回家后继续写')
    await assistantApp.switchHost('spare'); await settle()
    finishName(); await settle()
    assert.equal(assistantApp.works.some(work => work.displayName === '远处的小满'), false, 'the late save never renames a Work on the other Main')
    await assistantApp.switchHost('host'); await settle()
    assistantApp.selectWork(her.id); await settle()
    await click(assistantView, '打开工作列表'); await click(assistantView, '助手'); await click(assistantView, '设置')
    assert.equal(nameInput().props.value, '回家后继续写', 'the original Main keeps the new draft across switching connections')
    assert.equal(assistantApp.selectedWork.displayName, '远处的小满')
    nameReply = '小满'
    await editName('小满')
    find(assistantView, item => item.type === 'form' && !!find(item, child => child.props.id === 'assistant-name-input')).props.onSubmit({ preventDefault() {} }); await settle()
    await editName('  小满  ')
    finishName(); await settle()
    assert.equal(entryHint(), '人设、记忆和过去的对话')
    assert.equal(nameInput().props.value, '小满')
    await click(assistantView, '整理记忆的速度')
    await click(assistantView, 'Fast')
    assert.deepEqual(calls.findLast(call => call.command === 'set_assistant_settings').args.settings, { extractionSpeed: 'fast' }, 'memory speed changes independently, leaving its model and chat speed alone')
    assert.ok(visibleText(assistantView).includes('已保存为Fast'))
    await click(assistantView, '关闭'); await click(assistantView, '打开工作列表'); await click(assistantView, '助手')
    await until(() => !visibleText(assistantView).includes('已保存为Fast') && !!button(assistantView, '整理记忆的速度'), 'a new settings read must retire the receipt for the former speed')
    await click(assistantView, '打开小满的对话')
    assert.equal(assistantApp.selectedWorkId, 'resident-assistant', 'the settings page opens the already listed assistant')
    // The control is absent until the Host reports an acceleration tier for this model.
    assert.equal(!!button(assistantView, '设置模型速度'), false, 'older Hosts do not advertise a speed control')
    const speedSetting = { key: 'modelSpeed', value: null, source: 'effective', writable: true, valueType: 'object', allowedValues: ['standard', 'fast', 'ultrafast'], reloadRequired: false, hostRestartRequired: false }
    settingsNative = () => ({ settings: [structuredClone(speedSetting)] })
    updateSettingNative = args => ({ setting: { ...speedSetting, value: args.update.value }, instance: atHost(her), reloadRequired: false, hostRestartRequired: false })
    assistantApp.selectWork(child.id); await settle()
    assistantApp.selectWork(her.id); await settle()
    await click(assistantView, '设置模型速度')
    await click(dialog('模型速度'), '模型速度档位')
    await click(dialog('模型速度'), 'Ultrafast')
    await click(dialog('模型速度'), '速度作用范围')
    await click(dialog('模型速度'), '当前及子 Work')
    await click(dialog('模型速度'), '保存速度设置')
    const speedUpdate = calls.findLast(call => call.command === 'update_setting').args
    assert.equal(speedUpdate.instanceId, her.id)
    assert.equal(speedUpdate.update.key, 'modelSpeed')
    assert.deepEqual(speedUpdate.update.value, { tier: 'ultrafast', scope: 'all' }, 'the assistant uses the same Work setting as Pi')
    assistantApp.selectWork(child.id); await settle()
    await click(assistantView, '设置模型速度')
    await click(dialog('模型速度'), '恢复跟随父 Work')
    const inherit = calls.findLast(call => call.command === 'update_setting').args
    assert.equal(inherit.instanceId, child.id)
    assert.equal(inherit.update.value, null, 'a child removes its override through the same settings bridge')
    assistantApp.selectWork(her.id); await settle()
    const oldSpeedSettings = { settings: [structuredClone(speedSetting)] }
    let finishOldSettings
    settingsNative = () => new Promise(resolve => { finishOldSettings = () => resolve(oldSpeedSettings) })
    await click(assistantView, '设置模型速度')
    assert.equal(typeof finishOldSettings, 'function')
    speedSetting.allowedValues = ['standard']
    settingsNative = () => ({ settings: [structuredClone(speedSetting)] })
    const oldModelWork = assistantApp.selectedWork
    assistantApp.applyWorkSnapshot({ ...oldModelWork, executor: { ...oldModelWork.executor, model: { provider: 'other', id: 'no-acceleration' } } }); await settle()
    finishOldSettings(); await settle()
    assert.equal(!!button(assistantView, '设置模型速度'), false, 'a settings reply from the previous model cannot restore the hidden speed entry')
    await click(dialog('模型速度'), '关闭')
    assistantApp.applyWorkSnapshot(oldModelWork); await settle()
    assert.equal(!!button(assistantView, '设置模型速度'), false, 'a model without acceleration tiers does not show the speed entry')
    settingsNative = undefined; updateSettingNative = undefined
    const quickNames = () => all(assistantView, item => item.type === 'button' && String(item.props.class).includes('alu-quick-btn')).map(text)
    assert.deepEqual(quickNames(), ['自选 Fork', '压缩', '问候', '说明', '填入恢复'], 'only exactly executed Pi controls are hidden; custom text and insert buttons remain')
    const beforeInsert = calls.filter(call => call.command === 'submit_message').length
    await click(assistantView, '填入恢复')
    assert.equal(assistantApp.currentDraft, '/resume')
    assert.equal(calls.filter(call => call.command === 'submit_message').length, beforeInsert, 'insert only edits the draft')
    const savedSubmit = submitNative
    submitNative = () => ({ receipt: { queued: false } })
    await click(assistantView, '说明')
    assert.equal(calls.findLast(call => call.command === 'submit_message').args.message, '/compact explain this', 'arguments keep ordinary text submission semantics')
    assert.equal(assistantApp.currentDraft, '/resume', 'ordinary quick text does not claim the draft')
    submitNative = savedSubmit
    const composer = () => find(assistantView, item => item.type === 'textarea' && item.props.placeholder === '输入消息…')
    composer().props['onUpdate:modelValue']('/res'); await settle()
    const suggestions = all(assistantView, item => item.props.role === 'option').map(text).join(' ')
    assert.equal(suggestions.includes('/resume'), false, 'slash suggestions do not offer a second conversation')
    composer().props['onUpdate:modelValue']('/compact'); await nextTick()
    find(assistantView, item => item.type === 'form' && item.props.class === 'alu-input-wrap').props.onSubmit({ preventDefault() {} }); await nextTick()
    const compactPanel = dialog('立即整理对话')
    assert.ok(!!compactPanel && !!find(compactPanel, item => item.props.id === 'compaction-instructions'))
    assert.equal(text(compactPanel).includes('查看默认压缩提示'), false)
    const beforeCompact = calls.length
    compactNative = args => ({ result: { summary: '记录已采用', firstKeptEntryId: 'kept', tokensBefore: 500 }, instance: atHost(her) })
    find(compactPanel, item => item.props.id === 'compaction-instructions').props['onUpdate:modelValue']('保留日期'); await nextTick()
    button(compactPanel, '开始整理').props.onClick()
    await until(() => calls.slice(beforeCompact).some(call => call.command === 'compact_session' && call.args.customInstructions === '保留日期'), 'The assistant compaction panel did not send the instructions')
    compactNative = undefined
    composer().props['onUpdate:modelValue']('还没发完的话'); await settle()
    await click(assistantView, '打开命令中心')
    const paletteLabels = () => all(dialog('命令中心'), item => String(item.props.class).split(' ').includes('cmd-palette-item-label')).map(text)
    for (const label of ['New Session', 'Resume Session', 'Session Tree', 'Compact Context', 'Settings', '恢复']) {
      assert.equal(paletteLabels().includes(label), false, `${label} does not belong in her controls`)
    }
    assert.ok(paletteLabels().includes('立即整理对话') && text(dialog('命令中心')).includes('现在就把较早的对话整理成交接记录，不等对话变长'))
    assert.ok(paletteLabels().includes('Rename Session'), 'session naming stays separate from the global identity label')
    // Seen in the real Desktop trial: state and resources had become two identical entries.
    assert.equal(paletteLabels().filter(label => label === '助手状态').length, 1)
    assert.ok(paletteLabels().includes('扩展和 Skills') && text(dialog('命令中心')).includes('查看她加载的工具扩展、Skills 和加载问题'))
    await click(dialog('命令中心'), '刷新助手（Reload）重新读入人设、手写设定、记忆和工具扩展，对话接着原来的')
    assert.ok(!!dialog('刷新助手（Reload）'), 'Reload stays available with her meaning')
    await click(dialog('刷新助手（Reload）'), '取消')
    await click(assistantView, '打开命令中心')
    const toolOption = find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('她能用的工具'))
    assert.ok(!!toolOption); toolOption.props.onClick(); await settle()
    assert.ok(text(dialog('她能用的工具')).includes('读取文件里的文字和图片。'), 'her actual tools and descriptions are readable')
    assert.ok(text(dialog('她能用的工具')).includes('extension / local'), 'the actual tool list identifies its extension source')
    assert.equal(all(dialog('她能用的工具'), item => item.type === 'button').some(item => text(item).includes('读取文件里的文字和图片。')), false, 'her tool list has no unsupported per-tool switch')
    await click(dialog('她能用的工具'), '关闭')
    await click(assistantView, '她的子 Work，空闲')
    assert.equal(assistantApp.selectedWorkId, child.id, 'the child row opens that child, not her own conversation')
    await click(assistantView, '打开命令中心')
    find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('Stop Work')).props.onClick(); await settle()
    stopNative = args => {
      // As the Host does, its own child Work stops with it.
      extraListed = extraListed.filter(item => item.id !== child.id && item.id !== grandchild.id)
      return { receipt: { operationId: args.operationId, alreadyStopped: false }, instance: atHost({ ...child, lifecycle: 'stopped', execution: 'unavailable', ownerHostEpoch: undefined }) }
    }
    await click(dialog('停止当前工作？'), '确认')
    assert.equal(calls.findLast(call => call.command === 'stop_work').args.instanceId, child.id)
    assert.equal(rowNames().includes('她的子 Work') || rowNames().includes('审查 Work'), false)
    assert.ok(rowNames(group('当前工作')).includes('普通子 Work'), 'stopping her child leaves the ordinary tree alone')
    await click(assistantView, '打开小满的对话')
    assert.equal(assistantApp.selectedWorkId, her.id)
    await click(assistantView, '打开命令中心')
    const restartOption = find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('重启小满'))
    assert.ok(!!restartOption); restartOption.props.onClick(); await settle()
    assert.ok(!!dialog('重启小满？'), 'restart uses the assistant name from the Work list')
    let finishRestart
    stopNative = args => new Promise(resolve => {
      finishRestart = () => {
        const stopped = atHost({ ...her, lifecycle: 'stopped', execution: 'unavailable', ownerHostEpoch: undefined })
        extraListed = [{ ...her, runtimeGeneration: 2 }]
        resolve({ receipt: { operationId: args.operationId, alreadyStopped: false }, instance: stopped })
      }
    })
    await click(dialog('重启小满？'), '确认')
    assert.ok(text(assistantView).includes('正在重启小满'), 'the restart shows progress while Main is opening her again')
    finishRestart(); await settle()
    assert.equal(assistantApp.selectedWorkId, 'resident-assistant', 'restart stays on her conversation instead of dropping the Work')
    assert.equal(assistantApp.selectedWork.lifecycle, 'active', 'the post-stop refresh shows her restarted state')
    assert.equal(assistantApp.currentDraft, '还没发完的话', 'restart keeps the local draft')
    assert.equal(text(assistantView).includes('正在重启小满'), false, 'the progress notice leaves once she is back')
    assert.equal(assistantApp.selectedWork.displayName, '小满', 'restart preserves the chosen name')
    assert.deepEqual(rowNames().slice(0, 1), ['Work'])
    assistantApp.selectWork('work'); await settle()
    assert.deepEqual(quickNames(), ['恢复', '自选 Fork', '压缩', '问候', '说明', '填入恢复'], 'the same device buttons still belong to ordinary Pi Works')
    await click(assistantView, '打开命令中心')
    assert.ok(paletteLabels().includes('New Session'), 'ordinary Pi conversation controls stay available')
    await click(dialog('命令中心'), '关闭')
    // Old Hosts create assistant:true Pi Works. The identity label does not change their runtime.
    const legacy = { ...assistantApp.selectedWork, assistant: true, executor: { ...assistantApp.selectedWork.executor, kind: 'pi-sdk' } }
    assistantApp.applyWorkSnapshot(legacy); await settle()
    await click(assistantView, '打开命令中心')
    assert.ok(paletteLabels().includes('New Session'), 'an old Pi assistant still has its Session controls')
    assert.ok(paletteLabels().includes('Stop Work'), 'an old Pi assistant stops instead of waiting for Main to restart it')
    find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('New Session')).props.onClick(); await settle()
    assert.ok(!!dialog('New Session'))
    assert.equal(calls.findLast(call => call.command === 'new_session').args.instanceId, legacy.id)
    await click(dialog('New Session'), '关闭')
    await click(assistantView, '打开命令中心')
    find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('Active Tools')).props.onClick(); await settle()
    const toggle = find(dialog('Active Tools'), item => item.type === 'button' && text(item).includes('读取文件里的文字和图片。'))
    assert.ok(!!toggle, 'the Pi assistant retains tool switches'); toggle.props.onClick(); await settle()
    assert.deepEqual(calls.findLast(call => call.command === 'set_active_tools').args.names, ['local_schedule'])
    await click(assistantView, '打开工作区')
    const shell = find(assistantView, item => item.type === 'textarea' && item.props['aria-label'] === 'shell 命令')
    assert.ok(!!shell, 'the Pi assistant retains its shell input')
    shell.props['onUpdate:modelValue']('pwd'); await settle()
    find(assistantView, item => item.type === 'form' && item.props.class === 'workspace-command-input').props.onSubmit({ preventDefault() {} }); await settle()
    assert.equal(calls.findLast(call => call.command === 'run_shell_command').args.instanceId, legacy.id)
    await click(assistantView, '关闭工作区')
    await click(assistantView, '打开命令中心')
    find(dialog('命令中心'), item => item.type === 'button' && text(item).startsWith('Stop Work')).props.onClick(); await settle()
    assert.ok(!!dialog('停止当前工作？'))
    stopNative = args => { retiredWorks.add(legacy.id); return { receipt: { operationId: args.operationId, alreadyStopped: false }, instance: atHost({ ...legacy, lifecycle: 'stopped', execution: 'unavailable' }) } }
    await click(dialog('停止当前工作？'), '确认')
    assert.equal(assistantApp.works.some(item => item.id === legacy.id), false, 'Stop retires the Pi assistant like any Pi Work')
    retiredWorks.delete(legacy.id)
    extraListed = []
    await assistantApp.refreshWorksQuietly(); await nextTick()
    const identity = find(drawer, item => String(item.props.class).split(' ').includes('alu-assistant-identity'))
    assert.equal(visibleText(find(identity, item => item.props.class === 'alu-assistant-name')), '小满')
    assert.equal(visibleText(find(identity, item => item.props.class === 'alu-assistant-model')), '正在读取…')
    stopNative = undefined; assistantNative = savedAssistant; toolsNative = savedTools; modelVisibilityNative = savedModelVisibility
    console.log('PASS: resident identity opens her conversation; global rename keeps Session and later drafts across connections; restart, custom quick buttons and legacy Pi controls remain')
  }

  // #705: registered assistants have their own chat controls, and the owner
  // chooses which of their conversations contribute to shared memory.
  {
    mounted?.unmount(); await settle()
    storage.clear(); nativeResults.clear(); consumeFailures.clear(); nativeJobs.clear()
    const main = { ...otherWork, id: 'default-assistant', key: 'historic-instance-key', displayName: '小满', assistant: true, executor: { ...otherWork.executor, kind: 'dock-assistant', piSessionId: 'chat' }, extensionStatus: { 滚动整理: '日常对话整理失败' } }
    const studio = { ...main, id: 'studio-work', key: 'studio', assistantKey: 'studio', displayName: '小满 · studio', cwd: '/studio', executor: { ...main.executor, piSessionId: 'project' }, extensionStatus: { 滚动整理: '录音整理失败' } }
    extraListed = [main]
    const originalAssistant = assistantNative, originalSubmit = submitNative, originalRun = runCatalogNative
    bootstrapNative = cut => ({ ...cut, host: { ...cut.host, supportsAssistantWorkspaces: true } })
    let saveStudio
    assistantNative = (command, args) => {
      if (command === 'assistant_settings') return { displayName: '小满', memorySources: ['default'] }
      if (command === 'assistant_preview') return { text: '日常对话', loadedAt: '2026-11-13T10:00:00Z' }
      if (command === 'set_assistant_settings') return args.settings.memorySource.id === 'studio-work'
        ? new Promise(resolve => { saveStudio = () => resolve({ memorySources: ['default', 'studio-work'] }) })
        : { memorySources: ['studio-work'] }
      return originalAssistant(command, args)
    }
    const pinia = createPinia(), app = useAppStore(pinia), view = element('assistant-workspaces')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
    mounted.mount(view); await settle()
    const click = async label => {
      const target = find(view, item => item.type === 'button' && (item.props['aria-label'] === label || text(item).startsWith(label)))
      assert.ok(!!target, `button exists: ${label}`)
      target.props.onClick(); await settle()
    }
    const sent = name => calls.findLast(call => call.command === name)?.args
    const sources = () => all(find(view, item => item.props['aria-labelledby'] === 'assistant-memory-sources'), item => item.type === 'input' && item.props.type === 'checkbox')
    const checked = () => sources().map(item => [item.props['aria-label'], item.props.checked])
    await click('助手'); await click('设置')
    assert.ok(!!find(view, item => item.props.id === 'assistant-memory-sources'))
    assert.deepEqual(checked(), [['小满', true]])
    extraListed = [studio, { ...otherWork, id: 'review', displayName: '审听', parentId: 'studio-work' }, main,
      { ...otherWork, id: 'same-key', displayName: '普通工作', key: 'studio' },
      { ...otherWork, id: 'editor', displayName: '写作', parentId: 'default-assistant' }]
    await app.refreshWorksQuietly(); await settle()
    assert.deepEqual(checked(), [['小满', true], ['小满 · studio', false]])
    sources()[1].props.onChange({ target: { checked: true } }); await settle()
    assert.deepEqual(sent('set_assistant_settings').settings, { memorySource: { id: 'studio-work', enabled: true } })
    sources()[0].props.onChange({ target: { checked: false } }); await settle()
    assert.deepEqual(sent('set_assistant_settings').settings, { memorySource: { id: 'default', enabled: false } })
    extraListed[0] = { ...studio, id: 'replacement' }
    await app.refreshWorksQuietly(); await settle()
    assert.deepEqual(checked(), [['小满', false], ['小满 · studio', false]], 'a new Work with the same label starts unchecked')
    saveStudio(); await settle()
    assert.deepEqual(checked(), [['小满', false], ['小满 · studio', false]], 'the previous Work’s late reply stays with it')
    extraListed[0] = { ...studio, lifecycle: 'host_lost' }
    await app.refreshWorksQuietly(); await settle()
    assert.deepEqual(checked(), [['小满', false], ['小满 · studio', true]], 'an earlier reply and an offline assistant keep the later choice')
    extraListed[0] = studio
    app.applyWorkSnapshot(atHost(studio)); await settle()
    runCatalogNative = () => ({ receipt: { queued: false }, instance: atHost(main) })
    await click('立即重试')
    assert.equal(sent('run_catalog_command').instanceId, 'default-assistant')
    await click('关闭')
    const drawer = find(view, item => item.type === 'aside' && item.props['aria-label'] === '工作列表')
    assert.deepEqual(all(drawer, item => item.props.class === 'alu-assistant-name').map(visibleText), ['小满', '小满 · studio'])
    const group = label => find(drawer, item => item.props['aria-label'] === label)
    assert.ok(text(group('小满的子工作')).includes('写作') && text(group('小满 · studio的子工作')).includes('审听'))
    const type = async value => { find(view, item => item.type === 'textarea' && item.props.placeholder === '输入消息…').props['onUpdate:modelValue'](value); await settle() }
    const send = async () => { find(view, item => item.props.class === 'alu-input-wrap').props.onSubmit({ preventDefault() {} }); await settle() }
    await click('打开小满的对话'); await type('未发的草稿')
    await click('打开工作列表'); await click('打开小满 · studio的对话')
    assert.equal(app.currentDraft, '')
    await click('查看助手状态')
    runCatalogNative = () => ({ receipt: { queued: false }, instance: atHost(studio) })
    await click('立即重试')
    assert.equal(sent('run_catalog_command').instanceId, 'studio-work')
    await click('关闭')
    submitNative = () => ({ receipt: { queued: false }, instance: atHost(studio) })
    await type('试听'); await send()
    assert.deepEqual([sent('submit_message').instanceId, sent('submit_message').message], ['studio-work', '试听'])
    modelNative = () => atHost(studio)
    find(view, item => String(item.props.class).includes('alu-nav-selector-model')).props.onClick(); await settle()
    find(view, item => item.type === 'button' && text(item).includes('fixture/model')).props.onClick(); await settle()
    assert.equal(sent('set_model').instanceId, 'studio-work')
    const fresh = { ...studio, runtimeGeneration: 2, executor: { ...studio.executor, piSessionId: 'fresh' } }
    newSessionNative = () => ({ instance: atHost(fresh), cancelled: false })
    await click('打开命令中心'); await click('New Session')
    assert.deepEqual([sent('new_session').instanceId, sent('new_session').operationEditor.sessionId], ['studio-work', 'project'])
    await click('打开工作列表'); await click('打开小满的对话')
    assert.equal(app.currentDraft, '未发的草稿')
    newSessionNative = () => ({ instance: atHost({ ...main, runtimeGeneration: 2, executor: { ...main.executor, piSessionId: 'next' } }), cancelled: false })
    await type('/new'); await send()
    assert.deepEqual([sent('new_session').instanceId, sent('new_session').operationEditor.sessionId], ['default-assistant', 'chat'])

    // #705 review: selecting the assistant before startup recovery, then pressing
    // Refresh, showed an empty chat without following the restored conversation.
    extraListed[0] = { ...fresh, lifecycle: 'host_lost', execution: 'unavailable', reopenable: true, ownerHostEpoch: undefined }
    await app.refreshWorksQuietly(); await settle()
    await click('打开工作列表'); await click('打开小满 · studio的对话')
    const beforeRecovery = calls.length
    extraListed[0] = { ...fresh, runtimeGeneration: 3 }
    await click('刷新状态')
    assert.equal(app.selectedWork?.lifecycle, 'active')
    assert.deepEqual(calls.slice(beforeRecovery).filter(call => call.command === 'start_conversation_follow').map(call => call.args.instanceId), ['studio-work'])
    // Only Main's default assistant restarts in place. Stop retires a tagged Work,
    // and an unavailable one can also be removed without having to start it first.
    stopNative = args => {
      extraListed = [main]
      return { receipt: { operationId: args.operationId, alreadyStopped: false }, instance: atHost({ ...fresh, lifecycle: 'stopped', execution: 'unavailable', ownerHostEpoch: undefined }) }
    }
    await click('打开命令中心'); await click('Stop Work'); await click('确认')
    assert.equal(sent('stop_work').instanceId, 'studio-work')
    assert.deepEqual(all(drawer, item => item.props.class === 'alu-assistant-name').map(visibleText), ['小满'])
    const again = { ...studio, id: 'studio-again', reopenable: false }
    const observeStudio = async target => {
      extraListed = [main, target]
      await app.refreshWorksQuietly(); await settle()
      await click('打开小满 · studio的对话')
      observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: atHost(target), cursor: atHost(target).eventCursor, records: [], activeEvents: [], queue: [] }, state: 'connected' })
      await settle()
    }
    const publishState = async (target, eventType, data) => {
      observation({ kind: 'event', event: { ...nextCursor(target.id, target.runtimeGeneration), occurredAt: 'now', eventType, data } })
      await settle()
    }
    // Another client stops the selected Work. Keep following past 'stopping' to get the final event.
    const retiring = { ...studio, id: 'external-stop' }
    await observeStudio(retiring)
    extraListed[1] = { ...retiring, lifecycle: 'stopping' }
    await publishState(retiring, 'instance.state_changed', { lifecycle: 'stopping' })
    extraListed = [main]
    await publishState(retiring, 'instance.stopped', { cleanupErrors: [] })
    assert.ok(!app.works.some(item => item.id === retiring.id), 'external Stop releases the assistant without manual refresh')
    await click('打开工作列表')
    // The runtime_error event has no recovery decision. Main's list offers both actions.
    await observeStudio(again)
    extraListed[1] = { ...again, lifecycle: 'runtime_error', execution: 'unavailable', reopenable: true, ownerHostEpoch: undefined }
    await publishState(again, 'instance.runtime_error', { error: 'offline' })
    assert.equal(app.selectedWork?.reopenable, true, 'a watched assistant can be continued without a manual refresh')
    await click('移除'); await click('确认')
    assert.equal(sent('forget_work').instanceId, 'studio-again')
    assert.deepEqual(all(drawer, item => item.props.class === 'alu-assistant-name').map(visibleText), ['小满'])
    assistantNative = originalAssistant; submitNative = originalSubmit; runCatalogNative = originalRun
    stopNative = undefined; newSessionNative = undefined; bootstrapNative = undefined; modelNative = undefined; extraListed = []
    console.log('PASS: registered assistants have separate chats, models, children and memory choices, and can be stopped and removed')
  }

  // #671: registered assistant commands use the existing runner and shortcuts;
  // idle chat can still cancel a command, and requested details open in her visible command center.
  {
    mounted?.unmount(); await settle()
    storage.clear(); nativeResults.clear(); consumeFailures.clear(); nativeJobs.clear()
    const her = { ...otherWork, id: 'command-assistant', displayName: '助手', assistant: true, execution: 'idle', runtimeGeneration: 1, executor: { ...otherWork.executor, kind: 'dock-assistant' } }
    const savedCatalog = catalogNative, savedAbort = abortNative
    extraListed = [her]
    const commands = [
      { referenceId: 'extension-echo', name: 'local-echo', source: { kind: 'extension', package: 'local' }, description: '扩展回显' },
      { referenceId: 'retry-handoff', name: 'retry-handoff', source: { kind: 'built-in' }, description: '立即重试滚动整理（对话整理失败后用）', argumentCompletions: false },
    ]
    catalogNative = () => ({ commands: structuredClone(commands), total: commands.length, truncated: false })
    const pinia = createPinia(), commandApp = useAppStore(pinia), actions = compiled.useWorkActionsStore(pinia), view = element('assistant-commands-app')
    mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
    mounted.mount(view); await settle()
    commandApp.selectWork(her.id); await settle()
    const snapshot = (activeEvents = [], target = her) => {
      observation({ kind: 'snapshot', bootstrap: { ...bootstrap, instance: atHost(target), cursor: atHost(target).eventCursor, records: [], activeEvents, queue: [],
        extensionUi: { status: {}, toolsExpanded: false, sharedQuestions: true, events: [] } }, contentToken: `commands-${target.id}`, state: 'connected' })
      observation({ kind: 'content', token: `commands-${target.id}`, change: { kind: 'checkpoint_end' } })
    }
    snapshot(); await settle()
    const visibleText = item => item.type === '#comment' ? '' : item.text + item.children.map(visibleText).join('')
    const button = label => find(view, item => item.type === 'button' && (item.props['aria-label'] === label || visibleText(item) === label))
    const click = async label => { const target = button(label); assert.ok(!!target, `button exists: ${label}`); target.props.onClick(); await settle() }
    const dialog = () => find(view, item => item.props.role === 'dialog' && item.props['aria-label'] === '命令中心')
    const event = (eventType, data, target = her) => {
      const cut = nextCursor(target.id, target.runtimeGeneration)
      const value = { sequence: cut.sequence, runtimeGeneration: cut.runtimeGeneration, occurredAt: 'now', eventType, data }
      observation({ kind: 'event', event: value })
      return value
    }
    const notify = (operationId, message) => event('extension.notification', { operationId, message, level: 'info' })
    let running
    runCatalogNative = args => {
      running = args
      notify(args.operationId, '扩展回显结果')
      event('command.handled', { operationId: args.operationId })
      throw { code: 'connection_failed', message: '回执连接断开，请重试。', operationId: args.operationId }
    }
    await click('打开命令中心')
    const extensionOption = find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显'))
    assert.ok(!!extensionOption, 'the registered extension is listed beside existing local controls')
    assert.ok(text(dialog()).includes('刷新状态'), 'the local refresh action stays available')
    assert.ok(!!button('把 /refresh 做成快捷按钮') && !!button('把 /local-echo 做成快捷按钮'), 'local and extension commands keep their original pin controls')
    extensionOption.props.onClick(); await settle()
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    assert.equal(running.name, 'local-echo')
    assert.equal(running.instanceId, her.id)
    assert.ok(text(dialog()).includes('扩展回显结果'), 'the selected extension executes through the catalog')
    assert.equal(text(dialog()).includes('回执连接断开'), false, 'a command already confirmed by its event does not turn into a failure when the reply is lost')
    assert.equal(commandApp.selectedWork.execution, 'idle')
    // P3 re-review: an accepted Queue handoff can still fail later, without a run settlement.
    let queuedCommand
    runCatalogNative = args => {
      queuedCommand = args
      return { receipt: { operationId: args.operationId, kind: 'prompt', queued: true, delivery: 'follow_up' }, instance: atHost(her) }
    }
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    assert.ok(text(dialog()).includes('已加入 Queue。'))
    const queueFailure = event('instance.error', { operationId: queuedCommand.operationId, source: 'command_background', error: '排队消息没有交给 Agent，请重新发送。' })
    await settle()
    assert.ok(text(dialog()).includes('排队消息没有交给 Agent'), 'a failed Queue handoff is still reported after the command receipt')
    await click('关闭')
    snapshot([queueFailure]); await settle()
    assert.equal(text(view).includes('排队消息没有交给 Agent'), false, 'the replay keeps this reported failure in its command result')
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    assert.equal(all(dialog(), item => item.props.class === 'cmd-center-entry-text').filter(item => text(item).includes('排队消息没有交给 Agent')).length, 1)

    // A mutation's successful receipt belongs to its original Host even if it was not followed there.
    let resolveCrossHost, crossHostCommand
    runCatalogNative = args => new Promise(resolve => { crossHostCommand = args; resolveCrossHost = resolve })
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    await commandApp.switchHost('spare'); await settle()
    commandApp.selectWork(her.id); await settle(); snapshot(); await settle()
    commandApp.setCurrentDraft('另一台 Host 上新写的消息'); await settle()
    resolveCrossHost({ receipt: { operationId: crossHostCommand.operationId, kind: 'prompt', queued: false, delivery: 'prompt' }, instance: atHost(her) }); await settle()
    assert.equal(commandApp.currentDraft, '另一台 Host 上新写的消息')
    await commandApp.switchHost('host'); await settle()
    commandApp.selectWork(her.id); await settle(); snapshot(); await settle()
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    assert.ok(text(dialog()).includes('已交给 Agent，后续内容显示在主要对话。'), 'the late receipt is accepted without observing command.handled')
    assert.equal(text(dialog()).includes('当前连接已切换'), false, 'switching Host does not turn an actual command success into a failure')

    // Editing the parameters while the request is pending makes a new draft, even in the same panel.
    let resolveEdited, editedCommand
    const parameters = () => find(dialog(), item => item.type === 'input' && item.props.class === 'cmd-center-args')
    parameters().props['onUpdate:modelValue']('第一次参数'); await settle()
    runCatalogNative = args => new Promise(resolve => { editedCommand = args; resolveEdited = resolve })
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    parameters().props['onUpdate:modelValue']('后来写的参数'); await settle()
    resolveEdited({ receipt: { operationId: editedCommand.operationId, kind: 'prompt', queued: false, delivery: 'prompt' }, instance: atHost(her) }); await settle()
    assert.equal(parameters().value, '后来写的参数', 'a late successful command only clears the parameters it submitted')
    // #671 browser acceptance: the extension notice and Host failure repeated the same error twice.
    const failedEvents = []
    runCatalogNative = args => {
      failedEvents.push(event('extension.notification', { operationId: args.operationId, level: 'error', message: '本机命令失败，请重试。' }))
      failedEvents.push(event('instance.error', { operationId: args.operationId, source: 'command_background', error: '本机命令失败，请重试。' }))
      return { receipt: { operationId: args.operationId, kind: 'extension_command', queued: false, delivery: 'prompt' }, instance: atHost(her) }
    }
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    const commandErrors = () => all(dialog(), item => item.props.class === 'cmd-center-entry-text').map(text).filter(value => value === '本机命令失败，请重试。')
    assert.equal(commandErrors().length, 1)
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    assert.equal(commandErrors().length, 2, 'a second command with identical error text keeps its own result')
    await click('关闭')
    // Final PR P3: the command center owned this failure; closing it must not reveal a second copy in chat.
    assert.equal(text(view).includes('本机命令失败，请重试。'), false, 'closing the command center does not leave its failure in the conversation')
    snapshot(failedEvents); await settle()
    assert.equal(text(view).includes('本机命令失败，请重试。'), false, 'a refreshed read keeps command-owned failures out of chat')

    // P3 retirement review: Main's offline SubHost snapshot drops ownerHostEpoch,
    // but preserves this Work/runtime and the Main-mapped eventCursor domain.
    const remote = { ...work, id: 'remote-command', hostId: 'subhost', displayName: '远端命令工作' }
    extraListed = [her, remote]
    await commandApp.refreshWorksQuietly(); commandApp.selectWork(remote.id); await settle(); snapshot([], remote); await settle()
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    let remoteFailure
    runCatalogNative = args => {
      remoteFailure = event('instance.error', { operationId: args.operationId, source: 'command_background', error: '远端命令没有完成，请重试。' }, remote)
      return { receipt: { operationId: args.operationId, kind: 'extension_command', queued: false, delivery: 'prompt' }, instance: atHost(remote) }
    }
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    assert.ok(text(dialog()).includes('远端命令没有完成'))
    await click('关闭')
    extraListed = [her, { ...remote, lifecycle: 'host_lost', execution: 'unavailable', ownerHostEpoch: undefined }]
    await commandApp.refreshWorksQuietly(); await settle()
    assert.equal(commandApp.selectedWork.lifecycle, 'host_lost')
    assert.equal(commandApp.selectedWork.ownerHostEpoch, undefined)
    extraListed = [her, remote]
    await commandApp.refreshWorksQuietly(); await settle(); snapshot([], remote); await settle()
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    assert.ok(text(dialog()).includes('远端命令没有完成'), 'a temporary SubHost outage keeps the original command output after recovery')
    await click('关闭')
    snapshot([remoteFailure], remote); await settle()
    assert.equal(text(view).includes('远端命令没有完成'), false, 'the old failure replay stays out of chat after the same runtime reconnects')
    extraListed = [her]
    await commandApp.refreshWorksQuietly(); commandApp.selectWork(her.id); await settle(); snapshot(); await settle()

    // Closing the panel, or visiting another Work, does not transfer the original command's output.
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    let rejectCommand, lateCommand
    runCatalogNative = args => new Promise((_resolve, reject) => { lateCommand = args; rejectCommand = reject })
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    await click('关闭')
    commandApp.selectWork('work'); await settle(); snapshot([], work); await settle()
    rejectCommand({ operationId: lateCommand.operationId, code: 'busy', message: '离开后命令失败，请重试。' }); await settle()
    assert.equal(text(view).includes('离开后命令失败'), false, 'the late reply does not report A in B')
    const unrelated = event('instance.error', { operationId: lateCommand.operationId, source: 'command_background', error: '本机命令失败，请重试。' }, work)
    await settle()
    assert.ok(text(view).includes('本机命令失败，请重试。'), 'the same operation ID in another Work is not claimed')
    commandApp.selectWork(her.id); await settle(); snapshot(); await settle()
    // Native post-cut replay arrives after control facts already cover these events.
    observation({ kind: 'content', token: `commands-${her.id}`, change: { kind: 'checkpoint_begin', bootstrap: { ...bootstrap, instance: atHost(her), cursor: atHost(her).eventCursor, records: [], activeEvents: [] }, replay: true } })
    for (const replayed of failedEvents) observation({ kind: 'event', replayToken: `commands-${her.id}`, event: replayed })
    observation({ kind: 'content', token: `commands-${her.id}`, change: { kind: 'checkpoint_end' } }); await settle()
    assert.equal(text(view).includes('本机命令失败，请重试。'), false, 'returning to A does not replay its command failures into chat')
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    assert.equal(commandErrors().length, 2, 'replay does not append the old command results again')
    assert.ok(text(dialog()).includes('离开后命令失败'), 'the late command reply remains in its original Work command center')
    await click('关闭')
    event('instance.error', { operationId: 'not-started-here', source: 'command_background', error: '其他命令失败，请重试。' })
    event('instance.error', { operationId: lateCommand.operationId, source: 'host', error: 'Host 请求失败，请重试。' })
    event('instance.error', { error: 'Host 状态读取失败，请重试。' })
    await settle()
    for (const message of ['其他命令失败', 'Host 请求失败', 'Host 状态读取失败']) assert.ok(text(view).includes(message), `${message} keeps its conversation error`)
    await commandApp.switchHost('spare'); await settle()
    commandApp.selectWork(her.id); await settle(); snapshot(); await settle()
    event('instance.error', { operationId: lateCommand.operationId, source: 'command_background', error: '另一台 Host 的命令失败，请重试。' }); await settle()
    assert.ok(text(view).includes('另一台 Host 的命令失败'), 'an identical Work and operation ID on another Host is not claimed')
    await commandApp.switchHost('host'); await settle()
    commandApp.selectWork(her.id); await settle(); snapshot(failedEvents); await settle()
    assert.equal(text(view).includes('本机命令失败，请重试。'), false, 'returning to the original Host retains its command ownership')
    commandApp.setCurrentDraft('/refresh'); await settle()
    const beforeLocal = calls.filter(call => call.command === 'run_catalog_command').length
    const beforeRefresh = calls.filter(call => call.command === 'bootstrap').length
    find(view, item => item.type === 'form' && item.props.class === 'alu-input-wrap').props.onSubmit({ preventDefault() {} }); await settle()
    assert.equal(calls.filter(call => call.command === 'run_catalog_command').length, beforeLocal, 'an exact no-argument typed local command keeps local priority')
    assert.ok(calls.filter(call => call.command === 'bootstrap').length > beforeRefresh, 'typed refresh performs the existing local refresh')
    snapshot(); await settle()
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()

    runCatalogNative = args => {
      running = args
      event('interaction.requested', { interactionId: 'command-confirm', method: 'confirm', title: '确认扩展操作', message: '等待主人确认。', issuedAt: 'now' })
      return { receipt: { operationId: args.operationId, kind: 'extension_command', queued: false, delivery: 'prompt' }, instance: atHost(her) }
    }
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    assert.equal(commandApp.selectedWork.execution, 'idle')
    assert.equal(!!button('中止命令'), true, 'the command has a visible cancel action even though chat is idle')
    // #671 browser acceptance: the command modal covered its own confirmation without a way to open it.
    await click('回答问题')
    assert.equal(dialog().parent.style.display, 'none', 'answering temporarily covers the runner without destroying its result')
    assert.ok(text(teleport).includes('确认扩展操作'))
    const answeredBefore = calls.filter(call => call.command === 'respond_shared_interaction').length
    find(teleport, item => item.type === 'button' && text(item) === '收起').props.onClick(); await settle()
    event('interaction.requested', { interactionId: 'command-confirm', method: 'confirm', title: '确认扩展操作', message: '等待主人确认。', issuedAt: 'now' }); await settle()
    assert.notEqual(dialog().parent.style.display, 'none', 'receiving the same question again leaves the command result readable')
    assert.equal(calls.filter(call => call.command === 'respond_shared_interaction').length, answeredBefore, 'hiding is not an answer')
    await click('继续回答')
    assert.equal(dialog().parent.style.display, 'none')
    find(teleport, item => item.type === 'button' && text(item) === '收起').props.onClick(); await settle()
    abortNative = () => { throw { code: 'busy', message: '输入框先前的中止失败，请重试。' } }
    await actions.abortCurrentRun(); await settle()
    abortNative = () => { throw { code: 'connection_failed', message: '连接中断。请重试。' } }
    await click('中止命令')
    assert.ok(text(dialog()).includes('连接中断'), 'cancellation failure is visible in the command center')
    // Final PR P3: cancellation used to copy the input error into the panel without giving it ownership.
    assert.equal(all(view, item => String(item.props.class).includes('alu-composer-error')).some(item => text(item).includes('连接中断')), false, 'command cancellation reports its failure only in the panel')
    assert.ok(all(view, item => String(item.props.class).includes('alu-composer-error')).some(item => text(item).includes('输入框先前的中止失败')), 'claiming this failure does not clear an unrelated input error')
    for (const leave of ['close', 'switch-work']) {
      let rejectAbort, abortArgs
      abortNative = args => new Promise((_resolve, reject) => { abortArgs = args; rejectAbort = reject })
      await click(leave === 'close' ? '重试中止' : '中止命令')
      await click('关闭')
      if (leave === 'switch-work') { commandApp.selectWork('work'); await settle(); snapshot([], work); await settle() }
      const failure = { operationId: abortArgs.operationId, kind: 'abort_run', connectionId: abortArgs.connectionId, instanceId: her.id,
        hostEpoch: 'epoch', runtimeGeneration: 1, sessionId: her.executor.piSessionId, editor: null, state: 'failed',
        error: { code: 'busy', outcomeUnknown: false, message: '迟到的命令中止失败，请重试。' } }
      nativeResults.set(failure.operationId, failure); emit('aludock://operation', failure)
      rejectAbort({ ...failure.error, operationId: failure.operationId }); await settle()
      assert.equal(nativeResults.has(failure.operationId), true, 'closing before failure leaves the native result available')
      if (leave === 'switch-work') {
        assert.equal(text(view).includes('迟到的命令中止失败'), false, 'the abort error does not enter a different Work')
        commandApp.selectWork(her.id); await settle(); snapshot(); await settle()
      }
      const results = find(view, item => item.props['aria-label'] === '当前 Work 操作结果')
      assert.ok(!!results && text(results).includes('迟到的命令中止失败'), 'the original Work keeps the late abort failure in its results')
      assert.equal(all(view, item => String(item.props.class).includes('alu-composer-error')).some(item => text(item).includes('迟到的命令中止失败')), false)
      find(results, item => item.type === 'details').open = true
      await find(results, item => item.type === 'button' && text(item) === '知道了').props.onClick(); await settle()
      await click('打开命令中心')
      find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    }
    abortNative = args => {
      assert.equal(args.instanceId, her.id)
      event('interaction.resolved', { interactionId: 'command-confirm', method: 'confirm' })
      notify(running.operationId, '命令已中止。')
      event('command.handled', { operationId: running.operationId })
      return { receipt: { instanceId: her.id, restored: [], inFlight: [] }, instance: atHost(her) }
    }
    await click('中止命令')
    assert.ok(text(dialog()).includes('命令已中止。'))
    assert.equal(!!find(teleport, item => item.props.role === 'dialog'), false, 'aborting dismisses the waiting confirmation')
    assert.equal(!!button('中止命令'), false, 'completed commands no longer show as running')
    await click('关闭')

    commandApp.selectWork('work'); await nextTick()
    button('打开工作列表').props.onClick(); await nextTick()
    button('助手').props.onClick(); await nextTick()
    const lists = () => calls.filter(call => call.command === 'work_catalog').length
    const beforeHandoff = calls.length
    const retries = () => calls.slice(beforeHandoff).filter(call => call.command === 'run_catalog_command' && call.args.name === 'retry-handoff')
    const warning = '10:00 失败，最早 10:05 后有对话时重试'
    const initialLists = lists()
    her.extensionStatus = { '滚动整理': warning }
    button('设置').props.onClick(); await nextTick()
    const handoffSection = find(view, item => item.props['aria-labelledby'] === 'assistant-handoff-settings')
    await until(() => text(handoffSection).includes(warning), 'Settings did not refresh the unselected resident status')
    assert.equal(lists(), initialLists + 1)
    commandApp.applyWorkSnapshot(atHost({ ...her, lifecycle: 'stopping' })); await nextTick()
    await button('立即重试').props.onClick(); await nextTick()
    assert.ok(text(handoffSection).includes('助手目前没有运行。请打开她的对话查看状态，恢复后再重试。'))
    commandApp.applyWorkSnapshot(atHost(her)); await nextTick()
    let finishRetry
    runCatalogNative = args => new Promise(resolve => { finishRetry = () => resolve({ receipt: { operationId: args.operationId, kind: 'extension_command', queued: false, delivery: 'prompt' }, instance: atHost(her) }) })
    button('立即重试').props.onClick(); await nextTick()
    assert.equal(button('正在请求…').props.disabled, true)
    assert.deepEqual(retries().map(({ args }) => [args.instanceId, args.arguments]), [[her.id, '']])
    her.extensionStatus = {}
    finishRetry()
    await until(() => text(handoffSection).includes('已请求重试。整理结果会显示在她对话上方的状态里。') && !button('立即重试'), 'Settings did not show the receipt and refreshed status')
    assert.equal(commandApp.selectedWorkId, 'work')
    assert.equal(lists(), initialLists + 2)
    await click('关闭')
    commandApp.selectWork(her.id); await nextTick(); snapshot(); await nextTick()
    event('extension.status_changed', { key: '滚动整理', text: warning }); await nextTick()
    const strip = find(view, item => item.type === 'button' && item.props.class === 'alu-extension-status')
    assert.equal(strip.props['aria-label'], '查看助手状态')
    strip.props.onClick(); await nextTick()
    const statusPage = find(view, item => item.props.role === 'dialog' && item.props['aria-label'] === '助手状态')
    assert.ok(text(statusPage).includes('Loaded Resources') && text(statusPage).includes(warning))
    runCatalogNative = () => { throw { code: 'connection_failed', message: '没有连上，请重试。' } }
    button('立即重试').props.onClick()
    await until(() => !!find(statusPage, item => item.props.role === 'alert' && text(item).includes('重试')), 'The retry error did not appear on the status page')
    runCatalogNative = args => ({ receipt: { operationId: args.operationId, kind: 'extension_command', queued: false, delivery: 'prompt' }, instance: atHost(her) })
    button('立即重试').props.onClick(); await nextTick()
    event('extension.status_changed', { key: '滚动整理' }); await nextTick()
    assert.equal(retries().length, 3)
    assert.equal(!!button('立即重试'), false)
    assert.equal(text(statusPage).includes('已请求重试'), false)
    await click('关闭')

    // P3 re-review: a new runtime retires old command results; its late failure stays natively available.
    await click('打开命令中心')
    find(dialog(), item => item.type === 'button' && text(item).includes('扩展回显')).props.onClick(); await settle()
    let rejectRetired, retiredCommand
    runCatalogNative = args => new Promise((_resolve, reject) => { retiredCommand = args; rejectRetired = reject })
    find(dialog(), item => item.type === 'form').props.onSubmit({ preventDefault() {} }); await settle()
    const restarted = { ...her, runtimeGeneration: 2 }
    extraListed = [restarted]
    snapshot([], restarted); await settle()
    const retiredFailure = { operationId: retiredCommand.operationId, kind: 'run_catalog_command', connectionId: retiredCommand.connectionId, instanceId: her.id,
      hostEpoch: 'epoch', runtimeGeneration: 1, sessionId: her.executor.piSessionId, editor: null, state: 'failed',
      error: { code: 'busy', outcomeUnknown: false, message: '重启前的命令失败，请检查后重试。' } }
    nativeResults.set(retiredFailure.operationId, retiredFailure); emit('aludock://operation', retiredFailure)
    rejectRetired({ ...retiredFailure.error, operationId: retiredFailure.operationId }); await settle()
    assert.equal(nativeResults.has(retiredFailure.operationId), true, 'a retired command cannot acknowledge a failure it no longer displays')
    assert.equal(text(dialog()).includes('重启前的命令失败'), false, 'the new runtime does not receive the retired command result')
    await click('关闭')
    assert.ok(text(view).includes('重启前的命令失败'), 'the old command failure is available through the Work operation results')
    const retiredResults = find(view, item => item.props['aria-label'] === '当前 Work 操作结果')
    find(retiredResults, item => item.type === 'details').open = true
    await find(retiredResults, item => item.type === 'button' && text(item) === '知道了').props.onClick(); await settle()
    // A fresh page has no command owner; cached errors must remain readable there.
    mounted.unmount(); await settle()
    const rebuiltPinia = createPinia()
    mounted = renderer.createApp({ render: () => h(App) }).use(rebuiltPinia); mounted.mount(view); await settle()
    const rebuiltApp = useAppStore(rebuiltPinia)
    rebuiltApp.selectWork('work'); await settle(); snapshot([unrelated], work); await settle()
    assert.ok(text(view).includes('本机命令失败，请重试。'), 'a page without the command center owner still shows the cached error')
    extraListed = []; catalogNative = savedCatalog; runCatalogNative = undefined; abortNative = savedAbort
    console.log('PASS: assistant command runner and pins, typed local priority, idle confirmation cancellation and direct handoff retry from settings and the status strip')
    console.log('PASS: command failures stay with their command center across close, Work switch, temporary SubHost outage, late reply and replay; unclaimed and Host errors remain visible')
    console.log('PASS: failed Queue handoff remains visible after its receipt and replay; cross-Host success stays successful and keeps later parameters; a retired command leaves its late failure in Work results')
  }

  // #665 review: the color theme survives a reload, works without this device's settings,
  // tells a failed save or a failed system-bar match with a retry, and is reachable before pairing.
  {
    storage.clear(); nativeResults.clear(); consumeFailures.clear()
    let themeView
    const mountThemeView = async () => {
      mounted?.unmount(); await settle()
      delete document.documentElement.dataset.theme // a reloaded page starts without the old page's attribute
      const pinia = createPinia(); useAppStore(pinia); themeView = element('theme-app')
      mounted = renderer.createApp({ render: () => h(App) }).use(pinia)
      mounted.mount(themeView); await settle()
    }
    const settings = () => find(themeView, item => item.props['aria-labelledby'] === 'app-settings-title')
    const openSettings = async () => { find(themeView, item => item.type === 'button' && item.props['aria-label'] === 'App 设置').props.onClick(); await settle() }
    const choose = async label => { find(settings(), item => item.type === 'button' && item.props['aria-pressed'] !== undefined && text(item).includes(label)).props.onClick(); await settle() }
    const alerts = () => all(settings(), item => item.props.role === 'alert').map(text)
    const nativeTheme = () => calls.findLast(call => call.command === 'set_native_appearance')?.args.theme
    const loggedError = console.error
    console.error = () => {} // the failures below are expected; the page also logs them for diagnosis
    try {
      await mountThemeView(); await openSettings(); await choose('晨光')
      await mountThemeView()
      assert.equal(document.documentElement.dataset.theme, 'dawn', 'a saved dawn survives a reload')
      assert.equal(nativeTheme(), 'dawn', 'the reloaded page asks Android to match dawn again')

      failPreferences = true
      await mountThemeView(); await openSettings()
      assert.ok(settings(), 'App settings opens when this device\'s settings cannot be read')
      await choose('暮色')
      assert.equal(document.documentElement.dataset.theme, 'dusk', 'and the theme still changes')
      failPreferences = false

      failStorage = true
      await choose('晨光')
      assert.ok(alerts().some(line => line.includes('没能存到这台设备') && line.includes('再点一下「晨光」重试')), 'a choice this device cannot keep is told with what to do')
      failStorage = false
      await choose('晨光')
      assert.equal(storage.get('aludock.theme'), 'dawn', 'clicking the chosen theme again saves it')
      assert.deepEqual(alerts(), [], 'and the message goes away')

      failNativeAppearance = true
      await choose('暮色')
      assert.ok(alerts().some(line => line.includes('状态栏没能跟着换成「暮色」') && line.includes('再点一下「暮色」重试')), 'system bars that did not follow are told with what to do')
      failNativeAppearance = false
      await choose('暮色')
      assert.equal(nativeTheme(), 'dusk', 'clicking the chosen theme again asks Android again')
      assert.deepEqual(alerts(), [], 'and a successful retry clears the message')

      // Android 13+ followed now but did not take the splash screen of the next start.
      failNativeAppearance = 'splash'
      await choose('晨光')
      const splashAlert = alerts().find(line => line.includes('启动画面'))
      assert.ok(splashAlert && splashAlert.includes('配色已经换好') && splashAlert.includes('再点一下「晨光」重试'), 'a splash screen that did not follow is told as such, with a retry')
      assert.equal(splashAlert.includes('状态栏'), false, 'it does not claim the system bars failed')
      assert.equal(document.documentElement.dataset.theme, 'dawn', 'the page keeps the new theme')
      assert.equal(storage.get('aludock.theme'), 'dawn', 'and this device keeps it')
      failNativeAppearance = false
      await choose('晨光')
      assert.deepEqual(alerts(), [], 'a successful retry clears it')

      // A desktop window whose title bar did not follow, now or (its copy not kept) at the next start.
      failNativeAppearance = 'title-bar'
      await choose('晨光')
      const titleBarAlert = alerts().find(line => line.includes('标题栏'))
      assert.ok(titleBarAlert && titleBarAlert.includes('再点一下「晨光」重试'), 'a title bar that did not follow is told, with a retry')
      assert.equal(titleBarAlert.includes('状态栏'), false, 'a desktop window is not told about a status bar')
      failNativeAppearance = 'title-bar-next-start'
      await choose('晨光')
      const nextStartAlert = alerts().find(line => line.includes('标题栏'))
      assert.ok(nextStartAlert && nextStartAlert.includes('配色已经换好') && nextStartAlert.includes('下次打开'), 'a title bar that follows now but may not at the next start is told as such')
      failNativeAppearance = false
      await choose('晨光')
      assert.deepEqual(alerts(), [], 'and a successful retry clears it')

      // Requests sent together may arrive in any order; the platform gets one at a time and ends on the last choice.
      const sentBefore = calls.filter(call => call.command === 'set_native_appearance').length
      const sent = () => calls.filter(call => call.command === 'set_native_appearance').slice(sentBefore).map(call => call.args.theme)
      let release
      holdNativeAppearance = new Promise(resolve => { release = resolve })
      await choose('暮色'); await choose('经典'); await choose('晨光')
      assert.deepEqual(sent(), ['dusk'], 'choices made while the platform is still matching one wait for it')
      assert.equal(document.documentElement.dataset.theme, 'dawn', 'the page itself has switched to the last choice at once')
      holdNativeAppearance = null; release(); await settle()
      assert.deepEqual(sent(), ['dusk', 'dawn'], 'then only the last choice is sent, so the platform ends on it')
      assert.deepEqual(alerts(), [], 'and nothing is told when it followed')

      const pairedHosts = savedHosts
      savedHosts = []
      await mountThemeView()
      const topbar = find(themeView, item => item.type === 'nav' && String(item.props.class).includes('alu-navbar'))
      assertSameReference(find(topbar, item => item.type === 'button' && String(item.props['aria-label']).startsWith('打开工作列表')), undefined, 'the first pairing page has no work list to open')
      const entry = find(topbar, item => item.type === 'button' && item.props['aria-label'] === 'App 设置')
      assert.ok(entry, 'the first pairing page has App settings in its top bar')
      entry.props.onClick(); await settle()
      assert.ok(settings(), 'and it opens App settings')
      savedHosts = pairedHosts
    } finally {
      console.error = loggedError; failPreferences = false; failStorage = false; failNativeAppearance = false
    }
    console.log('PASS: color theme survives a reload, works without device settings, tells a failed save or system-bar match and retries on a second click, opens before pairing')
  }

  // Card #670: a wake checkpoints its record before the assistant writes her reply.
  // Use the real content ingress and ConversationView: choices on each live turn must
  // follow that same reply through this intermediate checkpoint and final history handoff.
  {
    mounted.unmount(); await settle()
    const { ConversationView, useConversationContent } = compiled
    const content = useConversationContent({ beforeLayoutChange: () => null, afterLayoutChange: async () => {}, isFollowing: () => true, layoutChanged: () => {}, projected: () => {} })
    content.publish({ ...bootstrap, records: [], activeEvents: [], historyTruncated: false })
    const view = element('reply-turns')
    mounted = renderer.createApp({ render: () => h(ConversationView, {
      items: content.items.value, switching: false, streamingParts: content.streamingPartIds.value,
      historyLoading: false, historyHydrating: false, historyTruncated: false, historyError: null, awayFromBottom: false,
      attachmentPreviews: {}, toolOpen: () => false, imageResource: () => ({ state: 'idle' }),
      holdReadingPosition: change => change(), restoringAnchorId: () => undefined, recordState: () => ({ loading: false }),
    }) }).use(createPinia())
    mounted.mount(view)
    let sequence = 10
    const at = seconds => new Date(Date.UTC(2026, 10, 13, 0, 0, seconds)).toISOString()
    const send = (seconds, eventType, data = {}) => content.applyConversationEvent(content.state.value,
      { runtimeGeneration: 1, sequence: ++sequence, occurredAt: at(seconds), eventType, data }, true)
    const message = (seconds, messageId, role, value, stopReason = 'stop') => send(seconds, 'message.completed', { messageId, role, content: [{ type: 'text', text: value }], stopReason })
    const record = (recordId, source, value, seconds, extra = {}) => ({ recordId, entryId: recordId, kind: 'message', source, visibility: 'conversation', timestamp: at(seconds), content: [{ type: 'text', text: value }], ...extra })
    const records = [
      record('request', 'user', '派个 Work 数行数', 0),
      record('planning', 'assistant', '第一轮的过程', 1, { stopReason: 'toolUse' }),
      record('sent', 'assistant', '我派它去数了', 3, { stopReason: 'stop' }),
    ]
    const handoff = async (execution) => {
      const header = { ...bootstrap, instance: { ...work, execution }, cursor: { ...cursor, sequence }, activeEvents: [], records: [], historyTruncated: false }
      content.acceptReadCut(sequence, header)
      content.applyContent({ kind: 'checkpoint_begin', bootstrap: header })
      for (const record of records) content.applyContent({ kind: 'record_chunk', entryId: record.entryId, text: JSON.stringify(record), first: true, complete: true })
      content.applyContent({ kind: 'checkpoint_end' })
      await settle()
    }
    const summaries = () => all(view, item => item.type === 'button' && item.props.class === 'alu-turn-summary-line')
    const choices = () => summaries().map(item => item.props['aria-expanded'])
    send(0, 'run.started'); message(0, 'request', 'user', '派个 Work 数行数')
    message(1, 'planning', 'assistant', '第一轮的过程', 'toolUse'); message(3, 'sent', 'assistant', '我派它去数了'); send(3, 'run.settled', { result: 'succeeded' })
    await settle()
    summaries()[0].props.onClick(); await settle()
    send(20, 'run.started'); message(20, 'child', 'system', '[来自子 Work「数行数」]\n子 Work 数完了')
    await settle()
    summaries()[1].props.onClick(); await settle()
    assert.deepEqual(choices(), [true, false], 'the reader opened the first reply and folded the new one while it was running')
    records.push(record('status', 'extension', '内部状态', 4, { kind: 'custom_message', customType: 'assistant-status', visibility: 'hidden' }),
      record('child', 'extension', '[来自子 Work「数行数」]\n子 Work 数完了', 20, { kind: 'custom_message', customType: 'dock-work-message' }))
    await handoff('running')
    assert.deepEqual(choices(), [true, false], 'a checkpoint with only the wake message keeps both replies and their separate choices')
    assert.ok(text(view).includes('第一轮的过程') && text(view).includes('子 Work 数完了'), 'the opened process and the folded next reply’s opener stay visible')
    message(21, 'checking', 'assistant', '第二轮的过程', 'toolUse'); message(22, 'count', 'assistant', 'README.md 有 4 行'); send(22, 'run.settled', { result: 'succeeded' })
    records.push(record('checking', 'assistant', '第二轮的过程', 21, { stopReason: 'toolUse' }), record('count', 'assistant', 'README.md 有 4 行', 22, { stopReason: 'stop' }))
    await handoff('idle')
    assert.deepEqual(choices(), [true, false], 'settled history keeps the reader’s choices on those same two replies')
    send(405, 'run.started'); message(405, 'reminder', 'system', '提醒：喝口水'); message(407, 'drink', 'assistant', '主人，喝口水'); send(407, 'run.settled', { result: 'succeeded' })
    await settle()
    assert.deepEqual(choices(), [true, false, false])
    assert.ok(text(view).includes('提醒：喝口水'), 'the live reminder remains at the start of the folded reply')
    records.push(record('reminder', 'extension', '提醒：喝口水', 405, { kind: 'custom_message', customType: 'assistant-reminder' }), record('drink', 'assistant', '主人，喝口水', 407, { stopReason: 'stop' }))
    await handoff('idle')
    assert.deepEqual(choices(), [true, false, false], 'the third reply’s handoff leaves all earlier choices intact')
    for (const line of ['第一轮的过程', '我派它去数了', '子 Work 数完了', 'README.md 有 4 行', '提醒：喝口水', '主人，喝口水']) assert.ok(text(view).includes(line), line)
    assert.deepEqual(summaries().map(item => text(item).match(/\d+s/)?.[0]), ['3s', '2s', '2s'], 'each reply measures its own time')
    content.dispose()
    console.log('PASS: each awakened reply keeps its opener, final answer and fold choice through live checkpoints and history handoff (#670)')
  }

  }
} finally {
  mounted?.unmount(); await settle(); await rm(directory, { recursive: true, force: true })
}

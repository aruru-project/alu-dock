// Card 271: real Vue buttons and TS bridge; only native IPC is a fixture.
import assert from 'node:assert/strict'
import { assertSameReference } from './referenceAssertion.mjs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createRenderer, h, reactive, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(root, '.system-check-'))
const stateKey = '__aluSystemCheck'
const node = (type, text = '') => ({ type, text, props: {}, children: [], parent: null, checked: false,
  getRootNode() { return globalThis.document }, focus() {}, select() {}, addEventListener(name, handler) { this[name] = handler }, removeEventListener() {},
  querySelectorAll() { return [] },
})
const detach = (item) => {
  if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
}
const insert = (item, parent, anchor) => {
  detach(item); item.parent = parent
  const index = anchor ? parent.children.indexOf(anchor) : -1
  parent.children.splice(index < 0 ? parent.children.length : index, 0, item)
}
// A tiny in-memory rendering target; Vue still owns setup, updates and button events.
const renderer = createRenderer({
  createElement: (tag) => node(tag), createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text), insert, remove: detach,
  setText: (item, text) => { item.text = text },
  setElementText: (item, text) => { item.text = text; item.children = [] },
  patchProp: (item, key, _previous, value) => { item.props[key] = value },
  parentNode: (item) => item.parent,
  nextSibling: (item) => item.parent?.children[item.parent.children.indexOf(item) + 1] ?? null,
  setScopeId() {},
  insertStaticContent: (text, parent, anchor) => {
    const item = node('#static', text); insert(item, parent, anchor); return [item, item]
  },
})
const find = (item, predicate) => predicate(item) ? item : item.children.map((child) => find(child, predicate)).find(Boolean)
const hasClass = (name) => (item) => String(item.props.class ?? '').split(' ').includes(name)

const text = item => item.text + item.children.map(text).join('')
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); await nextTick() }
let copied = ''
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied = value } } } })
globalThis.window = { clearTimeout, setTimeout,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  __TAURI_INTERNALS__: { invoke: (command, args) => globalThis[stateKey].invoke(command, args) } }
globalThis.Document = class Document {}
globalThis.ShadowRoot = class ShadowRoot {}
globalThis.document = { addEventListener() {}, removeEventListener() {} }
const fastModel = { provider: 'fixture', id: 'fast', name: 'Fast', reasoning: false }
const fasterModel = { provider: 'fixture', id: 'faster', name: 'Faster', reasoning: false }
const hiddenModel = { provider: 'fixture', id: 'slow', name: 'Slow', reasoning: true }
const project = { id: 'project', name: '项目 SYSTEM', kind: 'project-system', path: '/project/SYSTEM.md', workerConfig: { systemPrompt: { kind: 'native', path: '/project/SYSTEM.md' } } }
const template = { id: 'chosen', name: '选择的模板', kind: 'dock-template', path: '/home/.aludock/systems/chosen.json', workerConfig: { systemPrompt: { kind: 'dock-template', path: '/home/.aludock/systems/chosen.json' }, opaque: { keep: [1, '原样'] } } }
const original = '\uFEFF{"identity":"逐字复制中文"}\n'
try {
  const entry = join(directory, 'entry.ts')
  await writeFile(entry, `export { default } from '../src/components/NewWorkDialog.vue'; export { useAppStore } from '../src/stores/app'; export { useModelListsStore } from '../src/stores/model-lists';`)
  await build({ root, configFile: false, logLevel: 'silent',
    build: { outDir: directory, emptyOutDir: false, minify: false,
      lib: { entry, formats: ['es'], fileName: () => 'component.mjs' },
      rolldownOptions: { external: ['vue', 'pinia'] },
    },
    plugins: [vue()],
  })
  const { default: NewWorkDialog, useAppStore, useModelListsStore } = await import(join(directory, 'component.mjs'))
  async function createStore(supportsCreateDirectory = false) {
    setActivePinia(createPinia())
    const store = useAppStore()
    globalThis[stateKey] = { invoke: async command => {
      if (command === 'get_host_catalog') return { revision: 1, selectionGeneration: 1, hosts: [], activeTarget: { kind: 'host', hostId: 'connection-a' } }
      if (command === 'bootstrap') return { connectionId: 'connection-a', selectionGeneration: 1, host: { hostEpoch: 'epoch-a', supportsCreateDirectory }, works: [], total: 0 }
      throw new Error(`Unexpected native setup call: ${command}`)
    } }
    await store.load()
    store.rememberCreatedWorkspace('target', '/project', 'linux')
    return store
  }

  // The action is based on the current directory's actual error and the connected Main's hello.
  for (const supports of [false, true]) {
    await createStore(supports)
    const attempts = [], created = []
    const path = '/work/new/project'
    const label = '创建这个目录并新建工作'
    const machine = { hostId: 'target', name: 'Main', kind: 'main', available: true, homePath: '/work', platform: 'linux' }
    globalThis[stateKey] = { invoke: async (command, args) => {
      if (command === 'model_visibility') return { models: [fastModel], total: 1, truncated: false, hidden: [] }
      if (command === 'list_workspace') {
        if (args.path === path) throw { code: 'workspace_not_found' }
        if (args.path === '/work/file') throw { code: 'workspace_not_directory' }
        if (args.path === '/work/private') throw { code: 'workspace_permission_denied' }
        return { path: args.path, revision: 'r', entries: [], total: 0, truncated: false }
      }
      if (command === 'create_work') {
        attempts.push(args)
        if (attempts.length === 1) throw { code: 'capability_missing' }
        if (!args.trustChallengeId) throw { code: 'project_trust_required', details: { operationId: 'creating', challengeId: 'challenge' } }
        return { id: 'created' }
      }
      throw new Error(`Unexpected call: ${command}`)
    } }
    const container = node('root')
    const ui = renderer.createApp({ render: () => h(NewWorkDialog, { machines: [machine], machinesLoading: false, onCreated: work => created.push(work.id) }) })
    const button = label => find(container, el => el.type === 'button' && (text(el).includes(label) || el.props['aria-label'] === label))
    async function waitUntil(predicate, reason) {
      const deadline = Date.now() + 2000
      while (!predicate() && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
      assert.ok(Boolean(predicate()), reason)
    }
    ui.mount(container)
    try {
      await waitUntil(() => button('选择模型'), 'model selection'); button('选择模型').props.onClick()
      await waitUntil(() => button('Fast'), 'available model'); button('Fast').props.onClick(); await nextTick()
      button('选择其他目录').props.onClick(); await waitUntil(() => text(container).includes('可见项目'), 'existing directory loaded')
      assert.ok(!button(label))
      const search = find(container, el => el.type === 'input' && el.props.type === 'search')
      async function go(value, message) {
        search.value = value; search.input({ target: search }); await nextTick()
        search.props.onKeydown({ key: 'Enter', preventDefault() {} }); await waitUntil(() => text(container).includes(message), `directory result for ${value}`)
      }
      await go('/work/file', '不是目录'); assert.ok(!button(label))
      await go('/work/private', '权限'); assert.ok(!button(label))
      await go(path, '这个目录不存在'); assert.equal(Boolean(button(label)), supports)
      if (supports) {
        button(label).props.onClick(); await waitUntil(() => text(container).includes('尚不支持这项功能'), 'old target rejection shown in the picker')
        button(label).props.onClick(); await waitUntil(() => button('仅本次信任'), 'trust prompt')
        button('仅本次信任').props.onClick(); await waitUntil(() => created.length === 1, 'created Work opened')
        assert.deepEqual(attempts.map(a => [a.cwd, a.targetHostId, a.createDirectory, a.workerConfig]),
          Array.from({ length: 3 }, () => [path, 'target', true, { model: { provider: 'fixture', id: 'fast' } }]))
        assert.equal(attempts[2].operationId, 'creating')
      }
    } finally { ui.unmount() }
  }
  console.log('PASS: directory creation offered only for a missing path on a supporting Main; model, target and creation intent survive trust')

  // A missing optional Host feature must not block the existing creation contract.
  for (const scenario of ['host-default', 'host-override', 'legacy', 'legacy-trust', 'legacy-unknown', 'partial-unsupported', 'catalog-failure', 'catalog-empty', 'other-capability-missing', 'refresh-unsupported', 'late-unsupported', 'once', 'read-failure', 'save-trust', 'save-default-changed', 'save-failure', 'save-create-failure', 'default', 'bad-default', 'late-directory', 'late-machine', 'late-connection', 'late-close', 'save-unknown', 'save-create-unknown', 'body-back', 'body-close', 'body-connection', 'model', 'persistent', 'persistent-default']) {
    const store = await createStore()
    const calls = [], created = []
    const props = reactive({ machines: [{ hostId: 'target', name: '目标机器', kind: 'main', available: true, platform: 'linux', homePath: '/home', workspaceRoots: ['/'] }], machinesLoading: false })
    let lateResolve, lateReject
    let currentDefault = scenario === 'default' || scenario.startsWith('host-') ? template : undefined
    const canSetPersistent = scenario.startsWith('persistent')
    store.payload.host.supportsPersistent = canSetPersistent
    let machineModels = canSetPersistent
      ? [{ ...fastModel, persistent: { overridesThinking: true } }, hiddenModel, fasterModel]
      : [fastModel, hiddenModel]
    let machineHidden = [{ provider: hiddenModel.provider, id: hiddenModel.id }]
    let holdModelRead
    globalThis[stateKey] = { store, invoke: async (command, args) => {
      calls.push({ command, args })
      if (command === 'list_workspace') return { path: args.path, revision: 'w', entries: [], total: 0, truncated: false }
      // Card #295: an older Main keeps no assistant; nothing about her shows.
      if (command === 'assistant_info') throw { code: 'capability_missing', details: { missing: ['assistant.v1'] } }
      if (command === 'model_visibility') {
        if (scenario.startsWith('legacy')) throw { code: 'capability_missing', details: { missing: ['model.visibility.v1'] } }
        // The connected Host itself is addressed by omitting the target; a SubHost answers with Main's models and list.
        assert.ok(args.targetHostId === null || args.targetHostId === 'laptop')
        const answer = { models: machineModels, total: machineModels.length, truncated: false, hidden: machineHidden }
        if (holdModelRead) return new Promise((resolve, reject) => { holdModelRead(error => error ? reject(error) : resolve(answer)) })
        return answer
      }
      if (command === 'set_model_visibility') return { hidden: args.hidden }
      if (command === 'system_catalog') {
        if (scenario.startsWith('legacy') || (scenario === 'partial-unsupported' && args.cursor) || (scenario === 'refresh-unsupported' && calls.filter(call => call.command === command).length > 2)) {
          throw { code: 'capability_missing', message: 'Required capabilities are unavailable', details: { missing: ['system.templates.v1'] } }
        }
        if (scenario === 'other-capability-missing') throw { code: 'capability_missing', details: { missing: ['core.v2', 'system.templates.v1'] } }
        if (scenario === 'catalog-failure') throw { code: 'protocol_error', message: 'fixture failed read' }
        if (scenario === 'catalog-empty') return { cwd: args.cwd, candidates: [], total: 0, revision: 'empty', warnings: [] }
        if (scenario.startsWith('late-')) return new Promise((resolve, reject) => { lateResolve = resolve; lateReject = reject })
        return args.cursor
          ? { cwd: args.cwd, candidates: [template], total: 2, revision: 'r', warnings: [] }
          : { cwd: args.cwd, candidates: [project], total: 2, revision: 'r', warnings: scenario === 'bad-default' ? ['默认文件损坏，请重新选择。'] : [], nextCursor: { revision: 'r', offset: 1 }, ...(currentDefault ? { defaultSelection: currentDefault } : {}), ...(scenario.startsWith('host-') ? { defaultSource: 'host' } : {}) }
      }
      if (command === 'system_content' && scenario === 'read-failure') throw { code: 'resource_unavailable', message: '文件已删除，请重新选择。' }
      if (command === 'system_content' && scenario.startsWith('body-')) return new Promise(resolve => { lateResolve = resolve })
      if (command === 'system_content') return { text: original, revision: 'body' }
      if (command === 'set_system_default') {
        assert.equal(args.id, 'chosen', 'The explicit save targets the user-selected A, not the other Client default B')
        if (scenario === 'save-failure') throw { code: 'system_default_unavailable', message: '无法保存，请检查目录权限。' }
        if (scenario === 'save-unknown') throw { code: 'effect_unknown', outcomeUnknown: true, operationId: 'save-1', message: '保存结果不确定。' }
        currentDefault = template
        return { selection: template }
      }
      if (command === 'create_work') {
        if ((scenario === 'save-trust' || scenario === 'legacy-trust' || scenario === 'persistent') && !args.trustChallengeId) throw { code: 'project_trust_required', details: { operationId: 'create-1', challengeId: 'trust-1' } }
        if (scenario === 'save-create-unknown' || scenario === 'legacy-unknown') throw { code: 'effect_unknown', outcomeUnknown: true, operationId: 'create-1', message: '创建结果不确定。' }
        if (scenario === 'save-create-failure' || (scenario === 'save-default-changed' && calls.filter(call => call.command === 'create_work').length === 1)) throw { code: 'worker_start_failed', message: '文件无法读取，请检查后重试。' }
        return { id: 'created-work' }
      }
      throw new Error(`Unexpected IPC ${command}`)
    } }
    const container = node('root')
    const app = renderer.createApp({ render: () => h(NewWorkDialog, { ...props, onCreated: work => created.push(work), onClose: () => app.unmount() }) })
    app.mount(container)
    const button = label => find(container, item => item.type === 'button' && (text(item).includes(label) || item.props['aria-label'] === label))
    const click = async label => { const target = button(label); assert.ok(target, `${scenario}: button ${label} exists`); assert.ok(!target.props.disabled, `${scenario}: ${label} enabled`); target.props.onClick(); await settle() }
    await settle()
    if (scenario === 'legacy') assert.ok(!button('助手的工作区'), 'a Main without the assistant offers no shortcut to her workspace')
    if (scenario === 'default') assert.ok(text(container).includes('创建前先选 system') && !text(container).includes('身份'), 'a Main without the assistant offers choosing the system first, and says nothing of her')
    if (scenario === 'model') {
      // Card 361: the model is chosen on the first screen; hidden models stay out of the list.
      await click('选择模型')
      assert.ok(!button('Slow'), 'a model hidden on this machine is not offered')
      await click('Fast')
    }
    if (canSetPersistent) {
      const toggle = () => find(container, item => item.type === 'input' && item.props['aria-label'] === '开启持续模式')
      assert.ok(toggle() && !toggle().checked && !toggle().props.disabled, '默认模型也能主动开启')
      if (scenario === 'persistent') {
        await click('选择模型'); await click('Faster')
        assert.equal(toggle().props.disabled, true, '明确不支持的模型不能开启')
        await click('选择模型'); await click('支持持续模式')
      }
      toggle().checked = true; toggle().change(); await settle()
      await click('project'); await click('确认并创建')
      if (scenario === 'persistent') await click('仅本次信任')
      assert.equal(created.length, 1)
      for (const call of calls.filter(call => call.command === 'create_work')) {
        assert.deepEqual(call.args.workerConfig, { ...project.workerConfig, persistent: true,
          ...(scenario === 'persistent' ? { model: { provider: 'fixture', id: 'fast' } } : {}) }, '持续模式与原选项一起创建，信任确认也保留')
      }
      app.unmount(); continue
    }
    if (scenario === 'once') {
      await click('选择其他目录')
      await click('使用这个目录')
    } else await click('project')
    assert.equal(calls.find(c => c.command === 'system_catalog').args.targetHostId, 'target')
    if (scenario.startsWith('late-')) {
      if (scenario === 'late-directory') { await click('返回新建 Work'); await click('选择其他目录') }
      if (scenario === 'late-machine') props.machines = [{ ...props.machines[0], hostId: 'new-target' }]
      if (scenario === 'late-connection' || scenario === 'late-unsupported') store.catalog.selectionGeneration++
      if (scenario === 'late-close') await click('关闭')
      await settle()
      if (scenario === 'late-unsupported') lateReject({ code: 'capability_missing', details: { missing: ['system.templates.v1'] } })
      else lateResolve({ cwd: '/project', candidates: [template], total: 1, revision: 'r', warnings: [], defaultSelection: template })
      await settle()
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0, 'Old discovery cannot create in a changed or closed dialog')
      if (scenario !== 'late-close') app.unmount()
      continue
    }
    if (scenario.startsWith('legacy')) {
      assert.ok(!button('选择模型'), 'an old Host without a machine model list shows no model choice; creation proceeds as before')
      assert.equal(calls.filter(c => c.command === 'create_work').length, 1, 'new Client uses ordinary creation when old Host lacks system selection')
      assert.equal(calls.find(c => c.command === 'create_work').args.workerConfig, null)
      assert.equal(calls.filter(c => c.command === 'set_system_default').length, 0)
      assert.ok(!text(container).includes('没有可用的 system'), 'unsupported feature is not an empty file list')
      if (scenario === 'legacy-trust') {
        await click('仅本次信任')
        const attempts = calls.filter(c => c.command === 'create_work')
        assert.equal(attempts.length, 2)
        assert.equal(attempts[1].args.operationId, 'create-1')
        assert.equal(attempts[1].args.trustChallengeId, 'trust-1')
        assert.ok(attempts.every(call => call.args.workerConfig == null))
      }
      if (scenario === 'legacy-unknown') {
        assert.equal(created.length, 0)
        assert.ok(text(container).includes('连接中断，没收到结果'), 'a lost reply is reported once like a failure')
        await settle()
        assert.equal(calls.filter(c => c.command === 'create_work').length, 1, 'unknown creation is never automatically replayed')
      } else assert.equal(created.length, 1)
      app.unmount(); continue
    }
    if (['partial-unsupported', 'catalog-failure', 'catalog-empty', 'other-capability-missing'].includes(scenario)) {
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0, 'only absence of the optional system capability allows ordinary creation')
      assert.equal(text(container).includes('没有可用的 system'), scenario === 'catalog-empty', 'empty state requires a successful empty catalog')
      app.unmount(); continue
    }
    if (scenario.startsWith('host-')) {
      assert.equal(created.length, 0, 'a machine default stays visible and can be overridden before creation');
      assert.ok(text(container).includes('Host 默认：选择的模板'))
      if (scenario === 'host-override') { await click('项目 SYSTEM'); assert.ok(text(container).includes('本次指定：项目 SYSTEM')) }
      await click('确认并创建')
      assert.deepEqual(calls.find(c => c.command === 'create_work').args.workerConfig, scenario === 'host-default' ? null : project.workerConfig)
      app.unmount(); continue
    }
    if (scenario === 'default') {
      assert.equal(calls.find(c => c.command === 'create_work').args.workerConfig, null, 'Only Host creation resolves an implicit default')
      assert.equal(created.length, 1)
      assert.equal(calls.filter(c => c.command === 'set_system_default').length, 0)
      app.unmount(); continue
    }
    assert.equal(created.length, 0, 'Even a project SYSTEM is not a directory default')
    assert.ok(button('项目 SYSTEM')); assert.ok(button('选择的模板'))
    // Card 361: without a saved default the first usable candidate is already selected.
    assert.equal(button('项目 SYSTEM').props['aria-pressed'], true, 'first usable candidate is preselected')
    assert.equal(button('确认并创建').props.disabled, false)
    const checkbox = find(container, item => item.type === 'input' && item.props.type === 'checkbox')
    assert.equal(checkbox.checked, false)
    if (scenario === 'model') {
      await click('确认并创建')
      assert.equal(created.length, 1)
      assert.deepEqual(calls.find(c => c.command === 'create_work').args.workerConfig, { ...project.workerConfig, model: { provider: 'fixture', id: 'fast' } }, 'the chosen model rides with the preselected system')
      assert.equal(calls.filter(c => c.command === 'model_visibility').length, 1)
      app.unmount(); await settle()
      // Reopening reuses the client's cached list (reading it starts a Pi on the Machine);
      // the refresh button asks the Machine again and shows what was added there.
      machineModels = [fastModel, fasterModel, hiddenModel]
      const reopened = node('root')
      const again = renderer.createApp({ render: () => h(NewWorkDialog, { ...props, onCreated() {}, onUnknown() {}, onClose() {} }) })
      again.mount(reopened); await settle()
      const buttonAgain = label => find(reopened, item => item.type === 'button' && (text(item).includes(label) || item.props['aria-label'] === label))
      const clickAgain = async label => { const target = buttonAgain(label); assert.ok(target, `reopened: button ${label} exists`); assert.ok(!target.props.disabled, `reopened: ${label} enabled`); target.props.onClick(); await settle() }
      // "Fast" is a prefix of "Faster": match a model option by its full label + provider/id text.
      const modelOption = model => find(reopened, item => item.type === 'button' && text(item).endsWith(`${model.name}${model.provider}/${model.id}`))
      assert.equal(calls.filter(c => c.command === 'model_visibility').length, 1, 'reopening the dialog does not read the Machine again')
      await clickAgain('选择模型'); assert.ok(modelOption(fastModel)); assert.ok(!modelOption(fasterModel), 'the cached list is shown until the user refreshes')
      await clickAgain('Fast')
      await clickAgain('刷新模型列表')
      assert.equal(calls.filter(c => c.command === 'model_visibility').length, 2, 'refresh reads the Machine again')
      await clickAgain('选择模型'); assert.ok(modelOption(fasterModel), 'models added on the Machine appear after refresh')
      await clickAgain('Faster')
      // Review of #361: a hidden-list save confirmed while a read is in flight must not be undone
      // when that read fails (a pre-read snapshot restored) or when it returns later with the older list.
      let releaseRead
      holdModelRead = release => { releaseRead = release }
      await clickAgain('刷新模型列表')
      assert.ok(releaseRead, 'the refresh is in flight')
      let savedHidden = [{ provider: fastModel.provider, id: fastModel.id }]
      await useModelListsStore().saveHidden(store.connectionContext, '目标机器', savedHidden)
      machineHidden = savedHidden
      holdModelRead = undefined
      releaseRead(new Error('fixture: read failed after the save')); await settle()
      await clickAgain('选择模型')
      assert.ok(!modelOption(fastModel), 'a read that fails after a save keeps the saved hidden list, not a snapshot from before the read')
      assert.ok(modelOption(hiddenModel), 'the model shown by the save stays shown')
      assert.ok(text(reopened).includes('读不到这台机器的模型列表'))
      await clickAgain('Slow')
      holdModelRead = release => { releaseRead = release }
      await clickAgain('刷新模型列表')
      savedHidden = [{ provider: fasterModel.provider, id: fasterModel.id }]
      await useModelListsStore().saveHidden(store.connectionContext, '目标机器', savedHidden)
      machineHidden = savedHidden
      holdModelRead = undefined
      releaseRead(); await settle()
      await clickAgain('选择模型')
      assert.ok(!modelOption(fasterModel), 'the model hidden by the save stays hidden after the older read returns with the previous list')
      assert.ok(modelOption(fastModel) && modelOption(hiddenModel), 'models shown by the save stay shown')
      assert.ok(!text(reopened).includes('读不到这台机器的模型列表'), 'a successful read clears the earlier failure note')
      // Card #660: Main keeps the one hidden list, so a save applies to every Machine's cached models, not only Main's.
      props.machines = [...props.machines, { hostId: 'laptop', name: '笔记本', kind: 'subhost', available: true, platform: 'linux', homePath: '/home', workspaceRoots: ['/'] }]
      await settle()
      const openModels = async () => { if (!find(reopened, item => item.props.role === 'listbox' && item.props['aria-label'] === '选择模型')) await clickAgain('选择模型') }
      await clickAgain('选择 Machine'); await clickAgain('笔记本 · SubHost')
      await openModels(); assert.ok(modelOption(fastModel), 'the SubHost read shows the current list')
      await clickAgain('Fast')
      const readsBeforeSave = calls.filter(c => c.command === 'model_visibility').length
      machineHidden = [{ provider: fastModel.provider, id: fastModel.id }]
      await useModelListsStore().saveHidden(store.connectionContext, '目标机器', machineHidden)
      await openModels()
      assert.ok(!modelOption(fastModel), 'the SubHost\'s cached models follow the saved list without a refresh')
      assert.equal(calls.filter(c => c.command === 'model_visibility').length, readsBeforeSave)
      again.unmount(); continue
    }
    await click('选择的模板')
    await click('阅读 选择的模板')
    if (scenario.startsWith('body-')) {
      assertSameReference(find(container, hasClass('new-work-back')), undefined, 'Reader owns the only back action')
      if (scenario === 'body-back') await click('返回 system 选择')
      if (scenario === 'body-close') await click('关闭')
      if (scenario === 'body-connection') store.catalog.selectionGeneration++
      await settle()
      lateResolve({ text: 'STALE BODY', revision: 'old' })
      await settle()
      assert.ok(!text(container).includes('STALE BODY'))
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0)
      if (scenario !== 'body-close') app.unmount()
      continue
    }
    if (scenario === 'read-failure') {
      assert.ok(button('确认并创建'), 'Unreadable preview returns to selection')
      assert.ok(text(container).includes('文件已删除'))
      assert.equal(button('选择的模板').props['aria-pressed'], true)
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0)
      app.unmount(); continue
    }
    const source = find(container, item => item.type === 'textarea')
    assert.equal(source.props.value, original, 'JSON preview opens raw original, fully read including BOM')
    await click('复制全文'); assert.equal(copied, original)
    assert.equal(calls.filter(c => c.command === 'create_work').length, 0, 'Reading cannot create Work')
    await click('返回 system 选择')
    assert.equal(button('选择的模板').props['aria-pressed'], true)
    if (scenario === 'refresh-unsupported') {
      await click('重新读取')
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0, 'refresh of an explicit selection cannot silently create with Host defaults')
      assert.ok(!text(container).includes('没有可用的 system'))
      app.unmount(); continue
    }
    if (scenario === 'once') {
      await click('重新读取')
      assert.equal(button('选择的模板').props['aria-pressed'], true, 'Refreshing keeps an available explicit choice')
    }
    if (scenario.startsWith('save-')) {
      const input = find(container, item => item.type === 'input' && item.props.type === 'checkbox')
      input.checked = true; input.change(); await settle()
    }
    await click('确认并创建')
    if (scenario === 'save-unknown') {
      // #326: a lost reply is reported once without locking the next explicit choice.
      assert.ok(text(container).includes('连接中断，没收到结果')); assert.equal(button('确认并创建').props.disabled, false)
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0)
    } else if (scenario === 'save-failure') {
      assert.equal(calls.filter(c => c.command === 'create_work').length, 0)
      assert.ok(text(container).includes('取消勾选'))
      // Card 271 blind review: surface the Host's action, not only a generic failure.
      assert.ok(text(container).includes('检查目录权限'), 'The user can see how to fix saving the default')
      const input = find(container, item => item.type === 'input' && item.props.type === 'checkbox')
      input.checked = false; input.change(); await settle()
      await click('确认并创建'); assert.equal(created.length, 1)
    } else if (scenario === 'save-create-unknown') {
      assert.equal(button('确认并创建').props.disabled, false)
      assert.ok(text(container).includes('目录默认已保存'))
      assert.ok(text(container).includes('连接中断，没收到结果'))
      assert.ok(!text(container).includes('不要'), 'no lecture about what not to do')
      assert.equal(calls.filter(c => c.command === 'create_work').length, 1)
    } else if (scenario === 'save-create-failure') {
      assert.ok(text(container).includes('目录默认已保存'))
      assert.ok(text(container).includes('操作没有完成'), 'the failure itself is shown')
      assert.equal(created.length, 0)
      assert.equal(calls.filter(c => c.command === 'create_work').length, 1, 'Creation failure is not automatically replayed')
      await click('重新读取')
      assert.equal(calls.filter(c => c.command === 'create_work').length, 1, 'Reading the refreshed list cannot retry creation through its newly saved default')
      assert.equal(button('选择的模板').props['aria-pressed'], true)
      await click('确认并创建')
      assert.equal(calls.filter(c => c.command === 'create_work').length, 2, 'Retrying still requires explicit confirmation')
    } else if (scenario === 'save-default-changed') {
      // Card 271 blind review: another Client changes A to B after our save.
      currentDefault = project
      await click('重新读取')
      assert.equal(button('选择的模板').props['aria-pressed'], true)
      assert.equal(find(container, item => item.type === 'input' && item.props.type === 'checkbox').checked, true)
      assert.equal(created.length, 0, 'Refresh still cannot create Work')
      await click('确认并创建')
      assert.equal(currentDefault.id, 'chosen', 'An explicit save restores A as the next Work default, not just this Work source')
      assert.equal(created.length, 1)
    } else if (scenario === 'save-trust') {
      await click('仅本次信任')
      const attempts = calls.filter(c => c.command === 'create_work')
      assert.equal(attempts[1].args.operationId, 'create-1')
      assert.equal(attempts[1].args.trustChallengeId, 'trust-1')
      assert.deepEqual(attempts.map(c => c.args.workerConfig), [template.workerConfig, template.workerConfig])
      assert.equal(created.length, 1)
    } else assert.equal(created.length, 1)
    const creates = calls.filter(c => c.command === 'create_work')
    for (const call of creates) {
      assert.deepEqual(call.args.workerConfig, template.workerConfig, 'Active choice, not first candidate, reaches real bridge unchanged')
      assert.equal(call.args.assistant, null, 'a Host without the assistant choice is not sent one')
      assert.equal(call.args.targetHostId, 'target')
      assert.equal(call.args.connectionId, 'connection-a')
    }
    const saves = scenario === 'save-create-failure' || scenario === 'save-default-changed' ? 2 : scenario.startsWith('save-') ? 1 : 0
    assert.equal(calls.filter(c => c.command === 'set_system_default').length, saves, 'Trust continuation saves once; a new explicit confirmation saves its requested default again')
    for (const call of calls.filter(c => c.command === 'set_system_default')) assert.equal(call.args.assistant, null)
    assert.ok(!find(container, hasClass('new-work-assistant')), 'without the Host\'s assistant choice the system page has no switch')
    app.unmount()
  }
  console.log('PASS: directory/recent → first candidate preselected → raw whole-file preview/copy → retained choice → once/save/failures/trust; model choice rides with the system; stale discovery fenced; actual TS IPC payloads')

  // Older Hosts keep #295's creation choice. A permanent-assistant Host (#670) no longer offers it.
  // On older Hosts the choice sits on the system page, starts from the
  // directory's saved choice, can be remembered with the default, and is fixed when the Work is created.
  // Creating and saving the default send the choice only when it matters ("on", or "off" against a
  // directory that opens as her); without the field the Host keeps the directory's choice.
  for (const scenario of ['default-on', 'override-off', 'plain-off', 'save-on', 'direct-default', 'choose-first', 'choose-first-remembered', 'resident', 'trust', 'unavailable', 'saved-then-unavailable', 'save-lost-then-off', 'unsupported-target']) {
    const store = await createStore()
    const calls = [], created = []
    const workspace = '/home/alu/.aludock/assistant'
    const props = reactive({ machines: [
      { hostId: 'target', name: '目标机器', kind: 'main', available: true, platform: 'linux', homePath: '/home/alu', workspaceRoots: ['/'] },
      { hostId: 'laptop', name: '笔记本', kind: 'subhost', available: true, platform: 'linux', homePath: '/home/alu', workspaceRoots: ['/'] },
    ], machinesLoading: false })
    // What the directory remembers on the Host: a save says it, and a creation that says nothing follows it.
    let remembersAssistant = ['default-on', 'override-off', 'direct-default', 'choose-first-remembered'].includes(scenario)
    globalThis[stateKey] = { store, invoke: async (command, args) => {
      calls.push({ command, args })
      if (command === 'assistant_info') return { workspacePath: workspace, maxDocumentBytes: 262144 }
      if (command === 'model_visibility') return { models: [], total: 0, truncated: false, hidden: [] }
      if (command === 'list_workspace') return { path: args.path, revision: 'w', entries: [], total: 0, truncated: false }
      if (command === 'system_catalog') {
        // Main remembered {"assistant":true} for her workspace; other directories remember nothing.
        const remembered = args.cwd === workspace || remembersAssistant
        // The directory saved a default system in the last three: choosing it would create at once.
        const savedSystem = ['direct-default', 'choose-first', 'choose-first-remembered'].includes(scenario)
        return { cwd: args.cwd, candidates: [project, template], total: 2, revision: 'r', warnings: [], assistantChoice: scenario !== 'resident',
          ...(remembered ? { defaultAssistant: true } : {}), ...(savedSystem ? { defaultSelection: project } : {}) }
      }
      if (command === 'set_system_default') {
        if (args.assistant != null) remembersAssistant = args.assistant
        // The first save lands, but its reply is lost on the way back.
        if (scenario === 'save-lost-then-off' && calls.filter(call => call.command === command).length === 1) throw { code: 'effect_unknown', outcomeUnknown: true, operationId: 'save-1', message: 'connection closed' }
        // Remembering her saves no system, and the Host answers with none.
        return args.id == null ? {} : { selection: args.id === template.id ? template : project }
      }
      if (command === 'create_work') {
        const asAssistant = args.assistant ?? (args.cwd === workspace || remembersAssistant)
        if (scenario === 'trust' && !args.trustChallengeId) throw { code: 'project_trust_required', details: { operationId: 'create-1', challengeId: 'trust-1' } }
        if (scenario.endsWith('unavailable') && asAssistant) throw { code: 'assistant_unavailable', message: 'The assistant service is not running.' }
        // An older target machine: Main refuses the choice as for any missing capability.
        if (scenario === 'unsupported-target' && args.assistant != null) throw { code: 'capability_missing', message: 'Required capabilities are unavailable', details: { missing: ['instance.assistant.v1'] } }
        return { id: 'created-work', ...(asAssistant ? { assistant: true } : {}) }
      }
      throw new Error(`Unexpected IPC ${command}`)
    } }
    const container = node('root')
    const app = renderer.createApp({ render: () => h(NewWorkDialog, { ...props, onCreated: work => created.push(work), onClose() {} }) })
    app.mount(container)
    const button = label => find(container, item => item.type === 'button' && (text(item).includes(label) || item.props['aria-label'] === label))
    const click = async label => { const target = button(label); assert.ok(target, `${scenario}: button ${label} exists`); assert.ok(!target.props.disabled, `${scenario}: ${label} enabled`); target.props.onClick(); await settle() }
    const toggle = () => find(find(container, hasClass('new-work-assistant')) ?? node('none'), item => item.type === 'input')
    const creates = () => calls.filter(c => c.command === 'create_work')
    await settle()
    if (scenario === 'resident') {
      assert.equal(!!button('助手的工作区'), false, 'new Work does not offer to create another assistant in her directory')
      await click('project')
      assert.equal(!!toggle(), false, 'a permanent-assistant Host offers no assistant creation choice')
      await click('确认并创建')
      assert.deepEqual([creates()[0].args.assistant, creates()[0].args.workerConfig], [null, project.workerConfig], 'ordinary Work creation still uses the selected system')
      app.unmount(); continue
    }
    const setToggle = async on => { const input = toggle(); input.checked = on; input.change(); await settle() }
    const saveAsDefault = async () => { const box = find(container, item => item.type === 'input' && item.props.type === 'checkbox' && item !== toggle()); box.checked = true; box.change(); await settle() }
    if (scenario.startsWith('choose-first')) {
      // (#295 review) A directory with a saved default system was created at once, skipping the page
      // that holds the switch: it could never open as her, nor change what the directory remembers.
      // Ticked on the first screen, every way of choosing a directory stops at that page first.
      const first = find(container, item => item.type === 'input' && item.props.type === 'checkbox')
      assert.ok(first && text(container).includes('创建前先选 system'), 'the first screen offers choosing before creating')
      first.checked = true; first.change(); await settle()
      await click('project')
      assert.equal(creates().length, 0, 'nothing is created before the choice is confirmed')
      assert.equal(toggle().checked, scenario === 'choose-first-remembered', 'the switch starts from what the directory remembers')
      // Switched off, the system the directory saved is already selected.
      if (toggle().checked) await setToggle(false)
      assert.equal(button('项目 SYSTEM').props['aria-pressed'], true, 'the system the directory saved is already selected')
      if (scenario === 'choose-first') {
        // (2026-11-12) She takes the place of a system: switched on, the page offers none and sends none.
        await setToggle(true)
        assert.ok(!button('项目 SYSTEM') && text(container).includes('以助手身份打开时不用选 system'), 'the system list gives way to a note')
        await click('确认并创建')
        assert.deepEqual([creates()[0].args.assistant, creates()[0].args.workerConfig], [true, null], 'it opens as her, with no system')
        assert.equal(calls.filter(c => c.command === 'set_system_default').length, 0, 'what the directory remembers is left alone')
      } else {
        // The directory remembered her and one system; both are changed and saved.
        await click('选择的模板'); await saveAsDefault()
        await click('确认并创建')
        const saved = calls.find(c => c.command === 'set_system_default').args
        assert.deepEqual([saved.id, saved.assistant], ['chosen', false], 'the directory now remembers the other system, and no longer her')
        assert.deepEqual([creates()[0].args.assistant, creates()[0].args.workerConfig], [false, template.workerConfig])
      }
      assert.equal(created.length, 1)
      app.unmount(); continue
    }
    if (scenario === 'override-off') {
      // A directory that remembers her creates at once (below); choosing first stops at the page.
      const first = find(container, item => item.type === 'input' && item.props.type === 'checkbox')
      first.checked = true; first.change(); await settle()
    }
    await click('project')
    if (scenario === 'direct-default' || scenario === 'default-on') {
      // Not ticked, a usable saved default creates at once: the Host applies the directory's saved choices.
      // (2026-11-12) So does a directory that only remembers opening as her: she needs no system.
      assert.equal(creates().length, 1)
      assert.deepEqual([creates()[0].args.assistant, creates()[0].args.workerConfig], [null, null], 'nothing is said, so the Host decides from the directory default')
      assert.equal(created[0].assistant, true)
      app.unmount(); continue
    }
    assert.equal(toggle().checked, scenario === 'override-off', 'the switch starts from the directory\'s saved choice')
    assert.ok(text(container).includes('创建后不能更改'))
    if (scenario === 'override-off' || scenario === 'save-on' || scenario === 'plain-off') {
      if (scenario !== 'plain-off') await setToggle(scenario === 'save-on')
      await saveAsDefault()
      await click('确认并创建')
      const said = { 'save-on': true, 'override-off': false, 'plain-off': null }[scenario]
      const saved = calls.find(c => c.command === 'set_system_default').args
      assert.equal(saved.assistant, said, 'saving the default says the same as creating')
      assert.equal(creates()[0].args.assistant, said, scenario === 'plain-off' ? 'off where the directory remembers nothing needs no field' : 'turning the switch off against the directory default is said')
      // Remembering her saves no system: the Host keeps the directory's system for Works not opened as her.
      assert.deepEqual([saved.id, creates()[0].args.workerConfig], scenario === 'save-on' ? [null, null] : ['project', project.workerConfig])
      app.unmount(); continue
    }
    if (scenario === 'saved-then-unavailable') {
      // (#295 review 2) The directory remembered nothing; the switch was turned on and saved as its default,
      // then the creation failed. Turning the switch off and confirming again said nothing of her, so the
      // Host followed the default just saved and opened the Work as her after all.
      await setToggle(true); await saveAsDefault()
      await click('确认并创建')
      assert.ok(text(container).includes('目录默认已保存') && text(container).includes('助手服务现在没有运行'), 'the default is saved and the creation is not made')
      await setToggle(false)
      await click('确认并创建')
      assert.equal(creates().at(-1).args.assistant, false, 'the directory now opens as her, so turning the switch off is said')
      assert.deepEqual([created.length, created[0]?.assistant === true], [1, false], 'the Work is created, and not as her')
      app.unmount(); continue
    }
    if (scenario === 'save-lost-then-off') {
      // The same with the save's reply lost: the directory may remember her, so "off" is said as well.
      await setToggle(true); await saveAsDefault()
      await click('确认并创建')
      assert.ok(text(container).includes('连接中断，没收到结果'))
      assert.equal(creates().length, 0)
      await setToggle(false)
      await click('确认并创建')
      assert.equal(creates().at(-1).args.assistant, false, 'the directory may open as her now, so turning the switch off is said')
      assert.deepEqual([created.length, created[0]?.assistant === true], [1, false], 'the Work is created, and not as her')
      app.unmount(); continue
    }
    await setToggle(true)
    await click('确认并创建')
    if (scenario === 'trust') {
      await click('仅本次信任')
      assert.deepEqual(creates().map(c => [c.args.assistant, c.args.workerConfig]), [[true, null], [true, null]], 'the trust continuation replays the choice, still without a system')
      assert.equal(creates()[1].args.trustChallengeId, 'trust-1')
    } else {
      assert.equal(created.length, 0)
      assert.ok(text(container).includes(scenario === 'unavailable' ? '助手服务现在没有运行' : '还不能以助手身份打开'), text(container))
      assert.ok(text(container).includes('关掉「以助手身份打开」'), 'the user is told what can still be done')
      await setToggle(false)
      await click('确认并创建')
      assert.deepEqual([creates()[1].args.assistant, creates()[1].args.workerConfig], [null, project.workerConfig], 'switched off, the system list is back with its choice')
    }
    assert.equal(created.length, 1)
    app.unmount()
  }
  console.log('PASS: open as the assistant: switch starts from the directory default, takes the place of a system (none listed or sent), sent only when it matters, remembered with the default without a system, said as off against a default just saved here when the creation failed or the reply of the save was lost, survives trust, refused by an older machine with a way on; a usable default or a directory that opens as her lets the Host decide unless choosing first is ticked, which stops at the page to open as her or change what the directory remembers; a permanent-assistant Host offers ordinary Work creation only')

  // A closed browser shares the real Work prop with the shell. Content-only
  // snapshots must not enqueue native file cleanup on that hidden surface.
  await build({ root, configFile: false, logLevel: 'silent', plugins: [vue()],
    build: { outDir: directory, emptyOutDir: false, minify: false,
      lib: { entry: join(root, 'src/components/WorkspaceBrowser.vue'), formats: ['es'], fileName: () => 'workspace.mjs' }, rolldownOptions: { external: ['vue'] } } })
  const { default: WorkspaceBrowser } = await import(join(directory, 'workspace.mjs'))
  window.__TAURI_INTERNALS__.transformCallback = () => 1
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
  const cleanup = []
  globalThis[stateKey] = { invoke: async (command) => {
    if (command === 'clear_workspace_file_state') cleanup.push(command)
    else assert.ok(command.startsWith('plugin:event|'), `unexpected native call: ${command}`)
    return 1
  } }
  const browserProps = reactive({ open: false, work: { id: 'work', lifecycle: 'active', runtimeGeneration: 1, cwd: '/project' }, context: { connectionId: 'host', selectionGeneration: 1 }, hostEpoch: 'epoch' })
  const browserApp = renderer.createApp({ render: () => h(WorkspaceBrowser, browserProps) })
  browserApp.mount(node('root'))
  await settle()
  const initialCleanup = cleanup.length
  browserProps.work = { ...browserProps.work, updatedAt: 'new-output' }
  await settle()
  assert.equal(cleanup.length, initialCleanup, 'closed Work prop reevaluation creates no native cleanup')
  browserProps.work = { ...browserProps.work, runtimeGeneration: 2 }
  await settle()
  assert.equal(cleanup.length, initialCleanup + 1, 'real resource identity change still cleans up')
  browserApp.unmount()
  await settle()
  console.log('PASS: closed WorkspaceBrowser / output prop isolation / native cleanup on real identity change')
} finally {
  delete globalThis[stateKey]
  await rm(directory, { recursive: true, force: true })
}

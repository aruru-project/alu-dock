import { defineStore } from 'pinia'
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import type { MeetingAction, MeetingEntry, MeetingMode, MeetingRoom, MeetingSummary } from '../../../../src/core/meeting'
import { meetingAct, meetingList, meetingPickAttachments, meetingRead } from '../lib/bridge'
import { onceAfterLostReply } from '../lib/operationBinding'
import { errorCode, userErrorMessage } from '../lib/userError'
import type { AttachmentDto, ConnectionContext, Work } from '../lib/types'
import { useAppStore } from './app'
import { useSurfacesStore } from './surfaces'

type RoomCommand<T> = T extends { meetingId: string } ? Omit<T, 'meetingId'> : never
type Command = RoomCommand<MeetingAction> | Extract<MeetingAction, { kind: 'create' }>
export type MeetingPane = 'seats' | 'discussion' | 'plan'

function invitation() {
  return { instanceId: '', sessionId: '', name: '', role: '', automatic: true }
}
function roomDraft() {
  return reactive({
    text: '', targetId: '', replyTo: undefined as number | undefined, files: [] as AttachmentDto[],
    editing: undefined as { text: string; baseVersion: number } | undefined,
    invitation: invitation(), picking: false,
  })
}

/** Keep edits for each destination; only the current room needs a transcript. */
export const useMeetingsStore = defineStore('meetings', () => {
  const app = useAppStore()
  const surfaces = useSurfacesStore()
  const connection = computed(() => app.localSelected
    ? JSON.stringify(['local', app.catalog?.localEndpointEffective ?? app.catalog?.localEndpointOverride])
    : app.activeConnectionId)
  const selectedId = ref('')
  const room = shallowRef<MeetingRoom>()
  const entries = shallowRef<MeetingEntry[]>([])
  const list = shallowRef<MeetingSummary[]>([])
  const before = ref<string>()
  const pane = ref<MeetingPane>('discussion')
  const inviting = ref(false)
  const creating = ref(false)
  const readError = ref('')
  const workError = ref('')
  const workRead = shallowRef<ConnectionContext>()
  const refreshingWorks = computed(() => !!workRead.value && app.contextMatches(workRead.value))
  const unavailable = ref(false)
  const reading = ref(false)
  const pending = reactive(new Map<string, string>())
  const errors = reactive(new Map<string, string>())
  const drafts = new Map<string, ReturnType<typeof roomDraft>>()
  const newRooms = new Map<string, { title: string; mode: MeetingMode }>()
  const destination = computed(() => JSON.stringify([connection.value, selectedId.value]))
  const draft = computed(() => {
    const key = destination.value
    if (!drafts.has(key)) drafts.set(key, roomDraft())
    return drafts.get(key)!
  })
  const creation = computed(() => {
    const key = connection.value ?? ''
    if (!newRooms.has(key)) newRooms.set(key, reactive({ title: '', mode: 'auto' }))
    return newRooms.get(key)!
  })
  const actionError = computed(() => errors.get(destination.value))
  function dismissError() { errors.delete(destination.value) }
  const closed = computed(() => room.value?.state === 'closed')
  const works = computed(() => app.works.filter(work => !work.parentId))
  const seats = computed(() => room.value?.seats ?? [])
  // Numbers stay with Works even when another seat is removed. Only expose them
  // for duplicate names, including people seen only in the earlier discussion.
  const numbers = new Map<string, number>()
  const identities = computed(() => {
    const names = new Map<string, string>()
    const first = new Map<string, string>()
    const repeated = new Set<string>()
    function record(id: string, name: string) {
      names.set(id, name)
      if (first.has(name) && first.get(name) !== id) repeated.add(name)
      else first.set(name, id)
    }
    for (const entry of entries.value) {
      if (entry.author) record(entry.author.instanceId, entry.author.name)
      if (entry.targetId && entry.targetName) record(entry.targetId, entry.targetName)
    }
    for (const seat of seats.value) record(seat.instanceId, seat.name)
    return { names, repeated }
  })
  function memberName(person?: MeetingEntry['author']) {
    if (!person) return '你'
    const { name, instanceId } = person
    return identities.value.repeated.has(name) ? `${name} · ${numbers.get(instanceId)} 号席` : name
  }
  function targetName(instanceId: string, historical?: string) {
    const name = historical ?? identities.value.names.get(instanceId)
    return name ? memberName({ name, instanceId }) : '已离席成员'
  }
  const automaticNames = computed(() => seats.value.filter(seat => seat.automatic).map(memberName))
  function rememberSeat(id: string) {
    if (!numbers.has(id)) numbers.set(id, numbers.size + 1)
  }
  const selectedVersion = ref<number>()
  function openPlan(version?: number) {
    selectedVersion.value = version
    pane.value = 'plan'
  }
  function openRoom(id: string, initial?: MeetingRoom) {
    numbers.clear()
    initial?.seats.forEach(seat => rememberSeat(seat.instanceId))
    entries.value = []
    room.value = initial
    selectedId.value = id
    inviting.value = !!initial && !initial.memberCount
    creating.value = false
    pane.value = inviting.value ? 'seats' : 'discussion'
    selectedVersion.value = undefined
    readError.value = ''
    unavailable.value = false
  }
  watch(connection, () => {
    list.value = []
    before.value = undefined
    surfaces.meetingOpen = false
    workError.value = ''
    openRoom('')
  }, { flush: 'sync' })

  function offerCreatedWork(work: Work) {
    if (surfaces.meetingOpen && inviting.value) selectInvitee(work)
  }
  function selectInvitee(work: Work) {
    Object.assign(draft.value.invitation, { instanceId: work.id, sessionId: work.executor.piSessionId, name: work.displayName })
  }
  // Observe edits only while the request is in flight. Comparing the finished
  // strings misses a change followed by undo, and clearing fields separately
  // can leave a new message addressed to the wrong person.
  async function submitEdit(input: Command, readDraft: () => unknown, accepted: (room: MeetingRoom) => void) {
    let changed = false
    const stop = watch(readDraft, () => { changed = true }, { deep: true, flush: 'sync', once: true })
    try {
      const result = await act(input)
      if (result && !changed) accepted(result)
    } finally { stop() }
  }
  async function create() {
    const current = creation.value
    const title = current.title.trim()
    if (!title) return
    await submitEdit({ kind: 'create', title, mode: current.mode }, () => current, result => {
      current.title = ''
      if (creating.value && creation.value === current) openRoom(result.id, result)
    })
  }
  function invite() {
    const current = draft.value
    const { instanceId, sessionId, name, role, automatic } = current.invitation
    return submitEdit({ kind: 'invite', instanceId, sessionId, name: name.trim(), role: role.trim() || undefined, automatic },
      () => current.invitation, () => {
        current.invitation = invitation()
        if (draft.value === current) inviting.value = false
      })
  }
  function publish() {
    const current = draft.value
    if (!current.editing) return
    return submitEdit({ kind: 'propose', ...current.editing }, () => current.editing, () => {
      current.editing = undefined
      if (current === draft.value) selectedVersion.value = undefined
    })
  }
  async function attach() {
    const context = app.connectionContext
    const current = draft.value
    if (!context || current.picking) return
    current.picking = true
    const key = destination.value
    errors.delete(key)
    try {
      for (const file of await meetingPickAttachments(context)) {
        if (!current.files.some(item => item.fileId === file.fileId)) current.files.push(file)
      }
    } catch (cause) {
      errors.set(key, userErrorMessage(cause, '没有收到附件，请重新选择。'))
    } finally { current.picking = false }
  }
  async function post() {
    const current = draft.value
    const { text, targetId, replyTo } = current
    const files = current.files.slice()
    if (!text.trim() && !files.length) return
    await submitEdit({ kind: 'post', text, targetId: targetId || undefined, replyTo, attachments: files.length ? files.map(file => file.fileId) : undefined },
      () => [current.text, current.targetId, current.replyTo, current.files, current.picking],
      () => Object.assign(current, { text: '', targetId: '', replyTo: undefined, files: [] }))
  }

  function accept(roomUpdate: MeetingRoom) {
    if (roomUpdate.id !== selectedId.value || (room.value && roomUpdate.revision < room.value.revision)) return
    roomUpdate.seats.forEach(seat => rememberSeat(seat.instanceId))
    room.value = roomUpdate
  }
  // One reader per visible destination. A command arriving during a read requests
  // a tail read, never a second in-flight fetch with the same sequence.
  let refresh = (_more = false, _manual = false) => {}
  watch([() => surfaces.meetingOpen, destination, () => app.connectionContext?.selectionGeneration], (_, __, onCleanup) => {
    if (!surfaces.meetingOpen || !app.connectionContext) return
    const context = { ...app.connectionContext }
    const id = selectedId.value
    let active = true
    let paged = false
    let running = false
    let next: { more: boolean; manual: boolean } | undefined
    let timer: number | undefined
    async function read(more = false, manual = false) {
      if (!active) return
      if (running) {
        if (!next || manual) next = { more, manual }
        return
      }
      running = true
      window.clearTimeout(timer)
      reading.value = manual
      try {
        if (id) {
          for (;;) {
            const page = await meetingRead(context, id, entries.value.at(-1)?.sequence)
            if (!active) return
            accept(page.room)
            for (const entry of page.entries) {
              if (entry.author) rememberSeat(entry.author.instanceId)
              if (entry.targetId) rememberSeat(entry.targetId)
            }
            if (page.entries.length) entries.value = entries.value.concat(page.entries)
            if (!page.more) break
          }
        } else {
          const result = await meetingList(context, more ? before.value : undefined)
          if (!active) return
          list.value = more ? list.value.concat(result.meetings) : result.meetings
          before.value = result.next
          paged = more
        }
        readError.value = ''
        unavailable.value = false
      } catch (cause) {
        if (active) {
          unavailable.value = errorCode(cause) === 'capability_missing'
          readError.value = userErrorMessage(cause, '内阁没有刷新。请检查连接后重试。')
        }
      } finally {
        running = false
        if (active) {
          reading.value = false
          if (next) {
            const queued = next
            next = undefined
            void read(queued.more, queued.manual)
          } else if (!unavailable.value && (readError.value || (id ? !closed.value : !paged))) schedule()
        }
      }
    }
    function schedule() {
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') schedule()
        else void read()
      }, readError.value || !id ? 5000 : 2500)
    }
    refresh = read
    const visible = () => { if (document.visibilityState === 'visible') void read() }
    document.addEventListener('visibilitychange', visible)
    void read(false, true)
    onCleanup(() => {
      active = false
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      reading.value = false
    })
  }, { flush: 'sync' })

  // A cold offline launch has no catalog for refreshWorksQuietly to update.
  // Restore that baseline independently of reading or using the meeting.
  async function refreshWorks() {
    const context = app.connectionContext
    if (!context || refreshingWorks.value || (!app.payload && app.loading)) return
    workRead.value = context
    workError.value = ''
    try {
      const ok = await (app.payload ? app.refreshWorksQuietly() : app.loadActive())
      if (!ok && app.contextMatches(context)) workError.value = '工作列表没有更新，请检查连接后重试。'
    } finally { if (workRead.value === context) workRead.value = undefined }
  }
  function reload(more = false) {
    refresh(more, true)
    if (!more && (selectedId.value || !app.payload)) void refreshWorks()
  }
  function pendingKey(kind: MeetingAction['kind'], instanceId?: string) {
    return JSON.stringify([destination.value, kind, instanceId])
  }
  function busy(kind: MeetingAction['kind'], instanceId?: string) { return pending.has(pendingKey(kind, instanceId)) }
  const processing = computed(() => [...pending.values()].includes(destination.value))
  const command = onceAfterLostReply()
  const submission = onceAfterLostReply({ keepLostThroughRetryFailure: true })
  async function act(input: Command) {
    const context = app.connectionContext
    if (!context) return false
    const action: MeetingAction = input.kind === 'create' ? input : { ...input, meetingId: selectedId.value }
    const key = destination.value
    const operation = pendingKey(input.kind, 'instanceId' in input && input.kind !== 'invite' ? input.instanceId : undefined)
    if (pending.has(operation)) return false
    pending.set(operation, key)
    errors.delete(key)
    try {
      // Exact retries of a post use the same request until the draft changes. A
      // fresh call/resume after the room has moved on is a new instruction.
      const send = (id: string) => meetingAct(context, action, id)
      const result = input.kind === 'post' || input.kind === 'create'
        ? await submission([operation], action, send)
        : await command([operation], [action, room.value?.revision], send)
      if (app.contextMatches(context) && destination.value === key) {
        if (action.kind !== 'create') accept(result)
        refresh()
      }
      return result
    } catch (cause) {
      errors.set(key, userErrorMessage(cause, '这次操作未完成。请查看最新讨论和成员状态后重试。'))
      return false
    } finally { pending.delete(operation) }
  }

  return { selectedId, room, list, before, entries, seats, works, memberName, targetName, automaticNames, creation, draft, closed, pane, creating, inviting,
    selectedVersion, readError, reading, unavailable, actionError, processing, busy, act, reload, openRoom, openPlan,
    dismissError, refreshWorks, workError, refreshingWorks, create, invite, selectInvitee, offerCreatedWork, attach, post, publish }
})

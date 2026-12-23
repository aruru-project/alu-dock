import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { modelListChanges } from './modelLists'
import type { ModelRef } from './types'
import { userErrorMessage } from './userError'

/** What a settings list read returns: the models to choose from, its list, and a broken-file notice. */
export interface ModelListRead {
  models: ModelRef[]
  total: number
  truncated: boolean
  fileProblem?: string
}

/** The submitted save of this list, kept by the store after the editor closes. */
export interface ModelListSubmission<M extends ModelRef = ModelRef> {
  key: string
  state: 'pending' | 'succeeded' | 'failed' | 'unknown'
  message: string
  models: M[]
}

/**
 * One Host settings list being edited: the Host's current list, the user's unsaved draft,
 * and how both relate to a save submitted earlier. Each open reads the Host again; that
 * read is also what settles a save whose outcome was unknown.
 */
export function useModelListEditor<R extends ModelListRead, M extends ModelRef = ModelRef>(options: {
  submission: () => ModelListSubmission<M> | undefined
  read: () => Promise<R>
  listOf: (result: R) => M[]
  /** Whole-list editors replace the list. Switch edits overlay only the submitted fields. */
  apply?: (base: M[], submitted: M[]) => M[]
  /** The read with the list a save confirmed; a confirmed save also replaces a broken file. */
  confirmed: (result: R, list: M[]) => R
  /** How many entries the draft changes; by default the order of the list does not count. */
  changes?: (saved: readonly M[], draft: readonly M[]) => number
  /** The user can see this editor's own success, so it needs no acknowledgement elsewhere. */
  shown: () => boolean
  markSuccessSeen: (key: string) => void
  discardSubmission: (key: string) => void
  loadFailure: string
}) {
  const submission = computed(options.submission)
  const listChanges = options.changes ?? modelListChanges
  const result = ref(null) as Ref<R | null>
  const apply = options.apply ?? ((_base: M[], submitted: M[]) => submitted)
  const saved = ref([]) as Ref<M[]>
  const draft = ref([]) as Ref<M[]>
  const loading = ref(false)
  const loadError = ref('')
  const currentNotice = ref('')
  let loadEpoch = 0

  const saving = computed(() => submission.value?.state === 'pending')
  const changes = computed(() => listChanges(saved.value, draft.value))
  const retained = computed(() => !!submission.value && submission.value.state !== 'succeeded'
    && listChanges(apply(saved.value, submission.value.models), draft.value) === 0)
  const dirty = computed(() => !!result.value && !retained.value && (changes.value > 0 || submission.value?.state === 'unknown'))
  const canSave = computed(() => !!result.value && !saving.value && (changes.value > 0 || !!result.value.fileProblem || submission.value?.state === 'unknown'))
  const status = computed(() => {
    const entry = submission.value
    if (saving.value) return entry?.message
    if (dirty.value) return changes.value ? `已改动 ${changes.value} 项，尚未保存` : '已改回上次读取的列表，点保存确认这份设置。'
    if (result.value && (entry?.state === 'failed' || entry?.state === 'unknown')) return `${entry.message} 改动已保留，可以再点保存。`
    return entry?.message ?? currentNotice.value
  })

  watch(() => submission.value?.state, (state) => {
    if (state !== 'succeeded' || !result.value || !submission.value) return
    saved.value = apply(saved.value, submission.value.models)
    draft.value = [...saved.value]
    result.value = options.confirmed(result.value, saved.value)
  })
  // A success rendered in its own editor needs no second acknowledgement outside.
  // Keep its receipt while the editor reads, so an older read cannot undo it.
  watch([submission, () => submission.value?.state, loading, result, options.shown], () => {
    if (options.shown() && !loading.value && result.value && submission.value?.state === 'succeeded') {
      options.markSuccessSeen(submission.value.key)
    }
  }, { flush: 'post' })
  onScopeDispose(() => { loadEpoch++ })

  async function load() {
    const epoch = ++loadEpoch
    const pendingAtStart = saving.value ? submission.value : undefined
    const unknownAtStart = submission.value?.state === 'unknown' ? submission.value : undefined
    loading.value = true
    loadError.value = ''
    currentNotice.value = ''
    result.value = null
    saved.value = []
    draft.value = []
    try {
      const value = await options.read()
      if (epoch !== loadEpoch) return
      // A save can finish while the read is in flight. Its confirmed response wins
      // over that older read; reopening later still reads current Host settings.
      const completedDuringRead = pendingAtStart && pendingAtStart === submission.value && pendingAtStart.state === 'succeeded'
      const initial = options.listOf(value)
      const list = completedDuringRead ? apply(initial, pendingAtStart.models) : initial
      result.value = completedDuringRead ? options.confirmed(value, list) : value
      saved.value = list
      if (unknownAtStart && unknownAtStart === submission.value && !value.fileProblem
        && listChanges(initial, apply(initial, unknownAtStart.models)) === 0) {
        // This fresh read confirms the desired settings, not the old request's outcome.
        // Retire only that submission's reminder; do not manufacture a success receipt.
        options.discardSubmission(unknownAtStart.key)
        currentNotice.value = '当前设置已与你提交的列表一致。'
      }
      draft.value = [...(submission.value && submission.value.state !== 'succeeded' ? apply(list, submission.value.models) : list)]
    } catch (cause) {
      if (epoch === loadEpoch) loadError.value = userErrorMessage(cause, options.loadFailure)
    } finally {
      if (epoch === loadEpoch) loading.value = false
    }
  }

  function edit(next: M[]) {
    currentNotice.value = ''
    draft.value = next
    // Explicitly undoing a failed submission retires its retained draft. An unknown
    // save is different: the user can still save this desired list to confirm it.
    if (submission.value?.state === 'failed' && listChanges(saved.value, next) === 0) {
      options.discardSubmission(submission.value.key)
    }
  }

  function discard() {
    if (submission.value) options.discardSubmission(submission.value.key)
    edit([...saved.value])
  }

  /**
   * Read the models to choose from again after something else changed them (a hidden-list
   * save); the list, the draft and any submission stay as they are. A failed read keeps the old choices.
   */
  async function refreshChoices() {
    if (!result.value || loading.value) return
    const epoch = loadEpoch
    try {
      const value = await options.read()
      if (epoch !== loadEpoch || !result.value) return
      result.value = { ...result.value, models: value.models, total: value.total, truncated: value.truncated }
    } catch {
      // The previous choices stay; reopening settings reads them again.
    }
  }

  return { submission, result, saved, draft, loading, loadError, currentNotice, saving, changes, dirty, canSave, status, load, edit, discard, refreshChoices }
}

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { Copy, Download, FilePenLine, FileText, PenLine } from '@lucide/vue'
import type { MeetingRoom } from '../../../../../src/core/meeting'
import { useMeetingsStore } from '../../stores/meetings'
import { useAppStore } from '../../stores/app'
import { useSurfacesStore } from '../../stores/surfaces'
import { verdictLabels } from '../../lib/meetingPresentation'
import { meetingExport } from '../../lib/bridge'
import { copyPlainText } from '../../lib/clipboard'
import { userErrorMessage } from '../../lib/userError'
import MarkdownContent from '../MarkdownContent.vue'

const props = defineProps<{ room: MeetingRoom }>()
const meetings = useMeetingsStore()
const app = useAppStore()
const surfaces = useSurfacesStore()
const { entries, selectedVersion, draft, closed } = storeToRefs(meetings)
const versions = computed(() => entries.value.filter(entry => entry.kind === 'propose'))
const version = computed(() => selectedVersion.value || props.room.confirmedVersion || props.room.planVersion)
const plan = computed(() => versions.value.find(entry => entry.version === version.value))
const reviews = computed(() => entries.value.filter(entry => entry.kind === 'review' && entry.version === version.value))
const author = ref('')
const showEditor = ref(!!draft.value.editing)
const editing = computed(() => draft.value.editing)
const notice = ref('')
const saving = ref(false)
const raw = ref(false)
const scroll = ref<HTMLElement>()
watch(version, () => {
  raw.value = false
  notice.value = ''
  if (scroll.value) scroll.value.scrollTop = 0
})
watch(selectedVersion, () => { showEditor.value = false })
function startEdit() {
  draft.value.editing ??= { text: plan.value?.text ?? '', baseVersion: props.room.planVersion }
  showEditor.value = true
}
async function publish() {
  const current = draft.value
  if (!current.editing) return
  const { text, baseVersion } = current.editing
  if (!await meetings.act({ kind: 'propose', text, baseVersion })) return
  if (current.editing?.text === text) {
    current.editing = undefined
    showEditor.value = false
    if (current === draft.value) selectedVersion.value = undefined
  }
}
async function discard() {
  const current = draft.value
  if (!current.editing?.text || await surfaces.askConfirm('放弃这份草稿？', '已经发布的版本不受影响。')) current.editing = undefined
}
async function confirm() {
  const number = version.value
  if (await surfaces.askConfirm(`确认第 ${number} 版并结束会议？`, '这版方案将作为最终结果，供复制或导出。不会自动执行，也不会关闭 Work。') && props.room.id === meetings.selectedId) {
    void meetings.act({ kind: 'confirm', version: number })
  }
}
async function deliver(exportFile: boolean) {
  const current = plan.value
  if (!current || !app.connectionContext) return
  notice.value = exportFile ? '正在导出…' : '正在复制…'
  saving.value = true
  try {
    if (exportFile) {
      const saved = await meetingExport(app.connectionContext, `内阁方案-第${current.version}版.md`, current.text)
      notice.value = saved ? `已导出第 ${current.version} 版` : '已取消导出'
    } else {
      await copyPlainText(current.text)
      notice.value = `已复制第 ${current.version} 版 Markdown 全文`
    }
  } catch (cause) {
    raw.value = true
    notice.value = userErrorMessage(cause, '没有完成，请重试或手动复制原文。')
  } finally { saving.value = false }
}
</script>

<template>
  <section class="meeting-panel" aria-label="会议方案">
    <header class="meeting-panel-head">
      <h2><FileText :size="17" />方案</h2>
      <select v-if="versions.length" :value="version" aria-label="选择方案版本" @change="meetings.openPlan(Number(($event.target as HTMLSelectElement).value)); showEditor = false">
        <option v-for="entry in versions" :key="entry.sequence" :value="entry.version">第 {{ entry.version }} 版 {{ entry.version === room.confirmedVersion ? '· 已确认' : entry.version === room.planVersion ? '· 最新' : '' }}</option>
      </select>
    </header>
    <div v-if="editing && showEditor" class="meeting-scroll editing">
      <strong>方案草稿 · Markdown</strong>
      <textarea v-model="editing.text" aria-label="编辑方案" />
      <p v-if="closed" class="meeting-note">会议已结束，未提交的草稿可手动复制。</p>
      <p v-else-if="editing.baseVersion !== room.planVersion" class="meeting-note">已有更新版本。请先看看，再决定是否把草稿发为下一版。</p>
      <div class="meeting-row">
        <button class="meeting-action quiet" @click="showEditor = false">暂存</button>
        <button class="meeting-action danger" @click="discard">放弃</button>
        <button v-if="!closed && editing.baseVersion !== room.planVersion" class="button secondary" @click="editing.baseVersion = room.planVersion">基于第 {{ room.planVersion }} 版继续</button>
        <button v-else-if="!closed" class="button primary" :disabled="meetings.busy('propose') || !editing.text.trim()" @click="publish">提交第 {{ editing.baseVersion + 1 }} 版</button>
      </div>
    </div>
    <div v-else ref="scroll" class="meeting-scroll body">
      <button v-if="editing" class="meeting-action" @click="showEditor = true">继续编辑草稿</button>
      <template v-if="plan">
        <p class="meeting-note">{{ plan.author?.name || '你' }} · 起草 <span v-if="room.confirmedVersion === version" class="meeting-tag agree">已确认</span></p>
        <div class="meeting-row">
          <button class="meeting-action" :disabled="saving" @click="deliver(false)"><Copy :size="14" />复制全文</button>
          <button class="meeting-action" :disabled="saving" @click="deliver(true)"><Download :size="14" />导出 .md</button>
          <button class="meeting-action quiet" @click="raw = !raw">{{ raw ? '阅读' : '原文' }}</button>
        </div>
        <p v-if="notice" role="status" class="meeting-note">{{ notice }}</p>
        <textarea v-if="raw" readonly aria-label="方案原文" :value="plan.text" />
        <MarkdownContent v-else class="msg-text document" :source="plan.text" />
        <h3>第 {{ version }} 版的审议意见</h3>
        <p v-if="!reviews.length" class="meeting-note">还没有人对这一版表态。</p>
        <article v-for="entry in reviews" :key="entry.sequence">
          <div class="meeting-row"><strong>{{ entry.author?.name }}</strong><span v-if="entry.verdict" class="meeting-tag" :class="entry.verdict">{{ verdictLabels[entry.verdict] }}</span></div>
          <MarkdownContent v-if="entry.text" class="msg-text" :source="entry.text" />
        </article>
      </template>
      <p v-else-if="room.planVersion" class="meeting-note">正在读取方案…</p>
      <div v-else class="meeting-empty">
        <FilePenLine :size="30" />
        <strong>{{ closed ? '没有提交方案' : '将讨论整理成方案' }}</strong>
        <p v-if="!closed" class="meeting-note">指定成员起草，或自己写。你可以逐版查看意见，最终选择一版复制、导出。不会自动执行。</p>
      </div>
      <div v-if="!closed" class="author">
        <div v-if="room.memberCount" class="meeting-row">
          <select v-model="author" aria-label="选择起草人">
            <option value="">选择起草人</option>
            <option v-for="seat in room.seats" :key="seat.instanceId" :value="seat.instanceId">{{ seat.name }}</option>
          </select>
          <button class="button secondary" :disabled="!room.seats.some(seat => seat.instanceId === author) || meetings.busy('draft', author)" @click="meetings.act({ kind: 'draft', instanceId: author })">请起草</button>
        </div>
        <button v-if="!editing" class="meeting-action" @click="startEdit"><PenLine :size="14" />{{ plan ? '修订这版' : '自己写方案' }}</button>
        <p v-if="room.mode === 'auto'" class="meeting-hint">自动讨论中，新方案提交后会请开启自动回应的成员审议。</p>
      </div>
    </div>
    <footer v-if="plan && !closed && !(editing && showEditor)" class="meeting-row">
      <template v-if="version !== room.planVersion">
        <span class="meeting-note">仅最新版可审议和确认。要采用这版，请先修订并提交。</span>
        <button class="meeting-action" @click="meetings.openPlan()">回到最新版</button>
      </template>
      <template v-else>
        <button class="meeting-action" :disabled="meetings.busy('review')" @click="meetings.act({ kind: 'review', version })">请审议</button>
        <button class="button primary" :disabled="meetings.busy('confirm')" @click="confirm">确认第 {{ version }} 版并结束</button>
      </template>
    </footer>
  </section>
</template>

<style scoped>
.body { padding: 16px; }
.body .document { padding: 14px 0; }
.meeting-panel-head select { font-size: 13px; padding: 6px; }
h3 { font-size: 14px; padding: 14px 0 8px; border-top: 1px solid var(--alu-border); }
article { padding: 10px 0; }
article .meeting-row { margin-bottom: 6px; }
.author { margin-top: 16px; padding: 16px 0; border-top: 1px solid var(--alu-border); }
.author select { flex: 1; }
.author .meeting-row { margin-bottom: 8px; }
footer { padding: 10px 12px; justify-content: space-between; border-top: 1px solid var(--alu-border); }
.editing { display: flex; flex-direction: column; gap: 12px; padding: 14px; }
textarea { width: 100%; height: 35vh; font-family: monospace; }
.editing textarea { flex: 1; min-height: 120px; }
</style>

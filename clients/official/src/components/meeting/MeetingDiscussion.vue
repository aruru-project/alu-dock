<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { ArrowDown, MessageSquare, Quote, Users } from '@lucide/vue'
import type { MeetingEntry, MeetingRoom } from '../../../../../src/core/meeting'
import { meetingTime, modeHelp, modeLabels, verdictLabels } from '../../lib/meetingPresentation'
import { useMeetingsStore } from '../../stores/meetings'
import MarkdownContent from '../MarkdownContent.vue'
import MeetingComposer from './MeetingComposer.vue'

const props = defineProps<{ room: MeetingRoom }>()
const meetings = useMeetingsStore()
const { draft, pane, entries, closed, automaticNames } = storeToRefs(meetings)
const scroller = ref<HTMLElement>()
const following = ref(true)
const byNumber = computed(() => new Map(entries.value.map(entry => [entry.sequence, entry])))
const actionLabels = { post: '', ask: '提问', reply: '回复', pass: '无补充', speak: '', review: '审议', propose: '提交方案' }
const mode = computed(() => props.room.mode)
const hint = computed(() => {
  if (closed.value) return '会议已结束，仍可查看讨论和复制方案。'
  if (props.room.state === 'paused') return '已暂停后续回应。已开始的发言可以完成。'
  if (!automaticNames.value.length) return '全体发言和审议只请自动回应的成员。当前无人开启，可单独点名。'
  if (props.room.state === 'active' && props.room.phase === 'independent') return '成员各自思考，首轮发言将一起公开。'
  const group = automaticNames.value.join('、')
  return mode.value === 'manual' ? '发言只记录。全体发言邀请：' + group : '自动回应：' + group
})
function quote(entry: MeetingEntry) {
  draft.value.replyTo = entry.sequence
  scroller.value?.parentElement?.querySelector('textarea')?.focus()
}
function scrollTo(sequence: number) {
  scroller.value?.querySelector(`[data-sequence="${sequence}"]`)?.scrollIntoView({ block: 'center' })
}
function follow() {
  const element = scroller.value
  if (element?.clientHeight) following.value = element.scrollHeight - element.clientHeight - element.scrollTop < 30
}
function jump() {
  const element = scroller.value
  if (!element) return
  element.scrollTop = element.scrollHeight
  following.value = true
}
let resize: ResizeObserver
onMounted(() => {
  resize = new ResizeObserver(() => { if (following.value) jump() })
  resize.observe(scroller.value!)
})
onUnmounted(() => resize.disconnect())
watch([entries, pane], async () => { if (following.value) await nextTick(jump) }, { immediate: true })
</script>

<template>
  <section class="meeting-panel conversation" aria-label="会议讨论">
    <header class="meeting-panel-head">
      <h2><MessageSquare :size="17" />讨论</h2>
      <span v-if="closed" class="meeting-note">{{ modeLabels[mode] }}</span>
      <div v-else class="alu-switch" role="group" aria-label="讨论方式">
        <button v-for="(label, value) in modeLabels" :key="value" :aria-pressed="value === mode" :class="{ 'is-active': value === mode }" :disabled="meetings.busy('mode')" :title="modeHelp[value]" @click="value !== mode && meetings.act({ kind: 'mode', mode: value })">{{ label }}</button>
      </div>
    </header>
    <div ref="scroller" class="meeting-scroll feed" @scroll="follow">
      <div v-if="!entries.length && !meetings.reading && !closed" class="meeting-empty">
        <Users :size="30" />
        <strong>{{ room.memberCount ? '向成员发出议题' : '先邀请成员，再发出议题' }}</strong>
        <p class="meeting-note">{{ modeHelp[mode] }}</p>
        <button v-if="!room.memberCount" class="button secondary" @click="pane = 'seats'; meetings.inviting = true">邀请成员</button>
      </div>
      <article v-for="(entry, i) in entries" :key="entry.sequence" :data-sequence="entry.sequence">
        <div v-if="entry.round && entries[i - 1]?.round !== entry.round" class="round">第 {{ entry.round }} 轮</div>
        <div class="speech" :class="{ owner: !entry.author }">
          <div class="meeting-row">
            <strong>{{ meetings.memberName(entry.author) }}</strong>
            <span v-if="actionLabels[entry.kind]" class="meeting-hint">{{ actionLabels[entry.kind] }}</span>
            <span v-if="entry.targetId" class="meeting-tag">@{{ meetings.targetName(entry.targetId, entry.targetName) }}</span>
            <button v-if="entry.version" class="version" @click="meetings.openPlan(entry.version)">第 {{ entry.version }} 版</button>
            <span v-if="entry.verdict" class="meeting-tag" :class="entry.verdict">{{ verdictLabels[entry.verdict] }}</span>
            <span class="meeting-hint timestamp" :title="meetingTime(entry.at, true)">{{ meetingTime(entry.at) }}</span>
            <button v-if="!closed" class="meeting-action quiet" :aria-label="`引用第 ${entry.sequence} 条发言`" title="引用" @click="quote(entry)"><Quote :size="13" /></button>
          </div>
          <button v-if="entry.replyTo" class="reference meeting-subtle" @click="scrollTo(entry.replyTo)">{{ meetings.memberName(byNumber.get(entry.replyTo)?.author) }}：{{ byNumber.get(entry.replyTo)?.text || '无补充' }}</button>
          <details v-if="entry.kind === 'propose'"><summary>查看方案全文</summary><MarkdownContent class="msg-text" :source="entry.text" /></details>
          <MarkdownContent v-else-if="entry.author && entry.text" class="msg-text" :source="entry.text" />
          <p v-else-if="entry.text" class="plain">{{ entry.text }}</p>
          <span v-for="file in entry.attachments" :key="file.fileId" class="meeting-tag">附件 · {{ file.name }}</span>
        </div>
      </article>
    </div>
    <button v-if="!following" class="meeting-action newest" @click="jump"><ArrowDown :size="14" />回到最新</button>
    <div class="hint meeting-hint">{{ hint }}</div>
    <MeetingComposer v-if="!closed || draft.text || draft.files.length" />
  </section>
</template>

<style scoped>
.conversation { background: var(--alu-bg); position: relative; }
.feed { overflow-anchor: none; padding: 8px clamp(12px, 2vw, 32px); }
article { max-width: 820px; margin: 0 auto 10px; }
.round { display: flex; align-items: center; gap: 12px; color: var(--alu-text-muted); font-size: 12px; margin: 18px 0 8px; }
.round::before, .round::after { flex: 1; height: 1px; background: var(--alu-border); content: ''; }
.speech { padding: 0 12px 10px; border-radius: 10px; }
.owner { background: var(--alu-surface); padding-top: 2px; }
.speech strong { color: var(--alu-accent); }
.owner strong { color: var(--alu-highlight); }
.timestamp { margin-left: auto; }
.meeting-row { min-height: 34px; }
.plain { white-space: pre-wrap; line-height: 1.7; }
.reference { display: block; width: 100%; text-align: left; border-left: 2px solid var(--alu-accent); background: var(--alu-bg-raised); color: var(--alu-text-dim); margin-bottom: 6px; padding: 4px 8px; font-size: 13px; }
summary, .version { color: var(--alu-accent); font-size: 13px; cursor: pointer; }
.newest { align-self: center; position: relative; margin-top: -40px; background: var(--alu-tag-bg); }
.hint { padding: 6px 16px; text-align: center; max-height: 20%; overflow: auto; }
@media (max-width: 1023px) {
  h2 { display: none; }
  .meeting-panel-head { justify-content: center; }
  .alu-switch { flex: 1; max-width: 360px; }
  .alu-switch button { flex: 1; }
  .speech { padding-inline: 8px; }
}
@media (max-height: 440px) {
  .meeting-panel-head { min-height: 38px; padding-block: 1px; }
  .hint { padding-block: 1px; }
}
</style>

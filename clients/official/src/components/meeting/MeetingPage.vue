<script setup lang="ts">
import { computed, onScopeDispose } from 'vue'
import { storeToRefs } from 'pinia'
import { ArrowLeft, FileText, MessageSquare, MessagesSquare, Pause, Play, RefreshCw, Users, X } from '@lucide/vue'
import { meetingStatus } from '../../lib/meetingPresentation'
import { useMeetingsStore } from '../../stores/meetings'
import { useSurfacesStore } from '../../stores/surfaces'
import MeetingList from './MeetingList.vue'
import MeetingMembers from './MeetingMembers.vue'
import MeetingDiscussion from './MeetingDiscussion.vue'
import MeetingPlan from './MeetingPlan.vue'

const meetings = useMeetingsStore()
const surfaces = useSurfacesStore()
const { room, pane, closed, creating, inviting, selectedId, reading, readError, actionError, processing } = storeToRefs(meetings)
const paused = computed(() => room.value?.state === 'paused')
const status = computed(() => room.value && meetingStatus(room.value))
const working = computed(() => meetings.seats.filter(s => s.status === 'thinking' || s.status === 'queued').length)

function back() {
  if (creating.value) creating.value = false
  else if (inviting.value) inviting.value = false
  else if (selectedId.value) meetings.openRoom('')
  else return false
  return true
}
onScopeDispose(surfaces.onMeetingBack(back))
async function end() {
  const id = selectedId.value
  if (await surfaces.askConfirm('不确认方案，直接结束？', '会议结束后可以查看讨论和方案，所有 Work 都会保留。') && id === selectedId.value) {
    void meetings.act({ kind: 'end' })
  }
}
</script>

<template>
  <section :ref="el => surfaces.bindSurface('meeting', el)" class="meeting" role="dialog" aria-modal="true" aria-label="内阁" tabindex="-1" @keydown="surfaces.handleModalKeydown">
    <header class="bar">
      <button v-if="selectedId || creating" class="meeting-action quiet" data-modal-initial aria-label="返回会议列表" @click="meetings.openRoom('')"><ArrowLeft :size="19" /></button>
      <MessagesSquare v-else class="mark" :size="22" />
      <div class="heading">
        <h1 class="meeting-subtle" :title="room?.title">{{ room?.title || (creating ? '新建会议' : '内阁') }}</h1>
        <span v-if="room" class="state" :class="room.state">
          {{ status }}<template v-if="room.round && !closed"> · 第 {{ room.round }} 轮</template>
        </span>
      </div>
      <template v-if="room && !closed">
        <button class="meeting-action switch" :disabled="meetings.busy(paused ? 'resume' : 'pause')" @click="meetings.act({ kind: paused ? 'resume' : 'pause' })">
          <Play v-if="paused" :size="15" /><Pause v-else :size="15" />{{ paused ? '继续' : '暂停' }}
        </button>
        <button class="meeting-action quiet" :disabled="meetings.busy('end')" @click="end">结束</button>
      </template>
      <button class="meeting-action quiet" aria-label="刷新内阁" :disabled="reading" @click="meetings.reload()"><RefreshCw :size="16" :class="{ spinning: reading || meetings.refreshingWorks }" /></button>
      <button class="meeting-action quiet" aria-label="离开内阁" title="回到工作，会议继续" @click="surfaces.meetingOpen = false"><X :size="20" /></button>
    </header>
    <div v-if="processing" role="status" class="progress">正在提交…</div>
    <div v-if="readError" class="feedback" role="alert">{{ readError }}<button class="meeting-action" @click="meetings.reload()">重试</button></div>
    <div v-if="meetings.workError && !readError && selectedId" class="feedback" role="alert">{{ meetings.workError }}<button class="meeting-action" @click="meetings.refreshWorks">重试</button></div>
    <div v-if="actionError" class="feedback" role="alert">{{ actionError }}<button class="meeting-action" @click="meetings.dismissError">知道了</button></div>
    <MeetingList v-if="!selectedId" />
    <template v-else-if="room">
      <nav class="tabs" aria-label="会议面板">
        <button :aria-pressed="pane === 'seats'" @click="pane = 'seats'"><Users :size="15" />成员 {{ room.memberCount }}<i v-if="working" /></button>
        <button :aria-pressed="pane === 'discussion'" @click="pane = 'discussion'"><MessageSquare :size="15" />讨论</button>
        <button :aria-pressed="pane === 'plan'" @click="pane = 'plan'"><FileText :size="15" />方案<span v-if="room.planVersion">{{ room.planVersion }}</span></button>
      </nav>
      <div :key="room.id" class="panes">
        <MeetingMembers :room="room" :class="{ current: pane === 'seats' }" />
        <MeetingDiscussion :room="room" :class="{ current: pane === 'discussion' }" />
        <MeetingPlan :room="room" :class="{ current: pane === 'plan' }" />
      </div>
    </template>
    <div v-else-if="!readError" class="meeting-empty meeting-note" role="status">正在读取讨论…</div>
  </section>
</template>

<style scoped>
.meeting {
  position: absolute;
  z-index: 26;
  inset: var(--aludock-inset-top) var(--aludock-inset-right) max(var(--aludock-inset-bottom), var(--aludock-ime-bottom)) var(--aludock-inset-left);
  display: flex;
  flex-direction: column;
  background: var(--alu-page-bg);
}
.bar { display: flex; align-items: center; gap: 8px; flex: none; padding: 10px 16px; min-height: 64px; border-bottom: 1px solid var(--alu-border); background: var(--alu-nav-bg); }
.mark { margin: 0 8px; color: var(--alu-highlight); }
.heading { flex: 1; min-width: 0; display: flex; align-items: center; gap: 18px; }
h1 { font-size: 18px; }
.state { flex: none; font-size: 12px; color: var(--alu-text-dim); }
.state.active { color: var(--alu-running); }
.state.paused { color: var(--alu-warning); }
.switch { background: var(--alu-accent-bg); }
.progress { position: absolute; top: 51px; right: 16px; z-index: 1; background: var(--alu-tag-bg); color: var(--alu-accent); padding: 5px 12px; border-radius: 6px; font-size: 12px; animation: aluDialogLoadingReveal 0s linear 300ms both; }
.feedback { display: flex; padding: 2px 12px; align-items: center; justify-content: center; gap: 8px; background: var(--alu-danger-bg); color: var(--alu-danger); font-size: 13px; }
.feedback button { flex: none; }
.panes { flex: 1; min-height: 0; display: grid; gap: 1px; grid-template-columns: clamp(266px, 21%, 360px) minmax(0, 1fr) clamp(322px, 30%, 600px); background: var(--alu-border); }
.tabs { display: none; }
@media (max-width: 1023px) {
  .panes { grid-template-columns: minmax(0, 1fr); }
  .panes > :not(.current) { display: none; }
  .tabs { display: flex; flex: none; background: var(--alu-nav-bg); border-bottom: 1px solid var(--alu-border); }
  .tabs button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 5px; min-height: 42px; color: var(--alu-text-dim); border-bottom: 2px solid transparent; font-size: 13px; }
  .tabs button[aria-pressed=true] { color: var(--alu-highlight); border-color: var(--alu-highlight); }
  .tabs i { width: 6px; height: 6px; border-radius: 50%; background: var(--alu-running); }
  .bar { gap: 2px; padding: 5px 6px; min-height: 54px; }
  .heading { display: block; }
  h1 { font-size: 15px; }
  .state { font-size: 11px; }
}
@media (max-width: 420px) {
  .bar .meeting-action { padding: 4px 6px; }
  .switch svg { display: none; }
}
@media (max-height: 420px) {
  .bar { min-height: 38px; padding-block: 0; }
  .heading { display: flex; gap: 6px; overflow: hidden; }
  .tabs button { min-height: 34px; }
}
</style>

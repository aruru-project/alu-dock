<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronDown, ExternalLink, CircleStop } from '@lucide/vue'
import type { MeetingSeat } from '../../../../../src/core/meeting'
import { verdictLabels } from '../../lib/meetingPresentation'
import { useMeetingsStore } from '../../stores/meetings'
import { useWorkActionsStore } from '../../stores/work-actions'
import { useSurfacesStore } from '../../stores/surfaces'
import MeetingActivity from './MeetingActivity.vue'

const props = defineProps<{ seat: MeetingSeat }>()
const meetings = useMeetingsStore()
const surfaces = useSurfacesStore()
const actions = useWorkActionsStore()
const expanded = ref(false)
const id = props.seat.instanceId
const name = computed(() => meetings.memberName(props.seat))
const work = computed(() => meetings.works.find(work => work.id === id))
const statusLabels = { idle: '空闲', queued: '排队中', thinking: '思考中', submitted: '已提交', failed: '未完成', unavailable: '暂不可用' }
const running = computed(() => ['thinking', 'queued'].includes(props.seat.status))
function visit() {
  actions.selectWork(id)
  surfaces.meetingOpen = false
}
async function remove() {
  const room = meetings.selectedId
  if (await surfaces.askConfirm(`移出「${name.value}」？`, '已有发言和原 Work 都会保留。') && room === meetings.selectedId) {
    void meetings.act({ kind: 'remove', instanceId: id })
  }
}
</script>

<template>
  <article :aria-label="name">
    <header>
      <strong>{{ name }}</strong>
      <span class="status" :class="seat.status"><i v-if="running" />{{ statusLabels[seat.status] }}</span>
    </header>
    <p v-if="seat.role" class="role">{{ seat.role }}</p>
    <p v-if="work" class="meeting-hint model"><template v-if="work.executor.model">{{ work.executor.model.provider }}/<wbr>{{ work.executor.model.id }}</template><template v-else>{{ work.displayName }}</template> {{ work.executor.thinkingLevel }}</p>
    <p v-if="seat.note" class="meeting-note">{{ seat.note }}</p>
    <div v-if="!meetings.closed" class="controls">
      <button class="automatic" role="switch" :aria-checked="seat.automatic" :aria-label="`${name}自动回应`" :disabled="meetings.busy('automatic', id)" @click="meetings.act({ kind: 'automatic', instanceId: id, automatic: !seat.automatic })">
        <span class="alu-toggle-track" :class="{ 'is-on': seat.automatic }"><i /></span>自动回应
      </button>
      <button v-if="running" class="meeting-action danger" :disabled="meetings.busy('interrupt', id)" @click="meetings.act({ kind: 'interrupt', instanceId: id })"><CircleStop :size="14" />中止</button>
      <button class="meeting-action" title="只请这位成员发言一次" :disabled="meetings.busy('call', id)" @click="meetings.act({ kind: 'call', instanceId: id })">点名一次</button>
    </div>
    <div class="controls">
      <button class="meeting-action quiet" :aria-expanded="expanded" @click="expanded = !expanded">{{ expanded ? '收起' : '查看动态' }}<ChevronDown :size="14" :class="{ up: expanded }" /></button>
      <span v-if="seat.verdict" class="meeting-tag" :class="seat.verdict">{{ verdictLabels[seat.verdict] }}</span>
    </div>
    <template v-if="expanded">
      <p v-if="work" class="meeting-note">{{ work.displayName }} · {{ actions.workMachineTag(work) }} {{ work.cwd }}</p>
      <p v-else class="meeting-note">工作列表里找不到这个 Work。可刷新内阁重试。</p>
      <div class="controls">
        <button v-if="work" class="meeting-action" @click="visit">进入当前 Work<ExternalLink :size="14" /></button>
        <button v-if="!meetings.closed" class="meeting-action danger" :disabled="meetings.busy('remove', id)" @click="remove">移出会议</button>
      </div>
      <p v-if="!seat.sessionId" class="meeting-note">找不到入会时的会话。可进入当前 Work 查看。</p>
      <p v-else-if="work && work.executor.piSessionId !== seat.sessionId" class="meeting-note">Work 已切换会话。这里不显示新会话的动态，可进入当前 Work 查看。</p>
      <MeetingActivity v-else :key="seat.sessionId" :seat="seat" :session-id="seat.sessionId" />
    </template>
  </article>
</template>

<style scoped>
article { padding: 15px 16px 8px; border-bottom: 1px solid var(--alu-border); }
header, .controls { display: flex; align-items: center; gap: 5px; justify-content: space-between; }
strong { font-size: 15px; }
.status { display: flex; align-items: center; gap: 6px; color: var(--alu-text-muted); font-size: 12px; flex: none; }
.status i { width: 6px; height: 6px; background: currentColor; border-radius: 50%; animation: aluInstancePulse 1.6s ease-in-out infinite; }
.thinking, .queued { color: var(--alu-running); }
.failed, .unavailable { color: var(--alu-warning); }
.submitted { color: var(--alu-success); }
.role { font-size: 13px; white-space: pre-wrap; color: var(--alu-text-dim); }
article p { margin-top: 5px; }
.model { margin-bottom: 6px; }
.automatic { display: flex; align-items: center; gap: 7px; min-height: 38px; font-size: 13px; }
.controls .meeting-action { padding-inline: 2px; }
.up { transform: rotate(180deg); }
</style>

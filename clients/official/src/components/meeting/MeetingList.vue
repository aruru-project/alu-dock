<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { ChevronRight, MessagesSquare, Plus, Users } from '@lucide/vue'
import { useMeetingsStore } from '../../stores/meetings'
import { meetingStatus, meetingTime, modeLabels, modeHelp } from '../../lib/meetingPresentation'

const meetings = useMeetingsStore()
const { list, creating, creation, reading, readError, unavailable } = storeToRefs(meetings)
function create() {
  if (creation.value.title.trim()) void meetings.act({ kind: 'create', title: creation.value.title.trim(), mode: creation.value.mode })
}
</script>

<template>
  <div class="meeting-scroll">
    <form v-if="creating" class="setup" @submit.prevent="create">
      <label for="topic">会议名称</label>
      <input id="topic" v-model="creation.title" type="text" placeholder="例如：夏季展览的场地选择" />
      <div>讨论方式 <span class="meeting-hint">开会后可以更改</span></div>
      <button v-for="(label, mode) in modeLabels" :key="mode" type="button" class="choice" :aria-pressed="creation.mode === mode" @click="creation.mode = mode">
        <strong>{{ label }}</strong><span class="meeting-note">{{ modeHelp[mode] }}</span>
      </button>
      <p class="meeting-note">先建会议，再邀请成员。仅创建和入会不会唤醒 Work。</p>
      <div class="meeting-row">
        <button type="button" class="meeting-action quiet" @click="creating = false">取消</button>
        <button type="submit" class="button primary" :disabled="!creation.title.trim() || meetings.busy('create')">创建并邀请</button>
      </div>
    </form>
    <div v-else class="lobby">
      <header>
        <div><h2>我的会议</h2><p class="meeting-note">让不同 Work 独立思考、互相讨论，最后由你选定方案。</p></div>
        <button v-if="!unavailable" class="button primary" @click="creating = true"><Plus :size="17" />新建会议</button>
      </header>
      <div v-if="!list.length && !readError" class="meeting-empty">
        <MessagesSquare :size="32" />
        <strong>{{ reading ? '正在读取会议…' : '还没有会议' }}</strong>
        <p v-if="!reading" class="meeting-note">可以邀请已有 Work 或新建成员。方案可以复制、导出，不会自动执行。</p>
      </div>
      <button v-for="item in list" :key="item.id" class="meeting-card" @click="meetings.openRoom(item.id)">
        <span class="details">
          <strong>{{ item.title }}</strong>
          <span class="meeting-row meeting-hint">
            <Users :size="14" />{{ item.memberCount }} 人 · {{ modeLabels[item.mode] }} · {{ meetingTime(item.updatedAt, true) }}
          </span>
        </span>
        <span class="meeting-tag" :class="{ live: item.state === 'active' }">{{ meetingStatus(item) }}</span>
        <ChevronRight :size="17" />
      </button>
      <button v-if="meetings.before" :disabled="reading" class="meeting-action" @click="meetings.reload(true)">{{ reading ? '正在读取…' : '更多会议' }}</button>
    </div>
  </div>
</template>

<style scoped>
.lobby, .setup { margin: clamp(18px, 7vh, 70px) auto; width: min(calc(100% - 30px), 820px); }
header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 18px; margin-bottom: 24px; }
h2 { font-size: 24px; letter-spacing: .03em; }
.meeting-card { display: flex; align-items: center; gap: 14px; padding: 20px; width: 100%; background: var(--alu-window-bg); border: 1px solid var(--alu-border); border-radius: 14px; margin-bottom: 12px; }
.meeting-card:hover, .choice:hover { background: var(--alu-hover); }
.meeting-card > svg { color: var(--alu-text-muted); }
.details { display: grid; gap: 7px; text-align: left; flex: 1; min-width: 0; }
.details strong { font-size: 16px; }
.live { color: var(--alu-running); }
.setup { display: grid; gap: 14px; max-width: 520px; }
.setup input { margin-bottom: 10px; }
.choice { display: grid; gap: 6px; padding: 16px; text-align: left; background: var(--alu-window-bg); border: 1px solid var(--alu-border-light); border-radius: 12px; }
.choice[aria-pressed=true] { color: var(--alu-highlight); background: var(--alu-highlight-bg); border-color: var(--alu-highlight); }
.setup .meeting-row { justify-content: flex-end; gap: 18px; }
@media (max-width: 520px) {
  .meeting-card { display: grid; grid-template-columns: minmax(0, 1fr) auto; padding: 14px; gap: 10px; justify-items: start; }
  .meeting-card > svg { grid-area: 1 / 2 / 3; }
}
</style>

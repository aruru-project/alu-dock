<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { ArrowLeft, Plus, UserPlus, Users } from '@lucide/vue'
import type { MeetingRoom } from '../../../../../src/core/meeting'
import { useMeetingsStore } from '../../stores/meetings'
import MeetingSeatCard from './MeetingSeatCard.vue'
import MeetingInvitation from './MeetingInvitation.vue'

defineProps<{ room: MeetingRoom }>()
const meetings = useMeetingsStore()
const { inviting, closed } = storeToRefs(meetings)
</script>

<template>
  <section class="meeting-panel" aria-label="会议成员">
    <header class="meeting-panel-head">
      <h2 v-if="inviting && !closed"><UserPlus :size="17" />邀请成员</h2>
      <h2 v-else><Users :size="17" />成员 {{ room.memberCount }}</h2>
      <button v-if="inviting && !closed" class="meeting-action quiet" @click="inviting = false"><ArrowLeft :size="15" />返回</button>
      <button v-else-if="!closed" class="meeting-action" @click="inviting = true"><Plus :size="15" />邀请</button>
    </header>
    <MeetingInvitation v-if="inviting && !closed" />
    <div v-else class="meeting-scroll">
      <div v-if="!room.memberCount" class="meeting-empty">
        <Users :size="28" />
        <strong>暂无成员</strong>
        <p v-if="!closed" class="meeting-note">可以为同一模型新建多个 Work，分别指定不同角色。</p>
      </div>
      <MeetingSeatCard v-for="seat in room.seats" :key="seat.instanceId" :seat="seat" />
      <p v-if="!closed && room.memberCount" class="meeting-hint tip">关闭自动回应后，当前发言可以完成。之后只在你点名时回应，不影响其他人。重新开启时一起看新内容。</p>
    </div>
  </section>
</template>

<style scoped>
.tip { padding: 10px 17px 16px; }
</style>

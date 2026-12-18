<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { Paperclip, Send, X } from '@lucide/vue'
import { useMeetingsStore } from '../../stores/meetings'

const meetings = useMeetingsStore()
const { draft, seats, closed } = storeToRefs(meetings)
const quoted = computed(() => meetings.entries.find(entry => entry.sequence === draft.value.replyTo))
const missing = computed(() => draft.value.targetId && !seats.value.some(seat => seat.instanceId === draft.value.targetId))
const canPost = computed(() => !closed.value && !missing.value && !meetings.busy('post') && !draft.value.picking && (draft.value.text.trim() || draft.value.files.length))
function keydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && canPost.value) {
    event.preventDefault()
    void meetings.post()
  }
}
</script>

<template>
  <form class="composer" @submit.prevent="meetings.post">
    <div v-if="quoted" class="meeting-row">
      <span class="meeting-subtle meeting-note">引用 {{ meetings.memberName(quoted.author) }}：{{ quoted.text || '无补充' }}</span>
      <button type="button" class="meeting-action quiet" aria-label="取消引用" @click="draft.replyTo = undefined"><X :size="15" /></button>
    </div>
    <p v-if="draft.picking || draft.files.length" class="meeting-hint">{{ draft.picking ? '正在选择或上传附件…' : '附件保存在 Main，随发言分享。' }}</p>
    <div v-if="draft.files.length" class="meeting-row">
      <button v-for="(file, index) in draft.files" :key="file.fileId" type="button" class="meeting-action" :aria-label="`移除附件 ${file.name}`" @click="draft.files.splice(index, 1)">{{ file.name }}<X :size="14" /></button>
    </div>
    <textarea v-model="draft.text" aria-label="会议发言" :readonly="closed" :placeholder="draft.targetId ? `点名 ${meetings.targetName(draft.targetId)} 回应一次，所有人可见` : '发给所有成员 · 选择 @ 可点名回应'" rows="2" @keydown="keydown" />
    <div v-if="!closed" class="toolbar">
      <button type="button" class="meeting-action quiet" aria-label="添加会议附件" title="上传附件到 Main" :disabled="draft.picking" @click="meetings.attach"><Paperclip :size="18" /></button>
      <select v-model="draft.targetId" aria-label="点名回应">
        <option value="">@ 点名</option>
        <option v-if="missing" :value="draft.targetId">已离席，请改选</option>
        <option v-for="seat in seats" :key="seat.instanceId" :value="seat.instanceId">@ {{ meetings.memberName(seat) }}</option>
      </select>
      <button type="button" class="meeting-action" :disabled="meetings.busy('next') || !meetings.automaticNames.length" :title="meetings.automaticNames.join('、')" @click="meetings.act({ kind: 'next' })">全体发言</button>
      <button type="submit" class="button primary" :disabled="!canPost" title="Ctrl / ⌘ + Enter"><Send :size="14" />{{ meetings.busy('post') ? '发送中' : '发送' }}</button>
    </div>
    <p v-else class="meeting-note">这段草稿还没有发送，可以手动复制。</p>
  </form>
</template>

<style scoped>
.composer { width: min(820px, calc(100% - 24px)); margin: 0 auto 14px; padding: 6px; max-height: 55%; overflow: auto; border: 1px solid var(--alu-border-light); border-radius: 14px; background: var(--alu-surface); }
.composer:focus-within { border-color: var(--alu-highlight); }
.composer textarea { display: block; width: 100%; padding: 6px; min-height: 42px; border: none; max-height: 35vh; }
.composer textarea:focus { outline: none; box-shadow: none; }
.meeting-subtle { flex: 1; }
.toolbar { display: flex; align-items: center; justify-content: flex-end; gap: 4px; margin-top: 4px; }
.toolbar select { max-width: 40%; padding: 5px; height: 36px; font-size: 13px; margin-right: auto; }
.toolbar button { flex: none; }
@media (max-width: 460px) {
  .composer { margin-bottom: 6px; width: calc(100% - 12px); }
  .toolbar .button { padding-inline: 9px; }
}
@media (max-height: 440px) {
  .composer { margin-bottom: 3px; max-height: 72%; }
  .composer textarea { height: 42px; }
}
</style>

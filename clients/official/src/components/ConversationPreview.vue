<script setup lang="ts">
defineProps<{
  entryId?: string
  state?: { loading: boolean; error?: string }
}>()
defineEmits<{ read: [entryId: string] }>()
</script>

<template>
  <div class="msg-notice" role="status">
    <template v-if="!entryId">这条消息只显示预览。转入历史后会在这里补全。</template>
    <template v-else-if="state?.loading">当前是预览，正在读取全文…</template>
    <template v-else>
      {{ state?.error ? '全文未能载入，当前是预览。' : '当前是预览。' }}
      <button type="button" class="alu-link-button read-message" @click="$emit('read', entryId)">{{ state?.error ? '重试读取全文' : '读取全文' }}</button>
    </template>
  </div>
</template>

<style scoped>
.read-message { min-height: 28px; min-width: 44px; }
@media (max-width: 640px) {
  .read-message { min-height: 36px; }
}
</style>

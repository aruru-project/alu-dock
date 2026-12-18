<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { RefreshCw } from '@lucide/vue'
import type { MeetingSeat } from '../../../../../src/core/meeting'
import { meetingActivity, type MeetingActivityItem } from '../../lib/bridge'
import { userErrorMessage } from '../../lib/userError'
import { useAppStore } from '../../stores/app'
import { useMeetingsStore } from '../../stores/meetings'

const props = defineProps<{ seat: MeetingSeat; sessionId: string }>()
const app = useAppStore()
const meetings = useMeetingsStore()
const labels = { user: '你', assistant: '回答', agent: 'Agent', tool: '工具' }
const container = ref<HTMLElement>()
const inView = ref(false)
const foreground = ref(document.visibilityState !== 'hidden')
const visible = computed(() => inView.value && foreground.value)
const sessionChanged = ref(false)
const items = shallowRef<MeetingActivityItem[]>([])
const error = ref('')
const loading = ref(false)
const latest = computed(() => meetings.entries.filter(entry => entry.author?.instanceId === props.seat.instanceId).at(-1)?.sequence)
let observer: IntersectionObserver | undefined
let timer: number | undefined
let again = false
let disposed = false
function visibility() { foreground.value = document.visibilityState !== 'hidden' }
onMounted(() => {
  document.addEventListener('visibilitychange', visibility)
  observer = new IntersectionObserver(([entry]) => { inView.value = entry.isIntersecting })
  observer.observe(container.value!)
})
onUnmounted(() => {
  disposed = true
  window.clearTimeout(timer)
  observer?.disconnect()
  document.removeEventListener('visibilitychange', visibility)
})

// A long turn may have many private steps but no new public speech. Only
// expanded, on-screen seats refresh; coalesce activity during a slow request.
async function read() {
  window.clearTimeout(timer)
  const context = app.connectionContext
  if (disposed || !context || !visible.value) return
  if (loading.value) { again = true; return }
  loading.value = true
  try {
    const response = await meetingActivity(context, props.seat.instanceId, props.sessionId)
    if (disposed || !app.contextMatches(context)) return
    sessionChanged.value = !!response.sessionChanged
    items.value = sessionChanged.value ? [] : response.items
    error.value = ''
  } catch (cause) {
    if (!disposed && app.contextMatches(context)) error.value = userErrorMessage(cause, '动态没有更新，可以重试或进入 Work 查看。')
  } finally {
    loading.value = false
    if (!disposed && visible.value) {
      if (again) { again = false; void read() }
      else if (!sessionChanged.value) timer = window.setTimeout(read, 5000)
    }
  }
}
watch([visible, latest, () => props.seat.status, () => app.connectionContext?.selectionGeneration], read)
</script>

<template>
  <section ref="container" class="activity">
    <header>最近动态 · 不进入讨论<button class="meeting-action" aria-label="刷新动态" :disabled="loading" @click="read"><RefreshCw :size="14" :class="{ spinning: loading }" /></button></header>
    <p v-if="error" class="meeting-error">{{ error }}</p>
    <p v-else-if="sessionChanged">Work 已切换会话。这里不显示新会话的动态，可进入当前 Work 查看。</p>
    <p v-else-if="!items.length">{{ loading ? '正在读取…' : '暂无动态' }}</p>
    <div v-if="items.length" class="items">
      <p v-for="(item, index) in items" :key="index"><strong>{{ labels[item.kind] }}</strong> {{ item.text }}</p>
    </div>
  </section>
</template>

<style scoped>
.activity { margin: 5px 0; padding: 4px 10px 10px; background: var(--alu-bg); border-radius: 9px; color: var(--alu-text-dim); font-size: 12px; }
header { display: flex; align-items: center; justify-content: space-between; }
.items { max-height: 240px; overflow: auto; }
p { white-space: pre-wrap; }
.items p + p { margin-top: 10px; }
strong { color: var(--alu-accent); }
</style>

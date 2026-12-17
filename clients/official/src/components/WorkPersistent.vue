<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { setPersistent } from '../lib/bridge'
import { currentConnectionCall } from '../lib/hostResult'
import type { Work } from '../lib/types'
import { isResidentAssistant, persistentTime } from '../lib/uiBoundaries'
import { userErrorMessage } from '../lib/userError'
import { useAppStore } from '../stores/app'
import { useObservationStore } from '../stores/observation'

// Keyed to one Work on one connection; never part of the speed draft or its scope.
const props = defineProps<{ work: Work }>()
const app = useAppStore()
const observation = useObservationStore()
const mode = computed(() => props.work.executor.persistent)
const sending = ref(false)
const pending = computed(() => sending.value || [...app.nativeOperations.values()].some(operation =>
  operation.kind === 'set_persistent' && operation.state === 'pending' && operation.connectionId === app.activeConnectionId
  && operation.instanceId === props.work.id && operation.hostEpoch === props.work.ownerHostEpoch
  && operation.runtimeGeneration === props.work.runtimeGeneration))
const error = ref('')
const confirmedThrough = ref(0)
let mounted = true
onUnmounted(() => { mounted = false })

async function toggle() {
  if (!mode.value || pending.value) return
  const enabled = !mode.value.enabled
  const id = props.work.id
  sending.value = true
  error.value = ''
  try {
    const result = await currentConnectionCall(app, context => setPersistent(enabled, app.captureOperationTarget(context, id)))
    // Only reads and Follow set the switch, even if a reply outruns its event.
    confirmedThrough.value = result.eventCursor.sequence
  } catch (cause) {
    if (!mounted) return
    error.value = userErrorMessage(cause)
    app.failureShown(cause)
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <div v-if="work.lifecycle === 'active' && (mode || app.payload?.host.supportsPersistent)" class="persistent">
    <template v-if="mode">
      <button type="button" role="switch" aria-label="持续模式" :aria-checked="mode.enabled" :disabled="pending" @click="toggle" @keydown.enter.stop>
        <strong>持续模式 <small>仅当前 Work</small></strong>
        <span role="status">{{ pending ? '正在切换…' : confirmedThrough > work.eventCursor.sequence ? '正在同步…' : mode.enabled ? '已开启' : '已关闭' }}</span>
        <span class="alu-toggle-track" :class="{ 'is-on': mode.enabled }" aria-hidden="true"><i /></span>
      </button>
      <div v-if="!observation.connected">尚未同步，显示上次的设置。</div>
      <div v-else-if="!mode.enabled">适合长任务。模型可以等结果、收到消息后继续，完成后结束。</div>
      <template v-else>
        <div v-if="mode.waitingUntil" class="timing">等待至 {{ persistentTime(mode.waitingUntil) }} · 有消息可提前唤醒</div>
        <div v-if="mode.deadline" class="timing">本轮预算至 {{ persistentTime(mode.deadline) }}</div>
      </template>
      <span v-if="mode.overridesThinking">{{ mode.enabled ? '主对话使用持续模式。' : '开启后只接管主对话的思考强度。' }}{{ isResidentAssistant(work) ? '普通对话' : '内置压缩和普通对话' }}用 {{ work.executor.thinkingLevel || '—' }}。</span>
      <span v-else>持续模式不改变思考档位。</span>
    </template>
    <span v-else>当前工作不支持持续模式。请换一个模型，或更新这台机器上的 Dock。</span>
    <div v-if="error" class="alu-dialog-error" role="alert">{{ error }}</div>
  </div>
</template>

<style scoped>
.persistent { padding: 6px 10px 10px; font-size: var(--alu-meta-size); color: var(--alu-text-muted); line-height: 1.6; }
.persistent button { width: 100%; display: flex; align-items: center; gap: 10px; min-height: 42px; text-align: left; border-radius: 8px; }
.persistent button:hover, .persistent button:focus-visible { background: var(--alu-hover); }
.persistent strong { flex: 1; color: var(--alu-text); font-size: var(--alu-ui-size); }
.persistent small { margin-left: 4px; font-weight: 400; color: var(--alu-text-muted); font-size: var(--alu-micro-size); }
.timing { color: var(--alu-text); font-variant-numeric: tabular-nums; }
</style>

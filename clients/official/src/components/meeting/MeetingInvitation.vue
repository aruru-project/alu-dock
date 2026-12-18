<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RefreshCw, Sparkles, Plus } from '@lucide/vue'
import { useMeetingsStore } from '../../stores/meetings'
import { useWorkActionsStore } from '../../stores/work-actions'
import { useAppStore } from '../../stores/app'
import { isResidentAssistant, workPresence } from '../../lib/uiBoundaries'

const app = useAppStore()
const meetings = useMeetingsStore()
const actions = useWorkActionsStore()
const choice = computed(() => meetings.draft.invitation)
const candidates = computed(() => meetings.works.filter(work => work.lifecycle === 'active' && !meetings.seats.some(seat => seat.instanceId === work.id)))
const selected = computed(() => candidates.value.find(work => work.id === choice.value.instanceId))
const loading = ref(false)
const failed = ref(false)
async function refresh() {
  loading.value = true
  failed.value = !await app.refreshWorksQuietly()
  loading.value = false
}
onMounted(refresh)
</script>

<template>
  <div class="meeting-scroll invite">
    <template v-if="!selected">
      <button class="button secondary" @click="actions.openDirectory"><Plus :size="16" />新建 Work</button>
      <div class="options">
        <strong>已有工作</strong>
        <button class="meeting-action quiet" aria-label="刷新候选成员" :disabled="loading" @click="refresh"><RefreshCw :size="15" :class="{ spinning: loading }" /></button>
      </div>
      <p v-if="failed" class="meeting-note">工作列表没有更新，请重试。</p>
      <p v-else-if="!loading && !candidates.length" class="meeting-note">没有其他可邀请的工作。可以新建，或先从工作列表继续已有 Work。</p>
      <button v-for="work in candidates" :key="work.id" class="candidate" @click="meetings.selectInvitee(work)">
        <span class="meeting-row">
          <span v-if="isResidentAssistant(work)" class="meeting-tag"><Sparkles :size="13" />常驻助手</span>
          <strong>{{ work.displayName }}</strong>
        </span>
        <span class="meeting-note"><template v-if="work.executor.model">{{ work.executor.model.provider }}/<wbr>{{ work.executor.model.id }}</template><template v-else>未选择模型</template> · {{ workPresence(work).label }}</span>
        <span class="meeting-hint">{{ actions.workMachineTag(work) }} {{ work.cwd }}</span>
      </button>
    </template>
    <form v-else id="meeting-seat" @submit.prevent="meetings.invite">
      <div>
        <strong>{{ selected.displayName }}</strong>
        <button type="button" class="meeting-action" @click="choice.instanceId = ''">换一个</button>
        <p class="meeting-note">{{ selected.executor.model?.id }} {{ selected.executor.thinkingLevel }}</p>
      </div>
      <label>席位名<input v-model="choice.name" type="text" placeholder="讨论中显示的名字" /></label>
      <label>角色（选填）<textarea v-model="choice.role" rows="3" placeholder="例如：从成本和工期角度提问" /></label>
      <label class="check"><input v-model="choice.automatic" type="checkbox" />自动回应</label>
      <p class="meeting-note">{{ choice.automatic ? '参加全体讨论和审议，也会回应提问。' : '只在你点名时发言。' }}入会本身不唤醒成员。</p>
      <p class="meeting-hint">成员保留原有工具和权限。只有主动提交的发言进入讨论，原对话和工具过程不会自动公开。</p>
    </form>
  </div>
  <footer v-if="selected">
    <button form="meeting-seat" type="submit" class="button primary" :disabled="!choice.name.trim() || meetings.busy('invite')">{{ isResidentAssistant(selected) ? '邀请常驻助手' : '加入会议' }}</button>
  </footer>
</template>

<style scoped>
.invite { padding: 16px; }
.invite > .button, footer button { width: 100%; }
.options { display: flex; align-items: center; justify-content: space-between; margin: 12px 0 6px; }
.candidate { display: grid; gap: 5px; width: 100%; border-top: 1px solid var(--alu-border); padding: 14px 6px; text-align: left; }
.candidate:hover { background: var(--alu-hover); }
form { display: grid; gap: 11px; }
footer { padding: 10px 16px; border-top: 1px solid var(--alu-border); }
label { display: grid; gap: 6px; }
.check { display: flex; align-items: center; }
.check input { width: 18px; height: 18px; accent-color: var(--alu-highlight); }
</style>

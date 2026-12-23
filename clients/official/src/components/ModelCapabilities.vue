<script setup lang="ts">
import { computed, ref } from 'vue'
import { applyCapabilityChanges, modelKey } from '../lib/modelLists'
import type { ModelCapabilityChange } from '../lib/types'

type Row = ModelCapabilityChange & { name?: string }
const props = defineProps<{ models: Row[]; saving: boolean }>()
const emit = defineEmits<{ edit: [models: ModelCapabilityChange[]] }>()
const query = ref('')
const manual = ref(false)
const provider = ref('')
const id = ref('')
const switches = [
  { key: 'persistent', label: '持续模式' },
  { key: 'agentMessage', label: '原生 Agent 消息' },
] as const
const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return props.models.filter(row => !needle || `${row.provider}/${row.id} ${row.name ?? ''}`.toLowerCase().includes(needle))
})
const target = computed<Row>(() => ({ provider: provider.value.trim(), id: id.value.trim() }))
const visible = computed(() => {
  if (!manual.value) return filtered.value
  if (!target.value.provider || !target.value.id) return []
  const key = modelKey(target.value)
  return [props.models.find(row => modelKey(row) === key) ?? target.value]
})
function toggle(row: Row, key: typeof switches[number]['key']) {
  emit('edit', applyCapabilityChanges(props.models, [{ provider: row.provider, id: row.id, [key]: !row[key] }]))
}
</script>

<template>
  <div class="capabilities" :class="{ manual }">
    <div class="search">
      <input v-if="!manual" v-model="query" class="ui-dialog-input ui-dialog-search" placeholder="筛选渠道、型号或名称…" aria-label="筛选模型能力" spellcheck="false" />
      <button class="button secondary" type="button" :aria-expanded="manual" @click="manual = !manual">{{ manual ? '返回列表' : '手动填写' }}</button>
    </div>
    <template v-if="manual">
      <p>填写模型选择器里的准确渠道和型号，例如只在某个项目中可用的模型。这里不添加账号或模型。</p>
      <label>渠道<input v-model="provider" class="ui-dialog-input" spellcheck="false" autocapitalize="none" :disabled="saving" /></label>
      <label>型号<input v-model="id" class="ui-dialog-input" spellcheck="false" autocapitalize="none" :disabled="saving" /></label>
    </template>
    <div class="capability-list">
      <div v-for="row in visible" :key="modelKey(row)" class="capability-row">
        <div class="model-name">
          <strong>{{ row.name || row.id }}</strong>
          <span>{{ row.provider }}/{{ row.id }}</span>
          <span v-if="!row.name && !manual" class="unlisted">不在 Main 当前列表里</span>
        </div>
        <label v-for="item in switches" :key="item.key" class="capability-switch">
          <input type="checkbox" :aria-label="`${row.provider}/${row.id} · ${item.label}`" :checked="row[item.key] === true" :disabled="saving" @change="toggle(row, item.key)" />
          {{ item.label }}
        </label>
      </div>
      <p v-if="!manual && !filtered.length">{{ query ? '没有匹配的模型。' : '当前没有可设置的模型。' }}</p>
    </div>
  </div>
</template>

<style scoped>
.capabilities { display: flex; min-height: 155px; flex: 1; flex-direction: column; gap: 10px; color: var(--alu-text); font-size: var(--alu-meta-size); }
.search { display: flex; align-items: center; gap: 8px; }
.search input { min-width: 0; flex: 1; }
.manual { flex: none; }
.manual p { margin: 0; }
.manual > label { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 12px; }
.manual input { min-width: 0; }
.capability-list { min-height: 0; overflow-y: auto; }
.manual .capability-list { overflow: visible; }
.capability-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 4px 16px; padding: 9px 4px; border-bottom: 1px solid var(--alu-border); }
.model-name { display: grid; gap: 3px; overflow-wrap: anywhere; }
.model-name span, .capabilities p { color: var(--alu-text-muted); font-size: var(--alu-micro-size); line-height: 1.5; }
.model-name .unlisted { color: var(--alu-model-unavailable); }
.capability-switch { display: inline-flex; align-items: center; gap: 5px; min-height: 36px; cursor: pointer; }
.capability-switch input { width: 16px; height: 16px; accent-color: var(--alu-accent); }
@media (max-width: 760px) {
  .capability-row { grid-template-columns: max-content minmax(0, 1fr); }
  .model-name { grid-column: 1 / -1; min-width: 0; }
  .capabilities { min-height: 195px; }
  .capability-switch { min-height: 42px; }
}
</style>

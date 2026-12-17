<script setup lang="ts">
import { computed } from 'vue'
import { ArrowUpRight } from '@lucide/vue'
import { useAppStore } from '../stores/app'

const props = defineProps<{ senderId: string; title: string }>()
const app = useAppStore()
const source = computed(() => app.works.find(work => work.id === props.senderId))
</script>

<template>
  <button v-if="source" type="button" :aria-label="`${title}，打开来源 Work`" :title="`打开 ${source.displayName}`" @click="app.selectWork(source.id)">
    {{ title }} <ArrowUpRight :size="14" aria-hidden="true" />
  </button>
  <template v-else>{{ title }}</template>
</template>

<style scoped>
button { min-height: 36px; color: inherit; font: inherit; text-align: left; overflow-wrap: anywhere; padding: 6px 0; }
button:hover, button:focus-visible { text-decoration: underline; }
svg { vertical-align: middle; }
</style>

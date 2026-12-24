<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { previewDeliverable } from '../lib/bridge'
import { formatFileSize } from '../lib/fileSize'
import { rasterImageUrl } from '../lib/rasterImage'
import type { DeliverableDto } from '../lib/types'
import { errorCode, userErrorMessage } from '../lib/userError'
import { classifyWorkspacePreview, workspaceEntryIsMarkdown } from '../lib/workspaceBrowser'
import { useAppStore } from '../stores/app'
import { useSurfacesStore } from '../stores/surfaces'
import ImageZoomSurface from './ImageZoomSurface.vue'
import MarkdownDocumentSurface from './MarkdownDocumentSurface.vue'

const props = defineProps<{ file: DeliverableDto }>()
const app = useAppStore()
const { bindSurface, closeModal, handleModalKeydown, handleModalWheel } = useSurfacesStore()
const closeButton = ref<HTMLButtonElement | null>(null)
const text = ref('')
const imageUrl = ref('')
const error = ref('')
const phase = ref<'loading' | 'confirm' | 'ready' | 'error'>('loading')
let closed = false

function failed(message: string) {
  error.value = message
  phase.value = 'error'
}

async function read(confirmed = false) {
  const context = app.connectionContext
  const instanceId = app.selectedWork?.id
  if (!context || !instanceId) return closeModal()
  phase.value = 'loading'
  try {
    const bytes = await previewDeliverable(instanceId, props.file, context, confirmed)
    if (closed || !app.contextMatches(context) || app.selectedWork?.id !== instanceId) return
    if (classifyWorkspacePreview(props.file) === 'image') {
      imageUrl.value = rasterImageUrl(bytes)
    } else {
      const invalid = '这个文件不是可显示的 UTF-8 文本。请下载后打开。'
      if (bytes.includes(0)) return failed(invalid)
      try { text.value = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { return failed(invalid) }
    }
    phase.value = 'ready'
  } catch (cause) {
    if (closed) return
    const code = errorCode(cause)
    if (code === 'large_file_confirmation_required') phase.value = 'confirm'
    else if (code === 'file_unavailable') failed('这个文件已失效。请让 Agent 重新发送。')
    else failed(userErrorMessage(cause, '暂时无法预览。请返回文件列表重试或下载原文件。'))
  }
}

onMounted(() => { closeButton.value?.focus(); void read() })
onBeforeUnmount(() => {
  closed = true
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
})
</script>

<template>
  <div class="ui-dialog-overlay" role="presentation" @click.self="closeModal" @keydown="handleModalKeydown" @wheel.prevent.stop>
    <section :ref="element => bindSurface('delivery-preview', element)" class="ui-dialog-box ui-dialog-size-wide delivery-preview" role="dialog" aria-modal="true" aria-labelledby="delivery-preview-title" tabindex="-1" @wheel="handleModalWheel">
      <header class="ui-dialog-header">
        <div id="delivery-preview-title" class="ui-dialog-title" :title="file.name">{{ file.name }}</div>
      </header>
      <button ref="closeButton" type="button" class="ui-dialog-close" aria-label="关闭文件预览" @click="closeModal">×</button>
      <div v-if="phase === 'loading'" class="preview-state" role="status">正在读取文件…</div>
      <div v-else-if="phase === 'confirm'" class="preview-state">
        <p>文件大小为 {{ formatFileSize(file.sizeBytes) }}，预览可能占用较多流量和设备内存。</p>
        <button type="button" class="button primary" @click="read(true)">继续读取</button>
      </div>
      <div v-else-if="phase === 'error'" class="preview-state" role="alert">{{ error }}</div>
      <ImageZoomSurface v-else-if="imageUrl" :url="imageUrl" :name="file.name" @failed="failed('无法显示这张图片。请下载后打开。')" />
      <div v-else-if="!text" class="preview-state">文件为空。</div>
      <MarkdownDocumentSurface v-else-if="workspaceEntryIsMarkdown(file)" :source="text" :document-key="file.deliveryRef" :aria-label="`${file.name} Markdown 预览`" />
      <pre v-else tabindex="0"><code>{{ text }}</code></pre>
    </section>
  </div>
</template>

<style scoped>
.delivery-preview .ui-dialog-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.delivery-preview > :last-child { flex: 1; min-height: 0; }
.preview-state { display: grid; align-content: center; justify-items: center; gap: 12px; padding: 20px; color: var(--alu-text-muted); text-align: center; }
.preview-state[role=alert] { color: var(--alu-danger); }
.delivery-preview pre { margin: 0; padding: 18px; overflow: auto; color: var(--alu-mono-text); background: var(--alu-bg); font: var(--alu-ui-size)/1.65 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 2; user-select: text; }
</style>

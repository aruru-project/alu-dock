<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { isTauri } from '../lib/bridge'
import ConversationView from './ConversationView.vue'
import dockIconUrl from '../../../../assets/icon.svg'
import { useAppStore } from '../stores/app'
import { useAttachmentsStore } from '../stores/attachments'
import { useConversationStore } from '../stores/conversation'
import { useInputStore } from '../stores/input'
import { useObservationStore } from '../stores/observation'
import { useSurfacesStore } from '../stores/surfaces'

const app = useAppStore()
const selected = computed(() => app.selectedWork)
const conversationStore = useConversationStore()
const { readingError, output, outputAwayFromBottom, conversationState, conversation, conversationSwitching, streamingPartIds, historyTruncated, contentSeeding, historyLoading, historyHydrating, historyHydrationActiveEntries, historyHydrationErrors, historyError } = storeToRefs(conversationStore)
const recordState = (entryId: string) => ({ loading: historyHydrationActiveEntries.value.has(entryId), error: historyHydrationErrors.value[entryId] })
const { setReadInterest, holdReadingPosition, restoringAnchorId, handleOutputScroll, handleOutputMediaLoad, imageResource, requestConversationImage, markConversationImageFailed, openImagePreview, toolDetailOpen, rememberToolDetail, loadEarlierHistory, retryConversationHydration } = conversationStore
const observation = useObservationStore()
const { loading: conversationLoading, error: conversationError, status: observationStatus } = storeToRefs(observation)
const { load: loadSelectedConversation } = observation
const attachments = useAttachmentsStore()
const { attachmentPreviews } = storeToRefs(attachments)
const { openAttachmentPreview } = attachments
const { openMessageText } = useSurfacesStore()
const { appendShellQuote } = useInputStore()
</script>

<template>
  <main ref="output" class="alu-output" aria-label="当前 Session 对话" @scroll.passive="handleOutputScroll" @load.capture="handleOutputMediaLoad">
    <div v-if="!isTauri" class="alu-preview-notice">
      浏览器预览 · 仅作演示
    </div>
    <div v-if="readingError" class="alu-preview-notice" role="status">{{ readingError }}</div>
    <div v-if="conversationSwitching && selected" class="alu-conversation-switching" role="status">正在打开 {{ selected.displayName }}…</div>
    <div v-if="observationStatus === 'follow_failed' && (conversation.length || historyTruncated) && selected?.lifecycle === 'active'" class="alu-follow-failed" role="alert">
      <span>没有收到这个 Work 的最新更新，下面可能不是最新内容。{{ conversationError }}</span>
      <button type="button" @click="loadSelectedConversation(selected.id)">重新连接</button>
    </div>

    <slot v-if="!selected || selected.lifecycle !== 'active'" />

    <div v-else-if="(conversationLoading || contentSeeding) && !conversation.length" class="alu-welcome" aria-live="polite">
      <img :src="dockIconUrl" alt="Alu Dock" />
      <div class="alu-welcome-text">{{ conversationState ? '正在读取对话…' : `正在连接 ${selected.displayName}…` }}</div>
    </div>

    <!-- Offline, earlier records held on this device still open from here. -->
    <div v-else-if="conversationError && !conversation.length && !historyTruncated" class="alu-welcome alu-welcome-error">
      <img :src="dockIconUrl" alt="Alu Dock" />
      <div class="alu-welcome-text">对话暂时没有载入。当前 Work 继续运行。</div>
      <button v-if="selected" class="ui-dialog-btn" @click="loadSelectedConversation(selected.id)">重新载入</button>
    </div>

    <!-- Earlier records may exist even when none of the latest ones show a row. -->
    <ConversationView
      v-else-if="conversation.length || historyTruncated"
      :items="conversation"
      :switching="conversationSwitching"
      :streaming-parts="streamingPartIds"
      :history-loading="historyLoading"
      :history-hydrating="historyHydrating"
      :history-truncated="historyTruncated"
      :history-error="historyError"
      :away-from-bottom="outputAwayFromBottom"
      :attachment-previews="attachmentPreviews"
      :tool-open="toolDetailOpen"
      :image-resource="imageResource"
      :hold-reading-position="holdReadingPosition"
      :restoring-anchor-id="restoringAnchorId"
      :record-state="recordState"
      @read-interest="setReadInterest"
      @retry-record="retryConversationHydration"
      @load-earlier="loadEarlierHistory"
      @retry-history="retryConversationHydration()"
      @tool-toggle="rememberToolDetail"
      @image-request="requestConversationImage"
      @image-preview="openImagePreview"
      @image-failed="markConversationImageFailed"
      @attachment-preview="openAttachmentPreview"
      @open-text="openMessageText"
      @shell-quote="appendShellQuote"
    />

    <div v-else class="alu-welcome">
      <img :src="dockIconUrl" alt="Alu Dock" />
      <div v-if="selected.assistant" class="alu-welcome-text">{{ selected.displayName || '助手' }}在这里，想说什么都可以。也可以把文件或图片发给她。</div>
      <div v-else class="alu-welcome-text">「{{ selected.name || 'New session' }}」准备好了。</div>
    </div>
  </main>

</template>

<style scoped>
.alu-conversation-switching { color: var(--alu-accent); border-color: var(--alu-accent-border); }
.alu-follow-failed { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 8px auto; max-width: 760px; padding: 7px 10px; color: var(--alu-danger); border: 1px solid var(--alu-danger-border); border-radius: 8px; background: var(--alu-danger-bg); font-size: 11px; }
.alu-follow-failed button { flex: none; color: inherit; }
.alu-welcome-error { gap: 10px; }
.alu-welcome-error .ui-dialog-btn { margin-top: 4px; }
</style>

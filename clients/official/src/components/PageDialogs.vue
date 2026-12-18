<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import HostSettingsPanel from './HostSettingsPanel.vue'
import AppSettings from './AppSettings.vue'
import MachineSettings from './MachineSettings.vue'
import MeetingPage from './meeting/MeetingPage.vue'
import { useMeetingsStore } from '../stores/meetings'
import AssistantPage from './AssistantPage.vue'
import ControlCenter from './ControlCenter.vue'
import NewWorkDialog from './NewWorkDialog.vue'
import MessageTextDialog from './MessageTextDialog.vue'
import { useAppStore } from '../stores/app'
import { useInputStore } from '../stores/input'
import { useObservationStore } from '../stores/observation'
import { usePlatformStore } from '../stores/platform'
import { useSurfacesStore } from '../stores/surfaces'
import { useWorkActionsStore } from '../stores/work-actions'

const meetings = useMeetingsStore()
const app = useAppStore()
const selected = computed(() => app.selectedWork)
const surfaces = useSurfacesStore()
const { directoryOpen, commandOpen, controlSection, controlTitleOverride, controlBodyOverride, controlSizeOverride, confirmDialog, projectTrustDialog, appSettingsOpen, hostSettingsOpen, machineSettingsOpen, machineSettingsDirty, assistantOpen, messageTextView, dockToolsPopoverStyle, directoryBusy } = storeToRefs(surfaces)
const { settleConfirm, settleProjectTrust, closeModal, handleModalKeydown, handleModalWheel, controlDialogTitle, controlDialogBody, setControlDialogTitle, controlDialogClasses, pulseCommandPalette, bindSurface } = surfaces
const { restoreQueue, prefillSlashCommand } = useInputStore()
const { refreshCurrent } = useObservationStore()
const workActions = useWorkActionsStore()
const { selectedCompactionPending, hostMachines, machineListError, newWorkMachinesLoading, newWorkCompact } = storeToRefs(workActions)
const { stopSelectedWork, startCompaction, acceptCreatedWork } = workActions
const platform = usePlatformStore()
const { appSettings, appSettingsSaving, appSettingsError, theme, themeSaveError, themeSyncError } = storeToRefs(platform)
const { chooseWindowsAwayDelay, chooseTheme } = platform
const appBuildIdentity = import.meta.env.VITE_ALUDOCK_BUILD_IDENTITY
</script>

<template>
  <MeetingPage v-if="surfaces.meetingOpen" :key="app.activeConnectionId ?? undefined" />
  <Transition name="fade">
    <div v-if="messageTextView" class="ui-dialog-overlay message-text-overlay" role="presentation" @click.self="closeModal" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('text', element)" class="ui-dialog-box ui-dialog-size-wide message-text-dialog" role="dialog" aria-modal="true" aria-label="消息原文" tabindex="-1" @wheel="handleModalWheel">
        <MessageTextDialog :title="messageTextView.title" :text="messageTextView.text" :markdown="messageTextView.markdown" @close="closeModal" />
      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="commandOpen && selected" v-show="!surfaces.answeringOverCommands" :class="controlSection === 'commands' ? 'cmd-palette-overlay' : controlSection === 'dock-tools' ? 'dock-tools-popover-layer' : 'ui-dialog-overlay'" :style="controlSection === 'dock-tools' ? dockToolsPopoverStyle : undefined" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop @click.self="controlSection === 'dock-tools' ? closeModal() : pulseCommandPalette()">
      <section :ref="element => bindSurface('control', element)" :class="controlSection === 'commands' ? 'cmd-palette-box' : controlSection === 'dock-tools' ? 'dock-tools-popover-surface' : controlDialogClasses(controlSection)" role="dialog" aria-modal="true" tabindex="-1" :aria-label="controlDialogTitle(controlSection)" @wheel="handleModalWheel">
        <template v-if="controlSection !== 'commands' && controlSection !== 'dock-tools'"><header class="ui-dialog-header"><div class="ui-dialog-title">{{ controlTitleOverride || controlDialogTitle(controlSection) }}</div><div v-if="controlBodyOverride || (!controlTitleOverride && controlDialogBody(controlSection))" class="ui-dialog-body">{{ controlBodyOverride || controlDialogBody(controlSection) }}</div></header><button class="ui-dialog-close" aria-label="关闭" @click="closeModal">×</button></template>
        <ControlCenter
          :work="selected"
          :section="controlSection"
          :compaction-pending="selectedCompactionPending"
          @section="controlSection = $event"
          @prefill="prefillSlashCommand"
          @compact="startCompaction"
          @close="closeModal"
          @stop="closeModal(); stopSelectedWork()"
          @restore-queue="closeModal(); restoreQueue()"
          @refresh="closeModal(); refreshCurrent()"
          @title="setControlDialogTitle"
          @size="controlSizeOverride = $event"
        />
      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="appSettingsOpen" class="modal-layer" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('app-settings', element)" class="app-settings-surface" role="dialog" aria-modal="true" aria-labelledby="app-settings-title" tabindex="-1" @wheel="handleModalWheel">
        <AppSettings
          :preferences="appSettings"
          :theme="theme"
          :theme-error="themeSaveError"
          :theme-sync-error="themeSyncError"
          :build-identity="appBuildIdentity"
          :saving="appSettingsSaving"
          :error="appSettingsError"
          @close="closeModal"
          @update="chooseWindowsAwayDelay"
          @theme="chooseTheme"
        />
      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="machineSettingsOpen" class="modal-layer" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('machine-settings', element)" class="machine-settings-surface" role="dialog" aria-modal="true" aria-labelledby="machine-settings-title" tabindex="-1" @wheel="handleModalWheel">
        <MachineSettings
          @close="closeModal"
          @dirty="machineSettingsDirty = $event"
        />
      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="assistantOpen" class="modal-layer" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('assistant', element)" class="assistant-surface" role="dialog" aria-modal="true" aria-labelledby="assistant-title" tabindex="-1" @wheel="handleModalWheel">
        <AssistantPage @close="closeModal" />
      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="directoryOpen || hostSettingsOpen" class="ui-dialog-overlay" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('directory-host', element)" :class="directoryOpen ? ['ui-dialog-box', 'ui-dialog-size-wide', { 'ui-dialog-size-auto': newWorkCompact }] : 'host-settings-surface'" role="dialog" aria-modal="true" tabindex="-1" :aria-labelledby="directoryOpen ? 'directory-title' : 'host-settings-title'" @wheel="handleModalWheel">
        <NewWorkDialog
          v-if="directoryOpen"
          :machines="hostMachines"
          :machines-loading="newWorkMachinesLoading"
          :machine-error="machineListError"
          @close="closeModal"
          :for-meeting="surfaces.meetingOpen"
          @created="acceptCreatedWork($event); meetings.offerCreatedWork($event)"
          @busy="directoryBusy = $event"
          @view="newWorkCompact = $event === 'launcher'"
        />
        <HostSettingsPanel v-if="hostSettingsOpen" />

      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="projectTrustDialog" class="ui-dialog-overlay" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('project-trust', element)" class="ui-dialog-box" role="dialog" aria-modal="true" tabindex="-1" aria-label="继续 Work 前确认信任" @wheel="handleModalWheel">
        <header class="ui-dialog-header"><div class="ui-dialog-title">继续 Work 前确认信任</div></header>
        <div class="reopen-trust-body">
          <p>继续原来的 Work 需要载入这个目录里的项目配置和扩展；其中的代码可以在运行 Work 的机器上执行。只信任你了解的目录。</p>
          <p class="reopen-trust-path">{{ projectTrustDialog.cwd }}</p>
          <p>取消会让 Work 保持停止。“信任并继续”会记住这个目录的选择。</p>
        </div>
        <div class="ui-dialog-form-footer reopen-trust-actions">
          <button class="ui-dialog-btn" data-modal-initial @click="settleProjectTrust(null)">取消</button>
          <button class="ui-dialog-btn" @click="settleProjectTrust('trust_once')">仅本次信任</button>
          <button class="ui-dialog-btn ui-dialog-btn-primary" @click="settleProjectTrust('trust_and_remember')">信任并继续</button>
        </div>
      </section>
    </div>
  </Transition>

  <Transition name="fade">
    <div v-if="confirmDialog" class="ui-dialog-overlay" role="presentation" @keydown="handleModalKeydown" @wheel.prevent.stop>
      <section :ref="element => bindSurface('confirm', element)" class="ui-dialog-box ui-dialog-box-confirm" role="dialog" aria-modal="true" tabindex="-1" :aria-label="confirmDialog.title" @wheel="handleModalWheel">
        <header class="ui-dialog-header"><div class="ui-dialog-title">{{ confirmDialog.title }}</div><div v-if="confirmDialog.body" class="ui-dialog-body">{{ confirmDialog.body }}</div></header>
        <div class="ui-dialog-btn-row"><button class="ui-dialog-btn" @click="settleConfirm(false)">取消</button><button class="ui-dialog-btn ui-dialog-btn-primary" data-modal-initial @click="settleConfirm(true)">确认</button></div>
      </section>
    </div>
  </Transition>

</template>

<style scoped>
.reopen-trust-body { min-height: 0; overflow-y: auto; padding: 0 20px; color: var(--alu-text-muted); font-size: var(--alu-meta-size); line-height: 1.7; }
.reopen-trust-path { color: var(--alu-text); overflow-wrap: anywhere; }
.reopen-trust-actions { flex-wrap: wrap; }
/* Narrower screens use the shared wide-dialog height from styles/dialog.css. */
@media (min-width: 1001px) {
  .message-text-dialog { height: min(78vh, 720px); height: min(78dvh, 720px); }
}
.ui-dialog-btn-row { display: flex; flex: 0 0 auto; justify-content: flex-end; gap: 8px; padding: 14px 16px; }
.dock-tools-popover-surface {
  position: absolute;
  top: var(--dock-tools-popover-top, 72px);
  right: var(--dock-tools-popover-right, 20px);
  display: flex;
  width: min(380px, calc(100vw - 24px));
  max-height: calc(100dvh - var(--dock-tools-popover-top, 72px) - 12px);
  overflow: hidden;
  border: 1px solid var(--alu-dock-tools-border);
  border-radius: 15px;
  background: var(--alu-bg-raised);
  box-shadow: var(--alu-dock-tools-shadow);
  transform-origin: 88% 0;
  animation: dockToolsPopoverIn .16s cubic-bezier(.2, .8, .2, 1);
}
@media (max-width: 640px) {
  .dock-tools-popover-surface { top: auto; right: 0; bottom: 0; left: 0; width: 100%; max-height: min(76dvh, 560px); border-right: 0; border-bottom: 0; border-left: 0; border-radius: 18px 18px 0 0; transform-origin: 50% 100%; animation-name: dockToolsSheetIn; }
}
.modal-layer { position: fixed; z-index: 30; inset: 0; display: grid; padding: 24px; background: var(--alu-scrim-light); backdrop-filter: blur(5px); place-items: center; }
@media (max-width: 640px) {
  .modal-layer { padding: 0; align-items: end; }
}
/* App settings is a quiet device-level surface, distinct from Host administration. */
.app-settings-surface { position: relative; display: grid; width: min(760px, calc(100vw - 48px)); height: min(620px, calc(100vh - 48px)); min-height: 480px; grid-template-rows: 68px minmax(0, 1fr); overflow: hidden; border: 1px solid var(--alu-border); border-radius: 16px; background: var(--alu-window-bg); box-shadow: var(--alu-settings-shadow); }
.app-settings-surface::before { position: absolute; z-index: 2; top: 0; right: 0; left: 0; height: 1px; background: linear-gradient(90deg, transparent 4%, var(--alu-accent) 30%, var(--alu-window-edge-glint) 75%, transparent 96%); content: ''; opacity: .64; pointer-events: none; }
@media (max-width: 640px) {
  .app-settings-surface { width: 100%; height: min(92vh, 760px); min-height: 0; border-right: 0; border-bottom: 0; border-left: 0; border-radius: 18px 18px 0 0; }
}
/* Host 设置 edits settings kept on one machine; it needs room for two model lists. */
.machine-settings-surface { position: relative; display: grid; width: min(980px, calc(100vw - 48px)); height: min(720px, calc(100vh - 48px)); min-height: 480px; grid-template-rows: 68px minmax(0, 1fr) auto; overflow: hidden; border: 1px solid var(--alu-border); border-radius: 16px; background: var(--alu-window-bg); box-shadow: var(--alu-settings-shadow); }
.machine-settings-surface::before { position: absolute; z-index: 2; top: 0; right: 0; left: 0; height: 1px; background: linear-gradient(90deg, transparent 4%, var(--alu-window-edge-glint) 30%, var(--alu-accent) 75%, transparent 96%); content: ''; opacity: .64; pointer-events: none; }
@media (max-width: 640px) {
  .machine-settings-surface { width: 100%; height: min(94vh, 820px); min-height: 0; border-right: 0; border-bottom: 0; border-left: 0; border-radius: 18px 18px 0 0; }
}
/* The assistant's page: her documents need room to read and write. */
.assistant-surface { position: relative; display: grid; width: min(980px, calc(100vw - 48px)); height: min(760px, calc(100vh - 48px)); min-height: 480px; grid-template-rows: 68px minmax(0, 1fr) auto; overflow: hidden; border: 1px solid var(--alu-border); border-radius: 16px; background: var(--alu-window-bg); box-shadow: var(--alu-settings-shadow); }
.assistant-surface::before { position: absolute; z-index: 2; top: 0; right: 0; left: 0; height: 1px; background: linear-gradient(90deg, transparent 4%, var(--alu-accent) 30%, var(--alu-window-edge-glint) 75%, transparent 96%); content: ''; opacity: .64; pointer-events: none; }
@media (max-width: 640px) {
  .assistant-surface { width: 100%; height: min(94vh, 820px); min-height: 0; border-right: 0; border-bottom: 0; border-left: 0; border-radius: 18px 18px 0 0; }
}
/* Connection and pairing is a task surface, not a wall of equally weighted forms. */
.host-settings-surface {
  position: relative;
  display: grid;
  width: min(940px, 100%);
  /* Fit the inset-aware overlay, including WebViews without dynamic viewport units. */
  height: min(720px, 100%);
  min-height: 0;
  max-height: 100%;
  grid-template-rows: 68px minmax(0, 1fr);
  overflow: hidden;
  border: 1px solid var(--alu-border);
  border-radius: 16px;
  background: var(--alu-window-bg);
  box-shadow: var(--alu-settings-shadow);
}
.host-settings-surface::before {
  position: absolute;
  z-index: 2;
  top: 0;
  right: 0;
  left: 0;
  height: 1px;
  background: linear-gradient(90deg, transparent 4%, var(--alu-window-edge-glint) 23%, var(--alu-accent) 70%, transparent 96%);
  content: '';
  opacity: .56;
  pointer-events: none;
}
@media (max-width: 720px) {
  .host-settings-surface { width: 100%; height: min(92%, 820px); border-right: 0; border-bottom: 0; border-left: 0; border-radius: 18px 18px 0 0; }
}
</style>

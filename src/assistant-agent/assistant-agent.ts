import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type ImageContent, type Model, type TextContent } from "@earendil-works/pi-ai";
import {
  ASSISTANT_STATUS_NOTE, AssistantSession, HandoffError, type SessionManager, SettingsManager,
  type AssistantSessionEvent, type ModelRuntime, type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import {
  AgentCompactionKnownFailureError,
  AgentInvalidDeliveryModeError,
  AgentQueueRejectedBeforeEffectError,
  AgentReloadBusyError,
  THINKING_LEVELS,
  type AgentCleanupResult,
  type AgentCommandPreflightResult,
  type AgentEvent,
  type AgentInvokeContext,
  type AgentModelState,
  type AgentRequest,
  type AgentSessionMetrics,
  type AgentWorkerControl,
  type AgentWorkerState,
  type ClearedAgentQueue,
  type ThinkingLevel,
} from "../core/agent-worker.js";
import { readAssistantWorkspace, registeredWorkspaceMatches, WORKSPACE_CHANGED } from "../assistant/workspace.js";
import { ResourceContentError } from "../core/resource-content.js";
import { SHARED_MEMORY_EDITS, DEFAULT_ASSISTANT_HANDOFF, DEFAULT_ASSISTANT_KEY, type AssistantWorkspaceOptions } from "../core/assistant.js";
import { ASSISTANT_EXTENSIONS_FILE } from "../assistant/extensions-config.js";
import { ASSISTANT_CLIENT_IDENTITY } from "../core/assistant-identity.js";
import { MAX_TEXT_CHARS } from "../core/instance-dto.js";
import { MAX_MESSAGE } from "../control/protocol.js";
import { compareCommandDtos, compareToolDtos, type CommandDto, type DiagnosticDto, type ResourceDto } from "../core/config-projection.js";
import type { WorkMessage } from "../core/dock-tools.js";
import type { ObservationNotification } from "../core/instance-observation.js";
import { projectJsonObject } from "../core/json-value.js";
import { localMinute, shortLocalTime } from "../core/local-time.js";
import type { PiWorkerModels } from "../pi/pi-worker-entry.js";
import type { AssistantWorkerInit } from "../pi/pi-worker-launch.js";
import { isDurableSessionFile } from "../pi/pi-session-target.js";
import type { ModelSpeedRuntime } from "../worker/model-speed-runtime.js";
import { AgentSkills, bundledDockSkillPath } from "../worker/agent-skills.js";
import { projectResources, resolveFileSource } from "../worker/resource-files.js";
import { configurePiNetwork } from "../pi/configure-pi-network.js";
import { appendDockAttachmentContext } from "../pi/dock-attachment-context.js";
import {
  loadAttachmentContextKey,
  loadPiImages,
  boundedString,
  PiConversationProjector,
  PiSessionConversation,
  type PiConversationSource,
  projectAgentSessionEvents,
  resolveAttachmentImages,
} from "../pi/pi-conversation.js";
import { dispatchPiModel, projectPiModelState, type PiModelChoice } from "../pi/pi-model-commands.js";
import { describePiModel } from "../pi/pi-model-list.js";
import { PERSISTENT_COMMAND, runPersistentCommand, setPersistent } from "../pi/persistent.js";
import { resolvePiStartingModel } from "../pi/pi-starting-model.js";
import { TransientFileRegistry } from "../pi/transient-file-registry.js";
import { dockAttachmentTools } from "../worker/dock-attachment-tools.js";
import type { DockToolRuntime } from "../worker/dock-tool-definitions.js";
import { WorkMessageReceipts } from "../pi/work-message-receipts.js";
import type { WorkRecovery } from "../core/work-progress.js";
import { DOCK_TOOLS_COMMAND, DOCK_TOOLS_STATUS_KEY, isDockToolsAction, watchNoticeEntry, workMessageEntry } from "../worker/dock-tools-client.js";
import type { WorkerAgent, WorkerHost } from "../worker/worker-shell.js";
import { herDockTools } from "./dock-tool-text.js";
import { memoryTools } from "./memory-tools.js";
import { AssistantToolExtensions, type AssistantBuiltinExtensions } from "./tool-extensions.js";
import { AssistantOpening } from "./opening.js";
import { replyInput, SessionRecorder, type AssistantCallPort } from "./recorder.js";
import { MAX_REMINDER_CHARS, Reminders, reminderTime, type Reminder } from "./reminders.js";
import { firstLine, renderStatus } from "./status.js";
import { ASSISTANT_SOURCE, assistantSession, PENDING_RECORDINGS, REMINDERS_STATE_TYPE, WORKS_STATE_TYPE } from "./session-records.js";
import { WorkDesk } from "./works.js";

const HANDOFF_STATUS_KEY = "滚动整理";
/** A Work that is stopping waits this long at most for her last words to reach Main. */
const SHUTDOWN_SYNC_MS = 1_000;

/** A reminder that came due, in her conversation. */
const REMINDER_NOTE_TYPE = "assistant-reminder";
const REMIND_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["set", "list", "cancel"] },
    at: { type: "string", description: "set: when, as YYYY-MM-DD HH:mm in local time or an ISO time." },
    inMinutes: { type: "integer", minimum: 1, maximum: 525_600, description: "set: minutes from now, instead of at." },
    inSeconds: { type: "integer", minimum: 1, maximum: 86_400, description: "set: seconds from now, instead of at; added to inMinutes when both are given." },
    text: { type: "string", maxLength: MAX_REMINDER_CHARS, description: "set: what to do or say then, written so it makes sense on its own later." },
    id: { type: "string", description: "cancel: the reminder's id, as in #r1a2b3c4 (without #)." },
  },
  required: ["action"],
  additionalProperties: false,
};

/** A draft the owner sent while she was replying. */
interface QueuedInput {
  operationId: string;
  delivery: "steer" | "followUp";
  text: string;
}

/** The catalog and the extension loader share the same built-in command owners. */
const BUILTIN_COMMANDS: readonly CommandDto[] = [{
  name: DOCK_TOOLS_COMMAND, source: { kind: "built-in" }, description: "开启、关闭或查看助手的 Dock tools（派 Work、联系别的 Work）",
  argumentHint: "on|off|status", argumentCompletions: false,
}, {
  ...PERSISTENT_COMMAND, source: { kind: "built-in" }, argumentCompletions: false,
}, {
  name: "retry-handoff", source: { kind: "built-in" }, description: "立即重试滚动整理（对话整理失败后用）", argumentCompletions: false,
}];
function fitDiagnostic(item: DiagnosticDto): DiagnosticDto {
  return item.message.length <= MAX_MESSAGE ? item : { ...item, message: `${item.message.slice(0, MAX_MESSAGE - 1)}…` };
}

const MODEL_UNAVAILABLE = "上次使用的模型暂时不可用，对话和记忆都还在。请在模型列表里重新选择，或恢复原模型后再 Reload。";
const NO_OTHER_SESSION = "助手不支持切换或分叉对话。要从头聊，请用 New；要找之前说过的话，请在助手记忆中搜索。";

/** The Work keeps its desk, reminders and enabled tools across conversations. */
export async function createAssistantAgent(
  init: AssistantWorkerInit,
  host: WorkerHost,
  { modelSpeed, createModelRuntime }: PiWorkerModels,
  builtins: AssistantBuiltinExtensions,
): Promise<WorkerAgent> {
  const assistant = host.assistant;
  if (!assistant) throw new Error("This Work was not opened as the assistant");
  const cwd = resolve(init.cwd);
  const agentDir = resolve(init.agentDir);
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  configurePiNetwork(settings);
  const models = await createModelRuntime();
  const sessionDir = init.sessionDir === undefined ? undefined : resolve(init.sessionDir);
  const key = init.assistantKey ?? DEFAULT_ASSISTANT_KEY;
  const session = assistantSession(cwd, sessionDir, key, { file: init.sessionFile });
  if (init.initialName !== undefined && session.getSessionName() !== init.initialName) session.appendSessionInfo(init.initialName);
  const attachmentContextKey = await loadAttachmentContextKey(agentDir);
  const her = new AssistantAgent(cwd, host, { call: assistant }, models, settings, session, attachmentContextKey, builtins, modelSpeed, key, init.workRecovery);
  await her.loadWorkspace(true);
  await her.chooseStartingModel(init.workerConfig?.model, init.sessionFile === undefined, init.workerConfig?.persistent === true);
  await her.loadExtensions("startup");
  her.refreshSkills();
  return her;
}

class AssistantAgent implements WorkerAgent {
  readonly diagnostics: string[] = [];
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private buffered: AgentEvent[] | undefined = [];
  private readonly publishedFiles = new TransientFileRegistry();
  private readonly history: PiSessionConversation;
  private current: AssistantConversation;
  private readonly extensions: AssistantToolExtensions;
  private extensionTools: AgentTool[] = [];
  private readonly skills: AgentSkills;
  private readonly workTools: AgentTool[];
  private model: Model<Api> | undefined;
  private workspace: AssistantWorkspaceOptions = {};
  private readonly stream: ModelRuntime["streamSimple"];
  private thinkingLevel: ThinkingLevel = "off";
  private runOperationId: string | undefined;
  private readonly queue: QueuedInput[] = [];
  private readonly desk: WorkDesk;
  private readonly reminders: Reminders;
  private readonly savedState = new Map<string, string>();
  private manualCompacting = false;
  /** The messages themselves are already in the conversation. Only their wake-up waits. */
  private replacing?: { wake?: { reason: string; firedAt: string } };
  private readonly workReceipts: WorkMessageReceipts;
  readonly recoveredChildReceipts?: WorkerAgent["recoveredChildReceipts"];
  private disposed: Promise<AgentCleanupResult> | undefined;
  private readonly unsubscribeSpeedSupport: () => void;
  private readonly unsubscribeCapabilities?: () => void;

  constructor(
    private readonly cwd: string,
    private readonly host: WorkerHost,
    private readonly port: AssistantCallPort,
    private readonly models: ModelRuntime,
    private readonly settings: SettingsManager,
    session: SessionManager,
    private readonly attachmentContextKey: Uint8Array,
    builtins: AssistantBuiltinExtensions,
    private readonly modelSpeed: ModelSpeedRuntime,
    private readonly assistantKey: string,
    workRecovery?: WorkRecovery,
  ) {
    this.unsubscribeSpeedSupport = modelSpeed.onSupportChanged(data => this.publish({ type: "settings.changed", data }));
    this.skills = new AgentSkills(cwd);
    this.extensions = new AssistantToolExtensions(cwd, builtins, {
      notify: (message, level, operationId) => this.tell(message, level, operationId),
      confirm: async (title, message, signal) => await host.call("ui.confirm", { title, message, optionsMeta: { signalAborted: signal.aborted } }, signal) === true,
      status: (key, text) => { void host.call("ui.setStatus", { key, ...(text === undefined ? {} : { text }) }).catch(() => {}); },
    }, models);
    this.history = new PiSessionConversation({ attachmentContextKey, publishedFiles: this.publishedFiles });
    this.workReceipts = new WorkMessageReceipts(host.identity.instanceId, () => this.session);
    this.desk = new WorkDesk(host, (state) => this.saveState(WORKS_STATE_TYPE, state));
    this.reminders = new Reminders(
      (reminders) => this.saveState(REMINDERS_STATE_TYPE, { reminders }),
      (reminder, lateMs) => this.reminderDue(reminder, lateMs),
    );
    this.workTools = this.dockTools();
    this.current = this.createConversation(session);
    this.stream = models.streamSimple.bind(models);
    const worksCheckpoint = this.restoreState(workRecovery);
    if (workRecovery) this.recoveredChildReceipts = this.desk.restoreReceipts(workRecovery, this.workReceipts, worksCheckpoint);
    this.unsubscribeCapabilities = host.modelCapabilities?.subscribe(() => this.engine.persistent.modelChanged());
  }

  private get tagged(): boolean { return this.assistantKey !== DEFAULT_ASSISTANT_KEY; }
  private get session(): SessionManager { return this.current.session; }
  private get engine(): AssistantSession { return this.current.engine; }

  private createConversation(session: SessionManager): AssistantConversation {
    const { host, models, settings, modelSpeed, attachmentContextKey } = this;
    // Disposing the SDK cancels writing, but a handover can already be awaiting a memory read.
    // Bind all its callbacks to this file and retire them together before publishing New.
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const port: AssistantCallPort = {
      call: async request => {
        signal.throwIfAborted();
        // A report arriving between tool steps does not start a new owner request.
        const input = this.tagged && SHARED_MEMORY_EDITS.includes(request.op) ? replyInput(session) : undefined;
        const result = await this.port.call(request, input?.inputMs);
        signal.throwIfAborted();
        return result;
      },
    };
    const notify = (message: string): void => { if (!signal.aborted) this.tell(message, "warning"); };
    const recorder = new SessionRecorder(port, session, attachmentContextKey, notify);
    const opening = new AssistantOpening(port, notify);
    const engine: AssistantSession = new AssistantSession({
      sessionManager: session, settingsManager: settings, modelRuntime: models,
      identity: ASSISTANT_CLIENT_IDENTITY,
      wrapPayload: hook => modelSpeed.wrap(hook),
      selection: () => ({ model: signal.aborted ? undefined : this.model, thinkingLevel: this.thinkingLevel }),
      tools: [
        ...(host.attachments === undefined ? [] : dockAttachmentTools(host.attachments) as AgentTool[]),
        ...memoryTools({
          port, recorder, models,
          confirm: async (title, message) => await host.call("ui.confirm", { title, message }, engine.signal) === true,
        }),
        this.reminderTool(),
        ...this.workTools,
      ],
      opening: async () => {
        signal.throwIfAborted();
        if (!this.tagged || await registeredWorkspaceMatches(this.cwd)) this.refreshSkills();
        const { text, changed } = await opening.text();
        return { text: text + this.skills.prompt, changed };
      },
      refreshOpening: () => opening.refresh(),
      status: reason => this.noteStatus(reason),
      sync: () => {
        recorder.retryEarlier();
        return recorder.sync();
      },
      forgotten: async () => {
        const { revision, entryIds } = await port.call({ op: "forgotten", sessionId: session.getSessionId() });
        return { revision, entryIds: this.desk.forgetQuotes(session, entryIds) };
      },
      forgottenSince: since => this.forgottenSince(port, since),
      handoff: {
        settings: async () => this.tagged
          ? this.workspace.handoff ?? DEFAULT_ASSISTANT_HANDOFF
          : (await port.call({ op: "settings_get" })).handoff,
        status: text => {
          if (!signal.aborted) void host.call("ui.setStatus", { key: HANDOFF_STATUS_KEY, ...(text === undefined ? {} : { text }) }).catch(() => {});
        },
        tell: notify,
        shortLocalTime,
      },
      onEvent: event => { if (!signal.aborted) this.observe(event); },
    });
    engine.persistent.onChange = () => { if (!signal.aborted) this.publish({ type: "dock_model_state_changed" }); };
    return new AssistantConversation(session, engine, recorder, lifetime, new PiConversationProjector(attachmentContextKey));
  }

  get persistedName(): string | undefined { return this.session.getSessionName(); }

  private async checkWorkspace(): Promise<void> {
    if (this.tagged && !await registeredWorkspaceMatches(this.cwd)) throw new ResourceContentError(WORKSPACE_CHANGED);
  }

  async loadWorkspace(starting: boolean): Promise<void> {
    await this.checkWorkspace();
    try {
      const workspace = await readAssistantWorkspace(this.cwd);
      if (workspace.maxReplyTokens !== this.workspace.maxReplyTokens) {
        this.models.streamSimple = workspace.maxReplyTokens === undefined ? this.stream
          : (await import("./reply-length.js")).limitReplies(this.stream, workspace.maxReplyTokens, () => this.session.getSessionId());
      }
      this.workspace = workspace;
    } catch (error) {
      // A third party's initial model must not silently fall back to another account.
      // A pre-existing, unrelated file cannot keep Main's default assistant from starting.
      if (starting && this.tagged) throw error;
      this.tell(`${(error as Error).message} 这次继续使用之前的配置。`, "warning");
    }
  }

  async loadExtensions(reason: "startup" | "reload"): Promise<void> {
    await this.checkWorkspace();
    try {
      let missing = false;
      try { await lstat(join(this.cwd, ASSISTANT_EXTENSIONS_FILE)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        missing = true;
      }
      // An existing file is independent of the memory service. Only absence needs confirmation:
      // Main may still be migrating the former SQLite settings before its service becomes ready.
      if (missing && !this.tagged) await this.port.call({ op: "info" });
    } catch {
      this.tell("暂时无法确认助手扩展配置，现有工具没有改变。请检查 Main 的配置文件和助手服务日志后 Reload。", "warning");
      return;
    }
    // Re-read after the service is ready; only a still-missing file means shipped defaults.
    this.extensionTools = await this.extensions.load(this.engine.reservedTools, BUILTIN_COMMANDS);
    await this.bindExtensions(reason);
  }

  private async bindExtensions(reason: "startup" | "reload"): Promise<void> {
    const modules = this.extensions.piModules([...this.engine.reservedTools, ...this.extensionTools]);
    // New also imports Pi modules by path even though it reuses the tool factories.
    if (modules.paths.length) await this.checkWorkspace();
    await this.engine.setExtensionTools(this.extensionTools, modules, reason);
  }

  refreshSkills(): void {
    const changed = this.skills.refresh(this.extensions.skillDeclarations, this.host.attachments === undefined ? [] : [
      { path: bundledDockSkillPath("dock-attachments"), source: { kind: "built-in" } },
    ]);
    if (changed) this.engine.invalidateContext();
  }

  /** The same current list authorizes resource.content. Other local context snapshots may join it. */
  private getDocumentResources(): ResourceDto[] { return [...this.skills.resources, ...this.extensions.resources]; }

  // ---- What the Host asks -------------------------------------------------------------------

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  state(): AgentWorkerState {
    const sessionFile = this.session.getSessionFile();
    return {
      sessionId: this.session.getSessionId(),
      ...(sessionFile === undefined ? {} : { sessionFile }),
      ...(this.current.onDisk ? { durableSessionFile: sessionFile } : {}),
      isStreaming: this.engine.isStreaming,
      ...(this.replacing?.wake && this.model && !this.disposed ? { hasPendingMail: true } : {}),
      isCompacting: this.manualCompacting,
      modelState: this.modelState(),
      metrics: this.current.metrics(this.model?.contextWindow),
      extensionCommands: [...BUILTIN_COMMANDS, ...this.extensions.commandCatalog].map(command => command.name).sort(),
    };
  }

  async dispatch(request: AgentRequest, context: AgentInvokeContext | undefined, preflight: (result: AgentCommandPreflightResult) => void): Promise<unknown> {
    switch (request.type) {
      case "command.submit": return this.submit(request.params, context, preflight);
      case "command.abort": await this.abort(); return null;
      case "command.abort_restore_queue": { const cleared = this.clearQueue(); await this.abort(); return cleared; }
      case "queue.dequeue": return this.clearQueue();
      case "persistent.set": setPersistent(this.engine.persistent, request.params.enabled); return null;
      case "model.list": case "model.set": case "thinking.set": {
        // Models and sign-ins changed on Main since the last look count from this one.
        if (request.type === "model.list") await this.models.refresh({ allowNetwork: false }).catch(() => {});
        return dispatchPiModel(request, {
          models: this.models, speed: this.modelSpeed,
          current: () => this.modelState(),
          apply: choice => this.applyModelChoice(choice),
        });
      }
      case "session.name": {
        this.session.appendSessionInfo(request.params.name);
        const name = this.session.getSessionName();
        this.publish({ type: "session_info_changed", ...(name === undefined ? {} : { name }), operationId: request.params.operationId });
        return name;
      }
      // Tools can be inspected, not individually switched. The Dock switch keeps its own meaning.
      case "tool.list": {
        const tools = this.engine.tools.map((tool) => ({
          name: tool.name, description: tool.description,
          active: this.host.dockToolsEnabled() || !this.workTools.includes(tool),
          source: this.extensions.sources.get(tool.name) ?? { kind: "built-in" as const }, parameterSchema: projectJsonObject(tool.parameters).value,
        })).sort(compareToolDtos);
        return { tools, total: tools.length, truncated: false };
      }
      case "settings.get": return [this.modelSpeed.setting(this.model)];
      case "settings.update":
        if (request.params.update.key !== "modelSpeed") throw this.notHers("助手在这里可以调整模型速度；其他设置请到助手设置中修改。");
        return this.modelSpeed.setting(this.model, request.params.update);
      case "resource.get": {
        const diagnostics: DiagnosticDto[] = [...this.skills.diagnostics, ...this.extensions.diagnostics];
        const problem = this.engine.handoff.problem;
        if (problem !== undefined) diagnostics.push({ severity: "warning", message: problem });
        return projectResources(this.getDocumentResources(), diagnostics.map(fitDiagnostic));
      }
      // Commands run directly for her owner; no model turn is involved.
      case "command.catalog": {
        const commands = [...BUILTIN_COMMANDS, ...this.extensions.commandCatalog]
          .filter((command) => command.name.startsWith(request.params.prefix ?? "")).sort(compareCommandDtos);
        return { commands, total: commands.length, truncated: false };
      }
      case "session.list": return { sessions: [], total: 0, truncated: false };
      case "session.tree": return { nodes: [] };
      case "session.new": return this.replaceSession(request.params.operationId, "new", request.params.parentSession);
      case "session.switch": case "session.fork": case "session.clone": case "session.navigate":
        this.tell(NO_OTHER_SESSION);
        return { cancelled: true };
      case "session.reload": return this.replaceSession(request.params.operationId, "reload");
      case "session.compact": return this.compact(request.params.operationId, request.params.customInstructions);
      case "session.compaction.prompts": throw this.notHers("助手的对话由她自己整理，没有可以查看的压缩提示。");
      case "bash.run": case "bash.abort": throw this.notHers("助手自己不跑命令。请在别的 Work 里运行。");
      case "tool.set_active":
        throw this.notHers("助手的工具可以查看，不能逐个开关。要开关派 Work、联系别的 Work 的能力，请用 /dock-tools on 或 /dock-tools off。");
      case "command.content": case "command.complete":
        throw this.notHers("助手没有可以在这里调整的设置。要刷新人设和记忆，请用 Reload。");
    }
    return this.history.read(request, () => this.current);
  }

  /** During either transition mail is recorded immediately, but replies wait for the tools. */
  private async replaceSession(operationId: string, reason: "new" | "reload", parentSession?: string): Promise<{ cancelled: false }> {
    if (this.engine.isStreaming || this.manualCompacting || this.replacing) throw new AgentReloadBusyError();
    this.replacing = {};
    let ready = false;
    try {
      if (reason === "new") await this.newSession(operationId, parentSession);
      else await this.reloadResources(operationId);
      this.current.recorder.retryEarlier();
      ready = true;
      return { cancelled: false };
    } finally {
      const { wake } = this.replacing;
      this.replacing = undefined;
      if (wake && !this.disposed) {
        // The triggering message precedes the status note in this case. Carry its
        // arrival time to the note without sending the message to the model twice.
        if (ready && this.model) {
          this.current.recordedWakeAt = wake.firedAt;
          void this.engine.prompt([], wake.reason);
        } else {
          void this.current.recorder.sync();
          if (!ready) this.publish({ type: "dock_extension_error", error: "重新加载未完成，收到的消息已保留。请重新加载后继续对话。" });
        }
      }
    }
  }

  private async newSession(operationId: string, parentSession?: string): Promise<void> {
    const previous = this.current;
    const next = assistantSession(this.cwd, this.session.getCustomSessionDir(), this.assistantKey, { parentSession });
    const name = this.session.getSessionName();
    if (name !== undefined) next.appendSessionInfo(name);
    const selected = this.model ?? this.conversationChoice().model;
    if (selected) next.appendModelChange(selected.provider, selected.id);
    next.appendThinkingLevelChange(this.thinkingLevel);
    if (this.reminders.list().length) next.appendCustomEntry(REMINDERS_STATE_TYPE, { reminders: this.reminders.list() });
    previous.recorder.carryPendingTo(next);
    const fresh = this.createConversation(next);
    // No await between snapshot, durable save and publication: incoming mail always has one owner.
    this.desk.checkpoint(next, "new");
    previous.lifetime.abort();
    this.current = fresh;
    this.savedState.clear();
    this.runOperationId = undefined;
    this.queue.length = 0;
    this.history.invalidate();
    this.publishedFiles.clear();
    this.publishReplacement(operationId, "new", previous.session.getSessionFile());
    // Keep the Work's factories and commands. Native Pi hooks need a runner bound to the new file.
    try { await previous.engine.dispose(); }
    catch { this.tell("旧对话的扩展没有正常关闭。请检查扩展设置后 Reload。", "warning", operationId); }
    try { await this.bindExtensions("startup"); }
    catch (error) {
      this.tell(error instanceof ResourceContentError ? error.message : "新对话的工具扩展未能全部加载。请检查扩展设置后 Reload。", "warning", operationId);
    }
    this.showStatus();
  }

  private async reloadResources(operationId: string): Promise<void> {
    // Finish earlier writes before Main starts counting from the reloaded conversation.
    await this.current.recorder.sync();
    await this.loadWorkspace(false);
    await this.models.refresh({ allowNetwork: false });
    const previous = this.model;
    const selected = previous ?? this.conversationChoice().model;
    this.model = selected ? this.availableModel(selected) : undefined;
    if (this.model) this.thinkingLevel = clampThinkingLevel(this.model, this.thinkingLevel);
    await this.engine.modelSelected(previous);
    // Reload can rewrite a handoff. Check access before that request, too.
    await this.engine.reload();
    await this.loadExtensions("reload");
    this.refreshSkills();
    this.publishReplacement(operationId, "reload", this.session.getSessionFile());
    this.showStatus();
    if (previous && !this.model) this.tell(MODEL_UNAVAILABLE, "warning", operationId);
  }

  private publishReplacement(operationId: string, reason: "new" | "reload", previousSessionFile?: string): void {
    const sessionFile = this.session.getSessionFile();
    const name = this.session.getSessionName();
    this.publish({
      type: "dock_session_replaced", reason, operationId, cwd: this.cwd,
      ...(previousSessionFile === undefined ? {} : { previousSessionFile }),
      ...(sessionFile === undefined ? {} : { sessionFile }),
      ...(name === undefined ? {} : { name }),
    });
  }

  /** Her owner's switch for collaboration. Reading files and attachments stays available. */
  private async switchDockTools(action: string, operationId: string): Promise<void> {
    if (!isDockToolsAction(action)) {
      this.tell("用法：/dock-tools on、/dock-tools off 或 /dock-tools status。", "warning", operationId);
      return;
    }
    const enabled = action === "status" ? this.host.dockToolsEnabled() : await this.host.configureDockTools(action === "on");
    this.showDockTools();
    this.tell(enabled
      ? "助手的 Dock tools 开着：她可以派 Work 干活、联系别的 Work。"
      : "助手的 Dock tools 关着：她不能派 Work，也看不到别的 Work；仍能聊天、用记忆、读取文件和附件。要恢复派活，用 /dock-tools on。", "info", operationId);
  }

  /** Session replacement clears client status; restore all of her current facts together. */
  private showStatus(): void {
    this.showDockTools();
    void this.engine.handoff.refresh();
    this.extensions.showStatus();
  }

  /** Clients show the switch's state where every Work shows it. */
  private showDockTools(): void {
    void this.host.call("ui.setStatus", { key: DOCK_TOOLS_STATUS_KEY, ...(this.host.dockToolsEnabled() ? { text: "on" } : {}) }).catch(() => {});
  }

  /** Says something to the owner outside the conversation, in whichever client is open. */
  private tell(message: string, level: "info" | "warning" | "error" = "info", operationId?: string): void {
    void this.host.call("ui.notify", { message, level, ...(operationId === undefined ? {} : { operationId }) }).catch(() => {});
  }

  /** What this kind of Work does not have: the owner is told why, and the request fails. */
  private notHers(message: string): Error {
    this.tell(message);
    return new Error(message);
  }

  async control(control: AgentWorkerControl): Promise<unknown> {
    switch (control.type) {
      case "activate": {
        const waiting = this.buffered ?? [];
        this.buffered = undefined;
        for (const event of waiting) this.publish(event);
        this.showStatus();
        // Reminders that came due while she was not running fire now that the Host listens.
        this.reminders.start();
        this.current.recorder.retryEarlier();
        return null;
      }
      case "wait_for_idle": await this.engine.waitForIdle(); return null;
      case "resolve_file_source": return resolveFileSource(control, this.publishedFiles, () => this.getDocumentResources());
      case "resolve_session_target": throw this.notHers(NO_OTHER_SESSION);
      // What she and her owner said stays with her; a Work she hands something to gets it in the task.
      case "branch_for_child": throw new Error("The assistant's conversation is not copied to other Works. Put what the Work needs into its task.");
      case "child_receipts_checked": this.desk.childReceiptsChecked(control.id, control.handed, control.retired); return null;
      case "work_message": this.workSaid(control.message); return null;
      case "observation_delivery": this.watchFired(control.notification); return null;
      case "dispose": return this.dispose();
    }
  }

  dispose(): Promise<AgentCleanupResult> {
    this.disposed ??= (async () => {
      const cleanupErrors: string[] = [];
      this.unsubscribeSpeedSupport();
      this.unsubscribeCapabilities?.();
      this.reminders.stop();
      this.extensions.abortCommands();
      try { await this.engine.dispose(); } catch (error) { cleanupErrors.push(`abort: ${error instanceof Error ? error.message : String(error)}`); }
      cleanupErrors.push(...await this.extensions.dispose());
      // Her last words reach Main now when they can; otherwise the next time this conversation opens.
      await Promise.race([this.current.recorder.sync(), new Promise((done) => setTimeout(done, SHUTDOWN_SYNC_MS).unref())]);
      this.publishedFiles.clear();
      return { cleanupErrors };
    })();
    return this.disposed;
  }

  // ---- Messages in --------------------------------------------------------------------------

  private async submit(
    params: Extract<AgentRequest, { type: "command.submit" }>["params"],
    context: AgentInvokeContext | undefined,
    preflight: (result: AgentCommandPreflightResult) => void,
  ): Promise<null> {
    const { operationId, message, images, delivery: requested } = params;
    const input = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(message);
    const builtin = input && BUILTIN_COMMANDS.find(command => command.name === input[1]);
    const command = this.extensions.matchCommand(message);
    if (builtin || command) {
      // These handlers accept free text only, so attached files must not be silently discarded.
      if ((images?.length ?? 0) > 0 || (params.attachments?.length ?? 0) > 0) {
        preflight({ success: false });
        throw this.notHers("这条命令只接收文字参数，附件没有发送。请移除附件后再执行命令，或用普通消息发送文件。");
      }
      preflight({ success: true, inputKind: "extension_command", delivery: "prompt", custody: "runtime" });
      if (builtin?.name === DOCK_TOOLS_COMMAND) await this.switchDockTools(input![2]?.trim() || "status", operationId);
      else if (builtin?.name === PERSISTENT_COMMAND.name) {
        runPersistentCommand("assistant", this.engine.persistent, this.thinkingLevel, input![2] ?? "", (text, level) => this.tell(text, level, operationId));
      } else if (builtin?.name === "retry-handoff") this.tell(await this.engine.retryHandoff(), "info", operationId);
      else await this.extensions.executeCommand(command!.name, command!.args, operationId);
      return null;
    }
    if (this.model === undefined) {
      preflight({ success: false });
      throw this.notHers("这个 Work 还没有可用的模型，所以这句话没有发出去。请先在模型列表里选一个，再发一遍。");
    }
    const attachments = context !== undefined && context.type !== "session_switch" ? context.attachments : undefined;
    const busy = context?.type === "defer_to_host" || this.engine.isStreaming;
    const delivery = requested === "auto" ? (busy ? "steer" : "prompt") : requested === "followUp" && !busy ? "prompt" : requested;
    const handedOver = context?.type === "force_queue" || context?.type === "host_queue";
    if (!handedOver && ((busy && delivery === "prompt") || (!busy && delivery !== "prompt"))) {
      preflight({ success: false });
      throw new AgentInvalidDeliveryModeError(delivery, busy);
    }
    const queueAvailable = context?.type === "command" || context?.type === "defer_to_host" ? context.queueAvailable : true;
    if (!handedOver && delivery !== "prompt" && !queueAvailable) {
      preflight({ success: false });
      throw new AgentQueueRejectedBeforeEffectError();
    }
    if (context?.type === "defer_to_host") {
      if (delivery === "prompt") throw new Error("Host-deferred input requires queued delivery");
      preflight({ success: true, inputKind: "prompt", delivery, custody: "host" });
      return null;
    }
    let content: Array<TextContent | ImageContent>;
    const modelText = attachments === undefined ? message : appendDockAttachmentContext(message, attachments, this.attachmentContextKey);
    try {
      const attached = await resolveAttachmentImages(attachments, this.host.attachments === undefined ? undefined : { access: this.host.attachments });
      const pictures = await loadPiImages(attached === undefined ? images : [...(images ?? []), ...attached]);
      content = [{ type: "text", text: modelText }, ...(pictures ?? [])];
    } catch (error) {
      preflight({ success: false });
      throw error;
    }
    const userMessage: AgentMessage = { role: "user", content, timestamp: handedOver ? context.acceptedAtMs : Date.now() };
    // Decided only now, after the files were read: a reply can end while they are being read.
    // A reply that began meanwhile takes this message at its next step; one that ended lets it start the next.
    const actual = !this.engine.isStreaming ? "prompt" : delivery === "prompt" ? "steer" : delivery;
    this.current.projector.trackInput({
      operationId, text: message, runtimeText: modelText, delivery: actual, fromQueue: handedOver || actual !== "prompt",
      ...(images === undefined ? {} : { images }), ...(attachments === undefined ? {} : { attachments }),
    });
    preflight({ success: true, inputKind: "prompt", delivery: actual, custody: "runtime" });
    if (actual !== "prompt") {
      this.queue.push({ operationId, delivery: actual, text: modelText });
      this.engine.enqueue(userMessage, actual);
      this.publishQueue();
      return null;
    }
    this.runOperationId = operationId;
    await this.engine.prompt([userMessage], "主人的消息");
    return null;
  }

  // ---- What reaches her from Works and from her own reminders ---------------------------------

  /** Mail enters the conversation as data. It never runs a command or joins the owner's drafts. */
  private workSaid(message: WorkMessage): void {
    if (message.type === "message" && message.delivery === "steer" && !this.engine.isStreaming) {
      throw new AgentInvalidDeliveryModeError("steer", false);
    }
    if (message.type === "child_quiet") {
      this.arrive(workMessageEntry(message, false), `Dock 提醒：子 Work「${firstLine(message.from.name, 60)}」暂时没有进展`);
      return;
    }
    this.workReceipts.receive(message);
    const receiptId = this.workReceipts.id(message);
    this.desk.heard(message, receiptId);
    const name = `「${firstLine(message.from.name, 60)}」`;
    const wokenBy = message.type === "child_stopped" ? `子 Work${name}没交结果就停下了`
      : message.from.relation === "peer" ? `别的 Work${name}发来的消息`
        : message.from.relation === "parent" ? `父 Work${name}的消息`
          : `子 Work${name}${message.done ? "交来的结果" : "的消息"}`;
    const entry = workMessageEntry(message, this.desk.owes(message.from.id), this.workReceipts.workId, receiptId);
    this.arrive(entry, wokenBy, message.type === "message" && message.delivery === "followUp" ? "followUp" : "steer");
  }

  private watchFired(notification: ObservationNotification): void {
    this.desk.watched(notification);
    this.arrive(watchNoticeEntry(notification), `你盯着的 Work「${firstLine(notification.target.name ?? notification.target.id, 60)}」有了动静`);
  }

  private reminderDue(reminder: Reminder, lateMs: number): void {
    const late = lateMs >= 60_000 ? `（晚了 ${Math.round(lateMs / 60_000)} 分钟）` : "";
    const content = `[提醒 · 你定在 ${localMinute(new Date(reminder.at))}${late}]\n${reminder.text}`;
    this.arrive({ customType: REMINDER_NOTE_TYPE, content, display: true, details: { id: reminder.id, at: reminder.at } }, `你定的提醒（#${reminder.id}）`);
  }

  /**
   * Something that is not her owner speaking reached her. While she replies it joins the reply at
   * its next step; while she is idle it starts a reply. Without a model it waits in the conversation.
   */
  private arrive(entry: { customType: string; content: string; display: boolean; details: object }, wokenBy: string, delivery?: "steer" | "followUp"): void {
    // Pi appends queued custom messages later. Keep the actual time for every kind
    // of notice, including reminders and quiet children. Watches supply their own.
    const timestamp = Date.now();
    const details = { firedAt: new Date(timestamp).toISOString(), ...entry.details };
    const message: AgentMessage = { role: "custom", ...entry, details, timestamp };
    if (this.replacing) {
      // The first message event must already tell a watcher that the reply is pending.
      const previous = this.replacing.wake;
      this.replacing.wake ??= { reason: wokenBy, firedAt: details.firedAt };
      try { this.engine.recordUnanswered(message); }
      catch (error) { this.replacing.wake = previous; throw error; }
      return;
    }
    this.engine.arrive(message, wokenBy, delivery);
  }

  // ---- Her tools beyond memory ------------------------------------------------------------------

  private reminderTool(): AgentTool {
    return {
      name: "assistant_remind",
      label: "Reminders",
      description: "Wake yourself later. set: at a time (at) or after a while (inMinutes, inSeconds), with a text that says what to do then; when it comes due you get a turn that starts with the reminder, even if nobody is talking to you. list: the reminders still waiting. cancel: drop one. Reminders survive a restart; one that came due while Dock was not running fires as soon as it is back and says how late it is. Use it when your owner asks to be reminded of something, or to look at something again later instead of waiting in this turn.",
      parameters: REMIND_SCHEMA,
      execute: async (_id: string, params: { action: string; at?: string; inMinutes?: number; inSeconds?: number; text?: string; id?: string }) => {
        const line = (reminder: Reminder): string => `#${reminder.id} ${localMinute(new Date(reminder.at))} ${firstLine(reminder.text)}`;
        if (params.action === "set") {
          if (params.text === undefined) throw new Error("set needs text.");
          const reminder = this.reminders.set(reminderTime(params, Date.now()), params.text);
          return { content: [{ type: "text", text: `Set: ${line(reminder)}` }], details: reminder };
        }
        if (params.action === "cancel") {
          if (params.id === undefined) throw new Error("cancel needs the reminder's id.");
          const removed = this.reminders.cancel(params.id);
          if (!removed) throw new Error(`No reminder #${params.id.replace(/^#/u, "")} is waiting.`);
          return { content: [{ type: "text", text: `Cancelled: ${line(removed)}` }], details: removed };
        }
        if (params.action !== "list") throw new Error(`Unknown action ${params.action}.`);
        const waiting = this.reminders.list();
        return { content: [{ type: "text", text: waiting.length === 0 ? "No reminder is waiting." : ["Waiting reminders (local time):", ...waiting.map((reminder) => `- ${line(reminder)}`)].join("\n") }], details: { reminders: waiting } };
      },
    } as unknown as AgentTool;
  }

  /** The Dock tools of a top-level Work, asked through her desk so her status knows what she handed out. */
  private dockTools(): AgentTool[] {
    const runtime: DockToolRuntime = {
      invoke: (request) => this.desk.invoke(request),
      thinkingLevel: () => this.thinkingLevel,
      modelFacts: () => ({
        ...(this.model === undefined ? {} : { current: describePiModel(this.models.streamModel(this.model)) }),
        describe: (ref) => { const model = this.models.getModel(ref.provider, ref.id); return model ? describePiModel(model) : undefined; },
      }),
    };
    return herDockTools()
      .map((tool) => ({
        name: tool.name, label: tool.label, description: tool.description, parameters: tool.parameters,
        execute: async (_id: string, params: unknown, signal?: AbortSignal) => {
          const { text, details } = await tool.execute(params, runtime, signal);
          return { content: [{ type: "text", text }], details };
        },
      })) as unknown as AgentTool[];
  }

  // ---- What is kept with her conversation besides what was said -------------------------------

  private saveState(type: string, state: unknown): void {
    const serialized = JSON.stringify(state);
    if (this.savedState.get(type) === serialized) return;
    this.savedState.set(type, serialized);
    this.session.appendCustomEntry(type, state);
  }

  private restoreState(workRecovery?: WorkRecovery): string | undefined {
    const latest = new Map<string, unknown>();
    let worksCheckpoint: string | undefined;
    for (const entry of this.session.getBranch()) if (entry.type === "custom") {
      latest.set(entry.customType, entry.data);
      if (entry.customType === WORKS_STATE_TYPE) worksCheckpoint = entry.id;
    }
    for (const [type, state] of latest) this.savedState.set(type, JSON.stringify(state));
    this.desk.restore(latest.get(WORKS_STATE_TYPE), workRecovery);
    this.reminders.restore((latest.get(REMINDERS_STATE_TYPE) as { reminders?: unknown } | undefined)?.reminders);
    return worksCheckpoint;
  }

  private clearQueue(): ClearedAgentQueue {
    const cleared: ClearedAgentQueue = {
      steering: this.queue.filter((item) => item.delivery === "steer").map((item) => item.text),
      followUp: this.queue.filter((item) => item.delivery === "followUp").map((item) => item.text),
    };
    this.queue.length = 0;
    this.engine.clearQueue();
    this.current.projector.clearQueuedInputs(cleared);
    this.publishQueue();
    return cleared;
  }

  private publishQueue(): void {
    const texts = (delivery: "steer" | "followUp"): string[] => this.queue.filter((item) => item.delivery === delivery).map((item) => item.text);
    const steering = texts("steer"), followUp = texts("followUp");
    this.current.projector.observeQueueUpdate(steering, followUp);
    this.publish({ type: "queue_update", steering, followUp });
  }

  private async abort(): Promise<void> {
    this.extensions.abortCommands();
    await this.engine.abort();
  }

  private async compact(operationId: string, customInstructions?: string) {
    this.manualCompacting = true;
    this.publish({ type: "compaction_start", reason: "manual", operationId });
    let errorMessage: string | undefined;
    let aborted = false;
    try {
      const record = await this.engine.handoff.compact(customInstructions);
      return { summary: boundedString(record.summary, MAX_TEXT_CHARS, ""), firstKeptEntryId: record.firstKeptEntryId, tokensBefore: record.tokensBefore };
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      aborted = error instanceof HandoffError && error.reason === "cancelled";
      if (error instanceof HandoffError) throw new AgentCompactionKnownFailureError(error.reason, error.message);
      throw error;
    } finally {
      this.manualCompacting = false;
      this.publish({ type: "compaction_end", reason: "manual", operationId, aborted, willRetry: false,
        ...(errorMessage === undefined ? {} : { errorMessage }) });
    }
  }

  private async forgottenSince(port: AssistantCallPort, since: number): Promise<string[]> {
    let page = await port.call({ op: "memory_list", state: "forgotten", limit: 50 });
    const memories = [...page.memories];
    while (page.nextCursor !== undefined) {
      page = await port.call({ op: "memory_list", state: "forgotten", limit: 50, cursor: page.nextCursor });
      memories.push(...page.memories);
    }
    return memories.filter(memory => Date.parse(memory.updatedAt) > since).map(memory => memory.text);
  }

  /**
   * What she should know before she answers, without calling a tool: the time, what woke her and
   * what the Works she handed things to are doing. It is saved with the conversation, hidden from
   * clients, and stays where it was written so the model's cached prefix does not change.
   */
  private async noteStatus(wokenBy: string) {
    const firedAt = this.current.recordedWakeAt;
    this.current.recordedWakeAt = undefined;
    const lost = this.desk.takeLost();
    const status = renderStatus({
      now: new Date(), wokenBy, dockTools: this.host.dockToolsEnabled(), works: this.host.dockToolsEnabled() ? await this.desk.list() : [], selfId: this.host.identity.instanceId,
      notes: this.desk.notes, followed: this.desk.following, reminders: this.reminders.list(),
    });
    const content = [
      status.content,
      ...(lost.length === 0 ? [] : [`这个 Work 重新打开过，下面这些你派出去的子 Work 已经不在了，它们没交的结果不会再来：${lost.map((name) => `「${name}」`).join("、")}。有事叫醒你时再跟主人说，需要的话重新派。`]),
    ].join("\n");
    const details = firedAt ? { ...status.details, firedAt } : status.details;
    return details ? { content, details } : content;
  }

  private observe(event: AssistantSessionEvent): void {
    if (event.type === "context_changed") return this.publish(this.checkpoint());
    if (event.type === "auto_retry_start" || event.type === "auto_retry_end") return this.publish(event);
    if (event.type === "agent_settled") {
      const operationId = this.runOperationId;
      this.runOperationId = undefined;
      for (const item of this.current.projector.project({
        type: "agent_settled", ...(operationId === undefined ? {} : { operationId }), ...(event.aborted ? { aborted: true } : {}),
      })) {
        this.publish(event.error === undefined ? item : { ...item, stopReason: "error", error: event.error });
      }
      this.publish(this.checkpoint());
      return;
    }
    if (event.type === "tool_execution_start" && event.toolName === "assistant_memory" && event.args?.action === "forget") {
      this.engine.memoryChanged();
    }
    const source = event.type === "agent_end" ? { ...event, willRetry: false } : event;
    const projected = projectAgentSessionEvents(source, this.publishedFiles).map((item) => {
      if (item.type !== "agent_start") return item;
      // The reply belongs to the message that starts it: the one sent, or the first that waited.
      this.runOperationId = this.current.projector.nextInputOperationId() ?? this.runOperationId;
      return this.runOperationId === undefined ? item : { ...item, operationId: this.runOperationId };
    });
    for (const item of projected.flatMap((value) => this.current.projector.project(value))) {
      if (item.type === "dock_queue_consumed") this.consumed(item.operationId);
      this.publish(item.type === "conversation_checkpoint" ? this.checkpoint() : item);
    }
    // A Work's message or a reminder shows in clients as soon as it is in the conversation.
    if (event.type === "message_end" && event.message.role === "custom") this.publish(this.checkpoint());
  }

  private consumed(operationId: unknown): void {
    const index = this.queue.findIndex((item) => item.operationId === operationId);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.publishQueue();
  }

  private checkpoint(): AgentEvent {
    return { type: "conversation_checkpoint", history: this.history.entries(this.current) };
  }

  private publish(event: AgentEvent): void {
    if (this.buffered !== undefined) { this.buffered.push(event); return; }
    for (const listener of this.listeners) listener(event);
  }

  // ---- Model ----------------------------------------------------------------------------------

  private conversationChoice() {
    const { model, thinkingLevel } = this.session.buildSessionContext();
    // An old request can finish after model.set. Its provider is history, not a newer choice.
    const selected = this.session.getBranch().findLast(entry => entry.type === "model_change") ?? model;
    return { thinkingLevel, model: selected && { provider: selected.provider, id: selected.modelId } };
  }

  /** Creation and Reload refresh this list, including which accounts are signed in. */
  private availableModel(selected: Pick<Model<Api>, "provider" | "id">) {
    return this.models.getAvailableSnapshot().find(model => model.provider === selected.provider && model.id === selected.id);
  }

  async chooseStartingModel(chosen: unknown, fresh: boolean, persistent: boolean): Promise<void> {
    const recorded = this.conversationChoice();
    if (recorded.model) {
      // A resident can open without a model. Never send her conversation to a different
      // account just because the one she used is missing from today's list.
      this.model = this.availableModel(recorded.model);
    } else {
      const provider = this.settings.getDefaultProvider(), modelId = this.settings.getDefaultModel();
      const fromSettings = provider === undefined || modelId === undefined ? undefined : this.models.getModel(provider, modelId);
      this.model = await resolvePiStartingModel(this.tagged ? this.workspace.model : chosen, this.models) ?? fromSettings ?? (await this.models.getAvailable())[0];
    }
    const level = (THINKING_LEVELS as readonly string[]).includes(recorded.thinkingLevel) && !fresh
      ? recorded.thinkingLevel as ThinkingLevel
      : this.settings.getDefaultThinkingLevel() as ThinkingLevel | undefined ?? "off";
    this.thinkingLevel = this.model === undefined ? level : clampThinkingLevel(this.model, level) as ThinkingLevel;
    if (this.model === undefined) this.diagnostics.push(recorded.model ? MODEL_UNAVAILABLE : "助手还没有可用的模型。请在这个 Work 的模型列表里选一个。");
    else if (fresh) {
      // A new conversation records what it starts with, so opening it again keeps the choice.
      this.session.appendModelChange(this.model.provider, this.model.id);
      this.session.appendThinkingLevelChange(this.thinkingLevel);
    }
    await this.engine.modelSelected();
    if (fresh) setPersistent(this.engine.persistent, persistent);
  }

  private modelState(): AgentModelState {
    return projectPiModelState(this.model, this.thinkingLevel, this.model === undefined ? ["off"] : getSupportedThinkingLevels(this.model), this.engine.persistent.status);
  }

  /** Record her choice for the next request, without changing the request in flight or Pi's defaults. */
  private async applyModelChoice(choice: PiModelChoice): Promise<void> {
    // The SDK keeps automatic setup in memory. An explicit choice must survive even a silent restart.
    if (!this.current.onDisk) this.desk.checkpoint(this.session, "selection");
    if (choice.key === "model") {
      const previous = this.model;
      this.model = choice.model;
      this.thinkingLevel = clampThinkingLevel(this.model, this.thinkingLevel);
      this.session.appendModelChange(this.model.provider, this.model.id);
      await this.engine.modelSelected(previous);
      void this.engine.handoff.refresh();
    } else {
      this.thinkingLevel = this.model === undefined ? choice.level : clampThinkingLevel(this.model, choice.level);
      this.session.appendThinkingLevelChange(this.thinkingLevel);
    }
  }
}

/** The conversation, its client history and its counts have the same lifetime. */
class AssistantConversation implements PiConversationSource {
  recordedWakeAt?: string;
  private durable = false;
  private countedThrough: string | undefined;
  private metricsValue: AgentSessionMetrics = {
    messages: { user: 0, assistant: 0, toolCalls: 0, toolResults: 0, total: 0 },
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  private lastUsageTokens: number | undefined;

  constructor(
    readonly session: SessionManager,
    readonly engine: AssistantSession,
    readonly recorder: SessionRecorder,
    readonly lifetime: AbortController,
    readonly projector: PiConversationProjector,
  ) {}

  get onDisk(): boolean {
    // Asked for with every event; a conversation once on disk stays there.
    if (!this.durable) {
      const file = this.session.getSessionFile();
      this.durable = file !== undefined && isDurableSessionFile(file);
    }
    return this.durable;
  }

  metrics(window: number | undefined): AgentSessionMetrics {
    // Asked for with every event: the conversation is walked only when it has grown.
    const leaf = this.session.getLeafId() ?? undefined;
    if (leaf !== this.countedThrough) {
      const entries = this.session.getBranch();
      const from = this.countedThrough === undefined ? 0 : entries.findIndex((entry) => entry.id === this.countedThrough) + 1;
      for (const entry of entries.slice(from)) this.count(entry);
      this.countedThrough = leaf;
    }
    return {
      ...structuredClone(this.metricsValue),
      ...(window === undefined || window <= 0 ? {} : {
        context: {
          tokens: this.lastUsageTokens ?? null,
          contextWindow: window,
          percent: this.lastUsageTokens === undefined ? null : Math.min(100, this.lastUsageTokens / window * 100),
        },
      }),
    };
  }

  private count(entry: SessionEntry): void {
    if (entry.type === "compaction") { this.lastUsageTokens = undefined; return; }
    if (entry.type !== "message") return;
    const message = entry.message;
    const counts = this.metricsValue.messages;
    if (message.role === "user") counts.user += 1;
    else if (message.role === "toolResult") counts.toolResults += 1;
    else if (message.role === "assistant") {
      counts.assistant += 1;
      counts.toolCalls += message.content.filter((block) => block.type === "toolCall").length;
      const usage = message.usage;
      const tokens = this.metricsValue.tokens;
      tokens.input += usage.input; tokens.output += usage.output; tokens.cacheRead += usage.cacheRead; tokens.cacheWrite += usage.cacheWrite;
      tokens.total += usage.totalTokens;
      this.metricsValue.cost += usage.cost.total;
      if (message.stopReason !== "error" && message.stopReason !== "aborted" && usage.totalTokens > 0) this.lastUsageTokens = usage.totalTokens;
    } else return;
    counts.total += 1;
  }

  getSessionId(): string { return this.session.getSessionId(); }
  getLeafId(): string | null { return this.session.getLeafId(); }
  getLeafEntry(): SessionEntry | undefined { return this.session.getLeafEntry(); }
  getBranch(): SessionEntry[] {
    // Exclude private recovery pointers and snapshots (which may still quote forgotten reports).
    // Show long conversations from the handover before the latest one; earlier text stays searchable.
    const branch = this.session.getBranch().filter(entry =>
      !(entry.type === "custom" && (entry.customType === ASSISTANT_SOURCE || entry.customType === WORKS_STATE_TYPE || entry.customType === PENDING_RECORDINGS))
      && !(entry.type === "custom_message" && entry.customType === ASSISTANT_STATUS_NOTE));
    let records = 0;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      if (branch[index]!.type === "compaction" && ++records === 2) return branch.slice(index);
    }
    return branch;
  }
}

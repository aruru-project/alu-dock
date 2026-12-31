import type {
  SettingDto,
  SettingKey,
  SettingUpdate,
} from "./config-projection.js";
import type { ConversationImageBody, ConversationRecordDto, ImagePathDto, SessionDto } from "./instance-dto.js";
import type { AttachmentDto } from "./instance-attachments.js";
import type {
  CommandCompletionsResult,
  CommandContentResult,
  CommandsResult,
  ControlRequest,
  ModelsResult,
  ResourcesResult,
  SessionsResult,
  ToolsResult,
} from "../control/protocol.js";
import type { ObservationNotification } from "./instance-observation.js";
import type { WorkMessage } from "./dock-tools.js";
import type { PublishedFileDto } from "./published-file.js";
import type { SourceFileIdentity } from "./source-file.js";

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

export interface AgentPromptOptions {
  streamingBehavior?: "steer" | "followUp";
  images?: ImagePathDto[];
  source?: "interactive" | "rpc" | "extension";
  preflightResult?: (success: boolean) => void;
}

export type AgentInputKind = "extension_command" | "prompt";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];

export interface PersistentCapability {
  overridesThinking: boolean;
}

export interface PersistentStatus extends PersistentCapability {
  enabled: boolean;
  deadline?: string;
  waitingUntil?: string;
}

export interface AgentModelInfo {
  persistent?: PersistentCapability;
  speedTiers?: import("./model-speed.js").ModelSpeedTier[];
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
}

export interface AgentModelState {
  persistent?: PersistentStatus;
  model: { provider: string; id: string } | undefined;
  thinkingLevel: ThinkingLevel;
  availableThinkingLevels: ThinkingLevel[];
}

/** Host-local notification of an already validated Worker state; never a wire event. */
export interface AgentModelStateObservation extends AgentEvent {
  type: "dock_model_state_observed";
  modelState: AgentModelState;
  runtimeGeneration: number;
}

export type AgentSessionInfo = SessionDto;

export interface AgentSessionMetrics {
  messages: { user: number; assistant: number; toolCalls: number; toolResults: number; total: number };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  context?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export type AgentHistoryEntry = ConversationRecordDto;

export class AgentConversationCursorError extends Error {
  constructor(message = "Conversation continuation is stale") {
    super(message);
    this.name = "AgentConversationCursorError";
  }
}

export class AgentInvalidTreeTargetError extends Error {
  constructor(message = "Session tree target is no longer available") {
    super(message);
    this.name = "AgentInvalidTreeTargetError";
  }
}

export type AgentConversationContentChunk = import("./instance-dto.js").ConversationContentChunkDto;

export interface AgentConversationHistoryEntry {
  entry: AgentHistoryEntry;
  contentRef: string;
  contentComplete: boolean;
  totalBlocks: number;
}

export interface AgentConversationHistoryPage {
  revision: string;
  entries: AgentConversationHistoryEntry[];
  hasEarlier: boolean;
  nextCursor?: string;
}

export interface AgentConversationContentPage {
  revision: string;
  contentRef: string;
  chunks: AgentConversationContentChunk[];
  complete: boolean;
  nextCursor?: string;
}

export type AgentConversationImageBody = ConversationImageBody;

export interface AgentProjectTrust {
  canonicalCwd: string;
  projectTrusted: boolean;
}

export interface AgentReplacementResult {
  cancelled: boolean;
}

export interface AgentForkResult extends AgentReplacementResult {
  selectedText?: string;
}

export interface AgentNavigateOptions {
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

export interface AgentNavigateResult {
  cancelled: boolean;
  aborted?: boolean;
  editorText?: string;
  leafId?: string;
  summaryCreated: boolean;
}

export interface AgentSessionTarget {
  canonicalCwd: string;
}

export interface AgentCompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
}

export type AgentCompactionFailureReason = "nothing_to_compact" | "already_compacted" | "cancelled" | "failed";

/** The same Work started answering before the engine could begin a reload. */
export class AgentReloadBusyError extends Error {
  constructor() {
    super("Work 正在回复或整理对话，请等它完成后再重新加载。");
    this.name = "AgentReloadBusyError";
  }
}

/** Definitive runtime evidence that a failed compaction appended no session entry. */
export class AgentCompactionKnownFailureError extends Error {
  constructor(
    readonly reason: AgentCompactionFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "AgentCompactionKnownFailureError";
  }
}

export interface ClearedAgentQueue {
  steering: string[];
  followUp: string[];
}

/** Agent rejected a delivery mode before gaining input custody. */
export class AgentInvalidDeliveryModeError extends Error {
  constructor(readonly mode: "prompt" | "steer" | "followUp", readonly running: boolean) {
    super(`Delivery mode ${mode} is invalid while the Agent is ${running ? "running" : "idle"}`);
    this.name = "AgentInvalidDeliveryModeError";
  }
}

/** Public queue validation failed before Pi gained custody of the text. */
export class AgentQueueRejectedBeforeEffectError extends Error {
  constructor(cause?: unknown) {
    super("Runtime rejected queued text before applying it");
    this.name = "AgentQueueRejectedBeforeEffectError";
    this.cause = cause;
  }
}

/** Pi queue custody was observed before the queue call failed. */
export class AgentQueueEffectUnknownError extends Error {
  constructor(cause?: unknown) {
    super("Runtime queue mutation may have taken effect");
    this.name = "AgentQueueEffectUnknownError";
    this.cause = cause;
  }
}

/** One read exceeded its deadline; this alone does not end the Worker's work. */
export class AgentQueryTimeoutError extends Error {
  constructor() {
    super("这次读取超时，Work 没有因此停止。请稍后重试。");
    this.name = "AgentQueryTimeoutError";
  }
}

/** Worker transport failed before the child acknowledged effectful custody. */
export class AgentUnavailableBeforeEffectError extends Error {
  constructor(message: string) { super(message); this.name = "AgentUnavailableBeforeEffectError"; }
}

/** A startup deadline is a known failure; the supervisor releases the process before reporting it. */
export class AgentStartupTimeoutError extends AgentUnavailableBeforeEffectError {
  constructor() {
    super("Work 启动超时，已停止本次启动。请在 Work 所在机器检查启动扩展和配置，处理后继续这个 Work；原会话保留。");
    this.name = "AgentStartupTimeoutError";
  }
}

/** Worker acknowledged an effectful call before transport/runtime loss. */
export class AgentMutationEffectUnknownError extends Error {
  constructor(message: string, cause?: unknown) { super(message); this.name = "AgentMutationEffectUnknownError"; this.cause = cause; }
}

export class AgentUnknownToolError extends Error {
  constructor(readonly toolName: string) {
    super(`Unknown tool: ${toolName}`);
    this.name = "AgentUnknownToolError";
  }
}

export class AgentPersistentUnsupportedError extends Error {
  constructor() {
    super("当前模型不支持持续模式。请改选支持的模型，或关闭持续模式再试。");
    this.name = "AgentPersistentUnsupportedError";
  }
}

export class AgentModelNotFoundError extends Error {
  constructor(readonly provider: string, readonly modelId: string) {
    super(`Pi model not found or unavailable: ${provider}/${modelId}`);
    this.name = "AgentModelNotFoundError";
  }
}

export class AgentInvalidSettingValueError extends Error {
  constructor(readonly setting: SettingKey) {
    super(`Pi setting ${setting} has an invalid effective value`);
    this.name = "AgentInvalidSettingValueError";
  }
}

/** JSON-safe projection of SettingsManager's buffered write failures. */
export class AgentSettingsWriteError extends Error {
  constructor(
    readonly setting: SettingKey | "model" | "thinking",
    readonly phase: "baseline" | "write",
    readonly mutationApplied: boolean,
    readonly errors: ReadonlyArray<{ scope: "global" | "project" | "unknown"; message: string }>,
  ) {
    const action = phase === "baseline"
      ? `Pre-existing settings errors blocked ${setting} update`
      : `Failed to persist ${setting} setting`;
    super(`${action}: ${errors.map((error) => `${error.scope}: ${error.message}`).join("; ") || "unknown settings error"}`);
    this.name = "AgentSettingsWriteError";
  }

  toJSON(): {
    name: string;
    setting: SettingKey | "model" | "thinking";
    phase: "baseline" | "write";
    mutationApplied: boolean;
    message: string;
    errors: ReadonlyArray<{ scope: "global" | "project" | "unknown"; message: string }>;
  } {
    return {
      name: this.name,
      setting: this.setting,
      phase: this.phase,
      mutationApplied: this.mutationApplied,
      message: this.message,
      errors: this.errors,
    };
  }
}

/**
 * Worker-produced Protocol V2 result bodies. The Worker adapter is the single
 * projection point; the Host only adds its own facts (instance snapshot,
 * instanceId, runtimeGeneration) and never rebuilds these DTOs.
 */
export type AgentToolProjection = Omit<ToolsResult, "instance">;
export type AgentModelListBody = Omit<ModelsResult, "instance">;
export type AgentSessionListBody = SessionsResult;
export type AgentCommandCatalogBody = CommandsResult;
export type AgentCommandContentBody = CommandContentResult;
export type AgentCommandCompletionsBody = CommandCompletionsResult;
export type AgentResourceProjectionBody = ResourcesResult;

export const AGENT_REQUEST_TYPES = [
  "command.submit", "command.abort", "queue.dequeue", "command.abort_restore_queue", "bash.run", "bash.abort",
  "model.list", "model.set", "thinking.set", "persistent.set",
  "tool.list", "tool.set_active", "settings.get", "settings.update",
  "resource.get", "command.catalog", "command.content", "command.complete", "session.history",
  "conversation.history", "conversation.content", "conversation.image", "session.list",
  "session.switch", "session.new", "session.name", "session.compact", "session.compaction.prompts",
  "session.reload", "session.tree", "session.navigate", "session.fork", "session.clone",
] as const satisfies readonly ControlRequest["type"][];
export type AgentRequestType = typeof AGENT_REQUEST_TYPES[number];

/** The business request is the canonical Protocol V2 request, not a Worker RPC mirror. */
export type AgentRequest = Extract<ControlRequest, { type: AgentRequestType }>;

/** This Work-owned parameter survives replacing the session inside its Worker. */
export function survivesSessionReplacement(request: AgentRequest): boolean {
  return request.type === "settings.update" && request.params.update.key === "modelSpeed";
}

/** Reload and reopening the very same session keep its inbox. A file copy
 * can have the same session ID, and a replaced file can have the same path. */
export function keepsConversationInbox(
  reason: unknown,
  previous: Pick<AgentWorkerState, "sessionFile" | "sessionId">,
  current: Pick<AgentWorkerState, "sessionFile" | "sessionId">,
): boolean {
  return (reason === "reload" || (reason === "resume" && previous.sessionFile !== undefined))
    && previous.sessionFile === current.sessionFile && previous.sessionId === current.sessionId;
}

/** Private source facts; file bytes are read by the owning Host, never by the Worker. */
export type AgentFileSource =
  | { kind: "published"; file: PublishedFileDto; source: SourceFileIdentity }
  | { kind: "resource"; path: string };

/** Process-only controls which have no external business meaning. */
export type AgentWorkerControl =
  | { type: "activate" }
  | { type: "resolve_session_target"; sessionFile: string }
  | { type: "resolve_file_source"; kind: AgentFileSource["kind"]; ref: string }
  | { type: "wait_for_idle" }
  | { type: "observation_delivery"; notification: ObservationNotification }
  /** A message from this Work's parent or child Work, or Dock's notice about a child Work. */
  | { type: "work_message"; message: WorkMessage }
  /** The same local child has a new public address; keep existing waits, not an alias. */
  | { type: "child_address_changed"; previousId: string; id: string }
  /** Resolve an uncertain delivery or a retired child. Neither is new input. */
  | { type: "child_receipts_checked"; id: string; handed?: number; retired?: true }
  /** Copy the conversation so far into a new session for a child working in `cwd`; returns its file. */
  | { type: "branch_for_child"; cwd: string }
  | { type: "dispose" };

/** Minimal current-generation metadata needed by Host authority and snapshots. */
export interface AgentWorkerState {
  sessionId: string;
  sessionFile?: string;
  durableSessionFile?: string;
  isStreaming: boolean;
  /** Busy, but extensions still prepare the run before its first request (Pi 1.2+). */
  isPreparing?: boolean;
  /** Owner observation only: Work mail still waiting to join the conversation, not user Queue input. */
  hasPendingMail?: boolean;
  /** This turn is handling delegated work, not just a question from the user. */
  workingForParent?: true;
  isCompacting: boolean;
  gitBranch?: string;
  modelState: AgentModelState;
  metrics: AgentSessionMetrics;
  extensionCommands: string[];
}

/** Host-resolved facts carried only on the private invoke envelope. */
export type AgentInvokeContext =
  | { type: "session_switch"; canonicalCwd: string; projectTrusted: boolean }
  /** Presence means replace the config, including replacing it with no config. */
  | { type: "session_reload"; workerConfig?: import("./json-value.js").JsonObject; attachments?: never }
  | { type: "command"; attachments?: AttachmentDto[]; queueAvailable: boolean }
  | { type: "defer_to_host"; attachments?: AttachmentDto[]; queueAvailable: boolean }
  /** A handover must keep the time the Host accepted this input, not the time it drained the queue. */
  | { type: "force_queue" | "host_queue"; acceptedAtMs: number; attachments?: AttachmentDto[] };

/**
 * How the Agent took a submission. `handled` means an extension input hook took it
 * over: it never becomes a message, a queue item or a run. Host custody reported
 * for a submission the Host did not defer means the Agent is finishing a run and
 * takes input again only after its run settles.
 */
export type AgentCommandPreflightResult =
  | { success: false }
  | { success: true; inputKind: "prompt"; delivery: "prompt" | "steer" | "followUp"; custody: "runtime"; handled?: true }
  | { success: true; inputKind: "extension_command"; delivery: "prompt"; custody: "runtime" }
  | { success: true; inputKind: "prompt"; delivery: "steer" | "followUp"; custody: "host" };

export interface AgentInvokeOptions {
  preflightResult?: (result: AgentCommandPreflightResult) => void;
  context?: AgentInvokeContext;
}

export interface AgentCleanupResult {
  cleanupErrors: string[];
}

/** One generic Host-to-Worker connection; Agent methods and objects remain in the Worker. */
export interface AgentWorkerConnection {
  state(): AgentWorkerState;
  invoke(request: AgentRequest, options?: AgentInvokeOptions): Promise<unknown>;
  control(request: AgentWorkerControl): Promise<unknown>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  /**
   * Adapter-owned graceful cleanup with supervisor hard-stop fallback. Resolving
   * also settles or rejects outstanding invokes so terminal admission cannot
   * remain hostage to an Agent input hook.
   */
  dispose(): Promise<AgentCleanupResult>;
}

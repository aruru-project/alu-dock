import { MAX_CHILD_MODELS, MAX_MODEL_ID_CHARS, MAX_MODEL_PROVIDER_CHARS, type ModelRef, type SystemCatalogResult, type SystemCatalogCursor, type ResourceContentResult } from "../control/protocol.js";
import type { MeetingToolCall, MeetingToolResult, MeetingTurn } from "./meeting.js";
import type { ThinkingLevel } from "./agent-worker.js";
import type { ModelSpeedSelection } from "./model-speed.js";
import type { SettingDto } from "./config-projection.js";
import type { DeliverableDto } from "./instance-deliverables.js";
import type { MachineDto } from "./machine-dto.js";
import type {
  ObservationDeliverySink,
  ObservationRequest,
  ObservationResult,
  ObservedInstanceStatus,
} from "./instance-observation.js";

export const MAX_DOCK_TOOL_TARGET_CHARS = 256;
export const MAX_DOCK_TOOL_CWD_CHARS = 16_384;
export const MAX_DOCK_TOOL_NAME_CHARS = 256;
export { MAX_DOCK_TOOL_MESSAGE_CHARS } from "../control/protocol.js";

/** Both Dock hosts allocate UUIDs. If the named Work disappears, its full
 * address must never be reinterpreted as another Work's name or key. */
export function isDockWorkId(selector: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(selector);
}

/** The resident assistant delegates engineering work independently of her chat thinking level (#671). */
export const ASSISTANT_CHILD_THINKING_LEVEL: ThinkingLevel = "high";
/**
 * The user's list of models shown to Agents for child Works: a short hand-picked list, not a catalog.
 * It only names models; a note on when to use one would be followed as a rule (user decision 2026-11-04).
 */
export const MAX_CHILD_MODEL_PROBLEM_CHARS = 1_024;

/** The user's list as this machine's Host read it; `problem` explains a file it could not use. */
export interface ChildModelList {
  models: ModelRef[];
  problem?: string;
}

/** Shared by the Host's file reader and the Worker boundary; throws a message naming the bad entry. */
export function parseChildModelEntries(input: unknown): ModelRef[] {
  if (!Array.isArray(input)) throw new Error('"models" must be a list');
  if (input.length > MAX_CHILD_MODELS) throw new Error(`"models" can list at most ${MAX_CHILD_MODELS} models`);
  return input.map((item, index) => {
    const entry = item as Record<string, unknown> | null;
    const valid = entry !== null && typeof entry === "object" && !Array.isArray(entry)
      && Object.keys(entry).every((key) => key === "provider" || key === "id")
      && typeof entry.provider === "string" && entry.provider.length > 0 && entry.provider.length <= MAX_MODEL_PROVIDER_CHARS
      && typeof entry.id === "string" && entry.id.length > 0 && entry.id.length <= MAX_MODEL_ID_CHARS;
    if (!valid) throw new Error(`entry ${index + 1} must be {"provider": "…", "id": "…"}`);
    return { provider: entry.provider as string, id: entry.id as string };
  });
}

/** The private delivery corresponding to this creation. Never grants a client prompt task status. */
export function childTaskOperation(creationOperationId: string): string { return `task:${creationOperationId}`; }

/** Who sent a Work message, as its recipient knows them. */
export interface WorkMessageSender {
  relation: "parent" | "child" | "peer";
  /** The sender's ID as the recipient's own Dock tools name it. */
  id: string;
  name: string;
}

/** How a child Work that still owed its parent a result stopped. */
export type ChildStopReason = "ended" | "aborted" | "failed" | "stopped" | "crashed";
/** The most of a stopped child Work's last reply (or its error) its parent's notice quotes. */
export const MAX_CHILD_LAST_WORDS_CHARS = 16_000;
const LAST_WORDS_SHORTENED = "\n[…shortened]";

/** What a notice quotes of a stopped child Work's text, at most MAX_CHILD_LAST_WORDS_CHARS. */
export function shortenLastWords(text: string): string {
  if (text.length <= MAX_CHILD_LAST_WORDS_CHARS) return text;
  let end = MAX_CHILD_LAST_WORDS_CHARS - LAST_WORDS_SHORTENED.length;
  const high = text.charCodeAt(end - 1);
  if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}${LAST_WORDS_SHORTENED}`;
}

/** A Host-attributed message between Works, never user input. */
export type WorkMessage =
  /**
   * `done` marks a child Work's final result for the work it was handed. A parent's messages to one child
   * Work carry `number`, counted from 1 (its task counts as 0), so its final result can say which of them
   * it answered: `settlesThrough`. `task` marks the assignment sent at creation, `delivery` is a peer’s timing choice.
   * Only the Host adds a meeting turn or cancels a specific ticket; neither is a tool's send argument.
   */
  | { type: "message"; from: WorkMessageSender; text: string; task?: true; delivery?: "followUp" | "steer" | "auto"; done?: true; number?: number; settlesThrough?: number; meeting?: MeetingTurn; meetingInterrupt?: string }
  /** Dock's notice that a child Work stopped while it still owed this Work a result, for the messages handed to it through `settlesThrough`. */
  | { type: "child_stopped"; from: WorkMessageSender; reason: ChildStopReason; error?: string; lastWords?: string; settlesThrough?: number };

export type DockToolsRequest =
  | ObservationRequest
  | { type: "meeting"; operationId: string; call: MeetingToolCall; sourceGeneration?: number; sourceSession?: string }
  | { type: "machines" }
  | { type: "models" }
  | { type: "persistent"; operationId: string; target?: string; enabled?: boolean }
  | { type: "speed"; operationId: string; target?: string; selection?: ModelSpeedSelection | null }
  /** `machine` is the resident assistant's alone: only her child Works may run on another Machine than their parent. */
  | { type: "spawn"; operationId: string; task: string; name: string; cwd?: string; createDirectory?: boolean; machine?: string; model?: ModelRef; persistent?: boolean; thinkingLevel?: ThinkingLevel; allowedTools?: string[]; withContext?: boolean; sessionFile?: string }
  | { type: "interrupt" | "stop"; operationId: string; target: string }
  | { type: "deliver"; path: string }
  | { type: "system"; cwd: string; machine?: string; id?: string; cursor?: SystemCatalogCursor; offset?: number; revision?: string }
  /** `assistant` is only accepted from older callers so they receive a clear refusal: Main already keeps one assistant. */
  | { type: "create"; operationId: string; cwd: string; task?: string; createDirectory?: boolean; name?: string; machine?: string; systemId?: string; saveDefault?: boolean; model?: ModelRef; persistent?: boolean; assistant?: true }
  /**
   * A child Work omits target to message its parent, and `done` says whether this is its final result;
   * `readThrough` is the number of the parent's last message it had read, so a newer one is still owed.
   * A lead child Work names one of its own child Works with target.
   */
  | { type: "send"; operationId: string; target?: string; message: string; delivery?: "followUp" | "steer"; done?: boolean; readThrough?: number }
  /**
   * A child Work's turn ended without its last call reaching its parent. Dock tells the parent if a result is
   * still owed; `readThrough` is the number of the parent's last message that turn had read.
   */
  | { type: "unreported_stop"; reason: Extract<ChildStopReason, "ended" | "aborted" | "failed">; error?: string; lastWords?: string; readThrough?: number };

/** What the resident assistant on Main asks of her own child Work on a SubHost, through Main (card #676). */
export type MainParentRequest = Extract<DockToolsRequest, { type: "send" | "interrupt" | "stop" }>;

/** What the Host creates for dock_create, plus what dock_spawn chooses for a child. */
export type DockCreateInput = Extract<DockToolsRequest, { type: "create" }> & {
  thinkingLevel?: ThinkingLevel;
  child?: DockChildSelection;
};

/** The Dock tool that starts a child Work. A child Work granted it may become a lead (card #674). */
export const DOCK_SPAWN_TOOL = "dock_spawn";
/** Every child Work can report to its parent with this tool, whatever else its parent allowed. */
export const DOCK_REPORT_TOOL = "dock_send";

/**
 * What a child Work may do besides reporting to its parent (card #674). A lead starts child Works of its
 * own: no Work above it does the work itself, as when the resident assistant hands work out. A helper
 * works for a Work that does, and starts none.
 */
export type ChildRole = "helper" | "lead";

/** A child belongs to a Work on the same Host that may start child Works; its tools never exceed what the parent named. */
export interface DockChildSelection {
  parentId: string;
  allowedTools?: string[];
  /** Start from a copy of the parent's conversation so far instead of an empty one. */
  withParentContext?: boolean;
  /** Start a new Pi conversation from this file on the child's machine. */
  sessionFile?: string;
}

/**
 * What starts a child's Worker; the Registry has already turned `withParentContext` into its session file,
 * applied its parent's tool ceiling to `allowedTools` and decided its role.
 */
export type DockChildStart = Omit<DockChildSelection, "withParentContext" | "sessionFile"> & { role: ChildRole };

export type DockToolsResult =
  | ObservationResult
  | { type: "meeting"; result: MeetingToolResult }
  | ({ type: "models" } & ChildModelList)
  | { type: "speed"; setting: SettingDto }
  | { type: "persistent"; instance: ObservedInstanceStatus }
  | { type: "spawn"; instance: ObservedInstanceStatus; taskStatus: "accepted" | "failed"; error?: string }
  /**
   * On a parent's own child Work, `settlesThrough` is the number of the parent's messages it took back by this
   * (card #674): one still on its way when it was taken back stays settled, one sent after it does not.
   */
  | { type: "interrupt"; instance: ObservedInstanceStatus; settlesThrough?: number }
  | { type: "stop"; instance: ObservedInstanceStatus; settlesThrough?: number }
  /** `currentHostId` is the source Work's own Machine; only the source Host adds it. */
  | { type: "machines"; machines: MachineDto[]; currentHostId?: string }
  | { type: "deliver"; deliverable: DeliverableDto }
  | { type: "system_catalog"; result: SystemCatalogResult }
  | { type: "system_content"; result: ResourceContentResult }
  | { type: "create"; instance: ObservedInstanceStatus; defaultSaved?: boolean; taskStatus?: "accepted" | "failed"; error?: string }
  /** The recipient's Worker has taken the message. It chooses when to read it; this is not a user Queue receipt. */
  | { type: "work_message"; to: "peer"; target: ObservedInstanceStatus; acceptedAt: string }
  /** A child Work learns only that its message reached its parent, nothing of the parent's state. */
  | { type: "work_message"; to: "parent"; acceptedAt: string; done?: true; unconfirmed?: never }
  | { type: "work_message"; to: "parent"; unconfirmed: true; done?: never; acceptedAt?: never }
  /** `number` is the message's number for this child Work; its final result says which numbers it answered. */
  | { type: "work_message"; to: "child"; target: ObservedInstanceStatus; acceptedAt: string; number: number }
  | { type: "unreported_stop"; notified: boolean };

export interface DockToolsHostPort {
  dockToolsEnabled(sourceInstanceId: string): boolean;
  configureDockTools(sourceInstanceId: string, enabled: boolean, operationId: string): Promise<{ enabled: boolean }>;
  invokeDockTool(sourceInstanceId: string, request: DockToolsRequest): Promise<DockToolsResult>;
  attachObservationSink(sourceInstanceId: string, sink: ObservationDeliverySink): () => void;
}

/**
 * The Host a Work runs on, which also runs its child Works. It answers what passes between a Work and
 * its own child Works itself, so those messages need neither Main nor a SubHost's link to it.
 */
export interface LocalDockToolsHostPort extends DockToolsHostPort {
  /** A child's name or ID prefix can also identify a top-level Work on another machine. */
  localToolRoute(sourceInstanceId: string, request: DockToolsRequest): "local" | "main" | { selector: string; childId: string; runtimeGeneration: number };
  /** A SubHost learns the ID Main gave a child Work created here through Main, so its parent can name it by that ID. */
  noteSpawnedChild(sourceInstanceId: string, spawnOperationId: string, result: DockToolsResult): Promise<void>;
}

/** Main or the source Host has already identified both Works. Only peer messages and initial tasks use this route. */
export interface WorkDelivery {
  operationId: string;
  instanceId: string;
  message: Extract<WorkMessage, { type: "message" }>;
}

export type WorkDeliveryReceipt = Extract<DockToolsResult, { to: "peer" | "child" }>;

export interface DockToolsMutationPort {
  meeting?(sourceId: string, request: Extract<DockToolsRequest, { type: "meeting" }>): Promise<Extract<DockToolsResult, { type: "meeting" }>>;
  sourceOff?(sourceId: string): void;
  checkPeer?(sourceId: string, targetId: string, reading: boolean): void;
  /** This machine's list of models for child Works. */
  childModels(): Promise<ChildModelList>;
  setPersistent(instanceId: string, enabled: boolean, operationId: string, expectedRuntimeGeneration: number): Promise<ObservedInstanceStatus>;
  speed?(instanceId: string, operationId: string, selection?: ModelSpeedSelection | null): Promise<SettingDto>;
  interrupt(instanceId: string, operationId: string): Promise<ObservedInstanceStatus>;
  stop(instanceId: string, operationId: string): Promise<ObservedInstanceStatus>;
  create(input: DockCreateInput): Promise<DockToolsResult>;
  system(input: Extract<DockToolsRequest, { type: "system" }>): Promise<DockToolsResult>;
  send(input: WorkDelivery): Promise<WorkDeliveryReceipt>;
}

/**
 * The Host a Work runs on marks that Work's Machine in Main's list. Main's answer to a SubHost never
 * carries the mark, so a SubHost of an earlier release still accepts it.
 */
export function withCurrentMachine(result: DockToolsResult, hostId: string | undefined): DockToolsResult {
  if (result.type !== "machines" || hostId === undefined || !result.machines.some((machine) => machine.hostId === hostId)) return result;
  return { ...result, currentHostId: hostId };
}

export type { ObservationDeliverySink };


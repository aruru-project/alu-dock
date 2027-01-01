import { DEFAULT_ASSISTANT_KEY, parseAssistantKey } from "./assistant.js";
import { MAX_INSTANCE_KEY_CHARS } from "./instance-display-name.js";
import { parseWorkProgress, type WorkProgress } from "./work-progress.js";
import type { InstanceExecution, InstanceLifecycle, LastRunResult } from "./managed-instance.js";
import type { ChildRole } from "./dock-tools.js";
import { parseAllowedTools } from "./worker-tool-policy.js";
import type { AgentProjectTrust, ThinkingLevel } from "./agent-worker.js";
import { isNativeAbsoluteLocalPath } from "./local-path.js";
import type { JsonObject } from "./json-value.js";
import { cloneWorkerConfig } from "./worker-config.js";
import { parseModelSpeedSelection, type ModelSpeedSelection } from "./model-speed.js";

export type CatalogMutationEffect = "pre_effect" | "post_effect" | "rollback_contained";

export interface CatalogMutationContext {
  kind: string;
  effect: CatalogMutationEffect;
  operationId?: string;
  instanceId?: string;
}

export interface CatalogReplacementIntent {
  operationId: string;
  kind: "new" | "switch" | "fork" | "clone" | "reload";
  previousSessionFile?: string;
  requestedSessionFile?: string;
  requestedProjectTrust?: AgentProjectTrust;
  requestedEntryId?: string;
  startedAt: string;
}

export interface CatalogLastKnownState {
  lifecycle: "active" | "stopping";
  execution: "idle" | "running" | "failed";
  activeCommandId?: string;
  pendingCount: number;
}

export interface CatalogInterruption {
  reason: "host_crash" | "host_shutdown" | "replacement_failed";
  at: string;
}

/** Interrupted children and the default assistant keep their file; other top-level Works permit “Open as new”. */
export function reservesSessionFile(work: Pick<CatalogInstanceRecord, "lifecycle" | "parentId" | "assistant">): boolean {
  return work.assistant === true || work.lifecycle === "active" || work.lifecycle === "stopping"
    || (work.parentId !== undefined && work.lifecycle !== "stopped");
}

export const MAX_CATALOG_LAST_ERROR_CHARS = 2_048;

export interface CatalogInstanceRecord {
  /** The Work that started this child (possibly a lead child Work itself). */
  parentId?: string;
  /** SubHost only: the IDs in the parent's conversation when Main created its child. */
  mainIdentity?: { child: string; parent?: string };
  /** The role and tool ceiling actually granted at creation; absent on older child records. */
  childGrant?: { role: ChildRole; allowedTools?: string[]; mainParent?: true };
  /** Parent-message numbers only; the Worker owns the words in its session. */
  workProgress?: WorkProgress;
  /** Pre-registration assistants (including legacy keyed Works) belong to the default migration.
   * Only Main's explicit registration binds an instance key to an assistant workspace. */
  assistant?: true | "registered";
  id: string;
  creationOperationId: string;
  key?: string;
  name?: string;
  cwd: string;
  /** This Work's decision for this canonical cwd, not a directory-wide grant. Absent on legacy records. */
  projectTrusted?: boolean;
  lifecycle: InstanceLifecycle;
  execution: InstanceExecution;
  lastRun: LastRunResult;
  /** Catalog-only marker: legacy default-off policy has been migrated once. */
  collaborationVersion?: 1;
  /** Durable switch that advertises Agent-facing Dock tools to this instance. */
  dockToolsEnabled?: boolean;
  /** Opaque, adapter-owned Worker creation input. */
  workerConfig?: JsonObject;
  /** Explicit Work choice; absent children follow their parent. */
  modelSpeed?: ModelSpeedSelection;
  executionChangedAt?: string;
  runStartedAt?: string;
  runtimeGeneration: number;
  ownerHostEpoch?: string;
  piSessionId: string;
  sessionFile?: string;
  model?: { provider: string; id: string };
  thinkingLevel?: ThinkingLevel;
  activeCommandId?: string;
  admissionPending: boolean;
  admissionOperationId?: string;
  pendingCount: number;
  replacement?: CatalogReplacementIntent;
  recoverySessionFile?: string;
  lastKnown?: CatalogLastKnownState;
  interruption?: CatalogInterruption;
  stopRequestedAt?: string;
  shutdownRequestedAt?: string;
  ownerReleaseUnconfirmed?: true;
  /** Bounded Agent/runtime error content. Rendering surfaces own presentation escaping. */
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogProjection {
  schemaVersion: 1;
  revision: number;
  lastHostEpoch: string;
  instances: CatalogInstanceRecord[];
}

export interface CatalogCommitPort {
  commit(candidate: Readonly<CatalogProjection>, context: Readonly<CatalogMutationContext>): Promise<void>;
}

export interface CatalogStore extends CatalogCommitPort {
  readonly path: string;
  load(): Promise<CatalogProjection | undefined>;
}

export interface InstanceCatalogMutationPort {
  assertWritable(): void;
  commit(record: CatalogInstanceRecord, context: CatalogMutationContext): Promise<void>;
  retire(context: CatalogMutationContext): Promise<void>;
}

export class CatalogWriteError extends Error {
  constructor(readonly context: CatalogMutationContext, cause?: unknown) {
    super(context.effect === "rollback_contained"
      ? `Catalog commit failed while publishing ${context.kind}; the candidate was not published`
      : `Catalog commit failed before ${context.kind} runtime effects`);
    this.name = "CatalogWriteError";
    this.cause = cause;
  }
}

export class CatalogEffectUnknownError extends Error {
  readonly queryHint = "Query host.info and the instance snapshot before any retry";

  constructor(readonly context: CatalogMutationContext, cause?: unknown) {
    const operation = context.operationId ?? "runtime-internal";
    super(`Catalog commit failed after ${context.kind} may have taken effect for operation ${operation}`);
    this.name = "CatalogEffectUnknownError";
    this.cause = cause;
  }
}

export class MutationFaultedError extends Error {
  constructor() {
    super("Alu Dock catalog is mutation-faulted and accepts read-only requests only");
    this.name = "MutationFaultedError";
  }
}

export class CatalogCorruptError extends Error {
  readonly code = "catalog_corrupt";

  constructor(readonly path: string, message: string, cause?: unknown) {
    super(`Catalog validation failed at ${path}: ${message}`);
    this.name = "CatalogCorruptError";
    this.cause = cause;
  }
}

export function validateInstanceStateInvariant(value: {
  lifecycle: InstanceLifecycle;
  execution: InstanceExecution;
  compacting?: boolean;
  ownerHostEpoch?: string;
  pendingCount: number;
  activeCommandId?: string;
  admissionPending?: boolean;
  admissionOperationId?: string;
}): void {
  if (!["active", "stopping", "stopped", "host_lost", "runtime_error"].includes(value.lifecycle)) throw new Error("Instance lifecycle is invalid");
  if (!["idle", "running", "failed", "unavailable"].includes(value.execution)) throw new Error("Instance execution is invalid");
  if (!Number.isSafeInteger(value.pendingCount) || value.pendingCount < 0) throw new Error("Instance pending count must be a non-negative integer");
  const terminal = value.lifecycle === "stopped" || value.lifecycle === "host_lost" || value.lifecycle === "runtime_error";
  if (terminal !== (value.execution === "unavailable")) throw new Error("Instance lifecycle/execution invariant failed");
  if ((value.lifecycle === "active" || value.lifecycle === "stopping") !== (value.ownerHostEpoch !== undefined)) throw new Error("Instance owner Host epoch invariant failed");
  if (terminal && (value.pendingCount !== 0 || value.activeCommandId !== undefined || value.admissionPending || value.admissionOperationId !== undefined)) throw new Error("Unavailable instance retains active catalog facts");
  if (value.activeCommandId !== undefined && value.execution !== "running") throw new Error("Active command requires running execution");
  if (value.compacting && value.execution !== "running") throw new Error("Active compaction requires running execution");
  if (value.admissionPending && ((value.lifecycle !== "active" && value.lifecycle !== "stopping") || value.admissionOperationId === undefined)) throw new Error("Admission intent is incomplete");
  if (!value.admissionPending && value.admissionOperationId !== undefined) throw new Error("Admission operation exists without an intent");
}

export function catalogAssistantKey(record: Pick<CatalogInstanceRecord, "assistant" | "key">): string | undefined {
  return record.assistant === "registered" ? record.key : record.assistant ? DEFAULT_ASSISTANT_KEY : undefined;
}

export function validateCatalogRecord(record: CatalogInstanceRecord): void {
  requiredBoundedText(record.id, 128, "Catalog instance ID");
  requiredBoundedText(record.creationOperationId, 128, "Catalog creation operation ID");
  if (record.key !== undefined) validateInstanceKey(record.key);
  absolutePath(record.cwd, "Catalog cwd");
  if (record.projectTrusted !== undefined && typeof record.projectTrusted !== "boolean") throw new Error("Catalog project trust must be boolean");
  requiredBoundedText(record.piSessionId, 128, "Catalog Pi session ID");
  if (record.name !== undefined) requiredBoundedText(record.name, 256, "Catalog instance name");
  if (record.ownerHostEpoch !== undefined) requiredBoundedText(record.ownerHostEpoch, 128, "Catalog owner Host epoch");
  if (record.sessionFile !== undefined) absolutePath(record.sessionFile, "Catalog session file");
  if (record.model !== undefined) {
    requiredBoundedText(record.model.provider, 256, "Catalog model provider");
    requiredBoundedText(record.model.id, 512, "Catalog model ID");
  }
  if (record.thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(record.thinkingLevel)) {
    throw new Error("Catalog thinking level is invalid");
  }
  if (record.activeCommandId !== undefined) requiredBoundedText(record.activeCommandId, 128, "Catalog active command ID");
  if (record.admissionOperationId !== undefined) requiredBoundedText(record.admissionOperationId, 128, "Catalog admission operation ID");
  if (!["never", "succeeded", "failed", "aborted", "interrupted"].includes(record.lastRun)) throw new Error("Catalog last-run result is invalid");
  if (!Number.isSafeInteger(record.runtimeGeneration) || record.runtimeGeneration < 1) throw new Error("Catalog runtime generation must be positive");
  if (record.collaborationVersion !== undefined && record.collaborationVersion !== 1) throw new Error("Catalog collaboration version is unsupported");
  if (record.dockToolsEnabled !== undefined && typeof record.dockToolsEnabled !== "boolean") throw new Error("Catalog Dock tools switch must be boolean");
  if (record.parentId !== undefined) requiredBoundedText(record.parentId, 128, "Catalog parent ID");
  if (record.childGrant !== undefined) {
    if (record.parentId === undefined || !["lead", "helper"].includes(record.childGrant.role)) throw new Error("Catalog child grant needs a parent and role");
    if (record.childGrant.mainParent !== undefined && record.childGrant.mainParent !== true) throw new Error("Catalog Main parent mark must be true when present");
    if (record.childGrant.allowedTools !== undefined) parseAllowedTools(record.childGrant.allowedTools);
  }
  if (record.workProgress !== undefined) {
    if (!record.parentId) throw new Error("Only a child Work has parent-message progress");
    parseWorkProgress(record.workProgress);
  }
  if (record.assistant === "registered") {
    if (parseAssistantKey(record.key) === DEFAULT_ASSISTANT_KEY) throw new Error("Main owns the default assistant");
  } else if (record.assistant !== undefined && record.assistant !== true) throw new Error("Invalid catalog assistant role");
  if (record.mainIdentity !== undefined) {
    if (record.parentId === undefined) throw new Error("Only a child Work has a parent-facing identity");
    requiredBoundedText(record.mainIdentity.child, 128, "Child ID on Main");
    if (record.mainIdentity.parent !== undefined) requiredBoundedText(record.mainIdentity.parent, 128, "Parent ID on Main");
  }
  if (record.assistant && record.parentId !== undefined) throw new Error("A child Work cannot be the assistant");
  if (record.workerConfig !== undefined) cloneWorkerConfig(record.workerConfig, "Catalog Worker configuration");
  if (record.modelSpeed !== undefined) parseModelSpeedSelection(record.modelSpeed);
  timestamp(record.createdAt, "Catalog createdAt");
  timestamp(record.updatedAt, "Catalog updatedAt");
  if (record.executionChangedAt !== undefined) timestamp(record.executionChangedAt, "Catalog executionChangedAt");
  if (record.runStartedAt !== undefined) timestamp(record.runStartedAt, "Catalog runStartedAt");
  if (record.executionChangedAt !== undefined && record.execution === "running" && record.runStartedAt === undefined) throw new Error("Running catalog instance requires runStartedAt");
  if (record.execution !== "running" && record.runStartedAt !== undefined) throw new Error("Non-running catalog instance cannot retain runStartedAt");
  if (record.updatedAt < record.createdAt) throw new Error("Catalog updatedAt precedes createdAt");
  validateInstanceStateInvariant(record);
  if (record.replacement) {
    if (record.lifecycle !== "active") throw new Error("Replacement intent requires an active instance");
    requiredBoundedText(record.replacement.operationId, 128, "Replacement operation ID");
    if (!["new", "switch", "fork", "clone", "reload"].includes(record.replacement.kind)) throw new Error("Replacement intent kind is invalid");
    timestamp(record.replacement.startedAt, "Replacement startedAt");
    if (record.replacement.previousSessionFile !== undefined) absolutePath(record.replacement.previousSessionFile, "Replacement previous session file");
    if (record.replacement.requestedSessionFile !== undefined) absolutePath(record.replacement.requestedSessionFile, "Replacement requested session file");
    if (record.replacement.requestedEntryId !== undefined) requiredBoundedText(record.replacement.requestedEntryId, 128, "Replacement requested entry ID");
    if (record.replacement.requestedProjectTrust !== undefined) {
      if (record.replacement.kind !== "switch") throw new Error("Only switch replacement may request project trust");
      absolutePath(record.replacement.requestedProjectTrust.canonicalCwd, "Replacement project trust cwd");
      if (typeof record.replacement.requestedProjectTrust.projectTrusted !== "boolean") throw new Error("Replacement project trust must be boolean");
    }
    if (record.replacement.kind === "switch" && record.replacement.requestedSessionFile === undefined) throw new Error("Switch replacement requires a requested session file");
    if ((record.replacement.kind === "fork" || record.replacement.kind === "clone") && record.replacement.requestedEntryId === undefined) throw new Error("Fork/clone replacement requires a requested entry ID");
    if (record.replacement.kind !== "switch" && record.replacement.requestedSessionFile !== undefined) throw new Error("Only switch replacement may request a session file");
    if (record.replacement.kind !== "fork" && record.replacement.kind !== "clone" && record.replacement.requestedEntryId !== undefined) throw new Error("Only fork/clone replacement may request an entry ID");
  }
  if (record.replacement && record.recoverySessionFile) throw new Error("Replacement intent cannot also expose a recovery session");
  if (record.recoverySessionFile !== undefined) {
    absolutePath(record.recoverySessionFile, "Catalog recovery session file");
    const liveWithDeferredFile = (record.lifecycle === "active" || record.lifecycle === "stopping") && record.sessionFile === undefined;
    if (!liveWithDeferredFile && record.lifecycle !== "runtime_error" && record.lifecycle !== "host_lost") {
      throw new Error("Recovery session requires a deferred live session file or unavailable recoverable lifecycle");
    }
  }
  if (record.lastKnown) {
    if (record.lifecycle !== "host_lost" && record.lifecycle !== "runtime_error") throw new Error("Last-known state requires an unavailable recoverable lifecycle");
    if (!["active", "stopping"].includes(record.lastKnown.lifecycle)) throw new Error("Last-known lifecycle is invalid");
    if (!["idle", "running", "failed"].includes(record.lastKnown.execution)) throw new Error("Last-known execution is invalid");
    if (!Number.isSafeInteger(record.lastKnown.pendingCount) || record.lastKnown.pendingCount < 0) throw new Error("Last-known pending count must be non-negative");
    if (record.lastKnown.activeCommandId !== undefined) {
      requiredBoundedText(record.lastKnown.activeCommandId, 128, "Last-known command ID");
      if (record.lastKnown.execution !== "running") throw new Error("Last-known active command requires running execution");
    }
  }
  if (record.interruption) {
    if (record.lifecycle !== "host_lost" && record.lifecycle !== "runtime_error") throw new Error("Interruption metadata requires an unavailable recoverable lifecycle");
    if (!["host_crash", "host_shutdown", "replacement_failed"].includes(record.interruption.reason)) throw new Error("Interruption reason is invalid");
    timestamp(record.interruption.at, "Interruption timestamp");
  }
  if (record.stopRequestedAt !== undefined) {
    if (record.lifecycle !== "stopping" && record.lifecycle !== "stopped") throw new Error("Stop intent requires a stopping or stopped lifecycle");
    timestamp(record.stopRequestedAt, "Stop intent timestamp");
  }
  if (record.shutdownRequestedAt !== undefined) {
    if (record.lifecycle !== "active" && record.lifecycle !== "stopping") throw new Error("Shutdown intent requires a live lifecycle");
    timestamp(record.shutdownRequestedAt, "Shutdown intent timestamp");
  }
  if (record.stopRequestedAt !== undefined && record.shutdownRequestedAt !== undefined) throw new Error("Stop and Host-shutdown intents are mutually exclusive");
  if (record.ownerReleaseUnconfirmed !== undefined && (record.ownerReleaseUnconfirmed !== true || record.lifecycle !== "runtime_error")) {
    throw new Error("Unconfirmed owner release requires a runtime-error lifecycle");
  }
  if (record.lastError !== undefined) requiredBoundedContent(record.lastError, MAX_CATALOG_LAST_ERROR_CHARS, "Catalog last error");
}

export const MAX_CATALOG_INSTANCES = 10_000;

export function validateCatalogProjection(projection: CatalogProjection): void {
  if (projection.schemaVersion !== 1) throw new Error("Catalog schema version is unsupported");
  if (!Number.isSafeInteger(projection.revision) || projection.revision < 0) throw new Error("Catalog revision must be a non-negative integer");
  requiredBoundedText(projection.lastHostEpoch, 128, "Catalog Host epoch");
  if (!Array.isArray(projection.instances) || projection.instances.length > MAX_CATALOG_INSTANCES) throw new Error("Catalog instance collection is invalid or too large");
  const ids = new Set<string>();
  const creationOperations = new Set<string>();
  const keys = new Set<string>();
  for (const record of projection.instances) {
    validateCatalogRecord(record);
    if (ids.has(record.id)) throw new Error(`Duplicate catalog instance ID: ${record.id}`);
    if (creationOperations.has(record.creationOperationId)) throw new Error(`Duplicate catalog creation operation ID: ${record.creationOperationId}`);
    if (record.key !== undefined && keys.has(record.key)) throw new Error(`Duplicate catalog instance key: ${record.key}`);
    ids.add(record.id);
    creationOperations.add(record.creationOperationId);
    if (record.key !== undefined) keys.add(record.key);
    if ((record.lifecycle === "active" || record.lifecycle === "stopping") && record.ownerHostEpoch !== projection.lastHostEpoch) {
      throw new Error("Live catalog record owner does not match lastHostEpoch");
    }
  }
}

export function validateInstanceKey(value: string): void {
  requiredBoundedText(value, MAX_INSTANCE_KEY_CHARS, "Catalog instance key");
}

function requiredBoundedText(value: string, limit: number, label: string): void {
  if (typeof value !== "string" || value.length < 1 || value.length > limit || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new Error(`${label} must be a bounded terminal-safe string`);
  }
}

function requiredBoundedContent(value: string, limit: number, label: string): void {
  if (typeof value !== "string" || value.length < 1 || value.length > limit) {
    throw new Error(`${label} must be bounded non-empty text`);
  }
}

function absolutePath(value: string, label: string): void {
  requiredBoundedText(value, 16_384, label);
  if (!isNativeAbsoluteLocalPath(value)) throw new Error(`${label} must be absolute`);
}

function timestamp(value: string, label: string): void {
  const parsed = typeof value === "string" ? new Date(value) : new Date(Number.NaN);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) throw new Error(`${label} must be canonical ISO-8601 UTC`);
}

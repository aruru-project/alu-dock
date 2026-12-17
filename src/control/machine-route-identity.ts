import { createHash } from "node:crypto";
import type { InstanceSnapshot } from "../core/managed-instance.js";
import type { ControlRequest } from "./protocol.js";

/**
 * A remote lead can open and hear back from a helper before its next inventory,
 * even offline. Main gives that lead its own unique namespace at assignment.
 * Both sides use the same first address (UUIDv8), so the original sender is
 * recorded in the conversation itself, not reconstructed from a live list.
 * Only Main's published routes authorize access; retired IDs stay retired.
 */
export function helperAddress(lead: string, nativeId: string, creation: string): string {
  const digest = createHash("sha256").update(JSON.stringify(["dock-helper", lead, nativeId, creation])).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const id = digest.toString("hex", 0, 16);
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

export interface MachineRouteIdentity {
  hostId: string;
  mainInstanceId: string;
  nativeInstanceId: string;
  mainHostEpoch: string;
  nativeHostEpoch: string;
  mainKey?: string;
  /** Projection-only same-machine native -> Main relationship identities. */
  parentIds?: ReadonlyMap<string, string>;
}

/** The sole Main/native identity translation boundary. Opaque payloads are never visited. */
export function requestForNativeHost(request: ControlRequest, route: MachineRouteIdentity | undefined): ControlRequest {
  const copy = structuredClone(request) as ControlRequest;
  const params = copy.params as Record<string, unknown>;
  delete params.hostId;
  if (!route) return copy;
  if (params.instanceId === route.mainInstanceId) params.instanceId = route.nativeInstanceId;
  if (isCursor(params.since)) {
    if (params.since.instanceId === route.mainInstanceId) params.since.instanceId = route.nativeInstanceId;
    if (params.since.hostEpoch === route.mainHostEpoch) params.since.hostEpoch = route.nativeHostEpoch;
  }
  return copy;
}

export function snapshotForMain(snapshot: InstanceSnapshot, hostId: string, mainInstanceId: string, mainHostEpoch: string, mainKey: string | undefined, parentIds?: ReadonlyMap<string, string>): InstanceSnapshot {
  const nativeHostEpoch = snapshot.ownerHostEpoch ?? snapshot.eventCursor.hostEpoch;
  return mapSnapshot(structuredClone(snapshot), {
    hostId,
    mainInstanceId,
    nativeInstanceId: snapshot.id,
    mainHostEpoch,
    nativeHostEpoch,
    parentIds,
    ...(mainKey === undefined ? {} : { mainKey }),
  });
}

export function resultWithDefaultHostId(input: unknown, hostId: string | undefined): unknown {
  if (hostId === undefined || !isRecord(input)) return input;
  const result = structuredClone(input);
  if (isSnapshot(result.instance) && result.instance.hostId === undefined) result.instance.hostId = hostId;
  if (Array.isArray(result.instances)) {
    result.instances = result.instances.map((item) => {
      if (!isSnapshot(item) || item.hostId !== undefined) return item;
      return { ...item, hostId };
    });
  }
  return result;
}

export function recordForMainHost(input: unknown, route: MachineRouteIdentity): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const envelope = structuredClone(input) as Record<string, unknown>;
  if (envelope.hostEpoch === route.nativeHostEpoch) envelope.hostEpoch = route.mainHostEpoch;
  if (envelope.kind === "event" && isRecord(envelope.event)) envelope.event = mapEvent(envelope.event, route);
  else if (envelope.kind === "response" && envelope.ok === true && isRecord(envelope.result)) envelope.result = mapResult(envelope.result, route);
  else mapFrameRoot(envelope, route);
  return envelope;
}

/** A Dock-tool result about one Work on that Machine, such as her child Work's answer to the resident assistant (card #676), under Main's IDs. */
export function dockResultForMain<T extends object>(input: T, route: MachineRouteIdentity): T {
  const result = structuredClone(input) as Record<string, unknown>;
  if (isObservedStatus(result.instance)) result.instance = mapObservedStatus(result.instance, route);
  if (isObservedStatus(result.target)) result.target = mapObservedStatus(result.target, route);
  return result as T;
}

function mapResult(source: Record<string, unknown>, route: MachineRouteIdentity): Record<string, unknown> {
  const result = structuredClone(source);
  if (result.instanceId === route.nativeInstanceId) result.instanceId = route.mainInstanceId;
  if (isSnapshot(result.instance)) result.instance = mapSnapshot(result.instance, route);
  if (Array.isArray(result.instances)) result.instances = result.instances.map((item) => isSnapshot(item) ? mapSnapshot(item, route) : item);
  if (isRecord(result.page)) result.page = mapPage(result.page, route);
  if (Array.isArray(result.recentHistory)) for (const entry of result.recentHistory) mapHistorySender(entry, route);
  if (Array.isArray(result.entries)) {
    for (const item of result.entries) {
      // session.history has plain entries; conversation.history wraps its preview.
      mapHistorySender(isRecord(item) && typeof item.contentRef === "string" ? item.entry : item, route);
    }
  }
  if (isRecord(result.receipt)) {
    if (result.receipt.instanceId === route.nativeInstanceId) result.receipt.instanceId = route.mainInstanceId;
    if (result.receipt.forgottenId === route.nativeInstanceId) result.receipt.forgottenId = route.mainInstanceId;
  }
  if (isObservedStatus(result.target)) result.target = mapObservedStatus(result.target, route);
  return result;
}

function mapPage(source: Record<string, unknown>, route: MachineRouteIdentity): Record<string, unknown> {
  const page = structuredClone(source);
  if (isCursor(page.earliest)) page.earliest = mapCursor(page.earliest, route);
  if (isCursor(page.latest)) page.latest = mapCursor(page.latest, route);
  if (Array.isArray(page.events)) page.events = page.events.map((item) => isEvent(item) ? mapEvent(item, route) : item);
  return page;
}

function mapFrameRoot(frame: Record<string, unknown>, route: MachineRouteIdentity): void {
  if (frame.instanceId === route.nativeInstanceId) frame.instanceId = route.mainInstanceId;
  if (isSnapshot(frame.instance)) frame.instance = mapSnapshot(frame.instance, route);
  if (isRecord(frame.event) && isEvent(frame.event)) frame.event = mapEvent(frame.event, route);
  if (frame.kind === "instance_history") mapHistorySender(frame.entry, route);
  // Stream metadata such as deliverable, error details, presentation and bytes is opaque.
}

function mapSnapshot(source: InstanceSnapshot, route: MachineRouteIdentity): InstanceSnapshot {
  const snapshot = structuredClone(source);
  snapshot.hostId = route.hostId;
  if (snapshot.parentId !== undefined) snapshot.parentId = parentIdForMain(snapshot.parentId, route.parentIds);
  if (snapshot.id === route.nativeInstanceId) snapshot.id = route.mainInstanceId;
  if (snapshot.ownerHostEpoch === route.nativeHostEpoch) snapshot.ownerHostEpoch = route.mainHostEpoch;
  snapshot.eventCursor = mapCursor(snapshot.eventCursor, route);
  if (route.mainKey === undefined) delete snapshot.key;
  else snapshot.key = route.mainKey;
  return snapshot;
}

function mapEvent(source: Record<string, unknown>, route: MachineRouteIdentity): Record<string, unknown> {
  const event = structuredClone(source);
  if (event.instanceId === route.nativeInstanceId) event.instanceId = route.mainInstanceId;
  if (event.type === "message.completed" && isRecord(event.data) && event.data.role === "system") {
    mapSender(event.data.workMessage, route);
  }
  return event;
}

function mapHistorySender(entry: unknown, route: MachineRouteIdentity): void {
  if (isRecord(entry) && entry.source === "extension" && entry.kind === "custom_message") mapSender(entry.workMessage, route);
}

/** Only Dock's structured relationship address. A local lead may have assigned its own
 * helpers without going through Main. Peer addresses are already global. Never walk text,
 * tool arguments or arbitrary extension details looking for a matching string. */
function mapSender(message: unknown, route: MachineRouteIdentity): void {
  if (!isRecord(message) || !isRecord(message.from)) return;
  const { from } = message;
  if ((from.relation === "parent" || from.relation === "child") && typeof from.id === "string") {
    from.id = parentIdForMain(from.id, route.parentIds);
  }
}

function mapCursor<T extends { hostEpoch: string; instanceId: string }>(source: T, route: MachineRouteIdentity): T {
  const cursor = structuredClone(source);
  if (cursor.instanceId === route.nativeInstanceId) cursor.instanceId = route.mainInstanceId;
  if (cursor.hostEpoch === route.nativeHostEpoch) cursor.hostEpoch = route.mainHostEpoch;
  return cursor;
}

function mapObservedStatus<T extends { id: string; parentId?: string }>(source: T, route: MachineRouteIdentity): T {
  const status = structuredClone(source);
  if (status.id === route.nativeInstanceId) status.id = route.mainInstanceId;
  if (status.parentId !== undefined) status.parentId = parentIdForMain(status.parentId, route.parentIds);
  return status;
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function isSnapshot(value: unknown): value is InstanceSnapshot {
  return isRecord(value) && typeof value.id === "string" && typeof value.creationOperationId === "string" && typeof value.runtimeGeneration === "number" && typeof value.lifecycle === "string" && isCursor(value.eventCursor);
}
function isCursor(value: unknown): value is { hostEpoch: string; instanceId: string; runtimeGeneration: number; sequence: number } {
  return isRecord(value) && typeof value.hostEpoch === "string" && typeof value.instanceId === "string" && typeof value.runtimeGeneration === "number" && typeof value.sequence === "number";
}
function isEvent(value: unknown): value is Record<string, unknown> { return isRecord(value) && typeof value.type === "string" && typeof value.instanceId === "string" && "data" in value; }
function isObservedStatus(value: unknown): value is { id: string; cwd: string; lifecycle: string; execution: string } {
  return isRecord(value) && typeof value.id === "string" && typeof value.cwd === "string" && typeof value.lifecycle === "string" && typeof value.execution === "string";
}

/** A SubHost records its own ID for a child's parent; Main shows the parent's Main ID. */
function parentIdForMain(parentId: string, ids: ReadonlyMap<string, string> | undefined): string {
  return ids?.get(parentId) ?? parentId;
}

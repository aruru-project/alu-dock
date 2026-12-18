import type { WorkMessageSender } from "./dock-tools.js";
import { MAX_INSTANCE_DISPLAY_NAME_CHARS } from "./instance-display-name.js";
import { MAX_INSTANCE_ID_CHARS, type WorkMessageInfo, type WorkResultDelivery } from "./instance-dto.js";

/** The final delivery is independent of the outer tool's output and exit status. */
export function workResultMarker(delivery: WorkResultDelivery) {
  return delivery === "delivered" ? "workResultDelivered" : "workResultUnconfirmed";
}

/** Nested reports survive even if the calling script subsequently fails. */
export function workResultFromDetails(details: unknown, isError: boolean): WorkResultDelivery | undefined {
  if (!details || typeof details !== "object") return undefined;
  const facts = details as Record<string, unknown>;
  if (facts.workResultDelivered === true) return "delivered";
  if (facts.workResultUnconfirmed === true) return "unconfirmed";
  if (isError || facts.type !== "work_message" || facts.to !== "parent") return undefined;
  if (facts.done === true) return "delivered";
  if (facts.unconfirmed === true && facts.done !== false) return "unconfirmed";
  return undefined;
}

/** Read only attribution, never the private session receipt or display text beside it.
 * Shared by live messages, saved conversations and the resident's memory service. */
export function workMessageSender(input: unknown): WorkMessageSender | undefined {
  const from = input as Partial<WorkMessageSender> | undefined;
  if (from?.relation !== "child" && from?.relation !== "parent" && from?.relation !== "peer") return undefined;
  if (typeof from.id !== "string" || !from.id || from.id.length > MAX_INSTANCE_ID_CHARS) return undefined;
  if (typeof from.name !== "string" || !from.name || from.name.length > MAX_INSTANCE_DISPLAY_NAME_CHARS) return undefined;
  return { relation: from.relation, id: from.id, name: from.name };
}

export function workMessageInfo(input: unknown): WorkMessageInfo | undefined {
  const info = input as Partial<WorkMessageInfo> | undefined;
  const from = workMessageSender(info?.from);
  if (!from || !info?.kind) return undefined;
  const { kind, stillOwed, preview } = info;
  if (preview !== undefined && preview !== true) return undefined;
  if (stillOwed !== undefined && (stillOwed !== true || kind !== "result")) return undefined;
  if (from.relation === "child"
    ? kind !== "progress" && kind !== "result" && kind !== "stopped"
    : kind !== "task" && kind !== "message") return undefined;
  const viaMeeting = info.viaMeeting === true && from.relation === "peer" && kind === "message";
  return { kind, from, ...(viaMeeting ? { viaMeeting } : {}), ...(stillOwed ? { stillOwed } : {}), ...(preview ? { preview } : {}) };
}

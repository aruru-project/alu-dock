import type { WorkMessageSender } from "./dock-tools.js";
import { MAX_INSTANCE_DISPLAY_NAME_CHARS } from "./instance-display-name.js";
import { MAX_INSTANCE_ID_CHARS, type WorkMessageInfo } from "./instance-dto.js";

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
  return { kind, from, ...(stillOwed ? { stillOwed } : {}), ...(preview ? { preview } : {}) };
}

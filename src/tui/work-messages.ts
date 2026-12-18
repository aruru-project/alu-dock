import type { ConversationHistoryEntryDto, HistoryEntryDto, WorkMessageInfo } from "../core/instance-dto.js";
import type { SearchableItem } from "./search-filter.js";

const kindLabel = { task: "Task", message: "Message", progress: "Progress", result: "Result", stopped: "Stop notice" };

export function isWorkMessage(entry: HistoryEntryDto): boolean {
  return entry.kind === "custom_message" && entry.customType === "dock-work-message" && entry.visibility === "conversation";
}

/** A wait can receive several reports instead of individual messages. Keep the tool result intact. */
export function isChildWaitResult(entry: HistoryEntryDto): boolean {
  return entry.kind === "message" && entry.source === "tool" && entry.toolName === "dock_wait" && entry.visibility === "conversation";
}

export function workMessageTitle(info?: WorkMessageInfo): string {
  if (!info) return "Work message";
  if (info.viaMeeting) return "Cabinet";
  const source = `${kindLabel[info.kind]} from ${info.from.relation} Work “${info.from.name}”`;
  return info.stillOwed ? `${source} · newer message unanswered` : source;
}

/** Number same-named senders by first appearance on this branch. IDs are never part of the displayed text. */
export function workMessageChoices(newestFirst: readonly ConversationHistoryEntryDto[]): SearchableItem[] {
  const senders = new Map<string, Map<string, number>>();
  let waits = 0;
  for (const { entry } of [...newestFirst].reverse()) {
    if (isChildWaitResult(entry)) { waits++; continue; }
    const from = entry.workMessage?.from;
    if (!from) continue;
    const namesakes = senders.get(from.name) ?? new Map<string, number>();
    if (!namesakes.has(from.id)) namesakes.set(from.id, namesakes.size + 1);
    senders.set(from.name, namesakes);
  }
  return newestFirst.map(({ entry }, index) => {
    const time = entry.timestamp?.replace("T", " ").replace(/(?:\.\d+)?Z$/u, " UTC");
    if (isChildWaitResult(entry)) {
      return { value: String(index), label: `dock_wait #${waits--} · tool result`, description: time };
    }
    const info = entry.workMessage;
    const from = info?.from;
    const namesakes = from && senders.get(from.name);
    const number = from && namesakes && namesakes.size > 1 ? ` #${namesakes.get(from.id)}` : "";
    const label = info ? `${info.from.name}${number} · ${info.from.relation} Work · ${kindLabel[info.kind]}` : "Work message";
    const excerpt = entry.content.map(block => block.type === "text" ? block.text : "").join("").replace(/\s+/gu, " ");
    return { value: String(index), label, description: [time, excerpt].filter(Boolean).join(" · ") };
  });
}

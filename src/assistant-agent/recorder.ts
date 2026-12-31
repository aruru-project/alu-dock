import { ASSISTANT_DOCK_NOTE, ASSISTANT_STATUS_NOTE, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";

import {
  ASSISTANT_TOOL_NAMES,
  MAX_ASSISTANT_NAME_CHARS,
  MAX_ASSISTANT_RECORD_BATCH_BYTES,
  MAX_ASSISTANT_TOOL_ARGUMENT_CHARS,
  MAX_ASSISTANT_TOOL_CALLS,
  assistantEntryTextLimit,
  type AssistantEntry,
  type AssistantRecordedEntry,
  type AssistantRequest,
  type AssistantResultFor,
} from "../core/assistant.js";
import { workMessageInfo } from "../core/work-message.js";
import { extractDockAttachmentContext } from "../pi/dock-attachment-context.js";
import { isDurableSessionFile } from "../pi/pi-session-target.js";
import { WATCH_NOTICE_TYPE, WORK_MESSAGE_TYPE, WORK_WAKE_TYPE } from "../worker/dock-tools-client.js";
import { PENDING_RECORDINGS } from "./session-records.js";

/** How her Worker asks the assistant service on Main; the Host names the Work that asks. */
export interface AssistantCallPort {
  call<R extends AssistantRequest>(request: R, inputMs?: number): Promise<AssistantResultFor<R>>;
}

type Notify = (message: string) => void;

/** Private recovery pointers, never the transcript itself. Stop at the last entry owned by this Work. */
interface PendingRecording { file: string; sessionId: string; end: string }

const OWN_TOOLS = new Set<string>(ASSISTANT_TOOL_NAMES);
/** Tool arguments kept of an entry that would not fit one batch otherwise. */
const SQUEEZED_ARGUMENT_CHARS = 200;

/** Sends one session's new entries to Main, in order, from where Main last recorded it. */
export class SessionRecorder {
  private through: string | undefined;
  private known = false;
  private running: Promise<void> | undefined;
  private again = false;
  private told = false;
  private earlier: PendingRecording[] = [];
  private replaying = false;
  private warned = false;

  constructor(
    private readonly port: AssistantCallPort,
    private readonly session: SessionManager,
    private readonly attachmentContextKey: Uint8Array,
    private readonly notify: Notify,
  ) {
    const saved = session.getEntries().findLast(entry => entry.type === "custom" && entry.customType === PENDING_RECORDINGS);
    if (saved?.type === "custom" && Array.isArray(saved.data)) {
      this.earlier = saved.data.filter(item => typeof item?.file === "string" && typeof item.sessionId === "string" && typeof item.end === "string");
    }
  }

  /** New cannot wait for Main. A new file carries any unfinished recordings across restarts. */
  carryPendingTo(next: SessionManager): void {
    const pending = [...this.earlier];
    const file = this.session.getSessionFile();
    const entries = this.session.getEntries();
    const start = this.through === undefined ? 0 : entries.findIndex(entry => entry.id === this.through) + 1;
    if (file && entries.some((entry, i) => i >= start && assistantEntryOf(entry, this.attachmentContextKey))) {
      // A notice without a model can precede the first user or assistant message.
      if (!isDurableSessionFile(file)) this.session.appendCustomEntry(PENDING_RECORDINGS, this.earlier, { durable: true });
      pending.push({ file, sessionId: this.session.getSessionId(), end: this.session.getLeafId()! });
    }
    if (pending.length) next.appendCustomEntry(PENDING_RECORDINGS, pending);
  }

  /** Replay one file at a time, separately from the current turn and its memory tools. */
  retryEarlier(): void {
    if (!this.earlier.length || this.replaying) return;
    this.replaying = true;
    void this.replay().catch(() => {
      if (!this.warned) this.notify("之前的对话还没有全部记进助手的记忆。请保留原对话文件，下次对话或 Reload 时会自动补记。");
      this.warned = true;
    }).finally(() => { this.replaying = false; });
  }

  private async replay(): Promise<void> {
    const remaining: PendingRecording[] = [];
    for (const item of this.earlier) {
      const { file, sessionId, end } = item;
      const { lastEntryId } = await this.port.call({ op: "recorded", sessionId });
      if (lastEntryId === end) continue;
      // A missing or changed file must not strand the conversations after it.
      try {
        if (!isDurableSessionFile(file)) throw new Error("Previous conversation file unavailable");
        const previous = SessionManager.open(file, undefined, this.session.getCwd());
        const entries = previous.getEntries();
        const last = entries.findIndex(entry => entry.id === end);
        if (previous.getSessionId() !== sessionId || last < 0) throw new Error("Previous conversation changed");
        await this.record(previous, entries.slice(0, last + 1), lastEntryId);
      } catch { remaining.push(item); }
    }
    if (remaining.length !== this.earlier.length) {
      this.session.appendCustomEntry(PENDING_RECORDINGS, remaining);
      this.earlier = remaining;
    }
    if (remaining.length) throw new Error("Unfinished recordings");
  }

  /** An add without a source, or the request to forget, refers to the question still being answered. */
  async ownerInput(): Promise<{ sessionId: string; entryId: string } | undefined> {
    const { ownerEntryId: entryId } = replyInput(this.session);
    if (entryId === undefined) return undefined;
    await this.sync();
    return { sessionId: this.session.getSessionId(), entryId };
  }

  sync(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do { this.again = false; await this.once(); } while (this.again);
      this.told = false;
    })().catch((error: unknown) => {
      // The next run or the next start of this Work catches up; the owner hears once until it does.
      if (this.told) return;
      this.told = true;
      this.notify(`刚才的对话还没记进助手的记忆（${error instanceof Error ? error.message : String(error)}）。下次对话或 Reload 时会自动补记，不用重发。`);
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async once(): Promise<void> {
    const sessionId = this.session.getSessionId();
    if (!this.known) {
      this.through = (await this.port.call({ op: "recorded", sessionId })).lastEntryId;
      this.known = true;
    }
    await this.record(this.session, this.session.getEntries(), this.through);
  }

  private async record(source: SessionManager, entries: SessionEntry[], through?: string): Promise<void> {
    const recordedAt = through === undefined ? -1 : entries.findIndex((entry) => entry.id === through);
    const pending = entries.slice(recordedAt + 1);
    if (pending.length === 0) return;
    const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
    const kept = new Map<string, AssistantEntry["kind"] | undefined>();
    // The nearest earlier entry of the branch that Main keeps too, so reading back follows the branch.
    const parentOf = (entry: SessionEntry): SessionEntry | undefined => {
      let parent = entry.parentId === null ? undefined : byId.get(entry.parentId);
      while (parent) {
        if (!kept.has(parent.id)) kept.set(parent.id, assistantEntryOf(parent, this.attachmentContextKey)?.kind);
        if (kept.get(parent.id)) return parent;
        parent = parent.parentId === null ? undefined : byId.get(parent.parentId);
      }
      return undefined;
    };
    const session = this.sessionInfo(source);
    // The batch is a JSON array: its brackets, and a comma before every entry but the first.
    let batch: AssistantRecordedEntry[] = [];
    let bytes = 2;
    const send = async (throughEntryId: string) => {
      await this.port.call({ op: "record", session, entries: batch, throughEntryId });
      if (source === this.session) this.through = throughEntryId;
      batch = [];
      bytes = 2;
    };
    for (const [index, entry] of pending.entries()) {
      const mapped = assistantEntryOf(entry, this.attachmentContextKey);
      kept.set(entry.id, mapped?.kind);
      if (!mapped) continue;
      const parent = parentOf(entry);
      const prior = parent && kept.get(parent.id);
      // Keep the actual previous line for reading. Forgetting the question must also reach
      // the answer beyond an interruption, not the unrelated report that arrived in between.
      const input = mapped.kind === "assistant" && (prior === "work" || prior === "summary" || prior === "notice")
        ? replyInput(source, parent) : undefined;
      const item = fitBatch({ ...mapped, parentId: parent?.id, answering: input?.ownerEntryId, inputMs: input?.inputMs ?? inputTime(entry, source) });
      const size = Buffer.byteLength(JSON.stringify(item), "utf8") + (batch.length > 0 ? 1 : 0);
      if (batch.length > 0 && bytes + size > MAX_ASSISTANT_RECORD_BATCH_BYTES) await send(pending[index - 1]!.id);
      bytes += Buffer.byteLength(JSON.stringify(item), "utf8") + (batch.length > 0 ? 1 : 0);
      batch.push(item);
    }
    await send(pending.at(-1)!.id);
  }

  private sessionInfo(source: SessionManager) {
    const sessionFile = source.getSessionFile();
    const name = source.getSessionName();
    return { sessionId: source.getSessionId(), ...(sessionFile === undefined ? {} : { sessionFile }), cwd: source.getCwd(), ...(name === undefined ? {} : { name: cut(name, MAX_ASSISTANT_NAME_CHARS).text }) };
  }
}

/** A queued input may be appended well after it arrived. Pi stores a Work's mail as
 * a custom_message without the original timestamp, but keeps the ID of its durable
 * receipt. Watches and reminders carry the time they actually fired. */
function inputTime(entry: SessionEntry, session: SessionManager): number | undefined {
  let time: number | undefined;
  if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "custom")) {
    time = entry.message.timestamp;
  } else if (entry.type === "custom_message") {
    const details = entry.details as { receiptId?: string; firedAt?: string } | undefined;
    const receipt = entry.customType === WORK_MESSAGE_TYPE && details?.receiptId
      ? session.getEntry(details.receiptId) : undefined;
    const at = receipt?.timestamp ?? details?.firedAt;
    if (typeof at === "string") time = Date.parse(at);
  }
  return time !== undefined && Number.isSafeInteger(time) && time >= 0 ? time : undefined;
}

/**
 * An entry with many long tool calls keeps a shorter part of each, so it fits one batch alone; text
 * so full of characters JSON must escape that it still does not fit keeps what does.
 */
function fitBatch(entry: AssistantRecordedEntry): AssistantRecordedEntry {
  const fits = (item: AssistantRecordedEntry) => Buffer.byteLength(JSON.stringify(item), "utf8") + 2 <= MAX_ASSISTANT_RECORD_BATCH_BYTES;
  if (fits(entry)) return entry;
  let fitted: AssistantRecordedEntry = entry.toolCalls === undefined ? entry
    : { ...entry, toolCalls: entry.toolCalls.map((call) => ({ name: cut(call.name, SQUEEZED_ARGUMENT_CHARS).text, arguments: cut(call.arguments, SQUEEZED_ARGUMENT_CHARS).text })), truncated: true };
  while (!fits(fitted) && fitted.text.length > 0) fitted = { ...fitted, text: cut(fitted.text, Math.floor(fitted.text.length * 0.9)).text, truncated: true };
  return fitted;
}

type Block = { type: string; text?: string; name?: string; arguments?: unknown; thinking?: string };

/** Extension messages in which another Work speaks to this one (card #666). */
const WORK_SPEAKS = new Set<string>([WORK_MESSAGE_TYPE, WATCH_NOTICE_TYPE]);

/** What Dock itself puts into her conversation for the model alone: not part of what was said. */
const DOCK_ONLY = new Set<string>([WORK_WAKE_TYPE, ASSISTANT_STATUS_NOTE, ASSISTANT_DOCK_NOTE]);

/** A message that is neither the owner's nor hers: another Work's words, or another notice; undefined for Dock's own notes to the model. */
function extensionEntry(base: { entryId: string; at: string }, customType: unknown, content: string | readonly Block[] | undefined, details: unknown): Omit<AssistantEntry, "parentId"> | undefined {
  if (typeof customType === "string" && DOCK_ONLY.has(customType)) return undefined;
  const workMessage = customType === WORK_MESSAGE_TYPE ? workMessageInfo(details) : undefined;
  const quiet = customType === WATCH_NOTICE_TYPE && (details as { kind?: unknown } | undefined)?.kind === "quiet";
  const kind = !quiet && typeof customType === "string" && WORK_SPEAKS.has(customType) ? "work" : "notice";
  return withText({ ...base, kind, ...(workMessage ? { workMessage } : {}) }, contentText(content));
}

/**
 * What Main keeps of one session entry; undefined for what is not part of the conversation. Her own
 * memory tools keep only what she did (the action), not the words they carried or returned: those
 * live in her memories and conversations already, where forgetting reaches them. What another Work
 * says to her is kept as its words, never as the owner's.
 */
export function assistantEntryOf(entry: SessionEntry, attachmentContextKey: Uint8Array): Omit<AssistantEntry, "parentId"> | undefined {
  const base = { entryId: entry.id, at: entry.timestamp };
  if (entry.type === "compaction" || entry.type === "branch_summary") return withText({ ...base, kind: "summary" }, entry.summary);
  if (entry.type === "custom_message") return extensionEntry(base, entry.customType, entry.content as string | Block[], entry.details);
  if (entry.type !== "message") return undefined;
  const message = entry.message as unknown as { role: string } & Record<string, unknown>;
  switch (message.role) {
    case "user": {
      const raw = contentText(message.content as string | Block[]);
      if (entry.message.role === "user" && entry.message.origin !== undefined) {
        return withText({ ...base, kind: entry.message.origin.type === "agent" ? "work" : "notice" }, raw);
      }
      const { text, attachments } = extractDockAttachmentContext(raw, attachmentContextKey);
      const files = attachments?.length ? `\n[attachments: ${attachments.map((attachment) => attachment.name).join(", ")}]` : "";
      return withText({ ...base, kind: "user" }, `${text}${files}`);
    }
    case "assistant": {
      const blocks = Array.isArray(message.content) ? message.content as Block[] : [];
      const text = blocks.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n").trim();
      const toolCalls = blocks.filter((block) => block.type === "toolCall" && typeof block.name === "string").slice(0, MAX_ASSISTANT_TOOL_CALLS)
        .map((block) => ({ name: block.name as string, arguments: cut(JSON.stringify(OWN_TOOLS.has(block.name as string) ? ownToolAction(block.arguments) : block.arguments ?? {}), MAX_ASSISTANT_TOOL_ARGUMENT_CHARS).text }));
      if (text.length === 0 && toolCalls.length === 0) return undefined;
      return withText({ ...base, kind: "assistant", ...(toolCalls.length === 0 ? {} : { toolCalls }) }, text);
    }
    case "toolResult":
      if (typeof message.toolName === "string" && OWN_TOOLS.has(message.toolName)) return undefined;
      return withText({ ...base, kind: "tool_result", ...(typeof message.toolName === "string" && message.toolName.length > 0 ? { toolName: message.toolName } : {}) }, contentText(message.content as string | Block[]));
    case "bashExecution":
      return withText({ ...base, kind: "bash" }, `$ ${String(message.command ?? "")}\n${String(message.output ?? "")}`);
    case "custom":
      return extensionEntry(base, message.customType, message.content as string | Block[], message.details);
    case "branchSummary":
    case "compactionSummary":
      return withText({ ...base, kind: "summary" }, String(message.summary ?? ""));
    default:
      return undefined;
  }
}

/**
 * A status opens each new reply. A queued follow-up can also start after a final answer
 * inside the same run. Neither borrows the previous owner's question. Work mail and
 * handoffs between tool steps, on the other hand, do not finish the answer.
 */
export function replyInput(session: SessionManager, entry = session.getLeafEntry()): { ownerEntryId?: string; inputMs?: number } {
  const omitted = new Set<string>();
  let wake: SessionEntry | undefined;
  while (entry) {
    if (entry.type === "context_edit" && entry.replacement === null) omitted.add(entry.targetId);
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role === "user" && message.origin === undefined) return { ownerEntryId: entry.id, inputMs: inputTime(entry, session) };
    // A failed attempt omitted for a retry is not a final answer.
    if (message?.role === "assistant" && !omitted.has(entry.id)) {
      if (message.stopReason === "aborted" || message.stopReason === "error" || !message.content?.some(block => block.type === "toolCall")) break;
    }
    const custom = entry.type === "custom_message" ? entry : message?.role === "custom" ? message : undefined;
    if (custom?.customType === ASSISTANT_STATUS_NOTE) {
      // Mail already recorded during New or Reload woke this reply before the
      // status note. Its timestamp is on the note, not in a previous owner turn.
      const deferred = inputTime(entry, session);
      if (deferred !== undefined) return { inputMs: deferred };
      break;
    }
    if (custom?.customType === WORK_WAKE_TYPE) break;
    // With no owner question, the first reminder or Work message since the
    // last answer woke the assistant. Later mail does not reset that time.
    if (custom && !DOCK_ONLY.has(custom.customType)) wake = entry;
    entry = entry.parentId === null ? undefined : session.getEntry(entry.parentId);
  }
  return { inputMs: wake && inputTime(wake, session) };
}

function ownToolAction(input: unknown): Record<string, unknown> {
  const args = input !== null && typeof input === "object" ? input as Record<string, unknown> : {};
  return Object.fromEntries(["action", "document"].filter((key) => typeof args[key] === "string").map((key) => [key, args[key]]));
}

function withText<T extends { kind: AssistantEntry["kind"] }>(entry: T & { entryId: string; at: string }, text: string): Omit<AssistantEntry, "parentId"> {
  const kept = cut(text, assistantEntryTextLimit(entry.kind));
  return { ...entry, text: kept.text, ...(kept.cut ? { truncated: true as const } : {}) } as Omit<AssistantEntry, "parentId">;
}

function contentText(content: string | readonly Block[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => block.type === "text" ? block.text ?? "" : block.type === "image" ? "[image]" : "").filter((part) => part.length > 0).join("\n");
}

/** Cuts at a character boundary so no half of a surrogate pair is left. */
export function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), cut: true };
}

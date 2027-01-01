import {
  SHARED_MEMORY_EDITS,
  ASSISTANT_MEMORY_TOPICS,
  AssistantError,
  DEFAULT_ASSISTANT_KEY,
  DEFAULT_ASSISTANT_HANDOFF,
  DEFAULT_ASSISTANT_DISPLAY_NAME,
  parseAssistantSettings,
  type AssistantSettings,
  type AssistantSettingsEdit,
  MAX_ASSISTANT_DOCUMENT_BYTES,
  MAX_ASSISTANT_EPISODE_CHARS,
  MAX_ASSISTANT_MEMORY_CHARS,
  MAX_ASSISTANT_PREVIEW_BYTES,
  type AssistantEpisode,
  type AssistantMemory,
  type AssistantMemoryAuthor,
  type AssistantMemoryTopic,
  type AssistantPreview,
  type AssistantRequest,
  type AssistantResultFor,
  type AssistantSource,
} from "../core/assistant.js";
import { AssistantDocuments } from "./documents.js";
import type { AssistantExtraction } from "./extraction.js";
import { localSpan, localTime } from "../core/local-time.js";
import type { AssistantMemories } from "./memories.js";
import type { AssistantReaders } from "./readers.js";
import type { AssistantStore } from "./store.js";
import type { AssistantTimeline } from "./timeline.js";

/** How a session she loads heads each topic of what she remembers. */
const TOPIC_HEADINGS: Record<AssistantMemoryTopic, string> = {
  owner: "主人", preferences: "主人的喜好和习惯", relationship: "你们之间", events: "经历过的事", self: "你自己",
};
/** How much of her timeline a session loads: the lines of the last week, at most this many of the newest. */
const LOADED_TIMELINE_DAYS = 7;
const LOADED_TIMELINE_LINES = 40;

/**
 * The assistant service's answers (card #295). It runs in its own process on Main, holds her persona,
 * the owner's notes, her recorded conversations and her memories, and answers the Works opened as her
 * and the owner's clients alike. Writes go through one connection on this thread, a short transaction
 * at a time; conversation searches and context reads run on reader threads, so none of them waits
 * behind another. Memories are few enough to be listed on this thread.
 */
export class AssistantCore {
  private readonly workspaceDocuments = new Map<string, AssistantDocuments>();

  constructor(
    private readonly documents: AssistantDocuments,
    private readonly store: AssistantStore,
    private readonly readers: Pick<AssistantReaders, "search" | "context">,
    private readonly memories: AssistantMemories,
    private readonly timeline: AssistantTimeline,
    private readonly extraction: Pick<AssistantExtraction, "start" | "status" | "settings" | "setModel" | "setMemorySource" | "reorganize">,
    private readonly workspacePath: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** `signal` ends the asker's wait for a read; a write already started finishes. */
  async answer<R extends AssistantRequest>(request: R, source: AssistantSource, signal?: AbortSignal): Promise<AssistantResultFor<R>> {
    return await this.dispatch(request, source, signal) as AssistantResultFor<R>;
  }

  private async dispatch(request: AssistantRequest, source: AssistantSource, signal?: AbortSignal): Promise<unknown> {
    // The owner's client says so; anyone else asking is a Work opened as her, whether or not Main knows which.
    const author: AssistantMemoryAuthor = source.owner === true && source.workId === undefined ? "owner" : "assistant";
    const key = source.assistantKey ?? DEFAULT_ASSISTANT_KEY;
    if (author === "assistant") {
      if (request.op === "sync_sources" || (request.op === "settings_set" && request.memorySource)) {
        throw new AssistantError("invalid_request", "只有主人可以选择参与记忆整理的助手，请在助手设置里勾选。");
      }
      if (key !== DEFAULT_ASSISTANT_KEY && SHARED_MEMORY_EDITS.includes(request.op)) {
        const input = this.store.memoryInput(source);
        if (!input) throw new AssistantError("invalid_request", "这个助手目前只能读取共享记忆和时间线。请主人在助手设置里勾选它参与记忆整理后再修改。");
        if (source.inputMs !== undefined && source.inputMs < input.since_ms) {
          throw new AssistantError("invalid_request", "收到这条消息时助手还是只读的，这次没有修改。请主人在新消息里重新提出。");
        }
      }
    }
    switch (request.op) {
      case "info": return { workspacePath: source.workspace ?? this.workspacePath, maxDocumentBytes: MAX_ASSISTANT_DOCUMENT_BYTES, maxMemoryChars: MAX_ASSISTANT_MEMORY_CHARS, maxEpisodeChars: MAX_ASSISTANT_EPISODE_CHARS, extraction: this.extraction.status() };
      case "load": return this.preview(source);
      case "recorded": return this.store.recorded(request.sessionId);
      case "forgotten": return this.store.forgotten(request.sessionId, request.fromEntryId);
      case "record": return this.store.record(request.session, request.entries, request.throughEntryId, source);
      case "search": return this.readers.search(request, signal);
      case "context": return this.readers.context(request, signal);
      case "document_get": return this.documentsFor(source).get(request.document);
      case "document_set": return this.documentsFor(source).set(request.document, request.text, request.baseRevision);
      case "document_edit": return this.documentsFor(source).edit(request.document, request.oldText, request.newText);
      case "memory_list": { const { op: _op, ...list } = request; return this.memories.list(list); }
      case "memory_get": return this.memories.get(request.id);
      case "memory_add": { const { op: _op, ...add } = request; return this.memories.add(add, author); }
      case "memory_update": { const { op: _op, askedAt, ...update } = request; return this.memories.update(update, author, askedAt); }
      case "timeline_list": { const { op: _op, ...list } = request; return this.timeline.list(list); }
      case "timeline_get": return this.timeline.get(request.id);
      case "timeline_update": { const { op: _op, ...update } = request; return this.timeline.update(update, author); }
      case "sync_sources": {
        // A Stop or Remove may have happened while this service was offline.
        const current = new Set(request.ids);
        for (const id of this.store.memorySources()) if (!current.has(id)) this.extraction.setMemorySource(id, false);
        this.extraction.start();
        return this.settings();
      }
      case "settings_get": return this.settings();
      case "settings_set": return this.setSettings(request);
      case "reorganize": return this.extraction.reorganize(request.extractionModel);
    }
  }

  /** Keep the original files in Main's state directory; a registered Work reads and
   * edits only the documents in its Host-supplied workspace. Never use a recorded cwd. */
  private documentsFor(source: AssistantSource): AssistantDocuments {
    if (!source.assistantKey || source.assistantKey === DEFAULT_ASSISTANT_KEY) return this.documents;
    const path = source.workspace;
    if (!path) throw new AssistantError("assistant_unavailable", "没有找到助手的工作目录。请检查注册信息后重启这位助手。");
    let documents = this.workspaceDocuments.get(path);
    if (!documents) {
      documents = new AssistantDocuments(path, true);
      this.workspaceDocuments.set(path, documents);
    }
    return documents;
  }

  private settings(): AssistantSettings {
    const row = this.store.connection.prepare("SELECT value FROM meta WHERE key = 'handoff_settings'").get() as { value: string } | undefined;
    const identity = this.store.connection.prepare("SELECT value FROM meta WHERE key = 'display_name'").get() as { value: string } | undefined;
    return parseAssistantSettings({
      displayName: identity?.value ?? DEFAULT_ASSISTANT_DISPLAY_NAME,
      ...this.extraction.settings(),
      memorySources: this.store.memorySources(),
      handoff: row === undefined ? DEFAULT_ASSISTANT_HANDOFF : JSON.parse(row.value),
    });
  }

  private setSettings(edit: AssistantSettingsEdit): AssistantSettings {
    // The shared request parser validates the entire edit before any setting changes.
    if (edit.displayName !== undefined) this.store.connection.prepare("INSERT INTO meta(key, value) VALUES ('display_name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(edit.displayName);
    if (edit.handoff !== undefined) this.store.connection.prepare("INSERT INTO meta(key, value) VALUES ('handoff_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(edit.handoff));
    if (edit.extractionSpeed !== undefined) this.store.connection.prepare("INSERT INTO meta(key, value) VALUES ('extraction_speed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(edit.extractionSpeed);
    if (edit.memorySource) this.extraction.setMemorySource(edit.memorySource.id, edit.memorySource.enabled);
    if (edit.extractionModel !== undefined) this.extraction.setModel(edit.extractionModel);
    return this.settings();
  }

  /**
   * Exactly what a new assistant session loads: the persona, the owner's notes, the memories loaded
   * every session, the last week of her timeline, and how to recall more.
   */
  private async preview(source: AssistantSource): Promise<AssistantPreview> {
    const documents = this.documentsFor(source);
    const key = source.assistantKey ?? DEFAULT_ASSISTANT_KEY;
    const loaded = this.now();
    const [persona, notes] = await Promise.all([documents.get("persona"), documents.get("notes")]);
    const parts = [persona.text.trim()];
    if (notes.text.trim().length > 0) {
      parts.push(`## 主人亲手写的设定\n\n这些是主人亲手写下的事实和规矩，和别的说法冲突时以这里为准。\n\n${notes.text.trim()}`);
    }
    const readOnly = key !== DEFAULT_ASSISTANT_KEY && !this.store.memoryInput(source);
    if (key !== DEFAULT_ASSISTANT_KEY) {
      parts.push(`本次对话的助手标签是 ${JSON.stringify(key)}。不同标签的对话共享记忆，留意偏好适用的场景。`);
    }
    if (readOnly) parts.push("载入时这个助手未参与记忆整理，共享记忆和时间线只读。仍可修改自己工作区的人设和手写设定。");
    const remembered = rememberedSection(this.memories.resident());
    if (remembered) parts.push(remembered);
    // One more than is loaded, to say so when the week holds more.
    const recent = timelineSection(this.timeline.recent(loaded.getTime() - LOADED_TIMELINE_DAYS * 86_400_000, LOADED_TIMELINE_LINES + 1));
    if (recent) parts.push(recent);
    parts.push([
      "## 记忆",
      "",
      `这份资料载入于 ${localTime(loaded)}。之后新记住或改过的东西不在这里；拿不准时先查，别凭印象说。`,
      "",
      "- 用 assistant_search 按关键词和时间搜你记得的事和你们过去的对话，搜不到就换个说法再搜。只给时间范围不给关键词，它先列那段时间的时间线，再列原话：被问“那天我们在干嘛”时这样查。",
      "- 用 assistant_read 看某一条前后的原话，包括当时调用的工具和查到的结果。",
      ...(readOnly ? [
        "- 用 assistant_memory 查询记忆。",
      ] : [
        "- 用 assistant_memory 记下、改写、作废、忘掉或恢复一条记忆。主人让你记住或忘掉什么时用它；你自己觉得以后一定用得着的事，也可以记。",
        "- 用 assistant_timeline 改写、忘掉或恢复时间线上的一行。时间线是后台按对话写的，主人说某一行写错了或不想留时用它。",
      ]),
      "- 用 assistant_document 读和改你的人设（persona）和主人的手写设定（notes）。",
    ].join("\n"));
    const text = parts.filter((part) => part.length > 0).join("\n\n");
    // A very long list of memories loaded every session still leaves room for the persona and notes.
    return { text: fitPreview(text), loadedAt: loaded.toISOString() };
  }
}

/** The memories loaded every session, under a heading per topic. */
function rememberedSection(memories: readonly AssistantMemory[]): string | undefined {
  if (memories.length === 0) return undefined;
  const groups = ASSISTANT_MEMORY_TOPICS.map((topic) => {
    const lines = memories.filter((memory) => memory.topic === topic).map((memory) => {
      const keys = [...new Set(memory.sources.map(source => source.assistantKey ?? DEFAULT_ASSISTANT_KEY))];
      const origin = keys.some(key => key !== DEFAULT_ASSISTANT_KEY) ? `，来源标签：${JSON.stringify(keys)}` : "";
      return `- ${memory.text}（#${memory.id}${origin}）`;
    });
    return lines.length === 0 ? undefined : `### ${TOPIC_HEADINGS[topic]}\n\n${lines.join("\n")}`;
  }).filter((group): group is string => group !== undefined);
  return ["## 你记得的事", "", "这些是你从过去和主人相处中记下的，每次都带着。括号里标有记忆的编号。", "", ...groups.flatMap((group) => [group, ""])].join("\n").trim();
}

/** The latest week of her timeline, oldest first, so she knows what they have been up to. */
function timelineSection(episodes: readonly AssistantEpisode[]): string | undefined {
  if (episodes.length === 0) return undefined;
  // Oldest first: the newest LOADED_TIMELINE_LINES are the last ones.
  const shown = episodes.slice(-LOADED_TIMELINE_LINES);
  const lines = shown.map((episode) => {
    const key = episode.session.assistantKey ?? DEFAULT_ASSISTANT_KEY;
    const origin = key === DEFAULT_ASSISTANT_KEY ? "" : `，来源标签：${JSON.stringify(key)}`;
    return `- ${localSpan(new Date(episode.fromAt), new Date(episode.toAt))}：${episode.text}（#${episode.id}${origin}）`;
  });
  return [
    "## 最近一周的时间线",
    "",
    "你们这几天在做什么、聊什么，一段一行，是后台按对话写的目录。更早的用 assistant_search 只给时间范围查。括号里是这一行的编号。",
    ...(shown.length < episodes.length ? [`这一周的行太多，这里只放了最新的 ${shown.length} 行，前几天的同样用 assistant_search 查。`] : []),
    "",
    ...lines,
  ].join("\n");
}

function fitPreview(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_ASSISTANT_PREVIEW_BYTES) return text;
  const note = "\n\n（记得的事太多，后面的没有放进来；需要时用 assistant_search 查。）";
  const bytes = Buffer.from(text, "utf8").subarray(0, MAX_ASSISTANT_PREVIEW_BYTES - Buffer.byteLength(note, "utf8"));
  // Drop a character cut in half.
  return `${bytes.toString("utf8").replace(/\uFFFD$/u, "")}${note}`;
}

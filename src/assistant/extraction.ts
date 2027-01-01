import type { DatabaseSync } from "node:sqlite";

import type { AssistantExtractionStatus, AssistantMemoryTopic, AssistantModelRef, AssistantReorganizeResult, AssistantSettings } from "../core/assistant.js";
import type { ModelSpeedTier } from "../core/model-speed.js";
import type { AssistantDocuments } from "./documents.js";
import {
  ReplyFormatError,
  SEARCH_HITS,
  SEARCH_ROUNDS,
  SEARCH_TOOL,
  dreamPrompt,
  extractionPrompt,
  parseDreamReply,
  parseExtractionReply,
  searchQueries,
  searchResultText,
  spokenLine,
  type ModelPrompt,
  type ShownMemory,
} from "./extraction-prompt.js";
import type { AssistantMemories, MemoryRow, MemoryWithSources } from "./memories.js";
import { SESSION_INPUT, SPOKEN, forgettings, type EntryRow, type MemoryEntryRow } from "./store.js";
import type { AssistantTimeline, EpisodeRow } from "./timeline.js";

/*
 * Her memories made in the background on Main (card #295), in two passes:
 *
 * - Extraction reads what was said in a recorded conversation (see extraction-prompt.ts) once nobody
 *   has added to it for a while (or once a lot waits), a part at a time and every word once, and
 *   adds, rewrites or retires memories, each naming the entries it came from. Of all conversations
 *   waiting, the one whose unread words are oldest goes first, so memories follow the order things
 *   were said in. The same reading writes her timeline (timeline.ts): a line per stretch of the
 *   conversation saying what they were doing, whose time is the first and last entry it covers; the
 *   session's latest lines are shown so the model extends them rather than adds; every part read
 *   lands on a line. A session's `extracted_through` marks how far it was read. A part this model
 *   cannot read is passed over and noted in skipped_parts, to be read again once another model is
 *   chosen: one whose answers could not be read, or one whose call kept failing while the model
 *   answered a question of a few words each time. A part that fails does not hold the others up:
 *   they are read first, and it is tried again after them.
 * - Dreaming, once everything is quiet, looks again at the memories changed since it last ran, checks
 *   each against the words it came from, merges what says the same, and keeps the part loaded every
 *   session small (see extraction-prompt.ts). It does not touch the timeline.
 *
 * Either pass is shown the memories loaded every session and looks up the others with a search the
 * model calls (SEARCH_TOOL), as she does in a conversation. The search also shows what is on record
 * as not to be made again (BARRED): what the owner had her forget, and what he or she set aside.
 * A conversation read again later, as after starting over, would otherwise bring those back.
 *
 * One pass runs at a time, with the model chosen in the assistant's settings; without one, nothing
 * runs. Only original words from selected periods are read (memory_entries in store.ts).
 * Both passes can look up, revise and merge all shared memories independently of that choice.
 * Neither pass changes a memory or a timeline line the owner changed last, nor whether a memory
 * is loaded every session once the owner chose that. Changes are checked against what the model was
 * shown, so one the owner or the assistant made meanwhile is never overwritten. When something was
 * forgotten while the model read, it may have been shown that very thing, in the words it read, the
 * lines of the timeline or the memories beside them: nothing of its reply is kept and the pass runs
 * again on what is left. Open sessions are not told: they load the latest memories when they start
 * again.
 */

/** A tool the model may call while it reads; `run` answers it at once. */
export interface ModelTool { name: string; description: string; parameters: object; run(args: Record<string, unknown>): string }

/** Sends one prompt to the chosen model and returns the text of its reply. */
export interface ExtractionModel {
  /** `tools`: what the model may call first, in at most `rounds` rounds of calls before it answers. */
  complete(model: AssistantModelRef, prompt: ModelPrompt, signal: AbortSignal, tools?: { list: readonly ModelTool[]; rounds: number }, speed?: ModelSpeedTier): Promise<string>;
}

/** A failure whose message the owner sees as it is. */
export class ExtractionModelError extends Error {}

export interface ExtractionTiming {
  /** A conversation is read once nothing was added to it for this long, */
  idleMs: number;
  /** or once this many characters said wait in it. */
  busyChars: number;
  /** At most how many characters said one extraction reads; words longer than that are read alone. */
  chunkChars: number;
  /** How often to look for work while there is none. */
  tickMs: number;
  /** Dreaming waits until all selected conversations have been quiet for this long, */
  quietMs: number;
  /** and then runs once this many memories changed, */
  dreamChanges: number;
  /** or this long after it last ran when any changed. */
  dreamIntervalMs: number;
}

export const DEFAULT_EXTRACTION_TIMING: ExtractionTiming = {
  idleMs: 10 * 60_000,
  busyChars: 60_000,
  chunkChars: 24_000,
  tickMs: 60_000,
  quietMs: 30 * 60_000,
  dreamChanges: 20,
  dreamIntervalMs: 12 * 3_600_000,
};

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
/** A part the model answered in a form that cannot be read this many times is passed over. */
const UNREADABLE_ATTEMPTS = 3;
/**
 * So is a part whose call failed this many times in a row while the model answered PROBE right after
 * each, once the model has read some other part in the meantime.
 */
const REFUSED_ATTEMPTS = 3;
/**
 * Asked right after a part's call failed, to tell that part's trouble from an outage: a model that
 * answers this is reachable now. Costs a few tokens, and only when a call has failed. It does not show
 * that a whole reading works (the persona, the tools, the length), which is why a part is passed over
 * only once another part was read too.
 */
const PROBE: ModelPrompt = { system: "这是一次连通检查。", prompt: "只回复一个字：好。" };
/**
 * Memories on record as not to be made again, as an SQL condition on `memories`: forgotten at the
 * owner's word, or set aside by the owner or by her in a conversation. What the background itself
 * set aside (a merged part, a memory starting over put away) is not among them.
 */
const BARRED = "(state = 'forgotten' OR (state = 'retired' AND author IN ('owner', 'assistant')))";
const ENTRIES_PER_READ = 400;
/** Words already read shown again before a part, for its start to make sense: the last of them, up to this much. */
const LEAD_IN_ENTRIES = 8;
const LEAD_IN_CHARS = 3_000;
/**
 * Memories one dream checks, each with every place it was said, whole: at most this many, and while
 * they fit in DREAM_FOCUS_CHARS. A first memory said in more words than that shows what fits.
 */
const DREAM_FOCUS = 60;
const DREAM_FOCUS_CHARS = 40_000;
/** A conversation's latest timeline lines shown to extraction, for it to extend. */
const EPISODES_SHOWN = 5;

/** A part passed over, being read again from after `after` through `through`. */
interface SkippedPart { id: number; after: number; through: number }
/** `key` names what a pass reads, so that failures of the same part are counted together. */
type Job = { kind: "extract"; key: string; sessionId: string; part?: SkippedPart } | { kind: "dream"; key: string };
/**
 * A part whose model call failed: how often, when it may be tried again, after how many failures in a
 * row the model was found working, and whether the model read anything else since this part first failed.
 */
interface Refusal { attempts: number; notBefore: number; proven: number; othersRead: boolean }

export class AssistantExtraction {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  private cancel = new AbortController();
  /** Why the last pass failed, for the owner to know, until a pass works again. */
  private failure: string | undefined;
  /** Failed passes in a row, and when the next may start: an outage is not hammered. */
  private streak = 0;
  private retryAt = 0;
  /** The last part passed over, for the owner to know. */
  private notice: string | undefined;
  private readonly unreadable = new Map<string, number>();
  private readonly refused = new Map<string, Refusal>();
  /** Invalidates work started before a reorganization or withdrawal of a memory source. */
  private generation = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly memories: AssistantMemories,
    private readonly timeline: AssistantTimeline,
    private readonly documents: Pick<AssistantDocuments, "get">,
    private readonly model: ExtractionModel,
    private readonly timing: ExtractionTiming = DEFAULT_EXTRACTION_TIMING,
    private readonly log: (message: string) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.cancel.signal.aborted) this.cancel = new AbortController();
    this.schedule(0);
  }

  /** Stops looking for work and cancels a model call under way; its part is read again next time. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.cancel.abort();
    await this.running;
  }

  /** Whether a pass runs or one is due now; what the evaluation script waits on. */
  busy(): boolean {
    return this.running !== undefined || (this.settings().extractionModel !== undefined && this.streak === 0 && this.nextJob(this.now()) !== undefined);
  }

  settings(): AssistantSettings {
    const value = this.meta("extraction_model");
    return {
      ...(value === undefined ? {} : { extractionModel: JSON.parse(value) as AssistantModelRef }),
      extractionSpeed: (this.meta("extraction_speed") ?? "standard") as ModelSpeedTier,
    };
  }

  /**
   * A new model starts at once and is given a fresh start after earlier failures; the parts passed
   * over are read again with it.
   */
  setModel(model: AssistantModelRef | null): AssistantSettings {
    const before = this.settings().extractionModel;
    this.memories.write(() => {
      if (model === null) this.db.prepare("DELETE FROM meta WHERE key = 'extraction_model'").run();
      else this.setMeta("extraction_model", JSON.stringify({ provider: model.provider, id: model.id }));
      if (model !== null && (before?.provider !== model.provider || before.id !== model.id)) this.db.prepare("UPDATE skipped_parts SET due = 1").run();
    });
    this.restart();
    return this.settings();
  }

  /** Only a real change starts a new period. In particular a repeated "on" preserves its start. */
  setMemorySource(sourceId: string, enabled: boolean): void {
    const changed = this.memories.write(() => {
      const { changes } = enabled
        ? this.db.prepare(`INSERT INTO memory_inputs (source_id, period, since_ms) VALUES (?, 1, ?)
            ON CONFLICT (source_id) DO UPDATE SET period = period + 1, since_ms = excluded.since_ms
            WHERE since_ms IS NULL`).run(sourceId, this.now())
        : this.db.prepare("UPDATE memory_inputs SET since_ms = NULL WHERE source_id = ? AND since_ms IS NOT NULL").run(sourceId);
      if (!changes) return false;
      if (!enabled) {
        this.db.prepare(`UPDATE sessions AS s SET waiting_chars = 0, recorded_ms = 0, extracted_through = 0 WHERE ${SESSION_INPUT} = ?`).run(sourceId);
        this.db.prepare(`DELETE FROM skipped_parts WHERE session_id IN (SELECT session_id FROM sessions s WHERE ${SESSION_INPUT} = ?)`).run(sourceId);
      }
      return true;
    });
    // A dream or extraction of another session may also have been shown its words.
    if (changed && !enabled) this.invalidate();
  }

  /**
   * The owner starts over with `model`: what the background made is set aside, its memories among
   * the retired, where each can be restored, and its timeline lines removed; selected conversations
   * are read again. What the owner or she wrote or changed stays, and so does whatever
   * the owner had her forget, with the lines that went with it.
   */
  reorganize(model: AssistantModelRef): AssistantReorganizeResult {
    const counts = this.memories.write(() => {
      // Only set aside what can be rebuilt in full. A shared memory with even one
      // out-of-scope source stays available for comparison during the new pass.
      const made = this.db.prepare(`SELECT * FROM memories m WHERE m.state = 'active' AND m.resident_fixed = 0
        AND EXISTS (SELECT 1 FROM memory_sources p WHERE p.memory_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM memory_sources p WHERE p.memory_id = m.id
          AND NOT EXISTS (SELECT 1 FROM memory_entries e WHERE e.id = p.entry_row))
        AND NOT EXISTS (SELECT 1 FROM memory_changes c WHERE c.memory_id = m.id AND c.author IN ('owner', 'assistant'))`).all() as unknown as MemoryRow[];
      // Set aside as the background's own doing: what the owner himself set aside is not made again (BARRED), these are.
      for (const row of made) this.memories.change(row, { state: "retired" }, "extraction");
      const lines = this.db.prepare(`DELETE FROM episodes WHERE edited = 0
        AND EXISTS (SELECT 1 FROM memory_entries e WHERE e.id = episodes.from_row)
        AND NOT EXISTS (SELECT 1 FROM episodes_forgotten_with w WHERE w.episode_id = episodes.id)`).run();
      this.db.prepare("DELETE FROM skipped_parts").run();
      this.db.prepare(`UPDATE sessions SET extracted_through = 0, waiting_chars = (SELECT coalesce(sum(length(text)), 0) FROM memory_entries e
        WHERE e.session_id = sessions.session_id AND ${SPOKEN})`).run();
      this.setMeta("extraction_model", JSON.stringify({ provider: model.provider, id: model.id }));
      return { retiredMemories: made.length, removedLines: Number(lines.changes) };
    });
    this.invalidate();
    return { extractionModel: { provider: model.provider, id: model.id }, ...counts };
  }

  /** Cancel what is in flight and discard even a late successful reply to the old prompt. */
  private invalidate(): void {
    this.generation += 1;
    if (this.running) {
      this.cancel.abort();
      this.cancel = new AbortController();
    }
    this.restart();
  }

  /** After the owner's change: earlier failures are forgotten and the next pass may start at once. */
  private restart(): void {
    this.failure = undefined;
    this.streak = 0;
    this.retryAt = 0;
    this.notice = undefined;
    this.unreadable.clear();
    this.refused.clear();
    if (!this.running) this.schedule(0);
  }

  status(): AssistantExtractionStatus {
    const model = this.settings().extractionModel;
    const { count } = this.db.prepare("SELECT count(*) AS count FROM sessions WHERE waiting_chars > 0").get() as { count: number };
    const { skipped } = this.db.prepare("SELECT count(*) AS skipped FROM skipped_parts").get() as { skipped: number };
    const lastRun = this.meta("last_run_ms");
    const problem = this.failure ?? this.notice;
    const failed = this.streak > 0;
    return {
      state: model === undefined ? "off" : failed ? "failed" : this.running ? "working" : "idle",
      ...(model === undefined ? {} : { model }),
      waitingSessions: count,
      ...(skipped === 0 ? {} : { skippedParts: skipped }),
      ...(lastRun === undefined ? {} : { lastRunAt: new Date(Number(lastRun)).toISOString() }),
      ...(problem === undefined ? {} : { lastError: problem }),
      ...(failed ? { retryAt: new Date(this.retryAt).toISOString() } : {}),
    };
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), Math.max(0, delayMs));
    this.timer.unref();
  }

  private tick(): void {
    if (this.stopped || this.running) return;
    const model = this.settings().extractionModel;
    // Choosing a model starts it again.
    if (model === undefined) return;
    const now = this.now();
    if (now < this.retryAt) { this.schedule(this.retryAt - now); return; }
    const job = this.nextJob(now);
    if (!job) { this.schedule(this.timing.tickMs); return; }
    const generation = this.generation;
    this.running = (async () => {
      try {
        if (job.kind === "extract") await this.extract(job, model);
        else await this.dream(job, model);
        if (generation !== this.generation) return;
        this.failure = undefined;
        this.streak = 0;
        this.retryAt = 0;
        this.setMeta("last_run_ms", String(this.now()));
      } catch (error) {
        if (!this.stopped && generation === this.generation) this.fail(error);
      }
    })().finally(() => {
      this.running = undefined;
      // Straight on to the next part; a failure waits for its retry.
      this.schedule(this.retryAt - this.now());
    });
  }

  /**
   * What to do next: a part passed over that is due again, then the conversation whose unread words
   * are oldest, then dreaming once all is quiet. A part whose model call failed gives way to everything
   * that has not failed, so one conversation the model service refuses does not hold up the others;
   * it is tried again after them, once its own wait is over. Of several that failed, the one waiting
   * longest goes first, so they take turns and one that always fails cannot keep the others from
   * their next try.
   */
  private nextJob(now: number): Job | undefined {
    // One more than the parts that failed: enough to find one that has not, if there is any.
    const room = this.refused.size + 1;
    const parts = this.db.prepare("SELECT id, session_id, after_row, through_row FROM skipped_parts WHERE due = 1 ORDER BY after_row LIMIT ?")
      .all(room) as Array<{ id: number; session_id: string; after_row: number; through_row: number }>;
    const sessions = this.db.prepare(`SELECT s.session_id, s.extracted_through FROM sessions s WHERE s.waiting_chars > 0 AND (s.recorded_ms <= ? OR s.waiting_chars >= ?)
      ORDER BY (SELECT min(id) FROM memory_entries e WHERE e.session_id = s.session_id AND e.id > s.extracted_through AND ${SPOKEN}) LIMIT ?`)
      .all(now - this.timing.idleMs, this.timing.busyChars, room) as Array<{ session_id: string; extracted_through: number }>;
    const reading: Job[] = [
      ...parts.map((part) => ({ kind: "extract" as const, key: `part ${part.id}:${part.after_row}`, sessionId: part.session_id, part: { id: part.id, after: part.after_row, through: part.through_row } })),
      ...sessions.map((session) => ({ kind: "extract" as const, key: `${session.session_id}:${session.extracted_through}`, sessionId: session.session_id })),
    ];
    const fresh = reading.find((job) => !this.refused.has(job.key));
    if (fresh) return fresh;
    const dream = this.dreamDue(now);
    if (dream && !this.refused.has(dream.key)) return dream;
    const due = (job: Job): number => this.refused.get(job.key)!.notBefore;
    return [...reading, ...(dream ? [dream] : [])].filter((job) => now >= due(job))
      .reduce<Job | undefined>((first, job) => (first === undefined || due(job) < due(first) ? job : first), undefined);
  }

  /** Dreaming, once selected conversations are quiet and enough memories changed or enough time passed. */
  private dreamDue(now: number): Job | undefined {
    const { latest } = this.db.prepare("SELECT max(recorded_ms) AS latest FROM sessions WHERE recorded_ms > 0").get() as { latest: number | null };
    if (latest !== null && latest > now - this.timing.quietMs) return undefined;
    const dreamedThrough = Number(this.meta("dreamed_through") ?? 0);
    const { changed } = this.db.prepare(`SELECT count(DISTINCT m.id) AS changed FROM memory_changes c JOIN memories m ON m.id = c.memory_id
      WHERE c.id > ? AND c.author IN ('extraction', 'assistant') AND m.state = 'active' AND m.author <> 'owner'`).get(dreamedThrough) as { changed: number };
    if (changed === 0) return undefined;
    const dreamed = Number(this.meta("dreamed_ms") ?? 0);
    return changed >= this.timing.dreamChanges || now - dreamed >= this.timing.dreamIntervalMs ? { kind: "dream", key: `dream:${dreamedThrough}` } : undefined;
  }

  /**
   * Reads the next part of one conversation, or of a part passed over before, and applies what the
   * model makes of it.
   */
  private async extract(job: Extract<Job, { kind: "extract" }>, model: AssistantModelRef): Promise<void> {
    const { sessionId, part, key } = job;
    const generation = this.generation;
    const forgetting = forgettings(this.db);
    const after = part?.after ?? (this.db.prepare("SELECT extracted_through FROM sessions WHERE session_id = ?").get(sessionId) as { extracted_through: number }).extracted_through;
    const rows = this.db.prepare(`SELECT * FROM memory_entries WHERE session_id = ? AND id > ? AND id <= ? AND ${SPOKEN} ORDER BY id LIMIT ?`)
      .all(sessionId, after, part?.through ?? Number.MAX_SAFE_INTEGER, ENTRIES_PER_READ) as unknown as MemoryEntryRow[];
    const lines: string[] = [];
    const refs: number[] = [];
    const rowById = new Map<number, EntryRow>();
    let through = after;
    let chars = 0;
    for (const row of rows) {
      const line = spokenLine(row);
      // The part ends before words that would take it past chunkChars; longer words are read alone.
      if (line !== undefined && lines.length > 0 && chars + line.length > this.timing.chunkChars) break;
      through = row.id;
      if (line === undefined) continue;
      lines.push(line);
      refs.push(row.id);
      rowById.set(row.id, row);
      chars += line.length;
    }
    const read = () => (part ? this.partRead(part, through) : this.advance(sessionId, through));
    if (lines.length === 0) {
      // Nothing in this part to read: words the owner had her forget.
      this.memories.write(read);
      this.refused.delete(key);
      return;
    }
    /** This model cannot read the part: it is noted for the next model, and reading goes on past it. */
    const setAside = () => this.memories.write(() => {
      if (part) this.db.prepare("UPDATE skipped_parts SET due = 0 WHERE id = ?").run(part.id);
      else {
        this.db.prepare("INSERT INTO skipped_parts (session_id, after_row, through_row) VALUES (?, ?, ?)").run(sessionId, after, through);
        this.advance(sessionId, through);
      }
    });
    const leadIn = this.leadIn(sessionId, after);
    const resident = this.residentShown();
    const shownEpisodes = this.timeline.latestOf(sessionId, EPISODES_SHOWN, rowById.get(refs[0]!)!.at_ms);
    const found = new Map<number, MemoryRow>();
    const [persona, notes] = await Promise.all([this.documents.get("persona"), this.documents.get("notes")]);
    if (this.stopped || generation !== this.generation) return;
    let reply: string;
    try {
      reply = await this.model.complete(model, extractionPrompt({ persona: persona.text, notes: notes.text, resident, episodes: shownEpisodes, leadIn, lines }), this.cancel.signal,
        { list: [this.searchTool(found)], rounds: SEARCH_ROUNDS }, this.settings().extractionSpeed);
    } catch (error) {
      // Everything is being read again from the start, or the service is stopping: not this part's
      // failure, neither before nor after asking whether the model answers at all. Nor is it when
      // something was forgotten meanwhile: the part is no longer what the model was sent.
      if (generation !== this.generation || this.outdated(forgetting, key)) return;
      if (this.stopped) throw error;
      const working = await this.answers(model);
      if (generation !== this.generation || this.outdated(forgetting, key)) return;
      if (this.stopped || !this.refuse(key, working)) throw error;
      setAside();
      this.notice = "有一段对话，整理记忆用的模型每次都读不成（模型服务对这一段一直报错，问它别的它答得出），这段先跳过了。已经记下是哪段，换一个模型或从头整理时会重新读它。";
      this.log(`Assistant extraction passed over part of session ${sessionId} after repeated failures: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // The owner started over or withdrew a source while this pass was running.
    if (generation !== this.generation) return;
    this.answered(key);
    let parsed: ReturnType<typeof parseExtractionReply>;
    try {
      parsed = parseExtractionReply(reply, lines.length);
    } catch (error) {
      if (!(error instanceof ReplyFormatError)) throw error;
      if (this.outdated(forgetting, key)) return;
      if (this.passOver(key)) {
        setAside();
        this.notice = "整理记忆用的模型对一段对话的回答看不懂，试了三次都这样，这段先跳过了。已经记下是哪段，换一个模型或从头整理时会重新读它。经常这样的话，在助手设置里换一个更强的模型。";
        this.log(`Assistant extraction passed over part of session ${sessionId}: ${error.message}`);
        return;
      }
      throw new ExtractionModelError("整理记忆用的模型的回答不是约定的格式，这段对话稍后再试。");
    }
    const known = new Map([...resident.map((memory) => memory.row), ...found.values()].map((row) => [row.id, row] as const));
    const knownEpisodes = new Map(shownEpisodes.map((row) => [row.id, row] as const));
    this.memories.write(() => {
      // Something was forgotten while the model read: it may have been shown that very thing, and any
      // line or memory it wrote may tell of it. A line it rewrites was changed meanwhile: it wrote from
      // what was put right since. None of this reply is kept; the part is read again as things are now.
      if (this.outdated(forgetting, key)) return;
      if (parsed.timeline.some((change) => change.do === "rewrite" && this.changedSince(change.id, knownEpisodes))) return;
      for (const change of parsed.timeline) {
        const sources = change.from.map((ref) => refs[ref - 1]!);
        // The line covers the entries it names: from the earliest said to the latest.
        const covered = sources.map((id) => rowById.get(id)!);
        const first = covered.reduce((earliest, row) => (row.at_ms < earliest.at_ms ? row : earliest));
        const last = covered.reduce((latest, row) => (row.at_ms > latest.at_ms ? row : latest));
        const from = { row: first.id, at: first.at, at_ms: first.at_ms };
        const to = { row: last.id, at: last.at, at_ms: last.at_ms };
        // A line that may not be rewritten (the owner's, or one the model was not shown) keeps its
        // words; what was read now still lands on the timeline, on a line of its own.
        const row = change.do === "rewrite" ? this.changeableEpisode(change.id, knownEpisodes) : undefined;
        if (row) knownEpisodes.set(row.id, this.timeline.change(row, { text: change.text, from, to }, "extraction"));
        else this.timeline.insert(sessionId, from, to, change.text, "extraction");
      }
      for (const change of parsed.changes) {
        const sources = change.from.map((ref) => refs[ref - 1]!);
        // Work reports belong on the timeline. On their own they cannot change memories of the owner.
        if (sources.every((id) => rowById.get(id)?.kind === "work")) continue;
        if (change.do === "add") {
          // Word for word what the owner had her forget or set aside: not made again, whatever the model made of the search.
          if (!this.barred(change.text)) this.memories.insert(change.topic, change.text, change.resident, "extraction", sources);
          continue;
        }
        const row = this.changeable(change.id, known);
        if (!row) continue;
        if (change.do === "rewrite") {
          if (this.barred(change.text)) continue;
          this.apply(row, { text: change.text }, "extraction", known);
          this.memories.addSources(row.id, sources);
        } else {
          this.apply(row, { state: "retired" }, "extraction", known);
        }
      }
      read();
    });
    this.unreadable.delete(key);
  }

  /** Checks the memories changed since the last dream against what they came from and tidies them. */
  private async dream(job: Extract<Job, { kind: "dream" }>, model: AssistantModelRef): Promise<void> {
    const generation = this.generation;
    const forgetting = forgettings(this.db);
    const dreamedThrough = Number(this.meta("dreamed_through") ?? 0);
    const { latest } = this.db.prepare("SELECT coalesce(max(id), 0) AS latest FROM memory_changes").get() as { latest: number };
    const focusRows = this.dreamFocus(dreamedThrough, latest, DREAM_FOCUS);
    // Each memory with the words it came from, whole, while they fit; at least one.
    const focus: ShownMemory[] = [];
    let chars = 0;
    for (const { last_change: _last, ...row } of focusRows) {
      const sources = this.sourcesOf(row.id);
      const size = row.text.length + sources.reduce((sum, source) => sum + source.length, 0);
      if (focus.length > 0 && chars + size > DREAM_FOCUS_CHARS) break;
      if (size <= DREAM_FOCUS_CHARS) {
        chars += size;
        focus.push({ row, sources });
        continue;
      }
      const shown: string[] = [];
      let room = DREAM_FOCUS_CHARS - row.text.length;
      for (const source of sources) {
        if (shown.length > 0 && source.length > room) break;
        shown.push(source);
        room -= source.length;
      }
      chars = DREAM_FOCUS_CHARS;
      focus.push({ row, sources: shown, unshownSources: sources.length - shown.length });
    }
    // More than one dream holds: the rest come next time, after the newest change this one covers.
    const through = focus.length < focusRows.length || focusRows.length === DREAM_FOCUS ? focusRows[focus.length - 1]?.last_change ?? latest : latest;
    const finish = () => { this.setMeta("dreamed_through", String(through)); this.setMeta("dreamed_ms", String(this.now())); };
    if (focus.length === 0) { this.memories.write(finish); return; }
    const focusIds = new Set(focus.map((memory) => memory.row.id));
    const resident = this.residentShown().filter((memory) => !focusIds.has(memory.row.id));
    const residentTotal = this.db.prepare("SELECT count(*) AS count, coalesce(sum(length(text)), 0) AS chars FROM memories WHERE state = 'active' AND resident = 1").get() as { count: number; chars: number };
    const found = new Map<number, MemoryRow>();
    const [persona, notes] = await Promise.all([this.documents.get("persona"), this.documents.get("notes")]);
    if (this.stopped || generation !== this.generation) return;
    let reply: string;
    try {
      reply = await this.model.complete(model, dreamPrompt({ persona: persona.text, notes: notes.text, focus, resident, residentTotal }), this.cancel.signal,
        { list: [this.searchTool(found)], rounds: SEARCH_ROUNDS }, this.settings().extractionSpeed);
    } catch (error) {
      if (generation !== this.generation || this.outdated(forgetting, job.key)) return;
      if (this.stopped) throw error;
      const working = await this.answers(model);
      if (generation !== this.generation || this.outdated(forgetting, job.key)) return;
      if (this.stopped || !this.refuse(job.key, working)) throw error;
      this.memories.write(finish);
      this.notice = "整理记忆时，模型服务对这一批记忆一直报错（问它别的它答得出），这次整理跳过了。记忆都还在，只是这一批没有对照原话再检查。";
      this.log(`Assistant dreaming passed over its changes after repeated failures: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // This batch may include words from a source the owner has just withdrawn.
    if (generation !== this.generation) return;
    this.answered(job.key);
    let parsed: ReturnType<typeof parseDreamReply>;
    try {
      parsed = parseDreamReply(reply);
    } catch (error) {
      if (!(error instanceof ReplyFormatError)) throw error;
      if (this.outdated(forgetting, job.key)) return;
      if (this.passOver(job.key)) {
        this.memories.write(finish);
        this.notice = "整理记忆时，模型的回答看不懂，试了三次都这样，这次整理跳过了。经常这样的话，在助手设置里换一个更强的模型。";
        this.log(`Assistant dreaming passed over its changes: ${error.message}`);
        return;
      }
      throw new ExtractionModelError("整理记忆时，模型的回答不是约定的格式，稍后再试。");
    }
    const shown = [...focus, ...resident].map(memory => memory.row);
    const known = new Map([...shown, ...found.values()].map((row) => [row.id, row] as const));
    this.memories.write(() => {
      // Something was forgotten while the model looked: these memories are looked at again as they are now.
      if (this.outdated(forgetting, job.key)) return;
      for (const change of parsed.changes) {
        if (change.do === "merge") { this.merge(change.ids, change.text, change.topic, change.resident, known); continue; }
        const row = this.changeable(change.id, known);
        if (!row) continue;
        if (change.do === "rewrite") { if (!this.barred(change.text)) this.apply(row, { text: change.text }, "dreaming", known); }
        else if (change.do === "retire") this.apply(row, { state: "retired" }, "dreaming", known);
        else if (row.resident_fixed === 0) this.apply(row, { resident: change.resident }, "dreaming", known);
      }
      finish();
    });
    this.unreadable.delete(job.key);
  }

  /** Inside a write: one new memory said wherever its parts were, which are retired into it. */
  private merge(ids: number[], text: string, topic: AssistantMemoryTopic | undefined, resident: boolean | undefined, known: Map<number, MemoryRow>): void {
    // Its parts stay as they are when the merged memory would say what is not to be made again.
    if (this.barred(text)) return;
    const rows = ids.map((id) => this.changeable(id, known));
    if (rows.some((row) => row === undefined)) return;
    const parts = rows as MemoryRow[];
    // A part whose loading the owner chose keeps that choice in the merged memory.
    const fixed = [...new Set(parts.filter((row) => row.resident_fixed === 1).map((row) => row.resident === 1))];
    if (fixed.length > 1) return;
    const sources = (this.db.prepare(`SELECT DISTINCT entry_row FROM memory_sources WHERE memory_id IN (${parts.map(() => "?").join(", ")})`)
      .all(...parts.map((row) => row.id)) as Array<{ entry_row: number }>).map((row) => row.entry_row);
    const merged = this.memories.insert(
      topic ?? parts[0]!.topic as AssistantMemoryTopic, text,
      fixed[0] ?? resident ?? parts.some((row) => row.resident === 1), "dreaming", sources, fixed.length === 1,
    );
    for (const row of parts) this.apply(row, { state: "retired", supersededBy: merged.id }, "dreaming", known);
  }

  /** Inside a write: one change, after which later changes of the same reply see this version. */
  private apply(row: MemoryRow, change: Parameters<AssistantMemories["change"]>[1], author: "extraction" | "dreaming", known: Map<number, MemoryRow>): void {
    known.set(row.id, this.memories.change(row, change, author));
  }

  /**
   * Inside a write: the memory as the model was shown it, if it may still change: in use, not last
   * changed by the owner, and not changed by anyone since but this same reply.
   */
  private changeable(id: number, known: Map<number, MemoryRow>): MemoryRow | undefined {
    const shown = known.get(id);
    if (!shown) return undefined;
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as unknown as MemoryRow | undefined;
    if (!row || row.revision !== shown.revision || row.state !== "active" || row.author === "owner") return undefined;
    return row;
  }

  /**
   * Whether something was forgotten since a pass took `forgetting` at its start. What the model was
   * sent is then no longer what is there: nothing it made is kept, and its failure is not counted
   * against the part, which is read again as it is now.
   */
  private outdated(forgetting: number, key: string): boolean {
    if (forgettings(this.db) === forgetting) return false;
    this.unreadable.delete(key);
    this.refused.delete(key);
    return true;
  }

  /** Inside a write: whether a timeline line shown to the model is no longer as it was shown: forgotten, removed or changed since. */
  private changedSince(id: number, known: Map<number, EpisodeRow>): boolean {
    const shown = known.get(id);
    if (!shown) return false;
    const row = this.db.prepare("SELECT revision, state FROM episodes WHERE id = ?").get(id) as { revision: number; state: string } | undefined;
    return !row || row.revision !== shown.revision || row.state !== "active";
  }

  /** Inside a write: the timeline line as the model was shown it, if it may still change: in use, not the owner's, and unchanged since. */
  private changeableEpisode(id: number, known: Map<number, EpisodeRow>): EpisodeRow | undefined {
    const shown = known.get(id);
    if (!shown) return undefined;
    const row = this.db.prepare("SELECT * FROM episodes WHERE id = ?").get(id) as unknown as EpisodeRow | undefined;
    if (!row || row.revision !== shown.revision || row.state !== "active" || row.author === "owner") return undefined;
    return row;
  }

  /** Inside a write: marks the conversation read through `through` and counts the words still waiting. */
  private advance(sessionId: string, through: number): void {
    this.db.prepare("UPDATE sessions SET extracted_through = max(extracted_through, ?) WHERE session_id = ?").run(through, sessionId);
    this.db.prepare(`UPDATE sessions SET waiting_chars = (SELECT coalesce(sum(length(text)), 0) FROM memory_entries e
      WHERE e.session_id = sessions.session_id AND e.id > sessions.extracted_through AND ${SPOKEN}) WHERE session_id = ?`).run(sessionId);
  }

  /** Inside a write: a part passed over is read through `through`; once all of it is, it is done. */
  private partRead(part: SkippedPart, through: number): void {
    if (through >= part.through) this.db.prepare("DELETE FROM skipped_parts WHERE id = ?").run(part.id);
    else this.db.prepare("UPDATE skipped_parts SET after_row = ? WHERE id = ?").run(through, part.id);
  }

  /** The last words said before a part, up to LEAD_IN_CHARS of them, oldest first. */
  private leadIn(sessionId: string, after: number): string[] {
    if (after === 0) return [];
    const rows = this.db.prepare(`SELECT * FROM memory_entries WHERE session_id = ? AND id <= ? AND ${SPOKEN} ORDER BY id DESC LIMIT ?`).all(sessionId, after, LEAD_IN_ENTRIES) as unknown as MemoryEntryRow[];
    const lines: string[] = [];
    let room = LEAD_IN_CHARS;
    for (const row of rows) {
      if (room <= 0) break;
      const line = spokenLine(row, room);
      if (line === undefined) continue;
      lines.unshift(line);
      room -= line.length;
    }
    return lines;
  }

  /** The same active resident memories the assistant can recall. */
  private residentShown(): ShownMemory[] {
    return (this.db.prepare("SELECT * FROM memories_with_sources WHERE state = 'active' AND resident = 1 ORDER BY id").all() as unknown as MemoryWithSources[]).map((row) => ({ row }));
  }

  /** The search the model calls while it reads; every memory it finds goes into `found`, and may then be changed. */
  private searchTool(found: Map<number, MemoryRow>): ModelTool {
    return {
      ...SEARCH_TOOL,
      run: (args) => {
        const queries = searchQueries(args);
        if (queries === undefined) return "queries 要给至少一组词。";
        return searchResultText(queries.map((words) => {
          // Those in use, which may then be changed, and those on record as not to be made again.
          const rows = this.db.prepare(`SELECT * FROM memories_with_sources WHERE (state = 'active' OR ${BARRED}) ${words.map(() => "AND text LIKE ? ESCAPE '\\'").join(" ")} ORDER BY id DESC LIMIT ?`)
            .all(...words.map((word) => `%${word.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`), SEARCH_HITS) as unknown as MemoryWithSources[];
          for (const row of rows) if (row.state === "active") found.set(row.id, row);
          return { words, rows };
        }));
      },
    };
  }

  /**
   * Memories in use, not last changed by the owner, that extraction or the assistant changed after
   * `after` (up to `through`), oldest change first, with their newest such change.
   */
  private dreamFocus(after: number, through: number, limit: number): Array<MemoryWithSources & { last_change: number }> {
    return this.db.prepare(`SELECT m.*, max(c.id) AS last_change FROM memory_changes c JOIN memories_with_sources m ON m.id = c.memory_id
      WHERE c.id > ? AND c.id <= ? AND c.author IN ('extraction', 'assistant') AND m.state = 'active' AND m.author <> 'owner'
      GROUP BY m.id ORDER BY last_change LIMIT ?`).all(after, through, limit) as unknown as Array<MemoryWithSources & { last_change: number }>;
  }

  /** Only the original words still in scope, in the order said. */
  private sourcesOf(memoryId: number): string[] {
    const rows = this.db.prepare("SELECT e.* FROM memory_sources s JOIN memory_entries e ON e.id = s.entry_row WHERE s.memory_id = ? ORDER BY e.id").all(memoryId) as unknown as MemoryEntryRow[];
    return rows.map((row) => spokenLine(row)).filter((line): line is string => line !== undefined);
  }

  /**
   * Inside a write: whether a memory saying exactly this is on record as not to be made again.
   * Whatever the model made of its search, the background writes no memory in those very words: not
   * as a new one, a rewritten one or a merged one.
   */
  private barred(text: string): boolean {
    return this.db.prepare(`SELECT 1 FROM memories WHERE ${BARRED} AND text = ? LIMIT 1`).get(text) !== undefined;
  }

  /** Counts an unreadable reply for one part; true once it is to be passed over. */
  private passOver(key: string): boolean {
    const attempts = (this.unreadable.get(key) ?? 0) + 1;
    if (attempts < UNREADABLE_ATTEMPTS) { this.unreadable.set(key, attempts); return false; }
    this.unreadable.delete(key);
    return true;
  }

  /**
   * Counts a failed model call for one part; true once it is to be passed over. `working`: the model
   * answered PROBE right after this failure. A part is passed over when the trouble is its own: its
   * call failed REFUSED_ATTEMPTS times in a row with the model reachable each time, and the model
   * read some other part since it first failed. A failure with the model not answering is an outage
   * and starts that count again; and while no part can be read at all, the trouble is with the
   * readings themselves (the model, its settings, what every reading carries), not with one part.
   * Either way nothing is passed over. Until then the part waits, longer each time, and everything
   * else goes first.
   */
  private refuse(key: string, working: boolean): boolean {
    const refusal = this.refused.get(key) ?? { attempts: 0, notBefore: 0, proven: 0, othersRead: false };
    refusal.attempts += 1;
    refusal.proven = working ? refusal.proven + 1 : 0;
    if (refusal.proven >= REFUSED_ATTEMPTS && refusal.othersRead) { this.refused.delete(key); return true; }
    refusal.notBefore = this.now() + RETRY_DELAYS_MS[Math.min(refusal.attempts - 1, RETRY_DELAYS_MS.length - 1)]!;
    this.refused.set(key, refusal);
    return false;
  }

  /** Whether the model answers at all right now. */
  private async answers(model: AssistantModelRef): Promise<boolean> {
    try { await this.model.complete(model, PROBE, this.cancel.signal, undefined, this.settings().extractionSpeed); return true; }
    catch { return false; }
  }

  /** The model answered a reading of `key`: that part no longer fails, and readings as such work. */
  private answered(key: string): void {
    this.refused.delete(key);
    for (const refusal of this.refused.values()) refusal.othersRead = true;
  }

  private fail(error: unknown): void {
    this.streak += 1;
    this.retryAt = this.now() + RETRY_DELAYS_MS[Math.min(this.streak - 1, RETRY_DELAYS_MS.length - 1)]!;
    const reason = error instanceof Error ? error.message : String(error);
    this.failure = error instanceof ExtractionModelError
      ? reason
      : `整理记忆时出错了（${reason}）。稍后会自动再试；一直这样的话，看看 Main 上的 Dock Host 日志。`;
    this.log(`Assistant memory pass failed (${this.streak} in a row): ${reason}`);
  }

  private meta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { MEETING_NOTICE } from "../core/meeting.js";
import type { MeetingEntry, MeetingList, MeetingPage, MeetingPhase, MeetingRoom, MeetingSummary } from "../core/meeting.js";
import { hardenWindowsPrivatePath, noFollowFlag } from "../platform/private-state.js";
import {
  MAX_COLLECTION, MAX_CONTROL_LINE_BYTES, MAX_INSTANCE_LIST_RESULT_BYTES, ProtocolValidationError,
} from "./protocol.js";

export interface Invitation {
  id: string;
  instanceId: string;
  phase: MeetingPhase;
  round: number;
  version: number;
  /** Defined only while an invitation is in flight or has been accepted. */
  generation?: number;
  through?: number;
  /** The entry that caused this request, even if more entries arrive before dispatch. */
  trigger?: number;
  /** The owner turned automatic replies off after dispatch. Don't wait for this seat. */
  released?: true;
}

/** The private part of a meeting never goes into a public result or a transcript entry. */
export interface MeetingRecord {
  room: MeetingRoom;
  members: Array<{ instanceId: string; creation: string; session: string; joinedAfter: number; seen: number }>;
  invitations: Invitation[];
  first: "new" | "sealed" | "published";
  reviewing?: true;
  topic?: number;
  proposal?: number;
}

export type NewEntry = Omit<MeetingEntry, "sequence">;

function encoded(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }

// The room travels with each transcript page. Reserve one maximum-sized
// public entry and the protocol envelope even when a seat's status changes.
const PAGE_BYTES = MAX_INSTANCE_LIST_RESULT_BYTES;
export function checkRoster(room: MeetingRoom): void {
  const seats = room.seats.map(seat => ({
    ...seat, status: "unavailable", verdict: "reserve", note: LONGEST_SEAT_NOTICE,
  }));
  const envelope = { ...room, seats, phase: "independent", state: "active", confirmedVersion: Number.MAX_SAFE_INTEGER };
  if (seats.length > MAX_COLLECTION || encoded(envelope) + PAGE_BYTES + 4096 > MAX_CONTROL_LINE_BYTES) {
    throw new ProtocolValidationError("meeting_too_large", "席位资料太长，无法随讨论一起发送。请精简身份说明后再邀请。");
  }
}
const LONGEST_SEAT_NOTICE = Object.values(MEETING_NOTICE).reduce((a, b) => encoded(a) >= encoded(b) ? a : b);

export function checkEntry(entry: NewEntry): void {
  if (encoded({ ...entry, sequence: Number.MAX_SAFE_INTEGER }) > PAGE_BYTES) {
    throw new ProtocolValidationError("meeting_too_large", "这条发言连同附件信息太长，请拆开发送。");
  }
}

function summary(room: MeetingRoom): MeetingSummary {
  const { seats: _, ...result } = room;
  return result;
}

function decode<T>(raw: unknown): T {
  if (typeof raw !== "string") throw new Error("Missing meeting record");
  return JSON.parse(raw) as T;
}

function unavailable(): ProtocolValidationError {
  return new ProtocolValidationError("meeting_storage", "内阁记录暂时无法读写。请检查 Dock 的存储目录和剩余空间，再重新打开内阁。");
}

/**
 * Only Main writes the meeting book. Keep public entries append-only so two
 * clients can read from different positions, even across a Host restart.
 * An independent opinion and its acknowledgement commit together, but the
 * opinion has no public sequence number until the first round is released.
 */
export class MeetingStore {
  static async open(path: string | undefined): Promise<MeetingStore> {
    let db: DatabaseSync | undefined;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      if (path) {
        const file = await open(path, constants.O_CREAT | constants.O_RDWR | noFollowFlag(), 0o600);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) throw unavailable();
          if (process.platform !== "win32") await file.chmod(0o600);
        } finally { await file.close(); }
        await hardenWindowsPrivatePath(path, false);
      }
      db = new DatabaseSync(path ?? ":memory:");
      return new MeetingStore(db);
    } catch {
      db?.close();
      throw unavailable();
    }
  }

  private constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meetings (
        ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, summary TEXT NOT NULL, book TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meeting_entries (
        meeting TEXT NOT NULL, sequence INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (meeting, sequence)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meeting_sealed (
        meeting TEXT NOT NULL, phase TEXT NOT NULL, entry TEXT NOT NULL
      );
    `);
  }

  close(): void { this.db.close(); }

  transaction<T>(edit: () => T): T {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const result = edit();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      if (error instanceof ProtocolValidationError) throw error;
      throw unavailable();
    }
  }

  /** A recovered Host never restarts inference on the user's behalf. */
  interrupted(): string[] {
    return this.db.prepare("SELECT id FROM meetings WHERE json_array_length(book,'$.invitations') > 0").all()
      .map(row => String(row.id));
  }

  save(book: MeetingRecord): void {
    const { room } = book;
    room.updatedAt = new Date().toISOString();
    room.revision++;
    room.memberCount = room.seats.length;
    this.db.prepare(`INSERT INTO meetings(id,summary,book) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET summary=excluded.summary, book=excluded.book`)
      .run(room.id, JSON.stringify(summary(room)), JSON.stringify(book));
  }

  get(id: string): MeetingRecord {
    const row = this.db.prepare("SELECT book FROM meetings WHERE id=?").get(id);
    if (!row) throw new ProtocolValidationError("meeting_not_found", "找不到这场会议。请回内阁重新选择。");
    return decode<MeetingRecord>(row.book);
  }

  list(before?: string, member?: { id: string; creation: string; session: string }): MeetingList {
    const records = this.db.prepare(`SELECT summary FROM meetings
      WHERE (? IS NULL OR ordinal < (SELECT ordinal FROM meetings WHERE id=?))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(book,'$.members') AS m
        WHERE m.value->>'instanceId'=? AND m.value->>'creation'=? AND m.value->>'session'=?))
      ORDER BY ordinal DESC`);
    const meetings: MeetingSummary[] = [];
    let bytes = 0;
    for (const row of records.iterate(before ?? null, before ?? null, member?.id ?? null, member?.id ?? null, member?.creation ?? null, member?.session ?? null)) {
      const room = decode<MeetingSummary>(row.summary);
      bytes += encoded(room) + 1;
      if (bytes > PAGE_BYTES || meetings.length === MAX_COLLECTION) return { meetings, next: meetings.at(-1)!.id };
      meetings.push(room);
    }
    return { meetings };
  }

  publish(room: MeetingRoom, value: NewEntry): void {
    checkEntry(value);
    const entry: MeetingEntry = { ...value, sequence: ++room.latestSequence };
    this.db.prepare("INSERT INTO meeting_entries VALUES (?,?,?)").run(room.id, entry.sequence, JSON.stringify(entry));
  }

  seal(id: string, phase: "independent" | "review", entry: NewEntry): void {
    checkEntry(entry);
    this.db.prepare("INSERT INTO meeting_sealed VALUES (?,?,?)").run(id, phase, JSON.stringify(entry));
  }

  reveal(room: MeetingRoom, phase: "independent" | "review"): NewEntry[] {
    const entries = this.db.prepare("SELECT entry FROM meeting_sealed WHERE meeting=? AND phase=? ORDER BY rowid").all(room.id, phase)
      .map(row => decode<NewEntry>(row.entry));
    for (const entry of entries) this.publish(room, entry);
    this.db.prepare("DELETE FROM meeting_sealed WHERE meeting=? AND phase=?").run(room.id, phase);
    return entries;
  }

  entry(id: string, sequence: number): MeetingEntry {
    const row = this.db.prepare("SELECT entry FROM meeting_entries WHERE meeting=? AND sequence=?").get(id, sequence);
    if (!row) throw new ProtocolValidationError("meeting_changed", "找不到要引用的发言。请重新选择。");
    return decode<MeetingEntry>(row.entry);
  }

  read(room: MeetingRoom, after = 0, independent = false): MeetingPage {
    const entries: MeetingEntry[] = [];
    let bytes = 0, more = false;
    for (const row of this.db.prepare("SELECT entry FROM meeting_entries WHERE meeting=? AND sequence>? ORDER BY sequence").iterate(room.id, after)) {
      const entry = decode<MeetingEntry>(row.entry);
      // An earlier, explicit drafting request can complete after an opening
      // begins. Its draft is available to the owner, not to independent readers.
      if (independent && entry.author) continue;
      bytes += encoded(entry);
      if ((entries.length && bytes > PAGE_BYTES) || entries.length === MAX_COLLECTION) { more = true; break; }
      entries.push(entry);
      bytes++;
    }
    return { room, entries, more };
  }

  /** The agenda, decision under review and newest unread contributions take
   * priority. Older material is always available, in full, via meeting.read. */
  material(book: MeetingRecord, after: number, trigger?: number): Pick<MeetingPage, "entries" | "more"> {
    const id = book.room.id;
    const entries = new Map<number, MeetingEntry>();
    let bytes = 0, more = false;
    const add = (entry: MeetingEntry) => {
      if (entries.has(entry.sequence) || (book.first === "sealed" && entry.author)) return true;
      const size = encoded(entry);
      if (bytes + size > PAGE_BYTES || entries.size === MAX_COLLECTION) { more = true; return false; }
      entries.set(entry.sequence, entry);
      bytes += size + 1;
      return true;
    };
    if (trigger) add(this.entry(id, trigger));
    if (book.proposal) add(this.entry(id, book.proposal));
    if (book.topic) add(this.entry(id, book.topic));
    for (const row of this.db.prepare("SELECT entry FROM meeting_entries WHERE meeting=? AND sequence>? ORDER BY sequence DESC").iterate(id, after)) {
      if (!add(decode<MeetingEntry>(row.entry))) break;
    }
    return { entries: [...entries.values()].sort((a, b) => a.sequence - b.sequence), more };
  }
}

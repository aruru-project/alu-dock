import { Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { MeetingEntry, MeetingRoom, MeetingSeat, MeetingSummary } from "../control/protocol.js";
import { safeDocumentText } from "./document-reader.js";
import { paint } from "./theme.js";

export function line(value: string): string {
  return safeDocumentText(value).replace(/\s+/gu, " ").trim();
}

const states = { ready: "Ready", active: "Active", quiet: "Quiet", paused: "Paused", closed: "Ended" };
const phases = {
  independent: "Independent", discussion: "Discussing", answer: "Answering", called: "Called", draft: "Drafting", review: "Reviewing",
};
const statuses = {
  idle: "idle", queued: "waiting", thinking: "thinking", submitted: "answered", failed: "failed", unavailable: "unavailable",
};
const verdicts = { agree: "agree", reserve: "reservations", oppose: "oppose" };
const kinds = { post: "", speak: "", ask: "asks", reply: "replies", pass: "nothing to add", propose: "plan", review: "review" };

export function summary(room: MeetingSummary): string {
  const state = room.state === "active" && room.phase ? phases[room.phase] : states[room.state];
  const plan = room.confirmedVersion ? ` · confirmed v${room.confirmedVersion}` : room.planVersion ? ` · v${room.planVersion}` : "";
  return `${state} · ${room.mode === "auto" ? "Auto" : "Manual"} · ${room.memberCount} seat${room.memberCount === 1 ? "" : "s"}${plan}`;
}

function identity(room: MeetingRoom, name: string, id: string): string {
  if (!room.seats.some(seat => seat.name === name && seat.instanceId !== id)) return name;
  const index = room.seats.findIndex(seat => seat.instanceId === id);
  return index < 0 ? `${name} · former member` : `${name} · seat ${index + 1}`;
}

export function seatLabel(seat: MeetingSeat, room: MeetingRoom): string {
  return `${seat.automatic ? "On" : "Off"} · ${statuses[seat.status]} · ${identity(room, seat.name, seat.instanceId)}`;
}

export function seatDetail(seat: MeetingSeat, version: number): string {
  return [seat.name, seat.verdict && `v${version}: ${verdicts[seat.verdict]}`, seat.note, seat.role].filter(Boolean).join(" · ");
}

export function entryLabel(entry: MeetingEntry, room: MeetingRoom): string {
  const target = entry.targetName ?? room.seats.find(seat => seat.instanceId === entry.targetId)?.name;
  return [
    `#${entry.sequence}`, entry.version && `v${entry.version}`, entry.verdict && verdicts[entry.verdict],
    entry.author ? identity(room, entry.author.name, entry.author.instanceId) : "You", kinds[entry.kind],
    entry.targetId && `→ ${target ? identity(room, target, entry.targetId) : "former member"}`,
    entry.replyTo && `↪ #${entry.replyTo}`, entry.attachments?.length && `+${entry.attachments.length} files`,
  ].filter(Boolean).join(" ");
}

export interface Page {
  render(width: number, rows: number): string[];
  handleInput(data: string): void;
  invalidate?(): void;
  dispose?(): void;
}

export interface Choice {
  id?: string;
  label: string;
  detail?: string;
  run(): void;
}

function move(data: string, index: number, count: number, page: number): number {
  if (matchesKey(data, Key.down)) index++;
  if (matchesKey(data, Key.up)) index--;
  if (matchesKey(data, Key.pageDown)) index += page;
  if (matchesKey(data, Key.pageUp)) index -= page;
  if (matchesKey(data, Key.home)) index = 0;
  if (matchesKey(data, Key.end)) index = count - 1;
  return Math.max(0, Math.min(index, count - 1));
}

function first(index: number, count: number, page: number): number {
  return Math.max(0, Math.min(index - Math.floor(page / 2), count - page));
}

/** Bind Enter to the choice shown in the last frame, including its exact Work or version. */
export class CabinetMenu implements Page {
  private selected = 0;
  private page = 1;
  private items: Choice[] = [];
  constructor(
    private readonly title: string,
    private readonly choices: () => Choice[],
    private readonly hint = "",
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.enter)) this.items[this.selected]?.run();
    else this.selected = move(data, this.selected, this.items.length, this.page);
  }

  render(width: number, rows: number): string[] {
    const id = this.items[this.selected]?.id;
    this.items = this.choices();
    const retained = id ? this.items.findIndex(item => item.id === id) : -1;
    this.selected = retained >= 0 ? retained : Math.max(0, Math.min(this.selected, this.items.length - 1));
    const selected = this.items[this.selected];
    const detail = selected?.detail ?? this.hint;
    const footer = [
      ...wrapTextWithAnsi(line(detail), width).slice(0, Math.max(1, rows - 5)).map(paint.muted),
      paint.muted(`↑↓ choose · Enter · Esc back${selected ? `  ${this.selected + 1}/${this.items.length}` : ""}`),
    ];
    this.page = Math.max(1, rows - footer.length - 3);
    const start = first(this.selected, this.items.length, this.page);
    return [paint.bold(paint.accent(line(this.title))), "",
      ...this.items.slice(start, start + this.page).map((item, i) => i + start === this.selected
        ? paint.accent(`› ${line(item.label)}`) : `  ${line(item.label)}`),
      "", ...footer];
  }
}

/** The public log is append-only. Keep a reader's place until they return to the last entry. */
export class Transcript implements Page {
  readonly entries: MeetingEntry[] = [];
  private index?: number;
  private page = 1;
  constructor(public room: MeetingRoom, private readonly action: (data: string, entry?: MeetingEntry) => void) {}

  handleInput(data: string): void {
    const last = this.entries.length - 1;
    const selected = move(data, this.index ?? last, this.entries.length, this.page);
    this.index = selected < last ? selected : undefined;
    this.action(data, this.entries[selected]);
  }

  render(width: number, rows: number): string[] {
    const room = this.room;
    const selected = this.index ?? this.entries.length - 1;
    const open = room.state !== "closed";
    const active = room.seats.filter(seat => seat.status === "thinking" || seat.status === "queued");
    const header = [paint.bold(paint.accent(`Cabinet · ${line(room.title)}`)), summary(room)];
    if (active.length) header.push(paint.running(`Round ${room.round} · ${line(active.map(seat => seat.name).join(", "))}`));
    else if (room.seats.length) header.push(paint.muted(line(room.seats.map(seat => seat.automatic ? seat.name : `${seat.name} (off)`).join(" · "))));
    const footer = [
      ...(open ? [`P post · ${this.entries.length ? "R reply · " : ""}I invite · A actions`] : []),
      "M members · V plans · Esc back",
      ...(this.entries.length ? [`↑↓ Enter read · ${selected + 1}/${this.entries.length}`] : []),
    ].map(paint.muted);
    this.page = Math.max(1, Math.floor((rows - header.length - footer.length - 2) / 2));
    const start = first(selected, this.entries.length, this.page);
    const lines = this.entries.slice(start, start + this.page).flatMap((entry, i) => {
      const label = line(entryLabel(entry, room));
      return [i + start === selected ? paint.accent(`› ${label}`) : paint.muted(`  ${label}`),
        `  ${line(entry.text)}`];
    });
    if (!lines.length) {
      lines.push(!open ? "No public posts." : room.seats.length ? "P to post a topic." : "Invite Works, then post a topic.");
      if (open) lines.push(...wrapTextWithAnsi(room.mode === "auto"
        ? "The first post starts independent replies from members with auto replies on."
        : "Posts alone won't call anyone. Use Members to call one or Actions to call all.", width));
    }
    return [...header, "", ...lines, "", ...footer];
  }
}

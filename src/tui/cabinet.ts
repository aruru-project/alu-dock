import { Editor, Key, matchesKey, truncateToWidth, wrapTextWithAnsi, type Terminal, type TUI } from "@earendil-works/pi-tui";
import { ControlClientError, type DockClient } from "../control/dock-client.js";
import { modelLabel } from "../core/instance-display-name.js";
import type { MeetingAction, MeetingEntry, MeetingList, MeetingRoom, MeetingSeat } from "../control/protocol.js";
import { humanErrorText } from "../human-control-error.js";
import { humanRelativeTime } from "../human-time.js";
import { CabinetMenu, Transcript, entryLabel, line, seatDetail, seatLabel, summary, type Choice, type Page } from "./cabinet-view.js";
import type { DockHubAction } from "./dock-hub.js";
import { DocumentReader, safeDocumentText } from "./document-reader.js";
import { runHubSurface } from "./hub-surface.js";
import { editorTheme, paint } from "./theme.js";

type Exit = Extract<DockHubAction, { kind: "attach" | "reopen" }> | "new";

export function runCabinet(terminal: Terminal, client: DockClient): Promise<Exit | undefined> {
  return runHubSurface<Exit>(terminal, (tui, finish) => {
    const surface = new Cabinet(tui, client, finish);
    return { surface, load: () => surface.load(), dispose: () => surface.dispose() };
  });
}

function cabinetError(error: unknown): string {
  if (error instanceof ControlClientError) {
    if (error.code.startsWith("meeting_")) return error.message;
    if (error.code === "capability_missing") return "Cabinet isn't available here. Update Alu Dock or press Esc to go back.";
  }
  return humanErrorText(error);
}

class Cabinet {
  focused = false;
  private active = true;
  private readonly pages: Page[] = [];
  private list: MeetingList = { meetings: [] };
  private listing = "";
  private log?: Transcript;
  private polling?: Transcript;
  private readonly timer = setInterval(() => { if (this.log) void this.refresh(this.log); }, 1000);
  private busy = "";
  private notice = "";
  private offline = false;

  constructor(private readonly tui: TUI, private readonly client: DockClient, private readonly finish: (choice?: Exit) => void) {
    this.menu("Cabinet · 内阁", () => [
      { label: "+ New meeting", detail: "Invite Works to discuss a plan. Nothing is sent until you post or call.", run: () => this.create() },
      ...this.list.meetings.map(room => ({
        id: room.id, label: `${room.title} · ${summary(room)}`,
        detail: `${summary(room)} · ${humanRelativeTime(room.updatedAt)}`,
        run: () => this.request("Opening meeting…", () => this.client.meeting(room.id), page => {
          const log = this.enter(page.room);
          log.entries.push(...page.entries);
          if (page.more) void this.refresh(log);
        }),
      })),
      ...(this.list.next ? [{ label: "Older meetings…", run: () => this.load(this.list.next) }] : []),
      { label: "Reload list", run: () => this.load() },
    ]);
  }

  // Opening Cabinet never makes creating a meeting wait for a list read.
  async load(before?: string): Promise<void> {
    if (this.listing) return;
    this.listing = "Loading meetings…";
    this.tui.requestRender();
    const previous = this.list;
    try {
      const result = await this.client.meetings(before);
      if (this.active && this.list === previous) {
        this.list = before ? { meetings: [...previous.meetings, ...result.meetings], next: result.next } : result;
      }
    } catch (error) {
      if (this.pages.length === 1) this.notice = cabinetError(error);
    } finally {
      this.listing = "";
      if (this.active) this.tui.requestRender();
    }
  }

  dispose(): void {
    this.active = false;
    clearInterval(this.timer);
    for (const page of this.pages) page.dispose?.();
  }

  invalidate(): void { this.pages.at(-1)?.invalidate?.(); }

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const message = this.busy ? `${this.busy} Ctrl+C to leave Cabinet`
      : this.offline ? "Updates stopped. Retrying… Esc to go back."
      : this.notice || (this.pages.length === 1 ? this.listing : "");
    const status = message ? wrapTextWithAnsi(line(message), width).map(paint.warning) : [];
    const available = Math.max(1, rows - status.length);
    const page = this.pages.at(-1)!.render(width, available);
    return [...page.slice(0, available), ...status].map(text => truncateToWidth(text, width));
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.ctrl("c"))) { this.finish(); return; }
    if (this.busy) return;
    this.notice = "";
    if (matchesKey(data, Key.escape)) this.back();
    else this.pages.at(-1)?.handleInput(data);
    this.tui.requestRender();
  }

  private back(): void {
    if (this.pages.length === 1) { this.finish(); return; }
    const page = this.pages.pop()!;
    page.dispose?.();
    if (page === this.log) {
      const room = this.log.room;
      const index = this.list.meetings.findIndex(item => item.id === room.id);
      if (index >= 0) this.list.meetings[index] = room;
      else this.list = { ...this.list, meetings: [room, ...this.list.meetings] };
      this.log = undefined;
      this.offline = false;
    }
  }

  private menu(title: string, items: Choice[] | (() => Choice[]), hint?: string): void {
    this.pages.push(new CabinetMenu(title, typeof items === "function" ? items : () => items, hint));
  }

  private confirm(title: string, detail: string, run: () => void): void {
    this.menu(title, [{ label: "Cancel", run: () => this.back() }, { label: title, run }], detail);
  }

  private compose(title: string, submit: (text: string) => void, initial = "", optional = false): void {
    const editor = new Editor(this.tui, editorTheme, { paddingX: 1 });
    editor.focused = true;
    editor.disableSubmit = true;
    editor.setText(safeDocumentText(initial));
    this.pages.push({
      handleInput: data => {
        if (!matchesKey(data, Key.enter)) { editor.handleInput(data); return; }
        // Keep the exact draft, including paste contents, on rejection or lost connection.
        const text = editor.getExpandedText();
        if (optional || text.trim()) submit(text);
        else this.notice = "Nothing entered. Type a value or press Esc to cancel.";
      },
      render: width => [paint.accent(line(title)), ...editor.render(width), paint.muted("Enter send · Alt+Enter ↵ · Esc back")],
      invalidate: () => editor.invalidate(),
    });
  }

  private async request<T>(message: string, send: () => Promise<T>, receive: (result: T) => void): Promise<void> {
    this.busy = message;
    this.tui.requestRender();
    try {
      const result = await send();
      if (this.active) receive(result);
    } catch (error) {
      this.notice = cabinetError(error);
    } finally {
      this.busy = "";
      if (this.active) this.tui.requestRender();
    }
  }

  private enter(room: MeetingRoom): Transcript {
    while (this.pages.length > 1) this.back();
    const log = new Transcript(room, (data, entry) => this.discuss(log, data, entry));
    this.pages.push(log);
    this.log = log;
    return log;
  }

  private async refresh(log: Transcript): Promise<void> {
    if (this.polling === log) return;
    this.polling = log;
    try {
      while (this.active && this.log === log) {
        const page = await this.client.meeting(log.room.id, log.entries.at(-1)?.sequence);
        if (!this.active || this.log !== log) return;
        this.offline = false;
        log.entries.push(...page.entries);
        // Seat changes don't advance the log. A concurrent action can also return a newer room.
        if (page.room.revision >= log.room.revision) log.room = page.room;
        this.tui.requestRender();
        if (!page.more) break;
      }
    } catch {
      if (this.active && this.log === log) { this.offline = true; this.tui.requestRender(); }
    } finally {
      if (this.polling === log) this.polling = undefined;
    }
  }

  private act(action: MeetingAction): void {
    void this.request("Sending…", () => this.client.actMeeting(action), room => {
      const log = this.log ?? this.enter(room);
      while (this.pages.length > 2) this.back();
      if (room.revision >= log.room.revision) log.room = room;
      this.notice = action.kind === "invite" ? `${action.name} joined.`
        : action.kind === "automatic" ? `Auto replies ${action.automatic ? "on" : "off"}.`
        : action.kind === "interrupt" ? "Interruption requested." : "Saved.";
      void this.refresh(log);
    });
  }

  private create(): void {
    this.compose("Meeting title", title => this.menu(line(title), [
      { label: "Automatic", detail: "A topic starts independent replies, then open discussion.", run: () => this.act({ kind: "create", title, mode: "auto" }) },
      { label: "Manual", detail: "Post freely. Call members when you want a reply.", run: () => this.act({ kind: "create", title, mode: "manual" }) },
    ]));
  }

  private discuss(log: Transcript, data: string, entry?: MeetingEntry): void {
    const room = log.room;
    const meetingId = room.id;
    const key = data.toLowerCase();
    if (entry && matchesKey(data, Key.enter)) this.read(log, entry);
    else if (key === "m") this.members(log);
    else if (key === "v") this.plans(log);
    else if (room.state !== "closed") {
      if (key === "i") this.invite(log);
      if (key === "p") this.compose("Public post", text => this.act({ kind: "post", meetingId, text }));
      if (key === "r" && entry) this.compose(`Public reply to #${entry.sequence}`, text => this.act({ kind: "post", meetingId, text, replyTo: entry.sequence }));
      if (key === "a") this.menu("Meeting actions", () => this.roomActions(log));
    }
  }

  private roomActions(log: Transcript): Choice[] {
    const { id: meetingId, state, mode } = log.room;
    if (state === "closed") return [{ label: "Meeting ended · back", run: () => this.back() }];
    const paused = state === "paused";
    const manual = mode === "manual";
    return [
      { label: paused ? "Resume" : "Pause", detail: "Pausing defers new calls. Current turns can finish.", run: () => this.act({ kind: paused ? "resume" : "pause", meetingId }) },
      { label: "Call all", detail: "Ask all members with auto replies on for another round.", run: () => this.act({ kind: "next", meetingId }) },
      { label: manual ? "Switch to automatic" : "Switch to manual", detail: "In manual mode, ordinary posts don't call members.", run: () => this.act({ kind: "mode", meetingId, mode: manual ? "auto" : "manual" }) },
      { label: "Ask someone to draft…", run: () => this.members(log, true) },
      { label: "Plans · write, review, confirm…", run: () => this.plans(log) },
      { label: "End without confirming…", run: () => this.confirm("End meeting?", "Keep all Works and the public log. No plan will be confirmed.", () => this.act({ kind: "end", meetingId })) },
    ];
  }

  private invite(log: Transcript): void {
    void this.request("Loading Works…", () => this.client.list("actionable"), instances => {
      const choices: Choice[] = instances.filter(instance => !instance.parentId && instance.lifecycle === "active" &&
        !log.room.seats.some(seat => seat.instanceId === instance.id)).map(instance => {
        const label = `${instance.assistant ? "Assistant · " : ""}${instance.displayName}`;
        const model = modelLabel(instance.executor.model);
        return {
          label: `${label} · ${model}`, detail: `${model} · ${instance.cwd} · ${humanRelativeTime(instance.updatedAt)}`,
          run: () => this.compose(`Seat name · ${label}`, name => {
            this.compose("Role or perspective (optional)", role => {
              this.offerSeat(log.room.id, instance.id, instance.executor.piSessionId, label, name, role);
            }, "", true);
          }, instance.displayName),
        };
      });
      choices.push({ label: "+ New Work…", detail: "Open Hub New. Return to Cabinet after creation to invite the Work.", run: () => this.finish("new") });
      this.menu("Invite a Work", choices);
    });
  }

  private offerSeat(meetingId: string, instanceId: string, sessionId: string, label: string, name: string, role: string): void {
    const invite = (automatic: boolean) => this.act({ kind: "invite", meetingId, instanceId, sessionId, name, role: role || undefined, automatic });
    this.menu(`Invite ${label}`, [
      { label: "Invite · auto replies on", run: () => invite(true) },
      { label: "Invite · only when called", run: () => invite(false) },
    ], `${name}${role ? ` · ${role}` : ""}. Keeps its tools and access. Joining won't start a turn.`);
  }

  private members(log: Transcript, draft = false): void {
    this.menu(draft ? "Choose a drafter" : "Members · auto replies", () => {
      const items: Choice[] = log.room.seats.map(seat => ({
        id: seat.instanceId, label: seatLabel(seat, log.room), detail: seatDetail(seat, log.room.planVersion),
        run: () => draft && log.room.state !== "closed" ? this.act({ kind: "draft", meetingId: log.room.id, instanceId: seat.instanceId }) : this.member(log, seat),
      }));
      if (log.room.state !== "closed") items.push({ label: "+ Invite Work", detail: "Add a top-level Work or the assistant.", run: () => this.invite(log) });
      return items;
    }, "No members.");
  }

  private member(log: Transcript, seat: MeetingSeat): void {
    this.menu(seat.name, () => this.memberActions(log.room, seat.instanceId), seat.role);
  }

  private memberActions(room: MeetingRoom, instanceId: string): Choice[] {
    const meetingId = room.id;
    const seat = room.seats.find(item => item.instanceId === instanceId);
    const items: Choice[] = [];
    if (seat && room.state !== "closed") items.push(
      { label: "Call once", detail: "Ask this member, even when auto replies are off.", run: () => this.act({ kind: "call", meetingId, instanceId }) },
      { label: "Ask publicly…", run: () => this.compose(`Ask ${seat.name} publicly`, text => this.act({ kind: "post", meetingId, targetId: instanceId, text })) },
      {
        label: `Turn auto replies ${seat.automatic ? "off" : "on"}`,
        detail: seat.automatic ? "This turn can finish. Other members won't wake this Work." : "The next turn covers new posts together, not one by one.",
        run: () => this.act({ kind: "automatic", meetingId, instanceId, automatic: !seat.automatic }),
      },
      { label: "Interrupt this reply", run: () => this.act({ kind: "interrupt", meetingId, instanceId }) },
      { label: "Ask for a draft", run: () => this.act({ kind: "draft", meetingId, instanceId }) },
      { label: "Remove from meeting…", run: () => this.confirm(`Remove ${seat.name}?`, "The Work will remain in the Hub.", () => this.act({ kind: "remove", meetingId, instanceId })) },
    );
    items.push({ label: "Open Work", detail: "Leave Cabinet and open the full conversation.", run: () => {
      void this.request("Opening Work…", () => this.client.status(instanceId), instance => {
        if (instance.lifecycle === "active") this.finish({ kind: "attach", instance });
        else if (instance.reopenable) this.finish({ kind: "reopen", instance });
        else this.notice = "This Work is unavailable. Check History in the Hub.";
      });
    } });
    return items;
  }

  private plans(log: Transcript): void {
    this.menu("Plans", () => {
      const { id: meetingId, planVersion: baseVersion, confirmedVersion } = log.room;
      const plans = log.entries.filter(entry => entry.kind === "propose").reverse();
      const items: Choice[] = plans.map(entry => ({
        id: String(entry.sequence),
        label: `v${entry.version}${entry.version === confirmedVersion ? " · confirmed" : entry.version === baseVersion ? " · latest" : ""} · ${entry.author?.name ?? "You"}`,
        detail: "Enter to read and copy this version.", run: () => this.read(log, entry),
      }));
      if (log.room.state !== "closed") items.push(
        { id: "write", label: "Write a new plan…", run: () => this.compose("New plan", text => this.act({ kind: "propose", meetingId, text, baseVersion })) },
        { id: "draft", label: "Ask a member to draft…", run: () => this.members(log, true) },
      );
      return items;
    }, log.room.planVersion ? "" : "No plans yet.");
  }

  private read(log: Transcript, entry: MeetingEntry): void {
    const meetingId = log.room.id;
    const version = entry.kind === "propose" ? entry.version : undefined;
    const label = line(entryLabel(entry, log.room));
    const latest = () => version === log.room.planVersion && log.room.state !== "closed";
    let budget = this.tui.terminal.rows;
    const reader = new DocumentReader(label, true, () => budget, () => this.tui.requestRender(), {
      origin: `Round ${entry.round}`, failure: "Couldn't read this entry. Reopen the meeting.",
    });
    reader.onClose = () => this.back();
    void reader.load(async () => ({ text: entry.text }));
    this.pages.push({
      handleInput: data => {
        const key = data.toLowerCase();
        if (key === "c") {
          // Only a user gesture may write a clipboard. OSC 52 targets the SSH user's terminal.
          this.tui.terminal.write(`\x1b]52;c;${Buffer.from(entry.text).toString("base64")}\x07`);
          this.notice = "Copy requested. If blocked, Shift-select the text.";
        } else if (version && latest() && key === "y") {
          this.confirm(`Confirm v${version} and end?`, "Keep all Works. Nothing will be built or sent for execution.", () => this.act({ kind: "confirm", meetingId, version }));
        } else if (version && latest() && key === "a") {
          this.act({ kind: "review", meetingId, version });
        } else if (version && log.room.state !== "closed" && key === "e") {
          // Any version can seed a new draft. Protect edits against changes after this point.
          const baseVersion = log.room.planVersion;
          this.compose(`Revise v${version} · latest v${baseVersion}`, text => this.act({ kind: "propose", meetingId, baseVersion, text }), entry.text);
        } else reader.handleInput(data);
      },
      render: (width, rows) => {
        const actions = !version || log.room.state === "closed" ? ""
          : latest() ? " · E edit · A review · Y confirm"
          : ` · E edit as new · latest v${log.room.planVersion}`;
        const footer = wrapTextWithAnsi(`C copy${actions}`, width);
        budget = rows - footer.length;
        return [...reader.render(width), ...footer];
      },
      invalidate: () => reader.invalidate(), dispose: () => reader.dispose(),
    });
  }
}

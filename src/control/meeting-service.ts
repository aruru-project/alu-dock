import { randomUUID } from "node:crypto";

import type { DockToolsRequest, DockToolsResult, WorkDelivery } from "../core/dock-tools.js";
import type { AttachmentDto } from "../core/instance-attachments.js";
import type { InstanceSnapshot } from "../core/instance-dto.js";
import { MEETING_NOTICE } from "../core/meeting.js";
import type { MeetingAction, MeetingPage, MeetingToolResult, MeetingTurn } from "../core/meeting.js";
import type { AttachmentService } from "./attachment-service.js";
import { MeetingFiles } from "./meeting-files.js";
import type { InstanceManager } from "./instance-manager.js";
import { MeetingRounds, newMeeting, seatIn } from "./meeting-rounds.js";
import { MeetingStore, type Invitation, type MeetingRecord } from "./meeting-store.js";
import { OperationLedger } from "./operation-ledger.js";
import { ProtocolValidationError } from "./protocol.js";

type MeetingRequest = Extract<DockToolsRequest, { type: "meeting" }>;
type MeetingResult = Extract<DockToolsResult, { type: "meeting" }>;

type Selected = {
  meetingId: string;
  ticket: string;
  cancel: AbortController;
  sending?: Promise<unknown>;
};

function offline(): ProtocolValidationError {
  return new ProtocolValidationError("meeting_storage", "内阁正在关闭。请重新连接后查看会议记录。");
}

function busy(snapshot: InstanceSnapshot): boolean {
  return snapshot.execution === "running" || snapshot.compacting || !!snapshot.activeCommandId || snapshot.pending.total > 0;
}

function memberOf(book: MeetingRecord, instance: InstanceSnapshot) {
  return book.members.find(m => m.instanceId === instance.id && m.creation === instance.creationOperationId
    && m.session === instance.executor.piSessionId);
}

/**
 * The owner's connection is not the meeting's lifetime. There is one Main
 * authority and at most one outstanding meeting turn for each Work, across
 * all rooms. Nothing in an ordinary Work reply is implicitly a public post.
 */
export class MeetingService {
  private opening?: Promise<MeetingStore>;
  private stopped = false;
  private readonly operations = new OperationLedger();
  private readonly live = new Map<string, MeetingRecord>();
  private readonly selected = new Map<string, Selected>();
  private readonly finishing = new Map<string, { ticket: string; peers: Set<string>; blind: boolean; cancel: AbortController }>();
  private scheduled = false;
  private readonly files: MeetingFiles;

  constructor(
    private readonly instances: InstanceManager,
    socketPath: string,
    private readonly statePath?: string,
    attachments?: AttachmentService,
  ) {
    this.files = new MeetingFiles(socketPath, attachments);
  }

  private async store(): Promise<MeetingStore> {
    if (this.stopped) throw offline();
    this.opening ??= MeetingStore.open(this.statePath ? this.statePath + ".meetings.sqlite" : undefined).then(db => {
      try {
        for (const id of db.interrupted()) {
          db.transaction(() => {
            const book = db.get(id);
            new MeetingRounds(book, db).recover();
            db.save(book);
          });
        }
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    }).catch(error => { delete this.opening; throw error; });
    const db = await this.opening;
    if (this.stopped) throw offline();
    return db;
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const selected of this.selected.values()) selected.cancel.abort();
    this.selected.clear();
    for (const guard of this.finishing.values()) guard.cancel.abort();
    this.finishing.clear();
    this.live.clear();
    this.files.close();
    const db = await this.opening?.catch(() => undefined);
    db?.close();
  }

  async list(before?: string) { return (await this.store()).list(before); }
  async read(id: string, after?: number): Promise<MeetingPage> {
    const db = await this.store();
    return db.read(db.get(id).room, after);
  }

  async act(action: MeetingAction) {
    const db = await this.store();
    if (action.kind === "create") {
      const book = newMeeting(action);
      db.transaction(() => db.save(book));
      return book.room;
    }
    const invited = action.kind === "invite" ? this.instances.snapshot(action.instanceId) : undefined;
    let files: AttachmentDto[] | undefined;
    if (action.kind === "post" && action.attachments) {
      files = await this.files.resolve(action.attachments);
    }
    return this.edit(db, action.meetingId, chair => chair.act(action, invited, files)).room;
  }

  /** A member speaking to the room cannot take over a peer or bypass
   * its response switch with private mail. Independent judgments stay
   * independent even for an assistant who can normally see tool arguments. */
  checkPeer(source: string, target: string, reading: boolean): void {
    if (source === target) return;
    const selection = this.selected.get(source);
    const book = selection?.sending ? this.live.get(selection.meetingId) : undefined;
    const guard = this.finishing.get(source);
    if (!book?.members.some(member => member.instanceId === target) && !guard?.peers.has(target)) return;
    if (!reading) throw new Error("参会时请在内阁公开提问，不要私下联系或控制其他席位。");
    if (book?.first === "sealed" || book?.reviewing || guard?.blind) {
      throw new Error("请先独立判断。发言公开后，可在内阁查看其他成员的意见。");
    }
  }

  /** Source is authenticated by the Worker connection and, for a SubHost, the Main directory. */
  async tool(sourceId: string, request: MeetingRequest): Promise<MeetingResult> {
    const { call } = request;
    // A shared run may move straight to the owner's next task without
    // going idle. The original Worker identifies the batch by its ticket.
    if (call.action === "settled" && this.finishing.get(sourceId)?.ticket === call.ticket) {
      this.endBatch(sourceId);
      return { type: "meeting", result: { action: "settled", accepted: true } };
    }
    if (call.action === "list" || call.action === "read") {
      return { type: "meeting", result: await this.fromWork(sourceId, request) };
    }
    return this.operations.run(request.operationId, "dock.meeting", { sourceId, request }, async () =>
      ({ type: "meeting", result: await this.fromWork(sourceId, request) }));
  }

  private async fromWork(sourceId: string, { call, sourceGeneration, sourceSession }: MeetingRequest): Promise<MeetingToolResult> {
    const db = await this.store();
    const source = this.instances.snapshot(sourceId);
    if (!source || source.parentId !== undefined || source.lifecycle !== "active"
      || sourceGeneration !== source.runtimeGeneration || sourceSession !== source.executor.piSessionId) {
      throw new ProtocolValidationError("meeting_not_invited", "只有已入席的顶层 Work 能参加。请由主人邀请。");
    }
    if (call.action === "list") return { action: call.action, result: db.list(call.before, { id: source.id, creation: source.creationOperationId, session: source.executor.piSessionId }) };
    if (call.action === "read") {
      const book = db.get(call.meetingId);
      if (!memberOf(book, source)) throw new ProtocolValidationError("meeting_not_invited", "当前会话不在这场会议里。请由主人邀请。");
      // The owner can preview one specific session. A fellow participant
      // only gets the roster and the public discussion.
      for (const seat of book.room.seats) delete seat.sessionId;
      const result = db.read(book.room, call.after, book.first === "sealed");
      if (this.remote(source)) {
        const selection = this.selected.get(sourceId);
        const signal = selection?.meetingId === call.meetingId ? selection.cancel.signal : undefined;
        await this.files.provide(result.entries, source, signal);
      }
      return { action: "read", result };
    }

    const selected = this.selected.get(source.id);
    if (!selected || selected.ticket !== call.ticket || selected.meetingId !== call.meetingId) return { action: call.action, accepted: false };
    const prior = this.live.get(call.meetingId)!;
    this.edit(db, call.meetingId, chair => {
      const job = chair.book.invitations.find(item => item.id === call.ticket && item.instanceId === source.id);
      if (!job || !memberOf(chair.book, source) || job.generation !== source.runtimeGeneration) {
        throw new ProtocolValidationError("meeting_changed", "这次发言机会已经结束。请等主人再次点名。");
      }
      chair.report(job, call);
    }, call.ticket);
    if (call.action === "submit" && prior.members.length > 1) this.finishBatch(source, prior, call.ticket);
    return { action: call.action, accepted: true };
  }

  /** The contribution is committed, not necessarily the last instruction in
   * the outer tool (e.g. codemode). Keep protecting the same peers until
   * the next response or idle transition, without holding up the room. */
  private finishBatch(source: InstanceSnapshot, book: MeetingRecord, ticket: string): void {
    const id = source.id;
    const guard = {
      ticket, peers: new Set(book.members.map(member => member.instanceId)),
      blind: book.first === "sealed" || !!book.reviewing,
      cancel: new AbortController(),
    };
    this.endBatch(id);
    this.finishing.set(id, guard);
    const done = () => { if (this.finishing.get(id) === guard) this.finishing.delete(id); };
    void this.available(source, guard.cancel.signal).then(done, done);
  }

  private endBatch(who: string): void {
    this.finishing.get(who)?.cancel.abort();
    this.finishing.delete(who);
  }

  /** A transaction decides what may happen; only after commit can a Work be woken or interrupted. */
  private edit(db: MeetingStore, id: string, update: (chair: MeetingRounds) => void, finished?: string): MeetingRecord {
    if (this.stopped) throw offline();
    const book = db.transaction(() => {
      const record = db.get(id);
      const chair = new MeetingRounds(record, db);
      update(chair);
      chair.refresh();
      db.save(record);
      return record;
    });
    if (book.invitations.length) this.live.set(id, book);
    else this.live.delete(id);
    for (const [who, selected] of this.selected) {
      if (selected.meetingId !== id) continue;
      const next = book.invitations.find(job => job.id === selected.ticket);
      if (next && (next.generation !== undefined || this.canDispatch(book, next))) continue;
      this.selected.delete(who);
      selected.cancel.abort();
      if (selected.sending && selected.ticket !== finished) this.withdraw(book, who, selected);
    }
    this.schedule(db);
    return book;
  }

  /** An in-flight dispatch can still reach the Worker. Revoke by its original
   * private ticket, never issue an unconditional abort against that Work. */
  private withdraw(book: MeetingRecord, who: string, selected: Selected): void {
    void selected.sending!.then(() => {
      if (this.stopped) return;
      return this.instances.deliverWork(this.delivery(book, who, { meetingInterrupt: selected.ticket }));
    }).catch(() => { /* Already closed or unreachable. Late submissions have no live ticket. */ });
  }

  private delivery(book: MeetingRecord, instanceId: string, purpose: { meeting: MeetingTurn } | { meetingInterrupt: string }): WorkDelivery {
    return {
      instanceId, operationId: randomUUID(),
      message: { type: "message", from: { relation: "peer", id: book.room.id, name: "内阁" }, text: book.room.title, ...purpose },
    };
  }

  private canDispatch(book: MeetingRecord, job: Invitation): boolean {
    return book.room.state !== "paused" && (book.first !== "sealed" || job.phase === "independent");
  }

  private schedule(db: MeetingStore): void {
    if (this.scheduled || this.stopped || !this.live.size) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.stopped) return;
      for (const [meetingId, book] of this.live) {
        for (const job of book.invitations) {
          if (job.generation !== undefined || this.selected.has(job.instanceId) || !this.canDispatch(book, job)) continue;
          const selected: Selected = { ticket: job.id, meetingId, cancel: new AbortController() };
          this.selected.set(job.instanceId, selected);
          void this.dispatch(db, job, selected).catch((error: unknown) => {
            const notice = error instanceof Error ? Object.values(MEETING_NOTICE).find(text => text === error.message) : undefined;
            this.offlineSelection(db, job.instanceId, selected, notice ?? MEETING_NOTICE.offline);
          });
        }
      }
    });
  }

  private offlineSelection(db: MeetingStore, who: string, selected: Selected, note: string): void {
    if (this.stopped || this.selected.get(who) !== selected) return;
    try {
      this.edit(db, selected.meetingId, chair => {
        const invitation = chair.book.invitations.find(job => job.id === selected.ticket);
        if (invitation) chair.fail(invitation, note, true);
      }, selected.ticket);
    } catch {
      // A broken meeting store must not take down other Work or dispatch again.
      this.selected.delete(who);
      selected.cancel.abort();
      this.live.delete(selected.meetingId);
    }
  }

  /** The owner of a source switched off Dock tools, or that Work went away.
   * It can no longer return a tool result and must not block its peers. */
  unavailable(who: string): void {
    this.endBatch(who);
    const selected = this.selected.get(who);
    if (selected) void this.store().then(db => {
      this.offlineSelection(db, who, selected, MEETING_NOTICE.offline);
    }).catch(() => {});
  }

  private async dispatch(db: MeetingStore, job: Invitation, selected: Selected): Promise<void> {
    const { meetingId, cancel } = selected;
    const { signal } = cancel;
    const who = job.instanceId;
    const initial = this.live.get(meetingId)!;
    const before = this.instances.snapshot(who);
    const valid = (work?: InstanceSnapshot): work is InstanceSnapshot => !!work && work.lifecycle === "active"
      && work.parentId === undefined && work.execution !== "unavailable" && !!memberOf(initial, work);
    if (before && !memberOf(initial, before)) throw new Error(MEETING_NOTICE.session);
    if (!valid(before)) throw offline();
    const generation = before.runtimeGeneration;
    const unsubscribe = this.instances.subscribeSnapshot(who, current => {
      if (!valid(current) || current.runtimeGeneration !== generation) this.unavailable(who);
    });
    if (unsubscribe) signal.addEventListener("abort", unsubscribe, { once: true });

    // Wait for the actual owner, not a stale inventory. In particular, the
    // previous submit can be committed while its tool call is still returning.
    const work = await this.available(before, signal);
    signal.throwIfAborted();
    if (!valid(work) || work.runtimeGeneration !== generation) throw offline();

    // An attachment can take longer to copy than another participant takes
    // to speak. A queued invitation coalesces later input, so freeze the
    // delivered version and read position only once its material is ready.
    let current: MeetingRecord;
    let material: Pick<MeetingPage, "entries" | "more">;
    do {
      current = this.live.get(meetingId)!;
      const invite = current.invitations.find(item => item.id === job.id)!;
      material = db.material(current, memberOf(current, work)!.seen, invite.trigger);
      if (this.remote(work)) await this.files.provide(material.entries, work, signal);
      signal.throwIfAborted();
    } while (this.live.get(meetingId)?.room.latestSequence !== current.room.latestSequence);

    const { room } = this.live.get(meetingId)!;
    const { instanceId, name, role } = seatIn(room, who);
    const turn: MeetingTurn = {
      ticket: job.id, meetingId, title: room.title, phase: job.phase, round: job.round, planVersion: room.planVersion,
      seat: { instanceId, name, ...(role === undefined ? {} : { role }) },
      members: room.seats.map(({ instanceId, name, role, automatic }) =>
        ({ instanceId, name, ...(role === undefined ? {} : { role }), automatic })),
      runtimeGeneration: generation, ...material,
    };
    const book = this.edit(db, meetingId, chair => {
      const active = chair.book.invitations.find(item => item.id === job.id)!;
      active.generation = generation;
      active.version = room.planVersion;
      active.through = room.latestSequence;
    });
    selected.sending = this.instances.deliverWork(this.delivery(book, who, { meeting: turn }), lost => {
      lost.addEventListener("abort", () => this.offlineSelection(db, who, selected, MEETING_NOTICE.lost), { once: true, signal });
    });
    await selected.sending;
  }

  private async available(snapshot: InstanceSnapshot, signal: AbortSignal): Promise<InstanceSnapshot> {
    const id = snapshot.id;
    let resolve!: (work: InstanceSnapshot) => void;
    let reject!: () => void;
    const ready = new Promise<InstanceSnapshot>((done, fail) => { resolve = done; reject = fail; });
    const remote = this.instances.watchOnOwner(id, randomUUID(), resolve);
    let unsubscribe: (() => void) | undefined;
    try {
      if (remote) {
        const watch = await remote;
        if (!watch) throw offline();
        unsubscribe = watch.unsubscribe;
        if (!unsubscribe) return watch.snapshot;
      } else {
        const free = (s: InstanceSnapshot) => !busy(s) && !this.instances.localWorkerBusy(s.id);
        if (free(snapshot)) return snapshot;
        unsubscribe = this.instances.subscribeSnapshot(id, current => { if (free(current)) resolve(current); });
        if (!unsubscribe) throw offline();
      }
      signal.throwIfAborted();
      signal.addEventListener("abort", reject, { once: true });
      return await ready;
    } finally {
      signal.removeEventListener("abort", reject);
      unsubscribe?.();
    }
  }

  private remote(work: InstanceSnapshot): boolean {
    return work.hostId !== undefined && work.hostId !== this.instances.mainHostId();
  }
}

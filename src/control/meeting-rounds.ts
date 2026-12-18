import { randomUUID } from "node:crypto";
import type { AttachmentDto } from "../core/instance-attachments.js";
import type { InstanceSnapshot } from "../core/instance-dto.js";
import type { MeetingAction, MeetingContribution, MeetingPhase, MeetingRoom, MeetingSeat, MeetingToolCall } from "../core/meeting.js";
import { MEETING_NOTICE } from "../core/meeting.js";
import { checkRoster, type Invitation, type MeetingRecord, type MeetingStore, type NewEntry } from "./meeting-store.js";
import { ProtocolValidationError } from "./protocol.js";

export function newMeeting(action: Extract<MeetingAction, { kind: "create" }>): MeetingRecord {
  if (!action.title.trim()) throw changed("会议还没有名字。请填写议题或标题。");
  return {
    room: {
      id: randomUUID(), title: action.title, mode: action.mode, state: "ready", round: 0,
      revision: 0, latestSequence: 0, memberCount: 0, planVersion: 0, updatedAt: new Date().toISOString(), seats: [],
    },
    members: [], invitations: [], first: "new",
  };
}

function changed(message: string): ProtocolValidationError { return new ProtocolValidationError("meeting_changed", message); }

function direct(phase: MeetingPhase): boolean { return phase === "called" || phase === "draft"; }

export function seatIn(room: MeetingRoom, id: string): MeetingSeat {
  const seat = room.seats.find(item => item.instanceId === id);
  if (!seat) throw new ProtocolValidationError("meeting_member", "这位成员已不在内阁。请重新选择或邀请。");
  return seat;
}

type ChairAction = Exclude<MeetingAction, { kind: "create" }>;
type Report = Extract<MeetingToolCall, { action: "submit" | "settled" }>;

/** Synchronous rules inside one store transaction. Never do I/O to a Work here.
 * A round is a set of invitations, not a loop over the words people write. */
export class MeetingRounds {
  readonly room: MeetingRoom;
  constructor(readonly book: MeetingRecord, private readonly store: MeetingStore) {
    this.room = book.room;
  }

  act(action: ChairAction, invited?: InstanceSnapshot, attachments?: AttachmentDto[]): void {
    const { book, room } = this;
    if (room.state === "closed") throw new ProtocolValidationError("meeting_closed", "会议已结束。可以查看、复制方案或新开会议。");
    switch (action.kind) {
      case "invite": {
        if (!invited || invited.parentId !== undefined || invited.lifecycle !== "active") {
          throw new ProtocolValidationError("meeting_member", "请选择正在使用的顶层 Work。子 Work 只和自己的上级联系。");
        }
        if (invited.executor.piSessionId !== action.sessionId) throw changed("这个 Work 的会话已切换。请重新选择要邀请的会话。");
        if (!action.name.trim()) throw changed("席位还没有名字。请填写一个方便辨认的称呼。");
        if (room.seats.some(item => item.instanceId === action.instanceId)) {
          throw new ProtocolValidationError("meeting_member", "这个 Work 已经入席。要让同一模型担任不同身份，请再开一个 Work。");
        }
        const { instanceId, sessionId, name, role, automatic } = action;
        room.seats.push({ instanceId, sessionId, name, ...(role === undefined ? {} : { role }), automatic, status: "idle" });
        checkRoster(room);
        book.members.push({ instanceId, creation: invited.creationOperationId, session: invited.executor.piSessionId, joinedAfter: room.round, seen: 0 });
        break;
      }
      case "automatic": {
        const seat = seatIn(room, action.instanceId);
        seat.automatic = action.automatic;
        if (!seat.automatic) {
          // This is not an abort. A speaker may finish, but even the first
          // blind round no longer waits for them. Re-enabling does not replay.
          book.invitations = book.invitations.filter(job => {
            if (job.instanceId !== seat.instanceId) return true;
            if (job.generation === undefined) return direct(job.phase);
            job.released = true;
            return true;
          });
        }
        break;
      }
      case "mode":
        room.mode = action.mode;
        if (room.mode === "manual") {
          book.invitations = book.invitations.filter(job => job.generation !== undefined || direct(job.phase) || job.phase === "independent");
        }
        break;
      case "post": {
        if (action.replyTo !== undefined) this.store.entry(room.id, action.replyTo);
        const { text, targetId, replyTo } = action;
        this.store.publish(room, {
          kind: "post", round: room.round, at: new Date().toISOString(), text,
          ...(targetId === undefined ? {} : { targetId, targetName: seatIn(room, targetId).name }), ...(replyTo === undefined ? {} : { replyTo }),
          ...(attachments === undefined ? {} : { attachments }),
        });
        book.topic ??= room.latestSequence;
        if (targetId !== undefined) this.schedule("called", [targetId], room.latestSequence);
        else if (room.mode === "auto") this.discuss(room.latestSequence);
        break;
      }
      case "next": this.discuss(); break;
      case "call": case "draft":
        seatIn(room, action.instanceId);
        this.schedule(action.kind === "draft" ? "draft" : "called", [action.instanceId]);
        break;
      case "interrupt": case "remove": {
        const seat = seatIn(room, action.instanceId);
        book.invitations = book.invitations.filter(job => job.instanceId !== action.instanceId);
        if (action.kind === "remove") {
          room.seats = room.seats.filter(item => item !== seat);
          book.members = book.members.filter(item => item.instanceId !== seat.instanceId);
        } else {
          seat.status = "idle";
          seat.note = MEETING_NOTICE.aborted;
        }
        break;
      }
      case "pause": room.state = "paused"; break;
      case "resume":
        if (room.state === "paused") room.state = "quiet";
        break;
      case "propose":
        this.propose(action.text, action.baseVersion, { round: room.round, at: new Date().toISOString() });
        break;
      case "review":
        this.requireVersion(action.version);
        this.schedule("review", this.automatic());
        break;
      case "confirm": case "end":
        if (action.kind === "confirm") {
          this.requireVersion(action.version);
          room.confirmedVersion = action.version;
        }
        room.state = "closed";
        book.invitations = [];
        break;
    }
  }

  private automatic(): string[] {
    return this.room.seats.filter(seat => seat.automatic).map(seat => seat.instanceId);
  }

  private discuss(trigger?: number): void {
    const members = this.automatic();
    if (!members.length) return;
    if (this.book.first === "new") {
      this.book.first = "sealed";
      this.schedule("independent", members, trigger);
    } else if (this.book.first === "sealed" && trigger) {
      // A queued opening will already contain this post. Only members whose
      // invitation was sent earlier need another opportunity for the update.
      this.schedule("discussion", members.filter(id => {
        const opening = this.book.invitations.find(job => job.instanceId === id && job.phase === "independent" && job.generation === undefined);
        if (opening) opening.trigger = trigger;
        return !opening;
      }), trigger);
    } else {
      this.schedule("discussion", members, trigger);
    }
  }

  /** Collapse bursts while a Work is occupied. It reads the then-current
   * transcript at dispatch, not one replay per notification. */
  private schedule(phase: MeetingPhase, members: string[], trigger?: number): void {
    const { room, book } = this;
    if (phase === "review" && book.reviewing) return;
    const wanted = members.filter(id => {
      const pending = book.invitations.find(job => job.instanceId === id && job.phase === phase && job.generation === undefined);
      if (pending && trigger) pending.trigger = trigger;
      return !pending;
    });
    if (!wanted.length) return;
    if (phase === "review") book.reviewing = true;
    const round = ++room.round;
    for (const instanceId of wanted) {
      book.invitations.push({ id: randomUUID(), instanceId, phase, round, version: room.planVersion, trigger });
    }
  }

  private requireVersion(version: number): void {
    if (!this.room.planVersion || version !== this.room.planVersion) throw changed("方案已经变化。请查看当前版本，再决定是否采纳。");
  }

  private propose(text: string, baseVersion: number, origin: Pick<NewEntry, "at" | "author" | "round">): void {
    const { book, room } = this;
    if (!text.trim()) throw changed("方案还没有内容。请填写完整方案。");
    if (room.planVersion !== baseVersion) throw changed("已经有更新的方案。请对照最新版本再提交，原稿未覆盖。");
    // Old, already submitted opinions remain part of that version's record.
    this.finishReview();
    this.store.publish(room, { ...origin, kind: "propose", version: ++room.planVersion, text });
    if (book.first === "new") book.first = "published";
    book.proposal = room.latestSequence;
    for (const seat of room.seats) delete seat.verdict;
    // No old vote applies to a new draft, not even one still being written.
    book.invitations = book.invitations.filter(job => job.phase !== "review" && job.phase !== "draft");
    if (room.mode === "auto") this.schedule("review", this.automatic());
  }

  report(job: Invitation, call: Report): void {
    const seat = seatIn(this.room, job.instanceId);
    if (call.action === "settled") {
      this.fail(job, MEETING_NOTICE[call.reason]);
      return;
    }
    const { book } = this;
    book.invitations = book.invitations.filter(item => item !== job);
    this.contribute(job, seat, call.contribution);
    const member = book.members.find(item => item.instanceId === seat.instanceId)!;
    member.seen = Math.max(member.seen, job.through ?? 0);
    seat.status = "submitted";
    delete seat.note;
  }

  private contribute(job: Invitation, seat: MeetingSeat, contribution: MeetingContribution): void {
    const { room, book } = this;
    const { instanceId, name } = seat;
    const origin = { at: new Date().toISOString(), author: { instanceId, name }, round: job.round };
    if (contribution.kind !== "pass" && !contribution.text.trim()) throw changed("请提交有内容的发言，没有补充可以选择跳过。");
    if ("replyTo" in contribution && contribution.replyTo !== undefined) this.store.entry(room.id, contribution.replyTo);
    if (contribution.kind === "propose") {
      if (job.phase !== "draft" || job.version !== contribution.baseVersion) throw changed("本次没有委托你修订这份方案。请用普通发言提出建议。");
      return this.propose(contribution.text, job.version, origin);
    }
    if (contribution.kind === "review") {
      if ((job.phase !== "review" && job.phase !== "called") || job.version !== contribution.version) {
        throw changed("这次不是对该版方案的审议。请等待点名或下一次审议。");
      }
      this.requireVersion(contribution.version);
    }
    if (contribution.kind === "ask") {
      if (job.phase !== "called" && job.phase !== "discussion") throw changed("请先给出自己的意见。新的质询可以留到下一轮讨论。");
      if (contribution.targetId === instanceId) throw changed("请选择另一位成员提问。");
    }
    const entry: NewEntry = { ...origin, text: "", ...contribution };
    if (entry.targetId) entry.targetName = seatIn(room, entry.targetId).name;
    if (book.reviewing && (job.phase === "review" || entry.kind === "review")) {
      this.store.seal(room.id, "review", entry);
    } else if (book.first === "sealed") {
      // A previously called speaker can still be answering when an
      // independent round opens. Their reply must not seed that round.
      this.store.seal(room.id, "independent", entry);
    } else {
      this.store.publish(room, entry);
      if (book.first === "new" && entry.kind !== "pass") book.first = "published";
      if (entry.verdict) seat.verdict = entry.verdict;
      if (entry.kind === "ask" && entry.targetId && room.mode === "auto" && seatIn(room, entry.targetId).automatic) {
        this.schedule("answer", [entry.targetId], room.latestSequence);
      }
    }
  }

  fail(job: Invitation, note: string, unavailable = false): void {
    this.book.invitations = this.book.invitations.filter(item => item !== job);
    const seat = seatIn(this.room, job.instanceId);
    seat.status = unavailable ? "unavailable" : "failed";
    seat.note = note;
  }

  recover(): void {
    for (const job of this.book.invitations) this.fail(job, MEETING_NOTICE.recovered);
    this.room.state = "paused";
    this.refresh(false);
  }

  /** Public history keeps the original author. Approval and participation
   * belong only to the seat that was present when the turn was issued. */
  private reveal(phase: "independent" | "review"): NewEntry[] {
    const opinions = this.store.reveal(this.room, phase);
    for (const entry of opinions) {
      if (entry.verdict && entry.version === this.room.planVersion && this.byCurrentSeat(entry)) {
        seatIn(this.room, entry.author!.instanceId).verdict = entry.verdict;
      }
    }
    return opinions;
  }

  private byCurrentSeat(entry: NewEntry): boolean {
    return this.book.members.some(member => member.instanceId === entry.author?.instanceId && entry.round > member.joinedAfter);
  }

  private finishReview(): void {
    if (!this.book.reviewing) return;
    this.reveal("review");
    delete this.book.reviewing;
  }

  /** Independent first opinions and version reviews are revealed together.
   * In public discussion a comment or reply
   * doesn't wake the room. Only a directed question can request an answer;
   * an answer cannot in turn demand a reply. No model gets the chair. */
  refresh(continueDiscussion = true): void {
    const { book, room } = this;
    if (book.first === "sealed" && !book.invitations.some(job => job.phase === "independent" && !job.released)) {
      const opinions = this.reveal("independent");
      book.first = opinions.some(entry => entry.kind !== "pass") || room.planVersion ? "published" : "new";
      if (book.first === "new") {
        // A follow-up can be waiting while everybody ends without posting.
        // It is still the first opportunity to submit independent opinions.
        for (const job of book.invitations) {
          if (job.phase !== "discussion" || job.generation !== undefined) continue;
          job.phase = "independent";
          book.first = "sealed";
        }
      } else if (continueDiscussion && room.state !== "closed" && room.mode === "auto" && !room.planVersion) {
        const participants = new Set(opinions.filter(entry => this.byCurrentSeat(entry)).map(entry => entry.author!.instanceId));
        const interested = this.automatic().filter(id => participants.has(id)
          && opinions.some(entry => entry.kind !== "pass" && entry.author?.instanceId !== id));
        this.schedule("discussion", interested);
      }
    }
    if (!book.invitations.some(job => job.phase === "review" && !job.released)) this.finishReview();
    const next = book.invitations.find(job => !job.released && (book.first !== "sealed" || job.phase === "independent"));
    if (next) room.phase = next.phase;
    else delete room.phase;
    if (room.state !== "closed" && room.state !== "paused") {
      room.state = next ? "active" : room.latestSequence || room.round ? "quiet" : "ready";
    }
    for (const seat of room.seats) {
      const job = book.invitations.find(item => item.instanceId === seat.instanceId);
      if (job) {
        seat.status = job.generation !== undefined ? "thinking" : "queued";
        delete seat.note;
      } else if (seat.status === "thinking" || seat.status === "queued") seat.status = "idle";
    }
  }
}

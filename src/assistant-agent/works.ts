import { ASSISTANT_STATUS_NOTE, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { DockToolsRequest, DockToolsResult, WorkMessage } from "../core/dock-tools.js";
import type { ObservationNotification, ObservedInstanceStatus } from "../core/instance-observation.js";
import type { WorkRecovery } from "../core/work-progress.js";
import type { WorkMessageReceipts } from "../pi/work-message-receipts.js";
import { ChildMessages } from "../worker/child-messages.js";
import { WORK_MESSAGE_TYPE, WATCH_NOTICE_TYPE } from "../worker/dock-tools-client.js";
import type { WorkerHost } from "../worker/worker-shell.js";
import { firstLine, type WorkNote } from "./status.js";
import { WORKS_STATE_TYPE } from "./session-records.js";

interface KnownWork extends WorkNote { name: string; onNamedMachine?: boolean; handed?: number; settled?: number }
interface SavedWorks { works: Record<string, KnownWork>; followed: string[]; lost?: string[] }

// The wake-up status is written before the report has a conversation entry ID.
const receiptSource = (receiptId: string) => `mail:${receiptId}`;
const watchSource = (watchId: string) => `watch:${watchId}`;

/**
 * The Works she deals with: the child Works she handed work to, the Works she opened for her owner
 * and the ones she watches. Every Dock tool call of hers goes through here, so her status at the
 * start of a reply can say what each is doing without her asking.
 */
export class WorkDesk {
  private readonly children = new ChildMessages();
  private readonly works = new Map<string, KnownWork>();
  private readonly followed = new Set<string>();
  private readonly watchTargets = new Map<string, string>();
  /** Children actually retired with the previous run. A Host crash alone no longer ends them. */
  private lost: string[] = [];
  private readonly forgottenReports = new Set<string>();
  private readonly forgottenStatuses = new Set<string>();

  constructor(private readonly host: WorkerHost, private readonly save: (state: SavedWorks) => void) {}

  restore(saved: unknown, recovery?: WorkRecovery): void {
    const { works, followed, lost } = (saved ?? {}) as Partial<SavedWorks>;
    if (Array.isArray(lost)) this.lost = lost.filter(name => typeof name === "string");
    const restored = new Map(recovery?.children.map((child) => [child.id, child]));
    this.children.restoreFromHost(recovery?.children ?? []);
    for (const [id, work] of Object.entries(works ?? {})) {
      if (!work || typeof work.name !== "string") continue;
      // A remote child's numbers live on its Machine, not in Main's catalog. On a Host crash
      // her own receipts suffice; as always, her status shows only children the Host lists.
      const remote = recovery?.afterHostCrash && work.onNamedMachine && Number.isSafeInteger(work.handed) && Number.isSafeInteger(work.settled);
      if (remote && !restored.has(id)) this.children.restore([{ id, name: work.name, handed: work.handed!, settled: work.settled! }]);
      if (work.owes && !restored.has(id) && !remote) this.lost.push(work.name);
      else this.works.set(id, { ...work, owes: this.children.owes(id) });
    }
    for (const child of restored.values()) if (!this.works.has(child.id)) this.works.set(child.id, { name: child.name, owes: this.children.owes(child.id) });
    for (const id of Array.isArray(followed) ? followed : []) if (typeof id === "string") this.followed.add(id);
  }

  /** Commit an explicit choice before the first message. New keeps the work, not old quotes. */
  checkpoint(session: SessionManager, reason: "new" | "selection"): void {
    const state = this.snapshot();
    if (reason === "new") {
      for (const [id, { lastSaid, lastSaidSource, ...work }] of this.works) state.works[id] = work;
    }
    session.appendCustomEntry(WORKS_STATE_TYPE, state, { durable: true });
    if (reason !== "new") return;
    for (const [id, work] of Object.entries(state.works)) this.works.set(id, work);
    this.forgottenReports.clear();
    this.forgottenStatuses.clear();
  }

  restoreReceipts(recovery: WorkRecovery, receipts: WorkMessageReceipts, checkpoint?: string) {
    const { corrections } = receipts.restore(recovery, this.children, { checkpoint, note: (message, receiptId) => this.noteMessage(message, receiptId) });
    // These facts are already in the opened session. Keep the next status accurate, without
    // making a new assistant-works entry every time she is opened.
    this.updateOwed();
    return corrections;
  }

  childReceiptsChecked(id: string, handed?: number, retired?: true): void {
    this.children.checked(id, handed, retired);
    this.updateOwed();
  }

  get notes(): ReadonlyMap<string, WorkNote> { return this.works; }
  /** The child Work still owes her the result of the latest work she handed it. */
  owes(id: string): boolean { return this.children.owes(id); }
  get following(): ReadonlySet<string> { return this.followed; }

  /** Names of child Works a restart ended while they still owed her a result; told once. */
  takeLost(): string[] {
    const lost = this.lost;
    this.lost = [];
    if (lost.length > 0) this.persist();
    return lost;
  }

  /** Every Work she can see, or undefined when the Host does not answer. */
  async list(): Promise<ObservedInstanceStatus[] | undefined> {
    try {
      const result = await this.host.invokeDockTool({ type: "list" });
      return result.type === "list" ? result.result.instances : undefined;
    } catch {
      return undefined;
    }
  }

  /** One Dock tool call of hers. */
  async invoke(request: DockToolsRequest): Promise<DockToolsResult> {
    const result = await this.host.invokeDockTool(request);
    this.children.noteWork(result);
    if (result.type === "spawn" && result.taskStatus === "accepted" && result.error === undefined) {
      this.know(result.instance);
      if (request.type === "spawn" && request.machine !== undefined) this.works.get(result.instance.id)!.onNamedMachine = true;
    } else if (result.type === "create") { this.know(result.instance); this.followed.add(result.instance.id); }
    else if (result.type === "watch") {
      const target = result.status === "watching" ? result.receipt.target : result.completion.target;
      this.know(target);
      if (result.status === "watching") {
        this.watchTargets.set(result.receipt.watchId, target.id);
        this.followed.add(target.id);
      }
    } else if (result.type === "cancel") {
      for (const id of result.cancelledWatchIds) {
        const target = this.watchTargets.get(id);
        if (target !== undefined) this.followed.delete(target);
        this.watchTargets.delete(id);
      }
    } else if (result.type === "work_message" && result.to === "child") this.know(result.target);
    else if (result.type === "stop") { this.works.delete(result.instance.id); this.followed.delete(result.instance.id); }
    this.syncOwed();
    return result;
  }

  /** A message from a child Work, or Dock's notice that one stopped. */
  heard(message: WorkMessage, receiptId: string | undefined): void {
    this.children.receive(message);
    if (message.from.relation !== "child") return;
    this.noteMessage(message, receiptId);
    this.syncOwed();
  }

  private noteMessage(message: WorkMessage, receiptId: string | undefined): void {
    const known = this.works.get(message.from.id) ?? { name: message.from.name };
    known.name = message.from.name;
    known.lastSaid = message.type === "message" ? firstLine(message.text) : "（没交结果就停下了）";
    known.lastSaidSource = receiptId === undefined ? undefined : receiptSource(receiptId);
    this.works.set(message.from.id, known);
  }

  /** A watch of hers fired: the Work is no longer followed for it. */
  watched(notification: ObservationNotification): void {
    const { target } = notification;
    this.watchTargets.delete(notification.watchId);
    this.followed.delete(target.id);
    this.know(target);
    if (target.reply !== undefined) {
      const known = this.works.get(target.id)!;
      known.lastSaid = firstLine(target.reply);
      known.lastSaidSource = watchSource(notification.watchId);
    }
    this.persist();
  }

  /** Main never receives status notes. Find copies of forgotten reports here, both cached
   * and already in her context. Older quotes have no receipts; don't replay those on trust. */
  forgetQuotes(session: SessionManager, entryIds: string[]): string[] {
    const sources = new Set<string>();
    let changed = false;
    for (const id of entryIds) {
      if (this.forgottenReports.has(id)) continue;
      const entry = session.getEntry(id);
      const mail = entry?.type === "custom_message" ? entry : entry?.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
      if (mail?.customType !== WORK_MESSAGE_TYPE && mail?.customType !== WATCH_NOTICE_TYPE) continue;
      this.forgottenReports.add(id);
      changed = true;
      const details = mail.details as { receiptId?: string; watchId?: string } | undefined;
      if (mail.customType === WORK_MESSAGE_TYPE && details?.receiptId) sources.add(receiptSource(details.receiptId));
      if (mail.customType === WATCH_NOTICE_TYPE && details?.watchId) sources.add(watchSource(details.watchId));
    }
    if (changed) {
      const forgotten = (source?: string | null) => !source || sources.has(source);
      let save = false;
      for (const [id, work] of this.works) {
        if (!work.lastSaid || !forgotten(work.lastSaidSource)) continue;
        const { lastSaid, lastSaidSource, ...rest } = work;
        this.works.set(id, rest);
        save = true;
      }
      if (save) this.persist();
      for (const entry of session.buildContextEntries()) {
        if (entry.type !== "custom_message" || entry.customType !== ASSISTANT_STATUS_NOTE) continue;
        const quotes = (entry.details as { workQuotes?: Array<string | null> } | undefined)?.workQuotes;
        if (!Array.isArray(quotes) || quotes.some(forgotten)) this.forgottenStatuses.add(entry.id);
      }
    }
    return this.forgottenStatuses.size ? [...entryIds, ...this.forgottenStatuses] : entryIds;
  }

  private know(status: ObservedInstanceStatus): void {
    const known = this.works.get(status.id);
    if (known) known.name = status.name ?? known.name;
    else this.works.set(status.id, { name: status.name ?? status.id });
  }

  private syncOwed(): void {
    this.updateOwed();
    this.persist();
  }

  private updateOwed(): void {
    const owed = new Set(this.children.waiting.map((child) => child.id));
    const unknown = new Set(this.children.unconfirmed.map((child) => child.id));
    for (const [id, work] of this.works) {
      if (unknown.has(id)) work.unconfirmed = true; else delete work.unconfirmed;
      if (owed.has(id)) work.owes = true; else delete work.owes;
      if (work.onNamedMachine) Object.assign(work, this.children.progress(id));
    }
  }

  private snapshot(): SavedWorks {
    return { works: Object.fromEntries(this.works), followed: [...this.followed], ...(this.lost.length ? { lost: this.lost } : {}) };
  }

  private persist(): void { this.save(this.snapshot()); }
}

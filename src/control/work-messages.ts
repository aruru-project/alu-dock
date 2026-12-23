import { INITIAL_WORK_PROGRESS, unconfirmedDelivery, type WorkProgress } from "../core/work-progress.js";
import { shortenLastWords, type DockToolsRequest, type DockToolsResult, type WorkDelivery, type WorkDeliveryReceipt, type WorkMessage, type WorkMessageSender } from "../core/dock-tools.js";
import type { DockEvent, InstanceSnapshot } from "../core/instance-dto.js";
import type { CatalogInstanceRecord } from "../core/catalog.js";
import type { ObservedInstanceStatus } from "../core/instance-observation.js";
import type { ManagedInstance } from "../core/managed-instance.js";
import { ChildActivity } from "./child-activity.js";
import { matchToolTarget, observationStatus } from "./instance-observation-service.js";

/** Main may have taken a report even though its answer did not make it back. */
export class UnconfirmedParentDelivery extends Error {
  constructor() { super("Main did not confirm delivery. Your parent may already have received the message."); }
}

/** Who receives a Work message: a Work this Host runs, or the parent on Main of a child Work here. */
export interface WorkMessageRecipient {
  readonly id: string;
  deliverWorkMessage(message: WorkMessage, current?: () => boolean): Promise<void>;
}

/** The Work that hands a child Work its work, as the child Work knows it. */
export interface WorkParent { id: string; name: string }

interface WorkMessagesPort {
  childQuietMs?: number;
  /** A parent's direct children, including interrupted Works with no running process. */
  children(parentId: string): InstanceSnapshot[];
  /** A child Work's parent while it can take messages: one running here, or the resident assistant on Main. */
  parent(child: InstanceSnapshot): WorkMessageRecipient | undefined;
  save?(childId: string, progress: WorkProgress, effect: "pre_effect" | "post_effect", mainIdentity?: MainIdentity): Promise<void>;
  now(): string;
}

/** The IDs Main gave a child Work created on this SubHost and its parent; the parent names them by these. */
export type MainIdentity = NonNullable<CatalogInstanceRecord["mainIdentity"]>;
export type WorkAddress = Pick<InstanceSnapshot, "id" | "creationOperationId">;
export type MainWorkAddresses = ReadonlyMap<string, WorkAddress>;

type SendRequest = Extract<DockToolsRequest, { type: "send" }>;
type WorkMessageResult = Extract<DockToolsResult, { type: "work_message" }>;

/** A selector already matches a local child's name or prefix. A peer's ID
 * or exact key wins; another name or prefix match requires the caller to choose. */
export function childAliasRoute(sourceId: string, selector: string, works: readonly InstanceSnapshot[]): "local" | "ambiguous" | { peer: string } {
  const matches = matchToolTarget(sourceId, works.filter(item => !item.parentId && item.id !== sourceId), selector);
  if ("exact" in matches) return { peer: matches.exact.id };
  return matches.aliases.length ? "ambiguous" : "local";
}

/**
 * What a child Work owes its parent, counted by the numbers of the parent's messages to it; its task counts
 * as 0 (card #674). It owes a result while what is settled is behind what reached it, so a parent message
 * that crosses a final result for earlier work stays owed, in whatever order they arrive. Each fact is kept
 * apart, so none undoes another.
 */
interface Ledger extends WorkProgress {
  /** Only the current run, never restored from the catalog. */
  activity?: ChildActivity;
  /** A Stop may already have retired this ledger before its own receipt is sent.
   * In-flight actions still see the last address assigned to this child. */
  mainIdentity?: MainIdentity;
  /** The parent's interrupts and stops of it still under way. */
  takingBack: number;
  /**
   * Stop reports that came meanwhile, decided once those answer: dropped if the work was taken back. Each
   * keeps this ledger, which a Stop that went through may already have forgotten.
   */
  held: Array<() => void>;
}

/**
 * Messages between a Work and its own child Works on the Host that runs the child Work, and whether each
 * child Work still owes its parent a result (card #666). The parent runs here too, except the resident
 * assistant on Main, whose messages pass through Main (card #676). They reach the recipient as Work
 * messages, never through the user's input.
 */
export class WorkMessages {
  /** Per child Work, for the stops and crashes this Host sees itself. */
  private readonly ledgers = new Map<string, Ledger>();
  /** Per recipient, so the messages between one pair arrive in the order they were sent. */
  private readonly deliveries = new Map<string, Promise<void>>();

  constructor(private readonly port: WorkMessagesPort) {}

  /** Creation alone hands the child no task. */
  childStarted(childId: string, progress: WorkProgress = INITIAL_WORK_PROGRESS): void {
    Object.assign(this.ledger(childId), progress);
  }

  restoreInbox(id: string, progress: WorkProgress): void {
    const ledger = this.ledger(id);
    ledger.handed = Math.max(ledger.handed, progress.handed);
    if (progress.checkedThrough !== undefined) ledger.checkedThrough = Math.max(ledger.checkedThrough ?? -1, progress.checkedThrough);
  }

  /** A top-level Work accepts peer messages in the same order as its other Work messages. */
  async toPeer(target: ManagedInstance, message: WorkDelivery["message"]): Promise<WorkDeliveryReceipt> {
    if (target.parentId !== undefined || message.from.relation !== "peer") throw new Error("Only top-level Works can exchange peer messages. Check dock_list.");
    if (target.snapshot().lifecycle !== "active") throw new Error("That Work is not running. Check dock_list before sending another message.");
    await this.deliver(target, message);
    return { type: "work_message", to: "peer", target: observationStatus(target.snapshot()), acceptedAt: this.port.now() };
  }

  isChildId(id: string, selector: string): boolean {
    return id === selector || this.mainId(id) === selector;
  }

  /** The source's own child Work that `target` names, by ID, Main's ID, key, name or ID prefix. */
  ownChild(source: InstanceSnapshot, target: string): InstanceSnapshot | "ambiguous" | undefined {
    const matches = matchToolTarget(source.id, this.port.children(source.id), target, id => this.mainId(id));
    if ("exact" in matches) return matches.exact;
    return matches.aliases.length > 1 ? "ambiguous" : matches.aliases[0];
  }

  /** A child Work's message to its parent, or a parent's message to its own child Work. */
  async send(source: InstanceSnapshot, request: SendRequest, child: ManagedInstance | undefined): Promise<WorkMessageResult> {
    // A lead child Work names one of its own child Works; without a target it messages its parent.
    if (source.parentId !== undefined && request.target === undefined) {
      const parent = this.port.parent(source);
      if (!parent) throw new Error("The Work that created you is no longer running, so nothing can reach it.");
      const ledger = this.ledgers.get(source.id);
      // What this result answers: the parent messages the child had read when it sent it.
      const settlesThrough = Math.min(request.readThrough ?? ledger?.handed ?? 0, ledger ? ledger.next - 1 : Number.MAX_SAFE_INTEGER);
      const done = request.done === true;
      try {
        await this.deliver(parent, { type: "message", from: this.childSender(source), text: request.message, ...(done ? { done, settlesThrough } : {}) }, () => {
          // Before anything queued after it is decided, such as Dock's notice that this child left.
          if (done && ledger && settlesThrough > ledger.answered) {
            ledger.answered = settlesThrough;
            return this.save(source.id, ledger);
          }
        });
      } catch (error) {
        if (error instanceof UnconfirmedParentDelivery) return { type: "work_message", to: "parent", unconfirmed: true };
        throw error;
      }
      return { type: "work_message", to: "parent", acceptedAt: this.port.now(), ...(done ? { done } : {}) };
    }
    if (request.done !== undefined) throw new Error("done marks a child Work's result for its parent; leave it out when you message a child Work.");
    if (!child) throw new Error(source.parentId === undefined ? "Name one of your child Works with target." : "Name one of your own child Works with target, or leave target out to message the Work that created you.");
    return this.toChild({ id: source.id, name: source.displayName }, request.message, child);
  }

  /** A parent's message to its own child Work; a parent on Main sends it through Main. */
  async toChild(parent: WorkParent, text: string, child: ManagedInstance, initial?: { task: true; mainIdentity?: MainIdentity }): Promise<WorkDeliveryReceipt> {
    if (child.parentId !== parent.id || child.snapshot().lifecycle !== "active") throw new Error("That child Work is no longer running, so it cannot receive messages. Check it with dock_list.");
    const ledger = this.ledger(child.id);
    const number = initial ? 0 : Math.max(1, ledger.next);
    ledger.next = Math.max(ledger.next, number + 1);
    await this.deliver(child, async () => {
      // Save the number and Main's IDs before a fast child can answer, even before spawn returns.
      await this.save(child.id, ledger, "pre_effect", initial?.mainIdentity);
      if (initial?.mainIdentity) this.rememberMainIdentity(child.id, initial.mainIdentity);
      // Check ownership with the local ID above, but quote the same address that Main's
      // list and the parent's other messages use, including on the very first request.
      const id = ledger.mainIdentity?.parent ?? parent.id;
      return { type: "message", from: { relation: "parent", id, name: parent.name }, text, number, ...(initial ? { task: true } : {}) };
    }, () => {
      ledger.handed = Math.max(ledger.handed, number);
      return this.save(child.id, ledger);
    });
    return { type: "work_message", to: "child", target: parentView(observationStatus(child.snapshot()), ledger.mainIdentity), acceptedAt: this.port.now(), number };
  }

  /**
   * A child Work's Worker saw a turn carry its parent's work and end without its last call reaching the
   * parent, so the parent hears of it, for the parent messages that turn had read. It stays owed: a crash
   * later is reported too.
   */
  unreportedStop(source: InstanceSnapshot, request: Extract<DockToolsRequest, { type: "unreported_stop" }>): Promise<Extract<DockToolsResult, { type: "unreported_stop" }>> {
    return this.reportUnreported(source, request, this.ledgers.get(source.id));
  }

  /**
   * The parent takes the work back by interrupting or stopping its child Work itself: every message sent so
   * far, through `settlesThrough`, a message still on its way included; the parent's own view settles that
   * too. Nothing changes until `answered` says whether the request went through; stop reports that come
   * meanwhile are decided then.
   */
  takeBack(childId: string) {
    const ledger = this.ledger(childId);
    const through = ledger.next - 1;
    ledger.takingBack += 1;
    return {
      settlesThrough: through,
      forParent: (status: ObservedInstanceStatus) => parentView(status, ledger.mainIdentity),
      answered: async (succeeded: boolean) => {
        ledger.takingBack -= 1;
        if (succeeded) {
          ledger.closed = Math.max(ledger.closed, through);
          await this.save(childId, ledger);
        }
        if (ledger.takingBack > 0) return;
        for (const report of ledger.held.splice(0)) report();
      },
    };
  }

  observeChild(instance: ManagedInstance, snapshot: InstanceSnapshot, event: DockEvent): void {
    const ledger = this.ledgers.get(instance.id);
    if (!ledger) return;
    if (snapshot.lifecycle !== "active" || snapshot.execution !== "running" || event.type === "run.settled"
      || event.type === "session.replaced" || ledger.next - 1 <= Math.max(ledger.answered, ledger.closed)) {
      this.endActivity(instance.id);
      return;
    }
    // The run can start before the parent's send receipt. Check what was actually
    // handed over only at delivery, behind any final result already in flight.
    ledger.activity ??= new ChildActivity(async (text, current) => {
      const parent = this.port.parent(instance.snapshot());
      if (!parent) return;
      try {
        // The Worker knows which turn actually carries the assignment. An old
        // missing result alone doesn't make the user's later question the parent's work.
        const relevant = () => current() && !ledger.takingBack && ledger.handed > Math.max(ledger.answered, ledger.closed)
          && instance.workingForParent();
        await this.inOrder(parent.id, async () => {
          if (!relevant()) return;
          await parent.deliverWorkMessage({ type: "child_quiet", from: this.childSender(instance.snapshot(), ledger), text }, relevant);
        });
      } catch (error) {
        // An uncertain receipt may already have woken Main. Do not resend it.
        if (!(error instanceof UnconfirmedParentDelivery)) throw error;
      }
    }, this.port.childQuietMs);
    ledger.activity.observe(snapshot, event);
  }

  endActivity(childId: string): void {
    const ledger = this.ledgers.get(childId);
    if (ledger?.activity) {
      ledger.activity.cancel();
      delete ledger.activity;
    }
  }

  parentReconnected(childId: string): void {
    this.ledgers.get(childId)?.activity?.reconnected();
  }

  /** A child Work is stopping or crashed. Its parent hears of it once if a result was still owed, unless the parent is leaving too. */
  childLeaving(child: ManagedInstance): void {
    const ledger = this.ledgers.get(child.id);
    if (ledger) this.leaving(child.snapshot(), ledger, child);
  }

  interruptedChildStopped(snapshot: InstanceSnapshot): void {
    const ledger = this.ledgers.get(snapshot.id);
    if (ledger) this.leaving(snapshot, ledger);
  }

  private leaving(snapshot: InstanceSnapshot, ledger: Ledger, live?: ManagedInstance): void {
    if (ledger.takingBack > 0) {
      ledger.held.push(() => this.leaving(snapshot, ledger, live));
      return;
    }
    // An interrupted child has no Worker left to check its inbox. Stop settles any
    // unconfirmed delivery as well; no reply to it can come after retirement.
    const through = () => live ? ledger.handed : unconfirmedDelivery(ledger) ?? ledger.handed;
    const owes = () => Math.max(ledger.answered, ledger.closed) < through();
    if (!owes()) return;
    const parent = snapshot.parentId === undefined ? undefined : this.port.parent(snapshot);
    if (!parent) return;
    const from = this.childSender(snapshot, ledger);
    const crashed = snapshot.lifecycle === "runtime_error";
    const lastWords = live?.lastAgentReply();
    // Decide again when its turn comes: a final result ahead of the notice can still settle it.
    let settlesThrough: number;
    void this.deliver(parent, () => {
      if (!owes()) return undefined;
      settlesThrough = through();
      return {
        type: "child_stopped", from, reason: crashed ? "crashed" : "stopped",
        ...(crashed && snapshot.lastError ? { error: shortenLastWords(snapshot.lastError) } : {}),
        ...(lastWords === undefined ? {} : { lastWords: shortenLastWords(lastWords) }),
        settlesThrough,
      };
    }, () => { ledger.closed = Math.max(ledger.closed, settlesThrough); return this.save(snapshot.id, ledger); }).catch(() => { /* The parent's Worker is gone as well. */ });
  }

  private async reportUnreported(source: InstanceSnapshot, request: Extract<DockToolsRequest, { type: "unreported_stop" }>, ledger: Ledger | undefined): Promise<Extract<DockToolsResult, { type: "unreported_stop" }>> {
    const parent = source.parentId === undefined ? undefined : this.port.parent(source);
    if (!parent) return { type: "unreported_stop", notified: false };
    // While the parent is taking the work back, whether to tell it waits for that to answer.
    if (ledger && ledger.takingBack > 0) {
      ledger.held.push(() => { void this.reportUnreported(source, request, ledger).catch(() => { /* The parent's Worker is gone. */ }); });
      return { type: "unreported_stop", notified: false };
    }
    const readThrough = request.readThrough ?? ledger?.handed ?? 0;
    // The parent took back all that turn carried; a newer message that reaches it is owed a report again.
    if (ledger && readThrough <= Math.max(ledger.answered, ledger.closed)) return { type: "unreported_stop", notified: false };
    await this.deliver(parent, {
      type: "child_stopped", from: this.childSender(source, ledger), reason: request.reason,
      ...(request.error === undefined ? {} : { error: request.error }),
      ...(request.lastWords === undefined ? {} : { lastWords: request.lastWords }),
      settlesThrough: readThrough,
    });
    return { type: "unreported_stop", notified: true };
  }

  /** What Main calls a child Work created here through Main, and its parent. */
  rememberMainIdentity(childId: string, identity: MainIdentity): void {
    this.ledger(childId).mainIdentity = identity;
  }

  mainId(id: string): string | undefined { return this.ledgers.get(id)?.mainIdentity?.child; }

  /** Old reports keep their address. A wait already in progress moves with
   * the child, in between reports addressed before and after reconnection. */
  changeAddress(id: string, identity: MainIdentity, parent?: ManagedInstance): void {
    const old = this.mainId(id) ?? id;
    this.rememberMainIdentity(id, identity);
    if (!parent || old === identity.child) return;
    void this.inOrder(parent.id, () => parent.childAddressChanged(old, identity.child))
      .catch(() => { /* Reopening the parent reads the new addresses from the catalog. */ });
  }

  /** A child Work's status as its parent knows it, under the IDs Main gave them. */
  forParent(child: InstanceSnapshot, status = observationStatus(child)): ObservedInstanceStatus {
    return this.addressedToParent(child.id, status);
  }

  addressedToParent(id: string, status: ObservedInstanceStatus): ObservedInstanceStatus {
    return parentView(status, this.ledgers.get(id)?.mainIdentity);
  }

  forget(instanceIds: readonly string[]): void {
    for (const id of instanceIds) this.ledgers.delete(id);
  }

  private ledger(childId: string): Ledger {
    let ledger = this.ledgers.get(childId);
    if (!ledger) this.ledgers.set(childId, ledger = { ...INITIAL_WORK_PROGRESS, takingBack: 0, held: [] });
    return ledger;
  }

  private save(id: string, { held: _held, takingBack: _takingBack, mainIdentity: _address, activity: _activity, ...progress }: Ledger, effect: "pre_effect" | "post_effect" = "post_effect", mainIdentity?: MainIdentity): Promise<void> | undefined {
    return this.port.save?.(id, progress, effect, mainIdentity);
  }

  private childSender(child: InstanceSnapshot, ledger = this.ledgers.get(child.id)): WorkMessageSender {
    return { relation: "child", id: ledger?.mainIdentity?.child ?? child.id, name: child.displayName };
  }

  /**
   * After what is already on its way to the same recipient. `message` may be decided only when its turn comes,
   * and `delivered` runs as soon as it arrived, before the next one is decided.
   */
  private deliver(recipient: WorkMessageRecipient, message: WorkMessage | (() => WorkMessage | undefined | Promise<WorkMessage>), delivered?: () => void | Promise<void>): Promise<void> {
    return this.inOrder(recipient.id, async () => {
      const decided = typeof message === "function" ? await message() : message;
      if (decided === undefined) return;
      await recipient.deliverWorkMessage(decided);
      await delivered?.();
    });
  }

  private inOrder(id: string, action: () => Promise<void>): Promise<void> {
    const delivery = (this.deliveries.get(id) ?? Promise.resolve()).then(action);
    const tail = delivery.then(() => undefined, () => undefined);
    this.deliveries.set(id, tail);
    void tail.finally(() => { if (this.deliveries.get(id) === tail) this.deliveries.delete(id); });
    return delivery;
  }
}

function parentView(status: ObservedInstanceStatus, main?: MainIdentity): ObservedInstanceStatus {
  return main === undefined ? status : { ...status, id: main.child, ...(main.parent === undefined ? {} : { parentId: main.parent }) };
}

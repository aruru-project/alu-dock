import { unconfirmedDelivery, type WorkRecovery } from "../core/work-progress.js";
import { isDockWorkId, type DockToolsResult, type WorkMessage } from "../core/dock-tools.js";

export const DEFAULT_WAIT_SECONDS = 1_800;
export const MAX_WAIT_SECONDS = 7_200;
/** How often dock_wait checks whether a message from the user is waiting for this Work. */
const WAIT_POLL_MS = 200;
/** Child Works that owe nothing are remembered this long, for a result that arrives before its call's receipt. */
const MAX_SETTLED_CHILDREN = 64;

/** A child Work this Work handed work to. */
export interface OwedChild { id: string; name: string }

/** What dock_wait saw: the messages from child Works it took, and why it stopped waiting. */
export interface ChildWaitResult {
  messages: WorkMessage[];
  /** Original sender IDs on earlier results whose child has since received more work. */
  stillOwedBy?: string[];
  /** Child Works that still owe a result. */
  waiting: OwedChild[];
  unconfirmed?: OwedChild[];
  ended: "received" | "unconfirmed" | "nothing_pending" | "message" | "timeout" | "cancelled";
  timeoutSeconds?: number;
}

/**
 * What one child Work owes this Work, by the numbers the Host gives this Work's messages to it; its task
 * counts as 0 (card #674). Numbers make the order things arrive in irrelevant: a final result for earlier
 * work leaves a newer message owed, and one that arrives before its message's receipt still answers it.
 */
interface ChildLedger extends OwedChild {
  /** The latest work handed to it, by its receipt. */
  handed: number;
  /** The latest work its final results or Dock's stop notices settled, or this Work took back. */
  settled: number;
  /** A Host crash left a number issued but not yet confirmed by its child's inbox. */
  unconfirmed?: number;
}

/**
 * Which child Works owe this Work a result, for dock_wait (card #666). A child owes one from the time it is
 * handed work until its final result for that work arrives or Dock says it stopped.
 */
export class ChildMessages {
  /** Oldest first, so the child Works that owe nothing longest are forgotten first. */
  private readonly ledgers = new Map<string, ChildLedger>();
  /** Only an unread report follows the ledger to its new address. Its author
   * stays intact and no old address becomes a selector or a control alias. */
  private readonly reports = new WeakMap<WorkMessage, ChildLedger>();
  private waiter: { take(message: WorkMessage): void; chosenIds: Set<string>; finishIfSettled(): void } | undefined;

  progress(id: string): Pick<ChildLedger, "handed" | "settled"> | undefined {
    const child = this.ledgers.get(id);
    return child && { handed: child.handed, settled: child.settled };
  }

  restore(children: readonly ChildLedger[]): void {
    for (const child of children) this.ledgers.set(child.id, { ...child });
    this.forgetSettled();
  }

  restoreFromHost(children: WorkRecovery["children"]): void {
    this.restore(children.map((child) => ({ id: child.id, name: child.name, handed: child.handed,
      settled: Math.max(child.answered, child.closed), unconfirmed: unconfirmedDelivery(child) })));
  }

  /** Reconnection can give an existing child another address. Never treat its
   * previous address as a selector for a new wait. */
  changeAddress(previousId: string, id: string): void {
    const child = this.ledgers.get(previousId);
    if (!child) return;
    this.ledgers.delete(previousId);
    // A tool receipt takes a different path from the ordered inbox. If it
    // already used the new address, retain both facts, in either order.
    const early = this.ledgers.get(id);
    if (early) {
      child.handed = Math.max(child.handed, early.handed);
      child.settled = Math.max(child.settled, early.settled);
    }
    child.id = id;
    this.ledgers.set(id, child);
    if (this.waiter?.chosenIds.delete(previousId)) {
      this.waiter.chosenIds.add(id);
      this.waiter.finishIfSettled();
    }
  }

  checked(id: string, handed = -1, retired = false): void {
    const child = this.ledgers.get(id);
    if (!child) return;
    delete child.unconfirmed;
    // Settle only the wait imported for this child, without touching saved messages.
    if (retired) child.settled = Math.max(child.settled, child.handed);
    else child.handed = Math.max(child.handed, handed);
    this.forgetSettled();
    if (retired) this.waiter?.finishIfSettled();
  }

  get unconfirmed(): OwedChild[] {
    return [...this.ledgers.values()].filter(unconfirmed).map(({ id, name }) => ({ id, name }));
  }

  /** Restore just a numbered receipt, never a wait delivery or a retired child. */
  settleKnown(id: string, through: number): void {
    const child = this.ledgers.get(id);
    if (child) child.settled = Math.max(child.settled, through);
  }

  /** The child Works that still owe this Work a result. */
  get waiting(): OwedChild[] {
    return [...this.ledgers.values()].filter(owes).map(({ id, name }) => ({ id, name }));
  }

  noteWork(result: DockToolsResult): void {
    // Stopping or interrupting a child Work takes its work back; Dock tells nothing more about it.
    // Only what the Host took back by it: a message sent after it is still owed, whichever receipt comes first.
    if (result.type === "stop" || result.type === "interrupt") {
      const ledger = this.ledger(result.instance.id, result.instance.name ?? result.instance.id);
      ledger.settled = Math.max(ledger.settled, result.settlesThrough ?? ledger.handed);
      this.forgetSettled();
      this.waiter?.finishIfSettled();
      return;
    }
    if (result.type === "spawn" && result.taskStatus === "accepted" && result.error === undefined) this.hand(result.instance, 0);
    else if (result.type === "work_message" && result.to === "child") this.hand(result.target, result.number);
  }

  /** A message to this Work. True when a running dock_wait took it as its result. */
  receive(message: WorkMessage): boolean {
    if (message.from.relation !== "child") return false;
    if (message.type === "child_stopped" || (message.type === "message" && message.done)) {
      const ledger = this.ledger(message.from.id, message.from.name);
      this.reports.set(message, ledger);
      // Without a number, from an older Host: it settles everything.
      ledger.settled = Math.max(ledger.settled, message.settlesThrough ?? Number.MAX_SAFE_INTEGER);
      this.forgetSettled();
    }
    if (!this.waiter) return false;
    this.waiter.take(message);
    return true;
  }

  stillOwed(message: WorkMessage): boolean {
    return message.type === "message" && message.done === true && this.owes(this.reporterId(message));
  }

  private reporterId(message: WorkMessage): string {
    return this.reports.get(message)?.id ?? message.from.id;
  }

  /** It still owes this Work the result of the latest work handed to it. */
  owes(id: string): boolean {
    const ledger = this.ledgers.get(id);
    return ledger !== undefined && owes(ledger);
  }

  private hand(child: { id: string; name?: string }, number: number): void {
    const ledger = this.ledger(child.id, child.name ?? child.id);
    ledger.handed = Math.max(ledger.handed, number);
    this.forgetSettled();
  }

  private ledger(id: string, name: string): ChildLedger {
    let ledger = this.ledgers.get(id);
    if (ledger) this.ledgers.delete(id);
    else ledger = { id, name, handed: -1, settled: -1 };
    ledger.name = name;
    this.ledgers.set(id, ledger);
    return ledger;
  }

  /**
   * A child Work whose last result and last receipt agree is remembered only so long. One whose result came
   * before its call's receipt is kept until the receipt pairs with it, or it would owe that work again.
   */
  private forgetSettled(): void {
    const settled = [...this.ledgers.values()].filter((ledger) => ledger.settled === ledger.handed && !unconfirmed(ledger));
    for (const ledger of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED_CHILDREN))) this.ledgers.delete(ledger.id);
  }

  /**
   * Waits in the current turn for child Works. Messages that arrive meanwhile, and those that already
   * arrived in this step, are its result instead of separate messages. A message that is not a final
   * result may be a question, so it ends the wait at once.
   */
  async wait(
    request: { target?: string; all?: boolean; timeoutSeconds?: number },
    signal: AbortSignal | undefined,
    hasPendingMessages: () => boolean,
    takeArrived?: () => readonly WorkMessage[],
  ): Promise<ChildWaitResult> {
    if (this.waiter) throw new Error("dock_wait is already waiting in another call.");
    const owed = this.waiting;
    const allowName = request.target !== undefined && !isDockWorkId(request.target);
    const named = (child: { id: string; name: string }) => child.id === request.target || (allowName && child.name === request.target);
    const exact = owed.find(child => child.id === request.target);
    const chosen = request.target === undefined ? owed : exact ? [exact] : owed.filter(named);
    if (chosen.length > 1 && request.target !== undefined) throw new Error(`More than one child Work is named ${request.target}; use its id.`);
    // Messages name their sender by ID and display name, which may differ from the name asked for.
    const chosenIds = new Set(chosen.map((child) => child.id));
    const timeoutSeconds = request.timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
    const messages: WorkMessage[] = [];
    let ended: ChildWaitResult["ended"] | undefined;
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => { wake = resolve; });
    const finish = (reason: ChildWaitResult["ended"]): void => { ended ??= reason; wake(); };
    const allSettled = () => [...chosenIds].every(id => !this.owes(id));
    const take = (message: WorkMessage): void => {
      messages.push(message);
      // A question, a finding, or a final result for earlier work: answer it now. receive() counted it already.
      const final = message.type === "child_stopped" || (message.type === "message" && message.done);
      const id = this.reporterId(message);
      if (!final || this.owes(id)) finish("received");
      else if (request.all === true ? allSettled() : request.target === undefined || chosenIds.has(id)) finish("received");
    };
    // Only transfer custody after validating the request. In particular, an ambiguous name
    // or a concurrent wait must leave messages available for the ordinary step boundary.
    for (const message of takeArrived?.() ?? []) take(message);
    const result = (): ChildWaitResult => {
      const unconfirmed = this.unconfirmed;
      const stillOwedBy = messages.filter(message => this.stillOwed(message)).map(message => message.from.id);
      return { messages, waiting: this.waiting, ended: ended!, ...(unconfirmed.length ? { unconfirmed } : {}),
        ...(stillOwedBy.length ? { stillOwedBy } : {}),
        ...(ended === "timeout" ? { timeoutSeconds } : {}) };
    };
    if (ended) return result();
    if (chosen.length === 0) {
      ended = this.unconfirmed.some((child) => request.target === undefined || named(child)) ? "unconfirmed" : "nothing_pending";
      return result();
    }
    // A concurrent Stop or interrupt settles the work by receipt. There is
    // deliberately no second message from the child to wake this wait.
    const finishIfSettled = () => {
      if (allSettled()) finish(messages.length ? "received" : "nothing_pending");
    };
    const waiter = { take, chosenIds, finishIfSettled };
    this.waiter = waiter;
    const timer = setTimeout(() => finish("timeout"), timeoutSeconds * 1_000);
    const poll = setInterval(() => { if (hasPendingMessages()) finish("message"); }, WAIT_POLL_MS);
    const cancel = (): void => finish("cancelled");
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    if (hasPendingMessages()) finish("message");
    try {
      await woken;
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener("abort", cancel);
      if (this.waiter === waiter) this.waiter = undefined;
    }
    return result();
  }
}

function unconfirmed(ledger: ChildLedger): boolean { return (ledger.unconfirmed ?? -1) > Math.max(ledger.handed, ledger.settled); }
function owes(ledger: ChildLedger): boolean { return ledger.settled < ledger.handed; }

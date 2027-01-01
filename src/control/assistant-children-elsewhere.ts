import type { WorkMessage } from "../core/dock-tools.js";
import type { InstanceSnapshot } from "../core/managed-instance.js";
import type { ModelSpeedTier } from "../core/model-speed.js";
import type { RemoteChildrenPort } from "./dock-registry.js";
import type { MachineRouteRecord } from "./machine-state.js";
import type { MainRemoteChildren } from "./machine-transport.js";

const PARENT_GONE = "The Work that created you is no longer running, so nothing can reach it.";
const STOP_RETRIES = 5;
const STOP_RETRY_MS = 1_000;

/** The resident assistant's children elsewhere. Only in-flight creations are transient;
 * the proof of parentage travels with the route Main assigned in reply to its own request. */
export class AssistantChildrenElsewhere implements MainRemoteChildren, RemoteChildrenPort {
  private readonly startingChildren = new Map<string, { machineId: string; parentId: string; parentCreation: string }>();
  private readonly stopping = new Set<string>();
  /** A Machine that missed our receipt can still think the result is owed when its user stops the child. */
  private readonly answered = new Map<string, { machineId: string; through: number }>();

  constructor(private readonly port: {
    /** A Work Main itself runs. */
    local(instanceId: string): InstanceSnapshot | undefined;
    /** Every Work Main knows, on every Machine, under Main's IDs. */
    snapshots(): InstanceSnapshot[];
    isResidentAssistant(instanceId: string): boolean;
    /** Revoke even the offline ones before the same parent ID can be opened again. */
    retire(parentId: string): Promise<void>;
    /** Into her conversation, as Work messages from her own child Works here are. */
    deliver(parentId: string, message: WorkMessage): Promise<void>;
    stop(instanceId: string): Promise<void>;
    /** The speed she passes to her child Works now. */
    speedOf(parentId: string): ModelSpeedTier;
    /** Tells that Machine, if it is connected, which speed her child Works there follow. */
    sendSpeed(machineId: string, parentId: string, tier: ModelSpeedTier): Promise<void>;
  }) {}

  /** Main is about to ask that Machine to create her child Work; only this lets it name a parent there. */
  starting(machineId: string, creationOperationId: string, parent: InstanceSnapshot): void {
    this.startingChildren.set(creationOperationId, { machineId, parentId: parent.id, parentCreation: parent.creationOperationId });
    this.sendSpeed(machineId, parent.id);
  }

  started(creationOperationId: string): void {
    this.startingChildren.delete(creationOperationId);
  }

  pendingParent(machineId: string, creationOperationId: string, parentId: string): string | undefined {
    const pending = this.startingChildren.get(creationOperationId);
    if (pending?.machineId !== machineId || pending.parentId !== parentId) return undefined;
    const parent = this.port.local(parentId);
    if (parent?.creationOperationId === pending.parentCreation && this.port.isResidentAssistant(parentId)) return pending.parentCreation;
    return undefined;
  }

  /** A machine report or a message can never make a Work hers. The route must be Main's own grant. */
  owns(machineId: string, route: MachineRouteRecord, parentId: string, includeRecovering = false): boolean {
    if (!route.assistantParentCreation || route.snapshot.hostId !== machineId || route.snapshot.parentId !== parentId) return false;
    const parent = this.port.local(parentId);
    if (parent?.creationOperationId !== route.assistantParentCreation) return false;
    if (includeRecovering && parent.assistant && parent.lifecycle === "host_lost" && parent.interruption?.reason === "host_crash") return true;
    return this.port.isResidentAssistant(parentId);
  }

  async deliver(machineId: string, route: MachineRouteRecord, parentId: string, message: WorkMessage): Promise<void> {
    if (!this.owns(machineId, route, parentId)) throw new Error(PARENT_GONE);
    const id = route.mainInstanceId;
    const through = message.settlesThrough;
    const answered = this.answered.get(id)?.through ?? -1;
    if (message.type === "child_stopped" && through !== undefined && through <= answered) return;
    await this.port.deliver(parentId, { ...message, from: { relation: "child", id, name: route.snapshot.displayName } });
    if (message.type === "message" && message.done && through !== undefined) {
      this.answered.set(id, { machineId, through: Math.max(through, this.answered.get(id)?.through ?? -1) });
    }
  }

  reconciled(machineId: string, routes: readonly MachineRouteRecord[], connected: boolean): void {
    const parents = new Set<string>();
    // A full inventory includes both members of a SubHost-local family. An
    // absent Main parent may be an assistant retired while this machine was away.
    const onMachine = new Set(routes.map(route => route.mainInstanceId));
    const remaining = new Set(routes.filter(route => route.assistantParentCreation).map(route => route.mainInstanceId));
    for (const [id, receipt] of this.answered) if (receipt.machineId === machineId && !remaining.has(id)) this.answered.delete(id);
    for (const route of routes) {
      const { parentId, lifecycle, creationOperationId } = route.snapshot;
      if (parentId === undefined || (lifecycle !== "active" && lifecycle !== "runtime_error" && lifecycle !== "host_lost")) continue;
      if (!route.assistantParentCreation && onMachine.has(parentId)) continue;
      // Its inventory can arrive before Main has reopened her Worker or before the create response.
      if (this.owns(machineId, route, parentId, true)) parents.add(parentId);
      else if (!this.pendingParent(machineId, creationOperationId, parentId)) this.stopOnce(route.mainInstanceId);
    }
    if (connected) for (const parentId of parents) this.sendSpeed(machineId, parentId);
  }

  async retire(parentId: string): Promise<void> {
    for (const [operation, child] of this.startingChildren) if (child.parentId === parentId) this.startingChildren.delete(operation);
    await this.port.retire(parentId);
  }

  async passSpeed(parentId: string, tier: ModelSpeedTier): Promise<void> {
    const machines = new Set(this.port.snapshots().filter((work) => work.parentId === parentId && work.hostId !== undefined
      && work.lifecycle === "active" && this.port.local(work.id) === undefined).map((work) => work.hostId!));
    await Promise.allSettled([...machines].map((machineId) => this.port.sendSpeed(machineId, parentId, tier)));
  }

  private sendSpeed(machineId: string, parentId: string): void {
    let tier: ModelSpeedTier;
    try { tier = this.port.speedOf(parentId); } catch { return; }
    void this.port.sendSpeed(machineId, parentId, tier).catch(() => { /* Sent again when that Machine reconnects. */ });
  }

  /** A child Main did not authorize or already retired may reappear on reconnect. */
  private stopOnce(instanceId: string, attempt = 0): void {
    if (attempt === 0 && this.stopping.has(instanceId)) return;
    this.stopping.add(instanceId);
    void this.port.stop(instanceId).then(() => { this.stopping.delete(instanceId); }, () => {
      // As when Main is still starting after a restart; later its Machine may report it again too.
      if (attempt >= STOP_RETRIES) { this.stopping.delete(instanceId); return; }
      setTimeout(() => this.stopOnce(instanceId, attempt + 1), STOP_RETRY_MS * 2 ** attempt).unref();
    });
  }
}

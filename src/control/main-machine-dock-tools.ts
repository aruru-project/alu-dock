import { resolveHumanTarget } from "../human-target.js";
import type { AssistantChildrenElsewhere } from "./assistant-children-elsewhere.js";
import { assertChildMayRequest, createDockWork, sendDockMessage, spawnDockWorker } from "./native-collaboration.js";
import { OperationLedger } from "./operation-ledger.js";
import { createDockSystem, readDockSystem } from "./system-tools.js";
import { withCurrentMachine, type DockToolsHostPort, type DockToolsMutationPort, type DockToolsRequest, type DockToolsResult, type LocalDockToolsHostPort, type ObservationDeliverySink } from "../core/dock-tools.js";
import type { InstanceSnapshot } from "../core/managed-instance.js";
import type { ObservationNotification } from "../core/instance-observation.js";
import { DockClient } from "./dock-client.js";
import { InstanceObservationService } from "./instance-observation-service.js";
import { controlledByOwnChild, dockTargetVisible, observationStatus, withReplyShortened } from "./instance-observation-service.js";
import type { InstanceManager } from "./instance-manager.js";
import type { MainMachineController } from "./machine-transport.js";
import type { InstanceReadResult, MachineDto } from "./protocol.js";

/**
 * The longest final reply a released SubHost accepts. It rejects a longer one, and a rejected
 * record drops its whole Main connection, so Main shortens replies for Works on SubHosts.
 */
const SUBHOST_REPLY_CHARS = 16_000;

/** Main-owned global Dock-tool authority; observation semantics stay in InstanceObservationService. */
export class MainMachineDockToolsAuthority {
  private readonly observation: InstanceObservationService;
  private readonly toolOperations = new OperationLedger();
  private readonly authorizedSources = new Set<string>();
  private readonly sourceMachines = new Map<string, string>();
  private readonly sourceCleanup = new Map<string, () => void>();

  constructor(private readonly options: {
    controller: () => MainMachineController;
    instances: () => InstanceManager;
    localClient: DockClient;
    deliverLocalNotification: (sourceMainId: string, notification: ObservationNotification) => Promise<void>;
    /** Main Registry's resident identity, not a remote snapshot's assistant marker. */
    isResidentAssistant?: (sourceMainId: string) => boolean;
    /** The resident assistant's child Works on other Machines (card #676). */
    childrenElsewhere?: AssistantChildrenElsewhere;
  }) {
    const snapshots = (): InstanceSnapshot[] => options.instances().snapshots();
    const get = (instanceId: string): InstanceSnapshot => {
      const found = options.instances().snapshot(instanceId);
      if (!found) throw new Error("This work is no longer available. Run dock_list and choose current work.");
      return found;
    };
    this.observation = new InstanceObservationService({
      listSnapshots: snapshots,
      getSnapshot: get,
      localWorkerBusy: (id) => options.instances().localWorkerBusy(id),
      watchOnOwner: (id, watchId, finished) => options.instances().watchOnOwner(id, watchId, finished),
      readLiveConversation: async (instanceId) => {
        const read = await this.read(instanceId, "conversation_bootstrap") as InstanceReadResult;
        return { instance: read.instance, liveEvents: read.page.events };
      },
      // A context per read: a SubHost older than reference views gets the legacy view instead.
      readConversationHistory: (instanceId, cursor, limit) => options.localClient.conversationHistory(instanceId, cursor, limit, {}),
      readConversationContent: (instanceId, contentRef, cursor) => options.localClient.conversationContent(instanceId, contentRef, cursor, {}),
      subscribe: (instanceId, listener) => options.instances().subscribeSnapshot(instanceId, listener),
      sourceAuthorized: (instanceId) => this.authorizedSources.has(instanceId) && (() => { try { return get(instanceId).lifecycle === "active"; } catch { return false; } })(),
      isResidentAssistant: (instanceId) => options.isResidentAssistant?.(instanceId) === true,
    });
    options.controller().onInstancesDisconnected((instanceIds) => { void this.forgetInstances(instanceIds); });
  }

  /** Only the resident can have children on multiple machines. A local name must
   * not shadow another child's full ID or silently win a cross-machine tie. */
  private resolveResidentTarget(sourceId: string, request: DockToolsRequest): { request: DockToolsRequest; localChild: boolean } | undefined {
    if ((request.type !== "persistent" && request.type !== "send" && request.type !== "stop"
      && request.type !== "interrupt" && request.type !== "speed") || request.target === undefined
      || !this.options.isResidentAssistant?.(sourceId)) return undefined;
    const snapshots = this.options.instances().snapshots();
    const source = snapshots.find(item => item.id === sourceId);
    if (!source) throw new Error("This Work is no longer available. Check dock_list.");
    const target = request.type === "persistent"
      ? requireToolTarget(snapshots.filter(item => item.parentId === sourceId), request.target)
      : controlTarget(source, snapshots, request.target);
    const own = target.parentId === sourceId;
    const remote = this.options.controller().currentSnapshot(target.id) !== undefined;
    if (own && remote) this.options.controller().requireAssistantChild(target.id, sourceId);
    return { request: { ...request, target: target.id }, localChild: own && !remote };
  }

  async invokeFromMain(local: LocalDockToolsHostPort, sourceId: string, request: DockToolsRequest): Promise<DockToolsResult> {
    // Resolve and dispatch in one step: do not look an ID up by name after waiting
    // for the machine list, when a child may already have disappeared.
    const resolved = this.resolveResidentTarget(sourceId, request);
    const action = resolved?.request ?? request;
    if (resolved?.localChild ?? local.answersLocally(sourceId, request)) return local.invokeDockTool(sourceId, action);
    const hostId = this.options.controller().mainHostId();
    return withCurrentMachine(await this.invoke(sourceId, hostId, action), hostId);
  }

  async invoke(sourceMainId: string, sourceMachineId: string, request: DockToolsRequest): Promise<DockToolsResult> {
    const snapshots = this.options.instances().snapshots();
    const source = snapshots.find((item) => item.id === sourceMainId);
    if (!source) throw new Error("This work has ended, so Dock tools cannot continue here. Open active work to use them.");
    if ((["create", "send", "spawn", "interrupt", "stop", "persistent"].includes(request.type)) && source.lifecycle !== "active") throw new Error("This work is no longer active, so it cannot act on other work. Open active work and try again.");
    // A child Work's own Host answers everything it asks; Main hears only from a machine with an older
    // Alu Dock, whose child Works are all helpers.
    assertChildMayRequest(source, request, false);
    this.ensureSource(sourceMainId, sourceMachineId);
    const execute = () => this.perform(source, snapshots, sourceMachineId, request);
    if (request.type === "create" || request.type === "spawn" || request.type === "send") {
      return this.toolOperations.run(request.operationId, `dock.${request.type}`, { sourceMainId, request }, execute);
    }
    return execute();
  }

  private async perform(source: InstanceSnapshot, snapshots: InstanceSnapshot[], sourceMachineId: string, request: DockToolsRequest): Promise<DockToolsResult> {
    const sourceMainId = source.id;
    if (request.type === "list" || request.type === "inspect" || request.type === "watch" || request.type === "cancel") {
      const result = await this.observation.observe(sourceMainId, request);
      if (result.type !== "watch" || result.status !== "completed" || !await this.onSubHost(sourceMachineId)) return result;
      return { ...result, completion: withReplyShortened(result.completion, SUBHOST_REPLY_CHARS) };
    }
    const send: DockToolsMutationPort["send"] = (input) => this.options.instances().deliverWork(input);
    if (request.type === "spawn") {
      const resident = this.options.isResidentAssistant?.(sourceMainId) === true;
      const hostId = request.machine === undefined ? sourceMachineId : await this.spawnMachine(request, sourceMachineId, resident);
      this.options.controller().requireWorkMessages(hostId);
      const elsewhere = hostId === sourceMachineId ? undefined : this.options.childrenElsewhere;
      if (hostId !== sourceMachineId && !elsewhere) throw new Error("This Main cannot start child Works on other Machines. No Work was created.");
      return spawnDockWorker(source, request, {
        create: async (input) => {
          elsewhere?.starting(hostId, input.operationId, source);
          try { return await createDockSystem(this.options.localClient, input, hostId); }
          finally { elsewhere?.started(input.operationId); }
        },
        send,
      }, resident);
    }
    // The resident assistant reaches her own child Work on another Machine through that Machine (card #676).
    const controller = this.options.controller();
    if ((request.type === "send" || request.type === "interrupt" || request.type === "stop") && request.target !== undefined
      && source.parentId === undefined && controller.currentSnapshot(source.id) === undefined) {
      const target = controlTarget(source, snapshots, request.target);
      if (target.parentId === source.id && controller.currentSnapshot(target.id) !== undefined) {
        return controller.actOnRemoteChild({ id: source.id, name: source.displayName }, target.id, request);
      }
    }
    if (request.type === "persistent") {
      // Local actions stay at their source. Only the resident can have a child on another machine.
      if (!this.options.isResidentAssistant?.(sourceMainId) || request.target === undefined) {
        throw new Error("Use persistent mode on your own Work or one of your own child Works.");
      }
      const target = requireToolTarget(snapshots.filter(item => item.parentId === source.id), request.target);
      controller.requireAssistantChild(target.id, source.id);
      const current = request.enabled === undefined
        ? await this.options.localClient.status(target.id)
        : (await this.options.localClient.setPersistent(target.id, request.enabled, request.operationId)).instance;
      return { type: "persistent", instance: observationStatus(current) };
    }
    if (request.type === "speed") {
      const target = request.target === undefined ? source : controlTarget(source, snapshots, request.target);
      const setting = request.selection === undefined
        ? (await this.options.localClient.settings(target.id)).settings.find(item => item.key === "modelSpeed")
        : (await this.options.localClient.updateSetting(target.id, { key: "modelSpeed", value: request.selection }, request.operationId)).setting;
      if (!setting) throw new Error("这个 Work 尚不支持模型速度设置，请更新后重新打开。");
      return { type: "speed", setting };
    }
    if (request.type === "interrupt" || request.type === "stop") {
      const target = controlTarget(source, snapshots, request.target);
      const result = request.type === "interrupt" ? await this.options.localClient.abort(target.id, request.operationId) : await this.options.localClient.stop(target.id, request.operationId);
      return { type: request.type, instance: observationStatus(result.instance) };
    }
    if (request.type === "machines") return { type: "machines", machines: await this.options.controller().machines() };
    if (request.type === "create" || request.type === "system") {
      const targetMachine = resolveCreateMachine(await controller.machines(), sourceMachineId, request.machine);
      if (!targetMachine.available) throw new Error(`Machine ${JSON.stringify(targetMachine.name)} is offline. Reconnect it and try again.`);
      if (request.type === "system") return readDockSystem(this.options.localClient, request, targetMachine.hostId);
      if (request.task !== undefined) controller.requireWorkMessages(targetMachine.hostId);
      return createDockWork(source, request, {
        create: (input) => createDockSystem(this.options.localClient, input, targetMachine.hostId), send,
      });
    }
    if (request.type === "send") return sendDockMessage(source, request, {
      send,
      resolveTarget: (target) => controlTarget(source, snapshots, target),
    });
    throw new Error("File delivery, the model list for child Works and messages between a Work and its child Works are answered by the source Host");
  }

  /** The Machine a child Work starts on: the source's own, or for the resident assistant one she names (card #676). */
  private async spawnMachine(request: Extract<DockToolsRequest, { type: "spawn" }>, sourceMachineId: string, resident: boolean): Promise<string> {
    const target = resolveCreateMachine(await this.options.controller().machines(), sourceMachineId, request.machine);
    if (target.hostId === sourceMachineId) return sourceMachineId;
    if (!resident) throw new Error("A child Work runs on the Machine of the Work that starts it. Leave machine out, or use dock_create for a Work of its own on another Machine.");
    if (!target.available) throw new Error(`Machine ${JSON.stringify(target.name)} is offline. Reconnect it and try again.`);
    if (request.cwd === undefined) throw new Error(`Give cwd: the directory on ${JSON.stringify(target.name)} to work in. Your own directory is on another Machine.`);
    return target.hostId;
  }

  async cancelSource(sourceMainId: string): Promise<void> {
    this.cleanSourceMaps(sourceMainId);
    await this.observation.cancelSource(sourceMainId);
  }

  private async forgetInstances(instanceIds: readonly string[]): Promise<void> {
    for (const instanceId of instanceIds) this.cleanSourceMaps(instanceId);
    await this.observation.forgetInstances(instanceIds);
  }

  private cleanSourceMaps(sourceMainId: string): void {
    this.authorizedSources.delete(sourceMainId);
    this.sourceMachines.delete(sourceMainId);
    this.sourceCleanup.get(sourceMainId)?.();
    this.sourceCleanup.delete(sourceMainId);
  }

  private ensureSource(sourceMainId: string, sourceMachineId: string): void {
    this.authorizedSources.add(sourceMainId);
    this.sourceMachines.set(sourceMainId, sourceMachineId);
    if (this.sourceCleanup.has(sourceMainId)) return;
    const mainIdPromise = this.options.controller().machines().then((machines) => machines.find((machine) => machine.kind === "main")?.hostId);
    const detachSink = this.observation.attachSink(sourceMainId, async (notification) => {
      const mainId = await mainIdPromise;
      if (this.sourceMachines.get(sourceMainId) === mainId) await this.options.deliverLocalNotification(sourceMainId, notification);
      else await this.options.controller().deliverDockToolNotification(sourceMachineId, sourceMainId, withReplyShortened(notification, SUBHOST_REPLY_CHARS));
    });
    const detachSource = this.options.instances().subscribeSnapshot(sourceMainId, (snapshot) => {
      if (snapshot.lifecycle !== "active") void this.cancelSource(sourceMainId);
    });
    this.sourceCleanup.set(sourceMainId, () => { detachSink(); detachSource?.(); });
  }

  private async onSubHost(machineId: string): Promise<boolean> {
    return (await this.options.controller().machines()).find((machine) => machine.kind === "main")?.hostId !== machineId;
  }

  private read(instanceId: string, replay: "event_log" | "conversation_bootstrap"): Promise<InstanceReadResult> {
    return this.options.localClient.read(instanceId, undefined, replay);
  }
}

export class MainMachineDockToolsPort implements DockToolsHostPort {
  constructor(private readonly options: { local: () => LocalDockToolsHostPort; authority: () => MainMachineDockToolsAuthority }) {}
  dockToolsEnabled(sourceInstanceId: string): boolean { return this.options.local().dockToolsEnabled(sourceInstanceId); }
  async configureDockTools(sourceInstanceId: string, enabled: boolean, operationId: string): Promise<{ enabled: boolean }> {
    const result = await this.options.local().configureDockTools(sourceInstanceId, enabled, operationId);
    if (!result.enabled) await this.options.authority().cancelSource(sourceInstanceId);
    return result;
  }
  async invokeDockTool(sourceInstanceId: string, request: DockToolsRequest): Promise<DockToolsResult> {
    const local = this.options.local();
    if (request.type === "deliver" || request.type === "models") return local.invokeDockTool(sourceInstanceId, request);
    if (!this.dockToolsEnabled(sourceInstanceId)) throw new Error("Dock tools are off for this instance. Use /dock-tools on first.");
    return this.options.authority().invokeFromMain(local, sourceInstanceId, request);
  }
  attachObservationSink(sourceInstanceId: string, sink: ObservationDeliverySink): () => void { return this.options.local().attachObservationSink(sourceInstanceId, sink); }
}

function resolveCreateMachine(machines: readonly MachineDto[], sourceMachineId: string, requestedName: string | undefined): MachineDto {
  if (requestedName === undefined) {
    const source = machines.find((machine) => machine.hostId === sourceMachineId);
    if (!source) throw new Error("This work's Machine is no longer available. Reconnect it and try again.");
    return source;
  }
  const matches = machines.filter((machine) => machine.name === requestedName);
  if (matches.length === 0) {
    const names = machines.slice(0, 20).map((machine) => JSON.stringify(machine.name)).join(", ");
    throw new Error(`No Machine named ${JSON.stringify(requestedName)} was found. Machines: ${names}. Omit machine to use this Work's Machine.`);
  }
  if (matches.length > 1) throw new Error(`Several Machines are named ${JSON.stringify(requestedName)}. Use a unique Machine name and try again.`);
  return matches[0] as MachineDto;
}

/** A Work the source may control, by name or ID; one under its own child Work is that child Work's (card #674). */
function controlTarget(source: InstanceSnapshot, snapshots: readonly InstanceSnapshot[], target: string): InstanceSnapshot {
  const owned = controlledByOwnChild(source, snapshots, target);
  if (owned !== undefined) throw new Error(owned);
  return requireToolTarget(snapshots.filter((item) => dockTargetVisible(source, item)), target);
}

function requireToolTarget(candidates: readonly InstanceSnapshot[], target: string): InstanceSnapshot {
  const result = resolveHumanTarget(candidates, target);
  if (result.kind === "resolved") return result.instance;
  const reason = result.kind === "ambiguous" ? "Several Works match" : "No available Work matches";
  throw new Error(`${reason} ${JSON.stringify(target)}. Use the full Work ID from dock_list.`);
}

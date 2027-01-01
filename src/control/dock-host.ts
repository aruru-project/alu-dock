import { observationStatus } from "./instance-observation-service.js";
import { InstanceRecordChannel, recordEvent } from "./instance-record-delivery.js";
import { usesInstanceRecords, INSTANCE_RECORDS_CAPABILITY } from "./protocol.js";
import { writeTransferBytes } from "./file-channel.js";
import { sendConversationContent } from "./host-conversation-stream.js";
import { ByteTransitRelay, fileChunkHeader, encodeRoutedRecord } from "./file-framing.js";
import { FileChannel, FileRelayActivity } from "./file-channel.js";
import { FileReceiver } from "./file-transfer.js";
import { sendHostFile } from "./host-file-transfer.js";
import { FILE_TRANSFER_CAPABILITY, MULTIPLEX_CAPABILITY, isByteStreamRequest } from "./protocol.js";
import { ClientLink, MAX_LINK_LINE_BYTES, VirtualProtocolSocket } from "./stream-link.js";
import { readNamedServices, relayNamedService } from "./named-services.js";
import { createDockSystem, readDockSystem, systemToolOperation } from "./system-tools.js";
import { SystemService } from "./system-service.js";
import { HOST_SYSTEM_DEFAULT_CAPABILITY, SYSTEM_SET_CAPABILITY, SYSTEM_TEMPLATES_CAPABILITY } from "./protocol.js";
import type { ModelCapabilitiesEditor } from "../model-service/capabilities.js";
import { CHILD_MODELS_CAPABILITY, MODEL_CAPABILITIES_CAPABILITY, MODEL_VISIBILITY_CAPABILITY } from "./protocol.js";
import { ModelVisibilityError, type ModelVisibilityPort } from "./model-visibility.js";
import type { ChildModelsEditor, ChildModelsSource } from "./child-models.js";
import { AssistantError, DEFAULT_ASSISTANT_KEY, type AssistantHostPort, type AssistantRequest } from "../core/assistant.js";
import { ASSISTANT_CAPABILITY, ASSISTANT_WORKSPACES_CAPABILITY, INSTANCE_ASSISTANT_CAPABILITY } from "./protocol.js";
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import {
  createConnection,
  createServer,
  type Server,
  Socket,
} from "node:net";
import { dirname } from "node:path";

import {
  CatalogCorruptError,
  CatalogEffectUnknownError,
  CatalogWriteError,
  MutationFaultedError,
} from "../core/catalog.js";
import {
  InteractionExpiredError,
  InteractionInvalidResponseError,
  InteractionNotFoundError,
  InteractionWrongLeaseError,
  type ControllerClaim,
} from "../core/extension-ui-broker.js";
import {
  InstanceAdmissionPendingError,
  InstanceBusyError,
  InstanceNotActiveError,
  InvalidDeliveryModeError,
  QueueCapacityError,
  RuntimeEffectUnknownError,
  StaleRuntimeGenerationError,
  MAX_CONVERSATION_IMAGE_CHUNK_BYTES,
  MAX_IMAGE_BYTES,
  type AttachProjection,
  type DockEvent,
} from "../core/managed-instance.js";
import { InvalidHistoryCursorError } from "../core/instance-event-journal.js";
import type { JsonObject } from "../core/json-value.js";
import { AgentCompactionKnownFailureError, AgentConversationCursorError, AgentInvalidSettingValueError, AgentInvalidTreeTargetError, AgentModelNotFoundError, AgentPersistentUnsupportedError, AgentQueryTimeoutError, AgentSettingsWriteError, AgentUnavailableBeforeEffectError, AgentUnknownToolError } from "../core/agent-worker.js";
import { PublishedFileUnavailableError } from "../core/published-file.js";
import { ResourceContentError } from "../core/resource-content.js";
import { DeliverableUnavailableError } from "../core/instance-deliverables.js";
import { MAX_ATTACHMENT_CHUNK_BYTES, type AttachmentUploadResult } from "../core/instance-attachments.js";
import { MAX_DOCK_TRANSFER_BYTES, MAX_RESPONSE_TRANSFER_CHUNK_BYTES } from "../core/transport-bounds.js";
import { dropOldestSemanticHistoryRange, slimSemanticHistoryEntry } from "../core/history-pagination.js";
import type { SessionInventory } from "../core/session-inventory.js";
import {
  CatalogListCursorStaleError,
  CatalogOperationRecordedError,
  DockRegistry,
  InstanceForgetRejectedError,
  InstanceNotFoundError,
  InstanceNotReopenableError,
  InstanceUnavailableError,
} from "./dock-registry.js";
import { OperationConflictError, OperationLedger, OperationReceiptExpiredError, type DeferredOperation } from "./operation-ledger.js";
import { ProjectTrustChallengeError, ProjectTrustRequiredError } from "./project-trust.js";
import { RemoteAccessServer } from "./remote-access-server.js";
import type { RemoteAccessState } from "./remote-access-state.js";
import { encodeJsonLine, JsonLineDecoder, JsonLineError } from "./json-lines.js";
import {
  FileSystemWorkspaceBrowser,
  WorkspaceBrowseError,
  type WorkspaceBrowser,
} from "./workspace-browser.js";
import { executeSessionCommand, isSessionCommandRequest } from "./session-command-service.js";
import { InstanceWorkspace, InstanceWorkspaceError } from "./instance-workspace.js";
import { SourceFileTransferError, transferSourceFile } from "./source-file-transfer.js";
import { InstanceManager, type RemoteInstanceDirectory, type RoutedProtocolProxy } from "./instance-manager.js";
import {
  AttachmentIntegrityError,
  AttachmentNotFoundError,
  AttachmentUnavailableError,
  type AttachmentService,
  type AttachmentUploadSink,
} from "./attachment-service.js";
import {
  ATTACHMENTS_CAPABILITY,
  MACHINES_CAPABILITY,
  SERVICES_CAPABILITY,
  WORKER_CONFIG_CAPABILITY,
  capabilityForRequest,
  requestOptionCapabilities,
  controlRequestDescriptor,
  CONTROL_PROTOCOL_VERSION,
  createHelloAck,
  defaultHostIdentity,
  implementedCapabilities,
  MAX_CATALOG_PRUNE_ITEMS,
  MAX_CONTROL_LINE_BYTES,
  MAX_HISTORY_ITEMS,
  MAX_REPLAY_EVENTS,
  type ControlEventEnvelope,
  type ControlRequest,
  type ControlResponse,
  type ReopenResult,
  type FollowResult,
  type InstanceReadResult,
  type HelloError,
  type HistoryResult,
  parseAttachmentUploadFrame,
  parseClientHello,
  parseControlRequest,
  ProtocolValidationError,
} from "./protocol.js";
import { resultWithDefaultHostId } from "./machine-route-identity.js";
import { sessionInventoryPage } from "./session-inventory-page.js";
import { MachineMutationEffectUnknownError, RoutedControlError } from "./machine-transport.js";
import { isWindowsNamedPipeEndpoint, normalizeLocalEndpoint } from "./local-endpoint.js";

const MAX_SOCKET_WRITE_BUFFER = MAX_CONTROL_LINE_BYTES;
const MAX_ATTACH_EVENT_QUEUE = 1_000;
const MAX_ATTACH_EVENT_QUEUE_BYTES = 4 * MAX_CONTROL_LINE_BYTES;
const SOCKET_DRAIN_TIMEOUT_MS = 5_000;
const ATTACHMENT_UPLOAD_IDLE_TIMEOUT_MS = 60_000;
const ATTACH_INITIAL_OVERFLOW_MESSAGE = "Too many updates arrived while opening this work; open it again to refresh the view";

type HostState = "new" | "starting" | "running" | "mutation_faulted" | "draining" | "stopping" | "stopped";
type WriteOutcome = "written" | "backpressured" | "failed" | "too_large";
type SocketProbe = "active" | "stale" | "indeterminate";

interface SocketIdentity {
  dev: number;
  ino: number;
}

export interface HostFatalCompletion {
  exitCode: 1;
  code: "mutation_faulted";
  message: string;
  drainTimedOut: boolean;
}

export interface DockHostOptions {
  socketPath: string;
  registry: DockRegistry;
  statePath?: string;
  faultDrainTimeoutMs?: number;
  operationReceiptCapacity?: number;
  initialize?: () => Promise<void>;
  sessionInventory?: SessionInventory;
  workspaceBrowser?: WorkspaceBrowser;
  remoteAccessState?: RemoteAccessState;
  servicesFile?: string;
  attachmentService?: AttachmentService;
  remoteInstances?: RemoteInstanceDirectory;
  /** This machine's hidden-model list; without it model lists are returned unchanged. */
  modelVisibility?: ModelVisibilityPort;
  /** The models the user shows Agents for child Works; without it the list is empty. */
  childModels?: ChildModelsSource;
  /** Main edits that list for every machine; a SubHost leaves it out. */
  childModelsEditor?: ChildModelsEditor;
  modelCapabilities?: ModelCapabilitiesEditor;
  /** Main's assistant service, for clients to read and edit her persona and notes and search her conversations (card #295). */
  assistant?: AssistantHostPort & { onReady?(listener: () => void): () => void };
  listen?: boolean;
}

export class DockHost {
  readonly socketPath: string;
  readonly statePath: string;
  readonly registry: DockRegistry;
  readonly hostEpoch: string;
  readonly startedAt: string;

  private readonly systemService?: SystemService;
  private state: HostState = "new";
  private server: Server | undefined;
  private socketIdentity: SocketIdentity | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private readonly connections = new Set<Socket>();
  private readonly attachConnections = new Map<string, Map<Socket, () => void>>();
  private readonly interactionConnections = new Map<string, Socket>();
  private readonly attachBackpressureStats = { blocked: 0, drained: 0, overflow: 0, timeout: 0 };
  private readonly inFlightDispatches = new Set<Promise<void>>();
  private startupRecovery: Promise<void> | undefined;
  private readonly operationLedger: OperationLedger;
  private readonly instanceManager: InstanceManager;
  private readonly faultDrainTimeoutMs: number;
  private readonly initialize: (() => Promise<void>) | undefined;
  private readonly sessionInventory: SessionInventory;
  private readonly workspaceBrowser: WorkspaceBrowser;
  private readonly remoteAccess: RemoteAccessServer | undefined;
  private readonly servicesFile?: string;
  private services: ReadonlyMap<string, number> = new Map();
  private readonly attachmentService: AttachmentService | undefined;
  private readonly modelVisibility: ModelVisibilityPort | undefined;
  private readonly childModels: ChildModelsSource | undefined;
  private readonly childModelsEditor: ChildModelsEditor | undefined;
  private readonly modelCapabilities: ModelCapabilitiesEditor | undefined;
  private readonly assistant: DockHostOptions["assistant"];
  private unsubscribeAssistantReady: (() => void) | undefined;
  private assistantSync: AbortController | undefined;
  private readonly listenOnLocalEndpoint: boolean;
  private readonly capabilities: ReadonlySet<string>;
  private faultDrainPromise: Promise<void> | undefined;
  private unsubscribeMutationFault: (() => void) | undefined;
  private unsubscribeRuntimeReopened: (() => void) | undefined;
  private unsubscribeCatalogRemoval: (() => void) | undefined;
  private readonly faultStartedPromise: Promise<void>;
  private resolveFaultStarted!: () => void;
  private readonly fatalPromise: Promise<HostFatalCompletion>;
  private fatalCompletionValue: HostFatalCompletion | undefined;
  private resolveFatal!: (completion: HostFatalCompletion) => void;

  constructor(options: DockHostOptions) {
    this.systemService = options.registry.systemService;
    this.listenOnLocalEndpoint = options.listen !== false;
    this.servicesFile = options.servicesFile;
    this.socketPath = this.listenOnLocalEndpoint ? normalizeLocalEndpoint(options.socketPath) : options.socketPath;
    this.statePath = options.statePath ?? `memory:${this.socketPath}`;
    this.registry = options.registry;
    this.hostEpoch = options.registry.hostEpoch;
    this.startedAt = options.registry.startedAt;
    this.operationLedger = new OperationLedger(options.operationReceiptCapacity);
    this.instanceManager = new InstanceManager(this.registry, this.operationLedger, options.attachmentService, options.remoteInstances);
    const systemPort = {
      systemCatalog: (cwd: string, _hostId?: string, cursor?: import("./protocol.js").SystemCatalogCursor, limit?: number) => requireSystems().catalog(cwd, cursor, limit),
      systemContent: (cwd: string, id: string, _hostId?: string, offset?: number, revision?: string) => requireSystems().content(cwd, id, offset, revision),
      setSystemDefault: (cwd: string, id: string, _hostId?: string, operationId = randomUUID()) => this.operationLedger.run(operationId, "system.default.set", { cwd, id, operationId }, () => requireSystems().setDefault(cwd, id)),
      create: async (cwd: string, name?: string, operationId = randomUUID(), _trust?: unknown, _hostId?: string, workerConfig?: import("../core/json-value.js").JsonObject, child?: import("../core/dock-tools.js").DockChildSelection, assistant?: boolean, createDirectory?: boolean) => (await this.instanceManager.create({ cwd, name, operationId, workerConfig, ...(createDirectory ? { createDirectory } : {}), ...(child === undefined ? {} : { child }), ...(assistant === undefined ? {} : { assistant }) })).instance,
    };
    const requireSystems = () => {
      if (!this.systemService) throw new ProtocolValidationError("capability_missing", "This Host does not provide system selection. Update the Host and retry.");
      return this.systemService;
    };
    this.registry.bindDockToolsMutationPort({
      childModels: async () => this.childModels ? await this.childModels.read() : { models: [] },
      setPersistent: async (instanceId, enabled, operationId, expectedRuntimeGeneration) =>
        observationStatus((await this.setPersistent({ instanceId, enabled, operationId, expectedRuntimeGeneration })).instance),
      speed: async (instanceId, operationId, selection) => {
        if (selection !== undefined) return this.operationLedger.run(operationId, "settings.update", { instanceId, update: { key: "modelSpeed", value: selection } }, () => this.registry.updateSetting(instanceId, { key: "modelSpeed", value: selection }, operationId));
        const setting = (await this.registry.get(instanceId).getSettings()).find(item => item.key === "modelSpeed");
        if (!setting) throw new Error("这个 Work 尚不支持模型速度设置，请更新后重新打开。");
        return setting;
      },
      interrupt: async (instanceId, operationId) => { await this.registry.get(instanceId).abort(operationId); return this.registry.observationStatus(instanceId); },
      stop: async (instanceId, operationId) => { const result = await this.registry.stop(instanceId, operationId); return observationStatus(result.instance); },
      create: (input) => this.operationLedger.run(systemToolOperation(input.operationId, "intent"), "dock.create", input, () => createDockSystem(systemPort, input)),
      system: (input) => readDockSystem(systemPort, input),
      send: (input) => this.instanceManager.deliverWork(input),
    });
    this.faultDrainTimeoutMs = Math.max(1, options.faultDrainTimeoutMs ?? 5_000);
    this.initialize = options.initialize;
    this.sessionInventory = options.sessionInventory ?? { list: async () => ({ sessions: [], incomplete: false, diagnostics: [] }) };
    this.workspaceBrowser = options.workspaceBrowser ?? new FileSystemWorkspaceBrowser();
    this.attachmentService = options.attachmentService;
    this.modelVisibility = options.modelVisibility;
    this.childModels = options.childModels;
    this.childModelsEditor = options.childModelsEditor;
    this.modelCapabilities = options.modelCapabilities;
    this.assistant = options.assistant;
    if (!this.listenOnLocalEndpoint && options.remoteAccessState) throw new Error("A SubHost cannot enable client Remote Access");
    const capabilities = new Set(implementedCapabilities());
    if (!this.listenOnLocalEndpoint) capabilities.delete(SERVICES_CAPABILITY);
    if (!this.systemService && !this.instanceManager.hasRemoteDirectory()) {
      capabilities.delete(SYSTEM_TEMPLATES_CAPABILITY); capabilities.delete(HOST_SYSTEM_DEFAULT_CAPABILITY); capabilities.delete(SYSTEM_SET_CAPABILITY);
    }
    if (this.attachmentService === undefined) capabilities.delete(ATTACHMENTS_CAPABILITY);
    // A Main that routes to SubHosts keeps its own list too (the CLI always gives it a state directory).
    if (!this.modelVisibility) capabilities.delete(MODEL_VISIBILITY_CAPABILITY);
    if (!this.childModelsEditor) capabilities.delete(CHILD_MODELS_CAPABILITY);
    if (!this.modelCapabilities) capabilities.delete(MODEL_CAPABILITIES_CAPABILITY);
    if (!this.assistant) capabilities.delete(ASSISTANT_CAPABILITY);
    if (!this.assistant || !this.registry.supportsAssistantWorkspaces) capabilities.delete(ASSISTANT_WORKSPACES_CAPABILITY);
    // An ordinary Work's creation flags and directory defaults never grant the assistant role.
    capabilities.delete(INSTANCE_ASSISTANT_CAPABILITY);
    if (!this.instanceManager.hasRemoteDirectory()) capabilities.delete(MACHINES_CAPABILITY);
    this.capabilities = capabilities;
    this.remoteAccess = options.remoteAccessState
      ? new RemoteAccessServer({
        state: options.remoteAccessState,
        acceptProtocolSocket: (socket) => this.handleConnection(socket),
      })
      : undefined;
    this.faultStartedPromise = new Promise((resolveFaultStarted) => { this.resolveFaultStarted = resolveFaultStarted; });
    this.fatalPromise = new Promise((resolveFatal) => { this.resolveFatal = resolveFatal; });
  }

  waitForFatalCompletion(): Promise<HostFatalCompletion> { return this.fatalPromise; }
  fatalCompletion(): HostFatalCompletion | undefined { return this.fatalCompletionValue; }
  instanceDirectory(): InstanceManager { return this.instanceManager; }
  /** Private composition seam used only by the encrypted SubHost multiplexer. */
  acceptProtocolSocket(socket: Socket): void { this.handleConnection(socket); }

  start(): Promise<void> {
    if (this.state === "running") return Promise.resolve();
    if (this.state === "starting") return this.startPromise as Promise<void>;
    if (this.state === "mutation_faulted" || this.state === "draining" || this.state === "stopping" || this.state === "stopped") {
      return Promise.reject(new Error(`Cannot start a host that is ${this.state}`));
    }

    this.state = "starting";
    this.startPromise = this.performStart();
    return this.startPromise;
  }

  stop(): Promise<void> {
    if (this.state === "stopped") return Promise.resolve();
    if (this.state === "stopping") return this.stopPromise as Promise<void>;

    this.state = "stopping";
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  /** The startup equivalent of clicking reopen once for each local unavailable Work. */
  recoverInstancesOnce(): Promise<void> {
    if (this.startupRecovery) return this.startupRecovery;
    if (this.state !== "running") return Promise.resolve();
    // An interrupted child keeps its place, but consumes no resources until its parent needs it.
    const candidates = this.registry.list().filter((instance) => instance.parentId === undefined && instance.reopenable && instance.assistantKey !== DEFAULT_ASSISTANT_KEY);
    this.startupRecovery = Promise.all(candidates.map((instance) => {
      let task!: Promise<void>;
      task = this.reopenInstance({ instanceId: instance.id, operationId: randomUUID() })
        .then(() => {}, (error: unknown) => {
          process.stderr.write(`Alu Dock: 无法恢复 ${instance.displayName}，请手动处理：${error instanceof Error ? error.message : String(error)}\n`);
        })
        .finally(() => this.inFlightDispatches.delete(task));
      // Same ownership as admitted client requests: shutdown waits before disposing Workers.
      this.inFlightDispatches.add(task);
      return task;
    })).then(() => {});
    return this.startupRecovery;
  }

  private setPersistent(params: Extract<ControlRequest, { type: "persistent.set" }>["params"]) {
    return this.operationLedger.run(params.operationId, "persistent.set", params, async () => {
      const instance = this.registry.get(params.instanceId);
      await instance.setPersistent(params.enabled, params.operationId, params.expectedRuntimeGeneration);
      return { instance: instance.snapshot() };
    });
  }

  private async reopenInstance(params: Extract<ControlRequest, { type: "instance.reopen" }>["params"]): Promise<ReopenResult> {
    return this.operationLedger.run(params.operationId, "instance.reopen", params, async () => {
      const reopened = await this.registry.reopen(params);
      return { operationId: params.operationId, previousLifecycle: reopened.previousLifecycle, instance: reopened.instance.snapshot() };
    });
  }

  private async performStart(): Promise<void> {
    let server: Server | undefined;
    let boundIdentity: SocketIdentity | undefined;
    try {
      if (this.listenOnLocalEndpoint) {
        if (this.servicesFile) this.services = await readNamedServices(this.servicesFile);
        const namedPipe = isWindowsNamedPipeEndpoint(this.socketPath);
        if (!namedPipe) {
          await ensurePrivateSocketDirectory(this.socketPath);
          await prepareSocketPath(this.socketPath);
        }
        if (this.state !== "starting") throw new Error("Host start was cancelled by shutdown");

        server = createServer(
          { allowHalfOpen: false, highWaterMark: MAX_SOCKET_WRITE_BUFFER },
          (socket) => this.handleConnection(socket),
        );
        this.server = server;
        await listen(server, this.socketPath);
        if (!namedPipe) {
          boundIdentity = await readSocketIdentity(this.socketPath);
          this.socketIdentity = boundIdentity;
          await chmod(this.socketPath, 0o600);
          await assertPrivateSocket(this.socketPath, boundIdentity);
        }
      }
      await this.initialize?.();
      if (this.state !== "starting") throw new Error("Host start was cancelled by shutdown");
      await this.remoteAccess?.start();
      await this.instanceManager.start();
      if (this.state !== "starting") throw new Error("Host start was cancelled by shutdown");

      this.unsubscribeMutationFault = this.registry.onMutationFault((fault) => this.enterMutationFault(fault.error));
      this.unsubscribeRuntimeReopened = this.registry.onRuntimeReopened((instanceId) => this.closeStaleAttachStreams(instanceId));
      this.unsubscribeCatalogRemoval = this.registry.onCatalogRecordsRemoved((instanceIds, assistantRemoved) => {
        for (const instanceId of instanceIds) this.closeStaleAttachStreams(instanceId, true);
        if (assistantRemoved) this.syncAssistant();
      });
      this.state = "running";
      this.registry.startAssistant();
      if (this.assistant?.onReady) this.unsubscribeAssistantReady = this.assistant.onReady(() => this.syncAssistant());
      else this.syncAssistant();
    } catch (error) {
      await this.instanceManager.stop().catch(() => {});
      await this.remoteAccess?.stop().catch(() => {});
      const closePromise = server ? closeServer(server) : Promise.resolve();
      for (const socket of this.connections) socket.destroy();
      this.connections.clear();
      await closePromise;
      if (boundIdentity) await removeSocketIfOwned(this.socketPath, boundIdentity);
      if (this.server === server) this.server = undefined;
      if (this.socketIdentity === boundIdentity) this.socketIdentity = undefined;
      this.unsubscribeMutationFault?.();
      this.unsubscribeMutationFault = undefined;
      this.unsubscribeRuntimeReopened?.();
      this.unsubscribeRuntimeReopened = undefined;
      this.unsubscribeCatalogRemoval?.();
      this.unsubscribeCatalogRemoval = undefined;
      this.stopAssistantSync();
      if (this.state === "starting") this.state = "new";
      this.startPromise = undefined;
      throw error;
    }
  }

  /** Give the service the current sources before it reads conversations. Neither
   * this initial exchange nor a retirement holds up chat or Work shutdown. */
  private syncAssistant(): void {
    const assistant = this.assistant;
    if (!assistant || this.state !== "running") return;
    this.assistantSync?.abort();
    const controller = this.assistantSync = new AbortController();
    void this.registry.refreshAssistantDisplayName(async () => {
      const settings = await assistant.request({ op: "sync_sources", ids: this.registry.assistantInputs() }, { owner: true }, controller.signal);
      return this.state === "running" && !controller.signal.aborted ? settings.displayName : undefined;
    }).catch(() => { /* The service's next ready notification repeats the exchange. */ });
  }

  private stopAssistantSync(): void {
    this.unsubscribeAssistantReady?.();
    this.unsubscribeAssistantReady = undefined;
    this.assistantSync?.abort();
    this.assistantSync = undefined;
  }

  private async performStop(): Promise<void> {
    try {
      if (this.startPromise) await this.startPromise.catch(() => {});
      this.stopAssistantSync();
      await this.registry.stopAssistantRecovery();

      const server = this.server;
      this.server = undefined;
      const closePromise = server ? closeServer(server) : Promise.resolve();
      await this.remoteAccess?.stop();
      await this.instanceManager.stop();
      await this.registry.cancelInteractionsForHostDrain();
      for (const socket of this.connections) socket.destroy();
      this.connections.clear();
      await closePromise;

      // A client disconnect does not cancel admitted work. Shutdown waits for
      // it, then performs non-catalog runtime disposal without inventing an
      // explicit instance.stop transaction.
      if (this.inFlightDispatches.size > 0 && !this.faultDrainPromise) {
        await Promise.race([
          Promise.allSettled([...this.inFlightDispatches]).then(() => {}),
          this.faultStartedPromise,
        ]);
      }
      if (this.faultDrainPromise) await this.faultDrainPromise;
      else {
        const disposal = this.registry.isDurable()
          ? this.registry.shutdownAllForHostDrain()
          : this.registry.disposeAllForHostDrain();
        await Promise.race([disposal, this.faultStartedPromise]);
        if (this.faultDrainPromise) await this.faultDrainPromise;
        else await disposal;
      }
    } finally {
      if (this.socketIdentity) await removeSocketIfOwned(this.socketPath, this.socketIdentity).catch(() => {});
      this.unsubscribeMutationFault?.();
      this.unsubscribeMutationFault = undefined;
      this.unsubscribeRuntimeReopened?.();
      this.unsubscribeRuntimeReopened = undefined;
      this.unsubscribeCatalogRemoval?.();
      this.unsubscribeCatalogRemoval = undefined;
      this.attachConnections.clear();
      this.interactionConnections.clear();
      this.socketIdentity = undefined;
      this.state = "stopped";
    }
  }

  private enterMutationFault(error: CatalogEffectUnknownError): void {
    if ((this.state !== "running" && this.state !== "mutation_faulted" && this.state !== "stopping") || this.faultDrainPromise) return;
    if (this.state === "running") this.state = "mutation_faulted";
    this.registry.beginMutationDrain();
    void this.registry.stopAssistantRecovery();
    void this.registry.cancelInteractionsForHostDrain();
    this.resolveFaultStarted();
    const admitted = [...this.inFlightDispatches];
    this.faultDrainPromise = (async () => {
      let deadlineReached = false;
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolveDeadline) => {
        timer = setTimeout(() => { deadlineReached = true; resolveDeadline(); }, this.faultDrainTimeoutMs);
      });
      const waitWithinDeadline = async (work: Promise<unknown>): Promise<boolean> => {
        let completed = false;
        await Promise.race([
          work.then(() => { completed = true; }, () => { completed = true; }),
          deadline,
        ]);
        return completed;
      };

      const admittedSettled = await waitWithinDeadline(Promise.allSettled(admitted));
      let cleanupSettled = false;
      if (admittedSettled) cleanupSettled = await waitWithinDeadline(this.registry.disposeAllForHostDrain());
      else void this.registry.disposeAllForHostDrain();
      const drainTimedOut = deadlineReached || !admittedSettled || !cleanupSettled;
      if (timer) clearTimeout(timer);
      if (this.state === "mutation_faulted") this.state = "draining";
      const completion: HostFatalCompletion = {
        exitCode: 1,
        code: "mutation_faulted",
        message: error.message,
        drainTimedOut,
      };
      this.fatalCompletionValue = completion;
      this.resolveFatal(completion);
    })();
    void this.faultDrainPromise.catch(() => {});
  }

  private handleConnection(socket: Socket): void {
    this.connections.add(socket);
    const decoder = new JsonLineDecoder();
    let helloSeen = false;
    let servicesNegotiated = false;
    let fileMode = false;
    let recordsNegotiated = false;
    let routedRecordsStarted = false;
    let recordChannel: InstanceRecordChannel | undefined;
    let fileChannel: FileChannel | undefined;
    let fileRelay: FileRelayActivity | undefined;
    let fileTransit: ByteTransitRelay | undefined;
    let receivedWireBytes = 0;
    let requestSeen = false;
    let attachmentRequest = false;
    let currentRequestId = "unknown";
    let terminal = false;
    let eventUnsubscribe: (() => void) | undefined;
    let upload: {
      request: Extract<ControlRequest, { type: "attachment.upload" }>;
      sink: AttachmentUploadSink;
      operation: Extract<DeferredOperation<AttachmentUploadResult>, { admitted: true }>;
      receiver?: FileReceiver;
    } | undefined;
    let uploadCompleting = false;
    let remoteProxy: RoutedProtocolProxy | undefined;
    let uploadAbortPromise: Promise<void> | undefined;
    let finishUploadTracking: (() => void) | undefined;
    let uploadIdleTimer: NodeJS.Timeout | undefined;
    let link: ClientLink | undefined;
    let processing = Promise.resolve();

    const finishUpload = (): void => {
      if (uploadIdleTimer) clearTimeout(uploadIdleTimer);
      uploadIdleTimer = undefined;
      const finish = finishUploadTracking;
      finishUploadTracking = undefined;
      finish?.();
    };
    const abortUpload = (reason: unknown = new Error("Attachment upload ended before completion")): Promise<void> => {
      if (uploadCompleting) return Promise.resolve();
      if (uploadAbortPromise) return uploadAbortPromise;
      const active = upload;
      upload = undefined;
      uploadAbortPromise = (async () => {
        if (active) {
          await active.sink.abort().catch(() => {});
          active.operation.abandon(reason);
          void active.operation.promise.catch(() => {});
        }
        finishUpload();
      })();
      return uploadAbortPromise;
    };
    const cleanup = (): void => {
      eventUnsubscribe?.();
      eventUnsubscribe = undefined;
      this.connections.delete(socket);
      link?.dispose();
      remoteProxy?.close();
      remoteProxy = undefined;
      fileChannel?.cancel(new Error("File connection closed"));
      recordChannel?.cancel();
      fileRelay?.dispose();
      fileTransit?.close();
      void abortUpload();
    };
    socket.once("close", cleanup);
    socket.once("error", () => {});

    const armUploadIdleTimer = (): void => {
      if (uploadIdleTimer) clearTimeout(uploadIdleTimer);
      uploadIdleTimer = setTimeout(() => { void fail(new ProtocolValidationError("attachment_timeout", "Attachment upload was idle for too long")); }, ATTACHMENT_UPLOAD_IDLE_TIMEOUT_MS);
      uploadIdleTimer.unref();
    };
    const fail = async (error: unknown, requestId = upload?.request.requestId ?? currentRequestId): Promise<void> => {
      if (terminal) return;
      terminal = true;
      if (link) {
        // A malformed link record has no stream to answer on; the link ends and every stream with it.
        link.dispose();
        socket.destroy();
        return;
      }
      await abortUpload(error);
      if (recordChannel?.started || routedRecordsStarted) {
        recordChannel?.cancel(error);
        socket.destroy();
        return;
      }
      const mapped = mapControlError(error);
      const safe: { code: string; message: string; retryable?: boolean; details?: JsonObject } = attachmentRequest && mapped.code === "request_failed"
        ? { code: "attachment_upload_failed", message: "Attachment storage could not complete the upload", retryable: false }
        : mapped;
      if (helloSeen) this.sendErrorAndEnd(socket, safe.code, safe.message, requestId, safe.details, safe.retryable);
      else this.sendHelloError(socket, requestId, "invalid_hello", mapped.message);
    };

    const consumeLine = async (line: string, rest?: Buffer): Promise<void> => {
      if (terminal) return;
      if (line.length === 0) { if (fileChannel) throw new ProtocolValidationError("invalid_request", "Empty file record"); return; }
      let raw: unknown;
      try { raw = JSON.parse(line) as unknown; }
      catch { await fail(new ProtocolValidationError("invalid_envelope", helloSeen ? "Request is not valid JSON" : "Hello is not valid JSON"), helloSeen ? upload?.request.requestId ?? "unknown" : "unknown"); return; }

      if (!helloSeen) {
        let hello;
        try { hello = parseClientHello(raw); }
        catch (error) {
          terminal = true;
          const mapped = mapControlError(error);
          this.sendHelloError(socket, extractRequestId(line), "invalid_hello", mapped.message);
          return;
        }
        helloSeen = true;
        if (this.state !== "running" && this.state !== "mutation_faulted") {
          terminal = true;
          this.sendHelloError(socket, hello.requestId, this.state === "draining" || this.state === "stopping" || this.state === "stopped" ? "host_draining" : "host_starting", "Alu Dock host is not ready");
          return;
        }
        if (!hello.versions.includes(CONTROL_PROTOCOL_VERSION)) {
          terminal = true;
          this.sendHelloError(socket, hello.requestId, "unsupported_protocol", "No supported protocol version overlap", { hostVersions: [2] });
          return;
        }
        const missing = hello.requiredCapabilities.filter((capability) => !this.capabilities.has(capability));
        if (missing.length > 0) {
          terminal = true;
          this.sendHelloError(socket, hello.requestId, "capability_missing", missing.includes(INSTANCE_ASSISTANT_CAPABILITY)
            ? "普通 Work 不能指定为助手。请从工作列表打开助手；新建普通 Work 时请去掉助手选择。"
            : "Required capabilities are unavailable", { missing: [...missing].sort() });
          return;
        }
        if (hello.requiredCapabilities.includes(MULTIPLEX_CAPABILITY) && socket instanceof VirtualProtocolSocket) {
          // A stream is already on a link; a link inside it would multiply the per-link stream bound.
          terminal = true;
          this.sendHelloError(socket, hello.requestId, "invalid_hello", "A link cannot be opened on a stream");
          return;
        }
        servicesNegotiated = hello.requiredCapabilities.includes(SERVICES_CAPABILITY);
        fileMode = hello.requiredCapabilities.includes(FILE_TRANSFER_CAPABILITY);
        recordsNegotiated = hello.requiredCapabilities.includes(INSTANCE_RECORDS_CAPABILITY);
        const outcome = writeEnvelope(socket, createHelloAck(hello.requestId, defaultHostIdentity(this.hostEpoch, this.startedAt), [...this.capabilities]));
        if (outcome !== "written") { socket.destroy(); return; }
        if (hello.requiredCapabilities.includes(MULTIPLEX_CAPABILITY)) {
          // Every later record is a link record; each stream is served like a raw connection.
          decoder.setMaxLineBytes(MAX_LINK_LINE_BYTES);
          link = new ClientLink(socket, { hostEpoch: this.hostEpoch, accept: (stream) => this.handleConnection(stream) });
        }
        return;
      }
      if (link) { await link.consume(raw); return; }

      if (remoteProxy) {
        fileRelay?.record(raw);
        if(fileTransit) await fileTransit.outputs[1].write(fileTransit.map(0,raw));
        else await remoteProxy.send(raw);
        return;
      }

      if (recordChannel) { await recordChannel.consume(raw); return; }

      if (fileChannel && !upload) {
        await fileChannel.consume(raw);
        return;
      }
      if (upload) {
        const completion = fileChannel ? await fileChannel.consume(raw) : undefined;
        if (fileChannel && !completion) return;
        const frame = completion ? { kind: "attachment_complete" as const, chunks: completion.chunks } : parseAttachmentUploadFrame(raw, upload.request.requestId);
        if (frame.kind === "attachment_chunk") {
          await upload.receiver!.chunk(frame.index, frame.data);
          armUploadIdleTimer();
          return;
        }
        if (!fileChannel) upload.receiver!.end(frame.chunks);
        const active = upload;
        upload = undefined;
        uploadCompleting = true;
        if (uploadIdleTimer) clearTimeout(uploadIdleTimer);
        uploadIdleTimer = undefined;
        try {
          const result = await active.sink.complete();
          active.operation.resolve(result);
          terminal = true;
          this.sendSuccessAndEnd(socket, active.request.requestId, await active.operation.promise);
        } catch (error) {
          active.operation.abandon(error);
          await active.operation.promise.catch(() => {});
          throw error;
        } finally {
          uploadCompleting = false;
          finishUpload();
        }
        return;
      }

      if (requestSeen) throw new ProtocolValidationError("multiple_requests", "Only one request is allowed after hello");
      requestSeen = true;
      currentRequestId = extractRequestId(line);
      const request = parseControlRequest(raw);
      currentRequestId = request.requestId;
      if (this.state !== "running" && this.state !== "mutation_faulted") throw new ProtocolValidationError("host_draining", "Alu Dock host is not accepting requests");
      if (usesInstanceRecords(request) && !recordsNegotiated) throw new ProtocolValidationError("invalid_request", "Instance record delivery requires negotiation");
      const descriptor = controlRequestDescriptor(request.type);
      if (this.state === "mutation_faulted" && descriptor.effect === "command" && !descriptor.availableDuringMutationFault) throw new ProtocolValidationError("mutation_faulted", "Alu Dock catalog is mutation-faulted; query state and wait for Host restart");
      if (!this.capabilities.has(capabilityForRequest(request.type))) throw new ProtocolValidationError("capability_missing", `Capability ${capabilityForRequest(request.type)} is unavailable`);
      for (const capability of requestOptionCapabilities(request)) {
        if (!this.capabilities.has(capability)) throw new ProtocolValidationError("capability_missing", `Capability ${capability} is unavailable`);
      }
      if (request.type === "instance.create" && request.params.workerConfig !== undefined && !this.capabilities.has(WORKER_CONFIG_CAPABILITY)) {
        throw new ProtocolValidationError("capability_missing", `Capability ${WORKER_CONFIG_CAPABILITY} is unavailable`);
      }

      if (request.type === "service.open") {
        // A multiplexed stream carries JSONL records, not the application's arbitrary binary data.
        if (!servicesNegotiated || socket instanceof VirtualProtocolSocket) {
          throw new ProtocolValidationError("invalid_request", "Open a dedicated connection with services.v1 and try again");
        }
        const { name } = request.params;
        const port = this.services.get(name);
        if (port === undefined) throw new ProtocolValidationError("service_not_found", "这个扩展服务未配置，请检查服务名称或 Main 的服务配置。");
        terminal = true;
        socket.off("data", onData);
        socket.off("end", onEnd);
        if (rest?.length) socket.unshift(rest);
        const service = relayNamedService(socket, port, successResponse(request.requestId, this.hostEpoch, { name }), () => {
          this.sendErrorAndEnd(socket, "service_unavailable", "暂时连不上扩展服务，请确认服务已启动后重试。", request.requestId, undefined, true);
        });
        // A slow loopback writer can outlive a normally closed client. Host shutdown owns both ends.
        this.connections.add(service);
        service.once("close", () => this.connections.delete(service));
        return;
      }
      if (request.type === "conversation.content.stream" && !fileMode) throw new ProtocolValidationError("invalid_request", "Conversation streaming requires negotiated byte framing");

      const emitRouted = async (record: unknown): Promise<void> => {
        if (usesInstanceRecords(request) && (record as { kind?: unknown })?.kind === "instance_record_fragment") routedRecordsStarted = true;
        fileRelay?.record(record);
        const outcome=writeEnvelope(socket,record);
        if(outcome==="backpressured") {
          if(!await waitForSocketDrain(socket,fileRelay||usesInstanceRecords(request)?undefined:SOCKET_DRAIN_TIMEOUT_MS)){socket.destroy();throw new Error("Client stream stopped draining");}
        } else if(outcome!=="written"){socket.destroy();throw new Error("Client stream closed during routed response");}
      };
      if(fileMode&&isByteStreamRequest(request)) {
        fileRelay=new FileRelayActivity(socket,request.requestId,this.hostEpoch);
        const identity={version:2 as const,requestId:request.requestId,hostEpoch:this.hostEpoch};
        fileTransit=new ByteTransitRelay([identity,identity],[emitRouted,async record=>{if(!remoteProxy)throw new Error("File route is not open");await remoteProxy.send(record);}],()=>socket.destroy());
      }
      const location = await this.instanceManager.locate(request,
        async record=>{if(fileTransit)await fileTransit.outputs[0].write(fileTransit.map(1,record));else await emitRouted(record);},
        () => { if (fileRelay) fileRelay.end(); else if (usesInstanceRecords(request) && socket.writableNeedDrain) socket.destroy(); else if (!socket.destroyed && !socket.writableEnded) socket.end(); }, fileMode);
      if (location.kind === "result") {
        terminal = true;
        this.sendSuccessAndEnd(socket, request.requestId, location.result);
        return;
      }
      if (location.kind === "remote") {
        remoteProxy = location.proxy;
        return;
      }

      fileRelay?.dispose();
      fileRelay = undefined;
      fileTransit?.close(); fileTransit=undefined;
      if (fileMode && isByteStreamRequest(request)) { fileChannel = new FileChannel(socket, request.requestId, this.hostEpoch, "invalid_request"); fileChannel.observeWire(receivedWireBytes); }

      if (request.type === "attachment.upload") {
        attachmentRequest = true;
        if (!this.attachmentService) throw new ProtocolValidationError("capability_missing", "Attachment upload is unavailable");
        const operation = this.operationLedger.defer<AttachmentUploadResult>(request.params.operationId, request.type, request.params);
        if (!operation.admitted) {
          fileChannel?.dispose();
          const result = await operation.promise;
          terminal = true;
          this.sendSuccessAndEnd(socket, request.requestId, result);
          return;
        }
        let sink: AttachmentUploadSink;
        try {
          sink = await this.attachmentService.beginUpload(request.params);
        } catch (error) {
          operation.abandon(error);
          await operation.promise.catch(() => {});
          throw error;
        }
        if (socket.destroyed || socket.writableEnded) {
          const error = new Error("Upload connection closed before storage was ready");
          await sink.abort(); operation.abandon(error); await operation.promise.catch(() => {}); throw error;
        }
        upload = { request, sink, operation, receiver: fileChannel ? undefined : new FileReceiver({ maximumBytes: Number.MAX_SAFE_INTEGER, chunkBytes: MAX_ATTACHMENT_CHUNK_BYTES, errorCode: "invalid_request", sink: (bytes) => sink.write(bytes) }) };
        fileChannel?.receive(request.params.sizeBytes, (bytes) => sink.write(bytes));
        let resolveUpload!: () => void;
        const tracked = new Promise<void>((resolve) => { resolveUpload = resolve; });
        finishUploadTracking = () => {
          this.inFlightDispatches.delete(tracked);
          resolveUpload();
        };
        this.inFlightDispatches.add(tracked);
        if (fileChannel) await fileChannel.ready("upload");
        else {
          const outcome = writeEnvelope(socket, {
            kind: "attachment_upload_ready", version: 2, requestId: request.requestId,
            hostEpoch: this.hostEpoch, maxChunkBytes: MAX_ATTACHMENT_CHUNK_BYTES,
          });
          if (outcome !== "written") throw new Error("Attachment upload readiness could not be delivered");
        }
        if (!fileChannel) armUploadIdleTimer();
        return;
      }

      if (usesInstanceRecords(request)) recordChannel = new InstanceRecordChannel(request.requestId,this.hostEpoch,"send",frame=>writeTransferBytes(socket,encodeJsonLine(frame),recordChannel!.abort.signal),()=>socket.destroy());
      let task!: Promise<void>;
      const negotiatedDownload = fileChannel && isByteStreamRequest(request);
      task = (recordChannel && usesInstanceRecords(request)
        ? this.deliverInstanceRecords(request,socket,recordChannel,(unsubscribe)=>{eventUnsubscribe=unsubscribe;})
        : negotiatedDownload
        ? (request.type === "conversation.content.stream"
          ? sendConversationContent(request, this.registry, fileChannel!)
          : sendHostFile(request, this.registry, this.systemService, fileChannel!)).then((result) => { this.sendSuccessAndEnd(socket, request.requestId, result); })
        : this.dispatch(request, socket, (unsubscribe) => { eventUnsubscribe = unsubscribe; }))
        .catch((error: unknown) => {
          const operationId = mutationOperationId(request);
          const normalized = operationId !== undefined
            && request.type !== "interaction.respond"
            && this.registry.catalogHealth() !== "healthy"
            && !(error instanceof CatalogEffectUnknownError)
            ? new CatalogEffectUnknownError({ kind: request.type, effect: "post_effect", operationId }, error)
            : error;
          if(recordChannel?.started){socket.destroy();return;}
          const mapped = mapControlError(normalized);
          this.sendErrorAndEnd(socket, mapped.code, mapped.message, request.requestId, mapped.details, mapped.retryable);
        })
        .finally(() => this.inFlightDispatches.delete(task));
      this.inFlightDispatches.add(task);
      if (!negotiatedDownload && !recordChannel) await task;
    };

    const onData = (chunk: Buffer): void => {
      socket.pause();
      processing = processing.then(async () => {
        // Stop exactly at the request LF, even when the first service bytes arrived in the same read.
        while (!requestSeen && !link) {
          const frame = decoder.takeLine(chunk);
          receivedWireBytes += chunk.byteLength - (frame?.rest.byteLength ?? 0);
          if (!frame) return;
          chunk = frame.rest;
          await consumeLine(frame.line, chunk);
          if (terminal || !chunk.length) return;
        }
        receivedWireBytes += chunk.byteLength;
        const lines=decoder.push(chunk);
        link?.observeInput(decoder.partialRecord,decoder.recordSequence);
        fileChannel?.observeWire(chunk.byteLength,decoder.partialRecord);
        recordChannel?.observeWire(chunk.byteLength,decoder.partialRecord);
        const partial=fileChunkHeader(decoder.partialRecord);
        if(fileTransit&&partial?.requestId===currentRequestId&&partial.hostEpoch===this.hostEpoch){
          fileRelay?.incomingBytes();
          fileTransit.observe(decoder.recordSequence,Buffer.byteLength(decoder.partialRecord));
        }
        for (const line of lines) {
          await consumeLine(line);
          if (terminal) break;
        }
      }).catch((error) => fail(error)).finally(() => { if (!terminal && !socket.destroyed) socket.resume(); });
    };
    const onEnd = (): void => {
      processing = processing.then(async () => {
        decoder.finish();
        if (upload) throw new ProtocolValidationError("incomplete_record", "Attachment upload ended before completion");
      }).catch((error) => fail(error));
    };
    socket.on("data", onData);
    socket.on("end", onEnd);
  }

  private async dispatch(
    request: ControlRequest,
    socket: Socket,
    setEventUnsubscribe: (unsubscribe: () => void) => void,
  ): Promise<void> {
    if (isSessionCommandRequest(request)) {
      const result = await executeSessionCommand(request, this.registry, this.operationLedger);
      this.sendSuccessAndEnd(socket, request.requestId, result);
      return;
    }
    switch (request.type) {
      case "service.list":
        this.sendSuccessAndEnd(socket, request.requestId, { services: [...this.services.keys()].sort() }); return;
      case "machine.list": {
        this.sendSuccessAndEnd(socket, request.requestId, { machines: await this.instanceManager.machines() }); return;
      }
      case "machine.remove": {
        const result = await this.operationLedger.run(
          request.params.operationId,
          request.type,
          request.params,
          () => this.instanceManager.removeMachine(request.params.hostId),
        );
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "host.info": {
        const health = this.registry.catalogHealth();
        this.sendSuccessAndEnd(socket, request.requestId, {
          state: health === "healthy" ? "ready" : health,
          host: defaultHostIdentity(this.hostEpoch, this.startedAt),
          catalog: { schemaVersion: 1, revision: this.registry.catalogRevision(), lastReconciledAt: this.registry.lastReconciledAt() },
          paths: { socket: this.socketPath, state: this.statePath },
          diagnostics: health === "healthy"
            ? this.registry.isDurable()
              ? [{ severity: "info", message: `Durable catalog ready; normalized ${this.registry.startupNormalizedCount()} prior live record(s)`, source: "registry" }]
              : [{ severity: "info", message: "Development registry is in-memory and non-durable", source: "registry" }]
            : [{ severity: "error", message: "Catalog mutation failed after a runtime effect; Host is draining read-only", source: "registry" }],
        }); return;
      }
      case "instance.create": {
        const result = await this.instanceManager.create(request.params);
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "instance.adopt": {
        const result = await this.operationLedger.run(request.params.operationId, request.type, request.params, async () => {
          const instance = await this.registry.adopt(request.params);
          return { instance: instance.snapshot() };
        });
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "instance.get": this.sendSuccessAndEnd(socket,request.requestId,{instance:this.registry.getSnapshot(request.params.instanceId)}); return;
      case "deliverable.list": {
        const instance = this.registry.get(request.params.instanceId);
        this.sendSuccessAndEnd(socket, request.requestId, { instanceId: instance.id, deliverables: instance.listDeliverables() }); return;
      }
      case "deliverable.download": await this.streamDeliverableDownload(request, socket); return;
      case "workspace.entry.list": {
        const workspace = this.activeWorkspace(request.params.instanceId);
        this.sendSuccessAndEnd(socket, request.requestId, await workspace.list(request.params.path, request.params.cursor, request.params.limit)); return;
      }
      case "workspace.entry.get": {
        const workspace = this.activeWorkspace(request.params.instanceId);
        this.sendSuccessAndEnd(socket, request.requestId, { instanceId: request.params.instanceId, entry: await workspace.get(request.params.path) }); return;
      }
      case "workspace.file.read": await this.streamWorkspaceFile(request, socket); return;
      case "instance.read": {
        const instance=await this.registry.getForObservation(request.params.instanceId);
        if(request.params.since&&request.params.since.instanceId!==instance.id)throw new ProtocolValidationError("invalid_cursor","The saved update position belongs to another work");
        const projection=await instance.getAttachProjection(request.params.since,MAX_HISTORY_ITEMS,request.params.replay);
        this.sendSuccessAndEnd(socket,request.requestId,projection,(projected)=>createBoundedReadResult(projected,request.requestId,streamAudience(request))); return;
      }
      case "instance.follow": await this.followEventStream(request,socket,setEventUnsubscribe); return;
      case "interaction.control": await this.controlExtensionUi(request,socket,setEventUnsubscribe); return;
      case "instance.forget": {
        const result = await this.operationLedger.run(request.params.operationId, request.type, request.params, async () => {
          const forgotten = await this.registry.forget(request.params.operationId, request.params.instanceId);
          return { receipt: { operationId: request.params.operationId, ...forgotten, piSessionFilesDeleted: 0 as const } };
        });
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "catalog.prune": {
        const result = await this.operationLedger.run(request.params.operationId, request.type, request.params, async () => {
          const pruned = await this.registry.pruneStopped(request.params.operationId, MAX_CATALOG_PRUNE_ITEMS);
          return { receipt: {
            operationId: request.params.operationId,
            selector: request.params.selector,
            forgottenIds: pruned.forgottenIds,
            forgottenCount: pruned.forgottenIds.length,
            hasMore: pruned.hasMore,
            piSessionFilesDeleted: 0 as const,
          } };
        });
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "instance.reopen": {
        this.sendSuccessAndEnd(socket, request.requestId, await this.reopenInstance(request.params)); return;
      }
      case "interaction.respond": {
        const result = await this.operationLedger.run(request.params.operationId, request.type, request.params, async () => {
          const instance = this.registry.get(request.params.instanceId);
          return instance.respondInteraction(request.params.leaseToken, request.params.interactionId, request.params.response);
        });
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "extension.tools_expanded.set": {
        const result = await this.operationLedger.run(request.params.operationId, request.type, request.params, async () => {
          const instance = this.registry.get(request.params.instanceId);
          return { instance: instance.setToolsExpanded(request.params.expanded, request.params.expectedRuntimeGeneration) };
        });
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "extension.widget_viewport.set": {
        const instance = this.registry.get(request.params.instanceId);
        instance.setExtensionWidgetViewport(
          request.params.leaseToken,
          request.params.expectedRuntimeGeneration,
          { width: request.params.width, height: request.params.height },
        );
        this.sendSuccessAndEnd(socket, request.requestId, { accepted: true }); return;
      }
      case "instance.stop": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const stopped=await this.registry.stop(request.params.instanceId,request.params.operationId);return {receipt:{operationId:stopped.receipt.operationId,alreadyStopped:stopped.receipt.alreadyStopped,cleanupErrors:stopped.receipt.cleanupErrors},instance:stopped.instance};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "command.submit": {
        const result = await this.instanceManager.submit(request.params);
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "command.abort": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);await instance.abort(request.params.operationId);return {instance:instance.snapshot()};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "queue.dequeue": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);const receipt=await instance.dequeue(request.params.operationId);return {receipt,instance:instance.snapshot()};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "command.abort_restore_queue": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);const receipt=await instance.abortRestoreQueue(request.params.operationId);return {receipt,instance:instance.snapshot()};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "bash.run": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);const receipt=await instance.runBash(request.params.operationId,request.params.command,request.params.excludeFromContext);return {receipt,instance:instance.snapshot()};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "bash.abort": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);await instance.abortBash(request.params.operationId);return {instance:instance.snapshot()};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "model.list": {
        const instance = this.registry.get(request.params.instanceId);
        const listed = await instance.listModels();
        const result = this.modelVisibility ? await this.modelVisibility.filterModelList(listed) : listed;
        this.sendSuccessAndEnd(socket, request.requestId, { ...result, instance: instance.snapshot() });
        return;
      }
      case "model.visibility.get":
      case "model.visibility.set": {
        if (!this.modelVisibility) throw new ProtocolValidationError("capability_missing", "这台机器暂时不能管理隐藏的模型。请更新这台机器上的 Alu Dock 后再试。");
        const visibility = this.modelVisibility;
        const result = request.type === "model.visibility.get"
          ? await visibility.get()
          : await this.operationLedger.run(request.params.operationId, request.type, request.params, () => visibility.set(request.params.hidden));
        this.sendSuccessAndEnd(socket, request.requestId, result);
        return;
      }
      case "model.capabilities.get":
      case "model.capabilities.set": {
        const editor = this.modelCapabilities;
        if (!editor) throw new ProtocolValidationError("capability_missing", "请连接到支持模型能力设置的 Main 后再试。");
        const result = request.type === "model.capabilities.get"
          ? await editor.get()
          : await this.operationLedger.run(request.params.operationId, request.type, request.params, () => editor.set(request.params.changes));
        this.sendSuccessAndEnd(socket, request.requestId, result);
        return;
      }
      case "model.children.get":
      case "model.children.set": {
        if (!this.childModelsEditor) throw new ProtocolValidationError("capability_missing", "子 Work 模型名单只能在 Main 上管理。");
        const editor = this.childModelsEditor;
        const result = request.type === "model.children.get"
          ? await editor.get()
          : await this.operationLedger.run(request.params.operationId, request.type, request.params, () => editor.set(request.params.models));
        this.sendSuccessAndEnd(socket, request.requestId, result);
        return;
      }
      case "assistant.info":
      case "assistant.preview":
      case "assistant.document.get":
      case "assistant.document.set":
      case "assistant.search":
      case "assistant.context":
      case "assistant.memory.list":
      case "assistant.memory.get":
      case "assistant.memory.add":
      case "assistant.memory.update":
      case "assistant.timeline.list":
      case "assistant.timeline.get":
      case "assistant.timeline.update":
      case "assistant.settings.get":
      case "assistant.settings.set":
      case "assistant.reorganize": {
        this.sendSuccessAndEnd(socket, request.requestId, await this.answerAssistant(request));
        return;
      }
      case "model.set": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);await instance.selectModel(request.params.provider,request.params.modelId,request.params.operationId,request.params.expectedRuntimeGeneration);return {instance:instance.snapshot(),settingsWrite:{persisted:true as const}};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "persistent.set": {
        this.sendSuccessAndEnd(socket, request.requestId, await this.setPersistent(request.params));
        return;
      }
      case "thinking.set": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);const state=await instance.setThinkingLevel(request.params.level,request.params.operationId,request.params.expectedRuntimeGeneration);return {actualLevel:state.thinkingLevel,availableThinkingLevels:state.availableThinkingLevels,instance:instance.snapshot(),settingsWrite:{persisted:true as const}};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "tool.list": { const instance=this.registry.get(request.params.instanceId); const result=await instance.listTools(); this.sendSuccessAndEnd(socket,request.requestId,{...result,instance:instance.snapshot()}); return; }
      case "tool.set_active": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);const tools=await instance.setActiveTools(request.params.names,request.params.operationId,request.params.expectedRuntimeGeneration);return {...tools,instance:instance.snapshot()};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "settings.get": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,{settings:await instance.getSettings()}); return; }
      case "settings.update": {
        const result=await this.operationLedger.run(request.params.operationId,request.type,request.params,async()=>{const instance=this.registry.get(request.params.instanceId);const setting=await this.registry.updateSetting(instance.id,request.params.update,request.params.operationId);return {setting,instance:instance.snapshot(),reloadRequired:setting.reloadRequired,hostRestartRequired:setting.hostRestartRequired};});
        this.sendSuccessAndEnd(socket,request.requestId,result); return;
      }
      case "session.compaction.prompts": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,await instance.readAgent(request)); return; }
      case "resource.content": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,await instance.readResourceContent(request.params.contentRef, request.params.offset, request.params.revision)); return; }
      case "resource.get": { const instance=this.registry.get(request.params.instanceId); const result=await instance.getResources(); this.sendSuccessAndEnd(socket,request.requestId,result); return; }
      case "command.catalog": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,await instance.getCommands(request.params.prefix)); return; }
      case "command.content": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,await instance.getCommandContent(request.params.command,request.params.cursor)); return; }
      case "command.complete": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,await instance.getCommandCompletions(request.params.command,request.params.argumentPrefix)); return; }
      case "session.history": { const instance=this.registry.get(request.params.instanceId); const page=await instance.getHistoryPage(request.params.beforeEntryId,request.params.limit); this.sendSuccessAndEnd(socket,request.requestId,page,(projected)=>createBoundedHistoryResult(projected,request.requestId,this.hostEpoch)); return; }
      case "conversation.history": { const instance=this.registry.get(request.params.instanceId); const page=await instance.getConversationHistory(request.params.cursor,request.params.limit,request.params.view); this.sendSuccessAndEnd(socket,request.requestId,page); return; }
      case "conversation.content": { const instance=this.registry.get(request.params.instanceId); const page=await instance.getConversationContent(request.params.contentRef,request.params.cursor,request.params.view); this.sendSuccessAndEnd(socket,request.requestId,page); return; }
      case "conversation.image": await this.streamConversationImage(request, socket); return;
      case "file.read": { const instance=this.registry.get(request.params.instanceId); const page=await instance.readPublishedFile(request.params.fileRef,request.params.offset); this.sendSuccessAndEnd(socket,request.requestId,page); return; }
      case "session.inventory": {
        const inventory = await this.sessionInventory.list(request.params.cwd, request.params.scope);
        this.sendSuccessAndEnd(socket, request.requestId, sessionInventoryPage(inventory, request.params, request.params.cursor));
        return;
      }
      case "session.list": { const instance=this.registry.get(request.params.instanceId); this.sendSuccessAndEnd(socket,request.requestId,await instance.listSessions(request.params.scope)); return; }
      case "session.tree": { const instance=this.registry.get(request.params.instanceId); await this.sendTreeSuccessAndEnd(socket,request.requestId,await instance.getTree()); return; }
      case "system.host-default.get":
      case "system.host-default.set": {
        if (!this.systemService) throw new ProtocolValidationError("capability_missing", "这台机器的 Dock 还不支持设置默认 system。请更新这台机器的 Dock。");
        const result = request.type === "system.host-default.get"
          ? await this.systemService.hostDefault(request.params.cursor, request.params.limit)
          : await this.operationLedger.run(request.params.operationId, request.type, request.params, () => this.systemService!.setHostDefault(request.params.selection));
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "system.catalog":
      case "system.content":
      case "system.default.set": {
        if (!this.systemService) throw new ProtocolValidationError("capability_missing", "这台机器尚未提供 system 选择。请换一台机器或更新 Host。");
        const params = request.params;
        const result = request.type === "system.catalog"
          ? await this.systemService.catalog(request.params.cwd, request.params.cursor, request.params.limit)
          : request.type === "system.content"
          ? await this.systemService.content(request.params.cwd, request.params.id, request.params.offset, request.params.revision)
          : await this.operationLedger.run(request.params.operationId, request.type, params,
            () => this.systemService!.setDefault(request.params.cwd, request.params.id, request.params.assistant));
        this.sendSuccessAndEnd(socket, request.requestId, result); return;
      }
      case "workspace.list": {
        this.sendSuccessAndEnd(socket, request.requestId, await this.workspaceBrowser.list(request.params));
        return;
      }
    }
  }

  private async sendInstanceInitial(request: Extract<ControlRequest,{type:"instance.read"|"instance.follow"}>, projection: AttachProjection, channel: InstanceRecordChannel): Promise<void> {
    const page={...projection.page,events:[],epochChanged:projection.epochChanged,generationChanged:projection.generationChanged};
    const result=request.type==="instance.read"
      ? {instance:projection.instance,page,recentHistory:[],historyRevision:projection.historyRevision,historyTruncated:projection.historyTruncated,pendingMessages:projection.pendingMessages}
      : {page};
    await channel.send(successResponse(request.requestId,this.hostEpoch,this.projectResult(result)));
    let historyEntries=0,eventCount=0;
    if(request.type==="instance.read")for(const entry of projection.recentHistory){
      await channel.send({kind:"instance_history",version:2,requestId:request.requestId,hostEpoch:this.hostEpoch,entry});historyEntries++;
    }
    const audience=streamAudience(request);
    for(const event of projection.page.events)if(!eventHiddenFromStream(event,audience)){
      await channel.send(recordEvent(request.requestId,this.hostEpoch,event));eventCount++;
    }
    await channel.send({kind:"instance_ready",version:2,requestId:request.requestId,hostEpoch:this.hostEpoch,historyEntries,eventCount});
    await channel.drained();
  }

  private async deliverInstanceRecords(request: Extract<ControlRequest,{type:"instance.read"|"instance.follow"}>,socket:Socket,channel:InstanceRecordChannel,setUnsubscribe:(unsubscribe:()=>void)=>void):Promise<void> {
    const instance=await this.registry.getForObservation(request.params.instanceId);
    if(socket.destroyed)return;
    const cursor=request.params.since;
    if(cursor && cursor.instanceId!==instance.id)throw new ProtocolValidationError("invalid_cursor","The saved update position belongs to another work");
    if(request.type==="instance.read") {
      const projection=await instance.getAttachProjection(cursor,MAX_HISTORY_ITEMS,request.params.replay);
      await this.sendInstanceInitial(request,projection,channel);
      channel.quiescent();socket.end();return;
    }
    type Item={event:DockEvent;bytes:number};
    let queue:Item[]=[],ordinaryBytes=0,largeItems=0,initializing=true,sending=false,closed=false,terminalQueued=false,retired=false;
    let generation=instance.runtimeGeneration,sequence=0,unsubscribe=()=>{};
    const close=()=>{if(closed)return;closed=true;unsubscribe();queue=[];ordinaryBytes=0;largeItems=0;channel.cancel();};
    const overflow=()=>{
      this.attachBackpressureStats.overflow++;
      const beforeContent=initializing&&!channel.started;
      close();
      if(beforeContent){
        void instance.reportControlDegradation(ATTACH_INITIAL_OVERFLOW_MESSAGE).catch(()=>{});
        this.sendErrorAndEnd(socket,"follow_initial_overflow",ATTACH_INITIAL_OVERFLOW_MESSAGE,request.requestId);
      }else socket.destroy();
    };
    const take=():Item=>{
      const item=queue.shift()!;
      if(item.bytes>MAX_ATTACH_EVENT_QUEUE_BYTES)largeItems--;else ordinaryBytes-=item.bytes;
      return item;
    };
    const flush=async()=>{
      if(sending||initializing||closed)return;
      sending=true;
      try {
        while(queue.length && !closed){
          const {event}=take();
          if(event.runtimeGeneration<generation)continue;
          if(event.runtimeGeneration>generation){
            if(event.runtimeGeneration!==generation+1||event.type!=="session.replaced"||event.sequence!==1)throw new Error("Live instance generation changed unexpectedly");
            generation=event.runtimeGeneration;sequence=0;
          }
          if(event.sequence<=sequence)continue;
          await channel.send(recordEvent(request.requestId,this.hostEpoch,event));
          sequence=event.sequence;
        }
        if(!closed){
          channel.quiescent();
          if(retired){await channel.drained();close();socket.end();}
        }
      }catch{close();socket.destroy();}finally{sending=false;}
    };
    const audience=streamAudience(request);
    unsubscribe=instance.subscribe(event=>{
      if(closed||eventHiddenFromStream(event,audience))return;
      const bytes=eventFrameSize(request.requestId,this.hostEpoch,event,audience);
      const large=bytes>MAX_ATTACH_EVENT_QUEUE_BYTES;
      if(!Number.isFinite(bytes)||bytes>MAX_DOCK_TRANSFER_BYTES||queue.length>=MAX_ATTACH_EVENT_QUEUE||(large?largeItems>0:ordinaryBytes+bytes>MAX_ATTACH_EVENT_QUEUE_BYTES)){overflow();return;}
      if(event.type==="instance.stopped")terminalQueued=true;
      queue.push({event,bytes});if(large)largeItems++;else ordinaryBytes+=bytes;
      void flush();
    });
    this.trackAttachStream(instance.id,socket,()=>{
      // Stop retires the Work immediately, without awaiting a reader. The
      // already queued terminal records finish under this connection's window.
      if(!terminalQueued){close();socket.destroy();return;}
      retired=true;void flush();
    });
    if(closed)unsubscribe();setUnsubscribe(close);
    try {
      const projection=await instance.getAttachProjection(cursor,1,"event_log");
      if(closed)return;
      await this.sendInstanceInitial(request,projection,channel);
      generation=projection.page.latest.runtimeGeneration;sequence=Math.max(projection.replaySince,projection.page.latest.sequence);
      queue.sort((a,b)=>a.event.runtimeGeneration-b.event.runtimeGeneration||a.event.sequence-b.event.sequence);
      initializing=false;await flush();
    }catch(error){close();throw error;}
  }

  private async followEventStream(request: Extract<ControlRequest,{type:"instance.follow"}>,socket:Socket,setEventUnsubscribe:(unsubscribe:()=>void)=>void):Promise<void> {
    const instance=await this.registry.getForObservation(request.params.instanceId);
    if(socket.destroyed)return;
    this.trackAttachStream(instance.id, socket);
    const cursor=request.params.since;
    if(cursor.instanceId!==instance.id) throw new ProtocolValidationError("invalid_cursor","The saved update position belongs to another work");
    type QueuedEvent = { event: DockEvent; bytes: number };
    const audience=streamAudience(request);
    let initializing=true,pending:QueuedEvent[]=[]; let pendingBytes=0,initializationOverflow=false;
    let lastGeneration=instance.runtimeGeneration,lastAccepted=0; let unsubscribe=()=>{};
    let liveQueue:QueuedEvent[]=[]; let liveQueueBytes=0,waitingForDrain=false;
    let subscriptionClosed=false;
    const clearQueues=():void=>{pending=[];pendingBytes=0;liveQueue=[];liveQueueBytes=0;};
    const closeSubscription=():void=>{if(subscriptionClosed)return;subscriptionClosed=true;unsubscribe();clearQueues();};
    const abortBackpressuredStream=():void=>{closeSubscription();if(!socket.destroyed)socket.destroy();};
    const boundedEvent=(event:DockEvent):QueuedEvent|undefined=>{
      const bytes=eventFrameSize(request.requestId,this.hostEpoch,event,audience);
      if(bytes===0)return undefined;
      if(!Number.isFinite(bytes)||bytes>MAX_CONTROL_LINE_BYTES){closeSubscription();socket.destroy();return undefined;}
      return {event,bytes};
    };
    const appendBounded=(queue:QueuedEvent[],queued:QueuedEvent,currentBytes:number):number|undefined=>{
      if(queue.length>=MAX_ATTACH_EVENT_QUEUE||currentBytes+queued.bytes>MAX_ATTACH_EVENT_QUEUE_BYTES)return undefined;
      queue.push(queued);return currentBytes+queued.bytes;
    };
    const flushLiveQueue=():void=>{
      if(subscriptionClosed||waitingForDrain)return;
      while(liveQueue.length>0){
        const queued=liveQueue.shift() as QueuedEvent;liveQueueBytes-=queued.bytes;
        const outcome=writeEvent(socket,request.requestId,this.hostEpoch,queued.event,audience);
        if(outcome==="written")continue;
        if(outcome==="backpressured"){
          this.attachBackpressureStats.blocked+=1;waitingForDrain=true;
          void waitForSocketDrain(socket,SOCKET_DRAIN_TIMEOUT_MS).then((drained)=>{
            if(subscriptionClosed)return;
            if(!drained){this.attachBackpressureStats.timeout+=1;abortBackpressuredStream();return;}
            this.attachBackpressureStats.drained+=1;waitingForDrain=false;flushLiveQueue();
          });return;
        }
        closeSubscription();socket.destroy();return;
      }
    };
    const sendLiveEvent=(event:DockEvent):boolean=>{
      if(event.runtimeGeneration<lastGeneration)return true;
      if(event.runtimeGeneration>lastGeneration){
        if(event.runtimeGeneration!==lastGeneration+1||event.type!=="session.replaced"||event.sequence!==1){closeSubscription();socket.destroy();return false;}
        lastGeneration=event.runtimeGeneration;lastAccepted=0;
      }
      if(event.sequence<=lastAccepted)return true;
      const queued=boundedEvent(event);if(subscriptionClosed)return false;lastAccepted=event.sequence;if(!queued)return true;
      if(waitingForDrain||liveQueue.length>0){const nextBytes=appendBounded(liveQueue,queued,liveQueueBytes);if(nextBytes===undefined){this.attachBackpressureStats.overflow+=1;abortBackpressuredStream();return false;}liveQueueBytes=nextBytes;return true;}
      const outcome=writeEvent(socket,request.requestId,this.hostEpoch,event,audience);
      if(outcome==="written")return true;
      if(outcome==="backpressured"){
        this.attachBackpressureStats.blocked+=1;waitingForDrain=true;
        void waitForSocketDrain(socket,SOCKET_DRAIN_TIMEOUT_MS).then((drained)=>{if(subscriptionClosed)return;if(!drained){this.attachBackpressureStats.timeout+=1;abortBackpressuredStream();return;}this.attachBackpressureStats.drained+=1;waitingForDrain=false;flushLiveQueue();});return true;
      }
      closeSubscription();socket.destroy();return false;
    };
    unsubscribe=instance.subscribe(event=>{
      if(initializing){const queued=boundedEvent(event);if(subscriptionClosed||!queued)return;const nextBytes=appendBounded(pending,queued,pendingBytes);if(nextBytes===undefined){this.attachBackpressureStats.overflow+=1;initializationOverflow=true;void instance.reportControlDegradation(ATTACH_INITIAL_OVERFLOW_MESSAGE).catch(()=>{});closeSubscription();return;}pendingBytes=nextBytes;return;}
      sendLiveEvent(event);
    });
    if(subscriptionClosed)unsubscribe();setEventUnsubscribe(closeSubscription);
    let projection!:AttachProjection;
    try{projection=await instance.getAttachProjection(cursor,1,"event_log");}
    catch(error){initializing=false;clearQueues();closeSubscription();throw error;}
    if(subscriptionClosed){
      initializing=false;clearQueues();
      if(initializationOverflow&&!socket.destroyed)this.sendErrorAndEnd(socket,"follow_initial_overflow",ATTACH_INITIAL_OVERFLOW_MESSAGE,request.requestId);
      return;
    }
    if(socket.destroyed){closeSubscription();return;}
    const result=createBoundedFollowResult(projection,request.requestId,audience);
    const responseOutcome=writeEnvelope(socket,successResponse(request.requestId,this.hostEpoch,this.projectResult(result)));
    if(responseOutcome==="backpressured"){
      this.attachBackpressureStats.blocked+=1;const drained=await waitForSocketDrain(socket,SOCKET_DRAIN_TIMEOUT_MS);
      if(!drained){this.attachBackpressureStats.timeout+=1;initializing=false;clearQueues();abortBackpressuredStream();return;}
      this.attachBackpressureStats.drained+=1;
    }else if(responseOutcome!=="written"){initializing=false;clearQueues();closeSubscription();return;}
    lastGeneration=result.page.latest.runtimeGeneration;lastAccepted=Math.max(projection.replaySince,result.page.latest.sequence);
    initializing=false;
    const handoff=pending.sort((a,b)=>a.event.runtimeGeneration-b.event.runtimeGeneration||a.event.sequence-b.event.sequence);pending=[];pendingBytes=0;
    for(const queued of handoff){if(!sendLiveEvent(queued.event))return;}
  }

  private async controlExtensionUi(request: Extract<ControlRequest,{type:"interaction.control"}>,socket:Socket,setEventUnsubscribe:(unsubscribe:()=>void)=>void):Promise<void> {
    const instance=this.registry.get(request.params.instanceId);
        let closed=false,unsubscribe=()=>{};let claim:ControllerClaim|undefined;let ready=false;const pending:DockEvent[]=[];
    const close=():void=>{
      if(closed)return;closed=true;unsubscribe();
      const current=this.interactionConnections.get(instance.id);if(current===socket)this.interactionConnections.delete(instance.id);
      if(claim)void instance.releaseInteractionController(claim.leaseToken,"detach");
      pending.length=0;
    };
    setEventUnsubscribe(close);
    unsubscribe=instance.subscribe((event)=>{
      if(event.type==="session.replaced"||event.type==="instance.stopped"||event.type==="instance.runtime_error"){close();if(!socket.destroyed)socket.end();return;}
      if(!isControllerTargetedEvent(event))return;
      if(!claim){if(pending.length<MAX_ATTACH_EVENT_QUEUE)pending.push(event);else{close();socket.destroy();}return;}
      if(event.data.controllerId!==claim.controllerId)return;
      if(!ready){if(pending.length<MAX_ATTACH_EVENT_QUEUE)pending.push(event);else{close();socket.destroy();}return;}
      const outcome=writeEvent(socket,request.requestId,this.hostEpoch,event,{controllerId:claim.controllerId});
      if(outcome!=="written"){close();socket.destroy();}
    });
    try{claim=await instance.claimInteractionController();}
    catch(error){close();throw error;}
    if(closed||socket.destroyed){close();return;}
    const controlGeneration=instance.runtimeGeneration;
    if(!instance.isInteractionControllerCurrent(claim.leaseToken,controlGeneration)){
      close();
      throw new ProtocolValidationError("interaction_unavailable","Extension UI is changing; try again");
    }
    const previous=this.interactionConnections.get(instance.id);
    this.interactionConnections.set(instance.id,socket);
    if(previous&&!previous.destroyed)previous.end();
    const result={instanceId:instance.id,runtimeGeneration:controlGeneration,leaseToken:claim.leaseToken,controllerId:claim.controllerId};
    const outcome=writeEnvelope(socket,successResponse(request.requestId,this.hostEpoch,result));
    if(outcome!=="written"){close();socket.destroy();return;}
    ready=true;
    for(const event of pending.splice(0)){
      if(!isControllerTargetedEvent(event)||event.data.controllerId!==claim.controllerId)continue;
      const written=writeEvent(socket,request.requestId,this.hostEpoch,event,{controllerId:claim.controllerId});
      if(written!=="written"){close();socket.destroy();return;}
    }
  }

  private trackAttachStream(instanceId: string, socket: Socket, retired: () => void = () => { socket.destroy(); }): void {
    const streams = this.attachConnections.get(instanceId) ?? new Map<Socket, () => void>();
    streams.set(socket, retired);
    this.attachConnections.set(instanceId, streams);
    socket.once("close", () => {
      streams.delete(socket);
      if (streams.size === 0 && this.attachConnections.get(instanceId) === streams) this.attachConnections.delete(instanceId);
    });
  }

  private closeStaleAttachStreams(instanceId: string, retired = false): void {
    const streams = this.attachConnections.get(instanceId);
    if (!streams) return;
    this.attachConnections.delete(instanceId);
    for (const [socket, finishRetirement] of streams) { if(retired)finishRetirement();else socket.destroy(); }
  }

  private activeWorkspace(instanceId: string): InstanceWorkspace {
    let snapshot;
    try { snapshot = this.registry.get(instanceId).snapshot(); }
    catch (error) {
      if (error instanceof InstanceUnavailableError) {
        throw new InstanceWorkspaceError("instance_not_active", "This work is not active, so its files cannot be opened. Open the work and try again.");
      }
      throw error;
    }
    if (snapshot.lifecycle !== "active") {
      throw new InstanceWorkspaceError("instance_not_active", "This work is not active, so its files cannot be opened. Open the work and try again.");
    }
    return new InstanceWorkspace(snapshot.id, snapshot.cwd);
  }

  /** The client's assistant requests become the same questions her own Works ask Main's assistant service. */
  private async answerAssistant(request: Extract<ControlRequest, { type: `assistant.${string}` }>): Promise<unknown> {
    const assistant = this.assistant;
    if (!assistant) throw new ProtocolValidationError("capability_missing", "助手只能在 Main 上管理。请连接 Main 后再试。");
    // A client is the owner's own hand: its changes are the owner's, which the background leaves alone.
    const ask = (question: AssistantRequest) => assistant.request(question, { owner: true });
    switch (request.type) {
      case "assistant.info": return ask({ op: "info" });
      case "assistant.preview": return ask({ op: "load" });
      case "assistant.document.get": return ask({ op: "document_get", document: request.params.document });
      case "assistant.document.set": {
        const { operationId, document, text, baseRevision } = request.params;
        return this.operationLedger.run(operationId, request.type, request.params, () => ask({ op: "document_set", document, text, baseRevision }));
      }
      case "assistant.search": return ask({ op: "search", ...request.params });
      case "assistant.context": return ask({ op: "context", ...request.params });
      case "assistant.memory.list": return ask({ op: "memory_list", ...request.params });
      case "assistant.memory.get": return ask({ op: "memory_get", id: request.params.id });
      case "assistant.memory.add": {
        const { operationId, ...add } = request.params;
        return this.operationLedger.run(operationId, request.type, request.params, () => ask({ op: "memory_add", ...add }));
      }
      case "assistant.memory.update": {
        const { operationId, ...update } = request.params;
        return this.operationLedger.run(operationId, request.type, request.params, () => ask({ op: "memory_update", ...update }));
      }
      case "assistant.timeline.list": return ask({ op: "timeline_list", ...request.params });
      case "assistant.timeline.get": return ask({ op: "timeline_get", id: request.params.id });
      case "assistant.timeline.update": {
        const { operationId, ...update } = request.params;
        return this.operationLedger.run(operationId, request.type, request.params, () => ask({ op: "timeline_update", ...update }));
      }
      case "assistant.settings.get": return ask({ op: "settings_get" });
      case "assistant.settings.set": {
        const { operationId, ...settings } = request.params;
        return this.operationLedger.run(operationId, request.type, request.params, async () => {
          const id = settings.memorySource?.id;
          if (id && !this.registry.assistantInputs().includes(id)) {
            throw new ProtocolValidationError("invalid_request", "没有找到这位助手。请从已注册的助手中选择。");
          }
          // A selection waiting for the memory service to restart must not enable
          // a Work that was removed while it waited, after the startup sync.
          const pending = id && id !== DEFAULT_ASSISTANT_KEY ? new AbortController() : undefined;
          const unsubscribe = pending && this.registry.onCatalogRecordsRemoved(ids => { if (ids.includes(id!)) pending.abort(); });
          try {
            const saved = await assistant.request({ op: "settings_set", ...settings }, { owner: true }, pending?.signal);
            if (settings.displayName !== undefined && saved.displayName !== undefined) this.registry.setAssistantDisplayName(saved.displayName);
            return saved;
          } catch (error) {
            if (pending?.signal.aborted) throw new ProtocolValidationError("invalid_request", "这位助手已从列表移除。请重新打开设置，选择当前的助手。");
            throw error;
          } finally { unsubscribe?.(); }
        });
      }
      case "assistant.reorganize": {
        const { operationId, extractionModel } = request.params;
        return this.operationLedger.run(operationId, request.type, request.params, () => ask({ op: "reorganize", extractionModel }));
      }
    }
  }

  private async streamConversationImage(request: Extract<ControlRequest, { type: "conversation.image" }>, socket: Socket): Promise<void> {
    const { instanceId, contentRef } = request.params;
    const instance = this.registry.get(instanceId);
    let ready = false;
    const write = async (frame: unknown): Promise<void> => {
      const outcome = writeEnvelope(socket, frame);
      if (outcome === "backpressured") {
        if (!await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) throw new Error("Conversation image client stopped draining");
      } else if (outcome !== "written") throw new Error("Conversation image connection closed");
    };
    try {
      const image = await instance.getConversationImage(contentRef);
      if (image.contentRef !== contentRef || image.sizeBytes < 1 || image.sizeBytes > MAX_IMAGE_BYTES) {
        throw new Error("Conversation image metadata does not match the request");
      }
      const bytes = Buffer.from(image.data, "base64");
      if (bytes.byteLength !== image.sizeBytes || bytes.toString("base64") !== image.data
        || createHash("sha256").update(bytes).digest("hex") !== image.sha256) {
        throw new Error("Conversation image verification failed");
      }
      await write({
        kind: "conversation_image_ready", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
        instanceId, contentRef, mimeType: image.mimeType, sizeBytes: image.sizeBytes, sha256: image.sha256,
      });
      ready = true;
      let index = 0;
      for (let offset = 0; offset < bytes.byteLength; offset += MAX_CONVERSATION_IMAGE_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + MAX_CONVERSATION_IMAGE_CHUNK_BYTES));
        await write({
          kind: "conversation_image_chunk", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
          instanceId, contentRef, index, data: chunk.toString("base64"),
        });
        index += 1;
      }
      await write({
        kind: "conversation_image_complete", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
        instanceId, contentRef, chunks: index, sizeBytes: image.sizeBytes, sha256: image.sha256,
      });
      if (!socket.destroyed && !socket.writableEnded) socket.end();
    } catch (error) {
      if (ready && !socket.destroyed && !socket.writableEnded) {
        endRawEnvelope(socket, {
          kind: "conversation_image_error", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
          instanceId, contentRef,
          error: { code: "image_unavailable", message: "This conversation image could not be read completely. Reload the conversation and try again." },
        });
        return;
      }
      throw error;
    }
  }

  private async streamWorkspaceFile(request: Extract<ControlRequest, { type: "workspace.file.read" }>, socket: Socket): Promise<void> {
    const { instanceId, path } = request.params;
    const opened = await this.activeWorkspace(instanceId).openFile(path);
    let ready = false;
    try {
      const readiness = writeEnvelope(socket, {
        kind: "workspace_file_read_ready", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
        instanceId, path, entry: opened.entry,
      });
      if (readiness === "backpressured") {
        if (!await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) { socket.destroy(); return; }
      } else if (readiness !== "written") { socket.destroy(); return; }
      ready = true;
      const result = await transferSourceFile({
        handle: opened.handle,
        onChunk: async (chunk, index) => {
          const outcome = writeEnvelope(socket, {
            kind: "workspace_file_read_chunk", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
            instanceId, path, index, data: chunk.toString("base64"),
          });
          if (outcome === "backpressured") {
            if (!await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) throw new SourceFileTransferError("unavailable");
          } else if (outcome !== "written") throw new SourceFileTransferError("unavailable");
        },
      });
      if (socket.destroyed || socket.writableEnded) return;
      const outcome = writeEnvelope(socket, {
        kind: "workspace_file_read_complete", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
        instanceId, path, ...result,
      });
      if (outcome === "backpressured" && !await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) { socket.destroy(); return; }
      if (!socket.destroyed && !socket.writableEnded) socket.end();
    } catch (error) {
      if (ready && !socket.destroyed && !socket.writableEnded) {
        const tooLarge = error instanceof SourceFileTransferError && error.reason === "too_large";
        endRawEnvelope(socket, {
          kind: "workspace_file_read_error", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
          instanceId, path,
          error: tooLarge
            ? { code: "workspace_file_too_large", message: "This file grew beyond 100 MiB while it was being read. Use a smaller file and try again." }
            : { code: "workspace_entry_unavailable", message: "This file could not be read completely. Refresh the folder and try again." },
        });
        return;
      }
      throw error;
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  private async streamDeliverableDownload(request: Extract<ControlRequest, { type: "deliverable.download" }>, socket: Socket): Promise<void> {
    const { instanceId, deliveryRef } = request.params;
    const opened = await this.registry.get(instanceId).openDeliverable(deliveryRef);
    let ready = false;
    try {
      const readiness = writeEnvelope(socket, {
        kind: "deliverable_download_ready", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
        instanceId, deliveryRef, deliverable: opened.dto,
      });
      if (readiness === "backpressured") {
        if (!await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) { socket.destroy(); return; }
      } else if (readiness !== "written") { socket.destroy(); return; }
      ready = true;
      const result = await transferSourceFile({
        handle: opened.handle,
        expectedSizeBytes: opened.dto.sizeBytes,
        verify: opened.verify,
        onChunk: async (chunk, index) => {
          const outcome = writeEnvelope(socket, {
            kind: "deliverable_download_chunk", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
            instanceId, deliveryRef, index, data: chunk.toString("base64"),
          });
          if (outcome === "backpressured") {
            if (!await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) throw new SourceFileTransferError("unavailable");
          } else if (outcome !== "written") throw new SourceFileTransferError("unavailable");
        },
      });
      if (socket.destroyed || socket.writableEnded) return;
      const complete = {
        kind: "deliverable_download_complete", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
        instanceId, deliveryRef, ...result,
      };
      const outcome = writeEnvelope(socket, complete);
      if (outcome === "backpressured" && !await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) { socket.destroy(); return; }
      if (!socket.destroyed && !socket.writableEnded) socket.end();
    } catch {
      if (ready && !socket.destroyed && !socket.writableEnded) {
        endRawEnvelope(socket, {
          kind: "deliverable_download_error", version: 2, requestId: request.requestId, hostEpoch: this.hostEpoch,
          instanceId, deliveryRef,
          error: { code: "file_unavailable", message: "This file is no longer available. Ask the Agent to deliver it again." },
        });
        return;
      }
      throw new DeliverableUnavailableError();
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  private async sendTreeSuccessAndEnd(socket: Socket, requestId: string, result: unknown): Promise<void> {
    if (socket.destroyed || socket.writableEnded) return;
    let bytes: Buffer;
    try { bytes = Buffer.from(JSON.stringify(successResponse(requestId, this.hostEpoch, this.projectResult(result))), "utf8"); }
    catch { this.sendErrorAndEnd(socket, "invalid_response", "Session tree could not be encoded", requestId); return; }
    if (bytes.byteLength > MAX_DOCK_TRANSFER_BYTES) {
      this.sendErrorAndEnd(socket, "response_too_large", "Session tree exceeds the transport safety bound", requestId);
      return;
    }
    const count = Math.max(1, Math.ceil(bytes.byteLength / MAX_RESPONSE_TRANSFER_CHUNK_BYTES));
    for (let index = 0; index < count; index += 1) {
      const data = bytes.subarray(index * MAX_RESPONSE_TRANSFER_CHUNK_BYTES, Math.min(bytes.byteLength, (index + 1) * MAX_RESPONSE_TRANSFER_CHUNK_BYTES)).toString("base64");
      const outcome = writeEnvelope(socket, { kind: "response_transfer", version: 2, requestId, hostEpoch: this.hostEpoch, index, count, data });
      if (outcome === "backpressured") {
        if (!await waitForSocketDrain(socket, SOCKET_DRAIN_TIMEOUT_MS)) { socket.destroy(); return; }
      } else if (outcome !== "written") {
        socket.destroy();
        return;
      }
    }
    if (!socket.destroyed && !socket.writableEnded) socket.end();
  }

  private projectResult<T>(result: T): T { return resultWithDefaultHostId(result, this.instanceManager.mainHostId()) as T; }
  private sendSuccessAndEnd<T>(socket: Socket, requestId: string, result: T, bound?: (projected: T) => unknown): void {
    if (socket.destroyed || socket.writableEnded) return;
    // Size pages after adding Host identity; nothing may enlarge them after budgeting.
    const projected = this.projectResult(result);
    const outcome = endEnvelope(socket, successResponse(requestId, this.hostEpoch, bound ? bound(projected) : projected));
    if (outcome === "too_large") this.sendErrorAndEnd(socket, "response_too_large", "Control response exceeds the JSONL record limit", requestId);
  }
  private sendErrorAndEnd(socket: Socket, code: string, message: string, requestId: string, details?: JsonObject, retryable = false): void {
    if (socket.destroyed || socket.writableEnded) return;
    const response: ControlResponse = { kind: "response", version: 2, requestId, hostEpoch: this.hostEpoch, ok: false,
      error: { code, message: truncateMessage(message), retryable, ...(details === undefined ? {} : { details }) } };
    if (endEnvelope(socket, response) === "too_large") socket.destroy();
    // A paused request can have unread bytes after it (e.g. an early service upload).
    // Once rejected, flush the error and close instead of waiting for an EOF we won't read.
    else if (socket instanceof Socket && socket.isPaused()) socket.destroySoon();
  }
  private sendHelloError(socket:Socket,requestId:string,code:HelloError["error"]["code"],message:string,details:{hostVersions?:number[];missing?:string[];retryAfterMs?:number}={}):void { if(socket.destroyed||socket.writableEnded)return;const envelope:HelloError={kind:"hello_error",requestId,error:{code,message:truncateMessage(message),...details}};try{socket.end(encodeJsonLine(envelope));}catch{socket.destroy();} }
}

function mutationOperationId(request: ControlRequest): string | undefined {
  if (controlRequestDescriptor(request.type).effect !== "command") return undefined;
  const operationId = "operationId" in request.params ? request.params.operationId : undefined;
  return typeof operationId === "string" ? operationId : undefined;
}

function successResponse(requestId:string,hostEpoch:string,result:unknown):ControlResponse { return {kind:"response",version:2,requestId,hostEpoch,ok:true,result}; }
function createBoundedHistoryResult(source:HistoryResult,requestId:string,hostEpoch:string):HistoryResult {
  let entries=source.entries;
  let slimmed=false;
  while(entries.length>0){
    const hasEarlier=source.hasEarlier||entries.length<source.entries.length;
    const candidate:HistoryResult={historyRevision:source.historyRevision,entries,hasEarlier,...(hasEarlier&&entries[0]?{nextBeforeEntryId:entries[0].entryId}:{}),instance:source.instance};
    if(encodedSize(successResponse(requestId,hostEpoch,candidate))<=MAX_CONTROL_LINE_BYTES)return candidate;
    const reduced=dropOldestSemanticHistoryRange(entries);
    if(reduced.length>0){entries=reduced;continue;}
    if(!slimmed){entries=entries.map(slimSemanticHistoryEntry);slimmed=true;continue;}
    throw new Error("A complete conversation section is too large to return in one history page");
  }
  return {historyRevision:source.historyRevision,entries:[],hasEarlier:false,instance:source.instance};
}
function createBoundedReadResult(projection:AttachProjection,requestId:string,audience:EventAudience):InstanceReadResult {
  const source=projection.page;
  let events=source.events.filter((event)=>!eventHiddenFromStream(event,audience));
  let truncated=source.truncated;
  let history=projection.recentHistory;
  let historyTruncated=projection.historyTruncated;
  let historySlimmed=false;
  if(events.length>MAX_REPLAY_EVENTS){events=events.slice(-MAX_REPLAY_EVENTS);truncated=true;}
  let earliest=events.length>0&&truncated?{...source.earliest,sequence:events[0]!.sequence}:source.earliest;
  while(true){
    const page={events,earliest,latest:source.latest,truncated,epochChanged:projection.epochChanged,generationChanged:projection.generationChanged};
    const result:InstanceReadResult={instance:projection.instance,page,recentHistory:history,historyRevision:projection.historyRevision,historyTruncated,pendingMessages:projection.pendingMessages};
    const hostEpoch=projection.instance.ownerHostEpoch??source.latest.hostEpoch;
    if(encodedSize(successResponse(requestId,hostEpoch,result))<=MAX_CONTROL_LINE_BYTES)return result;
    if(history.length>0){
      const reduced=dropOldestSemanticHistoryRange(history);
      if(reduced.length>0){history=reduced;historyTruncated=true;continue;}
      if(!historySlimmed){history=history.map(slimSemanticHistoryEntry);historyTruncated=true;historySlimmed=true;continue;}
      history=[];historyTruncated=true;continue;
    }
    if(events.length>0){events=events.slice(1);truncated=true;earliest={...source.latest,sequence:events[0]?.sequence??source.latest.sequence};continue;}
    return result;
  }
}
function createBoundedFollowResult(projection:AttachProjection,requestId:string,audience:EventAudience):FollowResult {
  const source=projection.page;
  let events=source.events.filter((event)=>!eventHiddenFromStream(event,audience));
  let truncated=source.truncated;
  if(events.length>MAX_REPLAY_EVENTS){events=events.slice(-MAX_REPLAY_EVENTS);truncated=true;}
  let earliest=events.length>0&&truncated?{...source.earliest,sequence:events[0]!.sequence}:source.earliest;
  while(true){
    const result:FollowResult={page:{events,earliest,latest:source.latest,truncated,epochChanged:projection.epochChanged,generationChanged:projection.generationChanged}};
    if(encodedSize(successResponse(requestId,source.latest.hostEpoch,result))<=MAX_CONTROL_LINE_BYTES)return result;
    if(events.length===0)return result;
    events=events.slice(1);truncated=true;earliest={...source.latest,sequence:events[0]?.sequence??source.latest.sequence};
  }
}
function isControllerDirective(value: unknown): value is Extract<DockEvent, { type: "extension.title_set" | "extension.editor_text_set" }> {
  if (value === null || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return type === "extension.title_set" || type === "extension.editor_text_set";
}

function isControllerTargetedEvent(value: unknown): value is Extract<DockEvent, { type: "interaction.requested" | "extension.title_set" | "extension.editor_text_set" }> {
  if (value === null || typeof value !== "object") return false;
  return (value as { type?: unknown }).type === "interaction.requested" || isControllerDirective(value);
}

/**
 * Who receives questions and editor/title directives: a read or follow that asked for
 * shared interactions receives all of them; an ordinary observer receives none; the
 * operator connection receives the ones published while it held the lease. Every other
 * event reaches every stream.
 */
type EventAudience = "observer" | "shared" | { controllerId: string };

function streamAudience(request: Extract<ControlRequest, { type: "instance.read" | "instance.follow" }>): EventAudience {
  return request.params.interactions === "shared" ? "shared" : "observer";
}

function eventHiddenFromStream(event: DockEvent, audience: EventAudience): boolean {
  if (!isControllerTargetedEvent(event) || audience === "shared") return false;
  return audience === "observer" || event.data.controllerId !== audience.controllerId;
}

function controlEventEnvelope(requestId:string,hostEpoch:string,event:DockEvent,audience:EventAudience):ControlEventEnvelope|undefined {
  if (eventHiddenFromStream(event, audience)) return undefined;
  return {kind:"event",version:2,requestId,hostEpoch,event};
}

function eventFrameSize(requestId:string,hostEpoch:string,event:DockEvent,audience:EventAudience):number {
  const envelope=controlEventEnvelope(requestId,hostEpoch,event,audience);
  return envelope===undefined?0:encodedSize(envelope);
}

function writeEvent(socket:Socket,requestId:string,hostEpoch:string,event:DockEvent,audience:EventAudience):WriteOutcome {
  const envelope=controlEventEnvelope(requestId,hostEpoch,event,audience);
  return envelope===undefined?"written":writeEnvelope(socket,envelope);
}

function writeEnvelope(socket: Socket, envelope: unknown): WriteOutcome {
  if (socket.destroyed || socket.writableEnded) return "failed";
  let encoded: string;
  try {
    encoded = `${encodeRoutedRecord(envelope)}\n`;
  } catch {
    socket.destroy();
    return "failed";
  }
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > MAX_CONTROL_LINE_BYTES) return "too_large";
  try {
    return socket.write(encoded) ? "written" : "backpressured";
  } catch {
    socket.destroy();
    return "failed";
  }
}

function endRawEnvelope(socket: Socket, envelope: unknown): WriteOutcome {
  if (socket.destroyed || socket.writableEnded) return "failed";
  let encoded: string;
  try { encoded = encodeJsonLine(envelope); } catch { socket.destroy(); return "failed"; }
  if (Buffer.byteLength(encoded, "utf8") > MAX_CONTROL_LINE_BYTES) return "too_large";
  try { socket.end(encoded); return "written"; } catch { socket.destroy(); return "failed"; }
}

function endEnvelope(socket: Socket, envelope: ControlResponse): WriteOutcome {
  if (socket.destroyed || socket.writableEnded) return "failed";
  let encoded: string;
  try {
    encoded = encodeJsonLine(envelope);
  } catch {
    socket.destroy();
    return "failed";
  }
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > MAX_CONTROL_LINE_BYTES) return "too_large";
  try {
    socket.end(encoded);
    return "written";
  } catch {
    socket.destroy();
    return "failed";
  }
}

function waitForSocketDrain(socket: Socket, timeoutMs: number | undefined): Promise<boolean> {
  if (socket.destroyed || socket.writableEnded) return Promise.resolve(false);
  if (!socket.writableNeedDrain) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (drained: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.off("drain", onDrain);
      socket.off("close", onClose);
      socket.off("error", onClose);
      resolve(drained);
    };
    const onDrain = (): void => finish(true);
    const onClose = (): void => finish(false);
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => finish(false), timeoutMs);
    timeout?.unref();
    socket.once("drain", onDrain);
    socket.once("close", onClose);
    socket.once("error", onClose);
  });
}

function encodedSize(value: unknown): number {
  try {
    return Buffer.byteLength(encodeJsonLine(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function mapControlError(error: unknown): { code: string; message: string; retryable?: boolean; details?: JsonObject } {
  if (error instanceof CatalogEffectUnknownError) {
    return { code: "effect_unknown", message: error.message, details: { operationId: error.context.operationId ?? "runtime-internal", queryHint: error.queryHint } };
  }
  if (error instanceof RuntimeEffectUnknownError || error instanceof MachineMutationEffectUnknownError) {
    return { code: "effect_unknown", message: error.message, details: { operationId: error.operationId, queryHint: error.queryHint } };
  }
  if (error instanceof AgentQueryTimeoutError) return { code: "query_timeout", message: error.message, retryable: true };
  if (error instanceof AgentUnavailableBeforeEffectError) {
    return { code: "runtime_unavailable", message: error.message };
  }
  if (error instanceof AgentCompactionKnownFailureError) {
    const code = error.reason === "nothing_to_compact" || error.reason === "already_compacted"
      ? "compaction_not_needed"
      : error.reason === "cancelled" ? "compaction_cancelled" : "compaction_failed";
    return { code, message: error.message };
  }
  if (error instanceof CatalogWriteError) return { code: "catalog_write_failed", message: error.message };
  if (error instanceof CatalogCorruptError) return { code: "catalog_corrupt", message: error.message, details: { scope: "catalog", path: error.path } };
  if (error instanceof MutationFaultedError) return { code: "mutation_faulted", message: error.message };
  if (error instanceof ProjectTrustRequiredError) {
    return { code: error.code, message: error.message, retryable: error.retryable, details: error.details };
  }
  if (error instanceof ProjectTrustChallengeError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof AttachmentNotFoundError) return { code: error.code, message: error.message };
  if (error instanceof AttachmentIntegrityError) return { code: error.code, message: error.message };
  if (error instanceof AttachmentUnavailableError) return { code: error.code, message: error.message };
  if (error instanceof ModelVisibilityError) return { code: error.code, message: error.message, retryable: error.retryable };
  if (error instanceof AssistantError) return { code: error.code, message: error.message, ...(error.code === "assistant_unavailable" || error.code === "assistant_busy" ? { retryable: true } : {}) };
  if (error instanceof RoutedControlError) return { code: error.code, message: error.message, retryable: error.retryable, ...(error.details === undefined ? {} : { details: error.details }) };
  if (error instanceof ProtocolValidationError) return { code: error.code, message: error.message };
  if (error instanceof WorkspaceBrowseError) return { code: error.code, message: error.message, retryable: error.retryable };
  if (error instanceof InstanceWorkspaceError) return { code: error.code, message: error.message, retryable: error.retryable };
  if (error instanceof CatalogListCursorStaleError) return { code: "cursor_stale", message: error.message, retryable: true };
  if (error instanceof InstanceNotFoundError) return { code: "not_found", message: error.message };
  if (error instanceof InstanceForgetRejectedError) return { code: "instance_not_terminal", message: error.message };
  if (error instanceof InstanceNotReopenableError) return { code: "instance_not_reopenable", message: error.message };
  if (error instanceof InstanceUnavailableError) {
    const code = error.lifecycle === "host_lost" ? "instance_host_lost"
      : error.lifecycle === "runtime_error" ? "instance_runtime_error"
        : "instance_not_active";
    return { code, message: error.message };
  }
  if (error instanceof CatalogOperationRecordedError) return { code: "operation_conflict", message: error.message };
  if (error instanceof InvalidHistoryCursorError) return { code: "invalid_cursor", message: error.message };
  if (error instanceof AgentConversationCursorError) return { code: "invalid_cursor", message: error.message };
  if (error instanceof PublishedFileUnavailableError) return { code: error.code, message: error.message };
  if (error instanceof ResourceContentError) return { code: "resource_unavailable", message: error.message };
  if (error instanceof DeliverableUnavailableError) return { code: error.code, message: error.message };
  if (error instanceof StaleRuntimeGenerationError) return { code: "stale_runtime_generation", message: error.message, details: { expectedRuntimeGeneration: error.expected, actualRuntimeGeneration: error.actual } };
  if (error instanceof AgentInvalidTreeTargetError) return { code: "invalid_tree_target", message: error.message };
  if (error instanceof InteractionNotFoundError) return { code: error.code, message: error.message };
  if (error instanceof InteractionExpiredError) return { code: error.code, message: error.message };
  if (error instanceof InteractionWrongLeaseError) return { code: error.code, message: error.message };
  if (error instanceof InteractionInvalidResponseError) return { code: error.code, message: error.message };
  if (error instanceof InstanceNotActiveError) return { code: "instance_not_active", message: error.message };
  if (error instanceof InvalidDeliveryModeError) return { code: "invalid_delivery", message: error.message };
  if (error instanceof QueueCapacityError) return { code: "queue_capacity", message: error.message };
  if (error instanceof InstanceAdmissionPendingError) return { code: "admission_pending", message: error.message };
  if (error instanceof InstanceBusyError) return { code: "instance_busy", message: error.message };
  if (error instanceof AgentPersistentUnsupportedError) return { code: "persistent_unsupported", message: error.message };
  if (error instanceof AgentModelNotFoundError) return { code: "model_not_found", message: error.message };
  if (error instanceof AgentUnknownToolError) return { code: "unknown_tool", message: error.message };
  if (error instanceof AgentInvalidSettingValueError) return { code: "settings_invalid", message: error.message };
  if (error instanceof AgentSettingsWriteError) return { code: "settings_write_failed", message: error.message };
  if (error instanceof OperationConflictError) return { code: "operation_conflict", message: error.message };
  if (error instanceof OperationReceiptExpiredError) {
    return { code: "operation_receipt_expired", message: error.message, details: { operationId: error.operationId, queryHint: "Query current state; do not retry this operation ID" } };
  }
  if (error instanceof SyntaxError) return { code: "invalid_json", message: "Request is not valid JSON" };
  if (error instanceof JsonLineError) {
    return {
      code: error.code === "record_too_large" ? "request_too_large" : "invalid_jsonl",
      message: error.message,
    };
  }
  return {
    code: "request_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

function extractRequestId(line: string): string {
  try {
    const value = JSON.parse(line) as { requestId?: unknown };
    return typeof value.requestId === "string" ? value.requestId : "unknown";
  } catch {
    return "unknown";
  }
}

function truncateMessage(message: string): string {
  const sanitized = message.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
  return sanitized.length <= 2_000 ? sanitized : `${sanitized.slice(0, 2_000)}…`;
}

async function ensurePrivateSocketDirectory(socketPath: string): Promise<void> {
  const directory = dirname(socketPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory()) throw new Error(`Socket parent is not a directory: ${directory}`);
  const getuid = process.getuid;
  if (typeof getuid !== "function") throw new Error("Unix socket host requires a platform with user IDs");
  if (info.uid !== getuid()) throw new Error(`Socket parent is not owned by the current user: ${directory}`);
  if ((info.mode & 0o077) !== 0) {
    throw new Error(`Socket parent must not grant group/other access: ${directory}`);
  }
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  const info = await lstatIfPresent(socketPath);
  if (!info) return;
  if (!info.isSocket()) throw new Error(`Refusing to replace non-socket path: ${socketPath}`);
  const identity = identityOf(info);
  const probe = await probeSocket(socketPath);
  if (probe === "active") throw new Error(`Alu Dock host is already listening: ${socketPath}`);
  if (probe === "indeterminate") throw new Error(`Cannot safely determine whether socket is stale: ${socketPath}`);

  const current = await lstatIfPresent(socketPath);
  if (!current) return;
  if (!sameIdentity(identity, identityOf(current))) {
    throw new Error(`Socket path changed while checking staleness: ${socketPath}`);
  }
  await unlink(socketPath);
}

async function probeSocket(socketPath: string): Promise<SocketProbe> {
  return new Promise<SocketProbe>((resolveProbe) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (result: SocketProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolveProbe(result);
    };
    const timeout = setTimeout(() => finish("indeterminate"), 250);
    socket.once("connect", () => finish("active"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "stale" : "indeterminate");
    });
  });
}

async function listen(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolveStart, rejectStart) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectStart(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveStart();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    if (isWindowsNamedPipeEndpoint(socketPath)) server.listen({ path: socketPath, readableAll: false, writableAll: false });
    else server.listen(socketPath);
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

async function assertPrivateSocket(socketPath: string, expected: SocketIdentity): Promise<void> {
  const info = await lstat(socketPath);
  if (!info.isSocket() || !sameIdentity(expected, identityOf(info))) {
    throw new Error(`Socket path changed during startup: ${socketPath}`);
  }
  if ((info.mode & 0o777) !== 0o600) {
    throw new Error(`Socket permissions are not private: ${socketPath}`);
  }
}

async function readSocketIdentity(socketPath: string): Promise<SocketIdentity> {
  const info = await lstat(socketPath);
  if (!info.isSocket()) throw new Error(`Listening path is not a socket: ${socketPath}`);
  return identityOf(info);
}

async function removeSocketIfOwned(socketPath: string, expected: SocketIdentity): Promise<void> {
  const info = await lstatIfPresent(socketPath);
  if (!info || !sameIdentity(expected, identityOf(info))) return;
  await unlink(socketPath);
}

async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function identityOf(info: Stats): SocketIdentity {
  return { dev: info.dev, ino: info.ino };
}

function sameIdentity(left: SocketIdentity, right: SocketIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

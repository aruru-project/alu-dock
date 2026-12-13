import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import {
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { projectWorkExecutor } from "../control/catalog-reconcile.js";
import type { InstanceFactoryInput } from "../control/dock-registry.js";
import { ProjectTrustCoordinator } from "../control/project-trust.js";
import { MAX_HISTORY_ITEMS } from "../control/protocol.js";
import type { AgentHistoryEntry } from "../core/agent-worker.js";
import { childTaskOperation, type DockToolsHostPort } from "../core/dock-tools.js";
import { ExtensionUiBroker } from "../core/extension-ui-broker.js";
import type { InstanceAttachmentHostPort } from "../core/instance-attachments.js";
import { ManagedInstance } from "../core/managed-instance.js";
import { AgentWorkerConnection, type CreateAgentWorkerConnectionOptions } from "../worker/agent-worker-connection.js";
import type { PiWorkerInitOptions } from "./pi-worker-launch.js";

/** The Registry supplies the Work's identity and grants. Standalone callers may omit them. */
export interface CreatePiInstanceOptions extends Partial<InstanceFactoryInput>, Pick<CreateAgentWorkerConnectionOptions,
  "modelHostPort" | "assistantHostPort" | "workerIncidentRecorder" | "workerTimeouts" | "workerEnvironment" | "workerEntry" | "onWorkerSpawn"
> {
  cwd: string;
  projectTrusted: boolean;
  agentDir?: string;
  sessionDir?: string;
}

function workerInit(options: CreatePiInstanceOptions): PiWorkerInitOptions {
  const { agentDir, sessionDir, sessionFile, name, child, creationOperationId } = options;
  const common = {
    cwd: resolve(options.cwd),
    agentDir: resolve(agentDir ?? getAgentDir()),
    sessionDir: sessionDir === undefined ? undefined : resolve(sessionDir),
    sessionFile: sessionFile === undefined ? undefined : resolve(sessionFile),
    workerConfig: options.workerConfig,
    workRecovery: options.workRecovery,
  };
  // Main names the resident even when adopting a conversation from an older installation.
  if (options.assistant === true) return { ...common, mode: "assistant", initialName: name };
  return {
    ...common,
    mode: "coding",
    projectTrusted: options.projectTrusted,
    child: child?.role,
    taskOperationId: child && creationOperationId ? childTaskOperation(creationOperationId) : undefined,
    allowedTools: child?.allowedTools,
    parentConversation: options.parentConversation,
    forkFrom: options.forkFrom,
    initialName: sessionFile === undefined || options.parentConversation ? name : undefined,
  };
}

/** Start one independent Worker and attach its session to the Host's Work. */
export async function createPiInstance(options: CreatePiInstanceOptions): Promise<ManagedInstance> {
  const init = workerInit(options);
  const assistant = init.mode === "assistant";
  const instanceId = options.id ?? randomUUID();
  const hostEpoch = options.hostEpoch ?? randomUUID();
  const extensionUiBroker = new ExtensionUiBroker();
  const dockToolsEnabled = options.dockToolsEnabled ?? options.dockToolsHostPort !== undefined;
  const created = await AgentWorkerConnection.create({
    identity: {
      hostEpoch,
      instanceId,
      runtimeGeneration: options.initialRuntimeGeneration ?? 1,
    },
    init,
    extensionUiBroker,
    dockToolsHostPort: options.dockToolsHostPort ?? unavailableDockToolsHostPort,
    attachmentHostPort: options.attachmentHostPort ?? unavailableAttachmentHostPort,
    initialDockToolsEnabled: dockToolsEnabled,
    modelHostPort: options.modelHostPort,
    assistantHostPort: assistant ? options.assistantHostPort : undefined,
    workName: options.name,
    workerIncidentRecorder: options.workerIncidentRecorder,
    workerTimeouts: options.workerTimeouts,
    workerEnvironment: options.workerEnvironment,
    workerEntry: options.workerEntry,
    onWorkerSpawn: options.onWorkerSpawn,
  });
  const runtime = created.session;
  try {
    if (options.modelSpeed !== undefined) {
      await runtime.invoke({ kind: "request", version: 2, requestId: randomUUID(), type: "settings.update",
        params: { instanceId, operationId: randomUUID(), update: { key: "modelSpeed", value: { tier: options.modelSpeed.tier, scope: "work" } } } });
    }
    const modelState = runtime.state().modelState;
    const initialHistory = await runtime.invoke({
      kind: "request", version: 2, requestId: randomUUID(), type: "session.history",
      params: { instanceId, limit: MAX_HISTORY_ITEMS },
    }) as AgentHistoryEntry[];
    const instance = new ManagedInstance({
      id: instanceId,
      creationOperationId: options.creationOperationId,
      parentId: assistant ? undefined : options.child?.parentId,
      modelSpeed: options.modelSpeed,
      projectTrusted: !assistant && init.projectTrusted,
      hostEpoch,
      key: options.key,
      name: options.reopenedFrom ? created.persistedName : options.name ?? created.persistedName,
      cwd: init.cwd,
      session: runtime,
      executor: {
        ...projectWorkExecutor(assistant),
        model: modelState.model,
        thinkingLevel: modelState.thinkingLevel,
      },
      initialRuntimeGeneration: options.initialRuntimeGeneration,
      createdAt: options.createdAt,
      reopenedFrom: options.reopenedFrom,
      extensionUiBroker,
      initialHistory,
      dockToolsEnabled,
      workerConfig: init.workerConfig,
      assistant: assistant ? true : undefined,
    });
    await runtime.control({ type: "activate" });
    instance.synchronizeModelState();
    for (const diagnostic of created.diagnostics) instance.recordExtensionError(diagnostic);
    if (created.modelFallbackMessage) instance.recordExtensionError(created.modelFallbackMessage);
    if (created.recoveredChildReceipts) options.onRecoveredChildReceipts?.(created.recoveredChildReceipts);
    return instance;
  } catch (error) {
    await runtime.dispose().catch(() => {});
    throw error;
  }
}

const unavailableAttachmentHostPort: InstanceAttachmentHostPort = {
  accessAttachments: async (_sourceInstanceId, request) => {
    if (request.type === "list") return { type: "list", attachments: [], total: 0, truncated: false };
    throw new Error("Dock attachments require a managed Registry instance");
  },
};

const unavailableDockToolsHostPort: DockToolsHostPort = {
  dockToolsEnabled: () => false,
  configureDockTools: async () => { throw new Error("Dock tools require a managed Registry instance"); },
  invokeDockTool: async () => { throw new Error("Dock tools require a managed Registry instance"); },
  attachObservationSink: () => () => {},
};

export { resolvePiReopenTarget } from "./pi-session-target.js";

/** Production trust coordinator. Importing this module remains confined to the long-lived server path. */
export function createPiProjectTrustCoordinator(agentDir = resolve(getAgentDir())): ProjectTrustCoordinator {
  const trustStore = new ProjectTrustStore(agentDir);
  return new ProjectTrustCoordinator({
    requiresTrust: (cwd) => hasTrustRequiringProjectResources(cwd),
    savedDecision: (cwd) => trustStore.get(cwd),
    defaultDecision: (cwd) => SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust(),
    remember: (cwd, trusted) => trustStore.set(cwd, trusted),
  });
}

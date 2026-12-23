import { join, resolve } from "node:path";

import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { AgentWorkerState } from "../core/agent-worker.js";
import { mainModelOwner } from "../model-service/owner.js";
import { ModelSpeedRuntime } from "../worker/model-speed-runtime.js";
import type { UiCapability } from "../worker/worker-protocol.js";
import { runAgentWorker, type WorkerAgent, type WorkerHost } from "../worker/worker-shell.js";
import { DockToolsBridge } from "./dock-tools-extension.js";
import type { PiAgentAdapter } from "./pi-agent-adapter.js";
import { enterPiWorkerRuntime } from "./pi-runtime-environment.js";
import { isDurableSessionFile, openValidatedPiSession } from "./pi-session-target.js";
import type { PiWorkerInitOptions } from "./pi-worker-launch.js";
import { piModelInputs } from "./pi-model-capabilities.js";
import { WorkMessageReceipts } from "./work-message-receipts.js";
import { WorkerExtensionUiEndpoint } from "./worker-extension-ui.js";

if (process.env.ALU_DOCK_PI_WORKER === "1" && typeof process.send === "function") {
  void runAgentWorker(createPiWorkerAgent).catch((error) => {
    try { process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); } catch {}
    process.exit(1);
  });
}

export interface PiWorkerModels {
  modelSpeed: ModelSpeedRuntime;
  createModelRuntime(): Promise<ModelRuntime>;
}

async function createPiWorkerAgent(init: PiWorkerInitOptions, host: WorkerHost): Promise<WorkerAgent> {
  // Main owns model configuration and credentials when present. No local fallback.
  // Replacing a session gets a fresh runtime so extension providers never outlive it.
  const owner = host.models ? mainModelOwner(host.models, ({ speedSupport }) => modelSpeed.configure(speedSupport)) : undefined;
  const modelSpeed = new ModelSpeedRuntime(owner ? () => owner.readConfiguration() : undefined);
  const feed = host.modelCapabilities;
  let resolveInputs = piModelInputs(feed?.current ?? []);
  feed?.subscribe(() => { resolveInputs = piModelInputs(feed.current); });
  const models: PiWorkerModels = {
    modelSpeed,
    createModelRuntime: () => ModelRuntime.create({
      ...(owner ? { owner } : { authPath: join(init.agentDir, "auth.json"), modelsPath: join(init.agentDir, "models.json") }),
      resolveCodexInputs: route => resolveInputs(route),
    }),
  };
  if (init.mode === "assistant") {
    const [{ createAssistantAgent }, { builtinAssistantExtensions }] = await Promise.all([
      import("../assistant-agent/assistant-agent.js"),
      import("../assistant-agent/builtin-extensions.js"),
    ]);
    return createAssistantAgent(init, host, models, builtinAssistantExtensions);
  }

  if (host.assistant) throw new Error("A coding Work cannot run with assistant privileges");
  enterPiWorkerRuntime();
  const { createPiAgentAdapter } = await import("./pi-agent-adapter.js");
  const ui = new WorkerExtensionUiEndpoint(host.call);
  const sessionPath = init.forkFrom ?? init.sessionFile;
  const reopened = sessionPath
    ? await openValidatedPiSession(sessionPath, init.sessionDir ? resolve(init.sessionDir) : undefined, init.cwd, init.forkFrom !== undefined)
    : undefined;
  if (reopened && reopened.cwd !== init.cwd) throw new Error("Pi session working directory changed before worker runtime construction");
  let runtime: PiAgentAdapter;
  const receipts = new WorkMessageReceipts(host.identity.instanceId, () => runtime ? runtime.currentSession().sessionManager : reopened!.manager);
  const dockToolsBridge: DockToolsBridge = new DockToolsBridge(host.dockToolsEnabled(), {
    configure: async (action) => ({ enabled: action === "status" ? dockToolsBridge.enabled : await host.configureDockTools(action === "on") }),
    invoke: host.invokeDockTool,
    wake: () => runtime.currentSession().persistent.wake(),
  }, init.child, receipts);
  const recoveredChildReceipts = reopened && init.workRecovery ? dockToolsBridge.restore(init.workRecovery) : undefined;
  runtime = await createPiAgentAdapter({
    cwd: init.cwd,
    agentDir: init.agentDir,
    ...(init.sessionDir === undefined ? {} : { sessionDir: init.sessionDir }),
    ...(init.workerConfig === undefined ? {} : { workerConfig: init.workerConfig }),
    ...(init.child === undefined ? {} : { child: init.child }),
    ...(init.allowedTools === undefined ? {} : { allowedTools: init.allowedTools }),
    projectTrusted: init.projectTrusted,
    extensionUiBroker: ui,
    extensionUiContextPortFactory: () => ui.createGenerationPort(),
    setProcessCwd: (cwd) => process.chdir(cwd),
    ...(reopened === undefined ? {} : { sessionManager: reopened.manager }),
    ...(init.parentConversation || init.forkFrom ? { newConversationCopy: true } : {}),
    dockToolsBridge,
    ...models,
    ...(host.attachments === undefined ? {} : { dockAttachmentPort: { access: host.attachments } }),
  });
  const unsubscribe = feed?.subscribe(() => runtime.modelCapabilitiesChanged());
  runtime.modelCapabilitiesChanged();
  if (init.initialName !== undefined) runtime.currentSession().setSessionName(init.initialName);
  return {
    dispatch: (request, context, preflight) => {
      const dispatch = (): Promise<unknown> => runtime.dispatch(request, context, preflight);
      if (request.type !== "command.submit") return dispatch();
      if (runtime.classifyInput(request.params.message) === "extension_command") {
        return ui.withCommandNotificationOrigin(request.params.operationId, dispatch);
      }
      if (runtime.isStreaming || context?.type === "defer_to_host") return dispatch();
      const release = dockToolsBridge.holdDelivery();
      return runtime.dispatch(request, context, result => { preflight(result); release(); }).finally(release);
    },
    control: (control) => runtime.control(control),
    hostCall: (capability, args) => dispatchHostUi(ui, capability, args),
    subscribe: (listener) => runtime.subscribe(listener),
    state: () => captureState(runtime, dockToolsBridge),
    dispose: () => { unsubscribe?.(); return runtime.dispose(); },
    diagnostics: runtime.diagnostics,
    recoveredChildReceipts,
    ...(runtime.modelFallbackMessage === undefined ? {} : { modelFallbackMessage: runtime.modelFallbackMessage }),
    get persistedName() { return runtime.currentSession().sessionManager.getSessionName(); },
  };
}

function dispatchHostUi(ui: WorkerExtensionUiEndpoint, capability: UiCapability, args: Record<string, unknown>): unknown {
  switch (capability) {
    case "ui.setToolsExpanded": ui.applyHostToolsExpanded(args.expanded === true); return null;
    case "ui.viewport": ui.setViewport(args.width as number, args.height as number); return null;
    case "ui.reset": ui.resetFromHost(); return null;
    default: throw new Error(`Host cannot invoke child UI capability ${capability}`);
  }
}

function captureState(runtime: PiAgentAdapter, bridge: DockToolsBridge): AgentWorkerState {
  const sessionFile = runtime.sessionFile;
  return {
    sessionId: runtime.sessionId,
    ...(sessionFile === undefined ? {} : { sessionFile }),
    ...(sessionFile !== undefined && isDurableSessionFile(sessionFile) ? { durableSessionFile: sessionFile } : {}),
    isStreaming: runtime.isStreaming,
    ...(runtime.isPreparing ? { isPreparing: true } : {}),
    ...(bridge.hasPendingMail ? { hasPendingMail: true } : {}),
    ...(bridge.workingForParent ? { workingForParent: true } : {}),
    isCompacting: runtime.isCompacting,
    ...(runtime.getGitBranch() === undefined ? {} : { gitBranch: runtime.getGitBranch() }),
    modelState: runtime.getModelState(),
    metrics: runtime.getMetrics(),
    extensionCommands: runtime.getExtensionCommandNames(),
  };
}

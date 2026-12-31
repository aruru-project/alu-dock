import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { AttachmentService } from "../../src/control/attachment-service.js";
import { AttachmentStorageState } from "../../src/control/attachment-storage-state.js";
import { ControlClientError, DockClient } from "../../src/control/dock-client.js";
import { DockHost } from "../../src/control/dock-host.js";
import { DockRegistry } from "../../src/control/dock-registry.js";
import { FileCatalogStore } from "../../src/control/durable-catalog-store.js";
import { ChildModelsStore } from "../../src/control/child-models.js";
import { AssistantChildrenElsewhere } from "../../src/control/assistant-children-elsewhere.js";
import { MachineSettingsState } from "../../src/control/machine-settings-state.js";
import { MainMachineState } from "../../src/control/machine-state.js";
import { MainMachineController } from "../../src/control/machine-transport.js";
import { MainMachineDockToolsAuthority, MainMachineDockToolsPort } from "../../src/control/main-machine-dock-tools.js";
import { ProjectTrustCoordinator } from "../../src/control/project-trust.js";
import { createPiInstance, resolvePiReopenTarget } from "../../src/pi/create-pi-instance.js";
import { createPiModelCatalogReader } from "../../src/pi/pi-model-catalog.js";
import { ModelServiceProcess } from "../../src/model-service/service-process.js";
import { AssistantServiceProcess } from "../../src/assistant/service-process.js";
import type { ExtractionTiming } from "../../src/assistant/extraction.js";
import { isolatedProcessEnvironment } from "./isolated-process-environment.js";
import { PlanGoalProvider, waitFor } from "./plan-goal-provider.js";

interface NativeTeamOptions {
  thinkingLevel?: string;
  /** Run Main's model service, as the installed Host does; its Workers then hold no providers. */
  modelService?: boolean;
  /** Entry seam for a supervised model-service restart that has not become ready yet. */
  modelServiceEntry?: string;
  /** Pi settings merged over the defaults below. */
  settings?: Record<string, unknown>;
  /** The providers' apiKey in models.json; `${NAME}` reads an environment variable. */
  apiKey?: string;
  /** Variables only the model service gets, such as a key no Worker may hold. */
  serviceEnvironment?: Record<string, string>;
  /** Overrides for every process, such as NO_PROXY. */
  environment?: Record<string, string>;
  /** Run Main's assistant service, so Works can be opened as the assistant (card #295). */
  assistant?: boolean;
  /** Use Main's global Dock tools path, as the installed Host does. */
  mainDockTools?: boolean;
  /** Accept the test's paired SubHost over loopback. */
  machines?: boolean;
  /** Real attachment storage, isolated under the team's temporary directory. */
  attachments?: boolean;
  /** Let a real child go quiet without holding the test open for minutes. */
  childQuietMs?: number;
  /** Exercise delivery to a busy Worker with its real deadline shortened. */
  workerRequestMs?: number;
  /** Shorter waits for her memory passes. */
  assistantTiming?: Partial<ExtractionTiming>;
}

/** The same isolated Host can run here, or in a separate process against this team's saved state. */
export function nativeTeamHost(root: string, options: NativeTeamOptions) {
  const cwd = join(root, "workspace"), agentDir = join(root, "agent"), sessionDir = join(root, "sessions"), home = join(root, "home");
  const workerPids: number[] = [];
  const environment = isolatedProcessEnvironment(home, {
    PI_CODING_AGENT_DIR: agentDir, XDG_RUNTIME_DIR: join(home, "run"), TMPDIR: root, TEMP: root, TMP: root,
    npm_config_cache: join(home, ".npm"), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    ...options.environment,
  });
  const modelService = options.modelService ? new ModelServiceProcess({ agentDir, stateDirectory: root, entry: options.modelServiceEntry, environment: { ...environment, ...options.serviceEnvironment } }) : undefined;
  const createAssistantService = (entry?: string, readyWaitMs?: number) => options.assistant
    ? new AssistantServiceProcess({ directory: join(root, "assistant"), workspacePath: cwd, agentDir, environment, entry, readyWaitMs,
      ...(modelService === undefined ? {} : { models: modelService }), ...(options.assistantTiming === undefined ? {} : { timing: options.assistantTiming }) })
    : undefined;
  let assistantService: AssistantServiceProcess | undefined;
  const attachmentService = options.attachments
    ? new AttachmentService(new AttachmentStorageState(join(root, "attachment-state"), join(root, "attachments")))
    : undefined;
  const team = {
    root, cwd, agentDir, sessionDir, home, environment, workerPids, modelService,
    registry: undefined as DockRegistry | undefined,
    host: undefined as DockHost | undefined,
    client: undefined as DockClient | undefined,
    /** Runs after a child Work's Worker process started, before Dock lists the child Work. */
    holdNextChild: undefined as (() => Promise<void>) | undefined,
    onCleanup: undefined as (() => void) | undefined,
    async startHost(assistantProcess: { entry?: string; readyWaitMs?: number; background?: boolean } = {}): Promise<DockClient> {
      await modelService?.start();
      // A restarted Main gets a new service process, so persistence is read from disk rather than
      // from the previous Host's service. SupervisedService instances have one explicit lifecycle.
      await assistantService?.stop();
      assistantService = createAssistantService(assistantProcess.entry, assistantProcess.readyWaitMs);
      const startingAssistant = assistantService?.start();
      if (assistantProcess.background) void startingAssistant?.catch(() => {});
      else await startingAssistant;
      const runningAssistant = assistantService;
      let authority!: MainMachineDockToolsAuthority, controller!: MainMachineController;
      const dockToolsHostPort = options.mainDockTools ? new MainMachineDockToolsPort({
        local: () => registry, authority: () => authority,
      }) : undefined;
      const client = new DockClient({ socketPath: join(root, "dock.sock") });
      const elsewhere: AssistantChildrenElsewhere | undefined = options.machines ? new AssistantChildrenElsewhere({
        local: (id) => registry.list().find(work => work.id === id),
        snapshots: () => team.host!.instanceDirectory().snapshots(),
        isResidentAssistant: (id) => registry.isResidentAssistant(id),
        retire: (id) => controller.retireAssistantChildren(id),
        deliver: (id, message) => registry.get(id).deliverWorkMessage(message),
        stop: async (id) => { await client.stop(id); },
        speedOf: (id) => registry.passedDownSpeed(id),
        sendSpeed: (machineId, id, tier) => controller.sendParentSpeed(machineId, id, tier),
      }) : undefined;
      const registry: DockRegistry = new DockRegistry(async (input) => {
        const instance = await createPiInstance({
          ...input, agentDir, sessionDir,
          onWorkerSpawn: (pid) => workerPids.push(pid),
          workerEnvironment: environment,
          ...(options.workerRequestMs === undefined ? {} : { workerTimeouts: { requestMs: options.workerRequestMs } }),
          modelHostPort: modelService,
          assistantHostPort: runningAssistant && {
            request: (request, source, signal) => runningAssistant.request(request, { ...source, machine: "Main" }, signal),
          },
        });
        const hold = input.child === undefined ? undefined : team.holdNextChild;
        team.holdNextChild = undefined;
        await hold?.();
        return instance;
      }, undefined, {
        catalogStore: new FileCatalogStore(join(root, "catalog.json")),
        reopenTargetResolver: { resolve: resolvePiReopenTarget },
        trustPreflight: new ProjectTrustCoordinator({ requiresTrust: () => true, savedDecision: () => null,
          defaultDecision: () => "ask", remember: () => assert.fail("trust_once must not persist project trust") }),
        ...(attachmentService === undefined ? {} : { attachmentHostPort: attachmentService }),
        ...(assistantService === undefined ? {} : { assistantWorkspace: cwd }),
        ...(dockToolsHostPort === undefined ? {} : { dockToolsHostPort }),
        remoteChildren: elsewhere,
        ...(options.childQuietMs === undefined ? {} : { childQuietMs: options.childQuietMs }),
      });
      team.registry = registry;
      if (options.mainDockTools) {
        controller = new MainMachineController({
          state: new MainMachineState(join(root, "machines"), "Main"),
          ...(options.machines ? { settingsState: new MachineSettingsState(join(root, "listener")), bindAddress: "::1" } : {}),
          remoteChildren: elsewhere,
          mainHostEpoch: registry.hostEpoch, localSnapshots: () => registry.list(),
        });
        authority = new MainMachineDockToolsAuthority({
          controller: () => controller, instances: () => team.host!.instanceDirectory(),
          localClient: client, childrenElsewhere: elsewhere,
          deliverLocalNotification: (id, notification) => registry.get(id).deliverObservation(notification),
          isResidentAssistant: (id) => registry.isResidentAssistant(id),
        });
      }
      const modelCapabilities = modelService?.capabilityStore.editor(createPiModelCatalogReader({
        agentDir, homeDir: home, environment: async () => environment, modelCapabilities: () => modelService.modelCapabilities.current,
      }));
      team.host = new DockHost({ socketPath: join(root, "dock.sock"), registry, modelCapabilities, initialize: () => registry.initializeCatalog(), ...(options.mainDockTools ? { remoteInstances: controller } : {}), childModels: new ChildModelsStore(root), ...(assistantService === undefined ? {} : { assistant: assistantService }), ...(attachmentService === undefined ? {} : { attachmentService }) });
      await team.host.start();
      team.client = new DockClient({ socketPath: join(root, "dock.sock"), timeoutMs: 5_000, longMutationTimeoutMs: 10_000 });
      if (assistantService !== undefined) await team.assistantWork();
      return team.client;
    },
    /** Simulate a temporary memory-service outage without stopping the Host or Workers. */
    async stopAssistantService(): Promise<void> { await assistantService?.stop(); },
    async assistantWork() {
      const current = async () => (await team.client!.list()).find(work =>
        work.assistant && (work.assistantKey ?? "default") === "default" && work.lifecycle === "active");
      await waitFor(async () => !!await current(), "Main did not open its default assistant");
      return (await current())!;
    },
  };
  return team;
}

/** Real Pi Workers and one scripted provider per name. The first is the Pi default. */
export async function startNativeTeam<Name extends string>(context: TestContext, names: readonly [Name, ...Name[]], options: NativeTeamOptions & { prefix: string }) {
  const root = await mkdtemp(join(tmpdir(), options.prefix));
  const providers = Object.fromEntries(names.map((name) => [name, new PlanGoalProvider()])) as Record<Name, PlanGoalProvider>;
  const team = Object.assign(nativeTeamHost(root, options), { providers });
  const { cwd, agentDir, sessionDir, home } = team;
  context.after(async () => {
    team.onCleanup?.();
    team.client?.closeActiveConnections();
    // A failed test can leave a model request unanswered, and the Host's stop would wait for that turn.
    await Promise.all(Object.values<PlanGoalProvider>(providers).map((provider) => provider.stop()));
    await team.host?.stop().catch(() => {});
    await team.modelService?.stop();
    await team.stopAssistantService();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([cwd, agentDir, sessionDir, home].map((path) => mkdir(path)));
  const models: Record<string, unknown> = {};
  for (const name of names) models[name] = {
    baseUrl: await providers[name].start(), api: "openai-completions", apiKey: options.apiKey ?? "local-fixture-key",
    models: [{ id: "fixture", name, reasoning: name !== "implementer", input: ["text"], contextWindow: 32_000, maxTokens: 2_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  };
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: models }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: names[0], defaultModel: "fixture", defaultThinkingLevel: options.thinkingLevel ?? "high", compaction: { enabled: false }, retry: { enabled: false }, ...options.settings }));
  return team;
}

/** Launch this fixture's Host separately so a test can interrupt it without running shutdown. */
export function launchHost(team: { root: string; cwd: string; environment: NodeJS.ProcessEnv }, signal: AbortSignal, mode?: "remote-assistant") {
  const child = fork(new URL("../fixtures/native-team-host.js", import.meta.url), [team.root, ...(mode ? [mode] : [])], {
    cwd: team.cwd, env: team.environment, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  return {
    ready: Promise.race([once(child, "message", { signal }), exit]).then(([message]) => assert.equal(message, "ready")),
    client: new DockClient({ socketPath: join(team.root, "dock.sock") }),
    async crash() {
      child.kill("SIGKILL");
      assert.equal((await exit)[1], "SIGKILL");
    },
    async stop() {
      if (child.connected) child.disconnect();
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 8_000);
      try { await exit; } finally { clearTimeout(watchdog); }
    },
  };
}

export async function trustOnce<T>(operation: (trust?: { challengeId: string; decision: "trust_once" }) => Promise<T>): Promise<T> {
  let challengeId: string | undefined;
  await assert.rejects(operation(), (error: unknown) => {
    assert.ok(error instanceof ControlClientError);
    assert.equal(error.code, "project_trust_required");
    assert.equal(typeof error.details?.challengeId, "string");
    challengeId = error.details!.challengeId as string;
    return true;
  });
  return operation({ challengeId: challengeId!, decision: "trust_once" });
}

export function exited(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

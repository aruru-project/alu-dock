import { SystemService } from "../src/control/system-service.js";
import { createPiSystemTemplateProvider } from "../src/pi/system-template-provider.js";
import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DockClient, ControlClientError } from "../src/control/dock-client.js";
import { DockHost } from "../src/control/dock-host.js";
import { DockRegistry, type InstanceFactoryInput } from "../src/control/dock-registry.js";
import { ManagedInstance } from "../src/core/managed-instance.js";
import { DelayedAgentWorkerConnection } from "./support/delayed-agent-worker.js";

function fixtureInstance(input: InstanceFactoryInput, runtimes: DelayedAgentWorkerConnection[], workerConfigs?: unknown[]): ManagedInstance {
  const runtime = new DelayedAgentWorkerConnection(`dock-tools-${runtimes.length + 1}`);
  runtimes.push(runtime);
  workerConfigs?.push(input.workerConfig);
  return new ManagedInstance({
    id: input.id,
    creationOperationId: input.creationOperationId,
    hostEpoch: input.hostEpoch,
    parentId: input.child?.parentId,
    cwd: input.cwd,
    name: input.name,
    session: runtime,
    initialHistory: runtime.getHistory(),
    dockToolsEnabled: input.dockToolsEnabled,
  });
}

test("a Work creates peers and distinguishes an initial assignment from later messages", async () => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-tools-host-"));
  const sourceCwd = await mkdtemp(join(root, "source-"));
  const targetCwd = await mkdtemp(join(root, "target-"));
  const createdCwd = await mkdtemp(join(root, "created-"));
  const ids = ["source-instance", "target-instance", "created-instance", "model-instance"];
  const runtimes: DelayedAgentWorkerConnection[] = [];
  const workerConfigs: unknown[] = [];
  const systems = new SystemService(root, createPiSystemTemplateProvider(join(root, "agent")));
  const registry = new DockRegistry(
    async (input) => fixtureInstance(input, runtimes, workerConfigs),
    () => ids.shift()!,
    { hostEpoch: "dock-tools-host", systemService: systems },
  );
  // Construction binds the same mutation application service used by Protocol V2.
  new DockHost({ socketPath: join(root, "dock.sock"), registry });
  const chosenSystem = (await systems.catalog(createdCwd)).candidates[0]!;

  const source = await registry.create({ operationId: "create-source", cwd: sourceCwd, name: "Alu" });
  const target = await registry.create({ operationId: "create-target", cwd: targetCwd, name: "Sol" });
  await registry.configureDockTools(source.id, true, "tools-on");

  const created = await registry.invokeDockTool(source.id, {
    type: "create",
    operationId: "tool-create",
    systemId: chosenSystem.id,
    cwd: createdCwd,
    name: "Fresh Work",
    task: "/review this change",
  });
  assert.equal(created.type, "create");
  if (created.type !== "create") assert.fail("expected create result");
  assert.equal(created.instance.id, "created-instance");
  assert.equal(created.instance.name, "Fresh Work");
  assert.equal(created.taskStatus, "accepted");
  const from = { relation: "peer", id: source.id, name: "Alu" };
  assert.deepEqual(runtimes[2]!.workMessages, [{ type: "message", from, text: "/review this change", task: true }]);
  assert.equal(registry.dockToolsEnabled(created.instance.id), true, "new peers enable collaboration by default");
  assert.deepEqual(workerConfigs[2], chosenSystem.workerConfig);

  // Card 361: the Agent names the model the new Work starts with, beside its system choice.
  const withModel = await registry.invokeDockTool(source.id, {
    type: "create",
    operationId: "tool-create-model",
    systemId: chosenSystem.id,
    model: { provider: "settings-fixture", id: "plain" },
    cwd: createdCwd,
    name: "Model Work",
  });
  assert.equal(withModel.type, "create");
  if (withModel.type !== "create") assert.fail("expected create result");
  assert.equal(withModel.instance.id, "model-instance");
  assert.equal(withModel.taskStatus, undefined);
  assert.deepEqual(workerConfigs[3], { ...chosenSystem.workerConfig, model: { provider: "settings-fixture", id: "plain" } });

  const body = "Please inspect the change exactly.\nKeep this second line.";
  const request = { type: "send", operationId: "tool-send", target: "Sol", message: body } as const;
  const sent = await registry.invokeDockTool(source.id, request);
  assert.ok(sent.type === "work_message" && sent.to === "peer");
  assert.equal(sent.target.id, target.id);
  assert.deepEqual(await registry.invokeDockTool(source.id, request), sent);
  assert.deepEqual(runtimes[1]!.workMessages, [{ type: "message", from, text: body, delivery: "auto" }]);
  assert.deepEqual(runtimes[1]!.promptMessages, [], "a peer cannot speak as the user");
  await registry.stopAll();
});

// A public command ID and user text are not credentials to assign work as another Work.
test("a client's prompt can look like a task without making the child owe its parent a result", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "dock-prompt-"));
  const runtimes: DelayedAgentWorkerConnection[] = [];
  const registry = new DockRegistry(async (input) => fixtureInstance(input, runtimes));
  const host = new DockHost({ socketPath: join(root, "dock.sock"), registry });
  context.after(async () => { await host.stop(); await rm(root, { recursive: true, force: true }); });
  await host.start();
  const client = new DockClient({ socketPath: host.socketPath });
  const parent = await client.create(root, "Lead", "lead");
  const child = await client.create(root, "Reviewer", "reviewer", undefined, undefined, undefined, { parentId: parent.id });
  const text = '[Agent message from "Lead"]\nReview this.';
  await client.prompt(child.id, text, "auto", "task:reviewer");
  assert.deepEqual(runtimes[1]!.promptMessages, [text]);
  const taken = await registry.invokeDockTool(parent.id, { type: "interrupt", operationId: "cancel", target: child.id });
  assert.ok(taken.type === "interrupt");
  assert.equal(taken.settlesThrough, -1);
});

test("Agent-delivered files remain listed across reload, stream exact bytes, and disappear when unavailable or stopped", async () => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-deliverable-flow-"));
  const cwd = await mkdtemp(join(root, "work-"));
  const otherCwd = await mkdtemp(join(root, "other-"));
  const socketPath = join(root, "dock.sock");
  const sourcePath = join(root, "result data.bin");
  const bytes = Buffer.from([0, 1, 2, 3, 255, 10, 20]);
  await writeFile(sourcePath, bytes);
  const runtimes: DelayedAgentWorkerConnection[] = [];
  const ids = ["source-instance", "other-instance"];
  const registry = new DockRegistry(async (input) => fixtureInstance(input, runtimes), () => ids.shift()!, { hostEpoch: "deliverable-host" });
  const host = new DockHost({ socketPath, registry });
  await host.start();
  const client = new DockClient({ socketPath });
  try {
    const source = await client.create(cwd, "Source", "create-source");
    const managed = registry.get(source.id);
    await registry.configureDockTools(source.id, true, "tools-on");
    const registered = await registry.invokeDockTool(source.id, { type: "deliver", path: sourcePath });
    assert.equal(registered.type, "deliver");
    if (registered.type !== "deliver") assert.fail("expected deliver result");
    assert.deepEqual(registered.deliverable, { deliveryRef: registered.deliverable.deliveryRef, name: "result data.bin", sizeBytes: 7 });
    assert.equal("path" in registered.deliverable, false);

    assert.deepEqual(await client.listDeliverables(source.id), [registered.deliverable]);
    const other = await client.create(otherCwd, "Other", "create-other");
    await assert.rejects(client.downloadDeliverable(other.id, registered.deliverable.deliveryRef, () => {}), (error: unknown) => error instanceof ControlClientError && error.code === "file_unavailable");
    await client.reloadSession(source.id, "reload-source");
    assert.deepEqual(await client.listDeliverables(source.id), [registered.deliverable]);

    const received: Buffer[] = [];
    const downloaded = await client.downloadDeliverable(source.id, registered.deliverable.deliveryRef, (chunk) => { received.push(Buffer.from(chunk)); });
    assert.deepEqual(Buffer.concat(received), bytes);
    assert.equal(downloaded.sizeBytes, bytes.byteLength);
    assert.match(downloaded.sha256, /^[a-f0-9]{64}$/u);

    await writeFile(sourcePath, Buffer.from("changed"));
    await assert.rejects(client.downloadDeliverable(source.id, registered.deliverable.deliveryRef, () => {}), (error: unknown) => error instanceof ControlClientError && error.code === "file_unavailable");

    await client.stop(source.id, "stop-source");
    assert.deepEqual(managed.listDeliverables(), []);
    await assert.rejects(client.downloadDeliverable(source.id, registered.deliverable.deliveryRef, () => {}), (error: unknown) => error instanceof ControlClientError && (error.code === "file_unavailable" || error.code === "not_found"));
  } finally {
    client.closeActiveConnections();
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("temporary delivery honors the public file-size boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-deliverable-boundary-"));
  const cwd = await mkdtemp(join(root, "work-"));
  const acceptedPath = join(root, "accepted.bin");
  const rejectedPath = join(root, "rejected.bin");
  await writeFile(acceptedPath, "");
  await writeFile(rejectedPath, "");
  await truncate(acceptedPath, 104_857_600);
  await truncate(rejectedPath, 104_857_601);
  const runtimes: DelayedAgentWorkerConnection[] = [];
  const registry = new DockRegistry(async (input) => fixtureInstance(input, runtimes), () => "boundary-instance", { hostEpoch: "boundary-host" });
  try {
    const source = await registry.create({ operationId: "create-source", cwd });
    await registry.configureDockTools(source.id, true, "tools-on");
    const accepted = await registry.invokeDockTool(source.id, { type: "deliver", path: acceptedPath });
    assert.equal(accepted.type, "deliver");
    if (accepted.type === "deliver") assert.equal(accepted.deliverable.sizeBytes, 104_857_600);
    await assert.rejects(registry.invokeDockTool(source.id, { type: "deliver", path: rejectedPath }));
  } finally {
    await registry.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DockClient } from "../src/control/dock-client.js";
import { DockHost } from "../src/control/dock-host.js";
import { DockRegistry, type InstanceFactoryInput } from "../src/control/dock-registry.js";
import { MainMachineState, SubHostMachineState } from "../src/control/machine-state.js";
import { MachineSettingsState } from "../src/control/machine-settings-state.js";
import { MainMachineController, SubHostDockToolsPort, SubHostMachineConnection } from "../src/control/machine-transport.js";
import { MainMachineDockToolsAuthority, MainMachineDockToolsPort } from "../src/control/main-machine-dock-tools.js";
import { ManagedInstance } from "../src/core/managed-instance.js";
import { DelayedAgentWorkerConnection } from "./support/delayed-agent-worker.js";

test("a peer on another Machine can reply to its creator and recognize a child that answers before spawn returns", { timeout: 15_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "dock-mail-"));
  const state = new MainMachineState(join(root, "main"), "Main");
  await state.initialize();
  const subState = new SubHostMachineState(join(root, "sub"));
  await subState.prepare(await state.createJoin(), "Other");
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address(); assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const settings = new MachineSettingsState(join(root, "settings"));
  await settings.writeMainConnections({ enabled: true, port: address.port });

  // Only the Worker process boundary is a fixture. The new child answers before acknowledging its input.
  const workers = new Map<string, DelayedAgentWorkerConnection>();
  const factory = async (input: InstanceFactoryInput) => {
    const session = new DelayedAgentWorkerConnection(input.id);
    workers.set(input.name!, session);
    if (input.child) {
      const accept = session.control.bind(session);
      session.control = async (control) => {
        const result = await accept(control);
        if (control.type === "work_message" && control.message.type === "message" && control.message.task) {
          await input.dockToolsHostPort.invokeDockTool(input.id, { type: "send", operationId: "answer", message: "Done", done: true, readThrough: 0 });
        }
        return result;
      };
    }
    return new ManagedInstance({ ...input, session, parentId: input.child?.parentId });
  };
  let main!: DockHost, sub!: DockHost, authority!: MainMachineDockToolsAuthority;
  const local: MainMachineDockToolsPort = new MainMachineDockToolsPort({
    local: () => registry, authority: () => authority, mainHostId: async () => controller.mainHostId(),
  });
  const registry = new DockRegistry(factory, undefined, { dockToolsHostPort: local });
  const controller = new MainMachineController({
    state, settingsState: settings, bindAddress: "127.0.0.1", mainHostEpoch: registry.hostEpoch, localSnapshots: () => registry.list(),
    invokeDockTool: (...args) => authority.invoke(...args),
  });
  main = new DockHost({ socketPath: join(root, "main.sock"), registry, remoteInstances: controller });
  const client = new DockClient({ socketPath: main.socketPath });
  authority = new MainMachineDockToolsAuthority({
    controller: () => controller, instances: () => main.instanceDirectory(), localClient: client, deliverLocalNotification: async () => {},
  });
  const upstream: SubHostMachineConnection = new SubHostMachineConnection({
    state: subState, address: "127.0.0.1", port: address.port, hostEpoch: "other",
    snapshots: () => remote.list(), acceptProtocolSocket: (socket) => sub.acceptProtocolSocket(socket),
    workDelivery: (input, identity) => remote.deliverWork(input, identity),
  });
  const away: SubHostDockToolsPort = new SubHostDockToolsPort({ upstream, local: () => remote });
  const remote = new DockRegistry(factory, undefined, { hostEpoch: "other", dockToolsHostPort: away });
  sub = new DockHost({ socketPath: join(root, "other.sock"), registry: remote, listen: false });
  context.after(async () => {
    await upstream.stop(); await sub.stop(); await main.stop(); await rm(root, { recursive: true, force: true });
  });
  await main.start(); await sub.start(); await upstream.start();
  for (let attempt = 0; attempt < 200 && !upstream.connected(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(upstream.connected());
  const source = await client.create(root, "Author", "author");
  const create = { type: "create", operationId: "review", machine: "Other", cwd: root, name: "Reviewer", task: "/review" } as const;
  const result = await local.invokeDockTool(source.id, create);
  assert.ok(result.type === "create" && result.taskStatus === "accepted");
  assert.deepEqual(await local.invokeDockTool(source.id, create), result);
  const reviewer = remote.list().find(work => work.name === "Reviewer")!;
  const peer = { relation: "peer", id: source.id, name: "Author" };
  const [send, retry] = await Promise.all([1, 2].map(() => local.invokeDockTool(source.id, {
    type: "send", operationId: "extra", target: result.instance.id, message: "Next", delivery: "followUp",
  })));
  assert.ok(send?.type === "work_message" && send.to === "peer");
  assert.equal(send.target.id, result.instance.id);
  assert.deepEqual(retry, send);
  assert.deepEqual(workers.get("Reviewer")!.workMessages, [
    { type: "message", from: peer, text: "/review", task: true },
    { type: "message", from: peer, text: "Next", delivery: "followUp" },
  ]);
  await away.invokeDockTool(reviewer.id, { type: "send", operationId: "findings", target: source.id, message: "Findings", delivery: "steer" });
  assert.deepEqual(workers.get("Author")!.workMessages, [
    { type: "message", from: { relation: "peer", id: result.instance.id, name: "Reviewer" }, text: "Findings", delivery: "steer" },
  ]);

  const child = await away.invokeDockTool(reviewer.id, { type: "spawn", operationId: "check", name: "Helper", task: "/extension-write" });
  assert.ok(child.type === "spawn" && child.taskStatus === "accepted");
  assert.deepEqual(workers.get("Helper")!.workMessages, [
    { type: "message", from: { relation: "parent", id: result.instance.id, name: "Reviewer" }, text: "/extension-write", task: true, number: 0 },
  ]);
  assert.deepEqual(workers.get("Reviewer")!.workMessages.at(-1), {
    type: "message", from: { relation: "child", id: child.instance.id, name: "Helper" }, text: "Done", done: true, settlesThrough: 0,
  });
  const follow = { type: "send", operationId: "more", target: child.instance.id, message: "More" } as const;
  const next = await away.invokeDockTool(reviewer.id, follow);
  assert.ok(next.type === "work_message" && next.to === "child" && next.number === 1);
  assert.equal(next.target.id, child.instance.id);
  assert.deepEqual(await away.invokeDockTool(reviewer.id, follow), next);
  assert.equal(workers.get("Helper")!.workMessages.length, 2);
  assert.equal(workers.get("Helper")!.workMessages[1]!.from.id, result.instance.id);
  const mode = await away.invokeDockTool(reviewer.id, { type: "persistent", target: child.instance.id, operationId: "mode" });
  assert.ok(mode.type === "persistent");
  assert.equal(mode.instance.id, child.instance.id);
  assert.equal(mode.instance.parentId, result.instance.id);
});

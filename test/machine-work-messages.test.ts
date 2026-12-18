import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AttachmentService } from "../src/control/attachment-service.js";
import { AttachmentStorageState } from "../src/control/attachment-storage-state.js";
import { DockClient } from "../src/control/dock-client.js";
import { DockHost } from "../src/control/dock-host.js";
import { DockRegistry, type InstanceFactory, type InstanceFactoryInput } from "../src/control/dock-registry.js";
import { MainMachineState, SubHostMachineState } from "../src/control/machine-state.js";
import { MachineSettingsState } from "../src/control/machine-settings-state.js";
import { MainMachineController, SubHostDockToolsPort, SubHostMachineConnection } from "../src/control/machine-transport.js";
import { MainMachineDockToolsAuthority, MainMachineDockToolsPort } from "../src/control/main-machine-dock-tools.js";
import { ManagedInstance } from "../src/core/managed-instance.js";
import { createPiInstance } from "../src/pi/create-pi-instance.js";
import { startNativeTeam } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";
import { DelayedAgentWorkerConnection } from "./support/delayed-agent-worker.js";

async function machinePair(context: TestContext, remoteFactory?: InstanceFactory, via?: (port: number) => Promise<number>) {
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
    local: () => registry, authority: () => authority,
  });
  const storage = (host: string) => new AttachmentService(new AttachmentStorageState(join(root, host, "storage"), join(root, host, "files")));
  const mainFiles = storage("main"), remoteFiles = storage("sub");
  const registry = new DockRegistry(factory, undefined, { dockToolsHostPort: local, attachmentHostPort: mainFiles });
  const controller = new MainMachineController({
    state, settingsState: settings, bindAddress: "127.0.0.1", mainHostEpoch: registry.hostEpoch, localSnapshots: () => registry.list(),
    invokeDockTool: (...args) => authority.invoke(...args),
  });
  main = new DockHost({ socketPath: join(root, "main.sock"), registry, remoteInstances: controller, attachmentService: mainFiles });
  const client = new DockClient({ socketPath: main.socketPath });
  authority = new MainMachineDockToolsAuthority({
    controller: () => controller, instances: () => main.instanceDirectory(), meetings: () => main.meetings,
    localClient: client, deliverLocalNotification: (id, notice) => registry.get(id).deliverObservation(notice),
  });
  const upstream: SubHostMachineConnection = new SubHostMachineConnection({
    state: subState, address: "127.0.0.1", port: via ? await via(address.port) : address.port, hostEpoch: "other",
    snapshots: () => remote.list(), acceptProtocolSocket: (socket) => sub.acceptProtocolSocket(socket),
    watchTarget: (id, finished) => remote.watchTarget(id, finished),
    onWorkAddresses: addresses => remote.receiveMainAddresses(addresses),
    workDelivery: (input, identity) => remote.deliverWork(input, identity),
  });
  const away: SubHostDockToolsPort = new SubHostDockToolsPort({ upstream, local: () => remote });
  const remote = new DockRegistry(remoteFactory ?? factory, undefined, { hostEpoch: "other", dockToolsHostPort: away, attachmentHostPort: remoteFiles });
  sub = new DockHost({ socketPath: join(root, "other.sock"), registry: remote, listen: false, attachmentService: remoteFiles });
  context.after(async () => {
    await upstream.stop(); await sub.stop(); await main.stop(); await rm(root, { recursive: true, force: true });
  });
  await main.start(); await sub.start(); await upstream.start();
  for (let attempt = 0; attempt < 200 && !upstream.connected(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(upstream.connected());
  return { root, client, local, remote, away, workers, upstream, remoteFiles };
}

async function remoteMeeting(context: TestContext, via?: (port: number) => Promise<number>) {
  const team = await startNativeTeam(context, ["reviewer"], { prefix: "meeting-away-" });
  const extensions = join(team.agentDir, "extensions");
  await mkdir(extensions, { recursive: true });
  await writeFile(join(extensions, "hold.ts"), `
import { writeFileSync } from "node:fs";
export default pi => pi.registerTool({
  name: "hold", label: "Hold", description: "Wait for cancellation", parameters: { type: "object", properties: {} },
  async execute(id, args, signal) {
    writeFileSync("started", "");
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    writeFileSync("cancelled", "");
    return { content: [], details: {} };
  }
});`);
  const pair = await machinePair(context, input => createPiInstance({
    ...input, agentDir: team.agentDir, sessionDir: team.sessionDir, workerEnvironment: team.environment,
  }), via);
  const { client } = pair;
  const hostId = (await client.machines()).machines.find(item => item.kind === "subhost")!.hostId;
  const { id: instanceId, executor } = await client.create(team.cwd, "Reviewer", "review", undefined, hostId);
  const { id: meetingId } = await client.actMeeting({ kind: "create", title: "选址", mode: "auto" });
  await client.actMeeting({ kind: "invite", meetingId, instanceId, sessionId: executor.piSessionId, name: "顾问", automatic: true });
  await client.actMeeting({ kind: "post", meetingId, text: "请推荐地点" });
  const first = await team.providers.reviewer.request(0);
  return { ...pair, first, team, meetingId, instanceId };
}

test("远端成员掉线时停下会议工具，重连后主人可用新附件再次点名", { timeout: 35_000 }, async context => {
  const { client, first, team, meetingId, instanceId, remoteFiles, remote, upstream } = await remoteMeeting(context);
  first.tools({ id: "wait", name: "hold", arguments: {} });
  await waitFor(() => existsSync(join(team.cwd, "started")), "会议工具没有启动");
  await upstream.stop();
  await waitFor(async () => (await client.meeting(meetingId)).room.state === "quiet", "会场还在等待已掉线的成员");
  await waitFor(() => existsSync(join(team.cwd, "cancelled")), "远端会议工具仍在运行");
  await upstream.start();
  await waitFor(() => upstream.connected(), "机器没有重新连接");
  const path = join(team.root, "places.txt");
  await writeFile(path, "公园免费");
  const { attachment } = await client.uploadFile(path);
  await client.actMeeting({ kind: "post", meetingId, targetId: instanceId, text: "看一下备选地址", attachments: [attachment.fileId] });
  const next = await team.providers.reviewer.request(1);
  const sourceId = remote.list()[0]!.id;
  const files = await remoteFiles.accessAttachments(sourceId, { type: "list" });
  assert.ok(files.type === "list" && files.attachments.length === 1);
  const { fileId } = files.attachments[0]!;
  assert.ok(JSON.stringify(next.body.messages).includes(fileId), "成员需要收到本机能读取的附件编号");
  const copy = await remoteFiles.accessAttachments(sourceId, { type: "resolve", fileId });
  assert.ok(copy.type === "resolve");
  assert.equal(await readFile(copy.path, "utf8"), "公园免费");
  next.tools({ id: "recommend", name: "dock_meeting", arguments: { action: "speak", text: "去公园" } });
  await waitFor(async () => (await client.meeting(meetingId)).entries.some(e => e.author?.instanceId === instanceId && e.text === "去公园"), "未收到重连后的公开意见");

  await client.prompt(instanceId, "单独说说天气");
  const privateReply = await team.providers.reviewer.request(2);
  await upstream.stop();
  privateReply.text("晴天");
  await waitFor(() => remote.get(sourceId).lastAgentReply() === "晴天", "掉线后原 Work 的私人任务未能完成");
});

test("旧连接半开时，换线后会场不再等待已经结束的远端回应", { timeout: 35_000 }, async context => {
  // Lose the finish notification, but keep Main's side open until the next inventory takes over.
  let partition!: () => void, dropSubHost!: () => Promise<void>;
  const { client, first, meetingId, remote, upstream } = await remoteMeeting(context, async port => {
    const relay = createServer(sub => {
      const main = createConnection(port, "127.0.0.1");
      sub.on("error", () => {}); main.on("error", () => {});
      sub.pipe(main).pipe(sub);
      partition = () => { sub.unpipe(main); main.unpipe(sub); };
      dropSubHost = async () => { sub.destroy(); await once(relay, "connection"); };
      context.after(() => { sub.destroy(); main.destroy(); });
    });
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve));
    context.after(() => { relay.close(); });
    const address = relay.address(); assert.ok(address && typeof address !== "string");
    return address.port;
  });
  partition();
  const member = remote.get(remote.list()[0]!.id);
  first.text("没有提交公开意见");
  await waitFor(() => member.snapshot().execution === "idle" && member.lastAgentReply() === "没有提交公开意见", "远端回应未结束");
  assert.equal((await client.meeting(meetingId)).room.seats[0]?.status, "thinking");
  await dropSubHost();
  await waitFor(() => upstream.connected(), "机器没有换线");
  const { room } = await client.meeting(meetingId);
  assert.equal(room.seats[0]?.status, "unavailable");
  assert.equal(room.state, "quiet");
});

// A child named after a peer used to intercept even mail sent to the peer's full ID.
// Exercise the SubHost's local fast path as well as Main's global name resolution.
test("a child with a peer's name cannot steal a message or an ambiguous Stop", { timeout: 15_000 }, async context => {
  const { root, client, local, remote, away, workers, upstream } = await machinePair(context);
  const peer = await client.create(root, "Editor", "editor");
  const sender = await local.invokeDockTool(peer.id, {
    type: "create", name: "Author", cwd: root, machine: "Other", operationId: "author",
  });
  assert.ok(sender.type === "create");
  const source = remote.list().find(item => item.name === "Author")!;
  const messages = workers.get("Editor")!.workMessages;
  const alias = await away.invokeDockTool(source.id, { type: "spawn", operationId: "alias", name: peer.id, task: "Review" });
  assert.ok(alias.type === "spawn" && alias.taskStatus === "accepted");
  const send = (target: string, operationId: string) =>
    away.invokeDockTool(source.id, { type: "send", target, operationId, message: operationId });
  const receipt = await send(peer.id, "private");
  assert.ok(receipt.type === "work_message" && receipt.to === "peer" && receipt.target.id === peer.id);
  assert.deepEqual(messages.map(message => message.type === "message" && message.text), ["private"]);
  const same = await remote.create({ cwd: root, name: "Editor", operationId: "same", child: { parentId: source.id } });
  await assert.rejects(away.invokeDockTool(source.id, { type: "stop", target: "Editor", operationId: "ambiguous" }), /full Work ID/u);
  assert.equal(same.lifecycle, "active");
  await upstream.stop();
  await assert.rejects(send(peer.id, "private again"), /offline/u);
  await assert.rejects(away.invokeDockTool(source.id, { type: "stop", target: "Editor", operationId: "disconnected" }), /full child Work ID/u);
  assert.equal(same.lifecycle, "active");
  const detached = await send(alias.instance.id, "continue offline");
  assert.ok(detached.type === "work_message" && detached.to === "child" && detached.target.id === alias.instance.id);
});

test("Stop acts on the same live Work as inspect when an offline peer has a matching key", { timeout: 15_000 }, async context => {
  const { root, client, local, upstream } = await machinePair(context);
  const source = await client.create(root, "Author", "author");
  const hostId = (await client.machines()).machines.find(item => item.kind === "subhost")!.hostId;
  const peer = (await client.ensure("review", root, "Editor", "ensure", undefined, hostId)).instance;
  const helper = await local.invokeDockTool(source.id, { type: "spawn", operationId: "check", name: "review", task: "Check" });
  assert.ok(helper.type === "spawn");
  await upstream.stop();
  await waitFor(async () => (await client.list()).find(item => item.id === peer.id)?.lifecycle === "host_lost", "Peer not offline");
  const inspected = await local.invokeDockTool(source.id, { type: "inspect", target: "review" });
  assert.ok(inspected.type === "inspect" && inspected.result.status.id === helper.instance.id);
  const stopped = await local.invokeDockTool(source.id, { type: "stop", target: "review", operationId: "take-back" });
  assert.ok(stopped.type === "stop" && stopped.instance.id === helper.instance.id);
});

// Main used to answer "idle" from its previous inventory, even while the recipient was preparing the next turn.
test("a cross-machine watch follows a private assignment and later messages through preparation to the actual reply", { timeout: 45_000 }, async context => {
  const team = await startNativeTeam(context, ["reviewer"], { prefix: "watch-away-" });
  const extensions = join(team.agentDir, "extensions");
  await mkdir(extensions, { recursive: true });
  await writeFile(join(extensions, "hold.ts"), `
export default function(pi) {
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType === "custom") await ctx.ui.confirm("Ready?", "Start the review.");
  });
}
`);
  const { client, root, local, workers } = await machinePair(context, input => createPiInstance({
    ...input, agentDir: team.agentDir, sessionDir: team.sessionDir, workerEnvironment: team.environment,
  }));
  const source = await client.create(root, "Author", "author");
  const notices = workers.get("Author")!.observationNotifications;
  const created = await local.invokeDockTool(source.id, {
    type: "create", operationId: "review", machine: "Other", cwd: team.cwd, name: "Reviewer", task: "Review now.",
  });
  assert.ok(created.type === "create" && created.taskStatus === "accepted");
  const target = created.instance.id;
  const watch = () => local.invokeDockTool(source.id, { type: "watch", target });
  for (const i of [0, 1]) {
    if (i) await local.invokeDockTool(source.id, { type: "send", operationId: "more", target, message: "Check again." });
    const first = await watch();
    await waitFor(async () => (await client.status(target)).activeInteraction?.method === "confirm", "Reviewer did not prepare");
    const confirmation = (await client.status(target)).activeInteraction!;
    assert.ok(first.type === "watch" && first.status === "watching", JSON.stringify(first));
    await local.invokeDockTool(source.id, { type: "cancel", watchId: first.receipt.watchId });
    const second = await watch();
    assert.ok(second.type === "watch" && second.status === "watching");
    await client.respondInteraction(target, undefined, confirmation.id, { method: "confirm", confirmed: true });
    (await team.providers.reviewer.request(i)).text("ANSWER_" + i);
    await waitFor(() => notices.length > i, "Watch did not report the actual finish");
    assert.equal(notices[i]!.watchId, second.receipt.watchId);
    assert.equal(notices[i]!.target.id, target);
    assert.equal(notices[i]!.target.reply, "ANSWER_" + i);
  }
});

test("a peer on another Machine can reply to its creator and recognize a child that answers before spawn returns", { timeout: 15_000 }, async (context) => {
  const { root, client, local, remote, away, workers, upstream } = await machinePair(context);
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

  // The owner used to advertise the new ID in dock_list but accept only the retired one.
  await upstream.stop();
  await waitFor(async () => (await client.list()).some(item => item.id === child.instance.id && item.lifecycle === "host_lost"), "Not offline");
  await client.stop(child.instance.id);
  await upstream.start();
  await waitFor(() => upstream.connected(), "Not reconnected");
  const list = await away.invokeDockTool(reviewer.id, { type: "list" });
  assert.ok(list.type === "list");
  const current = list.result.instances.find(item => item.parentId === result.instance.id)!;
  assert.notEqual(current.id, child.instance.id);
  await assert.rejects(away.invokeDockTool(reviewer.id, { ...follow, operationId: "old-address" }));
  const sent = await away.invokeDockTool(reviewer.id, { ...follow, operationId: "new-address", target: current.id });
  assert.ok(sent.type === "work_message" && sent.to === "child" && sent.number === 2);
  assert.equal(sent.target.id, current.id);

  // The parent's Stop began under one address, but dock_wait moved to the
  // next address before the helper exited. Its receipt used to settle only the old ID.
  await upstream.stop();
  await waitFor(async () => (await client.list()).some(item => item.id === current.id && item.lifecycle === "host_lost"), "Not offline");
  await client.stop(current.id);
  const closing = workers.get("Helper")!.blockDispose();
  const stopping = away.invokeDockTool(reviewer.id, { type: "stop", target: current.id, operationId: "take-back" });
  let finalAddress: string;
  try {
    await closing.entered;
    await upstream.start();
    await waitFor(() => upstream.connected(), "Not reconnected during Stop");
    finalAddress = (await client.list()).find(item => item.parentId === result.instance.id)!.id;
  } finally { closing.release(); }
  assert.notEqual(finalAddress, current.id);
  const stopped = await stopping;
  assert.ok(stopped.type === "stop");
  assert.equal(stopped.instance.id, finalAddress);
  assert.equal(stopped.settlesThrough, 2);
});

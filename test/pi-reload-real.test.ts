import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DockClient } from "../src/control/dock-client.js";
import { DockHost } from "../src/control/dock-host.js";
import { DockRegistry } from "../src/control/dock-registry.js";
import { createIsolatedPiInstance as createPiInstance } from "./fixtures/isolated-pi-instance.js";
import { DOCK_TOOL_NAMES } from "../src/pi/dock-tools-extension.js";
import { isolatedProcessEnvironment } from "./support/isolated-process-environment.js";
import { exited, startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

/** Hold one extension callback in the real Worker until the test releases it. A synchronous
 * resource read leaves a delivery in transit until after the reload event. */
async function reloadWithMail(context: test.TestContext, hold: "completion" | "resources" | "sync") {
  const team = await startNativeTeam(context, ["receiver"], { prefix: "alu-reload-mail-" });
  const ready = join(team.root, "ready"), release = join(team.root, "release");
  await mkdir(join(team.agentDir, "extensions"));
  await writeFile(join(team.agentDir, "extensions", "slow.js"), `
    import { existsSync, writeFileSync } from "node:fs";
    export default pi => {
      const mode = ${JSON.stringify(hold)};
      async function pause() {
        writeFileSync(${JSON.stringify(ready)}, "ready");
        const deadline = Date.now() + 5000, cell = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
          if (mode === "sync") Atomics.wait(cell, 0, 0, 10);
          else await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      pi.registerCommand("slow", { handler: async () => {}, getArgumentCompletions: async () => {
        if (mode === "completion") await pause();
        return [{ value: "target", label: "target" }];
      }});
      pi.on("resources_discover", async event => { if (mode !== "completion" && event.reason === "reload") await pause(); });
      pi.on("session_start", async event => {
        if (mode === "sync" && (event.reason === "new" || event.reason === "resume")) await pause();
      });
    }`);
  const client = await team.startHost();
  const receiver = await trustOnce(trust => client.create(team.cwd, "Receiver", "receiver", trust));
  const peer = await trustOnce(trust => client.create(team.cwd, "Sender", "sender", trust));
  const target = team.registry!.get(receiver.id);
  return {
    client, target, peer, model: team.providers.receiver,
    watchPeer: () => team.registry!.invokeDockTool(receiver.id, { type: "watch", target: peer.id }),
    paused: () => waitFor(() => existsSync(ready), "The extension did not start"),
    release: () => writeFile(release, "go"),
    send: (message: string) => team.registry!.invokeDockTool(peer.id, { type: "send", target: receiver.id, message, operationId: message }),
    idle: () => waitFor(async () => (await client.status(receiver.id)).execution === "idle", "Receiver did not settle"),
  };
}

// Review: Reload waited for a slow completion and then destroyed the session that a peer had woken.
test("a Work woken while Reload waits for command suggestions finishes answering and stays usable", { timeout: 25_000 }, async context => {
  const { client, target, model, paused, release, send, idle } = await reloadWithMail(context, "completion");
  const command = (await client.commands(target.id)).commands.find(item => item.name === "slow")!;
  const suggestions = client.commandCompletions(target.id, { name: command.name, source: command.source }, "");
  await paused();
  // Enter the real Host synchronously so Reload is already waiting when the sender acts.
  const reload = assert.rejects(target.reloadSession("busy"));
  await send("BEFORE_RELOAD");
  const answering = await model.request(0);
  assert.match(JSON.stringify(answering.body.messages), /BEFORE_RELOAD/u);
  await release();
  await Promise.all([suggestions, reload]);
  answering.text("ANSWERED_THE_PEER");
  await idle();
  await client.prompt(target.id, "What was your answer?");
  const next = await model.request(1);
  assert.match(JSON.stringify(next.body.messages), /ANSWERED_THE_PEER/u);
  next.text("I replied to the peer.");
  await idle();
  await client.reloadSession(target.id);
});

// Review: the first arrival ran before resource discovery was done, splitting a single inbox in two.
test("mail reaching a Work during Reload is answered together once its resources are ready", { timeout: 25_000 }, async context => {
  const { client, target, model, paused, release, send, idle } = await reloadWithMail(context, "resources");
  const reload = client.reloadSession(target.id);
  await paused();
  await send("FIRST_REPORT");
  await send("SECOND_REPORT");
  await release();
  await reload;
  const answering = await model.request(0);
  assert.deepEqual(JSON.stringify(answering.body.messages).match(/(?:FIRST|SECOND)_REPORT/gu), ["FIRST_REPORT", "SECOND_REPORT"]);
  answering.text("Both received.");
  await idle();
  const mail = (await client.history(target.id)).entries.filter(item => item.workMessage);
  assert.deepEqual(JSON.stringify(mail).match(/(?:FIRST|SECOND)_REPORT/gu), ["FIRST_REPORT", "SECOND_REPORT"]);
});

// Review: Stop during Reload failed to save the Work as stopping and the mail went on to wake it.
test("stopping a Work during Reload retires it instead of starting a reply to accepted mail", { timeout: 25_000 }, async context => {
  const { client, target, model, paused, release, send } = await reloadWithMail(context, "resources");
  const reload = client.reloadSession(target.id).catch(() => undefined);
  await paused();
  await send("WHILE_RELOADING");
  const stop = client.stop(target.id);
  await Promise.race([stop, waitFor(async () => (await client.status(target.id)).lifecycle === "stopping", "Stop did not begin")]);
  await release();
  const result = await stop;
  await reload;
  assert.equal(result.instance.lifecycle, "stopped");
  assert.equal(model.requests.length, 0);
});

// Review: the same file was kept but the in-flight sender lost its acknowledgement at the instant Reload finished.
test("a sender whose message was in transit when Reload finished gets its receipt and the Work answers", { timeout: 25_000 }, async context => {
  const { client, target, peer, model, paused, release } = await reloadWithMail(context, "sync");
  const reload = client.reloadSession(target.id);
  await paused();
  const sent = target.deliverWorkMessage({ type: "message", from: { id: peer.id, name: "Sender", relation: "peer" }, text: "IN_TRANSIT" });
  await Promise.all([sent, release(), reload]);
  const answering = await model.request(0);
  assert.deepEqual(JSON.stringify(answering.body.messages).match(/IN_TRANSIT/gu), ["IN_TRANSIT"]);
  answering.text("Received.");
});

// An in-flight notice used to disable later watches on both paths. On New
// it could also turn up in the next conversation's first request.
for (const action of ["Reload", "New", "Resume current file"] as const) {
  test(`a watch in transit at ${action} stays with its conversation and later watches still work`, { timeout: 25_000 }, async context => {
    const { client, target, peer, model, paused, release, watchPeer } = await reloadWithMail(context, "sync");
    const send = target.deliverObservation.bind(target);
    let inTransit = false;
    target.deliverObservation = notice => {
      const sent = send(notice);
      inTransit = true;
      return sent;
    };
    let next = 0;
    const resume = async () => {
      const file = (await client.status(target.id)).executor.sessionFile!;
      return trustOnce(trust => client.switchSession(target.id, file, "resume", trust));
    };
    if (action === "Resume current file") {
      await client.prompt(target.id, "Remember this.");
      (await model.request(next++)).text("Saved.");
      await waitFor(async () => (await client.status(target.id)).execution === "idle", "Initial reply did not finish");
    }
    for (const index of [0, 1]) {
      await client.prompt(peer.id, "Check " + index);
      const answering = await model.request(next++);
      const watch = await watchPeer();
      assert.ok(watch.type === "watch" && watch.status === "watching");
      if (index === 0) {
        const replacing = action === "Reload" ? client.reloadSession(target.id)
          : action === "New" ? client.newSession(target.id) : resume();
        await paused();
        answering.text("WATCHED_0");
        await waitFor(() => inTransit, "Watch notification was not sent");
        await release();
        await replacing;
        if (action === "New") continue;
      } else answering.text("WATCHED_1");
      const notice = await model.request(next++);
      assert.ok(JSON.stringify(notice.body.messages?.at(-1)).includes("WATCHED_" + index));
      if (action === "New") assert.doesNotMatch(JSON.stringify(notice.body.messages), /WATCHED_0/u);
      notice.text("Received " + index);
    }
  });
}

// Review: after the old extensions were torn down, an invalid package list left a dead Work
// listed as active. Marking it unavailable alone still leaked the Worker on Host shutdown.
test("a broken Reload releases the old Worker and lets the user reopen the same conversation", { timeout: 25_000 }, async context => {
  const team = await startNativeTeam(context, ["receiver"], { prefix: "alu-broken-reload-" });
  const client = await team.startHost();
  const work = await trustOnce(trust => client.create(team.cwd, "Receiver", "receiver", trust));
  const receiver = team.registry!.get(work.id), pid = team.workerPids[0]!;
  context.after(async () => { if (!exited(pid)) await receiver.disposeUnpublished(); });
  await client.prompt(work.id, "BEFORE_BAD_SETTINGS");
  (await team.providers.receiver.request(0)).text("Noted.");
  await waitFor(async () => (await client.status(work.id)).execution === "idle", "Receiver did not settle");
  const path = join(team.agentDir, "settings.json"), original = await readFile(path, "utf8");
  await writeFile(path, JSON.stringify({ ...JSON.parse(original), packages: {} }));
  await assert.rejects(client.reloadSession(work.id));
  assert.equal((await client.status(work.id)).lifecycle, "runtime_error");
  assert.ok(exited(pid), "Reopening must not compete with the old session owner");
  await writeFile(path, original);
  await client.reopen(work.id, "reopen");
  await client.prompt(work.id, "What did I say?");
  const next = await team.providers.receiver.request(1);
  assert.match(JSON.stringify(next.body.messages), /BEFORE_BAD_SETTINGS/u);
  next.text("I still have it.");
});

// Review: ctx.reload() lost the selected SYSTEM.md after detaching the inbox. The Work still
// appeared active and acknowledged peer messages it could no longer answer.
test("an extension can retry Reload after a busy reply; a missing system then releases the Worker for recovery", { timeout: 25_000 }, async context => {
  const team = await startNativeTeam(context, ["receiver"], { prefix: "alu-ctx-reload-" });
  const system = join(team.agentDir, "SYSTEM.md");
  await writeFile(system, "Answer directly.");
  await mkdir(join(team.agentDir, "extensions"));
  await writeFile(join(team.agentDir, "extensions", "reload.js"), `
    export default pi => pi.registerCommand("local-reload", { handler: async (_, ctx) => ctx.reload() });`);
  const client = await team.startHost();
  const work = await trustOnce(trust => client.create(team.cwd, "Receiver", "receiver", trust, undefined,
    { systemSelection: { kind: "global-system", path: system } }));
  const receiver = team.registry!.get(work.id), pid = team.workerPids[0]!;
  context.after(async () => { if (!exited(pid)) await receiver.disposeUnpublished(); });

  await client.prompt(work.id, "BEFORE_EXTENSION_RELOAD");
  const answer = await team.providers.receiver.request(0);
  await client.prompt(work.id, "/local-reload", "auto", "busy");
  await waitFor(async () => (await client.read(work.id)).page.events.some(event =>
    event.type === "command.handled" && event.data.operationId === "busy"), "Busy command did not return");
  answer.text("Noted.");
  await waitFor(async () => (await client.status(work.id)).execution === "idle", "The original reply did not finish");

  // A first command can also break an otherwise empty Work. Its reserved filename
  // previously offered Continue, which always failed with "not a real non-symlink path".
  const blank = await trustOnce(trust => client.create(team.cwd, "Blank", "blank", trust, undefined,
    { systemSelection: { kind: "global-system", path: system } }));
  await rm(system);
  await client.prompt(blank.id, "/local-reload", "auto", "first");
  await waitFor(async () => (await client.status(blank.id)).lifecycle === "runtime_error", "Empty Work still appears active");
  assert.equal((await client.status(blank.id)).reopenable, false);
  await client.prompt(work.id, "/local-reload", "auto", "broken");
  await waitFor(async () => (await client.status(work.id)).lifecycle === "runtime_error", "Broken Work still appears active");
  assert.ok(exited(pid), "The failed Worker released its conversation");
  await writeFile(system, "Answer directly.");
  await client.reopen(work.id, "reopen");
  assert.match(JSON.stringify((await client.history(work.id)).entries), /BEFORE_EXTENSION_RELOAD/u);
  const reported = receiver.eventsSince().events.filter(event =>
    (event.type === "instance.runtime_error" || event.type === "instance.error") && event.data.operationId === "broken");
  assert.deepEqual(reported.map(event => event.type), ["instance.runtime_error"]);
});

test("package-managed Pi extensions remain loaded across new and reload", { timeout: 15_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-package-lifecycle-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const packageDirectory = join(agentDir, "fixture-package");
  await Promise.all([
    mkdir(cwd),
    mkdir(sessionDir),
    mkdir(join(packageDirectory, "extensions"), { recursive: true }),
  ]);
  await chmod(root, 0o700);
  await Promise.all([
    writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["./fixture-package"] })),
    writeFile(join(packageDirectory, "package.json"), JSON.stringify({
      name: "fixture-package",
      version: "1.0.0",
      pi: { extensions: ["./extensions"] },
    })),
    writeFile(join(packageDirectory, "extensions", "lifecycle-fixture.ts"), `
export default function (pi) {
  pi.registerCommand("package-lifecycle-fixture", { handler: async () => {} });
}
`),
  ]);
  context.after(async () => { await rm(root, { recursive: true, force: true }); });

  const instance = await createPiInstance({ cwd, agentDir, sessionDir, projectTrusted: true });
  context.after(async () => { await instance.stop().catch(() => {}); });
  const assertPackageLoaded = async (): Promise<void> => {
    const commands = await instance.getCommands();
    const resources = await instance.getResources();
    assert.equal(commands.commands.some((command) => command.name === "package-lifecycle-fixture"), true);
    assert.equal(resources.resources.some((resource) => resource.kind === "extension" && resource.name === "lifecycle-fixture.ts"), true);
  };

  await assertPackageLoaded();
  assert.equal((await instance.newSession("package-lifecycle-new")).cancelled, false);
  await assertPackageLoaded();
  assert.equal((await instance.reloadSession("package-lifecycle-reload")).cancelled, false);
  await assertPackageLoaded();
});

test("fresh real-Pi session status and Work tool access survive new and reload for a new Protocol reader", { timeout: 20_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-session-ui-handoff-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const dataHome = join(root, "data");
  const socketPath = join(root, "dock.sock");
  await Promise.all([
    mkdir(cwd),
    mkdir(sessionDir),
    mkdir(home),
    mkdir(stateHome),
    mkdir(dataHome),
    mkdir(join(agentDir, "extensions"), { recursive: true }),
  ]);
  await chmod(root, 0o700);
  await writeFile(join(agentDir, "extensions", "session-status.ts"), `
export default function (pi) {
  pi.on("session_start", (event, ctx) => {
    ctx.ui.setStatus("session-fixture", event.reason);
  });
}
`, "utf8");

  const workerEnvironment = isolatedProcessEnvironment(home, { PI_CODING_AGENT_DIR: agentDir, XDG_STATE_HOME: stateHome, XDG_DATA_HOME: dataHome });
  const registry = new DockRegistry(
    (input) => createPiInstance({
      ...input,
      agentDir,
      sessionDir,
      workerEnvironment,
      workerTimeouts: { mutationMs: 10_000, termMs: 300 },
    }),
    () => "session-ui-handoff-instance",
  );
  const host = new DockHost({ socketPath, registry });
  const client = new DockClient({ socketPath, timeoutMs: 3_000, longMutationTimeoutMs: 12_000 });
  const reader = new DockClient({ socketPath, timeoutMs: 3_000 });
  context.after(async () => {
    client.closeActiveConnections();
    reader.closeActiveConnections();
    await host.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await host.start();
  const created = await client.create(cwd, "session UI handoff", "session-ui-create");
  assert.equal((await client.read(created.id)).instance.extensionStatus?.["session-fixture"], "startup");

  await client.prompt(created.id, "/dock-tools on", "auto", "session-ui-tools-on");
  const enabled = await waitForRead(client, created.id, (read) => (
    read.instance.execution === "idle"
    && read.instance.extensionStatus?.["Dock tools"] === "on"
    && read.instance.extensionStatus?.["session-fixture"] === "startup"
  ));
  assert.equal(enabled.instance.extensionStatus?.["Dock tools"], "on");
  assert.equal(enabled.instance.extensionStatus?.["session-fixture"], "startup");

  await client.reloadSession(created.id, "session-ui-reload");
  const reloaded = await reader.read(created.id);
  assert.equal(reloaded.instance.extensionStatus?.["Dock tools"], "on");
  assert.equal(reloaded.instance.extensionStatus?.["session-fixture"], "reload");
  const reloadedTools = await reader.tools(created.id);
  for (const name of DOCK_TOOL_NAMES) assert.equal(reloadedTools.tools.find((tool) => tool.name === name)?.active, true);

  await client.newSession(created.id, undefined, "session-ui-new");
  const fresh = await reader.read(created.id);
  assert.equal(fresh.instance.extensionStatus?.["Dock tools"], "on");
  assert.equal(fresh.instance.extensionStatus?.["session-fixture"], "new");
  const freshTools = await reader.tools(created.id);
  for (const name of DOCK_TOOL_NAMES) assert.equal(freshTools.tools.find((tool) => tool.name === name)?.active, true);
});

test("existing Work reads local model changes on new and both reload paths while upstream is unavailable (cards #222/#330)", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-reload-real-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const socketPath = join(root, "dock.sock");
  await Promise.all([mkdir(cwd), mkdir(join(agentDir, "extensions"), { recursive: true }), mkdir(sessionDir)]);
  const saveLocalModels = (id: string, name: string) => writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: {
    "local-llm": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "local-fixture",
      models: [{ id: "original", name }, { id }] },
  } }));
  // A saved upstream catalog is the output consumed after `aludock update model`.
  // Use a fixed date newer than Pi's bundled model data, not a network download.
  const saveCatalog = (id: string) => writeFile(join(agentDir, "models-store.json"), JSON.stringify({ openai: {
    checkedAt: 0, lastModified: 4_102_444_800_000,
    models: [{ id, name: id, provider: "openai", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1",
      reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 2_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } }));
  await Promise.all([
    chmod(root, 0o700),
    writeFile(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fixture-no-model-call" } })),
    writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "local-llm", defaultModel: "original" })),
    saveLocalModels("initial", "Original at startup"),
    writeFile(join(agentDir, "extensions", "reload-fixture.ts"), `
export default function (pi) {
  pi.registerCommand("fixture-reload", { handler: async (_args, ctx) => { await ctx.reload(); } });
  pi.on("session_start", (_event, ctx) => { ctx.ui.setStatus("model-at-start", ctx.model?.name); });
}
`),
  ]);

  const blackhole = createServer();
  const blackholeSockets = new Set<Socket>();
  let upstreamConnections = 0;
  blackhole.on("connection", (socket) => {
    upstreamConnections += 1;
    blackholeSockets.add(socket);
    socket.on("close", () => blackholeSockets.delete(socket));
  });
  await listen(blackhole);
  const address = blackhole.address();
  assert.ok(address && typeof address !== "string");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  const workerEnvironment = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
    HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run"),
    APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"),
    TMPDIR: root, TEMP: root, TMP: root,
    // Deliberately omit PI_OFFLINE: an accidental network refresh must reach the stalled proxy.
    PI_SKIP_VERSION_CHECK: "1",
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: "", no_proxy: "",
  };

  const registry = new DockRegistry(
    (input) => createPiInstance({
      ...input,
      agentDir,
      sessionDir,
      workerConfig: { tools: [] },
      workerEnvironment,
      workerTimeouts: { mutationMs: 1_500, termMs: 300 },
    }),
    () => "reload-real-instance",
  );
  const host = new DockHost({ socketPath, registry });
  const client = new DockClient({ socketPath, timeoutMs: 2_000, longMutationTimeoutMs: 5_000 });

  try {
    await host.start();
    const created = await client.create(cwd, "reload real", "reload-real-create");
    for (const action of ["new", "reload", "extension-reload"] as const) {
      const localId = `local-${action}`;
      const catalogId = `cached-${action}`;
      const name = `Original after ${action}`;
      await Promise.all([saveLocalModels(localId, name), saveCatalog(catalogId)]);
      const before = (await client.read(created.id)).instance;
      if (action === "new") await client.newSession(created.id, undefined, "models-new");
      else if (action === "reload") await client.reloadSession(created.id, "models-reload");
      else {
        await client.prompt(created.id, "/fixture-reload", "auto", "models-extension-reload");
        await waitForRead(client, created.id, (read) => read.instance.execution === "idle"
          && read.instance.extensionStatus?.["model-at-start"] === name);
      }
      const after = (await client.read(created.id)).instance;
      assert.equal(after.id, created.id);
      assert.equal(after.lifecycle, "active");
      assert.equal(after.executor.model?.id, "original", `${action} keeps the selected model`);
      assert.equal(after.extensionStatus?.["model-at-start"], name, `${action} starts extensions with the refreshed model`);
      if (action !== "new") assert.equal(after.executor.piSessionId, before.executor.piSessionId, "reload retains the session");
      const models = await client.models(created.id);
      assert.ok(models.models.some((model) => model.provider === "local-llm" && model.id === localId), `${action} loads models.json`);
      assert.ok(models.models.some((model) => model.provider === "openai" && model.id === catalogId), `${action} loads the saved catalog`);
      for (const [provider, id] of [["local-llm", localId], ["openai", catalogId]] as const) {
        const selected = await client.setModel(created.id, provider, id, `select-${id}`);
        assert.equal(selected.instance.executor.model?.id, id);
      }
      await client.setModel(created.id, "local-llm", "original", `restore-${action}`);
    }
    assert.equal(upstreamConnections, 0, "the card #222 stalled-upstream incident must not return");
  } finally {
    client.closeActiveConnections();
    await host.stop().catch(() => {});
    for (const socket of blackholeSockets) socket.destroy();
    await close(blackhole);
    await rm(root, { recursive: true, force: true });
  }
});

async function waitForRead(
  client: DockClient,
  instanceId: string,
  predicate: (read: Awaited<ReturnType<DockClient["read"]>>) => boolean,
): Promise<Awaited<ReturnType<DockClient["read"]>>> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const read = await client.read(instanceId);
    if (predicate(read)) return read;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the Work projection");
}

function listen(server: Server): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
}

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}

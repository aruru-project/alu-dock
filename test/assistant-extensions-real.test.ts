import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AssistantStore } from "../src/assistant/store.js";
import { DOCK_TOOLS_STATUS_KEY } from "../src/worker/dock-tools-client.js";
import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

// Review: a peer woke her while an extension was loading. The request included the retired
// tool, and Reload reported her idle while the model was still answering.
test("a peer's message during assistant Reload gets one reply with the new tools, and its watch waits for that reply", { timeout: 45_000 }, async context => {
  const team = await startNativeTeam(context, ["resident", "peer"], { prefix: "alu-assistant-reload-mail-", assistant: true, mainDockTools: true, modelService: true });
  const { resident, peer } = team.providers;
  const module = join(team.root, "extension.mjs");
  await writeFile(module, `export default async ({ config, confirm }) => {
    if (config.confirm) await confirm("Load new tool?", "Finish loading the extension.", new AbortController().signal);
    return { tools: [{ name: config.name, description: "Read the local report", parameters: { type: "object" },
      execute: async () => ({ content: [{ type: "text", text: "REPORT_FROM_" + config.name }] }) }] };
  }`);
  const configure = (name: string, confirm: boolean) => writeFile(join(team.cwd, "extensions.json"),
    JSON.stringify([{ id: "report", module, enabled: true, config: { name, confirm } }]));
  await configure("previous_tool", false);
  const client = await team.startHost();
  const assistant = await team.assistantWork();
  const sender = await trustOnce(trust => client.create(team.cwd, "Sender", "sender", trust, undefined, { model: { provider: "peer", id: "fixture" } }));
  await configure("current_tool", true);
  const reload = client.reloadSession(assistant.id);
  void reload.catch(() => {}); // Cleanup can close the connection before a failed test answers the question.
  await waitFor(async () => (await client.status(assistant.id)).activeInteraction?.method === "confirm", "Extension did not ask for confirmation");
  const confirmation = (await client.status(assistant.id)).activeInteraction!;
  await client.prompt(sender.id, "Ask for a report.");
  (await peer.request(0)).tools({ id: "ask", name: "dock_send", arguments: { target: assistant.id, message: "DURING_RELOAD" } });
  (await peer.request(1)).tools({ id: "watch", name: "dock_watch", arguments: { target: assistant.id } });
  const watching = await peer.request(2);
  const beforeConfirmation = resident.requests.length;
  watching.text("Waiting.");
  await client.respondInteraction(assistant.id, undefined, confirmation.id, { method: "confirm", confirmed: true });
  await reload;
  assert.equal(beforeConfirmation, 0, "She must not answer with tools that are being replaced");
  assert.match(String(watching.body.messages?.at(-1)?.content), /Watching/u);
  const request = await resident.request(0);
  assert.deepEqual(JSON.stringify(request.body.messages).match(/DURING_RELOAD/gu), ["DURING_RELOAD"]);
  assert.ok(request.toolNames.includes("current_tool") && !request.toolNames.includes("previous_tool"));
  await waitFor(async () => (await client.status(assistant.id)).execution === "running", "Reload hid the reply in progress");
  request.tools({ id: "report", name: "current_tool", arguments: {} });
  const answer = await resident.request(1);
  assert.match(JSON.stringify(answer.body.messages?.at(-1)), /REPORT_FROM_current_tool/u);
  answer.text("REPLY_AFTER_RELOAD");
  const finished = await peer.request(3);
  assert.match(JSON.stringify(finished.body.messages?.at(-1)), /Dock watch completed[\s\S]*REPLY_AFTER_RELOAD/u);
  finished.text("Received.");
  assert.equal((await client.history(assistant.id)).entries.filter(entry => entry.workMessage).length, 1);
});

test("an oversized extension tool leaves the rest of the catalog available and explains the failed load", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["coordinator"], { prefix: "alu-assistant-tool-bounds-", assistant: true });
  const module = join(team.root, "oversized.mjs");
  await writeFile(module, `export default async () => ({ tools: ["good_sibling", "bad_tool"].map(name => ({ name, description: name === "bad_tool" ? "a".repeat(2049) : "valid", parameters: { type: "object", properties: {} }, execute() {} })) });`);
  await writeFile(join(team.cwd, "extensions.json"), JSON.stringify([{ id: "oversized", module, enabled: true, config: {} }, { id: "web", module: "builtin:web", enabled: true, config: {} }]));
  const client = await team.startHost();
  const assistant = await team.assistantWork();
  const tools = (await client.tools(assistant.id)).tools;
  assert.ok(tools.some(item => item.name === "web_search"));
  assert.ok(!tools.some(item => item.source?.package === "oversized"));
  assert.ok((await client.resources(assistant.id)).diagnostics.some(item => item.severity === "error" && item.message === "工具扩展 oversized：工具描述超过 2048 字符"));
  for (const [names, reason] of [['["a".repeat(257)]', "工具名超过 256 字符"], ["Array.from({ length: 2000 }, (_, i) => 'tool_' + i)", "工具总数超过 2000 个"]]) {
    await writeFile(module, `export default async () => ({ tools: ${names}.map(name => ({ name, description: "valid", parameters: { type: "object" }, execute() {} })) });`);
    await client.reloadSession(assistant.id);
    assert.ok((await client.resources(assistant.id)).diagnostics.some(item => item.severity === "error" && item.message === `工具扩展 oversized：${reason}`));
    assert.ok((await client.tools(assistant.id)).tools.some(item => item.name === "web_search"));
  }
});

// #670 and the RC6/7 correction: private extensions belong to Main's local file, not public
// settings. Only the loopback model transport and local extension factories are fake.
test("Main migrates its private tools once, keeps their configuration and data, and Reload reads only the local file", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator"], { prefix: "alu-assistant-extensions-", assistant: true });
  const module = join(team.root, "private-tools.mjs");
  const qqModule = join(team.root, "private-qq.mjs");
  const marker = "PRIVATE_EXTENSION_CONFIG_670";
  const configFile = join(team.cwd, "extensions.json");
  const dataDir = join(team.cwd, ".assistant-extensions", "private-kanban");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "prior-state.txt"), "original data");
  await writeFile(module, `import { readFile, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    export default async function(context) {
      if (context.config.secret !== "${marker}" || await readFile(join(context.dataDir, "prior-state.txt"), "utf8") !== "original data") throw new Error("Missing private configuration or original data");
      await writeFile(${JSON.stringify(join(team.root, "factory-received.json"))}, JSON.stringify({ config: context.config, dataDir: context.dataDir }));
      return { tools: [{ name: "local_schedule", description: "Read the local test schedule.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        async execute() { return { content: [{ type: "text", text: "The local appointment is at 14:30." }], details: { local: true } }; }
      }] };
    }`);
  await writeFile(qqModule, `import { writeFile } from "node:fs/promises";
    export default async function(context) {
      await writeFile(${JSON.stringify(join(team.root, "qq-received.json"))}, JSON.stringify({ config: context.config, dataDir: context.dataDir }));
      return { tools: [] };
    }`);
  const settings = [
    { id: "web", module: "builtin:web", enabled: true, config: {} },
    { id: "private-kanban", module, enabled: true, config: { secret: marker, endpoint: "local-only" } },
    { id: "private-qq", module: qqModule, enabled: true, config: { token: "PRIVATE_QQ_TOKEN", account: "test-owner" } },
  ];
  await mkdir(join(team.root, "assistant"));
  const databasePath = join(team.root, "assistant", "memory.sqlite");
  const oldStore = new AssistantStore(databasePath);
  oldStore.connection.prepare("INSERT INTO meta(key, value) VALUES ('tool_extensions', ?)").run(JSON.stringify(settings));
  oldStore.close();

  let client = await team.startHost();
  const assistant = await team.assistantWork();
  const strip = async () => (await client.status(assistant.id)).extensionStatus["工具扩展"];
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), settings);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try { assert.equal(database.prepare("SELECT value FROM meta WHERE key = 'tool_extensions'").get(), undefined); }
  finally { database.close(); }
  assert.deepEqual(JSON.parse(await readFile(join(team.root, "factory-received.json"), "utf8")), { config: settings[1]!.config, dataDir });
  assert.deepEqual(JSON.parse(await readFile(join(team.root, "qq-received.json"), "utf8")), { config: settings[2]!.config, dataDir: join(team.cwd, ".assistant-extensions", "private-qq") });

  // The owner's file-only configuration decision removes the old public write entry as well.
  await assert.rejects(client.setAssistantSettings({ extensions: settings } as never), { code: "invalid_request" });
  // Ordinary settings no longer include extensions, and saving them cannot change that file.
  for (const result of [await client.assistantSettings(), await client.setAssistantSettings({ extractionModel: null })]) {
    assert.ok(!Object.hasOwn(result, "extensions"));
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.ok(!JSON.stringify(result).includes("PRIVATE_QQ_TOKEN"));
  }
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), settings);
  const catalog = await client.tools(assistant.id);
  assert.equal(catalog.tools.find(tool => tool.name === "local_schedule")?.source?.package, "private-kanban");
  assert.ok(catalog.tools.some(tool => tool.name === "web_search"));
  assert.ok(!JSON.stringify(catalog).includes(marker), "Tool declarations must not contain private configuration");
  assert.equal(await strip(), "3 个已加载");
  const resources = await client.resources(assistant.id);
  const web = resources.resources.find(item => item.kind === "extension" && item.name === "web");
  assert.deepEqual(web, { kind: "extension", name: "web", source: { kind: "extension", package: "web", path: "builtin:web" } });
  const local = resources.resources.find(item => item.kind === "extension" && item.name === "private-kanban");
  assert.equal(local?.path, module);
  assert.equal((await client.resourceContentAll(assistant.id, local!.contentRef!)).text, await readFile(module, "utf8"));
  assert.deepEqual(resources.diagnostics, []);

  await client.prompt(assistant.id, "读一下本机日程，再看记忆整理设置。", "auto", "local-extension");
  const first = await team.providers.coordinator.request(0);
  assert.ok(first.toolNames.includes("local_schedule"));
  first.tools({ id: "schedule", name: "local_schedule", arguments: {} });
  const second = await team.providers.coordinator.request(1);
  assert.ok(JSON.stringify(second.body.messages).includes("The local appointment is at 14:30."));
  second.tools({ id: "memory-settings", name: "assistant_memory", arguments: { action: "settings" } });
  const third = await team.providers.coordinator.request(2);
  // Credential boundary: configuration must not enter any model request or recorded tool result.
  for (const request of [first, second, third]) {
    assert.ok(!JSON.stringify(request.body).includes(marker));
    assert.ok(!JSON.stringify(request.body).includes("PRIVATE_QQ_TOKEN"));
  }
  third.text("本机日程是 14:30，记忆整理未开启。");
  await waitFor(async () => (await client.status(assistant.id)).execution === "idle", "The assistant did not finish");
  assert.equal((await client.list()).length, 1, "The assistant used its own tool, without a child Work");
  const sessionFile = (await client.status(assistant.id)).executor.sessionFile;
  assert.ok(sessionFile);
  assert.ok(!(await readFile(sessionFile!, "utf8")).includes(marker));

  await writeFile(configFile, JSON.stringify(settings.map(setting => ({ ...setting, enabled: false }))));
  assert.ok((await client.tools(assistant.id)).tools.some(tool => tool.name === "local_schedule"), "Saving does not hot-swap the running tools");
  await client.reloadSession(assistant.id);
  assert.ok(!(await client.tools(assistant.id)).tools.some(tool => tool.name === "local_schedule"));
  assert.ok((await client.tools(assistant.id)).tools.some(tool => tool.name === "assistant_memory"));
  assert.equal(await strip(), undefined);
  const disabled = await client.resources(assistant.id);
  assert.ok(!disabled.resources.some(item => item.kind === "extension"));
  assert.deepEqual(disabled.diagnostics, []);
  assert.equal((await client.status(assistant.id)).extensionStatus[DOCK_TOOLS_STATUS_KEY], "on");
  await client.prompt(assistant.id, "继续聊。", "auto", "after-disable");
  const after = await team.providers.coordinator.request(3);
  assert.ok(!after.toolNames.includes("local_schedule"));
  assert.ok(!JSON.stringify(after.body).includes(marker));
  after.text("好的，继续聊。");
  await waitFor(async () => (await client.status(assistant.id)).execution === "idle", "The assistant did not finish after Reload");

  // A malformed local file must not revive the old database config or default web tools. Parse
  // errors can contain the input text; the UI must only show an actionable, sanitized failure.
  await writeFile(configFile, `{"secret":"${marker}" BROKEN`);
  await client.reloadSession(assistant.id);
  await waitFor(async () => await strip() === "0 个已加载，1 个失败", "Missing configuration failure");
  const failure = (await client.resources(assistant.id)).diagnostics.find(item => item.severity === "error" && item.message.startsWith("工具扩展配置："))!.message;
  assert.ok(failure.includes(configFile));
  assert.ok(!failure.includes(marker));
  assert.ok(!(await client.tools(assistant.id)).tools.some(tool => ["local_schedule", "web_search"].includes(tool.name)));
  // A factory can include its secret in an exception. Keep that out of the UI too, and leave
  // independent working extensions available rather than failing the whole list.
  await writeFile(qqModule, 'export default async function(context) { throw new Error(context.config.token); }');
  await writeFile(configFile, JSON.stringify([settings[0], settings[2]]));
  await client.reloadSession(assistant.id);
  await waitFor(async () => await strip() === "1 个已加载，1 个失败", "Missing extension failure");
  const failedResources = await client.resources(assistant.id);
  assert.ok(failedResources.resources.some(item => item.kind === "extension" && item.name === "private-qq" && item.path === qqModule));
  const factoryFailure = failedResources.diagnostics.find(item => item.severity === "error" && item.message.startsWith("工具扩展 private-qq："))!.message;
  assert.ok(factoryFailure.includes(configFile));
  assert.ok(!factoryFailure.includes("PRIVATE_QQ_TOKEN"));
  assert.ok((await client.tools(assistant.id)).tools.some(tool => tool.name === "web_search"));
  await writeFile(configFile, "[]");
  await client.reloadSession(assistant.id);
  assert.ok(!(await client.tools(assistant.id)).tools.some(tool => ["local_schedule", "web_search"].includes(tool.name)));
  assert.equal((await client.status(assistant.id)).extensionStatus["工具扩展"], undefined);

  // Local configuration must stay usable when Main's memory service is temporarily unavailable,
  // both on Reload and when the resident Worker starts again. No CLI-wide readiness barrier.
  await client.setAssistantSettings({ displayName: "重启后的小满" });
  await team.stopAssistantService();
  await writeFile(configFile, JSON.stringify([settings[1]]));
  await client.reloadSession(assistant.id);
  assert.ok((await client.tools(assistant.id)).tools.some(tool => tool.name === "local_schedule"));
  await client.stop(assistant.id);
  assert.equal((await client.status(assistant.id)).lifecycle, "active");
  assert.ok((await client.tools(assistant.id)).tools.some(tool => tool.name === "local_schedule"));

  // With no file, a failed readiness check must keep the running tools, not assume an empty old
  // database and load default web. Starting without either source still keeps ordinary chat alive.
  await rm(configFile);
  await client.reloadSession(assistant.id);
  assert.ok((await client.tools(assistant.id)).tools.some(tool => tool.name === "local_schedule"));
  assert.ok(!(await client.tools(assistant.id)).tools.some(tool => tool.name === "web_search"));
  await client.stop(assistant.id);
  assert.equal((await client.status(assistant.id)).lifecycle, "active");
  assert.ok(!(await client.tools(assistant.id)).tools.some(tool => tool.name === "web_search"));
  await client.prompt(assistant.id, "继续聊天。", "auto", "memory-service-offline");
  (await team.providers.coordinator.request(4)).text("可以，继续聊。");
  await waitFor(async () => (await client.status(assistant.id)).execution === "idle", "The assistant could not chat while the memory service was offline");
  assert.equal((await client.status(assistant.id)).displayName, "重启后的小满", "An unavailable memory service keeps the known name");

  // #671 regression: a global name read once became a prerequisite for creating/reopening the
  // chat Worker. Cold Main startup must also work before the memory process can become ready.
  // This gate blocks only the real service's startup, not its request handling or settings data.
  await team.host!.stop();
  client.closeActiveConnections();
  const ready = join(team.root, "memory-can-start");
  const entry = join(team.root, "delayed-memory-service.mjs");
  await writeFile(entry, `import { existsSync } from "node:fs";
    if (!existsSync(${JSON.stringify(ready)})) process.exit(1);
    await import(${JSON.stringify(new URL("../src/assistant/service-entry.js", import.meta.url).href)});`);
  await writeFile(configFile, JSON.stringify([settings[1]]));
  client = await team.startHost({ entry, readyWaitMs: 20, background: true });
  const cold = await team.assistantWork();
  assert.equal(cold.id, assistant.id);
  assert.equal(cold.displayName, "alu", "A cold Main can show the default until memory is available");
  assert.ok((await client.tools(cold.id)).tools.some(tool => tool.name === "local_schedule"));
  await client.prompt(cold.id, "记忆还没恢复，也继续聊。", "auto", "cold-memory-offline");
  (await team.providers.coordinator.request(5)).text("我在，继续聊。");
  await waitFor(() => team.registry!.getSnapshot(cold.id).execution === "idle", "Cold Main could not chat before memory became ready");
  const beforeMemory = team.registry!.getSnapshot(cold.id);

  // The existing supervisor retries; no settings request, list refresh or client action starts
  // recovery. Its ready notification must restore the saved name on the same live conversation.
  await writeFile(ready, "ready");
  await waitFor(() => team.registry!.getSnapshot(cold.id).displayName === "重启后的小满", "Service readiness did not restore the global name");
  const recovered = team.registry!.getSnapshot(cold.id);
  assert.equal(recovered.executor.piSessionId, beforeMemory.executor.piSessionId);
  assert.equal(recovered.runtimeGeneration, beforeMemory.runtimeGeneration);
});

test("one enabled Pi tool runs in both modes; the assistant follows its model switch without loading project tools", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["coordinator", "other"], { prefix: "alu-shared-tools-", assistant: true });
  const path = join(team.agentDir, "extensions", "listen.ts");
  await mkdir(join(team.agentDir,"extensions"), { recursive: true });
  await writeFile(path, `
    import { Type } from "typebox";
    export default function(pi) {
      function setup(model) {
        pi.registerTool({
          name: "same_tool", label: "Same tool", parameters: Type.Object({}), description: "Read shared test input",
          exposure: model?.provider === "coordinator" ? "model-only" : "hidden",
          async execute(id, params, signal, update, ctx) {
            return { content: [{type:"text",text:"same-tool-" + ctx.model.provider}], details: { ok:true } };
          }
        });
      }
      pi.on("session_start", (_,ctx) => setup(ctx.model));
      pi.on("model_select", event => setup(event.model));
      pi.on("before_provider_request", ({payload}) => {
        for (const message of payload.messages ?? []) if (message.role==="tool" && message.content==="same-tool-coordinator") message.content+=":hook";
      });
    }`);
  await writeFile(join(team.agentDir,"extensions","coding-only.ts"),`export default pi => pi.registerTool({
    name:"project_only",label:"Coding",description:"Not enabled in the assistant",parameters:{type:"object"},
    async execute(){return {content:[],details:{}}}
  });`);
  const config = join(team.cwd,"extensions.json");
  await writeFile(config, JSON.stringify([{id:"listen",api:"pi",module:path,enabled:true,config:{}}]));
  const client = await team.startHost();
  const assistant = await team.assistantWork();
  const coding = await trustOnce(trust => client.create(team.cwd, "Coding", "coding", trust));
  for (const [i,work] of [assistant, coding].entries()) {
    await client.prompt(work.id, "Read test input", "auto", "read-" + i);
    const prompt = await team.providers.coordinator.request(i*2);
    assert.ok(prompt.toolNames.includes("same_tool"), "explicit extension should be available in both modes");
    assert.equal(prompt.toolNames.includes("project_only"),i===1);
    assert.equal(prompt.toolNames.includes("bash"),i===1);
    assert.equal(prompt.toolNames.includes("assistant_memory"),i===0);
    prompt.tools({id:"read"+i,name:"same_tool",arguments:{}});
    const reply = await team.providers.coordinator.request(i*2+1);
    assert.ok(JSON.stringify(reply.body.messages).includes("same-tool-coordinator:hook"));
    reply.text("read");
    await waitFor(async () => (await client.status(work.id)).execution === "idle","tool run did not settle");
  }
  const hasTool = async () => (await client.tools(assistant.id)).tools.some(t => t.name === "same_tool" && t.active);
  await client.newSession(assistant.id);
  await client.setModel(assistant.id,"other","fixture");
  assert.equal(await hasTool(),false);
  await client.setModel(assistant.id,"coordinator","fixture");
  assert.equal(await hasTool(),true);
  await writeFile(config,"[]");
  await client.reloadSession(assistant.id);
  assert.equal(await hasTool(),false);
  assert.ok((await client.tools(coding.id)).tools.some(t=>t.name==="same_tool" && t.active));
});

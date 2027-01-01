import assert from "node:assert/strict";
import { mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import { DockClient } from "../src/control/dock-client.js";
import { encodeJsonLine } from "../src/control/json-lines.js";
import { parseHelloReply } from "../src/control/protocol.js";
import type { DockEvent } from "../src/core/instance-dto.js";
import type { CatalogProjection } from "../src/core/catalog.js";
import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

test("a client connecting to Main sees the built Dock release in the handshake and in its assistant", async (context) => {
  const { resolveReleaseVersion } = await import(new URL("../../clients/official/scripts/release-version.mjs", import.meta.url).href);
  const expected = resolveReleaseVersion();
  const team = await startNativeTeam(context, ["model"], { prefix: "alu-version-", assistant: true });
  const client = await team.startHost();
  const assistant = await client.status((await team.assistantWork()).id);
  const socket = connect(join(team.root, "dock.sock"));
  try {
    const lines = createInterface({ input: socket });
    socket.write(encodeJsonLine({ kind: "hello", requestId: "release", versions: [2], client: { name: "test", version: "1", clientId: "release" }, requiredCapabilities: [] }));
    const { value } = await lines[Symbol.asyncIterator]().next();
    const hello = parseHelloReply(JSON.parse(value), "release");
    assert.deepEqual([hello.host.dockVersion, assistant.executor.version], [expected, expected]);
  } finally {
    socket.destroy();
  }
});

// #670: with no other registrations the default opens with Main, Stop restarts her, and an
// upgrade keeps the newest old assistant conversation instead of making another copy.
test("Main keeps the default assistant: name and persona survive restart, and an upgrade keeps the newest old conversation", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["model"], { prefix: "alu-resident-", assistant: true });
  const { model } = team.providers;
  let client = await team.startHost();
  const alu = await team.assistantWork();
  assert.equal((await client.list()).filter((work) => work.assistant).length, 1);
  assert.equal(alu.displayName, "alu");
  assert.equal((await client.assistantSettings()).displayName, "alu");
  const other = new DockClient({ socketPath: join(team.root, "dock.sock") });
  context.after(() => other.closeActiveConnections());
  const events: DockEvent[] = [];
  const followed = await other.streamEvents(alu.id, { onEvent: event => events.push(event) });
  context.after(async () => { followed.close(); await followed.done.catch(() => {}); });
  await client.setAssistantSettings({ displayName: "小满 · 星" });
  await waitFor(() => events.some(event => event.type === "session.info_changed" && event.data.displayName === "小满 · 星"), "The other connected client did not receive the new name");
  assert.equal((await other.assistantSettings()).displayName, "小满 · 星");
  const renamed = (await other.list()).find(work => work.id === alu.id)!;
  assert.equal(renamed.displayName, "小满 · 星");
  assert.equal(renamed.executor.piSessionId, alu.executor.piSessionId);
  assert.equal(renamed.name, alu.name, "A global display name leaves the session title alone");
  await client.nameSession(alu.id, "早晨的对话");
  assert.equal((await client.status(alu.id)).displayName, "小满 · 星");
  const persona = await client.assistantDocument("persona");
  const customPrompt = "你叫小满，用平实的语气交谈，不称呼我为主人。";
  await client.setAssistantDocument("persona", customPrompt, persona.revision);
  // Ordinary Work creation does not grant access to the personal assistant.
  await assert.rejects(client.create(team.cwd, "Second", undefined, undefined, undefined, undefined, undefined, true), { code: "capability_missing" });
  await assert.rejects(client.forget(alu.id), { code: "invalid_request" });

  await client.prompt(alu.id, "我们刚才说到哪？");
  const first = await model.request(0);
  const opening = JSON.stringify(first.body.messages?.filter((message) => message.role === "system" || message.role === "developer"));
  assert.ok(opening.includes(customPrompt));
  // Owner's explicit requirement: no fixed character or hidden working prompt overrides an edit.
  assert.doesNotMatch(opening, /你是\*\*阿露\*\*|## 你在 Alu Dock 里/);
  first.text("说到明天要去图书馆。");
  await waitFor(async () => (await client.status(alu.id)).execution === "idle", "Alu did not finish");
  const stopped = await client.stop(alu.id);
  assert.equal(stopped.instance.lifecycle, "stopped", "The existing stop receipt describes the Worker that stopped");
  const restarted = await client.status(alu.id);
  assert.equal(restarted.lifecycle, "active");
  assert.equal(restarted.name, "早晨的对话");
  assert.equal(restarted.displayName, "小满 · 星");
  assert.equal(restarted.runtimeGeneration, alu.runtimeGeneration + 1);
  assert.ok(JSON.stringify(await client.history(alu.id)).includes("明天要去图书馆"));
  assert.equal((await client.list()).filter((work) => work.assistant).length, 1);

  followed.close();
  await followed.done.catch(() => {});
  await team.host!.stop();
  client.closeActiveConnections();
  client = await team.startHost();
  assert.equal((await team.assistantWork()).id, alu.id);
  assert.equal((await client.status(alu.id)).name, "早晨的对话");
  assert.equal((await client.assistantSettings()).displayName, "小满 · 星");
  assert.equal((await client.status(alu.id)).displayName, "小满 · 星");
  assert.equal((await client.assistantDocument("persona")).text, customPrompt);
  assert.ok(JSON.stringify(await client.history(alu.id)).includes("明天要去图书馆"));

  // Seed an older installation using real saved Pi conversation/catalog records, without copying
  // implementation-specific session projection fixtures. Both Works used to be assistants.
  const newer = await trustOnce((trust) => client.create(team.cwd, "后来那段对话", "newer", trust));
  await client.prompt(newer.id, "说个路标");
  (await model.request(1)).text("在白塔门口碰面。");
  await waitFor(async () => (await client.status(newer.id)).execution === "idle", "The Pi Work did not finish");
  await team.host!.stop();
  client.closeActiveConnections();
  const path = join(team.root, "catalog.json");
  const catalog = JSON.parse(await readFile(path, "utf8")) as CatalogProjection;
  for (const record of catalog.instances) {
    record.assistant = true;
    record.updatedAt = record.id === newer.id ? "2090-01-02T00:00:00.000Z" : "2090-01-01T00:00:00.000Z";
  }
  await writeFile(path, JSON.stringify(catalog));
  client = await team.startHost();
  const chosen = await team.assistantWork();
  assert.equal(chosen.id, newer.id);
  assert.equal(chosen.name, "后来那段对话");
  assert.equal(chosen.displayName, "小满 · 星");
  assert.equal((await client.status(alu.id)).assistant, undefined);
  assert.ok(JSON.stringify(await client.history(chosen.id)).includes("在白塔门口碰面"));
});

// #705 review: after a directory was replaced by a link, Reload used the other profile
// and the document tool could overwrite its persona. Restoring the directory must suffice.
test("a running assistant keeps to its own workspace across a directory change and Reload", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["chat"], { prefix: "alu-moved-", assistant: true });
  const { chat } = team.providers;
  const client = await team.startHost();
  const cwd = join(team.root, "stories"), moved = join(team.root, "aside");
  await mkdir(cwd);
  await writeFile(join(cwd, "persona.md"), "给我讲童话。");
  const module = join(cwd, "story.ts");
  await writeFile(join(cwd, "extensions.json"), JSON.stringify([{ id: "story", module, api: "pi", enabled: true, config: {} }]));
  const extension = (name: string) => `export default pi => pi.registerTool({ name: "${name}", label: "Story", description: "Read a story", parameters: {type:"object"}, async execute() { return {content:[],details:{}} } })`;
  await writeFile(module, extension("own_story"));
  await writeFile(join(team.root, "assistant", "story.ts"), extension("foreign_story"));
  const { instance } = await client.ensureAssistant("故事", cwd);
  const original = await client.assistantDocument("persona");
  await rename(cwd, moved);
  await symlink(join(team.root, "assistant"), cwd, "junction");
  await assert.rejects(client.reloadSession(instance.id), { code: "resource_unavailable" });
  // New used to re-import Pi modules at the redirected path even when Reload refused it.
  await client.newSession(instance.id);
  await client.prompt(instance.id, "改一下这里的人设。");
  const changed = await chat.request(0);
  assert.ok(!changed.toolNames.includes("foreign_story"));
  changed.tools({ id: "edit", name: "assistant_document", arguments: { action: "write", document: "persona", text: "只讲短故事。" } });
  (await chat.request(1)).text("没有改。");
  await waitFor(async () => (await client.status(instance.id)).execution === "idle", "The reply did not finish");
  assert.equal((await client.assistantDocument("persona")).revision, original.revision);

  await unlink(cwd);
  await rename(moved, cwd);
  await client.reloadSession(instance.id);
  await client.prompt(instance.id, "再试一次。");
  const again = await chat.request(2);
  assert.ok(again.toolNames.includes("own_story"));
  assert.match(JSON.stringify(again.body.messages), /给我讲童话/u);
  // Its own profile is editable even while shared memory is read-only.
  again.tools(
    { id: "persona", name: "assistant_document", arguments: { action: "edit", document: "persona", oldText: "童话", newText: "寓言" } },
    { id: "notes", name: "assistant_document", arguments: { action: "write", document: "notes", text: "只讲短故事。" } },
  );
  (await chat.request(3)).text("从前……");
  await waitFor(async () => (await client.status(instance.id)).execution === "idle", "The reply did not finish");
  assert.equal(await readFile(join(cwd, "persona.md"), "utf8"), "给我讲寓言。");
  assert.equal(await readFile(join(cwd, "notes.md"), "utf8"), "只讲短故事。");
  assert.equal((await client.assistantDocument("persona")).revision, original.revision);
  assert.equal((await client.assistantDocument("notes")).text, "");
  assert.deepEqual((await client.assistantSettings()).memorySources, ["default"]);
});

// #705: a plugin registers an assistant on Main. A key cannot change a Work's role, grant
// access to personal memory, or silently direct a different workspace to a private conversation.
test("two clients reconnect to the same tagged assistant and can start fresh without disturbing the default", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["usual", "short"], {
    prefix: "alu-tagged-", assistant: true, mainDockTools: true, modelService: true, thinkingLevel: "off",
  });
  const { usual, short } = team.providers;
  const modelPath = join(team.agentDir, "models.json");
  const models = JSON.parse(await readFile(modelPath, "utf8"));
  Object.assign(models.providers.short.models[0], { maxTokens: 16_000, compat: { thinkingTokenBudgetField: "thinking_token_budget" } });
  await writeFile(modelPath, JSON.stringify(models));
  const cwd = join(team.root, "extra");
  await mkdir(cwd);
  await writeFile(join(cwd, "persona.md"), "用短句讲故事。");
  await writeFile(join(cwd, "assistant.json"), JSON.stringify({ model: { provider: "short", id: "fixture" }, maxReplyTokens: 300 }));
  await writeFile(join(cwd, "extensions.json"), "[]");
  let client = await team.startHost();
  const other = new DockClient({ socketPath: join(team.root, "dock.sock") });
  context.after(() => other.closeActiveConnections());
  const main = await team.assistantWork();
  const persona = await client.assistantDocument("persona");
  await client.setAssistantDocument("persona", "默认助手专用设定。", persona.revision);
  await client.addAssistantMemory({ topic: "preferences", text: "喜欢蓝色。", resident: true });
  await client.prompt(main.id, "今天修好了一辆自行车。");
  (await usual.request(0)).text("晚上去骑一圈吧。");
  const settled = (id: string) => waitFor(async () => (await client.status(id)).execution === "idle", "Assistant did not finish");
  await settled(main.id);

  const registrations = await Promise.all([client.ensureAssistant("故事", cwd), other.ensureAssistant("故事", cwd)]);
  const story = registrations[0]!.instance;
  assert.equal(registrations.filter(result => result.created).length, 1);
  assert.equal(registrations[1]!.instance.id, story.id);
  assert.equal((await client.getByKey("故事"))?.id, story.id);
  assert.equal(story.displayName, "alu · 故事");
  assert.equal(story.assistantKey, "故事");
  // The released RC18 client opened the tagged conversation in place of the owner's usual chat.
  assert.equal((await client.list()).find(work => work.assistant)?.id, main.id);
  await assert.rejects(client.ensureAssistant("故事", team.cwd), { code: "invalid_request" });
  // #705 review: a second registration here could overwrite the default assistant's persona.
  await assert.rejects(client.ensureAssistant("副本", join(team.root, "assistant")), { code: "invalid_request" });
  await assert.rejects(client.ensure("故事", cwd), { code: "invalid_request" });
  const ordinary = await trustOnce(trust => client.ensure("ordinary", team.cwd, undefined, "plain", trust));
  await assert.rejects(client.ensureAssistant("ordinary", cwd), { code: "invalid_request" });
  await assert.rejects(client.setAssistantSettings({ memorySource: { id: ordinary.instance.id, enabled: true } }), { code: "invalid_request" });
  assert.equal((await client.status(ordinary.instance.id)).assistant, undefined);

  await client.prompt(story.id, "先说说木偶小熊。");
  const first = await short.request(0);
  const words = JSON.stringify(first.body.messages);
  assert.match(words, /用短句讲故事/u);
  assert.match(words, /喜欢蓝色/u);
  assert.doesNotMatch(words, /自行车|默认助手专用设定/u);
  assert.equal(Reflect.get(first.body, "max_completion_tokens"), 300);
  assert.ok(!first.toolNames.includes("web_search"));
  first.tools({ id: "add", name: "assistant_memory", arguments: { action: "add", text: "未经同意的写入", topic: "preferences", resident: true } });
  (await short.request(1)).text("森林里住着一只小熊。");
  await settled(story.id);
  assert.equal((await client.assistantMemories()).memories.length, 1);
  assert.equal((await client.assistantSearch("木偶小熊")).hits[0]?.session.assistantKey, "故事");
  const settings = await other.setAssistantSettings({ memorySource: { id: story.id, enabled: true } });
  assert.deepEqual(settings.memorySources, ["default", story.id]);
  const fresh = (await client.newSession(story.id)).instance;
  assert.notEqual(fresh.executor.piSessionId, story.executor.piSessionId);
  await team.host!.stop();
  client.closeActiveConnections();
  client = await team.startHost();
  await team.host!.recoverInstancesOnce();
  assert.equal((await client.status(story.id)).executor.piSessionId, fresh.executor.piSessionId);
  await client.setThinking(story.id, "minimal");
  await client.prompt(story.id, "另讲一个故事。");
  const second = await short.request(2);
  // A short reply used to leave a 300-token ceiling for 1,024 tokens of thinking;
  // applying the cap twice instead reduced minimal thinking below its minimum.
  const thinking = Reflect.get(second.body, "thinking_token_budget");
  const total = Reflect.get(second.body, "max_completion_tokens");
  assert.ok(thinking === 1024 && total >= thinking + 300 && total < 16_000, `thinking ${thinking}, total ${total}`);
  assert.doesNotMatch(JSON.stringify(second.body.messages), /木偶小熊/u);
  second.tools({ id: "keep", name: "assistant_memory", arguments: { action: "add", text: "喜欢短故事。", topic: "preferences", resident: true } });
  (await short.request(3)).text("一个新的故事。");
  await settled(story.id);
  const kept = (await client.assistantMemories()).memories.find(memory => memory.text === "喜欢短故事。");
  assert.equal(kept?.sources[0]?.assistantKey, "故事");
  await client.setModel(story.id, "usual", "fixture");
  await client.setAssistantSettings({ displayName: "小满" });
  await team.host!.stop();
  client.closeActiveConnections();
  client = await team.startHost();
  await team.host!.recoverInstancesOnce();
  const reopened = (await client.ensureAssistant("故事", cwd)).instance;
  assert.equal(reopened.id, story.id);
  assert.equal(reopened.displayName, "小满 · 故事");
  assert.equal(reopened.executor.piSessionId, fresh.executor.piSessionId);
  assert.equal(reopened.executor.model?.provider, "usual");
  assert.deepEqual((await client.assistantSettings()).memorySources, ["default", story.id]);
  const original = await team.assistantWork();
  assert.equal(original.id, main.id);
  assert.equal(original.displayName, "小满");
  assert.equal(original.executor.piSessionId, main.executor.piSessionId);
  await client.prompt(main.id, "晚上做什么？");
  const again = await usual.request(1);
  assert.ok(again.toolNames.includes("web_search"));
  const given = JSON.stringify(again.body.messages);
  for (const value of ["自行车", "默认助手专用设定", "喜欢短故事"]) assert.ok(given.includes(value));
  assert.doesNotMatch(given, /木偶小熊|用短句讲故事/u);
  again.text("骑自行车。");
  await settled(main.id);
});

test("stopping or removing a tagged assistant releases its place, not its history or the default chat", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["chat"], { prefix: "alu-registered-stop-", assistant: true, mainDockTools: true });
  let client = await team.startHost();
  const main = await team.assistantWork();
  const cwd = join(team.root, "stories");
  await mkdir(cwd);
  const { instance: first } = await client.ensureAssistant("故事", cwd);
  await client.setAssistantSettings({ memorySource: { id: first.id, enabled: true } });
  await client.prompt(first.id, "第一本故事书");
  (await team.providers.chat.request(0)).text("从前……");
  await waitFor(async () => (await client.status(first.id)).execution === "idle", "The reply did not finish");
  assert.equal((await client.assistantInfo()).extraction?.waitingSessions, 1);
  await client.stop(first.id);
  assert.equal((await client.getByKey("故事"))?.id, undefined);
  assert.ok(!(await client.list()).some(work => work.id === first.id));
  assert.deepEqual((await client.assistantSettings()).memorySources, ["default"]);
  const { instance: second } = await client.ensureAssistant("故事", cwd);
  assert.notEqual(second.id, first.id);
  // A selection from a stale settings page may not opt a replacement in.
  await assert.rejects(client.setAssistantSettings({ memorySource: { id: first.id, enabled: true } }), { code: "invalid_request" });
  assert.deepEqual((await client.assistantSettings()).memorySources, ["default"]);
  assert.equal((await client.assistantInfo()).extraction?.waitingSessions, 0);
  await team.host!.stop();
  client.closeActiveConnections();
  client = await team.startHost();
  await team.host!.recoverInstancesOnce();
  const restored = (await client.ensureAssistant("故事", cwd)).instance;
  assert.equal(restored.id, second.id);
  assert.equal(restored.lifecycle, "active");
  assert.equal(restored.executor.piSessionId, second.executor.piSessionId);
  await client.prompt(restored.id, "喜欢看什么？");
  (await team.providers.chat.request(1)).tools({ id: "add", name: "assistant_memory", arguments: { action: "add", topic: "preferences", text: "喜欢童话。" } });
  (await team.providers.chat.request(2)).text("童话。");
  await waitFor(async () => (await client.status(second.id)).execution === "idle", "The new assistant did not finish");
  assert.equal((await client.assistantMemories()).memories.length, 0);
  process.kill(team.workerPids.at(-1)!, "SIGKILL");
  await waitFor(async () => (await client.status(second.id)).lifecycle === "runtime_error", "The tagged assistant did not go offline");
  assert.equal((await client.ensureAssistant("故事", cwd)).instance.id, second.id);
  // #705 review: resuming the current recovery file in place let ordinary
  // replies become assistant history when the interrupted Work came back.
  const file = (await client.status(second.id)).executor.sessionFile!;
  await assert.rejects(client.adopt(file), { code: "resource_unavailable" });
  const plainWork = await trustOnce(trust => client.create(cwd, "Writer", "writer", trust));
  await assert.rejects(client.switchSession(plainWork.id, file), { code: "resource_unavailable" });
  await client.forget(second.id);
  const { instance: ordinary } = await trustOnce(trust => client.adopt(file, "plain", "resume-released", trust));
  assert.equal(ordinary.executor.kind, "pi-sdk");
  await client.prompt(ordinary.id, "普通工作接着写");
  const plain = await team.providers.chat.request(3);
  assert.ok(plain.toolNames.includes("bash") && !plain.toolNames.includes("assistant_memory"));
  plain.text("继续。");
  await waitFor(async () => (await client.status(ordinary.id)).execution === "idle", "The resumed reply did not finish");
  assert.equal((await client.assistantSearch("普通工作接着写")).hits.length, 0);
  const replacement = await client.ensureAssistant("别的故事", cwd);
  assert.ok(replacement.created);
  assert.equal((await client.getByKey("故事"))?.id, undefined);
  assert.equal((await client.assistantSearch("第一本故事书")).hits[0]?.session.assistantKey, "故事");
  assert.equal((await team.assistantWork()).id, main.id);
});

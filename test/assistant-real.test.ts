import assert from "node:assert/strict";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { DOCK_VERSION } from "../src/version.js";
import type { DockClient } from "../src/control/dock-client.js";
import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

const settled = (client: DockClient, id: string) => waitFor(async () => (await client.status(id)).execution === "idle", "The Work did not finish its turn");
const systemMessages = (body: { messages?: Array<{ role: string; content?: unknown }> }) => body.messages?.filter((message) => message.role === "system" || message.role === "developer") ?? [];
const systemPrompt = (body: { messages?: Array<{ role: string; content?: unknown }> }) => JSON.stringify(systemMessages(body));
/** What a model request says about one offered tool: its description and those of its arguments. */
function toolText(tools: unknown, name: string): string {
  type Offered = { function: { name: string; description?: string; parameters?: { properties?: Record<string, { description?: string }> } } };
  const tool = (tools as Offered[] | undefined)?.find((item) => item.function.name === name)?.function;
  assert.ok(tool, `${name} is offered`);
  return [tool.description, ...Object.values(tool.parameters?.properties ?? {}).map((property) => property.description)].filter(Boolean).join("\n");
}

// Cards #295 and #667: only the resident uses her persona, notes and memory, even when
// a coding Work in the same directory includes assistant-like fields in its configuration.
test("a Work opened as the assistant is her: it loads her persona and notes, answers with her own tools only, and her conversations can be searched later", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator"], { prefix: "alu-assistant-", assistant: true });
  const { coordinator } = team.providers;
  // The project's instructions already exist when Main starts the assistant.
  await mkdir(join(team.cwd, ".pi"));
  await writeFile(join(team.cwd, ".pi", "SYSTEM.md"), "PROJECT SYSTEM TEXT");
  await writeFile(join(team.cwd, "AGENTS.md"), "PROJECT RULES TEXT");
  const client = await team.startHost();
  const notes = await client.assistantDocument("notes");
  await client.setAssistantDocument("notes", "主人的猫叫团子。", notes.revision);
  const alu = await team.assistantWork();
  assert.equal(alu.assistant, true);
  assert.equal(alu.executor.kind, "dock-assistant");
  const plain = await trustOnce((trust) => client.create(team.cwd, "Plain", "plain-create", trust, undefined, { mode: "assistant", assistant: true }));
  assert.equal(plain.assistant, undefined);

  await client.prompt(alu.id, "我家猫叫什么来着？", "auto", "alu-ask");
  const asked = await coordinator.request(0);
  assert.equal(asked.headers["user-agent"], `AluDock-Assistant/${DOCK_VERSION} (${process.platform}; node/${process.version}; ${process.arch})`, "Assistant chat User-Agent");
  const prompt = systemMessages(asked.body).map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
  assert.ok(prompt.startsWith("## 身份\n\n你是**阿露**"), `The prompt opens with her persona: ${prompt.slice(0, 200)}`);
  assert.ok(prompt.includes("主人的猫叫团子。"), "The assistant loads the owner's notes");
  // Card #667: she is not a coding Work. The project's rules belong to the Works that work there.
  assert.ok(!prompt.includes("PROJECT SYSTEM TEXT") && !prompt.includes("PROJECT RULES TEXT") && !prompt.includes("You are an expert coding assistant"), "Nothing of the project or of Pi's coding prompt is loaded for her");
  assert.ok(asked.toolNames.includes("assistant_search") && asked.toolNames.includes("dock_spawn"));
  // Her Dock tools are explained in her own words: no conversation of hers is copied to a child Work,
  // and no usage guide is named for her to read. A Pi Work's keep theirs.
  const herDockText = asked.toolNames.filter((name) => name.startsWith("dock_")).map((name) => toolText(asked.body.tools, name)).join("\n");
  assert.ok(toolText(asked.body.tools, "dock_spawn").includes("It sees only the task you write"), "Her dock_spawn tells her what a child Work sees");
  assert.ok(!/withContext|copy context|Usage guide/u.test(herDockText), `Her Dock tools describe no conversation copy and no usage guide: ${herDockText}`);
  asked.text("团子呀，这都忘了？");
  await settled(client, alu.id);
  assert.deepEqual((await client.history(alu.id)).entries.filter((entry) => entry.visibility === "conversation").map((entry) => entry.source), ["user", "assistant"]);

  await client.prompt(plain.id, "随便聊聊天气（不该记住）", "auto", "plain-ask");
  const plainAsked = await coordinator.request(1);
  assert.ok(/withContext[\s\S]*Usage guide/u.test(toolText(plainAsked.body.tools, "dock_spawn")), "A Pi Work's dock_spawn still offers a conversation copy and names its usage guide");
  // Card #295: a Work not opened as her neither reads nor writes her memory.
  assert.ok(!plainAsked.toolNames.includes("assistant_search") && !plainAsked.toolNames.includes("assistant_memory"));
  assert.ok(!systemPrompt(plainAsked.body).includes("团子"), "A Work not opened as the assistant knows nothing of her");
  assert.ok(systemPrompt(plainAsked.body).includes("PROJECT SYSTEM TEXT"), "A Work not opened as her still uses the project's SYSTEM.md");
  plainAsked.text("晴。");
  await settled(client, plain.id);

  // Her conversation reaches Main with where it came from; the other Work's does not.
  await waitFor(async () => (await client.assistantSearch("团子")).hits.length === 1, "The assistant's conversation was not recorded");
  const found = await client.assistantSearch("团子");
  assert.equal(found.hits[0]!.kind, "assistant");
  assert.equal(found.hits[0]!.session.workId, alu.id);
  assert.equal((await client.assistantSearch("天气")).hits.length, 0, "Card #295: a Work not opened as her is not recorded");
  const around = await client.assistantContext(found.hits[0]!.session.sessionId, found.hits[0]!.entryId, 5, 5);
  assert.deepEqual(around.entries.map((entry) => entry.text), ["我家猫叫什么来着？", "团子呀，这都忘了？"]);

  // She searches her memory herself, with a two-character word.
  await client.prompt(alu.id, "上次说的猫叫啥？自己查。", "auto", "alu-recall");
  (await coordinator.request(2)).tools({ id: "recall", name: "assistant_search", arguments: { query: "团子" } });
  const recalled = await coordinator.request(3);
  assert.ok(JSON.stringify(recalled.body.messages).includes("团子呀，这都忘了？"), "Her search returns the earlier reply");
  recalled.text("团子。");
  await settled(client, alu.id);

  // Continued after a crash, the Work is still her, with her conversation and the notes as they are now.
  const current = await client.assistantDocument("notes");
  await client.setAssistantDocument("notes", "主人的猫叫团子，狗叫豆包。", current.revision);
  process.kill(team.workerPids[0]!, "SIGKILL");
  await waitFor(async () => (await client.status(alu.id)).lifecycle === "runtime_error", "The crash was not observed");
  await team.assistantWork();
  assert.equal((await client.status(alu.id)).assistant, true);
  await client.prompt(alu.id, "狗呢？", "auto", "alu-dog");
  const dog = await coordinator.request(4);
  assert.ok(systemPrompt(dog.body).includes("狗叫豆包"), "A continued Work loads her again, as she is now");
  assert.ok(JSON.stringify(dog.body.messages).includes("团子呀，这都忘了？"), "A continued Work has its conversation back");
  dog.text("豆包。");
  await settled(client, alu.id);
});

// #705: New starts a different conversation in this Work. Only shared memory and pending work carry over.
test("New leaves the assistant's previous words searchable and keeps the new conversation even if Main restarts before a reply", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["default", "selected"], { prefix: "alu-new-", assistant: true });
  let client = await team.startHost();
  const alu = await team.assistantWork(), chat = team.providers.selected;
  await client.setModel(alu.id, "selected", "fixture");
  await client.setThinking(alu.id, "low");
  await client.prompt(alu.id, "等会儿提醒我看邮件。", "auto", "remind");
  (await chat.request(0)).tools({ id: "later", name: "assistant_remind", arguments: { action: "set", inMinutes: 60, text: "去收邮件" } });
  (await chat.request(1)).text("一个小时后提醒你。");
  await settled(client, alu.id);
  await client.prompt(alu.id, "旧话题是橙色风筝。", "auto", "old-chat");
  (await chat.request(2)).text("记得了。");
  await settled(client, alu.id);
  await client.addAssistantMemory({ topic: "owner", text: "主人喜欢晴天。", resident: true });
  await client.setAssistantSettings({ handoff: { startTokens: 10, keepRecentTokens: 1, prompt: "记录早先的话题。" } });
  await client.prompt(alu.id, "/retry-handoff");
  const writing = await chat.request(3);
  assert.match(systemPrompt(writing.body), /记录早先的话题/u);

  const previousFile = (await client.status(alu.id)).executor.sessionFile!;
  const { instance: fresh, cancelled } = await client.newSession(alu.id);
  assert.equal(cancelled, false);
  assert.equal(fresh.id, alu.id);
  assert.equal(fresh.cwd, alu.cwd);
  assert.equal(fresh.runtimeGeneration, alu.runtimeGeneration + 1);
  assert.notEqual(fresh.executor.piSessionId, alu.executor.piSessionId);
  assert.equal(fresh.metrics?.messages.total, 0);
  await waitFor(() => writing.closed, "New did not cancel the old handover");
  // The owner can still Resume the old conversation as ordinary context, not as an assistant.
  const { instance: resumed } = await trustOnce(trust => client.adopt(previousFile, "Earlier chat", "resume-earlier", trust));
  assert.ok(JSON.stringify(await client.history(resumed.id)).includes("橙色风筝"));
  assert.equal(resumed.assistant, undefined);
  assert.equal(resumed.executor.kind, "pi-sdk");
  await client.prompt(alu.id, "现在呢？");
  const next = await chat.request(4);
  assert.ok(next.toolNames.includes("web_search"));
  assert.match(systemPrompt(next.body), /主人喜欢晴天/u);
  assert.match(JSON.stringify(next.body.messages), /去收邮件/u);
  assert.doesNotMatch(JSON.stringify(next.body.messages), /橙色风筝|一个小时后提醒你/u);
  await team.stopAssistantService();
  next.text("离线期间说过的蓝色风铃。");
  await settled(client, alu.id);

  const empty = (await client.newSession(alu.id)).instance;
  assert.notEqual(empty.executor.piSessionId, fresh.executor.piSessionId);
  client.closeActiveConnections();
  await team.host!.stop();
  client = await team.startHost();
  const reopened = await team.assistantWork();
  assert.equal(reopened.executor.piSessionId, empty.executor.piSessionId);
  assert.deepEqual((await client.history(alu.id)).entries.filter(entry => entry.visibility === "conversation"), []);
  await waitFor(async () => (await client.assistantSearch("蓝色风铃")).hits.length === 1, "Missing reply from before the restart");
  assert.equal((await client.assistantSearch("蓝色风铃")).hits[0]!.session.sessionId, fresh.executor.piSessionId);
  assert.equal((await client.assistantSearch("橙色风筝")).hits[0]!.session.sessionId, alu.executor.piSessionId);
  await client.prompt(alu.id, "还有什么提醒？");
  const after = await chat.request(5);
  assert.equal(Reflect.get(after.body, "reasoning_effort"), "low");
  assert.match(JSON.stringify(after.body.messages), /去收邮件/u);
  assert.doesNotMatch(JSON.stringify(after.body.messages), /蓝色风铃|橙色风筝/u);
  after.text("要收邮件。");
  await settled(client, alu.id);
});

// Review: Reload kept a model that had lost access, then the same model's disappearance
// stopped Main from opening the assistant. A different account must not get the conversation by default.
test("when her model goes away, the assistant keeps the conversation open and waits for the owner's choice", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["spare", "chosen"], { prefix: "alu-assistant-model-", assistant: true, modelService: true });
  const { spare, chosen } = team.providers;
  let client = await team.startHost();
  const alu = await team.assistantWork();
  assert.equal(alu.executor.model?.provider, "spare");
  await client.setModel(alu.id, "chosen", "fixture");
  await client.setThinking(alu.id, "low");
  // #705: the owner's choice survives a restart even before the first message.
  await client.stop(alu.id);
  const restarted = await team.assistantWork();
  assert.equal(restarted.executor.piSessionId, alu.executor.piSessionId);
  assert.equal(restarted.executor.model?.provider, "chosen");
  assert.equal(restarted.executor.thinkingLevel, "low");
  await client.addAssistantMemory({ topic: "owner", text: "主人养了一只三花猫。", resident: true });
  await client.prompt(alu.id, "它叫桂圆。");
  (await chosen.request(0)).text("记住桂圆了。");
  await settled(client, alu.id);

  const path = join(team.agentDir, "models.json"), original = await readFile(path, "utf8");
  const config = JSON.parse(original);
  delete config.providers.chosen.apiKey;
  await writeFile(path, JSON.stringify(config));
  assert.equal((await client.reloadSession(alu.id)).instance.executor.model, undefined);
  assert.deepEqual((await client.models(alu.id)).models.map(model => model.provider), ["spare"]);
  await writeFile(path, original);
  assert.equal((await client.reloadSession(alu.id)).instance.executor.model?.provider, "chosen");
  await writeFile(path, JSON.stringify({ providers: {} }));
  assert.equal((await client.reloadSession(alu.id)).instance.executor.model, undefined);
  assert.deepEqual((await client.models(alu.id)).models, []);

  client.closeActiveConnections();
  await team.host!.stop();
  delete config.providers.chosen;
  await writeFile(path, JSON.stringify(config));
  client = await team.startHost();
  const reopened = await team.assistantWork();
  assert.equal(reopened.executor.piSessionId, alu.executor.piSessionId);
  assert.equal(reopened.executor.model, undefined);
  assert.ok((await client.history(alu.id)).entries.some(entry => JSON.stringify(entry.content).includes("记住桂圆了。")));
  await assert.rejects(client.prompt(alu.id, "先不换账号。"));
  assert.equal(spare.requests.length, 0, "The other account must not receive anything before it is selected");
  assert.deepEqual((await client.models(alu.id)).models.map(model => model.provider), ["spare"]);
  await client.setModel(alu.id, "spare", "fixture");
  await assert.rejects(client.setPersistent(alu.id, true), { code: "persistent_unsupported" });
  await client.prompt(alu.id, "我养了什么？");
  const continued = await spare.request(0);
  assert.ok(systemPrompt(continued.body).includes("主人养了一只三花猫。"));
  assert.match(JSON.stringify(continued.body.messages), /记住桂圆了。/u);
  assert.doesNotMatch(JSON.stringify(continued.body.messages), /先不换账号。/u, "A rejected prompt must not be sent later to the new account");
  continued.text("一只叫桂圆的三花猫。");
  await settled(client, alu.id);
});

test("failed refreshes use the last opening and warn once until a read succeeds", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["coordinator"], { prefix: "alu-opening-", assistant: true });
  const client = await team.startHost();
  const alu = await team.assistantWork();
  const notes = await client.assistantDocument("notes");
  await client.setAssistantDocument("notes", "上次读到的手写设定", notes.revision);
  const notices: string[] = [];
  const follower = await client.streamEvents(alu.id, { onEvent: event => {
    if (event.type === "extension.notification" && event.data.level === "warning") notices.push(event.data.message);
  } });
  context.after(async () => { follower.close(); await follower.done.catch(() => {}); });
  const warning = "没读到最新的人设和记忆，先沿用上次读到的版本。";
  const talk = async (index: number) => {
    await client.prompt(alu.id, "继续", "auto", `opening-${index}`);
    const request = await team.providers.coordinator.request(index);
    assert.ok(systemPrompt(request.body).includes("上次读到的手写设定"));
    request.text("好。");
    await settled(client, alu.id);
  };
  await talk(0);
  const path = join(team.root, "assistant", "notes.md");
  await rename(path, `${path}.saved`); await mkdir(path);
  await client.reloadSession(alu.id);
  await talk(1); await talk(2);
  assert.equal(notices.filter(text => text === warning).length, 1);
  await rmdir(path); await rename(`${path}.saved`, path);
  await talk(3);
  await team.stopAssistantService();
  await client.reloadSession(alu.id);
  await talk(4);
  assert.equal(notices.filter(text => text === warning).length, 2);
  assert.ok(notices.some(text => text.includes("下次对话或 Reload 时会自动补记，不用重发。")));
});

// Card #667: what a Pi Work lets its owner do while it replies stays with her own Agent: a message sent
// meanwhile waits and joins the reply at its next step, can be taken back, and Stop ends the reply.
test("while she replies a message waits its turn, can be taken back, joins at her next step or after her answer, and Stop ends the reply", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "second"], { prefix: "alu-assistant-queue-", assistant: true });
  const { coordinator, second } = team.providers;
  const client = await team.startHost();
  const alu = await team.assistantWork();

  await client.prompt(alu.id, "第一句", "auto", "alu-first");
  const first = await coordinator.request(0);
  const waiting = await client.prompt(alu.id, "这句发错了", "auto", "alu-mistake");
  assert.deepEqual({ queued: waiting.receipt.queued, delivery: waiting.receipt.delivery }, { queued: true, delivery: "steer" });
  assert.equal((await client.status(alu.id)).pending.total, 1);
  const taken = await client.dequeue(alu.id, "alu-take-back");
  assert.deepEqual(taken.receipt.restored.map((item) => item.text), ["这句发错了"]);
  assert.equal((await client.status(alu.id)).pending.total, 0);

  await client.prompt(alu.id, "顺便看看记忆里有没有团子", "auto", "alu-join");
  // Review regression: changing model while its old request is held must affect the next tool step.
  await client.setModel(alu.id, "second", "fixture", "alu-model");
  await client.setThinking(alu.id, "low", "alu-thinking");
  first.tools({ id: "look", name: "assistant_search", arguments: { query: "团子" } });
  const joined = await second.request(0);
  assert.equal((joined.body as { reasoning_effort?: string }).reasoning_effort, "low");
  const said = (joined.body.messages ?? []).filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));
  assert.ok(said.some((text) => text.includes("顺便看看记忆里有没有团子")) && !said.some((text) => text.includes("这句发错了")), "What waited joins the reply at its next step; what was taken back does not");
  await waitFor(async () => (await client.status(alu.id)).pending.total === 0, "The Host did not observe consumption of the queued message");

  // The old model's tool reply arrived after the explicit choice. Reopen before the new model answers:
  // the conversation must keep that choice rather than reverting to the last assistant message's model.
  process.kill(team.workerPids[0]!, "SIGKILL");
  await waitFor(async () => (await client.status(alu.id)).lifecycle === "runtime_error", "The crash was not observed");
  await team.assistantWork();
  const reopened = await client.status(alu.id);
  assert.deepEqual(reopened.executor.model, { provider: "second", id: "fixture" });
  assert.equal(reopened.executor.thinkingLevel, "low");
  await client.prompt(alu.id, "接着说。", "auto", "alu-after-reopen");
  (await second.request(1)).text("没有团子。");
  await settled(client, alu.id);

  // A message sent to wait for the end of her reply comes to her after her answer.
  await client.prompt(alu.id, "先问一句", "auto", "alu-before-follow-up");
  const answering = await second.request(2);
  const later = await client.prompt(alu.id, "说完再看这句", "followUp", "alu-follow-up");
  assert.deepEqual({ queued: later.receipt.queued, delivery: later.receipt.delivery }, { queued: true, delivery: "followUp" });
  answering.text("先回答这一句。");
  const followed = await second.request(3);
  const at = (text: string) => (followed.body.messages ?? []).findIndex((message) => JSON.stringify(message.content).includes(text));
  assert.ok(at("先回答这一句。") >= 0 && at("先回答这一句。") < at("说完再看这句"), "The waiting message follows her answer");
  followed.text("看到了。");
  await settled(client, alu.id);

  // A queued follow-up used to hold the first Stop open until its own answer was
  // finished, so the owner could not stop the second reply or get its draft back.
  await client.prompt(alu.id, "讲个很长的故事", "auto", "alu-long");
  await second.request(4);
  await client.prompt(alu.id, "之后另讲一个", "followUp", "next-story");
  const stopped = client.abort(alu.id, "alu-stop");
  const nextStory = await second.request(5);
  assert.ok(JSON.stringify(nextStory.body.messages?.at(-1)).includes("之后另讲一个"));
  await stopped;
  await client.prompt(alu.id, "取回这句", "followUp", "take-this");
  const again = await client.abortRestoreQueue(alu.id, "stop-again");
  assert.deepEqual(again.receipt.restored.map(item => item.text), ["取回这句"]);
  const turns = (await client.read(alu.id)).page.events.flatMap(event =>
    event.type === "run.settled" && event.data.result === "aborted" ? [event.data.operationId] : []);
  assert.deepEqual(turns.slice(-2), ["alu-long", "next-story"]);

  // A retry also uses the model and thinking selected since the failed request began.
  await client.prompt(alu.id, "换了模型还在吗？", "auto", "alu-after-model");
  (await second.request(6)).fail(503, "overloaded");
  await client.setModel(alu.id, "coordinator", "fixture", "alu-retry-model");
  await client.setThinking(alu.id, "medium", "alu-retry-thinking");
  const retried = await coordinator.request(1);
  assert.equal((retried.body as { reasoning_effort?: string }).reasoning_effort, "medium");
  retried.text("在。");
  await settled(client, alu.id);
  assert.equal((await client.status(alu.id)).lastRun, "succeeded");
});

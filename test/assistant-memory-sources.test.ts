import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AssistantDocuments } from "../src/assistant/documents.js";
import { AssistantExtraction, type ExtractionModel } from "../src/assistant/extraction.js";
import { AssistantMemories } from "../src/assistant/memories.js";
import { AssistantReaders } from "../src/assistant/readers.js";
import { AssistantCore } from "../src/assistant/service.js";
import { AssistantStore } from "../src/assistant/store.js";
import { AssistantTimeline } from "../src/assistant/timeline.js";
import { parseAssistantRequest, parseAssistantResult, parseAssistantSource, type AssistantRequest, type AssistantSource } from "../src/core/assistant.js";
import { waitFor } from "./support/plan-goal-provider.js";

const owner = { owner: true } as const;
const voice = { assistantKey: "voice", workId: "voice-work" };
const extractionModel = { provider: "test", id: "memory" };

async function setup(context: TestContext, complete: ExtractionModel["complete"]) {
  const wallTime = Date.now;
  let elapsed = 0;
  context.mock.method(Date, "now", () => wallTime() + elapsed);
  const root = await mkdtemp(join(tmpdir(), "alu-memory-sources-"));
  const databasePath = join(root, "memory.sqlite");
  const store = new AssistantStore(databasePath);
  const documents = new AssistantDocuments(root);
  await documents.initialize();
  const readers = new AssistantReaders({ databasePath });
  const memories = new AssistantMemories(store.connection);
  const timeline = new AssistantTimeline(store.connection);
  const extraction = new AssistantExtraction(store.connection, memories, timeline, documents, { complete },
    { idleMs: 0, busyChars: 1e9, chunkChars: 24_000, tickMs: 10, quietMs: 60_000, dreamChanges: 1, dreamIntervalMs: 1e15 });
  const core = new AssistantCore(documents, store, readers, memories, timeline, extraction, root);
  context.after(async () => { await extraction.stop(); await readers.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const ask = async <R extends AssistantRequest>(request: R, source: AssistantSource = owner) =>
    parseAssistantResult(request, await core.answer(parseAssistantRequest(request), parseAssistantSource(source)));
  // The service receives Main's resolved identity, not a reusable plugin label.
  const select = (enabled: boolean) => ask({ op: "settings_set", memorySource: { id: voice.workId, enabled } });
  const say = (sessionId: string, entryId: string, text: string, source: AssistantSource, at = new Date(Date.now()).toISOString()) => ask({
    op: "record", session: { sessionId, cwd: "/work" }, throughEntryId: entryId, entries: [{ entryId, text, kind: "user", at }],
  }, source);
  return { ask, say, select, extraction, advance: (ms: number) => { elapsed += ms; } };
}

// #705: a trial assistant shares history and can consult existing memories, but only the owner
// can grant it write access. Its Worker cannot opt itself in or change shared settings instead.
test("主人勾选新助手前它能搜原话、读记忆，勾选后才可写，取消后记忆仍在", async context => {
  const { ask, say, select } = await setup(context, async () => "");
  assert.deepEqual((await ask({ op: "settings_get" })).memorySources, ["default"]);
  const add = { op: "memory_add", topic: "owner", text: "主人喜欢听故事", resident: false } as const;
  const old = await ask(add, {});
  await say("v", "v1", "讲段故事", voice);
  const [hit] = (await ask({ op: "search", query: "讲段故事", limit: 10 }, {})).hits;
  assert.equal(hit?.session.assistantKey, "voice");
  assert.equal((await ask({ op: "memory_get", id: old.id }, voice)).memory.text, "主人喜欢听故事");
  for (const change of [add, { op: "memory_update", id: old.id, revision: old.revision, state: "forgotten" },
    { op: "timeline_update", id: "1", revision: 1, state: "forgotten" },
    { op: "settings_set", extractionModel },
    { op: "reorganize", extractionModel }] as const) await assert.rejects(ask(change, voice), { code: "invalid_request" });
  await assert.rejects(ask({ op: "settings_set", memorySource: { id: voice.workId, enabled: true } }, {}), { code: "invalid_request" });
  assert.deepEqual((await select(true)).memorySources, ["default", "voice-work"]);
  const written = await ask({ ...add, text: "主人喜欢睡前故事" }, voice);
  assert.deepEqual((await select(false)).memorySources, ["default"]);
  assert.equal((await ask({ op: "memory_get", id: written.id }, voice)).memory.text, "主人喜欢睡前故事");
});

// #705: the owner's choice covers only words said from that point. Neither delayed recording,
// lead-in, nor starting over may supply trial words to a background model.
test("只整理勾选后的原话；未勾选的聊天不推迟做梦，跨助手合并和从头整理都能追溯出处", async context => {
  const prompts: string[] = [], lookups: string[] = [];
  const { ask, say, select, extraction, advance } = await setup(context, async (_model, { prompt }, _signal, tools) => {
    prompts.push(prompt);
    lookups.push(tools!.list[0]!.run({ queries: ["喜欢故事"] }));
    if (prompt.includes("## 最近变过的记忆")) return JSON.stringify({ changes: [{ do: "merge", ids: ["1", "2"], text: "主人喜欢故事" }] });
    const text = prompt.includes("主人：睡前想听故事") ? "睡前故事" : "爱听故事";
    return JSON.stringify({ changes: [{ do: "add", topic: "preferences", text, resident: true, from: [1] }], timeline: [{ do: "add", text, from: [1] }] });
  });
  await say("d", "d1", "喜欢听故事", {});
  const trial = new Date().toISOString();
  await say("v", "v1", "试用原话", voice);
  advance(5000);
  await select(true);
  await say("v", "v2", "试用补录", voice, trial);
  await say("v", "v3", "睡前想听故事", voice);
  await ask({ op: "settings_set", extractionModel });
  extraction.start();
  await waitFor(() => extraction.status().waitingSessions === 0, "没有读完两段对话");
  assert.deepEqual((await ask({ op: "timeline_list", limit: 10 })).episodes.map(e => [e.session.assistantKey, e.entryId]), [["voice", "v3"], ["default", "d1"]]);
  advance(61_000);
  await say("q", "q1", "试用闲聊", { assistantKey: "qq" });
  await waitFor(() => prompts.some(p => p.includes("## 最近变过的记忆")) && !extraction.busy(), "没有按时做梦");
  const [merged] = (await ask({ op: "memory_list", limit: 10 })).memories;
  assert.deepEqual(merged?.sources.map(s => [s.assistantKey, s.entryId]), [["default", "d1"], ["voice", "v3"]]);
  for (const marker of ["default", "voice", "主人：喜欢听故事", "主人：睡前想听故事"]) assert.ok(prompts.at(-1)?.includes(marker));
  // The merged memory is still shared. Only the unchecked conversation is out of scope.
  await select(false);
  const prior = prompts.length;
  await ask({ op: "reorganize", extractionModel });
  await waitFor(() => !extraction.busy(), "没有完成从头整理");
  const rebuilt = prompts.slice(prior).join("\n");
  assert.match(rebuilt, /主人：喜欢听故事/u);
  assert.doesNotMatch(rebuilt, /主人：睡前想听故事/u);
  assert.ok(rebuilt.includes("主人喜欢故事") && rebuilt.includes("voice"));
  assert.ok(lookups.slice(prior).some(result => result.includes("主人喜欢故事")));
  assert.deepEqual((await ask({ op: "memory_get", id: merged!.id })).memory.sources.map(s => s.entryId), ["d1", "v3"]);
  assert.ok(prompts.every(p => !p.includes("试用")));
});

// #705: withdrawing a source while the model is reading takes effect immediately, even
// when it still returns a successful reply. A later opt-in starts afresh in the same session.
test("整理中取消勾选保留已有记忆，重选后只整理新一段", async context => {
  const prompts: string[] = [];
  let cancel = async () => {};
  const { ask, say, select, extraction, advance } = await setup(context, async (_model, { prompt }, _signal, tools) => {
    const found = tools!.list[0]!.run({ queries: ["偏好"] });
    prompts.push(prompt + found);
    if (prompt.includes("## 最近变过的记忆")) return JSON.stringify({ changes: [] });
    if (prompt.includes("还在整理的事")) await cancel();
    const text = prompt.includes("新的事") ? "新偏好" : "原偏好";
    return JSON.stringify({ changes: [{ do: "add", topic: "preferences", text, resident: true, from: [1] }], timeline: [{ do: "add", text, from: [1] }] });
  });
  cancel = async () => { await select(false); };
  await say("v", "v0", "试用原话", voice);
  await select(true);
  await say("v", "v1", "以前的事", voice);
  await ask({ op: "settings_set", extractionModel });
  extraction.start();
  await waitFor(() => !extraction.busy(), "没有完成第一段整理");
  await say("v", "v2", "还在整理的事", voice);
  await waitFor(() => !extraction.busy(), "没有结束被取消的整理");
  assert.deepEqual((await ask({ op: "settings_get" })).memorySources, ["default"]);
  assert.ok(prompts.some(p => p.includes("以前的事") && p.includes("还在整理的事")));
  assert.ok(prompts.every(p => !p.includes("试用原话")));
  await say("v", "v3", "暂停期间的事", voice);
  advance(61_000);
  await waitFor(() => prompts.at(-1)?.includes("## 最近变过的记忆") === true && !extraction.busy(), "取消来源后已有记忆仍应参与整理");
  assert.match(prompts.at(-1)!, /原偏好/u);
  assert.doesNotMatch(prompts.at(-1)!, /以前的事|还在整理的事|暂停期间的事/u);
  await select(true);
  await say("v", "v4", "新的事", voice);
  await ask({ op: "reorganize", extractionModel });
  await waitFor(() => !extraction.busy(), "没有整理重新勾选后的对话");
  assert.deepEqual((await ask({ op: "memory_list", limit: 10 })).memories.map(m => m.text), ["新偏好", "原偏好"]);
  assert.deepEqual((await ask({ op: "timeline_list", limit: 10 })).episodes.map(e => e.entryId), ["v4", "v1"]);
  assert.match(prompts.at(-1)!, /原偏好/u);
  assert.doesNotMatch(prompts.at(-1)!, /以前的事|还在整理的事|暂停期间的事/u);
});

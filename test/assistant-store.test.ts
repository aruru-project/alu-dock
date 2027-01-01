import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { DatabaseSync } from "node:sqlite";

import { AssistantDocuments } from "../src/assistant/documents.js";
import { AssistantMemories } from "../src/assistant/memories.js";
import { AssistantCore } from "../src/assistant/service.js";
import { AssistantStore } from "../src/assistant/store.js";
import { AssistantTimeline } from "../src/assistant/timeline.js";
import { parseAssistantSearchResult, type AssistantEntry } from "../src/core/assistant.js";

const entry = (entryId: string, parentId: string | undefined, at: string, kind: AssistantEntry["kind"], text: string, extra: Partial<AssistantEntry> = {}): AssistantEntry =>
  ({ entryId, ...(parentId === undefined ? {} : { parentId }), at, kind, text, ...extra });

// Card #295: she finds what was said by keywords and time, Chinese included, pages through older
// results, and reads around a hit along the branch it was said on.
test("the assistant's memory finds Chinese keywords by time, pages back, and reads along a branch", async (context) => {
  // A day without a time is Main's local day; fix the zone so the days below are the same everywhere.
  process.env.TZ = "Asia/Shanghai";
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-store-"));
  const store = new AssistantStore(join(root, "memory.sqlite"));
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const session = { sessionId: "s1", cwd: "/home/owner", name: "闲聊" };
  store.record(session, [
    entry("a", undefined, "2026-11-01T10:00:00.000Z", "user", "最近在玩艾尔登法环，魂系太难了"),
    entry("b", "a", "2026-11-01T10:00:05.000Z", "assistant", "哈？魂系就是要受苦啊"),
    entry("c", "b", "2026-11-01T10:00:06.000Z", "tool_result", `${"😀".repeat(300)}找到了：受苦${"🎮".repeat(300)}`, { toolName: "web_search" }),
    // The owner went back to "a" and asked again; "d" is the later branch.
    entry("d", "a", "2026-11-03T09:00:00.000Z", "assistant", "那就先打打艾尔登法环的支线吧"),
    entry("e", "d", "2026-11-03T09:00:10.000Z", "user", "好，魂系先放放"),
  ], "e", { workId: "w1", machine: "Main" });
  assert.deepEqual(store.recorded("s1"), { lastEntryId: "e" });

  // Two-character words, three-character words and both together.
  assert.deepEqual(store.search({ query: "魂系", limit: 10 }).hits.map((hit) => hit.entryId), ["e", "b", "a"]);
  assert.deepEqual(store.search({ query: "艾尔登 魂系", limit: 10 }).hits.map((hit) => hit.entryId), ["a"]);
  assert.deepEqual(store.search({ query: "魂系", from: "2026-11-02", limit: 10 }).hits.map((hit) => hit.entryId), ["e"]);
  assert.deepEqual(store.search({ query: "魂系", to: "2026-11-01", limit: 10 }).hits.map((hit) => hit.entryId), ["b", "a"]);
  const first = store.search({ query: "魂系", limit: 2 });
  assert.deepEqual(first.hits.map((hit) => hit.entryId), ["e", "b"]);
  assert.deepEqual(store.search({ query: "魂系", limit: 2, cursor: first.nextCursor! }).hits.map((hit) => hit.entryId), ["a"]);
  assert.equal(first.hits[0]!.session.name, "闲聊");
  assert.equal(first.hits[0]!.session.workId, "w1");
  // A long excerpt full of emoji still comes back (review of the first version: it failed the whole search).
  const emoji = parseAssistantSearchResult(store.search({ query: "受苦", limit: 10 })).hits.find((hit) => hit.entryId === "c")!;
  assert.ok(emoji.snippet.includes("找到了：受苦"));

  // A batch sent again changes nothing.
  store.record(session, [entry("e", "d", "2026-11-03T09:00:10.000Z", "user", "好，魂系先放放")], "e", {});
  assert.equal(store.search({ query: "先放放", limit: 10 }).hits.length, 1);
  // A batch without entries only moves the mark: the conversation's last time stays that of its words
  // (review of 2026-11-10: it became the moment the mark moved).
  store.record(session, [], "later-entry-not-kept", {});
  assert.equal(store.search({ query: "先放放", limit: 10 }).hits[0]!.session.lastAt, "2026-11-03T09:00:10.000Z");

  const around = store.context({ sessionId: "s1", entryId: "a", before: 3, after: 3 });
  assert.deepEqual(around.entries.map((item) => item.entryId), ["a", "d", "e"]);
  assert.deepEqual([around.hasBefore, around.hasAfter], [false, false]);
  const earlier = store.context({ sessionId: "s1", entryId: "c", before: 1, after: 0 });
  assert.deepEqual(earlier.entries.map((item) => item.entryId), ["b", "c"]);
  assert.equal(earlier.hasBefore, true);
});

// Data-layer review of 2026-11-07: searches that read row by row go a window at a time, so their
// pages must neither skip nor repeat entries across windows; many entries said in one millisecond
// are all kept in order; a parent the session never kept (history before a resume) is not named.
test("the assistant's memory pages through many rows without gaps, keeps a burst of entries, and names only kept parents", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-store-"));
  const store = new AssistantStore(join(root, "memory.sqlite"));
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const start = Date.UTC(2026, 10, 1);
  // 12,000 entries, more than two windows; every 7th holds the short word.
  for (let batch = 0; batch < 12; batch += 1) {
    store.record({ sessionId: "many", cwd: "/w" }, Array.from({ length: 1_000 }, (_, index) => {
      const n = batch * 1_000 + index;
      return entry(`m${n}`, undefined, new Date(start + n * 1_000).toISOString(), "user", `${n % 7 === 0 ? `第${n}条 猫猫` : `第${n}条`}${n < 30 ? " 旧" : ""}`);
    }), `m${batch * 1_000 + 999}`, {});
  }
  const expected = Array.from({ length: 12_000 }, (_, n) => n).filter((n) => n % 7 === 0).reverse().map((n) => `m${n}`);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = store.search({ query: "猫猫", limit: 50, ...(cursor === undefined ? {} : { cursor }) });
    seen.push(...page.hits.map((hit) => hit.entryId));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.deepEqual(seen, expected);
  // A short word said only in the oldest rows: the search has to go back window after window.
  assert.deepEqual(store.search({ query: "旧", limit: 40 }).hits.map((hit) => hit.entryId), Array.from({ length: 30 }, (_, n) => `m${29 - n}`));
  // A short word with a long one goes the same way.
  assert.deepEqual(store.search({ query: "猫猫 第11", limit: 3 }).hits.map((hit) => hit.entryId), ["m11998", "m11991", "m11984"]);
  assert.deepEqual(store.search({ query: "猫猫 第1", from: new Date(start).toISOString(), to: new Date(start + 20_000).toISOString(), limit: 10 }).hits.map((hit) => hit.entryId), ["m14"]);

  const at = new Date(start - 60_000).toISOString();
  store.record({ sessionId: "burst", cwd: "/w" }, Array.from({ length: 1_100 }, (_, n) => entry(`b${n}`, n === 0 ? "before-resume" : `b${n - 1}`, at, "user", `连发 ${n}`)), "b1099", {});
  // Up to the very millisecond they were said, all 1,100 count, though not all fit its IDs.
  const burst: string[] = [];
  let next: string | undefined;
  do {
    const page = store.search({ query: "连发", to: at, limit: 50, ...(next === undefined ? {} : { cursor: next }) });
    burst.push(...page.hits.map((hit) => hit.entryId));
    next = page.nextCursor;
  } while (next !== undefined);
  assert.equal(burst.length, 1_100);
  assert.deepEqual(burst.slice(0, 3), ["b1099", "b1098", "b1097"]);
  assert.equal(store.search({ query: "连发", from: new Date(start - 59_999).toISOString(), limit: 50 }).hits.length, 0);
  // Said a millisecond after the burst but recorded before it, an entry still comes first, and paging
  // across the entries that had to take later IDs neither skips nor repeats.
  const later = new Date(start - 60_000 + 1).toISOString();
  store.record({ sessionId: "order", cwd: "/w" }, [entry("x", undefined, later, "user", "顺序 后说的")], "x", {});
  store.record({ sessionId: "order", cwd: "/w" }, Array.from({ length: 1_030 }, (_, n) => entry(`o${n}`, undefined, at, "user", `顺序 ${n}`)), "o1029", {});
  const ordered: string[] = [];
  let page: string | undefined;
  do {
    const found = store.search({ query: "顺序", limit: 7, ...(page === undefined ? {} : { cursor: page }) });
    ordered.push(...found.hits.map((hit) => hit.entryId));
    page = found.nextCursor;
  } while (page !== undefined);
  assert.equal(ordered[0], "x");
  assert.deepEqual(ordered.slice(1), Array.from({ length: 1_030 }, (_, n) => `o${1_029 - n}`));
  const first = store.context({ sessionId: "burst", entryId: "b0", before: 5, after: 1 });
  assert.equal(first.entries[0]!.parentId, undefined);
  assert.equal(first.hasBefore, false);
});

// #705: an early migration changed the tables but left the old layout number until
// another assistant was used. These are the affected tables and one memory from RC18.
test("upgrading a single assistant keeps the original words and memory sources on the first open and on restart", async context => {
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-upgrade-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "memory.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema','1');
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, session_file TEXT, cwd TEXT, name TEXT, work_id TEXT, machine TEXT,
      started_at TEXT, started_ms INTEGER, last_at TEXT, last_ms INTEGER, through_entry_id TEXT, extracted_through INTEGER, waiting_chars INTEGER, recorded_ms INTEGER);
    INSERT INTO sessions VALUES ('old',NULL,'/owner',NULL,'original',NULL,'2026-12-01T11:00:00.000Z',1796122800000,'2026-12-01T11:00:00.000Z',1796122800000,'abc',0,5,1796122800000);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, session_id TEXT, entry_id TEXT, parent_id TEXT, at TEXT, at_ms INTEGER, work_id TEXT, machine TEXT,
      work_message TEXT, kind TEXT, text TEXT, tool_name TEXT, tool_calls TEXT, truncated INTEGER, search_text TEXT, forgotten INTEGER, UNIQUE(session_id,entry_id));
    INSERT INTO entries VALUES (1839229747200000,'old','abc',NULL,'2026-12-01T11:00:00.000Z',1796122800000,'original',NULL,NULL,'user','喜欢青苹果',NULL,NULL,0,'喜欢青苹果',0);
    CREATE TABLE memories (id INTEGER PRIMARY KEY, topic TEXT, text TEXT, resident INTEGER, state TEXT, author TEXT, created_at TEXT,
      updated_at TEXT, revision INTEGER, superseded_by INTEGER, resident_fixed INTEGER, said_at TEXT, said_ms INTEGER);
    INSERT INTO memories VALUES (1,'preferences','喜欢青苹果',1,'active','owner','2026-12-01T11:00:01.000Z','2026-12-01T11:00:01.000Z',1,NULL,1,'2026-12-01T11:00:00.000Z',1796122800000);
    CREATE TABLE memory_sources (memory_id INTEGER, entry_row INTEGER, PRIMARY KEY (memory_id,entry_row)) WITHOUT ROWID;
    INSERT INTO memory_sources VALUES (1,1839229747200000);
  `);
  old.close();
  for (let open = 0; open < 2; open++) {
    const store = new AssistantStore(path);
    try {
      const version = store.connection.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
      assert.equal(version?.value, "2");
      assert.deepEqual(store.memorySources(), ["default"]);
      const memory = new AssistantMemories(store.connection).get("1").memory;
      assert.equal(memory.text, "喜欢青苹果");
      assert.equal(memory.sources[0]?.assistantKey, "default");
      const original = store.context({ sessionId: "old", entryId: "abc", before: 0, after: 0 });
      assert.equal(original.entries[0]?.text, "喜欢青苹果");
      assert.equal(original.session.workId, "original");
    } finally { store.close(); }
  }
});

// Data-layer review of 2026-11-07: a memory written by a newer Dock is refused and left exactly as it was.
test("a memory whose layout this Dock does not know is left untouched", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-store-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "memory.sqlite");
  const newer = new DatabaseSync(path);
  newer.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema', '99');");
  newer.close();
  assert.throws(() => new AssistantStore(path), /cannot read/u);
  const after = new DatabaseSync(path);
  const tables = (after.prepare("SELECT name FROM sqlite_schema ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  after.close();
  assert.deepEqual(tables, ["meta", "sqlite_autoindex_meta_1"]);
});

// Card #295, owner's call on 2026-11-07: a backup is taken while the Host keeps running and holds
// everything said up to the moment it was asked for.
test("a backup taken while her memory is in use holds everything said until then", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-backup-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "state", "assistant");
  await mkdir(directory, { recursive: true });
  const store = new AssistantStore(join(directory, "memory.sqlite"));
  context.after(() => store.close());
  await writeFile(join(directory, "persona.md"), "阿露的人设");
  await writeFile(join(directory, "notes.md"), "主人的设定");
  // Still in the open write-ahead log, not yet in the database file itself.
  store.record({ sessionId: "s", cwd: "/w" }, [entry("u1", undefined, "2026-11-07T08:00:00.000Z", "user", "备份之前说的话")], "u1", {});
  const backup = join(root, "backups", "today");
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const environment = { ...process.env, STATE_DIRECTORY: join(root, "state") };
  await promisify(execFile)(process.execPath, [cli, "assistant:backup", backup], { env: environment });
  store.record({ sessionId: "s", cwd: "/w" }, [entry("u2", "u1", "2026-11-07T08:01:00.000Z", "user", "备份之后说的话")], "u2", {});

  assert.deepEqual((await readdir(backup)).sort(), ["memory.sqlite", "notes.md", "persona.md"]);
  assert.equal(await readFile(join(backup, "notes.md"), "utf8"), "主人的设定");
  const copy = new AssistantStore(join(backup, "memory.sqlite"));
  const kept = copy.search({ query: "说的话", limit: 5 }).hits.map((hit) => hit.entryId);
  copy.close();
  assert.deepEqual(kept, ["u1"]);
  await assert.rejects(promisify(execFile)(process.execPath, [cli, "assistant:backup", backup], { env: environment }), /already exists/u);
});

// Card #295, review of 2026-11-10 and the owner's call on what forgetting covers: only the words a
// memory came from were hidden, so her answer repeating them, the request to forget it and Pi's later
// summary of the conversation were still found. They go with the memory, also when they are recorded
// afterwards or when the owner asks a second time; what follows a summary and what the owner says
// elsewhere stay, and restoring the memory brings everything back.
test("what she forgets takes with it her answers, the request to forget it and the later summary, and restoring it brings them back", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-forget-"));
  const store = new AssistantStore(join(root, "memory.sqlite"));
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const memories = new AssistantMemories(store.connection);
  const session = { sessionId: "s", cwd: "/home/owner" };
  const found = (query: string) => store.search({ query, limit: 20 }).hits.map((hit) => hit.entryId);
  store.record(session, [
    entry("u1", undefined, "2026-11-01T10:00:00.000Z", "user", "我对花生过敏。"),
    entry("a1", "u1", "2026-11-01T10:00:05.000Z", "assistant", "花生过敏，记住了。"),
    entry("u2", "a1", "2026-11-01T10:01:00.000Z", "user", "晚上吃面吧。"),
  ], "u2", {});
  const memory = memories.add({ topic: "owner", text: "主人对花生过敏。", resident: true, sources: [{ sessionId: "s", entryId: "u1" }] }, "owner");
  // She forgets it when the owner asks, in words Main has not recorded yet.
  const gone = memories.update({ id: memory.id, revision: memory.revision, state: "forgotten" }, "assistant", { sessionId: "s", entryId: "q1" });
  // Recorded afterwards: another answer to the forgotten words, Pi's summary of the conversation and
  // what she did next, the request to forget and her answer to it, and the owner going on.
  store.record(session, [
    entry("a2", "u1", "2026-11-01T10:02:00.000Z", "assistant", "花生？那花生酱也别吃了。"),
    entry("s1", "u2", "2026-11-01T11:00:00.000Z", "summary", "主人说他对花生过敏，晚上想吃面。"),
    entry("a3", "s1", "2026-11-01T11:00:05.000Z", "assistant", "面馆订好了。"),
    entry("q1", "a3", "2026-11-01T11:01:00.000Z", "user", "把我花生过敏的事忘掉。"),
    entry("qa", "q1", "2026-11-01T11:01:05.000Z", "assistant", "好，花生过敏忘掉了。"),
    entry("u3", "qa", "2026-11-01T11:02:00.000Z", "user", "花生油炒的菜呢？"),
  ], "u3", {});
  assert.deepEqual(found("花生"), ["u3"], "Her answers, the request and the summary are not found; what the owner says elsewhere is");
  assert.deepEqual(found("吃面"), ["u2"], "The exchange that followed is untouched");
  assert.deepEqual(found("面馆"), ["a3"], "What follows a summary is not hidden for it");

  // Asked a second time to forget what is forgotten already: that request and her answer go too.
  store.record(session, [entry("q2", "u3", "2026-11-01T11:03:00.000Z", "user", "花生过敏那条，再忘一次。")], "q2", {});
  assert.deepEqual(found("花生"), ["q2", "u3"]);
  memories.update({ id: gone.id, revision: gone.revision, state: "forgotten" }, "assistant", { sessionId: "s", entryId: "q2" });
  store.record(session, [entry("qb", "q2", "2026-11-01T11:03:05.000Z", "assistant", "忘干净了，花生的事不提了。")], "qb", {});
  assert.deepEqual(found("花生"), ["u3"]);

  memories.update({ id: gone.id, revision: gone.revision, state: "active" }, "owner");
  assert.deepEqual(found("花生"), ["qb", "q2", "u3", "qa", "q1", "s1", "a2", "a1", "u1"]);
});

// Review of 2026-11-10: who changed a memory was told by whether the question named a Work, so a Work
// on another machine that Main could not name changed her memories as the owner, whose changes the
// background never touches again.
test("only the owner's own client changes her memories as the owner; a Work Main cannot name is still her", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-assistant-author-"));
  const store = new AssistantStore(join(root, "memory.sqlite"));
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const core = new AssistantCore(new AssistantDocuments(root), store, {} as never, new AssistantMemories(store.connection), new AssistantTimeline(store.connection), {} as never, root);
  const hers = await core.answer({ op: "memory_add", topic: "self", text: "她答应下雨天提醒主人带伞。", resident: false }, { machine: "书房的机器" });
  const his = await core.answer({ op: "memory_add", topic: "owner", text: "主人的猫叫团子。", resident: false }, { owner: true });
  assert.deepEqual([hers.author, his.author], ["assistant", "owner"]);
});

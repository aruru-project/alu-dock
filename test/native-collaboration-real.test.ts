import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { DockClient } from "../src/control/dock-client.js";
import type { DockToolsRequest } from "../src/core/dock-tools.js";
import { waitFor, type PlanGoalProvider } from "./support/plan-goal-provider.js";
import { exited, startNativeTeam, trustOnce } from "./support/native-team.js";

/** The messages of a model request whose content includes `text`. */
const sent = (request: { body: { messages?: Array<{ role: string; content?: unknown }> } }, text: string) =>
  (request.body.messages ?? []).filter((message) => JSON.stringify(message.content ?? "").includes(text));

// Only provider HTTP replies are scripted; the Host, Pi Workers and their processes are real.
// Where a test checks what the Host itself allows, it calls the Host as a Worker's tool would.
// Card #666: a child Work's words used to reach its parent as the user's message, in the user's Queue.
// They are now Work messages that say whose they are, and reach a busy Work at its next step.
test("a coordinator and its child Works talk in messages that say whose they are, never through the user's Queue", { timeout: 90_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "implementer", "reviewer"], { prefix: "alu-native-team-" });
  const { cwd, workerPids } = team;
  const { coordinator, implementer, reviewer } = team.providers;
  const bugPath = join(cwd, "sum.js");
  await writeFile(bugPath, "export const sum = (a, b) => a - b;\n");
  const client = await team.startHost();

  // The user's coordinator runs a reasoning model at high thinking. A child Work on a model
  // without thinking levels keeps the parent's level as nearly as it can, and the parent is told.
  const parent = await trustOnce((trust) => client.create(cwd, "Coordinator", "team-create", trust));
  assert.equal(parent.executor.thinkingLevel, "high");
  await client.prompt(parent.id, "Delegate implementation and independent review of sum.js.", "auto", "team-start");
  const spawnImplementer = await coordinator.request(0);
  assert.ok(spawnImplementer.toolNames.includes("dock_spawn"));
  spawnImplementer.tools({ id: "spawn-implementer", name: "dock_spawn", arguments: {
    name: "Implementer", task: "Fix sum.js once the review finding arrives.",
    model: { provider: "implementer", id: "fixture" }, allowedTools: ["read", "write"],
  } });
  const implementerFirst = await implementer.request(0);
  const spawnReviewer = await coordinator.request(1);
  assert.ok(JSON.stringify(spawnReviewer.body.messages).includes("Its model has no thinking level high, so it runs at off"));
  spawnReviewer.tools({ id: "spawn-reviewer", name: "dock_spawn", arguments: {
    name: "Reviewer", task: "Independently review sum.js.",
    model: { provider: "reviewer", id: "fixture" }, thinkingLevel: "low", allowedTools: ["read"],
  } });
  const reviewerFirst = await reviewer.request(0);
  const parentBusy = await coordinator.request(2);
  const members = await client.list();
  const implementerWork = members.find((work) => work.displayName === "Implementer")!;
  const reviewerWork = members.find((work) => work.displayName === "Reviewer")!;
  assert.equal(new Set(workerPids).size, 3, "Each team member runs in its own OS process");
  for (const [work, provider, thinking] of [[implementerWork, "implementer", "off"], [reviewerWork, "reviewer", "low"]] as const) {
    assert.equal(work.parentId, parent.id);
    assert.deepEqual(work.executor.model, { provider, id: "fixture" });
    assert.equal(work.executor.thinkingLevel, thinking);
  }
  // A child Work gets exactly what its parent granted, plus a way to reach that parent.
  assert.deepEqual(reviewerFirst.toolNames.sort(), ["dock_send", "read"]);
  assert.deepEqual(implementerFirst.toolNames.sort(), ["dock_send", "read", "write"]);

  // The reviewer reads and sends its finding as its final result, which ends its turn.
  reviewerFirst.tools({ id: "review-read", name: "read", arguments: { path: bugPath } });
  const reviewResult = await reviewer.request(1);
  assert.ok(JSON.stringify(reviewResult.body.messages).includes("a - b"));
  // A second tool in the same batch neither cancels delivery nor starts another inference.
  reviewResult.tools(
    { id: "review-done", name: "dock_send", arguments: { message: "REVIEW_FINDING: sum subtracts; change a - b to a + b.", done: true } },
    { id: "review-trailing", name: "read", arguments: { path: bugPath } },
  );
  await waitFor(async () => (await client.status(reviewerWork.id)).execution === "idle", "The reviewer's turn did not end with its final result");
  assert.equal(reviewer.requests.length, 2, "A final result ends the child Work's turn without another model request");
  assert.ok((await client.history(reviewerWork.id)).entries.some(entry => entry.source === "tool" && entry.toolCallId === "review-trailing"));
  assert.equal((await client.status(parent.id)).pending.total, 0, "A child Work's message never joins the user's Queue");

  // The busy coordinator gets the finding at its next step, marked as the reviewer's final result.
  parentBusy.tools({ id: "parent-keeps-working", name: "read", arguments: { path: bugPath } });
  const parentFinding = await coordinator.request(3);
  assert.equal(sent(parentFinding, "[来自子 Work「Reviewer」· 最终回复]\\nREVIEW_FINDING").length, 1, "The finding arrives once, saying whose final result it is");

  // The coordinator relays the finding. The busy implementer gets it at its next step, from its parent.
  parentFinding.tools({ id: "relay-finding", name: "dock_send", arguments: {
    target: implementerWork.id, message: "REVIEW_FINDING: approved; change a - b to a + b.",
  } });
  const parentWaiting = await coordinator.request(4);
  assert.match(JSON.stringify(parentWaiting.body.messages?.at(-1)), /Sent to child Work Implementer/);
  implementerFirst.text("Ready to apply the independent finding.");
  const implementerFollowup = await implementer.request(1);
  assert.equal(sent(implementerFollowup, "[来自父 Work「Coordinator」]\\nREVIEW_FINDING: approved").length, 1);
  implementerFollowup.tools({ id: "fix", name: "write", arguments: { path: bugPath, content: "export const sum = (a, b) => a + b;\n" } });
  (await implementer.request(2)).tools({ id: "fix-done", name: "dock_send", arguments: { message: "FIX_COMPLETE: sum.js now adds.", done: true } });
  assert.equal(await readFile(bugPath, "utf8"), "export const sum = (a, b) => a + b;\n");
  await waitFor(async () => (await client.status(implementerWork.id)).execution === "idle", "The implementer's turn did not end with its final result");
  parentWaiting.text("Waiting for the fix.");
  const parentFix = await coordinator.request(5);
  assert.equal(sent(parentFix, "[来自子 Work「Implementer」· 最终回复]\\nFIX_COMPLETE").length, 1, "A message that came after the last step is answered before the coordinator stops");

  // Card #666: taking back the user's Queue also emptied the extension messages Pi held for a busy
  // Work. A child Work's question and a watch notice waiting for the coordinator's next step survive it.
  await client.prompt(implementerWork.id, "Ask your coordinator whether tests are needed.", "auto", "child-question");
  const asking = await implementer.request(3);
  parentFix.tools({ id: "watch-implementer", name: "dock_watch", arguments: { target: "Implementer" } });
  const watching = await coordinator.request(6);
  assert.match(JSON.stringify(watching.body.messages?.at(-1)), /Watching Implementer/);
  await client.prompt(parent.id, "USER_FOLLOWUP: also update the docs.", "followUp", "user-followup");
  asking.tools({ id: "ask-parent", name: "dock_send", arguments: { message: "CHILD_QUESTION: add tests too?", done: false } });
  (await implementer.request(4)).text("Asked the coordinator.");
  await waitFor(async () => (await client.status(implementerWork.id)).execution === "idle", "The implementer did not settle");
  // The Host hands a Work its watch notices in turn with its other Dock calls, so once this call returns
  // the coordinator's Worker holds the notice that the implementer went idle.
  await team.registry!.invokeDockTool(parent.id, { type: "list" });
  const taken = await client.dequeue(parent.id, "take-back-queue");
  assert.deepEqual(taken.receipt.restored.map((item) => item.text), ["USER_FOLLOWUP: also update the docs."]);
  watching.text("The fix is in.");
  const question = await coordinator.request(7);
  assert.equal(sent(question, "[来自子 Work「Implementer」]\\nCHILD_QUESTION").length, 1, "The child Work's question reaches the coordinator after the user took back the Queue");
  assert.equal(sent(question, "[Dock watch completed · target=").length, 1, "So does the watch notice");
  assert.equal(sent(question, "USER_FOLLOWUP").length, 0);
  question.text("No tests are needed.");
  for (const work of [parent, implementerWork, reviewerWork]) {
    await waitFor(async () => (await client.status(work.id)).execution === "idle", `${work.displayName} did not settle`);
  }

  // In the coordinator's own conversation these are messages from its child Works, not the user's.
  const records = (await client.history(parent.id)).entries;
  for (const marker of ["REVIEW_FINDING: sum subtracts", "FIX_COMPLETE", "CHILD_QUESTION"]) {
    const holding = records.filter((entry) => JSON.stringify(entry.content).includes(marker));
    assert.deepEqual(holding.map((entry) => `${entry.kind}:${entry.source}:${entry.customType}`), ["custom_message:extension:dock-work-message"], marker);
  }

  // Card #666 review: after the user stops a turn, Pi's abort leaves no automatic continuation, and a
  // child Work's message waiting for the coordinator's next step follows that rule. It goes into the
  // conversation without starting another turn; a message that comes after the Stop starts one.
  await client.prompt(parent.id, "USER_TASK: keep checking sum.js.", "auto", "user-task");
  await coordinator.request(8);
  await client.prompt(implementerWork.id, "Tell your coordinator the docs are stale.", "auto", "child-note-before-stop");
  (await implementer.request(5)).tools({ id: "note-before-stop", name: "dock_send", arguments: { message: "CHILD_NOTE_BEFORE_STOP: the docs are stale.", done: false } });
  const noted = await implementer.request(6);
  // Pi's abort waits for the Work to go idle, so a turn started right after the stopped one holds the Stop open.
  const stopping = client.abortRestoreQueue(parent.id, "user-stops-coordinator");
  await Promise.race([stopping, new Promise((_resolve, reject) => setTimeout(() => reject(new Error("The user's Stop did not finish: the coordinator started another turn")), 5_000))]);
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not stop");
  noted.text("Told the coordinator.");
  await waitFor(async () => (await client.history(parent.id)).entries.some((entry) => entry.customType === "dock-work-message" && JSON.stringify(entry.content).includes("CHILD_NOTE_BEFORE_STOP")),
    "The message waiting at the Stop did not go into the coordinator's conversation");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(coordinator.requests.length, 9, "After the user's Stop, the waiting message does not start another turn");
  await client.prompt(implementerWork.id, "Tell your coordinator the tests are stale too.", "auto", "child-note-after-stop");
  (await implementer.request(7)).tools({ id: "note-after-stop", name: "dock_send", arguments: { message: "CHILD_NOTE_AFTER_STOP: the tests are stale too.", done: false } });
  const woken = await coordinator.request(9);
  assert.equal(sent(woken, "CHILD_NOTE_AFTER_STOP").length, 1, "A message that comes after the Stop starts a turn as usual");
  assert.equal(sent(woken, "CHILD_NOTE_BEFORE_STOP").length, 1, "That turn also has the message from before the Stop");
  woken.text("Noted both.");
  (await implementer.request(8)).text("Told the coordinator again.");
  for (const work of [parent, implementerWork]) {
    await waitFor(async () => (await client.status(work.id)).execution === "idle", `${work.displayName} did not settle after the Stop`);
  }
});

// Card #666: a child Work that stopped without its result left its parent waiting, unless the parent read it back.
test("a child Work that stops without giving its parent the result is reported to the parent, unless the user started that turn", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer"], { prefix: "alu-native-stop-", childQuietMs: 1_200 });
  const { coordinator, reviewer } = team.providers;
  const client = await team.startHost();
  /** Answers the coordinator's requests from `start` on until one shows `text`, and returns it unanswered. */
  const coordinatorSees = async (start: number, text: string) => {
    for (let index = start; index < start + 3; index += 1) {
      const request = await coordinator.request(index);
      if (JSON.stringify(request.body.messages).includes(text)) return request;
      request.text("Noted.");
    }
    return assert.fail(`The coordinator was not told ${text}`);
  };
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "stop-create", trust));
  await client.prompt(parent.id, "Get an independent review.", "auto", "stop-start");
  (await coordinator.request(0)).tools({ id: "spawn", name: "dock_spawn", arguments: { name: "Reviewer", task: "Review the workspace.", model: { provider: "reviewer", id: "fixture" }, allowedTools: ["read"] } });
  const review = await reviewer.request(0);
  (await coordinator.request(1)).text("Waiting for the review.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");
  const child = (await client.list()).find((work) => work.parentId === parent.id)!;

  // The reviewer answers in its own conversation and ends its turn without sending anything.
  review.text("REVIEW_NOTES: naming is inconsistent.");
  const told = await coordinator.request(2);
  const firstNotice = JSON.stringify(told.body.messages);
  assert.ok(firstNotice.includes("[子 Work「Reviewer」异常停止]") && firstNotice.includes("没有把结果发给你就结束了这一轮"), "The idle coordinator is woken and told why the reviewer stopped");
  assert.ok(firstNotice.includes("> REVIEW_NOTES: naming is inconsistent."), "The notice quotes what the reviewer said last");

  // Card #666 review: a parent message and the child Work's final result for earlier work crossed in one
  // step. The child Work then worked on the message and stopped without reporting; the parent must hear of it.
  told.tools({ id: "ask-files", name: "dock_send", arguments: { target: "Reviewer", message: "PARENT_ASK: which files did you read?" } });
  const asked = await reviewer.request(1);
  assert.equal(sent(asked, "[来自父 Work「Coordinator」]\\nPARENT_ASK").length, 1, "The parent's message wakes the idle reviewer");
  (await coordinator.request(3)).tools({ id: "ask-tests", name: "dock_send", arguments: { target: "Reviewer", message: "PARENT_MORE: check the tests as well." } });
  const parentWaits = await coordinator.request(4);
  asked.tools({ id: "files-done", name: "dock_send", arguments: { message: "FILES: sum.js", done: true } });
  const more = await reviewer.request(2);
  assert.equal(sent(more, "[来自父 Work「Coordinator」]\\nPARENT_MORE").length, 1, "The second message reaches the reviewer after its final result");
  // Let the parent consume the first result before the child finishes the
  // second question. Its context already contains the earlier stop notice.
  parentWaits.text("Waiting for the files.");
  await coordinator.request(5);
  more.text("The tests look fine.");
  await waitFor(async () => (await client.status(child.id)).execution === "idle", "The reviewer did not settle");
  const secondNotice = await coordinatorSees(5, "> The tests look fine.");
  // Card #674: it answered only the first question, so it still owes the second.
  assert.ok(coordinator.requests.some((request) => sent(request, "[来自子 Work「Reviewer」· 最终回复，你后来发的消息它还没回]\\nFILES").length === 1), "The final result for the first question arrives as such, saying the second is still owed");
  assert.ok(JSON.stringify(secondNotice.body.messages).includes("> The tests look fine."), "The notice quotes what the reviewer said on the second message");
  secondNotice.text("I will look at the tests myself.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle after the notice");
  const answered = coordinator.requests.length;

  // User decision (card #666): a turn the user starts by talking to the child Work does not count.
  await client.prompt(child.id, "USER_QUESTION: what did you check?", "auto", "user-chat");
  const personal = await reviewer.request(3);
  // #703: even a long private follow-up isn't a stalled assignment, despite the earlier missing result.
  await new Promise(resolve => setTimeout(resolve, 1_600));
  personal.text("I checked the naming.");
  await waitFor(async () => (await client.status(child.id)).execution === "idle", "The reviewer did not settle after the user's question");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(coordinator.requests.length, answered, "The coordinator is not told about the user's own conversation with its child Work");

  // Stopped by the user, the reviewer is reported once more: it still owes the second answer, although
  // its final result for the first question came after that question was sent.
  await client.stop(child.id, "user-stops-reviewer");
  const stopped = JSON.stringify((await coordinator.request(answered)).body.messages);
  assert.ok(stopped.includes("被停止了") && stopped.includes("> I checked the naming."));
  coordinator.requests[answered]!.text("Noted.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle after the stop notice");
});

// Card #671: Main's resident assistant could neither discover another Work's child nor inspect
// its tool evidence. The same Host paths must keep ordinary Works and control operations scoped.
test("the resident assistant discovers another Work's child and reads its own conversation and tool evidence", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer", "chat"], { prefix: "alu-resident-inspect-", assistant: true, mainDockTools: true });
  const client = await team.startHost();
  const alu = await team.assistantWork();
  await client.setModel(alu.id, "chat", "fixture");
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "inspect-parent", trust));
  const child = await client.create(team.cwd, "Reviewer", "inspect-child", undefined, undefined,
    { model: { provider: "reviewer", id: "fixture" } }, { parentId: parent.id, allowedTools: ["read"] });
  const evidence = `TOOL_EVIDENCE_START\n${"workspace evidence\n".repeat(1_000)}TOOL_EVIDENCE_END`;
  const file = join(team.cwd, "evidence.txt");
  await writeFile(file, evidence);
  await client.prompt(child.id, "CHILD_TASK_ORIGINAL: read evidence.txt", "auto", "read-evidence");
  (await team.providers.reviewer.request(0)).tools({ id: "evidence-read", name: "read", arguments: { path: file } });
  (await team.providers.reviewer.request(1)).text("CHILD_REPLY_ORIGINAL: I read the evidence.");
  await waitFor(async () => (await client.status(child.id)).execution === "idle", "The child did not finish its read");
  await client.runBash(child.id, "printf PUBLIC_COMMAND_EVIDENCE", false);
  await waitFor(async () => (await client.history(child.id)).entries.some((entry) => entry.kind === "bash_execution"), "The command evidence was not saved");
  await client.runBash(child.id, "printf PRIVATE_EXCLUDED_OUTPUT", true);
  await waitFor(async () => (await client.history(child.id)).entries.some((entry) => entry.excludeFromContext), "The excluded command was not saved");

  // Local and Main-routed tools share the read permission; only Main's actual assistant gets it.
  const local = await team.registry!.invokeDockTool(alu.id, { type: "list", includeHistory: true });
  assert.ok(local.type === "list");
  assert.ok(local.result.instances.some((work) => work.id === child.id && work.parentId === parent.id), "The resident can find another Work's child locally");
  await client.prompt(alu.id, "Inspect the reviewer's work directly.", "auto", "resident-inspect");
  (await team.providers.chat.request(0)).tools({ id: "list-live", name: "dock_list", arguments: {} });
  const live = await team.providers.chat.request(1);
  assert.ok(JSON.stringify(live.body.messages!.at(-1)).includes(child.id), "Main lists the child, not just its parent");
  live.tools({ id: "list-all", name: "dock_list", arguments: { scope: "all" } });
  const all = await team.providers.chat.request(2);
  const allText = JSON.stringify(all.body.messages!.at(-1));
  // The child is listed under its parent.
  assert.ok(allText.includes(`- Coordinator id=${parent.id}`) && allText.includes(`\\n  - Reviewer id=${child.id} · active/idle`), allText);
  all.tools({ id: "inspect-child", name: "dock_inspect", arguments: { target: "Reviewer", limit: 20 } });
  const inspected = await team.providers.chat.request(3);
  const raw = JSON.stringify(inspected.body.messages!.at(-1));
  for (const marker of ["CHILD_TASK_ORIGINAL", "CHILD_REPLY_ORIGINAL", "evidence-read", "evidence.txt", "TOOL_EVIDENCE_START", "TOOL_EVIDENCE_END", "PUBLIC_COMMAND_EVIDENCE"]) assert.ok(raw.includes(marker), `The assistant sees ${marker} from the child itself`);
  assert.ok(!raw.includes("PRIVATE_EXCLUDED_OUTPUT"), "The owner's excluded command remains excluded");
  // Go through the assistant's real tool bridge too: Main must not turn read access into control.
  let blocked = inspected;
  for (const [index, name] of ["dock_send", "dock_interrupt", "dock_stop"].entries()) {
    blocked.tools({ id: `blocked-${index}`, name, arguments: { target: child.id, ...(name === "dock_send" ? { message: "DO_NOT_DELIVER" } : {}) } });
    blocked = await team.providers.chat.request(4 + index);
  }
  // A Work under her own child Work is that Work's to control, and Main says so (card #674).
  const lead = await client.create(team.cwd, "Lead", "inspect-lead", undefined, undefined, { model: { provider: "reviewer", id: "fixture" } }, { parentId: alu.id });
  await client.create(team.cwd, "Helper", "inspect-helper", undefined, undefined, { model: { provider: "reviewer", id: "fixture" } }, { parentId: lead.id });
  blocked.tools({ id: "through-lead", name: "dock_stop", arguments: { target: "Helper" } });
  blocked = await team.providers.chat.request(7);
  assert.ok(JSON.stringify(blocked.body.messages!.at(-1)).includes('is a child Work of your child Work \\"Lead\\", and only \\"Lead\\" controls it'), JSON.stringify(blocked.body.messages!.at(-1)));
  const deniedResults = (await client.history(alu.id)).entries.flatMap((entry) => entry.content)
    .flatMap((block) => block.type === "tool_result" && block.toolCallId.startsWith("blocked-") ? [block.isError] : []);
  assert.deepEqual(deniedResults, [true, true, true]);
  assert.equal(team.providers.reviewer.requests.length, 2, "Read access did not let the assistant wake another parent's child");
  blocked.text("I checked the child's evidence directly.");
  await waitFor(async () => (await client.status(alu.id)).execution === "idle", "The assistant did not settle");

  const unrelated = await trustOnce((trust) => client.create(team.cwd, "Unrelated", "inspect-unrelated", trust));
  const ordinary = await team.registry!.invokeDockTool(unrelated.id, { type: "list", includeHistory: true });
  assert.ok(ordinary.type === "list");
  assert.ok(!ordinary.result.instances.some((work) => work.id === child.id));
  await assert.rejects(team.registry!.invokeDockTool(unrelated.id, { type: "inspect", target: "Reviewer" }));
  await assert.rejects(team.registry!.invokeDockTool(child.id, { type: "inspect", target: unrelated.id }));
  // #671 grants reading, not control of another parent's children, even when the caller knows the ID.
  for (const type of ["send", "interrupt", "stop"] as const) {
    await assert.rejects(team.registry!.invokeDockTool(alu.id, { type, target: child.id, operationId: `resident-${type}`, message: "do not deliver" }));
  }
  assert.equal((await client.status(child.id)).lifecycle, "active");
});

// #671 review: inspect dropped live tool frames, so the assistant could not see progress that
// the user's Work page already showed. Both tools below are Pi's real built-ins, not tool fixtures.
test("the resident assistant reads a child's tool progress before it returns and sees each saved call and result once", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer", "chat"], { prefix: "alu-resident-progress-", assistant: true, mainDockTools: true });
  const client = await team.startHost();
  const alu = await team.assistantWork();
  await client.setModel(alu.id, "chat", "fixture");
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "progress-parent", trust));
  const child = await client.create(team.cwd, "Reviewer", "progress-child", undefined, undefined,
    { model: { provider: "reviewer", id: "fixture" } }, { parentId: parent.id, allowedTools: ["read", "bash"] });
  const readPath = join(team.cwd, "completed.txt"), script = join(team.cwd, "progress.cjs");
  const nextStage = join(team.cwd, "next-stage"), release = join(team.cwd, "release");
  team.onCleanup = () => writeFileSync(release, "");
  await writeFile(readPath, "COMPLETED_READ_EVIDENCE");
  await writeFile(script, `
const fs = require("node:fs");
console.log("LIVE_PROGRESS_FIRST");
let advanced = false;
const timer = setInterval(() => {
  if (!advanced && fs.existsSync(${JSON.stringify(nextStage)})) {
    advanced = true;
    console.log("LIVE_PROGRESS_LATEST");
  }
  if (fs.existsSync(${JSON.stringify(release)})) {
    console.error("LIVE_FAILURE_RESULT");
    clearInterval(timer);
    process.exitCode = 7;
  }
}, 20);
`);
  await client.prompt(child.id, "Read completed.txt, then run progress.cjs.", "auto", "progress-task");
  (await team.providers.reviewer.request(0)).tools(
    { id: "completed-read", name: "read", arguments: { path: readPath } },
    { id: "running-bash", name: "bash", arguments: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`, timeout: 30 } },
  );
  const hasProgress = async (text: string) => (await client.read(child.id, undefined, "conversation_bootstrap")).page.events
    .some((event) => event.type === "tool.output_updated" && event.data.toolCallId === "running-bash" && event.data.text.includes(text));
  await waitFor(() => hasProgress("LIVE_PROGRESS_FIRST"), "The real bash tool did not publish its first progress");
  await writeFile(nextStage, "");
  await waitFor(() => hasProgress("LIVE_PROGRESS_LATEST"), "The real bash tool did not publish its latest progress");
  const bootstrap = await client.read(child.id, undefined, "conversation_bootstrap");
  assert.ok(bootstrap.page.events.some((event) => event.type === "tool.completed" && event.data.toolCallId === "completed-read"), "The earlier tool also still has live frames");
  assert.ok(!bootstrap.page.events.some((event) => event.type === "tool.completed" && event.data.toolCallId === "running-bash"), "The inspected tool has not returned");
  assert.equal(team.providers.reviewer.requests.length, 1);

  await client.prompt(alu.id, "Check the reviewer's current tool progress.", "auto", "inspect-progress");
  (await team.providers.chat.request(0)).tools({ id: "live-inspect", name: "dock_inspect", arguments: { target: "Reviewer", types: ["other"], limit: 1 } });
  const partial = await team.providers.chat.request(1);
  const progressText = partial.body.messages!.at(-1)!.content;
  assert.equal(typeof progressText, "string");
  assert.ok((progressText as string).includes("LIVE_PROGRESS_LATEST"), "The assistant sees the output before the tool returns");
  assert.ok((progressText as string).includes("running"), "Progress is not presented as a successful final result");
  const cursor = /continuation cursor: ([^\n]+)/u.exec(progressText as string)?.[1];
  assert.ok(cursor, "The earlier calls and completed tool remain available through pagination");
  partial.tools({ id: "earlier-evidence", name: "dock_inspect", arguments: { target: "Reviewer", types: ["other"], limit: 20, cursor } });
  const earlier = await team.providers.chat.request(2);
  const whole = `${progressText}\n${earlier.body.messages!.at(-1)!.content}`;
  for (const marker of ["LIVE_PROGRESS_FIRST", "LIVE_PROGRESS_LATEST", "COMPLETED_READ_EVIDENCE", "tool call · read · completed-read", "tool call · bash · running-bash"]) {
    assert.equal(whole.split(marker).length - 1, 1, `${marker} occurs once across live and saved pages`);
  }
  const ordinary = await team.registry!.invokeDockTool(parent.id, { type: "inspect", target: child.id, types: ["other"], limit: 20 });
  assert.ok(!JSON.stringify(ordinary).includes("LIVE_PROGRESS"), "Ordinary Works keep their original conversation-only view");

  await writeFile(release, "");
  const childReply = await team.providers.reviewer.request(1);
  earlier.tools({ id: "finished-evidence", name: "dock_inspect", arguments: { target: "Reviewer", types: ["other"], limit: 20 } });
  const finished = await team.providers.chat.request(3);
  const finalText = finished.body.messages!.at(-1)!.content as string;
  for (const marker of ["LIVE_PROGRESS_FIRST", "LIVE_PROGRESS_LATEST", "LIVE_FAILURE_RESULT", "COMPLETED_READ_EVIDENCE"]) assert.equal(finalText.split(marker).length - 1, 1);
  assert.ok(finalText.includes("tool result · bash · running-bash · error"), "The saved error replaces running progress");
  finished.text("I saw the current progress and then the failure.");
  childReply.text("The tool failed with exit code 7.");
  await waitFor(async () => (await client.status(alu.id)).execution === "idle", "The assistant did not settle");
});

// Card #671: the assistant's chat model/low thinking must not silently become an engineering default.
test("the resident assistant delegates with explicit choices or Pi's engineering model and high thinking, not her chat settings", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer", "implementer", "chat"], { prefix: "alu-resident-spawn-", assistant: true, mainDockTools: true, thinkingLevel: "low" });
  const client = await team.startHost();
  const alu = await team.assistantWork();
  await client.setModel(alu.id, "chat", "fixture");
  await client.setThinking(alu.id, "low");
  await client.prompt(alu.id, "Delegate the engineering tasks.", "auto", "resident-delegate");
  const choices = [
    { name: "Explicit high", model: { provider: "reviewer", id: "fixture" }, thinkingLevel: "high", provider: "reviewer", actual: "high" },
    { name: "Engineering defaults", provider: "coordinator", actual: "high" },
    { name: "No reasoning", model: { provider: "implementer", id: "fixture" }, provider: "implementer", actual: "off" },
    { name: "Explicit low", model: { provider: "reviewer", id: "fixture" }, thinkingLevel: "low", provider: "reviewer", actual: "low" },
  ] as const;
  let next = await team.providers.chat.request(0);
  for (const [index, choice] of choices.entries()) {
    next.tools({ id: `delegate-${index}`, name: "dock_spawn", arguments: {
      name: choice.name, task: "Review this engineering task.", allowedTools: ["read"],
      ...("model" in choice ? { model: choice.model } : {}),
      ...("thinkingLevel" in choice ? { thinkingLevel: choice.thinkingLevel } : {}),
    } });
    next = await team.providers.chat.request(index + 1);
    const work = (await client.list()).find((item) => item.name === choice.name)!;
    assert.ok(work, "The child was actually created");
    assert.deepEqual(work.executor.model, { provider: choice.provider, id: "fixture" });
    assert.equal(work.executor.thinkingLevel, choice.actual);
    assert.equal(work.parentId, alu.id);
    if (choice.name === "No reasoning") assert.ok(JSON.stringify(next.body.messages!.at(-1)).includes("high, so it runs at off"));
  }
  next.text("The engineering tasks are delegated.");
  await waitFor(async () => (await client.status(alu.id)).execution === "idle", "The assistant did not settle");
  assert.deepEqual((await client.status(alu.id)).executor.model, { provider: "chat", id: "fixture" });
  assert.equal((await client.status(alu.id)).executor.thinkingLevel, "low");
});

// User decision 2026-10-31: a child Work talks only to its parent, and the runtime holds it
// there rather than its prompt. Other ordinary top-level Works neither see nor reach it.
test("a child Work can only message its parent, and other ordinary top-level Works cannot see it", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer"], { prefix: "alu-native-bounds-" });
  const { cwd, workerPids } = team;
  const { coordinator } = team.providers;
  const client = await team.startHost();
  const registry = team.registry!;
  const parent = await trustOnce((trust) => client.create(cwd, "Coordinator", "bounds-create", trust));
  // In its parent's directory a child runs under the parent's trust_once without being asked again.
  const child = await client.create(cwd, "Reviewer", "bounds-child", undefined, undefined,
    { model: { provider: "reviewer", id: "fixture" } }, { parentId: parent.id, allowedTools: ["read"] });
  const unrelated = await trustOnce((trust) => client.create(cwd, "Unrelated", "bounds-unrelated", trust));
  const processes = workerPids.length;

  // The Host itself refuses, whatever the child's Worker asks: these calls skip the model.
  const denied: DockToolsRequest[] = [
    { type: "stop", operationId: "child-stops-parent", target: parent.id },
    { type: "interrupt", operationId: "child-interrupts-parent", target: parent.id },
    { type: "list" },
    { type: "inspect", target: parent.id },
    { type: "spawn", operationId: "child-spawns", name: "Grandchild", task: "Do not run" },
  ];
  for (const request of denied) await assert.rejects(registry.invokeDockTool(child.id, request), `the child's ${request.type} is refused`);
  // A top-level Work's create goes on to ask the user to trust the directory. A child's is
  // refused before that, so it never reaches the user.
  const asksTrust = (error: unknown) => (error as { code?: unknown }).code === "project_trust_required";
  await assert.rejects(registry.invokeDockTool(parent.id, { type: "create", operationId: "parent-creates", cwd }), asksTrust);
  await assert.rejects(registry.invokeDockTool(child.id, { type: "create", operationId: "child-creates", cwd }), (error) => !asksTrust(error));
  await assert.rejects(client.create(cwd, "Nested", "nested-child", undefined, undefined, undefined, { parentId: child.id }), "a child has no children");
  assert.deepEqual((await client.list()).map((work) => `${work.displayName}:${work.lifecycle}`).sort(),
    ["Coordinator:active", "Reviewer:active", "Unrelated:active"], "nothing was stopped or created");
  assert.equal(workerPids.length, processes);

  // Its one request still works: a message reaches the parent.
  await registry.invokeDockTool(child.id, { type: "send", operationId: "child-notes", message: "CHILD_NOTE" });
  const noted = await coordinator.request(0);
  assert.ok(JSON.stringify(noted.body.messages).includes("CHILD_NOTE"));
  noted.text("Noted.");

  // The parent sees its child; another top-level Work sees only the parent and cannot read the child.
  const listed = async (sourceId: string) => {
    const result = await registry.invokeDockTool(sourceId, { type: "list" });
    assert.ok(result.type === "list");
    return result.result.instances.map((status) => status.id).sort();
  };
  assert.deepEqual(await listed(parent.id), [child.id, unrelated.id].sort());
  assert.deepEqual(await listed(unrelated.id), [parent.id]);
  assert.equal((await registry.invokeDockTool(parent.id, { type: "inspect", target: child.id })).type, "inspect");
  await assert.rejects(registry.invokeDockTool(unrelated.id, { type: "inspect", target: child.id }), "an unrelated Work cannot read the child");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");
});

test("a top-level Work's child Works end with it and do not come back after a Host restart", { timeout: 90_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer", "implementer"], { prefix: "alu-native-life-" });
  const { cwd, workerPids } = team;
  const { coordinator, reviewer, implementer } = team.providers;
  let releaseHeldChild: (() => void) | undefined;
  team.onCleanup = () => releaseHeldChild?.();
  let client = await team.startHost();
  const startChild = async (parentId: string, name: string, provider = "reviewer") => {
    const child = await client.create(cwd, name, `create-${name}`, undefined, undefined,
      { model: { provider, id: "fixture" } }, { parentId, allowedTools: ["read"] });
    return { ...child, pid: workerPids.at(-1)! };
  };
  /** Gives a Work a saved conversation: one prompt and the given reply. */
  const converse = async (workId: string, provider: PlanGoalProvider, reply: string) => {
    const index = provider.requests.length;
    await client.prompt(workId, "Keep a conversation.", "auto", `converse-${workId}`);
    (await provider.request(index)).text(reply);
    await waitFor(async () => (await client.status(workId)).execution === "idle", "The conversation did not settle");
    return (await client.status(workId)).executor.sessionFile!;
  };
  const parent = await trustOnce((trust) => client.create(cwd, "Coordinator", "life-parent", trust));
  const parentPid = workerPids.at(-1)!;
  const other = await trustOnce((trust) => client.create(cwd, "Other", "life-other", trust));
  const otherPid = workerPids.at(-1)!;
  await converse(other.id, coordinator, "Noted.");

  // A crashed child offers no Continue; it can only be stopped.
  const crashed = await startChild(parent.id, "Crashed");
  process.kill(crashed.pid, "SIGKILL");
  await waitFor(async () => (await client.status(crashed.id)).lifecycle === "runtime_error", "The child's crash was not observed");
  assert.equal((await client.status(crashed.id)).reopenable, false);
  const processes = workerPids.length;
  await assert.rejects(client.reopen(crashed.id, "reopen-crashed-child"));
  assert.equal(workerPids.length, processes, "Refusing to continue a child starts no replacement process");

  // Stopping the parent collects every child, live, crashed or still starting. Their
  // processes end and their conversations stay on disk; other top-level Works keep running.
  const kept = await startChild(parent.id, "Kept");
  const keptSession = await converse(kept.id, reviewer, "KEPT_HISTORY");
  // Cloud verification of e12df25 (2026-11-01): a child still starting outlived its parent's Stop.
  let held = false;
  team.holdNextChild = () => new Promise<void>((resolve) => { held = true; releaseHeldChild = resolve; });
  const lateChild = client.create(cwd, "Late", "create-late-child", undefined, undefined, undefined, { parentId: parent.id });
  void lateChild.catch(() => {});
  await waitFor(() => held, "The late child did not start");
  const latePid = workerPids.at(-1)!;
  const stopping = client.stop(parent.id, "stop-parent");
  await waitFor(() => [parentPid, kept.pid].every(exited), "The parent and its listed child did not stop");
  const stopReturned = await Promise.race([stopping.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))]);
  releaseHeldChild!();
  assert.equal(stopReturned, false, "The parent's Stop waits for a child that is still starting");
  await stopping;
  assert.ok(exited(latePid), "No child process outlives its parent's Stop");
  await assert.rejects(lateChild);
  assert.deepEqual((await client.list()).map((work) => `${work.displayName}:${work.lifecycle}`), ["Other:active"]);
  assert.ok((await readFile(keptSession, "utf8")).includes("KEPT_HISTORY"));
  assert.equal(exited(otherPid), false);

  // When a parent crashes, its child ends with it.
  const orphaned = await startChild(other.id, "Orphaned");
  process.kill(otherPid, "SIGKILL");
  await waitFor(async () => (await client.status(other.id)).lifecycle === "runtime_error", "The parent's crash was not observed");
  await waitFor(() => exited(orphaned.pid), "The crashed parent's child process survived");
  await waitFor(async () => !(await client.list()).some((work) => work.id === orphaned.id), "The crashed parent's child stayed listed");

  // Continuing this Work in the same directory retains its trust_once and lets it delegate again.
  await client.reopen(other.id, "reopen-other");
  const restarted = await startChild(other.id, "Restarted", "implementer");
  const restartedSession = await converse(restarted.id, implementer, "RESTARTED_HISTORY");

  // After a Host restart, children are not restored; their conversations stay on disk.
  client.closeActiveConnections();
  await team.host!.stop();
  await waitFor(() => exited(restarted.pid), "Host shutdown left the child process alive");
  client = await team.startHost();
  await assert.rejects(client.status(restarted.id));
  assert.deepEqual((await client.list()).map((work) => `${work.displayName}:${work.lifecycle}`), ["Other:host_lost"]);
  assert.ok((await readFile(restartedSession, "utf8")).includes("RESTARTED_HISTORY"));
});

test("a child stopped while its parent opens a new conversation leaves neither a notice nor an outstanding wait", { timeout: 45_000 }, async context => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer"], { prefix: "alu-wait-replace-" });
  const { coordinator, reviewer } = team.providers;
  const extensions = join(team.agentDir, "extensions");
  await mkdir(extensions);
  await writeFile(join(extensions, "ask-before-switch.ts"), `
export default function(pi) {
  pi.on("session_before_switch", async (_, ctx) => ({ cancel: !await ctx.ui.confirm("New conversation?", "Continue") }));
}
`);
  const client = await team.startHost();
  const other = new DockClient({ socketPath: join(team.root, "dock.sock") });
  context.after(() => other.closeActiveConnections());
  const parent = await trustOnce(trust => client.create(team.cwd, "Coordinator", "parent", trust));
  await client.prompt(parent.id, "Arrange a review.");
  (await coordinator.request(0)).tools({ id: "start", name: "dock_spawn", arguments: {
    name: "Reviewer", task: "Review.", model: { provider: "reviewer", id: "fixture" },
  } });
  await reviewer.request(0);
  (await coordinator.request(1)).text("Waiting.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "Parent did not settle");
  const child = (await client.list()).find(work => work.parentId === parent.id)!;

  const opening = client.newSession(parent.id);
  await waitFor(async () => (await client.status(parent.id)).activeInteraction?.method === "confirm", "Switch hook did not start");
  const confirmation = (await client.status(parent.id)).activeInteraction!;
  try { await other.stop(child.id); }
  finally { await client.respondInteraction(parent.id, undefined, confirmation.id, { method: "confirm", confirmed: true }); }
  assert.equal((await opening).cancelled, false);
  assert.equal(coordinator.requests.length, 2, "The stop must not prompt the new conversation");
  assert.ok(!(await client.history(parent.id)).entries.some(entry => entry.workMessage));

  await client.prompt(parent.id, "Check for outstanding work.");
  const check = await coordinator.request(2);
  assert.match(JSON.stringify(check.body.messages?.at(-1)), /Check for outstanding work/u);
  assert.doesNotMatch(JSON.stringify(check.body.messages), /Arrange a review|Reviewer/u);
  check.tools({ id: "check", name: "dock_wait", arguments: { timeoutSeconds: 1 } });
  const cleared = await coordinator.request(3);
  assert.match(String(cleared.body.messages?.at(-1)?.content), /No child Work owes/u);
  cleared.text("Nothing pending.");
});

// Real-model trial review 2026-11-03: in a Dock Goal, ending the turn to wait for a child Work
// started the next round at once; three rounds were spent before the child Work said anything.
test("a coordinator in a Goal hands a child Work its conversation, waits for it in the same round, and the user can still reach it", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer"], { prefix: "alu-native-wait-" });
  const { coordinator, reviewer } = team.providers;
  const client = await team.startHost();
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "goal-create", trust));
  await client.prompt(parent.id, "USER_DECISION: every review names the file it read.", "auto", "user-decision");
  (await coordinator.request(0)).text("Noted.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");
  await client.prompt(parent.id, "/dock-goal --rounds 2 Get an independent review of the workspace.", "auto", "goal-start");
  const round = await coordinator.request(1);
  round.tools({ id: "spawn", name: "dock_spawn", arguments: { name: "Reviewer", task: "Review the workspace.", model: { provider: "reviewer", id: "fixture" }, allowedTools: ["read"], withContext: true } });

  // The child Work starts from the coordinator's conversation, ending before the call creating it.
  const review = await reviewer.request(0);
  const inherited = JSON.stringify(review.body.messages);
  assert.ok(inherited.includes("USER_DECISION") && inherited.includes("Review the workspace."));
  assert.ok(!inherited.includes("No result provided"), "The child Work does not see its own creation without a result");
  (await coordinator.request(2)).tools({ id: "wait", name: "dock_wait", arguments: {} });

  // A message from the user ends the wait rather than queueing behind it.
  await client.prompt(parent.id, "USER_NOTE: also check the naming.", "auto", "user-note");
  const interrupted = await coordinator.request(3);
  const seen = JSON.stringify(interrupted.body.messages);
  assert.ok(seen.includes("USER_NOTE") && seen.includes("a message reached you"));
  interrupted.tools({ id: "wait-again", name: "dock_wait", arguments: {} });

  review.tools({ id: "review-done", name: "dock_send", arguments: { message: "REVIEW_DONE: naming is fine.", done: true } });
  const replied = JSON.stringify((await coordinator.request(4)).body.messages);
  assert.equal(replied.split("REVIEW_DONE").length - 1, 1, "The result arrives once, as the wait's result");
  assert.doesNotMatch(replied, /Dock Goal: 2\/2/, "Waiting did not spend another Goal round");
  coordinator.requests[4]!.tools({ id: "done", name: "goal_update", arguments: { status: "complete", summary: "Reviewed", evidence: ["REVIEW_DONE"] } });
  (await coordinator.request(5)).text("The review is complete.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");

  // Cloud review of abb061b: the copied conversation carried the coordinator's name, so
  // after a reload the child Work was called Coordinator and could not be reached as Reviewer.
  const child = (await client.list()).find((work) => work.parentId === parent.id)!;
  await client.reloadSession(child.id, "reload-child");
  assert.equal((await client.status(child.id)).displayName, "Reviewer");
});

// User decision 2026-11-04: dock_models showed every model this machine can run (432 on the
// user's). An Agent now sees its own model, which child Works use by default, and only the models
// the user picked for child Works, with what each supports. The list carries no notes on when to
// use a model: an Agent follows such a note as a rule.
test("a coordinator sees its own model and only the models the user lists for child Works", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer", "implementer"], { prefix: "alu-native-models-" });
  const { coordinator } = team.providers;
  const client = await team.startHost();
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "models-create", trust));
  await client.prompt(parent.id, "Which models can child Works use?", "auto", "models-ask");
  (await coordinator.request(0)).tools({ id: "models-unlisted", name: "dock_models", arguments: {} });
  const unlisted = await coordinator.request(1);
  const before = JSON.stringify(unlisted.body.messages);
  assert.ok(before.includes("Your model, which child Works use unless you are asked for another: coordinator/fixture"));
  assert.ok(before.includes("has not listed models for child Works"));
  assert.ok(!before.includes("reviewer/fixture") && !before.includes("implementer/fixture"), "Models the user did not list stay out of view");

  // An edit applies on the next call, without a restart.
  await writeFile(join(team.root, "child-models.json"), JSON.stringify({ models: [
    { provider: "coordinator", id: "fixture" },
    { provider: "implementer", id: "fixture" },
    { provider: "ghost", id: "none" },
  ] }));
  unlisted.tools({ id: "models-listed", name: "dock_models", arguments: {} });
  const listed = await coordinator.request(2);
  const after = JSON.stringify(listed.body.messages!.at(-1));
  assert.match(after, /Your model, which child Works use unless you are asked for another: coordinator\/fixture · thinking off, minimal, low, medium, high · context 32K tokens · text only/);
  assert.match(after, /- implementer\/fixture · no thinking levels · context 32K tokens · text only/);
  assert.ok(after.includes("not available on this machine now: ghost/none"));
  assert.ok(!after.includes("reviewer/fixture"), "An available model the user did not list stays out of view");
  listed.text("Child Works can use the listed models.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");
});

test("a child Work's long result reaches its parent whole", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "writer"], { prefix: "alu-native-long-reply-" });
  const { coordinator, writer } = team.providers;
  const client = await team.startHost();
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "long-reply-create", trust));
  await client.prompt(parent.id, "Ask a child Work for the long brainstorm.", "auto", "long-reply-start");
  (await coordinator.request(0)).tools({ id: "spawn-writer", name: "dock_spawn", arguments: {
    name: "Writer", task: "Write the long brainstorm.", model: { provider: "writer", id: "fixture" },
  } });
  const writing = await writer.request(0);
  const waiting = await coordinator.request(1);

  // Longer than both the 8,000-character history preview and the 16,000-character bound a reply once had.
  let reply = "BRAINSTORM_START";
  for (let index = 0; reply.length < 20_000; index += 1) reply += ` idea-${index}`;
  reply += " BRAINSTORM_END";
  writing.tools({ id: "brainstorm-done", name: "dock_send", arguments: { message: reply, done: true } });
  waiting.text("Waiting for the brainstorm.");
  const delivered = await coordinator.request(2);
  assert.ok(JSON.stringify(delivered.body.messages).includes(reply), "The parent hears the child's whole result");
  const completion = (await client.read(parent.id)).page.events.find(event => event.type === "message.completed" && event.data.workMessage?.kind === "result");
  assert.ok(completion?.type === "message.completed");
  const saved = (await client.history(parent.id)).entries.find(entry => entry.workMessage?.kind === "result");
  assert.ok(saved);
  for (const message of [completion.data, saved]) {
    const text = message.content.map(block => block.type === "text" ? block.text : "").join("");
    assert.ok(text.endsWith(reply), "Both the live reader and the reopened transcript must include the conclusion");
  }
  delivered.text("Read the whole brainstorm.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");
});

// 2026-11-05 on a SubHost: a model told every field was required sent dock_system both continuations,
// and the Host ended the Worker over a call it could not read.
test("a Dock tool call whose fields do not fit together fails as that call, and the Work goes on", { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator"], { prefix: "alu-native-bad-fields-" });
  const { coordinator } = team.providers;
  const client = await team.startHost();
  const parent = await trustOnce((trust) => client.create(team.cwd, "Coordinator", "bad-fields-create", trust));
  const [worker] = team.workerPids;
  await client.prompt(parent.id, "Open a Work for the user.", "auto", "bad-fields-start");
  (await coordinator.request(0)).tools({ id: "system-mixed", name: "dock_system", arguments: {
    cwd: team.cwd, id: "candidate", cursor: { revision: "r1", offset: 0 }, offset: 0, revision: "r1",
  } });
  (await coordinator.request(1)).tools({ id: "create-relative", name: "dock_create", arguments: { cwd: "projects/next" } });
  (await coordinator.request(2)).text("I need an absolute directory from the user.");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "The coordinator did not settle");

  const results = (await client.history(parent.id)).entries.flatMap((entry) => entry.source === "tool" ? entry.content : [])
    .flatMap((block) => block.type === "tool_result" ? [[block.toolCallId, block.isError]] : []);
  assert.deepEqual(results, [["system-mixed", true], ["create-relative", true]]);
  assert.equal(exited(worker!), false, "The same Worker keeps the Work");
  assert.equal((await client.status(parent.id)).lifecycle, "active");
});

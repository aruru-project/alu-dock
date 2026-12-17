import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

// A review with copied context ended with just dock_send. Its watch quoted the parent's earlier answer.
test("a watch reports a child's own final reply, not a reply from the copied conversation or a previous turn", { timeout: 45_000 }, async context => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer"], { prefix: "alu-watch-child-" });
  const { coordinator, reviewer } = team.providers;
  const client = await team.startHost();
  const parent = await trustOnce(trust => client.create(team.cwd, "Coordinator", "parent", trust));
  await client.prompt(parent.id, "Remember this.");
  (await coordinator.request(0)).text("OLD_ANSWER");
  await waitFor(async () => (await client.status(parent.id)).execution === "idle", "Parent did not settle");
  await client.prompt(parent.id, "Arrange a review.");
  (await coordinator.request(1)).tools({ id: "start", name: "dock_spawn", arguments: {
    name: "Reviewer", task: "Review.", model: { provider: "reviewer", id: "fixture" }, withContext: true,
  } });
  const review = await reviewer.request(0);
  assert.ok(JSON.stringify(review.body.messages).includes("OLD_ANSWER"));
  const child = (await client.list()).find(work => work.parentId === parent.id)!;
  (await coordinator.request(2)).tools({ id: "watch", name: "dock_watch", arguments: { target: child.id } });
  const watching = await coordinator.request(3);
  review.tools({ id: "report", name: "dock_send", arguments: { message: "NEW_RESULT", done: true } });
  await waitFor(async () => (await client.status(child.id)).execution === "idle", "The child did not finish reporting");
  // A subsequent Dock query is ordered after the watch notice to this same parent.
  await team.registry!.invokeDockTool(parent.id, { type: "list" });
  watching.text("Waiting.");
  const received = await coordinator.request(4);
  const messages = received.body.messages?.map(message => JSON.stringify(message.content)) ?? [];
  assert.ok(messages.some(message => message.includes("NEW_RESULT")));
  const notice = messages.find(message => message.includes("Dock watch completed"));
  assert.ok(notice && !notice.includes("OLD_ANSWER"), notice);

  const completedReply = async () => {
    await waitFor(async () => (await client.status(child.id)).execution === "idle", "Reviewer did not settle");
    const result = await team.registry!.invokeDockTool(parent.id, { type: "watch", target: child.id });
    assert.ok(result.type === "watch" && result.status === "completed");
    return result.completion.target.reply;
  };
  await client.prompt(child.id, "What did you read?");
  (await reviewer.request(1)).text("OWN_ANSWER");
  assert.equal(await completedReply(), "OWN_ANSWER");
  await client.prompt(child.id, "Report to your parent.");
  (await reviewer.request(2)).tools({ id: "finish", name: "dock_send", arguments: { message: "NEWER_RESULT", done: true } });
  assert.equal(await completedReply(), undefined);
  received.text("Review received.");
});

// On an idle Work the send receipt can precede agent_start. Keep that gap open with a real extension.
test("a watch registered while a peer prepares its reply waits through deferred mail for the last answer", { timeout: 45_000 }, async context => {
  const team = await startNativeTeam(context, ["author", "reviewer"], { prefix: "alu-watch-mail-", mainDockTools: true });
  const { author, reviewer } = team.providers;
  const extensions = join(team.agentDir, "extensions");
  await mkdir(extensions);
  await writeFile(join(extensions, "ask-before-review.ts"), `
export default function(pi) {
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType === "custom" && ctx.model?.provider === "reviewer") await ctx.ui.confirm("Ready?", "Start the review.");
  });
}
`);
  const client = await team.startHost();
  const writer = await trustOnce(trust => client.create(team.cwd, "Author", "author", trust));
  const target = await trustOnce(trust => client.create(team.cwd, "Reviewer", "reviewer", trust, undefined, { model: { provider: "reviewer", id: "fixture" } }));
  await client.prompt(target.id, "Earlier question.");
  (await reviewer.request(0)).text("EARLIER_ANSWER");
  await waitFor(async () => (await client.status(target.id)).execution === "idle", "Previous answer not finished");
  await client.prompt(writer.id, "Request a review.");
  (await author.request(0)).tools({ id: "ask", name: "dock_send", arguments: { target: target.id, message: "Start the review." } });
  const asked = await author.request(1);
  await waitFor(async () => (await client.status(target.id)).activeInteraction?.method === "confirm", "Preparation did not ask for confirmation");
  asked.tools({ id: "watch", name: "dock_watch", arguments: { target: target.id } });
  const watching = await author.request(2);
  const confirmation = (await client.status(target.id)).activeInteraction!;
  await client.respondInteraction(target.id, undefined, confirmation.id, { method: "confirm", confirmed: true });
  assert.match(String(watching.body.messages?.at(-1)?.content), /Watching Reviewer/u);
  const working = await reviewer.request(1);
  watching.tools({ id: "add", name: "dock_send", arguments: { target: target.id, message: "One more check.", delivery: "followUp" } });
  (await author.request(3)).text("Waiting.");
  await waitFor(async () => (await client.status(writer.id)).execution === "idle", "Writer did not settle");
  working.text("FIRST_CHECK");
  const next = await reviewer.request(2);
  assert.ok(JSON.stringify(next.body.messages).includes("One more check."));
  next.text("LAST_CHECK");
  const complete = await author.request(4);
  assert.match(JSON.stringify(complete.body.messages?.at(-1)), /Dock watch completed[\s\S]*LAST_CHECK/u);
  complete.text("Received.");
});

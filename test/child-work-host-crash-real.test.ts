import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";

import { DockClient } from "../src/control/dock-client.js";
import { launchHost, startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

// Card #681: after systemd-oomd killed the Host, the coordinator lost all four children despite their intact sessions.
test("after a Host is killed the reopened parent finds its interrupted child and gets the result from its original conversation", { timeout: 90_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "initial", "reviewer"], { prefix: "alu-child-crash-" });
  const { coordinator, initial, reviewer } = team.providers;
  const evidence = "READ_BEFORE_CRASH: the second bracket is missing";
  await writeFile(join(team.cwd, "finding.txt"), evidence);
  let host = launchHost(team, context.signal);
  try {
    await host.ready;
    const parent = await trustOnce(trust => host.client.create(team.cwd, "Coordinator", "create-parent", trust));
    await host.client.prompt(parent.id, "Commission a review.", "auto", "delegate");
    (await coordinator.request(0)).tools({ id: "spawn-review", name: "dock_spawn", arguments: {
      name: "Reviewer", task: "Confirm the review assignment.", model: { provider: "initial", id: "fixture" },
      thinkingLevel: "high", allowedTools: ["read"],
    } });
    const dispatch = await coordinator.request(1);
    (await initial.request(0)).tools({ id: "confirmed", name: "dock_send", arguments: { message: "Ready to review.", done: true } });
    const reviewerId = (await host.client.list()).find(work => work.parentId === parent.id)!.id;
    await waitFor(async () => (await host.client.status(reviewerId)).execution === "idle", "Reviewer did not finish its first assignment");
    await host.client.setModel(reviewerId, "reviewer", "fixture");
    await host.client.setThinking(reviewerId, "low");
    dispatch.tools({ id: "assign-review", name: "dock_send", arguments: { target: reviewerId, message: "Review finding.txt and report." } });
    (await reviewer.request(0)).tools({ id: "get-evidence", name: "read", arguments: { path: "finding.txt" } });
    const interrupted = await reviewer.request(1);
    const prefix = interrupted.body.messages!;
    assert.ok(prefix.some(message => message.role === "tool" && JSON.stringify(message.content).includes(evidence)));
    (await coordinator.request(2)).text("Waiting for the review.");
    await waitFor(async () => (await host.client.status(parent.id)).execution === "idle", "The coordinator did not settle");
    const child = (await host.client.list()).find(work => work.parentId === parent.id);
    assert.ok(child?.executor.sessionFile, "The review has its own saved conversation");
    const sessionFile = child.executor.sessionFile;

    // The reviewer is still waiting for a model reply. The Host has no chance to run its shutdown path.
    host.client.closeActiveConnections();
    await host.crash();
    await waitFor(() => interrupted.closed, "The interrupted reviewer's old request did not close");
    host = launchHost(team, context.signal);
    await host.ready;
    await host.client.reopen(parent.id, "reopen-parent");
    await host.client.prompt(parent.id, "Find your review and have it finish.", "auto", "find-review");
    (await coordinator.request(3)).tools({ id: "find", name: "dock_list", arguments: { scope: "all" } });
    const found = await coordinator.request(4);
    const listing = found.body.messages?.at(-1)?.content;
    assert.ok(typeof listing === "string");
    assert.ok(listing.includes(child.id), "The original child is missing from the reopened parent's dock_list");
    assert.ok(listing.includes(sessionFile), "The parent cannot see the interrupted child's session file");
    assert.match(listing, /interrupted/i);
    assert.match(listing, /continue/i);
    assert.equal((await host.client.status(child.id)).parentId, parent.id);

    found.tools({ id: "resume", name: "dock_send", arguments: { target: child.id, message: "Finish your original review." } });
    const resumed = await reviewer.request(2);
    const messages = resumed.body.messages!;
    // The provider gets the same prefix (including the role instructions, read call and evidence), not a summary of it.
    for (const [i, message] of prefix.entries()) {
      assert.ok(isDeepStrictEqual(messages[i], message), `The reviewer's original ${message.role} message at position ${i} changed`);
    }
    assert.ok(messages.slice(prefix.length).some(message => JSON.stringify(message.content).includes("[来自父 Work「Coordinator」]\\nFinish your original review.")));
    assert.deepEqual(resumed.toolNames.sort(), ["dock_send", "read"]);
    const awake = await host.client.status(child.id);
    assert.equal(awake.executor.sessionFile, sessionFile);
    assert.deepEqual(awake.executor.model, { provider: "reviewer", id: "fixture" });
    assert.equal(awake.executor.thinkingLevel, "low");

    (await coordinator.request(5)).text("I will wait for the result.");
    await waitFor(async () => (await host.client.status(parent.id)).execution === "idle", "The parent did not settle after its message");
    resumed.tools({ id: "report", name: "dock_send", arguments: { message: "REVIEW_COMPLETE: restore the bracket.", done: true } });
    const done = await coordinator.request(6);
    assert.ok(done.body.messages?.some(message => JSON.stringify(message.content).includes("[来自子 Work「Reviewer」· 最终回复]\\nREVIEW_COMPLETE")),
      "The reopened coordinator did not receive the original reviewer's final result");
    done.text("Review received.");
  } finally {
    host.client.closeActiveConnections();
    await host.stop();
  }
});

// A different client can retire an interrupted child while the parent waits or is still reopening.
for (const action of ["stop", "forget", "stop during reopen"] as const)
test(`another client's ${action} clears an interrupted child from its parent's dock_wait`, { timeout: 60_000 }, async (context) => {
  const team = await startNativeTeam(context, ["coordinator", "reviewer"], { prefix: "alu-wait-stop-" });
  const { coordinator, reviewer } = team.providers;
  let host = launchHost(team, context.signal);
  try {
    await host.ready;
    const parent = await trustOnce(trust => host.client.create(team.cwd, "Coordinator", "parent", trust));
    await host.client.prompt(parent.id, "Arrange a review.");
    (await coordinator.request(0)).tools({ id: "start", name: "dock_spawn", arguments: {
      name: "Reviewer", task: "Review.", model: { provider: "reviewer", id: "fixture" },
    } });
    (await coordinator.request(1)).text("Waiting for the review.");
    const interrupted = await reviewer.request(0);
    await waitFor(async () => (await host.client.status(parent.id)).execution === "idle", "Coordinator did not settle");
    const child = (await host.client.list()).find(work => work.parentId === parent.id)!;
    host.client.closeActiveConnections();
    await host.crash();
    await waitFor(() => interrupted.closed, "Interrupted request did not close");

    host = launchHost(team, context.signal);
    await host.ready;
    const other = new DockClient({ socketPath: join(team.root, "dock.sock") });
    context.after(() => other.closeActiveConnections());
    if (action === "stop during reopen") {
      // The Worker already received its children but has not yet returned to the Host.
      const entered = join(team.root, "opening"), release = join(team.root, "release");
      const extensions = join(team.agentDir, "extensions");
      await mkdir(extensions, { recursive: true });
      await writeFile(join(extensions, "hold-reopen.ts"), `
import { writeFileSync, existsSync } from "node:fs";
export default function(pi) {
  pi.on("session_start", async () => {
    writeFileSync(${JSON.stringify(entered)}, "");
    while (!existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
  });
}`);
      const opening = host.client.reopen(parent.id, "reopen");
      try {
        await waitFor(() => existsSync(entered), "Parent did not reach startup");
        await other.stop(child.id, "during-open");
      } finally { await writeFile(release, ""); }
      await opening;
      assert.equal((await host.client.status(parent.id)).execution, "idle");
      assert.equal(coordinator.requests.length, 2, "Retiring a child during reopen must not prompt the model");
      await host.client.prompt(parent.id, "Check your assignments.");
      const check = await coordinator.request(2);
      assert.ok(JSON.stringify(check.body.messages?.at(-1)).includes("Check your assignments."));
      check.tools({ id: "after-reopen", name: "dock_wait", arguments: { timeoutSeconds: 1 } });
      const cleared = await coordinator.request(3);
      assert.match(String(cleared.body.messages?.at(-1)?.content), /No child Work owes/u);
      cleared.text("Review stopped.");
      return;
    }
    await host.client.reopen(parent.id, "reopen");
    assert.equal((await host.client.status(child.id)).lifecycle, "host_lost");
    await host.client.prompt(parent.id, "Wait for the review.");
    (await coordinator.request(2)).tools({ id: "waiting", name: "dock_wait", arguments: { target: child.id, timeoutSeconds: 2 } });
    await waitFor(async () => (await host.client.read(parent.id)).page.events.some(event =>
      event.type === "tool.started" && event.data.toolCallId === "waiting"), "The parent did not start waiting");
    await other[action](child.id, "retire-reviewer");
    const woke = await coordinator.request(3);
    const result = woke.body.messages?.at(-1);
    assert.equal(result?.role, "tool");
    assert.match(String(result?.content), /Reviewer[\s\S]*被停止/u);
    assert.equal((await host.client.status(parent.id)).pending.total, 0);
    woke.tools({ id: "check", name: "dock_wait", arguments: { timeoutSeconds: 1 } });
    const cleared = await coordinator.request(4);
    assert.match(String(cleared.body.messages?.at(-1)?.content), /No child Work owes/u);
    cleared.text("Review stopped.");
  } finally {
    host.client.closeActiveConnections();
    await host.stop();
  }
});

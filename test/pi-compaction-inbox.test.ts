import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

// Mail received during an automatic summary was marked read while it still waited
// behind one-at-a-time user steering. The child could settle two unseen questions.
test("the first reply after a tool's summary sees both parent messages and only the next user draft", { timeout: 30_000 }, async (context) => {
  const team = await startNativeTeam(context, ["parent", "child"], {
    prefix: "alu-compact-inbox-", thinkingLevel: "off",
    settings: { compaction: { enabled: true, reserveTokens: 21_000, keepRecentTokens: 1 } },
  });
  const { parent, child } = team.providers;
  const evidence = join(team.cwd, "evidence.txt");
  await writeFile(evidence, "Evidence for the long conversation.\n".repeat(1_500));
  const client = await team.startHost();
  const lead = await trustOnce(trust => client.create(team.cwd, "Lead", "lead", trust));
  const helper = await client.create(team.cwd, "Helper", "helper", undefined, undefined,
    { model: { provider: "child", id: "fixture" } }, { parentId: lead.id, allowedTools: ["read"] });

  await client.prompt(helper.id, "Read evidence.txt and wait for instructions.");
  const read = await child.request(0);
  await client.prompt(helper.id, "FIRST_DRAFT", "steer");
  await client.prompt(helper.id, "SECOND_DRAFT", "steer");
  read.tools({ id: "read", name: "read", arguments: { path: evidence } });
  const summary = await child.request(1);
  assert.equal(summary.toolNames.length, 0);
  await client.prompt(lead.id, "Send two questions to the helper.");
  for (const [index, message] of ["QUESTION_A", "QUESTION_B"].entries()) {
    (await parent.request(index)).tools({ id: `send-${index}`, name: "dock_send", arguments: { target: helper.id, message } });
  }
  (await parent.request(2)).text("Waiting for both answers.");
  await waitFor(async () => (await client.status(lead.id)).execution === "idle", "The parent did not settle");

  let index = 1;
  let next = summary;
  while (next.toolNames.length === 0) {
    next.text("Evidence has been read.");
    next = await child.request(++index);
  }
  const visible = JSON.stringify(next.body.messages);
  assert.deepEqual(visible.match(/QUESTION_[AB]/gu), ["QUESTION_A", "QUESTION_B"]);
  assert.deepEqual(visible.match(/(?:FIRST|SECOND)_DRAFT/gu), ["FIRST_DRAFT"]);
  const taken = await client.dequeue(helper.id, "take-drafts");
  assert.deepEqual(taken.receipt.restored.map(draft => draft.text), ["SECOND_DRAFT"]);
  next.tools({ id: "done", name: "dock_send", arguments: { message: "BOTH_ANSWERS", done: true } });
  const report = await parent.request(3);
  assert.match(JSON.stringify(report.body.messages?.at(-1)), /BOTH_ANSWERS/u);
  report.text("Received.");
  const result = (await client.history(lead.id)).entries.find(entry => entry.workMessage?.kind === "result");
  assert.equal(result?.workMessage?.from.id, helper.id);
  assert.equal(result?.workMessage?.stillOwed, undefined);
  await waitFor(async () => (await client.status(helper.id)).execution === "idle", "A final result must end the assignment");
  assert.equal(child.requests.length, index + 1);
  const mail = (await client.history(helper.id)).entries.filter(entry => entry.workMessage);
  assert.deepEqual(mail.map(entry => entry.workMessage?.from.id), [lead.id, lead.id]);
});

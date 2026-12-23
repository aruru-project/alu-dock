import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

interface Input {
  model: string;
  reasoning?: { effort?: string };
  tools?: { type: string; name: string }[];
  input: { role?: string; type?: string; author?: string; recipient?: string; content?: unknown; output?: string }[];
}

// A new channel and model used to require editing and releasing the engine.
// Inspect what the actual Workers send to a loopback Responses endpoint.
test("Main configures Persistent and native Work messages independently for a new channel", { timeout: 60_000 }, async context => {
  const model = { provider: "relay", id: "future" };
  const team = await startNativeTeam(context, ["sender", "relay", "other"], {
    prefix: "alu-inputs-", modelService: true, assistant: true,
  });
  const path = join(team.agentDir, "models.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  for (const channel of ["relay", "other"]) {
    config.providers[channel].api = "openai-responses";
    config.providers[channel].models[0].id = model.id;
  }
  await writeFile(path, JSON.stringify(config));
  const client = await team.startHost();
  const sender = await trustOnce(trust => client.create(team.cwd, "Sender", "sender", trust));
  const work = await trustOnce(trust => client.create(team.cwd, "Editor", "editor", trust, undefined, { model }));
  const assistant = await team.assistantWork();
  await client.setModel(assistant.id, model.provider, model.id);
  const { relay } = team.providers;
  const send = async (index: number, persistent: boolean, agentMessage: boolean) => {
    const message = `REPORT_${index}`;
    await team.registry!.invokeDockTool(sender.id, { type: "send", operationId: message, target: work.id, message });
    const request = await relay.request(index);
    const body = request.body as unknown as Input;
    assert.equal(body.model, "future");
    const item = body.input.find(entry => JSON.stringify(entry.content ?? "").includes(message));
    assert.ok(item);
    assert.equal(body.reasoning?.effort === "disabled", persistent);
    assert.equal(body.tools?.some(tool => tool.type === "namespace" && tool.name === "clock") ?? false, persistent);
    if (agentMessage) {
      assert.equal(item.type, "agent_message");
      assert.equal(item.author, `/root/${sender.id}`);
      assert.equal(item.recipient, `/root/${work.id}`);
    } else {
      assert.equal(item.role, "user");
      assert.ok(JSON.stringify(item.content).includes("Sender"));
    }
    request.respond(index === 3 ? "wait" : "done");
    if (index !== 3) await waitFor(async () => (await client.status(work.id)).execution === "idle", "The reply did not settle");
  };

  await send(0, false, false);
  await client.setModelCapabilities([{ ...model, agentMessage: true }]);
  await send(1, false, true);
  await client.setModelCapabilities([{ ...model, persistent: true, agentMessage: false }]);
  await waitFor(async () => (await client.status(assistant.id)).executor.persistent?.enabled === false, "The assistant did not learn the new capability");
  await client.setPersistent(assistant.id, true);
  await client.setPersistent(work.id, true);
  await send(2, true, false);
  await client.setModelCapabilities([{ ...model, agentMessage: true }]);
  await send(3, true, true);
  await waitFor(async () => !!(await client.status(work.id)).executor.persistent?.waitingUntil, "The Work did not wait");
  await client.setModelCapabilities([{ ...model, persistent: false }]);
  const awake = await relay.request(4);
  const next = awake.body as unknown as Input;
  assert.ok(next.input.some(item => item.output?.includes("interrupted")));
  assert.ok(next.input.some(item => item.type === "agent_message"));
  assert.notEqual(next.reasoning?.effort, "disabled");
  awake.respond("done");
  await waitFor(async () => (await client.status(work.id)).execution === "idle", "The Work did not finish after waking");
  assert.equal((await client.status(assistant.id)).executor.persistent, undefined);
  await client.setModelCapabilities([{ ...model, persistent: true }]);
  await waitFor(async () => (await client.status(work.id)).executor.persistent?.enabled === false, "The Work should keep the switch off after revocation");
  const other = await client.setModel(work.id, "other", model.id);
  assert.equal(other.instance.executor.persistent, undefined);
});

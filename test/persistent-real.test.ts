import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { DockEvent } from "../src/core/instance-dto.js";
import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { waitFor } from "./support/plan-goal-provider.js";

// Only "ordinary" receives prompts, on loopback. The direct route below has no usable credential.
test("persistent mode follows an empty Work and the assistant across restart, not a new conversation or another model", { timeout: 60_000 }, async context => {
  const model = { provider: "openai-codex", id: "gpt-6.3-astra" };
  const team = await startNativeTeam(context, ["ordinary"], {
    prefix: "alu-persist-", assistant: true, mainDockTools: true,
    settings: { defaultProvider: model.provider, defaultModel: model.id },
  });
  const path = join(team.agentDir, "models.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.providers[model.provider] = {
    baseUrl: "https://chatgpt.com/backend-api", api: "openai-codex-responses", apiKey: "local-fixture",
    models: [{ id: model.id, name: "Long task", reasoning: true, input: ["text"], contextWindow: 128_000, maxTokens: 8_000 }],
  };
  // Same model ID, different provider and transport. Clients need the engine's actual capability.
  config.providers.ordinary.models.push({ ...config.providers.ordinary.models[0], id: model.id });
  await writeFile(path, JSON.stringify(config));
  let client = await team.startHost();
  const assistant = await team.assistantWork();
  const work = await trustOnce(trust => client.create(team.cwd, "Notes", "notes", trust, undefined, { persistent: true }));
  assert.deepEqual(work.executor.persistent, { enabled: true, overridesThinking: true });
  assert.equal(work.executor.thinkingLevel, "high");
  // Importing a copied log keeps Pi's header ID. The copy used to inherit this Work's switch.
  const file = join(team.sessionDir, "imported.jsonl");
  await copyFile(work.executor.sessionFile!, file);
  const { instance: copy } = await trustOnce(trust => client.adopt(file, "Another Work", "import", trust));
  assert.equal(copy.executor.piSessionId, work.executor.piSessionId);
  assert.equal(copy.executor.persistent?.enabled, false);
  const models = (await client.models(work.id)).models;
  assert.deepEqual(models.find(item => item.id === model.id && item.provider === model.provider)?.persistent, { overridesThinking: true });
  assert.equal(assistant.executor.persistent?.enabled, false);
  assert.equal((await client.prompt(assistant.id, "/persistent on")).receipt.kind, "extension_command");
  await waitFor(async () => (await client.status(assistant.id)).executor.persistent?.enabled === true, "Assistant did not activate persistent mode");

  // Neither conversation has had a model reply. Reopen must read the session, not the creation option.
  await team.host!.stop();
  client.closeActiveConnections();
  client = await team.startHost();
  const reopened = (await client.reopen(work.id)).instance;
  assert.equal(reopened.executor.piSessionId, work.executor.piSessionId);
  assert.equal(reopened.executor.persistent?.enabled, true);
  assert.equal((await client.status(assistant.id)).executor.persistent?.enabled, true);
  const off = await client.setPersistent(assistant.id, false);
  assert.equal(off.instance.executor.persistent?.enabled, false);
  assert.equal(off.instance.executor.thinkingLevel, "high");

  const events: DockEvent[] = [];
  const follower = await client.streamEvents(work.id, { onEvent: event => { events.push(event); } });
  context.after(async () => { follower.close(); await follower.done.catch(() => {}); });
  const changed = await client.setThinking(work.id, "low");
  assert.equal(changed.instance.executor.persistent?.enabled, true);
  assert.equal((await client.prompt(work.id, "/persistent off")).receipt.kind, "extension_command");
  await waitFor(() => events.some(e => e.type === "persistent.changed" && e.data.persistent?.enabled === false), "An attached client missed the mode change");
  assert.equal((await client.status(work.id)).executor.thinkingLevel, "low");
  await client.setPersistent(work.id, true);
  const other = await client.setModel(work.id, "ordinary", model.id);
  assert.equal(other.instance.executor.persistent, undefined);
  await waitFor(() => events.some(e => e.type === "model.changed" && e.data.provider === "ordinary" && !e.data.persistent), "The model switch did not clear persistent mode");
  await assert.rejects(client.setPersistent(work.id, true), { code: "persistent_unsupported" });
  // Clients may ask for the default model. The now-unsupported default cannot silently create a different Work.
  await assert.rejects(trustOnce(trust => client.create(team.cwd, "Unavailable", "unavailable", trust, undefined, { persistent: true })), { code: "persistent_unsupported" });
  assert.equal((await client.list()).some(item => item.name === "Unavailable"), false);
  assert.equal((await client.setModel(work.id, model.provider, model.id)).instance.executor.persistent?.enabled, false);
  follower.close();
  await follower.done;
  await client.setPersistent(work.id, true);
  const oldScreen = await client.status(work.id);
  await client.newSession(work.id);
  const old = oldScreen.runtimeGeneration;
  assert.ok(oldScreen.supportsSessionTarget);
  const stale = { code: "stale_runtime_generation" };
  await assert.rejects(client.setPersistent(work.id, true, "old-screen", old), stale);
  // The owner may have switched sessions after a picker or a command catalog was opened.
  await assert.rejects(client.prompt(work.id, "/persistent on", "auto", "old-command", undefined, undefined, old), stale);
  await assert.rejects(client.setModel(work.id, "ordinary", model.id, "old-model", old), stale);
  await assert.rejects(client.setThinking(work.id, "high", "old-thinking", old), stale);
  await assert.rejects(client.setActiveTools(work.id, [], "old-tools", old), stale);
  const current = await client.status(work.id);
  assert.equal(current.executor.persistent?.enabled, false);
  assert.ok((await client.tools(work.id)).tools.some(tool => tool.active));
  await client.prompt(work.id, "/persistent on", "auto", "new-command", undefined, undefined, current.runtimeGeneration);
  await waitFor(async () => (await client.status(work.id)).executor.persistent?.enabled === true, "The new session did not accept its own command");
  await client.setPersistent(work.id, false);

  // The assistant may change her direct child's setting, not that of another top-level Work.
  await client.setModel(assistant.id, "ordinary", "fixture");
  const child = await client.create(team.cwd, "Helper", "child", undefined, undefined, { model }, { parentId: assistant.id });
  await client.prompt(assistant.id, "Turn on persistent mode for Helper.");
  const { ordinary } = team.providers;
  (await ordinary.request(0)).tools({ id: "child", name: "dock_persistent", arguments: { target: "Helper", enabled: true } });
  const reply = await ordinary.request(1);
  assert.equal((await client.status(child.id)).executor.persistent?.enabled, true);
  reply.tools({ id: "sibling", name: "dock_persistent", arguments: { target: work.id, enabled: true } });
  (await ordinary.request(2)).text("Done.");
  assert.equal((await client.status(work.id)).executor.persistent?.enabled, false);
});

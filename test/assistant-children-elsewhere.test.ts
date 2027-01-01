import assert from "node:assert/strict";
import test from "node:test";

import { AssistantChildrenElsewhere } from "../src/control/assistant-children-elsewhere.js";
import type { WorkMessage } from "../src/core/dock-tools.js";
import type { InstanceSnapshot } from "../src/core/managed-instance.js";
import { reportedRoute, type MachineRouteRecord } from "../src/control/machine-state.js";

const work = (fields: Partial<InstanceSnapshot>): InstanceSnapshot => ({ lifecycle: "active", runtimeGeneration: 1, ...fields }) as InstanceSnapshot;

// A machine report is not proof of delegation. In particular, old routes with no record of
// Main's approval and another Machine using the same name must not be able to wake the assistant.
test("only the assistant's own remote child can send a result to her conversation", async () => {
  let her = work({ id: "alu", assistant: true, creationOperationId: "original" });
  const delivered: WorkMessage[] = [];
  const stopped: string[] = [];
  const elsewhere = new AssistantChildrenElsewhere({
    local: id => id === "alu" ? her : undefined,
    snapshots: () => [her],
    isResidentAssistant: id => id === "alu" && her.lifecycle === "active",
    retire: async () => {},
    deliver: async (_parent, message) => { delivered.push(message); },
    stop: async id => { stopped.push(id); },
    speedOf: () => "fast",
    sendSpeed: async () => {},
  });
  const old: MachineRouteRecord = {
    mainInstanceId: "reviewer", nativeInstanceId: "native",
    snapshot: work({ id: "reviewer", displayName: "Reviewer", hostId: "sub", parentId: "alu", creationOperationId: "spawn" }),
  };
  const note: WorkMessage = { type: "message", from: { relation: "child", id: "native", name: "Other" }, text: "Hello" };
  elsewhere.starting("sub", "spawn", her);
  await assert.rejects(elsewhere.deliver("sub", old, "alu", note));
  elsewhere.started("spawn");
  elsewhere.reconciled("sub", [old], true);
  assert.deepEqual(stopped, ["reviewer"]);

  const own = { ...old, assistantParentCreation: "original" };
  await assert.rejects(elsewhere.deliver("other", own, "alu", note));
  await assert.rejects(elsewhere.deliver("sub", reportedRoute(own, "other-native", own.snapshot), "alu", note));
  const replacement = reportedRoute(own, "native", { ...own.snapshot, creationOperationId: "another-spawn" });
  await assert.rejects(elsewhere.deliver("sub", replacement, "alu", note));
  await assert.rejects(elsewhere.deliver("sub", own, "another-parent", note));
  her = work({ ...her, lifecycle: "host_lost", interruption: { reason: "host_crash", at: new Date().toISOString() } });
  elsewhere.reconciled("sub", [own], true);
  await assert.rejects(elsewhere.deliver("sub", own, "alu", note));
  her = work({ ...her, lifecycle: "active", runtimeGeneration: 2 });
  await elsewhere.deliver("sub", own, "alu", note);
  assert.deepEqual(delivered, [{ ...note, from: { relation: "child", id: "reviewer", name: "Reviewer" } }]);
  // After an extended disconnect the child may be stopped by a user without ever getting
  // Main's receipt. Only an unanswered, newer assignment can be missing its result.
  await elsewhere.deliver("sub", own, "alu", { ...note, done: true, settlesThrough: 1 });
  elsewhere.reconciled("sub", [own], true);
  await elsewhere.deliver("sub", own, "alu", { type: "child_stopped", from: note.from, reason: "stopped", settlesThrough: 1 });
  await elsewhere.deliver("sub", own, "alu", { type: "child_stopped", from: note.from, reason: "stopped", settlesThrough: 2 });
  assert.deepEqual(delivered.map(message => message.settlesThrough), [undefined, 1, 2]);
  her = work({ ...her, creationOperationId: "replacement" });
  await assert.rejects(elsewhere.deliver("sub", own, "alu", note));
  assert.deepEqual(stopped, ["reviewer"]);
});

// #705: removing the parent while the SubHost was offline left this child under
// a fresh address on reconnect. Works with a parent on the same SubHost stay.
test("a reconnect retires a removed assistant's child but leaves a SubHost's own family running", () => {
  const stopped: string[] = [];
  const elsewhere = new AssistantChildrenElsewhere({
    local: () => undefined, snapshots: () => [], isResidentAssistant: () => false,
    retire: async () => {}, deliver: async () => {}, stop: async id => { stopped.push(id); },
    speedOf: () => "standard", sendSpeed: async () => {},
  });
  const route = (id: string, parentId?: string) => ({
    mainInstanceId: id, nativeInstanceId: "native-" + id, snapshot: work({ id, parentId, lifecycle: "host_lost" }),
  });
  elsewhere.reconciled("sub", [route("reviewer", "retired"), route("helper", "lead"), route("lead")], true);
  assert.deepEqual(stopped, ["reviewer"]);
});

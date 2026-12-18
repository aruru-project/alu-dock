import assert from "node:assert/strict";
import test from "node:test";

import { parseControlRequest, parseMeetingPage } from "../src/control/protocol.js";
import { parseDockToolsRequest, parseWorkDelivery, parseWorkMessage } from "../src/core/dock-tools-codec.js";

const at = "2026-11-01T10:00:00.000Z";
const seat = { instanceId: "a", name: "甲", role: "审阅" };
const member = { ...seat, automatic: false };
const meeting = {
  ticket: "turn-1", meetingId: "room", title: "方案", seat, members: [member], phase: "called",
  round: 2, planVersion: 0, entries: [{ sequence: 1, round: 0, at, kind: "post", text: "  原文\n" }],
  more: false, runtimeGeneration: 3,
};

test("会议邀请和中止各自只携带对应轮次的票，不能混入父子任务", () => {
  const from = { relation: "peer", id: "room", name: "方案" };
  const message = { type: "message", from, text: "请审阅" };
  const deliver = (fields: object) => parseWorkDelivery({
    operationId: "op", instanceId: "a", message: { ...message, ...fields },
  }).message;
  assert.deepEqual(deliver({ meeting }).meeting, meeting);
  assert.equal(deliver({ meetingInterrupt: "turn-1" }).meetingInterrupt, "turn-1");
  // Only the Host's peer delivery may carry a meeting ticket, never a child assignment or a tool send.
  assert.throws(() => deliver({ meeting, task: true }));
  assert.throws(() => deliver({ meeting, meetingInterrupt: "turn-1" }));
  assert.throws(() => parseWorkMessage({ ...message, from: { ...from, relation: "parent" }, meetingInterrupt: "turn-1" }));
  assert.throws(() => parseDockToolsRequest({ type: "send", operationId: "op", target: "a", message: "请审阅", meeting }));
});

test("Work 发言的署名只能由 Host 填写，公开记录不带私有票据", () => {
  const submit = (contribution: object) => parseDockToolsRequest({
    type: "meeting", operationId: "op", call: { action: "submit", meetingId: "room", ticket: "turn-1", contribution },
  });
  const contribution = { kind: "reply", replyTo: 1, text: "同意" };
  const author = { instanceId: "a", name: "甲" };
  assert.equal(submit(contribution).type, "meeting");
  assert.throws(() => submit({ ...contribution, author }));
  const entry = { sequence: 2, round: 2, at, ...contribution, author };
  const page = parseMeetingPage({
    room: { id: "room", title: "方案", mode: "manual", state: "quiet", round: 2, revision: 6, latestSequence: 2,
      memberCount: 1, planVersion: 0, updatedAt: at, seats: [{ ...member, status: "idle" }] },
    entries: [{ ...entry, ticket: "private" }], more: false,
  });
  assert.deepEqual(page.entries, [entry]);
});

test("主人可以只发附件并点名，会议保留原引用", () => {
  const action = { kind: "post", meetingId: "room", targetId: "a", replyTo: 1, text: "", attachments: ["file"] };
  const request = parseControlRequest({ kind: "request", version: 2, requestId: "r", type: "meeting.act", params: { operationId: "op", action } });
  assert.deepEqual(request.params, { operationId: "op", action });
});

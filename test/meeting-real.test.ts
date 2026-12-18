import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { startNativeTeam, trustOnce } from "./support/native-team.js";
import { type HeldChatRequest, waitFor } from "./support/plan-goal-provider.js";

const sees = (request: HeldChatRequest, text: string) => JSON.stringify(request.body.messages ?? []).includes(text);

// Two independent Works share one loopback model. Hold both requests open before answering either.
test("内阁先独立发言再互议，主人可单独点名关闭自动回应的成员、修订并确认方案", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["chat"], { prefix: "alu-meeting-", mainDockTools: true });
  const client = await team.startHost();
  const { id: route } = await trustOnce(trust => client.create(team.cwd, "路线", "route", trust));
  const { id: cost } = await trustOnce(trust => client.create(team.cwd, "预算", "cost", trust));
  const { id: meetingId } = await client.actMeeting({ kind: "create", title: "春游", mode: "auto" });
  for (const [instanceId, name] of [[route, "领队"], [cost, "会计"]] as const) {
    await client.actMeeting({ kind: "invite", meetingId, instanceId, name, automatic: true });
  }
  const read = async () => {
    let page = await client.meeting(meetingId);
    const entries = page.entries;
    while (page.more) {
      page = await client.meeting(meetingId, entries.at(-1)!.sequence);
      entries.push(...page.entries);
    }
    return { room: page.room, entries };
  };
  const quiet = () => waitFor(async () => (await read()).room.state === "quiet", "会议未回到等待主人发言的状态");
  let cursor = 0, call = 0;
  const next = () => team.providers.chat.request(cursor++);
  const submit = (request: HeldChatRequest, args: Record<string, unknown>) => {
    request.tools({ id: `meeting-${++call}`, name: "dock_meeting", arguments: args });
  };

  // A private conversation identifies the speaker independently of request order and prompt wording.
  await client.prompt(route, "帮我记下周日有约。");
  const privateReply = "周日去接小林";
  (await next()).text(privateReply);
  await waitFor(async () => (await client.status(route)).execution === "idle", "私聊未结束");
  const both = async () => {
    const [one, two] = await Promise.all([next(), next()]);
    assert.notEqual(sees(one, privateReply), sees(two, privateReply), "个人对话应只在原 Work 中");
    return sees(one, privateReply) ? [one, two] as const : [two, one] as const;
  };

  const topic = "周六出发，每人两百元，去哪里？";
  await client.actMeeting({ kind: "post", meetingId, text: topic });
  const [leader, accountant] = await both();
  for (const request of [leader, accountant]) assert.ok(sees(request, topic));
  const privateFile = join(team.cwd, "notes.txt");
  await writeFile(privateFile, "备选地点清泉镇");
  leader.tools({ id: "notes", name: "read", arguments: { path: privateFile } });
  const prepared = await next();
  assert.ok(sees(prepared, "备选地点清泉镇"));
  submit(prepared, { action: "speak", text: "去青山湖" });
  await waitFor(async () => (await read()).room.seats.some(s => s.instanceId === route && s.status === "submitted"), "领队未交第一轮意见");
  assert.deepEqual((await read()).entries.map(e => e.text), [topic]);
  accountant.tools({ id: "check", name: "dock_meeting", arguments: { action: "read", meetingId } });
  const checking = await next();
  const publicText = JSON.stringify(checking.body.messages?.findLast(m => m.role === "tool")?.content ?? "");
  assert.ok(publicText.includes(topic) && !publicText.includes("去青山湖"), "独立思考时读会场只应看到原题");
  submit(checking, { action: "speak", text: "车票八十元" });

  const [asking, passing] = await both();
  assert.ok(sees(asking, "车票八十元") && sees(passing, "去青山湖"));
  assert.ok(!sees(passing, "备选地点清泉镇"), "其他成员只收到公开发言，工具结果留在原 Work");
  // Keep the accountant's current turn open: neither the question nor the next round needs to wait for it.
  await client.actMeeting({ kind: "automatic", meetingId, instanceId: cost, automatic: false });
  submit(asking, { action: "ask", targetId: cost, text: "含返程吗？" });
  await quiet();
  const question = (await read()).entries.find(e => e.kind === "ask");
  assert.ok(question && question.targetId === cost);
  assert.deepEqual(question.author, { instanceId: route, name: "领队" });
  await client.actMeeting({ kind: "next", meetingId });
  const alone = await next();
  assert.ok(sees(alone, privateReply));
  alone.text("普通回复留在路线工作里");
  await quiet();
  submit(passing, { action: "pass" });
  await waitFor(async () => (await read()).entries.some(e => e.kind === "pass" && e.author?.instanceId === cost), "会计未能交回已开始的那一轮");
  await client.actMeeting({ kind: "post", meetingId, targetId: cost, replyTo: question.sequence, text: "请会计答复票价" });
  const called = await next();
  assert.ok(sees(called, "请会计答复票价") && sees(called, "含返程吗？"));
  submit(called, { action: "reply", replyTo: question.sequence, text: "已含往返" });
  await quiet();
  const { entries } = await read();
  assert.equal(entries.find(e => e.author?.instanceId === cost && e.replyTo === question.sequence)?.text, "已含往返");
  assert.doesNotMatch(JSON.stringify(entries), /普通回复留在路线工作里|周日去接小林|备选地点清泉镇/u);

  await client.actMeeting({ kind: "automatic", meetingId, instanceId: cost, automatic: true });
  await client.actMeeting({ kind: "draft", meetingId, instanceId: route });
  const drafting = await next();
  assert.ok(sees(drafting, "已含往返"));
  submit(drafting, { action: "propose", text: "周六青山湖，车票八十元" });
  const [author, reviewer] = await both();
  assert.ok(sees(reviewer, "周六青山湖，车票八十元"));
  submit(author, { action: "review", version: 1, verdict: "agree", text: "路线可行" });
  submit(reviewer, { action: "review", version: 1, verdict: "reserve", text: "请补午餐费" });
  await quiet();
  const first = (await read()).room;
  assert.deepEqual([route, cost].map(id => first.seats.find(s => s.instanceId === id)?.verdict), ["agree", "reserve"]);
  const plan = "周六青山湖，往返八十，午餐五十";
  const revised = await client.actMeeting({ kind: "propose", meetingId, baseVersion: 1, text: plan });
  assert.ok(revised.seats.every(s => s.verdict === undefined), "第一版意见不代表同意修订版");
  for (const request of await both()) {
    assert.ok(sees(request, plan));
    submit(request, { action: "review", version: 2, verdict: "agree", text: "赞成修订版" });
  }
  await quiet();
  await client.actMeeting({ kind: "confirm", meetingId, version: 2 });
  const saved = (await client.meetings()).meetings.find(m => m.id === meetingId);
  assert.ok(saved?.state === "closed");
  assert.equal((await read()).entries.find(e => e.kind === "propose" && e.version === saved.confirmedVersion)?.text, plan);
  for (const id of [route, cost]) assert.equal((await client.status(id)).lifecycle, "active");
});

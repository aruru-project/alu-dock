import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { launchHost, startNativeTeam, trustOnce } from "./support/native-team.js";
import { type HeldChatRequest, waitFor } from "./support/plan-goal-provider.js";

const sees = (request: HeldChatRequest, text: string) => JSON.stringify(request.body.messages ?? []).includes(text);

// Two independent Works share one loopback model. Hold both requests open before answering either.
test("内阁先独立发言再互议，主人可单独点名关闭自动回应的成员、修订并确认方案", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["chat"], { prefix: "alu-meeting-", mainDockTools: true });
  const client = await team.startHost();
  const leaderWork = await trustOnce(trust => client.create(team.cwd, "路线", "route", trust));
  const budgetWork = await trustOnce(trust => client.create(team.cwd, "预算", "cost", trust));
  const { id: meetingId } = await client.actMeeting({ kind: "create", title: "春游", mode: "auto" });
  const route = leaderWork.id, cost = budgetWork.id;
  for (const [work, name] of [[leaderWork, "领队"], [budgetWork, "会计"]] as const) {
    await client.actMeeting({ kind: "invite", meetingId, instanceId: work.id, sessionId: work.executor.piSessionId, name, automatic: true });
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
  assert.ok(question && question.targetId === cost && question.targetName === "会计");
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
  await waitFor(async () => (await read()).room.seats.find(s => s.instanceId === route)?.status === "submitted", "未收到领队审议意见");
  reviewer.tools({ id: "before-review", name: "dock_meeting", arguments: { action: "read" } });
  const reviewing = await next();
  assert.ok(!sees(reviewing, "路线可行") && !sees(reviewing, leaderWork.executor.piSessionId), "成员独立审议，看不到他人的未公开意见或参会会话编号");
  submit(reviewing, { action: "review", version: 1, verdict: "reserve", text: "请补午餐费" });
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

test("内阁只邀选中的会话，Host 中断后保留已交的意见、等主人继续", { timeout: 60_000 }, async context => {
  const team = await startNativeTeam(context, ["first", "second"], { prefix: "alu-cabinet-" });
  let host = launchHost(team, context.signal);
  try {
    await host.ready;
    const { client } = host;
    const first = await trustOnce(trust => client.create(team.cwd, "作画", "art", trust));
    const second = await trustOnce(trust => client.create(team.cwd, "开发", "dev", trust, undefined, { model: { provider: "second", id: "fixture" } }));
    const { id: meetingId } = await client.actMeeting({ kind: "create", title: "图层", mode: "auto" });
    const invite = (work: typeof first) => client.actMeeting({
      kind: "invite", meetingId, instanceId: work.id, sessionId: work.executor.piSessionId, name: work.displayName, automatic: true,
    });
    // A selection in another client doesn't authorize the new session to read the room.
    await client.newSession(first.id);
    await assert.rejects(invite(first), { code: "meeting_changed" });
    const current = await client.status(first.id);
    await invite(current);
    await invite(second);
    await client.actMeeting({ kind: "post", meetingId, text: "怎样换帽子？" });
    const waiting = await team.providers.second.request(0);
    (await team.providers.first.request(0)).tools({
      id: "answer", name: "dock_meeting", arguments: { action: "speak", text: "把帽子单独画一层" },
    });
    await waitFor(async () => (await client.meeting(meetingId)).room.seats.some(s => s.status === "submitted"), "首席还未交回答案");
    client.closeActiveConnections();
    await host.crash();
    await waitFor(() => waiting.closed, "旧会议的模型请求未关闭");
    host = launchHost(team, context.signal);
    await host.ready;
    const { room, entries } = await host.client.meeting(meetingId);
    assert.equal(room.state, "paused");
    assert.deepEqual(entries.map(e => e.text), ["怎样换帽子？", "把帽子单独画一层"]);
    assert.equal(room.seats.find(s => s.instanceId === first.id)?.sessionId, current.executor.piSessionId);
    assert.ok((await host.client.status(second.id)).reopenable, "首轮还没回话的 Work 也能继续原会话");
    await host.client.reopen(first.id, "resume-art");
    await host.client.actMeeting({ kind: "resume", meetingId });
    const result = await host.client.actMeeting({ kind: "call", meetingId, instanceId: first.id });
    assert.equal(result.state, "active");
    (await team.providers.first.request(1)).tools({ id: "done", name: "dock_meeting", arguments: { action: "pass" } });
    await waitFor(async () => (await host.client.meeting(meetingId)).room.state === "quiet", "会后未回到等待状态");
    assert.equal(team.providers.second.requests.length, 1);
    assert.equal((await host.client.meeting(meetingId)).entries.at(-1)?.kind, "pass");
  } finally {
    host.client.closeActiveConnections();
    await host.stop();
  }
});

// During Cabinet testing a nested tool submitted and then woke a silenced seat.
// Holding the restriction until idle also blocked the owner's intervening private task.
test("内阁同一次发言不能绕过关闭的自动回应，接着处理主人插话仍可私信", { timeout: 45_000 }, async context => {
  const team = await startNativeTeam(context, ["mail", "peer"], {
    prefix: "alu-seat-", mainDockTools: true, settings: { codemode: { mode: "only" } },
  });
  const client = await team.startHost();
  const sender = await trustOnce(trust => client.create(team.cwd, "作者", "create-author", trust));
  const peer = await trustOnce(trust => client.create(team.cwd, "评审", "create-reviewer", trust, undefined, { model: { provider: "peer", id: "fixture" } }));
  await client.setActiveTools(sender.id, ["codemode", "dock_meeting", "dock_send"]);
  const { id: meetingId } = await client.actMeeting({ kind: "create", title: "评审", mode: "auto" });
  for (const work of [sender, peer]) {
    await client.actMeeting({ kind: "invite", meetingId, instanceId: work.id,
      sessionId: work.executor.piSessionId, name: work.displayName, automatic: work === sender });
  }
  await client.actMeeting({ kind: "post", meetingId, text: "场地开放到几点？" });
  const { mail } = team.providers;
  const first = await mail.request(0);
  await client.prompt(sender.id, "另请私下转告评审：下午再来。", "steer");
  const send = (message: string) => `return await tools.dock_send(${JSON.stringify({ target: peer.id, message })})`;
  first.tools({ id: "opinion", name: "codemode", arguments: {
    code: `await tools.dock_meeting({action:"speak",text:"九点闭馆"}); ${send("替我表态")}`,
  } });
  const personal = await mail.request(1);
  assert.ok(sees(personal, "下午再来"));
  assert.equal((await client.meeting(meetingId)).entries.at(-1)?.text, "九点闭馆");
  personal.tools({ id: "ordinary", name: "codemode", arguments: { code: send("下午再来") } });
  const received = await team.providers.peer.request(0);
  assert.ok(sees(received, "下午再来") && !sees(received, "替我表态"));
  received.text("收到");
  (await mail.request(2)).text("已转告");
});

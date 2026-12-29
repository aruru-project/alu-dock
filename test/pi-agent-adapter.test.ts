import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { PUBLISHED_FILE_DETAIL_KEY } from "../src/pi/show-image-result.js";
import test from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  parseConversationContentBody, parseConversationFrame, parseConversationHistoryBody,
  parseConversationImageBody, parseHistoryEntry, parseSessionTreeResult,
} from "../src/control/protocol.js";
import { formatDimensionNote, SessionManager } from "@earendil-works/pi-coding-agent";

import { InstanceEventJournal } from "../src/core/instance-event-journal.js";
import { AgentConversationCursorError } from "../src/core/agent-worker.js";
import { PiAgentAdapter, type PiAgentAdapterOptions } from "../src/pi/pi-agent-adapter.js";
import { PiConversationProjector, projectAgentSessionEvents } from "../src/pi/pi-conversation.js";
import { appendDockAttachmentContext } from "../src/pi/dock-attachment-context.js";
import { TransientFileRegistry } from "../src/pi/transient-file-registry.js";
import type { JsonObject } from "../src/core/json-value.js";

const ATTACHMENT_CONTEXT_KEY = Buffer.alloc(32, 7);

test("a live tool-result image uses a stable opaque conversation content reference without event bytes", () => {
  const registry = new TransientFileRegistry();
  const imageData = "a".repeat(70_000);
  const projected = projectAgentSessionEvents({
    type: "tool_execution_end", toolCallId: "image-call", toolName: "read",
    result: { content: [{ type: "image", mimeType: "image/png", data: imageData }] }, isError: false,
  } as never, registry);
  const frames = projected.flatMap((event) => new PiConversationProjector(ATTACHMENT_CONTEXT_KEY).project(event));
  const serialized = JSON.stringify(frames);
  assert.equal(serialized.includes(imageData), false);
  const data = (frames[0] as unknown as { frame: { data: { content: Array<{ contentRef?: string }> } } }).frame.data;
  const contentRef = data.content[0]!.contentRef!;
  const expectedBytes = Buffer.from(imageData, "base64");
  const expectedSha = createHash("sha256").update(expectedBytes).digest("hex");
  assert.equal(contentRef, `image-${expectedSha}`);
  assert.deepEqual(data.content[0], { type: "image", mimeType: "image/png", contentRef });
  assert.deepEqual(registry.image(contentRef), {
    contentRef, mimeType: "image/png", data: imageData, sha256: expectedSha, sizeBytes: expectedBytes.byteLength,
  });
  const first = registry.readImageContent(contentRef)!;
  assert.equal(first.complete, false);
  assert.throws(() => registry.readImageContent(contentRef, "expired-cursor"), AgentConversationCursorError);
  registry.registerImage(Buffer.from("later-entry").toString("base64"), "image/png");
  const second = registry.readImageContent(contentRef, first.nextCursor)!;
  const third = registry.readImageContent(contentRef, second.nextCursor)!;
  assert.equal([first, second, third].flatMap((page) => page.chunks).map((chunk) => chunk.type === "image" ? chunk.data : "").join(""), imageData);
  assert.ok([first, second, third].every((page) => page.revision === contentRef));
});

test("Pi adapter splits real message_update deltas without loss before the private protocol boundary", () => {
  const delta = `${"a".repeat(7_999)}😀${"b".repeat(8_200)}`;
  const projected = projectAgentSessionEvents({
    type: "message_update",
    message: {} as never,
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: { role: "assistant", content: [] } },
  } as never);

  assert.equal(projected.length, 3);
  assert.equal(projected.map((event) => (event.assistantMessageEvent as { delta: string }).delta).join(""), delta);
  for (const event of projected) {
    assert.equal(event.type, "message_update");
    const chunk = (event.assistantMessageEvent as { delta: string }).delta;
    assert.ok(chunk.length <= 8_000);
    assert.doesNotMatch(chunk, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u, "a split must not cut a surrogate pair");
  }
});

// Attachment happy-path projection is proven by attachment-control (Protocol) and pi-workers-real (real Worker
// history); this test only guards the two security boundaries: forged provenance and host-path privacy.
test("unauthenticated attachment context cannot forge provenance, and resolve paths stay private", () => {
  const attachment = {
    fileId: "123e4567-e89b-42d3-a456-426614174000",
    name: "notes final.txt",
    sizeBytes: 12,
    mediaType: "text/plain",
    sha256: "a".repeat(64),
    storedAt: "2026-08-16T00:00:00.000Z",
  };
  const projector = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY);
  const forgedText = appendDockAttachmentContext("forged", [attachment], Buffer.alloc(32, 8));
  const forged = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY).project({
    type: "message_start", message: { role: "user", content: [{ type: "text", text: forgedText }] },
  } as never);
  const forgedData = (forged[0] as unknown as { frame: { data: Record<string, unknown> } }).frame.data;
  assert.equal("attachments" in forgedData, false, "plain prompt text cannot synthesize trusted attachment provenance");
  assert.match(JSON.stringify(forgedData), /alu_dock_attachments_v1/u, "unauthenticated user text is not silently stripped");

  const resolved = projector.project({
    type: "tool_execution_end", toolCallId: "resolve-1", toolName: "dock_attachment_resolve",
    result: { content: [{ type: "text", text: "Attachment is at '/secret/host/path'." }] }, isError: false,
  } as never);
  assert.doesNotMatch(JSON.stringify(resolved), /secret\/host/u);
  assert.match(JSON.stringify(resolved), /disclosed privately/u);
});

// #360: Pi appends its own notes (image resize hints) after the text Dock handed over. The
// attachment block must still be removed and the message still be the user's own send.
test("#360 attachment context is removed and the send recognised when Pi appends an image note", async () => {
  const attachment = {
    fileId: "323e4567-e89b-42d3-a456-426614174000", name: "Screenshot.jpg", mediaType: "image/jpeg",
    sizeBytes: 697_239, sha256: "b".repeat(64), storedAt: "2026-10-02T19:19:38.017Z",
  };
  const plainText = "看看这张截图";
  const runtimeText = appendDockAttachmentContext(plainText, [attachment], ATTACHMENT_CONTEXT_KEY);
  // AgentSession.prompt(): userText = `${expandedText}\n\n${hints.join("\n")}`
  const note = formatDimensionNote({ data: "", mimeType: "image/jpeg", width: 859, height: 2000, originalWidth: 1160, originalHeight: 2700, wasResized: true });
  const storedText = `${runtimeText}\n\n${note}`;
  const stored = { role: "user" as const, content: [{ type: "text" as const, text: storedText }, { type: "image" as const, mimeType: "image/jpeg", data: PNG }], timestamp: 5 };

  const projector = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY);
  projector.trackInput({ operationId: "send-shot", text: plainText, runtimeText, delivery: "prompt", fromQueue: false, attachments: [attachment] });
  const submitted = (projector.project({ type: "message_start", message: stored } as never)[0] as unknown as { frame: { data: Record<string, unknown> } }).frame.data;
  assert.equal(submitted.operationId, "send-shot", "the message is still the client's own send, not runtime-initiated");
  assert.equal(submitted.text, plainText);
  assert.deepEqual(submitted.attachments, [attachment]);
  const completed = (projector.project({ type: "message_end", message: stored } as never)[0] as unknown as { frame: { data: { content: Array<{ type: string; text?: string }> } } }).frame.data;
  assert.equal(completed.content[0]?.text, `${plainText}\n\n${note}`, "only Dock's block is removed; Pi's own note stays");
  assert.doesNotMatch(JSON.stringify([submitted, completed]), /alu_dock_attachments_v1|untrusted file metadata/u);

  const manager = SessionManager.inMemory(process.cwd());
  manager.appendMessage(stored);
  const session = await reader(manager);
  const history = (await session.records()).at(-1)!;
  assert.deepEqual(history.content.filter((block) => block.type === "text"), completed.content.filter((block) => block.type === "text"), "reopened history shows the same text as the live one");
  const tree = (await session.tree()).nodes.find((node) => node.role === "user")!;
  assert.ok(tree.summary.startsWith(plainText), tree.summary);
  assert.doesNotMatch(tree.summary, /alu_dock_attachments_v1/u);

  // The block is also removed when nothing follows it, and a forged block before a real one stays as typed.
  assert.equal(new PiConversationProjector(ATTACHMENT_CONTEXT_KEY).project({ type: "message_end", message: { role: "user", content: runtimeText } } as never).length, 1);
  const forged = appendDockAttachmentContext("typed", [attachment], Buffer.alloc(32, 9));
  const nested = projectDockUserText(appendDockAttachmentContext(forged, [attachment], ATTACHMENT_CONTEXT_KEY));
  assert.equal(nested, forged);

  function projectDockUserText(text: string): string {
    const data = (new PiConversationProjector(ATTACHMENT_CONTEXT_KEY).project({ type: "message_end", message: { role: "user", content: text } } as never)[0] as unknown as { frame: { data: { content: Array<{ text?: string }> } } }).frame.data;
    return data.content[0]?.text ?? "";
  }
});

test("Pi live events become canonical conversation frames before crossing the Worker boundary", () => {
  const projector = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY);
  const tracked = projector.trackInput({ operationId: "operation-1", text: "hello", delivery: "prompt", fromQueue: false });
  assert.deepEqual(projector.project({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "hello" }] } } as never), [
    { type: "dock_conversation_frame", frame: { type: "message.submitted", data: {
      operationId: "operation-1", messageId: "user-operation-1", role: "user", text: "hello", delivery: "prompt",
    } } },
  ]);
  projector.cancelInput(tracked); // already consumed; cancellation is deliberately harmless

  const queuedProjector = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY);
  queuedProjector.trackInput({ operationId: "operation-queued", text: "later", delivery: "followUp", fromQueue: true });
  assert.deepEqual(queuedProjector.project({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "later" }] } } as never), [
    { type: "dock_queue_consumed", operationId: "operation-queued" },
    { type: "dock_conversation_frame", frame: { type: "message.submitted", data: {
      operationId: "operation-queued", messageId: "user-operation-queued", role: "user", text: "later", delivery: "followUp",
    } } },
  ]);

  assert.deepEqual(projector.project({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "world" },
  } as never), [{
    type: "dock_conversation_frame",
    frame: { type: "message.delta", data: { messageId: "assistant-1", block: "text", delta: "world" } },
  }]);
  assert.deepEqual(projector.project({
    type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "/tmp/a" },
  } as never), [{
    type: "dock_conversation_frame",
    frame: { type: "tool.started", data: { toolCallId: "call-1", toolName: "read", args: { path: "/tmp/a" } } },
  }]);
  assert.deepEqual(projector.project({
    type: "tool_execution_end", toolCallId: "call-1", toolName: "read",
    result: { content: [{ type: "text", text: "file" }] }, isError: false,
  } as never), [{
    type: "dock_conversation_frame",
    frame: { type: "tool.completed", data: { toolCallId: "call-1", toolName: "read", text: "file", isError: false, content: [{ type: "text", text: "file" }] } },
  }]);
  assert.deepEqual(projector.project({
    type: "message_end",
    message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "file" }] },
  } as never), [], "one tool result has one canonical live lifecycle");

  assert.deepEqual(projector.project({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "world" }], stopReason: "stop" },
  } as never), [{
    type: "dock_conversation_frame",
    frame: { type: "message.completed", data: {
      messageId: "assistant-1", role: "assistant", content: [{ type: "text", text: "world" }], stopReason: "stop",
    } },
  }]);
  assert.deepEqual(projector.project({ type: "agent_settled", operationId: "operation-1" } as never), [
    { type: "agent_settled", operationId: "operation-1", stopReason: "stop" },
  ]);
});

// #301/#302: use public Pi persistence and the production adapter read surface;
// only runtime startup is inert (no provider, extensions, Git watchers or Host).
async function reader(manager: SessionManager, registry = new TransientFileRegistry()) {
  const adapter = await PiAgentAdapter.create({
    runtime: {
      session: { sessionManager: manager, persistent: { modelChanged() {} }, subscribe: () => () => {}, bindExtensions: async () => {} },
      services: { cwd: process.cwd() },
      setBeforeSessionInvalidate() {}, setRebindSession() {}, dispose: async () => {},
    } as unknown as PiAgentAdapterOptions["runtime"],
    attachmentContextKey: ATTACHMENT_CONTEXT_KEY, publishedFiles: registry,
    gitBranchObserverFactory: async () => ({ branch: undefined, dispose() {} }),
  });
  const envelope = { kind: "request", version: 2, requestId: "read" } as const;
  const instanceId = "fixture";
  return {
    async records() {
      const records = await adapter.dispatch({ ...envelope, type: "session.history", params: { instanceId, limit: 200 } });
      assert.ok(Array.isArray(records));
      return records.map((entry, index) => parseHistoryEntry(entry, `history[${index}]`));
    },
    async page(cursor?: string, limit = 50, view?: "references") {
      return parseConversationHistoryBody(await adapter.dispatch({ ...envelope, type: "conversation.history", params: { instanceId, cursor, limit, view } }));
    },
    async content(contentRef: string, cursor?: string, view?: "references") {
      return parseConversationContentBody(await adapter.dispatch({ ...envelope, type: "conversation.content", params: { instanceId, contentRef, cursor, view } }));
    },
    async image(contentRef: string) {
      return parseConversationImageBody(await adapter.dispatch({ ...envelope, type: "conversation.image", params: { instanceId, contentRef } }));
    },
    async tree() {
      return parseSessionTreeResult(await adapter.dispatch({ ...envelope, type: "session.tree", params: { instanceId } }));
    },
  };
}
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

// 2026-12-29: a search snippet ended halfway through an emoji. One tool result
// made the entire recent history unreadable to the official client.
test("a tool cutting an emoji still leaves live output, reopened history and full text readable", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = await reader(manager);
  const raw = "中文😀\\ud83d\ud83d\nsource\udc00";
  const shown = "中文😀\\ud83d�\nsource�";
  const result = { content: [{ type: "text" as const, text: raw }], details: { note: raw, "\ud83d": 1, "�": 2 } };
  const call = { toolCallId: "snippet", toolName: "sample", isError: false };
  const projector = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY);
  const events = projectAgentSessionEvents({ type: "tool_execution_end", ...call, result } as never);
  const live = events.flatMap(event => projector.project(event));
  const frame = parseConversationFrame(live.at(-1)!.frame);
  assert.ok(frame.type === "tool.completed");
  assert.equal(frame.data.text, shown);
  assert.deepEqual(frame.data.content, [{ type: "text", text: shown }]);

  manager.appendMessage({ role: "toolResult", ...call, ...result, timestamp: 1 });
  manager.appendMessage({ role: "user", content: "still here", timestamp: 2 });
  const [record, next] = await session.records();
  assert.deepEqual(record!.metadata, { note: shown, "�": 2 });
  assert.deepEqual(record!.metadataOmittedFields, ["/�"]);
  assert.deepEqual(next!.content, [{ type: "text", text: "still here" }]);
  const item = (await session.page()).entries[0]!;
  for (const block of [record!.content[0], item.entry.content[0]]) {
    assert.ok(block?.type === "tool_result");
    assert.equal(block.text, shown);
  }
  assert.equal(item.contentComplete, true);
  const { chunks } = await session.content(item.contentRef);
  assert.ok(chunks[0]?.type === "tool_result");
  assert.equal(chunks[0].text, shown);
  assert.equal(result.content[0]!.text, raw, "the tool's original input to the session stays untouched");
  assert.equal(result.details.note, raw);
});

test("#301 SDK user events retain trusted image identity through live and history projection", async () => {
  const registry = new TransientFileRegistry();
  const manager = SessionManager.inMemory(process.cwd());
  const session = await reader(manager, registry);
  const attachment = {
    fileId: "223e4567-e89b-42d3-a456-426614174000", name: "photo.png", mediaType: "image/png",
    sizeBytes: 68, sha256: createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex"), storedAt: "2026-09-18T00:00:00.000Z",
  };
  const changed = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from("changed")]).toString("base64");
  for (const plainText of ["look", "x".repeat(9_000)]) {
    const text = appendDockAttachmentContext(plainText, [attachment], ATTACHMENT_CONTEXT_KEY);
    const message = { role: "user" as const, content: [
      { type: "text" as const, text },
      { type: "image" as const, mimeType: "image/png", data: PNG },
      { type: "image" as const, mimeType: "image/png", data: changed },
      { type: "image" as const, mimeType: "image/jpeg", data: PNG },
    ], timestamp: Date.now() };
    const projector = new PiConversationProjector(ATTACHMENT_CONTEXT_KEY);
    projector.trackInput({ operationId: "send", text: plainText, runtimeText: text, delivery: "prompt", fromQueue: false, attachments: [attachment] });
    const rawFrames: unknown[] = [];
    // Pi emits the user message before entering the model stream. Disable that
    // boundary entirely: no provider request or credentials are involved.
    const agent = new Agent({ streamFn: () => { throw new Error("No provider in projection test"); } });
    agent.subscribe((event) => {
      if ((event.type !== "message_start" && event.type !== "message_end") || event.message.role !== "user") return;
      for (const projected of projectAgentSessionEvents(event as never, registry).flatMap((value) => projector.project(value))) {
        if (projected.type === "dock_conversation_frame") rawFrames.push(projected.frame);
      }
    });
    await agent.prompt(message);
    const frames = rawFrames.map((frame) => parseConversationFrame(frame));
    const completed = frames.find((frame) => frame.type === "message.completed")!;
    if (completed.type !== "message.completed") throw new Error("missing completion");
    manager.appendMessage(message);
    const history = (await session.records()).at(-1)!;
    const images = completed.data.content.filter((block) => block.type === "image");
    assert.equal(images[0]?.fileId, attachment.fileId);
    assert.equal(images[1]?.fileId, undefined, "transformed bytes are not the upload");
    assert.equal(images[2]?.fileId, undefined, "same bytes with a different MIME are not a trusted match");
    assert.deepEqual(completed.data.content, history.content);
    for (const image of images) assert.equal("sha256" in image || "data" in image || "path" in image, false);
    assert.equal((await session.image(images[0]!.contentRef!)).data, PNG);
    assert.doesNotMatch(JSON.stringify(completed), /alu_dock_attachments_v1/u);
    const descriptor = (await session.page(undefined, 50, "references")).entries.at(-1)!;
    const referenced = await session.content(descriptor.contentRef, undefined, "references");
    assert.deepEqual(referenced.chunks.filter((block) => block.type === "image_ref").map(({ blockIndex: _index, type: _type, ...image }) => ({ type: "image", ...image })), images);

  }
});

test("#301 read image descriptors survive preview trimming and completeness describes the emitted content", async (context) => {
  const manager = SessionManager.inMemory(process.cwd());
  const registry = new TransientFileRegistry();
  const session = await reader(manager, registry);
  // A valid 2 MiB PNG, using an ancillary tEXt chunk rather than fake image data.
  const base = Buffer.from(PNG, "base64");
  const payload = Buffer.alloc(2 * 1024 * 1024 - base.length - 12, 120);
  payload.write("Diagnostic\0", 0, "latin1");
  const chunk = Buffer.concat([Buffer.from("tEXt"), payload]);
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(payload.length); checksum.writeUInt32BE(crc32(chunk));
  const png = Buffer.concat([base.subarray(0, 33), length, chunk, checksum, base.subarray(33)]);
  const largeImage = png.toString("base64");
  const root = await mkdtemp(join(tmpdir(), "alu-projection-image-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "published.png");
  await writeFile(path, base);
  const published = await registry.publish(path);
  const add = (message: Parameters<SessionManager["appendMessage"]>[0]) => manager.appendMessage(message);
  const short = add({ role: "toolResult", toolCallId: "read-short", toolName: "read", isError: false, timestamp: 1,
    content: [{ type: "text", text: "first" }, { type: "image", mimeType: "image/png", data: largeImage }, { type: "text", text: "second" }] });
  const base64Text = add({ role: "user", content: [{ type: "text", text: "```base64\n" + largeImage + "\n```" }], timestamp: 1 });
  const textOnly = add({ role: "toolResult", toolCallId: "read-text", toolName: "read", isError: false, timestamp: 1,
    content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] });
  const imageOnly = add({ role: "toolResult", toolCallId: "read-only", toolName: "read", isError: false, timestamp: 1,
    content: [{ type: "image", mimeType: "image/png", data: PNG }] });
  const long = add({ role: "toolResult", toolCallId: "read-long", toolName: "read", isError: false, timestamp: 2,
    content: [{ type: "text", text: "x".repeat(40_001) }, { type: "image", mimeType: "image/png", data: largeImage }, { type: "text", text: "after-long-image" }] });
  const many = add({ role: "user", timestamp: 3, content: [
    ...Array.from({ length: 100 }, () => ({ type: "text" as const, text: "t".repeat(8_000) })), { type: "image", mimeType: "image/png", data: PNG },
  ] });
  const beyondPreview = add({ role: "user", timestamp: 3, content: [
    ...Array.from({ length: 200 }, () => ({ type: "text" as const, text: "part" })),
    { type: "image", mimeType: "image/png", data: PNG },
  ] });
  const summary = manager.appendCompaction("summary", short, 42);
  const metadata = manager.appendSessionInfo("named");
  const publishedId = add({ role: "toolResult", toolCallId: "show", toolName: "show_image", isError: false, timestamp: 4,
    content: [{ type: "text", text: "Published image." }], details: { [PUBLISHED_FILE_DETAIL_KEY]: { ...published } } });
  const assistant = (argumentsValue: JsonObject) => add({ role: "assistant", content: [
    { type: "toolCall", id: "args", name: "read", arguments: argumentsValue },
  ], api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 5,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const shortArgs = assistant({ path: "image.png" });
  const longArgs = assistant({ text: "a".repeat(40_001) });
  const longSummary = manager.branchWithSummary(manager.getLeafId()!, "s".repeat(8_001));
  const page = await session.page();
  const item = (id: string) => page.entries.find(({ entry }) => entry.entryId === id)!;
  const descriptor = item(short);
  assert.deepEqual(descriptor.entry.content.map((block) => block.type), ["tool_result", "image", "tool_result"]);
  assert.equal(descriptor.contentComplete, false, "an image descriptor is not inline bytes for legacy readers");
  assert.equal(descriptor.totalBlocks, 3, "text on opposite sides of an image must stay on those sides");
  assert.equal(item(textOnly).contentComplete, true);
  assert.equal(item(textOnly).totalBlocks, 1);
  let textCursor: string | undefined;
  let recoveredText = "";
  do {
    const page = await session.content(item(base64Text).contentRef, textCursor, "references");
    recoveredText += page.chunks.map((chunk) => chunk.type === "text" ? chunk.text : "").join("");
    textCursor = page.nextCursor;
  } while (textCursor);
  assert.equal(recoveredText, "```base64\n" + largeImage + "\n```");

  // Existing Web complete_content behavior: true returns entry.content as-is;
  // only false enters conversation.content. Its image renderer needs data,
  // not just a contentRef. Keep that legacy decision path working unchanged.
  const body = descriptor.contentComplete ? undefined
    : await session.content(descriptor.contentRef);
  assert.ok(body, "the legacy reader must fetch the missing native image bytes");
  assert.equal(body.revision, page.revision);
  assert.deepEqual(body.chunks.map((chunk) => chunk.type), ["tool_result", "image"]);
  assert.equal(body.chunks[0]?.type === "tool_result" && body.chunks[0].text, "first");
  const image = descriptor.entry.content.find((block) => block.type === "image")!;
  const imageBody = await session.image(image.contentRef!);
  assert.deepEqual(Buffer.from(imageBody.data, "base64"), png);
  assert.equal(imageBody.sha256, createHash("sha256").update(png).digest("hex"));
  assert.equal(imageBody.sizeBytes, 2_097_152);
  let legacy = body;
  const pages = [body];
  while (!legacy.complete) {
    legacy = await session.content(descriptor.contentRef, legacy.nextCursor);
    pages.push(legacy);
  }
  assert.equal(pages.length, 88, "the legacy content API remains lossless with its frozen chunk size");
  assert.ok(pages.every((value) => value.revision === page.revision));
  assert.equal(pages.flatMap((value) => value.chunks).map((value) => value.type === "image" ? value.data : "").join(""), largeImage);
  const ordered = pages.flatMap((value) => value.chunks).filter((value) => value.type !== "image" || value.offset === 0);
  assert.deepEqual(ordered.map((value) => value.type === "tool_result" ? value.text : value.type), ["first", "image", "second"]);
  assert.deepEqual(ordered.map((value) => value.blockIndex), [0, 1, 2]);
  context.diagnostic("2 MiB PNG: descriptor history=1, image body=1 (2097152 verified bytes); legacy record content=88 requests, exact base64 and revision match");
  // #325: explicit reference reads cannot drag image bytes through mixed-body
  // completion; alternating readers keep the external V2 consumer unchanged.
  const references = await session.page(undefined, 50, "references");
  const referenceItem = (id: string) => references.entries.find(({ entry }) => entry.entryId === id)!;
  assert.equal(referenceItem(short).contentComplete, true);
  assert.equal(referenceItem(imageOnly).contentComplete, true);
  assert.equal(referenceItem(long).contentComplete, false);
  let beyondCursor: string | undefined;
  let beyondImageRef: string | undefined;
  do {
    const page = await session.content(referenceItem(beyondPreview).contentRef, beyondCursor, "references");
    for (const chunk of page.chunks) if (chunk.type === "image_ref") beyondImageRef = chunk.contentRef;
    beyondCursor = page.nextCursor;
  } while (beyondCursor);
  assert.ok(beyondImageRef, "full content retains an image beyond the canonical preview's block limit");
  assert.equal((await session.image(beyondImageRef)).data, PNG);

  assert.deepEqual(referenceItem(short).entry, descriptor.entry);
  const referenceBody = await session.content(descriptor.contentRef, undefined, "references");
  assert.equal(referenceBody.complete, true);
  assert.deepEqual(referenceBody.chunks.map((chunk) => chunk.type), ["tool_result", "image_ref", "tool_result"]);
  assert.deepEqual(referenceBody.chunks[1], { type: "image_ref", blockIndex: 1, mimeType: "image/png", contentRef: image.contentRef });
  const longPages = [await session.content(referenceItem(long).contentRef, undefined, "references")];
  while (!longPages.at(-1)!.complete) longPages.push(await session.content(referenceItem(long).contentRef, longPages.at(-1)!.nextCursor, "references"));
  assert.equal(longPages.length, 2);
  const longChunks = longPages.flatMap((page) => page.chunks);
  assert.equal(longChunks.filter((chunk) => chunk.type === "tool_result").map((chunk) => chunk.text).join(""), "x".repeat(40_001) + "after-long-image");
  assert.deepEqual(longChunks.filter((chunk) => chunk.type === "image_ref" || ("offset" in chunk && chunk.offset === 0)).map((chunk) => [chunk.blockIndex, chunk.type]), [[0, "tool_result"], [1, "image_ref"], [2, "tool_result"]]);
  assert.ok(longChunks.every((chunk) => !("data" in chunk)));
  assert.equal((await session.image(image.contentRef!)).data, largeImage);
  // Existing contentRef may address the image itself, not only a whole record.
  // Explicit references must cover this legal target without falling into inline bytes.
  const directImage = await session.content(image.contentRef!, undefined, "references");
  assert.deepEqual(directImage, { revision: image.contentRef, contentRef: image.contentRef, complete: true,
    chunks: [{ type: "image_ref", blockIndex: 0, mimeType: "image/png", contentRef: image.contentRef }] });
  const directLegacyImage = await session.content(image.contentRef!);
  assert.equal(directLegacyImage.chunks[0]?.type, "image");
  await assert.rejects(session.content(image.contentRef!, directLegacyImage.nextCursor, "references"), AgentConversationCursorError);
  assert.deepEqual((await session.content(descriptor.contentRef)).chunks, body.chunks);
  const oldAgain = await session.page();
  assert.equal(oldAgain.entries.find(({ entry }) => entry.entryId === short)!.contentComplete, false);
  // Continuations must remain bound to the selected wire contract.
  await assert.rejects(session.content(referenceItem(long).contentRef, longPages[0]!.nextCursor), AgentConversationCursorError);
  await assert.rejects(session.content(descriptor.contentRef, body.nextCursor, "references"), AgentConversationCursorError);
  const firstReferencePage = await session.page(undefined, 1, "references");
  await assert.rejects(session.page(firstReferencePage.nextCursor, 1), AgentConversationCursorError);
  context.diagnostic("#325 2 MiB image: short mixed reference content is complete in descriptor; 40001 text chars + image + suffix complete in 2 pages, image data absent; legacy remains 88 pages");

  assert.equal(item(imageOnly).contentComplete, false);
  assert.equal(item(imageOnly).totalBlocks, 2);
  assert.equal(item(publishedId).contentComplete, true);
  assert.equal(item(publishedId).totalBlocks, 1);
  assert.deepEqual(item(publishedId).entry.content.find((block) => block.type === "tool_result")?.publishedFile, published);
  assert.equal(item(shortArgs).contentComplete, true);
  assert.equal(item(longArgs).contentComplete, false);
  const argsFirst = await session.content(item(longArgs).contentRef);
  const argsLast = await session.content(item(longArgs).contentRef, argsFirst.nextCursor);
  assert.equal(argsLast.complete, true);
  const argumentsJson = [...argsFirst.chunks, ...argsLast.chunks].map((value) => value.type === "tool_call" ? value.argumentsJson : "").join("");
  assert.deepEqual(JSON.parse(argumentsJson), { text: "a".repeat(40_001) });
  assert.equal(item(longSummary).contentComplete, false);
  const summaryBody = await session.content(item(longSummary).contentRef);
  assert.equal(summaryBody.complete, true);
  assert.equal(summaryBody.chunks[0]?.type === "text" && summaryBody.chunks[0].text, "s".repeat(8_001));
  assert.equal(item(long).contentComplete, false);
  assert.equal(item(many).contentComplete, false);
  for (const id of [long, many]) assert.ok(item(id).entry.content.some((block) => block.type === "image" && block.contentRef));
  assert.equal(item(summary).contentComplete, true);
  assert.equal(item(metadata).contentComplete, true);
  assert.equal(item(metadata).totalBlocks, 0);
  // Escape characters expand in JSON, so one normal page triggers byte slimming.
  // It is a second preview transform, and must not keep a stale true flag.
  for (let i = 0; i < 24; i++) add({ role: "user", content: "\u001b".repeat(4_000), timestamp: i + 10 });
  const slim = await session.page();
  assert.equal(slim.entries.find(({ entry }) => entry.entryId === short)!.entry.content.some((block) => block.type === "image"), true);
  assert.equal(slim.entries.find(({ entry }) => entry.entryId === imageOnly)!.contentComplete, false, "image bytes still require continuation after page slimming");
  assert.deepEqual(slim.entries.find(({ entry }) => entry.entryId === publishedId)!.entry.content.find((block) => block.type === "tool_result")?.publishedFile, published);
  for (const value of slim.entries.filter(({ entry }) => entry.source === "user")) assert.equal(value.contentComplete, false);
});

test("#302 reading old content and earlier pages survives append but not branch or Session replacement", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = await reader(manager);
  const firstId = manager.appendMessage({ role: "user", content: "a".repeat(64_001), timestamp: 1 });
  const callId = manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "pending", name: "read", arguments: {} }],
    api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 2,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  manager.appendMessage({ role: "user", content: "tail", timestamp: 2 });
  const recent = await session.page(undefined, 1);
  const earlier = await session.page(recent.nextCursor, 1);
  const oldest = await session.page(earlier.nextCursor, 1);
  const descriptor = oldest.entries[0]!;
  assert.equal(descriptor.entry.entryId, firstId);
  manager.appendMessage({ role: "user", content: "append before first content request", timestamp: 3 });
  const chunks = [await session.content(descriptor.contentRef)];
  for (let i = 0; i < 2; i++) {
    if (i === 0) manager.appendMessage({ role: "toolResult", toolCallId: "pending", toolName: "read", isError: false,
      content: [{ type: "text", text: "result arrived after the scan began" }], timestamp: 4 });
    else manager.appendMessage({ role: "user", content: `append ${i}`, timestamp: i + 4 });
    chunks.push(await session.content(descriptor.contentRef, chunks.at(-1)!.nextCursor));
    const reread = await session.page(recent.nextCursor, 1);
    assert.equal(reread.revision, earlier.revision);
    assert.equal(reread.entries[0]!.entry.entryId, callId);
    assert.equal((await session.page(reread.nextCursor, 1)).entries[0]!.entry.entryId, firstId);
  }
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((chunk) => chunk.revision === earlier.revision));
  assert.equal(chunks.at(-1)!.complete, true);
  assert.equal(chunks.flatMap((page) => page.chunks).map((chunk) => chunk.type === "text" ? chunk.text : "").join(""), "a".repeat(64_001));
  manager.branch(firstId);
  manager.appendMessage({ role: "user", content: "different branch", timestamp: 10 });
  await assert.rejects(session.content(descriptor.contentRef, chunks[0]!.nextCursor), AgentConversationCursorError);
  await assert.rejects(session.page(recent.nextCursor), AgentConversationCursorError);
  const branch = await session.page();
  assert.notEqual(branch.revision, earlier.revision);
  assert.equal(branch.entries[0]!.contentRef, descriptor.contentRef, "immutable record refs stay opaque and stable");
  manager.newSession();
  await assert.rejects(session.content(descriptor.contentRef), AgentConversationCursorError);
  assert.notEqual((await session.page()).revision, branch.revision);
});

// Review P1: a returned descriptor must remain independently readable after
// unrelated live images evict the bounded registry, even within a >1024-image page.
test("historical image descriptors directly recover original bytes after other image activity", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const registry = new TransientFileRegistry();
  const session = await reader(manager, registry);
  const png = (index: number) => {
    const base = Buffer.from(PNG, "base64");
    const payload = Buffer.from(`probe\0${index}`);
    const chunk = Buffer.alloc(payload.length + 12);
    chunk.writeUInt32BE(payload.length); chunk.write("tEXt", 4); payload.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    return Buffer.concat([base.subarray(0, -12), chunk, base.subarray(-12)]).toString("base64");
  };
  const firstId = manager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: PNG }], timestamp: 1 });
  const initial = await session.page();
  const original = initial.entries[0]!.entry.content.find((block) => block.type === "image")!;
  assert.equal((await session.image(original.contentRef!)).data, PNG);
  const activity = (start: number) => {
    for (let i = start; i < start + 1024; i++) projectAgentSessionEvents({ type: "tool_execution_update", toolCallId: "live", toolName: "read",
      partialResult: { content: [{ type: "image", mimeType: "image/png", data: png(i) }] },
    } as never, registry);
  };
  activity(0);
  const refreshed = await session.page();
  assert.deepEqual(refreshed.entries[0]!.entry.content[0], original);
  assert.equal((await session.image(original.contentRef!)).data, PNG, "no body prefetch is necessary");
  activity(1024);
  const oldImageApi = await session.content(original.contentRef!);
  assert.equal(oldImageApi.chunks[0]?.type === "image" && oldImageApi.chunks[0].data, PNG);

  manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "many-images", name: "read", arguments: {} }],
    api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 2,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const expected = new Map<string, string[]>();
  for (let group = 0; group < 6; group++) {
    const data = Array.from({ length: 190 }, (_, i) => png(2048 + group * 190 + i));
    const id = manager.appendMessage({ role: "toolResult", toolCallId: "many-images", toolName: "read", isError: false, timestamp: group + 3,
      content: data.map((value) => ({ type: "image", mimeType: "image/png", data: value })),
    });
    expected.set(id, data);
  }
  const page = await session.page(undefined, 1);
  assert.equal(page.entries.length, 7, "one accepted semantic page can contain more images than the registry");
  let read = 0;
  let groupRef = "";
  for (const item of page.entries) {
    const images = item.entry.content.filter((block) => block.type === "image");
    for (const [index, image] of images.entries()) {
      const body = await session.image(image.contentRef!);
      assert.equal(body.data, expected.get(item.entry.entryId)![index]);
      assert.equal(body.sha256, createHash("sha256").update(Buffer.from(body.data, "base64")).digest("hex"));
      read++; groupRef = image.contentRef!;
    }
  }
  assert.equal(read, 1140);
  manager.branch(firstId);
  activity(4096);
  await assert.rejects(session.image(groupRef), AgentConversationCursorError, "an evicted image cannot be restored from an abandoned branch");
  assert.equal((await session.image(original.contentRef!)).data, PNG);
});

// Review of card #350: a crowded history page left out a codemode card's calls and nothing could bring them back.
test("a codemode card whose calls do not fit a crowded history page gets them back when its full content is loaded", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = await reader(manager);
  const script = manager.appendMessage({ role: "toolResult", toolCallId: "script", toolName: "codemode", isError: false, timestamp: 1,
    content: [{ type: "text", text: "Script completed\nOutput:\nharbor echoed lantern" }],
    nestedCalls: { calls: [{ id: "script/1", name: "mcp__harbor__echo", arguments: { text: "lantern" }, status: "ok", durationMs: 12 }], complete: true } });
  // A Chinese conversation fills one history page past its size budget.
  for (let index = 0; index < 45; index += 1) manager.appendMessage({ role: "user", content: "雪".repeat(4_000), timestamp: index + 2 });
  const page = await session.page(undefined, 50, "references");
  const preview = page.entries.find(({ entry }) => entry.entryId === script)!;
  const previewResult = preview.entry.content.find((block) => block.type === "tool_result");
  assert.ok(previewResult?.type === "tool_result" && previewResult.nestedCalls === undefined, "the crowded page leaves the calls out");
  assert.equal(preview.contentComplete, false, "the client is told to load the rest");

  const chunks = [];
  let cursor: string | undefined;
  do {
    const body = await session.content(preview.contentRef, cursor, "references");
    chunks.push(...body.chunks);
    cursor = body.nextCursor;
  } while (cursor);
  const completed = chunks.find((chunk) => chunk.type === "tool_result" && chunk.blockComplete);
  assert.deepEqual(completed?.type === "tool_result" && completed.nestedCalls, {
    calls: [{ toolName: "mcp__harbor__echo", argumentsJson: "{\"text\":\"lantern\"}", status: "ok", durationMs: 12 }],
    complete: true,
  });
});

// A batch of large reads made the last report look unfinished after reopening.
// Loading the full tool output returns content, not its original delivery receipt.
test("a crowded history page keeps the final report distinct from progress and a missing acknowledgement", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = await reader(manager);
  for (let index = 0; index < 45; index++) manager.appendMessage({
    role: "toolResult", toolCallId: "read-" + index, toolName: "read", isError: false, timestamp: index,
    content: [{ type: "text", text: "雪".repeat(4000) }],
  });
  const receipt = { type: "work_message", to: "parent" };
  const reports: [string, JsonObject, boolean?][] = [
    ["dock_send", { ...receipt, done: true }],
    ["dock_send", { ...receipt, unconfirmed: true }],
    ["dock_send", { ...receipt, unconfirmed: true, done: false }],
    ["codemode", { workResultDelivered: true, output: "a large script result" }, true],
    ["codemode", { workResultUnconfirmed: true }],
  ];
  for (const [index, [toolName, details, isError = false]] of reports.entries()) manager.appendMessage({
    role: "toolResult", toolCallId: "send-" + index, toolName, timestamp: index + 45,
    isError, details, content: [{ type: "text", text: "Sent." }],
  });
  const page = await session.page(undefined, 50, "references");
  assert.deepEqual(page.entries.slice(-5).map(({ entry }) => entry.metadata), [
    { workResultDelivered: true }, { workResultUnconfirmed: true }, undefined,
    { workResultDelivered: true }, { workResultUnconfirmed: true },
  ]);
});

// Review's real 100-long-text + late toolCall reproducer: the canonical record
// used by Host and the Worker's descriptor page must both keep the tool group.
test("long assistant previews keep tool identities and their results in one history page", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = await reader(manager);
  manager.appendMessage({ role: "assistant", content: [
    ...Array.from({ length: 100 }, () => ({ type: "text" as const, text: "x".repeat(8000) })),
    { type: "toolCall", id: "late-tool", name: "read", arguments: { path: "x".repeat(8000) } },
  ], api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  manager.appendMessage({ role: "toolResult", toolCallId: "late-tool", toolName: "read", isError: false, timestamp: 2, content: [{ type: "text", text: "tool answer" }] });
  const canonical = await session.records();
  const call = canonical[0]!.content.find((block) => block.type === "tool_call");
  assert.ok(call);
  assert.equal(call.toolCallId, "late-tool");
  assert.deepEqual(call.args, {});
  assert.ok(call.omittedFields?.length);
  const host = new InstanceEventJournal({ hostEpoch: "test", instanceId: "test", initialRuntimeGeneration: 1, initialHistory: canonical });
  const worker = await session.page(undefined, 1);
  assert.deepEqual(host.historyPage(undefined, 1).entries.map((entry) => entry.source), ["assistant", "tool"]);
  assert.deepEqual(worker.entries.map(({ entry }) => entry.source), ["assistant", "tool"]);
  assert.ok(worker.entries[0]!.entry.content.some((block) => block.type === "tool_call" && block.toolCallId === "late-tool"));
  assert.equal(worker.hasEarlier, false);
  assert.equal(worker.entries[0]!.contentComplete, false);
});

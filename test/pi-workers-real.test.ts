import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DockRegistry } from "../src/control/dock-registry.js";
import { ControlClientError, DockClient } from "../src/control/dock-client.js";
import { DockHost } from "../src/control/dock-host.js";
import { FileCatalogStore } from "../src/control/durable-catalog-store.js";
import { WorkerIncidentStore } from "../src/control/worker-incident-store.js";
import { createPiProjectTrustCoordinator, resolvePiReopenTarget } from "../src/pi/create-pi-instance.js";
import { createIsolatedPiInstance as createPiInstance } from "./fixtures/isolated-pi-instance.js";
import { isolatedProcessEnvironment } from "./support/isolated-process-environment.js";
import { appendDockAttachmentContext } from "../src/pi/dock-attachment-context.js";
import { RuntimeEffectUnknownError, type InstanceSnapshot } from "../src/core/managed-instance.js";
import { piWorkerLaunch } from "../src/pi/pi-worker-launch.js";
import { WorkerProcess } from "../src/worker/worker-process.js";
import { OrderedWorkerSender, WorkerFrameReceiver, type WorkerIdentity } from "../src/worker/worker-protocol.js";

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function requireTrust(action: () => Promise<unknown>): Promise<string> {
  let challengeId = "";
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof ControlClientError);
    assert.equal(error.code, "project_trust_required");
    assert.equal(typeof error.details?.challengeId, "string");
    challengeId = error.details!.challengeId as string;
    return true;
  });
  return challengeId;
}

test("Work recovery retains trust_once and deny_once across Worker loss and Host restart (lost Work trust incident)", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "alu-startup-recovery-"));
  const cwd = join(root, "workspace"), agentDir = join(root, "agent"), sessionDir = join(root, "sessions"), home = join(root, "home");
  await Promise.all([cwd, agentDir, sessionDir, home].map((path) => mkdir(path)));
  const projectExtension = join(cwd, ".pi/extensions/project.ts");
  await mkdir(join(cwd, ".pi/extensions"), { recursive: true });
  await writeFile(projectExtension, 'export default function (pi) { pi.registerCommand("project-marker", { handler: async () => {} }); }');
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "offline", defaultModel: "fixture" }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { offline: {
    baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "unused-offline-fixture",
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 2_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  const files = ["A", "B", "missing", "stopped"].map((name) => {
    const session = SessionManager.create(cwd, sessionDir);
    session.appendModelChange("offline", "fixture");
    session.appendMessage({ role: "user", content: `Saved request ${name}`, timestamp: 1 });
    session.appendMessage({ role: "assistant", content: [{ type: "text", text: `Saved answer ${name}` }],
      api: "openai-completions", provider: "offline", model: "fixture", stopReason: "stop", timestamp: 2, usage: ZERO_USAGE });
    return session.getSessionFile()!;
  });
  const environment = isolatedProcessEnvironment(home, { PI_CODING_AGENT_DIR: agentDir });
  const workerPids = new Map<string, number>();
  const store = new FileCatalogStore(join(root, "state/catalog.json"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let allStarting!: () => void;
  const started = new Promise<void>((resolve) => { allStarting = resolve; });
  let recovering = false, active = 0, peak = 0, starts = 0;
  let host: DockHost | undefined;
  let client: DockClient | undefined;
  const startHost = async () => {
    const registry = new DockRegistry(async (input) => {
      if (recovering) { active++; peak = Math.max(peak, active); if (++starts === 2) allStarting(); }
      try {
        const instance = await createPiInstance({ ...input, agentDir, sessionDir, workerEnvironment: environment,
          onWorkerSpawn: (pid) => { workerPids.set(input.id, pid); } });
        if (recovering) await gate;
        return instance;
      } finally { if (recovering) active--; }
    }, undefined, { catalogStore: store, reopenTargetResolver: { resolve: resolvePiReopenTarget },
      trustPreflight: createPiProjectTrustCoordinator(agentDir) });
    host = new DockHost({ socketPath: join(root, "dock.sock"), registry, initialize: () => registry.initializeCatalog() });
    await host.start();
    client = new DockClient({ socketPath: host.socketPath, timeoutMs: 10_000 });
  };
  try {
    await startHost();
    const works: InstanceSnapshot[] = [];
    for (const [index, file] of files.entries()) {
      const operationId = `adopt-${index}`;
      const challengeId = await requireTrust(() => client!.adopt(file, undefined, operationId));
      works.push((await client!.adopt(file, undefined, operationId, { challengeId,
        decision: index === 1 ? "deny_once" : "trust_once" })).instance);
    }
    const hasProjectResources = async (id: string) => (await client!.resources(id)).resources.some((item) => item.path === projectExtension);
    assert.equal(await hasProjectResources(works[0]!.id), true);
    assert.equal(await hasProjectResources(works[1]!.id), false);
    // Same-Host reopen is the original accident path; neither choice is a directory grant.
    process.kill(workerPids.get(works[0]!.id)!, "SIGKILL");
    for (let attempt = 0; attempt < 100 && (await client!.status(works[0]!.id)).lifecycle !== "runtime_error"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await client!.status(works[0]!.id)).lifecycle, "runtime_error");
    works[0] = (await client!.reopen(works[0]!.id, "worker-loss-reopen")).instance;
    assert.equal(works[0]!.executor.sessionFile, files[0]);
    assert.equal(await hasProjectResources(works[0]!.id), true);
    await requireTrust(() => client!.create(cwd, undefined, "new-work-still-asks"));
    await client!.stop(works[3]!.id, "explicit-stop");
    await host!.stop(); client!.closeActiveConnections();
    const missing = await readFile(files[2]!, "utf8");
    await rm(files[2]!);
    // A pre-fix Work has no saved decision. It must use the original trust gate when its session is fixed.
    const legacyCatalog = (await store.load())!;
    delete legacyCatalog.instances.find((record) => record.id === works[2]!.id)!.projectTrusted;
    await store.commit(legacyCatalog, { kind: "test.legacy-catalog", effect: "pre_effect" });
    recovering = true;
    await startHost();
    const recovery = host!.recoverInstancesOnce();
    let startupTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([started, new Promise<never>((_resolve, reject) => {
        startupTimer = setTimeout(() => reject(new Error("the two startup recoveries did not begin")), 5_000);
      })]);
    } finally { clearTimeout(startupTimer); }
    await client!.ping(); // Recovery must not block Host usability.
    release();
    await recovery;
    assert.equal(peak, 2, "independent Worker startups must overlap");
    for (let index = 0; index < 2; index++) {
      const restored = await client!.status(works[index]!.id);
      assert.equal(restored.lifecycle, "active");
      assert.equal(restored.runtimeGeneration, works[index]!.runtimeGeneration + 1);
      assert.equal(restored.executor.sessionFile, files[index]);
      assert.equal(restored.executor.piSessionId, works[index]!.executor.piSessionId);
      assert.equal(await hasProjectResources(restored.id), index === 0);
      assert.ok((await client!.history(restored.id)).entries.some((entry) => entry.content.some((block) => block.type === "text" && block.text === `Saved answer ${["A", "B"][index]}`)));
    }
    const catalog = (await store.load())!;
    assert.equal(catalog.instances.filter((record) => record.lifecycle === "active").length, 2);
    assert.ok(catalog.instances.every((record) => record.id !== works[3]!.id), "explicit Stop remains retired");
    await writeFile(files[2]!, missing);
    await host!.recoverInstancesOnce();
    assert.equal((await client!.status(works[2]!.id)).lifecycle, "host_lost", "fixing a failed target must not cause a second automatic attempt");
    assert.equal(catalog.instances.find((record) => record.id === works[2]!.id)!.projectTrusted, undefined);
    const legacyChallenge = await requireTrust(() => client!.reopen(works[2]!.id, "manual-after-fix"));
    assert.equal((await client!.reopen(works[2]!.id, "manual-after-fix", undefined,
      { challengeId: legacyChallenge, decision: "deny_once" })).instance.lifecycle, "active");
    assert.equal((await store.load())!.instances.find((record) => record.id === works[2]!.id)!.projectTrusted, false);
    await requireTrust(() => client!.create(cwd, undefined, "new-work-after-restart"));
    await assert.rejects(readFile(join(agentDir, "trust.json")), { code: "ENOENT" });

    await host!.stop(); client!.closeActiveConnections();
    recovering = false;
    await startHost();
    await assert.rejects(client!.reopen(works[1]!.id, "unknown-challenge", undefined,
      { challengeId: "not-issued", decision: "trust_once" }), { code: "invalid_project_trust_challenge" });
    await host!.stop(); client!.closeActiveConnections();
    // Security boundary: replacing the old canonical directory with a symlink must not move its grant.
    await rename(cwd, join(root, "original-workspace"));
    const otherProject = join(root, "other-project");
    await mkdir(join(otherProject, ".pi/extensions"), { recursive: true });
    await writeFile(join(otherProject, ".pi/extensions/project.ts"), 'export default function () {}');
    await symlink(otherProject, cwd, process.platform === "win32" ? "junction" : "dir");
    await startHost();
    await requireTrust(() => client!.reopen(works[0]!.id, "changed-directory"));
  } finally {
    release(); client?.closeActiveConnections(); await host?.stop(); await rm(root, { recursive: true, force: true });
  }
});

test("Pi extensions and workspace shells use the same Pi version as their Dock Worker", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-pi-runtime-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const emptyBin = join(root, "empty-bin");
  const probe = join(root, "pi-runtime.json");
  await Promise.all([
    mkdir(cwd),
    mkdir(sessionDir),
    mkdir(emptyBin),
    mkdir(join(agentDir, "extensions"), { recursive: true }),
  ]);
  await writeFile(join(agentDir, "extensions", "pi-runtime-probe.ts"), `
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0
      ? resolve(stdout.trim())
      : reject(new Error(stderr.trim() || \`Pi child exited \${code}\`)));
  });
}

export default async function () {
  const version = await run(process.execPath, [process.argv[1], "--version"]);
  const shellVersion = process.platform === "win32"
    ? await run(process.env.ComSpec, ["/d", "/s", "/c", "pi --version"])
    : await run("/bin/sh", ["-c", "pi --version"]);
  await writeFile(${JSON.stringify(probe)}, JSON.stringify({
    version,
    shellVersion,
    piCodingAgent: process.env.PI_CODING_AGENT,
    aiAgent: process.env.AI_AGENT,
  }));
}
`, "utf8");
  context.after(() => rm(root, { recursive: true, force: true }));

  const workerEnvironment: NodeJS.ProcessEnv = {
    PATH: emptyBin, HOME: root, USERPROFILE: root,
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"),
    APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"),
    TMPDIR: root, TEMP: root, TMP: root,
    PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir,
    PI_PACKAGE_DIR: join(root, "wrong-pi-package"),
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    if (process.env[key]) workerEnvironment[key] = process.env[key];
  }

  const instance = await createPiInstance({
    id: "pi-runtime-probe", hostEpoch: "pi-runtime-host", creationOperationId: "pi-runtime-create",
    cwd, agentDir, sessionDir, projectTrusted: false, workerConfig: { tools: [] }, workerEnvironment,
  });
  try {
    const observed = JSON.parse(await readFile(probe, "utf8")) as Record<string, unknown>;
    assert.deepEqual(observed, {
      version: instance.snapshot().executor.version,
      shellVersion: instance.snapshot().executor.version,
      piCodingAgent: "true",
      aiAgent: "pi",
    });
  } finally {
    await instance.disposeUnpublished();
  }
});

test("real Pi Worker projects persisted session entries into canonical conversation records", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-conversation-records-"));
  const cwd = join(root, "cwd");
  const sessionDir = join(root, "sessions");
  const agentDir = join(root, "agent");
  const attachmentContextKey = Buffer.alloc(32, 7);
  await Promise.all([mkdir(cwd), mkdir(sessionDir), mkdir(agentDir)]);
  await writeFile(join(agentDir, ".alu-dock-attachment-context-key"), `${attachmentContextKey.toString("base64")}\n`, { mode: 0o600 });
  context.after(() => rm(root, { recursive: true, force: true }));

  const manager = SessionManager.create(cwd, sessionDir);
  type SessionMessage = Parameters<SessionManager["appendMessage"]>[0];
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "question" }], timestamp: 1 } as SessionMessage);
  manager.appendMessage({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "plan" },
      { type: "text", text: "answer" },
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
    ],
    api: "openai-responses", provider: "fixture", model: "fixture", usage: ZERO_USAGE,
    stopReason: "toolUse", timestamp: 2,
  } as SessionMessage);
  manager.appendMessage({
    role: "toolResult", toolCallId: "call-1", toolName: "read",
    content: [{ type: "text", text: "file contents" }], isError: false, details: { status: "complete" }, timestamp: 3,
  } as SessionMessage);
  manager.appendMessage({
    role: "bashExecution", command: "printf ok", output: "ok", exitCode: 0,
    cancelled: false, truncated: false, timestamp: 4,
  } as SessionMessage);
  const attachment = {
    fileId: "123e4567-e89b-42d3-a456-426614174000", name: "private notes.txt", sizeBytes: 12,
    mediaType: "text/plain", sha256: "a".repeat(64), storedAt: "2026-08-16T00:00:00.000Z",
  };
  manager.appendMessage({ role: "user", content: [{ type: "text", text: appendDockAttachmentContext("attachment question", [attachment], attachmentContextKey) }], timestamp: 5 } as SessionMessage);
  const imageAttachment = {
    fileId: "223e4567-e89b-42d3-a456-426614174000", name: "camera.png", sizeBytes: 19,
    mediaType: "image/png", sha256: "52143c1adc509dc364626e36d0c2cd944b44c17283cfe1d90780a960a69ad795",
    storedAt: "2026-08-19T00:00:00.000Z",
  };
  manager.appendMessage({
    role: "user",
    content: [
      { type: "text", text: appendDockAttachmentContext("image question", [imageAttachment], attachmentContextKey) },
      { type: "image", data: "Zml4dHVyZS1pbWFnZS1ieXRlcw==", mimeType: "image/png" },
    ],
    timestamp: 6,
  } as SessionMessage);
  manager.appendMessage({
    role: "toolResult", toolCallId: "attachment-resolve", toolName: "dock_attachment_resolve",
    content: [{ type: "text", text: "Attachment is available at '/private/host/attachments/private notes.txt'." }],
    isError: false, details: { type: "resolve", attachment }, timestamp: 6,
  } as SessionMessage);
  manager.appendMessage({
    role: "toolResult", toolCallId: "legacy-show", toolName: "show_image",
    content: [{ type: "text", text: "/private/legacy-show.png" }], isError: false,
    details: { path: "/private/legacy-show.png", base64: "cHJpdmF0ZQ==" }, timestamp: 7,
  } as SessionMessage);
  manager.appendCustomMessageEntry("visible-extension", [{ type: "text", text: "extension says hi" }], true, { decision: "keep" });
  manager.appendCustomMessageEntry("hidden-extension", "private state", false, { secret: true });
  manager.appendCustomEntry("extension-state", { count: 2 });
  manager.appendModelChange("fixture", "model-2");
  manager.appendThinkingLevelChange("high");
  manager.appendSessionInfo("Canonical records");
  manager.appendLabelChange(manager.getLeafId()!, "checkpoint");

  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile);
  const instance = await createPiInstance({
    id: "canonical-records", hostEpoch: "canonical-records-host", creationOperationId: "canonical-records-create",
    cwd, agentDir, sessionDir, sessionFile,
    projectTrusted: false, workerConfig: { tools: [] },
  });
  try {
    const records = (await instance.getHistoryPage(undefined, 200)).entries;
    assert.ok(records.length >= 10);
    assert.ok(records.every((record) => record.recordId === record.entryId));
    assert.deepEqual(records.slice(0, 4).map((record) => [record.kind, record.source, record.visibility]), [
      ["message", "user", "conversation"],
      ["message", "assistant", "conversation"],
      ["message", "tool", "conversation"],
      ["bash_execution", "runtime", "conversation"],
    ]);
    const assistant = records.find((record) => record.source === "assistant");
    assert.ok(assistant?.content.some((block) => block.type === "thinking" && block.text === "plan"));
    assert.ok(assistant?.content.some((block) => block.type === "tool_call" && block.toolCallId === "call-1"));
    const tool = records.find((record) => record.source === "tool");
    const toolResult = tool?.content.find((block) => block.type === "tool_result");
    assert.equal(toolResult?.type === "tool_result" ? toolResult.toolCallId : undefined, "call-1");
    assert.equal(toolResult?.type === "tool_result" ? toolResult.text : undefined, "file contents");
    assert.equal(toolResult?.type === "tool_result" ? toolResult.isError : undefined, false);
    assert.deepEqual(tool?.metadata, { status: "complete" });
    const visible = records.find((record) => record.customType === "visible-extension");
    assert.equal(visible?.kind, "custom_message");
    assert.equal(visible?.visibility, "conversation");
    assert.deepEqual(visible?.metadata, { decision: "keep" });
    assert.equal(records.find((record) => record.customType === "hidden-extension")?.visibility, "hidden");
    assert.equal(records.find((record) => record.customType === "extension-state")?.visibility, "metadata");
    assert.equal(records.find((record) => record.kind === "model_change")?.modelId, "model-2");
    assert.equal(records.find((record) => record.kind === "thinking_level_change")?.thinkingLevel, "high");
    assert.equal(records.find((record) => record.kind === "session_info")?.name, "Canonical records");
    assert.equal(records.find((record) => record.kind === "label")?.label, "checkpoint");
    const attachmentUser = records.find((record) => record.source === "user" && record.attachments !== undefined);
    assert.deepEqual(attachmentUser?.attachments, [attachment]);
    assert.deepEqual(attachmentUser?.content, [{ type: "text", text: "attachment question" }]);
    const imageUser = records.find((record) => record.source === "user" && record.attachments?.[0]?.fileId === imageAttachment.fileId);
    assert.deepEqual(imageUser?.attachments, [imageAttachment]);
    assert.deepEqual(imageUser?.content, [
      { type: "text", text: "image question" },
      {
        type: "image", mimeType: "image/png", contentRef: `image-${imageAttachment.sha256}`,
        fileId: imageAttachment.fileId,
      },
    ]);
    const attachmentTool = records.find((record) => record.toolName === "dock_attachment_resolve");
    assert.doesNotMatch(JSON.stringify(attachmentTool), /private\/host/u);
    const legacyShowImage = records.find((record) => record.toolName === "show_image");
    assert.match(JSON.stringify(legacyShowImage), /older session/u);
    assert.doesNotMatch(JSON.stringify(legacyShowImage), /private\/legacy-show|cHJpdmF0ZQ|"metadata"/u);

    const conversation = await instance.getConversationHistory(undefined, 50);
    for (const item of conversation.entries.filter(({ entry }) => entry.recordId === attachmentUser?.recordId || entry.recordId === attachmentTool?.recordId || entry.recordId === legacyShowImage?.recordId)) {
      const content = await instance.getConversationContent(item.contentRef);
      assert.doesNotMatch(JSON.stringify(content), /private\/host|private\/legacy-show|cHJpdmF0ZQ|alu_dock_attachments_v1/u);
    }
    const oldImage = conversation.entries.find(({ entry }) => entry.entryId === imageUser?.entryId);
    assert.ok(oldImage);
    const imageRef = oldImage.entry.content.find((block) => block.type === "image")?.contentRef;
    assert.ok(imageRef);
    const image = await instance.getConversationImage(imageRef);
    assert.equal(image.sha256, imageAttachment.sha256);
    assert.equal(image.sizeBytes, imageAttachment.sizeBytes);
    assert.equal(Buffer.from(image.data, "base64").toString("utf8"), "fixture-image-bytes");
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "later message" }], timestamp: 8 } as SessionMessage);
    await instance.reloadSession("stable-image-refresh");
    const refreshed = await instance.getConversationHistory(undefined, 50);
    const refreshedImage = refreshed.entries.find(({ entry }) => entry.entryId === oldImage.entry.entryId);
    assert.equal(refreshed.revision, conversation.revision, "resource reload does not replace the persisted branch");
    assert.equal(refreshedImage?.contentRef, oldImage.contentRef);
    assert.deepEqual(refreshedImage?.entry.content.find((block) => block.type === "image"), oldImage.entry.content.find((block) => block.type === "image"));
    assert.equal((await instance.newSession("replace-image-session")).cancelled, false);
    assert.notEqual((await instance.getConversationHistory()).revision, refreshed.revision);
    await assert.rejects(instance.getConversationContent(oldImage.contentRef));
    await assert.rejects(instance.getConversationImage(imageRef));
  } finally {
    await instance.disposeUnpublished();
  }
});

// #261: inspect must find the owner's original requirements after Pi compaction.
test("dock_inspect reads and pages through user messages from before compaction on the current branch", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-compacted-history-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(sessionDir)]);
  const manager = SessionManager.create(cwd, sessionDir);
  const original = "Keep the original requirements.";
  const first = manager.appendMessage({ role: "user", content: original, timestamp: 1 });
  manager.appendMessage({ role: "user", content: "A different branch", timestamp: 2 });
  manager.branch(first);
  const kept = manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "Recent progress" }],
    api: "openai-responses", provider: "fixture", model: "fixture", usage: ZERO_USAGE,
    stopReason: "stop", timestamp: 3,
  });
  manager.appendCompaction("Summary of the original requirements", kept, 100_000);
  manager.appendMessage({ role: "user", content: "Continue working", timestamp: 4 });
  const registry = new DockRegistry(async (input) => createPiInstance({
    ...input, cwd, agentDir, sessionDir,
    ...(input.key === "target" ? { sessionFile: manager.getSessionFile()! } : {}),
    projectTrusted: false, workerConfig: { tools: [] },
    workerEnvironment: isolatedProcessEnvironment(root, { PI_CODING_AGENT_DIR: agentDir, XDG_RUNTIME_DIR: join(root, "run") }),
  }));
  context.after(async () => {
    for (const snapshot of registry.list()) await registry.get(snapshot.id).disposeUnpublished();
    await rm(root, { recursive: true, force: true });
  });
  const source = await registry.create({ operationId: "source", cwd });
  const ensured = await registry.ensure({ operationId: "target", cwd, key: "target" });
  const target = registry.get(ensured.instance.id);
  await registry.configureDockTools(source.id, true, "enable-inspect");
  const recent = await registry.invokeDockTool(source.id, { type: "inspect", target: "target", types: ["user"], limit: 1 });
  if (recent.type !== "inspect") assert.fail("expected inspect result");
  assert.deepEqual(recent.result.conversation?.messages.map((message) => message.text), ["Continue working"]);
  assert.ok(recent.result.conversation?.hasEarlier, "compaction must not hide earlier user messages");
  const cursor = recent.result.conversation.nextCursor;
  assert.ok(cursor);
  const earlier = await registry.invokeDockTool(source.id, { type: "inspect", target: "target", types: ["user"], limit: 1, cursor });
  if (earlier.type !== "inspect") assert.fail("expected inspect result");
  assert.deepEqual(earlier.result.conversation?.messages.map((message) => message.text), [original]);
  assert.equal(earlier.result.conversation?.hasEarlier, false);
  const history = await target.getHistoryPage(undefined, 200);
  assert.deepEqual(history.entries.filter((entry) => entry.source === "user").map((entry) => entry.entryId), [first, manager.getLeafId()]);
  assert.ok(history.entries.some((entry) => entry.kind === "compaction_summary"));
});

test("one crashed Worker leaves a saved diagnostic while other work continues", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-dock-two-workers-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const incidentRoot = join(root, "incidents");
  const incidentStore = new WorkerIncidentStore(incidentRoot);
  const pids: number[] = [];
  const first = await createPiInstance({
    id: "worker-first", hostEpoch: "worker-host", creationOperationId: "create-first", name: "Windows migration",
    cwd: process.cwd(), agentDir: join(root, "agent-first"), sessionDir: join(root, "sessions-first"),
    projectTrusted: false, workerConfig: { tools: [] }, onWorkerSpawn: (pid) => pids.push(pid),
    workerIncidentRecorder: incidentStore.recorder("Windows worker"),
  });
  const second = await createPiInstance({
    id: "worker-second", hostEpoch: "worker-host", creationOperationId: "create-second",
    cwd: process.cwd(), agentDir: join(root, "agent-second"), sessionDir: join(root, "sessions-second"),
    projectTrusted: false, workerConfig: { tools: [] }, onWorkerSpawn: (pid) => pids.push(pid),
    workerIncidentRecorder: incidentStore.recorder("Windows worker"),
  });
  try {
    assert.equal(pids.length, 2);
    assert.notEqual(pids[0], pids[1]);
    if (process.platform === "linux") {
      assert.equal(await readlink(`/proc/${pids[0]}/cwd`), process.cwd());
      assert.equal(await readlink(`/proc/${pids[1]}/cwd`), process.cwd());
    }
    assert.equal(first.snapshot().lifecycle, "active");
    assert.equal(second.snapshot().lifecycle, "active");
    process.kill(pids[0]!, "SIGKILL");
    for (let attempt = 0; attempt < 100 && first.snapshot().lifecycle !== "runtime_error"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(first.snapshot().lifecycle, "runtime_error");
    assert.equal(first.snapshot().runtimeGeneration, 1);
    // Worker loss used to offer Continue for a new Work with no file to open.
    assert.equal(first.snapshot().reopenable, false);
    assert.equal(first.snapshot().interruption?.reason, "replacement_failed");
    const incidents = await new WorkerIncidentStore(incidentRoot).list();
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.instanceId, "worker-first");
    assert.equal(incidents[0]?.workName, "Windows migration");
    assert.equal(incidents[0]?.machineName, "Windows worker");
    assert.match(incidents[0]?.cause ?? "", /Worker exited/u);
    assert.equal(second.snapshot().lifecycle, "active");
    assert.equal(second.snapshot().execution, "idle");
    await second.disposeUnpublished();
    assert.equal(processExists(pids[1]!), false, "graceful Host disposal must reap the worker");
    assert.equal((await new WorkerIncidentStore(incidentRoot).list()).length, 1, "normal recovery work must not create or remove crash evidence");
  } finally {
    await Promise.allSettled([first.disposeUnpublished(), second.disposeUnpublished()]);
  }
});

test("session switch commits the target trust with its cwd; cancellation keeps the current project's resources", async (context) => {
  if (process.platform !== "linux") { context.skip("/proc cwd proof requires Linux"); return; }
  const root = await mkdtemp(join(tmpdir(), "alu-dock-worker-cwd-"));
  const cwdA = join(root, "project-a");
  const cwdB = join(root, "project-b");
  await mkdir(cwdA, { recursive: true });
  await mkdir(cwdB, { recursive: true });
  await mkdir(join(root, "target-sessions"), { recursive: true });
  const sourceAgentDir = join(root, "source-agent");
  const cwdProbe = join(root, "extension-factory-cwd.txt");
  const cancelledTarget = SessionManager.create(cwdA, join(root, "target-sessions"));
  cancelledTarget.appendMessage({ role: "user", content: "Cancelled target", timestamp: 1 });
  cancelledTarget.appendMessage({ role: "assistant", content: [{ type: "text", text: "Saved answer" }], api: "openai-completions",
    provider: "offline", model: "fixture", stopReason: "stop", timestamp: 2, usage: ZERO_USAGE });
  const projectExtension = join(cwdA, ".pi/extensions/project.ts");
  await Promise.all([join(sourceAgentDir, "extensions"), join(cwdA, ".pi/extensions"), join(cwdB, ".pi/extensions")]
    .map((path) => mkdir(path, { recursive: true })));
  await writeFile(projectExtension, 'export default function (pi) { pi.registerCommand("project-marker", { handler: async () => {} }); }');
  await writeFile(join(cwdB, ".pi/extensions/project.ts"), await readFile(projectExtension));
  await writeFile(join(sourceAgentDir, "extensions", "cwd-probe.ts"), `
import { appendFileSync } from "node:fs";
export default function (pi) {
  appendFileSync(${JSON.stringify(cwdProbe)}, process.cwd() + "\\n");
  pi.on("session_before_switch", (event) => {
    if (event.targetSessionFile === ${JSON.stringify(cancelledTarget.getSessionFile())}) return { cancel: true };
  });
}
`, "utf8");
  context.after(() => rm(root, { recursive: true, force: true }));

  const target = SessionManager.create(cwdB, join(root, "target-sessions"));
  type SessionMessage = Parameters<SessionManager["appendMessage"]>[0];
  target.appendMessage({ role: "user", content: [{ type: "text", text: "cross-project target" }], timestamp: Date.now() } as SessionMessage);
  target.appendMessage({
    role: "assistant", content: [{ type: "text", text: "target answer" }], api: "openai-responses",
    provider: "openai", model: "fixture", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } as SessionMessage);
  const targetFile = target.getSessionFile();
  assert.ok(targetFile);
  const targetHeader = JSON.parse((await readFile(targetFile!, "utf8")).split("\n", 1)[0]!) as { cwd?: string };
  assert.equal(targetHeader.cwd, cwdB);

  let sourcePid = 0;
  const store = new FileCatalogStore(join(root, "state/catalog.json"));
  const registry = new DockRegistry((input) => createPiInstance({
    ...input, agentDir: sourceAgentDir, sessionDir: join(root, "source-sessions"), workerConfig: { tools: [] },
    workerEnvironment: isolatedProcessEnvironment(join(root, "home"), { PI_CODING_AGENT_DIR: sourceAgentDir }),
    onWorkerSpawn: (pid) => { sourcePid = pid; },
  }), undefined, { catalogStore: store, trustPreflight: createPiProjectTrustCoordinator(sourceAgentDir),
    reopenTargetResolver: { resolve: resolvePiReopenTarget } });
  const host = new DockHost({ socketPath: join(root, "dock.sock"), registry, initialize: () => registry.initializeCatalog() });
  await host.start();
  const client = new DockClient({ socketPath: host.socketPath });
  try {
    const challengeId = await requireTrust(() => client.create(cwdA, undefined, "source-create"));
    const source = await client.create(cwdA, undefined, "source-create", { challengeId, decision: "trust_once" });
    assert.equal(await readlink(`/proc/${sourcePid}/cwd`), cwdA);
    assert.deepEqual((await readFile(cwdProbe, "utf8")).trim().split("\n"), [cwdA]);
    const cancelChallenge = await requireTrust(() => client.switchSession(source.id, cancelledTarget.getSessionFile()!, "cancel-switch"));
    assert.equal((await client.switchSession(source.id, cancelledTarget.getSessionFile()!, "cancel-switch",
      { challengeId: cancelChallenge, decision: "deny_once" })).cancelled, true);
    assert.equal((await client.status(source.id)).cwd, cwdA);
    assert.equal((await store.load())!.instances[0]!.projectTrusted, true);
    // A cancelled same-project denial used to poison Pi's trust map: the next /new lost project resources.
    await client.newSession(source.id, undefined, "new-after-cancel");
    assert.equal((await client.resources(source.id)).resources.some((item) => item.path === projectExtension), true);
    const switchChallenge = await requireTrust(() => client.switchSession(source.id, targetFile!, "cwd-switch"));
    assert.equal((await client.switchSession(source.id, targetFile!, "cwd-switch",
      { challengeId: switchChallenge, decision: "deny_once" })).cancelled, false);
    assert.equal(await readlink(`/proc/${sourcePid}/cwd`), cwdB);
    assert.equal((await client.status(source.id)).cwd, cwdB);
    const committed = (await store.load())!.instances[0]!;
    assert.equal(committed.cwd, cwdB);
    assert.equal(committed.projectTrusted, false, "the replacement must persist its decision before any later operation");
    assert.equal(committed.sessionFile, targetFile);
    assert.equal((await client.resources(source.id)).resources.some((item) => item.path === join(cwdB, ".pi/extensions/project.ts")), false);
    assert.deepEqual(
      (await readFile(cwdProbe, "utf8")).trim().split("\n"),
      [cwdA, cwdA, cwdB],
      "replacement extension factories must observe the target cwd during construction",
    );
  } finally {
    client.closeActiveConnections();
    await host.stop();
  }
});

test("accepted abort may outlive its old control deadline without killing a healthy Worker (July 28 incident)", async () => {
  let workerPid = 0;
  const instance = await createPiInstance({
    id: "slow-abort", hostEpoch: "slow-abort-host", creationOperationId: "slow-abort-create",
    cwd: process.cwd(), agentDir: join(tmpdir(), "slow-abort-agent"), projectTrusted: false,
    workerEntry: fileURLToPath(new URL("./fixtures/slow-abort-pi-worker.js", import.meta.url)),
    workerTimeouts: { controlMs: 30, termMs: 200 },
    onWorkerSpawn: (pid) => { workerPid = pid; },
  });
  try {
    const startedAt = Date.now();
    await instance.abort("slow-abort-operation");

    assert.ok(Date.now() - startedAt >= 100, "the fixture must exceed the former control deadline");
    assert.equal(instance.snapshot().lifecycle, "active");
    assert.equal(processExists(workerPid), true);
    assert.ok((await instance.getSettings()).length > 0, "the Worker transport must remain reusable after abort");
  } finally {
    await instance.disposeUnpublished();
  }
  assert.equal(processExists(workerPid), false);
});

test("accepted Worker mutation loss is effect_unknown only after process reap and is never replayed", async () => {
  let workerPid = 0;
  const instance = await createPiInstance({
    id: "accepted-loss", hostEpoch: "accepted-loss-host", creationOperationId: "accepted-loss-create",
    cwd: process.cwd(), agentDir: join(tmpdir(), "accepted-loss-agent"), projectTrusted: false,
    workerEntry: fileURLToPath(new URL("./fixtures/hanging-pi-worker.js", import.meta.url)),
    workerTimeouts: { mutationMs: 100, termMs: 200 },
    onWorkerSpawn: (pid) => { workerPid = pid; },
  });
  try {
    await assert.rejects(
      instance.setActiveTools(["read"], "accepted-worker-operation"),
      (error: unknown) => error instanceof RuntimeEffectUnknownError && error.operationId === "accepted-worker-operation",
    );
    assert.equal(processExists(workerPid), false, "effect_unknown must not settle before the old Worker owner is reaped");
    assert.equal(instance.snapshot().lifecycle, "runtime_error");
    assert.equal(instance.snapshot().interruption?.reason, "replacement_failed");
    assert.equal(instance.snapshot().runtimeGeneration, 1);
  } finally {
    await instance.disposeUnpublished();
  }
});

test("malformed success after Worker mutation acceptance remains effect_unknown until reap", async () => {
  let workerPid = 0;
  const instance = await createPiInstance({
    id: "malformed-accepted", hostEpoch: "malformed-host", creationOperationId: "malformed-create",
    cwd: process.cwd(), agentDir: join(tmpdir(), "malformed-accepted-agent"), projectTrusted: false,
    workerEntry: fileURLToPath(new URL("./fixtures/hanging-pi-worker.js", import.meta.url)),
    workerTimeouts: { mutationMs: 1_000, termMs: 200 },
    onWorkerSpawn: (pid) => { workerPid = pid; },
  });
  try {
    await assert.rejects(
      instance.updateSetting({ key: "autoCompaction", value: true }, "malformed-setting-operation"),
      (error: unknown) => error instanceof RuntimeEffectUnknownError && error.operationId === "malformed-setting-operation",
    );
    assert.equal(processExists(workerPid), false, "accepted malformed success must settle only after Worker reap");
    assert.equal(instance.snapshot().lifecycle, "runtime_error");
  } finally {
    await instance.disposeUnpublished();
  }
});

test("stuck extension disposal is bounded, reaps the process tree, and self-terminates after Host IPC loss", async (context) => {
  // 2026-10-31 cloud validation: PID 1 retained dead descendants as zombies.
  // Work must report runtime loss once no descendant can execute, even when
  // those dead processes await reaping; living SIGTERM-resistant children must
  // still be killed before cleanup succeeds.
  if (process.platform !== "linux") { context.skip("process-group proof requires Linux"); return; }
  const root = await mkdtemp(join(tmpdir(), "alu-dock-worker-reap-"));
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const descendantFile = join(root, "descendant.pid");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const descendantScript = `
process.title = "worker ) child";
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
require('node:fs').writeFileSync(${JSON.stringify(descendantFile)}, String(process.pid));
`;
  await writeFile(join(agentDir, "extensions", "stuck-dispose.ts"), `
import { spawn } from "node:child_process";
export default function (pi) {
  pi.on("session_start", () => {
    spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}], { stdio: "ignore" });
  });
  pi.on("session_shutdown", () => new Promise(() => {}));
}
`, "utf8");
  context.after(() => rm(root, { recursive: true, force: true }));

  let workerPid = 0;
  const instance = await createPiInstance({
    id: "worker-reap", hostEpoch: "worker-reap-host", creationOperationId: "create-reap",
    cwd: process.cwd(), agentDir, sessionDir, projectTrusted: true, workerConfig: { tools: [] },
    workerTimeouts: { controlMs: 200, gracefulShutdownMs: 200, termMs: 300 },
    onWorkerSpawn: (pid) => { workerPid = pid; },
  });
  context.after(() => instance.disposeUnpublished().catch(() => {}));
  const descendantPid = await waitForPidFile(descendantFile);
  assert.equal(await descendantCanRun(descendantPid), true);
  process.kill(workerPid, "SIGKILL");
  for (let attempt = 0; attempt < 200 && instance.snapshot().lifecycle !== "runtime_error"; attempt += 1) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  assert.equal(instance.snapshot().lifecycle, "runtime_error");
  assert.equal(processExists(workerPid), false);
  assert.equal(await descendantCanRun(descendantPid), false, "unexpected Worker exit must terminate extension descendants before runtime_lost");

  await rm(descendantFile, { force: true });
  let disposeWorkerPid = 0;
  const disposeInstance = await createPiInstance({
    id: "worker-dispose", hostEpoch: "worker-reap-host", creationOperationId: "create-dispose",
    cwd: process.cwd(), agentDir, sessionDir: join(root, "dispose-sessions"), projectTrusted: true, workerConfig: { tools: [] },
    workerTimeouts: { controlMs: 200, gracefulShutdownMs: 200, termMs: 300 },
    onWorkerSpawn: (pid) => { disposeWorkerPid = pid; },
  });
  context.after(() => disposeInstance.disposeUnpublished().catch(() => {}));
  const disposeDescendantPid = await waitForPidFile(descendantFile);
  assert.equal(await descendantCanRun(disposeDescendantPid), true);
  const startedAt = Date.now();
  await disposeInstance.disposeUnpublished();
  assert.ok(Date.now() - startedAt < 2_500, "stuck disposal must be bounded by supervisor deadlines");
  assert.equal(processExists(disposeWorkerPid), false);
  assert.equal(await descendantCanRun(disposeDescendantPid), false, "Worker process-group termination must SIGKILL descendants that ignore SIGTERM");

  await rm(descendantFile, { force: true });
  const orphanIdentity: WorkerIdentity = { hostEpoch: "orphan-host", instanceId: "orphan-instance", runtimeGeneration: 1, workerIncarnation: "orphan-incarnation" };
  const orphan = new WorkerProcess({
    identity: orphanIdentity,
    launch: piWorkerLaunch(
      { mode: "coding", cwd: process.cwd(), agentDir, sessionDir: join(root, "orphan-sessions"), projectTrusted: true, workerConfig: { tools: [] } },
      isolatedProcessEnvironment(root, { PI_CODING_AGENT_DIR: agentDir }),
    ),
  });
  const orphanReceiver = new WorkerFrameReceiver(() => true);
  const orphanSender = new OrderedWorkerSender(orphanIdentity, (message, callback) => orphan.child.send(message, callback));
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("orphan worker did not start")), 10_000);
    orphan.child.on("message", (raw) => {
      try {
        const envelope = orphanReceiver.accept(raw);
        if (envelope?.kind === "call" && envelope.capability === "dock.identity") {
          void orphanSender.sendEnvelope({ kind: "response", callId: envelope.callId, ok: true, result: { identity: orphanIdentity, capabilities: ["dock.identity"] } }).catch(rejectReady);
        }
        if (envelope?.kind === "ready") { clearTimeout(timer); resolveReady(); }
      } catch (error) { clearTimeout(timer); rejectReady(error); }
    });
    orphan.child.once("error", rejectReady);
  });
  context.after(() => orphan.terminate().catch(() => {}));
  const orphanPid = orphan.child.pid!;
  const orphanDescendantPid = await waitForPidFile(descendantFile);
  assert.equal(await descendantCanRun(orphanDescendantPid), true);
  orphan.child.disconnect();
  for (let attempt = 0; attempt < 100 && processExists(orphanPid); attempt += 1) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  assert.equal(processExists(orphanPid), false, "detached Worker must self-terminate when Host IPC disappears");
  assert.equal(await descendantCanRun(orphanDescendantPid), false, "Host-loss watchdog must terminate extension descendants");
});

async function descendantCanRun(pid: number): Promise<boolean> {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const state = /^State:\s+(\S)/mu.exec(status)?.[1];
    assert.ok(state, "Linux must report the extension descendant's state");
    return state !== "Z" && state !== "X";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function waitForPidFile(path: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const pid = Number.parseInt(await readFile(path, "utf8"), 10);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch {}
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error("extension descendant PID was not published");
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

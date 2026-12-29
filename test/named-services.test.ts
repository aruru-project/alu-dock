import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { DockClient } from "../src/control/dock-client.js";
import { DockHost } from "../src/control/dock-host.js";
import { DockRegistry } from "../src/control/dock-registry.js";
import { parseControlRequest } from "../src/control/protocol.js";

test("Main lists a configured service while it is down and relays binary traffic when it comes online", async context => {
  const root = await mkdtemp(join(tmpdir(), "dock-svc-"));
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\" + basename(root) : join(root, "dock.sock");
  const servicesFile = join(root, "services.json");
  const registry = new DockRegistry(async () => assert.fail("Opening a service does not need a Work"));
  const host = new DockHost({ socketPath, registry, servicesFile });
  const client = new DockClient({ socketPath });
  const greeting = Buffer.from([0xff, 0x0a, 0x00, 0xc3]);
  const app = createServer({ allowHalfOpen: true });
  app.once("connection", socket => {
    socket.write(greeting);
    socket.pipe(socket);
  });
  context.after(async () => {
    client.closeActiveConnections();
    await host.stop();
    app.close();
    await rm(root, { recursive: true, force: true });
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>(resolve => app.close(() => resolve()));
  await writeFile(servicesFile, JSON.stringify({ voice: address.port, typo: 65536, "语音 beta": address.port }));
  await host.start();
  assert.deepEqual(await client.services(), { services: ["voice", "语音 beta"] });
  await assert.rejects(client.openService("missing"), { code: "service_not_found" });
  await assert.rejects(client.openService("voice"), { code: "service_unavailable" });

  app.listen(address.port, "127.0.0.1");
  await once(app, "listening");
  const stream = await client.openService("voice");
  const audio = Buffer.alloc(1_200_000, Buffer.from([0x00, 0x0a, 0xff, 0x7b]));
  stream.write(audio);
  const bytes: Buffer[] = [];
  let received = 0;
  for await (const chunk of stream) {
    bytes.push(chunk);
    received += chunk.length;
    if (received >= greeting.length + audio.length) break;
  }
  assert.ok(Buffer.concat(bytes).equals(Buffer.concat([greeting, audio])));

  await context.test("a slow service can finish sending and still receive the client's entire reply", {
    skip: process.platform === "win32" && "Windows named pipes do not signal a one-way EOF",
  }, async () => {
    const connection = once(app, "connection");
    const download = await client.openService("语音 beta");
    download.allowHalfOpen = true;
    const [sender] = await connection;
    sender.end(greeting);
    assert.ok((await buffer(download)).equals(greeting));
    // Closing the client used to discard the queued tail of this reply before the service read it.
    const reply = Buffer.alloc(4_266_240, 0x1a);
    download.write(reply);
    download.end("saved");
    await delay(50);
    assert.ok((await buffer(sender)).equals(Buffer.concat([reply, Buffer.from("saved")])));
  });
  assert.equal((await client.hostInfo()).state, "ready");
});

test("only the Host configuration, never a client request, chooses the destination", () => {
  const request = { kind: "request", version: 2, requestId: "open", type: "service.open" };
  assert.throws(() => parseControlRequest({ ...request, params: { name: "voice", port: 2222 } }), { code: "invalid_request" });
});

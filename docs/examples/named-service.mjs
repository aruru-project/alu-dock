// 仓库根目录：npm run build && node docs/examples/named-service.mjs
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { DockClient, DockHost, DockRegistry } from "../../dist/src/index.js";

// 服务端只懂 WebSocket。用空闲端口演示，实际部署时为服务选一个固定端口。
function startVoiceDemo() {
  const app = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws" });
  app.on("connection", peer => {
    peer.on("error", console.error);
    peer.on("message", (data, binary) => peer.send(data, { binary }));
  });
  return app;
}

// 客户端只知道服务名和自己的业务协议，不知道端口。
async function sendAudio(dock) {
  const tunnel = await dock.openService("voice-demo");
  const ws = new WebSocket("ws://localhost/ws", { createConnection: () => tunnel });
  await once(ws, "open");
  const frame = Buffer.alloc(1280); // 40 ms 静音，16 kHz、单声道、PCM16
  const reply = once(ws, "message");
  ws.send(frame);
  const [data, binary] = await reply;
  if (!binary || !frame.equals(data)) throw new Error("收到的音频帧与发送的不同");
  console.log(`原样收到 ${data.length} 字节音频`);
  ws.close();
  await once(ws, "close");
}

// 仅用于独立演示的临时 Main。接入已有 Main 时不需要下面的启动和清理代码。
const root = await mkdtemp(join(tmpdir(), "dock-demo-"));
const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\" + basename(root) : join(root, "dock.sock");
const servicesFile = join(root, "services.json");
const registry = new DockRegistry(async () => { throw new Error("示例不创建 Work"); });
const host = new DockHost({ socketPath, servicesFile, registry });
const dock = new DockClient({ socketPath });
const app = startVoiceDemo();
try {
  await once(app, "listening");
  await writeFile(servicesFile, JSON.stringify({ "voice-demo": app.address().port }));
  await host.start();
  console.log("已注册：", (await dock.services()).services);
  await sendAudio(dock);
} finally {
  dock.closeActiveConnections();
  for (const peer of app.clients) peer.terminate();
  app.close();
  await host.stop();
  await rm(root, { recursive: true, force: true });
}

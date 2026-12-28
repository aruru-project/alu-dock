import { readFile, stat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";

import { encodeJsonLine } from "./json-lines.js";
import { MAX_COLLECTION, MAX_CONTROL_LINE_BYTES, parseServiceName, type ControlResponse } from "./protocol.js";

/** Main reads the owner's name → loopback TCP port table once. Discovery never contacts a service. */
export async function readNamedServices(path: string): Promise<ReadonlyMap<string, number>> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_CONTROL_LINE_BYTES) throw new Error("Expected a small configuration file");
    const config: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Expected a service map");
    const services = new Map<string, number>();
    for (const [name, port] of Object.entries(config)) {
      if (services.size >= MAX_COLLECTION || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid service entry");
      services.set(parseServiceName(name), port);
    }
    return services;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Alu Dock: 未加载扩展服务。请检查 ${path} 的读取权限、服务名和端口号，下次启动 Main 时会重新读取。`);
    }
    return new Map();
  }
}

/** The successful response is the last Dock record. After that, even errors belong to the app. */
export function relayNamedService(client: Socket, port: number, ready: ControlResponse, unavailable: () => void): void {
  // Each pipe forwards EOF in just one direction. Either peer can still owe a reply.
  client.allowHalfOpen = true;
  const service = createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
  let connected = false;
  client.once("close", () => service.destroy());
  service.once("error", () => {
    if (connected) client.destroy();
    else unavailable();
  });
  service.once("connect", () => {
    if (client.destroyed || client.writableEnded) { service.destroy(); return; }
    connected = true;
    client.write(encodeJsonLine(ready));
    service.pipe(client);
  });
  client.pipe(service);
}

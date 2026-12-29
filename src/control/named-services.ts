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
    const entries = Object.entries(config);
    if (entries.length > MAX_COLLECTION) throw new Error("Too many services");
    const services = new Map<string, number>();
    let firstProblem: string | undefined;
    for (const [name, port] of entries) {
      try { parseServiceName(name); }
      catch { firstProblem ??= "请检查是否有空白或过长的服务名"; continue; }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        firstProblem ??= `请检查 ${JSON.stringify(name)} 的端口号，应为 1–65535 的整数`;
        continue;
      }
      services.set(name, port);
    }
    if (firstProblem) console.warn(`Alu Dock: 已跳过 ${path} 中 ${entries.length - services.size} 个无效的扩展服务。${firstProblem}，改好后下次启动 Main 时生效。`);
    return services;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Alu Dock: 未加载扩展服务。请检查 ${path} 的读取权限、JSON 格式、文件大小和服务数量，下次启动 Main 时会重新读取。`);
    }
    return new Map();
  }
}

/** The successful response is the last Dock record. After that, even errors belong to the app. */
export function relayNamedService(client: Socket, port: number, ready: ControlResponse, unavailable: () => void): Socket {
  // Each pipe forwards EOF in just one direction. Either peer can still owe a reply.
  client.allowHalfOpen = true;
  const service = createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
  let connected = false;
  client.once("close", hadError => {
    // On a clean two-way EOF the final write to a slow service may still be queued.
    if (hadError || !client.readableEnded || !client.writableFinished) service.destroy();
  });
  service.once("error", () => {
    if (connected) client.destroy();
    else unavailable();
  });
  service.once("connect", () => {
    if (client.destroyed || client.writableEnded) { service.destroy(); return; }
    connected = true;
    client.write(encodeJsonLine(ready));
    service.pipe(client);
    client.pipe(service);
  });
  return service;
}

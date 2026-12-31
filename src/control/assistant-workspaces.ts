import { realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { DEFAULT_ASSISTANT_KEY } from "../core/assistant.js";
import { isNativeAbsoluteLocalPath } from "../core/local-path.js";
import type { InstanceSnapshot } from "../core/instance-dto.js";
import { type ControlRequest, type EnsureResult, ProtocolValidationError } from "./protocol.js";

/** Main's persona and notes live beside its catalog, not in the default chat workspace. */
export function assistantStateDirectory(catalogPath: string): string {
  return join(dirname(catalogPath), "assistant");
}

export async function checkIndependentWorkspace(cwd: string, home: string, catalogPath?: string): Promise<void> {
  const reserved = [home];
  if (catalogPath) reserved.push(assistantStateDirectory(catalogPath));
  for (const path of reserved) {
    const original = await realpath(path).catch(() => resolve(path));
    if (relative(original, cwd) === "") {
      throw new ProtocolValidationError("invalid_request", "这是默认助手正在使用的目录。请为新助手准备单独的目录。");
    }
  }
}

/** Both the native and machine directories may find the existing key first. An ordinary
 * ensure keeps its original key-only semantics, but must never hand a caller an assistant. */
export async function existingKeyOwner(
  input: Extract<ControlRequest, { type: "instance.ensure" }>["params"], owner: InstanceSnapshot,
): Promise<EnsureResult> {
  if (input.assistant || owner.assistant) {
    if (!input.assistant || !owner.assistant || owner.assistantKey !== input.key || owner.hostId !== undefined) {
      throw new ProtocolValidationError("invalid_request", "这个标签已被其他 Work 使用。请换一个标签，或从工作列表打开原来的 Work。");
    }
    // A temporarily unavailable workspace can still be found at its registered address.
    const cwd = isNativeAbsoluteLocalPath(input.cwd) ? await realpath(input.cwd).catch(() => resolve(input.cwd)) : undefined;
    if (!cwd || relative(owner.cwd, cwd) !== "") {
      throw new ProtocolValidationError("invalid_request", "这个助手已注册在别的目录。请使用原目录，或换一个标签。");
    }
  }
  return { created: false, instance: owner };
}

/** One retry loop per assistant. A missing workspace must not delay or restart another Work. */
export class AssistantRecovery {
  private readonly attempts = new Map<string, { timer?: NodeJS.Timeout; running?: Promise<void>; delay: number }>();
  private enabled = false;

  constructor(private readonly open: (key: string) => Promise<void>) {}

  get active(): boolean { return this.enabled; }

  start(registered: readonly string[]): void {
    this.enabled = true;
    this.schedule(DEFAULT_ASSISTANT_KEY, 0);
    for (const key of registered) this.schedule(key, 0);
  }

  async stop(): Promise<void> {
    this.enabled = false;
    const attempts = [...this.attempts.values()];
    for (const attempt of attempts) clearTimeout(attempt.timer);
    this.attempts.clear();
    await Promise.allSettled(attempts.map(attempt => attempt.running));
  }

  schedule(key: string, delay = 1_000): void {
    if (!this.enabled) return;
    const attempt = this.attempt(key);
    if (attempt.timer) return;
    attempt.timer = setTimeout(() => {
      attempt.timer = undefined;
      void this.recover(key).catch(() => {});
    }, delay);
    attempt.timer.unref();
  }

  recover(key: string): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const attempt = this.attempt(key);
    if (attempt.running) return attempt.running;
    clearTimeout(attempt.timer);
    attempt.timer = undefined;
    attempt.running = this.open(key).then(() => { attempt.delay = 1_000; }, (error: unknown) => {
      process.stderr.write(`Alu Dock: 常驻助手「${key}」暂时没能重新打开，稍后会再试；其他 Work 不受影响。${error instanceof Error ? error.message : String(error)}\n`);
      this.schedule(key, attempt.delay);
      attempt.delay = Math.min(attempt.delay * 2, 30_000);
      throw error;
    }).finally(() => { attempt.running = undefined; });
    return attempt.running;
  }

  private attempt(key: string) {
    if (!this.attempts.has(key)) this.attempts.set(key, { delay: 1_000 });
    return this.attempts.get(key)!;
  }
}

import { realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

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

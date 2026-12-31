import { open, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";

import { MAX_ASSISTANT_DOCUMENT_BYTES, parseAssistantWorkspaceOptions, type AssistantWorkspaceOptions } from "../core/assistant.js";
import { ResourceContentError } from "../core/resource-content.js";
import { fileBytes } from "../core/source-file.js";

/** The Host passes the canonical directory. A live Worker and the shared service
 * can outlast a rename; neither should follow that name into another profile. */
export async function registeredWorkspaceMatches(cwd: string): Promise<boolean> {
  const current = await realpath(cwd).catch(() => undefined);
  return current !== undefined && relative(cwd, current) === "";
}

export const WORKSPACE_CHANGED = "助手的工作目录已丢失或指向别处。请恢复原目录后重新加载。";

/** A bad file in a registered directory must not exhaust the shared service. */
export async function readWorkspaceText(path: string): Promise<string | undefined> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.size > MAX_ASSISTANT_DOCUMENT_BYTES) {
    throw new ResourceContentError(`无法读取助手配置。请检查 ${path} 是不超过 ${MAX_ASSISTANT_DOCUMENT_BYTES / 1024} KB 的普通文件。`);
  }
  const file = await open(path, "r");
  try {
    const bytes: Buffer[] = [];
    for await (const part of fileBytes(file, { sizeBytes: info.size })) bytes.push(part);
    return Buffer.concat(bytes).toString("utf8");
  } finally { await file.close(); }
}

/** The initial model is only a default. A later selection belongs to the conversation. */
export async function readAssistantWorkspace(cwd: string): Promise<AssistantWorkspaceOptions> {
  const path = join(cwd, "assistant.json");
  try {
    const text = await readWorkspaceText(path);
    return text === undefined ? {} : parseAssistantWorkspaceOptions(JSON.parse(text));
  } catch {
    // Never echo file contents, including values quoted by JSON.parse.
    throw new ResourceContentError(`无法读取 ${path}。请检查助手的起始模型（model）、回复长度（maxReplyTokens）和滚动整理设置（handoff），再试一次。`);
  }
}

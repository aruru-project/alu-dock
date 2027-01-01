import { lstatSync, realpathSync } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { ASSISTANT_DOCK_NOTE, ASSISTANT_STATUS_NOTE, type FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";

import { PENDING_RECORDINGS, REMINDERS_STATE_TYPE, WORKS_STATE_TYPE } from "../assistant-agent/session-records.js";
import { isNativeAbsoluteLocalPath } from "../core/local-path.js";

const MAX_SESSION_HEADER_BYTES = 64 * 1024;

/** A file the Host can open this conversation from again: a real file of this user, not a link. */
export function isDurableSessionFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    const getuid = process.getuid;
    const owned = typeof getuid === "function" ? info.uid === getuid() : process.platform === "win32";
    return info.isFile() && !info.isSymbolicLink() && relative(realpathSync(path), resolve(path)) === "" && owned;
  } catch {
    return false;
  }
}

/** Trust preflight probe: bounded plain JSONL header reading, no Pi construction. */
export async function resolvePiReopenTarget(sessionFile: string): Promise<{ cwd: string }> {
  if (!isNativeAbsoluteLocalPath(sessionFile)) throw new Error("Pi session file is not an absolute path on this Host");
  const path = resolve(sessionFile);
  const before = await validateOwnedSessionPath(path);
  const handle = await open(path, "r");
  let line: string;
  try {
    const buffer = Buffer.allocUnsafe(MAX_SESSION_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline < 0) throw new Error(`Pi session header exceeds ${MAX_SESSION_HEADER_BYTES} bytes: ${path}`);
    line = buffer.subarray(0, newline).toString("utf8");
  } finally { await handle.close(); }
  await assertSessionPathUnchanged(path, before);
  let header: unknown;
  try { header = JSON.parse(line); } catch { throw new Error(`Pi session header is invalid JSON: ${path}`); }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error(`Pi session header is invalid: ${path}`);
  const value = header as Record<string, unknown>;
  if (value.type !== "session" || typeof value.cwd !== "string" || !isAbsolute(value.cwd) || value.cwd.length > 16_384) {
    throw new Error(`Pi session header has no bounded absolute working directory: ${path}`);
  }
  return { cwd: await realpath(resolve(value.cwd)) };
}

/** The same conversation may also exist as an older saved file, outside the live catalog.
 * Test the assistant's own session entries, not text, a guessed directory or a display name. */
export function checkDelegatedConversation(entries: readonly FileEntry[]): void {
  for (const entry of entries) {
    const message = entry.type === "message" ? entry.message : undefined;
    const type = entry.type === "custom_message" ? entry.customType : message?.role === "custom" ? message.customType : undefined;
    if (type === ASSISTANT_STATUS_NOTE || type === ASSISTANT_DOCK_NOTE
      || (entry.type === "custom" && [WORKS_STATE_TYPE, REMINDERS_STATE_TYPE, PENDING_RECORDINGS].includes(entry.customType))) {
      throw new Error("The assistant's private conversation cannot be copied to a child Work. Put what it needs into its task.");
    }
  }
}

/** Child-side SessionManager construction, called only after Host trust. */
export async function openValidatedPiSession(
  path: string,
  sessionDir?: string,
  cwdOverride?: string,
  fork = false,
): Promise<{ cwd: string; manager: SessionManager }> {
  if (!isNativeAbsoluteLocalPath(path)) throw new Error("Pi session file is not an absolute path on this Host");
  const before = await validateOwnedSessionPath(path);
  const manager = fork && cwdOverride !== undefined
    ? SessionManager.forkFrom(path, cwdOverride, sessionDir, { validateSource: checkDelegatedConversation })
    : SessionManager.open(path, sessionDir, cwdOverride);
  await assertSessionPathUnchanged(path, before);
  const cwd = manager.getHeader()?.cwd;
  if (!cwd || !isAbsolute(cwd)) throw new Error(`Pi session header has no absolute working directory: ${path}`);
  return { cwd: await realpath(resolve(cwd)), manager };
}

async function validateOwnedSessionPath(path: string): Promise<Awaited<ReturnType<typeof lstat>>> {
  const canonicalPath = await realpath(path).catch(() => undefined);
  if (canonicalPath === undefined || relative(canonicalPath, path) !== "") throw new Error(`Pi session file is not a real non-symlink path: ${path}`);
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink()) throw new Error(`Pi session file is not a regular file: ${path}`);
  const getuid = process.getuid;
  if (typeof getuid === "function" && info.uid !== getuid()) throw new Error(`Pi session file is not owned by the current user: ${path}`);
  if (typeof getuid !== "function" && process.platform !== "win32") throw new Error(`Pi session file ownership cannot be verified: ${path}`);
  return info;
}
async function assertSessionPathUnchanged(path: string, before: Awaited<ReturnType<typeof lstat>>): Promise<void> {
  const after = await lstat(path).catch(() => undefined);
  if (!after?.isFile() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino || after.uid !== before.uid) {
    throw new Error(`Pi session file changed while opening: ${path}`);
  }
}

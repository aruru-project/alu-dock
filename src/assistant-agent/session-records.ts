import { SessionManager } from "@earendil-works/pi-coding-agent";

import { DEFAULT_ASSISTANT_KEY } from "../core/assistant.js";
import { ResourceContentError } from "../core/resource-content.js";

/** Private assistant entries. Even a conversation with no messages can already contain them. */
export const ASSISTANT_SOURCE = "assistant-source";
export const WORKS_STATE_TYPE = "assistant-works";
export const REMINDERS_STATE_TYPE = "assistant-reminders";
export const PENDING_RECORDINGS = "assistant-pending-recordings";

/** A session ID has one source in shared history, even before the first successful sync.
 * This note grants no privileges. Ordinary Resume never checks it. Old conversations
 * have no label and remain usable by Main's default assistant, including pre-#667 files. */
export function assistantSession(
  cwd: string, sessionDir: string | undefined, key: string,
  options: { file?: string; parentSession?: string },
): SessionManager {
  if (options.file === undefined) {
    const session = SessionManager.create(cwd, sessionDir, { parentSession: options.parentSession });
    if (key !== DEFAULT_ASSISTANT_KEY) {
      // A tagged Work uses ordinary startup recovery, including before the first reply.
      session.appendCustomEntry(ASSISTANT_SOURCE, { sessionId: session.getSessionId(), key }, { durable: true });
    }
    return session;
  }

  const session = SessionManager.open(options.file, sessionDir, cwd);
  const first = session.getEntries()[0];
  const origin = first?.type === "custom" && first.customType === ASSISTANT_SOURCE
    ? first.data as { sessionId?: string; key?: string } | undefined : undefined;
  const source = origin?.sessionId === session.getSessionId() ? origin.key : DEFAULT_ASSISTANT_KEY;
  if (source !== key) {
    throw new ResourceContentError("这段会话属于另一位助手，继续写入会混淆记忆来源。请选回原助手，或用普通 Work 恢复这段对话。");
  }
  return session;
}

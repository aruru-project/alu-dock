import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { AgentPersistentUnsupportedError, type ThinkingLevel } from "../core/agent-worker.js";

type Mode = AgentSession["persistent"];

export function setPersistent(mode: Mode, enabled: boolean): void {
  if (enabled && mode.status === undefined) throw new AgentPersistentUnsupportedError();
  mode.set(enabled);
}

const LEVEL: Record<ThinkingLevel, string> = {
  off: "关", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高",
};

export const PERSISTENT_COMMAND = {
  name: "persistent", description: "切换当前会话的持续模式。用 on 开启、off 关闭、status 查看。", argumentHint: "on|off|status",
};

export function runPersistentCommand(
  conversation: "coding" | "assistant", mode: Mode, thinking: ThinkingLevel, args: string,
  notify: (message: string, level: "info" | "warning") => void,
): void {
  const action = args.trim() || (mode.status?.enabled ? "off" : "on");
  if (action !== "on" && action !== "off" && action !== "status") {
    notify("用法：/persistent on、/persistent off 或 /persistent status。", "warning");
    return;
  }
  if (!mode.status) {
    notify("当前模型不支持持续模式。请切换到支持的模型后再开启。", "warning");
    return;
  }
  if (action !== "status") setPersistent(mode, action === "on");
  const { enabled, overridesThinking, deadline, waitingUntil } = mode.status;
  const state = enabled ? "开启" : "关闭";
  const title = action === "status" ? `持续模式：${state}` : `持续模式已${state}`;
  const details = [
    enabled && overridesThinking
      ? `${title} · ${conversation === "coding" ? "内置压缩和普通对话" : "普通对话"}：${LEVEL[thinking]}`
      : `${title} · 思考：${LEVEL[thinking]}`,
    deadline && `本轮预算至 ${deadline}`,
    waitingUntil && `等待至 ${waitingUntil}，有新消息时提前唤醒`,
  ];
  notify(details.filter(Boolean).join(" · "), "info");
}

/** The coding mode uses the same command registry as the other built-in Dock commands. */
export function persistentCommand(session: () => AgentSession): ExtensionFactory {
  return pi => pi.registerCommand(PERSISTENT_COMMAND.name, {
    description: PERSISTENT_COMMAND.description,
    getArgumentCompletions: prefix => ["on", "off", "status"]
      .filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      const current = session();
      runPersistentCommand("coding", current.persistent, current.thinkingLevel, args, (text, level) => ctx.ui.notify(text, level));
    },
  });
}

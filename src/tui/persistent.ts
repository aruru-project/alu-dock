import type { AgentModelInfo } from "../core/agent-worker.js";
import type { InstanceSnapshot } from "../core/instance-dto.js";

type Executor = InstanceSnapshot["executor"];

/** The ordinary preference survives Persistent. Only show it as effective when the model uses it. */
export function thinkingSummary({ kind, persistent, thinkingLevel = "off" }: Partial<Pick<Executor, "kind" | "persistent" | "thinkingLevel">>): string {
  if (persistent?.enabled && persistent.overridesThinking) {
    const usage = kind === "pi-sdk" ? "compaction + regular" : "regular";
    return `Persistent on · ${usage}: ${thinkingLevel}`;
  }
  const mode = persistent ? `Persistent ${persistent.enabled ? "on" : "off"} · ` : "";
  return `${mode}thinking ${thinkingLevel}`;
}

export function persistentTiming({ lifecycle, executor: { persistent } }: InstanceSnapshot): string[] {
  if (lifecycle !== "active" || !persistent?.enabled) return [];
  const utc = (time: string) => time.replace("T", " ").replace(/(?:\.\d+)?Z$/u, " UTC");
  return [
    ...(persistent.waitingUntil ? [`Waiting until ${utc(persistent.waitingUntil)} · messages can wake this Work sooner`] : []),
    ...(persistent.deadline ? [`Current budget until ${utc(persistent.deadline)}`] : []),
  ];
}

export function persistentModelHint(model: AgentModelInfo, enabled = false): string {
  if (!model.persistent) return enabled ? "turns Persistent off" : "";
  return model.persistent.overridesThinking ? "Persistent overrides thinking" : "Persistent keeps thinking";
}

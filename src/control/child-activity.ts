import { randomUUID } from "node:crypto";
import type { DockEvent, InstanceSnapshot } from "../core/instance-dto.js";

// #703: silent scripts went unnoticed for tens of minutes. This is an early heads-up,
// not a deadline on the job. A legitimate long build can also be quiet.
const QUIET_MS = 5 * 60_000;

interface Notice { noticeId: string; text: string; retry: boolean }

/** One live child on its owning Host. Its Worker can be too busy to run a timer itself. */
export class ChildActivity {
  private readonly tools = new Map<string, { name: string; nested?: string }>();
  private timer?: NodeJS.Timeout;
  private lastProgress = 0;
  /** One identity per silence. Progress or a stop makes any retry obsolete. */
  private notice?: Notice;

  constructor(
    private readonly report: (notice: Notice, current: () => boolean) => Promise<void>,
    private readonly quietMs = QUIET_MS,
  ) {}

  observe(child: InstanceSnapshot, event: DockEvent): void {
    // Only actual work resets the silence, not UI changes, incoming messages or heartbeats.
    switch (event.type) {
      case "tool.started":
        this.tools.set(event.data.toolCallId, { name: event.data.toolName });
        break;
      case "tool.output_updated": {
        const tool = this.tools.get(event.data.toolCallId);
        const nested = event.data.nestedCalls;
        if (tool && nested) {
          const active = nested.calls.filter(call => call.status === "running");
          tool.nested = (active.find(call => call.toolName !== "dock_wait") ?? active[0])?.toolName;
        }
        break;
      }
      case "tool.completed":
        this.tools.delete(event.data.toolCallId);
        break;
      case "message.completed":
        if (event.data.role !== "assistant" && event.data.role !== "tool") return;
        // Some streams announce a call ID before the tool's name.
        for (const block of event.data.content) {
          if (block.type !== "tool_call") continue;
          const call = this.tools.get(block.toolCallId);
          if (call) call.name = block.toolName;
        }
        break;
      case "run.started":
      case "run.retry_started":
      case "run.retry_completed":
      case "message.delta":
      case "tool.args_updated":
      case "persistent.changed":
      case "interaction.requested":
      case "interaction.resolved":
      case "interaction.cancelled":
      case "compaction.started":
      case "compaction.completed":
        break;
      default: return;
    }
    if (child.executor.persistent?.waitingUntil || child.activeInteraction || (this.tools.size && !this.activeTool())) {
      this.cancel();
      return;
    }
    this.notice = undefined;
    this.lastProgress = performance.now();
    if (this.timer) this.timer.refresh();
    else this.timer = setTimeout(() => this.warn(), this.quietMs).unref();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.notice = undefined;
  }

  /** The same Main deduplicates this exact notice if only the receipt was lost. */
  reconnected(): void { if (this.notice?.retry) this.send(this.notice); }

  private activeTool(): string | undefined {
    for (const call of this.tools.values()) {
      const name = call.nested ?? call.name;
      if (name !== "dock_wait") return name;
    }
    return undefined;
  }

  private warn(): void {
    this.timer = undefined;
    const tool = this.activeTool();
    const where = tool ? `，最后的工具是 ${JSON.stringify(tool)}` : "";
    const elapsed = Math.round((performance.now() - this.lastProgress) / 1_000);
    const duration = elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分钟`;
    const text = `仍在运行，已连续 ${duration} 没有可见进展${where}。可用 dock_inspect 查看现场，再决定是否干预。`;
    this.notice = { text, noticeId: randomUUID(), retry: false };
    this.send(this.notice);
  }

  private send(notice: Notice): void {
    notice.retry = false;
    void this.report(notice, () => this.notice === notice).catch(() => { notice.retry = true; });
  }
}

import type { AttachmentDto } from "./instance-attachments.js";

/** Main owns meetings. A seat is a top-level Work, never a model or display name. */
export type MeetingMode = "auto" | "manual";
export type MeetingState = "ready" | "active" | "quiet" | "paused" | "closed";
export type MeetingPhase = "independent" | "discussion" | "answer" | "called" | "draft" | "review";
export type MeetingVerdict = "agree" | "reserve" | "oppose";

/** Only these public notices may travel back to a seat. A raw Worker
 * exception can contain paths, tool data or details of another task. */
export const MEETING_NOTICE = {
  busy: "这个 Work 正忙，请等它空闲后再点名。",
  plan: "这个 Work 正在只读规划。请用 /dock-plan 退出规划后再点名。",
  goal: "这个 Work 正在推进目标。请等目标完成或用 /dock-goal 暂停后再点名。",
  model: "这个 Work 没有可用的模型。请选好模型后再点名。",
  disabled: "这个 Work 的 Dock tools 已关闭。请用 /dock-tools on 开启后再点名。",
  tools: "这个 Work 没有可用的会议工具。请开启 dock_meeting 后再点名。",
  session: "这个 Work 的会话已变化。请核对当前会话，必要时移出后重新邀请。",
  update: "这台机器还不支持内阁。请更新那里的 Alu Dock 再点名。",
  attachments: "这次没有送达会议附件。请检查两端的附件存储和连接后再点名。",
  lost: "这位成员的连接已断开。请等它重新连接后再点名。",
  offline: "这位成员暂时无法回应。请检查 Work 状态和 Dock 工具后再点名。",
  ended: "没有提交公开发言。可查看 Work 或重新点名。",
  aborted: "回应已中止。需要时可以再点名。",
  failed: "这次回应没完成。请查看 Work 后再点名。",
  recovered: "上次讨论中断，已保留公开发言。请继续会议，再点名需要补充的成员。",
} as const;

export interface MeetingSummary {
  id: string;
  title: string;
  mode: MeetingMode;
  state: MeetingState;
  phase?: MeetingPhase;
  round: number;
  /** Changes on every room edit, even if the public transcript hasn't advanced. */
  revision: number;
  latestSequence: number;
  memberCount: number;
  /** Zero until the first proposal. Opinions always refer to one particular version. */
  planVersion: number;
  confirmedVersion?: number;
  updatedAt: string;
}

export interface MeetingSeat {
  instanceId: string;
  /** Owner only. Use the invited session, not whichever one is open now. */
  sessionId?: string;
  name: string;
  role?: string;
  automatic: boolean;
  status: "idle" | "queued" | "thinking" | "submitted" | "failed" | "unavailable";
  /** Host-authored display hint, e.g. why a seat did not answer. */
  note?: string;
  /** Last review of the current plan only. Absent means not reviewed. */
  verdict?: MeetingVerdict;
}

export interface MeetingRoom extends MeetingSummary {
  seats: MeetingSeat[];
}

export interface MeetingEntry {
  sequence: number;
  round: number;
  at: string;
  kind: "post" | "speak" | "ask" | "reply" | "pass" | "propose" | "review";
  /** Present only on a Work's contribution. The Host supplies both the ID and the name. */
  author?: { instanceId: string; name: string };
  text: string;
  targetId?: string;
  /** The addressee's name when this was written, even if the seat was later replaced. */
  targetName?: string;
  replyTo?: number;
  version?: number;
  verdict?: MeetingVerdict;
  attachments?: AttachmentDto[];
}

/** Sequence is scoped to the room. Read after the last received entry until more is false. */
export interface MeetingPage {
  room: MeetingRoom;
  entries: MeetingEntry[];
  more: boolean;
}

/** Reverse creation order, stable across edits. Pass next as before. */
export interface MeetingList {
  meetings: MeetingSummary[];
  next?: string;
}

export type MeetingAction =
  | { kind: "create"; title: string; mode: MeetingMode }
  | { kind: "invite"; meetingId: string; instanceId: string; sessionId: string; name: string; role?: string; automatic: boolean }
  | { kind: "automatic"; meetingId: string; instanceId: string; automatic: boolean }
  | { kind: "mode"; meetingId: string; mode: MeetingMode }
  | { kind: "post"; meetingId: string; text: string; targetId?: string; replyTo?: number; attachments?: string[] }
  | { kind: "call" | "draft" | "remove" | "interrupt"; meetingId: string; instanceId: string }
  | { kind: "next" | "pause" | "resume" | "end"; meetingId: string }
  | { kind: "propose"; meetingId: string; text: string; baseVersion: number }
  | { kind: "review" | "confirm"; meetingId: string; version: number };

export type MeetingContribution =
  | { kind: "speak"; text: string; replyTo?: number }
  | { kind: "ask"; text: string; targetId: string; replyTo?: number }
  | { kind: "reply"; text: string; replyTo: number }
  | { kind: "pass" }
  | { kind: "propose"; text: string; baseVersion: number }
  | { kind: "review"; version: number; verdict: MeetingVerdict; text: string };

/** Host → Work via the private mailbox. The ticket is bound to one turn and never chosen by a model. */
export interface MeetingTurn {
  ticket: string;
  meetingId: string;
  title: string;
  seat: Pick<MeetingSeat, "instanceId" | "name" | "role">;
  members: Array<Pick<MeetingSeat, "instanceId" | "name" | "role" | "automatic">>;
  phase: MeetingPhase;
  round: number;
  planVersion: number;
  /** Visible material for this turn, in order. Any gap is readable via the meeting tool. */
  entries: MeetingEntry[];
  more: boolean;
  /** Bind delivery to the actual Work/session selected by Main. */
  runtimeGeneration: number;
}

export type MeetingToolCall =
  | { action: "list"; before?: string }
  | { action: "read"; meetingId: string; after?: number }
  | { action: "submit"; ticket: string; meetingId: string; contribution: MeetingContribution }
  | { action: "settled"; ticket: string; meetingId: string; reason: "ended" | "failed" | "aborted" };

export type MeetingToolResult =
  | { action: "list"; result: MeetingList }
  | { action: "read"; result: MeetingPage }
  | { action: "submit" | "settled"; accepted: boolean };

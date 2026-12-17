import type { ObservedInstanceStatus } from "../core/instance-observation.js";
import { localMinute } from "../core/local-time.js";
import type { Reminder } from "./reminders.js";

/** What she keeps about a Work between replies. */
export interface WorkNote {
  /** The first line of the last thing it sent her. */
  lastSaid?: string;
  /** The mail receipt or watch whose first line she is quoting (absent in older sessions). */
  lastSaidSource?: string;
  /** It still owes her a result for work she handed it. */
  owes?: boolean;
  unconfirmed?: boolean;
}

export interface StatusInput {
  now: Date;
  /** What started this reply, in a few words. */
  wokenBy: string;
  /** Her Dock tools are on; off, she cannot hand anything to a Work or see one. */
  dockTools: boolean;
  /** Every Work she can see, or undefined when the list could not be read. */
  works: readonly ObservedInstanceStatus[] | undefined;
  /** Her own Work, as the list names it. */
  selfId: string;
  /** Works she handed something to, watches, or opened for her owner, by ID. */
  notes: ReadonlyMap<string, WorkNote>;
  /** Works she is watching or opened herself: listed like her child Works. */
  followed: ReadonlySet<string>;
  reminders: readonly Reminder[];
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const MAX_LISTED_WORKS = 12;

/**
 * What she should know at the start of a reply without calling a tool: the time, what woke her,
 * what the Works she handed things to are doing, and her waiting reminders. Other Works are only
 * counted, so the list never crowds out the conversation.
 */
export function renderStatus(input: StatusInput) {
  const workQuotes: Array<string | null> = [];
  const lines = [`[现状 · ${localMinute(input.now)} ${WEEKDAYS[input.now.getDay()]}] 这是 Dock 自动附上的，不是主人说的话。`, `叫醒你的：${input.wokenBy}`];
  if (!input.dockTools) {
    lines.push("你的 Dock tools 现在关着：派不了 Work，也看不到别的 Work。要动手的事先告诉主人，他在输入框发 /dock-tools on 就能打开。");
  } else if (input.works === undefined) {
    lines.push("现在读不到 Work 列表。");
  } else {
    const mine = input.works.filter((work) => work.id !== input.selfId && (work.parentId === input.selfId || input.followed.has(work.id)));
    const others = input.works.filter((work) => work.id !== input.selfId && work.parentId === undefined && !mine.includes(work));
    if (mine.length > 0) {
      lines.push("你派出去或在跟着的 Work：");
      for (const work of mine.slice(0, MAX_LISTED_WORKS)) {
        const note = input.notes.get(work.id);
        if (note?.lastSaid) workQuotes.push(note.lastSaidSource ?? null);
        lines.push(`- ${describeWork(work, input.now, note, work.parentId === input.selfId)}`);
      }
      if (mine.length > MAX_LISTED_WORKS) lines.push(`- 还有 ${mine.length - MAX_LISTED_WORKS} 个，用 dock_list 看。`);
      // Each idle child Work keeps a process and a line here until she stops it.
      if (mine.some((work) => work.parentId === input.selfId && work.lifecycle === "active" && work.execution === "idle" && !input.notes.get(work.id)?.owes && !input.notes.get(work.id)?.unconfirmed)) {
        lines.push("空闲的子 Work 里，活已经了结、后面用不到的，用 dock_stop 停掉。");
      }
    }
    if (others.length > 0) lines.push(`${mine.length > 0 ? "另有" : "主人现在有"} ${others.length} 个别的 Work，要看用 dock_list。`);
  }
  if (input.reminders.length > 0) {
    lines.push("没到点的提醒：");
    for (const reminder of input.reminders.slice(0, MAX_LISTED_WORKS)) lines.push(`- ${localMinute(new Date(reminder.at))} ${firstLine(reminder.text)}（#${reminder.id}）`);
    if (input.reminders.length > MAX_LISTED_WORKS) lines.push(`- 还有 ${input.reminders.length - MAX_LISTED_WORKS} 条。`);
  }
  return { content: lines.join("\n"), details: workQuotes.length > 0 ? { workQuotes } : undefined };
}

function describeWork(work: ObservedInstanceStatus, now: Date, note: WorkNote | undefined, child: boolean): string {
  const name = `「${firstLine(work.name ?? work.id, 60)}」`;
  const since = elapsed(work.execution === "running" ? work.runStartedAt ?? work.executionChangedAt : work.executionChangedAt, now);
  const state = work.lifecycle !== "active" ? (work.lifecycle === "stopped" ? "已停止" : "已断开，没在运行")
    : work.execution === "running" ? `在干活（${since}）`
    : work.execution === "failed" ? `出错停下了（${since}前）`
    : `空闲（${since}前停下）`;
  const owes = (child && note?.owes ? "；还欠你结果" : "") + (child && note?.unconfirmed ? "；中断前最后一条派活可能已送达，可以用 dock_send 问它收到了什么" : "");
  const said = note?.lastSaid ? `；最近说：${note.lastSaid}` : "";
  return `${child ? "子 Work" : "Work"}${name}${state}${owes}${said}`;
}

function elapsed(since: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(since)) / 60_000));
  if (!Number.isFinite(minutes)) return "不知多久";
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} 小时 ${minutes % 60} 分钟` : `${Math.floor(hours / 24)} 天`;
}

/** The first line of a text, short enough for a list. */
export function firstLine(text: string, max = 120): string {
  const line = text.trim().split(/\r?\n/u, 1)[0] ?? "";
  if (line.length <= max) return line;
  let end = max;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${line.slice(0, end)}…`;
}

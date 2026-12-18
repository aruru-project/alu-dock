import { MAX_MODEL_ID_CHARS, MAX_MODEL_PROVIDER_CHARS, parseControlRequest, parseModelRef, parsePersistentStatus, parseResourceContentResult, parseSystemCatalogResult, parseSettingDto } from "../control/protocol.js";
import {
  MAX_COLLECTION,
  MAX_CONTROL_REQUEST_ID_CHARS,
  MAX_INSTANCE_ID_CHARS,
  MAX_INSTANCE_NAME_CHARS,
  parseMeetingEntry,
  parseMeetingList,
  parseMeetingListParams,
  parseMeetingPage,
  parseMeetingPhase,
  parseMeetingReadParams,
  parseMeetingSeatIdentity,
  parseMeetingVerdict,
} from "../control/protocol.js";
import type { MeetingContribution, MeetingToolCall, MeetingToolResult, MeetingTurn } from "./meeting.js";
import { workMessageSender } from "./work-message.js";
import { parseModelSpeedSelection } from "./model-speed.js";
import {
  MAX_CHILD_LAST_WORDS_CHARS,
  MAX_DOCK_TOOL_CWD_CHARS,
  MAX_DOCK_TOOL_MESSAGE_CHARS,
  MAX_DOCK_TOOL_NAME_CHARS,
  MAX_DOCK_TOOL_TARGET_CHARS,
  MAX_CHILD_MODEL_PROBLEM_CHARS,
  parseChildModelEntries,
  type DockToolsRequest,
  type WorkDelivery,
  type WorkMessage,
} from "./dock-tools.js";
import { parseDeliverableDto } from "./instance-deliverables.js";
import {
  CROSS_INSTANCE_TRUST,
  MAX_OBSERVATION_CURSOR_CHARS,
  MAX_OBSERVATION_LIST_ITEMS,
  MAX_OBSERVATION_MESSAGE_LIMIT,
  MAX_OBSERVATION_REPLY_CHARS,
  OBSERVATION_DATA_NOTICE,
  type ObservationMessageType,
  type ObservationNotification,
  type ObservationRequest,
} from "./instance-observation.js";
import { MAX_SOURCE_FILE_PATH_CHARS } from "./source-file.js";
import { THINKING_LEVELS } from "./agent-worker.js";
import { isPortableAbsoluteLocalPath, isPortableLocalRootPath } from "./local-path.js";
import { MACHINE_PLATFORMS, type MachinePlatform } from "./machine-dto.js";
import { parseAllowedTools } from "./worker-tool-policy.js";

/** Canonical Agent-neutral validation for Dock-tools transport records. */
export function parseDockToolsRequest(raw: unknown): DockToolsRequest {
  const value = record(raw, "Dock tools request");
  if (value.type === "meeting") {
    exactKeys(value, ["type", "operationId", "call", "sourceGeneration", "sourceSession"], "Meeting request");
    return {
      type: "meeting",
      operationId: boundedString(value.operationId, MAX_CONTROL_REQUEST_ID_CHARS, "Meeting operation ID"),
      call: parseMeetingToolCall(value.call),
      ...(value.sourceGeneration === undefined && value.sourceSession === undefined ? {} : {
        sourceGeneration: positiveInteger(value.sourceGeneration, "Meeting Work generation"),
        sourceSession: boundedString(value.sourceSession, MAX_INSTANCE_ID_CHARS, "Meeting Work session"),
      }),
    };
  }
  if (["list", "inspect", "watch", "cancel"].includes(String(value.type))) return parseObservationRequest(value);
  if (value.type === "models") { exactKeys(value, ["type"], "Model catalog request"); return { type: "models" }; }
  if (value.type === "persistent") {
    exactKeys(value, ["type", "operationId", "target", "enabled"], "Persistent mode request");
    if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("enabled must be boolean");
    return { type: "persistent", operationId: boundedString(value.operationId, 128, "Operation ID"),
      ...(value.target === undefined ? {} : { target: boundedString(value.target, MAX_DOCK_TOOL_TARGET_CHARS, "Target") }),
      ...(value.enabled === undefined ? {} : { enabled: value.enabled }) };
  }
  if ((value.type === "create" || value.type === "spawn") && value.persistent !== undefined && typeof value.persistent !== "boolean") {
    throw new Error("persistent must be boolean");
  }
  if (value.type === "speed") {
    exactKeys(value, ["type", "operationId", "target", "selection"], "Model speed request");
    return { type: "speed", operationId: boundedString(value.operationId, 128, "Operation ID"),
      ...(value.target === undefined ? {} : { target: boundedString(value.target, MAX_DOCK_TOOL_TARGET_CHARS, "Target") }),
      ...(value.selection === undefined ? {} : { selection: parseModelSpeedSelection(value.selection) }) };
  }
  if (value.type === "interrupt" || value.type === "stop") {
    exactKeys(value, ["type", "operationId", "target"], "Worker control request");
    return { type: value.type, operationId: boundedString(value.operationId, 128, "Operation ID"), target: boundedString(value.target, MAX_DOCK_TOOL_TARGET_CHARS, "Target") };
  }
  if (value.type === "spawn") {
    exactKeys(value, ["type", "operationId", "task", "name", "cwd", "createDirectory", "machine", "model", "persistent", "thinkingLevel", "allowedTools", "withContext", "sessionFile"], "Spawn request");
    if (value.withContext !== undefined && typeof value.withContext !== "boolean") throw new Error("withContext must be true or false");
    if (value.createDirectory !== undefined && typeof value.createDirectory !== "boolean") throw new Error("createDirectory must be boolean");
    const cwd = value.cwd === undefined ? undefined : boundedString(value.cwd, MAX_DOCK_TOOL_CWD_CHARS, "Working directory");
    if (cwd !== undefined && !isPortableAbsoluteLocalPath(cwd)) throw new Error("Working directory must be absolute");
    const sessionFile = value.sessionFile === undefined ? undefined : boundedString(value.sessionFile, MAX_DOCK_TOOL_CWD_CHARS, "Session file");
    if (sessionFile !== undefined && (!isPortableAbsoluteLocalPath(sessionFile) || value.withContext)) throw new Error("Give an absolute sessionFile on the child machine, without withContext.");
    const machine = value.machine === undefined ? undefined : boundedString(value.machine, MAX_DOCK_TOOL_TARGET_CHARS, "Spawn Machine name");
    return {
      type: "spawn", operationId: boundedString(value.operationId, 128, "Operation ID"),
      task: boundedString(value.task, MAX_DOCK_TOOL_MESSAGE_CHARS, "Task"),
      name: boundedString(value.name, MAX_DOCK_TOOL_NAME_CHARS, "Worker name"),
      ...(cwd === undefined ? {} : { cwd }),
      ...(value.createDirectory === true ? { createDirectory: true } : {}),
      ...(machine === undefined ? {} : { machine }),
      ...(value.model === undefined ? {} : { model: parseModelRef(value.model, "Worker model", "invalid_request") }),
      ...(value.persistent === true ? { persistent: true } : {}),
      ...(value.thinkingLevel === undefined ? {} : { thinkingLevel: oneOf(value.thinkingLevel, THINKING_LEVELS, "Thinking level") }),
      ...(value.allowedTools === undefined ? {} : { allowedTools: parseAllowedTools(value.allowedTools) }),
      ...(value.withContext === true ? { withContext: true } : {}),
      ...(sessionFile === undefined ? {} : { sessionFile }),
    };
  }
  if (value.type === "machines") { exactKeys(value, ["type"], "Dock Machines request"); return { type: "machines" }; }
  if (value.type === "deliver") {
    exactKeys(value, ["type", "path"], "Dock deliver request");
    const path = boundedString(value.path, MAX_SOURCE_FILE_PATH_CHARS, "Dock deliver path");
    if (!isPortableAbsoluteLocalPath(path)) throw new Error("Dock deliver path must be absolute");
    return { type: "deliver", path };
  }
  if (value.type === "system") {
    exactKeys(value, ["type", "cwd", "machine", "id", "cursor", "offset", "revision"], "Dock system request");
    // The two reads take different continuations; say which, since a model mixing them cannot tell from the field names.
    if (value.id !== undefined && value.cursor !== undefined) throw new Error("cursor pages the candidate list, so it cannot go with id. To continue reading one candidate, pass its id with offset and revision.");
    if (value.id === undefined && (value.offset !== undefined || value.revision !== undefined)) throw new Error("offset and revision continue reading one candidate, so pass them with its id. To page the candidate list, pass cursor.");
    const { type: _type, machine: _machine, ...params } = value;
    const parsed = parseControlRequest({ kind: "request", version: 2, type: value.id === undefined ? "system.catalog" : "system.content", requestId: "dock-system", params });
    if (parsed.type !== "system.catalog" && parsed.type !== "system.content") throw new Error("Invalid system request");
    const machine = value.machine === undefined ? undefined : boundedString(value.machine, MAX_DOCK_TOOL_TARGET_CHARS, "Dock system Machine");
    const { hostId: _hostId, ...input } = parsed.params;
    // limit is controlled by the canonical producer, not an Agent-editable tuning option.
    if ("limit" in input) delete (input as { limit?: number }).limit;
    return { type: "system", ...input, ...(machine === undefined ? {} : { machine }) };
  }
  if (value.type === "create") {
    exactKeys(value, ["type", "operationId", "cwd", "name", "machine", "systemId", "saveDefault", "model", "persistent", "assistant", "createDirectory", "task"], "Dock create request");
    if (value.createDirectory !== undefined && typeof value.createDirectory !== "boolean") throw new Error("createDirectory must be boolean");
    if (value.assistant !== undefined && typeof value.assistant !== "boolean") throw new Error("assistant must be boolean");
    const cwd = boundedString(value.cwd, MAX_DOCK_TOOL_CWD_CHARS, "Dock create cwd");
    if (!isPortableAbsoluteLocalPath(cwd)) throw new Error("Dock create cwd must be absolute");
    const name = value.name === undefined ? undefined : boundedString(value.name, MAX_DOCK_TOOL_NAME_CHARS, "Dock create name");
    const machine = value.machine === undefined ? undefined : boundedString(value.machine, MAX_DOCK_TOOL_TARGET_CHARS, "Dock create Machine name");
    const systemId = value.systemId === undefined ? undefined : boundedString(value.systemId, 128, "Dock system selection");
    if (value.saveDefault !== undefined && typeof value.saveDefault !== "boolean") throw new Error("saveDefault must be boolean");
    if (value.saveDefault === true && systemId === undefined) throw new Error("Saving a directory default requires an explicit systemId");
    const model = value.model === undefined ? undefined : parseModelRef(value.model, "Dock create model", "invalid_request");
    return {
      type: "create",
      ...(value.task === undefined ? {} : { task: boundedString(value.task, MAX_DOCK_TOOL_MESSAGE_CHARS, "Task") }),
      ...(value.createDirectory ? { createDirectory: true } : {}),
      ...(systemId === undefined ? {} : { systemId }),
      ...(value.saveDefault === undefined ? {} : { saveDefault: value.saveDefault }),
      ...(model === undefined ? {} : { model }),
      ...(value.persistent === true ? { persistent: true } : {}),
      ...(value.assistant === true ? { assistant: true } : {}),
      operationId: boundedString(value.operationId, 128, "Dock create operation ID"),
      cwd,
      ...(name === undefined ? {} : { name }),
      ...(machine === undefined ? {} : { machine }),
    };
  }
  if (value.type === "unreported_stop") {
    exactKeys(value, ["type", "reason", "error", "lastWords", "readThrough"], "Unreported stop");
    return {
      type: "unreported_stop",
      reason: oneOf(value.reason, ["ended", "aborted", "failed"] as const, "Stop reason"),
      ...(value.error === undefined ? {} : { error: boundedString(value.error, MAX_CHILD_LAST_WORDS_CHARS, "Stop error") }),
      ...(value.lastWords === undefined ? {} : { lastWords: boundedString(value.lastWords, MAX_CHILD_LAST_WORDS_CHARS, "Last words") }),
      ...(value.readThrough === undefined ? {} : { readThrough: nonNegativeInteger(value.readThrough, "Parent messages read") }),
    };
  }
  exactKeys(value, ["type", "operationId", "target", "message", "delivery", "done", "readThrough"], "Dock send request");
  if (value.type !== "send") throw new Error("Dock tools request type is invalid");
  if (value.done !== undefined && typeof value.done !== "boolean") throw new Error("done must be true or false");
  return {
    type: "send",
    operationId: boundedString(value.operationId, 128, "Dock send operation ID"),
    ...(value.target === undefined ? {} : { target: boundedString(value.target, MAX_DOCK_TOOL_TARGET_CHARS, "Dock send target") }),
    message: boundedString(value.message, MAX_DOCK_TOOL_MESSAGE_CHARS, "Dock send message"),
    ...(value.delivery === undefined ? {} : { delivery: oneOf(value.delivery, ["followUp", "steer"] as const, "Message delivery") }),
    ...(value.done === undefined ? {} : { done: value.done }),
    ...(value.readThrough === undefined ? {} : { readThrough: settledNumber(value.readThrough, "Parent messages read") }),
  };
}

/** Private Main → owner delivery, never a Dock tool argument or public command. */
export function parseWorkDelivery(raw: unknown): WorkDelivery {
  const value = record(raw, "Work delivery");
  exactKeys(value, ["operationId", "instanceId", "message"], "Work delivery");
  const message = parseWorkMessage(value.message);
  if (message.type !== "message" || !(message.from.relation === "peer" || (message.from.relation === "parent" && message.task))) {
    throw new Error("Only peer messages and initial tasks use this delivery");
  }
  return {
    operationId: boundedString(value.operationId, 128, "Work delivery operation ID"),
    instanceId: boundedString(value.instanceId, 128, "Work delivery recipient ID"),
    message,
  };
}

/** Shared by the Host that writes a Work message and the Worker that receives it. */
export function parseWorkMessage(raw: unknown): WorkMessage {
  const value = record(raw, "Work message");
  exactKeys(record(value.from, "Work message sender"), ["relation", "id", "name"], "Work message sender");
  const from = workMessageSender(value.from);
  if (!from) throw new Error("Work message sender is invalid");
  if (value.type === "message") {
    exactKeys(value, ["type", "from", "text", "task", "delivery", "done", "number", "settlesThrough", "meeting", "meetingInterrupt"], "Work message");
    if (value.meeting !== undefined || value.meetingInterrupt !== undefined) {
      if (from.relation !== "peer" || value.task !== undefined) throw new Error("Only peer messages outside a task can carry a meeting ticket");
      if (value.meeting !== undefined && value.meetingInterrupt !== undefined) throw new Error("A meeting turn and an interrupt must be delivered separately");
    }
    if (value.task !== undefined && (value.task !== true || from.relation === "child")) throw new Error("Work message task flag is invalid");
    if (value.delivery !== undefined && from.relation !== "peer") throw new Error("Only peers choose message delivery");
    if (value.done !== undefined && (value.done !== true || from.relation !== "child")) throw new Error("Work message done flag is invalid");
    if (value.number !== undefined && from.relation !== "parent") throw new Error("Only parent messages have numbers");
    if (from.relation === "parent" && value.task && value.number !== 0) throw new Error("A child Work's task is message zero");
    if (value.settlesThrough !== undefined && value.done !== true) throw new Error("Only a final result settles messages");
    return {
      type: "message", from, text: boundedString(value.text, MAX_DOCK_TOOL_MESSAGE_CHARS, "Work message text"),
      ...(value.meeting === undefined ? {} : { meeting: parseMeetingTurn(value.meeting) }),
      ...(value.meetingInterrupt === undefined ? {} : { meetingInterrupt: boundedString(value.meetingInterrupt, MAX_CONTROL_REQUEST_ID_CHARS, "Meeting ticket") }),
      ...(value.task === true ? { task: true } : {}),
      ...(value.delivery === undefined ? {} : { delivery: oneOf(value.delivery, ["auto", "steer", "followUp"] as const, "Work message delivery") }),
      ...(value.done === true ? { done: true } : {}),
      ...(value.number === undefined ? {} : { number: value.task ? 0 : positiveInteger(value.number, "Work message number") }),
      ...(value.settlesThrough === undefined ? {} : { settlesThrough: settledNumber(value.settlesThrough, "Messages settled") }),
    };
  }
  exactKeys(value, ["type", "from", "reason", "error", "lastWords", "settlesThrough"], "Work message");
  if (value.type !== "child_stopped" || from.relation !== "child") throw new Error("Work message type is invalid");
  return {
    type: "child_stopped", from,
    reason: oneOf(value.reason, ["ended", "aborted", "failed", "stopped", "crashed"] as const, "Child stop reason"),
    ...(value.error === undefined ? {} : { error: boundedString(value.error, MAX_CHILD_LAST_WORDS_CHARS, "Child stop error") }),
    ...(value.lastWords === undefined ? {} : { lastWords: boundedString(value.lastWords, MAX_CHILD_LAST_WORDS_CHARS, "Child last words") }),
    ...(value.settlesThrough === undefined ? {} : { settlesThrough: nonNegativeInteger(value.settlesThrough, "Messages settled") }),
  };
}

/** Private ticket, bound by Main to a particular Work and session. */
export function parseMeetingTurn(raw: unknown): MeetingTurn {
  const value = record(raw, "Meeting turn");
  exactKeys(value, ["ticket", "meetingId", "title", "seat", "members", "phase", "round", "planVersion", "entries", "more", "runtimeGeneration"], "Meeting turn");
  const seat = record(value.seat, "Meeting seat");
  exactKeys(seat, ["instanceId", "name", "role"], "Meeting seat");
  if (!Array.isArray(value.members) || value.members.length > MAX_COLLECTION) throw new Error("Meeting members are invalid");
  if (!Array.isArray(value.entries) || value.entries.length > MAX_COLLECTION) throw new Error("Meeting entries are invalid");
  if (typeof value.more !== "boolean") throw new Error("Meeting pagination is invalid");
  return {
    ticket: boundedString(value.ticket, MAX_CONTROL_REQUEST_ID_CHARS, "Meeting ticket"),
    meetingId: boundedString(value.meetingId, MAX_CONTROL_REQUEST_ID_CHARS, "Meeting ID"),
    title: boundedString(value.title, MAX_INSTANCE_NAME_CHARS, "Meeting title"),
    seat: parseMeetingSeatIdentity(seat),
    members: value.members.map(item => {
      const member = record(item, "Meeting member");
      exactKeys(member, ["instanceId", "name", "role", "automatic"], "Meeting member");
      if (typeof member.automatic !== "boolean") throw new Error("Meeting member's automatic setting is invalid");
      return { ...parseMeetingSeatIdentity(member), automatic: member.automatic };
    }),
    phase: parseMeetingPhase(value.phase),
    round: nonNegativeInteger(value.round, "Meeting round"),
    planVersion: nonNegativeInteger(value.planVersion, "Meeting plan version"),
    entries: value.entries.map(parseMeetingEntry),
    more: value.more,
    runtimeGeneration: positiveInteger(value.runtimeGeneration, "Meeting session"),
  };
}

/** A Work supplies only its contribution. Attribution and the assigned round come from Main. */
export function parseMeetingContribution(raw: unknown): MeetingContribution {
  const value = record(raw, "Meeting contribution");
  const { kind } = value;
  const keys = (...fields: string[]) => exactKeys(value, ["kind", ...fields], "Meeting contribution");
  const text = () => boundedString(value.text, MAX_DOCK_TOOL_MESSAGE_CHARS, "Meeting text");
  const replyTo = () => positiveInteger(value.replyTo, "Meeting reference");
  switch (kind) {
    case "speak":
      keys("text", "replyTo");
      return { kind, text: text(), ...(value.replyTo === undefined ? {} : { replyTo: replyTo() }) };
    case "ask":
      keys("text", "targetId", "replyTo");
      return { kind, text: text(), targetId: boundedString(value.targetId, MAX_INSTANCE_ID_CHARS, "Meeting target"), ...(value.replyTo === undefined ? {} : { replyTo: replyTo() }) };
    case "reply":
      keys("text", "replyTo");
      return { kind, text: text(), replyTo: replyTo() };
    case "pass":
      keys();
      return { kind };
    case "propose":
      keys("text", "baseVersion");
      return { kind, text: text(), baseVersion: nonNegativeInteger(value.baseVersion, "Meeting base version") };
    case "review":
      keys("version", "verdict", "text");
      return { kind, version: positiveInteger(value.version, "Meeting version"), verdict: parseMeetingVerdict(value.verdict), text: text() };
    default: throw new Error("Meeting contribution kind is invalid");
  }
}

export function parseMeetingToolCall(raw: unknown): MeetingToolCall {
  const { action, ...params } = record(raw, "Meeting call");
  if (action === "list") return { action, ...parseMeetingListParams(params) };
  if (action === "read") return { action, ...parseMeetingReadParams(params) };
  const ticket = boundedString(params.ticket, MAX_CONTROL_REQUEST_ID_CHARS, "Meeting ticket");
  const meetingId = boundedString(params.meetingId, MAX_CONTROL_REQUEST_ID_CHARS, "Meeting ID");
  if (action === "submit") {
    exactKeys(params, ["ticket", "meetingId", "contribution"], "Meeting submission");
    return { action, ticket, meetingId, contribution: parseMeetingContribution(params.contribution) };
  }
  if (action === "settled") {
    exactKeys(params, ["ticket", "meetingId", "reason"], "Meeting turn outcome");
    return { action, ticket, meetingId, reason: oneOf(params.reason, ["ended", "failed", "aborted"], "Meeting turn outcome") };
  }
  throw new Error("Meeting call is invalid");
}

export function parseMeetingToolResult(raw: unknown): MeetingToolResult {
  const value = record(raw, "Meeting result");
  const { action } = value;
  if (action === "list" || action === "read") {
    exactKeys(value, ["action", "result"], "Meeting result");
    return action === "list"
      ? { action, result: parseMeetingList(value.result) }
      : { action, result: parseMeetingPage(value.result) };
  }
  exactKeys(value, ["action", "accepted"], "Meeting result");
  if ((action !== "submit" && action !== "settled") || typeof value.accepted !== "boolean") throw new Error("Meeting result is invalid");
  return { action, accepted: value.accepted };
}

function parseObservationRequest(raw: unknown): ObservationRequest {
  const value = record(raw, "Observation request");
  const type = oneOf(value.type, ["list", "inspect", "watch", "cancel"] as const, "Observation request type");
  if (type === "list") {
    exactKeys(value, ["type", "includeHistory"], "Observation request");
    if (value.includeHistory !== undefined && typeof value.includeHistory !== "boolean") throw new Error("Observation history selection must be boolean");
    return { type, ...(value.includeHistory === undefined ? {} : { includeHistory: value.includeHistory }) };
  }
  if (type === "cancel") {
    exactKeys(value, ["type", "watchId"], "Observation request");
    const watchId = optionalString(value.watchId, 128);
    return { type, ...(watchId === undefined ? {} : { watchId }) };
  }
  const target = boundedString(value.target, MAX_DOCK_TOOL_TARGET_CHARS, "Observation target");
  if (type === "watch") { exactKeys(value, ["type", "target"], "Observation request"); return { type, target }; }
  exactKeys(value, ["type", "target", "limit", "types", "cursor"], "Observation request");
  let limit: number | undefined;
  if (value.limit !== undefined) {
    limit = positiveInteger(value.limit, "Observation message limit");
    if (limit > MAX_OBSERVATION_MESSAGE_LIMIT) throw new Error("Observation message limit exceeds the supported bound");
  }
  let types: ObservationMessageType[] | undefined;
  if (value.types !== undefined) {
    if (!Array.isArray(value.types) || value.types.length < 1 || value.types.length > 3) throw new Error("Observation message types are invalid");
    types = value.types.map((item) => oneOf(item, ["user", "assistant", "other"] as const, "Observation message type"));
    if (new Set(types).size !== types.length) throw new Error("Observation message types must be unique");
  }
  const cursor = optionalString(value.cursor, MAX_OBSERVATION_CURSOR_CHARS);
  return { type, target, ...(limit === undefined ? {} : { limit }), ...(types === undefined ? {} : { types }), ...(cursor === undefined ? {} : { cursor }) };
}

export function parseDockToolsResult(raw: unknown): void {
  const value = record(raw, "Dock tools result");
  if (value.type === "meeting") {
    exactKeys(value, ["type", "result"], "Meeting tool result");
    parseMeetingToolResult(value.result);
    return;
  }
  if (["list", "inspect", "watch", "cancel"].includes(String(value.type))) {
    parseObservationResult(value);
    return;
  }
  if (value.type === "persistent") {
    exactKeys(value, ["type", "instance"], "Persistent mode result");
    validateObservedStatus(value.instance);
    return;
  }
  if (value.type === "speed") { exactKeys(value, ["type", "setting"], "Model speed result"); parseSettingDto(value.setting, "Model speed setting"); return; }
  if (value.type === "models") {
    exactKeys(value, ["type", "models", "problem"], "Model list for child Works");
    parseChildModelEntries(value.models);
    if (value.problem !== undefined) boundedString(value.problem, MAX_CHILD_MODEL_PROBLEM_CHARS, "Model list problem");
    return;
  }
  if (value.type === "spawn") {
    exactKeys(value, ["type", "instance", "taskStatus", "error"], "Spawn result");
    validateObservedStatus(value.instance);
    oneOf(value.taskStatus, ["accepted", "failed"] as const, "Task status");
    if (value.error !== undefined && typeof value.error !== "string") throw new Error("Spawn error must be text");
    return;
  }
  if (value.type === "interrupt" || value.type === "stop") {
    exactKeys(value, ["type", "instance", "settlesThrough"], "Worker control result");
    validateObservedStatus(value.instance);
    if (value.settlesThrough !== undefined) settledNumber(value.settlesThrough, "Messages taken back");
    return;
  }
  if (value.type === "system_catalog") {
    exactKeys(value, ["type", "result"], "Dock system catalog result");
    parseSystemCatalogResult(value.result); return;
  }
  if (value.type === "system_content") {
    exactKeys(value, ["type", "result"], "Dock system content result");
    parseResourceContentResult(value.result); return;
  }
  if (value.type === "machines") {
    exactKeys(value, ["type", "machines", "currentHostId"], "Dock Machines result");
    if (!Array.isArray(value.machines) || value.machines.length < 1) throw new Error("Dock Machines result is invalid");
    for (const machine of value.machines) validateMachine(machine);
    if (value.currentHostId !== undefined && !value.machines.some((machine) => (machine as { hostId: unknown }).hostId === value.currentHostId)) throw new Error("Dock Machines result marks a Machine it does not list");
    return;
  }
  if (value.type === "deliver") {
    exactKeys(value, ["type", "deliverable"], "Dock deliver result");
    parseDeliverableDto(value.deliverable, "Dock deliverable");
    return;
  }
  if (value.type === "create") {
    exactKeys(value, ["type", "instance", "defaultSaved", "taskStatus", "error"], "Dock create result");
    if (value.taskStatus !== undefined) oneOf(value.taskStatus, ["accepted", "failed"] as const, "Task status");
    if (value.error !== undefined && typeof value.error !== "string") throw new Error("Task error must be text");
    if (value.defaultSaved !== undefined && typeof value.defaultSaved !== "boolean") throw new Error("Invalid defaultSaved");
    validateObservedStatus(value.instance);
    return;
  }
  if (value.type === "work_message") {
    const to = oneOf(value.to, ["parent", "child", "peer"] as const, "Work message recipient");
    if (to === "parent") {
      if (value.unconfirmed === true) {
        exactKeys(value, ["type", "to", "unconfirmed"], "Unconfirmed parent message");
        return;
      }
      exactKeys(value, ["type", "to", "acceptedAt", "done"], "Work message result");
      if (value.done !== undefined && value.done !== true) throw new Error("Work message done flag is invalid");
    } else {
      exactKeys(value, ["type", "to", "target", "acceptedAt", ...(to === "child" ? ["number"] : [])], "Work message result");
      validateObservedStatus(value.target);
      if (to === "child") nonNegativeInteger(value.number, "Work message number");
    }
    timestampString(value.acceptedAt, "Work message acceptance time");
    return;
  }
  if (value.type === "unreported_stop") {
    exactKeys(value, ["type", "notified"], "Unreported stop result");
    if (typeof value.notified !== "boolean") throw new Error("Unreported stop result is invalid");
    return;
  }
  throw new Error("Dock tools result type is invalid");
}

function parseObservationResult(raw: unknown): void {
  const value = record(raw, "Observation result");
  const type = oneOf(value.type, ["list", "inspect", "watch", "cancel"] as const, "Observation result type");
  if (type === "list") { exactKeys(value, ["type", "result"], "Observation result"); validateObservationList(value.result); return; }
  if (type === "inspect") { exactKeys(value, ["type", "result"], "Observation result"); validateObservation(value.result); return; }
  if (type === "cancel") {
    exactKeys(value, ["type", "cancelledWatchIds"], "Observation result");
    stringArray(value.cancelledWatchIds, 10_000, 128, "Cancelled observation watches"); return;
  }
  exactKeys(value, ["type", "status", "receipt", "completion"], "Observation result");
  const status = oneOf(value.status, ["watching", "completed"] as const, "Observation watch status");
  if (status === "watching") { if (value.completion !== undefined) throw new Error("Watching result cannot contain completion"); validateWatchReceipt(value.receipt); }
  else { if (value.receipt !== undefined) throw new Error("Completed result cannot contain receipt"); parseObservationNotification(value.completion); }
}

function validateObservationList(raw: unknown): void {
  const value = record(raw, "Observation list"); exactKeys(value, ["trust", "observedAt", "instances", "total", "truncated", "includesHistory"], "Observation list");
  if (value.trust !== CROSS_INSTANCE_TRUST) throw new Error("Observation trust marker is invalid"); timestampString(value.observedAt, "Observation timestamp");
  if (!Array.isArray(value.instances) || value.instances.length > MAX_OBSERVATION_LIST_ITEMS) throw new Error("Observation instances are invalid");
  for (const item of value.instances) validateObservedStatus(item);
  const total = nonNegativeInteger(value.total, "Observation instance total");
  if (typeof value.truncated !== "boolean" || value.truncated !== (value.instances.length < total)) throw new Error("Observation list truncation is invalid");
  if (typeof value.includesHistory !== "boolean") throw new Error("Observation history selection is invalid");
}

function validateObservation(raw: unknown): void {
  const value = record(raw, "Instance observation"); exactKeys(value, ["trust", "observedAt", "status", "conversation"], "Instance observation");
  if (value.trust !== CROSS_INSTANCE_TRUST) throw new Error("Observation trust marker is invalid"); timestampString(value.observedAt, "Observation timestamp"); validateObservedStatus(value.status);
  if (value.conversation !== undefined) {
    const conversation = record(value.conversation, "Observation conversation"); exactKeys(conversation, ["messages", "hasEarlier", "nextCursor"], "Observation conversation");
    if (!Array.isArray(conversation.messages) || conversation.messages.length > MAX_OBSERVATION_MESSAGE_LIMIT) throw new Error("Observation messages are invalid");
    for (const item of conversation.messages) {
      const message = record(item, "Observation message"); exactKeys(message, ["type", "text", "timestamp"], "Observation message");
      oneOf(message.type, ["user", "assistant", "other"] as const, "Observation message type");
      if (typeof message.text !== "string" || message.text.length < 1) throw new Error("Observation message text is invalid");
      if (message.timestamp !== undefined) timestampString(message.timestamp, "Observation message timestamp");
    }
    if (typeof conversation.hasEarlier !== "boolean") throw new Error("Observation pagination state is invalid");
    const nextCursor = optionalString(conversation.nextCursor, MAX_OBSERVATION_CURSOR_CHARS);
    if (conversation.hasEarlier !== (nextCursor !== undefined)) throw new Error("Observation pagination cursor is inconsistent");
  }
}

function validateMachine(raw: unknown): void {
  const value = record(raw, "Dock Machine");
  exactKeys(value, ["hostId", "name", "kind", "available", "platform", "homePath", "workspaceRoots"], "Dock Machine");
  boundedString(value.hostId, 128, "Dock Machine ID");
  boundedString(value.name, MAX_DOCK_TOOL_TARGET_CHARS, "Dock Machine name");
  oneOf(value.kind, ["main", "subhost"] as const, "Dock Machine kind");
  if (typeof value.available !== "boolean") throw new Error("Dock Machine availability is invalid");
  const platform = value.platform === undefined ? undefined : oneOf(value.platform, MACHINE_PLATFORMS, "Dock Machine platform");
  if (value.homePath !== undefined && !isPortableAbsoluteLocalPath(boundedString(value.homePath, MAX_DOCK_TOOL_CWD_CHARS, "Dock Machine Home"))) throw new Error("Dock Machine Home must be absolute");
  if (value.workspaceRoots !== undefined) {
    if (!platform || !Array.isArray(value.workspaceRoots) || value.workspaceRoots.length < 1) throw new Error("Dock Machine roots are invalid");
    const roots = value.workspaceRoots.map((root) => boundedString(root, MAX_DOCK_TOOL_CWD_CHARS, "Dock Machine root"));
    if (roots.some((root) => !isPortableLocalRootPath(root, platform as MachinePlatform))) throw new Error("Dock Machine roots are invalid");
  }
}

/**
 * A SubHost reads this status from Main, which may be a newer version. Fields it does not know are
 * ignored rather than rejected: a rejected Machine record drops the whole Main connection.
 */
function validateObservedStatus(raw: unknown): void {
  const value = record(raw, "Observed instance status");
  boundedString(value.id, 128, "Observed instance ID"); optionalString(value.parentId, 128); optionalString(value.key, 128); optionalString(value.name, 256); boundedString(value.cwd, 16_384, "Observed workspace");
  oneOf(value.lifecycle, ["active", "stopping", "stopped", "host_lost", "runtime_error"], "Observed lifecycle"); oneOf(value.execution, ["idle", "running", "failed", "unavailable"], "Observed execution");
  if (typeof value.compacting !== "boolean") throw new Error("Observed compacting state is invalid");
  timestampString(value.executionChangedAt, "Observed execution timestamp"); if (value.runStartedAt !== undefined) timestampString(value.runStartedAt, "Observed run timestamp"); positiveInteger(value.runtimeGeneration, "Observed generation"); optionalString(value.lastError, 2_000);
  if (value.model !== undefined) {
    const model = record(value.model, "Observed model");
    boundedString(model.provider, MAX_MODEL_PROVIDER_CHARS, "Observed model provider"); boundedString(model.id, MAX_MODEL_ID_CHARS, "Observed model ID");
  }
  if (value.persistent !== undefined) parsePersistentStatus(value.persistent);
  if (value.thinkingLevel !== undefined) oneOf(value.thinkingLevel, THINKING_LEVELS, "Observed thinking level");
  optionalString(value.sessionFile, MAX_DOCK_TOOL_CWD_CHARS);
  if (value.reopenable !== undefined && typeof value.reopenable !== "boolean") throw new Error("Observed recovery status is invalid");
  optionalString(value.reply, MAX_OBSERVATION_REPLY_CHARS);
}

function validateWatchReceipt(raw: unknown): void {
  const value = record(raw, "Observation watch receipt"); exactKeys(value, ["watchId", "target", "registeredAt"], "Observation watch receipt");
  boundedString(value.watchId, 128, "Observation watch ID"); validateObservedStatus(value.target); timestampString(value.registeredAt, "Observation registration timestamp");
}

export function parseObservationNotification(raw: unknown): ObservationNotification {
  const value = record(raw, "Observation notification"); exactKeys(value, ["trust", "notice", "watchId", "firedAt", "reason", "target"], "Observation notification");
  if (value.trust !== CROSS_INSTANCE_TRUST || value.notice !== OBSERVATION_DATA_NOTICE) throw new Error("Observation notification trust marker is invalid");
  const watchId = boundedString(value.watchId, 128, "Observation watch ID"); const firedAt = timestampString(value.firedAt, "Observation fired timestamp");
  const reason = oneOf(value.reason, ["idle", "stopped", "host_lost", "runtime_error", "execution_failed", "execution_unavailable"] as const, "Observation terminal reason");
  validateObservedStatus(value.target);
  return { trust: CROSS_INSTANCE_TRUST, notice: OBSERVATION_DATA_NOTICE, watchId, firedAt, reason, target: value.target as ObservationNotification["target"] };
}

function timestampString(raw: unknown, label: string): string {
  const value = boundedString(raw, 128, label); if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} is invalid`); return value;
}
function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const set = new Set(allowed);
  for (const key of Object.keys(value)) if (!set.has(key)) throw new Error(`${label} contains unknown field ${key}`);
}
function record(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) throw new Error(`${label} must be an object`);
  return raw as Record<string, unknown>;
}
function boundedString(raw: unknown, limit: number, label: string, empty = false): string {
  if (typeof raw !== "string" || (!empty && raw.length < 1) || raw.length > limit) throw new Error(`${label} must be a bounded string`);
  return raw;
}
function optionalString(raw: unknown, limit: number): string | undefined {
  if (raw === undefined) return undefined;
  return boundedString(raw, limit, "Optional value", true);
}
function positiveInteger(raw: unknown, label: string): number { if (!Number.isSafeInteger(raw) || (raw as number) < 1) throw new Error(`${label} must be a positive integer`); return raw as number; }
/** Before a first assignment an owner-prompted child can report, but that report answers no work. */
function settledNumber(raw: unknown, label: string): number { return raw === -1 ? -1 : nonNegativeInteger(raw, label); }
function nonNegativeInteger(raw: unknown, label: string): number { if (!Number.isSafeInteger(raw) || (raw as number) < 0) throw new Error(`${label} must be a non-negative integer`); return raw as number; }
function stringArray(raw: unknown, maxItems: number, maxChars: number, label: string): string[] {
  if (!Array.isArray(raw) || raw.length > maxItems) throw new Error(`${label} must be a bounded array`);
  return raw.map((item) => boundedString(item, maxChars, label, true));
}
function oneOf<const T extends readonly string[]>(raw: unknown, values: T, label: string): T[number] {
  if (typeof raw !== "string" || !(values as readonly string[]).includes(raw)) throw new Error(`${label} is invalid`);
  return raw as T[number];
}

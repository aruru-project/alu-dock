import { ASSISTANT_CHILD_THINKING_LEVEL } from "../core/dock-tools.js";
import type { DockToolsMutationPort, DockToolsRequest, DockToolsResult, WorkDeliveryReceipt } from "../core/dock-tools.js";
import type { InstanceSnapshot } from "../core/instance-dto.js";
import { MISSING_WORKING_DIRECTORY } from "../core/local-path.js";
import { systemToolOperation } from "./system-tools.js";

/** What a lead child Work asks about its own child Works (card #674), besides messaging its parent. */
const LEAD_REQUESTS: ReadonlySet<DockToolsRequest["type"]> = new Set(["spawn", "models", "persistent", "interrupt", "stop", "list", "inspect"]);

/**
 * A child Work talks only to its parent: it may message it, and its Worker reports a turn that ended without
 * doing so. A lead also starts and manages child Works of its own, and reaches no other Work.
 */
export function assertChildMayRequest(source: Pick<InstanceSnapshot, "parentId">, request: DockToolsRequest, lead: boolean): void {
  if (source.parentId === undefined || request.type === "send" || request.type === "unreported_stop") return;
  if (lead && LEAD_REQUESTS.has(request.type)) return;
  throw new Error(lead
    ? "A child Work can only message the Work that created it and start, message, check, interrupt or stop its own child Works."
    : "A child Work can only message the Work that created it. Use dock_send to ask it something or to give it your result.");
}

/** The creation of the child Work a spawn request makes; a SubHost finds the child it created for Main by it. */
export function childCreationOperation(spawnOperationId: string): string {
  return systemToolOperation(spawnOperationId, "create");
}

/**
 * Messages between a Work and its own child Works go through the Host they both run on (card #666).
 * One that reaches Main came from a machine whose Alu Dock is older, or named a child Work its machine did not find.
 */
const CHILD_MESSAGES_ELSEWHERE = "Messages between a Work and its child Works are delivered by the machine they run on, and that machine did not take this one. Name the child Work as dock_list shows it; if that does not help, update Alu Dock on that machine.";

/** The Host names the source; neither the sender nor the message text may supply an identity. */
export async function sendDockMessage(
  source: InstanceSnapshot,
  request: Extract<DockToolsRequest, { type: "send" }>,
  port: Pick<DockToolsMutationPort, "send"> & {
    /** Resolves a named target among the Works this source may see. */
    resolveTarget(target: string): InstanceSnapshot;
  },
): Promise<WorkDeliveryReceipt> {
  if (source.parentId !== undefined) throw new Error(CHILD_MESSAGES_ELSEWHERE);
  if (request.target === undefined) throw new Error("Name the Work to message with target.");
  const target = port.resolveTarget(request.target);
  if (target.parentId !== undefined || request.done !== undefined) throw new Error(CHILD_MESSAGES_ELSEWHERE);
  return port.send({
    operationId: request.operationId,
    instanceId: target.id,
    message: {
      type: "message", from: { relation: "peer", id: source.id, name: source.displayName },
      text: request.message, delivery: request.delivery ?? "auto",
    },
  });
}

type CreatePort = Pick<DockToolsMutationPort, "create" | "send">;

/** Creation and handing over a task are separate outcomes. Only the creator can mark a first assignment. */
export async function createDockWork(
  source: InstanceSnapshot,
  request: Extract<DockToolsRequest, { type: "create" }>,
  port: CreatePort,
): Promise<DockToolsResult> {
  const created = await port.create(request);
  if (created.type !== "create") throw new Error("Work creation returned an unexpected result. Inspect Dock before retrying.");
  if (request.task === undefined) return created;
  return { ...created, ...await assignTask(source, created, request.operationId, request.task, "peer", port) };
}

async function assignTask(
  source: InstanceSnapshot, created: Extract<DockToolsResult, { type: "create" }>,
  operationId: string, text: string, relation: "peer" | "parent", port: CreatePort,
): Promise<Omit<Extract<DockToolsResult, { type: "spawn" }>, "type">> {
  try {
    const sent = await port.send({
      operationId, instanceId: created.instance.id,
      message: {
        type: "message", from: { relation, id: source.id, name: source.displayName },
        text, task: true, ...(relation === "parent" ? { number: 0 } : {}),
      },
    });
    return { instance: sent.target, taskStatus: "accepted" };
  } catch (error) {
    return { instance: created.instance, taskStatus: "failed", error: `Work created, but task acceptance was not confirmed. Inspect it before sending the task again. ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** One orchestration path for local and Main-routed children. The owning Host performs each effect. */
export async function spawnDockWorker(
  source: InstanceSnapshot,
  request: Extract<DockToolsRequest, { type: "spawn" }>,
  port: CreatePort,
  /** Supplied only by the Host's resident-assistant identity check, never by the request. */
  residentAssistant = false,
): Promise<Extract<DockToolsResult, { type: "spawn" }>> {
  // Ordinary Works keep the 2026-11-04 inheritance policy. The resident assistant's omitted
  // model goes through the target's normal Pi default; her chat settings are not engineering defaults.
  // Pi still clamps the requested thinking level to what the selected model supports.
  const thinkingLevel = request.thinkingLevel ?? (request.sessionFile ? undefined : residentAssistant ? ASSISTANT_CHILD_THINKING_LEVEL : source.executor.thinkingLevel);
  const operationId = childCreationOperation(request.operationId);
  let created: Awaited<ReturnType<typeof port.create>>;
  try {
    created = await port.create({
      type: "create", operationId, task: request.task,
      cwd: request.cwd ?? source.cwd, name: request.name,
      ...(request.createDirectory ? { createDirectory: true } : {}),
      model: request.model ?? (residentAssistant || request.sessionFile ? undefined : source.executor.model),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      ...(request.persistent ? { persistent: true } : {}),
      child: {
        parentId: source.id,
        ...(request.allowedTools === undefined ? {} : { allowedTools: request.allowedTools }),
        ...(request.withContext ? { withParentContext: true } : {}),
        ...(request.sessionFile === undefined ? {} : { sessionFile: request.sessionFile }),
      },
    });
  } catch (error) {
    // The task may call for a directory that does not exist yet: say how to have Dock create it.
    if (request.createDirectory || !(error instanceof Error) || !error.message.includes(MISSING_WORKING_DIRECTORY)) throw error;
    throw new Error(`${error.message}. If the task calls for this new directory, start the child Work again with createDirectory=true.`);
  }
  if (created.type !== "create") throw new Error("Worker creation returned an unexpected result. Inspect Dock before retrying.");
  return { type: "spawn", ...await assignTask(source, created, operationId, request.task, "parent", port) };
}

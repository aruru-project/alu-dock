import { fileURLToPath } from "node:url";

import { MAX_CONTROL_CWD_CHARS, MAX_INSTANCE_NAME_CHARS } from "../control/protocol.js";
import { parseAssistantKey } from "../core/assistant.js";
import type { ChildRole } from "../core/dock-tools.js";
import type { JsonObject } from "../core/json-value.js";
import { parseWorkRecovery, type WorkRecovery } from "../core/work-progress.js";
import { cloneWorkerConfig } from "../core/worker-config.js";
import { parseAllowedTools } from "../core/worker-tool-policy.js";
import { piWorkerRuntimeEnvironment } from "./pi-runtime-environment.js";

interface WorkInit {
  cwd: string;
  agentDir: string;
  sessionDir?: string;
  sessionFile?: string;
  initialName?: string;
  workerConfig?: JsonObject;
  workRecovery?: WorkRecovery;
}

export interface AssistantWorkerInit extends WorkInit {
  mode: "assistant";
  assistantKey?: string;
}

interface CodingWorkerInit extends WorkInit {
  mode: "coding";
  projectTrusted: boolean;
  /** A child reports to its parent; a lead can also start children. */
  child?: ChildRole;
  /** A child's exact tool ceiling, chosen by its parent. */
  allowedTools?: string[];
  parentConversation?: true;
  forkFrom?: string;
}

export type PiWorkerInitOptions = CodingWorkerInit | AssistantWorkerInit;

export interface PiWorkerLaunch {
  entry: string;
  init: PiWorkerInitOptions;
  environment: NodeJS.ProcessEnv;
}

/** Both modes use one entry. Only coding Works need the bundled command launchers. */
export function piWorkerLaunch(
  init: PiWorkerInitOptions,
  environment: NodeJS.ProcessEnv,
  entry = fileURLToPath(new URL("./pi-worker-entry.js", import.meta.url)),
): PiWorkerLaunch {
  return {
    entry,
    init,
    environment: {
      ...(init.mode === "coding" ? piWorkerRuntimeEnvironment(environment) : environment),
      ALU_DOCK_PI_WORKER: "1",
      PI_CODING_AGENT_DIR: init.agentDir,
    },
  };
}

/** Decode the Host's private input, never a mode or grant from the user's workerConfig. */
export function parsePiWorkerInit(raw: unknown): PiWorkerInitOptions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Worker init is invalid");
  const value = raw as Record<string, unknown>;
  const common: WorkInit = {
    cwd: text(value.cwd, MAX_CONTROL_CWD_CHARS, "Worker cwd"),
    agentDir: text(value.agentDir, MAX_CONTROL_CWD_CHARS, "Worker agent directory"),
    sessionDir: value.sessionDir === undefined ? undefined : text(value.sessionDir, MAX_CONTROL_CWD_CHARS, "Worker session directory"),
    sessionFile: value.sessionFile === undefined ? undefined : text(value.sessionFile, MAX_CONTROL_CWD_CHARS, "Worker session file"),
    initialName: value.initialName === undefined ? undefined : text(value.initialName, MAX_INSTANCE_NAME_CHARS, "Worker initial name"),
    workerConfig: value.workerConfig === undefined ? undefined : cloneWorkerConfig(value.workerConfig),
    workRecovery: value.workRecovery === undefined ? undefined : parseWorkRecovery(value.workRecovery),
  };
  let init: PiWorkerInitOptions;
  if (value.mode === "assistant") {
    init = { ...common, mode: "assistant",
      ...(value.assistantKey === undefined ? {} : { assistantKey: parseAssistantKey(value.assistantKey) }) };
  } else if (value.mode === "coding") {
    if (typeof value.projectTrusted !== "boolean") throw new Error("Worker init project trust is invalid");
    if (value.parentConversation !== undefined && value.parentConversation !== true) throw new Error("Worker parent conversation flag is invalid");
    if (value.child !== undefined && value.child !== "helper" && value.child !== "lead") throw new Error("Worker init child role is invalid");
    init = {
      ...common,
      mode: "coding",
      projectTrusted: value.projectTrusted,
      child: value.child,
      allowedTools: value.allowedTools === undefined ? undefined : parseAllowedTools(value.allowedTools),
      parentConversation: value.parentConversation,
      forkFrom: value.forkFrom === undefined ? undefined : text(value.forkFrom, MAX_CONTROL_CWD_CHARS, "Source session file"),
    };
  } else {
    throw new Error("Worker mode is invalid");
  }
  for (const key of Object.keys(value)) if (!Object.hasOwn(init, key)) throw new Error(`Worker init contains unknown field ${key}`);
  return init;
}

function text(input: unknown, limit: number, label: string): string {
  if (typeof input !== "string" || input.length < 1 || input.length > limit) throw new Error(`${label} is invalid`);
  return input;
}

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { AgentModelListBody, AgentModelState, AgentRequest, ThinkingLevel } from "../core/agent-worker.js";
import type { ModelSpeedRuntime } from "../worker/model-speed-runtime.js";
import { projectPiModelList } from "./pi-model-list.js";
import { requireModel } from "./pi-starting-model.js";

export type PiModelChoice = { key: "model"; model: Model<Api> } | { key: "thinking"; level: ThinkingLevel };

/** Each mode decides how to refresh its catalog and where to save a choice. Report the effective level after applying it. */
export async function dispatchPiModel(
  request: Extract<AgentRequest, { type: "model.list" | "model.set" | "thinking.set" }>,
  { models, speed, current, apply }: {
    models: ModelRuntime;
    speed: ModelSpeedRuntime;
    current: () => AgentModelState;
    apply: (choice: PiModelChoice) => Promise<void>;
  },
): Promise<AgentModelListBody | AgentModelState> {
  if (request.type === "model.list") {
    return {
      ...projectPiModelList(await models.getAvailable(), model => speed.supported(model)),
      availableThinkingLevels: current().availableThinkingLevels,
    };
  }
  await apply(request.type === "model.set"
    ? { key: "model", model: await requireModel(models, request.params.provider, request.params.modelId) }
    : { key: "thinking", level: request.params.level });
  return current();
}

export function projectPiModelState(
  model: Model<Api> | undefined,
  thinkingLevel: ThinkingLevel,
  availableThinkingLevels: readonly ThinkingLevel[],
  persistent: AgentModelState["persistent"],
): AgentModelState {
  return {
    model: model === undefined ? undefined : { provider: model.provider, id: model.id },
    thinkingLevel,
    availableThinkingLevels: [...availableThinkingLevels],
    persistent,
  };
}

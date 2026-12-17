import { getSupportedThinkingLevels, type Model, type Api } from "@earendil-works/pi-ai";
import { getPersistentCapability } from "@earendil-works/pi-coding-agent";
import type { DescribedModel } from "../worker/dock-tools-client.js";
import type { AgentModelInfo } from "../core/agent-worker.js";
import type { ModelSpeedTier } from "../core/model-speed.js";
import {
  MAX_MODEL_ID_CHARS,
  MAX_MODEL_LIST_BYTES,
  MAX_MODEL_LIST_ITEMS,
  MAX_MODEL_NAME_CHARS,
  MAX_MODEL_PROVIDER_CHARS,
} from "../control/protocol.js";

export interface PiModelListBody {
  models: AgentModelInfo[];
  total: number;
  truncated: boolean;
}

/** dock_models describes the same model capabilities as the Work and machine pickers. */
export function describePiModel(model: Model<Api>): DescribedModel {
  return {
    provider: model.provider, id: model.id,
    thinkingLevels: getSupportedThinkingLevels(model),
    persistent: getPersistentCapability(model),
    ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    images: model.input.includes("image"),
  };
}

/** Pi's selectable models in picker order (provider, then display name), within the protocol's model-list bounds. */
export function projectPiModelList(available: readonly Model<Api>[], speeds?: (model: Model<Api>) => ModelSpeedTier[]): PiModelListBody {
  const models = available
    .filter((model) => validReference(model.provider, MAX_MODEL_PROVIDER_CHARS) && validReference(model.id, MAX_MODEL_ID_CHARS))
    .map((model) => ({
      provider: model.provider,
      id: model.id,
      name: displayName(model.name, model.id),
      reasoning: model.reasoning === true,
      persistent: getPersistentCapability(model),
      ...(speeds === undefined ? {} : { speedTiers: speeds(model) }),
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const projected: AgentModelInfo[] = [];
  let bytes = 2;
  for (const model of models.slice(0, MAX_MODEL_LIST_ITEMS)) {
    const itemBytes = Buffer.byteLength(JSON.stringify(model), "utf8") + (projected.length === 0 ? 0 : 1);
    if (bytes + itemBytes > MAX_MODEL_LIST_BYTES) break;
    projected.push(model);
    bytes += itemBytes;
  }
  return { models: projected, total: models.length, truncated: projected.length < models.length };
}

function validReference(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

function displayName(value: unknown, fallback: string): string {
  const name = typeof value === "string" && value.length > 0 ? value : fallback;
  if (name.length <= MAX_MODEL_NAME_CHARS) return name;
  let kept = "";
  for (const character of name) {
    if (kept.length + character.length > MAX_MODEL_NAME_CHARS - 1) break;
    kept += character;
  }
  return `${kept}…`;
}

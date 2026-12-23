import { canRouteCodexInputs, getSupportedThinkingLevels, type Model, type Api } from "@earendil-works/pi-ai";
import { getPersistentCapability } from "@earendil-works/pi-coding-agent";
import type { DescribedModel } from "../worker/dock-tools-client.js";
import { modelKey } from "../core/model-capabilities.js";
import type { AgentModelInfo } from "../core/agent-worker.js";
import type { ModelSpeedTier } from "../core/model-speed.js";
import {
  type ModelCapabilitiesResult, type ModelCapabilityChange, type ModelCapabilityInfo,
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
    .filter(validModel)
    .map((model) => ({
      provider: model.provider,
      id: model.id,
      name: displayName(model.name, model.id),
      reasoning: model.reasoning === true,
      persistent: getPersistentCapability(model),
      ...(speeds === undefined ? {} : { speedTiers: speeds(model) }),
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  return boundedList(models);
}

/** Settings show all eligible channels, including hidden models. Keep an
 * unavailable saved channel editable even when its extension is not loaded. */
export function projectPiCapabilities(available: readonly Model<Api>[], settings: readonly ModelCapabilityChange[]): ModelCapabilitiesResult {
  const rows = new Map<string, ModelCapabilityInfo>();
  for (const { provider, id, persistent = false, agentMessage = false } of settings) {
    rows.set(modelKey({ provider, id }), { provider, id, persistent, agentMessage });
  }
  for (const model of available) {
    if (!validModel(model) || !canRouteCodexInputs(model)) continue;
    rows.set(modelKey(model), {
      provider: model.provider, id: model.id, name: displayName(model.name, model.id),
      persistent: !!getPersistentCapability(model), agentMessage: model.codexInputs?.agentMessage === true,
    });
  }
  return boundedList([...rows.values()]);
}

function validModel(model: Model<Api>): boolean {
  return validReference(model.provider, MAX_MODEL_PROVIDER_CHARS) && validReference(model.id, MAX_MODEL_ID_CHARS);
}

function boundedList<T>(models: T[]) {
  const projected: T[] = [];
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

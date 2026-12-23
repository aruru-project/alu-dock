import { resolveCodexUrl, type CodexInputs, type CodexRoute } from "@earendil-works/pi-ai";

import type { ModelCapabilityChange } from "../control/protocol.js";
import { modelKey } from "../core/model-capabilities.js";
import defaults from "../shared/direct-model-capabilities.json" with { type: "json" };

// Preserve the previous direct subscription out of the box. Never grant that
// default to a relay or a replacement extension. Explicit settings apply to
// the named channel and model, not to other channels with the same model ID.
const direct = new Map(defaults.map(model => [modelKey(model), model]));

export function piModelInputs(settings: readonly ModelCapabilityChange[]) {
  const overrides = new Map(settings.map(model => [modelKey(model), model]));
  return (route: CodexRoute): CodexInputs | undefined => {
    const key = modelKey(route);
    const selected = overrides.get(key);
    const initial = direct.get(key);
    const fallback = initial && !route.extensionStream && route.api === "openai-codex-responses"
      && resolveCodexUrl(route.baseUrl) === resolveCodexUrl() ? initial : undefined;
    const persistent = selected?.persistent ?? fallback?.persistent ?? false;
    const agentMessage = selected?.agentMessage ?? fallback?.agentMessage ?? false;
    return persistent || agentMessage ? { persistent, agentMessage } : undefined;
  };
}

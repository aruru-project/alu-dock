import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

type PayloadHook = NonNullable<SimpleStreamOptions["onPayload"]>;

/** Apply the workspace budget only to replies. Leave the SDK's handoff, memory jobs,
 * context-window clamps and transports that omit output limits alone. */
export function limitReply(hook: PayloadHook, limit: number): PayloadHook {
  return async (payload, model) => {
    const result = await hook(payload, model);
    const body = result === undefined ? payload : result;
    if (!object(body)) return result;
    // Reduce only an existing output field. Never introduce a provider option that its
    // SDK/extension deliberately left out, nor crop the response or tool calls locally.
    for (const container of [undefined, "generationConfig", "generation_config", "inferenceConfig"]) {
      const options = container ? body[container] : body;
      if (!object(options)) continue;
      for (const field of ["max_output_tokens", "max_completion_tokens", "max_tokens", "maxOutputTokens", "maxTokens"]) {
        const value = options[field];
        if (typeof value !== "number" || value <= limit) continue;
        // The SDK has already enforced the Responses minimum. Google uses the same
        // spelling inside generation_config but has no such minimum.
        let ceiling = !container && field === "max_output_tokens" ? Math.max(16, limit) : limit;
        // For budget-based thinking the total has to exceed the explicit thinking
        // budget. Keep that selection intact and leave room for the requested reply.
        const extra = container === "inferenceConfig" ? body.additionalModelRequestFields : body;
        const thinking = object(extra) ? extra.thinking : undefined;
        if (object(thinking) && thinking.type === "enabled" && typeof thinking.budget_tokens === "number") {
          ceiling += thinking.budget_tokens;
        }
        if (value <= ceiling) return result;
        const capped = { ...options, [field]: ceiling };
        return container ? { ...body, [container]: capped } : capped;
      }
    }
    return result;
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

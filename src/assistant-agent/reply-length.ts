import { normalizeContext } from "@earendil-works/pi-ai";
import { adjustMaxTokensForThinking, clampMaxTokensToContext, clampReasoning } from "@earendil-works/pi-ai/api/simple-options";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** This Work owns one runtime across New and Reload. Give Pi a budget before it builds
 * the request. A handoff, a summary rewrite or an extension's own call is not a chat turn. */
export function configureReplyBudget(models: ModelRuntime, limitForSession: (id: string) => number | undefined): void {
  const stream = models.streamSimple.bind(models);
  models.streamSimple = (model, context, options) => {
    const limit = options?.sessionId && limitForSession(options.sessionId);
    const ceiling = Math.min(model.maxTokens, options?.maxTokens ?? model.maxTokens);
    if (!limit || limit >= ceiling) return stream(model, context, options);

    const level = clampReasoning(options?.reasoning);
    if (!level) return stream(model, context, { ...options, maxTokens: limit });

    // Use one SDK allocation for both the shared ceiling and token-based thinking.
    // The per-call model copy keeps transports that add thinking themselves inside it.
    const room = clampMaxTokensToContext(model, normalizeContext(context), ceiling);
    const { maxTokens, thinkingBudget } = adjustMaxTokensForThinking(limit, room, level, options?.thinkingBudgets);
    return stream({ ...model, maxTokens }, context, {
      ...options, maxTokens, thinkingBudgets: { ...options?.thinkingBudgets, [level]: thinkingBudget },
    });
  };
}

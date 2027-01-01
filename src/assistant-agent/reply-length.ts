import { hasApi, normalizeContext } from "@earendil-works/pi-ai";
import { getGoogleBudget, resolveGoogleThinkingLevel, usesGoogleThinkingLevel } from "@earendil-works/pi-ai/api/google-shared";
import { adjustMaxTokensForThinking, clampMaxTokensToContext, clampReasoning, clampThinkingBudgetToAnswerRoom, MIN_ANSWER_TOKENS } from "@earendil-works/pi-ai/api/simple-options";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Budget only this Work's conversation. Handoffs, summary rewrites and calls
 * made by extensions keep their own options. Pi builds the provider request. */
export function limitReplies(stream: ModelRuntime["streamSimple"], limit: number, sessionId: () => string): ModelRuntime["streamSimple"] {
  return (model, context, options) => {
    const ceiling = Math.min(model.maxTokens, options?.maxTokens ?? model.maxTokens);
    if (options?.sessionId !== sessionId() || limit >= ceiling) return stream(model, context, options);
    if (!options.reasoning) return stream(model, context, { ...options, maxTokens: limit });

    const room = clampMaxTokensToContext(model, normalizeContext(context), ceiling);
    // Pi's Gemini token budgets differ from the common table. Keep the model's
    // own choice (including dynamic thinking) unless it would fill the response.
    if ((hasApi(model, "google-generative-ai") || hasApi(model, "google-vertex")) && !usesGoogleThinkingLevel(model)) {
      const level = resolveGoogleThinkingLevel(model, options.reasoning);
      const budget = getGoogleBudget(model, level, options.thinkingBudgets);
      if (budget >= 0) {
        const available = clampThinkingBudgetToAnswerRoom(budget, room);
        const thinkingBudgets = available < budget ? { ...options.thinkingBudgets, [clampReasoning(level)!]: available } : options.thinkingBudgets;
        return stream(model, context, { ...options, maxTokens: Math.min(room, limit + budget), thinkingBudgets });
      }
    }
    // Pi reserves this much answer room when splitting a shared ceiling. A smaller
    // allowance would cut even minimal thinking below its supported budget.
    const { maxTokens } = adjustMaxTokensForThinking(Math.max(limit, MIN_ANSWER_TOKENS), room, options.reasoning, options.thinkingBudgets);
    // Some Pi transports add thinking to the supplied maxTokens. Limit the model
    // for this call too so that they cannot add the same allowance twice.
    return stream({ ...model, maxTokens }, context, { ...options, maxTokens });
  };
}

import { createMiddleware } from "langchain";
import { z } from "zod";

const LAST_CALL_NOTE =
  "This is your last step for this reply, tools are off now. Tell the user what you already did " +
  "(name every record you changed), what is left undone, and offer to continue in the next message.";

/**
 * Caps the model calls of one turn. The last allowed call runs with tool_choice "none",
 * so a turn too big for one reply (e.g. "update all 500 games") still ends with an answer
 * that says what was done, instead of hitting LangGraph's recursion limit with no answer.
 */
export function createModelCallBudgetMiddleware(maxModelCalls: number) {
  return createMiddleware({
    name: "ModelCallBudgetMiddleware",
    stateSchema: z.object({
      turnModelCalls: z.number().default(0),
      // Read by the stream adapter: the UI offers a "Continue" button under the answer.
      budgetSpent: z.boolean().default(false),
    }),
    // Reset at the start, not the end: a failed turn never reaches afterAgent.
    beforeAgent: () => ({ turnModelCalls: 0, budgetSpent: false }),
    afterModel: (state) => {
      const turnModelCalls = state.turnModelCalls + 1;
      return turnModelCalls >= maxModelCalls ? { turnModelCalls, budgetSpent: true } : { turnModelCalls };
    },
    wrapModelCall(request, handler) {
      if (request.state.turnModelCalls < maxModelCalls - 1) {
        return handler(request);
      }
      return handler({
        ...request,
        toolChoice: "none",
        systemMessage: request.systemMessage.concat(LAST_CALL_NOTE),
      });
    },
  });
}

import { AIMessage, ToolMessage, createMiddleware } from "langchain";

const UNKNOWN_TOOL_RESULT =
  "No result: the turn was interrupted before this call returned one. The call may or may not have been executed, " +
  "check the current state before you repeat it.";

/**
 * Providers reject a history in which a tool call has no result, and the call stays in the thread,
 * so every later message of the session would fail. A turn stopped while its tools ran leaves such
 * calls, and so does an edit that forks from an approval nobody answered. They get a result here,
 * in the model request only, which also covers a server restart and threads that are already broken.
 */
export function createUnansweredToolCallsMiddleware() {
  return createMiddleware({
    name: "UnansweredToolCallsMiddleware",
    async wrapModelCall(request, handler) {
      const answeredIds = new Set(
        request.messages.filter((message) => ToolMessage.isInstance(message)).map((message) => message.tool_call_id),
      );

      return handler({
        ...request,
        messages: request.messages.flatMap((message) => {
          const toolCalls = AIMessage.isInstance(message) ? message.tool_calls ?? [] : [];
          return [
            message,
            ...toolCalls.filter((toolCall) => !answeredIds.has(toolCall.id!)).map((toolCall) => new ToolMessage({
              name: toolCall.name,
              tool_call_id: toolCall.id!,
              status: "error",
              content: UNKNOWN_TOOL_RESULT,
            })),
          ];
        }),
      });
    },
  });
}

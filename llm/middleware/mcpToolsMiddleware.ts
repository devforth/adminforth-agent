import { ToolMessage } from "@langchain/core/messages";
import { isGraphInterrupt } from "@langchain/langgraph";
import type { ClientTool } from "@langchain/core/tools";
import { createMiddleware, ToolInvocationError } from "langchain";
import { logger, type IAdminForth } from "adminforth";
import { formatToolCall } from "../../tools/toolLabels.js";
import {
  createToolCallTracker,
  type ToolCallEventSink,
} from "../../domain/toolCallEvents.js";
import type { AgentEventEmitter } from "../../domain/agentEvents.js";
import type { SequenceDebugCollector } from "./sequenceDebug.js";
import type { MidConversationToolMessage } from "../agentModels.js";
import { getErrorDetails, getErrorMessage, isAbortError } from "../../shared/errors.js";

function getLoadedToolName(message: unknown) {
  if (!ToolMessage.isInstance(message) || message.name !== "fetch_tool_schema") {
    return undefined;
  }

  const content =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .map((block) =>
              typeof block === "string"
                ? block
                : "text" in block
                  ? block.text
                  : "",
            )
            .join("")
        : "";

  try {
    const parsed = JSON.parse(content) as { status?: number; name?: string };
    return parsed.status === 200 ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adds the MCP tools loaded with fetch_tool_schema to the next model calls, routes their calls,
 * and reports every tool call to the processing timeline.
 */
export function createMcpToolsMiddleware(
  dynamicTools: Record<string, ClientTool>,
  adminforth: IAdminForth,
  midConversationToolMessage?: MidConversationToolMessage,
) {
  const loadedDynamicToolName = (message: unknown) => {
    const toolName = getLoadedToolName(message);
    return toolName && toolName in dynamicTools ? toolName : undefined;
  };
  const loadedDynamicToolNames = (messages: unknown[]) =>
    [...new Set(messages.flatMap((message) => loadedDynamicToolName(message) ?? []))];

  return createMiddleware({
    name: "McpToolsMiddleware",
    async wrapModelCall(request, handler) {
      if (midConversationToolMessage) {
        return handler({
          ...request,
          messages: request.messages.flatMap((message) => {
            const toolName = loadedDynamicToolName(message);
            return toolName ? [message, midConversationToolMessage(dynamicTools[toolName])] : [message];
          }),
        });
      }

      return handler({
        ...request,
        tools: [
          ...request.tools,
          ...loadedDynamicToolNames(request.state.messages).map((toolName) => dynamicTools[toolName]),
        ],
      });
    },
    async wrapToolCall(request, handler) {
      const startedAt = Date.now();
      if (!request.toolCall.id) {
        throw new Error(`Tool call "${request.toolCall.name}" has no id.`);
      }

      const toolCallId = request.toolCall.id;
      const { abortSignal, emit, sequenceDebugSink } = request.runtime.context as {
        abortSignal?: AbortSignal;
        emit?: AgentEventEmitter;
        sequenceDebugSink: SequenceDebugCollector;
      };
      const emitToolCall: ToolCallEventSink = (event) => {
        sequenceDebugSink.handleToolCallEvent(event);
        void emit?.({
          type: "tool-call",
          data: event,
        });
      };
      const toolArgs = (request.toolCall.args ?? {}) as Record<string, unknown>;
      const toolCallTracker = createToolCallTracker({
        emit: emitToolCall,
        toolCallId,
        toolName: request.toolCall.name,
        toolInfo: formatToolCall(adminforth, request.toolCall.name, toolArgs),
        input: toolArgs,
        startedAt,
      });
      toolCallTracker.start();

      try {
        const result = request.toolCall.name in dynamicTools
          ? await handler({
              ...request,
              tool: dynamicTools[request.toolCall.name],
            })
          : await handler(request);

        toolCallTracker.finishSuccess(result);
        return result;
      } catch (error) {
        if (
          isGraphInterrupt(error)
          || abortSignal?.aborted
          || isAbortError(error)
        ) {
          throw error;
        }

        // LangChain puts the stack of the cause into the message of a ToolInvocationError
        const message = getErrorMessage(ToolInvocationError.isInstance(error) ? error.toolError : error);

        logger.error(
          `Error calling tool "${request.toolCall.name}": ${getErrorDetails(error)}`,
        );
        toolCallTracker.finishError(`Error: ${message}`);
        return new ToolMessage({
          name: request.toolCall.name,
          tool_call_id: toolCallId,
          status: "error",
          content: `Error: ${message}`,
        })
      }
    },
  });
}

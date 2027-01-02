import type { ApprovalRequest } from "../tools/approvalFormatter.js";
import type { AgentStreamChunk, PendingInterrupt } from "../domain/turnTypes.js";

// Only tokens emitted by the model node(s) are surfaced to the user; other
// graph nodes (tools, summarization, etc.) are internal.
const STREAMABLE_NODES = ["model", "model_request"];

function getInterruptItems(interrupt: unknown): unknown[] {
  return Array.isArray(interrupt) ? interrupt : [interrupt];
}

/**
 * Pull the tool calls out of one interrupt's action requests so they can be described
 * to the user. Drops entries the provider did not name.
 */
function toApprovalRequests(actionRequests: unknown[]): ApprovalRequest[] {
  return actionRequests.flatMap((actionRequest: any) => {
    const toolName = actionRequest?.name ?? actionRequest?.action;

    return typeof toolName === "string" && toolName
      ? [{ toolName, args: (actionRequest?.args ?? {}) as Record<string, unknown> }]
      : [];
  });
}

/**
 * Normalize raw LangGraph interrupt object(s) into provider-agnostic descriptors, each
 * carrying the tool calls it is waiting on. Kept in the llm layer so the LangGraph
 * interrupt shape never reaches the app.
 */
export function normalizeInterrupts(interrupt: unknown): PendingInterrupt[] {
  return getInterruptItems(interrupt).flatMap((item) => {
    const value = item && typeof item === "object" && "value" in item
      ? (item as { value: unknown }).value
      : item;
    const actionRequests = value && typeof value === "object"
      ? (value as { actionRequests?: unknown }).actionRequests
      : undefined;
    const interruptId = item && typeof item === "object"
      ? (item as { id?: unknown }).id
      : undefined;

    return typeof interruptId === "string" && Array.isArray(actionRequests)
      ? [{
          id: interruptId,
          count: actionRequests.length,
          requests: toApprovalRequests(actionRequests),
        }]
      : [];
  });
}

type RawStreamEntry =
  | ["messages", [any, any]]
  | ["updates", Record<string, any>];

function extractBlocks(token: any): any[] {
  // OpenAI Responses' final response.completed chunk has content [], but its contentBlocks rebuild the whole reasoning
  // summary from response_metadata.output, which already streamed as deltas. Every delta that carries text or reasoning
  // has it in content; Anthropic and Gemini contentBlocks are built from content alone.
  if (Array.isArray(token?.content) && token.content.length === 0) {
    return [];
  }
  if (Array.isArray(token?.contentBlocks)) {
    return token.contentBlocks;
  }
  if (Array.isArray(token?.content)) {
    return token.content;
  }
  return [];
}

/**
 * Convert one raw LangGraph stream entry into zero or more normalized chunks.
 * Pure and synchronous so the parsing rules can be unit-tested in isolation.
 */
export function parseRawStreamChunk(entry: RawStreamEntry): AgentStreamChunk[] {
  const [mode, chunk] = entry;

  if (mode === "updates") {
    if (chunk && typeof chunk === "object" && "__interrupt__" in chunk) {
      const interrupt = (chunk as Record<string, unknown>).__interrupt__;
      return [{
        kind: "interrupt",
        interrupt,
        descriptors: normalizeInterrupts(interrupt),
      }];
    }
    const updates: any[] = chunk && typeof chunk === "object" ? Object.values(chunk) : [];
    if (updates.some((update) => update?.budgetSpent === true)) {
      return [{ kind: "continue-offer" }];
    }
    // read from the complete message: the tokens of some models (Gemini) carry no tool calls
    const callsTools = updates.some((update) => update?.messages?.some?.((message: any) => message?.tool_calls?.length));
    return callsTools ? [{ kind: "tool-call" }] : [];
  }

  const [token, metadata] = chunk as [any, any];
  const nodeName =
    typeof metadata?.langgraph_node === "string" ? metadata.langgraph_node : "";

  if (nodeName && !STREAMABLE_NODES.includes(nodeName)) {
    return [];
  }
  // When model_request returns an AIMessage whose id no streamed token carried (token callback without { chunk }, a
  // middleware that replaces the message, a cached response), @langchain/langgraph >= 1.6.0 emits it again, whole, at
  // node end. That copy's metadata has name === langgraph_node; model tokens never do (their name is the model's
  // runName, which is usually unset).
  if (nodeName && metadata?.name === nodeName) {
    return [];
  }

  const blocks = extractBlocks(token);
  const chunks: AgentStreamChunk[] = [];

  const reasoning = blocks
    .filter((block: any) => block?.type === "reasoning")
    .map((block: any) => String(block.reasoning ?? ""))
    .join("");
  const text = blocks
    .filter((block: any) => block?.type === "text")
    .map((block: any) => String(block.text ?? ""))
    .join("");

  if (reasoning) {
    chunks.push({ kind: "reasoning", delta: reasoning });
  }
  if (text) {
    chunks.push({ kind: "text", delta: text, step: metadata?.langgraph_step });
  }

  return chunks;
}

/**
 * Adapt the raw LangGraph `["messages" | "updates", ...]` stream into a typed
 * `AgentStreamChunk` stream for the application layer.
 */
export async function* adaptRawStream(
  raw: AsyncIterable<RawStreamEntry>,
): AsyncGenerator<AgentStreamChunk> {
  for await (const entry of raw) {
    for (const chunk of parseRawStreamChunk(entry)) {
      yield chunk;
    }
  }
}

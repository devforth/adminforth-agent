import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from 'langchain';
import { z } from 'zod';
import { AgentRuntime } from '../llm/agentRuntime.js';
import { adaptRawStream } from '../llm/streamAdapter.js';
import type { AgentStreamChunk } from '../domain/turnTypes.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import { createSequenceDebugCollector } from '../llm/middleware/sequenceDebug.js';

// A turn the model never finishes on its own (e.g. "update all 500 games") used to run
// into LangGraph's recursion limit and fail with a raw GraphRecursionError: no answer,
// and no word on which records were already changed. These tests drive the REAL
// AgentRuntime with a model that calls a tool for as long as it is allowed to.

/**
 * Calls `lookup` on every call, unless the agent binds it with tool_choice "none" or it has
 * already called the tool `toolCallsBeforeAnswer` times.
 */
class ToolLoopModel extends BaseChatModel {
  readonly toolChoices: unknown[] = [];
  private boundToolChoice: unknown;

  constructor(private readonly toolCallsBeforeAnswer = Infinity) {
    super({});
  }

  _llmType() {
    return 'tool-loop';
  }

  _combineLLMOutput() {
    return [];
  }

  bindTools(_tools: unknown, options?: any) {
    this.boundToolChoice = options?.tool_choice;
    return this;
  }

  async _generate(): Promise<ChatResult> {
    this.toolChoices.push(this.boundToolChoice);
    const message =
      this.boundToolChoice === 'none' || this.toolChoices.length > this.toolCallsBeforeAnswer
        ? new AIMessage({ content: 'Checked 2 records, more are left. Continue?' })
        : new AIMessage({
            content: '',
            tool_calls: [{ id: `call_${this.toolChoices.length}`, name: 'lookup', args: {} }],
          });
    return { generations: [{ text: String(message.content), message }], llmOutput: {} };
  }
}

const lookup = tool(async () => 'one more record', {
  name: 'lookup',
  description: 'Looks up the next record.',
  schema: z.object({}),
});

function buildRuntime(maxModelCallsPerTurn?: number, toolCallsBeforeAnswer?: number) {
  const model = new ToolLoopModel(toolCallsBeforeAnswer);
  const checkpointer = new MemorySaver();
  const runtime = new AgentRuntime({
    name: 'test-agent',
    getAdminforth: () =>
      ({ config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/' } }) as any,
    getCheckpointer: () => checkpointer,
    toolProvider: {
      open: async () => ({
        instructions: 'MCP_RULES',
        baseTools: [lookup],
        dynamicTools: {},
        approvalToolNames: [],
        close: async () => {},
      }),
    },
    steerBuffer: new SteerBuffer(),
    maxModelCallsPerTurn,
  } as any);

  async function run(prompt: string) {
    const stream = await runtime.stream({
      models: { model: model as any, summaryModel: model as any },
      systemPrompt: 'STATIC_PROMPT',
      input: { messages: [new HumanMessage(prompt)] } as any,
      context: {
        adminUser: { pk: 'u1', dbUser: { email: 'admin@x.io' } } as any,
        userTimeZone: 'UTC',
        sessionId: 's1',
        turnId: 't1',
        adminPublicOrigin: 'https://admin.example',
      },
      observability: { sequenceDebugSink: createSequenceDebugCollector() },
    });
    const chunks: AgentStreamChunk[] = [];
    for await (const chunk of adaptRawStream(stream as any)) {
      chunks.push(chunk);
    }
    return chunks.filter((chunk) => chunk.kind !== 'tool-call');
  }

  return { model, run };
}

describe('model call budget per turn', () => {
  it('makes the last allowed model call without tools, so the turn ends with an answer', async () => {
    const { model, run } = buildRuntime(3);

    await run('update all games');

    expect(model.toolChoices).toEqual([undefined, undefined, 'none']);
  });

  it('gives every turn of a session the full budget again', async () => {
    const { model, run } = buildRuntime(3);

    await run('update all games');
    await run('continue');

    expect(model.toolChoices).toEqual([undefined, undefined, 'none', undefined, undefined, 'none']);
  });

  it('offers to continue after the answer when the budget runs out', async () => {
    const { run } = buildRuntime(3);

    const chunks = await run('update all games');

    expect(chunks.map((chunk) => chunk.kind)).toEqual(['text', 'continue-offer']);
  });

  it('does not offer to continue when the model answers within the budget', async () => {
    const { run } = buildRuntime(3, 1);

    const chunks = await run('update one game');

    expect(chunks.map((chunk) => chunk.kind)).toEqual(['text']);
  });

  it('ends a looping turn with an answer under the default budget, not a recursion error', async () => {
    const { model, run } = buildRuntime();

    await run('update all games');

    expect(model.toolChoices.at(-1)).toBe('none');
  });
});

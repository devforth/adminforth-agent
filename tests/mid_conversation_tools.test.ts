import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from 'langchain';
import { z } from 'zod';
import { AgentRuntime } from '../llm/agentRuntime.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import { createSequenceDebugCollector } from '../llm/middleware/sequenceDebug.js';
import { createFetchToolSchemaTool } from '../tools/fetchToolSchema.js';

const AGGREGATE_MCP_TOOL = { name: 'aggregate', description: 'Aggregates records.', inputSchema: { type: 'object' } };

const script = () => [
  new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name: 'fetch_tool_schema', args: { toolName: 'aggregate' } }] }),
  new AIMessage({ content: '', tool_calls: [{ id: 'call_2', name: 'aggregate', args: { resourceId: 'cars' } }] }),
  new AIMessage({ content: 'There are 3 cars.' }),
  new AIMessage({ content: 'Still 3.' }),
];

class ScriptedModel extends BaseChatModel {
  readonly invocations: BaseMessage[][] = [];
  readonly boundToolNames: string[][] = [];

  constructor(private readonly script: AIMessage[]) {
    super({});
  }

  _llmType() {
    return 'scripted';
  }

  _combineLLMOutput() {
    return [];
  }

  bindTools(tools: Array<{ name: string }>) {
    this.boundToolNames.push(tools.map((boundTool) => boundTool.name));
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.invocations.push(messages);
    const message = this.script[this.invocations.length - 1];
    return { generations: [{ text: String(message.content), message }], llmOutput: {} };
  }
}

const midConversationToolMessage = (loadedTool: { name: string }) => new SystemMessage(`tool: ${loadedTool.name}`);

function buildRuntime(withMidConversationTools: boolean, messages = script()) {
  const model = new ScriptedModel(messages);
  const checkpointer = new MemorySaver();
  const runtime = new AgentRuntime({
    name: 'test-agent',
    getAdminforth: () =>
      ({ config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/', resources: [] } }) as any,
    getCheckpointer: () => checkpointer,
    toolProvider: {
      open: async () => ({
        instructions: 'MCP_RULES',
        baseTools: [createFetchToolSchemaTool([AGGREGATE_MCP_TOOL] as any, [AGGREGATE_MCP_TOOL] as any)],
        dynamicTools: {
          aggregate: tool(async () => 'rows: 3', {
            name: 'aggregate',
            description: 'Aggregates records.',
            schema: z.object({ resourceId: z.string() }),
          }),
        },
        approvalToolNames: [],
        close: async () => {},
      }),
    },
    steerBuffer: new SteerBuffer(),
  } as any);

  async function run(prompt: string, turnId: string) {
    const stream = await runtime.stream({
      models: {
        model: model as any,
        summaryModel: model as any,
        midConversationToolMessage: withMidConversationTools ? midConversationToolMessage : undefined,
      },
      systemPrompt: 'STATIC_PROMPT',
      input: { messages: [new HumanMessage(prompt)] } as any,
      context: {
        adminUser: { pk: 'u1', dbUser: { email: 'admin@x.io' } } as any,
        userTimeZone: 'UTC',
        sessionId: 's1',
        turnId,
        adminPublicOrigin: 'https://admin.example',
      },
      observability: { sequenceDebugSink: createSequenceDebugCollector() },
    });
    for await (const _ of stream as AsyncIterable<unknown>);
  }

  return { model, run };
}

const describeMessages = (messages: BaseMessage[]) =>
  messages.slice(1).map((message) =>
    ToolMessage.isInstance(message) ? `tool ${message.name}: ${message.content}` : `${message.type}: ${message.text}`,
  );

describe('tools loaded with fetch_tool_schema', () => {
  it('come in a message after the fetch_tool_schema result, the tool list stays the same and the tool runs', async () => {
    const { model, run } = buildRuntime(true);

    await run('how many cars?', 't1');
    await run('and now?', 't2');

    expect(model.boundToolNames).toEqual(Array(4).fill(['fetch_tool_schema']));
    expect(describeMessages(model.invocations[3])).toEqual([
      'human: how many cars?',
      'ai: ',
      'tool fetch_tool_schema: {\n  "status": 200,\n  "name": "aggregate",\n  "loaded": true\n}',
      'system: tool: aggregate',
      'ai: ',
      'tool aggregate: rows: 3',
      'ai: There are 3 cars.',
      'human: and now?',
    ]);
    expect(describeMessages(model.invocations[2])).toEqual(describeMessages(model.invocations[3]).slice(0, 6));
  });

  it('are appended to the tool list when the model can not take tools mid-conversation', async () => {
    const { model, run } = buildRuntime(false);

    await run('how many cars?', 't1');

    expect(model.boundToolNames).toEqual([['fetch_tool_schema'], ['fetch_tool_schema', 'aggregate'], ['fetch_tool_schema', 'aggregate']]);
    expect(model.invocations[2].filter((message) => SystemMessage.isInstance(message))).toHaveLength(1);
    expect(describeMessages(model.invocations[2]).at(-1)).toBe('tool aggregate: rows: 3');
  });

  it('run also when the model calls them without loading them first', async () => {
    const { model, run } = buildRuntime(false, script().slice(1));

    await run('how many cars?', 't1');

    expect(describeMessages(model.invocations[1]).at(-1)).toBe('tool aggregate: rows: 3');
  });
});

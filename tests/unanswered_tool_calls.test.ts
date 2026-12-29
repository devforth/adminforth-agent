import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from 'langchain';
import { z } from 'zod';
import { AgentRuntime } from '../llm/agentRuntime.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import { createSequenceDebugCollector } from '../llm/middleware/sequenceDebug.js';

// Providers reject a history in which a tool call has no result ("No tool output found for
// function call ..."), and the call stays in the thread, so every later message of the session
// would fail too. These tests drive the REAL AgentRuntime and check what the model receives.

/** Calls `update_record` on the first call and answers with text on the next ones. */
class UpdateOnceModel extends BaseChatModel {
  readonly invocations: BaseMessage[][] = [];

  constructor() {
    super({});
  }

  _llmType() {
    return 'update-once';
  }

  _combineLLMOutput() {
    return [];
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.invocations.push(messages);
    const message = this.invocations.length === 1
      ? new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name: 'update_record', args: {} }] })
      : new AIMessage({ content: 'ok' });
    return { generations: [{ text: String(message.content), message }], llmOutput: {} };
  }
}

function buildRuntime({ runTool, approvalToolNames = [] }: {
  runTool: () => Promise<string>;
  approvalToolNames?: string[];
}) {
  const model = new UpdateOnceModel();
  const checkpointer = new MemorySaver();
  const runtime = new AgentRuntime({
    name: 'test-agent',
    getAdminforth: () =>
      ({ config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/', resources: [] } }) as any,
    getCheckpointer: () => checkpointer,
    toolProvider: {
      open: async () => ({
        instructions: 'MCP_RULES',
        baseTools: [tool(runTool, { name: 'update_record', description: 'Updates a record.', schema: z.object({}) })],
        dynamicTools: {},
        approvalToolNames,
        close: async () => {},
      }),
    },
    steerBuffer: new SteerBuffer(),
  } as any);
  const models = { model: model as any, summaryModel: model as any };
  const adminUser = { pk: 'u1', dbUser: { email: 'admin@x.io' } } as any;
  const adminPublicOrigin = 'https://admin.example';

  async function run(prompt: string, options: { abortSignal?: AbortSignal; branchFromCheckpointId?: string } = {}) {
    const stream = await runtime.stream({
      models,
      systemPrompt: 'STATIC_PROMPT',
      input: { messages: [new HumanMessage(prompt)] } as any,
      branchFromCheckpointId: options.branchFromCheckpointId,
      context: {
        adminUser,
        userTimeZone: 'UTC',
        sessionId: 's1',
        turnId: prompt,
        adminPublicOrigin,
        abortSignal: options.abortSignal,
      },
      observability: { sequenceDebugSink: createSequenceDebugCollector() },
    });
    for await (const _ of stream as AsyncIterable<unknown>);
  }

  const getTipCheckpointId = () =>
    runtime.getLatestCheckpointId({ models, sessionId: 's1', adminUser, adminPublicOrigin });

  return { model, run, getTipCheckpointId };
}

const describeMessages = (messages: BaseMessage[]) =>
  messages.slice(1).map((message) => {
    if (ToolMessage.isInstance(message)) {
      return `result of ${message.tool_call_id}: ${message.content}`;
    }
    const toolCallIds = AIMessage.isInstance(message) ? message.tool_calls!.map((toolCall) => toolCall.id) : [];
    return toolCallIds.length > 0 ? `calls ${toolCallIds}` : `${message.type}: ${message.text}`;
  });

// The tool may have finished after the stop, so the model must not read it as "nothing was changed".
const UNKNOWN_RESULT = expect.stringMatching(/^result of call_1: .*may or may not have been executed/);

describe('tool calls left without a result', () => {
  it('get one in every message after a turn stopped while its tool was running', async () => {
    const abortController = new AbortController();
    const { model, run } = buildRuntime({
      runTool: () => {
        abortController.abort();
        return new Promise(() => {});
      },
    });

    await expect(run('rename it', { abortSignal: abortController.signal })).rejects.toThrow(/abort/i);
    await run('are you there?');
    await run('and now?');

    expect(model.invocations.slice(1).map(describeMessages)).toEqual([
      ['human: rename it', 'calls call_1', UNKNOWN_RESULT, 'human: are you there?'],
      ['human: rename it', 'calls call_1', UNKNOWN_RESULT, 'human: are you there?', 'ai: ok', 'human: and now?'],
    ]);
  });

  it('get one when an edited message follows an approval nobody answered', async () => {
    const { model, run, getTipCheckpointId } = buildRuntime({
      runTool: async () => 'updated',
      approvalToolNames: ['update_record'],
    });

    await run('rename it');
    await run('edited message', { branchFromCheckpointId: (await getTipCheckpointId())! });

    expect(describeMessages(model.invocations[1])).toEqual([
      'human: rename it', 'calls call_1', UNKNOWN_RESULT, 'human: edited message',
    ]);
  });

  it('do not appear when the tool returned a result', async () => {
    const { model, run } = buildRuntime({ runTool: async () => 'updated' });

    await run('rename it');

    expect(describeMessages(model.invocations[1])).toEqual([
      'human: rename it', 'calls call_1', 'result of call_1: updated',
    ]);
  });
});

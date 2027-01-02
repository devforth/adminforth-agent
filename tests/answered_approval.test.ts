import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { Command, MemorySaver } from '@langchain/langgraph';
import { tool } from 'langchain';
import { z } from 'zod';
import { AgentRuntime } from '../llm/agentRuntime.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import { createSequenceDebugCollector } from '../llm/middleware/sequenceDebug.js';

/** Calls `pay` for a user message and answers with the text of the tool result. */
class PayModel extends BaseChatModel {
  constructor() {
    super({});
  }

  _llmType() {
    return 'pay';
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const last = messages[messages.length - 1];
    const message = ToolMessage.isInstance(last)
      ? new AIMessage({ content: `Result: ${last.content}` })
      : new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name: 'pay', args: {} }] });
    return { generations: [{ text: String(message.content), message }] };
  }
}

function buildRuntime() {
  let payments = 0;
  const pay = tool(async () => `paid ${++payments}`, { name: 'pay', description: 'Pays out.', schema: z.object({}) });
  const checkpointer = new MemorySaver();
  const runtime = new AgentRuntime({
    name: 'test-agent',
    getAdminforth: () => ({ config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/' } }) as any,
    getCheckpointer: () => checkpointer,
    toolProvider: {
      open: async () => ({ instructions: '', baseTools: [pay], dynamicTools: {}, approvalToolNames: ['pay'], close: async () => {} }),
    },
    steerBuffer: new SteerBuffer(),
  } as any);

  async function run(input: unknown) {
    const stream = await runtime.stream({
      models: { model: new PayModel() as any, summaryModel: new PayModel() as any },
      systemPrompt: '',
      input: input as any,
      context: { adminUser: { pk: 'u1', dbUser: {} } as any, userTimeZone: 'UTC', sessionId: 's1', turnId: 't1', adminPublicOrigin: '' },
      observability: { sequenceDebugSink: createSequenceDebugCollector() },
    });
    for await (const _ of stream) { /* drain */ }
    const { messages } = (await checkpointer.getTuple({ configurable: { thread_id: 's1' } }))!.checkpoint.channel_values as any;
    return messages[messages.length - 1];
  }

  const answer = (type: 'approve' | 'reject') => run(new Command({ resume: { decisions: [{ type }] } }));
  return { checkpointer, run, answer, getPayments: () => payments };
}

describe('approval that already has a stored answer', () => {
  it.each([
    ['approve', 1],
    ['reject', 1],
    ['approve', 2],
    ['reject', 2],
  ] as const)('does not run the action again on a second answer: %s, %i lost write(s)', async (secondAnswer, lostWrites) => {
    const { checkpointer, run, answer, getPayments } = buildRuntime();
    await run({ messages: [new HumanMessage('pay out')] });

    const { put, putWrites } = checkpointer;
    const lose = async () => { throw new Error('connection lost'); };
    checkpointer.put = lose;
    if (lostWrites === 2) {
      // only the answer itself is stored, not the step that used it
      checkpointer.putWrites = async (...args) => {
        checkpointer.putWrites = lose;
        await putWrites.apply(checkpointer, args);
      };
    }
    await expect(answer('approve')).rejects.toThrow('connection lost');
    Object.assign(checkpointer, { put, putWrites });
    expect(getPayments()).toBe(1);

    const last = await answer(secondAnswer);

    expect(getPayments()).toBe(1);
    expect(last.content).toContain('The action may already have run');
  });

  it('applies the first answer as usual', async () => {
    const { run, answer, getPayments } = buildRuntime();
    await run({ messages: [new HumanMessage('pay out')] });

    expect((await answer('approve')).content).toBe('Result: paid 1');
    expect(getPayments()).toBe(1);
  });
});

import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { createAgent } from 'langchain';
import { createSequenceDebugCollector, createSequenceDebugMiddleware, type SequenceDebug, type SequenceDebugModelCallSink } from '../llm/middleware/sequenceDebug.js';

// The token counts are a debug metric: they must stay quiet and offline for models js-tiktoken does not know.
describe('createSequenceDebugMiddleware token counts', () => {
  async function run(
    model: Record<string, unknown>,
    text: string,
    usage_metadata?: AIMessage['usage_metadata'],
  ) {
    let complete: Parameters<SequenceDebugModelCallSink['handleModelCallComplete']>[0] | undefined;
    const middleware = createSequenceDebugMiddleware({
      handleModelCallStart: () => {},
      handleModelCallComplete: (params) => { complete = params; },
    });
    const request = { model, systemMessage: { text: 's' }, messages: [], tools: [] };
    await (middleware as any).wrapModelCall(request, async () => new AIMessage({
      content: text,
      usage_metadata,
    }));
    return complete!;
  }

  it('estimates tokens for a non-OpenAI model without calling getNumTokens or logging', async () => {
    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    let getNumTokensCalls = 0;
    try {
      const debug = await run(
        { modelName: 'claude-sonnet-4-6', getNumTokens: async () => { getNumTokensCalls += 1; return 0; } },
        'abcdefghi',
        { input_tokens: 7, output_tokens: 0, total_tokens: 7 },
      );
      expect(debug.textTokens).toBe(3);
      expect(debug.outputTokens).toBe(3);
      expect(debug.promptTokens).toBe(7);
    } finally {
      console.warn = originalWarn;
    }
    expect(getNumTokensCalls).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('reports 0 for a model without a token counter', async () => {
    expect((await run({ modelName: 'claude-sonnet-4-6' }, 'abcdefghi')).textTokens).toBe(0);
  });

  it('keeps cache writes and reasoning from the provider usage', async () => {
    const debug = await run({ modelName: 'gpt-6-luna' }, 'hi', {
      input_tokens: 1000,
      output_tokens: 50,
      total_tokens: 1050,
      input_token_details: { cache_read: 600, cache_creation: 300 },
      output_token_details: { reasoning: 20 },
    });
    expect(debug).toMatchObject({
      uncachedInputTokens: 100,
      cachedInputTokens: 600,
      cacheWriteInputTokens: 300,
      reasoningTokens: 20,
      outputTokens: 50,
      estimated: false,
    });
  });

  it('marks local counts as estimated when the provider reports no usage', async () => {
    expect((await run({ modelName: 'claude-sonnet-4-6' }, 'abcdefghi')).estimated).toBe(true);
  });
});

describe('createSequenceDebugCollector', () => {
  it('continues the numbering of a turn that resumes after an approval', () => {
    const beforeApproval = [{ sequenceId: 1 }, { sequenceId: 2 }] as SequenceDebug[];
    const collector = createSequenceDebugCollector(beforeApproval);

    collector.handleModelCallStart('prompt');
    collector.flush();

    expect(collector.getHistory().map((entry) => entry.sequenceId)).toEqual([1, 2, 3]);
    expect(beforeApproval).toHaveLength(2);
  });
});

// The Gemini adapter streams its chunks without usage and sends the final usageMetadata of Gemini in an empty last chunk.
class UsageInLastChunkModel extends BaseChatModel {
  _llmType() {
    return 'usage-in-last-chunk';
  }

  bindTools() {
    return this;
  }

  async *_streamResponseChunks() {
    const messages = [
      new AIMessageChunk({ content: 'Hello ' }),
      new AIMessageChunk({ content: 'world' }),
      new AIMessageChunk({
        content: '',
        usage_metadata: {
          input_tokens: 16203,
          output_tokens: 1431,
          total_tokens: 17634,
          input_token_details: { cache_read: 14114 },
          output_token_details: { reasoning: 1268 },
        },
      }),
    ];
    for (const message of messages) {
      yield new ChatGenerationChunk({ text: message.text, message });
    }
  }

  async _generate(): Promise<ChatResult> {
    throw new Error('the agent must stream');
  }
}

it('records the usage of a streamed Gemini answer once, as Gemini reports it', async () => {
  const collector = createSequenceDebugCollector();
  const agent = createAgent({
    model: new UsageInLastChunkModel({}),
    tools: [],
    middleware: [createSequenceDebugMiddleware(collector)],
  });

  const stream = await agent.stream({ messages: [{ role: 'user', content: 'hi' }] }, { streamMode: ['messages', 'updates'] });
  for await (const _ of stream);
  collector.flush();

  expect(collector.getHistory()).toHaveLength(1);
  expect(collector.getHistory()[0]).toMatchObject({
    text: 'Hello world',
    promptTokens: 16203,
    cachedInputTokens: 14114,
    uncachedInputTokens: 2089,
    outputTokens: 1431,
    reasoningTokens: 1268,
    estimated: false,
  });
});

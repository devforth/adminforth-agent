import { AIMessage } from '@langchain/core/messages';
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

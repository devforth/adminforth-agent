import { AIMessage } from '@langchain/core/messages';
import { createSequenceDebugMiddleware, type SequenceDebugModelCallSink } from '../llm/middleware/sequenceDebug.js';

// The token counts are a debug metric: they must stay quiet and offline for models js-tiktoken does not know.
describe('createSequenceDebugMiddleware token counts', () => {
  async function run(model: Record<string, unknown>, text: string) {
    let complete: Parameters<SequenceDebugModelCallSink['handleModelCallComplete']>[0] | undefined;
    const middleware = createSequenceDebugMiddleware({
      handleModelCallStart: () => {},
      handleModelCallComplete: (params) => { complete = params; },
    });
    const request = { model, systemMessage: { text: 's' }, messages: [], tools: [] };
    await (middleware as any).wrapModelCall(request, async () => new AIMessage({
      content: text,
      usage_metadata: { input_tokens: 7, output_tokens: 0, total_tokens: 7 },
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
});

import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { normalizeInterrupts, parseRawStreamChunk } from '../llm/streamAdapter.js';

// Characterization tests for the raw LangGraph -> typed AgentStreamChunk conversion
// (the parsing that previously lived inside TurnStreamConsumer).

describe('parseRawStreamChunk', () => {
  it('extracts text deltas from model-node messages', () => {
    const out = parseRawStreamChunk([
      'messages',
      [{ content: [{ type: 'text', text: 'Hi' }] }, { langgraph_node: 'model', langgraph_step: 4 }],
    ]);
    expect(out).toEqual([{ kind: 'text', delta: 'Hi', step: 4 }]);
  });

  it('emits reasoning before text within a single chunk', () => {
    const out = parseRawStreamChunk([
      'messages',
      [
        { content: [{ type: 'reasoning', reasoning: 'r' }, { type: 'text', text: 't' }] },
        { langgraph_node: 'model' },
      ],
    ]);
    expect(out).toEqual([
      { kind: 'reasoning', delta: 'r' },
      { kind: 'text', delta: 't' },
    ]);
  });

  it('reports the tool calls of a complete model message', () => {
    const message = new AIMessage({ content: 'Hi', tool_calls: [{ name: 'get_record', args: {}, id: 'c1' }] });
    expect(parseRawStreamChunk(['updates', { model_request: { messages: [message] } }])).toEqual([{ kind: 'tool-call' }]);
    expect(parseRawStreamChunk(['updates', { model_request: { messages: [new AIMessage('Hi')] } }])).toEqual([]);
  });

  it('reads token.contentBlocks as well as token.content', () => {
    const out = parseRawStreamChunk([
      'messages',
      [{ contentBlocks: [{ type: 'text', text: 'B' }] }, { langgraph_node: 'model_request' }],
    ]);
    expect(out).toEqual([{ kind: 'text', delta: 'B' }]);
  });

  it('drops the whole message a model node streams again when it ends', () => {
    const out = parseRawStreamChunk([
      'messages',
      [{ content: [{ type: 'text', text: 'Hi' }] }, { langgraph_node: 'model_request', name: 'model_request' }],
    ]);
    expect(out).toEqual([]);
  });

  it('keeps tokens of a chat model whose metadata has no ls_model_type', () => {
    const out = parseRawStreamChunk([
      'messages',
      [{ content: [{ type: 'text', text: 'Hi' }] }, { langgraph_node: 'model_request', name: 'ThirdPartyChat' }],
    ]);
    expect(out).toEqual([{ kind: 'text', delta: 'Hi' }]);
  });

  it('drops tokens emitted by non-model nodes', () => {
    const out = parseRawStreamChunk([
      'messages',
      [{ content: [{ type: 'text', text: 'x' }] }, { langgraph_node: 'tools' }],
    ]);
    expect(out).toEqual([]);
  });

  it('surfaces interrupts from update entries with normalized descriptors', () => {
    const out = parseRawStreamChunk([
      'updates',
      { __interrupt__: [{ id: 'i1', value: { actionRequests: [{}, {}] } }] },
    ]);
    expect(out).toEqual([
      {
        kind: 'interrupt',
        interrupt: [{ id: 'i1', value: { actionRequests: [{}, {}] } }],
        descriptors: [{ id: 'i1', count: 2, requests: [] }],
      },
    ]);
  });

  it('yields empty descriptors when the interrupt has no actionRequests', () => {
    const out = parseRawStreamChunk(['updates', { __interrupt__: [{ id: 'i1' }] }]);
    expect(out).toEqual([
      { kind: 'interrupt', interrupt: [{ id: 'i1' }], descriptors: [] },
    ]);
  });

  it('turns a spent model call budget into a continue offer', () => {
    expect(parseRawStreamChunk([
      'updates',
      { 'ModelCallBudgetMiddleware.after_model': { turnModelCalls: 3, budgetSpent: true } },
    ])).toEqual([{ kind: 'continue-offer' }]);
  });

  it('ignores non-interrupt update entries', () => {
    expect(parseRawStreamChunk(['updates', { someNode: {} }])).toEqual([]);
  });

  it('returns nothing for empty content', () => {
    expect(
      parseRawStreamChunk(['messages', [{ content: [] }, { langgraph_node: 'model' }]]),
    ).toEqual([]);
  });

  it('does not repeat an OpenAI Responses reasoning summary from the final response.completed chunk', () => {
    // Shapes as @langchain/openai builds them: summary deltas carry the text in content, the final chunk has
    // content [] and the whole output in response_metadata, from which contentBlocks rebuild the reasoning.
    const delta = new AIMessageChunk({
      content: [{ type: 'reasoning', reasoning: 'Need to ', index: 0 }],
      additional_kwargs: {
        reasoning: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Need to ', index: 0 }] },
      },
      response_metadata: { model_provider: 'openai' },
    });
    const completed = new AIMessageChunk({
      content: [],
      response_metadata: {
        model_provider: 'openai',
        output: [
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need to call the tool.' }] },
          { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Hi', annotations: [] }] },
        ],
      },
    });
    expect(completed.contentBlocks).toContainEqual(
      expect.objectContaining({ type: 'reasoning', reasoning: 'Need to call the tool.' }),
    );

    expect(parseRawStreamChunk(['messages', [delta, { langgraph_node: 'model_request' }]])).toEqual([
      { kind: 'reasoning', delta: 'Need to ' },
    ]);
    expect(parseRawStreamChunk(['messages', [completed, { langgraph_node: 'model_request' }]])).toEqual([]);
  });

  it('still reads string content, as Gemini and Chat Completions stream it', () => {
    const out = parseRawStreamChunk([
      'messages',
      [new AIMessageChunk({ content: 'Hi', response_metadata: { model_provider: 'google-genai' } }), { langgraph_node: 'model' }],
    ]);
    expect(out).toEqual([{ kind: 'text', delta: 'Hi' }]);
  });
});

describe('normalizeInterrupts', () => {
  it('normalizes the pending tool calls out of the interrupt payload', () => {
    expect(normalizeInterrupts([
      {
        id: 'i1',
        value: {
          actionRequests: [
            { name: 'delete_record', args: { resourceId: 'cars', primaryKey: '10' } },
          ],
        },
      },
    ])).toEqual([
      {
        id: 'i1',
        count: 1,
        requests: [{ toolName: 'delete_record', args: { resourceId: 'cars', primaryKey: '10' } }],
      },
    ]);
  });

  it('defaults missing args and drops action requests without a tool name', () => {
    expect(normalizeInterrupts({
      id: 'i1',
      value: { actionRequests: [{ name: 'create_record' }, { args: { a: 1 } }] },
    })).toEqual([
      {
        id: 'i1',
        // `count` stays the number of decisions the provider expects, even for the
        // action request that could not be described.
        count: 2,
        requests: [{ toolName: 'create_record', args: {} }],
      },
    ]);
  });
});

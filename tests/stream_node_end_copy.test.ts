import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { MemorySaver } from '@langchain/langgraph';
import { AgentRuntime } from '../llm/agentRuntime.js';
import { adaptRawStream } from '../llm/streamAdapter.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import { createSequenceDebugCollector } from '../llm/middleware/sequenceDebug.js';

// Integration test through the REAL AgentRuntime and LangGraph's StreamMessagesHandler.
// The model's chunks carry id msg-0, but its token callback omits { chunk }, so LangGraph
// gives the streamed tokens a run-<id> id. The AIMessage the model node returns keeps msg-0,
// which LangGraph >= 1.6.0 then emits again, whole, at node end. The chat must show it once.

class ChunkIdWithoutCallbackChunkModel extends BaseChatModel {
  _llmType() {
    return 'chunk-id-without-callback-chunk';
  }

  bindTools() {
    return this;
  }

  private chunks() {
    return [new AIMessageChunk({ id: 'msg-0', content: 'Hello ' }), new AIMessageChunk({ id: 'msg-0', content: 'there.' })];
  }

  async *_streamResponseChunks(_messages: BaseMessage[], _options: unknown, runManager?: any) {
    for (const message of this.chunks()) {
      const text = String(message.content);
      yield new ChatGenerationChunk({ text, message });
      await runManager?.handleLLMNewToken(text);
    }
  }

  async _generate(): Promise<ChatResult> {
    const message = this.chunks().reduce((a, b) => a.concat(b));
    return { generations: [{ text: String(message.content), message: new AIMessage({ id: message.id, content: message.content }) }] };
  }
}

it('emits a streamed answer once when the model node returns it again at node end', async () => {
  const model = new ChunkIdWithoutCallbackChunkModel({});
  const checkpointer = new MemorySaver();
  const runtime = new AgentRuntime({
    name: 'test-agent',
    getAdminforth: () => ({ config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/' } }) as any,
    getCheckpointer: () => checkpointer,
    toolProvider: {
      open: async () => ({ instructions: '', baseTools: [], dynamicTools: {}, approvalToolNames: [], close: async () => {} }),
    },
    steerBuffer: new SteerBuffer(),
  });

  const stream = await runtime.stream({
    models: { model: model as any, summaryModel: model as any },
    systemPrompt: 'P',
    input: { messages: [new HumanMessage('hi')] } as any,
    context: {
      adminUser: { pk: 'u1', dbUser: { email: 'admin@x.io' } } as any,
      userTimeZone: 'UTC',
      sessionId: 's1',
      turnId: 't1',
      adminPublicOrigin: 'https://admin.example',
    },
    observability: { sequenceDebugSink: createSequenceDebugCollector() },
  });

  let text = '';
  for await (const chunk of adaptRawStream(stream as any)) {
    if (chunk.kind === 'text') text += chunk.delta;
  }
  expect(text).toBe('Hello there.');
}, 30000);

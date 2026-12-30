import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from 'langchain';
import { z } from 'zod';
import { RunTurnUseCase } from '../application/runTurnUseCase.js';
import { AgentRuntime } from '../llm/agentRuntime.js';
import { LangGraphLlm } from '../llm/langGraphLlm.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import { createSequenceDebugCollector } from '../llm/middleware/sequenceDebug.js';

// The approval card is shown in every tab that has the chat open, so the same approval can be
// answered more than once. These tests drive the REAL use case, runtime and LangGraph thread.

/** Calls `toolNames` one by one, then answers. It reads its step from the history, so parallel runs do not mix. */
class ToolSequenceModel extends BaseChatModel {
  constructor(private readonly toolNames: string[]) {
    super({});
  }

  _llmType() {
    return 'tool-sequence';
  }

  _combineLLMOutput() {
    return [];
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const step = messages.filter((message) => ToolMessage.isInstance(message)).length;
    const message = step < this.toolNames.length
      ? new AIMessage({ content: '', tool_calls: [{ id: `call_${step}`, name: this.toolNames[step], args: {} }] })
      : new AIMessage({ content: 'done' });
    return { generations: [{ text: String(message.content), message }], llmOutput: {} };
  }
}

function buildChat(toolNames: string[], hasPersistentCheckpointer: boolean, runTool = async () => 'ok') {
  const executed: string[] = [];
  const steerBuffer = new SteerBuffer();
  const checkpointer = new MemorySaver();
  const model = new ToolSequenceModel(toolNames);
  const getAdminforth = () => ({
    config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/', resources: [] },
    resource: () => ({ get: async () => ({ asker_id: 'u1' }) }),
  }) as any;
  const baseTools = toolNames.map((name) => tool(async () => {
    executed.push(name);
    return runTool();
  }, { name, description: `Runs ${name}.`, schema: z.object({}) }));

  const runtime = new AgentRuntime({
    name: 'test-agent',
    getAdminforth,
    getCheckpointer: () => checkpointer,
    toolProvider: {
      open: async () => ({
        instructions: 'MCP_RULES',
        baseTools,
        dynamicTools: {},
        approvalToolNames: toolNames,
        close: async () => {},
      }),
    },
    steerBuffer,
  } as any);

  const useCase = new RunTurnUseCase({
    llm: new LangGraphLlm(runtime, { create: async () => ({ model, summaryModel: model }) } as any),
    sessions: {
      createNewTurn: async () => 'turn-1',
      touchSession: async () => {},
      getPreviousUserMessages: async () => [],
      getResumeState: async () => ({ turnId: 'turn-1', initialResponse: '', debugHistory: [] }),
      saveTurnResponse: async () => {},
    },
    attachments: { verify: async () => [] },
    steerBuffer,
    modes: [{ name: 'default', completionAdapter: { complete: async () => ({ content: '{"ambiguous":true}' }) } }],
    getAdminforth,
    getAgentSystemPrompt: () => 'SYS',
    hasPersistentCheckpointer,
    turnCheckpointsEnabled: false,
    sessionResource: { resourceId: 'sessions', idField: 'id', askerIdField: 'asker_id' },
    createDebugSink: createSequenceDebugCollector,
  } as any);

  // what a tab shows: the approval of the last interrupt it received
  let shownInterruptId = '';
  const send = (input: Record<string, unknown>) => useCase.handleTurn({
    prompt: '',
    sessionId: 's1',
    userTimeZone: 'UTC',
    adminPublicOrigin: 'https://admin.example',
    adminUser: { pk: 'u1', dbUser: { email: 'admin@x.io' } },
    emit: async (event: any) => {
      if (event.type === 'interrupt') {
        shownInterruptId = event.approvals[0].interruptId;
      }
    },
    ...input,
  } as any);
  const approveShown = () => {
    const approval = { decision: 'approve', interruptId: shownInterruptId };
    return (input: Record<string, unknown> = {}) => send({ approval, ...input });
  };

  return { executed, send, approveShown };
}

describe.each([
  ['checkpoint', true],
  ['memory', false],
])('answers to an approval kept in the %s', (_name, hasPersistentCheckpointer) => {
  it('run the action once when two tabs approve it at the same time', async () => {
    const { executed, send, approveShown } = buildChat(['create_record'], hasPersistentCheckpointer);
    await send({ prompt: 'create it' });
    const approve = approveShown();

    const answers = await Promise.allSettled([approve(), approve()]);

    expect(executed).toEqual(['create_record']);
    expect(answers.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  });

  it('do not approve the next action when the card of another tab is outdated', async () => {
    const { executed, send, approveShown } = buildChat(['create_record', 'delete_record'], hasPersistentCheckpointer);
    await send({ prompt: 'create it, then delete the old one' });
    const approveCreate = approveShown();
    await approveCreate();

    await expect(approveCreate()).rejects.toThrow(/No pending approval/);
    expect(executed).toEqual(['create_record']);

    await approveShown()();
    expect(executed).toEqual(['create_record', 'delete_record']);
  });

  it('do not block the chat when the approved action hangs and the user stops it', async () => {
    const abortController = new AbortController();
    const { send, approveShown } = buildChat(['create_record'], hasPersistentCheckpointer, () => {
      abortController.abort();
      return new Promise(() => {});
    });
    await send({ prompt: 'create it' });

    const [stopped, next] = await Promise.all([
      approveShown()({ abortSignal: abortController.signal }),
      send({ prompt: 'are you there?' }),
    ]);

    expect(stopped.aborted).toBe(true);
    expect(next).toMatchObject({ text: 'done', failed: false });
  });
});

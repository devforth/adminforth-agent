import { jest } from '@jest/globals';
import { RunTurnUseCase, buildResumeValue } from '../application/runTurnUseCase.js';
import { SteerBuffer } from '../domain/steerBuffer.js';
import type { AgentStreamChunk, PendingInterrupt } from '../domain/turnTypes.js';

// Characterization tests for the turn-orchestration flow (the layer between the HTTP
// endpoint and the LLM). We drive the REAL RunTurnUseCase, faking only the two true
// boundaries: the LlmPort (a scripted typed stream) and the session repository. This
// freezes the emitted AgentEvent sequence, persistence, error/abort handling, and the
// HITL approve -> resume path without a real LLM or database.

async function* streamOf(...chunks: AgentStreamChunk[]) {
  for (const chunk of chunks) {
    yield chunk;
  }
}

const text = (delta: string): AgentStreamChunk => ({ kind: 'text', delta });
const reasoning = (delta: string): AgentStreamChunk => ({ kind: 'reasoning', delta });
const interrupt = (
  value: unknown,
  descriptors: PendingInterrupt[] = [{ id: 'int-1', count: 1, requests: [] }],
): AgentStreamChunk => ({ kind: 'interrupt', interrupt: value, descriptors });

function fakeLlm(
  opts: {
    streamFor?: (call: number, input: any) => AsyncIterable<AgentStreamChunk>;
    pendingInterrupts?: PendingInterrupt[];
    pendingInterruptsError?: Error;
    latestCheckpointId?: string | null;
    detectedLanguage?: any;
  } = {},
) {
  const calls: any[] = [];
  const detectLanguageCalls: any[] = [];
  const getPendingInterruptsCalls: any[] = [];
  const getLatestCheckpointIdCalls: any[] = [];
  const resetThreadCalls: any[] = [];
  return {
    calls,
    detectLanguageCalls,
    getPendingInterruptsCalls,
    getLatestCheckpointIdCalls,
    resetThreadCalls,
    async streamTurn(input: any) {
      calls.push(input);
      const factory = opts.streamFor ?? (() => streamOf());
      return factory(calls.length, input);
    },
    async detectLanguage(input: any) {
      detectLanguageCalls.push(input);
      return (Array.isArray(opts.detectedLanguage)
        ? opts.detectedLanguage[detectLanguageCalls.length - 1]
        : opts.detectedLanguage) ?? null;
    },
    async getPendingInterrupts(input: any) {
      getPendingInterruptsCalls.push(input);
      if (opts.pendingInterruptsError) {
        throw opts.pendingInterruptsError;
      }
      return opts.pendingInterrupts ?? [];
    },
    async getLatestCheckpointId(input: any) {
      getLatestCheckpointIdCalls.push(input);
      return opts.latestCheckpointId ?? 'cp-latest';
    },
    async resetThreadCheckpoints(input: any) {
      resetThreadCalls.push(input);
    },
  };
}

function fakeSessions(opts: { initialResponse?: string; debugHistory?: unknown[]; agentTurns?: any[] } = {}) {
  const calls = {
    createNewTurn: [] as any[],
    touchSession: [] as string[],
    saveTurnResponse: [] as any[],
    getResumeState: 0,
    editTurnAndTruncateAfter: [] as any[],
  };
  return {
    calls,
    async getPreviousUserMessages() {
      return [];
    },
    async createNewTurn(sessionId: string, prompt: string, attachments: string[]) {
      calls.createNewTurn.push({ sessionId, prompt, attachments });
      return 'turn-1';
    },
    async touchSession(sessionId: string) {
      calls.touchSession.push(sessionId);
    },
    async getResumeState() {
      calls.getResumeState += 1;
      return { turnId: 'turn-1', initialResponse: opts.initialResponse ?? '', debugHistory: opts.debugHistory ?? [] };
    },
    async saveTurnResponse(payload: any) {
      calls.saveTurnResponse.push(payload);
    },
    async getAgentTurns() {
      return opts.agentTurns ?? [];
    },
    async editTurnAndTruncateAfter(payload: any) {
      calls.editTurnAndTruncateAfter.push(payload);
    },
  };
}

// Accepts refs with the token "valid" and kept files of the edited turn, like TurnAttachments.verify.
const fakeAttachments = {
  async verify(_sessionId: string, refs: { filePath: string; token?: string }[], alreadyAttached: string[] = []) {
    return refs.map(({ filePath, token }) => {
      if (token !== 'valid' && !(token === undefined && alreadyAttached.includes(filePath))) {
        throw new Error(`Attachment "${filePath}" was not uploaded to this session.`);
      }
      return filePath;
    });
  },
};

const SESSION_RESOURCE = {
  resourceId: 'sessions',
  idField: 'id',
  titleField: 'title',
  askerIdField: 'asker_id',
  createdAtField: 'created_at',
} as any;

function buildUseCase(opts: {
  streamFor?: (call: number, input: any) => AsyncIterable<AgentStreamChunk>;
  initialResponse?: string;
  debugHistory?: unknown[];
  pendingInterrupts?: PendingInterrupt[];
  pendingInterruptsError?: Error;
  hasPersistentCheckpointer?: boolean;
  turnCheckpointsEnabled?: boolean;
  agentTurns?: any[];
  latestCheckpointId?: string | null;
  sessionOwnerPk?: string | null;
  detectedLanguage?: any;
} = {}) {
  const llm = fakeLlm({
    streamFor: opts.streamFor,
    pendingInterrupts: opts.pendingInterrupts,
    pendingInterruptsError: opts.pendingInterruptsError,
    latestCheckpointId: opts.latestCheckpointId,
    detectedLanguage: opts.detectedLanguage,
  });
  const sessions = fakeSessions({ initialResponse: opts.initialResponse, debugHistory: opts.debugHistory, agentTurns: opts.agentTurns });
  const steerBuffer = new SteerBuffer();
  const getAdminforth = () => ({
    config: { auth: { usernameField: 'email' }, baseUrlSlashed: '/admin/' },
    resource: () => ({
      async get() {
        // Session owned by 'u1' unless overridden (null => session missing).
        if (opts.sessionOwnerPk === null) return null;
        return { id: 's1', asker_id: opts.sessionOwnerPk ?? 'u1' };
      },
    }),
  }) as any;
  const useCase = new RunTurnUseCase({
    llm: llm as any,
    sessions: sessions as any,
    attachments: fakeAttachments as any,
    steerBuffer,
    modes: [{ name: 'default', completionAdapter: {} as any }],
    getAdminforth,
    getAgentSystemPrompt: () => 'SYS',
    hasPersistentCheckpointer: opts.hasPersistentCheckpointer ?? false,
    turnCheckpointsEnabled: opts.turnCheckpointsEnabled ?? false,
    sessionResource: SESSION_RESOURCE,
    createDebugSink: (previousHistory = []) => ({ flush() {}, getHistory: () => previousHistory }),
  });
  return { useCase, llm, sessions, steerBuffer };
}

function makeInput(overrides: Record<string, unknown> = {}) {
  const events: any[] = [];
  const input = {
    prompt: 'hi',
    sessionId: 's1',
    modeName: null,
    userTimeZone: 'UTC',
    adminUser: { pk: 'u1', username: 'admin', dbUser: { email: 'admin@x.io' } },
    emit: async (event: any) => {
      events.push(event);
    },
    failureLogMessage: 'fail',
    abortLogMessage: 'abort',
    ...overrides,
  };
  return { input, events };
}

describe('RunTurnUseCase.handleTurn', () => {
  it('streams a text turn, emits response/finish, and persists the assembled text', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      streamFor: () => streamOf(text('Hello'), text(' world')),
    });
    const { input, events } = makeInput();

    const result = await useCase.handleTurn(input as any);

    expect(events.map((e) => e.type)).toEqual([
      'turn-started',
      'turn-persisted',
      'text-delta',
      'text-delta',
      'response',
      'finish',
    ]);
    expect(events.filter((e) => e.type === 'text-delta').map((e) => e.delta).join('')).toBe('Hello world');
    expect(events.find((e) => e.type === 'response')).toMatchObject({
      text: 'Hello world',
      sessionId: 's1',
      turnId: 'turn-1',
    });
    expect(result).toMatchObject({ text: 'Hello world', turnId: 'turn-1', aborted: false, failed: false });
    expect(sessions.calls.saveTurnResponse[0]).toMatchObject({ turnId: 'turn-1', responseText: 'Hello world' });
    expect(sessions.calls.touchSession).toEqual(['s1']);
    expect(llm.calls).toHaveLength(1);
    expect('messages' in llm.calls[0].input).toBe(true);
  });

  it('stores the texts of separate model messages as separate paragraphs', async () => {
    const chart = '```vega-lite\n{"mark":"bar"}\n```';
    const { useCase, sessions } = buildUseCase({
      streamFor: () => streamOf(
        { kind: 'text', delta: 'Let me look ', step: 4 },
        { kind: 'text', delta: 'at the data.', step: 4 },
        { kind: 'text', delta: chart, step: 9 },
      ),
    });

    const { input, events } = makeInput();

    await useCase.handleTurn(input as any);

    expect(sessions.calls.saveTurnResponse[0].responseText).toBe(`Let me look at the data.\n\n${chart}`);
    expect(events.filter((e) => e.type === 'text-break')).toHaveLength(1);
  });

  it('sends a backtick at the end of a text before the tool call or the approval that follows it', async () => {
    const { useCase } = buildUseCase({
      streamFor: () => streamOf(text('Use `id'), text('`'), { kind: 'tool-call' }, reasoning('checking'), text('Run `x`'), interrupt([])),
    });
    const { input, events } = makeInput();

    await useCase.handleTurn(input as any);

    expect(events.slice(2, -2).map((e) => e.delta ?? e.type)).toEqual(['Use `id', '`', 'checking', 'Run `x', '`', 'interrupt']);
  });

  it('emits one continue offer after the final text when the call budget ran out', async () => {
    const { useCase } = buildUseCase({
      streamFor: () => streamOf({ kind: 'continue-offer' }, text('Updated 5 games, 7 left.'), { kind: 'continue-offer' }),
    });
    const { input, events } = makeInput();

    await useCase.handleTurn(input as any);

    expect(events.map((e) => e.type)).toEqual([
      'turn-started',
      'turn-persisted',
      'text-delta',
      'continue-offer',
      'response',
      'finish',
    ]);
  });

  it('sends only the user message, passing the system prompt and language out-of-band', async () => {
    // The system prompt must never enter the message history: it used to be prepended
    // as a SystemMessage per turn, which piled up one copy per turn in the checkpoint.
    const { useCase, llm } = buildUseCase({
      streamFor: () => streamOf(text('ok')),
      detectedLanguage: { language: 'Ukrainian', code: 'UK', ambiguous: false },
    });

    await useCase.handleTurn(makeInput().input as any);

    expect(llm.calls[0].input.messages).toEqual([{ role: 'user', content: 'hi', attachments: [] }]);
    expect(llm.calls[0].systemPrompt).toBe('SYS');
    // The per-turn half travels in the context, to be rebuilt on every model call.
    expect(await llm.calls[0].context.userLanguage).toEqual({
      language: 'Ukrainian',
      code: 'UK',
      ambiguous: false,
    });
  });

  it('reuses the detected language on a HITL resume, which has no message to detect from', async () => {
    const { useCase, llm } = buildUseCase({
      detectedLanguage: { language: 'Ukrainian', code: 'UK', ambiguous: false },
      streamFor: (call) =>
        call === 1
          ? streamOf(interrupt([{ id: 'int-1', value: {} }]))
          : streamOf(text('Done')),
    });

    await useCase.handleTurn(makeInput().input as any);
    await useCase.handleTurn(makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } }).input as any);

    // Detection ran once, for the original message — not again for the approval.
    expect(llm.detectLanguageCalls).toHaveLength(1);
    expect(await llm.calls[1].context.userLanguage).toEqual({
      language: 'Ukrainian',
      code: 'UK',
      ambiguous: false,
    });
  });

  it('starts the run before the language is known, so a stop during the detection keeps the message', async () => {
    const { useCase, llm } = buildUseCase({ streamFor: () => streamOf(text('ok')) });
    llm.detectLanguage = () => new Promise(() => {});

    await useCase.handleTurn(makeInput().input as any);

    expect(llm.calls[0].input.messages[0].content).toBe('hi');
  });

  it('re-detects the language on the next turn (a user may switch languages mid-session)', async () => {
    const { useCase, llm } = buildUseCase({ streamFor: () => streamOf(text('ok')) });

    await useCase.handleTurn(makeInput().input as any);
    await useCase.handleTurn(makeInput({ prompt: 'now in english' }).input as any);

    expect(llm.detectLanguageCalls).toHaveLength(2);
  });

  it('keeps the last confident language of the session when a message does not reveal one', async () => {
    const ukrainian = { language: 'Ukrainian', code: 'UK', ambiguous: false };
    const english = { language: 'English', code: 'EN', ambiguous: false };
    const { useCase, llm } = buildUseCase({
      streamFor: () => streamOf(text('ok')),
      detectedLanguage: [ukrainian, { ...english, ambiguous: true }, null, english],
    });

    for (const prompt of ['привіт', 'ok', '42', 'now in english']) {
      await useCase.handleTurn(makeInput({ prompt }).input as any);
    }
    await useCase.handleTurn(makeInput({ prompt: '', attachments: [{ filePath: 'a.png', token: 'valid' }] }).input as any);

    expect(await Promise.all(llm.calls.map((call) => call.context.userLanguage))).toEqual([ukrainian, ukrainian, ukrainian, english, english]);
  });

  it('emits reasoning deltas but excludes reasoning from the persisted response', async () => {
    const { useCase, sessions } = buildUseCase({
      streamFor: () => streamOf(reasoning('thinking...'), text('Answer')),
    });
    const { input, events } = makeInput();

    await useCase.handleTurn(input as any);

    expect(events.some((e) => e.type === 'reasoning-delta' && e.delta === 'thinking...')).toBe(true);
    expect(events.find((e) => e.type === 'response').text).toBe('Answer');
    expect(sessions.calls.saveTurnResponse[0].responseText).toBe('Answer');
  });

  it('turns an LLM failure into an error event and persists the message as the response (current behavior)', async () => {
    const { useCase, sessions } = buildUseCase({
      streamFor: () => {
        throw new Error('llm exploded');
      },
    });
    const { input, events } = makeInput();

    const result = await useCase.handleTurn(input as any);

    expect(events.map((e) => e.type)).toEqual(['turn-started', 'turn-persisted', 'error', 'finish']);
    expect(result.failed).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.text).toContain('llm exploded');
    expect(events.find((e) => e.type === 'error').error).toContain('llm exploded');
    expect(sessions.calls.saveTurnResponse[0].responseText).toContain('llm exploded');
  });

  it('handles a client abort without emitting response/error and still finalizes the turn', async () => {
    const controller = new AbortController();
    controller.abort();
    const { useCase, sessions } = buildUseCase({
      streamFor: () => streamOf(text('partial')),
    });
    const { input, events } = makeInput({ abortSignal: controller.signal });

    const result = await useCase.handleTurn(input as any);

    expect(result.aborted).toBe(true);
    expect(result.failed).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['turn-started', 'turn-persisted', 'finish']);
    expect(sessions.calls.saveTurnResponse).toHaveLength(1);
  });

  it('saves the text shown before a failure, with the error under it', async () => {
    const { useCase, sessions } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterrupts: [{ id: 'int-1', count: 1, requests: [] }],
      initialResponse: 'I will delete post 4.',
      streamFor: async function* () {
        yield { kind: 'text', delta: 'Post 4 is deleted.', step: 4 };
        yield { kind: 'text', delta: 'Post 5', step: 9 };
        throw new Error('overloaded');
      },
    });
    const { input, events } = makeInput({ approval: { decision: 'approve', interruptId: 'int-1' } });

    const result = await useCase.handleTurn(input as any);

    expect(sessions.calls.saveTurnResponse[0].responseText).toBe('I will delete post 4.\n\nPost 4 is deleted.\n\nPost 5\n\nError: overloaded');
    // the user already has the text on the screen
    expect(result).toMatchObject({ failed: true, text: 'overloaded' });
    expect(events.find((e) => e.type === 'error').error).toBe('overloaded');
  });

  it('saves the text shown before a stop, without a chart that is not complete', async () => {
    const controller = new AbortController();
    const { useCase, sessions } = buildUseCase({
      streamFor: async function* () {
        yield text('partial');
        yield text('\n```vega-lite\n{"mark":');
        controller.abort();
        yield text(' never shown');
      },
    });
    const { input } = makeInput({ abortSignal: controller.signal });

    await useCase.handleTurn(input as any);

    expect(sessions.calls.saveTurnResponse[0].responseText).toBe('partial');
  });

  it('emits a HITL interrupt and resumes via a provider-agnostic resume payload on approval', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      initialResponse: 'prev',
      streamFor: (call) =>
        call === 1
          ? streamOf(
              interrupt([
                { id: 'int-1', value: { actionRequests: [{ name: 'delete_record', description: 'Delete row' }] } },
              ]),
            )
          : streamOf(text('Done')),
    });

    const first = makeInput();
    await useCase.handleTurn(first.input as any);

    expect(first.events.map((e) => e.type)).toEqual(['turn-started', 'turn-persisted', 'interrupt', 'response', 'finish']);
    expect(first.events.find((e) => e.type === 'interrupt').sessionId).toBe('s1');

    const second = makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } });
    const result = await useCase.handleTurn(second.input as any);

    expect(sessions.calls.getResumeState).toBe(1);
    expect(llm.calls).toHaveLength(2);
    expect('messages' in llm.calls[1].input).toBe(false);
    expect('resume' in llm.calls[1].input).toBe(true);
    // initialResponse ('prev') is prepended to the resumed streamed text.
    expect(result.text).toBe('prev\n\nDone');
    expect(second.events.find((e) => e.type === 'response').text).toBe('prev\n\nDone');
  });

  it('drops an answered approval from the pending list when the turn pauses again', async () => {
    const { useCase } = buildUseCase({
      streamFor: (call) => streamOf(interrupt({}, [
        { id: `int-${call}`, count: 1, requests: [{ toolName: `tool_${call}`, args: {} }] },
      ])),
    });
    await useCase.handleTurn(makeInput().input as any);
    await useCase.handleTurn(makeInput({ approval: { decision: 'approve', interruptId: 'int-1' }, prompt: '' }).input as any);

    const approvals = await useCase.getPendingApprovals('s1', { pk: 'u1' } as any, 'https://admin.example');
    expect(approvals.map(({ summary }) => summary)).toEqual(['Tool 2']);
  });

  it('keeps the debug entries saved before the approval when the turn resumes', async () => {
    const debugHistory = [{ sequenceId: 1 }, { sequenceId: 2 }];
    const { useCase, sessions } = buildUseCase({
      debugHistory,
      pendingInterrupts: [{ id: 'int-1', count: 1, requests: [] }],
      hasPersistentCheckpointer: true,
      streamFor: () => streamOf(text('Done')),
    });

    await useCase.handleTurn(makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } }).input as any);

    expect(sessions.calls.saveTurnResponse[0].debugHistory).toEqual(debugHistory);
  });

  it('clears unconsumed steers when a turn completes (they must not leak into the next turn)', async () => {
    const { useCase, steerBuffer } = buildUseCase({
      streamFor: () => streamOf(text('done')),
    });
    // Steer enqueued but the (faked) LLM stream never drains it — e.g. it arrived after the
    // last model call. On turn completion the leftover must be discarded.
    steerBuffer.add('s1', 'too late');
    expect(steerBuffer.size('s1')).toBe(1);

    await useCase.handleTurn(makeInput().input as any);

    expect(steerBuffer.size('s1')).toBe(0);
  });

  it('preserves steers across a HITL interrupt and clears them after the resumed turn ends', async () => {
    const { useCase, steerBuffer } = buildUseCase({
      streamFor: (call) =>
        call === 1
          ? streamOf(interrupt([{ id: 'int-1', value: {} }]))
          : streamOf(text('done')),
    });

    // A steer sent while the turn is paused for approval must survive the interrupted turn...
    steerBuffer.add('s1', 'while waiting for approval');
    await useCase.handleTurn(makeInput().input as any);
    expect(steerBuffer.size('s1')).toBe(1);

    // ...and be cleared once the resumed turn finishes.
    await useCase.handleTurn(makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } }).input as any);
    expect(steerBuffer.size('s1')).toBe(0);
  });

  it('with a persistent checkpointer, resumes from checkpoint state (ignoring the local cache)', async () => {
    const { useCase, llm } = buildUseCase({
      hasPersistentCheckpointer: true,
      initialResponse: 'prev',
      pendingInterrupts: [{ id: 'int-1', count: 1, requests: [] }],
      streamFor: () => streamOf(text('Resumed')),
    });
    // No interrupt cached in this process (restart / other instance); the checkpoint is authoritative.
    const { input } = makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } });
    const result = await useCase.handleTurn(input as any);

    expect(llm.getPendingInterruptsCalls).toHaveLength(1);
    expect(llm.calls).toHaveLength(1);
    expect('resume' in llm.calls[0].input).toBe(true);
    expect(result.text).toBe('prev\n\nResumed');
  });

  it('surfaces a checkpoint read failure as a real error, not "no pending approval"', async () => {
    const { useCase } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterruptsError: new Error('checkpoint DB unavailable'),
    });
    const { input } = makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } });

    // The infra error must propagate, NOT be masked as a missing interrupt.
    await expect(useCase.handleTurn(input as any)).rejects.toThrow('checkpoint DB unavailable');
    await expect(useCase.handleTurn(input as any)).rejects.not.toThrow('No pending approval');
  });

  it('rejects a normal turn on a session the user does not own, before creating a turn', async () => {
    const { useCase, sessions, llm } = buildUseCase({
      sessionOwnerPk: 'someone-else',
      streamFor: () => streamOf(text('secret')),
    });
    const { input } = makeInput();

    await expect(useCase.handleTurn(input as any)).rejects.toThrow(/does not belong/);
    // Nothing about the victim's session may be touched or streamed back.
    expect(sessions.calls.createNewTurn).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  it('rejects a turn on a session that does not exist', async () => {
    const { useCase } = buildUseCase({ sessionOwnerPk: null });
    const { input } = makeInput();

    await expect(useCase.handleTurn(input as any)).rejects.toThrow(/not found/);
  });

  it('rejects an approval resume on a session the user does not own, before resolving interrupts', async () => {
    const { useCase, llm } = buildUseCase({
      sessionOwnerPk: 'someone-else',
      hasPersistentCheckpointer: true,
      pendingInterrupts: [{ id: 'int-1', count: 1, requests: [] }],
    });
    const { input } = makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } });

    // An attacker must not be able to approve a dangerous tool call pending in
    // someone else's session.
    await expect(useCase.handleTurn(input as any)).rejects.toThrow(/does not belong/);
    expect(llm.getPendingInterruptsCalls).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  it('allows a chat-surface turn whose session is shared with other linked users', async () => {
    const { useCase, llm } = buildUseCase({
      sessionOwnerPk: 'someone-else',
      streamFor: () => streamOf(text('ok')),
    });
    const { input } = makeInput({ chatSurface: 'telegram' });

    const result = await useCase.handleTurn(input as any);

    expect(result.text).toBe('ok');
    expect(llm.calls).toHaveLength(1);
  });

  it('stores verified attachments on the new turn and sends them with the user message', async () => {
    const { useCase, llm, sessions } = buildUseCase({ streamFor: () => streamOf(text('ok')) });

    await useCase.handleTurn(makeInput({
      prompt: 'what is on it?',
      attachments: [{ filePath: 'a.png', token: 'valid' }],
    }).input as any);

    expect(sessions.calls.createNewTurn[0].attachments).toEqual(['a.png']);
    expect(llm.calls[0].input.messages).toEqual([
      { role: 'user', content: 'what is on it?', attachments: ['a.png'] },
    ]);
  });

  it('skips language detection for a message with images only', async () => {
    const { useCase, llm } = buildUseCase({ streamFor: () => streamOf(text('ok')) });

    await useCase.handleTurn(makeInput({
      prompt: '',
      attachments: [{ filePath: 'a.png', token: 'valid' }],
    }).input as any);

    expect(llm.detectLanguageCalls).toHaveLength(0);
    expect(await llm.calls[0].context.userLanguage).toBeNull();
  });

  it('rejects an attachment without a valid token before creating the turn', async () => {
    const { useCase, sessions } = buildUseCase();

    await expect(useCase.handleTurn(makeInput({
      attachments: [{ filePath: 'someone-else.png', token: 'forged' }],
    }).input as any)).rejects.toThrow(/not uploaded to this session/);
    expect(sessions.calls.createNewTurn).toHaveLength(0);
  });

  it('rejects (does not swallow) an approval with no pending interrupt, after emitting turn-started', async () => {
    const { useCase } = buildUseCase();
    const { input, events } = makeInput({ prompt: '', approval: { decision: 'approve', interruptId: 'int-1' } });
    // prepareTurn() runs BEFORE the try/catch in runAndPersistAgentResponse, so — unlike an
    // LLM failure during streaming — this error propagates out of handleTurn instead of
    // becoming a `failed` result. turn-started has already been emitted by then.
    await expect(useCase.handleTurn(input as any)).rejects.toThrow('No pending approval found');
    expect(events.map((e) => e.type)).toEqual(['turn-started']);
  });
});

describe('RunTurnUseCase.handleEditTurn', () => {
  it('edits a non-first message: forks from the previous turn, truncates, and persists to the same turn', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      turnCheckpointsEnabled: true,
      latestCheckpointId: 'cp-new',
      agentTurns: [
        { id: 't1', prompt: 'p1', response: 'r1', checkpointId: 'cp1' },
        { id: 't2', prompt: 'p2', response: 'r2', checkpointId: 'cp2' },
      ],
      streamFor: () => streamOf(text('New answer')),
    });
    const { input, events } = makeInput({ turnId: 't2', prompt: 'edited prompt' });

    const result = await useCase.handleEditTurn(input as any);

    expect(events.map((e) => e.type)).toEqual(['turn-started', 'turn-persisted', 'text-delta', 'response', 'finish']);
    // Forks from the PREVIOUS turn's checkpoint, not the edited one.
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].branchFromCheckpointId).toBe('cp1');
    expect('messages' in llm.calls[0].input).toBe(true);
    expect(llm.resetThreadCalls).toHaveLength(0);
    // Truncates + rewrites the edited turn (reusing its id, no new turn created).
    expect(sessions.calls.editTurnAndTruncateAfter).toEqual([
      { sessionId: 's1', turnId: 't2', newPrompt: 'edited prompt', newAttachments: [] },
    ]);
    expect(sessions.calls.createNewTurn).toHaveLength(0);
    expect(result).toMatchObject({ turnId: 't2', text: 'New answer', aborted: false, failed: false });
    // Records the new tip checkpoint on the edited turn.
    expect(sessions.calls.saveTurnResponse[0]).toMatchObject({
      turnId: 't2',
      responseText: 'New answer',
      checkpointId: 'cp-new',
    });
  });

  it('an edit keeps images of the edited turn without a token and adds new uploaded ones', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      turnCheckpointsEnabled: true,
      agentTurns: [{ id: 't1', prompt: 'p1', response: 'r1', attachments: ['old.png'], checkpointId: 'cp1' }],
      streamFor: () => streamOf(text('ok')),
    });

    await useCase.handleEditTurn(makeInput({
      turnId: 't1',
      prompt: 'edited',
      attachments: [{ filePath: 'old.png' }, { filePath: 'new.png', token: 'valid' }],
    }).input as any);

    expect(sessions.calls.editTurnAndTruncateAfter[0].newAttachments).toEqual(['old.png', 'new.png']);
    expect(llm.calls[0].input.messages[0].attachments).toEqual(['old.png', 'new.png']);
  });

  it('editing the first message resets the thread instead of forking', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      turnCheckpointsEnabled: true,
      agentTurns: [{ id: 't1', prompt: 'p1', response: 'r1', checkpointId: 'cp1' }],
      streamFor: () => streamOf(text('Fresh')),
    });
    const { input } = makeInput({ turnId: 't1', prompt: 'edited first' });

    await useCase.handleEditTurn(input as any);

    expect(llm.resetThreadCalls).toHaveLength(1);
    expect(llm.calls[0].branchFromCheckpointId).toBeUndefined();
    expect(sessions.calls.editTurnAndTruncateAfter[0].turnId).toBe('t1');
  });

  it('stores the checkpoint of a failed turn, so the next message can be edited', async () => {
    const { useCase, sessions } = buildUseCase({
      turnCheckpointsEnabled: true,
      latestCheckpointId: 'cp-failed',
      streamFor: () => {
        throw new Error('overloaded');
      },
    });

    await useCase.handleTurn(makeInput().input as any);

    expect(sessions.calls.saveTurnResponse[0].checkpointId).toBe('cp-failed');
  });

  it('does not store the old tip for an edit that failed before its branch began', async () => {
    const { useCase, sessions } = buildUseCase({
      turnCheckpointsEnabled: true,
      latestCheckpointId: 'cp3',
      agentTurns: [
        { id: 't1', prompt: 'p1', response: 'r1', checkpointId: 'cp1' },
        { id: 't2', prompt: 'p2', response: 'r2', checkpointId: 'cp2' },
        { id: 't3', prompt: 'p3', response: 'r3', checkpointId: 'cp3' },
      ],
      streamFor: () => {
        throw new Error('overloaded');
      },
    });

    await useCase.handleEditTurn({ ...makeInput().input, turnId: 't2' } as any);

    expect(sessions.calls.saveTurnResponse[0].checkpointId).toBe('cp1');
  });

  it('rejects an edit when the previous turn has no stored checkpoint', async () => {
    const { useCase } = buildUseCase({
      turnCheckpointsEnabled: true,
      agentTurns: [
        { id: 't1', prompt: 'p1', response: 'r1', checkpointId: null },
        { id: 't2', prompt: 'p2', response: 'r2', checkpointId: 'cp2' },
      ],
    });
    const { input, events } = makeInput({ turnId: 't2', prompt: 'x' });

    await expect(useCase.handleEditTurn(input as any)).rejects.toThrow(/no stored checkpoint/i);
    expect(events.map((e) => e.type)).toEqual(['turn-started']);
  });

  it('rejects an edit when checkpointIdField is not configured', async () => {
    const { useCase } = buildUseCase({
      turnCheckpointsEnabled: false,
      agentTurns: [
        { id: 't1', prompt: 'p1', response: 'r1', checkpointId: null },
        { id: 't2', prompt: 'p2', response: 'r2', checkpointId: null },
      ],
    });
    const { input } = makeInput({ turnId: 't2', prompt: 'x' });

    await expect(useCase.handleEditTurn(input as any)).rejects.toThrow(/checkpointIdField/);
  });

  it('rejects an edit on a session the user does not own', async () => {
    const { useCase } = buildUseCase({
      turnCheckpointsEnabled: true,
      sessionOwnerPk: 'someone-else',
      agentTurns: [
        { id: 't1', prompt: 'p1', response: 'r1', checkpointId: 'cp1' },
        { id: 't2', prompt: 'p2', response: 'r2', checkpointId: 'cp2' },
      ],
    });
    const { input } = makeInput({ turnId: 't2', prompt: 'x' });

    await expect(useCase.handleEditTurn(input as any)).rejects.toThrow(/does not belong/);
  });
});

describe('buildResumeValue', () => {
  it('fans a single approval across the recorded interrupt count', () => {
    expect(buildResumeValue({ decision: 'approve', interrupts: [{ id: 'a', count: 2 }] })).toEqual({
      decisions: [{ type: 'approve' }, { type: 'approve' }],
    });
  });

  it('keys resume payloads by interrupt id when there are multiple', () => {
    const value = buildResumeValue({
      decision: 'reject',
      interrupts: [{ id: 'a', count: 1 }, { id: 'b', count: 1 }],
      prompt: 'do this instead',
    }) as Record<string, any>;
    expect(Object.keys(value)).toEqual(['a', 'b']);
    expect(value.a.decisions[0]).toMatchObject({ type: 'reject' });
    expect(value.a.decisions[0].message).toContain('do this instead');
  });

  it('throws when there is no interrupt to resume', () => {
    expect(() => buildResumeValue({ decision: 'approve', interrupts: [] })).toThrow('No pending approval interrupt');
  });
});

// A pending approval leaves the provider thread holding a tool call with no result. If a
// new message were simply appended, the provider would reject the whole thread ("No tool
// output found for function call ..."), which is unrecoverable for the session. Sending a
// message means the user moved on, so the pending call must be rejected with it.
describe('RunTurnUseCase — a new message while an approval is pending', () => {
  it('rejects the pending call and carries the new prompt in the rejection', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      streamFor: (call) =>
        call === 1
          ? streamOf(interrupt([{ id: 'int-1', value: {} }]))
          : streamOf(text('ok')),
    });

    await useCase.handleTurn(makeInput().input as any);
    await useCase.handleTurn(makeInput({ prompt: 'never mind, do X instead' }).input as any);

    expect(llm.calls[1].input.resume).toEqual({
      decisions: [{
        type: 'reject',
        message: expect.stringContaining('never mind, do X instead'),
      }],
    });
    // The prompt still gets its own turn, so the conversation history stays complete.
    expect(sessions.calls.createNewTurn).toHaveLength(2);
    expect(sessions.calls.createNewTurn[1]).toEqual({ sessionId: 's1', prompt: 'never mind, do X instead', attachments: [] });
    expect(sessions.calls.getResumeState).toBe(0);
  });

  it('refuses images while an approval is pending, they can not ride along in the rejection', async () => {
    const { useCase, sessions } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterrupts: [{ id: 'int-1', count: 1, requests: [] }],
    });

    await expect(useCase.handleTurn(makeInput({
      attachments: [{ filePath: 'a.png', token: 'valid' }],
    }).input as any)).rejects.toThrow(/pending approval/);
    expect(sessions.calls.createNewTurn).toHaveLength(0);
  });

  it('reads the pending call from the checkpoint (page reloaded, or another instance)', async () => {
    const { useCase, llm, sessions } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterrupts: [{ id: 'int-1', count: 2, requests: [] }],
      streamFor: () => streamOf(text('ok')),
    });

    await useCase.handleTurn(makeInput({ prompt: 'forget it' }).input as any);

    // Nothing is cached in this process, yet the orphan tool call must still be answered —
    // one decision per pending call.
    expect(llm.calls[0].input.resume.decisions).toHaveLength(2);
    expect(sessions.calls.createNewTurn).toHaveLength(1);
  });

  it('detects the language of the new prompt (it is a real user message, not a resume)', async () => {
    const { useCase, llm } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterrupts: [{ id: 'int-1', count: 1, requests: [] }],
      detectedLanguage: { language: 'Ukrainian', code: 'UK', ambiguous: false },
      streamFor: () => streamOf(text('ok')),
    });

    await useCase.handleTurn(makeInput({ prompt: 'забудь' }).input as any);

    expect(llm.detectLanguageCalls).toHaveLength(1);
    expect(await llm.calls[0].context.userLanguage).toEqual({
      language: 'Ukrainian',
      code: 'UK',
      ambiguous: false,
    });
  });

  it('starts an ordinary turn when nothing is pending', async () => {
    const { useCase, llm } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterrupts: [],
      streamFor: () => streamOf(text('ok')),
    });

    await useCase.handleTurn(makeInput().input as any);

    expect('messages' in llm.calls[0].input).toBe(true);
  });
});

// The approval prompt lives only in the browser, so a client that (re)loads a conversation
// has to be able to rebuild it from the agent's persisted state.
describe('RunTurnUseCase.getPendingApprovals', () => {
  it('describes the pending tool calls in plain language', async () => {
    const { useCase } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterrupts: [{
        id: 'int-1',
        count: 1,
        requests: [{ toolName: 'delete_record', args: { resourceId: 'cars', primaryKey: '10' } }],
      }],
    });

    expect(await useCase.getPendingApprovals('s1')).toEqual([
      { interruptId: 'int-1', summary: 'Delete record with id:10 from cars — this cannot be undone', fields: [] },
    ]);
  });

  it('is empty when nothing is pending', async () => {
    const { useCase } = buildUseCase({ hasPersistentCheckpointer: true, pendingInterrupts: [] });

    expect(await useCase.getPendingApprovals('s1')).toEqual([]);
  });

  it('does not fail the conversation load when the checkpoint store is unavailable', async () => {
    const { useCase } = buildUseCase({
      hasPersistentCheckpointer: true,
      pendingInterruptsError: new Error('checkpoint DB unavailable'),
    });

    // Unlike a resume, this is a read for display: the user still gets their history, and
    // the implicit reject in `prepareTurn` keeps the session recoverable.
    expect(await useCase.getPendingApprovals('s1')).toEqual([]);
  });
});

describe('the queue of a session', () => {
  const MINUTE = 60_000;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** Sends the prompts together and returns which turns the model runs or has finished. */
  function sendAll(turns: Record<string, () => AsyncIterable<AgentStreamChunk>>) {
    const log: string[] = [];
    const { useCase } = buildUseCase({
      streamFor: async function* (_call, { input }) {
        const prompt = input.messages[0].content;
        log.push(`start ${prompt}`);
        yield* turns[prompt]();
        log.push(`end ${prompt}`);
      },
    });
    for (const prompt of Object.keys(turns)) {
      void useCase.handleTurn(makeInput({ prompt }).input as any);
    }
    return log;
  }

  it('waits for a long turn that still works', async () => {
    const slow = async function* () {
      for (let i = 0; i < 5; i++) {
        await pause(1.5 * MINUTE);
        yield text('.');
      }
    };
    const log = sendAll({ first: slow, second: slow, third: () => streamOf(text('ok')) });

    await jest.advanceTimersByTimeAsync(20 * MINUTE);

    expect(log).toEqual(['start first', 'end first', 'start second', 'end second', 'start third', 'end third']);
  });

  it('waits for a turn that is silent for some minutes', async () => {
    const silent = async function* () {
      await pause(10 * MINUTE);
      yield text('.');
    };
    const log = sendAll({ first: silent, second: () => streamOf(text('ok')) });

    await jest.advanceTimersByTimeAsync(11 * MINUTE);

    expect(log).toEqual(['start first', 'end first', 'start second', 'end second']);
  });

  it('gives a stopped turn time to end when the next one comes long after the limit', async () => {
    const log: string[] = [];
    const { useCase } = buildUseCase({
      streamFor: async function* (_call, { input, context }) {
        const prompt = input.messages[0].content;
        log.push(`start ${prompt}`);
        if (prompt === 'first') {
          await new Promise<void>((resolve) => context.abortSignal!.addEventListener('abort', () => resolve()));
          await pause(2000);
        }
        yield text('.');
      },
    });
    void useCase.handleTurn(makeInput({ prompt: 'first' }).input as any).then(() => log.push('end first'));
    await jest.advanceTimersByTimeAsync(20 * MINUTE);
    void useCase.handleTurn(makeInput({ prompt: 'second' }).input as any);
    await jest.advanceTimersByTimeAsync(10_000);

    expect(log).toEqual(['start first', 'end first', 'start second']);
  });

  it('does not store the tip of the next turn for a hung turn that ends late', async () => {
    const { useCase, sessions } = buildUseCase({
      turnCheckpointsEnabled: true,
      streamFor: async function* (_call, { input }) {
        if (input.messages[0].content === 'first') {
          await pause(30 * MINUTE);
        }
        yield text('.');
      },
    });
    void useCase.handleTurn(makeInput({ prompt: 'first' }).input as any);
    void useCase.handleTurn(makeInput({ prompt: 'second' }).input as any);
    await jest.advanceTimersByTimeAsync(31 * MINUTE);

    expect(sessions.calls.saveTurnResponse.map((turn) => turn.checkpointId)).toEqual(['cp-latest', undefined]);
  });

  it('stops a hung turn and runs the waiting ones in their order', async () => {
    const log: string[] = [];
    let hungSignal: AbortSignal | undefined;
    const { useCase } = buildUseCase({
      streamFor: async function* (_call, { input, context }) {
        const prompt = input.messages[0].content;
        log.push(`start ${prompt}`);
        if (prompt === 'first') {
          hungSignal = context.abortSignal;
          await new Promise(() => {});
        }
        await pause(MINUTE);
        yield text('.');
        log.push(`end ${prompt}`);
      },
    });
    // sent at different parts of a second, so their timers fire in another order
    for (const [prompt, wait] of [['first', 900], ['second', 200], ['third', 0]] as const) {
      void useCase.handleTurn(makeInput({ prompt }).input as any);
      await jest.advanceTimersByTimeAsync(wait);
    }

    await jest.advanceTimersByTimeAsync(14 * MINUTE);
    expect(log).toEqual(['start first']);
    expect(hungSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(hungSignal?.aborted).toBe(true);
    expect(log).toEqual(['start first', 'start second', 'end second', 'start third', 'end third']);
  });
});

it('a turn that was stopped does not change the language of the next one', async () => {
  let finishDetection = (_language: unknown) => {};
  const { useCase, llm } = buildUseCase({ streamFor: () => streamOf(text('ok')) });
  llm.detectLanguage = () => new Promise((resolve) => { finishDetection = resolve; });
  const abortController = new AbortController();
  await useCase.handleTurn(makeInput({ prompt: 'привіт', abortSignal: abortController.signal }).input as any);
  abortController.abort();
  finishDetection({ language: 'Ukrainian', code: 'uk', ambiguous: false });

  llm.detectLanguage = async () => null;
  await useCase.handleTurn(makeInput({ prompt: 'ok' }).input as any);

  expect(await llm.calls.at(-1).context.userLanguage).toBeNull();
});

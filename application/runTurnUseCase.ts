import { logger, Filters, type AdminUser, type IAdminForth } from "adminforth";
import { randomUUID } from "crypto";
import { VegaLiteStreamBuffer } from "../domain/vegaLiteStreamBuffer.js";
import { getErrorDetails, getErrorMessage, isAbortError } from "../shared/errors.js";
import type { DetectedLanguage, PreviousUserMessage } from "../domain/languageDetect.js";
import { isSessionOwner, type AgentSessionStore } from "../persistence/sessionStore.js";
import type { TurnAttachments } from "../persistence/turnAttachments.js";
import type { SteerBuffer } from "../domain/steerBuffer.js";
import type { PluginOptions } from "../types.js";
import type { LlmPort } from "./ports.js";
import { formatApprovalRequest, type PendingApproval } from "../tools/approvalFormatter.js";
import type { AgentEventEmitter } from "../domain/agentEvents.js";
import type {
  AgentMessage,
  AgentTurnContext,
  AgentTurnObservability,
  BaseAgentTurnInput,
  DebugSink,
  HandleTurnInput,
  HandleEditTurnInput,
  PendingInterrupt,
  RunAndPersistAgentResponseInput,
  RunAndPersistAgentResponseResult,
} from "../domain/turnTypes.js";

type AgentMode = PluginOptions["modes"][number];

/** A turn without any event for this long is stopped when the next one of its session waits. Model SDKs give up after 10 minutes. */
const MAX_SILENT_TURN_MS = 15 * 60_000;
/** A stopped turn that does not end in this time is left alone. */
const STOP_GRACE_MS = 5_000;
const APPROVAL_ANSWERED_ERROR = "No pending approval found, it was already answered. Reload the page to see the current state of the chat.";

type SessionTurn = {
  /** Never rejects. */
  end: Promise<void>;
  /** Time of the last event, Infinity while it waits for the turn before it. */
  activeAt: number;
  stop: AbortController;
  /** The next turn did not wait for its end, so the tip of the thread is not from this one. */
  overtaken?: boolean;
};

type PreparedTurn = {
  prompt: string;
  /** Storage paths of the images sent with the prompt. */
  attachments: string[];
  sessionId: string;
  turnId: string;
  previousUserMessages: PreviousUserMessage[];
  mode: AgentMode;
  context: AgentTurnContext;
  observability: AgentTurnObservability;
  /** True when this turn carries a new user prompt (as opposed to an approval resume). */
  freshPrompt: boolean;
  resume?: { decision: "approve" | "reject"; interrupts?: PendingInterrupt[] };
  initialResponse?: string;
  branchFromCheckpointId?: string;
  /** The tip of the thread before an edit, the edited branch has another one as soon as it begins. */
  checkpointBeforeEdit?: string | null;
};

function buildHitlDecision(decision: "approve" | "reject", prompt?: string) {
  if (decision === "approve") {
    return { type: "approve" as const };
  }

  return {
    type: "reject" as const,
    message: prompt
      ? `User rejected the pending tool execution and sent a new instruction instead: ${prompt}`
      : "User rejected executing this tool",
  };
}

function buildHitlResumeValue(input: {
  decision: "approve" | "reject";
  count: number;
  prompt?: string;
}) {
  return {
    decisions: Array.from({ length: input.count }, () => (
      buildHitlDecision(input.decision, input.prompt)
    )),
  };
}

/**
 * Build the provider-agnostic resume payload for a human-in-the-loop turn.
 * Exported for unit testing; the LLM port wraps it into a LangGraph Command.
 */
export function buildResumeValue(input: {
  decision: "approve" | "reject";
  interrupts?: PendingInterrupt[];
  prompt?: string;
}) {
  const interrupts = input.interrupts ?? [];

  if (interrupts.length === 0) {
    throw new Error("No pending approval interrupt found for resume.");
  }

  if (interrupts.length === 1) {
    return buildHitlResumeValue({
      decision: input.decision,
      count: interrupts[0].count,
      prompt: input.prompt,
    });
  }

  return Object.fromEntries(
    interrupts.map((interrupt) => [
      interrupt.id,
      buildHitlResumeValue({
        decision: input.decision,
        count: interrupt.count,
        prompt: input.prompt,
      }),
    ]),
  );
}

export type RunTurnUseCaseDeps = {
  llm: LlmPort;
  sessions: AgentSessionStore;
  attachments: TurnAttachments;
  /** Per-session buffer of mid-turn steering instructions; cleared when a turn ends unconsumed. */
  steerBuffer: SteerBuffer;
  modes: PluginOptions["modes"];
  getAdminforth: () => IAdminForth;
  getAgentSystemPrompt: () => string;
  /** True when a persistent checkpointer is configured (not the in-memory MemorySaver). */
  hasPersistentCheckpointer: boolean;
  /**
   * True when `turnResource.checkpointIdField` is configured — the tip checkpoint id
   * is then recorded per turn, enabling message editing / branching.
   */
  turnCheckpointsEnabled: boolean;
  /** Resource config used for the edit ownership check + turn lookups. */
  sessionResource: PluginOptions["sessionResource"];
  /** Factory for the per-turn debug sink; the concrete impl lives in the llm layer. */
  createDebugSink: (previousHistory?: unknown[]) => DebugSink;
};

/**
 * Single entry point for running an agent turn: prepare (start/resume) → build
 * the prompt → stream from the LLM port → consume the typed stream into SSE
 * events → persist the result. Replaces the former AgentTurnService plus the
 * TurnLifecycle/Context/Prompt/Persistence/StreamConsumer + ModeResolver stack.
 */
export class RunTurnUseCase {
  private readonly pendingInterrupts = new Map<string, PendingInterrupt[]>();
  private readonly lastDetectedLanguage = new Map<string, DetectedLanguage>();
  /** The newest running or waiting turn of each session. */
  private readonly lastTurns = new Map<string, SessionTurn>();
  /** Interrupts whose answer waits or runs, a second answer to them is refused at once. */
  private readonly answeredInterrupts = new Set<string>();

  constructor(private readonly deps: RunTurnUseCaseDeps) {}

  private resolveMode(modeName?: string | null): AgentMode {
    return this.deps.modes.find((mode) => mode.name === modeName) ?? this.deps.modes[0];
  }

  private buildContext(input: BaseAgentTurnInput, turnId: string): AgentTurnContext {
    return {
      adminUser: input.adminUser,
      sessionId: input.sessionId,
      turnId,
      abortSignal: input.abortSignal,
      currentPage: input.currentPage,
      chatSurface: input.chatSurface,
      userTimeZone: input.userTimeZone ?? "UTC",
      adminPublicOrigin: input.adminPublicOrigin,
    };
  }

  /**
   * Resolve the pending HITL interrupts for a resume. With a persistent checkpointer the
   * checkpoint is authoritative (correct across instances and restarts); with the in-memory
   * MemorySaver the in-process cache is authoritative (single process, cannot be stale).
   */
  private async resolvePendingInterrupts(
    sessionId: string,
    mode: AgentMode,
    adminUser: AdminUser,
    adminPublicOrigin: string,
  ): Promise<PendingInterrupt[]> {
    if (this.deps.hasPersistentCheckpointer) {
      // The in-process cache can be stale after a cross-instance resume, so it is intentionally
      // NOT consulted here. A failure to read the checkpoint is surfaced as a real error — never
      // masked as "no pending approval".
      try {
        return await this.deps.llm.getPendingInterrupts({
          completionAdapter: mode.completionAdapter,
          sessionId,
          adminUser,
          adminPublicOrigin,
        });
      } catch (error) {
        logger.error(
          `Failed to read pending approval state from checkpoint for session "${sessionId}": ${getErrorDetails(error)}`,
        );
        throw error;
      }
    }
    return this.pendingInterrupts.get(sessionId) ?? [];
  }

  /** Describe pending tool calls in plain language an admin (not a developer) can act on. */
  private describeApprovals(interrupts: PendingInterrupt[], adminUser: AdminUser): Promise<PendingApproval[]> {
    const adminforth = this.deps.getAdminforth();

    return Promise.all(interrupts.flatMap(({ id, requests }) => requests.map(async (request) => ({
      interruptId: id,
      ...await formatApprovalRequest(adminforth, request, adminUser),
    }))));
  }

  /**
   * Describe what a session is still waiting for approval on, so a client that (re)loads
   * the conversation can rebuild the approval prompt — it lives only in the browser, so a
   * page reload would otherwise leave the user with no way to answer it. Empty when
   * nothing is pending.
   */
  public async getPendingApprovals(
    sessionId: string,
    adminUser: AdminUser,
    adminPublicOrigin: string,
    modeName?: string | null,
  ): Promise<PendingApproval[]> {
    // Loading a conversation must not fail because the checkpoint store is unhappy
    // (already logged by resolvePendingInterrupts). Without the prompt the user simply
    // falls back to the implicit reject in `prepareTurn`.
    const interrupts = await this.resolvePendingInterrupts(sessionId, this.resolveMode(modeName), adminUser, adminPublicOrigin)
      .catch(() => [] as PendingInterrupt[]);

    return this.describeApprovals(interrupts, adminUser);
  }

  private requiresSessionOwnership(input: BaseAgentTurnInput) {
    return !input.chatSurface;
  }

  /** Verify the session exists and belongs to the requesting admin user. */
  public async assertSessionOwnership(sessionId: string, adminUser: BaseAgentTurnInput["adminUser"]) {
    const s = this.deps.sessionResource;
    const session = await this.deps.getAdminforth().resource(s.resourceId).get(
      [Filters.EQ(s.idField, sessionId)],
    );
    if (!session) {
      throw new Error(`Session "${sessionId}" not found.`);
    }
    if (!isSessionOwner(session[s.askerIdField], adminUser)) {
      throw new Error(`Session "${sessionId}" does not belong to the current user.`);
    }
  }

  /**
   * Prepare an edit/branch turn: resolve the fork checkpoint from the previous turn,
   * truncate the conversation after the edited turn, and reuse the edited turn's id
   * for the regenerated response. Ownership is already asserted by `prepareTurn`.
   */
  private async prepareEditTurn(input: RunAndPersistAgentResponseInput): Promise<PreparedTurn> {
    const sequenceDebugSink = this.deps.createDebugSink();
    const mode = this.resolveMode(input.modeName);
    const editTurnId = input.editTurnId!;

    if (!this.deps.turnCheckpointsEnabled) {
      throw new Error("Edit/fork requires checkpointIdField to be configured on turnResource.");
    }

    const agentTurns = await this.deps.sessions.getAgentTurns(input.sessionId);
    const targetIndex = agentTurns.findIndex((turn) => turn.id === editTurnId);
    if (targetIndex === -1) {
      throw new Error(`Turn "${editTurnId}" not found in session "${input.sessionId}".`);
    }

    const attachments = await this.deps.attachments.verify(
      input.sessionId,
      input.attachments ?? [],
      agentTurns[targetIndex].attachments,
    );

    const previous = agentTurns[targetIndex - 1];
    let branchFromCheckpointId: string | undefined;
    let checkpointBeforeEdit: string | null | undefined;
    if (previous) {
      if (!previous.checkpointId) {
        throw new Error(
          `Cannot edit this message: the previous turn has no stored checkpoint to branch from.`,
        );
      }
      branchFromCheckpointId = previous.checkpointId;
      checkpointBeforeEdit = await this.deps.llm.getLatestCheckpointId({
        completionAdapter: mode.completionAdapter,
        sessionId: input.sessionId,
        adminUser: input.adminUser,
        adminPublicOrigin: input.adminPublicOrigin,
      });
    } else {
      // No earlier turn to fork from — drop the whole thread and start fresh.
      await this.deps.llm.resetThreadCheckpoints({
        completionAdapter: mode.completionAdapter,
        sessionId: input.sessionId,
      });
    }

    // Language-detection context: the kept user messages just before the edited turn.
    const previousUserMessages: PreviousUserMessage[] = agentTurns
      .slice(Math.max(0, targetIndex - 2), targetIndex)
      .map((turn) => ({ text: turn.prompt }));

    // Editing supersedes any in-flight turn state for this session.
    this.deps.steerBuffer.clear(input.sessionId);
    this.pendingInterrupts.delete(input.sessionId);
    this.lastDetectedLanguage.delete(input.sessionId);

    // Apply the edit + truncate (deletes later turns first, then rewrites the edited turn).
    await this.deps.sessions.editTurnAndTruncateAfter({
      sessionId: input.sessionId,
      turnId: editTurnId,
      newPrompt: input.prompt,
      newAttachments: attachments,
    });
    await this.deps.sessions.touchSession(input.sessionId);

    return {
      prompt: input.prompt,
      attachments,
      sessionId: input.sessionId,
      turnId: editTurnId,
      previousUserMessages,
      mode,
      context: this.buildContext(input, editTurnId),
      observability: { emit: input.emit, sequenceDebugSink },
      freshPrompt: true,
      branchFromCheckpointId,
      checkpointBeforeEdit,
    };
  }

  private async prepareTurn(input: RunAndPersistAgentResponseInput): Promise<PreparedTurn> {
    const mode = this.resolveMode(input.modeName);
    const { approval } = input;

    if (this.requiresSessionOwnership(input)) {
      await this.assertSessionOwnership(input.sessionId, input.adminUser);
    }

    if (input.editTurnId && !approval) {
      return this.prepareEditTurn(input);
    }

    let turnId: string;
    let attachments: string[] = [];
    let previousUserMessages: PreviousUserMessage[] = [];
    let initialResponse: string | undefined;
    let debugHistory: unknown[] = [];
    let resume: PreparedTurn["resume"];

    if (approval) {
      const resumeInterrupts = await this.resolvePendingInterrupts(
        input.sessionId,
        mode,
        input.adminUser,
        input.adminPublicOrigin,
      );
      // Another tab may have answered already, and the agent may even wait on the next action by now.
      if (!resumeInterrupts.some(({ id }) => id === (approval.interruptId ?? id))) {
        throw new Error(APPROVAL_ANSWERED_ERROR);
      }
      const resumeState = await this.deps.sessions.getResumeState(input.sessionId);
      turnId = resumeState.turnId;
      initialResponse = resumeState.initialResponse;
      debugHistory = resumeState.debugHistory;
      resume = { decision: approval.decision, interrupts: resumeInterrupts };
    } else {
      // A pending approval leaves the provider thread with a tool call that has no
      // result, so a plain new message would be rejected wholesale ("No tool output
      // found for function call ..."). Sending one means the user moved on, so the
      // pending call is rejected as part of this turn and the prompt rides along in
      // the rejection. Reached whenever the approval UI is gone — after a page
      // reload, from a second tab, or from a chat surface.
      const pending = await this.resolvePendingInterrupts(input.sessionId, mode, input.adminUser, input.adminPublicOrigin);
      // The prompt rides along in the rejection of the pending call, which has no place for images.
      if (pending.length > 0 && input.attachments?.length) {
        throw new Error("Answer the pending approval before sending images.");
      }
      attachments = await this.deps.attachments.verify(input.sessionId, input.attachments ?? []);
      previousUserMessages = await this.deps.sessions.getPreviousUserMessages(input.sessionId);
      turnId = await this.deps.sessions.createNewTurn(input.sessionId, input.prompt, attachments);
      await this.deps.sessions.touchSession(input.sessionId);
      if (pending.length > 0) {
        resume = { decision: "reject", interrupts: pending };
      }
    }

    return {
      prompt: input.prompt,
      attachments,
      sessionId: input.sessionId,
      turnId,
      previousUserMessages,
      mode,
      context: this.buildContext(input, turnId),
      observability: {
        emit: input.emit,
        sequenceDebugSink: this.deps.createDebugSink(debugHistory),
      },
      freshPrompt: !approval,
      resume,
      initialResponse,
    };
  }

  private async resolveUserLanguage(prepared: PreparedTurn): Promise<DetectedLanguage | null> {
    const lastLanguage = this.lastDetectedLanguage.get(prepared.sessionId) ?? null;
    if (!prepared.freshPrompt || !prepared.prompt) {
      return lastLanguage;
    }

    const detected = await this.deps.llm
      .detectLanguage({
        completionAdapter: prepared.mode.completionAdapter,
        prompt: prepared.prompt,
        previousUserMessages: prepared.previousUserMessages,
      })
      .catch((error) => {
        logger.warn(`Failed to detect user language: ${getErrorMessage(error)}`);
        return null;
      });

    // a stopped turn can get its answer when the next one runs already
    if (!detected || detected.ambiguous || prepared.context.abortSignal?.aborted) {
      return lastLanguage;
    }

    this.lastDetectedLanguage.set(prepared.sessionId, detected);
    return detected;
  }

  private buildMessages(prepared: PreparedTurn): AgentMessage[] {
    return [{ role: "user", content: prepared.prompt, attachments: prepared.attachments }];
  }

  private async handleInterrupt(
    prepared: PreparedTurn,
    interrupt: unknown,
    descriptors: PendingInterrupt[],
  ) {
    if (!this.deps.hasPersistentCheckpointer) {
      const existing = this.pendingInterrupts.get(prepared.sessionId) ?? [];
      const merged = new Map(existing.map((item) => [item.id, item]));
      for (const item of descriptors) {
        merged.set(item.id, item);
      }
      this.pendingInterrupts.set(prepared.sessionId, [...merged.values()]);
    }

    await prepared.observability.emit?.({
      type: "interrupt",
      sessionId: prepared.sessionId,
      interrupt,
      approvals: await this.describeApprovals(descriptors, prepared.context.adminUser),
    });
  }

  private async runAgentTurn(prepared: PreparedTurn, onText: (delta: string) => void): Promise<void> {
    this.deps.steerBuffer.open(prepared.sessionId);
    const userLanguage = this.resolveUserLanguage(prepared);
    const streamInput = prepared.resume
      ? {
          resume: buildResumeValue({
            decision: prepared.resume.decision,
            interrupts: prepared.resume.interrupts,
            prompt: prepared.prompt,
          }),
        }
      : { messages: this.buildMessages(prepared) };

    const stream = await this.deps.llm.streamTurn({
      completionAdapter: prepared.mode.completionAdapter,
      systemPrompt: this.deps.getAgentSystemPrompt(),
      input: streamInput,
      context: { ...prepared.context, userLanguage },
      observability: prepared.observability,
      branchFromCheckpointId: prepared.branchFromCheckpointId,
    });

    const { emit } = prepared.observability;
    const abortSignal = prepared.context.abortSignal;
    const textBuffer = new VegaLiteStreamBuffer();
    // the buffer holds back a chart that is not complete yet, so a stop does not save a half of it
    const emitText: AgentEventEmitter = async (event) => {
      if (event.type === "text-delta") {
        onText(event.delta);
      }
      await emit?.(event);
    };
    let lastTextStep: number | undefined;
    let interrupted = false;
    let continueOffered = false;
    // this run answers the stored approvals, only the ones it pauses on stay pending
    this.pendingInterrupts.delete(prepared.sessionId);

    try {
      for await (const chunk of stream) {
        if (abortSignal?.aborted) {
          throw new DOMException("This operation was aborted", "AbortError");
        }

        if (chunk.kind !== "text") {
          // these end the text block in the chat, a "`" held back would open the next one
          await textBuffer.flush(emitText);
        }

        if (chunk.kind === "interrupt") {
          interrupted = true;
          await this.handleInterrupt(prepared, chunk.interrupt, chunk.descriptors);
          continue;
        }

        if (chunk.kind === "reasoning") {
          if (chunk.delta) {
            await emit?.({ type: "reasoning-delta", delta: chunk.delta });
          }
          continue;
        }

        if (chunk.kind === "continue-offer") {
          continueOffered = true;
          continue;
        }

        if (chunk.kind === "text" && chunk.delta) {
          // a chart, a table or a heading of the next model message has to start on its own line
          if (lastTextStep !== undefined && chunk.step !== lastTextStep) {
            await textBuffer.flush(emitText);
            onText("\n\n");
            await emit?.({ type: "text-break" });
          }
          lastTextStep = chunk.step;
          await textBuffer.push(chunk.delta, emitText);
        }
      }

      await textBuffer.flush(emitText);
      // Sent once, after the whole answer, so the UI puts the button below the text.
      if (continueOffered) {
        await emit?.({ type: "continue-offer" });
      }
    } finally {
      // When the turn is interrupted for HITL approval it will resume, so any steers
      // buffered meanwhile must survive to be applied on resume. Otherwise the turn is
      // done and leftover (unconsumed) steers must not leak into the next turn.
      if (!interrupted) {
        this.deps.steerBuffer.clear(prepared.sessionId);
      }
    }
  }

  /**
   * Turns of one session run one after another. Two at once on the same thread would both answer
   * the same pending approval and run its action twice.
   * shortcut: the queue lives in this process, several app instances need a lock in the database.
   */
  async runAndPersistAgentResponse(
    input: RunAndPersistAgentResponseInput,
  ): Promise<RunAndPersistAgentResponseResult> {
    const { sessionId } = input;
    const interruptId = input.approval?.interruptId;
    // an answer without an id could hit the next approval of the running turn
    if (input.approval && (interruptId ? this.answeredInterrupts.has(interruptId) : this.lastTurns.has(sessionId))) {
      throw new Error(APPROVAL_ANSWERED_ERROR);
    }
    if (interruptId) {
      this.answeredInterrupts.add(interruptId);
    }
    const stop = new AbortController();
    const turn = this.waitForTurn(this.lastTurns.get(sessionId)).then(() => {
      sessionTurn.activeAt = performance.now();
      return this.runTurn({
        ...input,
        abortSignal: input.abortSignal ? AbortSignal.any([input.abortSignal, stop.signal]) : stop.signal,
        emit: async (event) => {
          sessionTurn.activeAt = performance.now();
          await input.emit?.(event);
        },
      }, sessionTurn);
    });
    const end = turn.then(() => {}, () => {}).then(() => {
      this.answeredInterrupts.delete(interruptId!);
      if (this.lastTurns.get(sessionId) === sessionTurn) {
        this.lastTurns.delete(sessionId);
      }
    });
    const sessionTurn: SessionTurn = { end, activeAt: Infinity, stop };
    this.lastTurns.set(sessionId, sessionTurn);
    return turn;
  }

  private async waitForTurn(turn?: SessionTurn): Promise<void> {
    if (!turn) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    let stoppedAt = Infinity;
    const hung = new Promise<void>((resolve) => {
      timer = setInterval(() => {
        const now = performance.now();
        if (stoppedAt === Infinity && now - turn.activeAt >= MAX_SILENT_TURN_MS) {
          stoppedAt = now;
          turn.stop.abort();
        }
        if (now - stoppedAt >= STOP_GRACE_MS) {
          turn.overtaken = true;
          resolve();
        }
      }, 1000).unref();
    });
    await Promise.race([turn.end, hung]);
    clearInterval(timer);
  }

  private async runTurn(input: RunAndPersistAgentResponseInput, sessionTurn: SessionTurn): Promise<RunAndPersistAgentResponseResult> {
    const prepared = await this.prepareTurn(input);
    await prepared.observability.emit?.({
      type: "turn-persisted",
      sessionId: prepared.sessionId,
      turnId: prepared.turnId,
    });

    let newText = "";
    let aborted = false;
    let errorMessage: string | undefined;

    try {
      await this.runAgentTurn(prepared, (delta) => {
        newText += delta;
      });
    } catch (error) {
      this.deps.steerBuffer.clear(prepared.sessionId);
      if (input.abortSignal?.aborted || isAbortError(error)) {
        aborted = true;
        logger.info(input.abortLogMessage);
      } else {
        errorMessage = getErrorMessage(error);
        logger.error(`${input.failureLogMessage}:\n${getErrorDetails(error)}`);
      }
    }

    const failed = errorMessage !== undefined;
    let fullResponse = [prepared.initialResponse, newText].filter(Boolean).join("\n\n");
    if (failed) {
      // the user already saw the text, and it may tell what an approved action did
      fullResponse = fullResponse ? `${fullResponse}\n\nError: ${errorMessage}` : errorMessage!;
    }

    // Record the turn's tip checkpoint id, so message editing can fork from it. A stopped or
    // failed turn needs it too: the next message is edited from there. Never let a checkpoint
    // read break response persistence.
    let checkpointId: string | null | undefined;
    if (this.deps.turnCheckpointsEnabled && !sessionTurn.overtaken) {
      try {
        checkpointId = await this.deps.llm.getLatestCheckpointId({
          completionAdapter: prepared.mode.completionAdapter,
          sessionId: prepared.sessionId,
          adminUser: prepared.context.adminUser,
          adminPublicOrigin: prepared.context.adminPublicOrigin,
        });
        // an edit stopped before its branch began: the tip still has the messages the edit removed
        if ((aborted || failed) && checkpointId && checkpointId === prepared.checkpointBeforeEdit) {
          checkpointId = prepared.branchFromCheckpointId;
        }
      } catch (error) {
        logger.warn(`Failed to read latest checkpoint id for turn "${prepared.turnId}": ${getErrorMessage(error)}`);
        checkpointId = undefined;
      }
    }

    prepared.observability.sequenceDebugSink.flush();
    await this.deps.sessions.saveTurnResponse({
      turnId: prepared.turnId,
      responseText: fullResponse,
      debugHistory: prepared.observability.sequenceDebugSink.getHistory(),
      checkpointId,
    });

    return {
      text: errorMessage ?? fullResponse,
      turnId: prepared.turnId,
      aborted,
      failed,
    };
  }

  /** Runs a turn on the event stream of the chat: turn-started, the turn itself, its result, finish. */
  private async runTurnWithEvents(input: RunAndPersistAgentResponseInput & Pick<HandleTurnInput, "emit">) {
    await input.emit({
      type: "turn-started",
      messageId: randomUUID(),
    });

    const agentResponse = await this.runAndPersistAgentResponse(input);

    if (agentResponse.failed) {
      await input.emit({
        type: "error",
        error: agentResponse.text,
      });
    } else if (!agentResponse.aborted) {
      await input.emit({
        type: "response",
        text: agentResponse.text,
        sessionId: input.sessionId,
        turnId: agentResponse.turnId,
      });
    }

    await input.emit({
      type: "finish",
    });

    return agentResponse;
  }

  async handleTurn(input: HandleTurnInput) {
    return this.runTurnWithEvents({
      ...input,
      failureLogMessage: input.failureLogMessage ?? "Agent response failed",
      abortLogMessage: input.abortLogMessage ?? "Agent response aborted",
    });
  }

  async handleEditTurn({ turnId, ...input }: HandleEditTurnInput) {
    return this.runTurnWithEvents({
      ...input,
      editTurnId: turnId,
      failureLogMessage: input.failureLogMessage ?? "Agent message edit failed",
      abortLogMessage: input.abortLogMessage ?? "Agent message edit aborted",
    });
  }
}

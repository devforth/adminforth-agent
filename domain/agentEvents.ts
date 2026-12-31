import type { ToolCallEvent } from "./toolCallEvents.js";
import type { PendingApproval } from "../tools/approvalFormatter.js";

export type AgentEvent =
  | {
      type: "turn-started";
      messageId: string;
    }
  | {
      type: "text-delta";
      delta: string;
    }
  | {
      /** The next text is a new model message. Only surfaces that join all the text of a turn need it. */
      type: "text-break";
    }
  | {
      type: "reasoning-delta";
      delta: string;
    }
  | {
      type: "tool-call";
      data: ToolCallEvent;
    }
  | {
      type: "rendering";
      phase: "start" | "end";
      label: string;
    }
  | {
      type: "interrupt";
      sessionId: string;
      interrupt: unknown;
      /** One description per pending tool call, for the approval card. */
      approvals: PendingApproval[];
    }
  | {
      type: "steer-applied";
      count: number;
      ids: string[];
    }
  | {
      type: "open-page";
      targetPath: string;
    }
  | {
      /** The model call budget ran out: the UI shows a "Continue" button under the answer. */
      type: "continue-offer";
    }
  | {
      type: "transcript";
      text: string;
      language?: string;
    }
  | {
      type: "turn-persisted";
      sessionId: string;
      turnId: string;
    }
  | {
      type: "response";
      text: string;
      sessionId: string;
      turnId: string;
    }
  | {
      type: "speech-response";
      transcript: { text: string; language?: string };
      response: { text: string };
      sessionId: string;
      turnId: string;
    }
  | {
      type: "audio-start";
      mimeType: string;
      format: string;
      sampleRate: number;
      channelCount: number;
      bitsPerSample: number;
    }
  | {
      type: "audio-delta";
      value: Uint8Array;
    }
  | {
      type: "audio-done";
    }
  | {
      type: "error";
      error: string;
    }
  | {
      type: "finish";
    };

export type AgentEventEmitter = (event: AgentEvent) => void | Promise<void>;

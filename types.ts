import {
  type PluginsCommonOptions,
  type AdminUser,
  type HttpExtra,
  type AudioAdapter,
  type ChatSurfaceAdapter,
} from "adminforth";
import type { AgentModeCompletionAdapter } from "./application/ports.js";

interface ISessionResource {
  resourceId: string;
  idField: string;
  titleField: string;
  /**
   * @deprecated Not used by the plugin — session turns are looked up via
   * `turnResource.sessionIdField`. Kept optional for backward compatibility;
   * will be removed in a future major version.
   */
  turnsField?: string;
  askerIdField: string;
  createdAtField: string;
}

interface ITurnResource {
  resourceId: string;
  idField: string;
  sessionIdField: string;
  createdAtField: string;
  promptField: string;
  responseField: string;
  debugField?: string;
  checkpointIdField?: string;
  /**
   * Optional array column with image attachments of the user message. Enables pasting
   * and attaching images in the chat. Requires UploadPlugin installed on this column
   * with `allowedFileExtensions` limited to images (png, jpg, jpeg, webp).
   */
  attachmentsField?: string;
}

export interface IImageAttachmentsOptions {
  /**
   * How many images one message can have, at most `maxViewedPerTurn`: the `view_image` tool
   * loads all images of a message at once.
   * Default is 5
   */
  maxPerMessage?: number;

  /**
   * How many minutes the model sees an image after it was sent or loaded again with the
   * `view_image` tool. Every shown image costs tokens on every model call.
   * Default is 30
   */
  visibleMinutes?: number;

  /**
   * How many images the model keeps seeing, the latest ones; the others become notes the
   * model can load again with the `view_image` tool. A `view_image` can keep more of the images
   * it loaded, up to `maxViewedPerTurn`, until the next images are sent or loaded.
   * Default is 5
   */
  maxVisible?: number;

  /**
   * How many images the model can load again with the `view_image` tool during one answer: one
   * call, whole messages, the most likely first. It sees all of them for that answer and keeps the
   * ones it picks for the next messages; past the limit it asks the user which images matter.
   * Default is 10
   */
  maxViewedPerTurn?: number;
}

interface ICheckpointResource {
  resourceId: string;
  idField: string;
  threadIdField: string;
  checkpointNamespaceField: string;
  checkpointIdField: string;
  parentCheckpointIdField: string;
  rowKindField: string;
  taskIdField: string;
  sequenceField: string;
  createdAtField: string;
  checkpointPayloadField: string;
  metadataPayloadField: string;
  writesPayloadField: string;
  schemaVersionField: string;
}

export interface PluginOptions extends PluginsCommonOptions {
  /**
   * Optional example prompts. They appear in turn as the animated hint of the empty input
   * until the user types, and the first three also as buttons under "Try asking" in an empty chat.
   * They are resolved once when the chat frontend loads.
   */
  placeholderMessages?: ((input: {
    adminUser: AdminUser;
    headers: HttpExtra["headers"];
  }) => string[] | Promise<string[]>);

  /**
   * Modes for the plugin.
   * Each mode can have its own configuration.
   * Each mode uses its own completion adapter instance.
   */
  modes: {
    name: string;
    completionAdapter: AgentModeCompletionAdapter;
  }[];

  /**
   * Optional audio adapter for speech-to-text and text-to-speech flows.
   */
  audioAdapter?: AudioAdapter;

  /**
   * Optional external chat surfaces, such as Telegram webhooks.
   */
  chatSurfaceAdapters?: ChatSurfaceAdapter[];

  /**
   * The tools the model can call from the first step, by name, or a function that picks them per user.
   * All of them by default.
   */
  baseTools?: string[] | ((name: string, ctx: { adminUser: AdminUser }) => boolean);

  /**
   * Max tokens for the generation.
   * Default is 1000
   */
  maxTokens?: number;

  /**
   * Max model calls in one reply. The last one runs without tools, so a task too big for one
   * reply ends with a summary of what was done and an offer to continue, not an error.
   * Default is 25
   */
  maxModelCallsPerTurn?: number;

  /**
   * Optional custom system prompt appended to the built-in agent system prompt.
   */
  systemPrompt?: string;

  /**
   * @deprecated Not applied — reasoning effort is configured on the completion
   * adapter (e.g. `extraRequestBodyParameters.reasoning.effort`), not here.
   * Kept for backward compatibility; will be removed in a future major version.
   */
  reasoning?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

  /**
   * Resource configuration for sessions.
   */
  sessionResource: ISessionResource;
  
  /**
   * Resource configuration for turns.
   */
  turnResource: ITurnResource;

  /**
   * Limits of the image attachments of `turnResource.attachmentsField`, whole numbers from 1.
   */
  imageAttachments?: IImageAttachmentsOptions;

  /**
   * Makes chat sticky by default. By default this prop is false
   */
  stickByDefault?: boolean;

  /**
   * Whether a vega-lite block in an answer renders as a chart in the web chat. When false, the agent is not told about
   * charts and such a block shows as code. Chat surfaces such as Telegram render charts on their own. Default true.
   */
  charts?: boolean;

  /**
   * Whether TeX between `$`, `$$`, `\(` or `\[` delimiters renders as a formula in the web chat. Formulas render with
   * KaTeX and bypass the chat sanitizer, so styling commands such as `\color` or `\phantom` in them can hide text.
   * When false, such text stays plain text and goes through the sanitizer. Default true.
   */
  math?: boolean;

  /**
   * Whether HTML that the model writes in an answer renders as HTML in the web chat. Message HTML can hide text that
   * is still copied with a selection, for example inside `<svg>` or `<font>`. When false, HTML tags and comments in an
   * answer show as text, except a bare `<br>`, `<br/>` or `<br />` without attributes, which still breaks the line,
   * for example inside a table cell. Markdown formatting, code blocks, formulas and charts are not affected, and the
   * chat sanitizer applies either way. Default true.
   */
  rawHtml?: boolean;

  /**
   * Makes the sanitizer of chat messages stricter. It adds to the plugin's own rules, cannot loosen them, and applies
   * to the HTML of a message, not to the formulas, code blocks and charts the plugin renders itself. The links of a
   * chart follow `allowedUrlPattern` too.
   */
  chatSanitize?: {
    /** Tags removed from messages, for example `['img', 'button']`. */
    forbidTags?: string[];
    /** Attributes removed from messages, for example `['style', 'class']`, so that message HTML cannot style itself. */
    forbidAttributes?: string[];
    /**
     * A URL in a link, an image or another URL attribute is removed unless it resolves to this origin and its path,
     * query and fragment match, for example `/^\/admin\/[^?]*$/` for admin pages without a query.
     */
    allowedUrlPattern?: RegExp;
  };

  /**
   * Optional resource configuration for a persistent LangGraph checkpointer.
   * Falls back to an in-memory MemorySaver when omitted.
   */
  checkpointResource?: ICheckpointResource;

  /**
   * Optional resource configuration for resolving chat users through OAuth external identities.
   */
  chatExternalIdentityResource?: {
    resourceId: string;
    adminUserIdField?: string;
    providerField?: string;
    subjectField?: string;
    externalUserIdField?: string;
    surfaces: Record<string, {
      provider: string;
    }>;
  };
}

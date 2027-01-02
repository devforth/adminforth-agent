# AdminForth Agent Plugin

<img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /> <img src="https://woodpecker.devforth.io/api/badges/3848/status.svg" alt="Build Status" /> <a href="https://www.npmjs.com/package/@adminforth/agent"><img src="https://img.shields.io/npm/dm/@adminforth/agent" alt="npm downloads" /></a> <a href="https://www.npmjs.com/package/@adminforth/agent"><img src="https://img.shields.io/npm/v/@adminforth/agent" alt="npm version" /></a>

[![Ask AI](https://tluma.ai/badge)](https://tluma.ai/ask-ai/devforth/adminforth)

Adds a native, tool-calling AI agent to your AdminForth application. The agent lives in a
chat panel inside the admin UI, can inspect and mutate your resources through the tools of
the [AdminForth MCP server](https://adminforth.dev/docs/tutorial/Plugins/mcp/), streams its
answers token-by-token, and keeps persistent chat sessions.

> Full tutorial: [AdminForth Agent Documentation](https://adminforth.dev/docs/tutorial/Plugins/agent/)

## Features

- **Chat agent in the admin UI** — a streaming chat surface injected into every page.
- **Tool calling over your resources** — the agent reads and (optionally) mutates records
  through the `@adminforth/mcp` plugin, which runs AdminForth's own API handlers as the user,
  so your access rules, hooks and validation still apply.
- **Progressive tool & skill disclosure** — the agent loads only the tools it needs, guided
  by Markdown *skills* you can extend.
- **Human-in-the-loop approvals** — tools you mark as dangerous pause for explicit
  approve/reject from the user before running.
- **Mid-turn steering** — send another instruction while the agent is still working; it is
  folded into the *running* turn before its next model call instead of waiting in line.
- **Message editing & branching** — edit an earlier message to fork the conversation from
  that turn's checkpoint: later turns are dropped and the answer is regenerated.
- **Multiple modes** — expose several models (e.g. *Fast*, *Balanced*, *Smart Thinking*)
  and let users switch between them.
- **Persistent sessions** — conversations are stored in your database; an optional
  checkpointer persists full LangGraph state across turns.
- **Voice in and out** — optional speech-to-text and text-to-speech via an audio adapter.
- **External chat surfaces** — optionally serve the same agent through webhooks (e.g.
  Telegram) with OAuth identity mapping.

Built on [LangChain / LangGraph](https://github.com/langchain-ai/langgraphjs).

## How it works

For each user message the plugin creates a *turn*, opens an in-process connection to the
`@adminforth/mcp` server as the user, builds the system prompt (the MCP server instructions
with its skills, followed by the agent's own rules), streams the model's output back over SSE,
and persists the prompt/response to your turn resource. Every tool call is an MCP `tools/call`
on that connection; conversation memory is kept per session (`thread_id = sessionId`).

## Architecture

The plugin is layered so that the provider-specific parts (LangChain/LangGraph, the
completion adapter, the checkpointer) sit behind ports and never leak into the turn logic:

| Layer | Directory | Depends on |
| --- | --- | --- |
| Domain — prompt building, event vocabulary, buffers | [domain/](domain/) | adminforth types only |
| Application — the turn use case + ports | [application/](application/) | domain |
| LLM runtime — LangChain/LangGraph behind `LlmPort` | [llm/](llm/) | application, domain, tools |
| Tools — MCP connection, progressive disclosure | [tools/](tools/) | `@adminforth/mcp` |
| Persistence — sessions, turns, checkpoints | [persistence/](persistence/) | AdminForth resources |
| Transport — HTTP endpoints, SSE, external surfaces | [transport/](transport/) | application |
| Frontend — Vue 3 + Pinia chat surface | [custom/](custom/) | HTTP + SSE contract |

```mermaid
flowchart TB
    UI["Admin UI - custom/<br/>Vue 3 + Pinia chat surface"]
    TR["transport/<br/>HTTP endpoints, SSE, external surfaces"]
    APP["application/<br/>RunTurnUseCase + LlmPort"]
    DOM["domain/<br/>prompt building, steer buffer,<br/>events, language detection"]
    LLMS["llm/<br/>LangGraph agent, middleware chain, models"]
    TLS["tools/<br/>MCP connection,<br/>progressive disclosure"]
    PRS["persistence/<br/>sessions, turns, checkpoints"]

    MCPS(["@adminforth/mcp<br/>tools, skills, 2FA confirmation"])
    AF[("AdminForth core<br/>resources, API layer, auth")]
    MODEL(["Completion adapter<br/>OpenAI / Anthropic / Gemini"])
    ADPT(["Audio and chat surface adapters<br/>STT / TTS, Telegram"])

    UI <-->|"POST + SSE"| TR
    TR <--> ADPT
    TR --> APP
    TR -->|"session CRUD"| PRS
    APP --> DOM
    APP --> PRS
    APP -->|"LlmPort"| LLMS
    LLMS --> MODEL
    LLMS --> TLS
    LLMS -->|"checkpointer"| PRS
    TLS -->|"in-process MCP"| MCPS
    MCPS --> AF
    PRS --> AF
```

Every arrow into `AdminForth core` goes through its ordinary resource/API layer, so your
access rules, hooks and validation apply to the agent exactly as they do to a human admin.
The agent has exactly the permissions of the user it runs for: the MCP `readOnly` option
applies to MCP clients only.

### One turn, end to end

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant UI as Chat UI (useAgentChat)
    participant EP as POST /agent/response
    participant UC as RunTurnUseCase
    participant DB as sessions and turns
    participant LLM as LangGraphLlm + AgentRuntime
    participant M as Model (completion adapter)
    participant T as MCP tool (@adminforth/mcp)

    U->>UI: type a message
    UI->>EP: message, sessionId, mode, timeZone, currentPage
    EP->>UC: handleTurn
    UC->>DB: assert session ownership
    UC->>DB: create turn, response = not_finished
    UC-->>UI: data-turn-persisted with turnId
    UC->>M: detect user language (small side call)
    UC->>LLM: streamTurn with system prompt, messages, context

    loop agent loop, up to maxModelCallsPerTurn model calls, recursionLimit 10 per call
        LLM->>LLM: steer middleware drains SteerBuffer
        LLM->>M: model call with currently enabled tools
        M-->>LLM: reasoning and text deltas
        LLM-->>UI: reasoning-delta and text-delta frames
        M-->>LLM: tool call
        alt tool has destructiveHint (endpoint without agent.onlyReadsData)
            LLM-->>UI: data-interrupt, generation pauses
            U->>UI: approve or reject
            UI->>EP: POST /agent/approval
            EP->>UC: resume the interrupted graph
        else safe tool
            LLM->>T: tools/call on the in-process MCP connection
            T-->>LLM: JSON result
            LLM-->>UI: data-tool-call start and end
        end
    end

    LLM-->>UC: stream ends
    UC->>LLM: getLatestCheckpointId, the fork point for edits
    UC->>DB: save response, debug trace, checkpointId
    UC-->>UI: data-response then finish
```

Two side channels run on top of that flow:

- **Steering** — `POST /agent/steer` buffers a message in the in-process `SteerBuffer`;
  the `beforeModel` steer middleware folds it in as a user message before the next model
  call and emits `data-steer-applied` on the turn's already-open stream. A message that no
  running turn can take is refused with 409, and the chat sends it after the turn instead.
- **Editing / branching** — `POST /agent/edit` forks from the previous turn's stored
  checkpoint id, truncates the later turns, and regenerates. Requires both
  `checkpointResource` and `turnResource.checkpointIdField`.

### Progressive tool & skill disclosure

```mermaid
flowchart LR
    A["Turn starts"] --> B["Exposed tools: MCP get_resources_list,<br/>get_resource, fetch_skill, wait_for_confirmation,<br/>and get_user_location, navigate_user, fetch_tool_schema"]
    B --> C{"Needs more than<br/>reading schema?"}
    C -- no --> D["Answer with the base tools"]
    C -- yes --> E["MCP fetch_skill returns<br/>the matching skill"]
    E --> F["fetch_tool_schema loads one<br/>MCP tool by name"]
    F --> G["McpToolsMiddleware sees the<br/>status 200 tool message and adds that<br/>tool to the next model call"]
    G --> H{"destructiveHint?"}
    H -- yes --> I["humanInTheLoopMiddleware interrupt,<br/>approve or reject in the UI"]
    H -- no --> J["tools/call on the MCP server"]
    I -- approved --> J
```

## Requirements

- An AdminForth app (`adminforth >= 3.8.2`, declared as a peer dependency).
- The [`@adminforth/mcp`](https://adminforth.dev/docs/tutorial/Plugins/mcp/) plugin in the same
  app: the agent calls every admin panel tool through it and fails to start without it.
- A **completion adapter** that supports agent/tool-calling. Any of these work:
  - [`@adminforth/completion-adapter-openai-responses`](https://www.npmjs.com/package/@adminforth/completion-adapter-openai-responses)
  - [`@adminforth/completion-adapter-anthropic-messages`](https://www.npmjs.com/package/@adminforth/completion-adapter-anthropic-messages)
  - [`@adminforth/completion-adapter-google-gemini`](https://www.npmjs.com/package/@adminforth/completion-adapter-google-gemini)
- Two database-backed resources for **sessions** and **turns** (schemas below). A third
  **checkpoint** resource is optional but recommended for reliable multi-turn memory.

## Installation

```bash
pnpm add @adminforth/agent @adminforth/mcp @adminforth/completion-adapter-openai-responses
```

## Setup

Setup has three parts: (1) create the storage resources, (2) configure the plugin, and
(3) register both in your AdminForth config. Add the
[MCP plugin](https://adminforth.dev/docs/tutorial/Plugins/mcp/) to the same `globalPlugins`.
If only the agent uses it, `new AdminForthMcpPlugin({ internalOnly: true })` needs no auth
secret table and no `adminPanelOrigin`; to connect other MCP clients too, set it up as its
documentation describes.

### 1. Create the storage resources

The plugin does not create tables for you — you expose ordinary AdminForth resources and
tell the plugin which fields to use. The field **names** are up to you; the mapping in the
plugin options connects them.

<details>
<summary><strong>Sessions resource</strong> (required)</summary>

```ts
import { AdminForthDataTypes, type AdminForthResourceInput } from 'adminforth';
import { randomUUID } from 'crypto';

const sessionsResource: AdminForthResourceInput = {
  dataSource: 'maindb',
  table: 'sessions',
  resourceId: 'sessions',
  label: 'Sessions',
  columns: [
    { name: 'id', primaryKey: true, type: AdminForthDataTypes.STRING, fillOnCreate: () => randomUUID(), showIn: { create: false } },
    { name: 'title', type: AdminForthDataTypes.STRING },
    { name: 'asker_id', type: AdminForthDataTypes.STRING },
    { name: 'created_at', type: AdminForthDataTypes.DATETIME, fillOnCreate: () => new Date().toISOString(), showIn: { create: false } },
  ],
  // Agent-internal data: closed to admin users and MCP clients, the agent works with it directly.
  options: {
    allowedActions: { list: false, show: false, create: false, edit: false, delete: false },
  },
};

export default sessionsResource;
```
</details>

<details>
<summary><strong>Turns resource</strong> (required)</summary>

```ts
import { AdminForthDataTypes, type AdminForthResourceInput } from 'adminforth';
import { randomUUID } from 'crypto';

const turnsResource: AdminForthResourceInput = {
  dataSource: 'maindb',
  table: 'turns',
  resourceId: 'turns',
  label: 'Turns',
  columns: [
    { name: 'id', primaryKey: true, type: AdminForthDataTypes.STRING, fillOnCreate: () => randomUUID(), showIn: { create: false } },
    { name: 'session_id', type: AdminForthDataTypes.STRING },
    { name: 'created_at', type: AdminForthDataTypes.DATETIME, fillOnCreate: () => new Date().toISOString(), showIn: { create: false } },
    { name: 'prompt', type: AdminForthDataTypes.TEXT },
    { name: 'response', type: AdminForthDataTypes.TEXT },
    // Optional: map via turnResource.checkpointIdField. Stores each turn's tip
    // checkpoint id — required for message editing / branching.
    { name: 'checkpoint_id', type: AdminForthDataTypes.STRING },
    // Optional: add a `debug` TEXT column and map it via turnResource.debugField
    // to store per-turn debug traces.
  ],
  // Agent-internal data: closed to admin users and MCP clients, the agent works with it directly.
  options: {
    allowedActions: { list: false, show: false, create: false, edit: false, delete: false },
  },
};

export default turnsResource;
```
</details>

<details>
<summary><strong>Checkpoints resource</strong> (optional — enables persistent memory)</summary>

Without this resource the agent uses an in-memory checkpointer (`MemorySaver`), which is
lost on restart and not shared across instances. For production, add a checkpoint resource.
Rows accumulate over time, so pairing it with an auto-cleanup plugin is recommended.

```ts
import { AdminForthDataTypes, type AdminForthResourceInput } from 'adminforth';

const checkpointsResource: AdminForthResourceInput = {
  dataSource: 'maindb',
  table: 'agent_checkpoints',
  resourceId: 'agent_checkpoints',
  label: 'Agent Checkpoints',
  columns: [
    { name: 'id', primaryKey: true, type: AdminForthDataTypes.STRING },
    { name: 'thread_id', type: AdminForthDataTypes.STRING },
    { name: 'checkpoint_namespace', type: AdminForthDataTypes.STRING },
    { name: 'checkpoint_id', type: AdminForthDataTypes.STRING },
    { name: 'parent_checkpoint_id', type: AdminForthDataTypes.STRING },
    { name: 'row_kind', type: AdminForthDataTypes.STRING },
    { name: 'task_id', type: AdminForthDataTypes.STRING },
    { name: 'sequence', type: AdminForthDataTypes.INTEGER },
    { name: 'created_at', type: AdminForthDataTypes.DATETIME },
    { name: 'checkpoint_payload', type: AdminForthDataTypes.TEXT },
    { name: 'metadata_payload', type: AdminForthDataTypes.TEXT },
    { name: 'writes_payload', type: AdminForthDataTypes.TEXT },
    { name: 'schema_version', type: AdminForthDataTypes.INTEGER },
  ],
  // Agent-internal data: closed to admin users and MCP clients, the agent works with it directly.
  options: {
    allowedActions: { list: false, show: false, create: false, edit: false, delete: false },
  },
};

export default checkpointsResource;
```
</details>

### 2. Configure the plugin

```ts
// globalPlugins.ts
import AdminForthAgent from '@adminforth/agent';
import CompletionAdapterOpenAIResponses from '@adminforth/completion-adapter-openai-responses';

// Reasoning effort is configured on the completion adapter, not on the plugin.
const createCompletionAdapter = (model: string, effort: 'low' | 'medium' | 'high') =>
  new CompletionAdapterOpenAIResponses({
    openAiApiKey: process.env.OPENAI_API_KEY as string,
    model,
    extraRequestBodyParameters: { reasoning: { effort } },
  });

export const globalPlugins = [
  new AdminForthAgent({
    // The first mode is the default. Users can switch modes in the chat UI.
    modes: [
      { name: 'Balanced', completionAdapter: createCompletionAdapter('gpt-6-luna', 'medium') },
      { name: 'Fast', completionAdapter: createCompletionAdapter('gpt-6-luna', 'low') },
      { name: 'Smart Thinking', completionAdapter: createCompletionAdapter('gpt-5.4', 'high') },
    ],
    maxTokens: 10000,

    sessionResource: {
      resourceId: 'sessions',
      idField: 'id',
      titleField: 'title',
      askerIdField: 'asker_id',
      createdAtField: 'created_at',
    },
    turnResource: {
      resourceId: 'turns',
      idField: 'id',
      sessionIdField: 'session_id',
      createdAtField: 'created_at',
      promptField: 'prompt',
      responseField: 'response',
      // Enables message editing / branching (together with checkpointResource below).
      checkpointIdField: 'checkpoint_id',
    },

    // Optional but recommended in production:
    checkpointResource: {
      resourceId: 'agent_checkpoints',
      idField: 'id',
      threadIdField: 'thread_id',
      checkpointNamespaceField: 'checkpoint_namespace',
      checkpointIdField: 'checkpoint_id',
      parentCheckpointIdField: 'parent_checkpoint_id',
      rowKindField: 'row_kind',
      taskIdField: 'task_id',
      sequenceField: 'sequence',
      createdAtField: 'created_at',
      checkpointPayloadField: 'checkpoint_payload',
      metadataPayloadField: 'metadata_payload',
      writesPayloadField: 'writes_payload',
      schemaVersionField: 'schema_version',
    },
  }),
];
```

### 3. Register in your AdminForth config

```ts
import sessionsResource from './resources/agent_resources/sessions.js';
import turnsResource from './resources/agent_resources/turns.js';
import checkpointsResource from './resources/agent_resources/checkpoints.js';
import { globalPlugins } from './globalPlugins.js';

const admin = new AdminForth({
  // ...
  resources: [
    sessionsResource,
    turnsResource,
    checkpointsResource, // only if you configured checkpointResource
    // ...your other resources
  ],
  globalPlugins,
});
```

That's it — a chat panel now appears in the admin UI.

## Configuration reference

| Option | Type | Required | Description |
| --- | --- | --- | --- |
| `modes` | `{ name: string; completionAdapter }[]` | ✅ | Selectable models. The **first** entry is the default mode. Each mode has its own completion adapter. |
| `sessionResource` | `ISessionResource` | ✅ | Field mapping for the sessions resource (see below). |
| `turnResource` | `ITurnResource` | ✅ | Field mapping for the turns resource. |
| `maxTokens` | `number` | — | Max generation tokens per model call. Default `1000`. |
| `maxModelCallsPerTurn` | `number` | — | Max model calls in one reply. The last one runs without tools, so a too-big task ends with a summary of what was done instead of an error. Default `25`. |
| `systemPrompt` | `string` | — | Extra text appended to the built-in agent system prompt. |
| `placeholderMessages` | `({ adminUser, headers }) => string[] \| Promise<string[]>` | — | Example prompts. They appear in turn as the animated hint of the empty input until the user types, and the first three also as buttons under `Try asking` in an empty chat. Resolved once when the chat UI loads. |
| `stickByDefault` | `boolean` | — | Whether the chat panel is docked (sticky) by default. Default `false`. |
| `charts` | `boolean` | — | Whether a `vega-lite` block in an answer renders as a chart in the web chat. When `false`, the agent is not told about charts and such a block shows as code. Chat surfaces such as Telegram render charts on their own. Default `true`. |
| `math` | `boolean` | — | Whether TeX between `$`, `$$`, `\(` or `\[` delimiters renders as a formula in the web chat. Formulas render with KaTeX and bypass the chat sanitizer, so styling commands such as `\color` or `\phantom` in them can hide text. When `false`, such text stays plain text and goes through the sanitizer. Default `true`. |
| `rawHtml` | `boolean` | — | Whether HTML that the model writes in an answer renders as HTML in the web chat. Message HTML can hide text that is still copied with a selection, for example inside `<svg>` or `<font>`. When `false`, HTML tags and comments in an answer show as text, except a bare `<br>`, `<br/>` or `<br />` without attributes, which still breaks the line, for example inside a table cell. Markdown formatting, code blocks, formulas and charts are not affected, and the chat sanitizer applies either way. Default `true`. |
| `chatSanitize` | `{ forbidTags?: string[]; forbidAttributes?: string[]; allowedUrlPattern?: RegExp }` | — | Makes the sanitizer of chat messages stricter, on top of the plugin's own rules, which it cannot loosen. It applies to the HTML of a message, not to the formulas, code blocks and charts the plugin renders itself, except that a click on a chart opens only a URL `allowedUrlPattern` allows. `forbidTags` and `forbidAttributes` are removed from messages, e.g. `forbidAttributes: ['style', 'class']` so that message HTML cannot style itself. With `allowedUrlPattern`, a URL in a link, an image or another URL attribute is removed unless it resolves to this origin and its path, query and fragment match, e.g. `/^\/admin\/[^?]*$/` for admin pages without a query. |
| `checkpointResource` | `ICheckpointResource` | — | Field mapping enabling the persistent LangGraph checkpointer. Falls back to in-memory `MemorySaver` when omitted. |
| `audioAdapter` | `AudioAdapter` | — | Enables voice input/output (speech-to-text and text-to-speech). |
| `chatSurfaceAdapters` | `ChatSurfaceAdapter[]` | — | External chat surfaces (e.g. Telegram) served via webhooks. |
| `baseTools` | `string[] \| (name, { adminUser }) => boolean` | — | The always available tools the model may use (see [Tools & skills](#tools--skills)). All by default. |
| `chatExternalIdentityResource` | `object` | — | Maps external chat identities (provider + external user id) to admin users. Required for chat surfaces. |

### `sessionResource` fields

`resourceId`, `idField`, `titleField`, `askerIdField`, `createdAtField`.

> `turnsField` is **deprecated** and ignored — session turns are looked up through
> `turnResource.sessionIdField`. It still type-checks for backward compatibility and will be
> removed in a future major version.

### `turnResource` fields

`resourceId`, `idField`, `sessionIdField`, `createdAtField`, `promptField`, `responseField`,
plus two optional ones:

| Field | Effect |
| --- | --- |
| `debugField` | Per-turn debug traces are written to this column. |
| `checkpointIdField` | Each successful turn's tip checkpoint id is stored, which is what **message editing / branching** forks from. Editing needs this *and* `checkpointResource`; without both, the chat UI hides the edit action and `POST /agent/edit` rejects the request. |

> **Reasoning effort** is set on the completion adapter (e.g.
> `extraRequestBodyParameters: { reasoning: { effort } }`), not on the plugin.

## Tools & skills

The agent has no tools of its own for your data: it is an MCP client of the
[`@adminforth/mcp`](https://adminforth.dev/docs/tutorial/Plugins/mcp/) server, connected in
process for each turn as the user who sends the message. The MCP server runs AdminForth's API
handlers, so per-resource permissions, hooks and validation are enforced, and it shows only the
resources the user may list or show.

To keep the model focused, tools are disclosed progressively:

- Always available: the MCP tools `get_resources_list`, `get_resource`, `fetch_skill` and, with
  two-factor authentication set up, `wait_for_confirmation`; and the agent's own
  `get_user_location`, `navigate_user` and `fetch_tool_schema`. The `baseTools` option narrows
  this set, for example `baseTools: (name) => name !== 'navigate_user'` keeps the chat from opening
  pages by itself.
- Every other MCP tool is named, with the first sentence of its description, in the
  description of `fetch_tool_schema`, the way MCP clients that load tool schemas on demand
  list them. The agent loads a tool with `fetch_tool_schema` before its first call, and a
  **skill** loaded with `fetch_skill` tells it which tools a task needs.

Skills come from the MCP server: its built-in `fetch-data`, `analyze-data` and `mutate-data`, plus
every `skills/<skill-name>/SKILL.md` in your custom components dir and in other plugins. The
agent's own system prompt adds the rules of this chat and the guide for Vega-Lite charts.

Datetimes in `get_resource_data` results come in the user's time zone, which the chat UI sends
with every message.

## Charts

A `vega-lite` block in an answer renders as a chart. A spec is a program the model wrote, so each chart runs in its own
sandboxed iframe: an opaque origin without the admin's cookies or access to the page, and a Content-Security-Policy
that allows no network requests. The chat sends the frame the spec, the theme colors and the page fonts, and shows
the chart's tooltip and follows its mark links on the frame's behalf (links of this origin only, and only those
`chatSanitize.allowedUrlPattern` allows).

- Data has to be inline (`data.values`), which is what the agent is told to do; a `data.url` does not load, and
  tooltips show no images.
- Chart text uses the page fonts the chat finds in same-origin stylesheets; a font from a stylesheet of another
  origin (a CDN) falls back to the next font in the stack.
- The chat inlines the frame script, so the frame makes no request, and `Cross-Origin-Resource-Policy` or
  `Cross-Origin-Embedder-Policy` headers do not affect charts. The page's Content-Security-Policy applies inside the
  frame: a `script-src` without `'unsafe-inline'`, or with hashes or nonces, has to list the script's hash,
  `CHART_FRAME_RUNTIME_HASH` in `custom/markdown/chartFrameRuntime.ts`. It changes with each runtime build, and the
  console prints it when a chart does not start.
- Without `style-src 'unsafe-inline'` charts render with a small margin and the tooltip is not placed at the cursor.
  `frame-src`, `child-src`, `X-Frame-Options` and `frame-ancestors` do not affect charts.
- `charts: false` turns charts off.

## Human-in-the-loop approvals

Tools whose endpoint does not set `agent.onlyReadsData`, which the MCP server marks with
`destructiveHint`, trigger an approval interrupt: generation pauses and the UI shows an
approve/reject prompt. The client resolves it via `POST /agent/approval`, and the run resumes
(or, on reject, the model is told the action was declined).

The answer carries the `interruptId` of the shown prompt. When the same chat is open in several
tabs, only the first answer counts: a later one gets an error and never approves another action.
Turns of one session run one after another, within one process of the app.

The prompt names the resource and columns by their labels and lists every value the tool
would write; for `update_record` each field shows its current value next to the new one, if the
user may see the record. Values of `masked` and `backendOnly` columns are never shown.

Where the pending approval lives depends on your setup: with `checkpointResource` configured
the LangGraph checkpoint is authoritative, so a resume survives a restart and works across
instances; with the in-memory fallback the state is held per process instance.

Actions that need a two-factor verification run after the user confirms them on the MCP
confirmation page of the admin panel: the agent shows the link and waits with
`wait_for_confirmation`.

## Voice

Provide an `audioAdapter` (e.g. [`@adminforth/audio-adapter-openai`](https://www.npmjs.com/package/@adminforth/audio-adapter-openai))
to enable the microphone button. Audio is transcribed to text, answered by the agent, and
(optionally) synthesized back to speech and streamed to the client. Client-side voice
activity detection is loaded automatically.

## External chat surfaces (e.g. Telegram)

Pass `chatSurfaceAdapters` (e.g. [`@adminforth/chat-surface-adapter-telegram`](https://www.npmjs.com/package/@adminforth/chat-surface-adapter-telegram))
to expose the agent over a webhook at `POST /agent/surface/<adapter-name>/webhook`.
Incoming users are resolved to admin users through `chatExternalIdentityResource`
(pairs nicely with an OAuth adapter such as `@adminforth/oauth-adapter-telegram`), and
unauthorized accounts are rejected.

## HTTP endpoints

All routes are registered under your AdminForth API base path.

| Method & path | Purpose |
| --- | --- |
| `POST /agent/response` | Send a message; streams the answer over SSE. |
| `POST /agent/edit` | Edit a previous message: forks from its turn's checkpoint, truncates later turns, regenerates. |
| `POST /agent/approval` | Approve/reject the pending human-in-the-loop tool call with the given `interruptId`. |
| `POST /agent/steer` | Buffer a mid-turn instruction; folded into the running turn before the next model call. |
| `POST /agent/attachment-upload-url` | Get a signed URL to upload an image to attach to a message. |
| `POST /agent/speech-response` | Multipart audio upload; streams transcript + answer (+ audio). |
| `POST /agent/get-placeholder-messages` | Placeholder prompts for the chat textarea. |
| `POST /agent/get-sessions` | List chat sessions. |
| `POST /agent/get-session-info` | Fetch a session's turns. |
| `POST /agent/create-session` | Create a new session. |
| `POST /agent/rename-session` | Rename a session. |
| `POST /agent/delete-session` | Delete a session and its turns. |
| `POST /agent/add-system-message-to-turns` | Append a system message turn. |
| `POST /agent/append-steer-to-turn` | Persist a steer into the running turn's stored prompt. |
| `POST /agent/surface/<name>/webhook` | Inbound webhook for an external chat surface. |

The `/agent/response`, `/agent/edit` and `/agent/approval` streams use the Vercel AI UI
message stream format (`x-vercel-ai-ui-message-stream: v1`); the frontend consumes them
directly. `/agent/speech-response` uses the plugin's own bare event names instead.

## Contributing / tests

This package is developed inside the [AdminForth monorepo](https://github.com/devforth/adminforth).
The plugin carries its own self-contained Jest suite in [tests/](tests/) — run it from the
plugin root:

```bash
pnpm install
pnpm test
```

A couple of integration-level agent tests (`adminforth_agent_*.test.ts`) still live in the
monorepo's `tests/jest_tests/` and run from that directory.

The chart frame script in `custom/public/chart-frame/` is built from `chart-frame/runtime.ts`
with vega, vega-lite and vega-embed. After changing the runtime or the vega versions, rebuild it:

```bash
pnpm run build:chart-frame
```

## About AdminForth

AdminForth is an open-source, agent-first admin framework for building robust admin panels
and back-office applications faster.

## Related links

- [AdminForth website](https://adminforth.dev)
- [Agent plugin docs](https://adminforth.dev/docs/tutorial/Plugins/agent/)
- [npm package](https://www.npmjs.com/package/@adminforth/agent)
- [More AdminForth plugins](https://adminforth.dev/docs/tutorial/ListOfPlugins/)
- [Built by DevForth](https://devforth.io)

## License

MIT

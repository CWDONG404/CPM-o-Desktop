# Runtime architecture

[Product manual](./user-guide.md) · [Configuration reference](config-reference.md) · [Developer index](index.md)

## 1. Data flow

![Foreground, background and asynchronous message bus](figures/cpmo-harness-main.svg)

The desktop shell supervises a local Node process. The browser uses the same HTTP and WebSocket interfaces as the desktop WebView. [Core](../packages/core/src/) runs Cordis plugins; [protocol](../packages/protocol/src/) defines the messages shared with the clients.

## 2. Foreground

The [interaction bridge](../packages/core/src/plugins/interaction-bridge/) streams audio and optional video, handles interruptions and forwards lightweight tool calls. Long operations must not block audio input. [Transcription](asr.md) runs separately.

### 2.5 Wire dialects

[Codecs](../packages/core/src/plugins/o5-adapter/wire-dialect.ts) translate provider frames into internal events. For MiniCPM-o, semantic-v3, v4 and v5 support tool calling. With tool calling enabled, v4 and v5 also support standalone text events. In v5, the media mode is fixed per connection: an audio unit has no video frame and an omni unit has exactly one. GPT-Live maps delegation to a provider event; MOSS Live and realtime-plain do not offer the foreground tool surface.

## 3. Background

The [task model](../packages/core/src/plugins/brain/) plans and executes work, requests approval or clarification and returns a short spoken summary. The UI retains tool details and artifacts. Independent tools can run in parallel; a child task reports to its parent. The [coding interface](coding-front-door.md) can use a local agent instead of the standard task loop.

### Delegation

Use `delegate_task({ "message": "…" })` for a new request, follow-up, clarification, progress query or cancellation. The router selects the task and intent. A query with only `task_id` is a legacy compatibility form. The coding interface can additionally expose an optional `agent` parameter.

| Action | Effect |
| --- | --- |
| Ask for progress | Return a summary based on the task state. A pending question may be repeated. |
| Ask to cancel | A recognized cancellation interrupts the task. If routed as a follow-up, it takes effect only when the task reads it. |
| Press Stop | `POST /api/v1/delegations/{id}/stop` interrupts the selected task directly. The state moves from `cancelling` to `cancelled` as execution stops. |

Scheduled jobs can start tasks without an open voice session. For speech outside an open tool call, the bridge needs a supported standalone channel with the appropriate switch enabled. Never invent a tool call ID to deliver a notification.

## 4. RuleGate

The rule gate filters incoming events, handles local triggers such as wake words, and evaluates automation rules. Optional face recognition requires [separately obtained weights](../THIRD-PARTY.md#2-face-recognition-weights-are-not-distributed).

## 5. AgentBus

The [message bus](../packages/core/src/services/agent-bus.ts) separates the real-time audio loop from task execution. Keep task IDs stable across updates; a voice model call ID is meaningful only on its originating connection.

## 6. Shared services

Background tools use plugin services for tasks, schedules, notes, memory, search and configuration. Treat a disabled service as unavailable and propagate its status to the caller.

## 7. Memory

Long-term memory stores compact profile information and summaries in SQLite. [Foreground memory](foreground-memory.md) maintains a separate timeline and carries a bounded selection of events into a new connection.

## 8. Search

Keyword and vector retrieval can be combined. Missing embeddings do not prevent keyword matches. Configuring a remote embedding provider sends text to that provider.

## 9. Tools

Plugins register capabilities at startup. For dynamic tools, start with [echo-demo](../tools/dynamic/echo-demo/) and the [tool guide](./user-guide.md). Registration, approval and visibility on a particular tool surface are separate decisions.

### 9.5 Executors

Local tools and [CLI agents](sub-agents.md) run with the user's privileges. Approval rules and worktrees are not operating-system sandboxes. See the [security policy](../SECURITY.md).

## 10. Source layout

See [Contributing](../CONTRIBUTING.md#repository-layout) for package ownership and build order.

### 10.5 Configuration

Declare fields, defaults and UI hints in the owning plugin. Rebuild core and generate the [configuration reference](config-reference.md) after changing them. File overrides take precedence over values in SQLite.

## 11. Web clients

[Admin web](../apps/admin-web/) and [Coding web](../apps/coding-web/) use the [local server](../packages/admin-server/src/). Shared payloads belong in the protocol package.

### 11.6 Canvases

Custom canvases run in sandboxed frames. Keep generated documents separate from the application origin and validate messages crossing the frame boundary.

## 12. Deployment

Run the web clients from source or [package the desktop application](../desktop/README.md). Use the [evaluation bridge](eval-bridge.md) to feed an external audio stream through the same runtime.

### 12.5 Metrics

Track time to first audio separately from routing, inference, tool execution and result delivery. A single end-to-end number cannot locate stalls.

### Diagnostics

| Symptom | Check first |
| --- | --- |
| No session or voice response | Microphone input, interaction and fork plugins, then the voice endpoint and dialect. |
| Audio works but no transcript | ASR status, model availability and recording segments. |
| Speech works but tools do not | Tool support, task model endpoint, plugin state and pending approvals. |
| No proactive speech | Standalone channel support and configuration. Inspect task status separately. |

Use the [diagnostics guide](./user-guide.md) to inspect the pipeline. Reproduce configuration changes with `bash scripts/dev-isolated.sh`.

### 12.6 Persistence and replay

SQLite stores task events and transcripts. A spoken turn can span several audio segments or be split by a user interruption. Preserve the distinction between time of speech and time of transcription when replaying events.

### 12.8 Session rotation

When enabled, rotation uses reported context usage or an estimate. The bridge transfers memory and outstanding task state before switching connections. See [handoff behavior](foreground-memory.md).

## 14. Red lines

1. Keep the audio clock running, including silence.
2. Gate in-flight units only on protocols that send acknowledgements.
3. Record special tokens without turning them into control commands.
4. Keep tool backfills within the 2,048-byte budget.
5. Assemble structured result cards from tool output on the server.
6. Keep foreground status messages brief enough to speak.
7. Transform events in place; do not recursively dispatch the same event.
8. Match replies to open calls. Gate standalone messages on protocol support.
9. Close each foreground call exactly once, including on cancellation.
10. Keep the delegation schema stable across routing decisions. Document surface-specific extensions.
11. Keep timestamps and session-specific state outside reusable prompt prefixes.
12. Use test doubles only in tests. Report unavailable capabilities to the caller.

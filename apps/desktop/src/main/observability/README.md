# Agent Developer Tools / Observability

一套本地运行的 Agent 执行轨迹采集、持久化、查询与可视化系统。右侧栏「开发者工具」面板（`host:devtools`）消费它。

## 架构与数据流

```
pi AgentSession (packages/sdk-wrapper)
  └─ chat.ts hooks: onPromptSubmitted / onSessionEvent / onRunSettled
        │  (plain data; throwing hook is swallowed)
        ▼
apps/desktop/src/main/observability/
  TraceManager (trace-manager.ts)
    ├─ maps runtime events → Trace / Span / Event / ContextSnapshot / ToolExecution / UsageRecord
    ├─ coalesces live pushes (100ms) → IPC broadcast
    └─ ObservabilityStore (store.ts)
         ├─ <userData>/observability/settings.json
         └─ <userData>/observability/traces/<traceId>.json (atomic, throttled writes)
        │
        ▼
  ObservabilityService (service.ts) ── registerObservabilityIpc (ipc.ts)
        │  whitelisted IPC channels, sender validated (hostWindowOf)
        ▼
  preload: electronAPI.observability.* + push event subscriptions
        │
        ▼
  packages/ui/src/components/devtools/ (host panel host:devtools)
    DeveloperTools.tsx  — header / session follow / tabs / live merge
    TrajectoryView.tsx  — colored timeline, virtualized event list, span graph,
                          replay controls, bottom usage bar
    SpanDetail.tsx      — per-type inspector (LLM / Tool / Context / Retry / Compaction / Event)
    ContextViewer.tsx   — system prompt / messages / tools / request parameters / context diff
    TraceExplorer / Overview / EventTimeline / ToolInspector / LlmInspector / Settings
```

## Runtime hook points

| Hook | Where | Purpose |
| --- | --- | --- |
| `onPromptSubmitted` | `packages/sdk-wrapper/src/adapters/chat.ts` before `session.prompt` / `promptPluginTurn` / `steer` / `followUp` | Open a Trace at submit time; queued steer/follow-up while a run is active is recorded as `context.changed (input-queued)` on the same trace. |
| `onSessionEvent` | subscription installed once per cached `AgentSession` in `getOrCreateAgentSession` | Forwards raw pi events. On assistant `message_start` the adapter captures a plain-data context snapshot via `session.sessionManager.buildSessionContext()`, `session.systemPrompt`, `session.getAllTools()`, `session.model`, `session.thinkingLevel`, `session.getContextUsage()`. |
| `onModelRequestStart` / `onModelHttpCapture` | `packages/sdk-wrapper/src/adapters/chat.ts` patched `ModelRuntime.streamSimple` | Bind each model request to its Trace LLM span and attach the raw HTTP exchange (`span.http`). |
| `onRunSettled` | existing run-settled hook in `main/index.ts` | Fallback terminal signal (abort/error paths that retire the session before `agent_settled`). |

## Event mapping

| pi AgentSession event | Normalized observability output |
| --- | --- |
| prompt submission / `agent_start` | Trace (`running`), root `agent` span, `trace.started`, `agent.started` |
| `turn_start` | `turn` span, `turn.started` |
| assistant `message_start` + snapshot | `llm` span (running), `context` span, `ContextSnapshot` (`captureLevel: 'pre-request'`, `source: 'pi-session'`), `context.captured` |
| `message_update` (`assistantMessageEvent`) | streaming metadata only (char counts, block timings, TTFT); one `llm.streaming` event per request; deltas are never persisted per chunk |
| assistant `message_end` | finalize `llm` span (duration prefers message `durationMs`; else measured), usage/cost record, `llm.completed` / `llm.failed`, `error.occurred` |
| user `message_end` | `context.changed` (`change: 'user_message'`) |
| `tool_execution_start` | `tool` span + `ToolExecution` (input, args preview), `tool.started` |
| `tool_execution_update` | streaming metadata only (output chars) |
| `tool_execution_end` | finalize `tool` span + `ToolExecution` (duration prefers `event.durationMs`), `tool.completed` / `tool.failed`, `error.occurred`; lifts `result.details` telemetry into span/execution metadata (see below) |
| `turn_end` | finalize `turn` span, `turn.completed` |
| `auto_retry_start` / `auto_retry_end` | `retry` span, `retry.started` / `retry.completed`, `error.occurred` on failure |
| `compaction_start` / `compaction_end` | `compaction` span, `compaction.started` / `compaction.completed`, `context.changed (compaction)` |
| `agent_settled` | finalize open spans, Trace (`completed` / `cancelled` / `failed`), `agent.completed`, `trace.completed` / `trace.failed` |

## Honesty / data semantics

- **Tool telemetry**: a tool result's `details` may carry two host-read keys. The tool-contract gate writes `details.__contract` (truncated / imagesDropped / outputChars); plugins may write `details.observability` (whitelisted `browser` fields — site, tabId, authKind, truncated, injected note ids/counts, recipe hints/replay, step counts, observe counts — plus `ops: [{name, ms, at?, meta?}]` sub-steps). `TraceManager.onToolEnd` copies only those whitelisted scalars/short ids into the tool span and `ToolExecution` metadata — never page text or input values — and turns `ops` into `custom` child spans under the tool span (the span graph and tool detail panel show them). `outputTokensEst` is a CJK-aware character heuristic (`tokens.ts`), labelled `est` everywhere; `trace.toolOutputTokensEst` and the usage stats' totals sum it without mixing into provider-reported token totals.

- Cost: `usage.actualCost` only when `usage.cost.totalFromProvider === true`; otherwise the value is `estimatedCost` with `usageSource: 'catalog-estimate'`. Trace `costSource` is `provider-reported`, `catalog-estimate`, `mixed` or `unavailable`.
- Context snapshots are `pre-request` (resolved PiWork session context). In addition, the chat adapter wraps `ModelRuntime.streamSimple` to inject a capturing `fetch` per model request, recording the **actual HTTP-layer exchange**: method, redacted URL/query, request headers/body, response status/headers and raw response body (including SSE) in `span.http`. Retries appear as multiple `attempts`. Providers that do not use an interceptable fetch (e.g. WebSocket transports) fall back to `capturedVia: 'payload'` with the provider payload + status/headers only. Bodies are capped at 1 MB per attempt; headers/query secrets are always masked; bodies follow `savePromptPayloads` / `redactSecrets`.
- Durations use provider-reported monotonic `durationMs` when present, otherwise in-process monotonic measurement; running spans show start markers and never a fabricated duration.
- TTFT is measured from the request start (assistant message `timestamp`) to the first non-empty token delta (`text_delta` / `thinking_delta` / `toolcall_delta`). Block-start events are not tokens; non-streaming or delta-less responses report TTFT as unavailable (`—`).
- Streaming deltas are summarized into char counts / block timings; raw token chunks are never written to disk.
- Missing data remains `undefined`/`null`; the UI renders `—`.

## Storage

- Directory: `<userData>/observability/` (follows PiWork's configurable storage location).
- `settings.json`: `enabled`, `savePromptPayloads`, `saveToolPayloads`, `redactSecrets`, `retentionDays` (0 = forever), `maxTraces`.
- `traces/<traceId>.json`: self-contained `ObservabilityTraceDetail` (trace, spans, events, contextSnapshots, toolExecutions, usage).
- Writes are throttled (400 ms) and atomic (`*.tmp` + rename); settle forces an immediate flush. A generation guard + awaited write chain ensure `clearTraceData` / `removeTrace` cannot be undone by an in-flight flush.
- On startup, any `running` trace left by a previous process is repaired to `failed` (`metadata.recoveredFromInterruption = true`); retention/max-traces pruning runs on startup and after each settle.
- Context snapshots record only the tools in `getActiveToolNames()` (the set declared to the model), not every configured tool.
- Payload limits: strings truncated, arrays capped, base64 image data replaced by metadata, secret-shaped fields/text masked when redaction is enabled (including error messages on LLM/retry spans and captured HTTP headers/bodies). HTTP bodies are capped at 1 MB per request/response attempt with `bodyTruncated` flagged. `savePromptPayloads=false` keeps structure/counts only; `saveToolPayloads=false` keeps names/durations/status only.

## Quality signals (chain self-check + evaluation)

- **链路自检** (`integrity.ts`, deterministic, no AI): computed at trace finalize and backfilled on load. Checks span tree (missing parents, cycles, cross-trace links, child/parent time bounds), finished traces with running spans/tools, token/cost totals against usage records, LLM spans (context snapshot exists, usage present, model tool calls have tool spans), tool span/execution pairing and status, and raw HTTP consistency (capture mode, model, OpenAI message/tool counts vs snapshot, HTTP status vs span status, body truncation, response usage vs recorded totals). Results live in `trace.integrity`; session-wide views aggregate issues from every run.
- **AI 评估 + 人工反馈** (`evaluation.ts`): `evaluateTrace` builds a compact evidence prompt (user request, final answer, stats, tools, LLM summary, integrity issues) and calls the configured default main-process text model (`TraceEvaluatorClient`), requesting strict JSON scores (0–5) for task completion / correctness / tool use / clarity. Results live in `trace.evaluation.ai`; human thumbs and notes live in `trace.evaluation.human`. Feedback and evaluation never overwrite each other. Requires `savePromptPayloads` (otherwise evaluation is rejected) and network access to the configured judge model.
- UI: `TraceAssessment.tsx` strip at the top of the trajectory view (expandable integrity issues and AI details), History columns 自检/评估, and Overview quality cards.

## IPC (renderer cannot touch storage)

Whitelisted invoke channels under `pi:observability:*`: `get-traces`, `get-trace-detail`, `get-trace-spans`, `get-trace-events`, `get-context-snapshots`, `get-context-snapshot-detail`, `get-context-diff`, `get-tool-execution-detail`, `get-usage-stats`, `get-session-traces`, `search-events`, `export-trace`, `clear-trace-data`, `get-settings`, `update-settings`, `get-tool-query`, `get-llm-query`, `evaluate-trace`, `set-trace-feedback`.
Push broadcasts: `pi:observability:event`, `:trace-updated`, `:span-updated`, `:usage-updated` (batched every 100 ms, span/trace updates coalesced).
Every handler rejects non-shell senders (`hostWindowOf`) and normalizes/validates parameters; no SQL or filesystem path is accepted from the renderer.

## UI

Right column → `+` picker → 「开发者工具」(host panel, `keepAlive: 'always'`, follows the active session by default).
Tabs: 轨迹 / 历史 / 概览 / 事件 / 工具 / 模型 / 设置.
Trajectory: defaults to **全部（当前会话）** — all runs of the active conversation merged chronologically (`getSessionTrajectory`), with per-run 「轮次 #N」 headers and collapse; the selector can still focus one individual Trace (e.g. from 历史). Includes a colored timeline (zoom, click-to-select, LLM bars split into TTFT + decode segments, 「实际时间 / 压缩空档」 projection for long gaps between runs), virtualized event list (type filter, search, collapse, copy, keyboard row selection, optional tail-follow), span graph (SVG hierarchical layout; selection syncs timeline/list/detail), replay (play/pause/speed/step/restart-at-end/exit; steps move between trajectory records, manual selection pauses for inspection, and session mode skips idle gaps between runs), detail panel (mounts only while a record is selected and can be closed independently during replay; playback keeps its current-record highlight), and a bottom status bar with session-wide or per-trace totals. The top `TraceAssessment` strip shows 链路自检 and, for single traces, AI 评估 / 人工反馈. Context diff in session mode compares against the previous snapshot of the same conversation across run boundaries. LLM detail ends with a Postman-style 「原始 HTTP 请求 / 响应」 card (basic call info + collapsible request/response headers and bodies, copy URL / cURL / headers / body, Pretty-Raw switch, line numbers, JSON/SSE syntax highlighting, wrap toggle, progressive line rendering). SSE response bodies default to 「完整响应」: the stream is merged back into the non-streaming response object (`sse-response.ts`: Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, Google Generative AI) with 「SSE」 (event-expanded stream) and 「Raw」 still available. The detail pane width is draggable. On 历史, the 「从 / 到」 date filters use the themed calendar picker (`DatePicker.tsx`: month/year jump views, in-range tint, 今天 / 清除 actions) and auto-drop the opposite bound when the range is reversed.

## Known limitations

- Streaming token deltas are not stored, only per-block timings and char counts (intentional).
- Context snapshots are still `pre-request`; provider HTTP wire data lives separately in the LLM span's `http` capture (fetch-capable providers only). WebSocket / non-fetch transports record payload and status headers without a raw response body.
- Tool/history view aggregates scan in-memory trace documents (fine for the current trace scale; a SQLite/index layer is the next step if history grows large).
- The session-wide trajectory shows the most recent 100 runs; `truncated` is flagged and the UI marks 「仅最近」. Older runs remain queryable from 历史 and are not deleted.
- Graph view renders spans only (not message-level events); very large traces rely on filters.
- Legacy sessions recorded before this feature have no traces until they run again.
- AI 评估 depends on the configured judge model and network access; it evaluates the saved final answer and evidence, not hidden reasoning. Traces with `savePromptPayloads=false` cannot be evaluated. Session-wide trajectory mode aggregates self-check only; evaluation and feedback are per single Trace.

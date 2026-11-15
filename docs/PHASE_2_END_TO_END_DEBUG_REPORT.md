# ThinkRoom AI Phase 2 — End-to-End Debug Report

Date: 2026-11-15  
Verdict: **ROOT CAUSE FOUND AND FIXED**

## Executive summary

The two QA messages were accepted by the HTTP API and persisted correctly, but no durable AI-processing state was created afterward. The configured database contains all three submitted copies of the QA messages, yet the room has no screening rows, AI cursor, provider-attempt budget, extraction event, or task. Both exact messages classify as relevant locally.

The persistent failure was a durability gap between message commit and AI processing: `AIWorker.enqueueMessage()` used only an in-memory eight-second timer, and server startup did not recover rooms whose persisted messages were beyond their durable screening cursor. A process interruption, an exhausted transient retry, or a deployment between the HTTP `201` and timer execution could therefore strand messages indefinitely. Historical logs are unavailable, so the original interruption mechanism cannot be distinguished, but the database proves that execution never reached durable screening/provider stages and that no recovery path existed.

The repair adds a bounded startup recovery scan that feeds pending rooms back through the existing enqueue method. It preserves the eight-second debounce, relevance filtering, incremental cursors, advisory locking, provider-attempt budget, evidence validation, and idempotency ledger.

## Evidence from the configured QA database

Read-only, parameterized inspection found the following in room `ThinkRoom Phase 2 QA`:

| Evidence | Result |
| --- | --- |
| “homepage” commitment | Persisted twice, with distinct UUIDs |
| “database migration” commitment | Persisted once |
| Sender | Same authenticated user ID; corresponding `users` row exists |
| Persona exclusion | `ai_excluded_from_extraction = false` for all three rows |
| Local relevance classification | Both exact messages are relevant with score `1.0` |
| `room_ai_cursors` | 0 rows |
| `message_ai_screening` | 0 rows |
| `ai_provider_attempt_budgets` | 0 rows |
| `ai_extraction_events` | 0 rows |
| `tasks` | 0 rows |

The latest persisted message is still returned by the recovery predicate. The database contains the expected Phase 2 schema objects and relevant columns; no migration was applied or data mutated during this investigation.

This locates the failure after message persistence but before the first durable worker side effect. It also rules out authentication, persona exclusion, relevance classification, extraction validation, task persistence, Socket.IO delivery, and UI rendering as the cause of the existing zero-task state: those later stages were never reached.

## Actual pipeline trace

The normal pipeline is:

1. The chat page sends `POST /api/messages`.
2. Authentication supplies the authoritative user ID.
3. `messageController.createMessage` validates and inserts the message, including the persona-exclusion flag.
4. The controller broadcasts `receive_message` and calls `AIWorker.enqueueMessage` for a newly inserted, non-persona message.
5. The client also emits `send_message`; the worker’s message-ID suppression prevents this second path from resetting the debounce.
6. After eight seconds, the worker obtains its room lock, reads the compound analyzed/screened cursor, and loads authoritative messages from PostgreSQL in `(created_at, id)` order.
7. The local relevance service screens the burst. Ordinary-only bursts advance the screening cursor without calling Groq; relevant bursts include bounded prior context.
8. The provider budget is reserved, Groq is called, and the response is parsed and schema-validated.
9. Evidence, authenticated assignment, deadline, confidence, and event-ledger checks run before task persistence.
10. Task/source/event/screening/cursor writes commit in one transaction.
11. Only after commit does the server emit `task_created` or `task_updated`.
12. The task store upserts the event, and the task workspace renders it. A fresh workspace load also requests persisted tasks through `get_tasks`.

After this repair, server startup scans for at most 1,000 rooms with unexcluded messages beyond their screened/analyzed watermark and schedules each through step 4. The scan selects only IDs and never message text.

## Root cause and repair

### Root cause

The enqueue trigger was ephemeral while the message and cursor were durable. There was no startup reconciliation from persisted messages to the worker. Once the in-memory timer/retry was lost, the room remained idle until another message happened to arrive.

### Minimal repair

- Added `AIWorker.recoverPendingRooms(io)` with the same compound timestamp/UUID cursor semantics used by incremental processing.
- Invoked recovery after database and Socket.IO initialization and before listening for traffic.
- Reused `enqueueMessage`, retaining the existing eight-second debounce rather than bypassing it.
- Kept recovery bounded and non-fatal: startup continues if the scan fails, with a structured failure event.
- Added safe stage logs containing identifiers, counts, and error type/code—but no message bodies, prompts, provider responses, tokens, or secrets.
- Replaced deprecated fallback model `qwen/qwen3.6-27b` with `qwen/qwen3.8-27b`. Groq lists the former as decommissioned and the latter as its successor: <https://console.groq.com/docs/deprecations>.

## Files changed for this repair

- `server/services/ai/AIWorker.ts` — durable startup recovery, stage observability, and current fallback model.
- `server/index.ts` — runs recovery during startup.
- `server/controllers/messageController.ts` — safe persistence/enqueue logs and removal of full request-body logging.
- `server/controllers/socketController.ts` — safe enqueue log without sender content.
- `server/test-message-relevance.ts` — exact QA conversation, recovery/debounce, distinct-task, source-attribution, and idempotency coverage.

No migration, schema, prompt contract, task model, or frontend behavior was changed for this repair.

## Verification performed

- Server TypeScript check: passed.
- Relevance/pipeline tests: **25/25 passed**.
- Phase 2 extraction tests: **21/21 passed**.
- Legacy local prefilter examples: passed, including ordinary-chat rejection.
- Exact deterministic worker scenario: the two commitments produced two distinct pending tasks with their correct source messages; replay produced no duplicates.
- Startup recovery test: pending rooms are re-enqueued, retain an exact 8,000 ms debounce, use the screened watermark, and do not select message text.

The repository-wide frontend TypeScript check is not clean because `lucide-react` lacks a declaration for `src/components/chat/ChatInput.tsx`. This is outside the AI pipeline repair and was not modified.

Live provider scripts were intentionally not run against the configured database: they incur paid provider traffic and mutate shared QA state. The Groq credential value was never printed or logged. Consequently, the deterministic provider boundary is verified, while a live key/model response and browser rendering remain explicit local acceptance steps.

## Safe observability events

Expected successful recovery path:

`AI_RECOVERY_SCAN_STARTED` → `AI_RECOVERY_SCAN_COMPLETED` → `MESSAGE_QUEUED` → `AI_PIPELINE_STARTED` → relevance/provider stages → `AI_EXTRACTION_VALIDATED` → `TASK_CREATED` → `CURSOR_ADVANCED`

Failure events identify the boundary without sensitive payloads:

- `AI_RECOVERY_SCAN_FAILED`
- `AI_PIPELINE_FAILED`
- `TASK_PERSISTENCE_FAILED`
- `AI_RETRY_SCHEDULED`
- `AI_RETRY_EXHAUSTED`

## Local acceptance procedure

1. Start the repaired backend against the configured database.
2. Confirm recovery reports one pending QA room, followed by `MESSAGE_QUEUED`.
3. Wait at least eight seconds and confirm the successful stage sequence above.
4. Open or refresh the QA room’s Tasks workspace. It should load persisted tasks even if the browser missed the original socket event.
5. Confirm two semantic tasks: implement the user-profile homepage by Friday, and prepare the database migration before Monday morning. The duplicate homepage message must not create a duplicate task.
6. Confirm each task has one or more rows in `workspace_item_sources`, the extraction ledger is accepted, and both screened/analyzed cursor fields have advanced.

If the live run fails, the new stage log now distinguishes recovery, provider, validation, persistence, and cursor failures. An invalid Groq key or provider outage should leave the cursor behind the messages so a later retry/restart can recover them; it must not create a false successful cursor advance.

## Remaining risks and follow-up

- The precise historical event that lost the timer cannot be reconstructed without retained server logs. The durable architectural gap and its stranded database result are verified.
- Recovery is startup-based rather than a continuously scheduled outbox consumer. This is a minimal repair; a future durable jobs/outbox table could provide stronger liveness without changing extraction semantics.
- A live Groq call and browser-visible acceptance run are still required in the target environment to validate credentials, network access, and deployment configuration.
- The 1,000-room startup bound is deliberately conservative. A heavily backlogged installation would need paginated recovery or an outbox worker.

## PostgreSQL timestamp/interval correction — 2026-11-15

### Exact faulty query

The worker failed in the ordinary-message reconsideration query inside `AIWorker.processBurst()`:

```sql
AND m.created_at >= $2 - INTERVAL '24 hours'
AND (m.created_at < $2 OR (m.created_at = $2 AND m.id < $3))
```

`messages.created_at` is `TIMESTAMPTZ`, while PostgreSQL initially sees a prepared-statement parameter such as `$2` as `unknown`. In `$2 - INTERVAL '24 hours'`, operator resolution selected interval subtraction and inferred `$2` as an interval. The outer predicate then became `timestamptz >= interval`, for which PostgreSQL correctly returned `42883`.

The value supplied by TypeScript was `newMessages[0].created_at`, a JavaScript `Date`. The client-side value was valid, but SQL operator resolution happened before its value could supply the intended timestamp semantics. The incremental cursor predicate already used `$2::timestamptz`; the reconsideration query had been introduced without the equivalent cast.

### Corrected semantics

```sql
AND m.created_at >= $2::timestamptz - INTERVAL '24 hours'
AND (
  m.created_at < $2::timestamptz
  OR (m.created_at = $2::timestamptz AND m.id < $3)
)
```

The subtraction now computes a timestamp boundary (`timestamptz - interval -> timestamptz`), so every comparison is timestamp-to-timestamp. The query retains room isolation, the 24-hour bound, ten-message limit, chronological ordering, and UUID tie-break. The main incremental fetch remains:

```sql
created_at > $2::timestamptz
OR (created_at = $2::timestamptz AND id > $3)
```

No cursor advancement, advisory locking, debounce, relevance, evidence, retry, or provider-budget behavior changed.

### Files changed

- `server/services/ai/AIWorker.ts` — explicit `timestamptz` typing in the reconsideration boundary and comparisons.
- `server/test-message-relevance.ts` — regression coverage for no cursor, existing cursor, before/at/after-boundary messages, equal timestamp UUID ordering, no-new-message behavior, cross-room exclusion, startup recovery, and deterministic two-task replay.
- `docs/PHASE_2_END_TO_END_DEBUG_REPORT.md` — this diagnosis and verification record.

### PostgreSQL validation

A read-only validation was run against the configured real PostgreSQL server. It did not insert, update, delete, migrate, or inspect application rows:

- Uncast expression: reproduced error **42883**.
- `$1::timestamptz - INTERVAL '24 hours'`: executed successfully and returned the expected boolean result.

This validates real PostgreSQL parameter inference and operator behavior. It was not a disposable database instance, so application-table integration remained deterministic/mocked to avoid modifying shared data.

### Regression commands and results

- `npx tsc --noEmit --incremental false -p server/tsconfig.json` — passed.
- `npx eslint server/services/ai/AIWorker.ts server/test-message-relevance.ts` — passed.
- `npm --prefix server run test:relevance` — **27/27 passed**.
- `npm --prefix server run test:phase2` — **21/21 passed**.
- `npm --prefix server run test:intelligence` — **11/11 passed**.

The relevance suite includes the existing startup recovery/idempotency tests and the exact QA commitments. Its mocked provider produces two distinct pending tasks with correct room/source attribution and deterministic Friday/Monday deadlines; replay creates no duplicate tasks. No real Groq request was made.

### Remaining acceptance blockers

- Restart the deployed backend so the corrected SQL is loaded and startup recovery re-enqueues the stranded QA room.
- Observe the worker progressing beyond `query_new_messages` into relevance/provider stages.
- A live Groq extraction and browser-visible task check remain environment acceptance steps; they were not performed during this database-focused correction.
- The unrelated frontend `lucide-react` declaration error still prevents a clean repository-wide frontend TypeScript check.

## Failed explicit task creation investigation — 2026-11-15

### Verdict

The message reached Groq and Groq proposed the correct new task subject, assignee, pending status, and evidence ID. It was **not** screened out, treated as a duplicate, matched to the completed task, rejected by a database constraint, persisted invisibly, or hidden by frontend filtering.

The proposed event failed schema validation because Groq returned a date-only value (`2026-11-21`) in `deadline.iso`, while the extraction contract requires an ISO datetime with an offset. The returned date was also not the Monday following the evidence timestamp. The invalid event was durably quarantined, no task insert occurred, and therefore no `task_created` socket event existed for the workspace.

### Exact message trace

| Stage | Database evidence |
| --- | --- |
| Message | `b8cd6ade-2194-4159-a3e7-9656d2638429` |
| Room | `ThinkRoom Phase 2 QA` |
| Created | `2026-11-15T06:36:59.157Z` |
| Sender | Authenticated sender `9245c44b-c592-450c-ba99-384ddec55a9d` |
| Persona exclusion | `false` |
| Screening | `analyzed`, score `1.0`; commitment, action, deadline, time-bound, and technical reasons |
| Provider | One physical attempt recorded using `openai/gpt-oss-120b` |
| Proposed event | `create_task`, confidence `0.95` |
| Proposed title | `Submit API testing documentation` |
| Proposed assignee | Authenticated sender with exact canonical display name |
| Proposed status | `pending` |
| Proposed evidence | The exact message ID above |
| Proposed deadline | `iso: 2026-11-21`, `precision: date`, `timezone: UTC`, source `Monday` |
| Zod disposition | `failed_validation` |
| Failure reason | `payload.deadline.iso: Invalid ISO datetime` |
| Task/source insert | None |
| Cursor | Screened and analyzed cursor advanced to this message after quarantine persisted |

The room has no explicit timezone setting, so its configured fallback is UTC. For a message observed on Sunday, 2026-11-15 UTC, the intended next Monday date-only deadline is `2026-11-16T23:59:59+00:00`.

### Existing completed task and duplicate matching

The only task row remains `Prepare documents for the next meeting`, status `completed`. Its title, status, source message, and update timestamp show no mutation from this extraction attempt.

`TaskService.findMatchingTask()` considers only active statuses:

```sql
status IN ('pending', 'in_progress', 'blocked')
```

Completed and archived tasks cannot suppress a new `create_task`. In this incident matching was never reached because the event failed Zod validation first.

### Code correction

The parser now receives the authoritative room timezone and evidence-message timestamps. For the deliberately narrow case of a date-only deadline whose `source_text` is a weekday (optionally `by`, `on`, `this`, or `next`), the backend deterministically derives local end-of-day from the evidence timestamp before Zod validation. Unsupported or ambiguous expressions are left unchanged and remain subject to normal quarantine.

The prompt now explicitly requires date-only deadlines to be emitted as an ISO datetime at `23:59:59` with the room timezone’s numeric offset and forbids bare `YYYY-MM-DD` values.

Changed files:

- `server/services/ai/DeadlineService.ts` — bounded weekday/date-only normalization.
- `server/services/ai/GroqJsonParser.ts` — applies normalization using authoritative evidence context before contract validation.
- `server/services/ai/AIWorker.ts` — supplies room timezone and candidate-message timestamps to the parser.
- `server/services/ai/GroqPromptManager.ts` — clarifies the wire-format requirement.
- `server/test-message-relevance.ts` and `server/test-task-intelligence.ts` — regression coverage.

No relevance threshold, cursor rule, provider budget, evidence check, idempotency rule, lock, debounce, or frontend task-creation path was weakened.

### Regression coverage and results

Added or strengthened coverage for:

- A new explicit commitment with a different subject.
- A new commitment while an unrelated completed task exists.
- Completed task remains unchanged.
- Active duplicate commitment replay is held and creates no second task.
- Existing task updates continue to use stable task IDs.
- Incorrect bare-date provider output for Monday is normalized from the evidence timestamp.
- Correct pending status, room association, source attribution, and Monday deadline.
- Exact two-task worker replay remains idempotent.

Results:

- Backend TypeScript: passed.
- Targeted ESLint: passed.
- Relevance/worker suite: **27/27 passed**.
- Task intelligence suite: **14/14 passed**.
- Extraction contract suite: **4/4 passed**.
- Combined Phase 2 suite: **24/24 passed**.
- Real Groq calls during this investigation: **0**.
- Live database writes during this investigation: **0**.

### Current live acceptance status

The original message did **not** create a task and remains represented by a quarantined event. Because its durable cursor has already advanced, this code correction does not silently replay it, reset the cursor, or modify shared QA data. After deploying/restarting the corrected backend, a newly submitted explicit commitment must be tested. The feature must not be declared live-accepted until the resulting second task is present in PostgreSQL and visible after a workspace refresh.

## Silent empty extraction reliability correction — 2026-11-15

### Exact root cause

The parser accepted a strict schema-v2 envelope whose `events` array was empty. This produced `validEvents: 0` and `invalidEvents: 0`. The worker persisted no extraction-event disposition but still marked candidate messages analyzed and advanced both durable cursors. The relevant commitment therefore disappeared from future incremental processing without an accepted event, quarantine, or explicit abstention.

An unexpected response shape, refusal text, malformed JSON, or parser fallback did **not** produce that particular zero/zero outcome. `rawEnvelopeSchema` requires `schema_version: "2.0"` and an `events` array; malformed/unexpected output throws and rolls back. A provider abstention would be a validated `abstain` event and therefore produce `validEvents: 1`.

### The 74-character response limitation

The previous implementation retained only `response_length=74`. It did not log or persist the raw body or a response hash. The relevant summary row is mutable and has since been overwritten by later processing. Consequently, the historical response cannot be reconstructed byte-for-byte without guessing. The logs prove it was a valid strict envelope with `events: []`, but they do not prove whether it also contained an optional summary.

For future incidents, an empty extraction record stores a SHA-256 response hash and whether a summary was present. The raw response is still not persisted, avoiding retention of potentially sensitive chat-derived content.

Read-only database inspection found three exact homepage-commitment messages. The two early QA copies were analyzed with no extraction records or tasks, consistent with the silent-empty path. A later copy in room `312` followed a different, already-durable path: Groq proposed a task, but its weekday deadline used incorrect precision/timezone metadata and was stored as `failed_validation`. The weekday normalizer now also corrects simple weekday source text when the provider incorrectly labels it `datetime`; expressions containing an actual time are not rewritten.

### Before and after

Before:

- Valid envelope with `events: []` → no event record → cursor advanced.
- Malformed/unusable output → rollback and bounded retry/recovery.
- Explicit abstention → durable `awaiting_context` event → cursor advanced.

After:

- Valid envelope with `events: []` → idempotent `empty_extraction` event with `needs_review`, evidence IDs, reason, response hash, and summary-presence flag → cursor advances only after that record is durable.
- Malformed shape, refusal text, empty body, or unusable JSON → transaction rollback, no cursor advancement, existing one automatic retry and startup recovery remain available, and the durable 12-attempt budget remains authoritative.
- Explicit provider abstention → durable `abstain`/`awaiting_context` record before cursor advancement.
- Valid task extraction → existing evidence, validation, task/source persistence, and post-commit socket flow are unchanged.

The `empty_extraction` fingerprint is derived from room, sorted evidence IDs, and response hash. Reprocessing the same result upserts the same row instead of creating duplicates.

### Files changed

- `server/services/ai/AIWorker.ts` — detects validated empty envelopes, computes a safe response hash, persists the disposition, and counts it as quarantined before cursor advancement.
- `server/services/ai/ExtractionEventService.ts` — idempotent `recordEmptyExtraction()` persistence.
- `server/services/ai/GroqJsonParser.ts` — completes the earlier deterministic weekday normalization for provider-mislabelled precision.
- `server/test-message-relevance.ts` — empty, unexpected-shape, refusal, abstention, recovery, cursor, successful extraction, and deadline regressions.
- `server/test-task-intelligence.ts` — empty-disposition fingerprint/idempotency regression.

No migration is required. `ai_extraction_events.event_type` is unrestricted text, and `needs_review` is already an allowed disposition.

### Regression results

- Backend TypeScript: passed.
- Targeted ESLint: passed.
- Phase 1.1 relevance/worker suite: **31/31 passed**.
- Phase 2 combined suite: **25/25 passed**.
- Task intelligence: **15/15 passed**.
- Extraction contract: **4/4 passed**.
- Legacy prefilter examples: passed, including ordinary-message suppression.
- Production build: application compilation passed, but final TypeScript checking remains blocked by the pre-existing missing `lucide-react` declaration in `src/components/chat/ChatInput.tsx`.
- Live provider calls: none.
- Live database mutations: none.

The historical messages remain behind an advanced cursor and were not replayed or reset. The correction is regression-verified, but live acceptance still requires a fresh message after deployment and confirmation that the task is both persisted and visible.

## Room 112 extraction-semantics investigation — 2026-11-15

### Exact root cause

Room `112` contained two consecutive copies of the homepage commitment:

1. Message `31fcf88f-d143-4558-8c3c-92cc2ab19b28` produced a `create_task` proposal with the correct title, authenticated assignee, Friday deadline, pending status, and evidence ID. The model omitted the event-level `schema_version`, so contract validation durably rejected it. Despite zero accepted events, the worker persisted the model-authored rolling summary claiming that the task had been created.
2. Message `dabc7607-73d8-4099-80d4-02128747f3ee` then reached the model with an identical historical message, no active task, and the false rolling summary `Created task for homepage redesign with Friday deadline assigned to SIDDHARTH PUHAN`. The prompt also said not to create duplicate events. The model recognized the task in its summary but returned a valid envelope with `events: []`; this became the durable `empty_extraction` record observed in the logs.

The historical 157-character body was not retained and cannot be reproduced byte-for-byte. Its stored SHA-256 hash is available for correlation, and the persisted summary plus zero/zero validation result prove the semantic outcome. No claim is made about whitespace, key order, or the exact `summary_confidence` token.

### Prompt and model configuration findings

The previous system prompt had three interacting weaknesses:

- Its only envelope example showed `events: []`, creating a strong empty-output template.
- It described commitments abstractly but gave no explicit instruction that `I will …` and `I'll …` are accepted first-person ownership.
- It allowed a summary alongside events but did not state that a summary can never replace an extraction event.

The provider request used `response_format: { type: "json_object" }`. Groq documents JSON Object Mode as syntax-only, without schema adherence. The selected `openai/gpt-oss-120b` model supports JSON Schema Mode, including strict and best-effort modes. The implementation now uses best-effort JSON Schema mode because the existing event union intentionally contains optional, event-specific properties; the supplied schema requires a non-empty event array and the common event fields, while the existing Zod contract remains the final authority. See Groq’s [Structured Outputs documentation](https://console.groq.com/docs/structured-outputs) and [GPT-OSS 120B model capabilities](https://console.groq.com/docs/model/openai/gpt-oss-120b).

### Corrections

- Replaced JSON Object Mode with `json_schema`, `strict: false`, requiring `events.minItems = 1` and the common version/type/confidence/evidence/payload fields.
- Made structured-output mismatch HTTP 400 responses retryable within the existing bounded two-attempt provider wrapper. Each physical attempt still reserves from the durable 12-attempt budget.
- Replaced the empty-array prompt example with a non-empty event requirement.
- Added explicit rules for first-person commitments, proposals such as `We should …`, and mandatory abstention when no supported event is justified.
- Prohibited summaries from substituting for events.
- Persist rolling summaries only after at least one extraction event is accepted. Invalid, empty, abstained, duplicate-held, or otherwise unresolved events can no longer write a summary claiming an unapplied side effect.
- Expanded safe empty-extraction diagnostics with model ID, response length, relevance class/score/reason codes, response hash, and summary presence. No message body, prompt, response body, credential, or token is logged or stored.

### Deterministic regression coverage

- `I will complete the homepage redesign by Friday.` → mocked `create_task`, pending, exact evidence, authenticated assignee, normalized Friday deadline.
- `I'll review the pull request tomorrow.` → mocked `create_task`, pending, exact evidence and tomorrow deadline.
- `I will prepare the API documentation.` → mocked `create_task` without an invented deadline.
- `We should fix the login bug before release.` → explicit abstention rather than fabricated ownership.
- Ordinary conversation remains locally suppressed with zero provider calls.
- `I will handle it.` without a unique target → explicit abstention/ review path.
- Empty envelope → durable review record and no false summary write.
- Valid task event → task/source persistence precedes summary persistence and cursor advancement.
- Malformed/refusal output → rollback and no cursor advancement.
- Recovery and repeated empty disposition remain bounded and idempotent.

### Results and current status

- Backend TypeScript: passed.
- Targeted ESLint: passed.
- Phase 1.1 relevance/worker suite: **31/31 passed**.
- Phase 2 combined suite: **28/28 passed**.
- Extraction-contract and prompt/configuration suite: **7/7 passed**.
- Legacy prefilter checks: passed.
- Production application compilation: passed; final frontend type-check remains blocked by the pre-existing missing `lucide-react` declaration in `src/components/chat/ChatInput.tsx`.
- Live Groq calls: none.
- Production/shared-data writes: none.
- Migration required: no.

The extraction changes are deterministically regression-verified. Live extraction is **not** declared fixed until a fresh post-deployment room message produces a persisted task and the task remains visible after workspace refresh.

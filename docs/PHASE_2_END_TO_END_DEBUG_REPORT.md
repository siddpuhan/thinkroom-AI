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

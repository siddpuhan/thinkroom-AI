# ThinkRoom AI Phase 2.1 Reliability and Accuracy Validation

Date: 2026-11-15

## Deployment assessment

**Not ready for an unqualified production rollout.** The deterministic code, test, type-check, lint, and frontend build checks pass, and the highest-risk retry, assignment, deadline, cursor, and quarantine paths now have bounded behavior. Two release gates remain: migrations 0005-0008 must be exercised on a disposable PostgreSQL instance, and provider extraction accuracy must be measured against the locked 100-case set under an explicitly authorized budget. A staged deployment is reasonable only after the migration gate passes; accuracy-dependent claims remain unavailable until provider evaluation is run.

## 1. Provider-attempt budget

The request stack permits two attempts per model, three models, and one queued worker retry: `2 × 3 × 2 = 12` possible physical attempts for one logical burst. The eight-second debounce is unchanged.

The earlier in-memory retry counter could reset after a process restart. Phase 2.1 adds an atomic PostgreSQL reservation keyed by room plus the canonical set of candidate message IDs. Every physical request must reserve one attempt before Groq is invoked. Reservations commit independently of the extraction transaction, so extraction rollback, worker retry, and process restart cannot restore spent attempts. The thirteenth reservation fails before any provider request. Intentional cancellation is checked before reservation and is neither sent nor retried. HTTP and Socket.IO duplicate enqueueing is deduplicated, while PostgreSQL advisory locking prevents concurrent room processing across processes.

Verified deterministic cases include intentional cancellation, retry with a fresh timeout signal, provider fallback exhaustion, exhausted durable budget, duplicate enqueue, in-process contention, advisory-lock contention, and unchanged cursors on provider failure.

Remaining risk: adding a new message changes the logical burst key, correctly creating a new budget for the enlarged burst. Budget rows also need a future retention policy if table growth becomes material. A crash after reservation but before network transmission conservatively consumes an attempt.

## 2. Assignment safety

There is no authoritative room-membership table, so the implementation does not claim verified membership. Context is built only from message senders with a real `sender_id` joined to `public.users`; these identities are labelled `observed_authenticated`. Canonical user display names come from the authenticated user record. Observed sender-name aliases are supplied only as context and cannot confirm an assignment.

Assignments are accepted only when both the exact user ID and canonical display name match the same observed authenticated participant. Unknown IDs, aliases, mismatched names, and ambiguous duplicate names are rejected. Accepted assignments are stored as `observed_participant`, never `verified_member`, and the frontend labels them as observed. The database field is backfilled, constrained, non-null, and defaults to `unassigned`.

Remaining risk: an authenticated person who posted in a room is still only observed, not an authoritative member. Formal verification requires a future real membership source and was intentionally not invented here.

## 3. PostgreSQL migration report

Static checks passed for ordering 0005 → 0006 → 0007 → 0008, migration/runtime schema parity, indexes, constraints, RLS declarations, cursor backfill, task-data backfill, and idempotent `IF NOT EXISTS`/constraint replacement paths. Runtime initialization now recreates the named assignment-verification constraint even when the column already exists.

**Real PostgreSQL execution was not performed.** This environment has neither Docker nor `psql`; no disposable PostgreSQL service was available, and production data was not used. Consequently, fresh installation, an upgrade populated with legacy data, repeated initialization, actual FK enforcement, RLS behavior, and data preservation are not claimed as runtime-verified. This is a blocking deployment gate.

Required pre-deployment run:

1. Apply 0001-0008 to an empty disposable database.
2. Seed representative pre-0005 messages, cursors, tasks, assignments, and sources; apply 0005-0008.
3. Run runtime initialization twice.
4. Assert rows, foreign keys, checks, partial indexes, policies/RLS, cursor backfills, and assignment backfills.

## 4. Timezone and deadlines

Room settings use UTC only when the configured timezone is absent or invalid. Deadlines must contain a valid ISO instant, an explicit offset matching the IANA room timezone at that instant, and the same timezone as the room. Date-only deadlines use local `23:59:59` while retaining `precision=date`; date-time deadlines retain `precision=datetime`, including midnight. Updates preserve omitted deadline fields through partial-update semantics.

Deterministic fixed-time tests pass for UTC, Asia/Calcutta, wrong offsets, invalid timezones, date-only local end-of-day, and midnight date-time boundaries. Prompt context includes exact message timestamps and room timezone for historical interpretation.

Remaining risk: natural-language relative-date interpretation is performed by the provider. Its empirical accuracy, especially around DST and historical boundary messages, is not known until locked provider evaluation is authorized.

## 5. Evaluation dataset and evaluator

The generator produces 300 cases with non-overlapping IDs and explicit split files: 200 development cases and 100 locked evaluation cases. The locked distribution is 27 task creation, 20 lifecycle, 17 decision, 13 ambiguous, 12 deduplication, and 11 long-context/provenance cases. Long-context cases span separate bursts and ordinary interjections.

Gold data covers exact target IDs, evidence-message sets, status transitions, assignees, deadlines, decision lifecycle, duplicate expectations, and abstention. The evaluator defaults to the locked set and reports event precision/recall/F1, exact-case accuracy, target accuracy, evidence F1, status/assignee/deadline/decision accuracy, wrong-target mutation, duplicate creation, abstention precision/coverage, Brier score, invalid-event acceptance, and logical/physical call counts when predictions are supplied.

No provider predictions were generated and no accuracy metrics are claimed. Running the evaluator without predictions correctly reports `inference_metrics: not_computed`. This avoids paid calls and fabricated results.

## 6. Failure and recovery

Passing tests cover persistence/provenance failure rollback, provider rejection, timeout retry, fallback exhaustion, durable budget exhaustion, lock contention, duplicate enqueue, strict invalid-output quarantine, cross-room evidence rejection, stable event fingerprints, and source insertion. Cursors advance only after accepted events or durable quarantine persistence. Transient provider/infrastructure failures roll back without advancing screening or analysis cursors.

Accepted event fingerprints are checked before mutation, and artifacts, sources, activity, extraction ledger, and cursors share one transaction. This prevents repeated processing from duplicating tasks, decisions, or activity records. Pending `awaiting_context`/`needs_review` events are bounded in later context and can be superseded when a compatible accepted event shares evidence. Supersession is restricted by event type or target to avoid resolving unrelated quarantines.

Process interruption was reasoned about and transactionally simulated through failures, but an operating-system-level kill/restart test was not executed. A crash before commit rolls back; a crash after commit preserves the ledger/cursor but may lose the transient Socket.IO emission, requiring normal frontend refetch/reconnect behavior.

## 7. Frontend verification

Static contract tests and a successful optimized Next.js build verify blocked and cancelled task sections, resume and reopen controls, task update handling, decision create/update Socket.IO listeners, and retrieval of tasks and decisions. Historical tasks tolerate absent new optional API fields, while assignment verification is displayed when present. Type checks pass for both frontend and backend. Targeted lint reports zero errors and one pre-existing unused-disable warning.

This is source/build verification, not browser-driven end-to-end interaction against a live backend.

## 8. Verification summary

- Relevance/pipeline suite: 23/23 passed.
- Phase 2 contract, intelligence, dataset, migration-parity, and frontend-source suite: 21/21 passed.
- Frontend and server TypeScript checks: passed.
- Targeted ESLint: 0 errors, 1 warning.
- Optimized Next.js production build: passed after network access was allowed for the configured Google font.
- Locked provider evaluation: not run; no inference metrics claimed.
- Disposable PostgreSQL migration execution: unavailable; not claimed.

## 9. Remaining production risks, ordered

1. Blocking: migrations have not run against a real disposable PostgreSQL database.
2. Blocking for accuracy claims: locked provider inference has not been authorized or measured.
3. High: no authoritative membership table exists; assignments remain explicitly observed, not verified.
4. Medium: no OS-level kill/restart integration test or live multi-instance test has been executed.
5. Medium: Socket.IO emissions occur after commit and can be missed during a crash; clients must refetch on reconnect.
6. Low: provider-budget rows currently have no retention cleanup.
7. Low: the Next.js middleware convention emits a deprecation warning, unrelated to Phase 2 behavior.


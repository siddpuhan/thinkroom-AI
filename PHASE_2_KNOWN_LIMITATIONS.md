# ThinkRoom AI Phase 2 Known Limitations

This document reflects repository inspection on 2026-11-15. It does not claim that manual acceptance testing has been executed.

## UI exposure matrix

| Capability | Current exposure | QA consequence |
| --- | --- | --- |
| Tasks | AI Workspace → Tasks tab | Creation, display, status sections, title/description edit, archive, trash, Start, Done, blocked Resume, and cancelled Reopen can be checked in the UI |
| Notes | AI Workspace → Notes tab | Visible in UI, but outside the core Phase 2 acceptance focus |
| Documents | AI Workspace → Documents tab | Visible in UI, but outside the core Phase 2 acceptance focus |
| Decisions | Fetched by `get_decisions` and stored; `decision_created`/`decision_updated` listeners exist | No rendered Decisions tab or decision card exists. Validate through PostgreSQL, Socket.IO inspection, or the Zustand store in browser devtools |
| Evidence/source messages | Stored in `workspace_item_sources`; primary task source also stored on `tasks.source_message_id` | No source-message viewer exists; database inspection is required |
| Extraction events/quarantine | Stored in `ai_extraction_events` | No review or quarantine UI exists; database inspection is required |
| Provider budget | Stored in `ai_provider_attempt_budgets` and logged per attempt | No UI exists; database and structured-log inspection are required |
| Room timezone | Stored in `room_ai_settings` | No UI exists to configure it. QA must seed the disposable database directly |
| Screening/cursors | `message_ai_screening` and `room_ai_cursors` | No UI exists; database and structured-log inspection are required |
| Task activity | Stored in `task_activity` | No activity-history UI exists |

## Task UI limitations

- The task card displays priority, an abbreviated deadline label, and assignment. It does not expose exact stored deadline, precision, offset, timezone, confidence, evidence, or source IDs.
- The deadline label uses the browser's local timezone and shows values such as “Today”, “Tomorrow”, or a month/day. Exact timezone acceptance therefore requires database inspection.
- The UI editor changes only title and description. Assignment, deadline, and priority changes must come from conversation extraction or controlled backend/database setup.
- Pending tasks have **Start** and **Done**. Blocked tasks have **Resume**. Cancelled tasks have **Reopen**. Completed tasks have no Reopen control; reopening a completed task must be tested through a chat message/backend extraction.
- There is no direct Block or Cancel button. Those lifecycle changes must be produced through chat extraction or controlled Socket.IO instrumentation.
- Task status changes are optimistically updated in the browser. If the server rejects a mutation, the current code has no explicit rollback/error display; refresh to compare with persisted state.
- Historical records without `assignment_verification` remain renderable because the frontend treats it as optional.

## Decision limitations

- Decision lifecycle exists in backend extraction and storage, but is not user-visible in the AI Workspace.
- Decision create/update events reach the store, but ordinary users cannot inspect states, supersession links, source messages, or history through the visible UI.
- The frontend contains unreachable archive/trash decision references, while the inspected Socket.IO controller does not expose matching decision archive, restore, or delete handlers.
- Acceptance of decision behavior is therefore backend/database-only until a decision UI is implemented.

## Membership and assignment limitations

- There is no authoritative room-membership table.
- An identity is eligible only after an authenticated user has posted in the room and is therefore an `observed_authenticated` participant.
- Accepted assignments are labelled `observed_participant`, not `verified_member`; the UI now displays that distinction.
- Exact authenticated user ID plus canonical display name is required. Aliases are contextual only.
- Two users can have the same or similar display names. Use separate accounts and inspect `assigned_to_user_id`; display text alone is insufficient.
- Room participation does not prove organizational membership or authorization to receive work.

## Timezone and deadline limitations

- Missing or invalid room timezone falls back to UTC.
- There is no room-timezone settings UI. QA requires a direct insert/update in `room_ai_settings` on a disposable database.
- Relative-date interpretation is provider-dependent and has not been measured against the locked evaluation set.
- Exact stored values must be checked in `tasks.deadline`, `deadline_precision`, `deadline_timezone`, and `deadline_source_text`.
- Date-only deadlines are stored at local 23:59:59 while retaining `deadline_precision='date'`; the task card does not reveal that distinction.

## Relevance and extraction observability

- Ordinary messages should produce zero Groq requests, but the UI does not show screening classification or provider-attempt counts.
- Use structured backend stages such as `AI_RELEVANCE_SCREENED`, `AI_GROQ_SKIPPED`, `AI_GROQ_REQUEST`, `AI_EXTRACTION_EVENTS_PROCESSED`, and `CURSOR_ADVANCED` plus database rows.
- An ambiguous message can be forwarded conservatively even when it ultimately produces no artifact; a provider call alone is not a defect.
- The provider's actual extraction accuracy has not been measured. The 100 locked cases have no authorized provider predictions or reported accuracy metrics.

## Provider-budget limitations

- The durable cap is 12 physical attempts for a logical burst: two attempts × three models × the initial worker run plus one queued worker retry.
- A new message changes the canonical message set and therefore creates a new logical burst key and budget.
- A crash after reservation but before network transmission conservatively consumes an attempt.
- Budget rows currently have no retention cleanup.
- Safe manual verification needs a mocked provider or a controlled proxy plus database access. The visible application alone cannot prove the cap or restart durability.
- Do not intentionally spend 12 real provider calls merely to prove the cap.

## Persistence, recovery, and real-time limitations

- Socket.IO emissions occur after database commit. A crash after commit can leave correct persisted data without delivering the transient event; refresh/reconnect should recover it through `get_tasks` or `get_decisions`.
- There is no user-facing quarantine review/retry control. Recovery happens when later context produces a compatible accepted event.
- Operating-system-level kill/restart and live multi-instance behavior were not executed during Phase 2.1 validation.
- Frontend source/build verification passed, but browser-driven end-to-end acceptance has not yet been performed.
- The socket task mutation handlers update by task ID and broadcast to the caller-supplied room. They do not visibly enforce task-room matching in the handler. A crafted cross-room Socket.IO test is required before security acceptance; do not perform it against shared or production data.

## Database and migration limitations

- Migrations 0005-0008 have only static/order/parity coverage so far.
- Docker and `psql` were unavailable during earlier validation. Fresh installation, populated upgrade, repeated runtime initialization, real FK/check enforcement, RLS behavior, and data preservation remain unverified in PostgreSQL.
- RLS is enabled on internal tables, but backend service credentials may bypass RLS. Test both authenticated direct access and backend access explicitly.
- The migration files are intended to be applied in order. “Idempotent” statements do not make every migration a general rollback/replay mechanism.
- No down migrations are supplied for 0005-0008. Rollback means restoring a disposable snapshot or recreating the disposable database.

## Environment requirements for acceptance

- Node.js 20.9 or later and installed repository dependencies.
- Two to four non-production Supabase Auth users.
- A disposable PostgreSQL/Supabase database with `pgcrypto`, migration access, and SQL inspection access.
- `psql`, Supabase CLI, or Docker/Podman with PostgreSQL 15+.
- Backend and frontend environment variables using only QA credentials.
- A mocked provider for failure/budget tests; a tightly bounded QA Groq key only for approved functional extraction checks.
- Two browser profiles or one normal and one private session for real-time testing.
- Access to backend structured logs and browser developer tools.

## Acceptance blockers discovered

1. Real disposable-PostgreSQL execution of migrations 0005-0008 remains mandatory.
2. Decision lifecycle cannot be accepted through the visible UI; backend/database acceptance is possible, but product UI acceptance is blocked by the missing Decisions view.
3. Evidence, quarantine, cursor, timezone, and provider-budget behavior require database/log access; UI-only testing is insufficient.
4. Provider extraction accuracy remains unknown until an explicitly authorized, bounded locked-set evaluation is run.
5. Cross-room authorization of direct Socket.IO task mutations needs controlled security verification.

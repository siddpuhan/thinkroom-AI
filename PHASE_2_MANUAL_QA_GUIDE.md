# ThinkRoom AI Phase 2 Manual QA Guide

Prepared: 2026-11-15  
Status: **Test plan only — no manual results are claimed**

## 1. Purpose and safety

This guide validates the Phase 1.1, Phase 2, and Phase 2.1 behavior that is present in the repository. Use only non-production accounts, rooms, databases, logs, and provider credentials. Do not deliberately exhaust a paid provider. Cases marked “DB/log” cannot be proven from the visible application alone.

Result field options used below:

- ☐ Not Tested
- ☐ Pass
- ☐ Fail
- ☐ Needs Investigation
- ☐ Blocked

Priority means release importance: P0 critical, P1 high, P2 medium. Severity means the likely impact if the expected result fails.

## 2. Environment setup

1. Install Node.js 20.9+ and repository dependencies.
2. Configure the frontend and backend with QA-only Supabase/Auth/PostgreSQL credentials. The backend requires `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `DATABASE_URL`, and `GROQ_API_KEY`; use a mock key/provider where a case does not need live inference.
3. Apply migrations 0001-0008 to a disposable PostgreSQL 15+ database. Never point migration tests at production.
4. Start the backend on port 5000 with `npm --prefix server run dev` and the frontend on port 3000 with `npm run dev`.
5. Create authenticated QA accounts for Asha Mehta, Rahul Verma, Neha Kapoor, and Rahul Mehta. Use separate browser profiles where simultaneous sessions are required.
6. Join a unique QA room. Each participant must send one ordinary message so the backend can observe their authenticated identity.
7. Keep backend structured logs visible. For DB-only cases, use a read-only SQL session when possible.
8. Before each extraction assertion, wait at least 12 seconds after the last message: eight seconds for debounce plus processing time. Record actual timestamps.

Recommended setup labels used below:

- **S1:** clean disposable QA room with authenticated Asha.
- **S2:** S1 plus Rahul, Neha, and Rahul Mehta observed through authenticated messages.
- **S3:** S1 plus read-only PostgreSQL and backend-log access.
- **S4:** isolated backend with deterministic mocked provider and disposable DB.
- **S5:** two authenticated browser profiles in the same QA room.
- **S6:** empty disposable PostgreSQL instance plus a separate populated pre-0005 snapshot.

## 3. What can be checked where

| Surface | Available checks |
| --- | --- |
| Chat UI | Message persistence, rapid bursts, offline/reconnect behavior, persona visibility |
| AI Workspace → Tasks | Task title/description, abbreviated deadline, priority, assignment label, status sections, Start/Done/Resume/cancelled Reopen, title/description edit |
| Browser devtools | Socket events, Zustand task/decision store, network reconnect behavior |
| Backend logs | Screening, Groq skip/request, locks, retries, event processing, cursor advancement |
| PostgreSQL | Exact deadlines/timezones, IDs, evidence, extraction disposition, cursors, provider attempts, decisions, activity, constraints and RLS |

The visible workspace has no Decisions tab, evidence viewer, quarantine screen, provider-budget screen, or timezone-settings screen.

## 4. Manual test cases

### A. Message relevance screening

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| REL-001 | P1 | Relevance | Suppress ordinary conversation | S3 | `Hey, how are you?` then `Okay, thanks!` | Send both within 3 seconds; wait 12 seconds | Messages remain in chat; no task/decision; zero Groq requests for the burst | UI; `message_ai_screening`; `AI_GROQ_SKIPPED`; no `AI_GROQ_REQUEST` | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REL-002 | P1 | Relevance | Forward meaningful project content | S3 | `We need to fix the login bug before the next release.` | Send; wait 12 seconds | Burst is relevant and eligible for extraction; expected task is created or a durable extraction disposition explains why not | Task UI; screening row; extraction log/event | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REL-003 | P1 | Context | Preserve meaning across bursts | S3 | Burst 1: `We should probably use PostgreSQL.` Burst 2: `Sounds good.` | Wait 12 seconds between bursts | Second reply is interpreted with prior context; it is not permanently discarded merely for being short | Logs, screening reconsider count, decisions table/store | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REL-004 | P2 | Ambiguity | Handle discussion without false commitment | S3 | `MongoDB is one option, but PostgreSQL might also work.` | Send; wait | No confirmed decision or assigned task is invented; conservative forwarding/abstention is acceptable | DB extraction event and decisions | Medium | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REL-005 | P1 | Persona exclusion | Exclude persona prompts/replies from extraction | S3 | `@pm Should we prioritize the login bug?` | Send; allow persona response; wait | Prompt and AI response remain in chat and are marked/excluded from normal extraction; no duplicate task caused by persona content | Chat; `messages.ai_excluded_from_extraction`; logs | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: use a fresh room for later categories or record and archive any artifact created by REL-002/003.

### B. Task creation

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| TASK-001 | P0 | Task creation | Create self-owned dated task | S2; future Friday known | `I will complete the homepage redesign by Friday.` | Send as Asha; wait; open AI Workspace | One task; sensible title/description; Asha assignment only if exact observed identity resolves; pending status; correct date-only deadline | UI plus task/source rows | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| TASK-002 | P0 | Task creation | Create task for named observed participant | S2 | `Rahul Verma will prepare the API documentation by Monday.` | Send; wait | One task assigned to Rahul Verma's exact user ID, labelled observed participant, with Monday deadline | UI; `assigned_to_user_id`; assignment row | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| TASK-003 | P0 | Task creation | Preserve unassigned project requirement | S1 | `We need to fix the login bug before the next release.` | Send; wait | One actionable task may be created without invented assignee/deadline | UI; task row; extraction payload | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| TASK-004 | P0 | Task creation | Resolve relative day | S3 | `I'll review the pull request tomorrow.` | Record send time; send; wait | One pending review task with tomorrow resolved from message time and room timezone | UI; exact deadline columns | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| TASK-005 | P0 | Negative task | Avoid task from casual text | S3 | `The homepage looks nice. Haha, that's funny.` | Send; wait | No task created and ordinarily no Groq call | UI, logs, screening table | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: record task IDs, then archive or soft-delete only the tasks created in this QA room.

### C. Task updates and matching

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| UPD-001 | P0 | Task update | Change only deadline | Two similar API documentation tasks from test-data file | `Move the checkout API documentation deadline to [future date C].` | Capture both rows before; send; wait | Checkout task ID remains stable; only deadline fields change; billing task untouched | Before/after DB diff; UI | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| UPD-002 | P0 | Task update | Change only priority | Baseline billing task | `Make the billing API documentation task high priority.` | Capture row; send; wait | Same billing ID; priority becomes high; title, description, assignee, deadline and status unchanged | DB diff; UI priority badge | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| UPD-003 | P0 | Task update | Reassign correct task | S2; checkout task exists | `Rahul Verma will take over the checkout API documentation task.` | Send; wait | Same checkout task; exact Rahul user ID assigned; other fields preserved | DB diff; UI | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| UPD-004 | P0 | Task update | Change description only | Checkout task exists | `Add OAuth callback examples to the checkout API documentation task description.` | Send; wait | Same task ID; description changes; no duplicate; other structured fields preserved | DB diff and task UI | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| UPD-005 | P0 | Ambiguous matching | Refuse wrong-task mutation | Two similar API documentation tasks | `Move the API documentation deadline.` | Send; wait | Neither task is mutated without adequate target context; event may abstain/await context | DB diff; extraction disposition | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: export before/after rows, then archive the two baseline tasks.

### D. Task lifecycle

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| LIFE-001 | P0 | Lifecycle | Pending → in-progress | Pending release-checklist task | UI **Start** or `I started working on the release checklist.` | Perform one path; wait | Same ID moves to In Progress; no new task | UI; task/activity rows | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| LIFE-002 | P0 | Lifecycle | In-progress → blocked | Release checklist in progress | `The release checklist is blocked because staging is unavailable.` | Send; wait | Same ID moves to Blocked; reason evidence recorded; unrelated fields preserved | UI Blocked section; DB sources/activity | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| LIFE-003 | P0 | Lifecycle | Blocked → in-progress | Blocked task | Click **Resume** | Click once; observe second browser if available | Same ID returns to In Progress and persists after refresh | UI, Socket.IO, DB | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| LIFE-004 | P0 | Lifecycle | In-progress → completed | In-progress task | UI **Done** or `The release checklist is complete.` | Complete task; wait/refresh | Same ID moves to Completed; source/activity added for chat path | UI and DB | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| LIFE-005 | P0 | Lifecycle | Pending → completed | Pending rollback-guide task | `The rollback guide is complete.` | Send; wait | Same pending task becomes Completed; no second task | UI and DB ID comparison | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| LIFE-006 | P0 | Lifecycle | Cancel and reopen stable task | Pending rollback-guide task | `Cancel the rollback guide; it is no longer required.` then UI **Reopen** | Wait after cancel; click Reopen | Same ID moves Cancelled then Pending; state survives refresh | UI, Socket.IO, DB | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: archive lifecycle tasks after preserving activity/source evidence.

### E. Assignment and participant resolution

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ASN-001 | P0 | Assignment | Accept exact observed identity | S2; homepage task exists | `Assign the homepage redesign task to Rahul Verma.` | Send; wait | Exact Rahul user ID assigned; `assignment_verification='observed_participant'`; UI labels observed | UI and DB | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| ASN-002 | P0 | Assignment | Reject alias ambiguity | Both Rahul accounts observed | `Assign the homepage redesign task to Rahul.` | Send; wait | No silent assignment or reassignment; durable review/validation disposition is acceptable | Task unchanged; extraction event | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| ASN-003 | P0 | Assignment | Reject unknown person | Vikram has no authenticated room message | `Assign the homepage redesign task to Vikram Ghost.` | Send; wait | Task remains unassigned/unchanged; no fabricated user ID | DB task/event | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| ASN-004 | P0 | Assignment | Change to another exact participant | S2; task assigned to Rahul | `Neha Kapoor will own the homepage redesign from now on.` | Send; wait | Same task ID reassigned to exact Neha ID; assignment links synchronized | UI; tasks and task_assignments | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: archive the assignment task; do not delete shared QA users.

### F. Deadline and timezone intelligence

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| DUE-001 | P0 | Deadline | Resolve tomorrow in room timezone | S3; room timezone `Asia/Calcutta` | `I will finish the accessibility review tomorrow.` | Record message timestamp; send | Stored calendar day is tomorrow in Asia/Calcutta, precision date, local end-of-day convention | Exact deadline columns and message timestamp | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUE-002 | P0 | Deadline | Resolve next Monday | S3; known local date | `I will finish the accessibility review next Monday.` | Send in a fresh room/task | Correct next Monday; no invented time precision | DB and UI | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUE-003 | P0 | Deadline | Resolve in two days | S3 | `I will finish the accessibility review in two days.` | Send; calculate expected local date | Stored date equals message local date + 2 days | DB | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUE-004 | P0 | Deadline | Preserve explicit datetime | S3 | `I will finish the accessibility review on [YYYY-MM-DD] at 11:30 PM.` | Send future value; wait | Precision datetime; exact instant/offset matches room timezone | DB columns; UI only secondary | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUE-005 | P0 | Boundary | Handle midnight and timezone boundary | S3; run once UTC and once Asia/Calcutta near 23:58 | `I will finish the timezone boundary check tomorrow.` | Send in each room; compare | Each room resolves from its own timezone/message timestamp; no one-day shift | DB exact values | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUE-006 | P0 | Invalid deadline | Avoid contradictory/impossible deadline | S3 | `Finish the accessibility review on February 30.` | Send; wait | No unsupported deadline stored; event abstains/quarantines or creates task without invented deadline | DB task/event | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: archive boundary tasks and restore room settings to the documented QA default.

### G. Duplicate prevention

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| DUP-001 | P0 | Deduplication | Suppress exact repeat | S3 | Send `I will complete the homepage redesign by Friday.` twice in separate bursts | Wait after each | One logical task, stable ID, sources may include both messages | UI; count and sources | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUP-002 | P0 | Deduplication | Suppress paraphrased commitment | Existing homepage task | `The homepage redesign is mine and I will have it done by Friday.` | Send; wait | Existing task updated/confirmed or unchanged; no equivalent second task | DB semantic/title inspection | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUP-003 | P0 | Deduplication | Treat change as update | Existing homepage task | `The homepage redesign deadline is now Monday.` | Send; wait | Same ID with new deadline; no duplicate | Before/after DB and UI | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DUP-004 | P0 | Reprocessing | Remain idempotent after refresh/re-enqueue | Existing homepage task | Refresh, then resend original commitment | Refresh; send; wait | No duplicate task/activity/extraction acceptance for identical processing | Counts in tasks, activity, event ledger | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: keep one row for persistence tests, archive extras only if a defect created them.

### H. Decision intelligence

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| DEC-001 | P0 | Decision | Keep option discussion unconfirmed | S3 | `We could use PostgreSQL, but MongoDB is still under consideration.` | Send; wait | No confirmed decision; proposed record or abstention is acceptable | Decisions DB/store; no visible Decisions tab | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DEC-002 | P0 | Decision | Create confirmed decision | S3 | `We decided to use PostgreSQL for the primary database.` | Send; wait | One confirmed decision with evidence and decided timestamp | DB; Socket.IO/store | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DEC-003 | P0 | Decision | Update/reject exact decision | DEC-002 exists | `The PostgreSQL decision is rejected because the hosting platform does not support it.` | Send; wait | Correct decision ID becomes rejected; unrelated decisions unchanged | DB ID/state/source | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DEC-004 | P0 | Decision | Update details without duplication | Confirmed database decision exists | `Update the database decision: PostgreSQL remains selected, but use managed backups.` | Send; wait | Same decision ID updated; no duplicate | DB and event ledger | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| DEC-005 | P0 | Decision | Preserve history on reversal | Existing database decision | `We are replacing the PostgreSQL decision. We decided to use MySQL because it is supported by the hosting platform.` | Send; wait | Old record becomes superseded; new confirmed record links `supersedes_decision_id`; evidence belongs to replacement | DB; socket store | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: preserve exported decision rows; clean the disposable room/database after the run. Decision cleanup is not available in the visible UI.

### I. Evidence and provenance

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| EVD-001 | P0 | Provenance | Attribute multiple supporting messages | S3/S2 | Requirement, owner, and deadline four-message sequence from test-data file | Send first three rapidly, then courtesy message; wait | Task sources include meaningful requirement/owner/deadline messages; courtesy message is not substituted as sole evidence | `workspace_item_sources` joined to messages | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| EVD-002 | P0 | Provenance | Preserve sources after refresh | EVD-001 task exists | No new message | Refresh/rejoin; inspect DB | Task remains and all source links remain | UI task; DB sources | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| EVD-003 | P0 | Room isolation | Reject cross-room source/mutation | Two rooms | Room A task; Room B `The security report is complete.` | Send in B; wait | Room A task is unchanged; B cannot cite A message as authorized evidence | DB room/task/source joins | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| EVD-004 | P0 | Invalid evidence | Reject missing/invalid source IDs | S4 mocked extraction response | Mock event with missing or cross-room evidence UUID | Process once | Event fails validation/quarantines; artifact and cursor behavior follow durable-failure rules | Event ledger, artifacts, cursor | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: retain sanitized message/task/source IDs in the run report; dispose of the room later.

### J. Quarantine and controlled recovery

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| QUA-001 | P1 | Quarantine | Persist ambiguous/low-confidence result | S4 or S3 | `Someone should prepare the launch checklist.` | Send or mock low confidence; wait | No unsupported mutation; durable `needs_review`/`awaiting_context`/failed-validation record | `ai_extraction_events` | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| QUA-002 | P1 | Recovery | Recover when later evidence resolves ambiguity | QUA-001 pending event; Asha observed | `Asha Mehta will prepare the launch checklist by Friday.` | Send later burst; wait | One accepted task; compatible pending event superseded/resolved; evidence preserved | Tasks and event ledger | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| QUA-003 | P1 | Idempotency | Avoid duplicate recovery | QUA-002 completed | Resend resolving message | Process again | Still one task and one accepted logical extraction; no repeated recovery side effects | Counts across tasks/activity/events | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: export quarantine/recovery rows before disposing of the database.

### K. Durable provider budget

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| BUD-001 | P0 | Provider budget | Reserve attempts for normal processing | S4 | `I will prepare the provider budget report.` | Process with mock success | One logical burst; one physical reservation/request; attempts row keyed to canonical message set | Budget row and `AI_GROQ_REQUEST` | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| BUD-002 | P0 | Provider budget | Enforce cap across retries/fallbacks | S4 mocks all attempts | Same message as BUD-001 in clean room | Drive retries and fallbacks | No more than 12 reservations/physical requests; thirteenth is blocked before provider invocation | Budget row, mock call counter, logs | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| BUD-003 | P0 | Restart durability | Preserve consumed budget across restart/rollback | S4 with persistent disposable PostgreSQL | `I will prepare the restart budget report.` | Consume attempts; force extraction rollback; restart backend; retry identical set | Attempt count continues; rollback/restart cannot reset it | DB before/after; mock calls | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| BUD-004 | P0 | Cancellation/dedup | Avoid attempts for superseded/duplicate enqueue | S4 | One normal UI message, then controlled intentional cancellation | Exercise HTTP + Socket enqueue and cancellation | Duplicate enqueue does not duplicate provider calls; cancellation before reservation causes no call/retry | Logs, mock counter, budget row | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: delete the disposable DB/container after exporting counters. Do not reproduce BUD-002 against a paid provider.

### L. Real-time synchronization

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| RT-001 | P1 | Real time | Synchronize task creation | S5 | `I will prepare the realtime QA report by Friday.` | Send in browser A; keep workspace open in B | One task appears in both without refresh or duplicate | Both UIs; socket `task_created` | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| RT-002 | P1 | Real time | Synchronize task status/edit | RT-001 task exists | Browser A clicks Start and edits description | Observe B | B receives same task ID/update and correct section/details | Both UIs; `task_updated` | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| RT-003 | P1 | Real time | Recover state after disconnect | S5; existing task | Disconnect B network; update in A; reconnect B | Wait for reconnect/rejoin; refresh if needed | No duplicate; B eventually reflects persisted state | UI, reconnect logs, get_tasks | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| RT-004 | P1 | Real time | Deliver decision events to store | S5/S3 | `We decided to hold the client meeting on Monday.` | Send in A; inspect B devtools/store | `decision_created` or update reaches B store once; DB matches; absence of visible Decisions tab is recorded | Socket/store and DB | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: archive the realtime task; dispose of the room after evidence capture.

### M. Persistence

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| PST-001 | P0 | Persistence | Persist task creation/update | Existing QA task | Change task title/description and status | Refresh, leave/rejoin room | Same task ID and latest persisted values return via `get_tasks` | UI and DB | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| PST-002 | P0 | Persistence | Persist decisions | S3; DEC-005 completed | No new message | Refresh/rejoin; inspect `get_decisions` response/store and DB | Decision states and supersession links remain | Network/socket devtools and DB | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| PST-003 | P0 | Session persistence | Recover after logout/login | QA user and existing room artifacts | Log out; sign in; rejoin saved/manual room | Chat and workspace reload persisted authorized data without duplication | UI; API/socket requests | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: none until the full run finishes; these rows are the persistence baseline.

### N. Failure and recovery

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| FAIL-001 | P0 | Transaction recovery | Roll back artifact/provenance failure | S4 | `I will prepare the rollback verification report.` | Inject DB failure during task/source persistence | No partial task/source/activity/event/cursor commit; retry can succeed once | DB transaction diff and logs | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| FAIL-002 | P0 | Provider recovery | Preserve cursors after timeout/exhaustion | S4 | `I will prepare the timeout recovery report.` | Mock timeout then success; separately exhaust fallbacks | Successful retry commits once; transient/exhausted run does not advance analysis cursor | Mock calls, cursor/event/task rows | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| FAIL-003 | P1 | Process interruption | Recover across backend restart | S4 persistent disposable DB | `I will prepare the interruption report.` | Stop process before commit; restart; enqueue/check | Pre-commit work rolls back and can retry without duplicate; committed data survives even if event emission was missed | DB, logs, refreshed UI | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| FAIL-004 | P1 | Network failure | Queue and synchronize offline chat safely | S1 | `I will prepare the offline synchronization report.` | Disable browser network; send; restore network | Message queues, syncs once, persists, and produces at most one task | UI status, messages/tasks count, logs | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: restore normal mocks/network and retain sanitized failure logs.

### O. Phase 1.1 regression

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| REG-001 | P1 | Debounce | Preserve eight-second debounce | S3 | Three task-detail messages within 3 seconds | Send rapidly; time processing | One debounced burst begins about eight seconds after latest unique enqueue | Timestamped logs | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REG-002 | P1 | Cursor | Preserve incremental cursor ordering | S3 | Two messages with controlled close timestamps | Send; inspect cursor; add third later | Each eligible message processed once in `(created_at,id)` order; cursor advances transactionally | messages/cursors/logs | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REG-003 | P1 | Locking | Prevent concurrent room processing | S4/two backend instances | One relevant burst | Trigger both workers | Only one holds advisory lock; loser schedules bounded retry; no duplicate artifact | Logs and DB counts | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REG-004 | P1 | Retry | Keep bounded retry behavior | S4 | Relevant message with first mocked provider failure | Process | One queued worker retry at most; provider budget applies across it | Logs, timer/call count, budget | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| REG-005 | P1 | Socket contract | Preserve existing task message contracts | S5 | Create/update/status/delete QA task | Observe event payloads and refresh | `get_tasks`, `task_created`, `task_updated`, `task_deleted` remain usable; historical optional fields do not break UI | Devtools, both browsers | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: stop the second backend instance and remove only disposable test data.

### P. Migrations 0005-0008

Environment: Docker/Podman or local PostgreSQL 15+, `psql` or Supabase CLI, `pgcrypto`, migration files 0001-0008, a fresh database, and a populated pre-0005 clone containing synthetic messages/tasks/cursors. No production connection string may be present.

| Test ID | Priority | Category | Objective | Preconditions | Test Data | Steps | Expected Result | Verification | Severity | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| MIG-001 | P1 | Migration | Fresh install in correct order | S6 empty DB | Migrations 0001-0008 | Apply sequentially; start backend | All statements succeed; runtime initializes; required objects exist | Migration output, catalog queries, backend startup | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| MIG-002 | P1 | Migration | Upgrade populated compatible schema | S6 populated pre-0005 snapshot | Synthetic messages, tasks, cursors, sources | Snapshot counts; apply 0005-0008 | Existing data preserved; cursors backfilled; persona flags/screening/task assignment fields correct | Before/after counts and sampled rows | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| MIG-003 | P1 | Schema | Verify constraints, FKs, indexes and RLS | MIG-001 DB | Invalid status, assignment verification, evidence/source and FK probes inside rollback transaction | Inspect catalogs; attempt invalid writes; rollback | Named checks/FKs/indexes/RLS exist and reject invalid data as designed | `pg_catalog`, `information_schema`, transaction output | Critical | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| MIG-004 | P1 | Initialization | Verify repeated runtime initialization | MIG-001 DB | Backend startup twice | Start/stop backend twice; compare schema/counts | Second initialization succeeds without duplicate constraints/indexes or data loss | Startup logs and catalog diff | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |
| MIG-005 | P1 | Rollback/recovery | Document one-time migration recovery | Disposable snapshot | Forced failure in a copied migration inside transaction | Restore snapshot/recreate DB; reapply original files | No production impact; recovery procedure is repeatable; no claim of unsupported down migration | Snapshot hashes, migration log | High | ☐ Not Tested / ☐ Pass / ☐ Fail / ☐ Needs Investigation / ☐ Blocked |

Cleanup: destroy both disposable database instances or volumes after exporting sanitized catalog/results. Migrations 0005-0008 have no down scripts; snapshot restore/recreation is the rollback method.

## 5. Read-only verification queries

Use only in the disposable QA database. Replace `$ROOM_ID` and IDs through your SQL client's safe variable facility.

```sql
SELECT id, room_id, title, status, priority, assigned_to_name,
       assigned_to_user_id, assignment_verification, deadline,
       deadline_precision, deadline_timezone, deadline_source_text,
       is_deleted, is_archived, created_at, updated_at
FROM tasks
WHERE room_id = '$ROOM_ID'
ORDER BY created_at;

SELECT s.workspace_item_id, s.item_type, s.message_id,
       m.room_id, m.sender_name, m.text, m.created_at
FROM workspace_item_sources s
JOIN messages m ON m.id = s.message_id
WHERE m.room_id = '$ROOM_ID'
ORDER BY m.created_at, m.id;

SELECT id, room_id, title, state, supersedes_decision_id,
       confidence, decided_at, created_at, updated_at
FROM decisions
WHERE room_id = '$ROOM_ID'
ORDER BY created_at;

SELECT id, event_type, proposed_target_id, evidence_message_ids,
       confidence, disposition, failure_reason, resolved_at
FROM ai_extraction_events
WHERE room_id = '$ROOM_ID'
ORDER BY created_at;

SELECT * FROM room_ai_cursors WHERE room_id = '$ROOM_ID';
SELECT message_id, classification, score, reconsider_count, screened_at, analyzed_at
FROM message_ai_screening WHERE room_id = '$ROOM_ID' ORDER BY screened_at;

SELECT room_id, burst_key, attempts, max_attempts, last_model,
       last_attempt_at, created_at, updated_at
FROM ai_provider_attempt_budgets
WHERE room_id = '$ROOM_ID'
ORDER BY created_at;
```

## 6. Defect-report template

- Test ID and run ID
- Result: Fail, Needs Investigation, or Blocked
- QA room and environment name; never include secrets
- Exact messages and send timestamps with timezone
- Expected versus actual behavior
- Task/decision/message IDs
- Sanitized screenshots, Socket.IO event, log stages, and read-only SQL output
- Reproduction frequency
- Cleanup performed

## 7. Execution summary sheet

| Priority | Planned | Pass | Fail | Needs Investigation | Blocked | Not Tested |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| P0 | 48 |  |  |  |  | 48 |
| P1 | 23 |  |  |  |  | 23 |
| P2 | 1 |  |  |  |  | 1 |
| **Total** | **72** |  |  |  |  | **72** |


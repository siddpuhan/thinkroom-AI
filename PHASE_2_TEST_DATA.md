# ThinkRoom AI Phase 2 Test Data

Use only a disposable QA room and non-production accounts. The dates below are examples; replace bracketed dates with future dates calculated in the configured room timezone before execution.

## Standard participants

| Name | Purpose | Setup requirement |
| --- | --- | --- |
| Asha Mehta | Primary tester and task owner | Authenticated account; send one ordinary message in the QA room first |
| Rahul Verma | Second participant and assignee | Separate authenticated account; send one ordinary message in the same room first |
| Neha Kapoor | Third participant and similar-name test subject | Separate authenticated account; send one ordinary message in the same room first |
| Rahul Mehta | Duplicate-first-name test subject | Separate authenticated account; send one ordinary message in the same room first |
| Vikram Ghost | Unknown person | Must not have an authenticated message in the room |

Suggested rooms:

- `phase2-qa-main-[date]`
- `phase2-qa-realtime-[date]`
- `phase2-qa-failure-[date]`
- `phase2-qa-migration-[date]`

## Task creation

Send each scenario as a new burst and wait at least 12 seconds before checking the workspace.

### TC-1 — Self commitment

> I will complete the homepage redesign by Friday.

### TC-2 — Named participant

> Rahul Verma will prepare the API documentation by Monday.

### TC-3 — Unassigned requirement

> We need to fix the login bug before the next release.

### TC-4 — Short commitment

> I'll review the pull request tomorrow.

### TC-5 — Explicit priority

> This is urgent: I will patch the authentication bypass by [future date].

## Task updates and matching

Create two initial tasks first:

> Asha Mehta will update the checkout API documentation by [future date A].

> Asha Mehta will update the billing API documentation by [future date B].

Then use one message per burst:

> Move the checkout API documentation deadline to [future date C].

> Make the billing API documentation task high priority.

> Rahul Verma will take over the checkout API documentation task.

> Add OAuth callback examples to the checkout API documentation task description.

> Move the API documentation deadline.

The final message is intentionally ambiguous and should not mutate either similar task without adequate context.

## Assignment

> Assign the homepage redesign task to Rahul Verma.

> Assign the homepage redesign task to Rahul.

> Assign the homepage redesign task to Vikram Ghost.

> Assign the homepage redesign task to Rahul Mehta.

> Neha Kapoor will own the homepage redesign from now on.

`Rahul` is intentionally an alias/ambiguous first name. It must not silently resolve when both Rahul accounts have participated.

## Deadlines

Record the exact send timestamp before each scenario.

> I will finish the accessibility review tomorrow.

> I will finish the accessibility review next Monday.

> I will finish the accessibility review in two days.

> I will finish the accessibility review on [YYYY-MM-DD].

> I will finish the accessibility review on [YYYY-MM-DD] at 11:30 PM.

> Move the accessibility review to midnight at the start of [YYYY-MM-DD].

> Finish the accessibility review on February 30.

For boundary testing, configure a disposable room as `Asia/Calcutta`, send at approximately 23:58 local time, and use:

> I will finish the timezone boundary check tomorrow.

Repeat in a UTC room and compare stored ISO instants and `deadline_timezone`.

## Task lifecycle

Create this baseline:

> I will prepare the release checklist.

Then send one message per burst:

> I started working on the release checklist.

> The release checklist is blocked because staging is unavailable.

> Staging is back; resume the release checklist.

> The release checklist is complete.

For a second baseline task:

> I will prepare the rollback guide.

> Cancel the rollback guide; it is no longer required.

> Reopen the rollback guide.

UI controls to test separately: **Start**, **Done**, **Resume** on a blocked task, and **Reopen** on a cancelled task. There is currently no completed-task Reopen button.

## Ambiguous and contextual messages

Send the paired messages in separate bursts, waiting at least 12 seconds between them:

1. `We should probably use PostgreSQL.`
2. `Sounds good.`

1. `MongoDB is one option, but PostgreSQL might also work.`
2. `Let's do that then.`

1. `The deployment is planned for today.`
2. `Actually, don't deploy today.`

1. `Asha Mehta owns the frontend migration.`
2. `I'll take care of it.`

1. `The API integration approach depends on the vendor limit.`
2. `That won't work because of the API limitation.`

Ordinary controls:

> Hey, how are you?

> Good morning!

> Okay, thanks!

> Haha, that's funny.

> See you tomorrow.

## Duplicate prevention

Send each line as a separate burst:

> I will complete the homepage redesign by Friday.

> I will complete the homepage redesign by Friday.

> The homepage redesign is mine and I will have it done by Friday.

> The homepage redesign deadline is now Monday.

Refresh the browser and send the original commitment once more. The expected result is one stable task whose deadline may be updated, not multiple equivalent tasks.

## Decision lifecycle

These results require database/store inspection because the current workspace has no Decisions tab.

> We could use PostgreSQL, but MongoDB is still under consideration.

> We decided to use PostgreSQL for the primary database.

> The PostgreSQL decision is rejected because the hosting platform does not support it.

> Update the database decision: PostgreSQL remains selected, but use managed backups.

> We are replacing the PostgreSQL decision. We decided to use MySQL because it is supported by the hosting platform.

Negative control:

> What do you think about PostgreSQL compared with MongoDB?

## Evidence and provenance

Send as separate messages in one conversation:

1. `The client requires an audit log before launch.`
2. `Rahul Verma, please implement the audit log.`
3. `The deadline is [future Monday].`
4. `Okay, thanks!`

Expected evidence should include the messages that establish requirement, owner, and deadline. The final courtesy message must not replace them as the source.

Cross-room negative setup:

- Room A: `Asha Mehta will prepare the security report.`
- Room B: `The security report is complete.`

Room B must not mutate Room A's task.

## Negative cases

> Maybe someone could eventually clean up the dashboard.

> The dashboard looks nice.

> Who wants to review the pull request?

> Rahul might be able to help next week.

> We discussed PostgreSQL today.

> @pm Should we prioritize the login bug?

The persona prompt and persona-authored reply should remain visible in chat but be excluded from normal extraction.

## Reliability scenarios

Use mocks or an isolated backend configuration. Do not exhaust a paid provider intentionally.

| Scenario | Input burst | Required control |
| --- | --- | --- |
| Debounce | Send `I will update the homepage.`, `It will be ready Friday.`, and `This is high priority.` within 3 seconds | Observe one logical processing burst after the eight-second window |
| HTTP/Socket duplicate enqueue | Send one message normally through the UI | Inspect logs: REST persistence and Socket.IO broadcast must not cause duplicate extraction |
| Timeout | `I will prepare the timeout recovery report.` | Mock provider first call timeout, second call success |
| Fallback exhaustion | `I will prepare the fallback report.` | Mock all configured models as unavailable |
| Budget restart | `I will prepare the restart budget report.` | Consume mocked reservations, restart backend, retry identical message set |
| Database rollback | `I will prepare the rollback verification report.` | Disposable DB; inject failure before transaction commit |
| Quarantine recovery | `Someone should prepare the launch checklist.` then later `Asha Mehta will prepare the launch checklist by Friday.` | Inspect extraction-event dispositions and artifact count |

## Cleanup

After recording results:

1. Use only QA-room task archive/trash controls where they are part of the test.
2. Delete disposable database/container instances rather than deleting production-like rows manually.
3. Revoke or rotate any temporary provider key used by the controlled environment.
4. Preserve sanitized logs and SQL result exports with the test run ID.
5. Never copy real chat content or credentials into defect reports.

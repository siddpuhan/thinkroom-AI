import test from "node:test";
import assert from "node:assert/strict";
import { GroqJsonParser } from "./services/ai/GroqJsonParser.js";
import { TaskService } from "./services/tasks/TaskService.js";
import { ExtractionContextBuilder } from "./services/ai/ExtractionContextBuilder.js";
import { GroqPromptManager } from "./services/ai/GroqPromptManager.js";
import { DecisionService } from "./services/decisions/DecisionService.js";
import { ExtractionEventService } from "./services/ai/ExtractionEventService.js";
import { logicalBurstKey, ProviderAttemptBudgetService } from "./services/ai/ProviderAttemptBudgetService.js";
import { DeadlineService } from "./services/ai/DeadlineService.js";
import { resolveObservedAssignee, safeTimezone } from "./services/ai/ExtractionContextBuilder.js";

const roomId = "room-phase2";
const messageId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const userId = "00000000-0000-4000-8000-000000000003";

function event(value: unknown) {
  return GroqJsonParser.parse(JSON.stringify({ schema_version: "2.0", events: [value] })).events[0] as any;
}

test("partial task updates preserve fields that were not supplied", async () => {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const current = { id: taskId, room_id: roomId, title: "Ship API", description: "", priority: "high", assigned_to_name: "Siddharth", assigned_to_user_id: userId, deadline: "2026-11-20T18:29:59.000Z" };
  const client = { query: async (sql: string, values: unknown[] = []) => {
    statements.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    if (sql.includes("SELECT * FROM tasks")) return { rows: [current] };
    if (sql.includes("UPDATE tasks SET")) return { rows: [{ ...current, deadline: values[0] }] };
    return { rows: [] };
  }};
  const update = event({ schema_version: "2.0", event_type: "update_task", confidence: 0.9, evidence_message_ids: [messageId], target_task_id: taskId, payload: { deadline: { iso: "2026-11-23T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "Monday" } } });
  const result = await TaskService.applyUpdateEvent(roomId, update, client);
  assert.equal(result.action, "updated");
  const updateSql = statements.find(item => item.sql.startsWith("UPDATE tasks SET"))!.sql;
  assert.match(updateSql, /deadline =/);
  assert.doesNotMatch(updateSql, /priority =/);
  assert.doesNotMatch(updateSql, /assigned_to_name =/);
});

test("explicit status events complete, block, cancel, and reopen stable task IDs", async () => {
  for (const status of ["completed", "blocked", "cancelled", "in_progress"] as const) {
    const queries: string[] = [];
    const client = { query: async (sql: string) => {
      queries.push(sql.replace(/\s+/g, " ").trim());
      if (sql.includes("SELECT * FROM tasks")) return { rows: [{ id: taskId, status: "pending" }] };
      if (sql.includes("UPDATE tasks SET status")) return { rows: [{ id: taskId, status }] };
      return { rows: [] };
    }};
    const statusEvent = event({ schema_version: "2.0", event_type: "change_task_status", confidence: 0.9, evidence_message_ids: [messageId], target_task_id: taskId, payload: { status } });
    const result = await TaskService.applyStatusEvent(roomId, statusEvent, client);
    assert.equal(result.task.status, status);
    assert.ok(queries.some(sql => sql.includes("INSERT INTO task_activity")));
  }
});

test("bounded context contains authoritative members, active tasks, and decisions", async () => {
  let call = 0;
  const client = { query: async () => {
    call++;
    if (call === 1) return { rows: [{ timezone: "Asia/Calcutta" }] };
    if (call === 2) return { rows: [{ user_id: userId, display_name: "Siddharth", aliases: ["Sid"] }] };
    if (call === 3) return { rows: [{ id: taskId, title: "Ship API", description: "", status: "in_progress", assigned_to_user_id: userId, assigned_to_name: "Siddharth", deadline: null, priority: "high", recent_activity: [], source_message_ids: [messageId] }] };
    return { rows: [] };
  }};
  const context = await ExtractionContextBuilder.build(roomId, [], [{ id: messageId }], client);
  const prompt = GroqPromptManager.getSystemPrompt("", context);
  assert.match(prompt, new RegExp(taskId));
  assert.match(prompt, new RegExp(userId));
  assert.match(prompt, /Asia\/Calcutta/);
  assert.equal(context.authorized_message_ids.has(messageId), true);
  assert.deepEqual(context.pending_events, []);
});

test("bounded context preserves active tasks and includes recently referenced completed tasks", async () => {
  const completedAt = "2026-11-15T11:39:20.652Z";
  const previousMessageId = "00000000-0000-4000-8000-000000000010";
  let taskSql = "";
  let taskValues: unknown[] = [];
  let call = 0;
  const client = { query: async (sql: string, values: unknown[] = []) => {
    call++;
    if (call === 1) return { rows: [{ timezone: "UTC" }] };
    if (call === 2) return { rows: [] };
    if (call === 3) {
      taskSql = sql.replace(/\s+/g, " ").trim();
      taskValues = values;
      return { rows: [{
        id: taskId, title: "Prepare project documentation for next review meeting", description: null,
        status: "completed", assigned_to_user_id: userId, assigned_to_name: "Siddharth",
        deadline: "2026-11-16T23:59:59.000Z", priority: "medium", completed_at: completedAt,
        recent_activity: [], source_message_ids: [previousMessageId]
      }] };
    }
    return { rows: [] };
  }};
  const context = await ExtractionContextBuilder.build(
    roomId,
    [{ id: previousMessageId }],
    [{ id: messageId }],
    client,
    "Updated task status to completed."
  );
  assert.equal(context.tasks[0].id, taskId);
  assert.equal(context.tasks[0].status, "completed");
  assert.equal(context.tasks[0].completed_at, completedAt);
  assert.deepEqual(context.tasks[0].source_message_ids, [previousMessageId]);
  assert.match(taskSql, /active_tasks/);
  assert.match(taskSql, /recent_completed_tasks/);
  assert.match(taskSql, /LIMIT 30/);
  assert.match(taskSql, /LIMIT 10/);
  assert.deepEqual(taskValues[1], [previousMessageId, messageId]);
});

test("ordinary matching excludes terminal and archived tasks and preserves deadlines", async () => {
  let selectSql = "";
  const client = { query: async (sql: string) => { selectSql = sql.replace(/\s+/g, " "); return { rows: [] }; } };
  await TaskService.findMatchingTask(roomId, "Recurring security review", null, "2026-11-20T00:00:00Z", client);
  assert.match(selectSql, /status IN \('pending', 'in_progress', 'blocked'\)/);
  assert.match(selectSql, /is_archived = false/);
});

test("new explicit commitment is created while an unrelated completed task remains unchanged", async () => {
  const completed = {
    id: taskId,
    room_id: roomId,
    title: "Prepare documents for the next meeting",
    status: "completed",
    assigned_to_name: "Siddharth",
    deadline: null
  };
  const inserted: any[] = [];
  const client = { query: async (sql: string, values: any[] = []) => {
    if (sql.includes("SELECT * FROM tasks WHERE room_id")) return { rows: [] };
    if (sql.includes("INSERT INTO tasks")) {
      const task = { id: "00000000-0000-4000-8000-000000000099", room_id: values[0], source_message_id: values[1], title: values[2], status: values[7], deadline: values[8] };
      inserted.push(task);
      return { rows: [task] };
    }
    return { rows: [] };
  }};
  const create = event({
    schema_version: "2.0",
    event_type: "create_task",
    confidence: 0.95,
    evidence_message_ids: [messageId],
    payload: {
      title: "Submit API testing documentation",
      initial_status: "pending",
      deadline: { iso: "2026-11-16T23:59:59Z", precision: "date", timezone: "UTC", source_text: "Monday" }
    }
  });

  const result = await TaskService.applyCreateEvent(roomId, create, client);

  assert.equal(result.action, "created");
  assert.equal(inserted[0].status, "pending");
  assert.equal(inserted[0].source_message_id, messageId);
  assert.equal(completed.status, "completed");
  assert.equal(completed.title, "Prepare documents for the next meeting");
});

test("deadline correction updates a completed task without reopening it and appends provenance", async () => {
  const correctionMessageId = "00000000-0000-4000-8000-000000000011";
  const originalMessageId = "00000000-0000-4000-8000-000000000012";
  const completedAt = "2026-11-15T11:39:20.652Z";
  const sources = new Set([originalMessageId]);
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const current = {
    id: taskId, room_id: roomId, title: "Prepare project documentation for next review meeting",
    description: null, status: "completed", completed_at: completedAt,
    assigned_to_name: "Siddharth", assigned_to_user_id: userId, priority: "medium",
    deadline: "2026-11-16T23:59:59.000Z", deadline_precision: "date",
    deadline_timezone: "UTC", deadline_source_text: "Monday"
  };
  const client = { query: async (sql: string, values: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    statements.push({ sql: normalized, values });
    if (normalized.startsWith("SELECT * FROM tasks")) return { rows: [current] };
    if (normalized.startsWith("UPDATE tasks SET")) {
      return { rows: [{
        ...current,
        deadline: values[0], deadline_precision: values[1],
        deadline_timezone: values[2], deadline_source_text: values[3]
      }] };
    }
    if (normalized.startsWith("INSERT INTO workspace_item_sources")) {
      sources.add(String(values[1]));
      return { rows: [] };
    }
    return { rows: [] };
  }};
  const correction = event({
    schema_version: "2.0", event_type: "update_task", confidence: 0.99,
    evidence_message_ids: [correctionMessageId], target_task_id: taskId,
    payload: {
      deadline: { iso: "2026-11-20T23:59:59+00:00", precision: "date", timezone: "UTC", source_text: "Friday" }
    }
  });
  const result = await TaskService.applyUpdateEvent(roomId, correction, client);
  assert.equal(result.action, "updated");
  assert.equal(result.task.status, "completed");
  assert.equal(result.task.completed_at, completedAt);
  assert.equal(result.task.deadline, "2026-11-20T23:59:59+00:00");
  assert.equal(sources.has(originalMessageId), true);
  assert.equal(sources.has(correctionMessageId), true);
  const updateSql = statements.find(item => item.sql.startsWith("UPDATE tasks SET"))!.sql;
  assert.doesNotMatch(updateSql, /status\s*=/);
  assert.doesNotMatch(updateSql, /completed_at\s*=/);
  assert.match(updateSql, /WHERE id = \$5 AND room_id = \$6/);
});

test("explicit correction reopens the same completed task, updates Friday, and preserves history and provenance", async () => {
  const correctionMessageId = "00000000-0000-4000-8000-000000000013";
  const originalMessageId = "00000000-0000-4000-8000-000000000014";
  const completedAt = "2026-11-15T11:39:20.652Z";
  const sources = new Set([originalMessageId]);
  const activities: Array<{ type: string; metadata: any }> = [{ type: "status_updated", metadata: { new_value: "completed" } }];
  const current: any = {
    id: taskId, room_id: roomId, title: "Prepare documentation work", status: "completed",
    completed_at: completedAt, cancelled_at: null, blocked_at: null,
    deadline: null, deadline_precision: null, deadline_timezone: null, deadline_source_text: null
  };
  let insertedTasks = 0;
  const client = { query: async (sql: string, values: any[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.startsWith("SELECT * FROM tasks")) return { rows: [current] };
    if (normalized.startsWith("INSERT INTO tasks")) { insertedTasks++; return { rows: [] }; }
    if (normalized.startsWith("UPDATE tasks SET")) {
      const statusIndex = normalized.match(/status = \$(\d+)/)?.[1];
      const deadlineIndex = normalized.match(/deadline = \$(\d+)/)?.[1];
      return { rows: [{
        ...current,
        status: statusIndex ? values[Number(statusIndex) - 1] : current.status,
        completed_at: null,
        deadline: deadlineIndex ? values[Number(deadlineIndex) - 1] : current.deadline
      }] };
    }
    if (normalized.startsWith("INSERT INTO workspace_item_sources")) {
      sources.add(String(values[1]));
      return { rows: [] };
    }
    if (normalized.startsWith("INSERT INTO task_activity")) {
      activities.push({ type: String(values[1]), metadata: JSON.parse(String(values[2])) });
      return { rows: [] };
    }
    return { rows: [] };
  }};
  const correction = event({
    schema_version: "2.0", event_type: "update_task", confidence: 0.99,
    evidence_message_ids: [correctionMessageId], target_task_id: taskId,
    payload: {
      status: "pending",
      deadline: { iso: "2026-11-20T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "Friday" }
    }
  });
  const result = await TaskService.applyUpdateEvent(roomId, correction, client);

  assert.equal(result.action, "updated");
  assert.equal(result.task.id, taskId);
  assert.equal(result.task.status, "pending");
  assert.equal(result.task.completed_at, null);
  assert.equal(result.task.deadline, "2026-11-20T23:59:59+05:30");
  assert.equal(insertedTasks, 0);
  assert.equal(sources.has(originalMessageId), true);
  assert.equal(sources.has(correctionMessageId), true);
  assert.deepEqual(activities[0], { type: "status_updated", metadata: { new_value: "completed" } });
  const reopenActivity = activities.find(item => item.type === "status_updated" && item.metadata.new_value === "pending");
  assert.equal(reopenActivity?.metadata.previous_value, "completed");
  assert.equal(reopenActivity?.metadata.previous_completed_at, completedAt);
  assert.deepEqual(reopenActivity?.metadata.evidence_message_ids, [correctionMessageId]);
});

test("explicit resumed-work correction reopens completed task as in_progress", async () => {
  const current = { id: taskId, room_id: roomId, status: "completed", completed_at: "2026-11-15T11:39:20.652Z" };
  const client = { query: async (sql: string, values: any[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.startsWith("SELECT * FROM tasks")) return { rows: [current] };
    if (normalized.startsWith("UPDATE tasks SET")) return { rows: [{ ...current, status: values[0], completed_at: null }] };
    return { rows: [] };
  }};
  const correction = event({
    schema_version: "2.0", event_type: "update_task", confidence: 0.99,
    evidence_message_ids: [messageId], target_task_id: taskId, payload: { status: "in_progress" }
  });
  const result = await TaskService.applyUpdateEvent(roomId, correction, client);
  assert.equal(result.task.status, "in_progress");
  assert.equal(result.task.completed_at, null);
});

test("reopen update rejects active and cross-room targets without mutation", async () => {
  for (const current of [
    { id: taskId, room_id: roomId, status: "pending" },
    null
  ]) {
    let updates = 0;
    const client = { query: async (sql: string) => {
      if (sql.includes("SELECT * FROM tasks")) return { rows: current ? [current] : [] };
      if (sql.includes("UPDATE tasks SET")) updates++;
      return { rows: [] };
    }};
    const correction = event({
      schema_version: "2.0", event_type: "update_task", confidence: 0.99,
      evidence_message_ids: [messageId], target_task_id: taskId, payload: { status: "pending" }
    });
    const result = await TaskService.applyUpdateEvent(roomId, correction, client);
    assert.ok(result.action === "invalid_transition" || result.action === "unmatched");
    assert.equal(updates, 0);
  }
});

test("active duplicate commitment replay is held while a different subject is created", async () => {
  const active = { id: taskId, title: "Submit API testing documentation", assigned_to_name: null, deadline: "2026-11-16T23:59:59Z", status: "pending" };
  let inserts = 0;
  const client = { query: async (sql: string) => {
    if (sql.includes("SELECT * FROM tasks WHERE room_id")) return { rows: [active] };
    if (sql.includes("INSERT INTO tasks")) { inserts++; return { rows: [] }; }
    return { rows: [] };
  }};
  const duplicate = event({ schema_version: "2.0", event_type: "create_task", confidence: 0.95, evidence_message_ids: [messageId], payload: { title: active.title, initial_status: "pending", deadline: { iso: active.deadline, precision: "date", timezone: "UTC", source_text: "Monday" } } });
  const result = await TaskService.applyCreateEvent(roomId, duplicate, client);
  assert.equal(result.action, "ambiguous");
  assert.equal(inserts, 0);
});

test("date-only Monday output is deterministically normalized from evidence time", () => {
  const normalized = DeadlineService.normalizeRelativeDateOnly("Monday", new Date("2026-11-15T06:36:59.157Z"), "UTC");
  assert.deepEqual(normalized, {
    iso: "2026-11-16T23:59:59+00:00",
    precision: "date",
    timezone: "UTC",
    source_text: "Monday"
  });
  assert.equal(DeadlineService.validate(normalized!), null);
});

test("Friday normalization remains deterministic in UTC and configured non-UTC rooms", () => {
  assert.deepEqual(
    DeadlineService.normalizeRelativeDateOnly("Friday", new Date("2026-11-15T11:40:17.331Z"), "UTC"),
    { iso: "2026-11-20T23:59:59+00:00", precision: "date", timezone: "UTC", source_text: "Friday" }
  );
  assert.deepEqual(
    DeadlineService.normalizeRelativeDateOnly("Friday", new Date("2026-11-15T11:40:17.331Z"), "Asia/Calcutta"),
    { iso: "2026-11-20T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "Friday" }
  );
});

test("cross-room or missing evidence is rejected instead of reassigned", () => {
  const create = event({ schema_version: "2.0", event_type: "create_task", confidence: 0.9, evidence_message_ids: [messageId], payload: { title: "Ship API", initial_status: "pending" } });
  assert.match(ExtractionEventService.validateEvidence(create, new Set()), /outside the authorized room context/);
  assert.equal(ExtractionEventService.validateEvidence(create, new Set([messageId])), null);
});

test("decision supersession preserves the old record and links the replacement", async () => {
  const decisionId = "00000000-0000-4000-8000-000000000004";
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    queries.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    if (sql.includes("UPDATE decisions SET state = 'superseded'")) return { rows: [{ id: decisionId, state: "superseded" }] };
    if (sql.includes("INSERT INTO decisions")) return { rows: [{ id: "00000000-0000-4000-8000-000000000005", state: "confirmed", supersedes_decision_id: decisionId }] };
    return { rows: [] };
  }};
  const supersede = event({ schema_version: "2.0", event_type: "supersede_decision", confidence: 0.95, evidence_message_ids: [messageId], target_decision_id: decisionId, payload: { replacement: { title: "Use MongoDB", description: "MongoDB is the final database choice", state: "confirmed" } } });
  const replacement = await DecisionService.supersede(roomId, supersede, client);
  assert.equal(replacement.supersedes_decision_id, decisionId);
  assert.ok(queries.some(item => item.sql.includes("UPDATE decisions SET state = 'superseded'")));
  assert.ok(queries.some(item => item.sql.includes("item_type, message_id") && item.sql.includes("'decision'")));
});

test("provenance failure rejects task creation so the worker transaction can roll back", async () => {
  const create = event({ schema_version: "2.0", event_type: "create_task", confidence: 0.9, evidence_message_ids: [messageId], payload: { title: "Ship API", initial_status: "pending" } });
  const client = { query: async (sql: string) => {
    if (sql.includes("SELECT * FROM tasks")) return { rows: [] };
    if (sql.includes("INSERT INTO tasks")) return { rows: [{ id: taskId, title: "Ship API" }] };
    if (sql.includes("INSERT INTO workspace_item_sources")) throw new Error("provenance unavailable");
    return { rows: [] };
  }};
  await assert.rejects(() => TaskService.applyCreateEvent(roomId, create, client), /provenance unavailable/);
});

test("provider attempt budget is stable across message ordering and hard-capped at twelve", async () => {
  assert.equal(logicalBurstKey(roomId, [messageId, taskId]), logicalBurstKey(roomId, [taskId, messageId, messageId]));
  let attempts = 0;
  const db = { query: async () => {
    if (attempts >= 12) return { rows: [] };
    attempts++;
    return { rows: [{ attempts }] };
  }};
  for (let index = 1; index <= 12; index++) {
    assert.deepEqual(await ProviderAttemptBudgetService.reserveAttempt(db, roomId, "stable-burst", "model"), { allowed: true, attempt: index });
  }
  assert.deepEqual(await ProviderAttemptBudgetService.reserveAttempt(db, roomId, "stable-burst", "model"), { allowed: false, attempt: 12 });
});

test("timezone fallback and deadline offsets are deterministic at boundaries", () => {
  assert.equal(safeTimezone("Asia/Calcutta"), "Asia/Calcutta");
  assert.equal(safeTimezone("Not/A-Timezone"), "UTC");
  assert.equal(DeadlineService.validate({ iso: "2026-11-20T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "November 20" }), null);
  assert.equal(DeadlineService.validate({ iso: "2026-11-20T23:59:59Z", precision: "date", timezone: "UTC", source_text: "November 20" }), null);
  assert.equal(DeadlineService.validate({ iso: "2026-11-21T00:05:00+05:30", precision: "datetime", timezone: "Asia/Calcutta", source_text: "12:05 AM" }), null);
  assert.match(DeadlineService.validate({ iso: "2026-11-20T23:59:59Z", precision: "date", timezone: "Asia/Calcutta", source_text: "November 20" }) || "", /does not match/);
  assert.match(DeadlineService.validate({ iso: "2026-11-20T00:00:00+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "November 20" }) || "", /end-of-day/);
});

test("accepted evidence can durably resolve an earlier quarantined event", async () => {
  let statement = "";
  const client = { query: async (sql: string) => { statement = sql.replace(/\s+/g, " ").trim(); return { rows: [] }; } };
  const accepted = event({ schema_version: "2.0", event_type: "create_task", confidence: 0.9, evidence_message_ids: [messageId], payload: { title: "Ship API", initial_status: "pending" } });
  await ExtractionEventService.supersedeResolvedQuarantine(roomId, accepted, client);
  assert.match(statement, /disposition = 'superseded'/);
  assert.match(statement, /evidence_message_ids &&/);
});

test("empty extraction disposition uses a stable idempotency fingerprint on recovery", async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    return { rows: [{ id: "empty-event" }] };
  }};

  const diagnostics = { has_summary: false, model: "mock-model", response_length: 36, relevance_classification: "relevant", relevance_score: 1, relevance_reasons: ["commitment"] };
  await ExtractionEventService.recordEmptyExtraction(roomId, [messageId], "response-hash", diagnostics, client);
  await ExtractionEventService.recordEmptyExtraction(roomId, [messageId], "response-hash", diagnostics, client);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].values[1], calls[1].values[1]);
  assert.match(calls[0].sql, /ON CONFLICT \(room_id, event_fingerprint\)/);
  assert.match(calls[0].sql, /'needs_review'/);
  assert.deepEqual(JSON.parse(String(calls[0].values[3])), {
    response_hash: "response-hash",
    has_summary: false,
    model: "mock-model",
    response_length: 36,
    relevance_classification: "relevant",
    relevance_score: 1,
    relevance_reasons: ["commitment"]
  });
});

test("assignment resolution requires the exact authenticated user ID and canonical name", () => {
  const duplicateNameUser = "00000000-0000-4000-8000-000000000099";
  const observed = [
    { user_id: userId, display_name: "Siddharth", aliases: ["Sid"], identity_status: "observed_authenticated" as const },
    { user_id: duplicateNameUser, display_name: "Siddharth", aliases: [], identity_status: "observed_authenticated" as const }
  ];
  assert.equal(resolveObservedAssignee(observed, { user_id: userId, display_name: "Siddharth" })?.user_id, userId);
  assert.equal(resolveObservedAssignee(observed, { user_id: userId, display_name: "Sid" }), null);
  assert.equal(resolveObservedAssignee(observed, { user_id: "00000000-0000-4000-8000-000000000098", display_name: "Siddharth" }), null);
});

test("applyStatusEvent and updateStatus scope writes by room_id and preserve original completed_at on repeated updates", async () => {
  const originalCompletedAt = "2026-11-10T10:00:00.000Z";
  let currentStatus = "pending";
  let currentCompletedAt: string | null = null;
  const updateQueries: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT * FROM tasks WHERE id = $1 AND room_id = $2")) {
        return values[0] === taskId && values[1] === roomId
          ? { rows: [{ id: taskId, room_id: roomId, status: currentStatus, completed_at: currentCompletedAt }] }
          : { rows: [] };
      }
      if (normalized.startsWith("UPDATE tasks SET status = $1")) {
        updateQueries.push({ sql: normalized, values });
        if (values[1] !== taskId || values[2] !== roomId) return { rows: [] };
        currentStatus = String(values[0]);
        currentCompletedAt = currentStatus === "completed" ? (currentCompletedAt || originalCompletedAt) : null;
        return { rows: [{ id: taskId, room_id: roomId, status: currentStatus, completed_at: currentCompletedAt }] };
      }
      return { rows: [] };
    }
  };

  // UI updateStatus sets completed_at and preserves it on repeated completed update
  const firstUi = await TaskService.updateStatus(taskId, "completed", roomId, userId, client);
  assert.equal(firstUi.completed_at, originalCompletedAt);
  const secondUi = await TaskService.updateStatus(taskId, "completed", roomId, userId, client);
  assert.equal(secondUi.completed_at, originalCompletedAt);

  // AI applyStatusEvent scopes UPDATE by room_id and clears completed_at when reopened/blocked
  const aiStatus = event({
    schema_version: "2.0",
    event_type: "change_task_status",
    target_task_id: taskId,
    confidence: 0.9,
    evidence_message_ids: [messageId],
    payload: { status: "blocked", reason: "Waiting on API key" }
  });
  const blocked = await TaskService.applyStatusEvent(roomId, aiStatus, client);
  assert.equal(blocked.action, "status_changed");
  assert.equal(blocked.task.completed_at, null);
  for (const q of updateQueries) {
    assert.match(q.sql, /WHERE id = \$2 AND room_id = \$3/);
    assert.match(q.sql, /COALESCE\(completed_at, NOW\(\)\)/);
  }
});

test("applyUpdateEvent does not emit spurious field_updated when deadline instant is unchanged", async () => {
  const activities: any[] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT * FROM tasks WHERE id = $1 AND room_id = $2")) {
        return {
          rows: [{
            id: taskId,
            room_id: roomId,
            status: "pending",
            title: "Ship API",
            deadline: new Date("2026-11-20T23:59:59.000Z"),
            deadline_precision: "date",
            deadline_timezone: "UTC",
            deadline_source_text: "Friday"
          }]
        };
      }
      if (normalized.startsWith("UPDATE tasks SET")) return { rows: [{ id: taskId, room_id: roomId }] };
      if (normalized.startsWith("INSERT INTO task_activity")) activities.push(JSON.parse(String(values[2])));
      return { rows: [] };
    }
  };

  const sameInstantUpdate = event({
    schema_version: "2.0",
    event_type: "update_task",
    target_task_id: taskId,
    confidence: 0.9,
    evidence_message_ids: [messageId],
    payload: {
      title: "Ship API v2",
      deadline: { iso: "2026-11-20T23:59:59+00:00", precision: "date", timezone: "UTC", source_text: "Friday" }
    }
  });
  await TaskService.applyUpdateEvent(roomId, sameInstantUpdate, client);
  assert.deepEqual(activities.map(a => a.field), ["title"]);
});

test("decision update clears decided_at on reversal, rejects superseded decisions, and supersede is atomic", async () => {
  const decisionId = "00000000-0000-4000-8000-000000000004";
  let state = "confirmed";
  let decidedAt: string | null = "2026-11-01T12:00:00.000Z";
  let replacementsInserted = 0;

  const client = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT * FROM decisions WHERE id = $1 AND room_id = $2")) {
        return values[0] === decisionId && values[1] === roomId
          ? { rows: [{ id: decisionId, room_id: roomId, state, decided_at: decidedAt }] }
          : { rows: [] };
      }
      if (normalized.startsWith("UPDATE decisions SET title =")) {
        if (state === "superseded") return { rows: [] };
        state = String(values[2] || state);
        if (state === "proposed" || state === "rejected") decidedAt = null;
        return { rows: [{ id: decisionId, room_id: roomId, state, decided_at: decidedAt }] };
      }
      if (normalized.startsWith("UPDATE decisions SET state = 'superseded'")) {
        if (values[0] !== decisionId || values[1] !== roomId || state === "superseded") return { rows: [] };
        state = "superseded";
        return { rows: [{ id: decisionId, room_id: roomId, state }] };
      }
      if (normalized.startsWith("INSERT INTO decisions")) {
        replacementsInserted++;
        return { rows: [{ id: `rep-${replacementsInserted}`, room_id: roomId, state: "confirmed", supersedes_decision_id: decisionId }] };
      }
      return { rows: [] };
    }
  };

  // Reversing confirmed -> rejected clears decided_at
  const reversed = await DecisionService.update(roomId, event({
    schema_version: "2.0",
    event_type: "update_decision",
    target_decision_id: decisionId,
    confidence: 0.9,
    evidence_message_ids: [messageId],
    payload: { state: "rejected" }
  }), client);
  assert.equal(reversed.state, "rejected");
  assert.equal(reversed.decided_at, null);

  // Concurrent/repeated supersession produces exactly 1 replacement
  const supersedeEv = event({
    schema_version: "2.0",
    event_type: "supersede_decision",
    target_decision_id: decisionId,
    confidence: 0.95,
    evidence_message_ids: [messageId],
    payload: { replacement: { title: "Use Postgres", description: "Postgres selected", state: "confirmed" } }
  });
  const [r1, r2] = await Promise.all([
    DecisionService.supersede(roomId, supersedeEv, client),
    DecisionService.supersede(roomId, supersedeEv, client)
  ]);
  assert.equal([r1, r2].filter(Boolean).length, 1);
  assert.equal(replacementsInserted, 1);

  // Updates to superseded decisions are rejected
  const afterSupersede = await DecisionService.update(roomId, event({
    schema_version: "2.0",
    event_type: "update_decision",
    target_decision_id: decisionId,
    confidence: 0.9,
    evidence_message_ids: [messageId],
    payload: { state: "confirmed" }
  }), client);
  assert.equal(afterSupersede, null);
});

test("DeadlineService normalizes today, tomorrow, and end of day across DST boundaries", () => {
  // Spring-forward day in America/New_York (2026-03-08: 02:00 EST -> 03:00 EDT)
  const springMorning = new Date("2026-03-08T06:00:00Z"); // 01:00 EST (-05:00) on 2026-03-08
  const springToday = DeadlineService.normalizeRelativeDateOnly("today", springMorning, "America/New_York");
  assert.equal(springToday?.iso, "2026-03-08T23:59:59-04:00");
  assert.equal(DeadlineService.validate(springToday!), null);

  const springEod = DeadlineService.normalizeRelativeDateOnly("by end of day", springMorning, "America/New_York");
  assert.equal(springEod?.iso, "2026-03-08T23:59:59-04:00");

  // Fall-back day in America/New_York (2026-11-01: 02:00 EDT -> 01:00 EST)
  const fallMorning = new Date("2026-11-01T05:00:00Z"); // 01:00 EDT (-04:00) on 2026-11-01
  const fallToday = DeadlineService.normalizeRelativeDateOnly("eod", fallMorning, "America/New_York");
  assert.equal(fallToday?.iso, "2026-11-01T23:59:59-05:00");
  assert.equal(DeadlineService.validate(fallToday!), null);

  const fallTomorrow = DeadlineService.normalizeRelativeDateOnly("by tomorrow", fallMorning, "America/New_York");
  assert.equal(fallTomorrow?.iso, "2026-11-02T23:59:59-05:00");
  assert.equal(DeadlineService.validate(fallTomorrow!), null);
});

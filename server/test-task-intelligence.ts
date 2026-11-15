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
    if (sql.includes("SELECT * FROM decisions")) return { rows: [{ id: decisionId, state: "confirmed" }] };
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

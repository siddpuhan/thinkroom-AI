import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AIWorker } from "./services/ai/AIWorker.js";
import { MessageRelevanceService, RelevanceMessage } from "./services/ai/MessageRelevanceService.js";
import { DocumentService } from "./services/documents/DocumentService.js";
import { NotesService } from "./services/notes/NotesService.js";
import { sanitizeProviderErrorMessage } from "./utils/groqClient.js";

const asMessages = (texts: string[]): RelevanceMessage[] => texts.map((text, index) => ({
  id: `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
  text,
  sender_name: "Tester"
}));

test("ordinary conversation is suppressed", () => {
  for (const text of [
    "Hey, how are you?",
    "Good morning.",
    "Haha, that's funny.",
    "Okay, thanks.",
    "See you tomorrow."
  ]) {
    const result = MessageRelevanceService.classifyBurst(asMessages([text]));
    assert.equal(result.classification, "ordinary", text);
  }
});

test("actionable, decision, technical, and project updates are relevant", () => {
  for (const text of [
    "Please complete the module by Friday.",
    "I'll handle the frontend.",
    "I will complete the homepage redesign by Friday.",
    "I need to prepare the database migration documentation by Monday.",
    "We decided to use PostgreSQL.",
    "Deployment is complete.",
    "The authentication API is failing.",
    "Meeting tomorrow at 3 PM."
  ]) {
    const result = MessageRelevanceService.classifyBurst(asMessages([text]));
    assert.equal(result.classification, "relevant", text);
  }
});

test("short replies inherit bounded meaningful context", () => {
  const cases = [
    ["Can you handle the authentication module?", "Sure, I'll do it."],
    ["Let's deploy on Friday.", "Actually, Monday."],
    ["Should we choose option A or option B?", "That's option B."]
  ];

  for (const [previous, current] of cases) {
    const result = MessageRelevanceService.classifyBurst(asMessages([current]), asMessages([previous]));
    assert.equal(result.classification, "relevant", `${previous} -> ${current}`);
  }
});

test("completion, cancellation, rescheduling, objections, and reference decisions inherit context", () => {
  const cases = [
    ["We should probably use PostgreSQL.", "Sounds good."],
    ["We should probably use PostgreSQL.", "Let's do that then."],
    ["Let's deploy today.", "Actually, don't deploy today."],
    ["We chose the previous approach.", "The previous approach isn't working."],
    ["Can you handle the frontend?", "I'll take care of it."],
    ["Let's deploy on Friday.", "Can we move this to Monday?"],
    ["Please finish the deployment.", "Done."],
    ["Let's use the current API.", "That won't work because of the API limitation."]
  ];

  for (const [previous, current] of cases) {
    const result = MessageRelevanceService.classifyBurst(asMessages([current]), asMessages([previous]));
    assert.equal(result.classification, "relevant", `${previous} -> ${current}`);
  }
});

test("context survives ordinary interjections and more than ten messages", () => {
  const history = asMessages([
    "Please complete the deployment.",
    ...Array.from({ length: 15 }, (_, index) => index % 2 ? "Okay, thanks." : "Good morning.")
  ]);
  const result = MessageRelevanceService.classifyBurst(asMessages(["Done."]), history);
  assert.equal(result.classification, "relevant");
});

test("uncertain organizational language is forwarded conservatively", () => {
  for (const text of ["Let's discuss this.", "We should change something.", "I think that's better."]) {
    const result = MessageRelevanceService.classifyBurst(asMessages([text]));
    assert.equal(result.classification, "ambiguous", text);
  }
});

test("negative signals never hide a strong signal in a mixed message or burst", () => {
  const message = MessageRelevanceService.classifyBurst(asMessages(["Okay, I'll handle the deployment tomorrow."]));
  assert.equal(message.classification, "relevant");

  const burst = MessageRelevanceService.classifyBurst(asMessages([
    "Good morning.",
    "Okay, thanks.",
    "Siddharth, please complete authentication by Friday."
  ]));
  assert.equal(burst.classification, "relevant");
  assert.equal(burst.relevantMessageIds.length, 1);
  assert.equal(burst.ordinaryMessageIds.length, 2);
});

test("enqueue is idempotent and persona messages never schedule extraction", () => {
  const originalSetTimeout = globalThis.setTimeout;
  let scheduled = 0;
  let scheduledDelay = 0;
  (globalThis as any).setTimeout = ((_callback: unknown, delay: number) => {
    scheduled++;
    scheduledDelay = delay;
    return { unref() {} };
  }) as any;

  try {
    const regular = {
      id: "enqueue-idempotency-message",
      text: "Please review the API.",
      sender_name: "Tester"
    };
    AIWorker.enqueueMessage("enqueue-idempotency-room", regular, io);
    AIWorker.enqueueMessage("enqueue-idempotency-room", regular, io);
    AIWorker.enqueueMessage("persona-room", {
      id: "persona-message",
      text: "@senior_dev please review this code",
      sender_name: "Tester"
    }, io);
    assert.equal(scheduled, 1);
    assert.equal(scheduledDelay, 8000);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("startup recovery re-enqueues persisted rooms that lost in-memory debounce timers", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const scheduled: Array<{ delay: number }> = [];
  let recoverySql = "";
  (globalThis as any).setTimeout = ((_callback: unknown, delay: number) => {
    scheduled.push({ delay });
    return { unref() {} };
  }) as any;

  try {
    AIWorker.setTestDependencies({
      pool: {
        async query(sql: string) {
          recoverySql = sql.replace(/\s+/g, " ").trim();
          return { rows: [
            { room_id: "recovery-room-a", id: "00000000-0000-4000-8000-000000000011", sender_id: "00000000-0000-4000-8000-000000000021" },
            { room_id: "recovery-room-b", id: "00000000-0000-4000-8000-000000000012", sender_id: null }
          ] };
        }
      },
      groqClient: { chat: { completions: { create: async () => undefined } } }
    });

    const recovered = await AIWorker.recoverPendingRooms(io);
    assert.equal(recovered, 2);
    assert.deepEqual(scheduled.map(item => item.delay), [8000, 8000]);
    assert.match(recoverySql, /LEFT JOIN room_ai_cursors/);
    assert.match(recoverySql, /last_screened_created_at/);
    assert.doesNotMatch(recoverySql, /m\.text/);
  } finally {
    AIWorker.resetTestState();
    globalThis.setTimeout = originalSetTimeout;
  }
});

interface FakeDbOptions {
  messages: Array<{ id: string; text: string; sender_name: string; created_at: Date; room_id?: string; ai_excluded_from_extraction?: boolean }>;
  reconsiderMessages?: Array<{ id: string; text: string; sender_name: string; created_at: Date; ai_excluded_from_extraction?: boolean }>;
  cursor?: {
    last_analyzed_message_id: string;
    last_analyzed_created_at_str: string;
    last_screened_message_id: string;
    last_screened_created_at_str: string;
  };
  lockAcquired?: boolean;
  providerBudgetExhausted?: boolean;
}

function createFakePool(options: FakeDbOptions) {
  const statements: string[] = [];
  const client = {
    async query(sql: string, values: any[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      statements.push(normalized);
      if (normalized.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: options.lockAcquired !== false }] };
      if (normalized.startsWith("SELECT last_analyzed_message_id")) return { rows: options.cursor ? [options.cursor] : [] };
      if (normalized.startsWith("SELECT m.id, m.text")) return { rows: options.reconsiderMessages || [] };
      if (normalized.includes("FROM messages") && normalized.includes("LIMIT 20")) return { rows: [] };
      if (normalized.startsWith("SELECT id, text, sender_name, created_at FROM messages")) {
        let rows = options.messages.filter(message =>
          !message.ai_excluded_from_extraction && (!message.room_id || message.room_id === values[0])
        );
        if (normalized.includes("created_at > $2::timestamptz")) {
          const boundary = new Date(values[1]).getTime();
          rows = rows.filter(message =>
            message.created_at.getTime() > boundary ||
            (message.created_at.getTime() === boundary && message.id > values[2])
          );
        }
        return { rows: rows.sort((left, right) => left.created_at.getTime() - right.created_at.getTime() || left.id.localeCompare(right.id)) };
      }
      if (normalized.startsWith("SELECT content FROM summaries")) return { rows: [] };
      if (normalized.startsWith("INSERT INTO ai_provider_attempt_budgets")) return { rows: options.providerBudgetExhausted ? [] : [{ attempts: 1 }] };
      return { rows: [] };
    },
    release() {}
  };
  return {
    statements,
    pool: { async connect() { return client; } }
  };
}

const io = { to: () => ({ emit: () => undefined }) } as any;

afterEach(() => AIWorker.resetTestState());

test("ordinary-only worker burst makes zero Groq calls and advances only screening", async () => {
  const message = { ...asMessages(["Hey, how are you?"])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  let groqCalls = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => { groqCalls++; } } } }
  });

  await AIWorker.processBurst("ordinary-room", null, io);

  assert.equal(groqCalls, 0);
  assert.ok(fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors") && sql.includes("last_screened_message_id")));
  assert.ok(!fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors (") && sql.includes("last_analyzed_message_id")));
  assert.ok(fake.statements.includes("COMMIT"));
});

test("persisted persona message followed by ordinary message never reaches extraction", async () => {
  const messages = [
    { ...asMessages(["@senior_dev please review this code"])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z"), ai_excluded_from_extraction: true },
    { ...asMessages(["Okay, thanks."])[0], id: "00000000-0000-0000-0000-000000000002", sender_name: "Tester", created_at: new Date("2026-01-01T00:00:01Z") }
  ];
  const fake = createFakePool({ messages });
  let groqCalls = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => { groqCalls++; } } } }
  });

  await AIWorker.processBurst("persona-persistence-room", null, io);

  assert.equal(groqCalls, 0);
  assert.ok(fake.statements.some(sql => sql.includes("ai_excluded_from_extraction")));
});

test("recent ordinary messages are reconsidered as new candidates when meaningful context arrives", async () => {
  const oldOrdinary = { ...asMessages(["Let's do that then."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const current = { ...asMessages(["We decided to use PostgreSQL."])[0], id: "00000000-0000-0000-0000-000000000002", sender_name: "Tester", created_at: new Date("2026-01-01T00:00:01Z") };
  const fake = createFakePool({ messages: [current], reconsiderMessages: [oldOrdinary] });
  let prompt = "";
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async (request: any) => {
      prompt = request.messages[1].content;
      return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
    } } } }
  });

  await AIWorker.processBurst("reconsider-room", null, io);

  assert.match(prompt, /Let's do that then/);
  assert.ok(fake.statements.some(sql => sql.includes("classification = 'analyzed'")));
});

test("cursor and reconsideration queries compare timestamptz values with stable UUID tie-breaking", async () => {
  const cursorTimestamp = "2026-01-01T00:00:00.000000Z";
  const cursorId = "00000000-0000-4000-8000-000000000010";
  const beforeCursor = {
    id: "00000000-0000-4000-8000-000000000001",
    text: "Before cursor",
    sender_name: "Tester",
    room_id: "timestamp-cursor-room",
    created_at: new Date("2025-12-31T23:59:59.999Z")
  };
  const sameTimestampLowerId = {
    id: "00000000-0000-4000-8000-000000000009",
    text: "Lower ID at cursor",
    sender_name: "Tester",
    room_id: "timestamp-cursor-room",
    created_at: new Date(cursorTimestamp)
  };
  const sameTimestampHigherId = {
    id: "00000000-0000-4000-8000-000000000011",
    text: "I will complete the homepage redesign by Friday.",
    sender_name: "Tester",
    room_id: "timestamp-cursor-room",
    created_at: new Date(cursorTimestamp)
  };
  const afterCursor = {
    id: "00000000-0000-4000-8000-000000000012",
    text: "I need to prepare the database migration documentation by Monday.",
    sender_name: "Tester",
    room_id: "timestamp-cursor-room",
    created_at: new Date("2026-01-01T00:00:01Z")
  };
  const otherRoom = {
    ...afterCursor,
    id: "00000000-0000-4000-8000-000000000013",
    text: "Other room must not be fetched",
    room_id: "other-room"
  };
  const fake = createFakePool({
    cursor: {
      last_analyzed_message_id: cursorId,
      last_analyzed_created_at_str: cursorTimestamp,
      last_screened_message_id: cursorId,
      last_screened_created_at_str: cursorTimestamp
    },
    messages: [otherRoom, afterCursor, sameTimestampLowerId, sameTimestampHigherId, beforeCursor],
    reconsiderMessages: []
  });
  let prompt = "";
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async (request: any) => {
      prompt = request.messages[1].content;
      return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
    } } } }
  });

  await AIWorker.processBurst("timestamp-cursor-room", null, io);

  const incrementalSql = fake.statements.find(sql =>
    sql.startsWith("SELECT id, text, sender_name, created_at FROM messages") && sql.includes("created_at > $2::timestamptz")
  );
  assert.ok(incrementalSql);
  assert.match(incrementalSql, /created_at = \$2::timestamptz AND id > \$3/);
  assert.match(incrementalSql, /WHERE room_id = \$1/);
  assert.match(incrementalSql, /ORDER BY created_at ASC, id ASC/);

  const reconsiderSql = fake.statements.find(sql => sql.startsWith("SELECT m.id, m.text"));
  assert.ok(reconsiderSql);
  assert.match(reconsiderSql, /m\.created_at >= \$2::timestamptz - INTERVAL '24 hours'/);
  assert.match(reconsiderSql, /m\.created_at < \$2::timestamptz/);
  assert.match(reconsiderSql, /m\.created_at = \$2::timestamptz AND m\.id < \$3/);
  assert.match(reconsiderSql, /s\.room_id = \$1/);
  assert.match(reconsiderSql, /LIMIT 10/);
  assert.doesNotMatch(prompt, /Before cursor|Lower ID at cursor|Other room/);
  assert.ok(prompt.indexOf(sameTimestampHigherId.id) < prompt.indexOf(afterCursor.id));
});

test("existing cursor with no newer messages performs no provider call or cursor advance", async () => {
  const cursorTimestamp = "2026-01-01T00:00:00.000000Z";
  const cursorId = "00000000-0000-4000-8000-000000000010";
  const fake = createFakePool({
    cursor: {
      last_analyzed_message_id: cursorId,
      last_analyzed_created_at_str: cursorTimestamp,
      last_screened_message_id: cursorId,
      last_screened_created_at_str: cursorTimestamp
    },
    messages: [{
      id: "00000000-0000-4000-8000-000000000009",
      text: "Already screened",
      sender_name: "Tester",
      room_id: "no-new-message-room",
      created_at: new Date(cursorTimestamp)
    }]
  });
  let providerCalls = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => { providerCalls++; } } } }
  });

  const outcome = await AIWorker.processBurst("no-new-message-room", null, io);

  assert.equal(outcome, "no_work");
  assert.equal(providerCalls, 0);
  assert.ok(fake.statements.includes("COMMIT"));
  assert.ok(!fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")));
});

test("relevant worker burst calls Groq and advances analyzed and screening cursors", async () => {
  const message = { ...asMessages(["Please deploy the backend by Friday."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  let groqCalls = 0;
  let responseFormat: any;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: {
      chat: { completions: { create: async (request: any) => {
        groqCalls++;
        responseFormat = request.response_format;
        return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [], summary: "Task created", summary_confidence: 0.9 }) } }] };
      } } }
    }
  });

  await AIWorker.processBurst("relevant-room", null, io);

  assert.equal(groqCalls, 1);
  assert.equal(responseFormat.type, "json_schema");
  assert.equal(responseFormat.json_schema.schema.properties.events.minItems, 1);
  const emptyDispositionIndex = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO ai_extraction_events") && sql.includes("'empty_extraction'"));
  const cursorIndex = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO room_ai_cursors (") && sql.includes("last_analyzed_message_id"));
  assert.ok(emptyDispositionIndex >= 0);
  assert.ok(cursorIndex > emptyDispositionIndex);
  assert.match(fake.statements[emptyDispositionIndex], /'needs_review'/);
  assert.ok(!fake.statements.some(sql => sql.startsWith("INSERT INTO summaries")));
  assert.ok(fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors (") && sql.includes("last_analyzed_message_id") && sql.includes("last_screened_message_id")));
  assert.ok(fake.statements.includes("COMMIT"));
});

test("unexpected provider response shape rolls back without advancing the cursor", async () => {
  const message = { ...asMessages(["I will complete the homepage redesign by Friday."])[0], sender_name: "Tester", created_at: new Date("2026-11-15T06:36:59Z") };
  const fake = createFakePool({ messages: [message] });
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ tasks: [] }) } }] }) } } }
  });

  await assert.rejects(() => AIWorker.processBurst("unexpected-shape-room", null, io), /Failed to parse Groq response/);

  assert.ok(fake.statements.includes("ROLLBACK"));
  assert.ok(!fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")));
});

test("model refusal or unusable output rolls back without advancing the cursor", async () => {
  const message = { ...asMessages(["I will complete the homepage redesign by Friday."])[0], sender_name: "Tester", created_at: new Date("2026-11-15T06:36:59Z") };
  const fake = createFakePool({ messages: [message] });
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: "I cannot comply with this request." } }] }) } } }
  });

  await assert.rejects(() => AIWorker.processBurst("refusal-room", null, io), /Failed to parse Groq response/);
  assert.ok(fake.statements.includes("ROLLBACK"));
  assert.ok(!fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")));
});

test("explicit valid abstention is durable before cursor advancement", async () => {
  const message = { ...asMessages(["I will handle it."])[0], id: "00000000-0000-4000-8000-000000000071", sender_name: "Tester", created_at: new Date("2026-11-15T06:36:59Z") };
  const fake = createFakePool({ messages: [message] });
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({
      schema_version: "2.0",
      events: [{ schema_version: "2.0", event_type: "abstain", confidence: 0.9, evidence_message_ids: [message.id], payload: { reason: "ambiguous_target", detail: "No unique task target" } }]
    }) } }] }) } } }
  });

  await AIWorker.processBurst("explicit-abstain-room", null, io);

  const abstainIndex = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO ai_extraction_events") && sql.includes("proposed_target_id"));
  const cursorIndex = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO room_ai_cursors (") && sql.includes("last_analyzed_message_id"));
  assert.ok(abstainIndex >= 0);
  assert.ok(cursorIndex > abstainIndex);
});

test("unusable extraction can be durably recovered on a bounded later attempt", async () => {
  const message = { ...asMessages(["I will complete the homepage redesign by Friday."])[0], sender_name: "Tester", created_at: new Date("2026-11-15T06:36:59Z") };
  const fake = createFakePool({ messages: [message] });
  let calls = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => {
      calls++;
      return { choices: [{ message: { content: calls === 1 ? "refusal" : JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
    } } } }
  });

  await assert.rejects(() => AIWorker.processBurst("recovery-after-unusable-room", null, io));
  const firstCursorCount = fake.statements.filter(sql => sql.startsWith("INSERT INTO room_ai_cursors")).length;
  await AIWorker.processBurst("recovery-after-unusable-room", null, io);

  assert.equal(firstCursorCount, 0);
  assert.equal(calls, 2);
  assert.ok(fake.statements.some(sql => sql.includes("'empty_extraction'") && sql.includes("ON CONFLICT")));
  assert.ok(fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")));
});

test("exact QA commitments create two distinct sourced tasks and remain idempotent", async () => {
  const homepageMessage = {
    id: "00000000-0000-4000-8000-000000000031",
    text: "I will complete the homepage redesign by Friday.",
    sender_name: "QA User",
    created_at: new Date("2026-11-15T05:13:54.755Z")
  };
  const migrationMessage = {
    id: "00000000-0000-4000-8000-000000000032",
    text: "I need to prepare the database migration documentation by Monday.",
    sender_name: "QA User",
    created_at: new Date("2026-11-15T05:16:41.682Z")
  };
  const tasks: any[] = [];
  const dispositions = new Map<string, string>();
  const statements: string[] = [];
  let providerCalls = 0;
  let budgetAttempts = 0;
  const client = {
    async query(sql: string, values: any[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      statements.push(normalized);
      if (normalized.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: true }] };
      if (normalized.startsWith("SELECT last_analyzed_message_id")) return { rows: [] };
      if (normalized.startsWith("SELECT m.id, m.text")) return { rows: [] };
      if (normalized.includes("FROM messages") && normalized.includes("LIMIT 20")) return { rows: [] };
      if (normalized.startsWith("SELECT id, text, sender_name, created_at FROM messages")) return { rows: [homepageMessage, migrationMessage] };
      if (normalized.startsWith("SELECT content FROM summaries")) return { rows: [] };
      if (normalized.startsWith("SELECT disposition FROM ai_extraction_events")) {
        const disposition = dispositions.get(values[1]);
        return { rows: disposition ? [{ disposition }] : [] };
      }
      if (normalized.startsWith("SELECT * FROM tasks WHERE room_id")) return { rows: tasks };
      if (normalized.startsWith("INSERT INTO tasks")) {
        const task = {
          id: `00000000-0000-4000-8000-${String(tasks.length + 41).padStart(12, "0")}`,
          room_id: values[0], source_message_id: values[1], title: values[2], description: values[3],
          assigned_to_name: values[4], assigned_to_user_id: values[5], priority: values[6],
          status: values[7], deadline: values[8], deadline_precision: values[9],
          deadline_timezone: values[10], deadline_source_text: values[11],
          assignment_verification: values[12], confidence: values[13], ai_generated: true
        };
        tasks.push(task);
        return { rows: [task] };
      }
      if (normalized.startsWith("INSERT INTO ai_extraction_events")) {
        dispositions.set(values[3], values[8]);
        return { rows: [{ disposition: values[8] }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async connect() { return client; },
    async query(sql: string) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      statements.push(normalized);
      if (normalized.startsWith("INSERT INTO ai_provider_attempt_budgets")) {
        budgetAttempts++;
        return { rows: [{ attempts: budgetAttempts }] };
      }
      return { rows: [] };
    }
  };
  const emitted: string[] = [];
  const testIo = { to: () => ({ emit: (name: string) => emitted.push(name) }) } as any;
  AIWorker.setTestDependencies({
    pool,
    groqClient: { chat: { completions: { create: async () => {
      providerCalls++;
      return { choices: [{ message: { content: JSON.stringify({
        schema_version: "2.0",
        summary: "Created two tasks",
        summary_confidence: 0.95,
        events: [
          {
            schema_version: "2.0", event_type: "create_task", confidence: 0.96,
            evidence_message_ids: [homepageMessage.id],
            payload: { title: "Complete homepage redesign", description: "Complete the homepage redesign", initial_status: "pending", deadline: { iso: "2026-11-18T23:59:59Z", precision: "datetime", timezone: "+00:00", source_text: "Friday" } }
          },
          {
            schema_version: "2.0", event_type: "create_task", confidence: 0.95,
            evidence_message_ids: [migrationMessage.id],
            payload: { title: "Prepare database migration documentation", description: "Prepare the database migration documentation", initial_status: "pending", deadline: { iso: "2026-11-21", precision: "date", timezone: "UTC", source_text: "Monday" } }
          }
        ]
      }) } }] };
    } } } }
  });

  await AIWorker.processBurst("qa-regression-room", null, testIo);
  await AIWorker.processBurst("qa-regression-room", null, testIo);

  assert.equal(providerCalls, 2);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map(task => task.title), ["Complete homepage redesign", "Prepare database migration documentation"]);
  assert.ok(tasks.every(task => task.room_id === "qa-regression-room" && task.status === "pending"));
  assert.deepEqual(tasks.map(task => task.deadline), ["2026-11-20T23:59:59+00:00", "2026-11-16T23:59:59+00:00"]);
  assert.equal(statements.filter(statement => statement.startsWith("INSERT INTO workspace_item_sources")).length, 2);
  assert.equal(emitted.filter(name => name === "task_created").length, 2);
  const lastTaskInsert = statements.map((statement, index) => ({ statement, index })).filter(item => item.statement.startsWith("INSERT INTO tasks")).at(-1)!.index;
  const summaryInsert = statements.findIndex(statement => statement.startsWith("INSERT INTO summaries"));
  assert.ok(summaryInsert > lastTaskInsert);
});

test("Groq failure rolls back without advancing either cursor", async () => {
  const message = { ...asMessages(["Please deploy the backend by Friday."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => {
      const error: any = new Error("mock provider rejection");
      error.status = 400;
      throw error;
    } } } }
  });

  await assert.rejects(() => AIWorker.processBurst("failure-room", null, io), /mock provider rejection/);

  assert.ok(fake.statements.includes("ROLLBACK"));
  assert.ok(!fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")));
});

test("queued Groq failure is retried automatically with bounded backoff", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers: Array<{ callback: () => unknown; delay: number; cancelled: boolean }> = [];
  (globalThis as any).setTimeout = ((callback: () => unknown, delay: number) => {
    const timer = { callback, delay, cancelled: false };
    timers.push(timer);
    return timer;
  }) as any;
  (globalThis as any).clearTimeout = ((timer: any) => { if (timer) timer.cancelled = true; }) as any;

  try {
    const message = { ...asMessages(["Please deploy the backend by Friday."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
    const fake = createFakePool({ messages: [message] });
    let attempts = 0;
    AIWorker.setTestDependencies({
      pool: fake.pool,
      groqClient: { chat: { completions: { create: async () => {
        attempts++;
        if (attempts === 1) {
          const error: any = new Error("first attempt fails");
          error.status = 400;
          throw error;
        }
        return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
      } } } }
    });

    AIWorker.enqueueMessage("automatic-retry-room", message, io);
    const debounce = timers.find(timer => timer.delay === 8000 && !timer.cancelled);
    assert.ok(debounce);
    await debounce.callback();

    const retry = timers.find(timer => timer.delay === 1000 && !timer.cancelled);
    assert.ok(retry);
    await retry.callback();
    assert.equal(attempts, 2);
  } finally {
    AIWorker.resetTestState();
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("advisory-lock contention schedules bounded retry instead of dropping work", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const scheduledDelays: number[] = [];
  (globalThis as any).setTimeout = ((_callback: () => unknown, delay: number) => {
    scheduledDelays.push(delay);
    return { delay };
  }) as any;

  try {
    const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
    const fake = createFakePool({ messages: [message], lockAcquired: false });
    AIWorker.setTestDependencies({ pool: fake.pool, groqClient: { chat: { completions: { create: async () => undefined } } } });
    const outcome = await AIWorker.processBurst("lock-contention-room", null, io);
    assert.equal(outcome, "contended");
    assert.deepEqual(scheduledDelays, [1000]);
  } finally {
    AIWorker.resetTestState();
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("in-process room contention schedules retry instead of dropping work", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  let releaseProvider!: () => void;
  let providerStarted!: () => void;
  const started = new Promise<void>(resolve => { providerStarted = resolve; });
  const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => {
      providerStarted();
      await providerGate;
      return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
    } } } }
  });

  const first = AIWorker.processBurst("in-process-contention-room", null, io);
  await started;
  const secondOutcome = await AIWorker.processBurst("in-process-contention-room", null, io);
  assert.equal(secondOutcome, "contended");
  releaseProvider();
  await first;
});

test("intentional cancellation is not sent to provider or retried", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  let attempts = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => { attempts++; } } } }
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(() => AIWorker.processBurst("cancelled-room", null, io, controller.signal), /superseded/i);
  assert.equal(attempts, 0);
  assert.equal(fake.statements.some(statement => statement.startsWith("INSERT INTO ai_provider_attempt_budgets")), false);
});

test("exhausted durable provider budget prevents physical requests and records durable review before cursor advancement", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message], providerBudgetExhausted: true });
  let physicalAttempts = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => { physicalAttempts++; } } } }
  });
  const outcome = await AIWorker.processBurst("budget-room", null, io);
  assert.equal(outcome, "processed");
  assert.equal(physicalAttempts, 0);
  const eventIdx = fake.statements.findIndex(statement => statement.startsWith("INSERT INTO ai_extraction_events"));
  const cursorIdx = fake.statements.findIndex(statement => statement.includes("last_analyzed_message_id = EXCLUDED"));
  assert.ok(eventIdx >= 0 && cursorIdx > eventIdx);
});

test("provider model fallback exhaustion is bounded and leaves cursors unchanged", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  let physicalAttempts = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => {
      physicalAttempts++;
      const error: any = new Error("model not found");
      error.status = 404;
      error.code = "model_not_found";
      throw error;
    } } } }
  });
  await assert.rejects(() => AIWorker.processBurst("fallback-room", null, io), /model not found/);
  assert.equal(physicalAttempts, 3);
  assert.equal(fake.statements.some(statement => statement.includes("last_analyzed_message_id = EXCLUDED")), false);
});

test("durably quarantined extraction advances the cursor only after quarantine persistence", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({
      schema_version: "2.0",
      events: [{ schema_version: "2.0", event_type: "create_task", confidence: 9, evidence_message_ids: [message.id], payload: { title: "Deploy backend", initial_status: "pending" } }]
    }) } }] }) } } }
  });
  await AIWorker.processBurst("quarantine-room", null, io);
  const quarantineIndex = fake.statements.findIndex(statement => statement.startsWith("INSERT INTO ai_extraction_events"));
  const cursorIndex = fake.statements.findIndex(statement => statement.includes("last_analyzed_message_id = EXCLUDED"));
  assert.ok(quarantineIndex >= 0);
  assert.ok(cursorIndex > quarantineIndex);
});

test("provider retry gets a fresh combined timeout signal", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  const signals: AbortSignal[] = [];
  let attempts = 0;
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async (_request: any, options: any) => {
      attempts++;
      signals.push(options.signal);
      if (attempts === 1) {
        const error: any = new Error("temporary provider error");
        error.status = 500;
        throw error;
      }
      return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
    } } } }
  });

  await AIWorker.processBurst("fresh-timeout-room", null, io, new AbortController().signal);
  assert.equal(attempts, 2);
  assert.notEqual(signals[0], signals[1]);
});

test("identical timestamps are ordered deterministically by message ID", async () => {
  const created_at = new Date("2026-01-01T00:00:00Z");
  const first = { id: "00000000-0000-0000-0000-000000000001", text: "Please review the API.", sender_name: "Tester", created_at };
  const second = { id: "00000000-0000-0000-0000-000000000002", text: "Please deploy the API.", sender_name: "Tester", created_at };
  const fake = createFakePool({ messages: [second, first] });
  let prompt = "";
  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async (request: any) => {
      prompt = request.messages[1].content;
      return { choices: [{ message: { content: JSON.stringify({ schema_version: "2.0", events: [] }) } }] };
    } } } }
  });

  await AIWorker.processBurst("same-timestamp-room", null, io);
  assert.ok(prompt.indexOf(first.id) < prompt.indexOf(second.id));
});

test("migration and runtime initialization define compatible screening schema", () => {
  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const migration = [
    fs.readFileSync(path.resolve(serverDir, "../supabase/migrations/0005_message_relevance_screening.sql"), "utf8"),
    fs.readFileSync(path.resolve(serverDir, "../supabase/migrations/0006_relevance_pipeline_corrections.sql"), "utf8")
  ].join("\n");
  const runtimeSchema = fs.readFileSync(path.resolve(serverDir, "config/db.ts"), "utf8");
  for (const token of ["ai_excluded_from_extraction", "last_screened_message_id", "last_screened_created_at", "message_ai_screening", "reconsider_count"]) {
    assert.match(migration, new RegExp(token));
    assert.match(runtimeSchema, new RegExp(token));
  }
});

test("HTTP logger redacts auth/cookie headers and sanitizeProviderErrorMessage redacts secrets", () => {
  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const loggerSource = fs.readFileSync(path.resolve(serverDir, "middleware/logger.ts"), "utf8");
  assert.match(loggerSource, /req\.headers\.authorization/);
  assert.match(loggerSource, /req\.headers\.cookie/);
  assert.match(loggerSource, /res\.headers\["set-cookie"\]/);

  const socketSource = fs.readFileSync(path.resolve(serverDir, "controllers/socketController.ts"), "utf8");
  assert.equal(socketSource.includes("decoded.email || decoded.id"), false);

  const sanitized = sanitizeProviderErrorMessage(
    "Failed with Bearer secret-jwt-12345 and gsk-abcdefgh123456 and cookie=session_abc"
  );
  assert.equal(sanitized.includes("secret-jwt-12345"), false);
  assert.equal(sanitized.includes("gsk-abcdefgh123456"), false);
  assert.equal(sanitized.includes("session_abc"), false);
});

test("DocumentService and NotesService propagate provenance errors when inside a transaction", async () => {
  const failingTxClient = {
    async query(sql: string) {
      if (sql.includes("INSERT INTO workspace_item_sources")) {
        throw new Error("simulated provenance FK failure");
      }
      return { rows: [] };
    }
  };

  await assert.rejects(
    DocumentService.recordSource(
      "00000000-0000-4000-8000-000000000101",
      "00000000-0000-4000-8000-000000000102",
      failingTxClient
    ),
    /simulated provenance FK failure/
  );

  await assert.rejects(
    NotesService.recordSource(
      "00000000-0000-4000-8000-000000000103",
      "00000000-0000-4000-8000-000000000102",
      failingTxClient
    ),
    /simulated provenance FK failure/
  );
});

test("explicit abstain persists with terminal rejected disposition before cursor advances", async () => {
  const message = { id: "00000000-0000-4000-8000-000000000001", text: "Please deploy the backend if needed.", sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  const eventCalls: any[] = [];
  const origConnect = fake.pool.connect;
  const wrappedClients = new WeakSet();
  fake.pool.connect = async () => {
    const client = await origConnect();
    if (!wrappedClients.has(client)) {
      wrappedClients.add(client);
      const innerQuery = client.query.bind(client);
      client.query = async (sql: string, values?: unknown[]) => {
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_extraction_events")) {
          eventCalls.push(values);
        }
        return innerQuery(sql, values);
      };
    }
    return client;
  };

  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => ({
      choices: [{ message: { content: JSON.stringify({
        schema_version: "2.0",
        events: [{
          schema_version: "2.0",
          event_type: "abstain",
          confidence: 0.9,
          evidence_message_ids: [message.id],
          payload: { reason: "not_actionable", detail: "Speculative comment only." }
        }]
      }) } }]
    }) } } }
  });

  await AIWorker.processBurst("abstain-terminal-room", null, io);
  assert.equal(eventCalls.length, 1);
  assert.equal(eventCalls[0][2], "abstain");
  assert.equal(eventCalls[0][8], "rejected");
  assert.ok(fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")));
});

test("provider refusal persists durable needs_review record, fabricates 0 tasks, and advances cursor", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  let attempts = 0;
  const eventCalls: any[] = [];
  const origConnect = fake.pool.connect;
  const wrappedClients = new WeakSet();
  fake.pool.connect = async () => {
    const client = await origConnect();
    if (!wrappedClients.has(client)) {
      wrappedClients.add(client);
      const innerQuery = client.query.bind(client);
      client.query = async (sql: string, values?: unknown[]) => {
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_extraction_events")) {
          eventCalls.push(values);
        }
        return innerQuery(sql, values);
      };
    }
    return client;
  };

  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => {
      attempts++;
      return { choices: [{ message: { content: "", refusal: "Cannot process request" } }] };
    } } } }
  });

  const outcome = await AIWorker.processBurst("refusal-room", null, io);
  assert.equal(outcome, "processed");
  assert.equal(attempts, 1);
  assert.equal(eventCalls.length, 1);
  assert.equal(eventCalls[0][1], "provider_refusal");
  assert.equal(fake.statements.some(sql => sql.includes("INSERT INTO tasks")), false);
  const eventIdx = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO ai_extraction_events"));
  const cursorIdx = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO room_ai_cursors"));
  assert.ok(eventIdx >= 0 && cursorIdx > eventIdx);
});

test("malformed output before retry exhaustion rolls back without advancing cursor, then final retry records durable needs_review", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message] });
  const eventCalls: any[] = [];
  const origConnect = fake.pool.connect;
  const wrappedClients = new WeakSet();
  fake.pool.connect = async () => {
    const client = await origConnect();
    if (!wrappedClients.has(client)) {
      wrappedClients.add(client);
      const innerQuery = client.query.bind(client);
      client.query = async (sql: string, values?: unknown[]) => {
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_extraction_events")) {
          eventCalls.push(values);
        }
        return innerQuery(sql, values);
      };
    }
    return client;
  };

  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => ({
      choices: [{ message: { content: "{not valid json" } }]
    }) } } }
  });

  // Initial attempt fails and rolls back without advancing cursor
  await assert.rejects(AIWorker.processBurst("malformed-room", null, io), /Failed to parse Groq response/);
  assert.equal(fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")), false);
  assert.ok(fake.statements.includes("ROLLBACK"));

  // Final retry failure records durable unresolved_burst and advances cursor so restart recovery does not loop
  const finalOutcome = await AIWorker.processBurst("malformed-room", null, io, undefined, { finalizeOnFailure: true });
  assert.equal(finalOutcome, "processed");
  assert.equal(eventCalls.length, 1);
  assert.equal(eventCalls[0][1], "unresolved_burst");
  assert.equal(fake.statements.some(sql => sql.includes("INSERT INTO tasks")), false);
  const eventIdx = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO ai_extraction_events"));
  const cursorIdx = fake.statements.findIndex(sql => sql.startsWith("INSERT INTO room_ai_cursors"));
  assert.ok(eventIdx >= 0 && cursorIdx > eventIdx);
});

test("budget exhaustion records durable unresolved_burst without scheduling another retry", async () => {
  const message = { ...asMessages(["Please deploy the backend."])[0], sender_name: "Tester", created_at: new Date("2026-01-01T00:00:00Z") };
  const fake = createFakePool({ messages: [message], providerBudgetExhausted: true });
  let providerCalls = 0;
  const eventCalls: any[] = [];
  const origConnect = fake.pool.connect;
  const wrappedClients = new WeakSet();
  fake.pool.connect = async () => {
    const client = await origConnect();
    if (!wrappedClients.has(client)) {
      wrappedClients.add(client);
      const innerQuery = client.query.bind(client);
      client.query = async (sql: string, values?: unknown[]) => {
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_extraction_events")) {
          eventCalls.push(values);
        }
        return innerQuery(sql, values);
      };
    }
    return client;
  };

  AIWorker.setTestDependencies({
    pool: fake.pool,
    groqClient: { chat: { completions: { create: async () => {
      providerCalls++;
      return { choices: [{ message: { content: "{}" } }] };
    } } } }
  });

  const outcome = await AIWorker.processBurst("budget-exhausted-room", null, io);
  assert.equal(outcome, "processed");
  assert.equal(providerCalls, 0);
  assert.equal(eventCalls.length, 1);
  assert.equal(eventCalls[0][1], "unresolved_burst");
  assert.equal(eventCalls[0][5], "provider_attempt_budget_exhausted");
  assert.equal((AIWorker as any).retryTimers.size, 0);
});

test("valid extraction followed by provenance failure on final retry rolls back without cursor or unresolved record, then recovers once", async () => {
  const message = {
    id: "00000000-0000-4000-8000-000000000701",
    text: "Please deploy the backend by Friday.",
    sender_name: "Tester",
    created_at: new Date("2026-01-01T00:00:00Z")
  };
  let failProvenance = true;
  let committedTasks = 0;
  let committedCursors = 0;
  let pendingTasks = 0;
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      statements.push(normalized);
      if (normalized === "BEGIN") {
        pendingTasks = 0;
        return { rows: [] };
      }
      if (normalized === "COMMIT") {
        committedTasks += pendingTasks;
        return { rows: [] };
      }
      if (normalized === "ROLLBACK") {
        pendingTasks = 0;
        return { rows: [] };
      }
      if (normalized.startsWith("SELECT pg_try_advisory_xact_lock")) return { rows: [{ acquired: true }] };
      if (normalized.startsWith("SELECT last_analyzed_message_id")) {
        return committedCursors > 0
          ? {
              rows: [{
                last_analyzed_message_id: message.id,
                last_analyzed_created_at_str: message.created_at.toISOString(),
                last_screened_message_id: message.id,
                last_screened_created_at_str: message.created_at.toISOString()
              }]
            }
          : { rows: [] };
      }
      if (normalized.startsWith("SELECT id, text, sender_name, created_at FROM messages WHERE room_id = $1 AND COALESCE") && !normalized.includes("created_at >")) {
        return { rows: committedCursors > 0 ? [] : [message] };
      }
      if (normalized.startsWith("SELECT timezone FROM room_ai_settings")) return { rows: [{ timezone: "UTC" }] };
      if (normalized.startsWith("INSERT INTO ai_provider_attempt_budgets")) return { rows: [{ attempts: 1 }] };
      if (normalized.startsWith("INSERT INTO tasks")) {
        pendingTasks++;
        return { rows: [{ id: "00000000-0000-4000-8000-000000000801", room_id: "provenance-fail-room", title: "Deploy the backend", status: "pending", assigned_to_name: null }] };
      }
      if (normalized.startsWith("INSERT INTO workspace_item_sources") && failProvenance) {
        const dbErr: any = new Error("simulated provenance constraint failure");
        dbErr.code = "23503";
        throw dbErr;
      }
      if (normalized.startsWith("INSERT INTO room_ai_cursors")) {
        committedCursors++;
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    query: client.query.bind(client),
    connect: async () => client
  };

  AIWorker.setTestDependencies({
    pool,
    groqClient: {
      chat: {
        completions: {
          create: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  schema_version: "2.0",
                  events: [{
                    schema_version: "2.0",
                    event_type: "create_task",
                    confidence: 0.95,
                    evidence_message_ids: [message.id],
                    payload: { title: "Deploy the backend", initial_status: "pending" }
                  }]
                })
              }
            }]
          })
        }
      }
    }
  });

  // Final retry fails during provenance persistence: must roll back, NOT record unresolved_burst, and NOT advance cursor
  await assert.rejects(
    AIWorker.processBurst("provenance-fail-room", null, io, undefined, { finalizeOnFailure: true }),
    /simulated provenance constraint failure/
  );
  assert.equal(committedTasks, 0);
  assert.equal(committedCursors, 0);
  assert.equal(statements.some(sql => sql.startsWith("INSERT INTO ai_extraction_events")), false);
  assert.equal(statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")), false);

  // Subsequent recovery succeeds and persists the task exactly once; repeated recovery creates 0 duplicates
  failProvenance = false;
  assert.equal(await AIWorker.processBurst("provenance-fail-room", null, io), "processed");
  assert.equal(committedTasks, 1);
  assert.equal(committedCursors, 1);
  assert.equal(await AIWorker.processBurst("provenance-fail-room", null, io), "no_work");
  assert.equal(committedTasks, 1);
});

test("database failure while saving provider refusal or unusable-output disposition rolls back without advancing cursor", async () => {
  const message = {
    id: "00000000-0000-4000-8000-000000000702",
    text: "Please deploy the backend.",
    sender_name: "Tester",
    created_at: new Date("2026-01-01T00:00:00Z")
  };

  for (const mode of ["refusal", "malformed"] as const) {
    const fake = createFakePool({ messages: [message] });
    const origConnect = fake.pool.connect;
    const wrapped = new WeakSet();
    fake.pool.connect = async () => {
      const client = await origConnect();
      if (!wrapped.has(client)) {
        wrapped.add(client);
        const innerQuery = client.query.bind(client);
        client.query = async (sql: string, values?: unknown[]) => {
          if (typeof sql === "string" && sql.includes("INSERT INTO ai_extraction_events")) {
            const dbErr: any = new Error("simulated DB outage during quarantine insert");
            dbErr.code = "57P01";
            throw dbErr;
          }
          return innerQuery(sql, values);
        };
      }
      return client;
    };

    AIWorker.setTestDependencies({
      pool: fake.pool,
      groqClient: {
        chat: {
          completions: {
            create: async () =>
              mode === "refusal"
                ? { choices: [{ message: { content: "", refusal: "Refused" } }] }
                : { choices: [{ message: { content: "{malformed" } }] }
          }
        }
      }
    });

    await assert.rejects(
      AIWorker.processBurst(`db-fail-${mode}-room`, null, io, undefined, { finalizeOnFailure: mode === "malformed" }),
      mode === "refusal" ? /simulated DB outage/ : /Failed to parse Groq response/
    );
    assert.ok(fake.statements.includes("ROLLBACK"));
    assert.equal(fake.statements.some(sql => sql.startsWith("INSERT INTO room_ai_cursors")), false);
  }
});

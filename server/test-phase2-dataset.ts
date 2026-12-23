import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const cases = fs.readFileSync(new URL("./evaluation/phase2-extraction.jsonl", import.meta.url), "utf8").trim().split("\n").map(line => JSON.parse(line));
const developmentCases = fs.readFileSync(new URL("./evaluation/phase2-development.jsonl", import.meta.url), "utf8").trim().split("\n").map(line => JSON.parse(line));
const lockedCases = fs.readFileSync(new URL("./evaluation/phase2-locked.jsonl", import.meta.url), "utf8").trim().split("\n").map(line => JSON.parse(line));

test("Phase 2 evaluation dataset has the locked 300-case composition", () => {
  assert.equal(cases.length, 300);
  assert.equal(cases.filter(item => item.split === "development").length, 200);
  assert.equal(cases.filter(item => item.split === "locked_evaluation").length, 100);
  assert.equal(developmentCases.length, 200);
  assert.equal(lockedCases.length, 100);
  assert.equal(developmentCases.some(dev => lockedCases.some(locked => locked.id === dev.id)), false);
  assert.deepEqual(Object.fromEntries([...new Set(cases.map(item => item.category))].map(category => [category, cases.filter(item => item.category === category).length])), {
    task_creation: 80, task_lifecycle: 60, decision: 50, ambiguous: 40, deduplication: 35, long_context_provenance: 35
  });
  assert.deepEqual(Object.fromEntries([...new Set(developmentCases.map(item => item.category))].map(category => [category, developmentCases.filter(item => item.category === category).length])), {
    task_creation: 53, task_lifecycle: 40, decision: 33, ambiguous: 27, deduplication: 23, long_context_provenance: 24
  });
});

test("every evaluation case carries identity, context, bursts, evidence, and expectations", () => {
  for (const item of cases) {
    assert.ok(item.room_members.length >= 3, item.id);
    assert.ok(item.room_timezone, item.id);
    assert.ok(item.messages.length, item.id);
    assert.ok(item.burst_boundaries.length, item.id);
    assert.ok(item.expected_events.length, item.id);
    for (const expected of item.expected_events) assert.ok(expected.evidence_message_ids?.length, item.id);
  }
});

test("Phase 2 migration and runtime bootstrap contain matching core schema", () => {
  const migration = fs.readFileSync(new URL("../supabase/migrations/0007_phase2_intelligence.sql", import.meta.url), "utf8");
  const reliabilityMigration = fs.readFileSync(new URL("../supabase/migrations/0008_phase2_reliability.sql", import.meta.url), "utf8");
  const runtime = fs.readFileSync(new URL("./config/db.ts", import.meta.url), "utf8");
  for (const token of ["assigned_to_user_id", "deadline_precision", "blocked_at", "public.decisions", "public.ai_extraction_events", "public.room_ai_settings", "idx_tasks_room_active_updated"]) {
    assert.ok(migration.includes(token), `migration missing ${token}`);
    assert.ok(runtime.includes(token), `runtime bootstrap missing ${token}`);
  }
  for (const token of ["public.ai_provider_attempt_budgets", "assignment_verification", "idx_ai_provider_attempt_budgets_updated"]) {
    assert.ok(reliabilityMigration.includes(token), `reliability migration missing ${token}`);
    assert.ok(runtime.includes(token), `runtime bootstrap missing ${token}`);
  }
});

test("migration sequence is contiguous through Phase 2.1", () => {
  const migrationDirectory = new URL("../supabase/migrations/", import.meta.url);
  const names = fs.readdirSync(migrationDirectory).filter(name => /^000[5-8]_.*\.sql$/.test(name)).sort();
  assert.deepEqual(names.map(name => name.slice(0, 4)), ["0005", "0006", "0007", "0008"]);
});

test("locked evaluation gold covers exact targets, evidence, status, assignee, deadline, duplicates, and abstention", () => {
  const events = lockedCases.flatMap(item => item.expected_events);
  assert.ok(events.some(event => event.target_task_id));
  assert.ok(events.every(event => Array.isArray(event.evidence_message_ids) && event.evidence_message_ids.length > 0));
  assert.ok(events.some(event => event.status));
  assert.ok(events.some(event => Object.hasOwn(event, "assignee_user_id")));
  assert.ok(events.some(event => event.deadline));
  assert.ok(events.some(event => event.duplicate_task_count === 0 || event.distinct_from_task_id));
  assert.ok(events.some(event => event.event_type === "abstain"));
});

test("frontend and Socket.IO retain Phase 2 lifecycle compatibility", () => {
  const workspace = fs.readFileSync(new URL("../src/components/tasks/AITaskWorkspace.jsx", import.meta.url), "utf8");
  const taskStore = fs.readFileSync(new URL("../src/store/taskStore.ts", import.meta.url), "utf8");
  const worker = fs.readFileSync(new URL("./services/ai/AIWorker.ts", import.meta.url), "utf8");
  const sockets = fs.readFileSync(new URL("./controllers/socketController.ts", import.meta.url), "utf8");
  for (const token of ['status="blocked"', 'status="cancelled"', '▶ Resume', '↻ Reopen', "decision_created", "decision_updated"]) {
    assert.ok(workspace.includes(token), `workspace missing ${token}`);
  }
  assert.ok(sockets.includes('socket.on("get_decisions"'));
  assert.ok(sockets.includes('socket.on("get_tasks"'));
  assert.match(worker, /eventName: 'task_updated'/);
  assert.match(workspace, /socket\.on\('task_updated', handleTaskUpdated\)/);
  assert.match(workspace, /handleTaskUpdated = \(task\) =>[\s\S]*?upsertTask\(task\)/);
  assert.match(taskStore, /tasks: \{ \.\.\.prev\.tasks, \[task\.id\]: task \}/);
  assert.match(workspace, /pendingCount = .*status === 'pending'/);
  assert.match(workspace, /completedCount = .*status === 'completed'/);
});

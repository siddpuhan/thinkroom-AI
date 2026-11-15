import test from "node:test";
import assert from "node:assert/strict";
import { GroqJsonParser } from "./services/ai/GroqJsonParser.js";

const messageId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const memberId = "00000000-0000-4000-8000-000000000003";

test("accepts a strict versioned task creation event", () => {
  const result = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0",
      event_type: "create_task",
      confidence: 0.91,
      evidence_message_ids: [messageId],
      payload: {
        title: "Complete payment integration",
        assignee: { user_id: memberId, display_name: "Siddharth" },
        deadline: { iso: "2026-11-20T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "by Friday" },
        initial_status: "in_progress"
      }
    }]
  }));
  assert.equal(result.events.length, 1);
  assert.equal(result.invalid_events.length, 0);
});

test("quarantines invalid events without discarding valid siblings", () => {
  const result = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [
      { schema_version: "2.0", event_type: "abstain", confidence: 0.6, evidence_message_ids: [messageId], payload: { reason: "ambiguous_target", detail: "Two tasks match" } },
      { schema_version: "2.0", event_type: "create_task", confidence: 5, evidence_message_ids: [messageId], payload: { title: "" } }
    ]
  }));
  assert.equal(result.events.length, 1);
  assert.equal(result.invalid_events.length, 1);
});

test("rejects destructive defaults, malformed evidence, and unsupported fields", () => {
  for (const event of [
    { schema_version: "2.0", event_type: "create_task", evidence_message_ids: [messageId], payload: { title: "Missing confidence" } },
    { schema_version: "2.0", event_type: "update_task", confidence: 0.8, evidence_message_ids: [messageId], payload: { priority: "medium" } },
    { schema_version: "2.0", event_type: "update_task", confidence: 0.8, evidence_message_ids: ["not-a-uuid"], target_task_id: taskId, payload: { priority: "medium" } },
    { schema_version: "2.0", event_type: "create_task", confidence: 0.8, evidence_message_ids: [messageId], payload: { title: "Bad date", deadline: { iso: "Friday-ish", precision: "date", timezone: "UTC", source_text: "Friday" } } },
    { schema_version: "2.0", event_type: "create_task", confidence: 0.8, evidence_message_ids: [messageId], payload: { title: "Extra field", invented: true } }
  ]) {
    const result = GroqJsonParser.parse(JSON.stringify({ schema_version: "2.0", events: [event] }));
    assert.equal(result.events.length, 0);
    assert.equal(result.invalid_events.length, 1);
  }
});

test("rejects malformed envelopes and legacy unversioned payloads", () => {
  assert.throws(() => GroqJsonParser.parse("not json"));
  assert.throws(() => GroqJsonParser.parse(JSON.stringify({ tasks: [] })));
});

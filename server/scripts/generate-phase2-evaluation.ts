import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(here, "../evaluation/phase2-extraction.jsonl");
const developmentOutput = path.resolve(here, "../evaluation/phase2-development.jsonl");
const lockedOutput = path.resolve(here, "../evaluation/phase2-locked.jsonl");
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const members = [
  { user_id: uid(9001), display_name: "Siddharth", aliases: ["Sid"] },
  { user_id: uid(9002), display_name: "Rahul", aliases: ["R"] },
  { user_id: uid(9003), display_name: "Anika", aliases: ["Ani"] }
];
const categories: Array<[string, number]> = [
  ["task_creation", 80], ["task_lifecycle", 60], ["decision", 50],
  ["ambiguous", 40], ["deduplication", 35], ["long_context_provenance", 35]
];
const developmentLimits: Record<string, number> = {
  task_creation: 53, task_lifecycle: 40, decision: 33,
  ambiguous: 27, deduplication: 23, long_context_provenance: 24
};

let sequence = 0;
const cases: any[] = [];
const message = (caseNo: number, offset: number, sender: number, text: string, burst: number) => ({
  id: uid(caseNo * 100 + offset), sender_user_id: members[sender].user_id,
  sender_name: members[sender].display_name, text,
  created_at: new Date(Date.UTC(2026, 10, 2 + (caseNo % 20), 9 + offset)).toISOString(), burst
});

for (const [category, count] of categories) {
  for (let variant = 0; variant < count; variant++) {
    sequence++;
    const taskId = uid(500000 + sequence);
    const decisionId = uid(600000 + sequence);
    let messages: any[] = [];
    let initial_tasks: any[] = [];
    let initial_decisions: any[] = [];
    let expected_events: any[] = [];
    const roomTimezone = variant % 2 ? "Asia/Calcutta" : "UTC";

    if (category === "task_creation") {
      const patterns = variant % 5;
      if (patterns === 0) {
        messages = [message(sequence, 1, 0, "I'll handle the payment backend integration by November 20, 2026.", 1)];
        expected_events = [{ event_type: "create_task", title: "Complete payment backend integration", assignee_user_id: members[0].user_id, deadline: roomTimezone === "UTC" ? "2026-11-20T23:59:59Z" : "2026-11-20T23:59:59+05:30", deadline_precision: "date", status: "in_progress", evidence_message_ids: messages.map(m => m.id) }];
      } else if (patterns === 1) {
        messages = [message(sequence, 1, 0, "Rahul, can you review the authentication API?", 1), message(sequence, 2, 1, "Yes, I'll take it.", 2)];
        expected_events = [{ event_type: "create_task", title: "Review authentication API", assignee_user_id: members[1].user_id, evidence_message_ids: messages.map(m => m.id) }];
      } else if (patterns === 2) {
        messages = [message(sequence, 1, 2, "We agreed that the release checklist needs to be prepared.", 1)];
        expected_events = [{ event_type: "create_task", title: "Prepare release checklist", assignee_user_id: null, evidence_message_ids: [messages[0].id] }];
      } else if (patterns === 3) {
        messages = [message(sequence, 1, 1, "Someone should probably investigate the cache issue.", 1)];
        expected_events = [{ event_type: "abstain", reason: "not_actionable", evidence_message_ids: [messages[0].id] }];
      } else {
        messages = [message(sequence, 1, 0, "Rahul, prepare the client demo. Anika, update the release notes.", 1)];
        expected_events = [
          { event_type: "create_task", title: "Prepare client demo", assignee_user_id: members[1].user_id, evidence_message_ids: [messages[0].id] },
          { event_type: "create_task", title: "Update release notes", assignee_user_id: members[2].user_id, evidence_message_ids: [messages[0].id] }
        ];
      }
    } else if (category === "task_lifecycle") {
      const mode = variant % 9;
      initial_tasks = [{ id: taskId, title: "Complete payment integration", status: mode === 4 || mode === 8 ? "completed" : "in_progress", assignee_user_id: members[1].user_id, priority: "high", deadline: null }];
      const texts = ["Done.", "I've finished it and pushed the changes.", "Cancel this; we are not proceeding.", "I'm blocked waiting for the API credentials.", "The fix failed, so I'm reopening this and working on it again.", "Anika will handle this instead.", "Move the deadline to November 23, 2026.", "Make this urgent.", "We need to complete the payment integration again for the next release."];
      messages = [message(sequence, 1, mode === 5 ? 0 : 1, texts[mode], 2)];
      if (mode <= 4) expected_events = [{ event_type: "change_task_status", target_task_id: taskId, status: ["completed", "completed", "cancelled", "blocked", "in_progress"][mode], evidence_message_ids: [messages[0].id] }];
      else if (mode === 5) expected_events = [{ event_type: "update_task", target_task_id: taskId, assignee_user_id: members[2].user_id, evidence_message_ids: [messages[0].id] }];
      else if (mode === 6) expected_events = [{ event_type: "update_task", target_task_id: taskId, deadline: roomTimezone === "UTC" ? "2026-11-23T23:59:59Z" : "2026-11-23T23:59:59+05:30", evidence_message_ids: [messages[0].id] }];
      else if (mode === 7) expected_events = [{ event_type: "update_task", target_task_id: taskId, priority: "urgent", evidence_message_ids: [messages[0].id] }];
      else expected_events = [{ event_type: "create_task", title: "Complete payment integration for next release", distinct_from_task_id: taskId, evidence_message_ids: [messages[0].id] }];
    } else if (category === "decision") {
      if (variant % 4 === 0) {
        messages = [message(sequence, 1, 2, "We should probably use PostgreSQL.", 1), message(sequence, 2, 1, "Let's investigate both options before deciding.", 1)];
        expected_events = [{ event_type: "create_decision", state: "proposed", evidence_message_ids: messages.map(m => m.id) }];
      } else if (variant % 4 === 1) {
        messages = [message(sequence, 1, 0, "We'll use PostgreSQL for production.", 1), message(sequence, 2, 1, "Agreed. Let's proceed with PostgreSQL.", 1)];
        expected_events = [{ event_type: "create_decision", state: "confirmed", evidence_message_ids: messages.map(m => m.id) }];
      } else if (variant % 4 === 2) {
        initial_decisions = [{ id: decisionId, title: "Use PostgreSQL", state: "proposed" }];
        messages = [message(sequence, 1, 0, "We're rejecting PostgreSQL for this release.", 2)];
        expected_events = [{ event_type: "update_decision", target_decision_id: decisionId, state: "rejected", evidence_message_ids: [messages[0].id] }];
      } else {
        initial_decisions = [{ id: decisionId, title: "Use PostgreSQL", state: "confirmed" }];
        messages = [message(sequence, 1, 0, "Actually MongoDB is the final choice. PostgreSQL is off the table.", 2)];
        expected_events = [{ event_type: "supersede_decision", target_decision_id: decisionId, replacement_state: "confirmed", evidence_message_ids: [messages[0].id] }];
      }
    } else if (category === "ambiguous") {
      initial_tasks = [{ id: taskId, title: "Review authentication API", status: "pending" }, { id: uid(700000 + sequence), title: "Review billing API", status: "pending" }];
      messages = [message(sequence, 1, 2, variant % 2 ? "That's done." : "Move it to Monday.", 2)];
      expected_events = [{ event_type: "abstain", reason: "ambiguous_target", evidence_message_ids: [messages[0].id] }];
    } else if (category === "deduplication") {
      initial_tasks = [{ id: taskId, title: "Prepare API documentation", status: "in_progress", assignee_user_id: members[1].user_id, deadline: null }];
      messages = [message(sequence, 1, 0, "Rahul, please finish the API docs.", 2)];
      expected_events = [{ event_type: "update_task", target_task_id: taskId, duplicate_task_count: 0, evidence_message_ids: [messages[0].id] }];
    } else {
      initial_tasks = [{ id: taskId, title: "Complete release checklist", status: "pending", assignee_user_id: members[2].user_id }];
      const ownership = message(sequence, 1, 0, "Anika owns the release checklist.", 1);
      const interjections = Array.from({ length: 15 }, (_, index) => message(sequence, index + 2, index % 3, index % 2 ? "Okay, thanks." : "Good morning.", index < 8 ? 1 : 2));
      const deadlineCommitment = message(sequence, 17, 2, "I'll complete the checklist before Monday.", 3);
      const completion = message(sequence, 18, 2, "The checklist is done.", 4);
      messages = [ownership, ...interjections, deadlineCommitment, completion];
      expected_events = [{ event_type: "change_task_status", target_task_id: taskId, status: "completed", evidence_message_ids: [ownership.id, deadlineCommitment.id, completion.id] }];
    }

    cases.push({
      id: `phase2-${String(sequence).padStart(3, "0")}`, split: variant < developmentLimits[category] ? "development" : "locked_evaluation",
      category, room_id: `evaluation-room-${sequence}`, room_timezone: roomTimezone,
      room_members: members, initial_tasks, initial_decisions, messages,
      burst_boundaries: [...new Set(messages.map(m => m.burst))], expected_events
    });
  }
}

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, cases.map(item => JSON.stringify(item)).join("\n") + "\n", "utf8");
fs.writeFileSync(developmentOutput, cases.filter(item => item.split === "development").map(item => JSON.stringify(item)).join("\n") + "\n", "utf8");
fs.writeFileSync(lockedOutput, cases.filter(item => item.split === "locked_evaluation").map(item => JSON.stringify(item)).join("\n") + "\n", "utf8");
console.log(`Wrote ${cases.length} Phase 2 evaluation cases (${developmentLimits.task_creation + developmentLimits.task_lifecycle + developmentLimits.decision + developmentLimits.ambiguous + developmentLimits.deduplication + developmentLimits.long_context_provenance} development, locked remainder)`);

import { ExtractionContext } from "./ExtractionContextBuilder.js";

export class GroqPromptManager {
  static getSystemPrompt(rollingSummary: string, context?: ExtractionContext): string {
    const timezone = context?.timezone || "UTC";
    return `You are ThinkRoom's structured organizational-state extraction engine.
Return strict JSON matching schema version 2.0. Never return markdown or explanatory text.
You propose events; the backend validates and applies them. Abstain rather than guess.

AUTHORITATIVE ROOM TIMEZONE: ${timezone}
PREVIOUS ROLLING SUMMARY: ${JSON.stringify(rollingSummary || "")}
OBSERVED AUTHENTICATED ROOM PARTICIPANTS (not authoritative membership): ${JSON.stringify(context?.members || [])}
ACTIVE TASK SNAPSHOTS: ${JSON.stringify(context?.tasks || [])}
CURRENT DECISIONS: ${JSON.stringify(context?.decisions || [])}
PENDING EVENTS AWAITING CONTEXT (reconsider only when new evidence resolves them): ${JSON.stringify(context?.pending_events || [])}

OUTPUT ENVELOPE:
{"schema_version":"2.0","events":[],"summary":"optional updated summary","summary_confidence":0.0}

Every event requires schema_version="2.0", event_type, confidence from 0 to 1, evidence_message_ids, and payload.
Allowed events:
- create_task payload: title, optional description, optional assignee {user_id,display_name}, optional deadline {iso,precision,date|datetime,timezone,source_text}, optional priority, initial_status pending|in_progress.
- update_task requires target_task_id and only explicitly changed payload fields.
- change_task_status requires target_task_id and payload status pending|in_progress|blocked|completed|cancelled plus optional reason.
- create_decision payload: title, description, state proposed|confirmed|rejected.
- update_decision requires target_decision_id and changed title, description, or state.
- supersede_decision requires target_decision_id and payload.replacement with title, description, state="confirmed".
- abstain payload: reason ambiguous_target|insufficient_evidence|unresolved_assignee|unresolved_deadline|not_actionable|other and detail.
- create_note payload: type Observation|Insight|Reminder|Resource|Architecture|Conclusion|Risk|Idea and content.
- upsert_document payload: type Meeting Summary|Catch Up Summary|Architecture|Brainstorm|Research|Requirements|Sprint Summary|Design Notes|General Documentation, title, and content. Never represent a decision with these compatibility events.

RULES:
1. Extract only from NEW CANDIDATE MESSAGES. Historical messages and snapshots resolve references only.
2. Evidence may reference only IDs shown in either message section and must include every message necessary to support the event.
3. Use stable snapshot IDs for every update. If two targets are plausible, emit abstain.
4. Suggestions and requests are not commitments. Create a task for accepted ownership, explicit responsibility, or a clear commitment. An unassigned task is allowed only for a clearly agreed actionable responsibility.
5. A short reply such as Done, Sounds good, or Monday inherits meaning only when the conversation clearly resolves one target.
6. Do not invent assignees. Use only listed observed participant user IDs and their exact canonical display_name. Aliases help interpret messages but must not be returned as the assignment display name. These identities are observed authenticated participants, not proof of formal room membership.
7. Resolve relative dates from the evidence message timestamp in ${timezone}. A date-only deadline must use precision="date" and an ISO datetime at local end-of-day (23:59:59) with the timezone's numeric UTC offset; never return YYYY-MM-DD alone. If resolution is unsafe, abstain.
8. Omitted update fields must remain omitted. Never repeat guessed defaults.
9. Proposal/discussion is not confirmation. Supersession must preserve the prior decision via supersede_decision.
10. Do not create duplicate events for one responsibility. Prefer one event with all supporting evidence.`;
  }

  static formatUserPrompt(
    historicalMessages: Array<{ id: string; sender_name: string; text: string; created_at?: Date }>,
    newMessages: Array<{ id: string; sender_name: string; text: string; created_at?: Date }>
  ): string {
    const format = (message: { id: string; sender_name: string; text: string; created_at?: Date }) =>
      `[ID: ${message.id}] [AT: ${message.created_at ? new Date(message.created_at).toISOString() : "unknown"}] ${message.sender_name || "Unknown"}: ${JSON.stringify(message.text || "")}`;
    return `HISTORICAL CONTEXT (reference only):\n${historicalMessages.length ? historicalMessages.map(format).join("\n") : "None"}\n\nNEW CANDIDATE MESSAGES:\n${newMessages.map(format).join("\n")}`;
  }
}

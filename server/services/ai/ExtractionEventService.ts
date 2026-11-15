import { createHash } from "node:crypto";
import { ExtractionEvent, InvalidExtractionEvent } from "./ExtractionContract.js";

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function eventFingerprint(roomId: string, event: unknown): string {
  return createHash("sha256").update(`${roomId}:${stable(event)}`).digest("hex");
}

export class ExtractionEventService {
  static validateEvidence(event: ExtractionEvent, authorizedMessageIds: Set<string>): string | null {
    for (const messageId of event.evidence_message_ids) {
      if (!authorizedMessageIds.has(messageId)) return `Evidence message ${messageId} is outside the authorized room context`;
    }
    return null;
  }

  static async createRecord(roomId: string, event: ExtractionEvent, disposition: string, client: any, failureReason?: string | null) {
    const result = await client.query(
      `INSERT INTO ai_extraction_events
         (room_id, schema_version, event_type, event_fingerprint, proposed_target_id,
          evidence_message_ids, confidence, payload, disposition, failure_reason, resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, $8::jsonb, $9, $10,
               CASE WHEN $9 IN ('accepted','rejected','failed_validation') THEN NOW() ELSE NULL END)
       ON CONFLICT (room_id, event_fingerprint)
       DO UPDATE SET disposition = EXCLUDED.disposition,
                     proposed_target_id = EXCLUDED.proposed_target_id,
                     evidence_message_ids = EXCLUDED.evidence_message_ids,
                     confidence = EXCLUDED.confidence,
                     payload = EXCLUDED.payload,
                     failure_reason = EXCLUDED.failure_reason,
                     resolved_at = EXCLUDED.resolved_at,
                     updated_at = NOW()
       RETURNING *`,
      [
        roomId,
        event.schema_version,
        event.event_type,
        eventFingerprint(roomId, event),
        "target_task_id" in event ? event.target_task_id : "target_decision_id" in event ? event.target_decision_id : null,
        event.evidence_message_ids,
        event.confidence,
        JSON.stringify(event.payload),
        disposition,
        failureReason || null
      ]
    );
    return result.rows[0];
  }

  static async quarantineInvalid(roomId: string, invalid: InvalidExtractionEvent, client: any) {
    await client.query(
      `INSERT INTO ai_extraction_events
         (room_id, schema_version, event_type, event_fingerprint, evidence_message_ids,
          confidence, payload, disposition, failure_reason, resolved_at)
       VALUES ($1, '2.0', $2, $3, ARRAY[]::uuid[], NULL, $4::jsonb, 'failed_validation', $5, NOW())
       ON CONFLICT (room_id, event_fingerprint) DO NOTHING`,
      [roomId, invalid.event_type, eventFingerprint(roomId, invalid.raw), JSON.stringify(invalid.raw), invalid.issues.join("; ").slice(0, 4000)]
    );
  }

  static async supersedeResolvedQuarantine(roomId: string, event: ExtractionEvent, client: any) {
    const targetId = "target_task_id" in event
      ? event.target_task_id
      : "target_decision_id" in event
        ? event.target_decision_id
        : null;
    await client.query(
      `UPDATE ai_extraction_events
       SET disposition = 'superseded', resolved_at = NOW(), updated_at = NOW(),
           failure_reason = COALESCE(failure_reason, 'Resolved by a later accepted extraction event')
       WHERE room_id = $1
         AND disposition IN ('awaiting_context', 'needs_review')
         AND evidence_message_ids && $2::uuid[]
         AND (event_type = $3 OR (proposed_target_id IS NOT NULL AND proposed_target_id = $4::uuid))`,
      [roomId, event.evidence_message_ids, event.event_type, targetId]
    );
  }
}

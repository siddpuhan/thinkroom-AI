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
  static async recordEmptyExtraction(
    roomId: string,
    evidenceMessageIds: string[],
    responseHash: string,
    diagnostics: {
      has_summary: boolean;
      model: string;
      response_length: number;
      relevance_classification: string;
      relevance_score: number;
      relevance_reasons: string[];
    },
    client: any
  ) {
    const diagnostic = {
      kind: "provider_empty_events",
      evidence_message_ids: [...evidenceMessageIds].sort(),
      response_hash: responseHash
    };
    const result = await client.query(
      `INSERT INTO ai_extraction_events
         (room_id, schema_version, event_type, event_fingerprint, evidence_message_ids,
          confidence, payload, disposition, failure_reason)
       VALUES ($1, '2.0', 'empty_extraction', $2, $3::uuid[], NULL, $4::jsonb,
               'needs_review', 'Provider returned a valid extraction envelope with no events')
       ON CONFLICT (room_id, event_fingerprint)
       DO UPDATE SET payload = EXCLUDED.payload,
                     disposition = EXCLUDED.disposition,
                     failure_reason = EXCLUDED.failure_reason,
                     updated_at = NOW()
       RETURNING *`,
      [
        roomId,
        eventFingerprint(roomId, diagnostic),
        evidenceMessageIds,
        JSON.stringify({ response_hash: responseHash, ...diagnostics })
      ]
    );
    return result.rows[0];
  }

  static async recordUnresolvedBurst(
    roomId: string,
    evidenceMessageIds: string[],
    eventType: "provider_refusal" | "unresolved_burst",
    failureReason: string,
    diagnostics: Record<string, unknown>,
    client: any
  ) {
    const diagnostic = {
      kind: eventType,
      evidence_message_ids: [...evidenceMessageIds].sort(),
      failure_reason: failureReason
    };
    const result = await client.query(
      `INSERT INTO ai_extraction_events
         (room_id, schema_version, event_type, event_fingerprint, evidence_message_ids,
          confidence, payload, disposition, failure_reason)
       VALUES ($1, '2.0', $2, $3, $4::uuid[], NULL, $5::jsonb, 'needs_review', $6)
       ON CONFLICT (room_id, event_fingerprint)
       DO UPDATE SET payload = EXCLUDED.payload,
                     disposition = EXCLUDED.disposition,
                     failure_reason = EXCLUDED.failure_reason,
                     updated_at = NOW()
       RETURNING *`,
      [
        roomId,
        eventType,
        eventFingerprint(roomId, diagnostic),
        evidenceMessageIds,
        JSON.stringify(diagnostics),
        failureReason.slice(0, 500)
      ]
    );
    return result.rows[0];
  }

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
    const rawRecord = invalid.raw && typeof invalid.raw === "object"
      ? invalid.raw as Record<string, unknown>
      : {};
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const evidenceMessageIds = Array.isArray(rawRecord.evidence_message_ids)
      ? [...new Set(rawRecord.evidence_message_ids.filter(
          (value): value is string => typeof value === "string" && uuidPattern.test(value)
        ))].slice(0, 20)
      : [];
    const diagnosticPayload = {
      raw_event: invalid.raw,
      validation_issues: invalid.validation_issues
    };
    await client.query(
      `INSERT INTO ai_extraction_events
         (room_id, schema_version, event_type, event_fingerprint, evidence_message_ids,
          confidence, payload, disposition, failure_reason, resolved_at)
       VALUES ($1, '2.0', $2, $3, $4::uuid[], NULL, $5::jsonb, 'failed_validation', $6, NOW())
       ON CONFLICT (room_id, event_fingerprint)
       DO UPDATE SET evidence_message_ids = EXCLUDED.evidence_message_ids,
                     payload = EXCLUDED.payload,
                     failure_reason = EXCLUDED.failure_reason,
                     disposition = EXCLUDED.disposition,
                     resolved_at = EXCLUDED.resolved_at,
                     updated_at = NOW()`,
      [
        roomId,
        invalid.event_type,
        eventFingerprint(roomId, invalid.raw),
        evidenceMessageIds,
        JSON.stringify(diagnosticPayload),
        invalid.issues.join("; ").slice(0, 4000)
      ]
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

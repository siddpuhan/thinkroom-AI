import { getDB } from "../../config/db.js";
import { RoomAuthorizationService, Queryable } from "../auth/roomAuthorization.service.js";

export type ReviewDisposition = "needs_review" | "awaiting_context" | "failed_validation";
export type ReviewCategory = "Task" | "Decision" | "Note" | "Document" | "Extraction" | "Provider" | "Other";

export interface SafeReviewItem {
  id: string;
  category: ReviewCategory;
  disposition: ReviewDisposition;
  timestamp: string;
  confidence: number | null;
  reasonLabel: string;
}

export interface ReviewListResult {
  items: SafeReviewItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

export function mapEventTypeToCategory(eventType: unknown): ReviewCategory {
  if (typeof eventType !== "string") return "Other";
  switch (eventType) {
    case "task_create":
    case "task_update":
    case "task_status_update":
    case "task_reopen":
      return "Task";
    case "decision_create":
    case "decision_supersede":
    case "decision_update":
      return "Decision";
    case "note_create":
      return "Note";
    case "document_upsert":
      return "Document";
    case "empty_extraction":
    case "unresolved_burst":
      return "Extraction";
    case "provider_refusal":
      return "Provider";
    default:
      return "Other";
  }
}

export function mapSanitizedReasonLabel(
  eventType: unknown,
  disposition: unknown,
  failureReason: unknown
): string {
  if (disposition === "awaiting_context") {
    return "Waiting for additional room context";
  }
  if (disposition === "failed_validation") {
    return "Extraction output failed schema or room validation";
  }
  if (eventType === "empty_extraction") {
    return "No actionable items found in burst";
  }
  if (eventType === "provider_refusal") {
    return "AI provider declined to process this burst";
  }
  if (eventType === "unresolved_burst") {
    return "AI extraction could not complete within retry budget";
  }

  const reason = typeof failureReason === "string" ? failureReason.toLowerCase() : "";
  if (reason.includes("confidence")) {
    return "Low confidence extraction requires review";
  }
  if (reason.includes("outside the authorized room")) {
    return "Referenced evidence was outside room context";
  }
  if (reason.includes("member") || reason.includes("assignee")) {
    return "Assignee could not be matched to a room member";
  }
  if (reason.includes("deadline")) {
    return "Deadline could not be resolved";
  }
  return "Extraction requires manual review";
}

function toSafeDisposition(value: unknown): ReviewDisposition {
  if (value === "awaiting_context" || value === "failed_validation") {
    return value;
  }
  return "needs_review";
}

export class ExtractionReviewService {
  static async listReviewItems(
    roomId: unknown,
    options: { limit?: unknown; offset?: unknown } = {},
    dbOrClient?: Queryable
  ): Promise<ReviewListResult> {
    const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(roomId);
    if (!normalizedRoomId) {
      throw new Error("Unauthorized room access");
    }

    const rawLimit = Number(options.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : DEFAULT_LIMIT;
    const rawOffset = Number(options.offset);
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;

    const db: Queryable = dbOrClient || getDB();

    const countResult = await db.query(
      `SELECT COUNT(*)::int AS total
       FROM ai_extraction_events e
       LEFT JOIN ai_extraction_review_dismissals d
         ON d.extraction_event_id = e.id AND d.room_id = e.room_id
       WHERE e.room_id = $1
         AND d.id IS NULL
         AND (
           (e.disposition IN ('needs_review', 'awaiting_context') AND e.resolved_at IS NULL)
           OR e.disposition = 'failed_validation'
         )`,
      [normalizedRoomId]
    );
    const total = Number(countResult.rows[0]?.total || 0);

    const rowsResult = await db.query(
      `SELECT e.id, e.event_type, e.disposition, e.confidence, e.failure_reason, e.created_at, e.updated_at
       FROM ai_extraction_events e
       LEFT JOIN ai_extraction_review_dismissals d
         ON d.extraction_event_id = e.id AND d.room_id = e.room_id
       WHERE e.room_id = $1
         AND d.id IS NULL
         AND (
           (e.disposition IN ('needs_review', 'awaiting_context') AND e.resolved_at IS NULL)
           OR e.disposition = 'failed_validation'
         )
       ORDER BY COALESCE(e.updated_at, e.created_at) DESC, e.id DESC
       LIMIT $2 OFFSET $3`,
      [normalizedRoomId, limit, offset]
    );

    const items: SafeReviewItem[] = rowsResult.rows.map((row: any) => {
      const ts = row.updated_at || row.created_at;
      const confidence = typeof row.confidence === "number" && Number.isFinite(row.confidence)
        ? row.confidence
        : null;
      return {
        id: row.id,
        category: mapEventTypeToCategory(row.event_type),
        disposition: toSafeDisposition(row.disposition),
        timestamp: ts instanceof Date ? ts.toISOString() : String(ts || ""),
        confidence,
        reasonLabel: mapSanitizedReasonLabel(row.event_type, row.disposition, row.failure_reason),
      };
    });

    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }

  /**
   * Durably dismisses a review item for the room without modifying
   * ai_extraction_events (disposition, evidence_message_ids, resolved_at)
   * or AI screening/analysis cursors. Idempotent under repeated/concurrent calls.
   */
  static async dismissReviewItem(
    roomId: unknown,
    reviewItemId: unknown,
    dismissedByUserId: string | null,
    dbOrClient?: Queryable
  ): Promise<{ reviewItemId: string; dismissed: boolean }> {
    const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(roomId);
    if (!normalizedRoomId) {
      throw new Error("Unauthorized room access");
    }
    if (!RoomAuthorizationService.isValidUuid(reviewItemId)) {
      throw new Error("Invalid reviewItemId");
    }

    const db: Queryable = dbOrClient || getDB();
    const normalizedEventId = reviewItemId.trim();

    const eventCheck = await db.query(
      `SELECT id
       FROM ai_extraction_events
       WHERE id = $1
         AND room_id = $2
         AND (
           (disposition IN ('needs_review', 'awaiting_context') AND resolved_at IS NULL)
           OR disposition = 'failed_validation'
         )
       LIMIT 1`,
      [normalizedEventId, normalizedRoomId]
    );
    if (!eventCheck.rows[0]) {
      throw new Error("Review item not found");
    }

    await db.query(
      `INSERT INTO ai_extraction_review_dismissals (room_id, extraction_event_id, dismissed_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (room_id, extraction_event_id) DO NOTHING`,
      [normalizedRoomId, normalizedEventId, dismissedByUserId || null]
    );

    return {
      reviewItemId: normalizedEventId,
      dismissed: true,
    };
  }
}

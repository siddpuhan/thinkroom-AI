import { getDB } from "../../config/db.js";
import { RoomAuthorizationService, Queryable } from "../auth/roomAuthorization.service.js";

export type WorkspaceItemType = "task" | "decision" | "note";

export interface SourceMessagePreview {
  id: string;
  sender_id: string | null;
  sender_name: string;
  created_at: string;
  preview: string;
  truncated: boolean;
}

export interface ItemSourceEvidenceResult {
  itemType: WorkspaceItemType;
  itemId: string;
  sources: SourceMessagePreview[];
  unavailableCount: number;
}

const VALID_ITEM_TYPES = new Set<WorkspaceItemType>(["task", "decision", "note"]);
const MAX_SOURCES = 20;
const MAX_PREVIEW_CHARS = 240;

export function isValidWorkspaceItemType(value: unknown): value is WorkspaceItemType {
  return typeof value === "string" && VALID_ITEM_TYPES.has(value as WorkspaceItemType);
}

export function buildMessagePreview(rawText: unknown): { preview: string; truncated: boolean } {
  const normalized = typeof rawText === "string"
    ? rawText.replace(/\s+/g, " ").trim()
    : "";
  if (normalized.length <= MAX_PREVIEW_CHARS) {
    return { preview: normalized, truncated: false };
  }
  return {
    preview: `${normalized.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`,
    truncated: true,
  };
}

export class SourceEvidenceService {
  /**
   * Returns bounded, chronologically ordered source message previews for one
   * workspace item, verifying both the item and every returned message belong
   * to the authorized room.
   */
  static async getItemSources(
    itemType: unknown,
    itemId: unknown,
    roomId: unknown,
    dbOrClient?: Queryable
  ): Promise<ItemSourceEvidenceResult> {
    if (!isValidWorkspaceItemType(itemType)) {
      throw new Error("Invalid itemType");
    }
    if (!RoomAuthorizationService.isValidUuid(itemId)) {
      throw new Error("Invalid itemId");
    }
    const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(roomId);
    if (!normalizedRoomId) {
      throw new Error("Unauthorized room access");
    }

    const db: Queryable = dbOrClient || getDB();
    const normalizedItemId = itemId.trim();

    let primarySourceMessageId: string | null = null;
    if (itemType === "task") {
      const itemRes = await db.query(
        `SELECT id, source_message_id FROM tasks WHERE id = $1 AND room_id = $2 LIMIT 1`,
        [normalizedItemId, normalizedRoomId]
      );
      const row = itemRes.rows[0];
      if (!row) {
        throw new Error("Workspace item not found");
      }
      primarySourceMessageId = row.source_message_id || null;
    } else if (itemType === "note") {
      const itemRes = await db.query(
        `SELECT id, source_message_id FROM notes WHERE id = $1 AND room_id = $2 LIMIT 1`,
        [normalizedItemId, normalizedRoomId]
      );
      const row = itemRes.rows[0];
      if (!row) {
        throw new Error("Workspace item not found");
      }
      primarySourceMessageId = row.source_message_id || null;
    } else {
      const itemRes = await db.query(
        `SELECT id FROM decisions WHERE id = $1 AND room_id = $2 LIMIT 1`,
        [normalizedItemId, normalizedRoomId]
      );
      if (!itemRes.rows[0]) {
        throw new Error("Workspace item not found");
      }
    }

    const provenanceRes = await db.query(
      `SELECT message_id
       FROM workspace_item_sources
       WHERE workspace_item_id = $1 AND item_type = $2
       ORDER BY created_at ASC, message_id ASC
       LIMIT $3`,
      [normalizedItemId, itemType, MAX_SOURCES]
    );

    const orderedUniqueIds: string[] = [];
    const seen = new Set<string>();

    for (const row of provenanceRes.rows) {
      if (RoomAuthorizationService.isValidUuid(row?.message_id) && !seen.has(row.message_id)) {
        seen.add(row.message_id);
        orderedUniqueIds.push(row.message_id);
      }
    }

    if (
      RoomAuthorizationService.isValidUuid(primarySourceMessageId) &&
      !seen.has(primarySourceMessageId) &&
      orderedUniqueIds.length < MAX_SOURCES
    ) {
      seen.add(primarySourceMessageId);
      orderedUniqueIds.push(primarySourceMessageId);
    }

    if (orderedUniqueIds.length === 0) {
      return {
        itemType,
        itemId: normalizedItemId,
        sources: [],
        unavailableCount: 0,
      };
    }

    const messagesRes = await db.query(
      `SELECT id, sender_id, sender_name, text, created_at
       FROM messages
       WHERE id = ANY($1::uuid[]) AND room_id = $2
       ORDER BY created_at ASC, id ASC
       LIMIT $3`,
      [orderedUniqueIds, normalizedRoomId, MAX_SOURCES]
    );

    const sources: SourceMessagePreview[] = messagesRes.rows.map((row: any) => {
      const { preview, truncated } = buildMessagePreview(row.text);
      const senderName =
        typeof row.sender_name === "string" && row.sender_name.trim()
          ? row.sender_name.trim()
          : "Unknown";

      return {
        id: row.id,
        sender_id: row.sender_id || null,
        sender_name: senderName,
        created_at:
          row.created_at instanceof Date
            ? row.created_at.toISOString()
            : String(row.created_at || ""),
        preview,
        truncated,
      };
    });

    const unavailableCount = Math.max(0, orderedUniqueIds.length - sources.length);

    return {
      itemType,
      itemId: normalizedItemId,
      sources,
      unavailableCount,
    };
  }
}

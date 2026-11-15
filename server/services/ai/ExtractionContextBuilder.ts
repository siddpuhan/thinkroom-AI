export interface RoomMemberSnapshot {
  user_id: string;
  display_name: string;
  aliases: string[];
  identity_status: "observed_authenticated";
}

export interface TaskSnapshot {
  id: string;
  title: string;
  description: string | null;
  status: string;
  assignee_user_id: string | null;
  assignee_name: string | null;
  deadline: string | null;
  priority: string;
  recent_activity: Array<{ activity_type: string; metadata: unknown; created_at: string }>;
  source_message_ids: string[];
}

export interface DecisionSnapshot {
  id: string;
  title: string;
  description: string;
  state: string;
  supersedes_decision_id: string | null;
  source_message_ids: string[];
}

export interface ExtractionContext {
  room_id: string;
  timezone: string;
  members: RoomMemberSnapshot[];
  tasks: TaskSnapshot[];
  decisions: DecisionSnapshot[];
  pending_events: Array<{ id: string; event_type: string; proposed_target_id: string | null; evidence_message_ids: string[]; payload: unknown; disposition: string; failure_reason: string | null }>;
  authorized_message_ids: Set<string>;
}

export function resolveObservedAssignee(
  members: RoomMemberSnapshot[],
  assignee?: { user_id: string; display_name: string } | null
): RoomMemberSnapshot | null {
  if (!assignee) return null;
  return members.find(member =>
    member.user_id === assignee.user_id &&
    member.display_name.trim().toLowerCase() === assignee.display_name.trim().toLowerCase()
  ) || null;
}

export function safeTimezone(value?: string): string {
  const candidate = value || process.env.DEFAULT_ROOM_TIMEZONE || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format();
    return candidate;
  } catch {
    return "UTC";
  }
}

export class ExtractionContextBuilder {
  static async build(
    roomId: string,
    historicalMessages: Array<{ id: string }>,
    candidateMessages: Array<{ id: string }>,
    client: any
  ): Promise<ExtractionContext> {
    const [settingsResult, memberResult, taskResult, decisionResult, pendingResult] = await Promise.all([
      client.query(`SELECT timezone FROM room_ai_settings WHERE room_id = $1`, [roomId]),
      client.query(
        `SELECT m.sender_id AS user_id,
                COALESCE(NULLIF(trim(u.full_name), ''), MAX(NULLIF(trim(m.sender_name), ''))) AS display_name,
                array_remove(array_agg(DISTINCT NULLIF(trim(m.sender_name), '')), NULL) AS aliases
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.room_id = $1 AND m.sender_id IS NOT NULL
         GROUP BY m.sender_id, u.full_name
         ORDER BY MAX(m.created_at) DESC
         LIMIT 50`,
        [roomId]
      ),
      client.query(
        `SELECT t.id, t.title, t.description, t.status, t.assigned_to_user_id,
                t.assigned_to_name, t.deadline, t.priority,
                COALESCE((SELECT jsonb_agg(a ORDER BY a.created_at DESC)
                          FROM (SELECT activity_type, metadata, created_at
                                FROM task_activity WHERE task_id = t.id
                                ORDER BY created_at DESC LIMIT 3) a), '[]'::jsonb) AS recent_activity,
                COALESCE((SELECT array_agg(s.message_id::text)
                          FROM workspace_item_sources s
                          WHERE s.workspace_item_id = t.id AND s.item_type = 'task'), ARRAY[]::text[]) AS source_message_ids
         FROM tasks t
         WHERE t.room_id = $1 AND t.is_deleted = false AND t.is_archived = false
           AND t.status IN ('pending', 'in_progress', 'blocked')
         ORDER BY t.updated_at DESC LIMIT 30`,
        [roomId]
      ),
      client.query(
        `SELECT d.id, d.title, d.description, d.state, d.supersedes_decision_id,
                COALESCE((SELECT array_agg(s.message_id::text)
                          FROM workspace_item_sources s
                          WHERE s.workspace_item_id = d.id AND s.item_type = 'decision'), ARRAY[]::text[]) AS source_message_ids
         FROM decisions d WHERE d.room_id = $1 AND d.state IN ('proposed', 'confirmed')
         ORDER BY d.updated_at DESC LIMIT 20`,
        [roomId]
      ),
      client.query(
        `SELECT id, event_type, proposed_target_id, evidence_message_ids, payload, disposition, failure_reason
         FROM ai_extraction_events
         WHERE room_id = $1 AND disposition IN ('awaiting_context', 'needs_review')
         ORDER BY created_at DESC LIMIT 10`,
        [roomId]
      )
    ]);

    return {
      room_id: roomId,
      timezone: safeTimezone(settingsResult.rows[0]?.timezone),
      members: memberResult.rows.map((row: any) => ({
        user_id: row.user_id,
        display_name: row.display_name || "Unknown",
        aliases: row.aliases || [],
        identity_status: "observed_authenticated"
      })),
      tasks: taskResult.rows.map((row: any) => ({
        id: row.id,
        title: row.title,
        description: row.description,
        status: row.status,
        assignee_user_id: row.assigned_to_user_id,
        assignee_name: row.assigned_to_name,
        deadline: row.deadline ? new Date(row.deadline).toISOString() : null,
        priority: row.priority,
        recent_activity: row.recent_activity || [],
        source_message_ids: row.source_message_ids || []
      })),
      decisions: decisionResult.rows,
      pending_events: pendingResult.rows,
      authorized_message_ids: new Set([...historicalMessages, ...candidateMessages].map(message => message.id))
    };
  }
}

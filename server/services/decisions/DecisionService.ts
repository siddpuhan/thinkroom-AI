import { ExtractionEvent } from "../ai/ExtractionContract.js";

export class DecisionService {
  static async getByRoom(roomId: string, client: any) {
    const result = await client.query(`SELECT * FROM decisions WHERE room_id = $1 ORDER BY updated_at DESC`, [roomId]);
    return result.rows;
  }
  static async recordSources(decisionId: string, messageIds: string[], client: any) {
    for (const messageId of messageIds) {
      await client.query(
        `INSERT INTO workspace_item_sources (workspace_item_id, item_type, message_id)
         VALUES ($1, 'decision', $2) ON CONFLICT (workspace_item_id, message_id) DO NOTHING`,
        [decisionId, messageId]
      );
    }
  }

  static async create(roomId: string, event: Extract<ExtractionEvent, { event_type: 'create_decision' }>, client: any) {
    const result = await client.query(
      `INSERT INTO decisions (room_id, title, description, state, decided_at, confidence)
       VALUES ($1,$2,$3,$4,CASE WHEN $4 = 'confirmed' THEN NOW() ELSE NULL END,$5) RETURNING *`,
      [roomId, event.payload.title, event.payload.description, event.payload.state, event.confidence]
    );
    await this.recordSources(result.rows[0].id, event.evidence_message_ids, client);
    return result.rows[0];
  }

  static async update(roomId: string, event: Extract<ExtractionEvent, { event_type: 'update_decision' }>, client: any) {
    const existing = await client.query(`SELECT * FROM decisions WHERE id = $1 AND room_id = $2 FOR UPDATE`, [event.target_decision_id, roomId]);
    if (!existing.rows[0] || existing.rows[0].state === 'superseded') return null;
    const payload = event.payload;
    const result = await client.query(
      `UPDATE decisions SET title = COALESCE($1,title), description = COALESCE($2,description),
         state = COALESCE($3,state),
         decided_at = CASE
           WHEN $3 = 'confirmed' THEN COALESCE(decided_at,NOW())
           WHEN $3 IN ('proposed','rejected') THEN NULL
           ELSE decided_at
         END,
         confidence = $4, updated_at = NOW()
       WHERE id = $5 AND room_id = $6 AND state <> 'superseded' RETURNING *`,
      [payload.title ?? null, payload.description ?? null, payload.state ?? null, event.confidence, event.target_decision_id, roomId]
    );
    if (!result.rows[0]) return null;
    await this.recordSources(event.target_decision_id, event.evidence_message_ids, client);
    return result.rows[0];
  }

  static async supersede(roomId: string, event: Extract<ExtractionEvent, { event_type: 'supersede_decision' }>, client: any) {
    // Atomically claim supersession on a non-superseded decision so concurrent requests or retries cannot double-replace it.
    const superseded = await client.query(
      `UPDATE decisions SET state = 'superseded', updated_at = NOW()
       WHERE id = $1 AND room_id = $2 AND state <> 'superseded'
       RETURNING *`,
      [event.target_decision_id, roomId]
    );
    if (!superseded.rows[0]) return null;
    const replacement = await client.query(
      `INSERT INTO decisions (room_id,title,description,state,decided_at,supersedes_decision_id,confidence)
       VALUES ($1,$2,$3,'confirmed',NOW(),$4,$5) RETURNING *`,
      [roomId, event.payload.replacement.title, event.payload.replacement.description, event.target_decision_id, event.confidence]
    );
    await this.recordSources(replacement.rows[0].id, event.evidence_message_ids, client);
    return replacement.rows[0];
  }
}

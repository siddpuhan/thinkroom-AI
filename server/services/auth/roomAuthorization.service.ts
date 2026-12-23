import type { Socket } from 'socket.io';

export interface Queryable {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROOM_ID_LENGTH = 128;

export class RoomAuthorizationService {
  static normalizeRoomId(roomId: unknown): string | null {
    if (typeof roomId !== 'string') return null;
    const normalized = roomId.trim();
    if (normalized.length === 0 || normalized.length > MAX_ROOM_ID_LENGTH) {
      return null;
    }
    for (let i = 0; i < normalized.length; i++) {
      const code = normalized.charCodeAt(i);
      if (code <= 31 || code === 127) {
        return null;
      }
    }
    return normalized;
  }

  static isValidUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID_REGEX.test(value.trim());
  }

  static normalizeUserId(userId: unknown): string | null {
    if (typeof userId !== 'string') return null;
    const trimmed = userId.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Checks whether an authenticated socket has joined the target room in this connection.
   */
  static requireJoinedRoom(socket: Pick<Socket, 'rooms'>, roomId: unknown): string {
    const normalized = this.normalizeRoomId(roomId);
    if (!normalized || !socket.rooms.has(normalized)) {
      throw new Error('Unauthorized room access');
    }
    return normalized;
  }

  /**
   * Verifies that an authenticated user is a member of the target room in PostgreSQL.
   */
  static async requireRoomMember(
    userId: unknown,
    roomId: unknown,
    db: Queryable
  ): Promise<string> {
    const normalizedRoomId = this.normalizeRoomId(roomId);
    const normalizedUserId = this.normalizeUserId(userId);
    if (!normalizedRoomId || !normalizedUserId) {
      throw new Error('Unauthorized room access');
    }

    const result = await db.query(
      `SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2 LIMIT 1`,
      [normalizedRoomId, normalizedUserId]
    );

    if (result.rows.length === 0) {
      throw new Error('Unauthorized room access');
    }

    return normalizedRoomId;
  }

  /**
   * Atomically claims an unclaimed room (making the caller its owner) or verifies
   * existing membership if the room already exists. Two concurrent callers racing
   * to create the same room cannot both succeed because `rooms.room_id` is unique.
   */
  static async joinRoom(
    userId: unknown,
    roomId: unknown,
    db: Queryable
  ): Promise<{ roomId: string; role: 'owner' | 'member'; created: boolean }> {
    const normalizedRoomId = this.normalizeRoomId(roomId);
    const normalizedUserId = this.normalizeUserId(userId);
    if (!normalizedRoomId || !normalizedUserId) {
      throw new Error('Unauthorized room access');
    }

    const result = await db.query(
      `WITH claimed AS (
         INSERT INTO rooms (room_id, owner_id)
         VALUES ($1, $2)
         ON CONFLICT (room_id) DO NOTHING
         RETURNING room_id, owner_id
       ),
       enrolled AS (
         INSERT INTO room_members (room_id, user_id, role)
         SELECT room_id, owner_id, 'owner' FROM claimed
         ON CONFLICT (room_id, user_id) DO NOTHING
         RETURNING room_id, user_id, role
       )
       SELECT
         COALESCE(
           (SELECT role FROM enrolled LIMIT 1),
           (SELECT role FROM room_members WHERE room_id = $1 AND user_id = $2 LIMIT 1)
         ) AS role,
         EXISTS(SELECT 1 FROM claimed) AS created`,
      [normalizedRoomId, normalizedUserId]
    );

    const row = result.rows[0];
    if (!row?.role) {
      throw new Error('Unauthorized room access');
    }

    return {
      roomId: normalizedRoomId,
      role: row.role === 'owner' ? 'owner' : 'member',
      created: Boolean(row.created),
    };
  }

  /**
   * Allows the room owner to invite a teammate by verified email or user UUID.
   */
  static async inviteMember(
    actorUserId: unknown,
    roomId: unknown,
    targetIdentifier: unknown,
    db: Queryable
  ): Promise<{ roomId: string; userId: string; email: string | null; name: string | null; role: 'member' | 'owner' }> {
    const normalizedRoomId = this.normalizeRoomId(roomId);
    const normalizedActorId = this.normalizeUserId(actorUserId);
    if (!normalizedRoomId || !normalizedActorId) {
      throw new Error('Unauthorized room access');
    }

    const identifier = typeof targetIdentifier === 'string' ? targetIdentifier.trim() : '';
    if (!identifier) {
      throw new Error('Valid teammate email or user ID is required');
    }

    const ownerCheck = await db.query(
      `SELECT role FROM room_members WHERE room_id = $1 AND user_id = $2 LIMIT 1`,
      [normalizedRoomId, normalizedActorId]
    );
    if (ownerCheck.rows.length === 0) {
      throw new Error('Unauthorized room access');
    }
    if (ownerCheck.rows[0].role !== 'owner') {
      throw new Error('Only the room owner can invite teammates');
    }

    const userResult = this.isValidUuid(identifier)
      ? await db.query(`SELECT id, email, name FROM users WHERE id = $1 LIMIT 1`, [identifier])
      : await db.query(`SELECT id, email, name FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`, [identifier]);

    const targetUser = userResult.rows[0];
    if (!targetUser?.id) {
      throw new Error('Target user not found');
    }

    const insertResult = await db.query(
      `INSERT INTO room_members (room_id, user_id, role)
       VALUES ($1, $2, 'member')
       ON CONFLICT (room_id, user_id) DO UPDATE SET room_id = EXCLUDED.room_id
       RETURNING role`,
      [normalizedRoomId, targetUser.id]
    );

    return {
      roomId: normalizedRoomId,
      userId: targetUser.id,
      email: targetUser.email || null,
      name: targetUser.name || null,
      role: insertResult.rows[0]?.role === 'owner' ? 'owner' : 'member',
    };
  }

  /**
   * Lists members of a room for an authorized room member.
   */
  static async getRoomMembers(
    actorUserId: unknown,
    roomId: unknown,
    db: Queryable
  ): Promise<Array<{ userId: string; role: string; email: string | null; name: string | null }>> {
    const normalizedRoomId = await this.requireRoomMember(actorUserId, roomId, db);
    const result = await db.query(
      `SELECT rm.user_id, rm.role, u.email, u.name
       FROM room_members rm
       LEFT JOIN users u ON u.id = rm.user_id
       WHERE rm.room_id = $1
       ORDER BY CASE WHEN rm.role = 'owner' THEN 0 ELSE 1 END, rm.created_at ASC`,
      [normalizedRoomId]
    );
    return result.rows.map((row) => ({
      userId: row.user_id,
      role: row.role,
      email: row.email || null,
      name: row.name || null,
    }));
  }

  /**
   * Enforces both socket-level room join and durable room membership.
   */
  static async requireAuthorizedSocketRoom(
    socket: Pick<Socket, 'rooms'> & { user?: { id?: unknown } },
    roomId: unknown,
    db: Queryable
  ): Promise<string> {
    const joinedRoomId = this.requireJoinedRoom(socket, roomId);
    return this.requireRoomMember(socket.user?.id, joinedRoomId, db);
  }
}

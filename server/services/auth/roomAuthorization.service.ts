import type { Socket } from 'socket.io';

export class RoomAuthorizationService {
  static normalizeRoomId(roomId: unknown): string | null {
    if (typeof roomId !== 'string') return null;
    const normalized = roomId.trim();
    return normalized.length > 0 ? normalized : null;
  }

  /**
   * ThinkRoom's current room-access model is possession of a room code by an
   * authenticated socket. Socket.IO records that authorization when the socket
   * joins the room. Resource services still enforce resource.room_id separately.
   */
  static requireJoinedRoom(socket: Pick<Socket, 'rooms'>, roomId: unknown): string {
    const normalized = this.normalizeRoomId(roomId);
    if (!normalized || !socket.rooms.has(normalized)) {
      throw new Error('Unauthorized room access');
    }
    return normalized;
  }
}

import { getDB } from "../config/db.js";
import { AIWorker } from "../services/ai/AIWorker.js";
import { detectPersona } from "../ai/router.js";
import { Server } from "socket.io";
import { logger } from "../utils/logger.js";
import { RoomAuthorizationService, Queryable } from "../services/auth/roomAuthorization.service.js";

function logStage(stage: string, meta: Record<string, unknown> = {}) {
  logger.info("PIPELINE", JSON.stringify({ stage, ...meta }));
}

interface MessageRow {
  id: string;
  text: string;
  sender_id: string | null;
  sender_name: string;
  room_id: string | null;
  created_at: Date;
}

export interface MessageControllerDeps {
  db?: Queryable;
  enqueueAI?: typeof AIWorker.enqueueMessage;
}

export const createMessageWithDeps = async (req: any, res: any, deps?: MessageControllerDeps) => {
  try {
    const userId = RoomAuthorizationService.normalizeUserId(req.user?.id);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing verified user identity' });
    }

    const { id, text, sender_name, room_id } = req.body || {};
    const finalRoomId = RoomAuthorizationService.normalizeRoomId(room_id);
    if (!finalRoomId) {
      return res.status(400).json({ success: false, message: 'Valid room_id is required' });
    }

    if (id !== undefined && id !== null && !RoomAuthorizationService.isValidUuid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid message id' });
    }

    const trimmedText = typeof text === 'string' ? text.trim() : '';
    if (!trimmedText) {
      return res.status(400).json({ success: false, message: 'text is required' });
    }

    const pool = deps?.db || getDB();

    try {
      await RoomAuthorizationService.requireRoomMember(userId, finalRoomId, pool);
    } catch {
      return res.status(403).json({ success: false, message: 'Forbidden: Unauthorized room access' });
    }

    const trimmedSenderName = typeof sender_name === 'string' ? sender_name.trim() : null;
    const verifiedName = typeof req.user?.full_name === 'string' && req.user.full_name.trim()
      ? req.user.full_name.trim()
      : null;
    const fallbackSenderName = trimmedSenderName || verifiedName || req.user?.email || 'Unknown User';

    logStage("MESSAGE_ACCEPTED", {
      roomId: finalRoomId,
      clientMessageId: typeof id === "string" ? id : null,
      hasAuthenticatedUser: true
    });

    const isPersonaMessage = Boolean(detectPersona(trimmedText));
    let query: string;
    let values: unknown[];

    if (id) {
      query = `
        INSERT INTO messages (id, text, sender_id, sender_name, room_id, ai_excluded_from_extraction)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO NOTHING
        RETURNING id, text, sender_id, sender_name, room_id, created_at
      `;
      values = [id, trimmedText, userId, fallbackSenderName, finalRoomId, isPersonaMessage];
    } else {
      query = `
        INSERT INTO messages (text, sender_id, sender_name, room_id, ai_excluded_from_extraction)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id, text, sender_id, sender_name, room_id, created_at
      `;
      values = [trimmedText, userId, fallbackSenderName, finalRoomId, isPersonaMessage];
    }

    const result = await pool.query(query, values);
    let newMessage = (result.rows[0] as unknown) as MessageRow | undefined;

    logStage("MESSAGE_PERSISTED", {
      roomId: finalRoomId,
      messageId: newMessage?.id || id || null,
      inserted: Boolean(newMessage)
    });
    if (newMessage) {
      console.log(`[AI_DEBUG] MESSAGE_CREATED\nroom=${finalRoomId}\nmessage=${newMessage.id}`);
    }

    if (!newMessage && id) {
      const fetchQuery = `SELECT id, text, sender_id, sender_name, room_id, created_at FROM messages WHERE id = $1 AND room_id = $2`;
      const fetchResult = await pool.query(fetchQuery, [id, finalRoomId]);
      newMessage = fetchResult.rows[0] as MessageRow | undefined;
      if (!newMessage) {
        return res.status(409).json({ success: false, message: 'Message ID conflict' });
      }
      return res.status(200).json({ success: true, data: newMessage });
    }

    if (!newMessage) {
      return res.status(500).json({ success: false, message: 'Failed to create message' });
    }

    // Unified AI Pipeline: enqueue message for AI processing (same as Socket.IO path)
    const io: Server | undefined = req.app?.get?.('io');
    const enqueueAI = deps?.enqueueAI || AIWorker.enqueueMessage.bind(AIWorker);
    if (io && !isPersonaMessage) {
      logStage("AI_PIPELINE_ENQUEUED", { roomId: finalRoomId, messageId: newMessage.id, source: "rest" });
      console.log(`[AI_DEBUG] WORKER_SCHEDULED\nroom=${finalRoomId}`);
      enqueueAI(finalRoomId, {
        id: newMessage.id,
        text: trimmedText,
        sender_name: fallbackSenderName,
        user_id: userId
      }, io);
    } else {
      logStage("AI_PIPELINE_SKIPPED", {
        roomId: finalRoomId,
        messageId: newMessage?.id || id || null,
        reason: isPersonaMessage ? "persona_message" : "missing_io_room_or_message"
      });
    }

    return res.status(201).json({ success: true, data: newMessage });
  } catch (error) {
    console.error('Failed to create message:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create message',
    });
  }
};

export const getMessagesWithDeps = async (req: any, res: any, deps?: MessageControllerDeps) => {
  try {
    const userId = RoomAuthorizationService.normalizeUserId(req.user?.id);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing verified user identity' });
    }

    const { roomId } = req.query || {};
    if (roomId === undefined || roomId === null || roomId === '') {
      return res.status(400).json({ success: false, message: 'Valid roomId is required' });
    }

    const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(roomId);
    if (!normalizedRoomId) {
      return res.status(400).json({ success: false, message: 'Valid roomId is required' });
    }

    const pool = deps?.db || getDB();
    try {
      await RoomAuthorizationService.requireRoomMember(userId, normalizedRoomId, pool);
    } catch {
      return res.status(403).json({ success: false, message: 'Forbidden: Unauthorized room access' });
    }

    const query = `
      SELECT id, text, sender_id, sender_name, room_id, created_at
      FROM messages
      WHERE room_id = $1
      ORDER BY created_at ASC
    `;
    const result = await pool.query(query, [normalizedRoomId]);
    const messages = result.rows;

    return res.status(200).json({ success: true, count: messages.length, data: messages });
  } catch (error) {
    console.error('Failed to fetch messages:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch messages',
    });
  }
};

export const createMessage = (req: any, res: any) => createMessageWithDeps(req, res);
export const getMessages = (req: any, res: any) => getMessagesWithDeps(req, res);

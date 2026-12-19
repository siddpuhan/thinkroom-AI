import { Server, Socket } from "socket.io";
import { getDB } from "../config/db.js";
import { AuthService } from "../services/auth/auth.service.js";
import { detectPersona } from "../ai/router.js";
import { processPersonaStream } from "../ai/groqService.js";
import { AIWorker } from "../services/ai/AIWorker.js";
import { TaskService } from "../services/tasks/TaskService.js";
import { DocumentService } from "../services/documents/DocumentService.js";
import { ConversationBuffer } from "../services/ai/ConversationBuffer.js";
import { NotesService } from "../services/notes/NotesService.js";
import { SummaryBuilder } from "../services/summary/SummaryBuilder.js";
import { MemoryService } from "../services/memory/MemoryService.js";
import { DecisionService } from "../services/decisions/DecisionService.js";
import { SourceEvidenceService } from "../services/provenance/SourceEvidenceService.js";
import { ExtractionReviewService } from "../services/ai/ExtractionReviewService.js";
import { logger } from "../utils/logger.js";
import { RoomAuthorizationService, Queryable } from "../services/auth/roomAuthorization.service.js";

function logStage(stage: string, meta: Record<string, unknown> = {}) {
  logger.info("PIPELINE", JSON.stringify({ stage, ...meta }));
}

export interface SocketSetupDeps {
  db?: Queryable;
  verifyToken?: (token: string) => Promise<any>;
  enqueueAI?: typeof AIWorker.enqueueMessage;
}

export const setupSocket = (io: Server, deps?: SocketSetupDeps) => {
  const resolveDB = (): Queryable => deps?.db || getDB();
  const verifyToken = deps?.verifyToken || AuthService.verifySocketToken.bind(AuthService);
  const enqueueAI = deps?.enqueueAI || AIWorker.enqueueMessage.bind(AIWorker);

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string' || !token.trim()) {
        console.warn('[SOCKET AUTH] ❌ No token provided from client:', socket.id);
        return next(new Error('Authentication error: Missing token'));
      }
      const decoded = await verifyToken(token.trim());
      (socket as any).user = decoded;
      console.log(`[SOCKET AUTH] ✅ Authenticated user: ${decoded.id}`);
      next();
    } catch (err: any) {
      console.error('[SOCKET AUTH] ❌ Token verification failed:', err?.message || err);
      next(new Error('Authentication error: Invalid token'));
    }
  });

  io.on("connection", (socket: Socket) => {
    console.log(`[SOCKET] 🔌 Client connected: ${socket.id}`);

    const getUserId = () => RoomAuthorizationService.normalizeUserId((socket as any).user?.id);

    // ─── Room Management ───────────────────────────────────────
    socket.on("join-room", async (roomId, callback) => {
      try {
        const userId = getUserId();
        const joined = await RoomAuthorizationService.joinRoom(userId, roomId, resolveDB());
        await socket.join(joined.roomId);
        console.log(`[SOCKET] 🚪 Client ${socket.id} joined room: ${joined.roomId} (${joined.role})`);
        socket.to(joined.roomId).emit("peer-joined", { roomId: joined.roomId });
        if (typeof callback === "function") {
          callback({ success: true, roomId: joined.roomId, role: joined.role, created: joined.created });
        }
      } catch (err: any) {
        console.warn(`[SOCKET] ⛔ join-room rejected for ${socket.id}: ${err?.message}`);
        if (typeof callback === "function") callback({ success: false, error: "Unauthorized room access" });
        socket.emit("room_error", { error: "Unauthorized room access" });
      }
    });

    socket.on("leave-room", (roomId) => {
      const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(roomId);
      if (!normalizedRoomId) return;
      socket.leave(normalizedRoomId);
      console.log(`[SOCKET] 🚶 Client ${socket.id} left room: ${normalizedRoomId}`);
    });

    // ─── Message Handling ──────────────────────────────────────
    socket.on("send_message", async ({ roomId, message } = {}) => {
      try {
        const userId = getUserId();
        if (!userId) throw new Error('Unauthorized user');
        const db = resolveDB();
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          db
        );

        const messageId = message?.id;
        if (!RoomAuthorizationService.isValidUuid(messageId)) {
          socket.emit("room_error", { error: "Message must be persisted before socket broadcast" });
          return;
        }

        // Verify the message was durably persisted in the same authorized room by this sender
        const persistedResult = await db.query(
          `SELECT id, text, sender_id, sender_name, room_id, created_at
           FROM messages
           WHERE id = $1 AND room_id = $2 AND sender_id = $3
           LIMIT 1`,
          [messageId.trim(), authorizedRoomId, userId]
        );

        const persistedMessage = persistedResult.rows[0];
        if (!persistedMessage) {
          socket.emit("room_error", { error: "Unauthorized or unpersisted message" });
          return;
        }

        const messageText = typeof persistedMessage.text === 'string' ? persistedMessage.text.trim() : '';
        if (!messageText) return;

        const verifiedName = (socket as any).user?.full_name || (socket as any).user?.email || 'Unknown';
        const senderName = typeof persistedMessage.sender_name === 'string' && persistedMessage.sender_name.trim()
          ? persistedMessage.sender_name.trim()
          : verifiedName;

        const sanitizedMessage = {
          id: persistedMessage.id,
          room_id: authorizedRoomId,
          sender_id: userId,
          sender_name: senderName,
          text: messageText,
          created_at: persistedMessage.created_at,
        };

        logStage("MESSAGE_RECEIVED", { id: sanitizedMessage.id, roomId: authorizedRoomId });

        // 1. Immediately broadcast to authorized room (chat rendering)
        io.to(authorizedRoomId).emit("receive_message", sanitizedMessage);
        logStage("MESSAGE_BROADCAST", { id: sanitizedMessage.id, roomId: authorizedRoomId });

        // 2. Persona routing (if message starts with @persona)
        const match = detectPersona(messageText);
        if (match) {
          logStage("PERSONA_ROUTED", { roomId: authorizedRoomId, persona: match.persona?.id });
          processPersonaStream(
            authorizedRoomId,
            sanitizedMessage.id,
            match.cleanPrompt,
            match.persona,
            io
          );
          return;
        }

        // 3. Unified Background AI Worker (debounced, non-blocking, asynchronous)
        ConversationBuffer.push(authorizedRoomId, sanitizedMessage);
        logStage("AI_PIPELINE_ENQUEUED", { roomId: authorizedRoomId, messageId: sanitizedMessage.id, source: "socket" });
        console.log(`[AI_DEBUG] MESSAGE_CREATED\nroom=${authorizedRoomId}\nmessage=${sanitizedMessage.id}`);
        console.log(`[AI_DEBUG] WORKER_SCHEDULED\nroom=${authorizedRoomId}`);
        enqueueAI(authorizedRoomId, {
          id: sanitizedMessage.id,
          text: messageText,
          sender_name: senderName,
          user_id: userId
        }, io);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ send_message rejected:`, err?.message);
        socket.emit("room_error", { error: "Unauthorized room access" });
      }
    });

    // ─── Task Socket Events ────────────────────────────────────
    socket.on("get_tasks", async ({ roomId } = {}, callback) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const tasks = await TaskService.getTasksByRoom(authorizedRoomId, resolveDB());
        const normalized = tasks.map(t => ({
          ...t,
          assignedToName: t.assigned_to_name || null,
        }));
        if (typeof callback === 'function') callback(normalized);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ get_tasks error:`, err?.message);
        if (typeof callback === 'function') callback([]);
      }
    });

    socket.on("update_task_status", async ({ taskId, status, roomId } = {}, callback) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(taskId)) {
          if (typeof callback === 'function') callback({ success: false, error: 'Invalid taskId' });
          return;
        }
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedTask = await TaskService.updateStatus(taskId.trim(), status, authorizedRoomId, getUserId(), resolveDB());
        const normalizedTask = {
          ...updatedTask,
          assignedToName: updatedTask.assigned_to_name || null,
        };
        io.to(authorizedRoomId).emit("task_updated", normalizedTask);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
        if (typeof callback === 'function') callback({ success: true, task: normalizedTask });
      } catch (err: any) {
        console.error(`[SOCKET] ❌ update_task_status error:`, err?.message);
        const safeError = err?.message === 'Unauthorized room access'
          ? 'Unauthorized room access'
          : err?.message?.startsWith('Invalid status')
            ? err.message
            : 'Failed to update task status';
        if (typeof callback === 'function') callback({ success: false, error: safeError });
      }
    });

    socket.on("update_task", async ({ taskId, title, description, priority, deadline, assigneeUserId, roomId } = {}, callback) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(taskId)) {
          if (typeof callback === 'function') callback({ success: false, error: 'Invalid taskId' });
          return;
        }
        const db = resolveDB();
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          db
        );
        const updatedTask = await TaskService.updateManualDetails(
          taskId.trim(),
          { title, description, priority, deadline, assigneeUserId },
          authorizedRoomId,
          getUserId(),
          db
        );
        const normalizedTask = {
          ...updatedTask,
          assignedToName: updatedTask.assigned_to_name || null,
        };
        io.to(authorizedRoomId).emit("task_updated", normalizedTask);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
        if (typeof callback === 'function') callback({ success: true, task: normalizedTask });
      } catch (err: any) {
        console.error(`[SOCKET] ❌ update_task error:`, err?.message);
        const knownErrors = [
          'Unauthorized room access',
          'Title must be between 1 and 300 characters',
          'Invalid description',
          'Description must be at most 4000 characters',
          'Invalid priority',
          'Invalid deadline date (expected YYYY-MM-DD)',
          'Invalid deadline',
          'Invalid assignee user ID',
          'Assignee must be an authorized member of this room',
        ];
        const safeError = knownErrors.includes(err?.message)
          ? err.message
          : 'Failed to update task';
        if (typeof callback === 'function') callback({ success: false, error: safeError });
      }
    });

    socket.on("soft_delete_task", async ({ taskId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(taskId)) throw new Error('Invalid taskId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedTask = await TaskService.softDelete(taskId, authorizedRoomId, getUserId(), resolveDB());
        io.to(authorizedRoomId).emit("task_updated", {
          ...updatedTask,
          assignedToName: updatedTask.assigned_to_name || null,
        });
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ soft_delete_task error:`, err?.message);
      }
    });

    socket.on("restore_task", async ({ taskId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(taskId)) throw new Error('Invalid taskId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedTask = await TaskService.restore(taskId, authorizedRoomId, getUserId(), resolveDB());
        io.to(authorizedRoomId).emit("task_updated", {
          ...updatedTask,
          assignedToName: updatedTask.assigned_to_name || null,
        });
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ restore_task error:`, err?.message);
      }
    });

    socket.on("hard_delete_task", async ({ taskId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(taskId)) throw new Error('Invalid taskId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        await TaskService.hardDelete(taskId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("task_deleted", { taskId });
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ hard_delete_task error:`, err?.message);
      }
    });

    socket.on("toggle_archive_task", async ({ taskId, isArchived, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(taskId)) throw new Error('Invalid taskId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedTask = await TaskService.toggleArchive(taskId, isArchived, authorizedRoomId, getUserId(), resolveDB());
        io.to(authorizedRoomId).emit("task_updated", {
          ...updatedTask,
          assignedToName: updatedTask.assigned_to_name || null,
        });
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ toggle_archive_task error:`, err?.message);
      }
    });

    // ─── Document & Decision Socket Events ────────────────────
    socket.on("get_documents", async ({ roomId } = {}, callback) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const docs = await DocumentService.getByRoom(authorizedRoomId, resolveDB());
        if (typeof callback === 'function') callback(docs);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ get_documents error:`, err?.message);
        if (typeof callback === 'function') callback([]);
      }
    });

    socket.on("get_decisions", async ({ roomId } = {}, callback) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const decisions = await DecisionService.getByRoom(authorizedRoomId, resolveDB());
        if (typeof callback === 'function') callback({ success: true, decisions });
      } catch (err: any) {
        console.error(`[SOCKET] get_decisions error:`, err?.message);
        const safeError = err?.message === 'Unauthorized room access'
          ? 'Unauthorized room access'
          : 'Failed to load decisions';
        if (typeof callback === 'function') callback({ success: false, error: safeError });
      }
    });

    socket.on("update_decision_state", async ({ decisionId, state, roomId } = {}, callback) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(decisionId)) {
          if (typeof callback === 'function') callback({ success: false, error: 'Invalid decisionId' });
          return;
        }
        if (state !== 'confirmed' && state !== 'rejected') {
          if (typeof callback === 'function') callback({ success: false, error: 'Invalid decision state' });
          return;
        }
        const db = resolveDB();
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          db
        );
        const updatedDecision = await DecisionService.updateManualState(
          decisionId.trim(),
          state,
          authorizedRoomId,
          getUserId(),
          db
        );
        io.to(authorizedRoomId).emit("decision_updated", updatedDecision);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
        if (typeof callback === 'function') callback({ success: true, decision: updatedDecision });
      } catch (err: any) {
        console.error(`[SOCKET] ❌ update_decision_state error:`, err?.message);
        const safeError = err?.message === 'Unauthorized room access'
          ? 'Unauthorized room access'
          : err?.message === 'Superseded decisions cannot be modified'
            ? 'Superseded decisions cannot be modified'
            : 'Failed to update decision state';
        if (typeof callback === 'function') callback({ success: false, error: safeError });
      }
    });

    socket.on("soft_delete_document", async ({ docId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(docId)) throw new Error('Invalid docId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedDoc = await DocumentService.softDelete(docId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("document_updated", updatedDoc);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ soft_delete_document error:`, err?.message);
      }
    });

    socket.on("restore_document", async ({ docId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(docId)) throw new Error('Invalid docId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedDoc = await DocumentService.restore(docId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("document_updated", updatedDoc);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ restore_document error:`, err?.message);
      }
    });

    socket.on("hard_delete_document", async ({ docId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(docId)) throw new Error('Invalid docId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        await DocumentService.hardDelete(docId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("document_deleted", { docId });
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ hard_delete_document error:`, err?.message);
      }
    });

    socket.on("toggle_archive_document", async ({ docId, isArchived, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(docId)) throw new Error('Invalid docId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedDoc = await DocumentService.toggleArchive(docId, isArchived, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("document_updated", updatedDoc);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ toggle_archive_document error:`, err?.message);
      }
    });

    // ─── Notes Socket Events ─────────────────────────────────
    socket.on("get_notes", async ({ roomId } = {}, callback) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const notes = await NotesService.getByRoom(authorizedRoomId, resolveDB());
        if (typeof callback === 'function') callback(notes);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ get_notes error:`, err?.message);
        if (typeof callback === 'function') callback([]);
      }
    });

    socket.on("soft_delete_note", async ({ noteId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(noteId)) throw new Error('Invalid noteId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedNote = await NotesService.softDelete(noteId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("note_updated", updatedNote);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ soft_delete_note error:`, err?.message);
      }
    });

    socket.on("restore_note", async ({ noteId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(noteId)) throw new Error('Invalid noteId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedNote = await NotesService.restore(noteId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("note_updated", updatedNote);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ restore_note error:`, err?.message);
      }
    });

    socket.on("hard_delete_note", async ({ noteId, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(noteId)) throw new Error('Invalid noteId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        await NotesService.hardDelete(noteId, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("note_deleted", { noteId });
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ hard_delete_note error:`, err?.message);
      }
    });

    socket.on("toggle_archive_note", async ({ noteId, isArchived, roomId } = {}) => {
      try {
        if (!RoomAuthorizationService.isValidUuid(noteId)) throw new Error('Invalid noteId');
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        const updatedNote = await NotesService.toggleArchive(noteId, isArchived, authorizedRoomId, resolveDB());
        io.to(authorizedRoomId).emit("note_updated", updatedNote);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ toggle_archive_note error:`, err?.message);
      }
    });

    // ─── Summaries Socket Events ─────────────────────────────
    socket.on("get_item_sources", async ({ roomId, itemType, itemId } = {}, callback) => {
      try {
        const db = resolveDB();
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          db
        );
        const result = await SourceEvidenceService.getItemSources(
          itemType,
          itemId,
          authorizedRoomId,
          db
        );
        if (typeof callback === "function") {
          callback({ success: true, ...result });
        }
      } catch (err: any) {
        const knownErrors = [
          "Unauthorized room access",
          "Invalid itemType",
          "Invalid itemId",
          "Workspace item not found",
        ];
        const safeError = knownErrors.includes(err?.message)
          ? err.message
          : "Failed to load source evidence";
        console.error(`[SOCKET] ❌ get_item_sources error:`, safeError);
        if (typeof callback === "function") {
          callback({ success: false, error: safeError });
        }
      }
    });

    socket.on("get_review_items", async ({ roomId, limit, offset } = {}, callback) => {
      try {
        const db = resolveDB();
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          db
        );
        const result = await ExtractionReviewService.listReviewItems(
          authorizedRoomId,
          { limit, offset },
          db
        );
        if (typeof callback === "function") {
          callback({ success: true, ...result });
        }
      } catch (err: any) {
        const safeError = err?.message === "Unauthorized room access"
          ? "Unauthorized room access"
          : "Failed to load review items";
        console.error(`[SOCKET] ❌ get_review_items error:`, safeError);
        if (typeof callback === "function") {
          callback({ success: false, error: safeError });
        }
      }
    });

    socket.on("dismiss_review_item", async ({ roomId, reviewItemId } = {}, callback) => {
      try {
        const db = resolveDB();
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          db
        );
        const dismissed = await ExtractionReviewService.dismissReviewItem(
          authorizedRoomId,
          reviewItemId,
          getUserId(),
          db
        );
        io.to(authorizedRoomId).emit("review_item_dismissed", {
          reviewItemId: dismissed.reviewItemId,
        });
        if (typeof callback === "function") {
          callback({ success: true, reviewItemId: dismissed.reviewItemId });
        }
      } catch (err: any) {
        const knownErrors = [
          "Unauthorized room access",
          "Invalid reviewItemId",
          "Review item not found",
        ];
        const safeError = knownErrors.includes(err?.message)
          ? err.message
          : "Failed to dismiss review item";
        console.error(`[SOCKET] ❌ dismiss_review_item error:`, safeError);
        if (typeof callback === "function") {
          callback({ success: false, error: safeError });
        }
      }
    });

    socket.on("request_summary", async ({ roomId, summaryType, requestorName } = {}) => {
      let authorizedRoomId: string | null = null;
      try {
        authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        io.to(authorizedRoomId).emit("summary_generation_status", { status: 'generating', type: summaryType });
        const newSummary = await SummaryBuilder.generateSummary(authorizedRoomId, summaryType, requestorName);
        io.to(authorizedRoomId).emit("document_created", newSummary);
        MemoryService.triggerBackgroundRebuild(authorizedRoomId);
      } catch (err: any) {
        console.error(`[SOCKET] ❌ request_summary error:`, err?.message);
      } finally {
        if (authorizedRoomId) {
          io.to(authorizedRoomId).emit("summary_generation_status", { status: 'idle', type: summaryType });
        }
      }
    });

    // ─── Delivery Acknowledgements ─────────────────────────────
    socket.on("message-delivered", ({ clientId, senderSocketId } = {}) => {
      if (!clientId || typeof senderSocketId !== 'string' || !senderSocketId.trim()) return;
      io.to(senderSocketId).emit("message-delivered", { clientId });
    });

    // ─── WebRTC Signaling ──────────────────────────────────────
    socket.on("offer", async ({ roomId, offer } = {}) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        socket.to(authorizedRoomId).emit("offer", { roomId: authorizedRoomId, offer });
      } catch {
        socket.emit("room_error", { error: "Unauthorized room access" });
      }
    });

    socket.on("answer", async ({ roomId, answer } = {}) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        socket.to(authorizedRoomId).emit("answer", { roomId: authorizedRoomId, answer });
      } catch {
        socket.emit("room_error", { error: "Unauthorized room access" });
      }
    });

    socket.on("ice-candidate", async ({ roomId, candidate } = {}) => {
      try {
        const authorizedRoomId = await RoomAuthorizationService.requireAuthorizedSocketRoom(
          socket as any,
          roomId,
          resolveDB()
        );
        socket.to(authorizedRoomId).emit("ice-candidate", { roomId: authorizedRoomId, candidate });
      } catch {
        socket.emit("room_error", { error: "Unauthorized room access" });
      }
    });

    socket.on("disconnect", (reason) => {
      console.log(`[SOCKET] 🔌 Client disconnected: ${socket.id} (${reason})`);
    });
  });
};

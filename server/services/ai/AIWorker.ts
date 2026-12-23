import { getDB } from "../../config/db.js";
import { groq, sanitizeProviderErrorMessage, withGroqRetry } from "../../utils/groqClient.js";
import { GroqPromptManager } from "./GroqPromptManager.js";
import { GroqJsonParser, GroqPayload } from "./GroqJsonParser.js";
import { TaskService } from "../tasks/TaskService.js";
import { NotesService } from "../notes/NotesService.js";
import { DocumentService } from "../documents/DocumentService.js";
import { MessageRelevanceService } from "./MessageRelevanceService.js";
import { ExtractionContextBuilder, resolveObservedAssignee } from "./ExtractionContextBuilder.js";
import { ExtractionEventService, eventFingerprint } from "./ExtractionEventService.js";
import { DecisionService } from "../decisions/DecisionService.js";
import { logicalBurstKey, MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST, ProviderAttemptBudgetService } from "./ProviderAttemptBudgetService.js";
import { DeadlineService } from "./DeadlineService.js";
import { logger } from "../../utils/logger.js";
import { Server } from "socket.io";
import { detectPersona } from "../../ai/router.js";
import { createHash } from "node:crypto";

function combineAbortSignals(externalSignal?: AbortSignal, timeoutSignal?: AbortSignal): AbortSignal | undefined {
  const signals = [externalSignal, timeoutSignal].filter(Boolean) as AbortSignal[];
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);

  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

export class AIWorker {
  // Debounce window in milliseconds (8 seconds)
  private static readonly DEBOUNCE_MS = 8000;

  // Active timers per room
  private static timers = new Map<string, ReturnType<typeof setTimeout>>();

  // Active AbortControllers per room
  private static abortControllers = new Map<string, AbortController>();

  // In-memory mutex per room for fast single-process debouncing
  private static activeRooms = new Set<string>();

  // The normal client persists over HTTP and then broadcasts over Socket.IO.
  // Remember recent IDs so the second path cannot reset the debounce window.
  private static recentEnqueues = new Map<string, Map<string, number>>();
  private static readonly ENQUEUE_DEDUP_MS = 60_000;
  private static retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static retryAttempts = new Map<string, number>();
  // One queued retry plus two attempts across up to three model fallbacks caps
  // a logical burst at 12 physical provider attempts in the worst case.
  private static readonly MAX_AUTOMATIC_RETRIES = 1;
  static readonly MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST = MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST;
  private static readonly RETRY_BASE_MS = 1000;

  // Narrow test seam for deterministic worker integration tests. Production
  // always uses getDB() and the configured Groq client.
  private static testPool: any = null;
  private static testGroqClient: any = undefined;

  static setTestDependencies(dependencies?: { pool?: any; groqClient?: any }) {
    this.testPool = dependencies?.pool || null;
    this.testGroqClient = dependencies && "groqClient" in dependencies
      ? dependencies.groqClient
      : undefined;
  }

  static resetTestState() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    for (const controller of this.abortControllers.values()) controller.abort();
    this.timers.clear();
    this.retryTimers.clear();
    this.retryAttempts.clear();
    this.abortControllers.clear();
    this.activeRooms.clear();
    this.recentEnqueues.clear();
    this.setTestDependencies();
  }

  /**
   * Structured logging helper.
   */
  private static logStage(stage: string, meta: Record<string, unknown> = {}) {
    logger.info("PIPELINE", JSON.stringify({ stage, ...meta }));
  }

  /**
   * Re-enqueue rooms that contain persisted messages beyond their durable
   * screening watermark. Debounce timers are intentionally in-memory, so a
   * process interruption can otherwise strand messages until another message
   * arrives in the same room.
   */
  static async recoverPendingRooms(io: Server): Promise<number> {
    const pool = this.testPool || getDB();
    this.logStage("AI_RECOVERY_SCAN_STARTED");
    try {
      const result = await pool.query(
        `SELECT DISTINCT ON (m.room_id)
                m.room_id, m.id, m.sender_id
         FROM messages m
         LEFT JOIN room_ai_cursors c ON c.room_id = m.room_id
         WHERE m.room_id IS NOT NULL
           AND COALESCE(m.ai_excluded_from_extraction, false) = false
           AND (
             COALESCE(c.last_screened_created_at, c.last_analyzed_created_at) IS NULL
             OR m.created_at > COALESCE(c.last_screened_created_at, c.last_analyzed_created_at)
             OR (
               m.created_at = COALESCE(c.last_screened_created_at, c.last_analyzed_created_at)
               AND m.id > COALESCE(c.last_screened_message_id, c.last_analyzed_message_id,
                                   '00000000-0000-0000-0000-000000000000'::uuid)
             )
           )
         ORDER BY m.room_id, m.created_at DESC, m.id DESC
         LIMIT 1000`
      );

      for (const row of result.rows) {
        this.enqueueMessage(row.room_id, {
          id: row.id,
          // The worker reloads the authoritative message from PostgreSQL.
          // Avoid selecting or logging message content during recovery.
          text: "",
          sender_name: "",
          user_id: row.sender_id || undefined
        }, io);
      }
      this.logStage("AI_RECOVERY_SCAN_COMPLETED", { pendingRooms: result.rows.length });
      return result.rows.length;
    } catch (err: any) {
      this.logStage("AI_RECOVERY_SCAN_FAILED", {
        errorName: err?.name || "Error",
        errorCode: err?.code || null
      });
      return 0;
    }
  }

  private static clearRetry(roomId: string) {
    const timer = this.retryTimers.get(roomId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(roomId);
    this.retryAttempts.delete(roomId);
  }

  private static async advanceAnalysisCursor(
    roomId: string,
    candidateMessageIds: string[],
    latestMessageId: string,
    relevance: { score: number; reasons: string[] },
    dbClient: any
  ) {
    await dbClient.query(
      `INSERT INTO message_ai_screening (
         message_id, room_id, classification, score, reasons, reconsider_count, screened_at, analyzed_at
       )
       SELECT id, room_id, 'analyzed', $3, $4::jsonb, 0, NOW(), NOW()
       FROM messages WHERE id = ANY($1::uuid[]) AND room_id = $2
       ON CONFLICT (message_id)
       DO UPDATE SET classification = 'analyzed', score = EXCLUDED.score,
                     reasons = EXCLUDED.reasons, analyzed_at = NOW(), screened_at = NOW()`,
      [candidateMessageIds, roomId, relevance.score, JSON.stringify(relevance.reasons)]
    );
    await dbClient.query(
      `INSERT INTO room_ai_cursors (
         room_id, last_analyzed_message_id, last_analyzed_created_at,
         last_screened_message_id, last_screened_created_at, updated_at
       )
       SELECT room_id, id, created_at, id, created_at, NOW()
       FROM messages WHERE room_id = $1 AND id = $2
       ON CONFLICT (room_id)
       DO UPDATE SET last_analyzed_message_id = EXCLUDED.last_analyzed_message_id,
                     last_analyzed_created_at = EXCLUDED.last_analyzed_created_at,
                     last_screened_message_id = EXCLUDED.last_screened_message_id,
                     last_screened_created_at = EXCLUDED.last_screened_created_at,
                     updated_at = NOW()`,
      [roomId, latestMessageId]
    );
  }

  private static async recordDurableUnresolvedAndAdvance(
    roomId: string,
    candidateMessageIds: string[],
    latestMessageId: string,
    relevance: { score: number; reasons: string[] },
    eventType: "provider_refusal" | "unresolved_burst",
    failureReason: string,
    diagnostics: Record<string, unknown>,
    dbClient: any
  ) {
    await ExtractionEventService.recordUnresolvedBurst(
      roomId,
      candidateMessageIds,
      eventType,
      failureReason,
      diagnostics,
      dbClient
    );
    await this.advanceAnalysisCursor(roomId, candidateMessageIds, latestMessageId, relevance, dbClient);
  }

  private static scheduleRetry(roomId: string, userId: string | null, io: Server, reason: string) {
    if (this.retryTimers.has(roomId)) return;
    const attempt = (this.retryAttempts.get(roomId) || 0) + 1;
    if (attempt > this.MAX_AUTOMATIC_RETRIES) {
      this.logStage("AI_RETRY_EXHAUSTED", { roomId, reason, attempts: attempt - 1 });
      return;
    }

    this.retryAttempts.set(roomId, attempt);
    const delayMs = this.RETRY_BASE_MS * Math.pow(2, attempt - 1);
    this.logStage("AI_RETRY_SCHEDULED", { roomId, reason, attempt, delayMs });
    const timer = setTimeout(async () => {
      this.retryTimers.delete(roomId);
      const controller = new AbortController();
      this.abortControllers.set(roomId, controller);
      const isFinalRetry = attempt >= this.MAX_AUTOMATIC_RETRIES;
      try {
        const outcome = await this.processBurst(roomId, userId, io, controller.signal, { finalizeOnFailure: isFinalRetry });
        if (outcome !== "contended") this.clearRetry(roomId);
      } catch (err: any) {
        if (controller.signal.aborted || err.intentionalAbort || err.code === "REQUEST_SUPERSEDED") {
          this.logStage("AI_RETRY_CANCELLED", { roomId, reason: "superseded" });
        } else if (err.code === "PROVIDER_ATTEMPT_BUDGET_EXHAUSTED") {
          this.logStage("AI_RETRY_SKIPPED_BUDGET_EXHAUSTED", { roomId });
          this.clearRetry(roomId);
        } else if (isFinalRetry) {
          this.logStage("AI_RETRY_EXHAUSTED", { roomId, reason: "final_retry_failed", attempts: attempt });
          this.clearRetry(roomId);
        } else {
          this.scheduleRetry(roomId, userId, io, "provider_or_pipeline_failure");
        }
      } finally {
        if (this.abortControllers.get(roomId) === controller) this.abortControllers.delete(roomId);
      }
    }, delayMs);
    this.retryTimers.set(roomId, timer);
  }

  /**
   * Enqueues a room for AI processing.
   * Debounces execution and cancels any in-flight requests.
   */
  static enqueueMessage(
    roomId: string,
    message: { id: string; text: string; sender_name: string; user_id?: string },
    io: Server
  ) {
    if (detectPersona(message.text)) {
      this.logStage("MESSAGE_QUEUE_PERSONA_SKIPPED", { roomId, messageId: message.id });
      return;
    }

    const now = Date.now();
    const roomEnqueues = this.recentEnqueues.get(roomId) || new Map<string, number>();
    for (const [messageId, seenAt] of roomEnqueues) {
      if (now - seenAt > this.ENQUEUE_DEDUP_MS) roomEnqueues.delete(messageId);
    }
    if (roomEnqueues.has(message.id)) {
      this.logStage("MESSAGE_QUEUE_DUPLICATE_SKIPPED", { roomId, messageId: message.id });
      return;
    }
    roomEnqueues.set(message.id, now);
    this.recentEnqueues.set(roomId, roomEnqueues);
    this.clearRetry(roomId);

    this.logStage("MESSAGE_QUEUED", { roomId, messageId: message.id });

    if (this.timers.has(roomId)) {
      clearTimeout(this.timers.get(roomId)!);
      this.timers.delete(roomId);
    }

    if (this.abortControllers.has(roomId)) {
      this.logStage("REQUEST_CANCELLED", { roomId });
      this.abortControllers.get(roomId)!.abort();
      this.abortControllers.delete(roomId);
    }

    const abortController = new AbortController();
    this.abortControllers.set(roomId, abortController);

    const timer = setTimeout(async () => {
      this.timers.delete(roomId);
      try {
        const outcome = await this.processBurst(roomId, message.user_id || null, io, abortController.signal);
        if (outcome !== "contended") this.clearRetry(roomId);
      } catch (err: any) {
        if (err.name === "AbortError" || err.message?.includes("aborted")) {
          this.logStage("PIPELINE_ABORTED", { roomId });
        } else if (err.code === "PROVIDER_ATTEMPT_BUDGET_EXHAUSTED") {
          this.logStage("AI_RETRY_SKIPPED_BUDGET_EXHAUSTED", { roomId });
          this.clearRetry(roomId);
        } else {
          this.logStage("PIPELINE_FAILED", {
            roomId,
            errorName: err?.name || "Error",
            errorCode: err?.code || err?.status || null
          });
          this.scheduleRetry(roomId, message.user_id || null, io, "provider_or_pipeline_failure");
        }
      } finally {
        if (this.abortControllers.get(roomId) === abortController) {
          this.abortControllers.delete(roomId);
        }
      }
    }, this.DEBOUNCE_MS);

    this.timers.set(roomId, timer);
  }

  /**
   * Runs the incremental Groq AI extraction burst on new unprocessed messages.
   * Uses PostgreSQL transactional advisory lock (`pg_try_advisory_xact_lock`) to serialize
   * cross-process execution safely.
   */
  static async processBurst(
    roomId: string,
    userId: string | null,
    io: Server,
    signal?: AbortSignal,
    options?: { finalizeOnFailure?: boolean }
  ) {
    this.logStage("AI_PIPELINE_STARTED", { roomId });
    console.log(`[AI_DEBUG] WORKER_STARTED\nroom=${roomId}`);

    const groqClient = this.testGroqClient !== undefined ? this.testGroqClient : groq;
    if (!groqClient) {
      logger.warn("AI-WORKER", "Groq client is not configured. Skipping background analysis.");
      console.log(`[AI_DEBUG] WORKER_SKIPPED\nroom=${roomId}\nreason=groq_not_configured`);
      return "no_work" as const;
    }

    // In-process fast lock
    if (this.activeRooms.has(roomId)) {
      this.logStage("AI_WORKER_BUSY_IN_MEMORY", { roomId, message: "Room processing in-flight in this process." });
      console.log(`[AI_DEBUG] WORKER_SKIPPED\nroom=${roomId}\nreason=busy_in_memory`);
      this.scheduleRetry(roomId, userId, io, "busy_in_memory");
      return "contended" as const;
    }

    this.activeRooms.add(roomId);
    const pool = this.testPool || getDB();
    const dbClient = await pool.connect();

    let currentStage = "init";
    let burstContext: {
      candidateMessageIds: string[];
      latestMessageId: string;
      relevance: { score: number; reasons: string[] };
    } | null = null;

    try {
      currentStage = "db_lock";
      // 1. Begin DB transaction and acquire PostgreSQL transaction-scoped advisory lock
      await dbClient.query('BEGIN');

      const lockRes = await dbClient.query(
        `SELECT pg_try_advisory_xact_lock(hashtext($1)) as acquired`,
        [roomId]
      );

      const acquired = Boolean(lockRes.rows[0]?.acquired);
      console.log(`[AI_DEBUG] DB_LOCK\nroom=${roomId}\nacquired=${acquired}`);

      if (!acquired) {
        this.logStage("AI_WORKER_BUSY_DB_LOCK", { roomId, message: "Room processing locked by another process." });
        console.log(`[AI_DEBUG] WORKER_SKIPPED\nroom=${roomId}\nreason=db_lock_failed`);
        await dbClient.query('ROLLBACK');
        this.scheduleRetry(roomId, userId, io, "db_lock_failed");
        return "contended" as const;
      }

      currentStage = "cursor_lookup";
      // 2. Fetch current watermark cursor for room within transaction (with microsecond precision)
      const cursorResult = await dbClient.query(
        `SELECT last_analyzed_message_id,
                to_char(last_analyzed_created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_analyzed_created_at_str,
                COALESCE(last_screened_message_id, last_analyzed_message_id) as last_screened_message_id,
                to_char(COALESCE(last_screened_created_at, last_analyzed_created_at), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_screened_created_at_str
         FROM room_ai_cursors WHERE room_id = $1 FOR UPDATE`,
        [roomId]
      );
      const cursorRow = cursorResult.rows[0];

      const cursorCreatedAtStr = cursorRow?.last_analyzed_created_at_str || null;
      const screenedCreatedAtStr = cursorRow?.last_screened_created_at_str || null;
      console.log(`[AI_DEBUG] CURSOR\nroom=${roomId}\nlast_created=${cursorCreatedAtStr || 'null'}\nlast_message=${cursorRow?.last_analyzed_message_id || 'null'}\nlast_screened_created=${screenedCreatedAtStr || 'null'}\nlast_screened_message=${cursorRow?.last_screened_message_id || 'null'}`);

      let newMessages: Array<{ id: string; text: string; sender_name: string; created_at: Date }> = [];
      let previousCursorDesc = "None (Start of room history)";

      currentStage = "query_new_messages";
      if (cursorRow && screenedCreatedAtStr) {
        previousCursorDesc = `${cursorRow.last_analyzed_message_id || 'N/A'} (${cursorCreatedAtStr})`;
        // Compound screening watermark comparison using microsecond timestamp + UUID.
        const newMsgResult = await dbClient.query(
          `SELECT id, text, sender_name, created_at FROM messages
           WHERE room_id = $1
             AND COALESCE(ai_excluded_from_extraction, false) = false
             AND (created_at > $2::timestamptz OR (created_at = $2::timestamptz AND id > $3))
           ORDER BY created_at ASC, id ASC`,
          [roomId, screenedCreatedAtStr, cursorRow.last_screened_message_id || '00000000-0000-0000-0000-000000000000']
        );
        newMessages = newMsgResult.rows;
      } else {
        // First run for room: fetch all messages ordered chronologically
        const newMsgResult = await dbClient.query(
          `SELECT id, text, sender_name, created_at FROM messages
           WHERE room_id = $1
             AND COALESCE(ai_excluded_from_extraction, false) = false
           ORDER BY created_at ASC, id ASC`,
          [roomId]
        );
        newMessages = newMsgResult.rows;
      }

      newMessages.sort((a, b) => {
        const timeDelta = a.created_at.getTime() - b.created_at.getTime();
        return timeDelta || a.id.localeCompare(b.id);
      });

      console.log(`[AI_DEBUG] NEW_MESSAGES\nroom=${roomId}\ncount=${newMessages.length}\nids=${newMessages.map(m => m.id).join(',')}`);

      if (newMessages.length === 0) {
        this.logStage("AI_GROQ_SKIPPED", { roomId, reason: "no_unprocessed_messages" });
        console.log(`[AI_DEBUG] WORKER_SKIPPED\nroom=${roomId}\nreason=no_unprocessed_messages`);
        await dbClient.query('COMMIT');
        this.clearRetry(roomId);
        return "no_work" as const;
      }

      // Reconsider a small persisted window of recently ordinary messages when
      // new context arrives. Each message is reconsidered at most twice.
      const reconsiderResult = await dbClient.query(
        `SELECT m.id, m.text, m.sender_name, m.created_at
         FROM message_ai_screening s
         JOIN messages m ON m.id = s.message_id
         WHERE s.room_id = $1
           AND s.classification = 'ordinary'
           AND s.reconsider_count < 2
           AND COALESCE(m.ai_excluded_from_extraction, false) = false
           AND m.created_at >= $2::timestamptz - INTERVAL '24 hours'
           AND (m.created_at < $2::timestamptz OR (m.created_at = $2::timestamptz AND m.id < $3))
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 10`,
        [roomId, newMessages[0].created_at, newMessages[0].id]
      );
      const reconsiderMessages = reconsiderResult.rows.reverse();
      const candidateById = new Map<string, { id: string; text: string; sender_name: string; created_at: Date }>();
      for (const message of [...reconsiderMessages, ...newMessages]) candidateById.set(message.id, message);
      const candidateMessages = [...candidateById.values()].sort((a, b) => {
        const timeDelta = a.created_at.getTime() - b.created_at.getTime();
        return timeDelta || a.id.localeCompare(b.id);
      });

      // 3. Fetch bounded historical context prior to the first candidate.
      const firstNewMsg = candidateMessages[0];
      const historyResult = await dbClient.query(
        `SELECT id, text, sender_name, created_at FROM messages
         WHERE room_id = $1
           AND COALESCE(ai_excluded_from_extraction, false) = false
           AND (created_at < $2 OR (created_at = $2 AND id < $3))
         ORDER BY created_at DESC, id DESC
         LIMIT 20`,
        [roomId, firstNewMsg.created_at, firstNewMsg.id]
      );
      const historicalMessages = historyResult.rows.reverse();

      // 4. Screen the complete new burst locally. Historical messages are used
      // only to resolve short confirmations, corrections, and selections.
      currentStage = "local_relevance_screening";
      const screeningStartedAt = Date.now();
      const relevance = MessageRelevanceService.classifyBurst(candidateMessages, historicalMessages);
      const screeningDurationMs = Date.now() - screeningStartedAt;
      burstContext = {
        candidateMessageIds: candidateMessages.map(message => message.id),
        latestMessageId: newMessages[newMessages.length - 1].id,
        relevance: { score: relevance.score, reasons: relevance.reasons }
      };
      this.logStage("AI_RELEVANCE_SCREENED", {
        roomId,
        totalMessages: candidateMessages.length,
        ordinaryMessages: relevance.ordinaryMessageIds.length,
        relevantMessages: relevance.relevantMessageIds.length,
        ambiguousMessages: relevance.ambiguousMessageIds.length,
        classification: relevance.classification,
        score: relevance.score,
        reasons: relevance.reasons,
        screeningDurationMs
      });

      if (relevance.classification === "ordinary") {
        for (const message of candidateMessages) {
          await dbClient.query(
            `INSERT INTO message_ai_screening (
               message_id, room_id, classification, score, reasons, reconsider_count, screened_at
             ) VALUES ($1, $2, 'ordinary', $3, $4::jsonb, 0, NOW())
             ON CONFLICT (message_id)
             DO UPDATE SET classification = 'ordinary', score = EXCLUDED.score,
                           reasons = EXCLUDED.reasons,
                           reconsider_count = message_ai_screening.reconsider_count + 1,
                           screened_at = NOW()`,
            [message.id, roomId, relevance.score, JSON.stringify(relevance.reasons)]
          );
        }
        const latestScreenedMsg = newMessages[newMessages.length - 1];
        await dbClient.query(
          `INSERT INTO room_ai_cursors (room_id, last_screened_message_id, last_screened_created_at, updated_at)
           SELECT room_id, id, created_at, NOW()
           FROM messages WHERE room_id = $1 AND id = $2
           ON CONFLICT (room_id)
           DO UPDATE SET last_screened_message_id = EXCLUDED.last_screened_message_id,
                         last_screened_created_at = EXCLUDED.last_screened_created_at,
                         updated_at = NOW()`,
          [roomId, latestScreenedMsg.id]
        );
        await dbClient.query('COMMIT');
        this.logStage("AI_GROQ_SKIPPED", {
          roomId,
          reason: "ordinary_messages_only",
          screenedMessages: candidateMessages.length,
          screeningDurationMs
        });
        console.log(`[AI_DEBUG] WORKER_SKIPPED\nroom=${roomId}\nreason=ordinary_messages_only`);
        this.clearRetry(roomId);
        return "processed" as const;
      }

      // 5. Fetch rolling summary
      currentStage = "context_build";
      const summaryResult = await dbClient.query(
        `SELECT content FROM summaries WHERE room_id = $1 LIMIT 1`,
        [roomId]
      );
      const rollingSummary = summaryResult.rows[0]?.content || "";

      // 6. Compile prompts
      const extractionContext = await ExtractionContextBuilder.build(roomId, historicalMessages, candidateMessages, dbClient, rollingSummary);
      const systemPrompt = GroqPromptManager.getSystemPrompt(rollingSummary, extractionContext);
      const userPrompt = GroqPromptManager.formatUserPrompt(historicalMessages, candidateMessages);

      this.logStage("AI_GROQ_STARTED", { roomId, newMessagesCount: candidateMessages.length, historyCount: historicalMessages.length });
      console.log(`[AI_DEBUG] GROQ_REQUEST\nroom=${roomId}\nnew_messages=${candidateMessages.length}\nhistorical_messages=${historicalMessages.length}`);
      io.to(roomId).emit("task_generation_status", { status: "generating" });

      currentStage = "groq_invocation";
      // 7. Call Groq with model fallback hierarchy
      let groqRequestCount = 0;
      const burstKey = logicalBurstKey(roomId, candidateMessages.map(message => message.id));
      // Production uses the pool so reservations commit independently of the
      // extraction transaction and survive rollback/restart. Test doubles may
      // expose only the transaction client.
      const budgetDb = typeof (pool as any).query === "function" ? pool : dbClient;
      const callModel = async (modelName: string, activeSignal?: AbortSignal) => {
        if (activeSignal?.aborted || signal?.aborted) {
          const cancelled: any = new Error("Request intentionally superseded");
          cancelled.name = "AbortError";
          cancelled.code = "REQUEST_SUPERSEDED";
          cancelled.intentionalAbort = true;
          throw cancelled;
        }
        const reservation = await ProviderAttemptBudgetService.reserveAttempt(budgetDb, roomId, burstKey, modelName);
        if (!reservation.allowed) {
          const exhausted: any = new Error(`Physical provider-attempt budget exhausted for burst ${burstKey.slice(0, 12)}`);
          exhausted.code = "PROVIDER_ATTEMPT_BUDGET_EXHAUSTED";
          throw exhausted;
        }
        groqRequestCount++;
        this.logStage("AI_GROQ_REQUEST", { roomId, model: modelName, requestNumber: groqRequestCount, physicalBurstAttempt: reservation.attempt, maxPhysicalAttempts: MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST });
        return groqClient.chat.completions.create({
          model: modelName,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
          ],
          temperature: 0.1,
          response_format: GroqPromptManager.getResponseFormat() as any,
          max_tokens: 1500
        }, { signal: activeSignal });
      };

      const isModelFallbackError = (err: any): boolean => {
        if (!err) return false;
        const status = err.status || err.statusCode;
        const msg = (err.message || "").toLowerCase();
        const code = (err.error?.error?.code || err.code || "").toLowerCase();

        if (status === 429 || msg.includes("rate_limit") || msg.includes("rate limit")) return true;

        if (status === 404 || status === 400) {
          if (code.includes("model_decommissioned") || code.includes("model_not_found") ||
              msg.includes("decommissioned") || msg.includes("does not exist") || msg.includes("not found")) {
            return true;
          }
        }

        return false;
      };

      const modelsToTry = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
      let completion;
      let selectedModel = "";

      for (let i = 0; i < modelsToTry.length; i++) {
        const modelName = modelsToTry[i];
        try {
          completion = await withGroqRetry(async (retrySignal) => {
            if (signal?.aborted) {
              const superseded: any = new Error("Request intentionally superseded");
              superseded.name = "AbortError";
              superseded.code = "REQUEST_SUPERSEDED";
              superseded.intentionalAbort = true;
              throw superseded;
            }
            try {
              return await callModel(modelName, combineAbortSignals(signal, retrySignal));
            } catch (err: any) {
              if (signal?.aborted) {
                err.intentionalAbort = true;
                err.code = "REQUEST_SUPERSEDED";
              }
              throw err;
            }
          }, 2);
          selectedModel = modelName;
          break;
        } catch (err: any) {
          const hasNextModel = i < modelsToTry.length - 1;
          if (hasNextModel && isModelFallbackError(err)) {
            const failure = err.status || sanitizeProviderErrorMessage(err.message);
            logger.warn("AI-WORKER", `Model "${modelName}" failed (${failure}). Switching to fallback model "${modelsToTry[i + 1]}".`);
            continue;
          }
          throw err;
        }
      }

      const rawJson = completion.choices[0]?.message?.content || "";
      const refusal = completion.choices[0]?.message?.refusal;
      console.log(`[AI_DEBUG] GROQ_RESPONSE\nroom=${roomId}\nresponse_received=${Boolean(rawJson.trim())}\nresponse_length=${rawJson.length}`);
      this.logStage("AI_GROQ_REQUESTS_COMPLETED", { roomId, actualGroqRequests: groqRequestCount });

      if (!rawJson.trim() && typeof refusal === "string" && refusal.trim()) {
        currentStage = "refusal_persistence";
        await this.recordDurableUnresolvedAndAdvance(
          roomId,
          burstContext.candidateMessageIds,
          burstContext.latestMessageId,
          burstContext.relevance,
          "provider_refusal",
          "provider_refusal",
          {
            model: selectedModel,
            refusal_length: refusal.length,
            relevance_classification: relevance.classification,
            relevance_score: relevance.score
          },
          dbClient
        );
        await dbClient.query('COMMIT');
        this.logStage("AI_EXTRACTION_REFUSAL_DURABLE", {
          roomId,
          model: selectedModel,
          disposition: "needs_review"
        });
        this.clearRetry(roomId);
        return "processed" as const;
      }

      if (!rawJson.trim()) {
        currentStage = "json_parse";
        throw new Error("Received empty response payload from Groq.");
      }

      currentStage = "json_parse";
      const payload: GroqPayload = GroqJsonParser.parse(rawJson, {
        timezone: extractionContext.timezone,
        evidenceTimestamps: new Map(candidateMessages.map(message => [message.id, message.created_at]))
      });
      this.logStage("AI_EXTRACTION_VALIDATED", {
        roomId,
        validEvents: payload.events.length,
        invalidEvents: payload.invalid_events.length
      });
      let tasksExtracted = payload.events.filter(event => event.event_type.includes("task")).length;
      let tasksInserted = 0, tasksUpdated = 0, tasksSkipped = 0;
      let notesExtracted = payload.events.filter(event => event.event_type === "create_note").length;
      let notesInserted = 0, notesSkipped = 0;
      let docsExtracted = payload.events.filter(event => event.event_type === "upsert_document").length;
      let docsInserted = 0, docsUpdated = 0, docsSkipped = 0;
      let eventsAccepted = 0, eventsQuarantined = payload.invalid_events.length;
      const timestamp = new Date().toISOString();
      const fallbackSourceId = newMessages[newMessages.length - 1].id;
      const eventsToEmit: Array<{ eventName: string; payload: any }> = [];

      for (const invalid of payload.invalid_events) {
        await ExtractionEventService.quarantineInvalid(roomId, invalid, dbClient);
        const safeEventType = /^[a-z_]{1,64}$/.test(invalid.event_type) ? invalid.event_type : "unknown";
        this.logStage("AI_EXTRACTION_QUARANTINED", {
          roomId,
          eventIndex: invalid.index,
          eventType: safeEventType,
          reason: "schema_validation",
          validationIssues: invalid.validation_issues.map(issue => ({
            code: issue.code,
            path: issue.path,
            expected: issue.expected,
            receivedType: issue.received_type
          }))
        });
      }

      if (payload.events.length === 0 && payload.invalid_events.length === 0) {
        const responseHash = createHash("sha256").update(rawJson).digest("hex");
        await ExtractionEventService.recordEmptyExtraction(
          roomId,
          candidateMessages.map(message => message.id),
          responseHash,
          {
            has_summary: Boolean(payload.summary),
            model: selectedModel,
            response_length: rawJson.length,
            relevance_classification: relevance.classification,
            relevance_score: relevance.score,
            relevance_reasons: relevance.reasons
          },
          dbClient
        );
        eventsQuarantined++;
        this.logStage("AI_EXTRACTION_EMPTY_DURABLE", {
          roomId,
          candidateMessages: candidateMessages.length,
          responseHash: responseHash.slice(0, 12),
          disposition: "needs_review"
        });
      }

      currentStage = "event_processing";
      for (const event of payload.events) {
        const existingRecord = await dbClient.query(
          `SELECT disposition FROM ai_extraction_events WHERE room_id = $1 AND event_fingerprint = $2`,
          [roomId, eventFingerprint(roomId, event)]
        );
        if (existingRecord.rows[0]?.disposition === 'accepted') continue;

        const evidenceError = ExtractionEventService.validateEvidence(event, extractionContext.authorized_message_ids);
        const assignee = (event.event_type === 'create_task' || event.event_type === 'update_task') ? event.payload.assignee : undefined;
        const authoritativeMember = resolveObservedAssignee(extractionContext.members, assignee);
        const memberError = assignee && (!authoritativeMember || authoritativeMember.display_name.trim().toLowerCase() !== assignee.display_name.trim().toLowerCase())
          ? 'Assignee identity or display name is not an observed authenticated room participant'
          : null;
        const deadline = (event.event_type === 'create_task' || event.event_type === 'update_task') ? event.payload.deadline : undefined;
        const deadlineError = deadline
          ? deadline.timezone !== extractionContext.timezone
            ? `Deadline timezone ${deadline.timezone} does not match room timezone ${extractionContext.timezone}`
            : DeadlineService.validate(deadline)
          : null;
        if (evidenceError || memberError || deadlineError || event.confidence < 0.6) {
          await ExtractionEventService.createRecord(roomId, event, event.confidence < 0.6 ? 'needs_review' : 'failed_validation', dbClient, evidenceError || memberError || deadlineError || 'Confidence below acceptance threshold');
          eventsQuarantined++;
          continue;
        }

        let accepted = false;
        let unresolvedReason: string | null = null;
        if (event.event_type === 'create_task') {
          const result = await TaskService.applyCreateEvent(roomId, event, dbClient);
          if (result.action === 'created') {
            accepted = true; tasksInserted++;
            this.logStage("TASK_CREATED", { roomId, taskId: result.task.id, eventType: event.event_type });
            eventsToEmit.push({ eventName: 'task_created', payload: { ...result.task, roomId, assignedToName: result.task.assigned_to_name, timestamp, userId } });
          } else { unresolvedReason = result.reason; tasksSkipped++; }
        } else if (event.event_type === 'update_task') {
          const result = await TaskService.applyUpdateEvent(roomId, event, dbClient);
          if (result.action === 'updated') {
            accepted = true; tasksUpdated++;
            eventsToEmit.push({ eventName: 'task_updated', payload: { ...result.task, roomId, assignedToName: result.task.assigned_to_name, timestamp, userId } });
          } else { unresolvedReason = result.reason; tasksSkipped++; }
        } else if (event.event_type === 'change_task_status') {
          const result = await TaskService.applyStatusEvent(roomId, event, dbClient);
          if (result.action === 'status_changed') {
            accepted = true; tasksUpdated++;
            eventsToEmit.push({ eventName: 'task_updated', payload: { ...result.task, roomId, assignedToName: result.task.assigned_to_name, timestamp, userId } });
          } else { unresolvedReason = result.reason; tasksSkipped++; }
        } else if (event.event_type === 'create_decision') {
          const decision = await DecisionService.create(roomId, event, dbClient);
          accepted = true;
          eventsToEmit.push({ eventName: 'decision_created', payload: decision });
        } else if (event.event_type === 'update_decision') {
          const decision = await DecisionService.update(roomId, event, dbClient);
          if (decision) { accepted = true; eventsToEmit.push({ eventName: 'decision_updated', payload: decision }); }
          else unresolvedReason = 'Target decision does not exist in this room';
        } else if (event.event_type === 'supersede_decision') {
          const decision = await DecisionService.supersede(roomId, event, dbClient);
          if (decision) { accepted = true; eventsToEmit.push({ eventName: 'decision_updated', payload: decision }); }
          else unresolvedReason = 'Target decision does not exist in this room';
        } else if (event.event_type === 'create_note') {
          if (await NotesService.isDuplicate(roomId, event.payload.type, event.payload.content, dbClient)) {
            unresolvedReason = 'Duplicate note'; notesSkipped++;
          } else {
            const note = await NotesService.create({ roomId, type: event.payload.type, title: event.payload.content.substring(0, 80), content: event.payload.content, confidence: event.confidence, createdBy: 'AI_SYSTEM', sourceMessageId: event.evidence_message_ids[0] }, dbClient);
            for (const messageId of event.evidence_message_ids) await dbClient.query(`INSERT INTO workspace_item_sources (workspace_item_id,item_type,message_id) VALUES ($1,'note',$2) ON CONFLICT (workspace_item_id,message_id) DO NOTHING`, [note.id, messageId]);
            accepted = true; notesInserted++;
            eventsToEmit.push({ eventName: 'note_created', payload: { ...note, roomId, timestamp, userId } });
          }
        } else if (event.event_type === 'upsert_document') {
          const result = await DocumentService.upsertDocument({ roomId, category: event.payload.type, title: event.payload.title, status: 'draft', summary: event.payload.content.substring(0, 200), content: event.payload.content, participants: [], sourceMessages: event.evidence_message_ids, confidence: event.confidence, sourceMessageId: event.evidence_message_ids[0] }, dbClient);
          for (const messageId of event.evidence_message_ids) await dbClient.query(`INSERT INTO workspace_item_sources (workspace_item_id,item_type,message_id) VALUES ($1,'document',$2) ON CONFLICT (workspace_item_id,message_id) DO NOTHING`, [result.document.id, messageId]);
          accepted = true;
          if (result.action === 'created') docsInserted++; else docsUpdated++;
          eventsToEmit.push({ eventName: result.action === 'created' ? 'document_created' : 'document_updated', payload: { ...result.document, roomId, timestamp, userId } });
        } else if (event.event_type === 'abstain') {
          unresolvedReason = event.payload.detail;
        }

        const disposition = event.event_type === 'abstain'
          ? 'rejected'
          : (accepted ? 'accepted' : 'awaiting_context');
        if (accepted) await ExtractionEventService.supersedeResolvedQuarantine(roomId, event, dbClient);
        await ExtractionEventService.createRecord(roomId, event, disposition, dbClient, unresolvedReason);
        if (accepted) eventsAccepted++; else eventsQuarantined++;
      }

      if (payload.summary && eventsAccepted > 0) {
        await dbClient.query(
          `INSERT INTO summaries (room_id, content, confidence, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (room_id)
           DO UPDATE SET content = EXCLUDED.content, confidence = EXCLUDED.confidence, updated_at = NOW()`,
          [roomId, payload.summary, payload.summary_confidence ?? null]
        );
        eventsToEmit.push({
          eventName: "summary_updated",
          payload: { roomId, summary: payload.summary, messageId: fallbackSourceId, timestamp, userId }
        });
      } else if (payload.summary) {
        this.logStage("AI_SUMMARY_SKIPPED", {
          roomId,
          reason: "no_accepted_events",
          proposedEvents: payload.events.length,
          invalidEvents: payload.invalid_events.length
        });
      }

      this.logStage('AI_EXTRACTION_EVENTS_PROCESSED', { roomId, proposed: payload.events.length + payload.invalid_events.length, accepted: eventsAccepted, quarantined: eventsQuarantined });

      // Advance analyzed and screened watermarks only after accepted or durably quarantined events persist.
      currentStage = "cursor_update";
      const latestProcessedMsg = newMessages[newMessages.length - 1];
      await this.advanceAnalysisCursor(
        roomId,
        burstContext.candidateMessageIds,
        latestProcessedMsg.id,
        burstContext.relevance,
        dbClient
      );

      // Commit DB transaction (automatically releases pg_try_advisory_xact_lock)
      await dbClient.query('COMMIT');
      this.logStage("CURSOR_ADVANCED", {
        roomId,
        messageId: latestProcessedMsg.id,
        acceptedEvents: eventsAccepted,
        quarantinedEvents: eventsQuarantined
      });
      console.log(`[AI_DEBUG] COMMITTED\nroom=${roomId}`);
      console.log(`[AI_DEBUG] CURSOR_ADVANCED\nroom=${roomId}\nnew_message=${latestProcessedMsg.id}`);

      const newCursorDesc = `${latestProcessedMsg.id} (${latestProcessedMsg.created_at.toISOString()})`;

      // Output Required Development Log Format
      console.log(`\nAI Worker:`);
      console.log(`room=${roomId}`);
      console.log(`previousCursor=${previousCursorDesc}`);
      console.log(`newMessages=[${newMessages.map((m) => m.id).join(", ")}]`);
      console.log(`groqInputMessages=${candidateMessages.length}`);
      console.log(`tasks: extracted=${tasksExtracted} inserted=${tasksInserted} updated=${tasksUpdated} skipped=${tasksSkipped}`);
      console.log(`notes: extracted=${notesExtracted} inserted=${notesInserted} skipped=${notesSkipped}`);
      console.log(`documents: extracted=${docsExtracted} inserted=${docsInserted} updated=${docsUpdated} skipped=${docsSkipped}`);
      console.log(`newCursor=${newCursorDesc}\n`);

      // 9. Post-Commit Socket.IO Emissions (Socket.IO delivery failure does NOT rollback DB)
      for (const ev of eventsToEmit) {
        try {
          io.to(roomId).emit(ev.eventName, ev.payload);
        } catch (socketErr: any) {
          logger.warn("AI-WORKER", `Socket event emission failed post-commit (${ev.eventName}): ${sanitizeProviderErrorMessage(socketErr.message)}`);
        }
      }

      this.clearRetry(roomId);
      return "processed" as const;

    } catch (err: any) {
      this.logStage(currentStage === "event_processing" ? "TASK_PERSISTENCE_FAILED" : "AI_PIPELINE_FAILED", {
        roomId,
        pipelineStage: currentStage,
        errorName: err?.name || "Error",
        errorCode: err?.code || err?.status || null
      });
      console.log(`[AI_DEBUG] PIPELINE_ERROR\nroom=${roomId}\nstage=${currentStage}\nerror_name=${err?.name || 'Error'}\nerror_code=${err?.code || err?.status || 'none'}`);
      await dbClient.query('ROLLBACK');

      const isAborted = signal?.aborted || err?.intentionalAbort || err?.code === "REQUEST_SUPERSEDED";
      const isBudgetExhausted = err?.code === "PROVIDER_ATTEMPT_BUDGET_EXHAUSTED";
      const isDbFailure =
        err?.name === "DatabaseError" ||
        (typeof err?.code === "string" && (
          /^[0-9A-Z]{5}$/.test(err.code) ||
          ["ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND"].includes(err.code)
        ));
      const isProviderOrParseStage = currentStage === "groq_invocation" || currentStage === "json_parse";
      const shouldFinalizeUnresolved = Boolean(
        burstContext &&
        !isAborted &&
        (isBudgetExhausted || (options?.finalizeOnFailure && isProviderOrParseStage && !isDbFailure))
      );

      if (shouldFinalizeUnresolved && burstContext) {
        const reasonCode = isBudgetExhausted
          ? "provider_attempt_budget_exhausted"
          : currentStage === "json_parse"
            ? "unusable_provider_output"
            : "provider_invocation_failed";
        try {
          await dbClient.query('BEGIN');
          await this.recordDurableUnresolvedAndAdvance(
            roomId,
            burstContext.candidateMessageIds,
            burstContext.latestMessageId,
            burstContext.relevance,
            "unresolved_burst",
            reasonCode,
            {
              stage: currentStage,
              error_code: err?.code || err?.status || null,
              budget_exhausted: isBudgetExhausted
            },
            dbClient
          );
          await dbClient.query('COMMIT');
          this.logStage("AI_EXTRACTION_UNRESOLVED_DURABLE", {
            roomId,
            stage: currentStage,
            budgetExhausted: isBudgetExhausted,
            disposition: "needs_review"
          });
          this.clearRetry(roomId);
          return "processed" as const;
        } catch (finalizeErr: any) {
          await dbClient.query('ROLLBACK').catch(() => {});
          this.logStage("AI_EXTRACTION_UNRESOLVED_SAVE_FAILED", {
            roomId,
            errorName: finalizeErr?.name || "Error"
          });
        }
      }

      throw err;
    } finally {
      dbClient.release();
      this.activeRooms.delete(roomId);
      io.to(roomId).emit("task_generation_status", { status: "idle" });
    }
  }
}

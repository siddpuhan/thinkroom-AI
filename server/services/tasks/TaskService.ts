// TaskService.ts — Database operations for AI-extracted tasks
// IMPORTANT: assigned_to stores a DISPLAY NAME string (TEXT), not a user FK.

import { getDB } from '../../config/db.js';
import { areTasksSimilar } from '../ai/DeduplicationService.js';
import { ExtractionEvent } from '../ai/ExtractionContract.js';
import { DeadlineService } from '../ai/DeadlineService.js';
import { safeTimezone } from '../ai/ExtractionContextBuilder.js';

export class TaskService {
  static async recordSourcesStrict(taskId: string, messageIds: string[], client: any) {
    for (const messageId of messageIds) {
      await client.query(
        `INSERT INTO workspace_item_sources (workspace_item_id, item_type, message_id)
         VALUES ($1, 'task', $2) ON CONFLICT (workspace_item_id, message_id) DO NOTHING`,
        [taskId, messageId]
      );
    }
  }

  static async recordActivity(taskId: string, activityType: string, metadata: Record<string, unknown>, client: any) {
    await client.query(
      `INSERT INTO task_activity (task_id, activity_type, actor_id, metadata)
       VALUES ($1, $2, 'AI_SYSTEM', $3::jsonb)`,
      [taskId, activityType, JSON.stringify({ ...metadata, ai_generated: true })]
    );
  }

  static async applyCreateEvent(roomId: string, event: Extract<ExtractionEvent, { event_type: 'create_task' }>, client: any) {
    const payload = event.payload;
    const deadline = payload.deadline?.iso || null;
    const duplicate = await this.findMatchingTask(
      roomId,
      payload.title,
      payload.assignee?.display_name || null,
      deadline,
      client
    );
    if (duplicate) return { action: 'ambiguous' as const, task: null, reason: `Potential duplicate active task ${duplicate.id}` };

    const result = await client.query(
      `INSERT INTO tasks
         (room_id, source_message_id, title, description, assigned_to_name, assigned_to_user_id,
          priority, status, deadline, deadline_precision, deadline_timezone, deadline_source_text, assignment_verification,
          confidence, ai_generated, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,true,'AI_SYSTEM') RETURNING *`,
      [roomId, event.evidence_message_ids[0], payload.title, payload.description || '',
       payload.assignee?.display_name || null, payload.assignee?.user_id || null,
       payload.priority || 'medium', payload.initial_status, deadline,
       payload.deadline?.precision || null, payload.deadline?.timezone || null,
       payload.deadline?.source_text || null, payload.assignee ? 'observed_participant' : 'unassigned', event.confidence]
    );
    const task = result.rows[0];
    if (payload.assignee) {
      await client.query(
        `INSERT INTO task_assignments (task_id, user_id) VALUES ($1, $2)
         ON CONFLICT (task_id, user_id) DO NOTHING`,
        [task.id, payload.assignee.user_id]
      );
    }
    await this.recordSourcesStrict(task.id, event.evidence_message_ids, client);
    await this.recordActivity(task.id, 'created', { evidence_message_ids: event.evidence_message_ids }, client);
    return { action: 'created' as const, task };
  }

  static async applyUpdateEvent(roomId: string, event: Extract<ExtractionEvent, { event_type: 'update_task' }>, client: any) {
    const currentResult = await client.query(
      `SELECT * FROM tasks WHERE id = $1 AND room_id = $2 AND is_deleted = false FOR UPDATE`,
      [event.target_task_id, roomId]
    );
    const current = currentResult.rows[0];
    if (!current) return { action: 'unmatched' as const, task: null, reason: 'Target task does not exist in this room' };

    const payload = event.payload;
    const changes: Array<{ field: string; column: string; value: unknown; previous: unknown; recordFieldActivity?: boolean }> = [];
    const requestedReopenStatus = payload.status;
    if (requestedReopenStatus && current.status !== 'completed') {
      return {
        action: 'invalid_transition' as const,
        task: null,
        reason: `update_task status can reopen only a completed task; current status is ${current.status}`
      };
    }
    if ('title' in payload) changes.push({ field: 'title', column: 'title', value: payload.title, previous: current.title });
    if ('description' in payload) changes.push({ field: 'description', column: 'description', value: payload.description, previous: current.description });
    if ('priority' in payload) changes.push({ field: 'priority', column: 'priority', value: payload.priority, previous: current.priority });
    if ('assignee' in payload) {
      changes.push({ field: 'assigned_to_name', column: 'assigned_to_name', value: payload.assignee?.display_name || null, previous: current.assigned_to_name });
      changes.push({ field: 'assigned_to_user_id', column: 'assigned_to_user_id', value: payload.assignee?.user_id || null, previous: current.assigned_to_user_id });
      changes.push({ field: 'assignment_verification', column: 'assignment_verification', value: payload.assignee ? 'observed_participant' : 'unassigned', previous: current.assignment_verification });
    }
    if ('deadline' in payload) {
      changes.push({ field: 'deadline', column: 'deadline', value: payload.deadline?.iso || null, previous: current.deadline });
      changes.push({ field: 'deadline_precision', column: 'deadline_precision', value: payload.deadline?.precision || null, previous: current.deadline_precision });
      changes.push({ field: 'deadline_timezone', column: 'deadline_timezone', value: payload.deadline?.timezone || null, previous: current.deadline_timezone });
      changes.push({ field: 'deadline_source_text', column: 'deadline_source_text', value: payload.deadline?.source_text || null, previous: current.deadline_source_text });
    }
    if (requestedReopenStatus) {
      changes.push({ field: 'status', column: 'status', value: requestedReopenStatus, previous: current.status, recordFieldActivity: false });
      changes.push({ field: 'completed_at', column: 'completed_at', value: null, previous: current.completed_at, recordFieldActivity: false });
      changes.push({ field: 'cancelled_at', column: 'cancelled_at', value: null, previous: current.cancelled_at, recordFieldActivity: false });
      changes.push({ field: 'blocked_at', column: 'blocked_at', value: null, previous: current.blocked_at, recordFieldActivity: false });
    }
    const values = changes.map(change => change.value);
    const assignments = changes.map((change, index) => `${change.column} = $${index + 1}`);
    values.push(event.target_task_id);
    const taskIdIndex = values.length;
    values.push(roomId);
    const roomIdIndex = values.length;
    const result = await client.query(
      `UPDATE tasks SET ${assignments.join(', ')}, updated_at = NOW()
       WHERE id = $${taskIdIndex} AND room_id = $${roomIdIndex} RETURNING *`,
      values
    );
    if ('assignee' in payload) {
      await client.query(`DELETE FROM task_assignments WHERE task_id = $1`, [event.target_task_id]);
      if (payload.assignee) {
        await client.query(`INSERT INTO task_assignments (task_id, user_id) VALUES ($1, $2) ON CONFLICT (task_id, user_id) DO NOTHING`, [event.target_task_id, payload.assignee.user_id]);
      }
    }
    await this.recordSourcesStrict(event.target_task_id, event.evidence_message_ids, client);
    for (const change of changes) {
      const sameDeadlineInstant =
        change.field === 'deadline' &&
        change.previous &&
        change.value &&
        !Number.isNaN(new Date(change.previous as any).getTime()) &&
        !Number.isNaN(new Date(change.value as any).getTime()) &&
        new Date(change.previous as any).getTime() === new Date(change.value as any).getTime();
      if (change.recordFieldActivity !== false && !sameDeadlineInstant && String(change.previous ?? '') !== String(change.value ?? '')) {
        await this.recordActivity(event.target_task_id, 'field_updated', {
          field: change.field, previous_value: change.previous, new_value: change.value,
          evidence_message_ids: event.evidence_message_ids
        }, client);
      }
    }
    if (requestedReopenStatus) {
      await this.recordActivity(event.target_task_id, 'status_updated', {
        previous_value: current.status,
        new_value: requestedReopenStatus,
        reason: 'explicit_reopen_correction',
        previous_completed_at: current.completed_at || null,
        evidence_message_ids: event.evidence_message_ids
      }, client);
    }
    return { action: 'updated' as const, task: result.rows[0] };
  }

  static async applyStatusEvent(roomId: string, event: Extract<ExtractionEvent, { event_type: 'change_task_status' }>, client: any) {
    const currentResult = await client.query(
      `SELECT * FROM tasks WHERE id = $1 AND room_id = $2 AND is_deleted = false FOR UPDATE`,
      [event.target_task_id, roomId]
    );
    const current = currentResult.rows[0];
    if (!current) return { action: 'unmatched' as const, task: null, reason: 'Target task does not exist in this room' };
    const status = event.payload.status;
    const result = await client.query(
      `UPDATE tasks SET status = $1,
         completed_at = CASE WHEN $1 = 'completed' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
         cancelled_at = CASE WHEN $1 = 'cancelled' THEN COALESCE(cancelled_at, NOW()) ELSE NULL END,
         blocked_at = CASE WHEN $1 = 'blocked' THEN COALESCE(blocked_at, NOW()) ELSE NULL END,
         updated_at = NOW() WHERE id = $2 AND room_id = $3 RETURNING *`,
      [status, event.target_task_id, roomId]
    );
    await this.recordSourcesStrict(event.target_task_id, event.evidence_message_ids, client);
    await this.recordActivity(event.target_task_id, 'status_updated', {
      previous_value: current.status, new_value: status, reason: event.payload.reason || null,
      evidence_message_ids: event.evidence_message_ids
    }, client);
    return { action: 'status_changed' as const, task: result.rows[0] };
  }
  /**
   * Finds an existing active task in the room that is semantically similar to the target task.
   */
  static async findMatchingTask(
    roomId: string,
    title: string,
    assignedTo?: string | null,
    deadline?: string | Date | null,
    client?: any,
    options?: { isUpdate?: boolean; updateType?: string | null }
  ) {
    const db = client || getDB();
    const result = await db.query(
      `SELECT * FROM tasks WHERE room_id = $1 AND is_deleted = false AND is_archived = false
         AND status IN ('pending', 'in_progress', 'blocked') ORDER BY updated_at DESC`,
      [roomId]
    );

    const candidates = result.rows;

    // 1. If explicitly marked as an update or has updateType, try matching title allowing reassignment & deadline change
    if (options?.isUpdate || options?.updateType) {
      for (const candidate of candidates) {
        if (
          areTasksSimilar(
            { title, assignedTo, deadline },
            { title: candidate.title, assigned_to_name: candidate.assigned_to_name, deadline: candidate.deadline },
            { allowReassignment: true, ignoreDeadline: true }
          )
        ) {
          return candidate;
        }
      }
    }

    // 2. Normal creation matching preserves deadline distinctions.
    for (const candidate of candidates) {
      if (
        areTasksSimilar(
          { title, assignedTo, deadline },
          { title: candidate.title, assigned_to_name: candidate.assigned_to_name, deadline: candidate.deadline },
          undefined
        )
      ) {
        return candidate;
      }
    }

    return null;
  }

  /**
   * Helper to record a message source in workspace_item_sources.
   */
  static async recordSource(taskId: string, messageId: string, client?: any) {
    if (!messageId) return;
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_REGEX.test(messageId)) return;

    const db = client || getDB();
    try {
      await db.query(
        `INSERT INTO workspace_item_sources (workspace_item_id, item_type, message_id)
         VALUES ($1, 'task', $2)
         ON CONFLICT (workspace_item_id, message_id) DO NOTHING`,
        [taskId, messageId]
      );
    } catch (err: any) {
      console.warn(`[TASK SERVICE] Provenance record failed (non-fatal):`, err.message);
    }
  }

  /**
   * Upserts a task: either updates an existing semantically similar task or creates a new one.
   * Returns { task, action: 'created' | 'updated' | 'skipped' }
   */
  static async upsertTask(taskData: any, client?: any) {
    const db = client || getDB();
    const {
      roomId,
      sourceMessageId,
      title,
      description,
      assignedTo,
      priority,
      status,
      deadline,
      confidence,
      aiGenerated,
      createdBy,
      isUpdate,
      updateType
    } = taskData;

    const existing = await this.findMatchingTask(roomId, title, assignedTo, deadline, db, { isUpdate, updateType });

    if (existing) {
      // UPDATE existing task with merged fields
      const newDeadline = deadline ? new Date(deadline).toISOString() : existing.deadline;
      const newAssignedTo = assignedTo || existing.assigned_to_name;
      const newPriority = priority || existing.priority;

      const updateResult = await db.query(
        `UPDATE tasks
         SET deadline = COALESCE($1, deadline),
             assigned_to_name = COALESCE($2, assigned_to_name),
             priority = COALESCE($3, priority),
             updated_at = NOW()
         WHERE id = $4
         RETURNING *`,
        [newDeadline, newAssignedTo, newPriority, existing.id]
      );

      const updatedTask = updateResult.rows[0];
      if (sourceMessageId) {
        await this.recordSource(updatedTask.id, sourceMessageId, db);
      }
      return { task: updatedTask, action: 'updated' as const };
    }

    // If marked as an update/confirmation but no matching historical task exists in room, skip duplicate creation
    if (isUpdate && (updateType === 'confirmation' || updateType === 'reassignment' || updateType === 'deadline_change')) {
      return { task: null, action: 'skipped' as const };
    }

    // CREATE new task
    const newTask = await this.create(taskData, db);
    return { task: newTask, action: 'created' as const };
  }

  /**
   * Create a new task. assigned_to is a display name string or null.
   */
  static async create(taskData: any, client?: any) {
    const db = client || getDB();
    const {
      roomId,
      sourceMessageId,
      title,
      description,
      assignedTo,
      priority,
      status,
      deadline,
      confidence,
      aiGenerated,
      createdBy
    } = taskData;

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeSourceMessageId = (sourceMessageId && UUID_REGEX.test(sourceMessageId))
      ? sourceMessageId
      : null;

    let sanitizedDeadline = null;
    if (deadline) {
      try {
        const d = new Date(deadline);
        if (!isNaN(d.getTime())) {
          sanitizedDeadline = d.toISOString();
        }
      } catch {
        // ignore invalid deadline
      }
    }

    const result = await db.query(`
      INSERT INTO tasks (
        room_id, source_message_id, title, description,
        assigned_to_name, priority, status, deadline, confidence, ai_generated, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [
      roomId,
      safeSourceMessageId,
      title,
      description || '',
      assignedTo || null,
      priority || 'medium',
      status || 'pending',
      sanitizedDeadline,
      confidence || 0.7,
      aiGenerated !== undefined ? aiGenerated : true,
      createdBy || 'AI_SYSTEM'
    ]);

    const newTask = result.rows[0];

    if (safeSourceMessageId) {
      await this.recordSource(newTask.id, safeSourceMessageId, db);
    }

    try {
      await db.query(`
        INSERT INTO task_activity (task_id, activity_type, actor_id)
        VALUES ($1, $2, $3)
      `, [newTask.id, 'created', createdBy || 'AI_SYSTEM']);
    } catch {
      // non-fatal
    }

    return newTask;
  }

  static async updateStatus(taskId: string, newStatus: string, roomId: string, actorId?: string, client?: any) {
    const db = client || getDB();
    const validStatuses = ['pending', 'in_progress', 'blocked', 'completed', 'cancelled'];
    if (!validStatuses.includes(newStatus)) {
      throw new Error(`Invalid status: ${newStatus}`);
    }

    const result = await db.query(`
      UPDATE tasks SET status = $1,
        completed_at = CASE WHEN $1 = 'completed' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
        cancelled_at = CASE WHEN $1 = 'cancelled' THEN COALESCE(cancelled_at, NOW()) ELSE NULL END,
        blocked_at = CASE WHEN $1 = 'blocked' THEN COALESCE(blocked_at, NOW()) ELSE NULL END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND room_id = $3 RETURNING *
    `, [newStatus, taskId, roomId]);

    if (result.rows.length === 0) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }

    const updatedTask = result.rows[0];
    try {
      await db.query(`
        INSERT INTO task_activity (task_id, activity_type, actor_id, metadata)
        VALUES ($1, $2, $3, $4)
      `, [taskId, 'status_updated', actorId || 'SYSTEM', JSON.stringify({ newStatus })]);
    } catch {
      // ignore
    }

    return updatedTask;
  }

  static async getTasksByRoom(roomId: string, client?: any) {
    const db = client || getDB();
    const result = await db.query(`
      SELECT * FROM tasks WHERE room_id = $1 ORDER BY created_at DESC
    `, [roomId]);
    return result.rows;
  }

  static async complete(taskId: string, roomId: string, actorId?: string, client?: any) {
    return this.updateStatus(taskId, 'completed', roomId, actorId, client);
  }

  static async update(taskId: string, { title, description }: { title: string; description: string }, roomId: string, client?: any) {
    const db = client || getDB();
    const result = await db.query(`
      UPDATE tasks SET title = $1, description = $2, updated_at = CURRENT_TIMESTAMP
      WHERE id = $3 AND room_id = $4 RETURNING *
    `, [title, description, taskId, roomId]);

    if (result.rows.length === 0) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }
    return result.rows[0];
  }

  static async updateManualDetails(
    taskId: string,
    updates: {
      title?: unknown;
      description?: unknown;
      priority?: unknown;
      deadline?: unknown;
      assigneeUserId?: unknown;
    },
    roomId: string,
    actorId?: string | null,
    client?: any
  ) {
    const dbOrPool = client || getDB();
    const ownsTransaction = typeof dbOrPool?.connect === 'function';
    const db = ownsTransaction ? await dbOrPool.connect() : dbOrPool;

    try {
      if (ownsTransaction) {
        await db.query('BEGIN');
      }

      const currentResult = await db.query(
        `SELECT * FROM tasks WHERE id = $1 AND room_id = $2 AND is_deleted = false FOR UPDATE`,
        [taskId, roomId]
      );
    const current = currentResult.rows[0];
    if (!current) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }

    const changes: Array<{ field: string; column: string; value: unknown; previous: unknown }> = [];

    if (updates.title !== undefined) {
      const trimmedTitle = typeof updates.title === 'string' ? updates.title.trim() : '';
      if (!trimmedTitle || trimmedTitle.length > 300) {
        throw new Error('Title must be between 1 and 300 characters');
      }
      changes.push({ field: 'title', column: 'title', value: trimmedTitle, previous: current.title });
    }

    if (updates.description !== undefined) {
      if (updates.description !== null && typeof updates.description !== 'string') {
        throw new Error('Invalid description');
      }
      const trimmedDesc = typeof updates.description === 'string' ? updates.description.trim() : '';
      if (trimmedDesc.length > 4000) {
        throw new Error('Description must be at most 4000 characters');
      }
      changes.push({ field: 'description', column: 'description', value: trimmedDesc, previous: current.description });
    }

    if (updates.priority !== undefined) {
      const validPriorities = ['low', 'medium', 'high', 'urgent'];
      if (typeof updates.priority !== 'string' || !validPriorities.includes(updates.priority)) {
        throw new Error('Invalid priority');
      }
      changes.push({ field: 'priority', column: 'priority', value: updates.priority, previous: current.priority });
    }

    if (updates.deadline !== undefined) {
      if (updates.deadline === null || updates.deadline === '') {
        changes.push({ field: 'deadline', column: 'deadline', value: null, previous: current.deadline });
        changes.push({ field: 'deadline_precision', column: 'deadline_precision', value: null, previous: current.deadline_precision });
        changes.push({ field: 'deadline_timezone', column: 'deadline_timezone', value: null, previous: current.deadline_timezone });
        changes.push({ field: 'deadline_source_text', column: 'deadline_source_text', value: null, previous: current.deadline_source_text });
      } else if (typeof updates.deadline === 'string') {
        const settingsRes = await db.query(`SELECT timezone FROM room_ai_settings WHERE room_id = $1`, [roomId]);
        const roomTimezone = safeTimezone(settingsRes.rows[0]?.timezone);
        const normalized = DeadlineService.normalizeDateString(updates.deadline, roomTimezone);
        if (!normalized) {
          throw new Error('Invalid deadline date (expected YYYY-MM-DD)');
        }
        changes.push({ field: 'deadline', column: 'deadline', value: normalized.iso, previous: current.deadline });
        changes.push({ field: 'deadline_precision', column: 'deadline_precision', value: normalized.precision, previous: current.deadline_precision });
        changes.push({ field: 'deadline_timezone', column: 'deadline_timezone', value: normalized.timezone, previous: current.deadline_timezone });
        changes.push({ field: 'deadline_source_text', column: 'deadline_source_text', value: normalized.source_text, previous: current.deadline_source_text });
      } else {
        throw new Error('Invalid deadline');
      }
    }

    let resolvedAssigneeId: string | null | undefined = undefined;
    if (updates.assigneeUserId !== undefined) {
      if (updates.assigneeUserId === null || updates.assigneeUserId === '') {
        resolvedAssigneeId = null;
        changes.push({ field: 'assigned_to_name', column: 'assigned_to_name', value: null, previous: current.assigned_to_name });
        changes.push({ field: 'assigned_to_user_id', column: 'assigned_to_user_id', value: null, previous: current.assigned_to_user_id });
        changes.push({ field: 'assignment_verification', column: 'assignment_verification', value: 'unassigned', previous: current.assignment_verification });
      } else if (typeof updates.assigneeUserId === 'string') {
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const candidateId = updates.assigneeUserId.trim();
        if (!uuidRegex.test(candidateId)) {
          throw new Error('Invalid assignee user ID');
        }
        const memberRes = await db.query(
          `SELECT rm.user_id,
                  COALESCE(NULLIF(trim(u.full_name), ''), NULLIF(trim(u.name), ''), u.email, 'Member') AS display_name
           FROM room_members rm
           LEFT JOIN users u ON u.id = rm.user_id
           WHERE rm.room_id = $1 AND rm.user_id = $2
           LIMIT 1`,
          [roomId, candidateId]
        );
        if (memberRes.rows.length === 0) {
          throw new Error('Assignee must be an authorized member of this room');
        }
        resolvedAssigneeId = candidateId;
        changes.push({ field: 'assigned_to_name', column: 'assigned_to_name', value: memberRes.rows[0].display_name, previous: current.assigned_to_name });
        changes.push({ field: 'assigned_to_user_id', column: 'assigned_to_user_id', value: candidateId, previous: current.assigned_to_user_id });
        changes.push({ field: 'assignment_verification', column: 'assignment_verification', value: 'observed_participant', previous: current.assignment_verification });
      } else {
        throw new Error('Invalid assignee user ID');
      }
    }

      if (changes.length === 0) {
        if (ownsTransaction) {
          await db.query('COMMIT');
        }
        return current;
      }

    const values = changes.map((c) => c.value);
    const assignments = changes.map((c, idx) => `${c.column} = $${idx + 1}`);
    values.push(taskId, roomId);
    const result = await db.query(
      `UPDATE tasks SET ${assignments.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${values.length - 1} AND room_id = $${values.length} RETURNING *`,
      values
    );

    if (resolvedAssigneeId !== undefined) {
      await db.query(`DELETE FROM task_assignments WHERE task_id = $1`, [taskId]);
      if (resolvedAssigneeId) {
        await db.query(
          `INSERT INTO task_assignments (task_id, user_id) VALUES ($1, $2) ON CONFLICT (task_id, user_id) DO NOTHING`,
          [taskId, resolvedAssigneeId]
        );
      }
    }

    for (const change of changes) {
      const sameDeadlineInstant =
        change.field === 'deadline' &&
        change.previous &&
        change.value &&
        !Number.isNaN(new Date(change.previous as any).getTime()) &&
        !Number.isNaN(new Date(change.value as any).getTime()) &&
        new Date(change.previous as any).getTime() === new Date(change.value as any).getTime();
      if (!sameDeadlineInstant && String(change.previous ?? '') !== String(change.value ?? '')) {
        await db.query(
          `INSERT INTO task_activity (task_id, activity_type, actor_id, metadata)
           VALUES ($1, 'field_updated', $2, $3::jsonb)`,
          [taskId, actorId || 'SYSTEM', JSON.stringify({ field: change.field, previous_value: change.previous, new_value: change.value })]
        );
      }
    }

    if (ownsTransaction) {
      await db.query('COMMIT');
    }
    return result.rows[0];
    } catch (err) {
      if (ownsTransaction) {
        await db.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      if (ownsTransaction && typeof db.release === 'function') {
        db.release();
      }
    }
  }

  static async softDelete(taskId: string, roomId: string, actorId?: string, client?: any) {
    const db = client || getDB();
    const result = await db.query(`
      UPDATE tasks SET is_deleted = true, deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND room_id = $2 RETURNING *
    `, [taskId, roomId]);

    if (result.rows.length === 0) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }
    return result.rows[0];
  }

  static async restore(taskId: string, roomId: string, actorId?: string, client?: any) {
    const db = client || getDB();
    const result = await db.query(`
      UPDATE tasks SET is_deleted = false, deleted_at = null, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND room_id = $2 RETURNING *
    `, [taskId, roomId]);

    if (result.rows.length === 0) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }
    return result.rows[0];
  }

  static async hardDelete(taskId: string, roomId: string, client?: any) {
    const db = client || getDB();
    const result = await db.query(`DELETE FROM tasks WHERE id = $1 AND room_id = $2 RETURNING *`, [taskId, roomId]);
    if (result.rows.length === 0) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }
    return result.rows[0];
  }

  static async toggleArchive(taskId: string, isArchived: boolean, roomId: string, actorId?: string, client?: any) {
    const db = client || getDB();
    const result = await db.query(`
      UPDATE tasks SET is_archived = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND room_id = $3 RETURNING *
    `, [isArchived, taskId, roomId]);

    if (result.rows.length === 0) {
      throw new Error(`Task ${taskId} not found in room ${roomId}`);
    }
    return result.rows[0];
  }
}

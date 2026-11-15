import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomAuthorizationService } from './services/auth/roomAuthorization.service.js';
import { TaskService } from './services/tasks/TaskService.js';
import { DecisionService } from './services/decisions/DecisionService.js';

const roomA = 'room-a';
const roomB = 'room-b';
const taskId = '00000000-0000-4000-8000-000000000101';
const decisionId = '00000000-0000-4000-8000-000000000102';
const messageId = '00000000-0000-4000-8000-000000000103';

test('an authenticated socket is authorized only for rooms it joined', () => {
  const socket = { rooms: new Set(['socket-id', roomA]) } as any;
  assert.equal(RoomAuthorizationService.requireJoinedRoom(socket, ` ${roomA} `), roomA);
  assert.throws(
    () => RoomAuthorizationService.requireJoinedRoom(socket, roomB),
    /Unauthorized room access/
  );
  assert.throws(
    () => RoomAuthorizationService.requireJoinedRoom(socket, ''),
    /Unauthorized room access/
  );
});

function taskClient() {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  return {
    statements,
    query: async (sql: string, values: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      statements.push({ sql: normalized, values });
      if (normalized.startsWith('UPDATE tasks SET status')) {
        const [, requestedTaskId, requestedRoomId] = values;
        return requestedTaskId === taskId && requestedRoomId === roomA
          ? { rows: [{ id: taskId, room_id: roomA, status: values[0] }] }
          : { rows: [] };
      }
      return { rows: [] };
    }
  };
}

test('authorized task workflow remains functional and records the authenticated actor', async () => {
  const client = taskClient();
  const result = await TaskService.updateStatus(taskId, 'in_progress', roomA, 'user-a', client);
  assert.equal(result.status, 'in_progress');
  const mutation = client.statements.find(statement => statement.sql.startsWith('UPDATE tasks SET status'))!;
  assert.match(mutation.sql, /WHERE id = \$2 AND room_id = \$3/);
  assert.deepEqual(mutation.values, ['in_progress', taskId, roomA]);
  const activity = client.statements.find(statement => statement.sql.includes('INSERT INTO task_activity'))!;
  assert.equal(activity.values[2], 'user-a');
});

test('a task in another room cannot be modified', async () => {
  const client = taskClient();
  await assert.rejects(
    TaskService.updateStatus(taskId, 'completed', roomB, 'user-b', client),
    /not found in room room-b/
  );
  assert.equal(client.statements.some(statement => statement.sql.includes('INSERT INTO task_activity')), false);
});

test('an invalid task id is rejected without a side effect', async () => {
  const client = taskClient();
  await assert.rejects(
    TaskService.updateStatus('00000000-0000-4000-8000-000000000199', 'completed', roomA, 'user-a', client),
    /not found in room room-a/
  );
  assert.equal(client.statements.length, 1);
});

const taskMutationCases = [
  {
    name: 'details update',
    invoke: (roomId: string, client: any) => TaskService.update(taskId, { title: 'Scoped title', description: 'Scoped description' }, roomId, client)
  },
  {
    name: 'soft delete',
    invoke: (roomId: string, client: any) => TaskService.softDelete(taskId, roomId, 'user-a', client)
  },
  {
    name: 'restore',
    invoke: (roomId: string, client: any) => TaskService.restore(taskId, roomId, 'user-a', client)
  },
  {
    name: 'hard delete',
    invoke: (roomId: string, client: any) => TaskService.hardDelete(taskId, roomId, client)
  },
  {
    name: 'archive toggle',
    invoke: (roomId: string, client: any) => TaskService.toggleArchive(taskId, true, roomId, 'user-a', client)
  }
];

for (const mutation of taskMutationCases) {
  test(`task ${mutation.name} accepts the resource room and rejects another room`, async () => {
    const makeClient = () => ({
      statements: [] as Array<{ sql: string; values: unknown[] }>,
      async query(sql: string, values: unknown[] = []) {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        this.statements.push({ sql: normalized, values });
        return values.includes(taskId) && values.includes(roomA)
          ? { rows: [{ id: taskId, room_id: roomA }] }
          : { rows: [] };
      }
    });
    const authorizedClient = makeClient();
    const result = await mutation.invoke(roomA, authorizedClient);
    assert.equal(result.room_id, roomA);
    assert.match(authorizedClient.statements[0].sql, /room_id/);

    const unauthorizedClient = makeClient();
    await assert.rejects(mutation.invoke(roomB, unauthorizedClient), /not found in room room-b/);
    assert.equal(unauthorizedClient.statements.length, 1);
  });
}

function decisionClient() {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  return {
    statements,
    query: async (sql: string, values: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      statements.push({ sql: normalized, values });
      if (normalized.startsWith('SELECT * FROM decisions')) {
        return values[0] === decisionId && values[1] === roomA
          ? { rows: [{ id: decisionId, room_id: roomA, state: 'proposed' }] }
          : { rows: [] };
      }
      if (normalized.startsWith('UPDATE decisions SET title')) {
        return values[4] === decisionId && values[5] === roomA
          ? { rows: [{ id: decisionId, room_id: roomA, state: values[2] }] }
          : { rows: [] };
      }
      return { rows: [] };
    }
  };
}

const updateDecisionEvent = {
  schema_version: '2.0',
  event_type: 'update_decision',
  target_decision_id: decisionId,
  confidence: 0.9,
  evidence_message_ids: [messageId],
  payload: { state: 'confirmed' }
} as any;

test('authorized decision updates stay scoped to the selected room', async () => {
  const client = decisionClient();
  const result = await DecisionService.update(roomA, updateDecisionEvent, client);
  assert.equal(result.room_id, roomA);
  const update = client.statements.find(statement => statement.sql.startsWith('UPDATE decisions SET title'))!;
  assert.match(update.sql, /WHERE id = \$5 AND room_id = \$6/);
  assert.equal(update.values[5], roomA);
});

test('cross-room and invalid decision ids are rejected before mutation', async () => {
  for (const [roomId, targetId] of [[roomB, decisionId], [roomA, '00000000-0000-4000-8000-000000000198']] as const) {
    const client = decisionClient();
    const event = { ...updateDecisionEvent, target_decision_id: targetId };
    const result = await DecisionService.update(roomId, event, client);
    assert.equal(result, null);
    assert.equal(client.statements.some(statement => statement.sql.startsWith('UPDATE decisions SET title')), false);
  }
});

test('decision supersession scopes both lookup and final mutation to the room', async () => {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    statements.push({ sql: normalized, values });
    if (normalized.startsWith('SELECT * FROM decisions')) {
      return values[0] === decisionId && values[1] === roomA
        ? { rows: [{ id: decisionId, room_id: roomA }] }
        : { rows: [] };
    }
    if (normalized.startsWith('INSERT INTO decisions')) return { rows: [{ id: 'replacement', room_id: roomA }] };
    return { rows: [] };
  }};
  const event = {
    schema_version: '2.0', event_type: 'supersede_decision', target_decision_id: decisionId,
    confidence: 0.9, evidence_message_ids: [messageId],
    payload: { replacement: { title: 'Use PostgreSQL', description: 'Supersedes the earlier choice' } }
  } as any;
  const result = await DecisionService.supersede(roomA, event, client);
  assert.equal(result.room_id, roomA);
  const finalUpdate = statements.find(statement => statement.sql.startsWith("UPDATE decisions SET state = 'superseded'"))!;
  assert.match(finalUpdate.sql, /WHERE id = \$1 AND room_id = \$2/);
  assert.deepEqual(finalUpdate.values, [decisionId, roomA]);

  const deniedStatements: string[] = [];
  const deniedClient = { query: async (sql: string) => {
    deniedStatements.push(sql.replace(/\s+/g, ' ').trim());
    return { rows: [] };
  }};
  assert.equal(await DecisionService.supersede(roomB, event, deniedClient), null);
  assert.equal(deniedStatements.length, 1);
});

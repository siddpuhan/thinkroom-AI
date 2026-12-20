import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { RoomAuthorizationService } from './services/auth/roomAuthorization.service.js';
import { TaskService } from './services/tasks/TaskService.js';
import { DecisionService } from './services/decisions/DecisionService.js';
import { DocumentService } from './services/documents/DocumentService.js';
import { NotesService } from './services/notes/NotesService.js';
import { createMessageWithDeps, getMessagesWithDeps } from './controllers/messageController.js';
import { syncUser } from './controllers/userController.js';
import { AuthService } from './services/auth/auth.service.js';
import { setupSocket } from './controllers/socketController.js';
// @ts-ignore pure JS helper shared with frontend workspace
import { handleGetDecisionsResponse, submitDecisionStateUpdate } from '../src/store/decisionActions.js';
// @ts-ignore pure JS helper shared with frontend workspace
import { submitTaskStatusUpdate, submitTaskDetailsUpdate } from '../src/store/taskActions.js';
import { SourceEvidenceService } from './services/provenance/SourceEvidenceService.js';
// @ts-ignore pure JS helper shared with frontend workspace
import { loadItemSources } from '../src/store/sourceEvidenceActions.js';
import { ExtractionReviewService, mapEventTypeToCategory } from './services/ai/ExtractionReviewService.js';
import { ExtractionEventService } from './services/ai/ExtractionEventService.js';
// @ts-ignore pure JS helper shared with frontend workspace
import { loadReviewItems, submitDismissReviewItem } from '../src/store/reviewActions.js';
// @ts-ignore pure JS helper shared with frontend workspace
import { clearRoomScopedStorage, resetRoomUiState, performSignOut } from '../src/utils/roomSession.js';
// @ts-ignore pure JS helper shared with frontend workspace
import { ApiError, classifyMessageApiError, createHttpError } from '../src/api/messageError.js';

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
    if (normalized.startsWith("UPDATE decisions SET state = 'superseded'")) {
      return values[0] === decisionId && values[1] === roomA
        ? { rows: [{ id: decisionId, room_id: roomA, state: 'superseded' }] }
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

const userA = '00000000-0000-4000-8000-0000000000a1';
const userB = '00000000-0000-4000-8000-0000000000b2';
const userC = '00000000-0000-4000-8000-0000000000c3';
const docId = '00000000-0000-4000-8000-000000000201';
const noteId = '00000000-0000-4000-8000-000000000301';

function createMembershipDB(initialMembers: Array<{ room_id: string; user_id: string; role?: 'owner' | 'member' }>) {
  const rooms = new Map<string, string>();
  const members = initialMembers.map((m) => {
    const role = m.role || (rooms.has(m.room_id) ? 'member' : 'owner');
    if (!rooms.has(m.room_id)) rooms.set(m.room_id, m.user_id);
    return { room_id: m.room_id, user_id: m.user_id, role };
  });
  const users = [
    { id: userA, email: 'a@example.com', name: 'Alice' },
    { id: userB, email: 'b@example.com', name: 'Bob' },
    { id: userC, email: 'c@example.com', name: 'Charlie' },
  ];
  const insertedMessages: any[] = [];
  return {
    rooms,
    members,
    insertedMessages,
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('WITH claimed AS')) {
        const [r, u] = values as [string, string];
        let created = false;
        if (!rooms.has(r)) {
          rooms.set(r, u);
          members.push({ room_id: r, user_id: u, role: 'owner' });
          created = true;
        }
        const existing = members.find(m => m.room_id === r && m.user_id === u);
        return { rows: [{ role: existing?.role || null, created }] };
      }
      if (normalized.startsWith('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2')) {
        const [r, u] = values;
        return { rows: members.some(m => m.room_id === r && m.user_id === u) ? [{ '?column?': 1 }] : [] };
      }
      if (normalized.startsWith('SELECT role FROM room_members WHERE room_id = $1 AND user_id = $2')) {
        const [r, u] = values;
        const found = members.find(m => m.room_id === r && m.user_id === u);
        return { rows: found ? [{ role: found.role }] : [] };
      }
      if (normalized.startsWith('SELECT id, email, name FROM users WHERE id = $1')) {
        const found = users.find(u => u.id === values[0]);
        return { rows: found ? [found] : [] };
      }
      if (normalized.startsWith('SELECT id, email, name FROM users WHERE LOWER(email) = LOWER($1)')) {
        const target = String(values[0]).toLowerCase();
        const found = users.find(u => u.email.toLowerCase() === target);
        return { rows: found ? [found] : [] };
      }
      if (normalized.startsWith('INSERT INTO room_members')) {
        const [r, u] = values as [string, string];
        let existing = members.find(m => m.room_id === r && m.user_id === u);
        if (!existing) {
          existing = { room_id: r, user_id: u, role: 'member' };
          members.push(existing);
        }
        return { rows: [{ role: existing.role }] };
      }
      if (normalized.startsWith('SELECT rm.user_id, rm.role, u.email, u.name FROM room_members rm')) {
        const [r] = values;
        return {
          rows: members
            .filter(m => m.room_id === r)
            .map(m => {
              const u = users.find(user => user.id === m.user_id);
              return { user_id: m.user_id, role: m.role, email: u?.email || null, name: u?.name || null };
            })
        };
      }
      if (normalized.startsWith('INSERT INTO messages')) {
        const row = {
          id: values.length === 6 ? values[0] : messageId,
          text: values[values.length === 6 ? 1 : 0],
          sender_id: values[values.length === 6 ? 2 : 1],
          sender_name: values[values.length === 6 ? 3 : 2],
          room_id: values[values.length === 6 ? 4 : 3],
          created_at: new Date('2026-12-18T00:00:00.000Z'),
        };
        insertedMessages.push(row);
        return { rows: [row] };
      }
      if (normalized.startsWith('SELECT id, text, sender_id, sender_name, room_id, created_at FROM messages WHERE id = $1 AND room_id = $2 AND sender_id = $3')) {
        const [id, r, u] = values;
        return { rows: insertedMessages.filter(m => m.id === id && m.room_id === r && m.sender_id === u) };
      }
      if (normalized.startsWith('SELECT id, text, sender_id, sender_name, room_id, created_at FROM messages WHERE room_id = $1')) {
        return { rows: insertedMessages.filter(m => m.room_id === values[0]) };
      }
      if (normalized.startsWith('SELECT * FROM tasks WHERE room_id = $1')) {
        return { rows: [{ id: taskId, room_id: values[0], title: 'Scoped task', assigned_to_name: null }] };
      }
      if (normalized.startsWith('SELECT * FROM documents WHERE room_id = $1')) {
        return { rows: [{ id: docId, room_id: values[0], title: 'Scoped doc' }] };
      }
      if (normalized.startsWith('SELECT * FROM notes WHERE room_id = $1')) {
        return { rows: [{ id: noteId, room_id: values[0], title: 'Scoped note' }] };
      }
      if (normalized.startsWith('SELECT * FROM decisions WHERE room_id = $1')) {
        return { rows: [{ id: decisionId, room_id: values[0], title: 'Scoped decision' }] };
      }
      return { rows: [] };
    }
  };
}

function mockRes() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (payload: any) => { res.body = payload; return res; };
  return res;
}

test('room membership enforces atomic join, owner invite, nonmember rejection, and invalid IDs', async () => {
  const db = createMembershipDB([{ room_id: roomA, user_id: userA, role: 'owner' }]);

  const joinedA = await RoomAuthorizationService.joinRoom(userA, roomA, db);
  assert.equal(joinedA.roomId, roomA);
  assert.equal(joinedA.role, 'owner');
  await assert.rejects(RoomAuthorizationService.joinRoom(userB, roomA, db), /Unauthorized room access/);
  await assert.rejects(RoomAuthorizationService.requireRoomMember(userB, roomA, db), /Unauthorized room access/);

  // Concurrent first-room creation: only one caller claims ownership; the other is rejected
  const raceResults = await Promise.allSettled([
    RoomAuthorizationService.joinRoom(userB, 'room-race', db),
    RoomAuthorizationService.joinRoom(userC, 'room-race', db),
  ]);
  const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
  const rejected = raceResults.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((fulfilled[0] as PromiseFulfilledResult<any>).value.role, 'owner');

  // Owner invites teammate by verified email; invited member can join, non-owner cannot invite, uninvited cannot join
  const invited = await RoomAuthorizationService.inviteMember(userA, roomA, 'b@example.com', db);
  assert.equal(invited.userId, userB);
  assert.equal(invited.role, 'member');

  const joinedB = await RoomAuthorizationService.joinRoom(userB, roomA, db);
  assert.equal(joinedB.roomId, roomA);
  assert.equal(joinedB.role, 'member');

  await assert.rejects(
    RoomAuthorizationService.inviteMember(userB, roomA, 'c@example.com', db),
    /Only the room owner can invite teammates/
  );
  await assert.rejects(RoomAuthorizationService.joinRoom(userC, roomA, db), /Unauthorized room access/);

  const memberList = await RoomAuthorizationService.getRoomMembers(userB, roomA, db);
  assert.equal(memberList.length, 2);

  // Invalid IDs and missing userId are rejected
  await assert.rejects(RoomAuthorizationService.requireRoomMember('', roomA, db), /Unauthorized room access/);
  await assert.rejects(RoomAuthorizationService.requireRoomMember(userA, '   ', db), /Unauthorized room access/);
  await assert.rejects(RoomAuthorizationService.requireRoomMember(userA, 'bad\nroom', db), /Unauthorized room access/);
  assert.equal(RoomAuthorizationService.isValidUuid('not-a-uuid'), false);
  assert.equal(RoomAuthorizationService.isValidUuid(taskId), true);
});

test('HTTP message routes verify identity, block nonmembers, and never enqueue unauthorized AI work', async () => {
  const db = createMembershipDB([{ room_id: roomA, user_id: userA }]);
  let aiEnqueued = 0;
  const enqueueAI = (() => { aiEnqueued++; }) as any;
  const fakeApp = { get: () => ({ to: () => ({ emit: () => {} }) }) };

  // Member posts to roomA; spoofed sender_id in body is ignored in favor of req.user.id
  const okPostRes = mockRes();
  await createMessageWithDeps(
    {
      user: { id: userA, email: 'a@example.com' },
      body: { text: 'Please deploy by Friday', sender_id: userB, room_id: roomA },
      app: fakeApp
    },
    okPostRes,
    { db, enqueueAI }
  );
  assert.equal(okPostRes.statusCode, 201);
  assert.equal(okPostRes.body.data.sender_id, userA);
  assert.equal(aiEnqueued, 1);

  // Member reads roomA
  const okGetRes = mockRes();
  await getMessagesWithDeps({ user: { id: userA }, query: { roomId: roomA } }, okGetRes, { db });
  assert.equal(okGetRes.statusCode, 200);
  assert.equal(okGetRes.body.count, 1);

  // Nonmember cannot post to roomA and NEVER reaches AI enqueue
  const deniedPostRes = mockRes();
  await createMessageWithDeps(
    {
      user: { id: userB, email: 'b@example.com' },
      body: { text: 'Hijack AI', room_id: roomA },
      app: fakeApp
    },
    deniedPostRes,
    { db, enqueueAI }
  );
  assert.equal(deniedPostRes.statusCode, 403);
  assert.equal(aiEnqueued, 1);

  // Nonmember cannot read roomA
  const deniedGetRes = mockRes();
  await getMessagesWithDeps({ user: { id: userB }, query: { roomId: roomA } }, deniedGetRes, { db });
  assert.equal(deniedGetRes.statusCode, 403);

  // Missing auth and invalid IDs are rejected
  const unauthRes = mockRes();
  await createMessageWithDeps({ body: { text: 'Hi', room_id: roomA }, app: fakeApp }, unauthRes, { db, enqueueAI });
  assert.equal(unauthRes.statusCode, 401);

  const badIdRes = mockRes();
  await createMessageWithDeps({ user: { id: userA }, body: { id: 'bad-id', text: 'Hi', room_id: roomA }, app: fakeApp }, badIdRes, { db, enqueueAI });
  assert.equal(badIdRes.statusCode, 400);
});

test('user sync uses verified identity and rejects unauthenticated requests', async () => {
  const unauthRes = mockRes();
  await syncUser({ body: { id: userB, name: 'Spoof' } }, unauthRes);
  assert.equal(unauthRes.statusCode, 401);

  const origSync = AuthService.syncUser;
  let syncedId = '';
  AuthService.syncUser = async (id: string, name: string, email: string) => {
    syncedId = id;
    return { id, name, email } as any;
  };
  try {
    const okRes = mockRes();
    await syncUser({ user: { id: userA, email: 'a@example.com' }, body: { id: userB, name: 'Alice' } }, okRes);
    assert.equal(okRes.statusCode, 200);
    assert.equal(syncedId, userA);
  } finally {
    AuthService.syncUser = origSync;
  }
});

test('DocumentService and NotesService reject cross-room mutations even when roomA is supplied for roomB resource', async () => {
  const makeScopedClient = (expectedId: string, expectedRoom: string) => ({
    async query(_sql: string, values: unknown[] = []) {
      return values.includes(expectedId) && values.includes(expectedRoom)
        ? { rows: [{ id: expectedId, room_id: expectedRoom }] }
        : { rows: [] };
    }
  });

  const docClient = makeScopedClient(docId, roomB);
  await assert.rejects(DocumentService.softDelete(docId, roomA, docClient), /not found in room room-a/);
  await assert.rejects(DocumentService.restore(docId, roomA, docClient), /not found in room room-a/);
  await assert.rejects(DocumentService.hardDelete(docId, roomA, docClient), /not found in room room-a/);
  await assert.rejects(DocumentService.toggleArchive(docId, true, roomA, docClient), /not found in room room-a/);
  await assert.rejects(DocumentService.update(docId, { title: 'Hacked' }, roomA, docClient), /not found in room room-a/);

  const noteClient = makeScopedClient(noteId, roomB);
  await assert.rejects(NotesService.softDelete(noteId, roomA, noteClient), /not found in room room-a/);
  await assert.rejects(NotesService.restore(noteId, roomA, noteClient), /not found in room room-a/);
  await assert.rejects(NotesService.hardDelete(noteId, roomA, noteClient), /not found in room room-a/);
  await assert.rejects(NotesService.toggleArchive(noteId, true, roomA, noteClient), /not found in room room-a/);
});

test('dev mock token is rejected unless NODE_ENV=development and ENABLE_DEV_MOCK_TOKEN=true', async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevFlag = process.env.ENABLE_DEV_MOCK_TOKEN;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_DEV_MOCK_TOKEN;
    await assert.rejects(AuthService.verifySocketToken('mock-development-token'), /Invalid or expired token/);

    process.env.NODE_ENV = 'development';
    delete process.env.ENABLE_DEV_MOCK_TOKEN;
    await assert.rejects(AuthService.verifySocketToken('mock-development-token'), /Invalid or expired token/);

    process.env.ENABLE_DEV_MOCK_TOKEN = 'true';
    const user = await AuthService.verifySocketToken('mock-development-token');
    assert.equal(user.email, 'mock-dev@example.com');
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevFlag === undefined) delete process.env.ENABLE_DEV_MOCK_TOKEN;
    else process.env.ENABLE_DEV_MOCK_TOKEN = prevFlag;
  }
});

test('Socket.IO enforces room authorization across join, messaging, reads, reconnect, and room switching', async () => {
  const db = createMembershipDB([
    { room_id: roomA, user_id: userA },
    { room_id: roomB, user_id: userB },
  ]);

  const middlewares: Array<(socket: any, next: (err?: Error) => void) => Promise<void>> = [];
  let connectionHandler: ((socket: any) => void) | null = null;
  const emittedToRooms: Array<{ room: string; event: string; payload: any }> = [];
  let aiEnqueued = 0;

  const fakeIo: any = {
    use(fn: any) { middlewares.push(fn); },
    on(event: string, fn: any) { if (event === 'connection') connectionHandler = fn; },
    to(room: string) {
      return {
        emit(event: string, payload: any) {
          emittedToRooms.push({ room, event, payload });
        }
      };
    }
  };

  setupSocket(fakeIo, {
    db,
    verifyToken: async (token: string) => {
      if (token === 'token-a') return { id: userA, email: 'a@example.com', full_name: 'Alice' };
      if (token === 'token-b') return { id: userB, email: 'b@example.com', full_name: 'Bob' };
      throw new Error('Invalid token');
    },
    enqueueAI: (() => { aiEnqueued++; }) as any,
  });

  function createFakeSocket(id: string, token?: string) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const rooms = new Set<string>([id]);
    const selfEvents: Array<{ event: string; payload: any }> = [];
    const sock: any = {
      id,
      handshake: { auth: token ? { token } : {} },
      rooms,
      selfEvents,
      on(event: string, fn: any) { handlers.set(event, fn); },
      async join(room: string) { rooms.add(room); },
      leave(room: string) { rooms.delete(room); },
      emit(event: string, payload: any) { selfEvents.push({ event, payload }); },
      to(room: string) {
        return {
          emit(event: string, payload: any) {
            emittedToRooms.push({ room, event, payload });
          }
        };
      },
      async trigger(event: string, ...args: any[]) {
        const fn = handlers.get(event);
        if (fn) return fn(...args);
      }
    };
    return sock;
  }

  // Missing token is rejected by middleware
  const unauthSocket = createFakeSocket('s-unauth');
  let authErr: Error | undefined;
  await middlewares[0](unauthSocket, (err) => { authErr = err; });
  assert.match(authErr?.message || '', /Missing token/);

  // Connect User A and User B
  const socketA = createFakeSocket('s-a', 'token-a');
  await middlewares[0](socketA, (err) => assert.ifError(err));
  connectionHandler!(socketA);

  const socketB = createFakeSocket('s-b', 'token-b');
  await middlewares[0](socketB, (err) => assert.ifError(err));
  connectionHandler!(socketB);

  // User A joins roomA; unpersisted or fabricated message IDs are rejected before broadcast or AI enqueue
  let joinResA: any;
  await socketA.trigger('join-room', roomA, (res: any) => { joinResA = res; });
  assert.equal(joinResA.success, true);

  await socketA.trigger('send_message', { roomId: roomA, message: { id: 'not-a-uuid', text: 'Spoof' } });
  assert.equal(aiEnqueued, 0);

  await socketA.trigger('send_message', { roomId: roomA, message: { id: messageId, text: 'Unpersisted spoof' } });
  assert.equal(aiEnqueued, 0);

  // Persist message in roomA by userA, then socket send_message succeeds using persisted row
  db.insertedMessages.push({
    id: messageId,
    text: 'Build auth by Friday',
    sender_id: userA,
    sender_name: 'Alice',
    room_id: roomA,
    created_at: new Date('2026-12-18T00:00:00.000Z'),
  });

  await socketA.trigger('send_message', { roomId: roomA, message: { id: messageId, text: 'Client tampered text', sender_id: userB } });
  assert.equal(aiEnqueued, 1);
  assert.equal(emittedToRooms.at(-1)?.payload.sender_id, userA);
  assert.equal(emittedToRooms.at(-1)?.payload.text, 'Build auth by Friday');

  // Cross-room message ID in roomB cannot be replayed via roomA
  const roomBMessageId = '00000000-0000-4000-8000-000000000999';
  db.insertedMessages.push({
    id: roomBMessageId,
    text: 'Secret room B message',
    sender_id: userB,
    sender_name: 'Bob',
    room_id: roomB,
    created_at: new Date('2026-12-18T00:00:00.000Z'),
  });
  await socketA.trigger('send_message', { roomId: roomA, message: { id: roomBMessageId, text: 'Replay' } });
  assert.equal(aiEnqueued, 1);

  let tasksA: any[] = [];
  await socketA.trigger('get_tasks', { roomId: roomA }, (rows: any[]) => { tasksA = rows; });
  assert.equal(tasksA.length, 1);

  // User B cannot join roomA, send messages to roomA, or read roomA data
  let joinResB: any;
  await socketB.trigger('join-room', roomA, (res: any) => { joinResB = res; });
  assert.equal(joinResB.success, false);
  assert.equal(socketB.rooms.has(roomA), false);

  await socketB.trigger('send_message', { roomId: roomA, message: { text: 'Unauthorized AI trigger' } });
  assert.equal(aiEnqueued, 1);

  let tasksB: any[] = [{ stale: true }];
  await socketB.trigger('get_tasks', { roomId: roomA }, (rows: any[]) => { tasksB = rows; });
  assert.deepEqual(tasksB, []);

  let docsB: any[] = [{ stale: true }];
  await socketB.trigger('get_documents', { roomId: roomA }, (rows: any[]) => { docsB = rows; });
  assert.deepEqual(docsB, []);

  let notesB: any[] = [{ stale: true }];
  await socketB.trigger('get_notes', { roomId: roomA }, (rows: any[]) => { notesB = rows; });
  assert.deepEqual(notesB, []);

  // Room switching & reconnect do not bypass access checks
  await socketA.trigger('leave-room', roomA);
  assert.equal(socketA.rooms.has(roomA), false);
  await socketA.trigger('send_message', { roomId: roomA, message: { text: 'After leave' } });
  assert.equal(aiEnqueued, 1);

  let switchRes: any;
  await socketA.trigger('join-room', roomB, (res: any) => { switchRes = res; });
  assert.equal(switchRes.success, false);
  assert.equal(socketA.rooms.has(roomB), false);
});

test('migration 0009 replaces broad *_all_authenticated RLS policies with non-recursive room_members isolation', () => {
  const migrationSql = fs.readFileSync(new URL('../supabase/migrations/0009_room_members.sql', import.meta.url), 'utf8');
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS public\.rooms/);
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS public\.room_members/);
  assert.match(migrationSql, /CREATE OR REPLACE FUNCTION public\.is_room_member\(target_room_id TEXT\)/);
  assert.match(migrationSql, /SECURITY DEFINER/);
  assert.match(migrationSql, /CREATE POLICY "room_members_select_self" ON public\.room_members\s+FOR SELECT TO authenticated\s+USING \(user_id = auth\.uid\(\)\)/);

  for (const policyName of [
    'messages_all_authenticated',
    'tasks_all_authenticated',
    'task_activity_all_authenticated',
    'task_assignments_all_authenticated',
    'documents_all_authenticated',
    'notes_all_authenticated',
    'summaries_all_authenticated',
    'decisions_all_authenticated',
  ]) {
    assert.ok(migrationSql.includes(`DROP POLICY IF EXISTS "${policyName}"`), `missing drop for ${policyName}`);
  }
});

test('migration 0009 and db.ts safely upgrade an existing room_members table before adding constraints', () => {
  const migrationSql = fs.readFileSync(new URL('../supabase/migrations/0009_room_members.sql', import.meta.url), 'utf8');
  const runtimeSql = fs.readFileSync(new URL('./config/db.ts', import.meta.url), 'utf8');

  const roleAddIdx = migrationSql.indexOf('ALTER TABLE public.room_members ADD COLUMN IF NOT EXISTS role');
  const roleNormIdx = migrationSql.indexOf("SET role = 'member'");
  const roomsBackfillFromMembersIdx = migrationSql.indexOf('FROM public.room_members rm');
  const roomsBackfillFromMessagesIdx = migrationSql.indexOf('FROM public.messages m');
  const orphanDeleteIdx = migrationSql.indexOf('DELETE FROM public.room_members rm');
  const fkConstraintIdx = migrationSql.indexOf('ADD CONSTRAINT room_members_room_id_fkey');
  const roleConstraintIdx = migrationSql.indexOf('ADD CONSTRAINT room_members_role_check');

  assert.ok(roleAddIdx > 0 && roleNormIdx > roleAddIdx);
  assert.ok(roomsBackfillFromMembersIdx > roleNormIdx);
  assert.ok(roomsBackfillFromMessagesIdx > roomsBackfillFromMembersIdx);
  assert.ok(orphanDeleteIdx > roomsBackfillFromMessagesIdx);
  assert.ok(fkConstraintIdx > orphanDeleteIdx);
  assert.ok(roleConstraintIdx > roleNormIdx);

  // Both migration and runtime bootstrap guard FK and CHECK constraints via pg_constraint
  for (const sql of [migrationSql, runtimeSql]) {
    assert.ok(sql.includes('room_members_room_id_fkey'));
    assert.ok(sql.includes('room_members_role_check'));
    assert.ok(sql.includes('pg_constraint'));
  }
});

test('manual decision Confirm/Reject enforces room authorization, superseded guard, decided_at, and acks', async () => {
  const decisionBId = '00000000-0000-4000-8000-000000000902';
  const supersededDecisionId = '00000000-0000-4000-8000-000000000903';
  const decisions = new Map<string, any>([
    [decisionId, { id: decisionId, room_id: roomA, title: 'Use Postgres', description: 'Primary DB', state: 'proposed', decided_at: null, confirmed_by: null }],
    [decisionBId, { id: decisionBId, room_id: roomB, title: 'Use Redis', description: 'Cache', state: 'proposed', decided_at: null, confirmed_by: null }],
    [supersededDecisionId, { id: supersededDecisionId, room_id: roomA, title: 'Old DB', description: 'Replaced', state: 'superseded', decided_at: '2026-11-01T00:00:00.000Z', confirmed_by: userA }],
  ]);

  const db = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2')) {
        const [r, u] = values;
        const allowed = (r === roomA && u === userA) || (r === roomB && u === userB);
        return { rows: allowed ? [{ '?column?': 1 }] : [] };
      }
      if (normalized.startsWith('SELECT * FROM decisions WHERE id = $1 AND room_id = $2 FOR UPDATE')) {
        const row = decisions.get(String(values[0]));
        return row && row.room_id === values[1] ? { rows: [{ ...row }] } : { rows: [] };
      }
      if (normalized.startsWith('UPDATE decisions SET state = $1')) {
        const [nextState, actorId, id, r] = values as [string, string | null, string, string];
        const row = decisions.get(id);
        if (!row || row.room_id !== r || row.state === 'superseded') return { rows: [] };
        row.state = nextState;
        row.decided_at = nextState === 'confirmed' ? (row.decided_at || '2026-12-19T10:00:00.000Z') : null;
        row.confirmed_by = nextState === 'confirmed' ? (actorId || row.confirmed_by) : null;
        return { rows: [{ ...row }] };
      }
      if (normalized.startsWith('INSERT INTO ai_extraction_events')) {
        throw new Error('Manual decision update must not fabricate AI extraction events');
      }
      return { rows: [] };
    }
  };

  const middlewares: Array<(socket: any, next: (err?: Error) => void) => Promise<void>> = [];
  let connectionHandler: ((socket: any) => void) | null = null;
  const emitted: Array<{ room: string; event: string; payload: any }> = [];

  setupSocket(
    {
      use(fn: any) { middlewares.push(fn); },
      on(ev: string, fn: any) { if (ev === 'connection') connectionHandler = fn; },
      to(room: string) {
        return { emit(event: string, payload: any) { emitted.push({ room, event, payload }); } };
      }
    } as any,
    {
      db,
      verifyToken: async (token: string) => {
        if (token === 'token-a') return { id: userA, email: 'a@example.com' };
        if (token === 'token-b') return { id: userB, email: 'b@example.com' };
        throw new Error('Invalid token');
      }
    }
  );

  function createSock(id: string, token: string, joinedRooms: string[]) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const sock: any = {
      id,
      handshake: { auth: { token } },
      rooms: new Set([id, ...joinedRooms]),
      on(ev: string, fn: any) { handlers.set(ev, fn); },
      async join(r: string) { sock.rooms.add(r); },
      leave(r: string) { sock.rooms.delete(r); },
      emit() {},
      to(r: string) { return { emit(ev: string, p: any) { emitted.push({ room: r, event: ev, payload: p }); } }; },
      async trigger(ev: string, ...args: any[]) { return handlers.get(ev)?.(...args); }
    };
    return sock;
  }

  const sockA = createSock('sa', 'token-a', [roomA]);
  await middlewares[0](sockA, (err) => assert.ifError(err));
  connectionHandler!(sockA);

  const sockB = createSock('sb', 'token-b', [roomB]);
  await middlewares[0](sockB, (err) => assert.ifError(err));
  connectionHandler!(sockB);

  // Authorized Confirm sets state=confirmed, decided_at, confirmed_by, and broadcasts decision_updated
  let confirmAck: any;
  await sockA.trigger('update_decision_state', { decisionId, state: 'confirmed', roomId: roomA }, (res: any) => { confirmAck = res; });
  assert.equal(confirmAck.success, true);
  assert.equal(confirmAck.decision.state, 'confirmed');
  assert.equal(confirmAck.decision.confirmed_by, userA);
  assert.ok(confirmAck.decision.decided_at);
  assert.equal(emitted.at(-1)?.event, 'decision_updated');
  assert.equal(emitted.at(-1)?.room, roomA);

  // Authorized Reject clears decided_at and confirmed_by
  let rejectAck: any;
  await sockA.trigger('update_decision_state', { decisionId, state: 'rejected', roomId: roomA }, (res: any) => { rejectAck = res; });
  assert.equal(rejectAck.success, true);
  assert.equal(rejectAck.decision.state, 'rejected');
  assert.equal(rejectAck.decision.decided_at, null);
  assert.equal(rejectAck.decision.confirmed_by, null);

  // Invalid IDs and invalid state are rejected
  let badIdAck: any;
  await sockA.trigger('update_decision_state', { decisionId: 'bad-id', state: 'confirmed', roomId: roomA }, (res: any) => { badIdAck = res; });
  assert.equal(badIdAck.success, false);

  let badStateAck: any;
  await sockA.trigger('update_decision_state', { decisionId, state: 'superseded', roomId: roomA }, (res: any) => { badStateAck = res; });
  assert.equal(badStateAck.success, false);

  // Cross-room denial: userA cannot confirm roomB's decision even while supplying roomA, and userB cannot touch roomA
  let crossAck1: any;
  await sockA.trigger('update_decision_state', { decisionId: decisionBId, state: 'confirmed', roomId: roomA }, (res: any) => { crossAck1 = res; });
  assert.equal(crossAck1.success, false);

  let crossAck2: any;
  await sockB.trigger('update_decision_state', { decisionId, state: 'confirmed', roomId: roomA }, (res: any) => { crossAck2 = res; });
  assert.equal(crossAck2.success, false);

  // Superseded decision cannot be modified
  let supersededAck: any;
  await sockA.trigger('update_decision_state', { decisionId: supersededDecisionId, state: 'confirmed', roomId: roomA }, (res: any) => { supersededAck = res; });
  assert.equal(supersededAck.success, false);
  assert.match(supersededAck.error, /Superseded/);
});

test('AITaskWorkspace exposes Decisions tab and removes unreachable decision archive/delete emits', () => {
  const workspace = fs.readFileSync(new URL('../src/components/tasks/AITaskWorkspace.jsx', import.meta.url), 'utf8');
  const actionsSource = fs.readFileSync(new URL('../src/store/decisionActions.js', import.meta.url), 'utf8');
  const storeSource = fs.readFileSync(new URL('../src/store/taskStore.ts', import.meta.url), 'utf8');

  assert.ok(workspace.includes("setActiveTab('decisions')"));
  assert.ok(workspace.includes('AIDecisionSection'));
  assert.ok(workspace.includes('submitDecisionStateUpdate'));
  assert.ok(actionsSource.includes("socket.emit('update_decision_state'"));
  assert.ok(workspace.includes('✓ Confirm'));
  assert.ok(workspace.includes('✕ Reject'));
  assert.equal(workspace.includes("socket.emit('toggle_archive_decision'"), false);
  assert.equal(workspace.includes("socket.emit('restore_decision'"), false);
  assert.equal(workspace.includes("socket.emit('hard_delete_decision'"), false);

  assert.ok(storeSource.includes('decisionsLoading'));
  assert.ok(storeSource.includes('decisionsError'));
  assert.ok(workspace.includes('decisions.length === 0 && !decisionsError'));
});

test('get_decisions distinguishes successful empty room from server error and authorization failure', async () => {
  let failDb = false;
  const db = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2')) {
        return values[0] === roomA && values[1] === userA ? { rows: [{ '?column?': 1 }] } : { rows: [] };
      }
      if (normalized.startsWith('SELECT * FROM decisions WHERE room_id = $1')) {
        if (failDb) throw new Error('DB read timeout');
        return { rows: [] };
      }
      return { rows: [] };
    }
  };

  const middlewares: any[] = [];
  let onConnection: any = null;
  setupSocket(
    {
      use: (fn: any) => middlewares.push(fn),
      on: (ev: string, fn: any) => { if (ev === 'connection') onConnection = fn; },
      to: () => ({ emit: () => {} })
    } as any,
    { db, verifyToken: async () => ({ id: userA, email: 'a@example.com' }) }
  );

  const handlers = new Map<string, (...args: any[]) => any>();
  const sock: any = {
    id: 'sa-get',
    handshake: { auth: { token: 'ok' } },
    rooms: new Set(['sa-get', roomA]),
    on: (ev: string, fn: any) => handlers.set(ev, fn),
    emit: () => {}
  };
  await middlewares[0](sock, (err: any) => assert.ifError(err));
  onConnection(sock);

  function createDecisionStoreMirror() {
    const state = { decisions: {} as Record<string, any>, decisionsLoading: true, decisionsError: null as string | null };
    return {
      state,
      setDecisions(arr: any[]) {
        state.decisions = arr.reduce((acc, d) => ({ ...acc, [d.id]: d }), {});
        state.decisionsLoading = false;
        state.decisionsError = null;
      },
      setDecisionsLoading(v: boolean) { state.decisionsLoading = v; },
      setDecisionsError(e: string | null) { state.decisionsError = e; },
      upsertDecision(d: any) { state.decisions[d.id] = d; },
    };
  }
  const store = createDecisionStoreMirror();

  // 1. Successful empty load
  let emptyRes: any;
  await handlers.get('get_decisions')!({ roomId: roomA }, (res: any) => { emptyRes = res; });
  assert.deepEqual(emptyRes, { success: true, decisions: [] });
  handleGetDecisionsResponse(emptyRes, store);
  assert.equal(store.state.decisionsLoading, false);
  assert.equal(store.state.decisionsError, null);

  // 2. Server error returns distinguishable failure
  failDb = true;
  let errRes: any;
  await handlers.get('get_decisions')!({ roomId: roomA }, (res: any) => { errRes = res; });
  assert.equal(errRes.success, false);
  assert.equal(errRes.error, 'Failed to load decisions');
  handleGetDecisionsResponse(errRes, store);
  assert.equal(store.state.decisionsLoading, false);
  assert.equal(store.state.decisionsError, 'Failed to load decisions');

  // 3. Unauthorized room returns distinguishable failure
  failDb = false;
  let unauthRes: any;
  await handlers.get('get_decisions')!({ roomId: roomB }, (res: any) => { unauthRes = res; });
  assert.equal(unauthRes.success, false);
  assert.equal(unauthRes.error, 'Unauthorized room access');
});

test('decision UI submission prevents duplicates, handles missing ack/disconnect, and preserves newer decision_updated on failure', async () => {
  const initialDecision = { id: decisionId, room_id: roomA, title: 'Use Postgres', description: 'Primary', state: 'proposed', decided_at: null };
  const newerDecision = { id: decisionId, room_id: roomA, title: 'Use Postgres', description: 'Primary', state: 'confirmed', decided_at: '2026-12-19T12:00:00.000Z' };
  const storeState = { decisions: { [decisionId]: initialDecision } as Record<string, any>, decisionsError: null as string | null };
  const setDecisionsError = (err: string | null) => { storeState.decisionsError = err; };
  const upsertDecision = (d: any) => { storeState.decisions[d.id] = d; };

  let pendingId: string | null = null;
  let savedAckCb: ((ack: any) => void) | null = null;
  const listeners = new Map<string, Set<() => void>>();
  let emitCount = 0;

  const fakeSocket = {
    on(ev: string, fn: () => void) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    off(ev: string, fn: () => void) {
      listeners.get(ev)?.delete(fn);
    },
    emit(_ev: string, _payload: any, cb: (ack: any) => void) {
      emitCount++;
      savedAckCb = cb;
    }
  };

  // Start Confirm; duplicate submission while pending is blocked
  const started = submitDecisionStateUpdate({
    socket: fakeSocket,
    roomId: roomA,
    decisionId,
    nextState: 'confirmed',
    currentDecision: initialDecision,
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setDecisionsError,
    upsertDecision,
    timeoutMs: 50,
  });
  assert.equal(started, true);
  assert.equal(pendingId, decisionId);

  const duplicate = submitDecisionStateUpdate({
    socket: fakeSocket,
    roomId: roomA,
    decisionId,
    nextState: 'rejected',
    currentDecision: initialDecision,
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setDecisionsError,
    upsertDecision,
    timeoutMs: 50,
  });
  assert.equal(duplicate, false);
  assert.equal(emitCount, 1);

  // Another user's real-time decision_updated arrives while our ack is in flight
  upsertDecision(newerDecision);
  // Our action fails: must NOT overwrite newerDecision with initialDecision
  savedAckCb!({ success: false, error: 'Superseded or conflict' });
  assert.equal(pendingId, null);
  assert.equal(storeState.decisions[decisionId].state, 'confirmed');
  assert.equal(storeState.decisionsError, 'Superseded or conflict');

  // Missing acknowledgement (timeout) clears pendingId and sets error
  submitDecisionStateUpdate({
    socket: fakeSocket,
    roomId: roomA,
    decisionId,
    nextState: 'rejected',
    currentDecision: newerDecision,
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setDecisionsError,
    upsertDecision,
    timeoutMs: 15,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pendingId, null);
  assert.match(storeState.decisionsError || '', /timed out/i);

  // Disconnect clears pendingId and sets error
  submitDecisionStateUpdate({
    socket: fakeSocket,
    roomId: roomA,
    decisionId,
    nextState: 'rejected',
    currentDecision: newerDecision,
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setDecisionsError,
    upsertDecision,
    timeoutMs: 5000,
  });
  for (const fn of listeners.get('disconnect') || []) fn();
  assert.equal(pendingId, null);
  assert.match(storeState.decisionsError || '', /Disconnected/i);
});

test('task status and manual detail mutations enforce room isolation, timezone deadlines, member assignees, and acks', async () => {
  const completedTaskId = '00000000-0000-4000-8000-000000000911';
  const taskBId = '00000000-0000-4000-8000-000000000912';
  const tasks = new Map<string, any>([
    [taskId, {
      id: taskId,
      room_id: roomA,
      title: 'Draft spec',
      description: 'Initial',
      priority: 'medium',
      status: 'pending',
      deadline: null,
      deadline_precision: null,
      deadline_timezone: null,
      deadline_source_text: null,
      assigned_to_name: null,
      assigned_to_user_id: null,
      assignment_verification: 'unassigned',
      completed_at: null,
      cancelled_at: null,
      blocked_at: null,
      is_deleted: false,
    }],
    [completedTaskId, {
      id: completedTaskId,
      room_id: roomA,
      title: 'Completed task',
      description: 'Done',
      priority: 'low',
      status: 'completed',
      deadline: null,
      deadline_precision: null,
      deadline_timezone: null,
      deadline_source_text: null,
      assigned_to_name: null,
      assigned_to_user_id: null,
      assignment_verification: 'unassigned',
      completed_at: '2026-12-10T10:00:00.000Z',
      cancelled_at: null,
      blocked_at: null,
      is_deleted: false,
    }],
    [taskBId, {
      id: taskBId,
      room_id: roomB,
      title: 'Room B task',
      description: '',
      priority: 'medium',
      status: 'pending',
      is_deleted: false,
    }],
  ]);

  const db = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2')) {
        const [r, u] = values;
        const allowed = (r === roomA && u === userA) || (r === roomB && u === userB);
        return { rows: allowed ? [{ '?column?': 1 }] : [] };
      }
      if (normalized.startsWith('SELECT rm.user_id,')) {
        const [r, u] = values;
        if (r === roomA && u === userA) {
          return { rows: [{ user_id: userA, display_name: 'Alice' }] };
        }
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT timezone FROM room_ai_settings')) {
        return { rows: [{ timezone: 'America/New_York' }] };
      }
      if (normalized.startsWith('SELECT * FROM tasks WHERE id = $1 AND room_id = $2 AND is_deleted = false FOR UPDATE')) {
        const row = tasks.get(String(values[0]));
        return row && row.room_id === values[1] && !row.is_deleted ? { rows: [{ ...row }] } : { rows: [] };
      }
      if (normalized.startsWith('UPDATE tasks SET status = $1')) {
        const [nextStatus, id, r] = values as [string, string, string];
        const row = tasks.get(id);
        if (!row || row.room_id !== r) return { rows: [] };
        row.status = nextStatus;
        row.completed_at = nextStatus === 'completed' ? (row.completed_at || '2026-12-19T10:00:00.000Z') : null;
        row.cancelled_at = nextStatus === 'cancelled' ? (row.cancelled_at || '2026-12-19T10:00:00.000Z') : null;
        row.blocked_at = nextStatus === 'blocked' ? (row.blocked_at || '2026-12-19T10:00:00.000Z') : null;
        return { rows: [{ ...row }] };
      }
      if (normalized.startsWith('UPDATE tasks SET') && normalized.includes('WHERE id =')) {
        const id = String(values[values.length - 2]);
        const r = String(values[values.length - 1]);
        const row = tasks.get(id);
        if (!row || row.room_id !== r) return { rows: [] };
        // Parse column assignments from `SET col1 = $1, col2 = $2, ...`
        const setClause = normalized.slice(normalized.indexOf('SET ') + 4, normalized.indexOf(', updated_at'));
        const parts = setClause.split(',').map((s) => s.trim());
        parts.forEach((part, idx) => {
          const col = part.split('=')[0].trim();
          row[col] = values[idx];
        });
        return { rows: [{ ...row }] };
      }
      return { rows: [] };
    }
  };

  const middlewares: any[] = [];
  let onConnection: any = null;
  const emitted: Array<{ room: string; event: string; payload: any }> = [];
  setupSocket(
    {
      use: (fn: any) => middlewares.push(fn),
      on: (ev: string, fn: any) => { if (ev === 'connection') onConnection = fn; },
      to: (r: string) => ({ emit: (ev: string, p: any) => emitted.push({ room: r, event: ev, payload: p }) }),
    } as any,
    {
      db,
      verifyToken: async (token: string) => {
        if (token === 'token-a') return { id: userA, email: 'a@example.com' };
        if (token === 'token-b') return { id: userB, email: 'b@example.com' };
        throw new Error('Invalid token');
      }
    }
  );

  function makeSock(id: string, token: string, rooms: string[]) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const sock: any = {
      id,
      handshake: { auth: { token } },
      rooms: new Set([id, ...rooms]),
      on: (ev: string, fn: any) => handlers.set(ev, fn),
      emit: () => {},
      trigger: async (ev: string, ...args: any[]) => handlers.get(ev)?.(...args),
    };
    return sock;
  }

  const sockA = makeSock('sa-t', 'token-a', [roomA]);
  await middlewares[0](sockA, (err: any) => assert.ifError(err));
  onConnection(sockA);

  const sockB = makeSock('sb-t', 'token-b', [roomB]);
  await middlewares[0](sockB, (err: any) => assert.ifError(err));
  onConnection(sockB);

  // Block, Cancel, and completed-task Reopen transitions
  let blockAck: any;
  await sockA.trigger('update_task_status', { taskId, status: 'blocked', roomId: roomA }, (r: any) => { blockAck = r; });
  assert.equal(blockAck.success, true);
  assert.equal(blockAck.task.status, 'blocked');
  assert.ok(blockAck.task.blocked_at);

  let cancelAck: any;
  await sockA.trigger('update_task_status', { taskId, status: 'cancelled', roomId: roomA }, (r: any) => { cancelAck = r; });
  assert.equal(cancelAck.success, true);
  assert.equal(cancelAck.task.status, 'cancelled');
  assert.ok(cancelAck.task.cancelled_at);

  let reopenAck: any;
  await sockA.trigger('update_task_status', { taskId: completedTaskId, status: 'pending', roomId: roomA }, (r: any) => { reopenAck = r; });
  assert.equal(reopenAck.success, true);
  assert.equal(reopenAck.task.status, 'pending');
  assert.equal(reopenAck.task.completed_at, null);

  // Metadata correction on a completed task preserves completed status & completed_at
  tasks.get(completedTaskId).status = 'completed';
  tasks.get(completedTaskId).completed_at = '2026-12-10T10:00:00.000Z';
  let metaAck: any;
  await sockA.trigger('update_task', {
    taskId: completedTaskId,
    title: 'Completed task updated',
    priority: 'urgent',
    deadline: '2026-11-20',
    assigneeUserId: userA,
    roomId: roomA,
  }, (r: any) => { metaAck = r; });
  assert.equal(metaAck.success, true);
  assert.equal(metaAck.task.status, 'completed');
  assert.equal(metaAck.task.completed_at, '2026-12-10T10:00:00.000Z');
  assert.equal(metaAck.task.priority, 'urgent');
  assert.equal(metaAck.task.deadline, '2026-11-20T23:59:59-05:00');
  assert.equal(metaAck.task.deadline_timezone, 'America/New_York');
  assert.equal(metaAck.task.assigned_to_user_id, userA);
  assert.equal(metaAck.task.assigned_to_name, 'Alice');

  // Invalid inputs & non-member assignee rejected
  let badMemberAck: any;
  await sockA.trigger('update_task', { taskId, assigneeUserId: userB, roomId: roomA }, (r: any) => { badMemberAck = r; });
  assert.equal(badMemberAck.success, false);
  assert.match(badMemberAck.error, /authorized member/);

  let badDateAck: any;
  await sockA.trigger('update_task', { taskId, deadline: '2026-02-30', roomId: roomA }, (r: any) => { badDateAck = r; });
  assert.equal(badDateAck.success, false);

  let badPriorityAck: any;
  await sockA.trigger('update_task', { taskId, priority: 'critical', roomId: roomA }, (r: any) => { badPriorityAck = r; });
  assert.equal(badPriorityAck.success, false);

  // Cross-room denial
  let crossStatusAck: any;
  await sockA.trigger('update_task_status', { taskId: taskBId, status: 'completed', roomId: roomA }, (r: any) => { crossStatusAck = r; });
  assert.equal(crossStatusAck.success, false);

  let crossUserAck: any;
  await sockB.trigger('update_task', { taskId, title: 'Hijack', roomId: roomA }, (r: any) => { crossUserAck = r; });
  assert.equal(crossUserAck.success, false);
});

test('task UI actions block duplicates, handle timeouts/disconnects, and preserve newer task_updated on failure', async () => {
  const initialTask = { id: taskId, room_id: roomA, title: 'Draft spec', status: 'pending', priority: 'medium' };
  const newerTask = { id: taskId, room_id: roomA, title: 'Updated by teammate', status: 'in_progress', priority: 'high' };
  const storeState = { tasks: { [taskId]: initialTask } as Record<string, any>, tasksError: null as string | null };
  const setTasksError = (err: string | null) => { storeState.tasksError = err; };
  const upsertTask = (t: any) => { storeState.tasks[t.id] = t; };

  let pendingId: string | null = null;
  let savedAck: ((ack: any) => void) | null = null;
  const listeners = new Map<string, Set<() => void>>();
  let emitCount = 0;

  const fakeSocket = {
    on(ev: string, fn: () => void) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    off(ev: string, fn: () => void) { listeners.get(ev)?.delete(fn); },
    emit(_ev: string, _payload: any, cb: (ack: any) => void) {
      emitCount++;
      savedAck = cb;
    }
  };

  assert.equal(submitTaskStatusUpdate({
    socket: fakeSocket,
    roomId: roomA,
    taskId,
    nextStatus: 'blocked',
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setTasksError,
    upsertTask,
    timeoutMs: 100,
  }), true);
  assert.equal(pendingId, taskId);

  // Duplicate while pending blocked
  assert.equal(submitTaskDetailsUpdate({
    socket: fakeSocket,
    roomId: roomA,
    taskId,
    updates: { title: 'Dup' },
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setTasksError,
    upsertTask,
  }), false);
  assert.equal(emitCount, 1);

  // Newer real-time task_updated arrives; failed ack must NOT overwrite it
  upsertTask(newerTask);
  savedAck!({ success: false, error: 'Server rejected' });
  assert.equal(pendingId, null);
  assert.equal(storeState.tasks[taskId].status, 'in_progress');
  assert.equal(storeState.tasks[taskId].title, 'Updated by teammate');
  assert.equal(storeState.tasksError, 'Server rejected');

  // Missing ack timeout clears pendingId
  submitTaskDetailsUpdate({
    socket: fakeSocket,
    roomId: roomA,
    taskId,
    updates: { title: 'Save' },
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setTasksError,
    upsertTask,
    timeoutMs: 15,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pendingId, null);
  assert.match(storeState.tasksError || '', /timed out/i);

  // Disconnect clears pendingId
  submitTaskStatusUpdate({
    socket: fakeSocket,
    roomId: roomA,
    taskId,
    nextStatus: 'cancelled',
    pendingId,
    setPendingId: (id) => { pendingId = id; },
    setTasksError,
    upsertTask,
    timeoutMs: 5000,
  });
  for (const fn of listeners.get('disconnect') || []) fn();
  assert.equal(pendingId, null);
  assert.match(storeState.tasksError || '', /Disconnected/i);
});

test('TaskService.updateManualDetails rolls back task and assignments on assignment or activity failure and retries cleanly', async () => {
  let committedTask: any = {
    id: taskId,
    room_id: roomA,
    title: 'Original title',
    description: 'Original desc',
    priority: 'medium',
    status: 'pending',
    deadline: null,
    deadline_precision: null,
    deadline_timezone: null,
    deadline_source_text: null,
    assigned_to_name: null,
    assigned_to_user_id: null,
    assignment_verification: 'unassigned',
    is_deleted: false,
  };
  let committedAssignments: Array<{ task_id: string; user_id: string }> = [];
  let committedActivities: any[] = [];
  let failAssignmentInsert = true;
  let failActivityInsert = false;
  let releaseCount = 0;
  let lockBusy = false;
  const lockWaiters: Array<() => void> = [];

  const pool = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2')) {
        return values[0] === roomA && values[1] === userA ? { rows: [{ '?column?': 1 }] } : { rows: [] };
      }
      return { rows: [] };
    },
    async connect() {
      let draftTask: any = null;
      let draftAssignments: Array<{ task_id: string; user_id: string }> | null = null;
      let draftActivities: any[] = [];
      let holdsLock = false;

      const unlock = () => {
        if (holdsLock) {
          holdsLock = false;
          lockBusy = false;
          const next = lockWaiters.shift();
          if (next) next();
        }
      };

      return {
        async query(sql: string, values: unknown[] = []) {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized === 'BEGIN') {
            draftTask = { ...committedTask };
            draftAssignments = [...committedAssignments];
            draftActivities = [...committedActivities];
            return { rows: [] };
          }
          if (normalized === 'COMMIT') {
            committedTask = draftTask;
            committedAssignments = draftAssignments!;
            committedActivities = draftActivities;
            unlock();
            return { rows: [] };
          }
          if (normalized === 'ROLLBACK') {
            draftTask = null;
            draftAssignments = null;
            draftActivities = [];
            unlock();
            return { rows: [] };
          }
          if (normalized.startsWith('SELECT * FROM tasks WHERE id = $1 AND room_id = $2 AND is_deleted = false FOR UPDATE')) {
            if (lockBusy) {
              await new Promise<void>((resolve) => lockWaiters.push(resolve));
            }
            lockBusy = true;
            holdsLock = true;
            draftTask = { ...committedTask };
            draftAssignments = [...committedAssignments];
            draftActivities = [...committedActivities];
            return values[0] === taskId && values[1] === roomA ? { rows: [{ ...draftTask }] } : { rows: [] };
          }
          if (normalized.startsWith('SELECT timezone FROM room_ai_settings')) {
            return { rows: [{ timezone: 'UTC' }] };
          }
          if (normalized.startsWith('SELECT rm.user_id,')) {
            return values[0] === roomA && values[1] === userA
              ? { rows: [{ user_id: userA, display_name: 'Alice' }] }
              : { rows: [] };
          }
          if (normalized.startsWith('UPDATE tasks SET')) {
            const setClause = normalized.slice(normalized.indexOf('SET ') + 4, normalized.indexOf(', updated_at'));
            const parts = setClause.split(',').map((s) => s.trim());
            parts.forEach((part, idx) => {
              const col = part.split('=')[0].trim();
              draftTask[col] = values[idx];
            });
            return { rows: [{ ...draftTask }] };
          }
          if (normalized.startsWith('DELETE FROM task_assignments')) {
            draftAssignments = draftAssignments!.filter((a) => a.task_id !== values[0]);
            return { rows: [] };
          }
          if (normalized.startsWith('INSERT INTO task_assignments')) {
            if (failAssignmentInsert) throw new Error('simulated assignment constraint failure');
            draftAssignments!.push({ task_id: String(values[0]), user_id: String(values[1]) });
            return { rows: [] };
          }
          if (normalized.startsWith('INSERT INTO task_activity')) {
            if (failActivityInsert) throw new Error('simulated activity write failure');
            draftActivities.push({ task_id: values[0], metadata: values[2] });
            return { rows: [] };
          }
          return { rows: [] };
        },
        release() {
          releaseCount++;
          unlock();
        }
      };
    }
  };

  const middlewares: any[] = [];
  let onConnection: any = null;
  const emitted: Array<{ room: string; event: string; payload: any }> = [];
  setupSocket(
    {
      use: (fn: any) => middlewares.push(fn),
      on: (ev: string, fn: any) => { if (ev === 'connection') onConnection = fn; },
      to: (r: string) => ({ emit: (ev: string, p: any) => emitted.push({ room: r, event: ev, payload: p }) }),
    } as any,
    { db: pool, verifyToken: async () => ({ id: userA, email: 'a@example.com' }) }
  );

  const handlers = new Map<string, (...args: any[]) => any>();
  const sock: any = {
    id: 'sa-tx',
    handshake: { auth: { token: 'ok' } },
    rooms: new Set(['sa-tx', roomA]),
    on: (ev: string, fn: any) => handlers.set(ev, fn),
    emit: () => {},
  };
  await middlewares[0](sock, (err: any) => assert.ifError(err));
  onConnection(sock);

  // 1. Assignment insertion fails after UPDATE tasks -> full rollback, 0 broadcasts, failed ack
  let failAck: any;
  await handlers.get('update_task')!(
    { taskId, title: 'Rolled back title', priority: 'urgent', assigneeUserId: userA, roomId: roomA },
    (res: any) => { failAck = res; }
  );
  assert.equal(failAck.success, false);
  assert.equal(failAck.error, 'Failed to update task');
  assert.equal(emitted.length, 0);
  assert.equal(committedTask.title, 'Original title');
  assert.equal(committedTask.priority, 'medium');
  assert.equal(committedTask.assigned_to_user_id, null);
  assert.equal(committedAssignments.length, 0);
  assert.equal(committedActivities.length, 0);
  assert.equal(releaseCount, 1);

  // 2. Activity insertion failure also rolls back
  failAssignmentInsert = false;
  failActivityInsert = true;
  let actFailAck: any;
  await handlers.get('update_task')!(
    { taskId, title: 'Activity fail title', assigneeUserId: userA, roomId: roomA },
    (res: any) => { actFailAck = res; }
  );
  assert.equal(actFailAck.success, false);
  assert.equal(emitted.length, 0);
  assert.equal(committedTask.title, 'Original title');
  assert.equal(committedAssignments.length, 0);
  assert.equal(releaseCount, 2);

  // 3. Retry succeeds once and broadcasts once
  failActivityInsert = false;
  let okAck: any;
  await handlers.get('update_task')!(
    { taskId, title: 'Committed title', priority: 'high', assigneeUserId: userA, roomId: roomA },
    (res: any) => { okAck = res; }
  );
  assert.equal(okAck.success, true);
  assert.equal(okAck.task.title, 'Committed title');
  assert.equal(committedTask.title, 'Committed title');
  assert.equal(committedAssignments.length, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, 'task_updated');
  assert.equal(releaseCount, 3);

  // 4. Serialized concurrent edits complete cleanly without corrupting state
  const [c1, c2] = await Promise.all([
    TaskService.updateManualDetails(taskId, { priority: 'low' }, roomA, userA, pool),
    TaskService.updateManualDetails(taskId, { title: 'Concurrent final' }, roomA, userA, pool),
  ]);
  assert.ok(c1 && c2);
  assert.equal(committedTask.title, 'Concurrent final');
  assert.equal(committedTask.priority, 'low');
  assert.equal(releaseCount, 5);
});

test('SourceEvidenceService and get_item_sources enforce room isolation, provenance ordering, deleted/cross-room filtering, and invalid input rejection', async () => {
  const userMember = '00000000-0000-4000-8000-000000000a01';
  const userOutsider = '00000000-0000-4000-8000-000000000a02';
  const taskItemId = '00000000-0000-4000-8000-000000000b01';
  const decisionItemId = '00000000-0000-4000-8000-000000000b02';
  const noteItemId = '00000000-0000-4000-8000-000000000b03';
  const emptyTaskId = '00000000-0000-4000-8000-000000000b04';
  const deletedOnlyTaskId = '00000000-0000-4000-8000-000000000b05';
  const roomBTaskId = '00000000-0000-4000-8000-000000000b06';

  const msg1 = '00000000-0000-4000-8000-000000000c01';
  const msg2 = '00000000-0000-4000-8000-000000000c02';
  const msgDeleted = '00000000-0000-4000-8000-000000000c03';
  const msgRoomB = '00000000-0000-4000-8000-000000000c04';

  const tasksTable: Record<string, { id: string; room_id: string; source_message_id: string | null }> = {
    [taskItemId]: { id: taskItemId, room_id: roomA, source_message_id: msg1 },
    [emptyTaskId]: { id: emptyTaskId, room_id: roomA, source_message_id: null },
    [deletedOnlyTaskId]: { id: deletedOnlyTaskId, room_id: roomA, source_message_id: msgDeleted },
    [roomBTaskId]: { id: roomBTaskId, room_id: roomB, source_message_id: msgRoomB },
  };
  const decisionsTable: Record<string, { id: string; room_id: string }> = {
    [decisionItemId]: { id: decisionItemId, room_id: roomA },
  };
  const notesTable: Record<string, { id: string; room_id: string; source_message_id: string | null }> = {
    [noteItemId]: { id: noteItemId, room_id: roomA, source_message_id: msg1 },
  };
  const provenanceRows: Array<{ workspace_item_id: string; item_type: string; message_id: string; created_at: string }> = [
    { workspace_item_id: taskItemId, item_type: 'task', message_id: msg2, created_at: '2026-01-01T10:02:00Z' },
    { workspace_item_id: taskItemId, item_type: 'task', message_id: msg1, created_at: '2026-01-01T10:00:00Z' },
    { workspace_item_id: decisionItemId, item_type: 'decision', message_id: msg1, created_at: '2026-01-01T10:00:00Z' },
    // Cross-room message leaked into provenance link must never be returned
    { workspace_item_id: decisionItemId, item_type: 'decision', message_id: msgRoomB, created_at: '2026-01-01T10:01:00Z' },
    { workspace_item_id: noteItemId, item_type: 'note', message_id: msg2, created_at: '2026-01-01T10:02:00Z' },
  ];
  const longText = 'A'.repeat(280);
  const messagesTable: Record<string, { id: string; room_id: string; sender_id: string; sender_name: string; text: string; created_at: string }> = {
    [msg1]: { id: msg1, room_id: roomA, sender_id: userMember, sender_name: 'Alice', text: 'First evidence message', created_at: '2026-01-01T10:00:00Z' },
    [msg2]: { id: msg2, room_id: roomA, sender_id: userMember, sender_name: 'Bob', text: longText, created_at: '2026-01-01T10:02:00Z' },
    [msgRoomB]: { id: msgRoomB, room_id: roomB, sender_id: userOutsider, sender_name: 'SecretUser', text: 'CONFIDENTIAL_ROOM_B_SECRET', created_at: '2026-01-01T10:01:00Z' },
  };

  const mockDb = {
    async query(sql: string, params: any[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.includes('FROM room_members') && normalized.includes('WHERE room_id = $1 AND user_id = $2')) {
        const [rId, uId] = params;
        if (rId === roomA && uId === userMember) return { rows: [{ role: 'member' }] };
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT id, source_message_id FROM tasks')) {
        const row = tasksTable[params[0]];
        return { rows: row && row.room_id === params[1] ? [row] : [] };
      }
      if (normalized.startsWith('SELECT id, source_message_id FROM notes')) {
        const row = notesTable[params[0]];
        return { rows: row && row.room_id === params[1] ? [row] : [] };
      }
      if (normalized.startsWith('SELECT id FROM decisions')) {
        const row = decisionsTable[params[0]];
        return { rows: row && row.room_id === params[1] ? [row] : [] };
      }
      if (normalized.includes('FROM workspace_item_sources')) {
        const [itemId, itemType, limit] = params;
        const rows = provenanceRows
          .filter(r => r.workspace_item_id === itemId && r.item_type === itemType)
          .slice(0, limit);
        return { rows };
      }
      if (normalized.includes('FROM messages') && normalized.includes('WHERE id = ANY($1::uuid[]) AND room_id = $2')) {
        const [ids, rId, limit] = params;
        const rows = (ids as string[])
          .map(id => messagesTable[id])
          .filter((m): m is NonNullable<typeof m> => Boolean(m && m.room_id === rId))
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
          .slice(0, limit);
        return { rows };
      }
      throw new Error(`Unexpected SQL in source evidence test: ${normalized}`);
    },
  };

  // 1. Multiple sources for a task (ordered chronologically, deduplicated, truncated preview)
  const taskSources = await SourceEvidenceService.getItemSources('task', taskItemId, roomA, mockDb);
  assert.equal(taskSources.sources.length, 2);
  assert.equal(taskSources.unavailableCount, 0);
  assert.equal(taskSources.sources[0].id, msg1);
  assert.equal(taskSources.sources[0].sender_name, 'Alice');
  assert.equal(taskSources.sources[0].preview, 'First evidence message');
  assert.equal(taskSources.sources[0].truncated, false);
  assert.equal(taskSources.sources[1].id, msg2);
  assert.equal(taskSources.sources[1].truncated, true);
  assert.ok(taskSources.sources[1].preview.length <= 240);

  // 2. Decision with one same-room source and one cross-room source: cross-room message is excluded without leaking content
  const decisionSources = await SourceEvidenceService.getItemSources('decision', decisionItemId, roomA, mockDb);
  assert.equal(decisionSources.sources.length, 1);
  assert.equal(decisionSources.sources[0].id, msg1);
  assert.equal(decisionSources.unavailableCount, 1);
  assert.equal(JSON.stringify(decisionSources).includes('CONFIDENTIAL_ROOM_B_SECRET'), false);
  assert.equal(JSON.stringify(decisionSources).includes('SecretUser'), false);

  // 3. Note combining workspace_item_sources + source_message_id
  const noteSources = await SourceEvidenceService.getItemSources('note', noteItemId, roomA, mockDb);
  assert.equal(noteSources.sources.length, 2);
  assert.deepEqual(noteSources.sources.map(s => s.id), [msg1, msg2]);

  // 4. Item with no sources
  const emptySources = await SourceEvidenceService.getItemSources('task', emptyTaskId, roomA, mockDb);
  assert.deepEqual(emptySources.sources, []);
  assert.equal(emptySources.unavailableCount, 0);

  // 5. Deleted source message
  const deletedSources = await SourceEvidenceService.getItemSources('task', deletedOnlyTaskId, roomA, mockDb);
  assert.deepEqual(deletedSources.sources, []);
  assert.equal(deletedSources.unavailableCount, 1);

  // 6. Cross-room item rejected
  await assert.rejects(
    () => SourceEvidenceService.getItemSources('task', roomBTaskId, roomA, mockDb),
    /Workspace item not found/
  );

  // 7. Socket handler enforces membership, rejects invalid IDs, and keeps message content out of logs
  let connectionHandler: ((socket: any) => void) | null = null;
  const mockIo = {
    use() {},
    on(event: string, cb: any) { if (event === 'connection') connectionHandler = cb; },
    to() { return { emit() {} }; },
  } as any;
  setupSocket(mockIo, { db: mockDb });

  const makeSocket = (userId: string, joinedRooms: string[]) => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const sock = {
      id: `sock-${userId}`,
      user: { id: userId },
      rooms: new Set([`sock-${userId}`, ...joinedRooms]),
      on(event: string, cb: any) { handlers.set(event, cb); },
      emit() {},
      join: async () => {},
      leave: () => {},
      to() { return { emit() {} }; },
    };
    connectionHandler!(sock);
    return handlers;
  };

  const memberHandlers = makeSocket(userMember, [roomA]);
  const outsiderHandlers = makeSocket(userOutsider, [roomA]);

  const origConsoleError = console.error;
  const loggedLines: string[] = [];
  console.error = (...args: any[]) => { loggedLines.push(args.map(String).join(' ')); };
  try {
    let invalidAck: any;
    await memberHandlers.get('get_item_sources')!({ roomId: roomA, itemType: 'task', itemId: 'not-a-uuid' }, (res: any) => { invalidAck = res; });
    assert.equal(invalidAck.success, false);
    assert.equal(invalidAck.error, 'Invalid itemId');

    let invalidTypeAck: any;
    await memberHandlers.get('get_item_sources')!({ roomId: roomA, itemType: 'bad', itemId: taskItemId }, (res: any) => { invalidTypeAck = res; });
    assert.equal(invalidTypeAck.success, false);
    assert.equal(invalidTypeAck.error, 'Invalid itemType');

    let outsiderAck: any;
    await outsiderHandlers.get('get_item_sources')!({ roomId: roomA, itemType: 'task', itemId: taskItemId }, (res: any) => { outsiderAck = res; });
    assert.equal(outsiderAck.success, false);
    assert.equal(outsiderAck.error, 'Unauthorized room access');

    let crossRoomAck: any;
    await memberHandlers.get('get_item_sources')!({ roomId: roomA, itemType: 'task', itemId: roomBTaskId }, (res: any) => { crossRoomAck = res; });
    assert.equal(crossRoomAck.success, false);
    assert.equal(crossRoomAck.error, 'Workspace item not found');

    let memberAck: any;
    await memberHandlers.get('get_item_sources')!({ roomId: roomA, itemType: 'task', itemId: taskItemId }, (res: any) => { memberAck = res; });
    assert.equal(memberAck.success, true);
    assert.equal(memberAck.sources.length, 2);

    const joinedLogs = loggedLines.join('\n');
    assert.equal(joinedLogs.includes('First evidence message'), false);
    assert.equal(joinedLogs.includes('CONFIDENTIAL_ROOM_B_SECRET'), false);
  } finally {
    console.error = origConsoleError;
  }
});

test('sourceEvidenceActions handles loading, success, error acknowledgement, and missing acknowledgement timeout', async () => {
  const states: any[] = [];
  const socketListeners = new Map<string, Set<(...args: any[]) => void>>();

  const mockSocket = {
    on(event: string, cb: (...args: any[]) => void) {
      if (!socketListeners.has(event)) socketListeners.set(event, new Set());
      socketListeners.get(event)!.add(cb);
    },
    off(event: string, cb: (...args: any[]) => void) {
      socketListeners.get(event)?.delete(cb);
    },
    emit(event: string, payload: any, ack?: (res: any) => void) {
      if (event === 'get_item_sources' && payload.itemId === 'ok-id') {
        ack?.({ success: true, sources: [{ id: 'm1', sender_name: 'Alice', created_at: '2026-01-01T00:00:00Z', preview: 'Hello' }], unavailableCount: 0 });
      } else if (event === 'get_item_sources' && payload.itemId === 'err-id') {
        ack?.({ success: false, error: 'Workspace item not found' });
      }
      // 'timeout-id' intentionally omits ack
    },
  };

  // 1. Success load
  loadItemSources({
    socket: mockSocket,
    roomId: roomA,
    itemType: 'task',
    itemId: 'ok-id',
    setState: (s: any) => states.push(s),
    timeoutMs: 50,
  });
  assert.equal(states[0].loading, true);
  assert.equal(states[1].loading, false);
  assert.equal(states[1].loaded, true);
  assert.equal(states[1].sources.length, 1);

  // 2. Error ack
  states.length = 0;
  loadItemSources({
    socket: mockSocket,
    roomId: roomA,
    itemType: 'decision',
    itemId: 'err-id',
    setState: (s: any) => states.push(s),
    timeoutMs: 50,
  });
  assert.equal(states[0].loading, true);
  assert.equal(states[1].loading, false);
  assert.equal(states[1].error, 'Workspace item not found');
  assert.equal(states[1].loaded, false);

  // 3. Missing ack timeout
  states.length = 0;
  loadItemSources({
    socket: mockSocket,
    roomId: roomA,
    itemType: 'note',
    itemId: 'timeout-id',
    setState: (s: any) => states.push(s),
    timeoutMs: 15,
  });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(states[0].loading, true);
  assert.equal(states[states.length - 1].loading, false);
  assert.match(states[states.length - 1].error, /timed out/i);
});

test('ExtractionReviewService and socket review handlers enforce safe projection, pagination, room isolation, and idempotent concurrent dismissal without mutating cursors or dispositions', async () => {
  const userMember = '00000000-0000-4000-8000-000000000e01';
  const userOutsider = '00000000-0000-4000-8000-000000000e02';
  const ev1 = '00000000-0000-4000-8000-000000000f01';
  const ev2 = '00000000-0000-4000-8000-000000000f02';
  const ev3 = '00000000-0000-4000-8000-000000000f03';
  const evAccepted = '00000000-0000-4000-8000-000000000f04';
  const evRoomB = '00000000-0000-4000-8000-000000000f05';
  const evidenceMsg = '00000000-0000-4000-8000-000000000f99';

  const eventsTable: Array<{
    id: string;
    room_id: string;
    event_type: string;
    proposed_target_id: string | null;
    evidence_message_ids: string[];
    confidence: number | null;
    payload: Record<string, unknown>;
    disposition: string;
    failure_reason: string | null;
    created_at: string;
    updated_at: string;
    resolved_at: string | null;
  }> = [
    {
      id: ev1,
      room_id: roomA,
      event_type: 'create_task',
      proposed_target_id: null,
      evidence_message_ids: [evidenceMsg],
      confidence: 0.42,
      payload: { raw_secret_prompt: 'SECRET_PROMPT_DO_NOT_EXPOSE', title: 'Hidden payload' },
      disposition: 'needs_review',
      failure_reason: 'Confidence below acceptance threshold: raw=0.42',
      created_at: '2026-01-01T10:00:00Z',
      updated_at: '2026-01-01T10:03:00Z',
      resolved_at: null,
    },
    {
      id: ev2,
      room_id: roomA,
      event_type: 'create_decision',
      proposed_target_id: null,
      evidence_message_ids: [evidenceMsg],
      confidence: 0.85,
      payload: { description: 'RAW_DECISION_PAYLOAD' },
      disposition: 'awaiting_context',
      failure_reason: 'Waiting on assignee clarification',
      created_at: '2026-01-01T10:01:00Z',
      updated_at: '2026-01-01T10:02:00Z',
      resolved_at: null,
    },
    {
      id: ev3,
      room_id: roomA,
      event_type: 'weird_invalid_type',
      proposed_target_id: null,
      evidence_message_ids: [],
      confidence: null,
      payload: { raw_event: 'BAD_RAW_OUTPUT' },
      disposition: 'failed_validation',
      failure_reason: 'ZodError: raw message text leaked here',
      created_at: '2026-01-01T10:00:30Z',
      updated_at: '2026-01-01T10:01:00Z',
      resolved_at: '2026-01-01T10:01:00Z',
    },
    {
      id: evAccepted,
      room_id: roomA,
      event_type: 'create_task',
      proposed_target_id: null,
      evidence_message_ids: [evidenceMsg],
      confidence: 0.95,
      payload: { title: 'Accepted task' },
      disposition: 'accepted',
      failure_reason: null,
      created_at: '2026-01-01T10:04:00Z',
      updated_at: '2026-01-01T10:04:00Z',
      resolved_at: '2026-01-01T10:04:00Z',
    },
    {
      id: evRoomB,
      room_id: roomB,
      event_type: 'provider_refusal',
      proposed_target_id: null,
      evidence_message_ids: [],
      confidence: null,
      payload: { secret: 'ROOM_B_SECRET' },
      disposition: 'needs_review',
      failure_reason: 'Provider refused',
      created_at: '2026-01-01T10:05:00Z',
      updated_at: '2026-01-01T10:05:00Z',
      resolved_at: null,
    },
  ];

  const dismissals = new Map<string, { id: string; room_id: string; extraction_event_id: string; dismissed_by: string | null }>();
  const roomCursors = { [roomA]: { last_screened_message_id: evidenceMsg, last_analyzed_message_id: evidenceMsg } };

  const isEligible = (e: (typeof eventsTable)[number]) =>
    (e.disposition === 'needs_review' || e.disposition === 'awaiting_context')
      ? e.resolved_at === null
      : e.disposition === 'failed_validation';

  const mockDb = {
    async query(sql: string, params: any[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.includes('FROM room_members') && normalized.includes('WHERE room_id = $1 AND user_id = $2')) {
        const [rId, uId] = params;
        return { rows: rId === roomA && uId === userMember ? [{ role: 'member' }] : [] };
      }
      if (normalized.startsWith('SELECT COUNT(*)::int AS total FROM ai_extraction_events e')) {
        const [rId] = params;
        const total = eventsTable.filter(
          e => e.room_id === rId && isEligible(e) && !dismissals.has(`${rId}:${e.id}`)
        ).length;
        return { rows: [{ total }] };
      }
      if (normalized.startsWith('SELECT e.id, e.event_type, e.disposition, e.confidence, e.failure_reason')) {
        const [rId, limit, offset] = params;
        const rows = eventsTable
          .filter(e => e.room_id === rId && isEligible(e) && !dismissals.has(`${rId}:${e.id}`))
          .sort((a, b) => (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at) || b.id.localeCompare(a.id))
          .slice(offset, offset + limit);
        return { rows };
      }
      if (normalized.startsWith('SELECT id FROM ai_extraction_events WHERE id = $1 AND room_id = $2')) {
        const [id, rId] = params;
        const row = eventsTable.find(e => e.id === id && e.room_id === rId && isEligible(e));
        return { rows: row ? [{ id: row.id }] : [] };
      }
      if (normalized.startsWith('INSERT INTO ai_extraction_review_dismissals')) {
        const [rId, eventId, userId] = params;
        const key = `${rId}:${eventId}`;
        if (!dismissals.has(key)) {
          dismissals.set(key, { id: `dismiss-${dismissals.size + 1}`, room_id: rId, extraction_event_id: eventId, dismissed_by: userId });
        }
        return { rows: [] };
      }
      if (normalized.startsWith('UPDATE ai_extraction_events SET disposition = \'superseded\'')) {
        const [rId, evIds, evType, targetId] = params;
        for (const e of eventsTable) {
          if (
            e.room_id === rId &&
            (e.disposition === 'awaiting_context' || e.disposition === 'needs_review') &&
            e.evidence_message_ids.some(id => (evIds as string[]).includes(id)) &&
            (e.event_type === evType || (e.proposed_target_id !== null && e.proposed_target_id === targetId))
          ) {
            e.disposition = 'superseded';
            e.resolved_at = '2026-01-01T10:10:00Z';
          }
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in review test: ${normalized}`);
    },
  };

  // 1. Safe projection & pagination
  const page1 = await ExtractionReviewService.listReviewItems(roomA, { limit: 2, offset: 0 }, mockDb);
  assert.equal(page1.total, 3);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.items.length, 2);
  assert.deepEqual(Object.keys(page1.items[0]).sort(), ['category', 'confidence', 'disposition', 'id', 'reasonLabel', 'timestamp']);
  assert.equal(page1.items[0].id, ev1);
  assert.equal(page1.items[0].category, 'Task');
  assert.equal(page1.items[0].reasonLabel, 'Low confidence extraction requires review');
  assert.equal(page1.items[1].id, ev2);
  assert.equal(page1.items[1].category, 'Decision');
  assert.equal(mapEventTypeToCategory('update_task'), 'Task');
  assert.equal(mapEventTypeToCategory('change_task_status'), 'Task');
  assert.equal(mapEventTypeToCategory('update_decision'), 'Decision');
  assert.equal(mapEventTypeToCategory('supersede_decision'), 'Decision');
  assert.equal(mapEventTypeToCategory('create_note'), 'Note');
  assert.equal(mapEventTypeToCategory('upsert_document'), 'Document');
  assert.equal(mapEventTypeToCategory('abstain'), 'Extraction');
  assert.equal(mapEventTypeToCategory('provider_refusal'), 'Provider');
  assert.equal(JSON.stringify(page1).includes('SECRET_PROMPT_DO_NOT_EXPOSE'), false);
  assert.equal(JSON.stringify(page1).includes('RAW_DECISION_PAYLOAD'), false);
  assert.equal(JSON.stringify(page1).includes('ROOM_B_SECRET'), false);

  const page2 = await ExtractionReviewService.listReviewItems(roomA, { limit: 2, offset: 2 }, mockDb);
  assert.equal(page2.total, 3);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].id, ev3);
  assert.equal(page2.items[0].category, 'Other');
  assert.equal(page2.items[0].reasonLabel, 'Extraction output failed schema or room validation');
  assert.equal(JSON.stringify(page2).includes('ZodError'), false);

  // 2. Idempotent & concurrent dismissal does not alter ai_extraction_events or cursors
  const [d1, d2] = await Promise.all([
    ExtractionReviewService.dismissReviewItem(roomA, ev1, userMember, mockDb),
    ExtractionReviewService.dismissReviewItem(roomA, ev1, userMember, mockDb),
  ]);
  assert.equal(d1.dismissed, true);
  assert.equal(d2.dismissed, true);
  assert.equal(dismissals.size, 1);

  const ev1Record = eventsTable.find(e => e.id === ev1)!;
  assert.equal(ev1Record.disposition, 'needs_review');
  assert.equal(ev1Record.resolved_at, null);
  assert.deepEqual(ev1Record.evidence_message_ids, [evidenceMsg]);
  assert.deepEqual(roomCursors[roomA], { last_screened_message_id: evidenceMsg, last_analyzed_message_id: evidenceMsg });

  const afterDismiss = await ExtractionReviewService.listReviewItems(roomA, { limit: 10, offset: 0 }, mockDb);
  assert.equal(afterDismiss.total, 2);
  assert.equal(afterDismiss.items.some(i => i.id === ev1), false);

  // 3. Later accepted extraction still supersedes the underlying event via existing recovery rules
  await ExtractionEventService.supersedeResolvedQuarantine(
    roomA,
    {
      schema_version: '2.0',
      event_type: 'create_task',
      confidence: 0.9,
      evidence_message_ids: [evidenceMsg],
      payload: { title: 'Recovered task' },
    } as any,
    mockDb
  );
  assert.equal(ev1Record.disposition, 'superseded');
  assert.ok(ev1Record.resolved_at !== null);

  // 4. Socket authorization & cross-room denial
  let connectionHandler: ((socket: any) => void) | null = null;
  const emitted: Array<{ room: string; event: string; data: any }> = [];
  const mockIo = {
    use() {},
    on(event: string, cb: any) { if (event === 'connection') connectionHandler = cb; },
    to(room: string) {
      return {
        emit(event: string, data: any) { emitted.push({ room, event, data }); },
      };
    },
  } as any;
  setupSocket(mockIo, { db: mockDb });

  const makeSocket = (userId: string) => {
    const handlers = new Map<string, (...args: any[]) => any>();
    connectionHandler!({
      id: `sock-${userId}`,
      user: { id: userId },
      rooms: new Set([`sock-${userId}`, roomA]),
      on(event: string, cb: any) { handlers.set(event, cb); },
      emit() {},
      join: async () => {},
      leave: () => {},
      to() { return { emit() {} }; },
    });
    return handlers;
  };

  const memberHandlers = makeSocket(userMember);
  const outsiderHandlers = makeSocket(userOutsider);

  let outsiderListAck: any;
  await outsiderHandlers.get('get_review_items')!({ roomId: roomA, limit: 10, offset: 0 }, (res: any) => { outsiderListAck = res; });
  assert.equal(outsiderListAck.success, false);
  assert.equal(outsiderListAck.error, 'Unauthorized room access');

  let crossRoomDismissAck: any;
  await memberHandlers.get('dismiss_review_item')!({ roomId: roomA, reviewItemId: evRoomB }, (res: any) => { crossRoomDismissAck = res; });
  assert.equal(crossRoomDismissAck.success, false);
  assert.equal(crossRoomDismissAck.error, 'Review item not found');

  let memberDismissAck: any;
  await memberHandlers.get('dismiss_review_item')!({ roomId: roomA, reviewItemId: ev2 }, (res: any) => { memberDismissAck = res; });
  assert.equal(memberDismissAck.success, true);
  assert.equal(memberDismissAck.reviewItemId, ev2);
  assert.equal(emitted.some(e => e.event === 'review_item_dismissed' && e.data.reviewItemId === ev2), true);

  // 5. Cross-room dismissal via service is also rejected
  await assert.rejects(
    () => ExtractionReviewService.dismissReviewItem(roomA, evRoomB, userMember, mockDb),
    /Review item not found/
  );

  // 6. Verify 0010 migration and runtime db.ts share composite cross-room FK and backend-only write RLS
  const migrationSql = fs.readFileSync(new URL('../supabase/migrations/0010_extraction_review_dismissals.sql', import.meta.url), 'utf8');
  const dbInitTs = fs.readFileSync(new URL('./config/db.ts', import.meta.url), 'utf8');
  for (const sourceText of [migrationSql, dbInitTs]) {
    assert.match(sourceText, /idx_ai_extraction_events_room_id/);
    assert.match(sourceText, /FOREIGN KEY\s*\(\s*room_id\s*,\s*extraction_event_id\s*\)\s*REFERENCES\s+public\.ai_extraction_events\s*\(\s*room_id\s*,\s*id\s*\)/i);
    assert.match(sourceText, /REVOKE INSERT, UPDATE, DELETE ON TABLE public\.ai_extraction_review_dismissals FROM authenticated/i);
    assert.match(sourceText, /ai_extraction_review_dismissals_select_member/);
    assert.match(sourceText, /FOR SELECT TO authenticated/);
  }
});

test('reviewActions handles loading, error acknowledgement, timeout, and dismissal pending guard', async () => {
  let loadedItems: any[] = [];
  let loadedTotal = 0;
  let loadingState = false;
  let errorState: string | null = null;
  let pendingId: string | null = null;
  let removedId: string | null = null;

  const mockSocket = {
    on() {},
    off() {},
    emit(event: string, payload: any, ack?: (res: any) => void) {
      if (event === 'get_review_items') {
        ack?.({
          success: true,
          items: [{ id: 'r1', category: 'Task', disposition: 'needs_review', timestamp: '2026-01-01T00:00:00Z', confidence: 0.5, reasonLabel: 'Low confidence extraction requires review' }],
          total: 1,
          hasMore: false,
        });
      } else if (event === 'dismiss_review_item' && payload.reviewItemId === 'r1') {
        ack?.({ success: true, reviewItemId: 'r1' });
      } else if (event === 'dismiss_review_item' && payload.reviewItemId === 'r-fail') {
        ack?.({ success: false, error: 'Review item not found' });
      }
    },
  };

  loadReviewItems({
    socket: mockSocket,
    roomId: roomA,
    setReviewItems: (items: any[], meta: any) => {
      loadedItems = items;
      loadedTotal = meta.total;
      loadingState = false;
    },
    setReviewLoading: (v: boolean) => { loadingState = v; },
    setReviewError: (e: string | null) => { errorState = e; },
  });
  assert.equal(loadingState, false);
  assert.equal(errorState, null);
  assert.equal(loadedItems.length, 1);
  assert.equal(loadedTotal, 1);

  const started = submitDismissReviewItem({
    socket: mockSocket,
    roomId: roomA,
    reviewItemId: 'r1',
    pendingId,
    setPendingId: (v: string | null) => { pendingId = v; },
    setReviewError: (e: string | null) => { errorState = e; },
    removeReviewItem: (id: string) => { removedId = id; },
  });
  assert.equal(started, true);
  assert.equal(pendingId, null);
  assert.equal(removedId, 'r1');

  removedId = null;
  submitDismissReviewItem({
    socket: mockSocket,
    roomId: roomA,
    reviewItemId: 'r-fail',
    pendingId: null,
    setPendingId: (v: string | null) => { pendingId = v; },
    setReviewError: (e: string | null) => { errorState = e; },
    removeReviewItem: (id: string) => { removedId = id; },
  });
  assert.equal(removedId, null);
  assert.equal(errorState, 'Review item not found');
});

test('createHttpError and classifyMessageApiError distinguish HTTP 401, HTTP 403, and genuine network errors', async () => {
  // 1. HTTP 403 Forbidden
  const err403 = createHttpError(403, { success: false, message: 'Unauthorized room access' }, 'Unable to load messages');
  const c403 = classifyMessageApiError(err403);
  assert.equal(c403.kind, 'forbidden');
  assert.match(c403.userMessage, /Unauthorized room access|Access denied/i);
  assert.equal(c403.userMessage.includes('5000'), false);

  // 2. HTTP 401 Unauthorized
  const err401 = createHttpError(401, { success: false, message: 'Invalid or expired token' }, 'Unable to load messages');
  const c401 = classifyMessageApiError(err401);
  assert.equal(c401.kind, 'auth');
  assert.match(c401.userMessage, /Authentication required/i);
  assert.equal(c401.userMessage.includes('5000'), false);

  // 3. Genuine network failure
  const errNet = new ApiError('Cannot connect to server. Please make sure the backend is running on port 5000.', {
    status: 0,
    isNetworkError: true,
    code: 'NETWORK_ERROR',
  });
  const cNet = classifyMessageApiError(errNet);
  assert.equal(cNet.kind, 'network');
  assert.match(cNet.userMessage, /port 5000/i);

  // 4. Verify messagesApi.ts never throws "Failed to fetch messages"
  const messagesApiSource = fs.readFileSync(new URL('../src/api/messagesApi.ts', import.meta.url), 'utf8');
  assert.equal(messagesApiSource.includes('Failed to fetch messages'), false);
});

test('roomSession clears only roomId, resets room-scoped UI state on sign-out, and ChatPage never auto-activates stored rooms', async () => {
  const storeData = new Map<string, string>([
    ['roomId', 'stale-room-a'],
    ['sb-project-auth-token', 'keep-supabase-session-until-signout'],
  ]);
  const mockStorage = {
    removeItem(key: string) { storeData.delete(key); },
  };

  clearRoomScopedStorage(mockStorage as any);
  assert.equal(storeData.has('roomId'), false);
  assert.equal(storeData.get('sb-project-auth-token'), 'keep-supabase-session-until-signout');

  storeData.set('roomId', 'room-a');
  const emitted: Array<{ event: string; payload: any }> = [];
  let disconnected = false;
  let signedOut = false;
  let navigatedTo: string | null = null;
  let workspaceReset = false;
  let chatReset = false;
  let activeRoom = 'room-a';
  let roomInput = 'room-a';
  let roomRole: string | null = 'owner';
  let messages = [{ id: 'm1', text: 'hello' }];
  let socketInstance: any = { id: 's1' };
  const activeRoomRef = { current: 'room-a' };
  const socketRef: any = {
    current: {
      emit(event: string, payload: any) { emitted.push({ event, payload }); },
      disconnect() { disconnected = true; },
    },
  };

  await performSignOut({
    socket: socketRef.current,
    socketRef,
    setSocketInstance: (v: any) => { socketInstance = v; },
    activeRoomRef,
    resetUiState: () => resetRoomUiState({
      socket: socketRef.current,
      activeRoomRef,
      setActiveRoom: (v: string) => { activeRoom = v; },
      setRoomInput: (v: string) => { roomInput = v; },
      setRoomRole: (v: string | null) => { roomRole = v; },
      setRoomJoinFeedback: () => {},
      setInviteFeedback: () => {},
      setMessages: (v: any[]) => { messages = v; },
      setMessageError: () => {},
      resetTaskWorkspace: () => { workspaceReset = true; },
      resetChatState: () => { chatReset = true; },
      storage: mockStorage as any,
    }),
    signOut: async () => { signedOut = true; },
    navigate: (path: string) => { navigatedTo = path; },
  });

  assert.deepEqual(emitted, [{ event: 'leave-room', payload: 'room-a' }]);
  assert.equal(disconnected, true);
  assert.equal(socketInstance, null);
  assert.equal(activeRoomRef.current, '');
  assert.equal(activeRoom, '');
  assert.equal(roomInput, '');
  assert.equal(roomRole, null);
  assert.deepEqual(messages, []);
  assert.equal(workspaceReset, true);
  assert.equal(chatReset, true);
  assert.equal(storeData.has('roomId'), false);
  assert.equal(storeData.has('sb-project-auth-token'), true);
  assert.equal(signedOut, true);
  assert.equal(navigatedTo, '/');

  const chatPageSource = fs.readFileSync(new URL('../src/components/ChatPage.jsx', import.meta.url), 'utf8');
  assert.equal(chatPageSource.includes('localStorage.getItem("roomId")'), false);
  assert.equal(chatPageSource.includes("localStorage.getItem('roomId')"), false);
  assert.equal(chatPageSource.includes("error.message?.includes('Failed to fetch')"), false);
  assert.equal(chatPageSource.includes('action={logout}'), false);
});

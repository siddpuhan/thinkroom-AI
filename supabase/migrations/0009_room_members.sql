-- Phase 1: Atomic rooms, room membership, and room-scoped RLS isolation
-- Safe for both fresh installations and upgrades where an earlier room_members table already exists.

CREATE TABLE IF NOT EXISTS public.rooms (
  room_id TEXT PRIMARY KEY,
  owner_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.room_members (
  room_id TEXT NOT NULL,
  user_id UUID NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, user_id)
);

-- Ensure columns exist on pre-existing room_members tables
ALTER TABLE public.room_members ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';
ALTER TABLE public.room_members ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Normalize any legacy or null role values before adding the CHECK constraint
UPDATE public.room_members
SET role = 'member'
WHERE role IS NULL OR role NOT IN ('owner', 'member');

-- Backfill rooms from existing room_members first (preferring existing owners, then earliest member)
INSERT INTO public.rooms (room_id, owner_id)
SELECT DISTINCT ON (rm.room_id) rm.room_id, rm.user_id
FROM public.room_members rm
WHERE rm.room_id IS NOT NULL AND rm.user_id IS NOT NULL
ORDER BY rm.room_id, CASE WHEN rm.role = 'owner' THEN 0 ELSE 1 END, rm.created_at ASC, rm.user_id ASC
ON CONFLICT (room_id) DO NOTHING;

-- Backfill rooms from persisted messages for rooms that had messages before room_members existed
INSERT INTO public.rooms (room_id, owner_id)
SELECT DISTINCT ON (m.room_id) m.room_id, m.sender_id
FROM public.messages m
WHERE m.room_id IS NOT NULL AND m.sender_id IS NOT NULL
ORDER BY m.room_id, m.created_at ASC, m.id ASC
ON CONFLICT (room_id) DO NOTHING;

-- Ensure every room's owner has an 'owner' row in room_members (promoting if needed)
INSERT INTO public.room_members (room_id, user_id, role)
SELECT r.room_id, r.owner_id, 'owner'
FROM public.rooms r
ON CONFLICT (room_id, user_id) DO UPDATE
SET role = 'owner'
WHERE public.room_members.role <> 'owner'
  AND NOT EXISTS (
    SELECT 1 FROM public.room_members existing_owner
    WHERE existing_owner.room_id = public.room_members.room_id
      AND existing_owner.role = 'owner'
  );

-- Backfill remaining message participants as members
INSERT INTO public.room_members (room_id, user_id, role)
SELECT DISTINCT m.room_id, m.sender_id, 'member'
FROM public.messages m
JOIN public.rooms r ON r.room_id = m.room_id
WHERE m.room_id IS NOT NULL AND m.sender_id IS NOT NULL
ON CONFLICT (room_id, user_id) DO NOTHING;

-- Remove any orphaned room_members rows without a valid room before adding FK
DELETE FROM public.room_members rm
WHERE NOT EXISTS (
  SELECT 1 FROM public.rooms r WHERE r.room_id = rm.room_id
);

-- Idempotently add FK and role CHECK constraints on room_members
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'room_members'
      AND c.conname = 'room_members_room_id_fkey'
  ) THEN
    ALTER TABLE public.room_members
      ADD CONSTRAINT room_members_room_id_fkey
      FOREIGN KEY (room_id) REFERENCES public.rooms(room_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'room_members'
      AND c.conname = 'room_members_role_check'
  ) THEN
    ALTER TABLE public.room_members
      ADD CONSTRAINT room_members_role_check
      CHECK (role IN ('owner', 'member'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_room_members_user_id ON public.room_members (user_id);

ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_members ENABLE ROW LEVEL SECURITY;

-- Non-recursive helper for room-scoped RLS policies
CREATE OR REPLACE FUNCTION public.is_room_member(target_room_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.room_members rm
    WHERE rm.room_id = target_room_id
      AND rm.user_id = auth.uid()
  );
$$;

REVOKE ALL ON FUNCTION public.is_room_member(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_room_member(TEXT) TO authenticated;

-- Non-recursive policies on rooms and room_members
DROP POLICY IF EXISTS "rooms_select_member" ON public.rooms;
CREATE POLICY "rooms_select_member" ON public.rooms
  FOR SELECT TO authenticated
  USING (public.is_room_member(room_id));

DROP POLICY IF EXISTS "room_members_select_self" ON public.room_members;
CREATE POLICY "room_members_select_self" ON public.room_members
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- Replace broad *_all_authenticated policies with room-scoped policies
DROP POLICY IF EXISTS "messages_all_authenticated" ON public.messages;
DROP POLICY IF EXISTS "messages_room_member" ON public.messages;
CREATE POLICY "messages_room_member" ON public.messages
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id) AND sender_id = auth.uid());

DROP POLICY IF EXISTS "tasks_all_authenticated" ON public.tasks;
DROP POLICY IF EXISTS "tasks_room_member" ON public.tasks;
CREATE POLICY "tasks_room_member" ON public.tasks
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id));

DROP POLICY IF EXISTS "task_activity_all_authenticated" ON public.task_activity;
DROP POLICY IF EXISTS "task_activity_room_member" ON public.task_activity;
CREATE POLICY "task_activity_room_member" ON public.task_activity
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tasks t
      WHERE t.id = task_activity.task_id
        AND public.is_room_member(t.room_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tasks t
      WHERE t.id = task_activity.task_id
        AND public.is_room_member(t.room_id)
    )
  );

DROP POLICY IF EXISTS "task_assignments_all_authenticated" ON public.task_assignments;
DROP POLICY IF EXISTS "task_assignments_room_member" ON public.task_assignments;
CREATE POLICY "task_assignments_room_member" ON public.task_assignments
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tasks t
      WHERE t.id = task_assignments.task_id
        AND public.is_room_member(t.room_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tasks t
      WHERE t.id = task_assignments.task_id
        AND public.is_room_member(t.room_id)
    )
  );

DROP POLICY IF EXISTS "documents_all_authenticated" ON public.documents;
DROP POLICY IF EXISTS "documents_room_member" ON public.documents;
CREATE POLICY "documents_room_member" ON public.documents
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id));

DROP POLICY IF EXISTS "notes_all_authenticated" ON public.notes;
DROP POLICY IF EXISTS "notes_room_member" ON public.notes;
CREATE POLICY "notes_room_member" ON public.notes
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id));

DROP POLICY IF EXISTS "summaries_all_authenticated" ON public.summaries;
DROP POLICY IF EXISTS "summaries_room_member" ON public.summaries;
CREATE POLICY "summaries_room_member" ON public.summaries
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id));

DROP POLICY IF EXISTS "decisions_all_authenticated" ON public.decisions;
DROP POLICY IF EXISTS "decisions_room_member" ON public.decisions;
CREATE POLICY "decisions_room_member" ON public.decisions
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id));

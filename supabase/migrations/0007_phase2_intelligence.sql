-- ThinkRoom AI Phase 2: validated extraction events, task lifecycle, decisions.
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS assigned_to_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS deadline_precision TEXT CHECK (deadline_precision IN ('date', 'datetime'));
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS deadline_timezone TEXT;
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS deadline_source_text TEXT;
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ;
ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_status_check CHECK (status IN ('pending','in_progress','blocked','completed','cancelled'));
CREATE INDEX IF NOT EXISTS idx_tasks_room_active_updated ON public.tasks(room_id, updated_at DESC)
  WHERE is_deleted = false AND is_archived = false AND status IN ('pending','in_progress','blocked');
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_to_user ON public.tasks(assigned_to_user_id);

CREATE TABLE IF NOT EXISTS public.decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), room_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0), description TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed','confirmed','rejected','superseded')),
  created_by TEXT DEFAULT 'AI_SYSTEM', confirmed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ, supersedes_decision_id UUID REFERENCES public.decisions(id) ON DELETE SET NULL,
  confidence DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_decisions_room_state_updated ON public.decisions(room_id, state, updated_at DESC);

ALTER TABLE public.workspace_item_sources DROP CONSTRAINT IF EXISTS workspace_item_sources_item_type_check;
ALTER TABLE public.workspace_item_sources ADD CONSTRAINT workspace_item_sources_item_type_check
  CHECK (item_type IN ('task','note','document','decision'));

CREATE TABLE IF NOT EXISTS public.ai_extraction_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), room_id TEXT NOT NULL, schema_version TEXT NOT NULL,
  event_type TEXT NOT NULL, event_fingerprint TEXT NOT NULL, proposed_target_id UUID,
  evidence_message_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  confidence DOUBLE PRECISION CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  disposition TEXT NOT NULL CHECK (disposition IN ('accepted','rejected','needs_review','awaiting_context','failed_validation','superseded')),
  failure_reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ, UNIQUE(room_id, event_fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_ai_extraction_events_room_disposition ON public.ai_extraction_events(room_id, disposition, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_extraction_events_target ON public.ai_extraction_events(proposed_target_id);
CREATE TABLE IF NOT EXISTS public.room_ai_settings (
  room_id TEXT PRIMARY KEY,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_extraction_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_ai_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "decisions_all_authenticated" ON public.decisions;
CREATE POLICY "decisions_all_authenticated" ON public.decisions FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL) WITH CHECK (auth.uid() IS NOT NULL);

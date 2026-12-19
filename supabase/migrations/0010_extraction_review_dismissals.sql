-- Phase 4 Slice 4: Durable per-room dismissal tracking for AI extraction review items.
-- Dismissing a review item hides it from the Needs Review list without modifying
-- ai_extraction_events (disposition, evidence_message_ids, resolved_at) or AI cursors.
-- All dismissal writes go strictly through the authorized backend.

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_extraction_events_room_id
  ON public.ai_extraction_events(room_id, id);

CREATE TABLE IF NOT EXISTS public.ai_extraction_review_dismissals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id TEXT NOT NULL,
  extraction_event_id UUID NOT NULL,
  dismissed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (room_id, extraction_event_id),
  CONSTRAINT ai_extraction_review_dismissals_room_event_fkey
    FOREIGN KEY (room_id, extraction_event_id)
    REFERENCES public.ai_extraction_events(room_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ai_extraction_review_dismissals_room
  ON public.ai_extraction_review_dismissals(room_id, dismissed_at DESC);

ALTER TABLE public.ai_extraction_review_dismissals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ai_extraction_review_dismissals FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.ai_extraction_review_dismissals FROM authenticated;

DROP POLICY IF EXISTS "ai_extraction_review_dismissals_room_member" ON public.ai_extraction_review_dismissals;
DROP POLICY IF EXISTS "ai_extraction_review_dismissals_select_member" ON public.ai_extraction_review_dismissals;
CREATE POLICY "ai_extraction_review_dismissals_select_member"
  ON public.ai_extraction_review_dismissals
  FOR SELECT TO authenticated
  USING (public.is_room_member(room_id));

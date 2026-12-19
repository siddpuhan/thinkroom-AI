-- Phase 4 Slice 4: Durable per-room dismissal tracking for AI extraction review items.
-- Dismissing a review item hides it from the Needs Review list without modifying
-- ai_extraction_events (disposition, evidence_message_ids, resolved_at) or AI cursors.

CREATE TABLE IF NOT EXISTS public.ai_extraction_review_dismissals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id TEXT NOT NULL,
  extraction_event_id UUID NOT NULL REFERENCES public.ai_extraction_events(id) ON DELETE CASCADE,
  dismissed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (room_id, extraction_event_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_extraction_review_dismissals_room
  ON public.ai_extraction_review_dismissals(room_id, dismissed_at DESC);

ALTER TABLE public.ai_extraction_review_dismissals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_extraction_review_dismissals_room_member" ON public.ai_extraction_review_dismissals;
CREATE POLICY "ai_extraction_review_dismissals_room_member"
  ON public.ai_extraction_review_dismissals
  FOR ALL TO authenticated
  USING (public.is_room_member(room_id))
  WITH CHECK (public.is_room_member(room_id));

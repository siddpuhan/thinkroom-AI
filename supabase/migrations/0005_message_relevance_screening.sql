-- ============================================================================
-- ThinkRoom AI — Migration 0005: Local Message Relevance Screening Watermark
-- ============================================================================
-- Screening and Groq analysis are deliberately tracked independently.
-- Existing rooms are backfilled to their analyzed watermark so deployment does
-- not rescreen already-processed history.

ALTER TABLE public.room_ai_cursors
  ADD COLUMN IF NOT EXISTS last_screened_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_screened_created_at TIMESTAMPTZ;

UPDATE public.room_ai_cursors
SET last_screened_message_id = last_analyzed_message_id,
    last_screened_created_at = last_analyzed_created_at
WHERE last_screened_created_at IS NULL
  AND last_analyzed_created_at IS NOT NULL;

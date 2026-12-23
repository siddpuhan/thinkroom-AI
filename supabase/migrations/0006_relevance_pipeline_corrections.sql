-- ============================================================================
-- ThinkRoom AI — Migration 0006: Relevance Pipeline Corrections
-- ============================================================================

-- Persona prompts and AI-authored replies remain visible chat history but are
-- never candidates for the normal workspace extraction pipeline.
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS ai_excluded_from_extraction BOOLEAN NOT NULL DEFAULT false;

UPDATE public.messages
SET ai_excluded_from_extraction = true
WHERE text ~* '@(senior_dev|designer|security|pm|mentor|debugger|ai)([^a-z0-9_]|$)'
   OR sender_name IN ('ThinkRoom AI', 'Senior Architect', 'Lead Designer',
                      'Cybersec Engineer', 'Product Manager', 'Friendly Mentor',
                      'Root-Cause Analyst');

-- Persist ordinary classifications so they can be reconsidered a bounded
-- number of times when later conversational context changes their meaning.
CREATE TABLE IF NOT EXISTS public.message_ai_screening (
  message_id UUID PRIMARY KEY REFERENCES public.messages(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('ordinary', 'ambiguous', 'relevant', 'analyzed')),
  score DOUBLE PRECISION NOT NULL DEFAULT 0,
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  reconsider_count INTEGER NOT NULL DEFAULT 0,
  screened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  analyzed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_message_ai_screening_room_state
  ON public.message_ai_screening (room_id, classification, screened_at DESC);

ALTER TABLE public.message_ai_screening ENABLE ROW LEVEL SECURITY;

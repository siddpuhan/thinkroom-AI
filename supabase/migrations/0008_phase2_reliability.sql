-- Phase 2.1: durable provider-attempt budgets and assignment provenance.
CREATE TABLE IF NOT EXISTS public.ai_provider_attempt_budgets (
  room_id TEXT NOT NULL,
  burst_key TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 12 CHECK (max_attempts > 0),
  last_model TEXT,
  last_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, burst_key),
  CHECK (attempts <= max_attempts)
);
CREATE INDEX IF NOT EXISTS idx_ai_provider_attempt_budgets_updated
  ON public.ai_provider_attempt_budgets(updated_at DESC);
ALTER TABLE public.ai_provider_attempt_budgets ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS assignment_verification TEXT;
UPDATE public.tasks SET assignment_verification = CASE
  WHEN assigned_to_user_id IS NOT NULL THEN 'observed_participant'
  WHEN assigned_to_name IS NULL THEN 'unassigned'
  ELSE 'observed_participant'
END WHERE assignment_verification IS NULL;
ALTER TABLE public.tasks ALTER COLUMN assignment_verification SET DEFAULT 'unassigned';
ALTER TABLE public.tasks ALTER COLUMN assignment_verification SET NOT NULL;
ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_assignment_verification_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_assignment_verification_check
  CHECK (assignment_verification IN ('verified_member', 'observed_participant', 'unassigned'));

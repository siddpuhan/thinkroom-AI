-- ============================================================================
-- ThinkRoom AI — Migration 0004: Enable RLS on Internal AI Pipeline Tables
-- ============================================================================

ALTER TABLE public.workspace_item_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_ai_cursors ENABLE ROW LEVEL SECURITY;

import pg from 'pg';
import { DATABASE_URL } from './env.js';

const { Pool } = pg;

const trimmedDatabaseUrl = DATABASE_URL.trim().replace(/^"(.+)"$/, '$1');
const cleanDatabaseUrl = trimmedDatabaseUrl
  ? trimmedDatabaseUrl.replace(/([?&])sslmode=[^&]*(&|$)/, (match, leading, trailing) => (leading === '?' && trailing ? '?' : leading === '?' ? '' : leading))
  : '';

const pool = new Pool({
  connectionString: cleanDatabaseUrl,
  ssl: { rejectUnauthorized: false },
});

const connectDB = async () => {
  let client: import('pg').PoolClient;
  try {
    client = await pool.connect();

    // messages
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        text TEXT NOT NULL,
        sender_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
        sender_name TEXT,
        room_id TEXT,
        ai_excluded_from_extraction BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query(`ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS ai_excluded_from_extraction BOOLEAN NOT NULL DEFAULT false;`);
    await client.query(`
      UPDATE public.messages
      SET ai_excluded_from_extraction = true
      WHERE text ~* '@(senior_dev|designer|security|pm|mentor|debugger|ai)([^a-z0-9_]|$)'
         OR sender_name IN ('ThinkRoom AI', 'Senior Architect', 'Lead Designer',
                            'Cybersec Engineer', 'Product Manager', 'Friendly Mentor',
                            'Root-Cause Analyst');
    `);

    // users — mirrors auth.users (Supabase Auth identity)
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.users (
        id UUID PRIMARY KEY,
        email TEXT,
        full_name TEXT,
        name TEXT,
        avatar_url TEXT,
        role TEXT NOT NULL DEFAULT 'user'
              CHECK (role IN ('user','moderator','admin')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // trigger + trigger function: auth.users -> public.users
    await client.query(`
      CREATE OR REPLACE FUNCTION public.handle_new_user()
      RETURNS TRIGGER
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = public
      AS $$
      BEGIN
        INSERT INTO public.users (id, email, full_name, avatar_url, created_at, updated_at)
        VALUES (
          NEW.id,
          NEW.email,
          COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', ''),
          NEW.raw_user_meta_data->>'avatar_url',
          NOW(),
          NOW()
        )
        ON CONFLICT (id) DO UPDATE SET
          email      = EXCLUDED.email,
          full_name  = COALESCE(EXCLUDED.full_name, users.full_name),
          avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
          updated_at = NOW();
        RETURN NEW;
      END;
      $$;
    `);

    await client.query(`DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;`);
    await client.query(`
      CREATE TRIGGER on_auth_user_created
        AFTER INSERT ON auth.users
        FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
    `);

    await client.query(`
      CREATE OR REPLACE FUNCTION public.handle_user_update()
      RETURNS TRIGGER
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = public
      AS $$
      BEGIN
        UPDATE public.users
        SET email      = COALESCE(NEW.email, users.email),
            full_name  = COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', users.full_name),
            avatar_url = COALESCE(NEW.raw_user_meta_data->>'avatar_url', users.avatar_url),
            updated_at = NOW()
        WHERE users.id = NEW.id;
        RETURN NEW;
      END;
      $$;
    `);

    await client.query(`DROP TRIGGER IF EXISTS on_auth_user_updated ON auth.users;`);
    await client.query(`
      CREATE TRIGGER on_auth_user_updated
        AFTER UPDATE ON auth.users
        FOR EACH ROW EXECUTE FUNCTION public.handle_user_update();
    `);

    // resources
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.resources (
        id SERIAL PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('need','offer')),
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // tasks
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.tasks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        room_id TEXT,
        source_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        description TEXT,
        assigned_to_name TEXT,
        priority TEXT DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
        status TEXT DEFAULT 'pending' CHECK (status IN ('pending','in_progress','completed','cancelled')),
        deadline TIMESTAMPTZ,
        confidence FLOAT,
        ai_generated BOOLEAN DEFAULT false,
        created_by TEXT,
        is_deleted BOOLEAN DEFAULT false,
        deleted_at TIMESTAMPTZ,
        is_archived BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // task_activity
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.task_activity (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id UUID REFERENCES public.tasks(id) ON DELETE CASCADE,
        activity_type TEXT NOT NULL,
        actor_id TEXT,
        metadata JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // task_assignments — user_id references public.users(id)
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.task_assignments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id UUID REFERENCES public.tasks(id) ON DELETE CASCADE,
        user_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
        assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (task_id, user_id)
      );
    `);

    // Phase 2 task identity and lifecycle fields.
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS assigned_to_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS deadline_precision TEXT CHECK (deadline_precision IN ('date', 'datetime'));`);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS deadline_timezone TEXT;`);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS deadline_source_text TEXT;`);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;`);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;`);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ;`);
    await client.query(`ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_status_check;`);
    await client.query(`ALTER TABLE public.tasks ADD CONSTRAINT tasks_status_check CHECK (status IN ('pending','in_progress','blocked','completed','cancelled'));`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.decisions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), room_id TEXT NOT NULL,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0), description TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('proposed','confirmed','rejected','superseded')),
        created_by TEXT DEFAULT 'AI_SYSTEM', confirmed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
        decided_at TIMESTAMPTZ, supersedes_decision_id UUID REFERENCES public.decisions(id) ON DELETE SET NULL,
        confidence DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.ai_extraction_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), room_id TEXT NOT NULL, schema_version TEXT NOT NULL,
        event_type TEXT NOT NULL, event_fingerprint TEXT NOT NULL, proposed_target_id UUID,
        evidence_message_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[], confidence DOUBLE PRECISION,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        disposition TEXT NOT NULL CHECK (disposition IN ('accepted','rejected','needs_review','awaiting_context','failed_validation','superseded')),
        failure_reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        resolved_at TIMESTAMPTZ, UNIQUE(room_id, event_fingerprint)
      );
    `);
    await client.query(`CREATE TABLE IF NOT EXISTS public.room_ai_settings (room_id TEXT PRIMARY KEY, timezone TEXT NOT NULL DEFAULT 'UTC', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.ai_provider_attempt_budgets (
        room_id TEXT NOT NULL, burst_key TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 12 CHECK (max_attempts > 0),
        last_model TEXT, last_attempt_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (room_id, burst_key), CHECK (attempts <= max_attempts)
      );
    `);
    await client.query(`ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS assignment_verification TEXT;`);
    await client.query(`UPDATE public.tasks SET assignment_verification = CASE WHEN assigned_to_user_id IS NOT NULL OR assigned_to_name IS NOT NULL THEN 'observed_participant' ELSE 'unassigned' END WHERE assignment_verification IS NULL;`);
    await client.query(`ALTER TABLE public.tasks ALTER COLUMN assignment_verification SET DEFAULT 'unassigned';`);
    await client.query(`ALTER TABLE public.tasks ALTER COLUMN assignment_verification SET NOT NULL;`);
    await client.query(`ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_assignment_verification_check;`);
    await client.query(`ALTER TABLE public.tasks ADD CONSTRAINT tasks_assignment_verification_check CHECK (assignment_verification IN ('verified_member','observed_participant','unassigned'));`);

    // documents
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        room_id TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN (
          'Decision', 'Meeting Summary', 'Catch Up Summary', 'Architecture',
          'Brainstorm', 'Research', 'Requirements', 'Sprint Summary',
          'Design Notes', 'General Documentation'
        )),
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','updating','waiting','final','archived')),
        summary TEXT,
        content TEXT,
        participants JSONB DEFAULT '[]',
        source_messages JSONB DEFAULT '[]',
        confidence FLOAT,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        deleted_at TIMESTAMPTZ,
        archived BOOLEAN DEFAULT false
      );
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_documents_room_id ON public.documents(room_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_documents_category ON public.documents(category);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_documents_status ON public.documents(status);`);

    // notes
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        room_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN (
          'Reminder', 'Idea', 'Risk', 'Observation', 'Resource',
          'Decision', 'Insight', 'Architecture', 'Action Item', 'Conclusion'
        )),
        title TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        confidence FLOAT NOT NULL DEFAULT 0.7,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        deleted_at TIMESTAMPTZ,
        archived_at TIMESTAMPTZ
      );
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_notes_room_id ON public.notes(room_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notes_type ON public.notes(type);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notes_created_at ON public.notes(created_at DESC);`);

    // summaries
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.summaries (
        room_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        confidence FLOAT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // room_ai_cursors
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.room_ai_cursors (
        room_id TEXT PRIMARY KEY,
        last_analyzed_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
        last_analyzed_created_at TIMESTAMPTZ,
        last_screened_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
        last_screened_created_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query(`ALTER TABLE public.room_ai_cursors ADD COLUMN IF NOT EXISTS last_screened_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE public.room_ai_cursors ADD COLUMN IF NOT EXISTS last_screened_created_at TIMESTAMPTZ;`);
    await client.query(`
      UPDATE public.room_ai_cursors
      SET last_screened_message_id = last_analyzed_message_id,
          last_screened_created_at = last_analyzed_created_at
      WHERE last_screened_created_at IS NULL
        AND last_analyzed_created_at IS NOT NULL;
    `);
    await client.query(`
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
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_message_ai_screening_room_state ON public.message_ai_screening (room_id, classification, screened_at DESC);`);
    await client.query(`ALTER TABLE public.message_ai_screening ENABLE ROW LEVEL SECURITY;`);

    // workspace_item_sources
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.workspace_item_sources (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_item_id UUID NOT NULL,
        item_type TEXT NOT NULL CHECK (item_type IN ('task', 'note', 'document')),
        message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (workspace_item_id, message_id)
      );
    `);

    // alter notes and documents to ensure source_message_id exists
    await client.query(`ALTER TABLE public.notes ADD COLUMN IF NOT EXISTS source_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS source_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL;`);

    // unique indexes for DB-level idempotency
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_room_source_title
        ON public.tasks (room_id, COALESCE(source_message_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(trim(title)))
        WHERE (is_deleted = false);
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_room_source_content
        ON public.notes (room_id, COALESCE(source_message_id, '00000000-0000-0000-0000-000000000000'::uuid), type, lower(trim(content)))
        WHERE (deleted_at IS NULL);
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_room_category_title
        ON public.documents (room_id, category, lower(trim(title)))
        WHERE (deleted_at IS NULL);
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_workspace_item_sources_item ON public.workspace_item_sources (workspace_item_id, item_type);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_workspace_item_sources_msg ON public.workspace_item_sources (message_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tasks_room_active_updated ON public.tasks(room_id, updated_at DESC) WHERE is_deleted = false AND is_archived = false AND status IN ('pending','in_progress','blocked');`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tasks_assigned_to_user ON public.tasks(assigned_to_user_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_decisions_room_state_updated ON public.decisions(room_id, state, updated_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ai_extraction_events_room_disposition ON public.ai_extraction_events(room_id, disposition, created_at DESC);`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_extraction_events_room_id ON public.ai_extraction_events(room_id, id);`);
    await client.query(`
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
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ai_extraction_review_dismissals_room ON public.ai_extraction_review_dismissals(room_id, dismissed_at DESC);`);
    await client.query(`ALTER TABLE public.ai_extraction_review_dismissals ENABLE ROW LEVEL SECURITY;`);
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE public.ai_extraction_review_dismissals FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE INSERT, UPDATE, DELETE ON TABLE public.ai_extraction_review_dismissals FROM authenticated;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
           AND EXISTS (
             SELECT 1 FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = 'is_room_member'
           ) THEN
          DROP POLICY IF EXISTS "ai_extraction_review_dismissals_room_member" ON public.ai_extraction_review_dismissals;
          DROP POLICY IF EXISTS "ai_extraction_review_dismissals_select_member" ON public.ai_extraction_review_dismissals;
          CREATE POLICY "ai_extraction_review_dismissals_select_member"
            ON public.ai_extraction_review_dismissals
            FOR SELECT TO authenticated
            USING (public.is_room_member(room_id));
        END IF;
      END $$;
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ai_provider_attempt_budgets_updated ON public.ai_provider_attempt_budgets(updated_at DESC);`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.rooms (
        room_id TEXT PRIMARY KEY,
        owner_id UUID NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.room_members (
        room_id TEXT NOT NULL,
        user_id UUID NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (room_id, user_id)
      );
    `);
    await client.query(`ALTER TABLE public.room_members ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';`);
    await client.query(`ALTER TABLE public.room_members ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await client.query(`UPDATE public.room_members SET role = 'member' WHERE role IS NULL OR role NOT IN ('owner', 'member');`);
    await client.query(`
      INSERT INTO public.rooms (room_id, owner_id)
      SELECT DISTINCT ON (rm.room_id) rm.room_id, rm.user_id
      FROM public.room_members rm
      WHERE rm.room_id IS NOT NULL AND rm.user_id IS NOT NULL
      ORDER BY rm.room_id, CASE WHEN rm.role = 'owner' THEN 0 ELSE 1 END, rm.created_at ASC, rm.user_id ASC
      ON CONFLICT (room_id) DO NOTHING;
    `);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'public' AND t.relname = 'room_members' AND c.conname = 'room_members_room_id_fkey'
        ) THEN
          ALTER TABLE public.room_members
            ADD CONSTRAINT room_members_room_id_fkey
            FOREIGN KEY (room_id) REFERENCES public.rooms(room_id) ON DELETE CASCADE;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'public' AND t.relname = 'room_members' AND c.conname = 'room_members_role_check'
        ) THEN
          ALTER TABLE public.room_members
            ADD CONSTRAINT room_members_role_check
            CHECK (role IN ('owner', 'member'));
        END IF;
      END $$;
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_room_members_user_id ON public.room_members (user_id);`);
    await client.query(`ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE public.room_members ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE public.workspace_item_sources DROP CONSTRAINT IF EXISTS workspace_item_sources_item_type_check;`);
    await client.query(`ALTER TABLE public.workspace_item_sources ADD CONSTRAINT workspace_item_sources_item_type_check CHECK (item_type IN ('task','note','document','decision'));`);


    // idempotent RLS enable
    await client.query(`ALTER TABLE IF EXISTS public.users ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.summaries ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.messages ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.resources ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.tasks ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.task_activity ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.task_assignments ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.documents ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.notes ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.decisions ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.ai_extraction_events ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.room_ai_settings ENABLE ROW LEVEL SECURITY;`);
    await client.query(`ALTER TABLE IF EXISTS public.ai_provider_attempt_budgets ENABLE ROW LEVEL SECURITY;`);

    // idempotent realtime registration
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_publication_tables
          WHERE pubname = 'supabase_realtime'
            AND schemaname = 'public' AND tablename = 'messages'
        ) THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.messages; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_publication_tables
          WHERE pubname = 'supabase_realtime'
            AND schemaname = 'public' AND tablename = 'tasks'
        ) THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_publication_tables
          WHERE pubname = 'supabase_realtime'
            AND schemaname = 'public' AND tablename = 'notes'
        ) THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.notes; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_publication_tables
          WHERE pubname = 'supabase_realtime'
            AND schemaname = 'public' AND tablename = 'documents'
        ) THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.documents; END IF;
      END $$;
    `);

    await client.query(`ALTER TABLE IF EXISTS public.messages REPLICA IDENTITY FULL;`);
    await client.query(`ALTER TABLE IF EXISTS public.tasks REPLICA IDENTITY FULL;`);
    await client.query(`ALTER TABLE IF EXISTS public.notes REPLICA IDENTITY FULL;`);
    await client.query(`ALTER TABLE IF EXISTS public.documents REPLICA IDENTITY FULL;`);

    console.log('PostgreSQL connected successfully');
  } catch (error) {
    let dbHost = 'unknown';
    let dbUser = 'unknown';
    try {
      const dbUrl = new URL(cleanDatabaseUrl);
      dbHost = dbUrl.host;
      dbUser = dbUrl.username;
    } catch {
      // ignore
    }
    console.error('PostgreSQL connection error:', error.message || error);
    console.error('DATABASE_URL host:', dbHost);
    console.error('DATABASE_URL user:', dbUser);
    process.exit(1);
  } finally {
    client.release();
  }
};

export const getDB = () => pool;
export default connectDB;

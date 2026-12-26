-- Migration 007: drop the open service_all_* policies
--
-- create_tables.sql, create_catalog_tables.sql and migrate_001.sql used to
-- create policies like:
--     CREATE POLICY service_all_x ON x FOR ALL USING (true) WITH CHECK (true);
-- with no TO role. Postgres applies a policy without TO to every role
-- (PUBLIC), and permissive policies are OR-ed, so these gave the public
-- anon key full read/write on every user's rows — including bgu_sessions
-- (Moodle session cookies), student_grades and agent_conversations.
--
-- The backend uses the service-role key, which bypasses RLS, so none of
-- these policies were ever needed. This migration:
--   1. Drops every service_all_* policy in the public schema.
--   2. bgu_sessions: RLS on, no policies, no grants for anon/authenticated
--      (service-role only).
--   3. Catalog tables: only a public SELECT policy.
--   4. Per-user tables: RLS on, only owner policies (auth.uid() = user_id).
--      user_id is TEXT in backend/create_tables.sql and UUID in
--      supabase/schema.sql, so both sides are compared as text.
--   5. Child tables without user_id (lessons, assignment_tasks,
--      quiz_questions): owner policy through the parent row.
--
-- Run after migrate_006.sql. Idempotent — safe to re-run. Tables that do
-- not exist in this project are skipped.

-- 1. Drop every service_all_* policy -------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public' AND policyname LIKE 'service\_all\_%'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
  END LOOP;
END $$;

-- 2. bgu_sessions: service-role only -------------------------------------
DO $$
DECLARE r record;
BEGIN
  IF to_regclass('public.bgu_sessions') IS NOT NULL THEN
    FOR r IN SELECT policyname FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'bgu_sessions'
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.bgu_sessions', r.policyname);
    END LOOP;
    ALTER TABLE public.bgu_sessions ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.bgu_sessions FROM anon, authenticated;
  END IF;
END $$;

-- 3. Catalog tables: public SELECT only ----------------------------------
DO $$
DECLARE
  t text;
  pol text;
  r record;
BEGIN
  FOREACH t IN ARRAY ARRAY['bgu_departments', 'bgu_tracks', 'bgu_course_catalog'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      CONTINUE;
    END IF;
    FOR r IN SELECT policyname FROM pg_policies
             WHERE schemaname = 'public' AND tablename = t
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, t);
    END LOOP;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    pol := CASE t
      WHEN 'bgu_departments' THEN 'public_read_departments'
      WHEN 'bgu_tracks' THEN 'public_read_tracks'
      ELSE 'public_read_catalog'
    END;
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO anon, authenticated USING (true)',
      pol, t
    );
  END LOOP;
END $$;

-- 4. Per-user tables: owner-only policies --------------------------------
-- For these tables every existing policy is replaced, so the owner policy
-- is the only one left.
DO $$
DECLARE
  t text;
  r record;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'student_profile', 'student_courses', 'degree_settings',
    'student_grades', 'course_notes', 'agent_conversations',
    'courses', 'study_tasks', 'assignments', 'quizzes', 'quiz_attempts',
    'study_sessions', 'notes'
  ] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = t AND column_name = 'user_id'
    ) THEN
      RAISE NOTICE 'Skipping %: no user_id column', t;
      CONTINUE;
    END IF;
    FOR r IN SELECT policyname FROM pg_policies
             WHERE schemaname = 'public' AND tablename = t
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, t);
    END LOOP;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
      'USING (auth.uid()::text = user_id::text) '
      'WITH CHECK (auth.uid()::text = user_id::text)',
      t || '_own', t
    );
  END LOOP;
END $$;

-- 5. Child tables: owner through the parent row --------------------------
DO $$
DECLARE r record;
BEGIN
  IF to_regclass('public.lessons') IS NOT NULL AND to_regclass('public.courses') IS NOT NULL THEN
    FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'lessons' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.lessons', r.policyname);
    END LOOP;
    ALTER TABLE public.lessons ENABLE ROW LEVEL SECURITY;
    CREATE POLICY lessons_own ON public.lessons FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM public.courses c
                     WHERE c.id = lessons.course_id AND c.user_id::text = auth.uid()::text))
      WITH CHECK (EXISTS (SELECT 1 FROM public.courses c
                          WHERE c.id = lessons.course_id AND c.user_id::text = auth.uid()::text));
  END IF;

  IF to_regclass('public.assignment_tasks') IS NOT NULL AND to_regclass('public.assignments') IS NOT NULL THEN
    FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'assignment_tasks' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.assignment_tasks', r.policyname);
    END LOOP;
    ALTER TABLE public.assignment_tasks ENABLE ROW LEVEL SECURITY;
    CREATE POLICY assignment_tasks_own ON public.assignment_tasks FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM public.assignments a
                     WHERE a.id = assignment_tasks.assignment_id AND a.user_id::text = auth.uid()::text))
      WITH CHECK (EXISTS (SELECT 1 FROM public.assignments a
                          WHERE a.id = assignment_tasks.assignment_id AND a.user_id::text = auth.uid()::text));
  END IF;

  IF to_regclass('public.quiz_questions') IS NOT NULL AND to_regclass('public.quizzes') IS NOT NULL THEN
    FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'quiz_questions' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.quiz_questions', r.policyname);
    END LOOP;
    ALTER TABLE public.quiz_questions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY quiz_questions_own ON public.quiz_questions FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM public.quizzes q
                     WHERE q.id = quiz_questions.quiz_id AND q.user_id::text = auth.uid()::text))
      WITH CHECK (EXISTS (SELECT 1 FROM public.quizzes q
                          WHERE q.id = quiz_questions.quiz_id AND q.user_id::text = auth.uid()::text));
  END IF;
END $$;

SELECT 'Migration 007 completed successfully' AS result;

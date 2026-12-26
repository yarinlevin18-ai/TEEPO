-- ============================================================================
-- SmartDesk — RLS audit (run in Supabase SQL editor)
-- Verifies that every user-scoped table has RLS enabled + a policy.
-- Any row in the "BAD" columns = a security hole.
-- ============================================================================

-- 1) RLS enabled on all user-data tables?
SELECT
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced,
  CASE WHEN c.relrowsecurity THEN 'OK' ELSE 'BAD — enable RLS' END AS status
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
ORDER BY c.relrowsecurity ASC, c.relname;

-- 2) Tables with RLS enabled but NO policies (= locked out entirely, usually a bug)
--    Expected exceptions: bgu_sessions and user_google_tokens (service-role only).
SELECT
  c.relname AS table_name,
  COUNT(p.polname) AS policy_count,
  CASE
    WHEN c.relrowsecurity AND COUNT(p.polname) = 0
      AND c.relname IN ('bgu_sessions', 'user_google_tokens') THEN 'OK — service-role only'
    WHEN c.relrowsecurity AND COUNT(p.polname) = 0 THEN 'BAD — RLS on, zero policies'
    WHEN NOT c.relrowsecurity THEN 'BAD — RLS off'
    ELSE 'OK'
  END AS status
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_policy p ON p.polrelid = c.oid
WHERE n.nspname = 'public' AND c.relkind = 'r'
GROUP BY c.relname, c.relrowsecurity
ORDER BY status DESC, c.relname;

-- 3) Full policy listing (review every row — each USING expression is your access rule)
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  cmd,
  qual AS using_expression,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 4) Open policies: any USING (true) / WITH CHECK (true) that also applies to
--    anon or authenticated (or PUBLIC, i.e. no TO role). Only the catalog
--    tables' public SELECT should show up here. Anything else = BAD.
SELECT
  tablename,
  policyname,
  cmd,
  roles,
  CASE
    WHEN tablename IN ('bgu_departments', 'bgu_tracks', 'bgu_course_catalog') AND cmd = 'SELECT' THEN 'OK — public catalog read'
    ELSE 'BAD — open policy'
  END AS status
FROM pg_policies
WHERE schemaname = 'public'
  AND (qual = 'true' OR with_check = 'true')
  AND (roles && ARRAY['public', 'anon', 'authenticated']::name[])
ORDER BY status DESC, tablename;

-- 5) bgu_sessions must not be reachable with the anon/authenticated keys
SELECT grantee, privilege_type,
  'BAD — revoke (see migrate_007)' AS status
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND table_name = 'bgu_sessions'
  AND grantee IN ('anon', 'authenticated');

-- 6) Summary — the Supabase SQL Editor shows only the last result, so this
--    repeats every problem from above in one table. Expected: a single OK row.
--    (Service role bypasses RLS by design: SUPABASE_SERVICE_KEY must live only
--    in server env, never in the frontend.)
WITH problems AS (
  SELECT c.relname::text AS table_name, 'RLS is off' AS problem
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
  UNION ALL
  SELECT tablename::text, 'open policy: ' || policyname
  FROM pg_policies
  WHERE schemaname = 'public'
    AND (qual = 'true' OR with_check = 'true')
    AND (roles && ARRAY['public', 'anon', 'authenticated']::name[])
    AND NOT (tablename IN ('bgu_departments', 'bgu_tracks', 'bgu_course_catalog') AND cmd = 'SELECT')
  UNION ALL
  SELECT DISTINCT table_name::text, 'readable with a public key: revoke from ' || grantee
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public' AND table_name = 'bgu_sessions'
    AND grantee IN ('anon', 'authenticated')
)
SELECT 'BAD' AS status, table_name, problem FROM problems
UNION ALL
SELECT 'OK', 'all tables', 'no open tables or policies'
WHERE NOT EXISTS (SELECT 1 FROM problems)
ORDER BY status, table_name;

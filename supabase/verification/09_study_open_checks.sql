-- Verse Snap: STUDY TOGETHER (OPEN STUDY) STRUCTURE + SECURITY CHECKS  (READ-ONLY)
--
-- Creates, changes and deletes nothing. Run after 20261026000000_study_open_foundation is applied
-- (dev project ref shoztcflucpnfenohgcr only, and only after approval), BEFORE turning on
-- STUDY_TOGETHER_ENABLED. Behaviour is checked by 09b (rolled back) and
-- scripts/db/study-migration-test.mjs (local database).
--
-- Returns ONE result table. Read the last row:
--   "OVERALL: all checks pass" = true  -> success
-- Any row with pass = false names the broken rule.

with
tbl(t) as (values ('study_rooms'), ('study_members'), ('study_invites'), ('study_messages'),
                  ('study_reactions'), ('study_reports'), ('study_join_attempts')),
api(fn) as (values ('create_study_room'), ('join_study_room'), ('leave_study_room'), ('transfer_study_host'),
                   ('remove_study_member'), ('reinstate_study_member'), ('regenerate_study_invite'),
                   ('revoke_study_invite'), ('archive_study_room'), ('unarchive_study_room'), ('delete_study_room'),
                   ('post_study_message'), ('edit_study_message'), ('delete_study_message'),
                   ('erase_my_study_messages'), ('report_study_content'), ('study_is_member'), ('study_is_host'),
                   ('study_can_write')),
platform(fn) as (values ('study_platform_set_room_status'), ('study_platform_remove_message'),
                        ('study_platform_resolve_report'), ('study_platform_purge_reports')),
fns as (
  select p.oid, p.proname, p.prosecdef, p.proconfig
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname ~ 'study'
),
checks(sort, check_name, pass) as (

  select 10, 'table exists + RLS enabled: ' || t,
         coalesce((select c.relrowsecurity from pg_class c
                    where c.relnamespace = 'public'::regnamespace and c.relname = t and c.relkind = 'r'), false)
  from tbl

  union all
  select 20, 'policy count: ' || t || ' = ' || n,
         (select count(*) from pg_policies where schemaname = 'public' and tablename = t) = n
  from (values ('study_rooms', 1), ('study_members', 1), ('study_invites', 1), ('study_messages', 1),
               ('study_reactions', 4), ('study_reports', 1), ('study_join_attempts', 0)) v(t, n)

  union all
  select 21, 'policy is for authenticated only: ' || tablename || ' / ' || policyname, roles = '{authenticated}'
  from pg_policies where schemaname = 'public' and tablename like 'study\_%'

  union all
  select 30, 'anon has no privilege on ' || t,
         not has_table_privilege('anon', 'public.' || t, 'select') and not has_table_privilege('anon', 'public.' || t, 'insert')
         and not has_table_privilege('anon', 'public.' || t, 'update') and not has_table_privilege('anon', 'public.' || t, 'delete')
  from tbl

  union all
  select 31, 'authenticated cannot insert/update/delete ' || t,
         not has_table_privilege('authenticated', 'public.' || t, 'insert')
         and not has_table_privilege('authenticated', 'public.' || t, 'update')
         and not has_table_privilege('authenticated', 'public.' || t, 'delete')
  from tbl where t not in ('study_reactions')

  union all
  select 32, 'authenticated cannot read anything in study_join_attempts',
         not has_table_privilege('authenticated', 'public.study_join_attempts', 'select')

  union all
  select 33, 'authenticated cannot read invitation hashes',
         not has_column_privilege('authenticated', 'public.study_invites', 'token_hash', 'select')
         and not has_column_privilege('authenticated', 'public.study_invites', 'code_hash', 'select')
         and has_column_privilege('authenticated', 'public.study_invites', 'expires_at', 'select')

  union all
  select 34, 'authenticated cannot read reporter or target columns of study_reports',
         not has_column_privilege('authenticated', 'public.study_reports', 'reporter_id', 'select')
         and not has_column_privilege('authenticated', 'public.study_reports', 'target_user_id', 'select')
         and not has_column_privilege('authenticated', 'public.study_reports', 'snapshot_body', 'select')

  union all
  select 35, 'reactions: authenticated may update only the reaction column',
         has_column_privilege('authenticated', 'public.study_reactions', 'reaction', 'update')
         and not has_column_privilege('authenticated', 'public.study_reactions', 'message_id', 'update')
         and not has_column_privilege('authenticated', 'public.study_reactions', 'user_id', 'update')

  union all
  select 40, 'study function count = 31', (select count(*) from fns) = 31

  union all
  select 41, 'SECURITY DEFINER with empty search_path: ' || proname,
         prosecdef and exists (select 1 from unnest(proconfig) c where c in ('search_path=""', 'search_path='))
  from fns

  union all
  select 42, 'anon and PUBLIC cannot execute: ' || proname,
         not has_function_privilege('anon', oid, 'execute')
  from fns

  union all
  select 43, 'authenticated can execute API function only: ' || proname,
         has_function_privilege('authenticated', oid, 'execute') = (proname in (select fn from api))
  from fns

  union all
  select 44, 'platform function is service_role only: ' || proname,
         has_function_privilege('service_role', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
  from fns where proname in (select fn from platform)

  union all
  select 50, 'constraint present: ' || c,
         exists (select 1 from pg_constraint where connamespace = 'public'::regnamespace and conname = c)
  from unnest(array['study_rooms_capacity_check', 'study_members_host_active', 'study_messages_shape',
                    'study_messages_parent_fkey', 'study_messages_author_fkey', 'study_messages_ref_range',
                    'study_messages_system_shape', 'study_reports_resolved_pair']) c

  union all
  select 51, 'index present: ' || i,
         exists (select 1 from pg_indexes where schemaname = 'public' and indexname = i)
  from unnest(array['study_members_one_host_key', 'study_invites_one_active_key', 'study_reports_open_message_key',
                    'study_reports_open_member_key']) i

  union all
  select 52, 'Scripture references are checked against public.translations (no copied text)',
         exists (select 1 from pg_constraint where conrelid = 'public.study_messages'::regclass and contype = 'f'
                    and confrelid = 'public.translations'::regclass)
         and not exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name like 'study\_%'
                            and column_name ~ '(verse_text|scripture_text|passage)')

  union all
  select 53, 'reaction allowlist is enforced by a check constraint',
         exists (select 1 from pg_constraint where conrelid = 'public.study_reactions'::regclass and contype = 'c'
                    and pg_get_constraintdef(oid) like '%amen%' and pg_get_constraintdef(oid) like '%insight%')

  union all
  select 54, 'no study table references the journal, profiles or saved data',
         not exists (select 1 from pg_constraint where contype = 'f' and conrelid::regclass::text like 'study\_%'
                        and confrelid::regclass::text in ('notebooks', 'reflections', 'profiles', 'saved_verses',
                                                          'history', 'highlights'))

  union all
  select 60, 'trigger present: ' || tg,
         exists (select 1 from pg_trigger where tgname = tg and not tgisinternal)
  from unnest(array['study_members_vacated', 'study_members_check', 'study_rooms_check']) tg

  union all
  select 61, 'ownership checks are deferred constraint triggers: ' || tg,
         exists (select 1 from pg_trigger where tgname = tg and tgdeferrable and tginitdeferred)
  from unnest(array['study_members_check', 'study_rooms_check']) tg

  union all
  select 70, 'data: every room has at least one active member and exactly one active host',
         not exists (select 1 from public.study_rooms r
                      where (select count(*) from public.study_members m where m.room_id = r.id and m.status = 'active') = 0
                         or (select count(*) from public.study_members m where m.room_id = r.id and m.status = 'active' and m.role = 'host') <> 1)

  union all
  select 71, 'data: no room is over capacity',
         not exists (select 1 from public.study_rooms r
                      where (select count(*) from public.study_members m where m.room_id = r.id and m.status = 'active') > r.capacity)

  union all
  select 72, 'data: no live invitation secrets stored in readable form (columns are hashes of 32 bytes)',
         not exists (select 1 from public.study_invites where octet_length(token_hash) <> 32 or octet_length(code_hash) <> 32)
)
select sort, check_name, pass from checks
union all
select 999, 'OVERALL: all checks pass', coalesce(bool_and(pass), false) from checks
order by sort, check_name;

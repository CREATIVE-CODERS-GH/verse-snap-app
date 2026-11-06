-- ROLLBACK for supabase/migrations/20261026000000_study_open_foundation.sql
--
-- Kept outside supabase/migrations so the CLI never applies it by accident. Run only after
-- approval, and only in this order:
--
--   1. Switch the app back first: set STUDY_TOGETHER_ENABLED = false in src/lib/study-schema.ts and
--      deploy (nothing then reads or writes the study tables).
--   2. Export what you need to keep (rooms, members, messages, reports).
--   3. Run this file. It removes every Study Together table and function, and therefore ALL study
--      rooms, memberships, messages, reactions, invitations, reports and join counters. Nothing
--      else is touched (the foreign key to public.translations disappears with study_messages).
--   4. If the migration was applied with the Supabase CLI:
--        supabase migration repair --status reverted 20261026000000
--   5. Regenerate src/integrations/supabase/types.ts.

begin;

drop table if exists public.study_reactions;
drop table if exists public.study_reports;
drop table if exists public.study_messages;
drop table if exists public.study_invites;
drop table if exists public.study_members;
drop table if exists public.study_rooms;
drop table if exists public.study_join_attempts;

drop function if exists public.create_study_room(text, text, text, integer, text);
drop function if exists public.join_study_room(text, text);
drop function if exists public.leave_study_room(uuid);
drop function if exists public.transfer_study_host(uuid, uuid);
drop function if exists public.remove_study_member(uuid, uuid);
drop function if exists public.reinstate_study_member(uuid, uuid);
drop function if exists public.regenerate_study_invite(uuid);
drop function if exists public.revoke_study_invite(uuid);
drop function if exists public.archive_study_room(uuid);
drop function if exists public.unarchive_study_room(uuid);
drop function if exists public.delete_study_room(uuid);
drop function if exists public.post_study_message(uuid, text, text, uuid, text, text, integer, integer, integer);
drop function if exists public.edit_study_message(uuid, text);
drop function if exists public.delete_study_message(uuid);
drop function if exists public.erase_my_study_messages();
drop function if exists public.report_study_content(uuid, text, uuid, text, text);
drop function if exists public.study_platform_set_room_status(uuid, text);
drop function if exists public.study_platform_remove_message(uuid);
drop function if exists public.study_platform_resolve_report(uuid, text, text, text);
drop function if exists public.study_platform_purge_reports(integer);
drop function if exists public.study_is_member(uuid);
drop function if exists public.study_is_host(uuid);
drop function if exists public.study_can_write(uuid);
drop function if exists public.study_members_vacated();
drop function if exists public.study_members_check_trigger();
drop function if exists public.study_rooms_check_trigger();
drop function if exists public.study_assert_room_valid(uuid);
drop function if exists public.study_new_invite(uuid);
drop function if exists public.study_counts(uuid);
drop function if exists public.study_lock_user(uuid);
drop function if exists public.study_uid();

commit;

# Study Together S1: Open Study database foundation

Status: **prepared and tested locally; NOT applied to any Supabase project.** Migration
`supabase/migrations/20261026000000_study_open_foundation.sql`, rollback
`supabase/rollbacks/20261026000000_study_open_foundation.down.sql`, checks
`supabase/verification/09_study_open_checks.sql` + `09b_study_open_behavior_checks.sql`, tests
`npm run test:db:study` (needs `DB_TEST_DEPS`, see `scripts/db/lib.mjs`). Switch:
`STUDY_TOGETHER_ENABLED` in `src/lib/study-schema.ts` (false; nothing reads it yet).

## Model
- Rooms: `study_type` open|guided (only open is creatable in S1), `room_format` solo|duo|group,
  `capacity` 1 / 2 / 3–12, `status` active|archived|suspended. Guided adds columns later (plan id and
  version, additive); existing rooms stay valid.
- Members: one row per person per room, `role` host|member, `status` active|left|removed, a per-room
  display name (never the email). The host is a member row.
- Invites: hash-only token (64 hex) and 8-character code; 7 days; one active per room.
- Messages: text, Scripture card (translation, book, chapter, start/end verse, optional note; FK to
  `public.translations`; no verse text), reflection excerpt (plain copy), system notice
  (`host_changed`), tombstone (content wiped, row kept).
- Reactions: amen, heart, pray, thanks, insight; one per person per message.
- Reports, join-attempt counters: see below.

## Ownership (exactly one active host while a room has active members)
Unique partial index (at most one) + deferred constraint trigger (at least one, checked at commit) +
AFTER trigger `study_members_vacated` for succession: when an active host row leaves active status or is
deleted, the room goes to the active member with the earliest `joined_at` (ties: lowest user id) and a
`host_changed` notice is added to the timeline; with nobody left the room is deleted. Leave, removal of a
host row and account deletion (cascade from `auth.users`) all use this one path. Transfer demotes then
promotes inside one transaction. Automatic succession may exceed the 10-owned-rooms limit (avoids
orphaned rooms); create, transfer and unarchive enforce it.

## Account deletion
Cascade removes the membership row (display name, reactions); messages stay with `author_id` NULL;
`host_changed` notices lose their subject; reports lose reporter/target ids. Counter rows use a bare uuid
and are purged after ~3 days of inactivity.
**Dependency (not implemented):** `erase_my_study_messages()` tombstones all of the caller's authored
messages. There is no in-app account-deletion screen yet; the future flow must offer "also erase my
study messages" and call this function BEFORE deleting the account. Until then deleting an account keeps
messages, detached.

## Limits (server-side)
12 per group; 10 active owned rooms and 20 active memberships per person (per-person advisory lock makes
them hold under concurrency); 20 messages/minute; 10 reports/day; 10 new invitations/hour/room.

## Invitations and the throttle
Failures return an `invalid` result (not an exception) so the counter commits. 5 failures per 15 minutes
or 30 per day lock the person (`throttled`, with retry seconds); a shared ceiling of 300 failures/minute
protects against many accounts. Parallel attempts by one person serialise on their counter row.
Hash-only storage protects casual reads; a leaked database dump would allow offline guessing of an
8-character code (about 40 bits) within its 7-day life.

## Moderation (no dashboard)
- Report a message, a member, or the host: `report_study_content` (reporter must be an active member).
  Keeps reason, optional note, a copy of the reported text (or the reference string), no names.
- Hosts, members and the reported person cannot read reports; reporters see only their own (status
  columns). Only `service_role` (Supabase SQL editor or a server job, never a browser) reads everything.
- Review: `select * from study_reports where status = 'open' order by created_at;` then act with
  `study_platform_remove_message(msg)`, `study_platform_set_room_status(room, 'suspended')`, a Supabase
  Auth ban, or room deletion; record it with `study_platform_resolve_report(report, 'actioned'|'dismissed',
  action, note)` (the report row is the action log).
- Retention (PROVISIONAL, owner/legal review before public launch): resolved reports are deleted 90 days
  after resolution by `study_platform_purge_reports()`. Nothing schedules it yet (run by hand or add a
  scheduled job later).

## Guided Study later (S3 notes)
Plans stay static, versioned repo content; a room pins (`plan_id`, `plan_version`). Session completion
must survive leaving a room, so it should be **user-owned**: a `study_plan_progress` table keyed
`(user_id, plan_id, plan_version, session_id)` with an optional `room_id` (SET NULL) for context, not
keyed to membership. Group progress summaries are then derived by reading members' rows for the room's
plan; no "group current session" is stored and no schedule or fixed-date unlock exists. Not built in S1.

## Proposed execution sequence (each step needs separate approval)
1. Owner reviews this report; confirm the Postgres major version of project `shoztcflucpnfenohgcr`
   (needs 15+) from the dashboard.
2. `supabase db push --dry-run` against `shoztcflucpnfenohgcr`; review the single pending file.
3. Apply `20261026000000_study_open_foundation.sql` only. Production shares this database: applying is a
   Production change, but additive and unused while the switch is false.
4. Run `09_study_open_checks.sql` (read-only) and `09b_study_open_behavior_checks.sql` (rolled back);
   run `01_structure_checks.sql`; run the Supabase security advisor.
5. Regenerate `src/integrations/supabase/types.ts`.
6. Build the UI behind `STUDY_TOGETHER_ENABLED` (Preview first); enable only after a two-account manual test.
7. Rollback: switch false and deploy, export data if needed, then run the `.down.sql`.

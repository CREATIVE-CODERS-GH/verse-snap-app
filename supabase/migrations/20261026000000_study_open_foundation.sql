-- Verse Snap: Study Together, Milestone S1 (Open Study foundation).
--
-- NOT YET APPROVED FOR THE LIVE PROJECT. Apply only after explicit approval, and only to the
-- independent project (ref shoztcflucpnfenohgcr). Production and Preview may share that database,
-- so applying this is a Production change. Rollback: supabase/rollbacks/ (same name).
-- Design notes: docs/audit/STUDY_TOGETHER_S1.md.
--
-- What it adds (nothing existing is altered; the only existing object touched is a read-only
-- foreign key from study_messages.ref_translation to public.translations(code)):
--   study_rooms          one private room: study_type (open|guided), room_format (solo|duo|group), capacity
--   study_members        who is in a room; role host|member; status active|left|removed; the host record
--   study_invites        hash-only link token + 8-character code, 7-day expiry, one active per room
--   study_messages       text, Scripture reference cards, reflection excerpts, system notices, tombstones
--   study_reactions      one allowlisted reaction per member per message
--   study_reports        minimal moderation reports (invisible to hosts); platform-only review
--   study_join_attempts  persistent failure counters for invitation joins (no client access)
--
-- Security model
--   * Clients can only READ study tables (RLS). Every change goes through a SECURITY DEFINER function
--     that takes the identity from auth.uid(), never from a parameter. The one exception is
--     reactions, which clients write directly under RLS (own rows, active rooms only).
--   * Invitation secrets are stored as SHA-256 hashes; no client can select them.
--   * Ownership invariant: a room with any active member has exactly one active host. A partial
--     unique index stops two hosts; a deferred constraint trigger stops zero hosts (checked at
--     commit); one AFTER trigger hands the room to a deterministic successor (longest-standing
--     active member, then user id) or deletes the room when the last member goes. It covers leave,
--     removal of a host row, and account deletion (cascade from auth.users) alike.
--   * Account deletion removes the person's membership row (and with it their display name,
--     reactions); their messages stay with author_id NULL ("Former member"). erase_my_study_messages()
--     wipes authored content first when the person asks for it.
--   * Lock order everywhere: per-user advisory lock, then the room row, then member rows.
--   * Requires PostgreSQL 15+ (ON DELETE SET NULL (column list)).
begin;

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------

create table public.study_rooms (
  id uuid not null default gen_random_uuid() primary key,
  name text not null check (name = btrim(name) and char_length(name) between 1 and 60),
  study_type text not null default 'open' check (study_type in ('open', 'guided')),
  room_format text not null check (room_format in ('solo', 'duo', 'group')),
  capacity smallint not null,
  status text not null default 'active' check (status in ('active', 'archived', 'suspended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  constraint study_rooms_capacity_check check (
    (room_format = 'solo' and capacity = 1)
    or (room_format = 'duo' and capacity = 2)
    or (room_format = 'group' and capacity between 3 and 12)
  )
);

create table public.study_members (
  room_id uuid not null references public.study_rooms (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('host', 'member')),
  status text not null default 'active' check (status in ('active', 'left', 'removed')),
  display_name text not null check (display_name = btrim(display_name) and char_length(display_name) between 1 and 40),
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  removed_at timestamptz,
  primary key (room_id, user_id),
  constraint study_members_host_active check (role <> 'host' or status = 'active')
);

-- At most one host per room (the deferred trigger below guarantees at least one).
create unique index study_members_one_host_key on public.study_members (room_id) where role = 'host';
create index study_members_user_active_idx on public.study_members (user_id) where status = 'active';
create index study_members_successor_idx on public.study_members (room_id, joined_at, user_id) where status = 'active';

create table public.study_invites (
  id uuid not null default gen_random_uuid() primary key,
  room_id uuid not null references public.study_rooms (id) on delete cascade,
  token_hash bytea not null unique,
  code_hash bytea not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  revoked_at timestamptz,
  constraint study_invites_expiry_check check (expires_at > created_at)
);

create unique index study_invites_one_active_key on public.study_invites (room_id) where revoked_at is null;

create table public.study_messages (
  id uuid not null default gen_random_uuid() primary key,
  room_id uuid not null references public.study_rooms (id) on delete cascade,
  author_id uuid,
  kind text not null check (kind in ('text', 'scripture', 'reflection_excerpt', 'system')),
  body text,
  -- Scripture card: coordinates only, never verse text.
  ref_translation text references public.translations (code),
  ref_book_id text check (ref_book_id ~ '^[a-z0-9-]{2,30}$'),
  ref_chapter smallint check (ref_chapter between 1 and 150),
  ref_verse_start smallint check (ref_verse_start between 1 and 176),
  ref_verse_end smallint check (ref_verse_end between 1 and 176),
  -- One level of replies: a reply may only point at a non-reply in the same room (composite FK).
  parent_id uuid,
  parent_is_reply boolean not null default false check (not parent_is_reply),
  is_reply boolean generated always as (parent_id is not null) stored,
  -- System notices (kind = 'system'); subject_id is the member the notice is about.
  event text check (event in ('host_changed')),
  subject_id uuid,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  deleted_by text check (deleted_by in ('author', 'host', 'platform')),
  constraint study_messages_id_room_key unique (id, room_id),
  constraint study_messages_id_room_reply_key unique (id, room_id, is_reply),
  -- Deleting a member row detaches (never deletes) what they wrote.
  constraint study_messages_author_fkey foreign key (room_id, author_id)
    references public.study_members (room_id, user_id) on delete set null (author_id),
  constraint study_messages_subject_fkey foreign key (room_id, subject_id)
    references public.study_members (room_id, user_id) on delete set null (subject_id),
  constraint study_messages_parent_fkey foreign key (parent_id, room_id, parent_is_reply)
    references public.study_messages (id, room_id, is_reply) on delete cascade,
  constraint study_messages_ref_range check (
    ref_verse_end >= ref_verse_start and ref_verse_end - ref_verse_start <= 49
  ),
  constraint study_messages_deleted_pair check ((deleted_at is null) = (deleted_by is null)),
  constraint study_messages_system_shape check (
    (kind = 'system') = (event is not null)
    and (kind = 'system' or subject_id is null)
    and (kind <> 'system' or (author_id is null and parent_id is null))
  ),
  constraint study_messages_shape check (coalesce(
    case
      when deleted_at is not null then
        body is null and ref_translation is null and ref_book_id is null and ref_chapter is null
        and ref_verse_start is null and ref_verse_end is null
      when kind = 'text' then
        body is not null and btrim(body) <> '' and char_length(body) <= 2000
        and ref_translation is null and ref_book_id is null and ref_chapter is null
        and ref_verse_start is null and ref_verse_end is null
      when kind = 'reflection_excerpt' then
        body is not null and btrim(body) <> '' and char_length(body) <= 1000
        and ref_translation is null and ref_book_id is null and ref_chapter is null
        and ref_verse_start is null and ref_verse_end is null
      when kind = 'scripture' then
        ref_translation is not null and ref_book_id is not null and ref_chapter is not null
        and ref_verse_start is not null and ref_verse_end is not null
        and (body is null or (btrim(body) <> '' and char_length(body) <= 500))
      when kind = 'system' then
        body is null and ref_translation is null and ref_book_id is null and ref_chapter is null
        and ref_verse_start is null and ref_verse_end is null
    end, false))
);

create index study_messages_room_created_idx on public.study_messages (room_id, created_at, id);
create index study_messages_parent_idx on public.study_messages (parent_id) where parent_id is not null;
create index study_messages_author_created_idx on public.study_messages (author_id, created_at) where author_id is not null;

create table public.study_reactions (
  message_id uuid not null,
  room_id uuid not null,
  user_id uuid not null,
  reaction text not null check (reaction in ('amen', 'heart', 'pray', 'thanks', 'insight')),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id),
  foreign key (message_id, room_id) references public.study_messages (id, room_id) on delete cascade,
  foreign key (room_id, user_id) references public.study_members (room_id, user_id) on delete cascade
);

create index study_reactions_room_user_idx on public.study_reactions (room_id, user_id);

-- Reports keep only what moderation needs: the reason, a copy of the reported text, and ids that
-- are cleared (SET NULL) when an account or room goes away. No names are copied.
create table public.study_reports (
  id uuid not null default gen_random_uuid() primary key,
  reporter_id uuid references auth.users (id) on delete set null,
  room_id uuid references public.study_rooms (id) on delete set null,
  target_type text not null check (target_type in ('message', 'member', 'host')),
  target_message_id uuid references public.study_messages (id) on delete set null,
  target_user_id uuid references auth.users (id) on delete set null,
  target_was_host boolean not null default false,
  reason text not null check (reason in ('harassment', 'hate', 'sexual', 'spam', 'self_harm', 'other')),
  details text check (char_length(details) <= 500),
  snapshot_body text check (char_length(snapshot_body) <= 2000),
  snapshot_ref text check (char_length(snapshot_ref) <= 80),
  status text not null default 'open' check (status in ('open', 'actioned', 'dismissed')),
  action_taken text check (action_taken in
    ('none', 'message_removed', 'member_removed', 'room_suspended', 'room_deleted', 'account_banned')),
  resolution_note text check (char_length(resolution_note) <= 500),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  constraint study_reports_resolved_pair check ((status = 'open') = (resolved_at is null))
);

create unique index study_reports_open_message_key on public.study_reports (reporter_id, target_message_id)
  where status = 'open' and target_type = 'message';
create unique index study_reports_open_member_key on public.study_reports (reporter_id, room_id, target_user_id)
  where status = 'open' and target_type in ('member', 'host');
create index study_reports_status_created_idx on public.study_reports (status, created_at);
create index study_reports_reporter_created_idx on public.study_reports (reporter_id, created_at);

-- Failure counters for invitation joins. One row per 'user:<uuid>', plus one 'global' row that
-- counts failures in the current minute. Counters only: no secrets, no IP addresses.
create table public.study_join_attempts (
  subject text not null primary key check (char_length(subject) between 1 and 64),
  window_start timestamptz not null,
  window_count integer not null default 0 check (window_count >= 0),
  day_start timestamptz not null,
  day_count integer not null default 0 check (day_count >= 0),
  locked_until timestamptz
);

comment on table public.study_rooms is 'Study Together rooms (private). study_type open|guided, room_format solo|duo|group.';
comment on table public.study_members is 'Room membership; the one active host per room is a member row with role host.';
comment on table public.study_invites is 'Hash-only invitation secrets; never selectable by clients.';
comment on table public.study_messages is 'Discussion messages, Scripture cards (references only), system notices and tombstones.';
comment on table public.study_reports is 'Moderation reports; hosts cannot read them. Provisional retention: 90 days after resolution (owner/legal review before public launch).';
comment on table public.study_join_attempts is 'Persistent invitation-join failure counters; no client access.';

-- ---------------------------------------------------------------------------------------------
-- Internal helpers (not callable by API roles)
-- ---------------------------------------------------------------------------------------------

create function public.study_uid()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

-- Serialises one person's room-creating actions so the 10-room and 20-membership limits hold
-- under concurrency. Always taken BEFORE any room lock.
create function public.study_lock_user(p_user uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('study_user:' || p_user::text, 0));
$$;

create function public.study_counts(p_user uuid)
returns table (owned integer, member_of integer)
language sql
stable
security definer
set search_path = ''
as $$
  select (count(*) filter (where m.role = 'host'))::integer, count(*)::integer
    from public.study_members m
    join public.study_rooms r on r.id = m.room_id
   where m.user_id = p_user and m.status = 'active' and r.status = 'active';
$$;

-- Creates the room's single active invite and returns the secrets ONCE (only hashes are stored).
-- Token: two random UUIDs as 64 hex characters. Code: 8 characters from a 32-symbol alphabet
-- (no I or O; digits 0 and 1 left out), built from the random bytes of a UUID (bytes 6 and 8 hold
-- fixed version/variant bits and are skipped).
create function public.study_new_invite(p_room uuid)
returns table (invite_token text, invite_code text, invite_expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_token text;
  v_code text;
  v_bytes bytea;
  v_expires timestamptz;
  v_try integer := 0;
  v_i integer;
begin
  loop
    v_try := v_try + 1;
    v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
    v_bytes := uuid_send(gen_random_uuid());
    v_code := '';
    foreach v_i in array array[0, 1, 2, 3, 4, 5, 7, 9] loop
      v_code := v_code || substr(c_alphabet, (get_byte(v_bytes, v_i) & 31) + 1, 1);
    end loop;
    begin
      insert into public.study_invites (room_id, token_hash, code_hash)
      values (p_room, sha256(convert_to(v_token, 'UTF8')), sha256(convert_to(v_code, 'UTF8')))
      returning expires_at into v_expires;
      exit;
    exception when unique_violation then
      -- A code collision (or, never in practice, a token one): draw again. The one-active-invite
      -- index is a caller bug, so that is not retried.
      if v_try >= 5 or exists (select 1 from public.study_invites where room_id = p_room and revoked_at is null) then
        raise;
      end if;
    end;
  end loop;
  return query select v_token, v_code, v_expires;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- RLS helpers: answer only "is the CALLER ... in this room". SECURITY DEFINER so a policy on
-- study_members can use them without recursing into its own policy.
-- ---------------------------------------------------------------------------------------------

create function public.study_is_member(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.study_members m
      join public.study_rooms r on r.id = m.room_id
     where m.room_id = p_room and m.user_id = (select auth.uid())
       and m.status = 'active' and r.status <> 'suspended');
$$;

create function public.study_is_host(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.study_members m
      join public.study_rooms r on r.id = m.room_id
     where m.room_id = p_room and m.user_id = (select auth.uid())
       and m.role = 'host' and m.status = 'active' and r.status <> 'suspended');
$$;

-- Active member of a room that is writable (status active; archived rooms are read-only).
create function public.study_can_write(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.study_members m
      join public.study_rooms r on r.id = m.room_id
     where m.room_id = p_room and m.user_id = (select auth.uid())
       and m.status = 'active' and r.status = 'active');
$$;

-- ---------------------------------------------------------------------------------------------
-- Ownership: succession, and the commit-time invariant
-- ---------------------------------------------------------------------------------------------

-- Fires when an active HOST row stops being an active host: status moves away from active (leave,
-- removal) or the row is deleted (account deletion cascade). Hands the room to the longest-standing
-- active member (joined_at, then user_id), leaves a visible notice, or deletes the room when no
-- active member remains. A host-to-member demotion that stays active (transfer) is ignored.
-- Promotion is an UPDATE that this trigger ignores, so there is no recursion. Deleting the room
-- cascades to member rows, whose own DELETE events find the room already gone and return.
create function public.study_members_vacated()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_successor uuid;
begin
  if old.role <> 'host' or old.status <> 'active' then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    if new.status = 'active' then
      return null;
    end if;
  end if;

  perform 1 from public.study_rooms where id = old.room_id for no key update;
  if not found then
    return null; -- the room itself is being deleted
  end if;

  select m.user_id into v_successor
    from public.study_members m
   where m.room_id = old.room_id and m.status = 'active' and m.user_id <> old.user_id
   order by m.joined_at, m.user_id
   limit 1
   for update;

  if v_successor is null then
    delete from public.study_rooms where id = old.room_id;
    return null;
  end if;

  update public.study_members set role = 'host' where room_id = old.room_id and user_id = v_successor;
  insert into public.study_messages (room_id, kind, event, subject_id)
  values (old.room_id, 'system', 'host_changed', v_successor);
  return null;
end;
$$;

create trigger study_members_vacated
  after update or delete on public.study_members
  for each row execute function public.study_members_vacated();

-- At COMMIT a room that exists must have at least one active member and exactly one active host.
-- Deferred, so a transaction may pass through intermediate states (transfer demotes then promotes).
create function public.study_assert_room_valid(p_room uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active integer;
  v_hosts integer;
begin
  if not exists (select 1 from public.study_rooms where id = p_room) then
    return;
  end if;
  select count(*) filter (where status = 'active'),
         count(*) filter (where status = 'active' and role = 'host')
    into v_active, v_hosts
    from public.study_members where room_id = p_room;
  if v_active = 0 or v_hosts <> 1 then
    raise exception 'Study room % must have an active member and exactly one active host', p_room
      using errcode = '23514';
  end if;
end;
$$;

create function public.study_members_check_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.study_assert_room_valid(coalesce(new.room_id, old.room_id));
  return null;
end;
$$;

create function public.study_rooms_check_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.study_assert_room_valid(new.id);
  return null;
end;
$$;

create constraint trigger study_members_check
  after insert or update or delete on public.study_members
  deferrable initially deferred
  for each row execute function public.study_members_check_trigger();

create constraint trigger study_rooms_check
  after insert on public.study_rooms
  deferrable initially deferred
  for each row execute function public.study_rooms_check_trigger();

-- ---------------------------------------------------------------------------------------------
-- Operations (identity from auth.uid(); generic errors for anything not yours)
-- ---------------------------------------------------------------------------------------------

create function public.create_study_room(
  p_name text,
  p_study_type text,
  p_room_format text,
  p_capacity integer,
  p_display_name text
)
returns table (new_room_id uuid, invite_token text, invite_code text, invite_expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_display text := btrim(coalesce(p_display_name, ''));
  v_capacity integer;
  v_room uuid;
  v_owned integer;
  v_member_of integer;
begin
  if char_length(v_name) not between 1 and 60 then
    raise exception 'Invalid room name' using errcode = '22023';
  end if;
  if char_length(v_display) not between 1 and 40 then
    raise exception 'Invalid display name' using errcode = '22023';
  end if;
  if p_study_type is distinct from 'open' then
    raise exception 'Only Open Study is available' using errcode = '22023';
  end if;
  v_capacity := case p_room_format
    when 'solo' then 1
    when 'duo' then 2
    when 'group' then coalesce(p_capacity, 12)
  end;
  if v_capacity is null or (p_room_format = 'group' and v_capacity not between 3 and 12)
     or (p_room_format <> 'group' and p_capacity is not null and p_capacity <> v_capacity) then
    raise exception 'Invalid room format or capacity' using errcode = '22023';
  end if;

  perform public.study_lock_user(v_uid);
  select c.owned, c.member_of into v_owned, v_member_of from public.study_counts(v_uid) c;
  if v_owned >= 10 or v_member_of >= 20 then
    raise exception 'Study room limit reached' using errcode = 'P0001';
  end if;

  insert into public.study_rooms (name, study_type, room_format, capacity)
  values (v_name, 'open', p_room_format, v_capacity)
  returning id into v_room;
  insert into public.study_members (room_id, user_id, role, display_name)
  values (v_room, v_uid, 'host', v_display);

  if p_room_format = 'solo' then
    return query select v_room, null::text, null::text, null::timestamptz;
  else
    return query select v_room, i.invite_token, i.invite_code, i.invite_expires_at
      from public.study_new_invite(v_room) i;
  end if;
end;
$$;

-- Joins with a link token (64 hex characters) or an 8-character code. Every failure (unknown,
-- expired, revoked, full, removed, wrong state) gives the same 'invalid' result, and the attempt is
-- counted in a table the caller cannot touch. The function RETURNS instead of raising on failure so
-- that the counter update commits. After 5 failures in 15 minutes (or 30 in a day) the person is
-- locked out, with 'throttled'. A shared per-minute ceiling protects against many accounts.
create function public.join_study_room(p_secret text, p_display_name text)
returns table (outcome text, joined_room_id uuid, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_code_alphabet constant text := '^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$';
  v_uid uuid := public.study_uid();
  v_subject text := 'user:' || public.study_uid()::text;
  v_display text := btrim(coalesce(p_display_name, ''));
  v_now timestamptz := now();
  v_today timestamptz := date_trunc('day', now());
  v_att public.study_join_attempts%rowtype;
  v_global integer;
  v_token text := lower(btrim(coalesce(p_secret, '')));
  v_code text := upper(regexp_replace(coalesce(p_secret, ''), '[\s-]', '', 'g'));
  v_invite public.study_invites%rowtype;
  v_room public.study_rooms%rowtype;
  v_member public.study_members%rowtype;
  v_found boolean := false;
  v_active integer;
  v_member_of integer;
  v_joined uuid;
begin
  if char_length(v_display) not between 1 and 40 then
    raise exception 'Invalid display name' using errcode = '22023';
  end if;

  perform public.study_lock_user(v_uid);
  insert into public.study_join_attempts (subject, window_start, day_start)
  values (v_subject, v_now, v_today)
  on conflict (subject) do nothing;
  select * into v_att from public.study_join_attempts where subject = v_subject for update;

  if random() < 0.01 then
    delete from public.study_join_attempts
     where subject <> 'global' and subject <> v_subject and day_start < v_now - interval '3 days';
  end if;

  if v_att.locked_until is not null and v_att.locked_until > v_now then
    return query select 'throttled'::text, null::uuid, ceil(extract(epoch from v_att.locked_until - v_now))::integer;
    return;
  end if;
  select g.window_count into v_global from public.study_join_attempts g
   where g.subject = 'global' and g.window_start >= date_trunc('minute', v_now);
  if coalesce(v_global, 0) >= 300 then
    return query select 'throttled'::text, null::uuid, 60;
    return;
  end if;

  if v_att.window_start < v_now - interval '15 minutes' then
    v_att.window_count := 0;
    v_att.window_start := v_now;
  end if;
  if v_att.day_start < v_today then
    v_att.day_count := 0;
    v_att.day_start := v_today;
  end if;

  -- Find the invite (token path or code path), then re-check everything under the room lock.
  if v_token ~ '^[0-9a-f]{64}$' then
    select * into v_invite from public.study_invites
     where token_hash = sha256(convert_to(v_token, 'UTF8')) and revoked_at is null and expires_at > v_now;
    v_found := found;
  elsif v_code ~ c_code_alphabet then
    select * into v_invite from public.study_invites
     where code_hash = sha256(convert_to(v_code, 'UTF8')) and revoked_at is null and expires_at > v_now;
    v_found := found;
  end if;

  if v_found then
    select * into v_room from public.study_rooms where id = v_invite.room_id for no key update;
    v_found := found and v_room.status = 'active'
      and exists (select 1 from public.study_invites i
                   where i.id = v_invite.id and i.revoked_at is null and i.expires_at > v_now);
  end if;

  if v_found then
    select * into v_member from public.study_members
     where room_id = v_room.id and user_id = v_uid for update;
    if found and v_member.status = 'active' then
      return query select 'joined'::text, v_room.id, null::integer; -- already in: harmless replay
      return;
    elsif found and v_member.status = 'removed' then
      v_found := false;
    else
      select count(*) into v_active from public.study_members where room_id = v_room.id and status = 'active';
      select c.member_of into v_member_of from public.study_counts(v_uid) c;
      if v_active >= v_room.capacity or v_member_of >= 20 then
        v_found := false;
      else
        insert into public.study_members (room_id, user_id, role, display_name)
        values (v_room.id, v_uid, 'member', v_display)
        on conflict (room_id, user_id) do update
          set status = 'active', role = 'member', display_name = excluded.display_name,
              joined_at = now(), left_at = null, removed_at = null;
        v_joined := v_room.id;
      end if;
    end if;
  end if;

  if v_found then
    return query select 'joined'::text, v_joined, null::integer;
    return;
  end if;

  -- Failure: count it (this function returns normally, so the update commits).
  v_att.window_count := v_att.window_count + 1;
  v_att.day_count := v_att.day_count + 1;
  if v_att.window_count >= 5 then
    v_att.locked_until := v_now + interval '15 minutes';
  end if;
  if v_att.day_count >= 30 then
    v_att.locked_until := greatest(coalesce(v_att.locked_until, v_now), v_att.day_start + interval '1 day');
  end if;
  update public.study_join_attempts
     set window_start = v_att.window_start, window_count = v_att.window_count,
         day_start = v_att.day_start, day_count = v_att.day_count, locked_until = v_att.locked_until
   where subject = v_subject;
  insert into public.study_join_attempts as g (subject, window_start, window_count, day_start, day_count)
  values ('global', date_trunc('minute', v_now), 1, v_today, 1)
  on conflict (subject) do update
    set window_count = case when g.window_start < date_trunc('minute', v_now) then 1 else g.window_count + 1 end,
        window_start = date_trunc('minute', v_now);
  return query select 'invalid'::text, null::uuid, null::integer;
end;
$$;

create function public.leave_study_room(p_room_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_status text;
begin
  select status into v_status from public.study_rooms where id = p_room_id for no key update;
  if not found or v_status = 'suspended'
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  -- A leaving host also stops being host in the same statement; study_members_vacated() then
  -- chooses the successor, or deletes the room when nobody active is left.
  update public.study_members
     set role = 'member', status = 'left', left_at = now()
   where room_id = p_room_id and user_id = v_uid;
  return case when exists (select 1 from public.study_rooms where id = p_room_id) then 'left' else 'room_deleted' end;
end;
$$;

create function public.transfer_study_host(p_room_id uuid, p_new_host uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_status text;
  v_owned integer;
begin
  if p_new_host is null or p_new_host = v_uid
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  perform public.study_lock_user(p_new_host);
  select status into v_status from public.study_rooms where id = p_room_id for no key update;
  if not found or v_status = 'suspended'
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active')
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = p_new_host and role = 'member' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if v_status = 'active' then
    select c.owned into v_owned from public.study_counts(p_new_host) c;
    if v_owned >= 10 then
      raise exception 'That member cannot take on another room' using errcode = 'P0001';
    end if;
  end if;
  -- Demote first, then promote: the one-host index is checked per statement.
  update public.study_members set role = 'member' where room_id = p_room_id and user_id = v_uid;
  update public.study_members set role = 'host' where room_id = p_room_id and user_id = p_new_host;
  insert into public.study_messages (room_id, kind, event, subject_id)
  values (p_room_id, 'system', 'host_changed', p_new_host);
end;
$$;

create function public.remove_study_member(p_room_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
begin
  perform 1 from public.study_rooms where id = p_room_id and status = 'active' for no key update;
  if not found
     or p_user_id is null or p_user_id = v_uid
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  update public.study_members
     set status = 'removed', removed_at = now()
   where room_id = p_room_id and user_id = p_user_id and role = 'member' and status = 'active';
  if not found then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
end;
$$;

-- Explicit host reinstatement: a removed person becomes eligible to join again with a valid invite
-- (it does not add them back by itself).
create function public.reinstate_study_member(p_room_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
begin
  perform 1 from public.study_rooms where id = p_room_id and status = 'active' for no key update;
  if not found
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  update public.study_members
     set status = 'left', left_at = now(), removed_at = null
   where room_id = p_room_id and user_id = p_user_id and status = 'removed';
  if not found then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
end;
$$;

create function public.regenerate_study_invite(p_room_id uuid)
returns table (invite_token text, invite_code text, invite_expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
begin
  perform 1 from public.study_rooms where id = p_room_id and status = 'active' and room_format <> 'solo' for no key update;
  if not found
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if (select count(*) from public.study_invites where room_id = p_room_id and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Too many new invitations; try again later' using errcode = 'P0001';
  end if;
  delete from public.study_invites
   where room_id = p_room_id and created_at < now() - interval '7 days'
     and (revoked_at is not null or expires_at < now());
  update public.study_invites set revoked_at = now() where room_id = p_room_id and revoked_at is null;
  return query select i.invite_token, i.invite_code, i.invite_expires_at from public.study_new_invite(p_room_id) i;
end;
$$;

create function public.revoke_study_invite(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
begin
  perform 1 from public.study_rooms where id = p_room_id and status in ('active', 'archived') for no key update;
  if not found
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  update public.study_invites set revoked_at = now() where room_id = p_room_id and revoked_at is null;
end;
$$;

create function public.archive_study_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_status text;
begin
  select status into v_status from public.study_rooms where id = p_room_id for no key update;
  if not found or v_status = 'suspended'
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if v_status = 'archived' then
    return;
  end if;
  update public.study_rooms set status = 'archived', archived_at = now(), updated_at = now() where id = p_room_id;
  update public.study_invites set revoked_at = now() where room_id = p_room_id and revoked_at is null;
end;
$$;

create function public.unarchive_study_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_status text;
  v_owned integer;
  v_member_of integer;
  v_other uuid;
begin
  perform public.study_lock_user(v_uid);
  select status into v_status from public.study_rooms where id = p_room_id for no key update;
  if not found or v_status = 'suspended'
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if v_status = 'active' then
    return;
  end if;
  select c.owned into v_owned from public.study_counts(v_uid) c;
  if v_owned >= 10 then
    raise exception 'Study room limit reached' using errcode = 'P0001';
  end if;
  for v_other in select user_id from public.study_members where room_id = p_room_id and status = 'active' loop
    select c.member_of into v_member_of from public.study_counts(v_other) c;
    if v_member_of >= 20 then
      raise exception 'A member has reached their study room limit' using errcode = 'P0001';
    end if;
  end loop;
  update public.study_rooms set status = 'active', archived_at = null, updated_at = now() where id = p_room_id;
end;
$$;

-- Host-only, and only when the host is the only active member: other members' contributions are
-- never destroyed this way (archive instead).
create function public.delete_study_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_status text;
begin
  select status into v_status from public.study_rooms where id = p_room_id for update;
  if not found or v_status = 'suspended'
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and role = 'host' and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.study_members where room_id = p_room_id and status = 'active' and user_id <> v_uid) then
    raise exception 'Other members are still in this room; archive it instead' using errcode = 'P0001';
  end if;
  delete from public.study_rooms where id = p_room_id;
end;
$$;

create function public.post_study_message(
  p_room_id uuid,
  p_kind text,
  p_body text default null,
  p_parent_id uuid default null,
  p_ref_translation text default null,
  p_ref_book_id text default null,
  p_ref_chapter integer default null,
  p_ref_verse_start integer default null,
  p_ref_verse_end integer default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_id uuid;
begin
  if p_kind is null or p_kind not in ('text', 'scripture', 'reflection_excerpt') then
    raise exception 'Invalid message kind' using errcode = '22023';
  end if;
  perform 1 from public.study_rooms where id = p_room_id and status = 'active' for share;
  if not found
     or not exists (select 1 from public.study_members
                     where room_id = p_room_id and user_id = v_uid and status = 'active' for share) then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if (select count(*) from public.study_messages
       where author_id = v_uid and created_at > now() - interval '1 minute') >= 20 then
    raise exception 'You are posting too quickly' using errcode = 'P0001';
  end if;
  if p_parent_id is not null
     and not exists (select 1 from public.study_messages
                      where id = p_parent_id and room_id = p_room_id and parent_id is null
                        and deleted_at is null and kind <> 'system') then
    raise exception 'Invalid reply target' using errcode = '22023';
  end if;
  insert into public.study_messages (room_id, author_id, kind, body, parent_id,
                                     ref_translation, ref_book_id, ref_chapter, ref_verse_start, ref_verse_end)
  values (p_room_id, v_uid, p_kind, p_body, p_parent_id,
          p_ref_translation, p_ref_book_id, p_ref_chapter, p_ref_verse_start, p_ref_verse_end)
  returning id into v_id;
  return v_id;
end;
$$;

-- Author only, within 15 minutes of posting, room active, still an active member. Only the text
-- changes (and edited_at); author, room, kind, parent, references and created_at never do.
create function public.edit_study_message(p_message_id uuid, p_body text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_msg public.study_messages%rowtype;
  v_body text;
begin
  select * into v_msg from public.study_messages where id = p_message_id for update;
  if not found or v_msg.author_id is distinct from v_uid or v_msg.deleted_at is not null
     or v_msg.kind not in ('text', 'scripture', 'reflection_excerpt')
     or not exists (select 1 from public.study_rooms where id = v_msg.room_id and status = 'active')
     or not exists (select 1 from public.study_members
                     where room_id = v_msg.room_id and user_id = v_uid and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if now() > v_msg.created_at + interval '15 minutes' then
    raise exception 'The 15-minute edit window has closed' using errcode = 'P0001';
  end if;
  v_body := case when v_msg.kind = 'scripture' and btrim(coalesce(p_body, '')) = '' then null else p_body end;
  update public.study_messages set body = v_body, edited_at = now() where id = p_message_id;
end;
$$;

-- Tombstone: wipes the content, keeps the row so replies keep their place. The author can delete
-- their own; the host can remove anyone's (not system notices). Idempotent.
create function public.delete_study_message(p_message_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_msg public.study_messages%rowtype;
  v_is_author boolean;
  v_is_host boolean;
begin
  select * into v_msg from public.study_messages where id = p_message_id for update;
  if not found or v_msg.kind = 'system'
     or not exists (select 1 from public.study_rooms where id = v_msg.room_id and status = 'active') then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  select (m.user_id = v_msg.author_id), (m.role = 'host') into v_is_author, v_is_host
    from public.study_members m
   where m.room_id = v_msg.room_id and m.user_id = v_uid and m.status = 'active';
  if not found or not (v_is_author or v_is_host) then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if v_msg.deleted_at is not null then
    return;
  end if;
  update public.study_messages
     set body = null, ref_translation = null, ref_book_id = null, ref_chapter = null,
         ref_verse_start = null, ref_verse_end = null,
         deleted_at = now(), deleted_by = case when v_is_author then 'author' else 'host' end
   where id = p_message_id;
  delete from public.study_reactions where message_id = p_message_id;
end;
$$;

-- The safe path for "remove what I wrote" (used before an account is deleted, or any time): wipes
-- the signed-in person's own messages in every room, whatever its status, and their reactions.
-- Structure is kept (tombstones). The future account-deletion flow must call this first when the
-- person chooses to erase their messages.
create function public.erase_my_study_messages()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_count integer;
begin
  update public.study_messages
     set body = null, ref_translation = null, ref_book_id = null, ref_chapter = null,
         ref_verse_start = null, ref_verse_end = null, deleted_at = now(), deleted_by = 'author'
   where author_id = v_uid and deleted_at is null and kind <> 'system';
  get diagnostics v_count = row_count;
  delete from public.study_reactions where user_id = v_uid;
  return v_count;
end;
$$;

create function public.report_study_content(
  p_room_id uuid,
  p_target_type text,
  p_target_id uuid,
  p_reason text,
  p_details text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := public.study_uid();
  v_msg public.study_messages%rowtype;
  v_target uuid;
  v_body text;
  v_ref text;
  v_id uuid;
begin
  if p_target_type is null or p_target_type not in ('message', 'member', 'host')
     or p_reason is null or p_reason not in ('harassment', 'hate', 'sexual', 'spam', 'self_harm', 'other')
     or char_length(coalesce(p_details, '')) > 500 then
    raise exception 'Invalid report' using errcode = '22023';
  end if;
  if not exists (select 1 from public.study_members m join public.study_rooms r on r.id = m.room_id
                  where m.room_id = p_room_id and m.user_id = v_uid and m.status = 'active'
                    and r.status in ('active', 'archived')) then
    raise exception 'Not found or not allowed' using errcode = 'P0001';
  end if;
  if (select count(*) from public.study_reports where reporter_id = v_uid and created_at > now() - interval '1 day') >= 10 then
    raise exception 'Report limit reached; try again later' using errcode = 'P0001';
  end if;

  if p_target_type = 'message' then
    select * into v_msg from public.study_messages
     where id = p_target_id and room_id = p_room_id and deleted_at is null and kind <> 'system';
    if not found or v_msg.author_id is not distinct from v_uid then
      raise exception 'Not found or not allowed' using errcode = 'P0001';
    end if;
    v_target := v_msg.author_id;
    v_body := v_msg.body;
    if v_msg.ref_translation is not null then
      v_ref := v_msg.ref_translation || ' ' || v_msg.ref_book_id || ' ' || v_msg.ref_chapter || ':' || v_msg.ref_verse_start
               || case when v_msg.ref_verse_end <> v_msg.ref_verse_start then '-' || v_msg.ref_verse_end else '' end;
    end if;
  elsif p_target_type = 'host' then
    select user_id into v_target from public.study_members
     where room_id = p_room_id and role = 'host' and status = 'active';
    if v_target is null or v_target = v_uid then
      raise exception 'Not found or not allowed' using errcode = 'P0001';
    end if;
  else
    select user_id into v_target from public.study_members
     where room_id = p_room_id and user_id = p_target_id and status = 'active';
    if v_target is null or v_target = v_uid then
      raise exception 'Not found or not allowed' using errcode = 'P0001';
    end if;
  end if;

  insert into public.study_reports (reporter_id, room_id, target_type, target_message_id, target_user_id,
                                    target_was_host, reason, details, snapshot_body, snapshot_ref)
  values (v_uid, p_room_id, p_target_type, case when p_target_type = 'message' then p_target_id end, v_target,
          exists (select 1 from public.study_members where room_id = p_room_id and user_id = v_target and role = 'host'),
          p_reason, nullif(btrim(coalesce(p_details, '')), ''), v_body, v_ref)
  on conflict do nothing
  returning id into v_id;
  if v_id is null then -- an identical open report already exists: return it
    select id into v_id from public.study_reports
     where reporter_id = v_uid and status = 'open' and target_type = p_target_type
       and ((p_target_type = 'message' and target_message_id = p_target_id)
         or (p_target_type <> 'message' and room_id = p_room_id and target_user_id = v_target))
     limit 1;
  end if;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Platform review path (service_role only: server side or the Supabase SQL editor, never a browser)
-- ---------------------------------------------------------------------------------------------

create function public.study_platform_set_room_status(p_room_id uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('active', 'archived', 'suspended') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  update public.study_rooms
     set status = p_status, updated_at = now(),
         archived_at = case when p_status = 'archived' then coalesce(archived_at, now()) else null end
   where id = p_room_id;
  if not found then
    raise exception 'Room not found' using errcode = 'P0002';
  end if;
  if p_status <> 'active' then
    update public.study_invites set revoked_at = now() where room_id = p_room_id and revoked_at is null;
  end if;
end;
$$;

create function public.study_platform_remove_message(p_message_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.study_messages
     set body = null, ref_translation = null, ref_book_id = null, ref_chapter = null,
         ref_verse_start = null, ref_verse_end = null, deleted_at = now(), deleted_by = 'platform'
   where id = p_message_id and deleted_at is null and kind <> 'system';
  delete from public.study_reactions where message_id = p_message_id;
end;
$$;

create function public.study_platform_resolve_report(
  p_report_id uuid, p_status text, p_action text, p_note text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('actioned', 'dismissed')
     or p_action not in ('none', 'message_removed', 'member_removed', 'room_suspended', 'room_deleted', 'account_banned')
     or char_length(coalesce(p_note, '')) > 500 then
    raise exception 'Invalid resolution' using errcode = '22023';
  end if;
  update public.study_reports
     set status = p_status, action_taken = p_action, resolution_note = nullif(btrim(coalesce(p_note, '')), ''),
         resolved_at = now()
   where id = p_report_id and status = 'open';
  if not found then
    raise exception 'Open report not found' using errcode = 'P0002';
  end if;
end;
$$;

-- Provisional retention: resolved reports are deleted 90 days after resolution (owner/legal review
-- before public launch). Nothing schedules this yet; run it by hand or from a scheduled job.
create function public.study_platform_purge_reports(p_days integer default 90)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_days is null or p_days < 30 then
    raise exception 'Retention must be at least 30 days' using errcode = '22023';
  end if;
  delete from public.study_reports where resolved_at < now() - make_interval(days => p_days);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- RLS and grants (deny by default)
-- ---------------------------------------------------------------------------------------------

alter table public.study_rooms enable row level security;
alter table public.study_members enable row level security;
alter table public.study_invites enable row level security;
alter table public.study_messages enable row level security;
alter table public.study_reactions enable row level security;
alter table public.study_reports enable row level security;
alter table public.study_join_attempts enable row level security;
-- study_join_attempts: deliberately no policy and no grant.

create policy "Members can read their rooms" on public.study_rooms
  for select to authenticated using (public.study_is_member(id));

create policy "Members can read room members" on public.study_members
  for select to authenticated using (public.study_is_member(room_id));

create policy "Hosts can read invitation metadata" on public.study_invites
  for select to authenticated using (public.study_is_host(room_id));

create policy "Members can read room messages" on public.study_messages
  for select to authenticated using (public.study_is_member(room_id));

create policy "Members can read room reactions" on public.study_reactions
  for select to authenticated using (public.study_is_member(room_id));

create policy "Members can add their own reactions" on public.study_reactions
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and public.study_can_write(room_id)
    and exists (select 1 from public.study_messages m
                 where m.id = study_reactions.message_id and m.room_id = study_reactions.room_id
                   and m.deleted_at is null and m.kind <> 'system')
  );

create policy "Members can change their own reactions" on public.study_reactions
  for update to authenticated
  using (user_id = (select auth.uid()) and public.study_can_write(room_id))
  with check (user_id = (select auth.uid()) and public.study_can_write(room_id));

create policy "Members can remove their own reactions" on public.study_reactions
  for delete to authenticated
  using (user_id = (select auth.uid()) and public.study_can_write(room_id));

create policy "Reporters can read their own reports" on public.study_reports
  for select to authenticated using (reporter_id = (select auth.uid()));

revoke all on public.study_rooms, public.study_members, public.study_invites, public.study_messages,
  public.study_reactions, public.study_reports, public.study_join_attempts from public, anon, authenticated;

grant select on public.study_rooms, public.study_members, public.study_messages to authenticated;
grant select (id, room_id, expires_at, revoked_at, created_at) on public.study_invites to authenticated;
grant select on public.study_reactions to authenticated;
grant insert (message_id, room_id, user_id, reaction), delete on public.study_reactions to authenticated;
grant update (reaction) on public.study_reactions to authenticated;
grant select (id, target_type, reason, status, created_at) on public.study_reports to authenticated;
grant all on public.study_rooms, public.study_members, public.study_invites, public.study_messages,
  public.study_reactions, public.study_reports, public.study_join_attempts to service_role;

-- Function privileges: nothing is callable unless granted here (PUBLIC would otherwise be allowed).
revoke execute on function
  public.study_uid(), public.study_lock_user(uuid), public.study_counts(uuid), public.study_new_invite(uuid),
  public.study_is_member(uuid), public.study_is_host(uuid), public.study_can_write(uuid),
  public.study_members_vacated(), public.study_assert_room_valid(uuid), public.study_members_check_trigger(),
  public.study_rooms_check_trigger(),
  public.create_study_room(text, text, text, integer, text), public.join_study_room(text, text),
  public.leave_study_room(uuid), public.transfer_study_host(uuid, uuid), public.remove_study_member(uuid, uuid),
  public.reinstate_study_member(uuid, uuid), public.regenerate_study_invite(uuid), public.revoke_study_invite(uuid),
  public.archive_study_room(uuid), public.unarchive_study_room(uuid), public.delete_study_room(uuid),
  public.post_study_message(uuid, text, text, uuid, text, text, integer, integer, integer),
  public.edit_study_message(uuid, text), public.delete_study_message(uuid), public.erase_my_study_messages(),
  public.report_study_content(uuid, text, uuid, text, text),
  public.study_platform_set_room_status(uuid, text), public.study_platform_remove_message(uuid),
  public.study_platform_resolve_report(uuid, text, text, text), public.study_platform_purge_reports(integer)
  from public, anon, authenticated;

grant execute on function
  public.study_is_member(uuid), public.study_is_host(uuid), public.study_can_write(uuid),
  public.create_study_room(text, text, text, integer, text), public.join_study_room(text, text),
  public.leave_study_room(uuid), public.transfer_study_host(uuid, uuid), public.remove_study_member(uuid, uuid),
  public.reinstate_study_member(uuid, uuid), public.regenerate_study_invite(uuid), public.revoke_study_invite(uuid),
  public.archive_study_room(uuid), public.unarchive_study_room(uuid), public.delete_study_room(uuid),
  public.post_study_message(uuid, text, text, uuid, text, text, integer, integer, integer),
  public.edit_study_message(uuid, text), public.delete_study_message(uuid), public.erase_my_study_messages(),
  public.report_study_content(uuid, text, uuid, text, text)
  to authenticated;

grant execute on function
  public.study_platform_set_room_status(uuid, text), public.study_platform_remove_message(uuid),
  public.study_platform_resolve_report(uuid, text, text, text), public.study_platform_purge_reports(integer)
  to service_role;

commit;

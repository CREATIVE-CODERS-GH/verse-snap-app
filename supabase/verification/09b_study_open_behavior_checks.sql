-- Verse Snap: STUDY TOGETHER (OPEN STUDY) BEHAVIOUR CHECKS  (leaves NOTHING behind)
--
-- DEV PROJECT ONLY (ref shoztcflucpnfenohgcr), after 20261026000000_study_open_foundation and 09.
--
-- Every test runs inside one PL/pgSQL block that is rolled back at the end (a deliberate
-- exception), so the disposable accounts and all their rows never persist. Accounts use random
-- ids and .invalid emails. The failure counters are rolled back too; their persistence, the
-- concurrency tests and the account-deletion cascade are covered on a local database by
-- scripts/db/study-migration-test.mjs.
-- Read the last row: "OVERALL: all tests pass" = true -> success.

create or replace function pg_temp.vs_as(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  set local role authenticated;
  if auth.uid() is distinct from p_user or current_user <> 'authenticated' then
    raise exception 'role/JWT simulation not in effect';
  end if;
end $$;

create or replace function pg_temp.vs_study_checks()
returns table (step bigint, test text, passed boolean, detail text)
language plpgsql
as $fn$
declare
  a uuid := gen_random_uuid();  -- host
  b uuid := gen_random_uuid();  -- member
  c uuid := gen_random_uuid();  -- outsider
  d uuid := gen_random_uuid();  -- late member
  res jsonb := '[]'::jsonb;
  rooms_before bigint;
  room uuid;
  token text;
  code text;
  msg uuid;
  outcome text;
  n int;
  ok boolean;
begin
  if exists (select 1 from auth.users where id in (a, b, c, d)) then
    return query select 1::bigint, 'pre-flight: a test id is already in use', false, 'Refusing to run.'::text;
    return;
  end if;
  select count(*) into rooms_before from public.study_rooms;

  begin
    insert into auth.users (id, aud, role, email, raw_user_meta_data) values
      (a, 'authenticated', 'authenticated', a || '@example.invalid', '{}'),
      (b, 'authenticated', 'authenticated', b || '@example.invalid', '{}'),
      (c, 'authenticated', 'authenticated', c || '@example.invalid', '{}'),
      (d, 'authenticated', 'authenticated', d || '@example.invalid', '{}');

    -- 1. create a group room: host membership and invitation come with it ---------------------
    begin
      perform pg_temp.vs_as(a);
      select r.new_room_id, r.invite_token, r.invite_code into room, token, code
        from public.create_study_room('Verify room', 'open', 'group', 3, 'Host') r;
      reset role;
      select count(*) into n from public.study_members where room_id = room and role = 'host' and status = 'active' and user_id = a;
      res := res || jsonb_build_object('test', 'create_study_room: one active host and an invitation',
        'passed', n = 1 and length(token) = 64 and length(code) = 8);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'create_study_room: one active host and an invitation', 'passed', false, 'detail', sqlerrm);
    end;

    -- 2. guided study is not available in S1 ----------------------------------------------------
    begin
      perform pg_temp.vs_as(a);
      perform public.create_study_room('Guided', 'guided', 'group', 3, 'Host');
      reset role;
      res := res || jsonb_build_object('test', 'guided study refused in S1', 'passed', false);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'guided study refused in S1', 'passed', sqlerrm like '%Only Open Study%', 'detail', sqlerrm);
    end;

    -- 3. join: wrong code is generic invalid; the right code joins; secrets unreadable ----------
    begin
      perform pg_temp.vs_as(b);
      select j.outcome into outcome from public.join_study_room('ZZZZ2222', 'Bee') j;
      ok := outcome = 'invalid';
      select j.outcome into outcome from public.join_study_room(code, 'Bee') j;
      ok := ok and outcome = 'joined';
      begin
        perform token_hash from public.study_invites;
        ok := false;
      exception when insufficient_privilege then null;
      end;
      reset role;
      res := res || jsonb_build_object('test', 'join: wrong code invalid, right code joins, hashes unreadable by clients', 'passed', ok);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'join: wrong code invalid, right code joins, hashes unreadable by clients', 'passed', false, 'detail', sqlerrm);
    end;

    -- 4. messages: member posts, outsider sees nothing and cannot post --------------------------
    begin
      perform pg_temp.vs_as(b);
      msg := public.post_study_message(room, 'text', 'Hello from the verification', null, null, null, null, null, null);
      reset role;
      perform pg_temp.vs_as(c);
      select count(*) into n from public.study_messages where room_id = room;
      ok := n = 0;
      begin
        perform public.post_study_message(room, 'text', 'intruder', null, null, null, null, null, null);
        ok := false;
      exception when sqlstate 'P0001' then null;
      end;
      reset role;
      res := res || jsonb_build_object('test', 'messages: member posts; outsider cannot read or post', 'passed', ok);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'messages: member posts; outsider cannot read or post', 'passed', false, 'detail', sqlerrm);
    end;

    -- 5. edit: author yes, host no; tombstone wipes text ----------------------------------------
    begin
      perform pg_temp.vs_as(b);
      perform public.edit_study_message(msg, 'Edited');
      reset role;
      perform pg_temp.vs_as(a);
      ok := true;
      begin
        perform public.edit_study_message(msg, 'host edit');
        ok := false;
      exception when sqlstate 'P0001' then null;
      end;
      perform public.delete_study_message(msg);
      reset role;
      select count(*) into n from public.study_messages where id = msg and body is null and deleted_by = 'host';
      res := res || jsonb_build_object('test', 'edit: author only; host removal leaves a tombstone', 'passed', ok and n = 1);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'edit: author only; host removal leaves a tombstone', 'passed', false, 'detail', sqlerrm);
    end;

    -- 6. reports are invisible to the host ------------------------------------------------------
    begin
      perform pg_temp.vs_as(b);
      perform public.report_study_content(room, 'host', null, 'other', 'verification');
      select count(*) into n from public.study_reports;
      ok := n = 1;
      reset role;
      perform pg_temp.vs_as(a);
      select count(*) into n from public.study_reports;
      ok := ok and n = 0;
      reset role;
      res := res || jsonb_build_object('test', 'reporting the host works and the host cannot see the report', 'passed', ok);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'reporting the host works and the host cannot see the report', 'passed', false, 'detail', sqlerrm);
    end;

    -- 7. removal: removed member loses access and cannot rejoin ---------------------------------
    begin
      perform pg_temp.vs_as(a);
      perform public.remove_study_member(room, b);
      reset role;
      perform pg_temp.vs_as(b);
      select count(*) into n from public.study_rooms where id = room;
      ok := n = 0;
      select j.outcome into outcome from public.join_study_room(code, 'Bee') j;
      ok := ok and outcome = 'invalid';
      reset role;
      res := res || jsonb_build_object('test', 'removed member loses access and cannot rejoin', 'passed', ok);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'removed member loses access and cannot rejoin', 'passed', false, 'detail', sqlerrm);
    end;

    -- 8. succession: host leaves, the other member becomes host; last one out deletes the room --
    begin
      perform pg_temp.vs_as(d);
      perform j.outcome from public.join_study_room(code, 'Dee') j;
      reset role;
      perform pg_temp.vs_as(a);
      perform public.leave_study_room(room);
      reset role;
      select count(*) into n from public.study_members where room_id = room and user_id = d and role = 'host' and status = 'active';
      ok := n = 1;
      perform pg_temp.vs_as(d);
      perform public.leave_study_room(room);
      reset role;
      select count(*) into n from public.study_rooms where id = room;
      res := res || jsonb_build_object('test', 'host leaving promotes the other member; last member leaving deletes the room',
        'passed', ok and n = 0);
    exception when others then
      reset role;
      res := res || jsonb_build_object('test', 'host leaving promotes the other member; last member leaving deletes the room', 'passed', false, 'detail', sqlerrm);
    end;

    -- 9. nothing else changed -------------------------------------------------------------------
    select count(*) into n from public.study_rooms;
    res := res || jsonb_build_object('test', 'no other room was changed', 'passed', n = rooms_before);

    raise exception 'vs_rollback';  -- undo everything above, keep the results
  exception when others then
    reset role;
    if sqlerrm <> 'vs_rollback' then
      res := res || jsonb_build_object('test', 'unexpected error (everything was rolled back)', 'passed', false, 'detail', sqlerrm);
    end if;
  end;

  return query
    select t.ord, t.e ->> 'test', (t.e ->> 'passed')::boolean, t.e ->> 'detail'
    from jsonb_array_elements(res) with ordinality as t(e, ord)
    union all
    select 999::bigint, 'OVERALL: all tests pass',
           coalesce(bool_and((e ->> 'passed')::boolean), false) and count(*) = 9
           and not exists (select 1 from auth.users where id in (a, b, c, d)),
           'test accounts present afterwards: ' || exists (select 1 from auth.users where id in (a, b, c, d))
    from jsonb_array_elements(res) as e
    order by 1;
end
$fn$;

select * from pg_temp.vs_study_checks();

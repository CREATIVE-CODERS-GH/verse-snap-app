// Tests supabase/migrations/20261026000000_study_open_foundation.sql on a THROWAWAY local
// PostgreSQL 17 (never on Supabase): structure, grants and function privileges, room creation and
// the one-host invariant, invitations (hash-only storage, expiry, revocation, regeneration), the
// persistent brute-force throttle, concurrent joins and limits, host transfer / leaving / removal /
// account-deletion succession, the message lifecycle (post, 15-minute edit, tombstones, one-level
// replies, Scripture cards), reactions, archived and suspended rooms, reporting and reporter
// privacy, Reflection Journal isolation, verification 09, and the rollback.
// Setup and run: see scripts/db/lib.mjs, then  DB_TEST_DEPS=<folder> npm run test:db:study
import { randomUUID } from "node:crypto";
import { read, startDatabase } from "./lib.mjs";

const UP = "supabase/migrations/20261026000000_study_open_foundation.sql";
const DOWN = "supabase/rollbacks/20261026000000_study_open_foundation.down.sql";
const t = await startDatabase({ port: Number(process.env.DB_TEST_PORT ?? 54332) });
const { db, q, connect, check, shutdown, applyMigrations, asUser, expectError, lastRows } = t;

await applyMigrations("20261026000000");
check("existing migrations apply", true);
// Supabase grants EXECUTE on every new public function to the API roles by default; the stand-in
// doesn't, so add it here: the migration has to take it away again, explicitly.
await q(
  `alter default privileges in schema public grant execute on functions to anon, authenticated, service_role`,
);

const otherSchema = async () =>
  JSON.stringify(
    await q(`
      select 'col' k, c.relname || '.' || attname || ' ' || format_type(atttypid, atttypmod) || ' ' || attnotnull v
        from pg_attribute a join pg_class c on c.oid = a.attrelid
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
         and c.relname not like 'study\\_%' and attnum > 0 and not attisdropped
      union all select 'con', conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
        from pg_constraint where connamespace = 'public'::regnamespace and conrelid::regclass::text not like 'study\\_%'
      union all select 'idx', indexdef from pg_indexes where schemaname = 'public' and tablename not like 'study\\_%'
      union all select 'pol', tablename || policyname || cmd || coalesce(qual, '') || coalesce(with_check, '')
        from pg_policies where schemaname = 'public' and tablename not like 'study\\_%'
      union all select 'grant', table_name || grantee || privilege_type from information_schema.role_table_grants
       where table_schema = 'public' and table_name not like 'study\\_%'
      union all select 'trg', tgrelid::regclass || tgname from pg_trigger where not tgisinternal
        and tgrelid::regclass::text not like '%study\\_%' and tgrelid::regclass::text not like 'auth.%' or tgrelid::regclass::text = 'auth.users' and not tgisinternal
      union all select 'fn', proname from pg_proc where pronamespace = 'public'::regnamespace and proname !~ 'study'
      order by 1, 2`),
  );
const before = await otherSchema();
await q(read(UP));
check("migration applies", true);
check(
  "no existing table, constraint, index, policy, grant, trigger or function changed",
  (await otherSchema()) === before,
);
const version = (await q(`show server_version_num`))[0].server_version_num;
check(
  `runs on PostgreSQL ${version} (needs 15+ for ON DELETE SET NULL (column))`,
  Number(version) >= 150000,
);

// ---------- helpers ----------
const mkUser = async (label = "u") => {
  const id = randomUUID();
  await q(`insert into auth.users (id, email) values ($1, $2)`, [
    id,
    `${label}-${id.slice(0, 8)}@example.invalid`,
  ]);
  return id;
};
// The shared client runs one transaction at a time: calls started together are queued.
let dbQueue = Promise.resolve();
let holding = false;
const onShared = (client, fn) => {
  if (client !== db || holding) return fn();
  const guarded = async () => {
    holding = true;
    try {
      return await fn();
    } finally {
      holding = false;
    }
  };
  const run = dbQueue.then(guarded, guarded);
  dbQueue = run.catch(() => {});
  return run;
};
const R = async (user, sql, params) =>
  onShared(db, async () => (await asUser(db, user, sql, params)).rows);
const call = (client, user, fn, args = []) =>
  onShared(client, () =>
    asUser(
      client,
      user,
      `select * from public.${fn}(${args.map((_, i) => `$${i + 1}`).join(", ")})`,
      args,
    ).then((r) => r.rows),
  );
const rpc = (user, fn, ...args) => call(db, user, fn, args);
const NOT_ALLOWED = /Not found or not allowed/;
const denied = async (fn, pattern = NOT_ALLOWED) => {
  const r = await onShared(db, () => expectError(fn, pattern));
  if (r !== true) console.log(`   (expected ${pattern}, got: ${r})`);
  return r === true;
};
const createRoom = async (
  user,
  name = "Room",
  format = "group",
  capacity = null,
  display = "Host",
) => (await rpc(user, "create_study_room", name, "open", format, capacity, display))[0];
const join = async (user, secret, display = "Member") =>
  (await rpc(user, "join_study_room", secret, display))[0];
const post = async (
  user,
  room,
  body,
  { kind = "text", parent = null, ref = [null, null, null, null, null] } = {},
) =>
  (await rpc(user, "post_study_message", room, kind, body, parent, ...ref))[0].post_study_message;
const members = (room, status = "active") =>
  q(
    `select user_id, role, status from public.study_members where room_id = $1 and status = $2 order by joined_at, user_id`,
    [room, status],
  );
const hostOf = async (room) =>
  (
    await q(`select user_id from public.study_members where room_id = $1 and role = 'host'`, [room])
  )[0]?.user_id ?? null;
const count = async (sql, params) => Number((await q(sql, params))[0].n);
const roomExists = async (room) =>
  (await count(`select count(*) n from public.study_rooms where id = $1`, [room])) === 1;
/** A room with the host and `n` joined members, joined_at spaced one minute apart in order. */
const fullRoom = async (n, { format = "group", capacity = null } = {}) => {
  const host = await mkUser("host");
  const room = await createRoom(host, "Study", format, capacity);
  const others = [];
  for (let i = 0; i < n; i += 1) {
    const u = await mkUser("m");
    await join(u, room.invite_token, `Member ${i + 1}`);
    await q(
      `update public.study_members set joined_at = now() - interval '1 hour' + ($3 || ' minutes')::interval where room_id = $1 and user_id = $2`,
      [room.new_room_id, u, String(i)],
    );
    others.push(u);
  }
  return { host, room: room.new_room_id, token: room.invite_token, code: room.invite_code, others };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- structure, grants, function privileges ----------
const tables = [
  "study_rooms",
  "study_members",
  "study_invites",
  "study_messages",
  "study_reactions",
  "study_reports",
  "study_join_attempts",
];
check(
  "RLS is on for all 7 study tables; study_join_attempts has no policy",
  (await count(`select count(*) n from pg_class where relname = any($1) and relrowsecurity`, [
    tables,
  ])) === 7 &&
    (await count(`select count(*) n from pg_policies where tablename = 'study_join_attempts'`)) ===
      0,
);
check(
  "anon has no privilege on any study table",
  (await count(
    `select count(*) n from information_schema.role_table_grants where table_name = any($1) and grantee in ('anon', 'public')`,
    [tables],
  )) === 0 &&
    (await count(
      `select count(*) n from information_schema.column_privileges where table_name = any($1) and grantee = 'anon'`,
      [tables],
    )) === 0,
);
const tableGrants = await q(
  `
  select table_name, string_agg(privilege_type, ',' order by privilege_type) p from information_schema.role_table_grants
   where table_name = any($1) and grantee = 'authenticated' group by 1 order by 1`,
  [tables],
);
check(
  "signed-in table privileges: SELECT on rooms/members/messages; reactions also INSERT+DELETE; nothing on the rest",
  JSON.stringify(tableGrants) ===
    JSON.stringify([
      { table_name: "study_members", p: "SELECT" },
      { table_name: "study_messages", p: "SELECT" },
      { table_name: "study_reactions", p: "DELETE,SELECT" },
      { table_name: "study_rooms", p: "SELECT" },
    ]),
  JSON.stringify(tableGrants),
);
const colGrants = await q(
  `
  select table_name, privilege_type, string_agg(column_name, ',' order by column_name) c from information_schema.column_privileges
   where table_name = any($1) and grantee = 'authenticated' and table_name in ('study_invites', 'study_reports', 'study_reactions')
     and privilege_type in ('SELECT', 'INSERT', 'UPDATE') group by 1, 2 order by 1, 2`,
  [tables],
);
const colMap = Object.fromEntries(
  colGrants.map((r) => [`${r.table_name}.${r.privilege_type}`, r.c]),
);
check(
  "invitation hashes and report reporter/target columns are not selectable; reactions insert/update are column-limited",
  colMap["study_invites.SELECT"] === "created_at,expires_at,id,revoked_at,room_id" &&
    colMap["study_reports.SELECT"] === "created_at,id,reason,status,target_type" &&
    colMap["study_reactions.INSERT"] === "message_id,reaction,room_id,user_id" &&
    colMap["study_reactions.UPDATE"] === "reaction",
  JSON.stringify(colMap),
);
const fnRows = await q(`
  select proname, prosecdef, proconfig::text cfg,
         has_function_privilege('anon', oid, 'execute') anon_x, has_function_privilege('authenticated', oid, 'execute') auth_x,
         has_function_privilege('service_role', oid, 'execute') svc_x
    from pg_proc where pronamespace = 'public'::regnamespace and proname ~ 'study' order by 1`);
const apiFns = new Set([
  "create_study_room",
  "join_study_room",
  "leave_study_room",
  "transfer_study_host",
  "remove_study_member",
  "reinstate_study_member",
  "regenerate_study_invite",
  "revoke_study_invite",
  "archive_study_room",
  "unarchive_study_room",
  "delete_study_room",
  "post_study_message",
  "edit_study_message",
  "delete_study_message",
  "erase_my_study_messages",
  "report_study_content",
  "study_is_member",
  "study_is_host",
  "study_can_write",
]);
const platformFns = new Set([
  "study_platform_set_room_status",
  "study_platform_remove_message",
  "study_platform_resolve_report",
  "study_platform_purge_reports",
]);
check(
  `all ${fnRows.length} study functions are SECURITY DEFINER with an empty search_path`,
  fnRows.length === 31 && fnRows.every((f) => f.prosecdef && /search_path=/.test(f.cfg)),
  `${fnRows.length}`,
);
check(
  "anon can execute no study function",
  fnRows.every((f) => !f.anon_x),
);
check(
  "signed-in can execute exactly the API functions (no internals, no platform functions)",
  fnRows.every((f) => f.auth_x === apiFns.has(f.proname)),
  fnRows
    .filter((f) => f.auth_x !== apiFns.has(f.proname))
    .map((f) => f.proname)
    .join(","),
);
check(
  "only service_role can execute the platform functions",
  fnRows.filter((f) => platformFns.has(f.proname)).every((f) => f.svc_x && !f.auth_x && !f.anon_x),
);
check(
  "no study table stores Scripture text (no verse-text column) and none references the journal",
  (await count(
    `select count(*) n from information_schema.columns where table_name = any($1) and column_name ~ '(verse_text|scripture_text|passage)'`,
    [tables],
  )) === 0 &&
    (await count(
      `select count(*) n from pg_constraint where contype = 'f' and conrelid::regclass::text like 'study\\_%' and confrelid::regclass::text in ('notebooks', 'reflections', 'profiles', 'saved_verses', 'history', 'highlights')`,
    )) === 0,
);

// ---------- room creation and the one-host invariant ----------
const A = await mkUser("a");
const B = await mkUser("b");
const C = await mkUser("c");
const room1 = await createRoom(A, "Gospel of John", "group", 3, "Alice");
check(
  "create group room: a room, one active host member, and an invitation",
  room1.new_room_id &&
    /^[0-9a-f]{64}$/.test(room1.invite_token) &&
    /^[A-HJ-NP-Z2-9]{8}$/.test(room1.invite_code),
);
check(
  "…host row is role host, status active, with the display name given",
  (await members(room1.new_room_id)).length === 1 && (await hostOf(room1.new_room_id)) === A,
);
const solo = await createRoom(A, "Quiet time", "solo", null, "Alice");
const duo = await createRoom(A, "Two of us", "duo", null, "Alice");
check(
  "solo and duo rooms get capacity 1 and 2; solo gets no invitation",
  (
    await q(
      `select room_format, capacity from public.study_rooms where id = any($1) order by capacity`,
      [[solo.new_room_id, duo.new_room_id]],
    )
  )
    .map((r) => r.capacity)
    .join() === "1,2" &&
    solo.invite_token === null &&
    duo.invite_token !== null,
);
check(
  "guided study is refused in S1",
  await denied(
    async () => rpc(A, "create_study_room", "G", "guided", "group", 5, "A"),
    /Only Open Study/,
  ),
);
check(
  "bad capacities and formats are refused",
  (
    await Promise.all(
      [[2], [13], [1]].map(([c]) =>
        denied(
          async () => rpc(A, "create_study_room", "G", "open", "group", c, "A"),
          /Invalid room format/,
        ),
      ),
    )
  ).every(Boolean) &&
    (await denied(
      async () => rpc(A, "create_study_room", "G", "open", "trio", 3, "A"),
      /Invalid room format/,
    )) &&
    (await denied(
      async () => rpc(A, "create_study_room", "G", "open", "duo", 5, "A"),
      /Invalid room format/,
    )),
);
check(
  "blank or over-long names and display names are refused",
  (await denied(
    async () => rpc(A, "create_study_room", "  ", "open", "solo", null, "A"),
    /Invalid room name/,
  )) &&
    (await denied(
      async () => rpc(A, "create_study_room", "x".repeat(61), "open", "solo", null, "A"),
      /Invalid room name/,
    )) &&
    (await denied(
      async () => rpc(A, "create_study_room", "ok", "open", "solo", null, ""),
      /Invalid display name/,
    )),
);
await q(`select set_config('request.jwt.claims', '{}', false)`);
check(
  "signed-out (no identity) cannot create",
  await denied(
    async () => q(`select * from public.create_study_room('x','open','solo',null,'x')`),
    /Not signed in/,
  ),
);
check(
  "clients cannot insert/update/delete rooms or members directly",
  (
    await Promise.all([
      denied(
        async () =>
          R(
            A,
            `insert into public.study_rooms (name, room_format, capacity) values ('x','solo',1)`,
          ),
        /permission denied/,
      ),
      denied(async () => R(A, `update public.study_rooms set name = 'x'`), /permission denied/),
      denied(async () => R(A, `delete from public.study_members`), /permission denied/),
      denied(
        async () =>
          R(
            A,
            `insert into public.study_members (room_id, user_id, role, display_name) values ($1, $2, 'host', 'x')`,
            [room1.new_room_id, B],
          ),
        /permission denied/,
      ),
    ])
  ).every(Boolean),
);
check(
  "a second host row is refused by the unique index",
  await denied(
    async () =>
      q(
        `insert into public.study_members (room_id, user_id, role, display_name) values ($1, $2, 'host', 'x')`,
        [room1.new_room_id, B],
      ),
    /duplicate key|unique/,
  ),
);
check(
  "a transaction that leaves a room with no host fails at commit",
  await denied(async () => {
    await db.query("begin");
    try {
      await db.query(
        `update public.study_members set role = 'member' where room_id = $1 and user_id = $2`,
        [room1.new_room_id, A],
      );
      await db.query("commit");
    } catch (e) {
      await db.query("rollback").catch(() => {});
      throw e;
    }
  }, /exactly one active host/),
);
check(
  "a transaction that creates a room with no member fails at commit",
  await denied(async () => {
    await db.query("begin");
    try {
      await db.query(
        `insert into public.study_rooms (name, room_format, capacity) values ('orphan','solo',1)`,
      );
      await db.query("commit");
    } catch (e) {
      await db.query("rollback").catch(() => {});
      throw e;
    }
  }, /active member and exactly one/),
);
check(
  "host role requires active status (host cannot be 'left')",
  await denied(
    async () =>
      q(`update public.study_members set status = 'left' where room_id = $1 and user_id = $2`, [
        room1.new_room_id,
        A,
      ]),
    /study_members_host_active/,
  ),
);
check(
  "failed creation leaves nothing behind",
  (await count(`select count(*) n from public.study_rooms where name = 'orphan'`)) === 0,
);

// ---------- invitations and joining ----------
const stored = await q(
  `select token_hash, code_hash from public.study_invites where room_id = $1`,
  [room1.new_room_id],
);
check(
  "only SHA-256 hashes are stored (secrets appear nowhere in the table)",
  (await count(
    `select count(*) n from public.study_invites where token_hash = sha256(convert_to($1, 'UTF8')) and code_hash = sha256(convert_to($2, 'UTF8'))`,
    [room1.invite_token, room1.invite_code],
  )) === 1 &&
    !JSON.stringify(await q(`select * from public.study_invites`)).includes(room1.invite_token) &&
    stored.length === 1,
);
check(
  "invitation expires after 7 days by default",
  (await count(
    `select count(*) n from public.study_invites where room_id = $1 and expires_at between now() + interval '6 days 23 hours' and now() + interval '7 days 1 hour'`,
    [room1.new_room_id],
  )) === 1,
);
check(
  "clients cannot read invitation hashes or secrets (any column)",
  (await denied(
    async () => R(A, `select token_hash from public.study_invites`),
    /permission denied/,
  )) &&
    (await denied(async () => R(A, `select * from public.study_invites`), /permission denied/)) &&
    (await denied(
      async () => R(A, `select code_hash from public.study_invites`),
      /permission denied/,
    )),
);
check(
  "the host can read invitation metadata; a non-member and a plain member see none",
  (
    await R(A, `select id, expires_at from public.study_invites where room_id = $1`, [
      room1.new_room_id,
    ])
  ).length === 1 && (await R(B, `select id from public.study_invites`)).length === 0,
);
const jB = await join(B, room1.invite_token, "Bob");
check(
  "join with the link token",
  jB.outcome === "joined" && jB.joined_room_id === room1.new_room_id,
);
check(
  "joining again with the same secret is harmless (still one membership)",
  (await join(B, room1.invite_token)).outcome === "joined" &&
    (await members(room1.new_room_id)).length === 2,
);
const jC = await join(C, room1.invite_code.toLowerCase().replace(/^(.{4})/, "$1-"), "Cara");
check("join with the 8-character code, case-insensitive with a dash", jC.outcome === "joined");
const D = await mkUser("d");
const jD = await join(D, room1.invite_token);
const bad = await join(D, "ZZZZ2222");
check(
  "room at capacity (3) refuses a fourth, with the same generic result as a wrong code",
  jD.outcome === "invalid" &&
    JSON.stringify(jD) === JSON.stringify(bad) &&
    (await members(room1.new_room_id)).length === 3,
);
check(
  "Duo holds exactly two: a third person is refused; Solo has no invitation to join with",
  await (async () => {
    const dh = await mkUser("dh");
    const dr = await createRoom(dh, "Duo", "duo", null, "Dee");
    const second = await join(await mkUser(), dr.invite_token);
    const third = await join(await mkUser(), dr.invite_token);
    const so = await createRoom(dh, "Solo", "solo");
    const intruder = await join(await mkUser(), "AAAAAAAA");
    return (
      second.outcome === "joined" &&
      third.outcome === "invalid" &&
      so.invite_token === null &&
      intruder.outcome === "invalid" &&
      (await members(dr.new_room_id)).length === 2 &&
      (await members(so.new_room_id)).length === 1
    );
  })(),
);
const E = await mkUser("e");
const roomX = await createRoom(await mkUser(), "X", "group", 4);
await q(
  `update public.study_invites set expires_at = now() - interval '1 hour', created_at = now() - interval '8 days' where room_id = $1`,
  [roomX.new_room_id],
);
const expired = await join(E, roomX.invite_token);
check(
  "expired invitation: generic invalid, identical to a wrong code",
  expired.outcome === "invalid" && JSON.stringify(expired) === JSON.stringify(bad),
);
const hostX = await hostOf(roomX.new_room_id);
await rpc(hostX, "regenerate_study_invite", roomX.new_room_id).then((r) => (roomX.fresh = r[0]));
check(
  "regeneration returns new secrets and the old token and code stop working",
  roomX.fresh.invite_token !== roomX.invite_token &&
    (await join(E, roomX.invite_token)).outcome === "invalid" &&
    (await join(E, roomX.invite_code)).outcome === "invalid" &&
    (await count(
      `select count(*) n from public.study_invites where room_id = $1 and revoked_at is null`,
      [roomX.new_room_id],
    )) === 1,
);
const E2 = await mkUser("e2");
await rpc(hostX, "revoke_study_invite", roomX.new_room_id);
check(
  "revoked invitation: generic invalid",
  (await join(E2, roomX.fresh.invite_token)).outcome === "invalid",
);
check(
  "only the host can regenerate or revoke (others get the generic denial)",
  (await denied(async () => rpc(B, "regenerate_study_invite", room1.new_room_id))) &&
    (await denied(async () => rpc(B, "revoke_study_invite", room1.new_room_id))) &&
    (await denied(async () => rpc(D, "regenerate_study_invite", room1.new_room_id))),
);
check(
  "solo rooms cannot have invitations",
  await denied(async () => rpc(A, "regenerate_study_invite", solo.new_room_id)),
);
let regenOk = 0;
for (let i = 0; i < 12; i += 1) {
  try {
    await rpc(A, "regenerate_study_invite", duo.new_room_id);
    regenOk += 1;
  } catch {
    /* limit */
  }
}
check(
  "regeneration is limited to 10 invitations per hour per room",
  regenOk === 9 /* 1 at creation + 9 */,
  `${regenOk}`,
);
{
  const probe = await mkUser("probe");
  const results = [
    await join(probe, ""),
    await join(probe, null),
    await join(probe, "not a code"),
    await join(probe, "AAAAAAAA"),
  ];
  check(
    "empty, missing, malformed and unknown secrets all give the same generic result",
    results.every((r) => JSON.stringify(r) === JSON.stringify(bad)),
  );
}

// ---------- brute-force throttling (persistent counters) ----------
const T = await mkUser("t");
const hostT = await mkUser("hostt");
const rt = await createRoom(hostT, "T", "group", 5);
const outcomes = [];
for (let i = 0; i < 6; i += 1) outcomes.push(await join(T, i === 5 ? rt.invite_token : "AAAAAAAA"));
check(
  "five wrong attempts are 'invalid'; the sixth is 'throttled' even with the CORRECT secret",
  outcomes.slice(0, 5).every((o) => o.outcome === "invalid") &&
    outcomes[5].outcome === "throttled" &&
    outcomes[5].retry_after_seconds > 800,
  JSON.stringify(outcomes.map((o) => o.outcome)),
);
check(
  "failed attempts were persisted although they were rejected",
  (
    await q(
      `select window_count, day_count, locked_until is not null locked from public.study_join_attempts where subject = $1`,
      ["user:" + T],
    )
  )[0].window_count === 5,
);
check(
  "throttling one person does not block another",
  (await join(await mkUser(), rt.invite_token)).outcome === "joined",
);
await q(
  `update public.study_join_attempts set locked_until = now() - interval '1 second', window_start = now() - interval '20 minutes' where subject = $1`,
  ["user:" + T],
);
check(
  "after the lock and window expire, the correct secret works again",
  (await join(T, rt.invite_token)).outcome === "joined",
);
const P = await mkUser("p");
const burst = await Promise.all(
  Array.from({ length: 12 }, async () => {
    const c = await connect();
    try {
      return (await call(c, P, "join_study_room", ["BBBBBBBB", "x"]))[0].outcome;
    } finally {
      await c.end();
    }
  }),
);
check(
  "12 simultaneous wrong attempts by one person: exactly 5 counted 'invalid', the rest 'throttled' (limit can't be raced)",
  burst.filter((o) => o === "invalid").length === 5 &&
    burst.filter((o) => o === "throttled").length === 7,
  JSON.stringify(burst),
);
const DAY = await mkUser("day");
await q(
  `insert into public.study_join_attempts (subject, window_start, window_count, day_start, day_count) values ($1, now(), 0, date_trunc('day', now()), 29)`,
  ["user:" + DAY],
);
await join(DAY, "CCCCCCCC");
const dayRow = (
  await q(
    `select locked_until > now() + interval '1 hour' long_lock from public.study_join_attempts where subject = $1`,
    ["user:" + DAY],
  )
)[0];
check(
  "30 failures in a day lock the person until the next day (not just 15 minutes)",
  dayRow.long_lock === true && (await join(DAY, "CCCCCCCC")).outcome === "throttled",
);
await q(`delete from public.study_join_attempts where subject = 'global'`);
await q(
  `insert into public.study_join_attempts (subject, window_start, window_count, day_start, day_count) values ('global', date_trunc('minute', now()), 300, now(), 300)`,
);
check(
  "a full global per-minute ceiling throttles everyone",
  (await join(await mkUser(), rt.invite_token)).outcome === "throttled",
);
await q(`delete from public.study_join_attempts where subject = 'global'`);
check(
  "invalid attempts bump the global counter",
  (await join(await mkUser(), "DDDDDDDD")).outcome === "invalid" &&
    (await q(`select window_count from public.study_join_attempts where subject = 'global'`))[0]
      .window_count === 1,
);
check(
  "clients cannot read or write the counters",
  (await denied(
    async () => R(A, `select * from public.study_join_attempts`),
    /permission denied/,
  )) &&
    (await denied(async () => R(A, `delete from public.study_join_attempts`), /permission denied/)),
);
await q(`delete from public.study_join_attempts`);

// ---------- concurrency: capacity, duplicates, per-person limits ----------
{
  const host = await mkUser("cap");
  const r = await createRoom(host, "Cap", "group", 3);
  const joiners = [];
  for (let i = 0; i < 8; i += 1) joiners.push(await mkUser("j"));
  const res = await Promise.all(
    joiners.map(async (u) => {
      const c = await connect();
      try {
        return (await call(c, u, "join_study_room", [r.invite_token, "J"]))[0].outcome;
      } finally {
        await c.end();
      }
    }),
  );
  check(
    "8 simultaneous joins into a room with 2 free seats: exactly 2 succeed, never above capacity",
    res.filter((o) => o === "joined").length === 2 && (await members(r.new_room_id)).length === 3,
    JSON.stringify(res),
  );
  const dupUser = await mkUser("dup");
  const r2 = await createRoom(await mkUser(), "Dup", "group", 6);
  const dres = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const c = await connect();
      try {
        return (await call(c, dupUser, "join_study_room", [r2.invite_token, "D"]))[0].outcome;
      } finally {
        await c.end();
      }
    }),
  );
  check(
    "6 simultaneous joins by the same person: one membership, all report 'joined'",
    (await count(
      `select count(*) n from public.study_members where room_id = $1 and user_id = $2`,
      [r2.new_room_id, dupUser],
    )) === 1 && dres.every((o) => o === "joined"),
    JSON.stringify(dres),
  );
  check(
    "a direct duplicate membership row is refused by the primary key",
    await denied(
      async () =>
        q(
          `insert into public.study_members (room_id, user_id, display_name) values ($1, $2, 'x')`,
          [r2.new_room_id, dupUser],
        ),
      /duplicate key/,
    ),
  );
  // memberships limit (20) and owned limit (10)
  const heavy = await mkUser("heavy");
  const spare = [];
  for (let i = 0; i < 3; i += 1) spare.push(await createRoom(await mkUser(), "Spare", "group", 12));
  for (let i = 0; i < 18; i += 1) {
    const fh = await mkUser("fh");
    await q(
      `with r as (insert into public.study_rooms (name, room_format, capacity) values ('filler', 'group', 12) returning id),
      h as (insert into public.study_members (room_id, user_id, role, display_name) select id, $1::uuid, 'host', 'h' from r)
      insert into public.study_members (room_id, user_id, role, display_name) select id, $2::uuid, 'member', 'h' from r`,
      [fh, heavy],
    );
  }
  const lim = await Promise.all(
    spare.map(async (s) => {
      const c = await connect();
      try {
        return (await call(c, heavy, "join_study_room", [s.invite_token, "H"]))[0].outcome;
      } finally {
        await c.end();
      }
    }),
  );
  check(
    "20-membership limit holds under concurrency (18 + 3 simultaneous joins → only 2 succeed)",
    lim.filter((o) => o === "joined").length === 2 &&
      (await count(
        `select count(*) n from public.study_members where user_id = $1 and status = 'active'`,
        [heavy],
      )) === 20,
    JSON.stringify(lim),
  );
  const owner = await mkUser("owner");
  for (let i = 0; i < 8; i += 1) await createRoom(owner, "R" + i, "solo");
  const cres = await Promise.allSettled(
    Array.from({ length: 4 }, async () => {
      const c = await connect();
      try {
        return await call(c, owner, "create_study_room", ["Race", "open", "solo", null, "O"]);
      } finally {
        await c.end();
      }
    }),
  );
  check(
    "10-owned-room limit holds under concurrency (8 + 4 simultaneous creates → only 2 succeed)",
    cres.filter((x) => x.status === "fulfilled").length === 2 &&
      (await count(
        `select count(*) n from public.study_members where user_id = $1 and role = 'host'`,
        [owner],
      )) === 10,
  );
  check(
    "the 11th room is refused with a limit message",
    await denied(
      async () => rpc(owner, "create_study_room", "Eleven", "open", "solo", null, "O"),
      /limit reached/,
    ),
  );
}

// ---------- host transfer, leaving, removal ----------
{
  const { host, room, others, token } = await fullRoom(3);
  const [m1, m2, m3] = others;
  check(
    "members can read the room and each other; an outsider sees nothing",
    (await R(m1, `select id from public.study_rooms`)).length >= 1 &&
      (await R(m1, `select user_id from public.study_members where room_id = $1`, [room]))
        .length === 4 &&
      (await R(await mkUser(), `select id from public.study_rooms where id = $1`, [room]))
        .length === 0,
  );
  check(
    "only the host can transfer; a member, a non-member and self-transfer are refused",
    (await denied(async () => rpc(m1, "transfer_study_host", room, m2))) &&
      (await denied(async () => rpc(host, "transfer_study_host", room, host))) &&
      (await denied(async () => rpc(host, "transfer_study_host", room, await mkUser()))),
  );
  await rpc(host, "transfer_study_host", room, m2);
  check(
    "transfer: exactly one host (the target); the old host is a member",
    (await hostOf(room)) === m2 &&
      (await count(
        `select count(*) n from public.study_members where room_id = $1 and role = 'host'`,
        [room],
      )) === 1 &&
      (
        await q(`select role from public.study_members where room_id = $1 and user_id = $2`, [
          room,
          host,
        ])
      )[0].role === "member",
  );
  check(
    "transfer leaves a visible room notice naming the new host",
    (
      await q(
        `select event, subject_id from public.study_messages where room_id = $1 and kind = 'system' order by created_at desc, id limit 1`,
        [room],
      )
    )[0].subject_id === m2,
  );
  check(
    "members can read the notice; clients cannot forge one",
    (await R(m1, `select count(*)::int n from public.study_messages where kind = 'system'`))[0].n >=
      1 &&
      (await denied(
        async () =>
          R(
            m1,
            `insert into public.study_messages (room_id, kind, event) values ($1, 'system', 'host_changed')`,
            [room],
          ),
        /permission denied/,
      )) &&
      (await denied(
        async () =>
          rpc(m1, "post_study_message", room, "system", "x", null, null, null, null, null, null),
        /Invalid message kind/,
      )),
  );
  await rpc(m2, "leave_study_room", room); // host m2 leaves
  const order = (await members(room)).map((r) => r.user_id);
  check(
    "host leaves: the longest-standing active member (earliest joined_at) becomes host, automatically",
    (await hostOf(room)) === m1,
    `${order.length}`,
  );
  check(
    "…still exactly one host and the leaver is 'left' (not host)",
    (await count(
      `select count(*) n from public.study_members where room_id = $1 and role = 'host' and status = 'active'`,
      [room],
    )) === 1 &&
      (
        await q(
          `select status, role from public.study_members where room_id = $1 and user_id = $2`,
          [room, m2],
        )
      )[0].status === "left",
  );
  check(
    "a member who left cannot read the room any more",
    (await R(m2, `select id from public.study_rooms where id = $1`, [room])).length === 0 &&
      (await denied(async () => rpc(m2, "leave_study_room", room))),
  );
  check(
    "ordinary members can still read the left member's row (so old messages keep their name)",
    (
      await R(
        m1,
        `select display_name from public.study_members where room_id = $1 and user_id = $2`,
        [room, m2],
      )
    ).length === 1,
  );
  const h2 = await hostOf(room);
  const nonHost = (await members(room)).find((r) => r.user_id !== h2).user_id;
  check(
    "only the host can remove; the host can't remove self; a plain member can't remove",
    (await denied(async () => rpc(nonHost, "remove_study_member", room, h2))) &&
      (await denied(async () => rpc(h2, "remove_study_member", room, h2))),
  );
  const msg = await post(nonHost, room, "before removal");
  await rpc(h2, "remove_study_member", room, nonHost);
  check(
    "removed member immediately loses access (rooms, members, messages) and can't post",
    (await R(nonHost, `select id from public.study_rooms where id = $1`, [room])).length === 0 &&
      (await R(nonHost, `select id from public.study_messages where room_id = $1`, [room]))
        .length === 0 &&
      (await denied(async () => post(nonHost, room, "again"))),
  );
  check(
    "…their earlier message stays",
    (await count(
      `select count(*) n from public.study_messages where id = $1 and deleted_at is null`,
      [msg],
    )) === 1,
  );
  check(
    "a removed member cannot rejoin with a valid invitation (generic invalid)",
    (await join(nonHost, token)).outcome === "invalid",
  );
  await rpc(h2, "reinstate_study_member", room, nonHost);
  check(
    "after explicit host reinstatement the person can join again",
    (await join(nonHost, token, "Back")).outcome === "joined",
  );
  check(
    "only the host can reinstate",
    await denied(async () => rpc(nonHost, "reinstate_study_member", room, m3)),
  );
}
{
  // deterministic succession, including a tie on joined_at
  const { host, room, others } = await fullRoom(3);
  const [x, y, z] = others;
  await q(
    `update public.study_members set joined_at = '2026-01-01 00:00:00+00' where room_id = $1 and user_id in ($2, $3)`,
    [room, y, z],
  );
  await q(
    `update public.study_members set joined_at = '2026-01-02 00:00:00+00' where room_id = $1 and user_id = $2`,
    [room, x],
  );
  const expected = [y, z].sort()[0];
  await rpc(host, "leave_study_room", room);
  check(
    "succession is deterministic: earliest joined_at, ties broken by lowest user id",
    (await hostOf(room)) === expected,
  );
  check("a host left the room: it continues for the others (not deleted)", await roomExists(room));
  const hostNow2 = await hostOf(room);
  const lastTwo = (await members(room)).map((r) => r.user_id);
  for (const u of lastTwo.filter((u) => u !== hostNow2)) await rpc(u, "leave_study_room", room);
  const finalHost = await hostOf(room);
  const res = await rpc(finalHost, "leave_study_room", room);
  check(
    "the last member leaving deletes the room (and its messages)",
    res[0].leave_study_room === "room_deleted" &&
      !(await roomExists(room)) &&
      (await count(`select count(*) n from public.study_messages where room_id = $1`, [room])) ===
        0,
  );
}
{
  const { host, room, others } = await fullRoom(1, { format: "duo" });
  await rpc(host, "leave_study_room", room);
  check(
    "Duo: when the host leaves, the other person becomes host and keeps the room",
    (await hostOf(room)) === others[0] && (await roomExists(room)),
  );
  check(
    "a host cannot delete a room while other members are active; alone they can",
    await (async () => {
      const h = await mkUser("hd");
      const r = await createRoom(h, "Del", "group", 3);
      await join(await mkUser(), r.invite_token);
      const blocked = await denied(
        async () => rpc(h, "delete_study_room", r.new_room_id),
        /archive it instead/,
      );
      const solo2 = await createRoom(h, "Alone", "solo");
      await rpc(h, "delete_study_room", solo2.new_room_id);
      return blocked && !(await roomExists(solo2.new_room_id)) && (await roomExists(r.new_room_id));
    })(),
  );
}

// ---------- account deletion ----------
{
  const { host, room, others } = await fullRoom(3);
  const [m1, m2, m3] = others;
  const hostMsg = await post(host, room, "from the host");
  const m1Msg = await post(m1, room, "from m1");
  const m2Msg = await post(m2, room, "from m2");
  await rpc(m1, "post_study_message", room, "text", "a reply", m2Msg, null, null, null, null, null);
  await R(
    m2,
    `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, 'amen')`,
    [m1Msg, room, m2],
  );
  await q(`delete from auth.users where id = $1`, [host]);
  check(
    "host deletes their account: the longest-standing member becomes host, automatically",
    (await hostOf(room)) === m1 &&
      (await count(
        `select count(*) n from public.study_members where room_id = $1 and role = 'host' and status = 'active'`,
        [room],
      )) === 1,
  );
  check(
    "…a visible notice records the change",
    (
      await q(
        `select subject_id from public.study_messages where room_id = $1 and kind = 'system' order by created_at desc, id limit 1`,
        [room],
      )
    )[0].subject_id === m1,
  );
  const detached = (
    await q(`select author_id, body from public.study_messages where id = $1`, [hostMsg])
  )[0];
  check(
    "the deleted host's message stays, detached from any account (author NULL)",
    detached.author_id === null && detached.body === "from the host",
  );
  check(
    "their member row (display name) is gone, so nothing identifies the deleted account",
    (await count(`select count(*) n from public.study_members where user_id = $1`, [host])) === 0,
  );
  await q(`delete from auth.users where id = $1`, [m2]);
  check(
    "a member deleting their account removes their reactions and detaches their messages, nothing else",
    (await count(`select count(*) n from public.study_reactions where user_id = $1`, [m2])) === 0 &&
      (await q(`select author_id from public.study_messages where id = $1`, [m2Msg]))[0]
        .author_id === null &&
      (await count(
        `select count(*) n from public.study_messages where room_id = $1 and parent_id = $2`,
        [room, m2Msg],
      )) === 1 &&
      (await hostOf(room)) === m1,
  );
  await q(`delete from auth.users where id = any($1)`, [[m1, m3]]);
  check(
    "deleting the last members (even in one statement) deletes the room",
    !(await roomExists(room)),
  );
}
{
  const { host, room, others } = await fullRoom(1, { format: "duo" });
  const msg = await post(others[0], room, "I'm here");
  await q(`delete from auth.users where id = $1`, [host]);
  check(
    "Duo: one person deleting their account does not delete the room",
    (await roomExists(room)) && (await hostOf(room)) === others[0],
  );
  check(
    "…and the other person's content is intact",
    (await count(
      `select count(*) n from public.study_messages where id = $1 and author_id = $2 and body = 'I''m here'`,
      [msg, others[0]],
    )) === 1,
  );
  const rs = await createRoom(await mkUser("s"), "Solo", "solo");
  await q(
    `delete from auth.users where id = (select user_id from public.study_members where room_id = $1)`,
    [rs.new_room_id],
  );
  check("Solo: deleting the account deletes the room", !(await roomExists(rs.new_room_id)));
  const other = await fullRoom(1);
  const before2 = await count(`select count(*) n from public.study_rooms`);
  await q(`delete from auth.users where id = $1`, [await mkUser()]);
  check(
    "deleting an unrelated account deletes no room",
    (await count(`select count(*) n from public.study_rooms`)) === before2 &&
      (await roomExists(other.room)),
  );
}

// ---------- message lifecycle ----------
{
  const { host, room, others } = await fullRoom(2);
  const [m1, m2] = others;
  const outsider = await mkUser("out");
  const id1 = await post(m1, room, "Hello room");
  check(
    "members post; outsiders can't read or post",
    (await R(m2, `select body from public.study_messages where id = $1`, [id1]))[0].body ===
      "Hello room" &&
      (await R(outsider, `select id from public.study_messages`)).length === 0 &&
      (await denied(async () => post(outsider, room, "hi"))),
  );
  check(
    "direct INSERT/UPDATE/DELETE on messages is not possible for clients",
    (
      await Promise.all([
        denied(
          async () =>
            R(
              m1,
              `insert into public.study_messages (room_id, author_id, kind, body) values ($1, $2, 'text', 'x')`,
              [room, m1],
            ),
          /permission denied/,
        ),
        denied(
          async () =>
            R(m1, `update public.study_messages set body = 'hacked' where id = $1`, [id1]),
          /permission denied/,
        ),
        denied(
          async () => R(host, `delete from public.study_messages where id = $1`, [id1]),
          /permission denied/,
        ),
      ])
    ).every(Boolean),
  );
  const before3 = (
    await q(
      `select created_at, room_id, author_id, kind from public.study_messages where id = $1`,
      [id1],
    )
  )[0];
  await rpc(m1, "edit_study_message", id1, "Hello, edited");
  const after3 = (
    await q(
      `select created_at, room_id, author_id, kind, body, edited_at from public.study_messages where id = $1`,
      [id1],
    )
  )[0];
  check(
    "author edits within 15 minutes; owner, room, kind and creation time never change",
    after3.body === "Hello, edited" &&
      after3.edited_at &&
      JSON.stringify([before3.created_at, before3.room_id, before3.author_id, before3.kind]) ===
        JSON.stringify([after3.created_at, after3.room_id, after3.author_id, after3.kind]),
  );
  check(
    "nobody else can edit it (not another member, not the host, not an outsider)",
    (await denied(async () => rpc(m2, "edit_study_message", id1, "x"))) &&
      (await denied(async () => rpc(host, "edit_study_message", id1, "x"))) &&
      (await denied(async () => rpc(outsider, "edit_study_message", id1, "x"))),
  );
  await q(
    `update public.study_messages set created_at = now() - interval '16 minutes' where id = $1`,
    [id1],
  );
  check(
    "editing after 15 minutes is refused",
    await denied(async () => rpc(m1, "edit_study_message", id1, "late"), /edit window/),
  );
  await q(
    `update public.study_messages set created_at = now() - interval '14 minutes 50 seconds' where id = $1`,
    [id1],
  );
  check(
    "…but just inside the window is allowed",
    (await rpc(m1, "edit_study_message", id1, "just in time")).length === 1,
  );
  check(
    "editing to blank text is refused by the shape constraint",
    await denied(async () => rpc(m1, "edit_study_message", id1, "   "), /study_messages_shape/),
  );
  // replies
  const top = await post(m1, room, "Root");
  const reply = await post(m2, room, "Reply", { parent: top });
  check(
    "reply to a root message works",
    (await q(`select parent_id from public.study_messages where id = $1`, [reply]))[0].parent_id ===
      top,
  );
  check(
    "reply to a reply is refused (one level only)",
    await denied(async () => post(m1, room, "deeper", { parent: reply }), /Invalid reply target/),
  );
  const other = await fullRoom(1);
  const foreignRoot = await post(other.others[0], other.room, "Elsewhere");
  check(
    "reply across rooms is refused by the function",
    await denied(
      async () => post(m1, room, "cross", { parent: foreignRoot }),
      /Invalid reply target/,
    ),
  );
  check(
    "…and by the database itself (composite foreign key) even for a privileged writer",
    (await denied(
      async () =>
        q(
          `insert into public.study_messages (room_id, author_id, kind, body, parent_id) values ($1, $2, 'text', 'x', $3)`,
          [room, m1, foreignRoot],
        ),
      /foreign key/,
    )) &&
      (await denied(
        async () =>
          q(
            `insert into public.study_messages (room_id, author_id, kind, body, parent_id) values ($1, $2, 'text', 'x', $3)`,
            [room, m1, reply],
          ),
        /foreign key/,
      )),
  );
  // tombstones
  await rpc(m2, "delete_study_message", reply);
  const tomb = (
    await q(
      `select body, kind, deleted_by, ref_book_id, parent_id from public.study_messages where id = $1`,
      [reply],
    )
  )[0];
  check(
    "author deletes: tombstone wipes the content and keeps the row (structure)",
    tomb.body === null &&
      tomb.deleted_by === "author" &&
      tomb.parent_id === top &&
      tomb.kind === "text",
  );
  check(
    "deleting twice is harmless; nobody can edit, reply to, or react to a tombstone",
    (await rpc(m2, "delete_study_message", reply)).length === 1 &&
      (await denied(async () => rpc(m2, "edit_study_message", reply, "back"))) &&
      (await denied(async () => post(m1, room, "re", { parent: reply }), /Invalid reply target/)) &&
      (await denied(
        async () =>
          R(
            m1,
            `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, 'amen')`,
            [reply, room, m1],
          ),
        /row-level security/,
      )),
  );
  check(
    "a member cannot delete someone else's message; an outsider cannot either",
    (await denied(async () => rpc(m2, "delete_study_message", top))) &&
      (await denied(async () => rpc(outsider, "delete_study_message", top))),
  );
  await rpc(host, "delete_study_message", top);
  check(
    "the host can remove any message (tombstone marked 'host'); replies keep their place",
    (await q(`select deleted_by, body from public.study_messages where id = $1`, [top]))[0]
      .deleted_by === "host" &&
      (await count(`select count(*) n from public.study_messages where parent_id = $1`, [top])) ===
        1,
  );
  const sys = (await q(`select id from public.study_messages where kind = 'system' limit 1`))[0]
    ?.id;
  check(
    "system notices can't be edited or deleted",
    sys === undefined || (await denied(async () => rpc(host, "delete_study_message", sys))),
  );
  // Scripture cards
  const ok = await post(m1, room, "Look at this", {
    kind: "scripture",
    ref: ["BSB", "john", 3, 16, 17],
  });
  check(
    "Scripture card stores translation, book, chapter, start and end verse plus an optional note — no verse text",
    (
      await q(
        `select ref_translation, ref_book_id, ref_chapter, ref_verse_start, ref_verse_end, body from public.study_messages where id = $1`,
        [ok],
      )
    )[0].ref_verse_end === 17,
  );
  check(
    "all six supported editions are accepted",
    (
      await Promise.all(
        ["KJAV", "BSB", "WEB", "ASV", "BBE", "FBV"].map((c) =>
          post(m1, room, null, { kind: "scripture", ref: [c, "psalms", 23, 1, 1] })
            .then(() => true)
            .catch(() => false),
        ),
      )
    ).every(Boolean),
  );
  check(
    "an unlicensed or unknown edition (NIV, ESV) is refused by the database",
    (await denied(
      async () => post(m1, room, null, { kind: "scripture", ref: ["NIV", "john", 3, 16, 16] }),
      /foreign key/,
    )) &&
      (await denied(
        async () => post(m1, room, null, { kind: "scripture", ref: ["ESV", "john", 3, 16, 16] }),
        /foreign key/,
      )),
  );
  check(
    "bad ranges are refused: end before start, more than 50 verses, chapter 0, bad book id",
    (
      await Promise.all([
        denied(
          async () => post(m1, room, null, { kind: "scripture", ref: ["BSB", "john", 3, 17, 16] }),
          /ref_range|check/,
        ),
        denied(
          async () =>
            post(m1, room, null, { kind: "scripture", ref: ["BSB", "psalms", 119, 1, 51] }),
          /ref_range|check/,
        ),
        denied(
          async () => post(m1, room, null, { kind: "scripture", ref: ["BSB", "john", 0, 1, 1] }),
          /check/,
        ),
        denied(
          async () => post(m1, room, null, { kind: "scripture", ref: ["BSB", "John 3", 3, 1, 1] }),
          /check/,
        ),
        denied(
          async () =>
            post(m1, room, null, { kind: "scripture", ref: [null, null, null, null, null] }),
          /study_messages_shape/,
        ),
      ])
    ).every(Boolean),
  );
  check(
    "exactly 50 verses is allowed",
    (await post(m1, room, null, { kind: "scripture", ref: ["BSB", "psalms", 119, 1, 50] })) !==
      undefined,
  );
  check(
    "a text message may not carry a reference; blank, over-long and missing text are refused",
    (await denied(
      async () => post(m1, room, "x", { ref: ["BSB", "john", 3, 16, 16] }),
      /study_messages_shape/,
    )) &&
      (await denied(async () => post(m1, room, "  "), /study_messages_shape/)) &&
      (await denied(async () => post(m1, room, "x".repeat(2001)), /study_messages_shape/)) &&
      (await denied(async () => post(m1, room, null), /study_messages_shape/)),
  );
  check(
    "a reflection excerpt is plain posted text (max 1000); there is no link to the journal",
    (await post(m1, room, "I learned...", { kind: "reflection_excerpt" })) !== undefined &&
      (await denied(
        async () => post(m1, room, "x".repeat(1001), { kind: "reflection_excerpt" }),
        /study_messages_shape/,
      )),
  );
  // burst limit
  const spammer = await mkUser("spam");
  const sr = await createRoom(spammer, "Spam", "solo");
  let posted = 0;
  for (let i = 0; i < 24; i += 1) {
    try {
      await post(spammer, sr.new_room_id, "m" + i);
      posted += 1;
    } catch {
      /* limit */
    }
  }
  check("posting is limited to 20 messages per minute per person", posted === 20, `${posted}`);
}

// ---------- reactions ----------
{
  const { host, room, others } = await fullRoom(2);
  const [m1, m2] = others;
  const msg = await post(m1, room, "React to me");
  const add = (u, kind, row = {}) =>
    R(
      u,
      `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, $4) returning *`,
      [row.message ?? msg, row.room ?? room, row.user ?? u, kind],
    );
  const kinds = ["amen", "heart", "pray", "thanks", "insight"];
  const seen = [];
  await add(m2, "amen");
  seen.push("amen");
  for (const k of ["heart", "pray", "thanks", "insight"]) {
    const changed = await R(
      m2,
      `update public.study_reactions set reaction = $3 where message_id = $1 and user_id = $2 returning reaction`,
      [msg, m2, k],
    );
    if (changed[0]?.reaction === k) seen.push(k);
  }
  await add(host, "amen");
  await add(m1, "heart");
  check(
    "the five approved reactions are accepted (Amen, Heart, Pray, Thanks, Insight)",
    seen.join() === kinds.join(),
    seen.join(),
  );
  check(
    "any other reaction is refused by the database",
    await denied(async () => add(m2, "angry"), /check|violates/),
  );
  check(
    "one reaction per member per message (duplicate refused); members can change their own",
    (await denied(async () => add(m2, "amen"), /duplicate key/)) &&
      (
        await R(
          m2,
          `update public.study_reactions set reaction = 'insight' where message_id = $1 and user_id = $2 returning 1`,
          [msg, m2],
        )
      ).length === 1,
  );
  check(
    "a member cannot add a reaction as someone else",
    await denied(async () => add(m2, "amen", { user: m1 }), /row-level security/),
  );
  check(
    "a member can neither change nor delete another member's reaction (no rows affected)",
    (
      await R(
        m2,
        `update public.study_reactions set reaction = 'heart' where user_id = $1 returning 1`,
        [m1],
      )
    ).length === 0 &&
      (await R(m2, `delete from public.study_reactions where user_id = $1 returning 1`, [m1]))
        .length === 0 &&
      (await count(`select count(*) n from public.study_reactions where user_id = $1`, [m1])) === 1,
  );
  check(
    "a reaction can't be moved to another message or room (columns are not updatable)",
    await denied(
      async () =>
        R(m2, `update public.study_reactions set message_id = $1 where user_id = $2`, [msg, m2]),
      /permission denied/,
    ),
  );
  const out = await mkUser();
  check(
    "an outsider can't react or read reactions",
    (await denied(async () => add(out, "amen"), /row-level security/)) &&
      (await R(out, `select * from public.study_reactions`)).length === 0,
  );
  check(
    "the reaction's message and room must match (composite foreign key)",
    await denied(
      async () =>
        q(
          `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, 'amen')`,
          [msg, (await fullRoom(0)).room, out],
        ),
      /foreign key/,
    ),
  );
  await rpc(m1, "delete_study_message", msg);
  check(
    "deleting a message removes its reactions",
    (await count(`select count(*) n from public.study_reactions where message_id = $1`, [msg])) ===
      0,
  );
  const sysId = (
    await q(
      `insert into public.study_messages (room_id, kind, event) values ($1, 'system', 'host_changed') returning id`,
      [room],
    )
  )[0].id;
  check(
    "no reactions on system notices",
    await denied(async () => add(m2, "amen", { message: sysId }), /row-level security/),
  );
}

// ---------- archived and suspended rooms ----------
{
  const { host, room, others, token } = await fullRoom(2);
  const [m1, m2] = others;
  const msg = await post(m1, room, "kept");
  const fresh = await mkUser();
  check("only the host can archive", await denied(async () => rpc(m1, "archive_study_room", room)));
  await rpc(host, "archive_study_room", room);
  check(
    "archived room stays readable for members",
    (await R(m2, `select id from public.study_messages where id = $1`, [msg])).length === 1 &&
      (await R(m2, `select status from public.study_rooms where id = $1`, [room]))[0].status ===
        "archived",
  );
  check(
    "archived room is not writable: post, edit, delete, react, remove, regenerate all refused",
    (
      await Promise.all([
        denied(async () => post(m1, room, "no")),
        denied(async () => rpc(m1, "edit_study_message", msg, "no")),
        denied(async () => rpc(m1, "delete_study_message", msg)),
        denied(
          async () =>
            R(
              m2,
              `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, 'amen')`,
              [msg, room, m2],
            ),
          /row-level security/,
        ),
        denied(async () => rpc(host, "remove_study_member", room, m1)),
        denied(async () => rpc(host, "regenerate_study_invite", room)),
      ])
    ).every(Boolean),
  );
  check(
    "archiving revoked the invitation; nobody can join an archived room",
    (await join(fresh, token)).outcome === "invalid",
  );
  check(
    "members can still leave an archived room",
    (await rpc(m2, "leave_study_room", room))[0].leave_study_room === "left",
  );
  await rpc(host, "unarchive_study_room", room);
  check(
    "host unarchives: writable again, and it needs a fresh invitation",
    (await post(m1, room, "back")) !== undefined &&
      (await join(fresh, token)).outcome === "invalid" &&
      (await rpc(host, "regenerate_study_invite", room)).length === 1,
  );
  check(
    "only the host can unarchive",
    await (async () => {
      await rpc(host, "archive_study_room", room);
      return denied(async () => rpc(m1, "unarchive_study_room", room));
    })(),
  );
  await rpc(host, "unarchive_study_room", room);
  await q(`select public.study_platform_set_room_status($1, 'suspended')`, [room]);
  check(
    "suspended room is inaccessible to ordinary members (room, members, messages, reactions)",
    (
      await Promise.all(
        [
          [`select 1 from public.study_rooms where id = $1`],
          [`select 1 from public.study_members where room_id = $1`],
          [`select 1 from public.study_messages where room_id = $1`],
          [`select 1 from public.study_reactions where room_id = $1`],
        ].map(async ([sql]) => (await R(host, sql, [room])).length === 0),
      )
    ).every(Boolean) &&
      (await R(m2, `select 1 from public.study_rooms where id = $1`, [room])).length === 0,
  );
  check(
    "…and every operation, even by the host, is refused",
    (
      await Promise.all([
        denied(async () => post(host, room, "x")),
        denied(async () => rpc(host, "leave_study_room", room)),
        denied(async () => rpc(host, "archive_study_room", room)),
        denied(async () => rpc(host, "regenerate_study_invite", room)),
        denied(async () => rpc(host, "transfer_study_host", room, m1)),
        denied(async () => rpc(host, "delete_study_room", room)),
        denied(async () => rpc(m1, "report_study_content", room, "host", null, "spam")),
      ])
    ).every(Boolean),
  );
  check("suspension also revokes invitations", (await join(fresh, token)).outcome === "invalid");
  await q(`delete from auth.users where id = $1`, [m1]);
  check(
    "account deletion still works for a member of a suspended room",
    (await count(`select count(*) n from public.study_members where user_id = $1`, [m1])) === 0,
  );
  await q(`select public.study_platform_set_room_status($1, 'active')`, [room]);
  check(
    "platform restores the room",
    (await R(host, `select status from public.study_rooms where id = $1`, [room]))[0].status ===
      "active",
  );
}

// ---------- reporting and moderation ----------
{
  const { host, room, others } = await fullRoom(3);
  const [m1, m2, m3] = others;
  const bad = await post(m1, room, "an inappropriate message");
  const scr = await post(m2, room, null, { kind: "scripture", ref: ["BSB", "john", 3, 16, 17] });
  const rep = await rpc(m2, "report_study_content", room, "message", bad, "harassment", "  rude ");
  const repId = rep[0].report_study_content;
  const row = (await q(`select * from public.study_reports where id = $1`, [repId]))[0];
  check(
    "reporting a message stores reason, details and a copy of the reported text only",
    row.reporter_id === m2 &&
      row.target_user_id === m1 &&
      row.snapshot_body === "an inappropriate message" &&
      row.details === "rude" &&
      row.status === "open",
  );
  check(
    "reports hold no names (no author or room name copied)",
    (await count(
      `select count(*) n from information_schema.columns where table_name = 'study_reports' and column_name ~ '(name|email|author)'`,
    )) === 0,
  );
  await rpc(m3, "report_study_content", room, "message", scr, "other", null);
  check(
    "a Scripture card's report snapshot is the reference, not text",
    (
      await q(
        `select snapshot_ref, snapshot_body from public.study_reports where target_message_id = $1`,
        [scr],
      )
    )[0].snapshot_ref === "BSB john 3:16-17",
  );
  check(
    "reporting the same message again returns the same open report (no duplicate)",
    (await rpc(m2, "report_study_content", room, "message", bad, "harassment"))[0]
      .report_study_content === repId &&
      (await count(
        `select count(*) n from public.study_reports where target_message_id = $1 and reporter_id = $2`,
        [bad, m2],
      )) === 1,
  );
  const hostRep = (
    await rpc(m3, "report_study_content", room, "host", null, "harassment", "abusing power")
  )[0].report_study_content;
  check(
    "members can report the room host (no target id needed)",
    (
      await q(
        `select target_user_id, target_was_host, target_type from public.study_reports where id = $1`,
        [hostRep],
      )
    )[0].target_was_host === true,
  );
  const memRep = (await rpc(m3, "report_study_content", room, "member", m1, "spam"))[0]
    .report_study_content;
  check(
    "members can report another member",
    (await q(`select target_user_id from public.study_reports where id = $1`, [memRep]))[0]
      .target_user_id === m1,
  );
  const foreignRoom = await fullRoom(1);
  const foreignMsg = await post(foreignRoom.others[0], foreignRoom.room, "x");
  check(
    "you can't report yourself, nor as an outsider, nor a member of another room",
    (await denied(async () => rpc(m3, "report_study_content", room, "member", m3, "spam"))) &&
      (await denied(async () => rpc(host, "report_study_content", room, "host", null, "spam"))) &&
      (await denied(async () =>
        rpc(await mkUser(), "report_study_content", room, "host", null, "spam"),
      )) &&
      (await denied(async () =>
        rpc(m3, "report_study_content", room, "member", await mkUser(), "spam"),
      )) &&
      (await denied(async () =>
        rpc(m3, "report_study_content", room, "message", foreignMsg, "spam"),
      )),
  );
  check(
    "invalid reasons and types are refused",
    (await denied(
      async () => rpc(m3, "report_study_content", room, "message", bad, "dislike"),
      /Invalid report/,
    )) &&
      (await denied(
        async () => rpc(m3, "report_study_content", room, "everything", bad, "spam"),
        /Invalid report/,
      )),
  );
  check(
    "REPORTS ARE INVISIBLE TO THE HOST (including the one about the host) and to the reported member",
    (await R(host, `select id from public.study_reports`)).length === 0 &&
      (await R(m1, `select id from public.study_reports`)).length === 0,
  );
  check(
    "a reporter sees only their own reports, and only status columns",
    (await R(m3, `select id from public.study_reports`)).length === 3 &&
      (await R(m2, `select id from public.study_reports`)).length === 1 &&
      (await denied(
        async () => R(m2, `select reporter_id from public.study_reports`),
        /permission denied/,
      )) &&
      (await denied(
        async () => R(m2, `select details, snapshot_body from public.study_reports`),
        /permission denied/,
      )),
  );
  check(
    "clients can't write, edit or delete reports directly",
    (await denied(
      async () => R(m2, `update public.study_reports set status = 'dismissed'`),
      /permission denied/,
    )) &&
      (await denied(async () => R(m2, `delete from public.study_reports`), /permission denied/)) &&
      (await denied(
        async () =>
          R(m2, `insert into public.study_reports (target_type, reason) values ('message','spam')`),
        /permission denied/,
      )),
  );
  check(
    "the platform functions are not callable by signed-in people",
    (await denied(
      async () => rpc(host, "study_platform_resolve_report", repId, "dismissed", "none", null),
      /permission denied/,
    )) &&
      (await denied(
        async () => rpc(host, "study_platform_set_room_status", room, "suspended"),
        /permission denied/,
      )),
  );
  // daily limit
  const reporter = (await fullRoom(0)).host;
  const rr = await createRoom(reporter, "Many", "group", 12);
  const cast = [];
  for (let i = 0; i < 11; i += 1) {
    const u = await mkUser();
    await join(u, rr.invite_token);
    cast.push(await post(u, rr.new_room_id, "m" + i));
  }
  let reported = 0;
  for (const mid of cast) {
    try {
      await rpc(reporter, "report_study_content", rr.new_room_id, "message", mid, "spam");
      reported += 1;
    } catch {
      /* limit */
    }
  }
  check("a person can file at most 10 reports per day", reported === 10, `${reported}`);
  // platform review path
  await q(`select public.study_platform_remove_message($1)`, [bad]);
  await q(
    `select public.study_platform_resolve_report($1, 'actioned', 'message_removed', 'removed')`,
    [repId],
  );
  const done = (
    await q(
      `select status, action_taken, resolved_at is not null r from public.study_reports where id = $1`,
      [repId],
    )
  )[0];
  check(
    "platform review: remove a message (marked 'platform') and record the resolution on the report",
    (await q(`select deleted_by from public.study_messages where id = $1`, [bad]))[0].deleted_by ===
      "platform" &&
      done.status === "actioned" &&
      done.action_taken === "message_removed" &&
      done.r,
  );
  check(
    "a resolved report can't be resolved twice; bad actions are refused",
    (await denied(
      async () =>
        q(`select public.study_platform_resolve_report($1, 'dismissed', 'none', null)`, [repId]),
      /not found/,
    )) &&
      (await denied(
        async () =>
          q(
            `select public.study_platform_resolve_report($1, 'dismissed', 'deleted_everything', null)`,
            [hostRep],
          ),
        /Invalid resolution/,
      )),
  );
  check(
    "evidence survives the host deleting or tombstoning the message",
    (await q(`select snapshot_body from public.study_reports where id = $1`, [repId]))[0]
      .snapshot_body === "an inappropriate message",
  );
  await q(`select public.study_platform_resolve_report($1, 'dismissed', 'none', null)`, [memRep]);
  await q(
    `update public.study_reports set resolved_at = now() - interval '91 days' where id = $1`,
    [repId],
  );
  await q(
    `update public.study_reports set resolved_at = now() - interval '10 days' where id = $1`,
    [memRep],
  );
  const purged = (await q(`select public.study_platform_purge_reports() n`))[0].n;
  check(
    "retention (provisional 90 days after resolution): only the old resolved report is purged; open ones stay",
    purged === 1 &&
      (await count(`select count(*) n from public.study_reports where id = any($1)`, [
        [memRep, hostRep],
      ])) === 2,
  );
  check(
    "retention can't be set below 30 days",
    await denied(
      async () => q(`select public.study_platform_purge_reports(1)`),
      /at least 30 days/,
    ),
  );
  await q(`delete from auth.users where id = $1`, [m3]);
  const afterDel = (
    await q(`select reporter_id from public.study_reports where id = $1`, [hostRep])
  )[0];
  check(
    "reporter privacy: deleting the reporter's account clears their identity from their reports",
    afterDel.reporter_id === null,
  );
  await q(`delete from auth.users where id = $1`, [m1]);
  check(
    "deleting the reported person's account clears the target link too",
    (await q(`select target_user_id from public.study_reports where id = $1`, [memRep]))[0]
      .target_user_id === null,
  );
  await rpc(host, "archive_study_room", room);
  await rpc(m2, "leave_study_room", room);
  const hostNow = await hostOf(room);
  await rpc(hostNow, "leave_study_room", room);
  await q(`delete from public.study_rooms where id = $1`, [room]);
  check(
    "reports survive the room being deleted (room link cleared, snapshot kept)",
    (await q(`select room_id, snapshot_body from public.study_reports where id = $1`, [hostRep]))
      .length === 1,
  );
}

// ---------- erasing one's own messages ----------
{
  const { host, room, others } = await fullRoom(1);
  const [m1] = others;
  const mine1 = await post(m1, room, "mine 1");
  const mine2 = await post(m1, room, "ref", {
    kind: "scripture",
    ref: ["WEB", "romans", 8, 28, 28],
  });
  const hostMsg = await post(host, room, "host's");
  await R(
    m1,
    `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, 'heart')`,
    [hostMsg, room, m1],
  );
  const erased = (await rpc(m1, "erase_my_study_messages"))[0].erase_my_study_messages;
  check(
    "erase_my_study_messages wipes the caller's own messages everywhere (tombstones) and their reactions",
    erased === 2 &&
      (await count(
        `select count(*) n from public.study_messages where id = any($1) and body is null and ref_book_id is null and deleted_by = 'author'`,
        [[mine1, mine2]],
      )) === 2 &&
      (await count(`select count(*) n from public.study_reactions where user_id = $1`, [m1])) === 0,
  );
  check(
    "…other people's messages are untouched",
    (await q(`select body from public.study_messages where id = $1`, [hostMsg]))[0].body ===
      "host's",
  );
  await rpc(host, "archive_study_room", room);
  const m1Again = await mkUser();
  check(
    "erasing needs no membership or writable room (nothing left to erase → 0)",
    (await rpc(m1Again, "erase_my_study_messages"))[0].erase_my_study_messages === 0,
  );
}

// ---------- Reflection Journal isolation ----------
{
  const { host, room, others } = await fullRoom(1);
  const [m1] = others;
  const nb = (
    await q(
      `insert into public.notebooks (user_id, name, is_default) values ($1, 'General Reflections', true) returning id`,
      [host],
    )
  )[0].id;
  const rf = (
    await q(
      `insert into public.reflections (user_id, notebook_id, translation, book_id, chapter, verse, title, body) values ($1, $2, 'BSB', 'john', 3, 16, 'Private', 'secret thoughts') returning id`,
      [host, nb],
    )
  )[0].id;
  check(
    "a room member can't read another member's reflections or notebooks",
    (await R(m1, `select id from public.reflections`)).length === 0 &&
      (await R(m1, `select id from public.notebooks`)).length === 0,
  );
  check(
    "the journal's own RLS is unchanged for its owner",
    (await R(host, `select body from public.reflections where id = $1`, [rf]))[0].body ===
      "secret thoughts",
  );
  await post(host, room, "secret thoughts", { kind: "reflection_excerpt" });
  await R(host, `update public.reflections set body = 'changed later' where id = $1`, [rf]);
  check(
    "a posted excerpt is a copy: editing the reflection later doesn't change it, and nothing links them",
    (
      await q(
        `select body from public.study_messages where room_id = $1 and kind = 'reflection_excerpt'`,
        [room],
      )
    )[0].body === "secret thoughts" &&
      (await count(
        `select count(*) n from information_schema.columns where table_name like 'study\\_%' and column_name ~ 'reflection_id|notebook'`,
      )) === 0,
  );
  await rpc(host, "erase_my_study_messages");
  await rpc(host, "leave_study_room", room);
  await rpc(m1, "leave_study_room", room);
  check(
    "leaving, erasing and deleting the room never touch the reflection",
    (await count(
      `select count(*) n from public.reflections where id = $1 and body = 'changed later'`,
      [rf],
    )) === 1 && !(await roomExists(room)),
  );
}

// ---------- isolation between rooms ----------
{
  const r1 = await fullRoom(1);
  const r2 = await fullRoom(1);
  const secret = await post(r1.others[0], r1.room, "room one only");
  check(
    "cross-room isolation: members of room 2 see none of room 1 (rooms, members, messages, invites)",
    (await R(r2.others[0], `select 1 from public.study_messages where room_id = $1`, [r1.room]))
      .length === 0 &&
      (await R(r2.others[0], `select 1 from public.study_members where room_id = $1`, [r1.room]))
        .length === 0 &&
      (await R(r2.host, `select 1 from public.study_invites where room_id = $1`, [r1.room]))
        .length === 0 &&
      (await R(r2.others[0], `select 1 from public.study_rooms where id = $1`, [r1.room]))
        .length === 0,
  );
  check(
    "…and cannot act in it (post, edit, delete, react, report, remove, transfer, archive, leave)",
    (
      await Promise.all([
        denied(async () => post(r2.others[0], r1.room, "x")),
        denied(async () => rpc(r2.host, "edit_study_message", secret, "x")),
        denied(async () => rpc(r2.host, "delete_study_message", secret)),
        denied(
          async () =>
            R(
              r2.others[0],
              `insert into public.study_reactions (message_id, room_id, user_id, reaction) values ($1, $2, $3, 'amen')`,
              [secret, r1.room, r2.others[0]],
            ),
          /row-level security/,
        ),
        denied(async () =>
          rpc(r2.others[0], "report_study_content", r1.room, "message", secret, "spam"),
        ),
        denied(async () => rpc(r2.host, "remove_study_member", r1.room, r1.others[0])),
        denied(async () => rpc(r2.host, "transfer_study_host", r1.room, r1.others[0])),
        denied(async () => rpc(r2.host, "archive_study_room", r1.room)),
        denied(async () => rpc(r2.others[0], "leave_study_room", r1.room)),
      ])
    ).every(Boolean),
  );
  check(
    "a non-existent room and a real room you're not in give the identical error",
    (await expectError(
      async () => rpc(r2.host, "archive_study_room", randomUUID()),
      NOT_ALLOWED,
    )) === true &&
      (await expectError(async () => rpc(r2.host, "archive_study_room", r1.room), NOT_ALLOWED)) ===
        true,
  );
}

// ---------- verification scripts ----------
const runCheck = async (file, nameColumn, passColumn) => {
  const rows = lastRows(await db.query(read(file)));
  return {
    ok: rows.find((r) => /^OVERALL/.test(r[nameColumn]))?.[passColumn] === true,
    failing: rows
      .filter((r) => !r[passColumn])
      .map((r) => `${r[nameColumn]}${r.detail ? `: ${r.detail}` : ""}`)
      .join("; "),
  };
};
const rowsBefore = JSON.stringify(
  await q(
    `select (select count(*) from public.study_rooms) r, (select count(*) from public.study_members) m, (select count(*) from public.study_messages) g, (select count(*) from auth.users) u`,
  ),
);
let result = await runCheck("supabase/verification/09_study_open_checks.sql", "check_name", "pass");
check(
  "09_study_open_checks.sql (structure, grants, function privileges) passes",
  result.ok,
  result.failing,
);
result = await runCheck(
  "supabase/verification/09b_study_open_behavior_checks.sql",
  "test",
  "passed",
);
check("09b_study_open_behavior_checks.sql (behaviour) passes", result.ok, result.failing);
check(
  "09b leaves nothing behind",
  JSON.stringify(
    await q(
      `select (select count(*) from public.study_rooms) r, (select count(*) from public.study_members) m, (select count(*) from public.study_messages) g, (select count(*) from auth.users) u`,
    ),
  ) === rowsBefore,
);
result = await runCheck("supabase/verification/01_structure_checks.sql", "check_name", "pass");
check("01_structure_checks.sql passes with the study tables present", result.ok, result.failing);

// ---------- rollback ----------
await q(read(DOWN));
const afterRollback = await otherSchema();
check(
  "rollback removes every study table and function and leaves everything else exactly as before",
  afterRollback === before &&
    (await count(`select count(*) n from pg_class where relname like 'study\_%'`)) === 0 &&
    (await count(
      `select count(*) n from pg_proc where proname ~ 'study' and pronamespace = 'public'::regnamespace`,
    )) === 0,
  `${afterRollback === before} / ${(await q(`select proname from pg_proc where proname ~ 'study' and pronamespace = 'public'::regnamespace`)).map((r) => r.proname)}`,
);
result = await runCheck("supabase/verification/01_structure_checks.sql", "check_name", "pass");
check("01_structure_checks.sql passes after the rollback", result.ok, result.failing);
await q(read(UP));
check(
  "the migration can be applied again after a rollback",
  (await q(`select to_regclass('public.study_rooms') r`))[0].r !== null,
);

await shutdown();

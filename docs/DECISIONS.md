# Decisions

Short records of choices worth not re-litigating. Newest last. Longer write-ups: `docs/audit/`.

- **Independent Supabase project** (`shoztcflucpnfenohgcr`) replaces the Lovable one; old project is
  never touched. Migrations are applied by file, after a dry run, with explicit approval.
- **Guest vs account storage:** guests use localStorage; signed-in data is RLS tables only, never cached
  on the device (sign-out removes cached queries). Each account feature sits behind a `*-schema.ts` switch
  so code can ship before its migration.
- **Guest merge needs consent** (shared devices): verified user, per-batch session re-check,
  insert-or-ignore (account data wins), device copies removed only after server confirms.
- **History:** one table, `kind` verse|chapter, `NULLS NOT DISTINCT` unique key so upserts are atomic;
  chapter counted after 4 s on the page.
- **Highlights:** one per user, translation and verse; 5 stored colours ("clear" deletes).
- **Journal:** one reflection per verse + translation; notebooks live in existing screens (notebook
  sheet + Saved "Show → Reflections"); deleting a notebook moves notes to undeletable "General
  Reflections"; new users start with General only; explicit Save (no autosave); saves compare the loaded
  `updated_at` so an older copy never overwrites a newer one.
- **Hebrews** is grouped with the General Epistles. Books page reveals a group's remaining books on
  scroll (no "more below" button).
- **Offline:** service worker and IndexedDB downloads shipped in Batch 1F (Production on by `OFFLINE_IN_PRODUCTION`).
- **Theme:** monochrome light/dark with brand accents; drop-cap chapter number on verse 1.
- **Workflow:** commit/push only on request and only the relevant files; previews are not promoted;
  `docs/` carries session state to keep context small.
- **Lovable retired (2026-10-23):** `testing/vercel-mobile-preview` is authoritative. Old `origin/main` (`c6caa12`) is
  preserved as `archive/lovable-main` and tag `legacy/lovable-main-c6caa12` and is never merged. `main` will become
  Production by a keep-our-tree merge (`-s ours`) then a plain fast-forward (no force-push); the testing branch stays
  the Preview branch. `@lovable.dev/vite-tanstack-config` is kept for now; replacing it is a separate task. The old
  Supabase project guard (`scripts/check-free-search-env.mjs`) stays.
- **Production cutover done (2026-10-25):** PR #2 (`a9f8908`) replaced the Lovable `main` with the Verse Snap app via a
  keep-our-tree merge (both histories kept, no force-push). `main` = Production, GitHub default and Vercel Production Branch (first Production deployment succeeded);
  `testing/vercel-mobile-preview` = development and Preview. Branch protection on `main` is still to be configured. Lovable code and `.lovable/` stay out; the archive branch and tag are the only copies.
- **Repository cleanup, phase 1 (2026-10-25):** design exports (Stitch HTML/CSS/screenshots) never go in the repo: they are
  git-ignored and only images the app uses live in `public/`. "Stitch" in code names (`stitch-icons`, `font-stitch`,
  `variant="stitch"`) is live app code, not a prototype; do not rename it for its own sake. `@lovable.dev/vite-tanstack-config`
  stays until a separate, approved task replaces it.
- **Lovable build wrapper removed (2026-10-26):** `vite.config.ts` lists the plugins directly (Tailwind, tsconfig paths,
  TanStack Start with client import protection and the `server` entry, Nitro on build only, React) with `lightningcss`, the
  `@` alias, dedupe, and dev server `host "::"` / port **8080** kept (8080 is on the Supabase and Google OAuth redirect
  lists). Nitro now picks its target from the environment only: Vercel (`VERCEL=1`) output is byte-identical to before;
  a local build with no environment variables is a Node server instead of the old Cloudflare default. Lovable-only
  extras (sandbox detection, error loggers, assets proxy, devtools injection) are gone. The retired-project guards stay.
- **Study Together S1 (2026-10-26, local only):** rooms use `study_type` (open|guided) + `room_format` (solo|duo|group);
  the host is a member row with a commit-time exactly-one-host invariant and deterministic succession (earliest
  `joined_at`, then user id) with a visible timeline notice; account deletion detaches messages (author NULL),
  `erase_my_study_messages()` is the opt-in erase path (needs the future delete-account flow); messages are written
  only through functions (15-minute edit, tombstones, one-level replies); join failures are counted persistently;
  reports are invisible to hosts, 90-day post-resolution retention is provisional pending owner/legal review.
  Nothing applied to Supabase yet. See `docs/audit/STUDY_TOGETHER_S1.md`.
- **One search, no labels (2026-12-02, owner):** with `VITE_YOUVERSION_DISCOVER` on, `/search` is a single
  unlabelled search: references (typed, from the URL, or a chip) open the reader directly and never reach
  YouVersion; words and topics go to YouVersion search; any YouVersion failure (offline, 429, refused, off on the
  server) quietly falls back to Verse Snap's own search for that query. Verse Snap search is kept (it is the
  fallback, and the only search when the flag is off). The mode switch and `?mode=` are gone; the "powered by
  YouVersion" footer was removed, while publisher notices and image credit lines stay (licence).
- **Tab bar (2026-12-02, owner):** Home · Bible · Saved · Profile. History moved into Profile (reachable signed
  out); Profile is the former Settings screen (address stays `/settings`): account and History first, then settings.
- **Search every version, no picker (2026-12-02, owner):** the NIV/AMP chips are gone; each search asks every
  YouVersion edition (one verses request each per page, in parallel), interleaves by rank and lists each verse
  once, shown/opened in the reader's translation if it is a YouVersion edition, else NIV. One edition failing still
  shows the other's results. Topics and image ids come from AMP (NIV forbids verse images), with AMP's notice
  under the images. Costs one extra verses request per page. Verse Snap's own editions (WEB/ASV/BSB) are not
  mixed in. `?t=` is dropped from search URLs.
- **Saved search bar hidden until asked (2026-12-02, owner):** the header search icon shows the bar in its usual
  place (focused); tapping it again hides the bar and clears the search.

# Next task

*Update this file at the end of every milestone; it is the first thing a new session reads.*

## Current objective
**Repository cleanup, then resume Phase B.** The Production cutover is complete: PR #2 merged
2026-10-25 (`a9f8908`), so `main` now holds the Verse Snap application (tree identical to the former
`testing/vercel-mobile-preview` tip `e76f824`) and keeps the old Lovable history as a parent.
- **Branch ownership:** `main` = Production and the GitHub default branch. `testing/vercel-mobile-preview` =
  development and Preview. Lovable is retired; its old `main` (`c6caa12`) lives only at `archive/lovable-main` and tag
  `legacy/lovable-main-c6caa12` and is never merged into the app.
- **Confirmed by the owner:** GitHub default branch is `main`; Vercel Production Branch is `main`; the first Production
  deployment from `main` succeeded and the app works in Production.
- **Pending:** `main` branch protection (not configured). After the docs PR merges, sync
  `testing/vercel-mobile-preview` with `main`.
- **Repository cleanup:** Phase 1 (unused assets/icons, ignore rules) and Phase 1B (unused shadcn `ui/` files and
  31 packages) are merged. Phase 2 (this branch, `chore/remove-lovable-vite-config`): `vite.config.ts` is now native
  Vite plugins and `@lovable.dev/vite-tanstack-config` is gone; Lovable independence is complete once it merges and
  the Vercel Preview build is confirmed.
- **Housekeeping:** `prod/pre-main-cutover-306bf67` backup tag was never created; skip unless wanted.

## Study Together S1 (prepared locally, awaiting owner review)
Branch `feature/study-together-s1` (committed and pushed). Open Study DB foundation is written and passes the isolated
harness (`npm run test:db:study`, 171 checks) but is **not applied anywhere**. Details, risks and the proposed
apply sequence: `docs/audit/STUDY_TOGETHER_S1.md`. Next: owner review, then a separate approval for
`db push --dry-run` / apply. No Study UI exists yet (`STUDY_TOGETHER_ENABLED=false`).

## YouVersion editions (NIV, AMP): merged to `main`
NIV and AMP behind `VITE_YOUVERSION_TRANSLATIONS` (off by default; set in Vercel Preview for the branch and in
Production). Design, limits and the open licence conditions: `docs/audit/YOUVERSION_YV1.md`. Preview plan:
`docs/audit/YOUVERSION_PREVIEW_CHECKLIST.md`. Publisher answers for the Open items are still pending.

## One search + Profile tab: branch `feature/one-search-profile-tab` (from `main`, not committed)
Owner-approved (see `docs/DECISIONS.md`, 2026-12-02): one unlabelled search powered by YouVersion with references
opened directly and a quiet fallback to Verse Snap search; tabs Home · Bible · Saved · Profile, History inside
Profile; search looks in every YouVersion edition (no NIV/AMP picker); Saved search bar hidden until the search
icon is tapped. Verified: tsc, unit tests, lint (changed files), build + bundle check, e2e `youversion-discover` (mock,
60/60), `discover-off`, `mobile-smoke`, `saved-history`, `saved-hubs`, `journal`. Not updated: the manual-only
`youversion-discover-live.mjs` still expects the old mode switch. Next: owner review, then commit/push on request.
**Before Production:** Discover blockers below still apply (separate YouVersion key + agreed quota; terms incl.
whether a "powered by YouVersion" credit is required), and the fallback is only as good as Verse Snap word search
(shows "being prepared" wherever its index is off).

## Discover Search: merged to `main` (PR #15 merge, behind `VITE_YOUVERSION_DISCOVER`)
Design, verified endpoints, request volume, quota safeguards and blockers: `docs/audit/YOUVERSION_DISCOVER.md`;
Stitch spec: `docs/design/DISCOVER_SEARCH_STITCH_SPEC.md`. Mock browser suite: `npm run test:e2e:youversion-discover`.
**Blocker:** reader and Discover share one YouVersion key and quota (`429`, `Retry-After: 300` seen in testing): a
separate Preview key and an agreed quota are needed before Preview with real traffic or public use.

## Done and live
- Free Bible Search (WEB/ASV/BSB), Reflection Journal (1C), Reader improvements and Saved hubs (1D),
  cross-references (1E), offline Bible reading (1F: IndexedDB downloads + service worker, in Production,
  owner-tested). Details in `docs/PROJECT_STATUS.md`.

## Pending follow-ups
- (Done on `feature/study-together-s1`) QA pass fixes: Reflect blocks the editor for a missing verse with "Search Manually";
  KJV `¶` stripped in `assembleVerseText`; shorter Compare/References/Reflection headers; Compare hides the
  empty "Greek Root Nuance" card; generic route loader says "Loading…"; `/reset-password` shows an
  expired-link state without a recovery session. Still open: Voice/Scan have no no-device state to verify on a
  phone; scan backdrop image has a baked-in "Camera Unrecognized" dialog.
- Phase B remaining: router calibration + evaluation on the existing index (recommended first), then KJAV
  indexing (needs the UK rights decision), credits line, Romans verse map.

## After that
Phase B / KJAV / BBE / FBV items need separate approval (`docs/PROJECT_STATUS.md`).

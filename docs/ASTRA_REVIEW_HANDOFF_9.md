# Astra Review Handoff — Phase 9: Release Checks, Account Controls & Category Color Sync

**Date:** 2026-12-16
**Base Commit:** `b39ecf9` (Phase 8) + Astra's preserved uncommitted fixes
**Scope:**
- **9A** — Everyday reliability verification, short-viewport slash-menu scroll root-cause fix, early `Ctrl/Cmd+K` layout-effect registration fix, and hot-path typing smoothness polish (with **Ninja Cursor 100% untouched**)
- **9B** — Reset account data design review (coverage table + threat model), proposed Migration 007 (in `supabase/migrations/proposed/`), isolated client implementation & 5-step modal dialog (**strictly disabled in production by default**), and disposable-account mandatory test suite
- **9C** — Category color sync client + backup/restore + proposed Migration 008 (in `supabase/migrations/proposed/`)
- **9D** — Personal release-candidate verification suite, visual audit screenshots, standalone production benchmark, and rollback plan
- **9E** — Optional personal MP3 import **explicitly deferred** until the core release is stable

**Deployment / Live DB Status:** **NOT deployed.** Production Vercel deployment (`https://super-productivity-sigma.vercel.app`) and live Supabase database were **not** touched. Zero migrations applied to production; proposed SQL migrations live safely inside `supabase/migrations/proposed/` for explicit review and separate owner approval.

---

## 1. Preserved Astra Uncommitted Work & Pick-up Verification

All uncommitted fixes Astra left in the working tree were preserved intact and verified before adding Phase 9 changes:
- Astra's final color-picker accessibility adjustment (`src/features/goals/category-colors.tsx`, `goals-dialog.tsx`, `goals.css`, `dashboard.tsx`, `panel.tsx`, `ardeo-streak.tsx`, `e2e/dashboard.spec.ts`) — verified `5/5` passing in `e2e/dashboard.spec.ts`, `0` TypeScript errors, `0` Biome errors.
- Astra's real two-tab `Update` button lifecycle test (`e2e/pwa-update-lifecycle.spec.ts`), focus/Deep Work/ambience hardening (`timer-engine.ts`, `deepwork.ts`, `ambience-engine.ts`, `pomodoro-card.tsx`, `src/main.tsx`, `use-focus-mode.ts`), and `modules.css` slash-menu sizing — all preserved and passing.

---

## 2. Slice 9A — Everyday Reliability & Typing Smoothness Improvements

### Root-Cause Fixes Found During 9A Verification
1. **Slash-menu keyboard scroll flicker in short viewports (`src/features/modules/extension.tsx`):**
   - **Cause:** `showTooltip.compute([menu], ...)` returned a fresh `Tooltip` object on every `ArrowDown`/`ArrowUp` (`index` change), forcing CodeMirror to tear down and recreate `.sp-commands` (resetting `scrollTop = 0`) on every arrow press.
   - **Fix:** Switched `tooltip` to a `StateField<Tooltip | null>` that returns the same `Tooltip` reference when only `hit.index` changes, so `TooltipView.update()` runs synchronously and scrolls the active `[aria-selected="true"]` option into view with zero DOM teardown and zero `.cm-scroller` scroll shift.
   - **Verification:** New test in `e2e/slash-menu-positioning.spec.ts` verifies stepping through all 8 options with `ArrowDown`, wrapping in both directions (`ArrowDown` last→first, `ArrowUp` first→last), keeping every selected option strictly inside `.sp-commands` bounds on `390×480` without scrolling the editor, Escape, touch tap, literal `/ `, and code fences.
2. **Early `Ctrl/Cmd+K` listener registration race (`src/utils/hooks/use-command-k.ts`):**
   - **Cause:** `useMarkdownEditor` mounts `.cm-content` synchronously in `useLayoutEffect`, while `useCommandK` registered its `keydown` listener in passive `useEffect`, allowing an immediate `Ctrl/Cmd+K` right after initial paint to miss under load (observed twice in `e2e/pages.spec.ts` under 2-worker parallel execution).
   - **Fix:** Switched the `keydown` registration in `useCommandK` to `useLayoutEffect`. Full 91-test Playwright suite passed `91/91` with zero retries afterward.

### Typing Smoothness Hot-Path Optimizations (Requested by User — Ninja Cursor 100% Untouched)
Per the user's explicit request to make typing feel even smoother while leaving **Ninja Cursor completely untouched** (`git diff -- src/features/editor/codemirror/cursor-layer.ts src/utils/hooks/use-cursor-motion.ts` is empty):
1. **`src/features/menu/system-menu.tsx`:** Extracted `<DocumentStatsRows />` (`useCharCount` + `useWordCount`) so it mounts **only** when `System → Activity & history` is open. Previously, `useWordCount()` ran `Intl.Segmenter` over the entire document on **every single keystroke** even with the System menu closed, re-rendering all of `SystemMenu` on every character typed.
2. **`src/features/editor/multi/dock-menu.tsx`:** Gated `humanPreview(doc.content, 5, 110)` behind `dockActive` and wrapped `DocumentDock` with `React.memo`. Previously, `DocumentDock` ran Markdown/tag/`@timeRange` regex parsing for up to 5 pages on every keystroke even while the dock cards were collapsed (`scale: 0`, `opacity: 0`).
3. **`src/page/editor-page.tsx`:** Removed the top-level `useAtomValue(editorContentAtom)` subscription so single-editor keystrokes never re-render the full `EditorPage` shell; `editorContent` is read on demand via `getDefaultStore().get(editorContentAtom)` only when `CommandMenu` is open.

---

## 3. Slice 9B — Reset Account Data (Design Review, Coverage Table, Threat Model & Isolated Build)

**Production Gate:** Strictly **DISABLED in production** via `isAccountResetFeatureEnabled()` (`import.meta.env.VITE_ENABLE_ACCOUNT_RESET === "true"`, default `false`). When disabled, `Reset account data…` is not rendered in `Account & sync` and `ResetAccountDialog` returns `null` (verified both in unit/browser tests and visually on `mobile-430-light-account-no-reset-in-prod.png`).

### Complete Reset Coverage Table (Migrations `001–006` + Client Persistence)

| Surface / Table | Owner-Scoped | Action on Reset | Preserved? |
| --- | --- | --- | --- |
| `auth.users`, `auth.identities`, `auth.sessions` | Yes (Supabase Auth) | Untouched | **YES** (login & auth intact) |
| `public.user_profiles` | `owner_id = auth.uid()` | Reset `started_date`, `single_content`, `active_document_id`, `preferences`; increment `revision` & `workspace_generation`; set `last_reset_at` | Minimal identity row kept |
| `public.documents` (active, daily & trashed) | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.document_orders` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.goal_categories` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.goals` (active, archived, `target_history`) | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.goal_targets` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.tasks` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.task_completions` (live + historical activity) | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.goal_entries` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.calendar_blocks` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.pinned_modules` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.snapshots` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared |
| `public.sync_operations` & `public.sync_changes` | `owner_id = auth.uid()` | `DELETE WHERE owner_id = auth.uid()` | Cleared (no old payloads) |
| Supabase Storage buckets | None exist | N/A | N/A |
| Client `localStorage` (`sp:user-<id>:*`) | Account-scoped prefix | Exact prefix deletion (`sp:user-<id>:*`) — never `localStorage.clear()` | Cleared; auth (`sp:supabase-auth*`), Guest (`ephe:*`/`sp:guest:*`), and other accounts (`sp:user-<other>:*`) untouched |
| Client IndexedDB (`super-productivity-user-<id>`, `...-calendar-...`, `...-sync-...`) | Account-scoped DB names | Scoped `deleteDatabase` with `onblocked` handle detection & cleanup lock | Cleared; guest & other accounts untouched |
| Running Focus timers & Ambience audio | Active runtime | Immediately halted via `stopFocusRuntimeForSignOut()` + sibling-tab `BroadcastChannel("sp:account-reset")` | Stopped |
| Externally downloaded `.json` backups / hosting PITR backups | Outside app control | Clearly disclosed in UI & handoff (hosting backup retention follows Supabase provider schedule, separate from app-level deletion) | Outside app control |

### Threat Model & Mitigations (Proposed Migration `007`)
- **Location:** `supabase/migrations/proposed/20261216000007_workspace_generation_and_reset.sql` (placed in `proposed/` so CLI migration runners cannot auto-apply before explicit owner approval).
- **Forged owner / IDOR:** `v_owner := auth.uid()` derived strictly on server; never accepts a browser-supplied user ID; RLS + challenge `PRIMARY KEY (owner_id, challenge_id)` reject cross-account tokens.
- **Stale session / unattended browser:** `sp_execute_workspace_reset` enforces JWT `iat` freshness (`<= 300s`) on the server; client reauth returns explicitly to review (no automatic execution from callback).
- **Stale review / concurrent writes:** `pg_advisory_xact_lock(hashtext('sp:workspace:' || v_owner::text))` serializes writes and resets per account; `counts_hash` rejects execution if workspace counts changed since review.
- **Zombie writes from offline devices & older production clients:** Durable `workspace_generation` increments atomically in the reset transaction. `sp_assert_sync_generation` rejects both stale generations (`p_expected_generation <> v_current_gen`) AND legacy clients omitting `p_expected_generation` once `workspace_generation > 1` with `generation_mismatch`. A `BEFORE INSERT OR UPDATE` trigger (`sp_guard_direct_write_generation`) protects direct table writes too.
- **Lost response / double click / blocked IndexedDB:** Durable `sp:reset-pending:<userId>` + `sp_get_workspace_reset_status(operation_id)` lets the client query the exact operation outcome without issuing a second reset. If local IndexedDB deletion is blocked by another tab, the workspace stays cleanup-locked and retries local cleanup only without repeating server deletion.

### Mandatory 9B Test Coverage (`src/features/sync/reset.test.ts` + `reset-dialog.browser.test.ts`)
Verified with disposable synthetic accounts `acct-A`, `acct-B`, and `guest`:
- Production flag default `false` (UI hidden, dialog renders nothing).
- Preflight blockers: offline, unsupported backend, unsaved edits, pending sync, quota/recovery error, wrong workspace scope.
- Wrong phrase, expired auth (`> 300s`), forged owner (`acct-B` using `acct-A`'s challenge), stale counts after concurrent write, interrupted DB transaction rollback.
- **Decisive Test:** Offline Device B (`gen=1`) + legacy production client (`expectedGeneration=undefined`) both rejected with `generation_mismatch` after Account A resets (`gen=1 → 2`) and creates a new note; new note survives untouched; Account B, Guest data, and Account A auth token remain 100% intact.
- Lost network response recovery + blocked IndexedDB cleanup retry without advancing generation twice.

---

## 4. Slice 9C — Category Color Sync

- **Proposed Migration `008`:** `supabase/migrations/proposed/20261216000008_category_color_sync.sql` (adds optional `color text CHECK (...)` to `public.goal_categories`, validates against the 8 palette names, and uses `CASE WHEN v_has_color THEN v_cat_color ELSE public.goal_categories.color END` so older clients omitting `color` never wipe synced colors).
- **Client Integration:**
  - `Category.color?: CategoryColor` in `src/features/goals/model.ts`; validated helpers `validCategoryColor`, `resolveCategoryColor`, `reconcileRemoteCategoryColor` in `src/features/goals/category-colors.tsx`.
  - `goals-dialog.tsx` persists color changes to both `goalsAtom` (triggering automatic sync) and `categoryColorsAtom` (preserving offline/pre-migration local persistence).
  - `dashboard.tsx` and `panel.tsx` resolve colors via `resolveCategoryColor`, keeping Overview strictly Jade (`#1fae86`).
  - `engine.ts` mirrors synced server colors into `categoryColorsAtom`, imports existing local non-Jade choices **only** when the server omits `color`, and cleans up `categoryColorsAtom` on category deletion.
  - `backup.ts` validates optional `category.color` on export/restore (rejecting invalid palette names while preserving valid colors across clean-profile restore).
  - `scope.ts` explicitly registers `"sp:category-colors"` in `SCOPED_LOCAL_KEYS` for sign-out and reset cleanup.
- **Tests:** `src/features/goals/category-color-sync.test.ts` verifies palette validation, Jade fallback, Overview preservation, older-client omission preservation, one-time local import only when server has no color, and deterministic server-wins conflict handling.

---

## 5. Slice 9D — Complete Verification Results & Visual Audit

### Automated Verification Matrix

| Check | Scope / Environment | Result |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | Full TypeScript typecheck | **PASS (0 errors)** |
| `pnpm lint` | Biome lint across 240 files | **PASS (0 errors, 84 warnings, 84 infos — 0 new warnings)** |
| `pnpm exec vitest run src --browser.headless --maxWorkers=1` | Node unit + Chromium browser integration tests | **PASS — 35/35 files, 290/290 tests (17.23s)** |
| `pnpm build` | Production build + Workbox PWA precache | **PASS — 156 precached entries (`reset-dialog` 9.57 kB lazy chunk, disabled in prod)** |
| `pnpm exec playwright test --workers=2 --reporter=line --timeout=65000` | Full Playwright E2E suite (desktop + mobile emulation, two-build real PWA update, mock Supabase, offline) | **PASS — 91/91 tests (3.6m, 0 failures, 0 retries, 0 runtime errors)** |
| `node scripts/benchmark-editor.mjs` | Standalone production key-to-paint benchmark | **PASS — 8/8 profiles PASS** |

### Production Editor Key-to-Paint Benchmark (Before vs After Typing Smoothness Polish)

Environment: AMD Ryzen 9 5900HS (16 cores), Windows 11 (`win32 10.0.26300 x64`), Chromium production preview build.

| Profile | Lines | Phase 8 p50 / p95 (ms) | Phase 9 p50 / p95 (ms) | Phase 9 max (ms) | LongTasks | Target |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `desktop-1x` | 100 | 9.3 / 16.0 | **7.9 / 15.3** | 15.6 | 0 | `<32ms` (**PASS**) |
| `desktop-1x` | 1,000 | 8.2 / 16.0 | **8.8 / 15.6** | 16.4 | 0 | `<32ms` (**PASS**) |
| `desktop-1x` | 5,000 | 17.8 / 19.3 | **18.0 / 20.2** | 24.4 | 0 | `<32ms` (**PASS**) |
| `desktop-1x` | 10,000 | 17.6 / 18.8 | **18.0 / 19.9** | 24.0 | 0 | `<32ms` (**PASS**) |
| `mobile-4x` | 100 | 13.5 / 15.6 | **13.7 / 17.9** | 18.5 | 0 | `<50ms` (**PASS**) |
| `mobile-4x` | 1,000 | 13.6 / 16.8 | **13.9 / 16.7** | 18.8 | 0 | `<50ms` (**PASS**) |
| `mobile-4x` | 5,000 | 11.8 / 15.6 | **11.6 / 16.1** | 16.7 | 1 | `<50ms` (**PASS**) |
| `mobile-4x` | 10,000 | 11.8 / 16.6 | **11.8 / 15.5** | 16.1 | 1 | `<50ms` (**PASS**) |

### Visual Audit Screenshots (Manually Inspected)
Captured outside `public/` in `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\98bc4965-a32d-46ce-aa84-561ae75437f6\scratch\phase9-screenshots\`:
- `mobile-390x480-dark-slash-scrolled.png` — short viewport slash menu scrolled cleanly to `Deep Work` with zero clipping.
- `mobile-320-dark-dashboard-overview-jade.png` — Overview stays Ardeo Jade (`#1fae86`) at 320px.
- `mobile-320-dark-dashboard-gym-iris.png` — Gym category renders Iris (`#9780ec`) cleanly at 320px.
- `mobile-320-dark-goals-color-picker.png` — 8-swatch color picker fits 320px cleanly with accessible check & focus ring.
- `tablet-768-light-dashboard-study-ocean.png` — Study category Ocean (`#419be1`) in light mode across streak card, progress bar, and calendar legend.
- `desktop-1440-dark-blank-rc.png` — active blank writing surface remains completely uncluttered.
- `mobile-430-light-account-no-reset-in-prod.png` — confirms `Reset account data…` is not exposed in production builds.

### Backup Coverage (Honest Inventory)
- **Included:** Active pages, daily pages, trashed pages, page order, tasks, task completions, historical activity, categories (including optional `color`), goals (including `targetHistory`), goal entries (including focus-logged `focus:<sessionId>` entries), calendar blocks, snapshots, pinned non-ephemeral modules, and `started_date`.
- **Excluded (device-local):** Active/paused Pomodoro timer state, ambient audio playback state/prefs, local recovery history copies (`sp:recovery-history`), auth tokens, and externally downloaded files.

### Test Honesty Statement
- **Verified locally:** Node unit tests, Chromium browser integration tests, real two-build production Service Worker update test, Playwright desktop + mobile emulation E2E (`91/91`), mock Supabase sync tests, synthetic disposable-account reset tests (`acct-A`/`acct-B`/`guest`), and production preview benchmarks.
- **Not verified here (requires explicit authorization / real hardware):** Live Supabase end-to-end sync latency/Realtime-vs-polling measurement on a real isolated Supabase project, live application of proposed migrations `007`/`008`, and physical Android/iOS hardware checks.

---

## 6. Rollback Plan

1. **Client rollback:** Revert the Phase 9 commit cleanly (`git revert <commit>`) and redeploy the previous build. Because `Reset account data…` is disabled in production and migrations `007`/`008` are NOT applied, client rollback is zero-risk and leaves existing localStorage, IndexedDB, and Supabase `001–006` data 100% compatible.
2. **Future rollback after Proposed Migration `007` is approved & applied:** Keep the server `workspace_generation` column and `sp_guard_direct_write_generation` trigger active even if the UI flag is toggled off, so stale clients can never resurrect reset data.
3. **Future rollback after Proposed Migration `008` is approved & applied:** Keeping `goal_categories.color` nullable preserves full compatibility with older clients that ignore the column.

---

## 7. Physical-Device Verification Checklist (Before Production Release)

- [ ] **Android Chrome & Installed PWA (portrait + landscape):** Verify launch background (no white flash/strips), safe-area insets, software keyboard open/close, Browse pages first/last row Trash→Confirm→Undo, slash-menu arrow/touch selection, category color picker, and two-revision Update toast.
- [ ] **iOS Safari & Add-to-Home-Screen PWA:** Verify first-tap Web Audio playback, `16px` inputs (no auto-zoom), lock-screen Pomodoro timestamp recovery, and audio interruption recovery.
- [ ] **Live Isolated Test Account Sync (Laptop ↔ Phone):** Verify bidirectional live sync latency, note whether Realtime or fallback polling delivered updates, verify offline queue replay, separate-line merge, overlapping-edit Recovery History, and sign-out private data purge.
- [ ] **Owner Approval Gates (Separate):**
  - Review & approve `supabase/migrations/proposed/20261216000008_category_color_sync.sql` before enabling cross-device category color sync in production.
  - Review & approve `supabase/migrations/proposed/20261216000007_workspace_generation_and_reset.sql` + run live disposable-account decisive test before ever setting `VITE_ENABLE_ACCOUNT_RESET=true` in production.
  - **9E (Personal MP3 import):** Deferred cleanly until after core release stabilizes.

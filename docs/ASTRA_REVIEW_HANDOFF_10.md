# Astra Review Handoff — Phase 9.1 (Release Blockers) & Phase 10 (10A Google Calendar + 10B Web Push)

**Date:** 2026-12-16
**Reviewable Stage Commits (local `main`, NOT deployed, NOT pushed to production):**
1. **Stage 1 — Phase 9.1 Release Blockers:** `81e5fb5` (`fix(sync): resolve Phase 9.1 release blockers (007 generation/reauth/privileges, 008 category colors, real Postgres verifier)`)
2. **Stage 2 — Phase 10A Google Calendar Mirroring & Reminders:** `b52e7a4` (`feat(calendar): implement Phase 10A Google Calendar one-way mirroring and reminders (feature-flagged off)`)
3. **Stage 3 — Phase 10B Installed App Web Push Reminders:** `9cba266` (`feat(notifications): implement Phase 10B opt-in Web Push reminders (feature-flagged off)`)

**Production Safety Status:**
- **Zero production deployments** (`https://super-productivity-sigma.vercel.app` untouched).
- **Zero production database migrations applied** — all proposed SQL lives under `supabase/migrations/proposed/` (`007`, `008`, `009`, `010`).
- **Zero real accounts reset, zero live calendars connected, zero real push notifications sent.**
- **All external/destructive controls remain disabled by default:**
  - `VITE_ENABLE_ACCOUNT_RESET` defaults to `false`
  - `VITE_ENABLE_GOOGLE_CALENDAR` defaults to `false`
  - `VITE_ENABLE_WEB_PUSH` defaults to `false`
- **9E (Personal MP3 import):** Remains deferred as instructed.
- **Ninja Cursor:** Untouched (`cursor-layer.ts` and `use-cursor-motion.ts` unchanged).

---

## 1. Preserved Astra Local Fixes

All uncommitted local fixes Astra left before Phase 9.1 were preserved intact inside Stage 1 (`81e5fb5`):
- `src/features/goals/category-colors.tsx`: `categoryPayload()` omitting `color` for untouched legacy rows and emitting explicit `"Jade"` when clearing an existing color.
- `src/features/goals/goals-dialog.tsx` & `goals.css`: Category-matched `<progress>` bars with `forced-colors: active` fallback.
- `src/features/modules/modules.css`: Single highlighted slash-menu command (`aria-selected="true"`), subtle underline-only hover for pointer devices on unselected items.
- `src/features/sync/transport.ts` & `engine.ts`: `supportsCategoryColors?: boolean` bootstrap capability gate and `reconcileRemoteCategoryColor` integration.

---

## 2. Stage 1 — Phase 9.1 Release Blockers Resolved (`81e5fb5`)

### 2.1 Proposed Migration `007` (`supabase/migrations/proposed/20261216000007_workspace_generation_and_reset.sql`)
Every blocker Astra identified has been implemented in real executable PostgreSQL (no unused helpers, no pseudocode):
- **Active `sync_push_batch` integration & overload safety:** Dropped legacy 2-arg `sync_push_batch(text, jsonb)` and replaced with `sync_push_batch(p_device_id text, p_operations jsonb, p_expected_generation bigint DEFAULT NULL)` so:
  - Legacy 2-arg clients work cleanly while `workspace_generation = 1` and are rejected with `generation_mismatch` once `workspace_generation > 1`.
  - New 3-arg clients pass `p_expected_generation` and set transaction-local `sp.verified_owner` + `sp.verified_generation` so legitimate post-reset saves at `gen = 2` pass through `sp_guard_direct_write_generation` cleanly!
- **One shared per-owner advisory transaction lock:** `pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0))` shared across `sync_push_batch`, `sp_prepare_workspace_reset`, `sp_execute_workspace_reset`, and `sp_guard_direct_write_generation`.
- **Generation returned everywhere:** `sync_bootstrap()`, `sync_pull_changes()`, and `sync_push_batch()` all return `workspaceGeneration`.
- **Server-verified deliberate reauthentication (NO JWT `iat` shortcut!):**
  - `sp_prepare_workspace_reset` binds the challenge to `(owner_id, session_id)` and always returns `reauthRequired: true`.
  - New Edge Function `supabase/functions/workspace-reset-reauth/index.ts` verifies the caller's Bearer token with `/auth/v1/user`, verifies interactive password or OTP credentials against Supabase Auth for that exact account, and invokes `service_role`-only `sp_mark_workspace_reset_reauthenticated(p_owner, p_challenge_id, p_session_id, p_method)`.
  - `sp_execute_workspace_reset` rejects execution unless `reauth_verified_at` is within 5 minutes AND `reauth_session_id = session_id = auth.jwt()->>'session_id'`.
- **Revision + counts review fingerprint:** `sp_workspace_reset_state(p_owner)` hashes BOTH counts AND table revision sums/maxes + `sync_changes` `max(seq)` so **same-count edits** (e.g., editing text on an existing page) invalidate stale reviews (`40001`).
- **Privilege lockdown:** `REVOKE ALL FROM PUBLIC, anon, authenticated` on `sp_workspace_reset_state(uuid)`, `sp_guard_direct_write_generation()`, and `sp_mark_workspace_reset_reauthenticated(...)`; `GRANT EXECUTE TO service_role` only on the reauth marker; `GRANT SELECT` only (with `FORCE ROW LEVEL SECURITY`) on challenge/operation tables.
- **No `pgcrypto` schema fragility:** Uses core `gen_random_uuid()` instead of `gen_random_bytes()`, avoiding Supabase `extensions` search_path failures.

### 2.2 Client Transport, Durable Outbox & Session-Fenced Generation Recovery
- `src/features/sync/outbox.ts`: Stamps `workspaceGeneration` onto each `OutboxOperation` at enqueue time (**never relabeled** across resets), persists `workspaceGeneration` in IndexedDB `meta`, and provides atomic `clearWorkingStateForGeneration(nextGen)`.
- `src/features/sync/transport.ts`: Parses `generation_mismatch` into `SyncGenerationMismatchError`; passes `p_expected_generation` **only** when the server advertises `workspaceGeneration` (maintaining 100% compatibility with current production migrations `001–006`!).
- `src/features/sync/engine.ts`: Checks `workspaceGeneration` on `bootstrap`, `pullChanges`, `pushBatch`, and cross-tab `BroadcastChannel("sp:account-reset")`. On mismatch:
  1. Fences in-flight callbacks (`sessionGeneration++`) and pauses writes immediately.
  2. Preserves all pending pre-reset edits separately recoverable in `sp:reset-quarantine:<userId>` + Recovery History (never relabeled, never pushed to the new generation).
  3. Clears ONLY that owner's stale working state (leaving auth, Guest, and other accounts intact).
  4. Fetches fresh server state at the new generation and resumes cleanly.

### 2.3 Proposed Migration `008` (`supabase/migrations/proposed/20261216000008_category_color_sync.sql`)
Replaced draft comments with **full executable SQL** built cleanly on `006 + 007`:
- **3-state color semantics:**
  1. Legacy unset (`color IS NULL`) → omits `color` key in `sync_bootstrap` and `sync_changes`.
  2. Explicit `'Jade'` (`color = 'Jade'`) → persisted as `'Jade'` (no longer collapsed to `NULL`) and returned as `'color': 'Jade'`.
  3. Seven other named colors (`Ocean`, `Iris`, `Rose`, `Ember`, `Honey`, `Lagoon`, `Moss`) → validated and returned canonically.
- **Legacy client omission preservation:** When `NOT (v_payload ? 'color')`, `ON CONFLICT` preserves stored `goal_categories.color` AND `sp_record_change` emits `sp_build_category_payload(v_owner, v_entity_id)` so change feeds always carry canonical stored colors.
- **Optimistic concurrency on `goal_category`:** Stale `baseRevision` returns `status: 'conflict'` with canonical `remotePayload`; `SyncEngine` resolves deterministically without overwriting newer server colors.
- **Capability flag & zero repeated startup uploads:** `sync_bootstrap()` publishes `supportsCategoryColors: true`; client imports a local non-Jade preference at most ONCE for unset rows and performs **zero** uploads on subsequent startups (verified in `src/features/sync/generation-fencing.browser.test.ts`).

---

## 3. Stage 2 — Phase 10A: Google Calendar with Reminders (`b52e7a4`)

- **Feature Gate:** `isGoogleCalendarFeatureEnabled()` (`VITE_ENABLE_GOOGLE_CALENDAR === "true"`, default `false`). Editor stays 100% unchanged.
- **Single Account & sync row:** Quiet `Google Calendar…` row in `Account & sync` opening `GoogleCalendarDialog` (lazy-loaded chunk) with:
  - Explicit pre-consent scope explanation (dedicated `Super Productivity` secondary calendar, one-way mirroring — Google edits do not flow back, no Gmail/inbox/other calendars/invites).
  - Live preview count of future exportable scheduled events.
  - Default reminder selector (`Off`, `At start`, `5`, `10`, `15`, `30` min before), `Private titles` toggle, `Alert source` selector (`Google` / `App notifications` / `Both`), disconnect option defaulting to keeping exported events, and quiet reconnect callout ONLY when `status === "reconnect_required"`.
- **Per-block reminder override:** Compact `Reminder` `<select>` added to `BlockForm` (`src/features/calendar/block-form.tsx`) persisting `reminderMinutes?: number | null` on both manual blocks (`calendar_blocks`) and typed paper blocks (`Document.scheduleInstants`).
- **Canonical schedule reconciliation (`src/features/calendar/canonical-schedule.ts`):** Traces `schedule.ts`, `local-time.ts`, and `storage.ts`; merges typed ranges, retained blocks, and manual blocks by stable `(ownerId, blockId)`; deduplicates manual vs paper blocks sharing a `taskId`; ignores unscheduled tasks and trashed pages; preserves IANA `timeZone` and exact epoch instants across travel, DST gaps/repeated hours, and overnight ranges; cancels future reminders on early completion/trash/delete and restores once on undo.
- **Proposed Migration `009` (`supabase/migrations/proposed/20261216000009_google_calendar_sync.sql`):**
  - Separate server-only `public.google_calendar_credentials` table (`REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT ALL TO service_role`) so browser clients can never read encrypted OAuth tokens.
  - `google_calendar_connections`, `google_calendar_oauth_states` (PKCE + state + owner binding), `google_calendar_event_links` (one stable Google event ID per block), `google_calendar_jobs` (transactional outbox), and `AFTER INSERT OR UPDATE OF workspace_generation` reset cleanup trigger.
- **Edge Functions:**
  - `supabase/functions/google-calendar-oauth/index.ts` — PKCE S256, exact callback allowlist, `calendar.app.created` scope, dedicated secondary calendar creation, WebCrypto AES-256-GCM encryption of refresh/access tokens, Google token revocation on disconnect.
  - `supabase/functions/google-calendar-worker/index.ts` + `src/features/calendar/google-sync-core.ts` — coalescing, revision/generation checks, idempotent `privateExtendedProperty=spBlockId=<id>` probe before insert (prevents duplicates after ambiguous timeouts), same-event `PATCH` on move/resize, `401`/`invalid_grant` → `reconnect_required`, bounded backoff, never touches unrelated events.

---

## 4. Stage 3 — Phase 10B: Installed App Notifications without Google (`9cba266`)

- **Feature Gate:** `isWebPushFeatureEnabled()` (`VITE_ENABLE_WEB_PUSH === "true"`, default `false`).
- **Single Service Worker preserved:** Added `public/push-sw.js` imported via `workbox.importScripts: ["push-sw.js"]` in `vite.config.ts`. Preserves the exact existing Workbox `generateSW` prompt update lifecycle and single SW registration (verified by passing `e2e/pwa-update-lifecycle.spec.ts`).
- **Opt-in UX (`src/features/notifications/notifications-dialog.tsx` & `web-push.ts`):**
  - Never asks `Notification.requestPermission()` on page load — only after clicking **Enable on this device**.
  - Explicitly handles unsupported browsers, non-HTTPS contexts, iOS Safari **Add to Home Screen** requirement, blocked permission guidance (editor remains fully functional), `Send test`, `Disable on this device`, lock-screen privacy toggle (off by default — generic `"Scheduled block · Starting in X min"` text), and honest notice that OS battery/network conditions may delay delivery.
  - Detaches device subscription cleanly on sign-out (`signOutAccount` in `src/features/sync/auth.ts`), account switch (`sp_register_push_subscription` detaches prior owner for same endpoint), and workspace reset (`user_profiles_push_reset_cleanup` trigger).
  - Ownership-verified deep linking in `src/page/editor-page.tsx` (`resolveVerifiedNotificationDeepLink`) checks both `auth.user.id` and `accountIdFromScope(scope)` before opening Calendar to `(date, blockId)`.
- **Proposed Migration `010` (`supabase/migrations/proposed/20261216000010_web_push_reminders.sql`) + Edge Function (`supabase/functions/web-push-dispatch/index.ts`) + Pure Scheduler (`src/features/notifications/push-scheduler.ts`):**
  - Durable `push_reminder_jobs` uniquely keyed by `(owner_id, workspace_generation, block_id, block_revision, remind_at_ms, subscription_id)` — zero in-tab timers for closed-app alerts!
  - Server dispatch rechecks generation, active subscription, delivery window (`15 min` grace), and latest block status/revision before delivery; automatically retires `404`/`410` subscriptions; worker RPCs locked strictly to `service_role`.

---

## 5. Complete Automated Verification Results

| Suite / Command | Environment | Result |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | Full TypeScript strict check | **PASS (0 errors)** |
| `pnpm lint` | Biome lint across 260 files | **PASS (0 errors, 84 warnings, 84 infos — 0 new warnings)** |
| `node scripts/verify-proposed-migrations.mjs` | **Real disposable PostgreSQL 19.0 (PGlite WASM)** applying `001–006` + proposed `007`, `008`, `009`, `010` with real `anon`/`authenticated`/`service_role` roles & `FORCE ROW LEVEL SECURITY` | **PASS — 4/4 suites** (caught & fixed a real `AFTER INSERT` vs `AFTER UPDATE` reset-trigger bug on accounts without prior `user_profiles` rows!) |
| `pnpm build` | Production Vite + Workbox PWA build | **PASS (11.51s, 160 precached entries; `reset-dialog`, `google-calendar-dialog`, `notifications-dialog` lazy-split & unused when flags off)** |
| `pnpm exec vitest run src --browser.headless --maxWorkers=1` | Node unit + Chromium browser integration tests | **PASS — 40/40 files, 301/301 tests (22.54s)** |
| `pnpm exec playwright test --workers=2 --reporter=line --timeout=65000` | Full Playwright E2E suite (desktop + mobile emulation, real 2-build PWA update with `push-sw.js`, mock Supabase, offline) | **PASS — 91/91 tests (3.4m, 0 failures, 0 retries, 0 runtime errors)** |

---

## 6. Visual Audit Screenshots (Manually Inspected)

Captured outside `public/` in `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\98bc4965-a32d-46ce-aa84-561ae75437f6\scratch\phase10-screenshots\`:
- `mobile-320-dark-goals-progress.png` — 320px dark: Iris (`Gym`) and Ocean (`Study`) category-matched progress bars, 44px touch targets, zero clipping/overflow.
- `landscape-667x375-dark-slash-menu.png` — 667×375 short landscape dark: single highlighted slash-menu item, opaque surface, zero clipping above footer.
- `tablet-768-light-calendar-reminder.png` — 768×1024 tablet light: `BlockForm` with compact `Reminder` selector cleanly aligned with Date/Start/End and visible focus ring.
- `desktop-1440-dark-blank-editor.png` — 1440×900 desktop dark: blank writing page remains 100% uncluttered.
- `desktop-1440-light-account-disabled-flags.png` — 1440×900 desktop light: `Account & sync` stays minimal; unconfigured external/destructive controls remain hidden.

---

## 7. Honest Status Matrix: Verified vs Mocked vs Unconfigured / Hardware Required

| Capability | Completed & Verified Locally | Mocked / Synthetic Only | Unconfigured / Needs Live Infra or Physical Hardware |
| --- | --- | --- | --- |
| **9.1 SQL (`007` + `008`)** | Verified on **real disposable PostgreSQL** (`001–008`), real roles/RLS/privileges/triggers/conflicts | `workspace-reset-reauth` HTTP fetch verified logically; not deployed to live Supabase yet | Needs disposable Supabase project test + owner approval before applying `007`/`008` to production |
| **9.1 Client Sync Generation Fencing & Category Colors** | Verified in Chromium browser integration (`generation-fencing.browser.test.ts`), Vitest (`301/301`), Playwright (`91/91`) | Mock Supabase transport in local tests | **Hardware recheck required (item 9.1.4):** signed-in laptop ↔ installed phone live sync using test account (latency, typing while receiving, offline reconnect, block move, color switch, sign-out) |
| **10A Google Calendar (`009` + OAuth + Worker + UI)** | Canonical schedule, DST/overnight/dedup, `BlockForm` reminder override, `GoogleCalendarDialog` UI, real Postgres `009` schema/privileges/triggers | Google Calendar v3 API calls verified via `MockGoogleCalendarProvider` (Walk 6–7 → 7–8 → complete → undo, 504 idempotency, 401 revoke, reset cleanup) | Requires Google Cloud OAuth Client (`calendar.app.created`), redirect allowlist, 32-byte `GCAL_TOKEN_ENCRYPTION_KEY`, deploying `google-calendar-oauth` & `google-calendar-worker` Edge Functions, cron trigger, and setting `VITE_ENABLE_GOOGLE_CALENDAR=true` |
| **10B Web Push (`010` + `push-sw.js` + Dispatcher + UI)** | `push-sw.js` imported into single Vite PWA SW (`e2e/pwa-update-lifecycle.spec.ts` passing), capability/iOS detection, privacy-safe payloads, ownership-verified deep linking, real Postgres `010` schema/triggers | Push delivery & `410 Gone` retirement verified via mock `WebPushSender` & `NotificationsDialog` Chromium test | Requires VAPID ES256 keypair, deploying `web-push-dispatch` Edge Function + cron schedule, setting `VITE_WEB_PUSH_VAPID_PUBLIC_KEY` + `VITE_ENABLE_WEB_PUSH=true`, and **physical Android + iOS Home Screen PWA closed-app/locked-screen testing** |
| **9E Personal MP3 Import** | Explicitly deferred | N/A | Deferred until core release is stable |

---

## 8. Configuration Instructions (Only When Explicitly Approved by Owner)

### 8.1 Phase 9.1 — Account Reset Reauth (`007`) & Category Color Sync (`008`)
1. Deploy `supabase/functions/workspace-reset-reauth` with `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `ALLOWED_ORIGINS`.
2. Apply `007` and `008` to a **disposable staging Supabase project first**, run the live decisive test with synthetic accounts A/B, and verify zero startup re-uploads.
3. Keep `VITE_ENABLE_ACCOUNT_RESET` unset (`false`) until staging passes and owner explicitly approves enabling the UI control.

### 8.2 Phase 10A — Google Calendar (`009`)
1. Create a Google Cloud OAuth 2.0 Web Client requesting ONLY `https://www.googleapis.com/auth/calendar.app.created` with exact redirect URI `https://<production-domain>/auth/google-calendar/callback`.
2. Generate a 32-byte base64 AES-256-GCM key (`GCAL_TOKEN_ENCRYPTION_KEY`) and a `WORKER_SHARED_SECRET`.
3. Set Edge Function secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_ALLOWLIST`, `GCAL_TOKEN_ENCRYPTION_KEY`, `WORKER_SHARED_SECRET`, `ALLOWED_ORIGINS`.
4. Apply `009`, deploy `google-calendar-oauth` and `google-calendar-worker`, schedule `google-calendar-worker` (e.g., every 1 minute via pg_cron/scheduler), then set `VITE_ENABLE_GOOGLE_CALENDAR=true` when approved.

### 8.3 Phase 10B — Web Push (`010`)
1. Generate a VAPID P-256 keypair (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT=mailto:<owner>`).
2. Set Edge Function secrets on `web-push-dispatch`: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `WORKER_SHARED_SECRET`, `ALLOWED_ORIGINS`.
3. Apply `010`, deploy `web-push-dispatch`, schedule cron dispatch every 1 minute, then set `VITE_WEB_PUSH_VAPID_PUBLIC_KEY` and `VITE_ENABLE_WEB_PUSH=true` when approved.
4. **Known OS limitation:** Mobile OS Doze/battery optimization, background app limits, and offline networks can delay Web Push delivery; never market Web Push as hard real-time alarm clock accuracy.

---

## 9. Rollback Instructions (Per Slice)

- **Client-only rollback (before any proposed SQL is applied):** Revert commits cleanly in reverse order (`git revert 9cba266 b52e7a4 81e5fb5`) or disable individual feature flags (`VITE_ENABLE_WEB_PUSH=false`, `VITE_ENABLE_GOOGLE_CALENDAR=false`, `VITE_ENABLE_ACCOUNT_RESET=false`). Existing `001–006` production data remains 100% unaffected.
- **After Proposed `007` is applied:** Even if `VITE_ENABLE_ACCOUNT_RESET` is turned back off, **keep** `user_profiles.workspace_generation` and `sp_guard_direct_write_generation` active so stale devices can never resurrect reset data.
- **After Proposed `008` is applied:** `goal_categories.color` is nullable; older clients omitting `color` continue functioning cleanly without schema downgrade.
- **After Proposed `009` is applied:** Set `VITE_ENABLE_GOOGLE_CALENDAR=false`, pause `google-calendar-worker` cron; existing exported Google Calendar events stay intact in the user's secondary calendar by default.
- **After Proposed `010` is applied:** Set `VITE_ENABLE_WEB_PUSH=false`, pause `web-push-dispatch` cron; removing `importScripts: ["push-sw.js"]` cleanly restores the exact prior Workbox SW on next user-confirmed PWA update.

---

## 10. Physical-Device Verification Checklist (Required Before Release Approval)

- [ ] **9.1.4 Live Laptop ↔ Installed Phone Sync (disposable test account only):** Type while receiving remote edits, disconnect & reconnect offline, move a time block, switch category colors (including explicit reset to Jade), sign out and verify private data purge; record sync latency, Realtime vs polling delivery, device model, OS/browser version, and build SHA.
- [ ] **10A Staging Google Calendar (disposable Google account):** Connect secondary `Super Productivity` calendar, verify `Walk @6am - @7am` exports once, move to `7–8` on phone and confirm old 6:00 alert is gone and only one 7:00 alert fires, test offline move + reload, early completion, undo, and disconnect keeping events.
- [ ] **10B Staging Web Push (physical Android PWA + iOS Home Screen PWA):** Verify permission prompt never fires on load, verify iOS Safari Home Screen guidance before install, enable on installed app, test closed-app & locked-screen delivery (confirming private generic text by default), tap notification to confirm ownership-checked Calendar jump, test two devices, permission denied, and logout detachment.

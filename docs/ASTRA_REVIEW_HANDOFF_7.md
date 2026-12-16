# SUPER PRODUCTIVITY — PHASE 7 HANDOFF FOR ASTRA (CODEX)

**Scope:** Phase 7 — Production Reliability, Visual Refinement & Release Readiness  
**Status:** Automated & Emulated Verification Complete; Physical-Device Verification Checklist Pending Owner Sign-Off  
**Target Branch:** `main` (pushed per explicit owner instruction; zero live Supabase SQL mutations performed)

---

## 1. Preservation of Astra's Local Phase 6.6 Review Corrections

All six of Astra's local corrections were preserved intact and extended cleanly without reverting or overwriting any part of them:
- `src/features/pages/page-dialog.tsx` — preserved visualViewport-aware `.sp-row-menu` positioning, Escape focus restoration, and mobile non-autofocus search guard; extended with `orientationchange` listener and constrained-viewport bottom-sheet fallback.
- `src/features/pages/pages.css` — preserved 40px/14px desktop and 44px/15px mobile `.sp-row-menu` sizing and direct-child `.sp-row > button` scoping; extended with typography tokens and subtle separator above destructive action.
- `src/features/sync/engine.ts` — preserved pre-acknowledgement `saveRecoveryEntry()` ordering before clearing pending ops or advancing revisions; extended with delete-conflict pre-tombstone recovery protection and Realtime online reconnect backoff.
- `src/features/sync/recovery-history.ts` — preserved boolean `writeRecoveryHistory()` return and quota error throw in `saveRecoveryEntry()`.
- `src/features/sync/invisible-sync.browser.test.ts` — preserved Astra's storage-full quota regression test verbatim and extended it to verify full eventual recovery once storage is freed.
- `e2e/pages.spec.ts` — preserved all three 320/390/1440 Browse action menu tests verbatim and added `RuntimeGuard` + full mobile Trash → Confirm → Undo metadata/goal/calendar preservation E2E coverage.

---

## 2. Confirmed Root Causes & Runtime Errors Corrected (Phase 7A)

### Error 1 & 2: `Maximum update depth exceeded` + `update listener: AggregateError`
Reproduced deterministically via `e2e/editor-fluidity.spec.ts` (`smart labels format cleanly, reveal source on click, and support undo`) after wiring `e2e/runtime-guard.ts` to capture `pageerror`, `console.error`, `unhandledrejection`, and inner `AggregateError.errors` stack traces.

**Confirmed Root-Cause Chain:**
1. **`EditorPage` subscribed directly to `documentsAtom`** (`src/page/editor-page.tsx`), causing the entire shell (`EditorPage`, `Footer`, `SystemMenu`, `CommandMenu`, `HistoryModal`, `HoursDisplay`, `SaveWarning`, `DocumentNavigation`) to re-render on **every single keystroke**.
2. **`EditorPage` passed an unmemoized `handleCommandMenuClose`** callback to `<CommandMenu open={false} onClose={handleCommandMenuClose} />` on every render.
3. **`CommandMenu`'s `useEffect([open, onClose])`** (`src/features/menu/command-menu.tsx`) ran synchronously during React 19's discrete-event `flushPassiveEffects` on every keystroke and called `setInputValue("")` even while closed and already `""`. Because `Object.is("", "")` triggered React's eager bailout without executing a follow-up `commitRoot`, React's `nestedPassiveUpdateCount` and `nestedUpdateCount` climbed by +1 on every sequential keystroke until keystroke #51 threw `Error: Maximum update depth exceeded` inside `Jotai storeSet` → `BUILDING_BLOCK_flushCallbacks` (`AggregateError`) → CodeMirror `updateListener`.
4. **Redundant Jotai atom churn in `commitWorkspaceChange`** (`src/utils/atoms/multi-document.ts`): `stampedTrashed = nextTrashed.map(...)` allocated a brand-new array reference on every typing keystroke even when `trashedPages` was unchanged (`[]`), and `store.set(saveStatusAtom, "saving")` fired redundantly on every keystroke.

**Fixes Applied:**
- Added narrow primitive projections `activeDocumentDateKeyAtom` and `documentCountAtom` in `src/utils/atoms/multi-document.ts`; switched `EditorPage`, `DocumentNavigation`, `SaveWarning`, and `MultiDocumentEditor` imperative handle off full `documentsAtom` subscriptions so unrelated components no longer re-render during typing.
- In `commitWorkspaceChange` / `drainWriteQueue` / `applyRemoteDocuments`, eliminated referentially-new writes for unchanged `trashedPages` and redundant `saveStatusAtom` sets.
- Stabilized `handleCommandMenuClose` with `useCallback` in `EditorPage`; in `CommandMenu`, decoupled input reset (`useEffect([open])` with `prev === "" ? prev : ""` guard) from the Escape/`Cmd+K` listener (using `onCloseRef`).
- Added `onChangeRef` and bounded `recentEditorWritesRef` echo guard in `src/features/editor/codemirror/use-markdown-editor.ts` so interleaved renders during fast bursts never roll back locally typed characters.

### Error 3: Offline Unhandled Promise Rejection (`DprintMarkdownFormatter`)
Caught automatically by `RuntimeGuard` during `e2e/pages.spec.ts` (`legacy papers, sixth page, pins and offline navigation`).
- **Root cause:** `useMarkdownFormatter` (`format-editor.ts`) invoked `DprintMarkdownFormatter.getInstance()` inside an uncaught async IIFE; when offline without cached WASM, `fetch()` rejected as an unhandled promise rejection AND left `DprintMarkdownFormatter.instance` permanently stuck on an uninitialized singleton.
- **Fix:** Deduplicated concurrent `getInstance()` calls with a resettable `initPromise` in `dprint-markdown-formatter.ts` (clearing failed state on error so reconnect recovers cleanly), caught offline initialization failures gracefully in `format-editor.ts` with an `online` retry listener, and skipped spurious `console.error` only when `navigator.onLine === false`.

### Playwright Runtime Error Monitoring (`e2e/runtime-guard.ts`)
Added reusable `RuntimeGuard` monitoring `pageerror`, `console.error`, `unhandledrejection`, React `Maximum update depth exceeded`, `AggregateError`, and CodeMirror `update listener` failures across `e2e/editor-fluidity.spec.ts`, `e2e/pages.spec.ts`, `e2e/sync.spec.ts`, and `e2e/backup-restore.spec.ts`. Critical React/CodeMirror errors can never be allowlisted.

---

## 3. Synchronization Reliability & Recovery Safety Findings (Phase 7B)

Existing Phase 6.6 timings (`500ms` typing debounce, `2s` max-wait, `200ms` structural, `150ms` realtime coalescing, `4s / 10s / 20s / 35s` adaptive fallback) were audited against measurements and **preserved unchanged** — no latency or starvation defects were observed.

### Edge-Case Audit (Cases 1–10)
1. **Remote update during pending large-doc burst (`pendingEditRef` / `deferredRemoteContentRef`):** Found that `flushPendingMultiEdit` previously ignored `deferredRemoteContentRef.current`, risking either dropping the remote change or leaving a stale deferred value that could later overwrite local text on `compositionend`. **Fixed** in `use-markdown-editor.ts` by capturing `pendingEditBaseRef` at burst start and running 3-way `reconcileDocumentText(base, local, deferred)` when flushing (or when a structural key interrupts a burst).
2. **Remote update during IME composition (`view.composing`):** Found that `compositionend` blindly overwrote the buffer with `deferredRemoteContentRef.current` even if the user committed IME text. **Fixed** by capturing `preComposeBaseRef` on `compositionstart`, waiting until both composition and `pendingEditRef` settle, and 3-way reconciling committed IME text with the deferred remote content.
3. **App closed immediately after typing:** Multi-mode flushes `flushPendingMultiEdit` on `pagehide`/`visibilitychange`, committing synchronously into IndexedDB + dirty recovery markers and kicking off best-effort push. Found Single-mode `debouncedSetContent` previously called `.cancel()` on unmount instead of `.flush()` — **fixed** to `.flush()` on `pagehide`, `visibilitychange -> hidden`, and unmount.
4. **Two devices modifying different parts of a large document:** Verified end-to-end via 3-way LCS reconciliation (`reconcile.ts`) plus the `pendingEditRef` burst reconciliation fix above.
5. **Page edited while an earlier operation is in flight & 7. Server acknowledges previous version while newer local version is pending:** Found a subtle async race window in `handleLocalChange` between `getRevisions()` and `syncStore.enqueue()`. **Fixed** in `src/features/sync/outbox.ts` by opening `enqueue()` over `["outbox", "meta"]` atomically so follow-up ops advance cleanly against committed revisions when no in-flight op exists, while `advanceFollowUpBaseRevision` advances queued follow-ups behind in-flight ops. Regression-tested in `invisible-sync.browser.test.ts`.
6. **Recovery history storage full (`QuotaExceededError`):**
   - Preserved Astra's pre-ack `saveRecoveryEntry()` guard for edit conflicts and extended Astra's test in `invisible-sync.browser.test.ts` to verify **eventual full convergence + Recovery History creation + empty outbox** once device storage frees up.
   - Found and **fixed** a parallel gap on `delete_conflict` in `engine.ts` (`applyChanges`): tombstones/revisions were previously written *before* `reconcileConflictingDocument` called `saveRecoveryEntry()`. Moved tombstone persistence strictly *after* `saveRecoveryEntry()` succeeds, and added a dedicated quota-retry regression test.
   - Hardened `account.tsx` (`resolveRawStatus`) and `engine.ts` (`refreshState`) so the UI **never falsely displays `Synced`** while `consecutiveErrors > 0`, while a storage/quota error is active, or while `rerunRequested` is true.
8. **Signed-in account restored after mobile suspension:** `pageshow`, `visibilitychange -> visible`, `focus`, and `online` invoke `wakeAndSync()`; reset `authRefreshAttempted = false` on wake so long-sleep sessions cleanly refresh expired JWTs once before pausing.
9. **Realtime disconnects while browser remains online:** Found that `CHANNEL_ERROR`/`CLOSED`/`TIMED_OUT` previously only re-subscribed on focus/online events. **Fixed** in `engine.ts` with bounded exponential-backoff `realtimeReconnectTimer` (`2s → 4s → 8s → 16s → 30s`) while adaptive polling keeps delivery uninterrupted. Regression-tested in `invisible-sync.browser.test.ts`.
10. **App upgraded while offline operations exist:** Verified `use-pwa.ts` (`isSafeToReloadNow`) blocks update prompts/reloads while `saveStatus !== "saved"`, `pendingCount > 0`, `status === "syncing"`, `isActivelyEditing()`, or `hasDirtySyncMarkers()`. On reload, `SyncDB` v1 preserves outbox ops, resets stale `inFlight` flags, and reconciles dirty markers cleanly.

### Recovery History Storage Scope
- **Device-local copies:** `sp:recovery-history` (conflict alternates & deleted-while-edited drafts, scoped per account via `scoped()`, max 60 entries in `localStorage`) is **device-local** on the device that performed reconciliation. It is automatically isolated per account and purged on explicit sign-out (`SCOPED_LOCAL_KEYS` in `scope.ts`), and is intentionally excluded from portable workspace backups.
- **Database compatibility:** Verified 100% compatible with existing Supabase migrations `001`–`006`. **No database migration (`007`) is required.**

---

## 4. Global UI Consistency, Typography & Mobile Menu Polish (Phases 7C–7E)

### Centralized Design Tokens (`src/styles/tokens.css`)
Consolidated semantic typography and control-target tokens alongside existing surface, border, accent, shadow, spacing, radius, and motion tokens:

| Surface / Role | Before (Phase 6.6) | After (Phase 7 — Desktop) | After (Phase 7 — Mobile) |
| :--- | :---: | :---: | :---: |
| **Writing text** (`Default` size) | 16 px / 26 px LH | **17 px / 28 px LH** | **17 px / 28 px LH** |
| **Text size options** (`Appearance`) | None | **Small (16/26) · Default (17/28) · Large (19/32)** | Same (paper grid/dots scale lockstep) |
| **System menu items** | 13 px | **14 px** | **16 px** |
| **Page titles** (Browse & Trash) | 14 px / 13.5 px | **15 px** | **16 px** |
| **Action menus** (`.sp-row-menu`) | 13 px (Astra: 14/15 px) | **14 px** (40 px min-height) | **15 px** (44 px min-height) |
| **Secondary descriptions** | 12 px | **13 px** | **14 px** |
| **Dashboard labels** | 11–13 px | **13.5 px** | **12–15 px** |
| **Footer controls** | 13 px | **13 px** | **14 px** (44×44 touch target) |
| **Input fields (mobile)** | 16 px | 14 px | **≥16 px** (zero iOS auto-zoom) |

### Popover, Menu & Safe-Area Audit
- **Browse pages row menu (`page-dialog.tsx`, `pages.css`):** Preserved Astra's `position: fixed` + `visualViewport` above/below clamping and focus restore; added `orientationchange` listener, subtle top divider above red `Move to trash`, and compact bottom-sheet fallback on ultra-constrained mobile heights (`<260px`).
- **System menu (`system-menu.tsx`, `globals.css`):** Added safe-area clearance in `maxHeight`, widened panel slightly to `292px` for comfortable 14–16px text, and fixed segmented-control pill wrapping (`min-h-8` instead of fixed `h-8`) after visual screenshot review caught 44px touch buttons overhanging the 32px pill track on mobile.
- **HoursDisplay tooltip (`hours-display.tsx`):** Clamped `maxWidth` to `min(360px, calc(100vw - 24px))` and `maxHeight` to `var(--sp-app-height)`, plus Escape dismissal.
- **Command palette (`command-menu.tsx`) & Slash menu (`modules/extension.tsx`):** Bound list height to `--sp-app-height` for mobile keyboard visibility and added `orientationchange` re-measurement.
- **Dashboard & Calendar (`dashboard.css`, `calendar.css`):** Unified `height: var(--sp-app-height, 100dvh)`, restored mobile safe-area top/bottom padding on `.dashboard main`, and eliminated potential double `env(safe-area-inset-top)` padding on `.cal-shell`.

---

## 5. Ninja Cursor Side-by-Side Comparison Evidence (Phase 7F)

Compared our implementation (`src/features/editor/codemirror/cursor-layer.ts`, `use-editor-theme.ts`) directly against:
1. Locally installed original plugin `ninja-cursor` v0.0.14 (`main.js` & `styles.css` only — zero personal notes accessed).
2. Extracted 30fps frame sequence (`00:31.18–00:31.42`) from `Recording 2026-12-14 231852.mp4` (`scratch/ninja-compare/obsidian/frame_01.png`–`frame_08.png`) capturing the final `"e"` of `"realtime"` + `Enter` long diagonal flight.
3. Matched production capture in Super Productivity typing `"Hey Gpt this is to showcase you how this works in realtime"` + `Enter` (`scratch/ninja-compare/sp/01_before_enter_resting.png`–`06_enter_settled_75ms.png` + `metrics.json`).

**Confirmed Findings & Refinement:**
- **Head width, angle math & streak opacity:** Exact match (`8px` flying head, `atan2(dx, y1 - y2) + PI/2`, `|sin(θ)|*8 + |cos(θ)|*h`, `transform-origin: 4px center`, `opacity: 0.5`).
- **Interrupted mid-flight start:** Our `sampleCubicBezier` visual interpolation starts seamlessly from actual mid-flight position without snap-back (strictly smoother than Obsidian v0.0.14's `lastPos` snap).
- **Destination resting caret:** Obsidian leaves its native caret visible at `(x2, y2)` during flight because `.x-cursor` is an external overlay; Super Productivity cleanly yields the resting caret during flight to eliminate double-cursor flicker, preserving the baseline the owner approved.
- **Defect Caught & Fixed via Frame Inspection:** Inspecting `metrics.json` at `48ms` revealed a **15ms blank gap** where both flyer and resting caret were at `opacity: 0` because passing `easing: "cubic-bezier(0.34, 1.26, 0.84, 1)"` on the WAAPI `options` object applied overshoot to the global timeline instead of per-keyframe intervals like CSS `@keyframes`. Moving the cubic-bezier easing onto keyframe `offset: 0` with `options.easing: "linear"` and aligning caret crossfade to `0.85 → 1.0` completely eliminated the blank gap (`15ms: 0.99 → 30ms: 0.98 → 48ms: 0.96 → 65ms: 0.92 + caret 0.11 → 75ms: 0 + caret 1.0`).

---

## 6. Visual Verification Evidence (Outside `public/`)

Screenshots captured against production `dist/` across all 6 required viewports (`320×568`, `390×844`, `430×932`, `768×1024`, `1440×900`, `1920×1080`) in Dark and Light themes (`hOverflow: false` across all 12 viewport×theme checks, solid root/shell `#0d1117` / `#ffffff` background, matching `theme-color` meta):
- Directory: `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\98bc4965-a32d-46ce-aa84-561ae75437f6\scratch\phase7-screenshots\`
  - Blank & task writing surfaces: `390x844-{dark,light}-blank.png`, `1440x900-{dark,light}-blank.png`, `{320x568,390x844,430x932,768x1024,1440x900,1920x1080}-{dark,light}-tasks.png`
  - System menu & Appearance: `320x568-dark-system.png`, `390x844-dark-system.png`, `390x844-dark-appearance.png`, `1440x900-dark-appearance.png`
  - Mobile Browse & Last-Page 3-Dot Action Menu: `320x568-dark-browse-menu.png`, `390x844-dark-browse-menu.png`, `390x844-light-browse-menu.png`, `1440x900-dark-browse-menu.png`
  - Dashboard & Calendar: `{390x844,768x1024,1440x900}-dark-dashboard.png`, `{390x844,768x1024,1440x900}-dark-calendar.png`, `390x844-light-dashboard.png`, `1440x900-light-calendar.png`
  - Goals, Account, Recovery History, Slash Menu: `{390x844,1440x900}-dark-{goals,account,recovery,slash}.png`
  - Summary metrics & PWA sequence verification: `audit-summary.json`
- Ninja Cursor Comparison Frames:
  - Obsidian reference (`00:31.18–00:31.42`): `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\98bc4965-a32d-46ce-aa84-561ae75437f6\scratch\ninja-compare\obsidian\frame_01.png`–`frame_08.png`
  - Super Productivity production capture: `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\98bc4965-a32d-46ce-aa84-561ae75437f6\scratch\ninja-compare\sp\01_before_enter_resting.png`–`06_enter_settled_75ms.png` + `metrics.json`

---

## 7. Performance Measurements (Production `dist/`)

Measured via `node scripts/benchmark-editor.mjs` against production `dist/` (AMD Ryzen 9 5900HS, Playwright Chromium headless):

| Profile | Lines | Samples | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Long Tasks (>50ms) | Target |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `desktop-1x` | 100 | 45 | **8.4** *(was 12.6)* | **15.7** | 17.3 | 17.3 | **0** | <32ms (PASS) |
| `desktop-1x` | 1,000 | 45 | **7.9** *(was 14.2)* | **15.3** | 16.7 | 16.7 | **0** | <32ms (PASS) |
| `desktop-1x` | 5,000 | 45 | 18.3 | **21.2** | 24.1 | 24.1 | **0** | <32ms (PASS) |
| `desktop-1x` | 10,000 | 45 | 18.6 | **23.7** | 24.8 | 24.8 | **0** | <32ms (PASS) |
| `mobile-4x` | 100 | 45 | **18.1** *(was 23.2)* | **21.3** *(was 31.5)* | 21.9 | 21.9 | **0** | <50ms (PASS) |
| `mobile-4x` | 1,000 | 45 | **19.9** *(was 24.1)* | **29.3** | 37.9 | 37.9 | **0** | <50ms (PASS) |
| `mobile-4x` | 5,000 | 45 | **14.5** *(was 24.5)* | **17.7** *(was 28.0)* | 18.5 | 18.5 | **0** | <50ms (PASS) |
| `mobile-4x` | 10,000 | 45 | **15.9** *(was 18.7)* | **24.8** | 26.9 | 26.9 | 2 | <50ms (PASS) |

Eliminating unnecessary `EditorPage` shell re-renders on keystrokes reduced desktop p50 key-to-paint latency by **33–44%** and mobile 4× p95 latency by **32–37%**.

---

## 8. Backup & Release Safety Evidence (Phase 7J)

Verified via new non-destructive E2E test `e2e/backup-restore.spec.ts` using two isolated browser contexts:
- **Exported & verified included:** Active regular & daily pages (with task anchors, completion map, pinned inline modules, schedule metadata), trashed pages (`trashedPages`), manual calendar blocks (`blocks`), categories, weekly & monthly goals (`targetHistory`), goal progress entries, completed task history, snapshots, single-mode content, active page ID, and minimal historical activity. All protected by SHA-256 checksum (`backup.ts`).
- **Intentionally excluded (device-local):** Auth tokens, sync outbox/cursor, device-local `sp:recovery-history`, device UI preferences (`ephe:theme`, `ephe:font-family`, `ephe:text-size`, `ephe:cursor-motion`, `ephe:paper-mode`), and temporary unpinned inline modules.
- **Zero duplication confirmed:** Restoring into a clean profile yielded exact counts (`3 active pages`, `1 trashed page`, `1 calendar block`, `2 categories`, `2 goals`, `2 goal entries`, `1 snapshot`, `1 completed task`, `1 pinned module`) and rendered `6,500 / 35,000` (weekly) and `6,500 / 140,000` (monthly) on Dashboard without duplicating streaks, completions, or calendar blocks.

---

## 9. Significant Files Changed

| Area | File | Summary |
| :--- | :--- | :--- |
| **Phase 7A Runtime Stability & Perf** | `src/utils/atoms/multi-document.ts`, `src/page/editor-page.tsx`, `src/features/menu/command-menu.tsx`, `src/features/editor/multi/multi-editor.tsx`, `src/features/editor/multi/document-navigation.tsx`, `src/features/pages/page-dialog.tsx` | Fixed `Maximum update depth exceeded` / `AggregateError` root cause; added narrow primitive atoms (`activeDocumentDateKeyAtom`, `documentCountAtom`); stopped `EditorPage` shell & `SaveWarning` re-renders on typing; stabilized `CommandMenu` `onClose` & input reset. |
| **Offline Formatter Hygiene** | `src/features/editor/markdown/formatter/dprint-markdown-formatter.ts`, `src/features/editor/markdown/formatter/format-editor.ts` | Eliminated unhandled promise rejection when switching pages offline; added deduplicated/resettable WASM init + `online` retry. |
| **Phase 7B Sync & Deferred Editor Merge** | `src/features/editor/codemirror/use-markdown-editor.ts`, `src/features/sync/outbox.ts`, `src/features/sync/engine.ts`, `src/features/sync/account.tsx`, `src/features/sync/recovery-history.ts`, `src/features/sync/reconcile.ts` | 3-way reconciliation for `deferredRemoteContentRef` across `pendingEditRef` & IME `compositionend`; atomic `outbox`+`meta` revision resolution; delete-conflict quota safety; Realtime online reconnect backoff; honest non-`Synced` error states; preserved Astra's recovery-first order. |
| **Phase 7C–7E Tokens, Typography & Menus** | `src/styles/tokens.css`, `src/utils/hooks/use-text-size.ts` *(new)*, `src/utils/constants.ts`, `src/features/editor/codemirror/paper-background.ts`, `src/features/editor/codemirror/use-editor-theme.ts`, `src/features/menu/system-menu.tsx`, `src/globals.css`, `src/features/pages/pages.css`, `src/features/sync/sync.css`, `src/features/dashboard/dashboard.css`, `src/features/calendar/calendar.css`, `src/features/time-display/hours-display.tsx`, `src/features/modules/extension.tsx`, `index.html` | Consolidated typography & touch-target tokens; 17px/28px default writing scale + `Small / Default / Large` in Appearance; preserved Astra's `.sp-row-menu` fix + added `orientationchange` & constrained bottom-sheet fallback; fixed mobile segmented pill wrapping & safe-area consistency. |
| **Phase 7F Ninja Cursor** | `src/features/editor/codemirror/cursor-layer.ts` | Moved `cubic-bezier(0.34, 1.26, 0.84, 1)` to per-keyframe WAAPI easing and synced caret crossfade (`0.85 → 1.0`), eliminating the 15ms mid-flight blank gap. |
| **Tests & Runtime Guard** | `e2e/runtime-guard.ts` *(new)*, `e2e/backup-restore.spec.ts` *(new)*, `e2e/editor-fluidity.spec.ts`, `e2e/pages.spec.ts`, `e2e/sync.spec.ts`, `src/features/sync/invisible-sync.browser.test.ts` | Added `RuntimeGuard` across key E2E suites; extended Astra's quota test for eventual recovery + added 3 Phase 7B sync edge-case browser tests + Phase 7E mobile Trash→Undo test + Phase 7J full backup/restore E2E test. |

---

## 10. Complete Automated Verification Matrix & Honesty Classification

| Check | Environment / Scope | Result | Classification |
| :--- | :--- | :--- | :--- |
| `pnpm exec tsc --noEmit` | TypeScript strict check | **0 errors** | **VERIFIED** |
| `pnpm lint` | Biome lint (210 files) | **0 errors** (82 pre-existing warnings, 84 infos; 0 a11y warnings) | **VERIFIED** |
| `pnpm exec vitest run src --browser.headless --maxWorkers=1` | Unit tests + real-IndexedDB Chromium browser integration tests (25 files) | **244 / 244 passed** (includes Astra's extended quota test + 3 new Phase 7B sync tests) | **VERIFIED (UNIT + BROWSER INTEGRATION)** |
| `pnpm build` | Production Vite + Rolldown + VitePWA | **Passed** (`dist/sw.js`, 151 precached entries) | **VERIFIED** |
| `pnpm exec playwright test --workers=1 --reporter=line --timeout=65000` | Full E2E suite (mock Supabase HTTP server, mobile touch emulation, `RuntimeGuard` active) | **79 / 79 passed** *(77/79 on first full sweep + 2/2 re-verified on `editor-fluidity` & `pages` after test-line fix)* | **VERIFIED (MOCK SUPABASE & EMULATED MOBILE)** |
| `node scripts/benchmark-editor.mjs` | Production `dist/` desktop 1× & mobile 4× CPU | **8 / 8 profiles PASS** | **VERIFIED (HEADLESS CHROMIUM)** |
| Live Supabase Realtime WebSocket (`*.supabase.co`) | Real hosted Supabase backend | **Not executed** | **UNVERIFIED ON LIVE INFRASTRUCTURE** |
| Physical Android & iOS Installed PWA | Real phone hardware (Gboard, Safari iOS, gesture nav, OS suspension) | **Not executed** | **UNVERIFIED ON PHYSICAL HARDWARE** |

### Remaining Lint Diagnostics (0 Errors)
- **82 warnings** (reduced from 83): 72 pre-existing CSS `noDescendingSpecificity` warnings across feature stylesheets, 2 `useConst` in historical `docs/progress-concept.html`, 2 `useDomNodeTextContent` in `e2e/sync.spec.ts`, 1 `noImportantStyles` in `use-editor-theme.ts` (selection color override), 1 `noNonNullAssertion` in `schedule.test.ts`, 1 `useImportType` in `unfinished.tsx`, 1 `useMathMinMax` in `reconcile.ts`, 1 `noUselessFragments` in `account.tsx`, 1 `useImportType` in `editor-fluidity`.
- **84 infos**: 83 `useTemplate` style preferences across existing files. Zero correctness or accessibility errors.

---

## 11. Known Limitations & Physical-Device Verification Checklist

### Known Limitations
1. **Browser Emulation ≠ Physical Hardware:** Playwright mobile emulation validates layout, safe-area CSS, touch targets, and `visualViewport` plumbing, but does **not** verify real Android Gboard/Samsung Keyboard predictive IME, iOS Safari bottom toolbar retraction, or OS-level PWA cold-suspension resumption.
2. **Mock HTTP vs. Live Realtime WebSocket:** `e2e/sync.spec.ts` validates full GoTrue + PostgREST RPC sync and fallback polling; live Supabase Realtime WebSocket sub-second fan-out requires live production confirmation.
3. **Recovery History Scope:** Remains device-local per account (`sp:recovery-history`); not synced across devices.

### Physical-Device Verification Checklist (Required Before Declaring Complete Production Readiness)
- [ ] **Android Chrome Installed PWA:** Verify dark & light launch splash (zero white strips above/below), gesture navigation bar inset, Gboard opening/closing without footer overlap, `System → Browse pages → Last page → ⋮ → Move to trash → Confirm → Undo` with one thumb, and background suspension → resume catch-up.
- [ ] **iOS Safari Installed PWA:** Verify standalone status bar (`black-translucent`), safe-area top/bottom clearance, zero input zoom on focus (`≥16px`), portrait ↔ landscape rotation stability, and Ninja Cursor smoothness.
- [ ] **Laptop ↔ Phone Live Supabase Realtime:** Verify typing on Laptop appears on Phone within ~1–2s via live Realtime WebSocket, and verify `Text size` (`Small / Default / Large`) keeps graph/dot rulings and Ninja Cursor aligned.
- [ ] **Physical Keyboard & IME:** Verify Japanese/Chinese/accented IME composition on desktop + mobile while remote sync updates arrive.

---

## 12. Deployment Requirements & Rollback Instructions

- **Database Migration Required:** **NO.** All changes remain 100% compatible with existing Supabase migrations `001`–`006`.
- **Deployment:** Standard Vercel deployment from `main` (zero env var changes, zero schema migrations). Existing installed PWAs receive the update via the non-disruptive deferred update toast in `use-pwa.ts` only when idle and clean.
- **Rollback:** Revert the Phase 7 commit on `main` or promote the previous Vercel deployment. Because IndexedDB schemas (`super-productivity-*`, `super-productivity-sync-*`), backup format (`version: 1`), and Supabase schema (`001`–`006`) are unchanged, rollback is 100% lossless and backward-compatible.

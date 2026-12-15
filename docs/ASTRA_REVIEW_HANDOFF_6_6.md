# SUPER PRODUCTIVITY — PHASE 6.6 HANDOFF FOR ASTRA (CODEX)

**Scope:** Phase 6.6 — Invisible Synchronization, Authentic Obsidian Ninja Cursor Restoration, Writing Performance, & Mobile Batcat Expressions  
**Status:** Ready for Independent Astra Review (Phase 7 remains paused; no live Supabase mutations or Vercel deployments performed)  
**Target Branch:** `main` (pushed per explicit owner instruction after full automated verification)

---

## 1. Confirmed Root Causes — Synchronization

Tracing a keystroke from CodeMirror (`use-markdown-editor.ts`) through `multi-document.ts`, `pages/repository.ts`, `sync/outbox.ts`, `sync/engine.ts`, `sync/transport.ts`, and back into a second device's CodeMirror instance confirmed six root causes:

1. **Continuous typing starved uploads (`engine.ts`)**: `PUSH_DEBOUNCE_MS = 1400` had no maximum-wait cap; uninterrupted typing continually reset the timer so uploads never fired until the user paused for >1.4s.
2. **Unbounded promise chaining (`engine.ts`)**: `syncQueue = syncQueue.then(...)` queued redundant full cycles instead of coalescing concurrent requests into one active cycle + a single dirty rerun flag, creating cascading delayed sync cycles.
3. **Manual conflict modals on ordinary concurrent edits (`engine.ts`)**: Any optimistic-concurrency revision mismatch (`status === "conflict"`) or pull while an outbox op existed immediately parked the document in `SyncConflict` and paused/blocked convergence until the user manually clicked `Keep both` / `Choose local` / `Choose remote` / `Sync now`. No common base text (`B`) was stored for three-way merging.
4. **Silent Realtime disconnect & missing RPC timeouts (`transport.ts`)**: Supabase Realtime subscription ignored status callbacks (`CLOSED`, `CHANNEL_ERROR`, `TIMED_OUT`), leaving devices stuck with stale subscriptions after network switches or PWA sleep; RPC calls lacked timeouts and never attempted a silent `refreshSession()` before pausing on expired JWTs.
5. **Live CodeMirror update gaps (`use-markdown-editor.ts`)**: External/remote updates could be skipped while `pendingEditRef` was active, did not tag remote transactions with `Transaction.addToHistory.of(false)` or a dedicated `remoteSyncAnnotation`, did not defer across active IME composition (`view.composing`), and did not explicitly restore `scrollTop`/`scrollLeft`.
6. **UI complexity & friction (`account.tsx`, `auth-dialog.tsx`, `sync-coordinator.tsx`)**: Signed-in Account exposed a permanent `Sync now` button, noisy timestamps/counters, and forced a `"Choose workspace"` decision modal even when signing in on a brand-new empty guest device.
7. **Multi-tab `BroadcastChannel` leak & conflict throw (`multi-document.ts`)**: `loadWorkspace()` opened a new `BroadcastChannel` without closing the prior one, and a concurrent tab write threw `"Another tab changed these pages."` instead of merging and retrying cleanly.

---

## 2. Confirmed Root Causes — Ninja Cursor & Mobile Batcat

### Ninja Cursor (`cursor-layer.ts`, `use-cursor-motion.ts`, `use-editor-theme.ts`)
Inspecting the locally installed reference plugin `ninja-cursor` v0.0.14 (`main.js`, `styles.css` only — zero personal notes accessed) confirmed four root causes:

1. **Missing directional motion-streak physics**: Original Ninja Cursor 0.0.14 uses a two-part visual effect: `75ms cubic-bezier(0.34, 1.26, 0.84, 1)` caret glide paired with an angled fading gradient streak (`.x-cursor:after`) rotated along `atan2(dx, y1 - y2) + PI/2` with thickness `|sin(angle)| * 6 + |cos(angle)| * h`. Phase 6.5 only applied a subtle midpoint `scaleX` to a 2.25px bar.
2. **Passive geometry updates cancelled active typing animations (`cursor-layer.ts`)**: A follow-up `geometryChanged` / `viewportChanged` update arriving in the same frame before `requestMeasure` executed overwrote `this.pendingMoveKind = "passive"` and `this.suppressNextAnim = true`, silently killing animations mid-keystroke.
3. **Mobile defaulted to `smooth` (`use-cursor-motion.ts`)**: `defaultCursorMotion()` returned `"smooth"` for coarse pointers instead of `"ninja"`.
4. **Incomplete IME DOM guard (`cursor-layer.ts`)**: `compositionstart` removed `sp-custom-caret-active` without hiding `.sp-cursor-caret` immediately, risking a brief double caret on browsers where `view.composing` lags `compositionstart`.

### Mobile Batcat Expressions (`companion/mind.ts`, `companion/config.ts`)
1. `mind.ts` returned early on `isCoarsePointer`, preventing pointer/tap glance reactions on phones.
2. `attentive` pose was visually almost indistinguishable from `idle` at 28px.
3. Mobile idle glances ran rarely (`6–14s`) with no `pointerdown` touch/pen curiosity reaction.

---

## 3. Significant Files Changed

| Area | File | Summary |
| :--- | :--- | :--- |
| **3-Way Reconciliation** | `src/features/sync/reconcile.ts` *(new)* | LCS three-way line merge (`reconcileDocumentText`), idempotent task/completed/module merge (`mergeDocumentRecords`), `mergeGoalRecords`, `mergeCalendarBlockRecords`. |
| **Recovery History** | `src/features/sync/recovery-history.ts` *(new)* | Account-scoped durable Recovery History (`sp:recovery-history`, max 60 deduplicated entries, Jotai atom). |
| **Sync Engine** | `src/features/sync/engine.ts` | Single coalescing scheduler, 500ms typing debounce + 2s max-wait, 200ms structural debounce, 150ms realtime coalescing, adaptive 4s–35s polling, auto 3-way conflict resolution, Realtime reconnect, multi-tab `BroadcastChannel`, one-shot token refresh, `pagehide` flush. |
| **Sync Storage & Transport** | `src/features/sync/outbox.ts`, `src/features/sync/transport.ts`, `src/features/sync/scope.ts` | Added `docBases` in existing `SyncDB` `meta` store (no schema bump), 15s RPC timeouts, Realtime status callbacks, `refreshSession()`, scoped `sp:recovery-history` purge on sign-out. |
| **Account & Recovery UI** | `src/features/sync/account.tsx`, `src/features/sync/auth-dialog.tsx`, `src/features/sync/sync-coordinator.tsx`, `src/features/sync/sync.css`, `src/features/history/history-modal.tsx` | Removed permanent `Sync now` button, calm anti-flicker statuses, collapsible `Details & restore`, automatic cloud entry on empty guest / returning account, `"Bring your notes into this account?"` prompt for populated guest, new `Recovery` tab in History modal. |
| **Live Editor & Multi-Tab** | `src/features/editor/codemirror/use-markdown-editor.ts`, `src/utils/atoms/multi-document.ts`, `src/features/modules/panel.tsx` | `remoteSyncAnnotation` + `Transaction.addToHistory.of(false)` minimal-diff remote updates preserving caret/selection/scroll/IME; closed leaked `BroadcastChannel` & auto-retry tab merge; `scheduledTaskDocsAtom` prevents inline Agenda rerenders on prose edits. |
| **Ninja Cursor & Appearance** | `src/features/editor/codemirror/cursor-layer.ts`, `src/features/editor/codemirror/use-editor-theme.ts`, `src/utils/hooks/use-cursor-motion.ts`, `src/features/menu/system-menu.tsx` | Authentic Obsidian Ninja Cursor 0.0.14 angled streak + elastic glide, passive-update protection, exact cubic-bezier mid-flight interruption, IME DOM guard, default `"ninja"` on desktop & mobile, compact live `CursorMotionPreview` in `System → Appearance`. |
| **Mobile Batcat** | `src/features/companion/mind.ts`, `src/features/companion/config.ts` | Passive `pointerdown` touch/pen glance & curious ear flick, clearer 28px `curious`/`attentive` expressions, livelier mobile idle glances, zero continuous `touchmove` loops, full reduced-motion/focus/hidden-tab suspension. |
| **Build Stability** | `vite.config.ts` | Added `optimizeDeps: { include: ["sonner"] }` to prevent mid-run Vitest iframe reloads. |
| **Tests** | `src/features/sync/reconcile.test.ts` *(new)*, `src/features/sync/invisible-sync.browser.test.ts` *(new)*, `src/features/sync/sync.browser.test.ts`, `e2e/sync.spec.ts`, `e2e/editor-fluidity.spec.ts`, `e2e/companion.spec.ts`, `e2e/auth-ui.spec.ts` | Comprehensive unit, real-IndexedDB browser, and 2-context Playwright E2E coverage without any manual `Sync now` clicks. |

---

## 4. Key Architectural Decisions

- **Kept Supabase Postgres + Revision-Based Outbox (No CRDT Rewrite)**: Three-way LCS line reconciliation backed by last-acknowledged `docBases` in `SyncDB` handles personal multi-device workflows cleanly without introducing Yjs/CRDT state bloat or changing server schema.
- **No Migration `007` Required**: `docBases` persists inside existing `SyncDB` (`meta` object store), and Recovery History persists inside account-scoped `localStorage` (`sp:recovery-history`). Existing live Supabase migrations `001`–`006` remain 100% compatible without downtime or schema changes.
- **Zero Conflict Markers in User Notes**: Overlapping edits never inject `<<<<<<<` or `--- Cloud version ---` into a note; both devices converge deterministically to the same canonical text while the alternate version is durably saved in `System → Activity & history → Snapshots → Recovery`.
- **Web Animations API (WAAPI) on Compositor Layer**: Ninja Cursor animates purely via `transform` and `opacity` on `.sp-cursor-caret` and `.sp-cursor-streak` inside `scrollDOM`, zero React renders per frame, zero idle animation loops.

---

## 5. How Automatic Synchronization Works

```
User types → CodeMirror updates immediately → Local IDB persistence (dirty marker)
  → Sync outbox coalesces op → Background scheduler (500ms debounce / 2s max-wait; 200ms structural)
  → Supabase sync_push_batch (15s timeout, retry backoff + jitter)
  → Realtime broadcast (150ms coalesced) + adaptive foreground fallback poll (4s active → 10s → 20s → 35s idle)
  → Incremental sync_pull_changes (cursor-based; never re-bootstraps)
  → Live CodeMirror minimal-diff transaction (preserving caret, selection, scroll, focus, undo stack)
```

- Single active cycle per workspace (`activeCycle` + `rerunRequested` + `sessionGeneration` token so account switches drop stale responses).
- Immediate wake sync on: app start, sign-in, `online`, `focus`, `pageshow`, `visibilitychange → visible`, and Realtime reconnect (`SUBSCRIBED`).
- Best-effort flush on `pagehide` / `visibilitychange → hidden`.

---

## 6. How Conflicts & Recovery Work

`reconcileDocumentText(B, L, R)` handles all seven required cases:
1. **Local unchanged (`L === B`)**: Adopts remote cleanly.
2. **Remote unchanged (`R === B`)**: Keeps local and uploads cleanly.
3. **Identical (`L === R`)**: Acknowledges & clears redundant pending ops; merges metadata (`completed` map by task ID, inline `modules`).
4. **Non-overlapping edits (different lines or append after edited line)**: Merges both cleanly into one document; zero conflict markers, zero prompts. Both-append at EOF preserves both deterministically.
5. **Overlapping edits on the same line**: Attempts safe task checkbox + text merge first; if truly overlapping, picks a deterministic canonical winner (clock-skew independent so every device converges identically) and saves the alternate version durably in `Recovery History` with a one-time calm toast.
6. **Deleted on one device, edited on another**: Respects the deletion tombstone (prevents resurrection) and preserves the edited text in `Recovery History`.
7. **Concurrent task completion**: Merges `completed` map by stable task ID (earliest date wins), preventing duplicate streak, heatmap, goal, or calendar credit.

---

## 7. Older Unsynchronized Changes & Offline Recovery

- Retains all Phase 6.5.1 version-aware dirty recovery markers (`readDirtySyncMarkers`, `acknowledgeDirtySyncMarkers`) and outbox coalescing (`inFlight` ops are never mutated).
- Existing Phase 6.5.2 workspaces with pending ops and `docBases` absent fall back gracefully to containment/shared-line pseudo-base reconciliation or deterministic canonical + Recovery History preservation (zero data loss).
- `pagehide` and offline writes survive full tab closure, refresh, and simulated phone restart.

---

## 8. Live Editor Updates

- External/remote document changes arrive via Jotai `documentsAtom` → `use-markdown-editor.ts` computes the minimal prefix/suffix character diff and dispatches a CodeMirror transaction annotated with `remoteSyncAnnotation.of(true)` and `Transaction.addToHistory.of(false)`.
- Caret position and selection ranges are mapped across the diff; `scrollTop`/`scrollLeft` are preserved; focus is never stolen (and mobile software keyboard is never summoned); active IME composition (`view.composing`) defers the patch until `compositionend` without dropping it; remote transactions never trigger Ninja Cursor slashes or sync echo loops.

---

## 9. Account Isolation & Guest Workspace Rules

- Signed-in Account panel shows only email, calm status dot + label (`Synced`, `Saving…`, `Saved on this device`, `Connecting…`, `Sign in to continue syncing`, `Changes saved locally. Sync needs attention.` with 350ms anti-flicker), `Export backup`, `Sign out`, and collapsed `Details & restore`.
- Empty guest devices and returning signed-in accounts enter their cloud workspace automatically without an extra modal.
- Populated guest workspaces show one clear prompt: `"Bring your notes into this account?"` with `[Bring my notes]` and `[Keep separate]`.
- `sp:recovery-history` is registered in `SCOPED_LOCAL_KEYS` and purged on sign-out alongside all other account-scoped storage and IndexedDB databases; Guest data remains untouched and isolated from Account A and Account B.

---

## 10. Authentic Ninja Cursor Reproduction

- **Classic**: Zero animations, immediate snap (`caretAnims: 0`, `streakAnims: 0`).
- **Smooth**: Gentle `cubic-bezier(0.22, 1, 0.36, 1)` glide (`42–68ms`) without directional streak (`caretAnims: 1`, `streakAnims: 0`).
- **Ninja (Default on Desktop & Mobile)**: `75ms cubic-bezier(0.34, 1.26, 0.84, 1)` (`58ms` rapid burst) directional stretch + rotated linear-gradient `.sp-cursor-streak` computed from `atan2(dx, y1 - y2) + Math.PI / 2` and `|sin(θ)| * 6 + |cos(θ)| * h`.
- Mid-flight interruption computes exact current visual coordinates via `sampleCubicBezier`, preventing snap-back.
- `prefers-reduced-motion: reduce` forces `classic`. IME composition (`compositionstart`/`compositionend` + `view.composing`) and non-empty selections hide `.sp-cursor-caret` and yield cleanly to the native caret.
- Compact 1-line `CursorMotionPreview` added inside `System → Appearance`.

---

## 11. Writing Performance Measurements (Production Build)

Measured via committed `node scripts/benchmark-editor.mjs` against production `dist/` (AMD Ryzen 9 5900HS, Chromium headless):

| Profile | Lines | Samples | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Long Tasks (>50ms) | Target |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `desktop-1x` | 100 | 45 | 12.6 | 16.7 | 17.5 | 17.5 | **0** | <32ms (PASS) |
| `desktop-1x` | 1,000 | 45 | 14.2 | 16.5 | 16.9 | 16.9 | **0** | <32ms (PASS) |
| `desktop-1x` | 5,000 | 45 | 10.3 | 17.2 | 25.4 | 25.4 | **0** | <32ms (PASS) |
| `desktop-1x` | 10,000 | 45 | 7.9 | 24.4 | 25.4 | 25.4 | **0** | <32ms (PASS) |
| `mobile-4x` | 100 | 45 | 23.2 | 31.5 | 36.4 | 36.4 | **0** | <50ms (PASS) |
| `mobile-4x` | 1,000 | 45 | 24.1 | 31.2 | 35.6 | 35.6 | **0** | <50ms (PASS) |
| `mobile-4x` | 5,000 | 45 | 24.5 | 28.0 | 33.7 | 33.7 | **0** | <50ms (PASS) |
| `mobile-4x` | 10,000 | 45 | 18.7 | 22.8 | 23.9 | 23.9 | **0** | <50ms (PASS) |

Additional keystroke-path optimizations applied in Phase 6.6H:
- Eliminated redundant 4-store IndexedDB status refreshes during rapid typing bursts in `SyncEngine.handleLocalChange()`.
- Added equality short-circuiting in `SyncEngine.refreshState()` to skip redundant Jotai atom commits.
- Added `scheduledTaskDocsAtom` projection so mounted inline `Agenda` modules skip recomputing/re-rendering during plain prose edits.

---

## 12. Sync Latency Characteristics (Simulated Local Server)

- **Upload trigger**: 500ms after last keystroke, capped at ≤2,000ms during continuous typing; 200ms for structural edits (tasks, goals, calendar, pages).
- **Live delivery with Realtime**: ~150ms coalescing + 1 incremental pull (~0.7–1.2s end-to-end).
- **Live delivery with Realtime disabled/unavailable (verified in E2E)**: ≤4.0s active foreground fallback poll (adaptive backoff to 10s / 20s / 35s while idle; zero re-bootstrapping verified by `TEST 23`).

---

## 13. Visual Evidence Paths (Outside `public/`)

Captured against production `dist/` via Chromium headless (2× DPR):
- `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\phase-6-6\cursor-classic-midflight.png` — Classic: instant snap (`caretAnims: 0`, `streakAnims: 0`)
- `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\phase-6-6\cursor-smooth-midflight.png` — Smooth: vertical caret gliding mid-flight (`caretAnims: 1`, `streakAnims: 0`)
- `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\phase-6-6\cursor-ninja-midflight.png` — Ninja: elastic caret + rotated directional gradient streak (`caretAnims: 1`, `streakAnims: 1`, `streakWidth: 180px`, `streakOpacity: 0.186`)
- `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\phase-6-6\appearance-cursor-preview.png` — Compact live preview in `System → Appearance`
- `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\phase-6-6\mobile-batcat-idle.png` vs `mobile-batcat-curious.png` — Mobile touch viewport (`390×844`, `hasTouch: true`) Batcat resting vs curious glance (`data-mode="curious"`)

---

## 14. Complete Automated Verification Matrix & Honesty Classification

| Check | Scope / Environment | Result | Classification |
| :--- | :--- | :--- | :--- |
| `pnpm exec tsc --noEmit` | TypeScript strict check | **0 errors** | **IMPLEMENTED AND VERIFIED** |
| `pnpm lint` | Biome lint (206 files) | **0 errors** (80 pre-existing warnings, 0 new) | **IMPLEMENTED AND VERIFIED** |
| `pnpm exec vitest run src --browser.headless` | Unit + real-IndexedDB Chromium browser tests (25 files) | **237 / 237 passed** (includes 9 new `reconcile.test.ts` + 5 new `invisible-sync.browser.test.ts`) | **IMPLEMENTED AND VERIFIED** |
| `pnpm build` | Production Vite + Rolldown + VitePWA build | **Passed** (`dist/sw.js`, 151 precached entries) | **IMPLEMENTED AND VERIFIED** |
| `pnpm exec playwright test --workers=3 --reporter=line --timeout=65000` | Full E2E suite (dual-context simulated Supabase HTTP server, mobile touch emulation) | **74 / 74 passed** (0 failures, 0 manual `Sync now` clicks) | **IMPLEMENTED AND VERIFIED (SIMULATED BACKEND & EMULATED MOBILE)** |
| `node scripts/benchmark-editor.mjs` | Production `dist/` desktop 1× & mobile 4× CPU | **8 / 8 profiles PASS, 0 long tasks** | **IMPLEMENTED AND VERIFIED (HEADLESS CHROMIUM)** |
| Live Supabase Realtime WebSocket (`*.supabase.co`) | Real hosted Supabase project | **Not executed** (live backend mutation prohibited) | **IMPLEMENTED BUT UNVERIFIED ON LIVE INFRASTRUCTURE** |
| Physical Android / iOS PWA + Gboard + Hardware Keyboard | Physical phone + laptop | **Not executed** (emulated mobile only) | **IMPLEMENTED BUT UNVERIFIED ON PHYSICAL HARDWARE** |

### Scenario Coverage (`TEST 01`–`TEST 23`)
- **Automated Playwright Dual-Context E2E (`e2e/sync.spec.ts`)**: `TEST 01`, `02`, `03`, `04`, `05`, `06`, `08`, `09`, `10`, `11`, `12`, `13`, `14`, `15`, `16`, `17`, `18`, `21`, `22` (and `07` symmetric offline phone).
- **Automated Real-IndexedDB Browser Integration (`invisible-sync.browser.test.ts`, `offline-recovery.browser.test.ts`, `sync.browser.test.ts`)**: `TEST 04`, `05`, `08`, `12`, `18`, `19` (idempotent duplicate delivery), `20` (legacy workspace upgrade & recovery markers), `21`, `23` (idle no-rebootstrap).

---

## 15. Database Migration Status

- **Live migrations `001`–`006`**: Already applied and untouched.
- **Migration `007`**: **Not required** for Phase 6.6. No SQL changes were applied to any live database.

---

## 16. Remaining Limitations

1. **Simulated vs. Live Realtime**: Playwright E2E uses a local HTTP Supabase-protocol mock (GoTrue + PostgREST RPCs without WebSocket Realtime), so E2E directly proves the 4s fallback sync path; live Supabase Realtime WebSocket delivery (~1s) requires verification on the deployed production app.
2. **Recovery History Storage Scope**: Recovery entries are stored locally per account (`sp:recovery-history` in `localStorage`) rather than synced as a cloud table, so a conflict resolved on Laptop saves its alternate in Laptop's Recovery History.
3. **Mobile OS Background Suspension**: Installed PWAs suspended by Android/iOS cannot run background JS timers; catch-up runs immediately upon foreground resume (`visibilitychange` / `pageshow` / `focus`).
4. **Physical Device Touch/IME Nuances**: Gboard predictive text, iOS Safari virtual keyboard animation, and real-world 120Hz displays have not been tested on physical hardware yet.

---

## 17. Exact Physical Laptop-to-Phone Verification Steps

1. Sign in with the same account on **Laptop Chrome** and **Phone installed PWA** (`https://super-productivity-sigma.vercel.app` after Vercel deploys `main`).
2. Confirm `System → Account & sync` shows only your email, `● Synced`, `Export backup`, and `Sign out` (no `Sync now` button).
3. Open Today's page on both devices; type `- [ ] Walk 5,000 steps` on Laptop → confirm it appears automatically on Phone within ~1–4 seconds without reloading.
4. Type `- [ ] Evening stretch` on Phone → confirm it appears on Laptop automatically without losing Laptop focus or cursor position.
5. Put Phone in Airplane Mode, edit line 1 on Phone and line 2 on Laptop, disable Airplane Mode → confirm both lines merge automatically with zero conflict dialog.
6. Edit the exact same line offline on Phone and online on Laptop, reconnect Phone → confirm both converge identically and `System → Activity & history → Snapshots → Recovery` preserves the alternate text.
7. Test Ninja Cursor while typing fast, pressing Backspace, arrows, and Enter on both Laptop and Phone; compare `Classic`, `Smooth`, and `Ninja` inside `System → Appearance` (including the live preview).
8. Tap the writing area and footer on Phone → confirm Batcat glances curiously on touch, enters attentive pose when typing, and reacts on task completion.

---

## 18. Items Requiring Astra Approval

1. Confirm whether Recovery History should remain device-local (`sp:recovery-history`) or be promoted to a cloud-synced table (migration `007`) in a later phase.
2. Confirm authorization to validate on live production Vercel + Supabase and proceed to **Phase 7**.

---

## 19. Recommended Deployment & Rollback Procedure

- **Deploy**: Once Astra approves, allow Vercel's standard `main` deployment (zero Supabase SQL migrations needed). Existing clients receive the new PWA service worker via the safe deferred update toast from Phase 6.5.1D (never interrupts typing).
- **Rollback**: Revert the single Phase 6.6 commit on `main` (or promote the prior Vercel deployment). Because `docBases` sits safely in existing `SyncDB` `meta` and no server schema changed, rollback is 100% lossless and backward-compatible.

---

## 20. Data Integrity Confirmation

Confirmed: Zero personal notes, zero production browser profiles, and zero live Supabase records were accessed, modified, or deleted during Phase 6.6 development or testing.

---

## 21. Addendum — Real-Device Physical Test Remediation (P0 Stale-Pull Rollback, Legacy Conflicts, 1:1 Ninja Cursor)

Following immediate physical laptop-to-phone testing by the owner, three additional root causes were diagnosed, fixed, and regression-tested:

1. **P0 Stale Pull Rolling Back Laptop After Offline Reconnect (`src/features/sync/engine.ts`, `src/features/sync/reconcile.ts`)**:
   - **Root cause**: `runSyncCycle()` pushed merged `rev N+2` before pulling `cursor`, leaving the phone's older `rev N+1` still ahead of `cursor`. `applyChanges()` lacked a monotonic `change.revision <= knownRev` check, so `rev N+1` overwrote Laptop's `rev N+2` while Laptop skipped its own `rev N+2` echo (`deviceId === this.deviceId`). Phone saw Laptop's text (`rev N+2`), while Laptop reverted to Phone's older `rev N+1`.
   - **Fix**:
     - Added strict monotonic revision guard (`change.revision <= revisions[key]` → skip) in `applyChanges()`.
     - Reordered `runSyncCycle()` to pull incremental changes **before** pushing outbox batches so offline edits reconcile against remote revisions before uploading (cutting redundant pull calls in half as well).
     - Added an unacknowledged-local-diff guard (`existingLocal.content !== docBases[id]` → 3-way reconcile instead of blind overwrite).
     - Enhanced `reconcileDocumentText()` to treat blank base (`""`) as empty line array `[]` and merge non-overlapping intra-line edits & dual end-of-line appends cleanly.
2. **Stale `"Review changes"` Button Persisting From Pre-6.6 IndexedDB Conflicts (`engine.ts`, `account.tsx`, `sync-coordinator.tsx`)**:
   - **Root cause**: Legacy Phase 6.5.2 `SyncConflict` entries remained in `SyncDB.conflicts`, and `account.tsx` still rendered `"Review changes"` whenever `conflictCount > 0`.
   - **Fix**: Added `drainLegacyConflicts()` in `SyncEngine` to automatically reconcile and clear legacy `SyncDB.conflicts` on startup/cycle, and removed the `"Review changes"` button and `ConflictDialog` mount completely.
3. **1:1 Obsidian Ninja Cursor Visual Fidelity (`cursor-layer.ts`, `use-editor-theme.ts`, `system-menu.tsx`)**:
   - **Root cause**: Compared against the owner's Obsidian recording (`Recording 2026-12-14 231852.mp4`) and `ninja-cursor` v0.0.14 `styles.css`, our prior version omitted the 8px solid flyer block (`.x-cursor`) and capped streak length at 180px at faint 0.18 opacity.
   - **Fix**: Implemented the exact `.sp-ninja-flyer` (8px solid block, `0%→0 / 4%→1 / 80%→0.95 / 90%→0.9 / 100%→0` over `75ms cubic-bezier(0.34, 1.26, 0.84, 1)`) carrying the full-distance child `.sp-cursor-streak` (`opacity: 0.5`, `transform-origin: 4px center`, `linear-gradient(to right, caretColor, transparent)`, jump limit `1400px`), yielding resting 2px caret opacity during flight for zero double-cursor.
- **Re-verification**: `tsc --noEmit` (0 errors), `pnpm lint` (0 errors), `vitest` (**240/240 passed**, including new P0 rollback + legacy conflict drain tests), `pnpm build` (passed), and full Playwright E2E (**74/74 passed**).

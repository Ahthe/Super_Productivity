# Astra Review Handoff — Phase 8: Focus & Ambience

**Date:** 2026-12-16
**Base Commit:** `7f4ca8e` (Phase 7.1)
**Scope:** Slices 8A (Pomodoro Timer), 8B (Ambient Sounds), 8C (Intelligent Goal & Duration Integration), 8D (Deep Work Presets), 8E (Contextual Batcat Behavior)
**Deployment / Live DB Status:** **NOT deployed.** Production Supabase database and live Vercel deployment (`https://super-productivity-sigma.vercel.app`) were **not** touched. **No database migrations required** (fully compatible with existing migrations `001–006`).

---

## 1. Preserved Astra Local Work

Astra's pre-existing uncommitted Browse pages action-menu fixes and regression test were preserved byte-for-byte without reset, revert, or overwrite:
- `e2e/pages.spec.ts` (+29 lines — first dated page clipped-list regression test passes in full Playwright run)
- `src/features/pages/page-dialog.tsx` (+5/-1 lines)
- `src/features/pages/pages.css` (+3 lines)
- `docs/PHASE_8_FOCUS_AND_AMBIENCE.md` (untracked specification)

---

## 2. Architecture & Design Decisions by Slice

### Slice 8A — Pomodoro Timer
- **Zero blank-page chrome:** The resting writing surface remains visually unchanged (no permanent toolbars, headers, sidebars, or floating widgets).
- **Timestamp-accurate controller (`src/features/focus/timer-engine.ts`):**
  - Elapsed time is always derived from `accumulatedMs + max(0, now - resumedAt)` (clamping negative clock skew to `0`, excluding paused spans, and capping natural completion at `plannedMs`).
  - Completion timestamps capture the exact natural end time (`min(now, max(startedAt, expectedNaturalEndAt))`) and local `YYYY-MM-DD` date (`completedDateKey`), staying accurate across long device sleep, background tab throttling, reload, and local midnight rollover.
  - Whole-minute durations `1–180` are validated (`25m`, `45m`, `60m` presets + custom input); last valid choice is persisted in workspace-scoped `localStorage`.
  - **Explicit start only:** Never auto-starts on slash insertion, reload, or backup restore.
  - **Single active session across surfaces & tabs:** Reinvoking `/pomodoro`, `System → Focus`, or `Ctrl/Cmd+K → Focus timer (Pomodoro)` reattaches to the running/paused/completed session without resetting or reassigning its original page/goal context. Dismissing the inline card keeps the timer running in the background.
  - **Cross-tab coordination:** Syncs via `BroadcastChannel` + `storage` events with monotonic `version` guards and an atomic `localStorage` completion claim (`sp:focus:claim`) so only one tab fires completion side effects (optional quiet Web Audio chime, off by default, and `sp-focus-completed`).
  - **Zero editor re-renders on ticks:** Timer display updates live inside an isolated `useFocusDisplayNow(active)` hook inside visible timer surfaces only (`PomodoroCard` and the open `System` menu row), pausing when `document.hidden` is true. `EditorPage` and CodeMirror never subscribe to timer ticks.
  - **Accessibility:** Tabular numerals (`font-variant-numeric: tabular-nums`), separate close vs Cancel (with inline `"Discard this session without logging?"` `Discard` / `Keep` confirmation), and screen-reader `aria-live="polite"` announcements restricted strictly to state transitions (never ticking seconds).
  - **Workspace isolation & sign-out:** All focus keys (`sp:focus:session`, `sp:focus:prefs`, `sp:focus:claim`, `sp:focus:ledger`, `sp:focus:ambience`, `sp:focus:deepwork`) are registered in `SCOPED_LOCAL_KEYS` (`src/features/sync/scope.ts`). `signOutAccount()` (`src/features/sync/auth.ts`) calls `stopFocusRuntimeForSignOut()` to immediately halt timers, silence audio, close `AudioContext`, and clear scoped state.

### Slice 8B — Ambient Sounds
- **Slash & retrieval commands:** `/rain` (focused Rain card with optional sound switcher), `/ambience` (full sound picker), `System → Focus` (Ambience section), and an always-accessible **`Stop ambience`** row in both `System` and `Ctrl/Cmd+K` whenever audio is playing—even after the inline card is dismissed or the user switches pages.
- **Audio provenance & synthesis (`src/features/focus/ambience-synth.ts`):**
  - **100% original on-device procedural Web Audio API synthesis.** Zero third-party recordings, zero unlicensed samples, zero external network fetches, zero startup download.
  - Lazy-loaded via dynamic `import("./ambience-synth")` only when the user explicitly clicks Play.
  - Verified soundscapes: **Rain** (pink-noise bed with gentle 2.4 kHz low-pass + organic droplet micro-impulses), **Brown noise** (DC-safe leaky integrator with 460 Hz warm roll-off), **Fireplace** (low-passed hearth rumble with slow organic swells + sparse bandpass crackles), and **Forest** (bandpass canopy wind with slow stereo swells).
  - **Seamless looping & headroom:** Each sound synthesizes `10s + 1.5s` stereo audio and folds the trailing `1.5s` back into the opening window with equal-power `sin`/`cos` crossfade, peak-normalized to `0.46` (`~ -6.7 dBFS`) with `0.22s` fade-in and `0.16s` fade-out ramps to eliminate clicks, pops, and clipping. Playback uses native C++ `AudioBufferSourceNode.loop = true` for negligible CPU overhead.
- **Gesture gating & interruption handling (`src/features/focus/ambience-engine.ts`):**
  - Never auto-plays on startup, slash insert, backup restore, or reload (reload restores selected sound & volume preferences only, keeping `status: "stopped"`).
  - Handles missing `AudioContext`, autoplay `resume()` rejection, and OS/device `statechange` (`suspended` / `interrupted`) with clear, actionable inline messages and clean one-tap recovery.

### Slice 8C — Intelligent Goal & Duration Integration
- **Strict Duration-only eligibility (`src/features/focus/goal-credit.ts`):**
  - Filters strictly to active (`!archived`) `Duration` goals. Completion, Quantity, Consistency, and archived goals are excluded from selection and rejected if revalidation fails at confirmation time.
  - Preselects only when unambiguous from surrounding task/category parser context; otherwise offers a clear `<select>` chooser with a `"No goal"` option.
  - Shows exact elapsed time (`formatElapsedHuman`), computes actual completed whole minutes excluding pauses (`Math.floor(elapsedMs / 60_000)`), refuses to round up `< 1 min` sessions, offers only actual elapsed minutes on Early Finish, and grants zero credit on discarded/cancelled sessions.
  - Defaults earned date to `session.completedDateKey` (captured at completion, verified across local midnight rollover).
- **Idempotency, Undo safety & existing sync reuse:**
  - Uses deterministic entry ID `focus:${session.id}` (42 chars, compliant with Supabase `goal_entries.id text CHECK (char_length(id) BETWEEN 1 AND 128)`).
  - Mutates `goalsAtom` directly—reusing localStorage persistence, Dashboard, Heatmap, Streaks, Goal Log History, Undo toast, and `SyncEngine` automatic diff/outbox sync with zero schema changes.
  - Workspace-scoped `sp:focus:ledger` + entry-ID presence checks guarantee idempotency across rapid double taps, multiple tabs, reload, and offline replay. Calling Undo removes the entry from `goalsAtom` and marks the session ID undone in the scoped ledger so replay never re-credits it.
  - Detects when a linked `taskId` already has a duration entry for that goal and surfaces an explicit warning before logging.

### Slice 8D — Deep Work Presets
- **Safe slash argument parsing (`src/features/modules/registry.ts`, `src/features/modules/extension.tsx`):**
  - Supports `/deepwork` and `/deepwork <minutes>` (whole integers `1–180`, e.g. `/deepwork 90`), while strictly preserving literal `/ ` (slash + space), non-argument slash commands (`/pomodoro 25`), paths (`/usr/local/bin`), ordinary Markdown, and fenced code blocks.
- **Apply & safe restoration (`src/features/focus/deepwork.ts`, `src/features/focus/deepwork-card.tsx`):**
  - Single compact setup card: duration (`45m`/`60m`/`90m`/Custom), ambience (`Off` + 4 soundscapes), optional Duration goal, existing `Focus Mode` toggle, and `Begin`. Remembers last preset configuration per workspace (`sp:focus:deepwork`).
  - Applies effects **only on `Begin`**, never on insert. If a focus session is already active, attaches to it rather than starting an overlapping session.
  - Snapshots prior `focusModeAtom` and whether ambience was already playing. On Finish or Cancel, restores Focus Mode and stops ambience **only** if this session applied them and the user did not manually override them mid-session. Independently started `/rain` is never hijacked or stopped. If audio playback fails, surfaces a gentle notice and still runs the timer.

### Slice 8E — Contextual Batcat Behavior
- **Quiet resting pose (`src/features/companion/config.ts`, `src/features/companion/mind.ts`):**
  - Added `"focused"` `CompanionMode` (calm relaxed half-lidded pose, `gain: 0`, suppresses cursor tracking and idle glances during active focus sessions, rare slow blinks only).
  - Listens to `sp-focus-state` and `sp-focus-completed` (one brief curious ear-flick + blink on completion, guarded by visibility, intersection, and cooldown).
  - Preserves `BatcatButton`'s permanent `44×44` touch target, `aria-label="Account and sync"`, static fallback under `prefers-reduced-motion` and `Focus Mode`, and existing click behavior opening `Account & sync`.

---

## 3. Backup, Sync, & Older-Client Compatibility

- All Phase 8 inline cards (`pomodoro`, `rain`, `ambience`, `deepwork`) are marked `ephemeral: true` in `src/features/modules/registry.ts`.
- `Panel` hides the Pin button for ephemeral kinds, `extension.tsx` excludes ephemeral kinds from `pinned()`, and `src/features/sync/backup.ts` rejects pinned ephemeral modules during backup validation.
- Result: Focus/ambience control state is **never persisted into Markdown, `document.modules`, `pinned_modules`, or JSON backups**. Older clients never encounter unknown persisted module kinds, and restored backups never auto-start a timer or audio.
- Goal progress logged from focus sessions flows through standard `goalsAtom` entries (`goal_entries` in Supabase) and exports/restores cleanly via existing backup logic.

---

## 4. Files Created & Modified

### Created
- `src/features/focus/types.ts`
- `src/features/focus/timer-engine.ts`
- `src/features/focus/timer-engine.test.ts`
- `src/features/focus/pomodoro-card.tsx`
- `src/features/focus/focus-sheet.tsx`
- `src/features/focus/focus.css`
- `src/features/focus/ambience-synth.ts`
- `src/features/focus/ambience-engine.ts`
- `src/features/focus/ambience-engine.test.ts`
- `src/features/focus/ambience-synth.browser.test.ts`
- `src/features/focus/ambience-card.tsx`
- `src/features/focus/goal-credit.ts`
- `src/features/focus/goal-credit.test.ts`
- `src/features/focus/deepwork.ts`
- `src/features/focus/deepwork-card.tsx`
- `src/features/focus/deepwork.test.ts`
- `src/features/companion/companion-focus.browser.test.ts`
- `e2e/focus-ambience.spec.ts`
- `docs/ASTRA_REVIEW_HANDOFF_8.md`

### Modified
- `src/features/modules/registry.ts` — added ephemeral `pomodoro`, `rain`, `ambience`, `deepwork` kinds and safe `/deepwork <minutes>` parser.
- `src/features/modules/extension.tsx` — added slash icons/descriptions, optional minute arg propagation, and ephemeral pin exclusion.
- `src/features/modules/panel.tsx` — rendered `PomodoroCard`, `AmbienceCard`, `DeepWorkCard`; hid Pin on ephemeral modules.
- `src/features/menu/system-menu.tsx` — added `Focus` row (with live status badge only while menu is open) and conditional `Stop ambience` row.
- `src/features/menu/command-menu.tsx` — added `Focus` command group (`Focus timer (Pomodoro)`, `Deep Work preset`, `Ambient sounds`, conditional `Stop ambience`).
- `src/page/editor-page.tsx` — wired lazy-loaded `FocusSheet` (1.65 kB / 0.85 kB gzip) and `onOpenFocus` without subscribing `EditorPage` to timer ticks.
- `src/features/sync/scope.ts` — registered Phase 8 scoped localStorage keys in `SCOPED_LOCAL_KEYS`.
- `src/features/sync/auth.ts` — called `stopFocusRuntimeForSignOut()` during `signOutAccount()`.
- `src/features/sync/backup.ts` — guarded `p.modules` validation against ephemeral kinds.
- `src/utils/hooks/use-focus-mode.ts` — exported `focusModeAtom` for Deep Work apply/override/restore tracking.
- `src/features/companion/config.ts` & `src/features/companion/mind.ts` — added calm `"focused"` resting pose and single completion reaction.

---

## 5. Visual Verification & Manual Screenshot Audit

12 real screenshots were captured against the production preview build (`vite preview`) outside `public/` in:
`C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\98bc4965-a32d-46ce-aa84-561ae75437f6\scratch\phase8-screenshots\`

| Surface | Viewport & Theme | File |
| --- | --- | --- |
| Blank writing page (unchanged) | 1440×900 dark | `desktop-1440-dark-blank.png` |
| `/pomodoro` idle setup | 1440×900 dark | `desktop-1440-dark-pomodoro-idle.png` |
| `/pomodoro` running (+ calm Batcat) | 1440×900 dark | `desktop-1440-dark-pomodoro-running.png` |
| `/pomodoro` paused | 1440×900 dark | `desktop-1440-dark-pomodoro-paused.png` |
| `/pomodoro` completed summary | 1440×900 dark | `desktop-1440-dark-pomodoro-completed.png` |
| `/ambience` playing | 1440×900 light | `desktop-1440-light-ambience.png` |
| `/deepwork 90` setup | 1440×900 dark | `desktop-1440-dark-deepwork.png` |
| Focus sheet idle + Ambience | 390×844 dark (touch) | `phone-390-dark-focus-idle.png` |
| Focus sheet running | 390×844 dark (touch) | `phone-390-dark-focus-running.png` |
| Focus sheet paused | 390×844 dark (touch) | `phone-390-dark-focus-paused.png` |
| Focus sheet completed + goal log | 390×844 light (touch) | `phone-390-light-focus-completed.png` |
| `/deepwork 90` narrow phone (0px overflow) | 320×568 dark (touch) | `phone-320-dark-deepwork.png` |

### Real Visual Defects Caught & Fixed During Manual Inspection
1. **Primary button contrast & hover fill:** Initial pass referenced non-existent `--sp-accent-fg` / `--sp-accent-hover`, producing low-contrast primary buttons and disappearing hover fill. Fixed by using Ephe's canonical `--sp-primary-button`, `--sp-primary-button-hover`, and `--sp-primary-button-text` tokens from `src/styles/tokens.css`.
2. **Dialog button specificity collision inside `FocusSheet`:** `.sp-dialog button` in `pages.css` overrode `.sp-focus-btn-primary` text color inside `<dialog className="sp-dialog goals">`, rendering invisible text on primary buttons inside the mobile sheet. Fixed in `src/features/focus/focus.css` via `.sp-dialog .sp-focus-btn-primary` without touching Astra's `pages.css`.
3. **Custom minutes placeholder clipping & narrow `<select>` label:** Increased `.sp-focus-custom-input` width (`68px` desktop / `74px` mobile) so `"Custom"` never clips, and shortened the unlinked option to `"No goal"` so 390px mobile never truncates the dropdown label.

All affected screenshots were rebuilt, re-captured, and manually re-inspected to confirm clean contrast, alignment, and `0px` horizontal overflow down to `320px`.

---

## 6. Automated Verification Results

All required commands were executed locally after the final visual fix:

| Check | Scope / Environment | Result |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | Full TypeScript typecheck | **PASS (0 errors)** |
| `pnpm lint` | Biome lint across 232 files | **PASS (0 errors, 82 baseline warnings, 84 infos — 0 new warnings)** |
| `pnpm exec vitest run src --browser.headless --maxWorkers=1` | Node unit tests + Chromium browser integration tests | **PASS — 32/32 files, 277/277 tests (+26 new Phase 8 tests)** |
| `pnpm build` | Production build + PWA precache | **PASS — 155 precached entries, `focus-sheet` 1.65 kB (0.85 kB gzip)** |
| `pnpm exec playwright test --workers=2 --reporter=line --timeout=65000` | Full Playwright E2E suite (desktop + mobile emulation, mock Supabase & offline) | **PASS — 87/87 tests (4.1m), 0 runtime/console errors via `RuntimeGuard`** |
| `node scripts/benchmark-editor.mjs` | Standalone production build key-to-paint benchmark | **PASS — 8/8 profiles PASS, 0 LongTasks across all 8 profiles** |

### Production Editor Key-to-Paint Benchmark (Standalone)

Environment: AMD Ryzen 9 5900HS (16 cores), Windows 11 (`win32 10.0.26300 x64`), Chromium production preview build.

| Profile | Lines | Samples | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | LongTasks | Target |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `desktop-1x` | 100 | 45 | 9.3 | 16.0 | 16.9 | 16.9 | 0 | `<32ms` (**PASS**) |
| `desktop-1x` | 1,000 | 45 | 8.2 | 16.0 | 16.7 | 16.7 | 0 | `<32ms` (**PASS**) |
| `desktop-1x` | 5,000 | 45 | 17.8 | 19.3 | 21.3 | 21.3 | 0 | `<32ms` (**PASS**) |
| `desktop-1x` | 10,000 | 45 | 17.6 | 18.8 | 19.3 | 19.3 | 0 | `<32ms` (**PASS**) |
| `mobile-4x` | 100 | 45 | 13.5 | 15.6 | 17.9 | 17.9 | 0 | `<50ms` (**PASS**) |
| `mobile-4x` | 1,000 | 45 | 13.6 | 16.8 | 18.1 | 18.1 | 0 | `<50ms` (**PASS**) |
| `mobile-4x` | 5,000 | 45 | 11.8 | 15.6 | 17.0 | 17.0 | 0 | `<50ms` (**PASS**) |
| `mobile-4x` | 10,000 | 45 | 11.8 | 16.6 | 18.6 | 18.6 | 0 | `<50ms` (**PASS**) |

### Test Coverage Honesty Statement
- **Verified here:** Node deterministic-clock unit tests, headless Chromium Web Audio synthesizer & Batcat browser integration tests, Playwright desktop + mobile emulation E2E tests, offline local goal logging, and mock Supabase sync tests.
- **Not verified here (requires explicit authorization / hardware):** Live production Supabase end-to-end sync of focus-logged `goal_entries`, and physical Android / iOS hardware playback, lock-screen suspension, and audio-route interruption testing.

---

## 7. Known Limitations & Offline Notes

1. **Active timer persistence is device-local:** Running/paused Pomodoro timer state and ambience preferences live in workspace-scoped `localStorage` on the current device (they are intentionally not synced mid-countdown across devices; once completed and logged to a Duration goal, the resulting `goal_entries` record syncs automatically across devices via Supabase).
2. **Mobile background audio suspension:** Browsers on iOS Safari and some Android OEMs may suspend Web Audio `AudioContext` when the screen locks or the PWA is backgrounded. `AmbienceController` listens for `AudioContext.onstatechange` and reflects system-paused state honestly (`"Audio was paused by the system. Tap Play to resume."`) instead of showing a fake playing state.
3. **Offline support:** All procedural audio synthesis runs 100% offline with zero network requests, and the production PWA service worker precaches `focus-sheet` and `ambience-synth` chunks (`155` precached entries). In Vite dev server mode (without service worker), lazy chunks require initial network load before disconnecting.

---

## 8. Rollback Instructions

Phase 8 introduces **zero database migrations** and **zero breaking changes to persisted Markdown or backups**:
1. Revert the Phase 8 commit(s) cleanly (`git revert <phase8-commit>`).
2. Existing `goal_entries` created with `id = "focus:<uuid>"` remain 100% valid standard entries in both localStorage and Supabase `goal_entries` and continue rendering normally in older builds.
3. Any orphaned `sp:focus:*` keys in `localStorage` are harmlessly ignored by older builds and automatically purged on sign-out.

---

## 9. Physical-Device Verification Checklist (Required Before Release)

- [ ] **Android Chrome & Installed PWA:** Start `/pomodoro` (25m), dismiss card, lock screen for 2+ minutes, unlock and confirm elapsed/remaining timestamp accuracy via `System → Focus`.
- [ ] **Android Audio & Interruptions:** Start `/rain`, navigate between pages, receive a notification/call or disconnect Bluetooth headphones, verify honest pause/recovery and `System → Stop ambience`.
- [ ] **iOS Safari & Add-to-Home-Screen PWA:** Verify first-tap Play gesture unlocks Web Audio cleanly, verify `Custom` duration numeric input (`16px`) does not trigger Safari zoom, verify `FocusSheet` safe-area clearance and keyboard dismissal.
- [ ] **Acoustic listening check:** Listen on headphones and phone speakers to `Rain`, `Brown noise`, `Fireplace`, and `Forest` across the 10-second loop seam to confirm comfortable tonal balance and inaudible loop transitions.
- [ ] **Live Supabase multi-device check:** Complete a focus session on laptop/phone, log minutes to a Duration goal, verify the single `focus:<sessionId>` entry appears automatically on the second device without duplication, and verify Undo removes it on both devices.
- [ ] **Sign-out check:** Start both timer and rain while signed in, click `Sign out`, confirm audio stops immediately and no focus session leaks into Guest mode.

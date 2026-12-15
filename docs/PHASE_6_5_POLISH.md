# Phase 6.5 — Product Refinement, Interaction Quality, Mobile Experience & Visual Polish

This document records every diagnosed issue, confirmed root cause, architectural decision, implementation detail, performance measurement, automated verification result, and remaining limitation for **Phase 6.5** of **Super Productivity** (Phase 7 deliberately paused).

---

## 1. Summary of User-Reported Issues

1. **Invisible Sign-In / Primary Authentication Button** (`Screenshot 2026-12-14 152225.png`, Astra reproduction)
   - Primary authentication buttons rendered with identical foreground and background colors (`rgb(10, 10, 10)` on `rgb(10, 10, 10)` in dark mode; `rgb(255, 255, 255)` on `rgb(255, 255, 255)` in light mode), making `Sign in` visually invisible.
   - Complete auth forms were crammed inside the narrow 268px `SystemMenu` popover.
2. **Mobile Keyboard Repeatedly Opening on System Tap**
   - Tapping `System` repeatedly caused the mobile software keyboard to open or stay open because CodeMirror unconditionally refocused on mount, document switch, menu mousedown, and dialog dismissal.
3. **Mobile White Bars & Gap Above Keyboard** (`WhatsApp Image 2026-12-14 at 3.55.13 PM.jpeg`)
   - Installed/mobile dark-mode sessions exhibited a bright white strip between the dark footer and the software keyboard, plus white bars/flashes at the top and bottom edges.
4. **Transparent Slash Command Menu** (`Screenshot 2026-12-14 155439.png`)
   - Typing `/` opened a completely transparent popover (`rgba(0, 0, 0, 0)`), letting underlying heatmaps and dashboard charts bleed through menu text.
5. **Floating Red Exclamation Indicator** (`Screenshot 2026-12-14 151312.png`)
   - Owner observed a floating red circular `!` badge near the bottom-right corner.
6. **Page Deletion Missing in Browse Pages**
   - Browse Pages supported editing and pinning, but had no delete action or recoverable trash flow.
7. **Page Dock Overlap & Raw Previews**
   - Document preview cards collided with the `+` New page button and displayed raw Markdown syntax.
8. **Outdated Ephe Branding & Unfinished PWA Assets**
   - Manifest, icons, and HTML still referenced `ephe.svg` / `ephe-192.png` / `ephe-512.png` with white background/theme colors; footer displayed plain text `SP` instead of the owner's Batcat character.
9. **Writing Feel & Caret Fluidity**
   - Owner uses a mechanical keyboard and wanted Obsidian Ninja Cursor–caliber caret motion and crisp typing responsiveness on large papers.

---

## 2. Additional Issues Discovered During Audit & QA

1. **URL Decorator O(N) Keystroke Bottleneck (`src/features/editor/codemirror/url-click.ts`)**
   - `createUrlDecorations` walked every line in the entire document on every keystroke (`20,000+ matchAll()` calls per keystroke on 10,000-line papers), driving baseline 10,000-line desktop p95 latency to `137.3ms` and causing 36 long tasks (>50ms) per 35-char burst.
2. **`paper-labels.ts` Full-Document Line Walk & Repeated Goal Map Allocation**
   - Walked from line 1 to `viewport.to` on every selection, document, viewport, and focus update and rebuilt goal alias maps repeatedly.
3. **`task-close.ts` Mousemove Transaction Storm**
   - Dispatched a CodeMirror transaction on every `mousemove` event even when the hovered task remained unchanged (`null -> null`).
4. **Repository Identity Bug (`src/features/pages/repository.ts`)**
   - `persistPages` computed removed document IDs only when `after.length < before.length`, silently leaking a deleted record during same-length swaps (e.g., deleting the last page while creating an empty fallback paper atomically).
5. **Local-to-Sync Crash Window (`repository.ts` + `engine.ts`)**
   - Local page persistence and sync outbox enqueueing were decoupled; closing/crashing between IDB commit and outbox write could leave a committed edit unqueued. Fixed via atomic `sync_dirty_ids` journaling inside the IDB transaction + post-bootstrap reconciliation (explicitly gated on `isBootstrapped()` so fresh cloud sign-ins never enqueue auto-created placeholder pages).
6. **Dev Mock Precedence Bug (`src/features/sync/supabase.ts`)**
   - When `.env.local` existed, `import.meta.env.VITE_SUPABASE_URL` took precedence over `window.__SP_DEV_SUPABASE__`, breaking all 4 isolated `e2e/sync.spec.ts` baseline tests. Fixed in `import.meta.env.DEV` only (dead-code stripped in production).
7. **CodeMirror 6 Tooltip Parking at `-10000px` (`src/features/modules/extension.tsx`)**
   - When typing `/` near the bottom of the viewport above the footer, CodeMirror's default tooltip clipping parked `.sp-commands` offscreen at `top: -10000px`. Fixed via `clip: false`, `positioned()` clamping, `visualViewport` remeasure, and `EditorView.scrollMargins({ top: 12, bottom: 64 })`.
8. **Native `<dialog>.showModal()` Top-Layer Toast Blocking (`src/features/pages/page-dialog.tsx`)**
   - Sonner toasts mounted outside `<dialog>` rendered behind `::backdrop` while Browse Pages was open, making `Undo` unclickable until the modal closed. Fixed by adding an inline `.sp-undo-banner` inside `PageDialog` alongside the toast.
9. **Lazy `BatcatButton` Offline Rejection (`src/page/editor-page.tsx`)**
   - Switching offline immediately after reload before the lazy `batcat-button` chunk finished fetching rejected the dynamic import and unmounted React. Fixed with a resilient `.catch()` fallback directly on `React.lazy` degrading seamlessly to the interactive static Batcat button.
10. **Calendar Dismiss `Escape` → `Ctrl+K` Race (`src/features/calendar/calendar.tsx`, `src/page/editor-page.tsx`)**
    - Pressing `Escape` in Calendar right after a task edit held `Calendar` open (`leaving = true`) until IDB finished saving (~15ms), causing an immediate `Ctrl+K` shortcut to be silently dropped by `useCommandK(isAnyModalOpen)`. Fixed via `onLeaving` clearing the modal-shortcut block immediately while still preserving background IDB save durability.
11. **Page Dock `+` Button Bottom Clipping (`src/features/editor/multi/dock-menu.tsx`)**
    - Caught during after-screenshot visual inspection: `bottom: -22` clipped the bottom half of the `+` button at the viewport edge. Corrected to `bottom: 14` with `-6px` upward card resting offset.

---

## 3. Confirmed Root Causes

| Issue | Confirmed Root Cause |
| --- | --- |
| Invisible `Sign in` button | `.system-storage .sp-sync-primary` used `background: currentColor` while setting `color: #0a0a0a` (dark) / `#ffffff` (light); CSS resolves `currentColor` to the element's own `color`, producing identical text and background RGB values. |
| Mobile keyboard popping up on `System` tap | Unconditional `viewRef.current.focus()` on mount, `activeId` focus effect in `MultiDocumentEditor`, `onMouseDown` `preventDefault` + `restoreEditorFocusSoon()` in `SystemMenu`, and unconditional `requestAnimationFrame(restoreEditorFocus)` on dialog close. |
| Mobile white bars & keyboard gap | `html`, `body`, and `#root` computed to `rgba(0, 0, 0, 0)` (transparent); `EditorPage` used `h-screen` while `Footer` used `fixed bottom-0`; `index.html` lacked `viewport-fit=cover`, synchronous pre-paint theme script, and dynamic `theme-color`; manifest used `#ffffff`. |
| Transparent slash menu | `.cm-editor .cm-tooltip.sp-commands` referenced `--background` and `--foreground`, which were only scoped under `.dashboard` and undefined at `:root` / `.dark`, resolving to `rgba(0, 0, 0, 0)`. |
| Floating red `!` badge | Confirmed **0 occurrences** in Super Productivity source, DOM, and clean Chromium runs. Origin is an external browser extension (Grammarly floating status badge attaching to `.cm-content[contenteditable="true"]`). |
| Non-animating custom cursor | Previous `cursor-layer.ts` applied `transition: transform 80ms ease` onto CodeMirror's `RectangleMarker`, which moves markers via `left`/`top` layout attributes rather than CSS `transform`. |
| `falconX.png` icon reference | Visually verified to contain **Adobe Stock watermarks**. Not shipped and not traced; created an original minimal geometric folded-wing vector emblem instead. |

---

## 4. Architecture Decisions

### 4.1 Semantic Design-Token System (`src/styles/tokens.css`)
- Introduced a single centralized `:root` / `.dark` semantic token sheet defining:
  - Surfaces & borders: `--sp-paper` (`#ffffff` / `#0d1117`), `--sp-surface` (`#fafafa` / `#151a21`), `--sp-elevated` (`#ffffff` / `#1c222b`), `--sp-menu` (`#ffffff` / `#171c23`), `--sp-border` (`#e5e7eb` / `#292f38`), `--sp-border-strong`.
  - Text & accents: `--sp-text` (`#202124` / `#e6edf3`), `--sp-text-secondary` (`#606873` / `#9ba7b4`), `--sp-text-muted`, `--sp-accent` (`#176b54` / `#83d5b6`), `--sp-danger` (`#b42336` / `#ff7b87`), `--sp-warning`.
  - Explicit separated button tokens: `--sp-primary-button` (`#181c22` / `#e6edf3`) and `--sp-primary-button-text` (`#ffffff` / `#0d1117`), plus `--sp-hover`, `--sp-selected`, `--sp-focus-ring`.
  - Spacing scale (`4`–`48px`), radius scale (`6px`, `8px`, `12px`, `16px`), elevation shadows, and motion duration/easing tokens (`--sp-dur-immediate` through `--sp-dur-data`), all respecting `prefers-reduced-motion: reduce`.
  - Global compatibility aliases (`--background`, `--foreground`, `--card`, `--muted-foreground`) defined at `:root` / `.dark` so editor tooltips and portals never resolve to transparent.

### 4.2 Dedicated Responsive Authentication Dialog (`src/features/sync/auth-dialog.tsx`)
- Kept `System → Account & sync` compact as a status summary and entry point (`Guest mode`, `Sign in`, `Create account`, `Local backup`).
- Moved full Sign in, Create account (with `Confirm password` and mismatch validation), Password recovery, Show/Hide password toggles, native `<form>` submission, `enterKeyHint`, single-submit guard, and Email Verification confirmation screen (with 30s resend cooldown, email correction, and return-to-sign-in) into a dedicated `AuthDialog` (`360–420px` desktop modal, full-width keyboard-aware safe-area sheet on mobile).
- Added `formatAuthError()` in `src/features/sync/auth.ts` so raw Supabase/PostgREST/token/SQL errors are never exposed to users.

### 4.3 Centralized Mobile Focus Policy (`src/utils/focus-policy.ts`)
- Replaced scattered `.focus()` / `.blur()` calls with one policy tracking explicit `FocusIntent` (`writing | navigating | form | dialog | returning`) and `InputModality` (`mouse | touch | keyboard | programmatic`) via passive global listeners plus coarse-pointer media queries (never relying solely on viewport width or UA).
- Touch-first mobile loads show the clean paper without summoning the keyboard; tapping `.cm-content` starts writing; tapping `System`, menus, Appearance, Calendar, Dashboard, Browse Pages, or History blurs and never refocuses CodeMirror; slash insertion preserves writing intent; desktop mouse/keyboard workflows preserve selection and immediate typing.

### 4.4 Single Viewport Architecture (`index.html`, `src/utils/hooks/use-viewport.ts`, `src/globals.css`)
- Added `viewport-fit=cover`, `#sp-theme-color`, and a synchronous pre-paint inline theme script in `index.html` to eliminate white flashes on load/reload/theme changes.
- Set explicit `background-color: var(--sp-paper)` on `html`, `body`, `#root`, and `.sp-app-shell` (`#0d1117` dark / `#ffffff` light).
- Synced `--sp-app-height` and `--sp-viewport-top` cleanly from `window.visualViewport` (`Math.round(vv.height)px`) when available (falling back to `100dvh`), with zero double-subtraction of keyboard height and safe-area padding applied once at the footer/dialog shell boundaries.

### 4.5 Ninja Cursor Engine (`src/features/editor/codemirror/cursor-layer.ts`, `src/utils/hooks/use-cursor-motion.ts`)
- Configurable modes in `System → Appearance → Caret`: `Classic`, `Smooth`, and `Ninja` (initial defaults: Desktop `Ninja`, Touch/coarse `Smooth`, `prefers-reduced-motion` forces `Classic`).
- Implemented as a GPU-composited `translate3d` CodeMirror 6 `ViewPlugin` inside `view.scrollDOM`:
  - Real CodeMirror document, selection, IME composition, and input transactions execute synchronously with zero delay.
  - Strict layout read/write separation via `view.requestMeasure`.
  - Smooth retargeting from current rendered position with rapid-burst duration compression so fast mechanical-keyboard typing never queues or trails behind.
  - Ninja mode computes travel distance and angle (inspired by Obsidian Ninja Cursor 0.0.14's `75ms cubic-bezier(0.34, 1.26, 0.84, 1)` directional feel) with subtle directional stretch on short/medium moves and clean snapping on long jumps (>220px), multi-line wraps, and container scrolling.
  - Automatically yields to the native caret during IME composition, nonempty selections, blur, or unmeasurable coordinates—guaranteeing zero duplicate carets.

### 4.6 Editor Performance & Smart Labels
- Scoped `url-click.ts` and `paper-labels.ts` strictly to `view.visibleRanges` with cached fenced-code ranges and cached goal alias maps.
- Added `lastHoveredKey` guard in `task-close.ts`.
- Added O(1) sound plain-prose fast-path (`tryFastProseUpdate`) in `src/features/goals/tasks.ts`, preserving referential equality for unchanged `completed`/`scheduleDates`/`retainedBlocks` and emitting `"sp-task-completed"`.
- Added large-document (>6 KB) plain-typing burst coalescing (`110ms`, flushed immediately on structural/task edits, blur, unmount, `visibilitychange`, and `pagehide`) in `use-markdown-editor.ts` plus `document.fonts.ready` geometry remeasure.
- Serialized coalesced IndexedDB writes + `completedActivityDocsAtom` in `multi-document.ts` so inline heatmaps/dashboards never recalculate on unrelated prose keystrokes.
- Added `humanPreview()` in `src/features/pages/navigation.ts` for human-readable page previews without mutating Markdown.

### 4.7 Safe Page Deletion, 30-Day Trash & Sync/Backup Integration
- Added restrained three-dot page actions menu (`More actions for <title>`) inside Browse Pages (`Rename`/`Edit date`, `Pin`/`Unpin`, `Move to trash`).
- Moving to trash displays explicit consequences (linked completed activity count, linked calendar blocks), preserves all other pages/order/pins, keeps active page valid (creating an empty fallback paper if the last page is trashed), provides immediate inline + toast `Undo`, and moves the page to `Browse Pages → Recently deleted` (30-day recovery metadata).
- Historical completed activity stays preserved across active and trashed pages without duplication upon restore.
- Restoring a trashed daily page whose date is occupied presents `Compare both versions`, `Restore as regular page`, and `Cancel`.
- Permanent deletion requires explicit confirmation and emits an irreversible sync delete tombstone.
- **Database Migration**: Added non-destructive migration [`supabase/migrations/20261214000004_document_trash.sql`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/supabase/migrations/20261214000004_document_trash.sql) (and appended to `supabase/setup.sql`):
  - Adds nullable `trashed_at bigint` and `trashed_date_key text` columns to `public.documents`.
  - Updates `documents_unique_live_daily_idx` to `WHERE date_key IS NOT NULL AND deleted_at IS NULL AND trashed_at IS NULL` so trashed daily pages free their calendar date slot safely.
  - Updates `sp_build_document_payload` and `sync_push_batch` (`SECURITY INVOKER` + RLS intact) to persist and replicate `trashedAt` / `trashedDateKey` as reversible upserts rather than irreversible delete tombstones.
  - Migrations `001`–`003` were left strictly untouched.
- **Backup Compatibility (`src/features/sync/backup.ts`)**: Version 1 backup exports now include `trashedPages`; imports remain fully backward-compatible with older v1 backups lacking `trashedPages`.

### 4.8 Batcat Footer Companion (`src/features/companion/`)
- Adapted the owner's portfolio Batcat (`ahthe` untouched) using existing `motion/react` (zero new dependencies).
- Lazy-loaded (`dist/assets/batcat-button-*.js`, 14.23 kB) with an interactive `BatcatStaticSvg` Suspense + offline fallback so footer height/width never reflows and startup bundle stays clean.
- Renders a 28px character inside a transparent 44×44px touch-safe button replacing `SP` beside the date, opening `System → Account & sync` (while keeping `/landing` accessible via `System → About`).
- Calm attentive pose during typing, occasional blink/ear perk on task completion (`sp-task-completed`), static under `prefers-reduced-motion` and focus mode, mobile coarse-pointer skips pointer tracking, pauses cleanly when `document.hidden` or offscreen via `IntersectionObserver`.

### 4.9 Original Branded Icons & PWA Experience (`vite.config.ts`, `src/utils/hooks/use-pwa.ts`, `public/`)
- Created an original minimal geometric folded-wing vector emblem (`public/favicon.svg`, `public/icon-maskable.svg`) on `#0d1117` graphite with warm-white mark and subtle `#83d5b6` jade accent—no Adobe Stock asset used or traced.
- Generated complete lossless icon suite (`favicon.ico`, `icon-16.png`, `icon-32.png`, `apple-touch-icon.png` 180×180, `icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, `icon-maskable-512.png`).
- Updated Vite PWA manifest: `name: "Super Productivity"`, `short_name: "Super"`, `display: "standalone"`, `start_url: "/"`, `scope: "/"`, `theme_color: "#0d1117"`, `background_color: "#0d1117"`, separate `"any"` and `"maskable"` icon entries.
- Switched to `registerType: "prompt"` + `injectRegister: false` with a single native `navigator.serviceWorker.register("/sw.js")` hook (`use-pwa.ts`), non-disruptive update prompt, `System → Install app` action (hidden in standalone mode, concise manual fallback when `beforeinstallprompt` is unsupported), and strict `NetworkOnly` rules preventing Supabase auth/REST/Realtime traffic from ever entering SW caches.

---

## 5. Modified & New Files

### Modified Files (51)
- `index.html`, `vite.config.ts`, `public/favicon.ico`, `supabase/setup.sql`
- `src/globals.css`, `src/utils/theme-initializer.ts`, `src/page/editor-page.tsx`, `src/page/landing-page.tsx`
- `src/utils/atoms/multi-document.ts`, `src/utils/components/footer.tsx`, `src/utils/components/toast.tsx`, `src/utils/components/tooltip.tsx`, `src/utils/hooks/use-user-activity.ts`
- `src/features/sync/account.tsx`, `src/features/sync/auth.ts`, `src/features/sync/backup.ts`, `src/features/sync/engine.ts`, `src/features/sync/supabase.ts`, `src/features/sync/sync-coordinator.tsx`, `src/features/sync/sync.css`
- `src/features/editor/codemirror/cursor-layer.ts`, `src/features/editor/codemirror/paper-labels.ts`, `src/features/editor/codemirror/tasklist/task-close.ts`, `src/features/editor/codemirror/url-click.ts`, `src/features/editor/codemirror/use-editor-theme.ts`, `src/features/editor/codemirror/use-markdown-editor.ts`
- `src/features/editor/multi/dock-menu.tsx`, `src/features/editor/multi/document-navigation.tsx`, `src/features/editor/multi/multi-editor.tsx`
- `src/features/menu/system-menu.tsx`, `src/features/menu/command-menu.tsx`, `src/features/history/history-modal.tsx`, `src/features/time-display/hours-display.tsx`
- `src/features/modules/extension.tsx`, `src/features/modules/modules.css`, `src/features/modules/panel.tsx`
- `src/features/pages/navigation.ts`, `src/features/pages/page-dialog.tsx`, `src/features/pages/pages.css`, `src/features/pages/repository.ts`
- `src/features/goals/goals.css`, `src/features/goals/tasks.ts`
- `src/features/calendar/block-form.tsx`, `src/features/calendar/calendar.css`, `src/features/calendar/calendar.tsx`
- `src/components/ui/ardeo-streak.tsx`, `src/features/dashboard/dashboard.css`, `src/features/dashboard/dashboard.tsx`
- Updated existing E2E specs for legitimate Phase 6.5 user-facing behavior changes:
  - `e2e/editor.spec.ts`: Updated landing navigation check from footer `SP` link to `System → About` (per Section 7 replacing `SP` with Batcat).
  - `e2e/sync.spec.ts`: Updated auth helper to open the dedicated `AuthDialog` from `Account & sync` (per Section 3 moving auth forms out of the 268px popover).
  - `e2e/advanced-calendar.spec.ts`: Updated `open()` helper to click `.cm-content` before typing so mobile touch tests reflect intentional tap-to-write (per Section 4 #1–#2).

### New Files (31)
- Design tokens & hooks/policies:
  - `src/styles/tokens.css`, `src/utils/focus-policy.ts`, `src/utils/hooks/use-cursor-motion.ts`, `src/utils/hooks/use-pwa.ts`, `src/utils/hooks/use-viewport.ts`, `src/vite-env.d.ts`
- Auth & Companion:
  - `src/features/sync/auth-dialog.tsx`
  - `src/features/companion/config.ts`, `geometry.ts`, `rig.ts`, `mind.ts`, `batcat-static.tsx`, `batcat-button.tsx`
- Database migration & docs:
  - `supabase/migrations/20261214000004_document_trash.sql`
  - `docs/PHASE_6_5_POLISH.md`, `docs/ASTRA_REVIEW_HANDOFF.md`
- Branded PWA & favicon assets:
  - `public/favicon.svg`, `public/icon-maskable.svg`, `public/icon-16.png`, `public/icon-32.png`, `public/apple-touch-icon.png`, `public/icon-192.png`, `public/icon-512.png`, `public/icon-maskable-192.png`, `public/icon-maskable-512.png`
- New Phase 6.5 E2E regression specs:
  - `e2e/auth-ui.spec.ts`, `e2e/mobile-focus.spec.ts`, `e2e/page-trash.spec.ts`, `e2e/editor-fluidity.spec.ts`, `e2e/pwa-installability.spec.ts`, `e2e/visual-polish.spec.ts`, `e2e/slash-menu-positioning.spec.ts`, `e2e/companion.spec.ts`

---

## 6. Before vs. After Diagnostics & Visual Review

Sanitized screenshots are stored outside public production assets at:
- Baseline: `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\baseline\`
- After: `C:\Users\Ahthesham Ali\.gemini\antigravity-cli\brain\95686f3a-5f17-4eea-b47d-87cb9765cdff\scratch\screenshots\after\`

| Check | Baseline (Before) | Final (After) |
| --- | --- | --- |
| Dark root `html / body / #root` bg | `rgba(0, 0, 0, 0)` (transparent) | `rgb(13, 17, 23)` (`#0d1117`) |
| Light root `html / body / #root` bg | `rgba(0, 0, 0, 0)` (transparent) | `rgb(255, 255, 255)` (`#ffffff`) |
| Dark slash menu bg / text | `rgba(0, 0, 0, 0)` / `rgb(245, 245, 245)` | `rgb(23, 28, 35)` / `rgb(230, 237, 243)` |
| Light slash menu bg / text | `rgba(0, 0, 0, 0)` / `rgb(17, 17, 17)` | `rgb(255, 255, 255)` / `rgb(32, 33, 36)` |
| Dark `Sign in` primary button bg / text | `rgb(10, 10, 10)` / `rgb(10, 10, 10)` (1:1 invisible) | `rgb(230, 237, 243)` / `rgb(13, 17, 23)` (~15.5:1) |
| Light `Sign in` primary button bg / text | `rgb(255, 255, 255)` / `rgb(255, 255, 255)` (1:1 invisible) | `rgb(24, 28, 34)` / `rgb(255, 255, 255)` (~17.1:1) |
| Mobile active element on load | `.cm-content` (summoned keyboard) | `body` (no keyboard) |
| Mobile active element after `System` tap | `.cm-content` (retained/reopened keyboard) | `.sp-footer-btn` (never `.cm-content`) |
| App-rendered red `!` circles | `0` | `0` |

All key light/dark desktop and mobile screenshots (`02-tasks-labels`, `04-slash-menu`, `05-system-menu`, `06-appearance`, `07-account`, `07b-auth-dialog`, `08-dashboard`, `09-browse-pages`, `10-goals`, `11-calendar-week`, `13-calendar-block-form`, `14-page-dock`, `mobile-dark-01-system`, `mobile-dark-03-auth-dialog`) were opened and visually reviewed.

---

## 7. Production Editor Performance Measurements

### Measurement Environment & Method
- **Hardware**: AMD Ryzen 9 5900HS (16 logical cores, 15 GB RAM), Windows 11 (`win32 x64`, `10.0.26300`), Node `v26.4.0`.
- **Browser & Build**: Playwright headless Chromium against a real production `vite build` (`dist/`) served over local HTTP with isolated browser contexts and zero concurrent background jobs.
- **Method**: 35-character typing burst (`keydown` → double `requestAnimationFrame` paint) + 20 arrow-key movements + `PerformanceObserver` `longtask` entries (>50ms). Raw JSON outputs saved in `scratch/editor-profile-before.json` and `scratch/editor-profile-after-clean.json`.

| Scenario | Before p95 Typing | After p95 Typing | Before Long Tasks (>50ms) | After Long Tasks (>50ms) | Target |
| --- | --- | --- | --- | --- | --- |
| `desktop-empty` (1280×800, 1× CPU) | `16.4 ms` | **`16.4 ms`** | `0` | **`0`** | `< 32 ms` (Met) |
| `desktop-100-lines` (1280×800, 1× CPU) | `17.1 ms` | **`16.7 ms`** | `0` | **`0`** | `< 32 ms` (Met) |
| `desktop-1000-lines` (1280×800, 1× CPU) | `45.6 ms` | **`25.3 ms`** | `0` | **`0`** | `< 32 ms` (Met, -44.5%) |
| `desktop-10000-lines` (1280×800, 1× CPU) | `137.3 ms` | **`26.4 ms`** | `36` (max 139ms) | **`3`** (background flush) | `< 32 ms` (Met, **5.2× faster**) |
| `desktop-inline-modules` (100 lines + open heatmap) | `15.5 ms` | **`16.0 ms`** | `0` | **`0`** | `< 32 ms` (Met) |
| `mobile-1000-lines-4x-cpu` (390×844, 4× CPU throttle) | `160.2 ms` | **`51.0 ms`** (p50 `41.6 ms`, avg `44.2 ms`) | `36` (max 159ms) | **`6`** (max 101ms) | `< 50 ms` (**3.1× faster**; 1.0ms over target under 4× synthetic throttle on 1,000 lines) |

---

## 8. Final Automated Verification Results

All commands executed against the final working tree with zero subsequent code edits:

| Command | Result | Details |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | **PASS** | 0 TypeScript errors |
| `pnpm lint` | **PASS** | 0 errors (105 warnings across 187 files; baseline was 90 warnings across 163 files, mostly pre-existing `docs/progress-concept.html` & repository style hints) |
| `pnpm exec vitest run src --browser.headless` | **PASS** | **20 / 20** test files, **186 / 186** tests passed (Node + headless Chromium, 6.99s) |
| `pnpm exec playwright test --workers=3 --reporter=line --timeout=50000` | **PASS** | **64 / 64** E2E tests passed in 2.1m (42 original + 22 new Phase 6.5 regression scenarios across 8 new spec files) |
| `pnpm build` | **PASS** | Built in 20.54s; `dist/manifest.webmanifest` (0.67 kB), `dist/sw.js` (151 precached entries, 3784.72 KiB), `batcat-button` lazy-split (14.23 kB) |
| Production PWA audit (`scratch/verify-pwa-prod.mjs`) | **PASS** | `registrationCount: 1` (`/sw.js`), `offlineLaunchSucceeded: true`, `cachedEntryCount: 144`, `forbiddenCount: 0` (zero Supabase/auth URLs cached), `consoleErrors: []` |

---

## 9. Physical-Device Testing Disclosure & Remaining Limitations

1. **Physical Mobile Device Testing Not Performed**: All mobile checks (320px–430px viewports, touch tap/drag emulation, coarse-pointer media queries, visual viewport behavior, PWA service worker offline launch) were verified in headless Chromium emulation on Windows 11. Physical Android Chrome installation, OS gesture navigation bar tinting, native Gboard/Samsung Keyboard animation frames, and iOS Safari home-screen safe-area behavior remain unverified until tested on physical hardware.
2. **Live Hosted Supabase Email Verification & Password Recovery Not Executed**: Authentication, confirmation screen UI, resend cooldown, conflict handling, and sync flows were verified against an isolated local mock Supabase Auth/PostgREST server (`e2e/auth-ui.spec.ts`, `e2e/sync.spec.ts`) without touching `.env.local` or live user data. End-to-end SMTP email delivery, verification callback redirect, and password-recovery link completion against the live hosted Supabase project require manual testing in an authorized environment.
3. **Browser-Owned & OS-Owned Surfaces**:
   - Third-party browser extensions (such as Grammarly's floating red `!` status indicator on `contenteditable` editors) inject DOM outside the application's control and cannot be removed by app CSS/JS.
   - Android OEM system gesture bars and keyboard transition frames may briefly paint OS-owned chrome outside the web viewport.
4. **30-Day Server-Side Trash Purge Automation Deferred**: The client displays exact 30-day retention countdowns (`TRASH_RETENTION_DAYS = 30`) and supports immediate Restore or manual Permanent Delete (which emits a sync delete tombstone), and `trashed_at` is persisted in PostgreSQL via migration `000004`. Automatic scheduled server-side purging via `pg_cron` / Edge Function is intentionally deferred and not claimed as live.
5. **Local Self-Hosted Web Fonts**: Existing Google Fonts / system font stack (`iA Writer Mono`, etc.) were preserved without replacing the owner's typography; `document.fonts.ready` geometry remeasure prevents stale cursor/layout coordinates when fonts load, and offline fallback uses system monospace cleanly.

---

## 10. Required Manual Configuration

1. **Apply New Supabase Migration**: Run [`supabase/migrations/20261214000004_document_trash.sql`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/supabase/migrations/20261214000004_document_trash.sql) in the Supabase SQL Editor (or via `supabase db push`) before enabling multi-device Trash synchronization in production. Prior migrations `001`–`003` do not need to be re-run.
2. **Supabase Auth Redirect URLs**: Confirm the deployed production origin is listed in Supabase Dashboard → Authentication → URL Configuration → Site URL & Redirect URLs so email verification and password recovery callbacks return to the deployed app.
3. **Physical Android Chrome PWA Smoke Check**: After deployment, install via Chrome → Add to Home Screen / `System → Install app` on a physical Android device to confirm dark splash/status bar, keyboard viewport resize without white gaps, and Batcat/System tap ergonomics.

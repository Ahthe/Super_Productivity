# Astra Independent Review Handoff — Phase 6.5

This checklist summarizes Phase 6.5 status for **Astra (Codex)** across strictly separated verification categories. No secrets, `.env.local` values, or personal owner data are included, and no git commits, pushes, deployments, or live production database changes were executed.

---

## Database Migration Status

- **New Supabase SQL migration requires manual application before production use**:
  - [`supabase/migrations/20261214000004_document_trash.sql`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/supabase/migrations/20261214000004_document_trash.sql) (also appended to [`supabase/setup.sql`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/supabase/setup.sql)).
  - Non-destructive additive change (`trashed_at`, `trashed_date_key`, partial unique index `documents_unique_live_daily_idx`, updated `sp_build_document_payload` & `sync_push_batch` preserving `SECURITY INVOKER` and RLS).
  - Existing migrations `001`–`003` were not edited.

---

## IMPLEMENTED AND VERIFIED

- **Critical Auth UI Visibility & Dialog Experience** ([`src/features/sync/auth-dialog.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/sync/auth-dialog.tsx), [`src/features/sync/sync.css`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/sync/sync.css), [`src/features/sync/account.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/sync/account.tsx), [`src/features/sync/auth.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/sync/auth.ts))
  - Replaced `background: currentColor` with explicit `--sp-primary-button` / `--sp-primary-button-text` tokens (~15.5:1 dark, ~17.1:1 light contrast).
  - Dedicated desktop dialog / mobile sheet with Sign in, Create account (Confirm password + mismatch message), Forgot password, Show/Hide password, single-submit Enter guard, email-verification screen with 30s resend cooldown, sanitized errors, and compact `Account & sync` summary.
  - Verified by `e2e/auth-ui.spec.ts` (3/3), `e2e/sync.spec.ts` (4/4), and visual inspection of light/dark desktop & mobile screenshots.
- **Centralized Mobile Keyboard & Focus Policy** ([`src/utils/focus-policy.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/utils/focus-policy.ts), `use-markdown-editor.ts`, `multi-editor.tsx`, `editor-page.tsx`, `system-menu.tsx`)
  - Mobile touch loads do not auto-focus CodeMirror; tapping paper starts writing; 10× repeated `System` taps, Appearance toggles, and dialog navigation never refocus CodeMirror; desktop typing/shortcuts and Escape/Ctrl+K flows remain fast and reliable.
  - Verified by `e2e/mobile-focus.spec.ts`, `e2e/editor.spec.ts`, `e2e/goals.spec.ts`, and `after/diagnostics.json`.
- **Root Backgrounds, Viewport Architecture & Pre-Paint Theme** ([`index.html`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/index.html), [`src/utils/hooks/use-viewport.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/utils/hooks/use-viewport.ts), [`src/globals.css`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/globals.css), [`src/utils/theme-initializer.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/utils/theme-initializer.ts))
  - `viewport-fit=cover`, synchronous pre-paint dark/light initializer, dynamic `#sp-theme-color`, solid `#0d1117`/`#ffffff` on `html`, `body`, `#root`, `.sp-app-shell`, single `visualViewport` height sync, and CodeMirror `scrollMargins`.
  - Verified across all 13 responsive viewports (320×568 through 2560×1440) in both themes via `e2e/visual-polish.spec.ts` (0 horizontal overflow, 0 transparent roots, 0 console errors).
- **Opaque Slash Command Menu & Viewport Bounds** ([`src/features/modules/modules.css`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/modules/modules.css), [`src/features/modules/extension.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/modules/extension.tsx))
  - Solid `#171c23` (dark) / `#ffffff` (light) elevated surface (`z-index: 80`), consistent SVG icons, viewport & footer clamping, `visualViewport` remeasure, zero bleed-through over inline dashboards/heatmaps.
  - Verified by `e2e/slash-menu-positioning.spec.ts`, `e2e/modules.spec.ts`, and visual screenshots.
- **Red `!` Exclamation Badge Audit & In-App Storage Warning** ([`src/features/pages/page-dialog.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/pages/page-dialog.tsx))
  - Confirmed 0 app-owned red circular `!` badges (origin is external Grammarly browser extension attaching to `.cm-content`); upgraded `SaveWarning` with icon, semantic tokens, and safe-area padding.
- **Shared Semantic Design System** ([`src/styles/tokens.css`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/styles/tokens.css))
  - Unified colors, borders, buttons, inputs, dialogs, menus, focus rings, spacing, radii, and motion tokens across System menu, Command menu, History, Goals, Calendar, Dashboard, Pages, Sync, Tooltips, and Toasts.
- **Ninja Cursor Engine & Editor Performance** ([`src/features/editor/codemirror/cursor-layer.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/editor/codemirror/cursor-layer.ts), [`src/utils/hooks/use-cursor-motion.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/utils/hooks/use-cursor-motion.ts), `url-click.ts`, `paper-labels.ts`, `task-close.ts`, `tasks.ts`, `use-markdown-editor.ts`)
  - `Classic`, `Smooth`, and `Ninja` GPU-composited caret modes selectable in `System → Appearance → Caret`, respecting `prefers-reduced-motion`, IME composition, selection, and zero duplicate carets.
  - 10,000-line desktop typing p95 improved from `137.3ms` to `26.4ms` (5.2× faster); 1,000-line desktop p95 improved from `45.6ms` to `25.3ms`; 1,000-line 4×-CPU-throttled mobile improved from `160.2ms` to `51.0ms` (3.1× faster).
  - Verified by `e2e/editor-fluidity.spec.ts` (4/4), Vitest (186/186), and standalone production profiler (`scratch/editor-profile-after-clean.json`).
- **Safe Page Deletion, 30-Day Trash, Backup Compatibility & Dock Refinement** ([`src/features/pages/page-dialog.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/pages/page-dialog.tsx), [`src/features/pages/repository.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/pages/repository.ts), [`src/utils/atoms/multi-document.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/utils/atoms/multi-document.ts), [`src/features/sync/backup.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/sync/backup.ts), [`src/features/editor/multi/dock-menu.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/editor/multi/dock-menu.tsx))
  - Three-dot actions menu, deletion confirmation with activity/calendar-block consequences, Undo banner + toast, Recently deleted tab, duplicate-date conflict comparison/restore, permanent delete confirmation, ID-identity repository removals, crash-window `sync_dirty_ids` reconciliation, v1-compatible `trashedPages` backup/restore, and clean unclipped 5-card Page Dock with human-readable previews.
  - Verified by `e2e/page-trash.spec.ts` (4/4), `e2e/pages.spec.ts` (2/2), `e2e/labels-backup.spec.ts` (2/2), and visual screenshots.
- **Batcat Footer Companion** ([`src/features/companion/`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/features/companion/batcat-button.tsx), [`src/page/editor-page.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/page/editor-page.tsx))
  - Lazy-loaded (14.23 kB chunk) with resilient offline static fallback, 28px character in transparent 44×44px button replacing `SP` beside the date, opening `System → Account & sync`, calm during typing, static under reduced motion/focus mode, pauses when hidden/offscreen.
  - Verified by `e2e/companion.spec.ts` (3/3), `e2e/editor.spec.ts`, and visual screenshots.
- **Original Branded PWA Icons, Manifest & Offline Launch** ([`vite.config.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/vite.config.ts), [`src/utils/hooks/use-pwa.ts`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/utils/hooks/use-pwa.ts), `public/icon-*.png`, `public/favicon.svg`, `public/icon-maskable.svg`)
  - Original minimal folded-wing emblem (zero Adobe Stock watermarked art), full PNG/ICO/SVG + separate standard/maskable manifest icons, `#0d1117` theme/background, single `/sw.js`, non-disruptive update prompt, `System → Install app` action, strict Supabase `NetworkOnly`.
  - Verified by `e2e/pwa-installability.spec.ts` (3/3), `pnpm build`, and production preview audit (`scratch/verify-pwa-prod.mjs`).
- **Dashboard, Heatmap & Calendar Refinements** ([`src/components/ui/ardeo-streak.tsx`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/src/components/ui/ardeo-streak.tsx), `dashboard.tsx`, `dashboard.css`, `calendar.tsx`, `calendar.css`, `block-form.tsx`)
  - Clamped progress ring with uncapped >100% display percentage, quiet empty state, capped first-month cell sizing, scroll-stable category switching, crisp Calendar tokens, touch-scroll-safe block grips, `Escape` → `Ctrl+K` race fix.
  - Verified by `e2e/dashboard.spec.ts` (2/2), `e2e/calendar.spec.ts` (2/2), `e2e/advanced-calendar.spec.ts` (6/6), `e2e/polish.spec.ts` (2/2), and visual screenshots.

---

## IMPLEMENTED BUT NOT VERIFIED

1. **Migration `20261214000004_document_trash.sql` Against Live PostgreSQL / Supabase**
   - SQL syntax, `SECURITY INVOKER`, RLS alignment, partial unique index (`WHERE trashed_at IS NULL`), and RPC payload schema were authored and reviewed against `001`–`003` and `engine.ts`, and client trash sync logic was verified locally, but the migration has **not** been executed against a live Supabase PostgreSQL instance.
   - **Verification steps**: Apply [`supabase/migrations/20261214000004_document_trash.sql`](file:///C:/Users/Ahthesham%20Ali/Documents/4.Projects/3.%20Nextjs%20Projects/Super_Productivity/ephe-main/ephe-main/supabase/migrations/20261214000004_document_trash.sql) to a staging/authorized Supabase project, sign in on two browsers, move a daily page to Trash on Browser A, click `Sync now`, confirm it appears in `Recently deleted` on Browser B without resurrecting, restore it on Browser B, and verify it restores cleanly on Browser A.
2. **Physical Android Chrome / iOS Safari Installed PWA & Native Keyboard Behavior**
   - Viewport architecture, `viewport-fit=cover`, dynamic `#sp-theme-color`, Batcat touch target, and focus policy were verified in Chromium emulation only—not on physical mobile hardware.
   - **Verification steps**: Serve the production build over HTTPS to an Android phone in Chrome, install via `System → Install app` or Chrome's install menu, verify (a) branded launcher icon and dark splash screen, (b) zero white strips at top/bottom or above Gboard when opening the keyboard, (c) tapping `System` 10 times never opens the keyboard, and (d) Android Back closes menus/dialogs before exiting.

---

## PARTIALLY IMPLEMENTED

1. **Mobile 1,000-Line 4×-CPU Synthetic Latency Target**
   - Improved from `160.2ms` p95 / 36 long tasks to `51.0ms` p95 (`41.6ms` p50, `44.2ms` avg, 6 long tasks) on a 1,000-line paper under 4× synthetic CPU throttling—1.0ms above the `<50ms` stretch target (desktop 10,000-line p95 is `26.4ms`, well under `<32ms`).
   - **Reproduction**: Run `node "...\scratch\profile-editor.mjs" check 4177` against `dist/` and inspect the `mobile-1000-lines-4x-cpu` entry.

---

## BLOCKED BY EXTERNAL CONFIGURATION

1. **Live Supabase Auth Email Confirmation & Password Recovery Links**
   - Cannot send real verification/recovery emails or exercise live SMTP callback links in this sandboxed offline test environment without touching the owner's live Supabase project/account.
   - **Verification steps**: On an authorized test Supabase project with Confirm Email enabled and Site/Redirect URLs configured, open `System → Account & sync → Create account`, submit a test address, confirm the verification screen + 30s resend cooldown appear, click the real email confirmation link, verify callback lands cleanly on the app, then test `Forgot password?` → reset email → `Update password`.
2. **Third-Party Extension Floating Red `!` Badge**
   - Confirmed to originate from the owner's Grammarly browser extension rather than Super Productivity.
   - **Reproduction**: Open the app in a clean Chrome Guest/Incognito profile (extensions disabled) — no red `!` appears; re-enable Grammarly on `localhost` — Grammarly attaches its floating status badge to `.cm-content`.

---

## DEFERRED

1. **Automated Server-Side 30-Day Trash Purge (`pg_cron` / Edge Function)**
   - Client displays accurate 30-day retention countdowns and supports Restore and confirmed Permanent Delete (emitting sync tombstones), and PostgreSQL stores `trashed_at`. Automatic background server-side purging after 30 days is intentionally deferred for a future operational phase and is not claimed as active.
2. **Self-Hosted Local Font Bundling**
   - Preserved the owner's existing font configuration and added `document.fonts.ready` editor remeasurement + system monospace offline fallback without replacing or modifying typography choices.
3. **Phase 7 Features**
   - Deliberately paused per instructions.

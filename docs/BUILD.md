# Super Productivity | Build log

## Phase 6 · Supabase authentication and cross-device sync

Replaced the previously planned Clerk + separate API backend with a free-tier **Supabase Auth, PostgreSQL, Row Level Security, Realtime, and transactional RPC** integration. See [Supabase setup](SUPABASE_SETUP.md) and [Sync architecture](SYNC_ARCHITECTURE.md).

- **Authentication (6A):** Added `@supabase/supabase-js` with a modular client (`src/features/sync/supabase.ts`), `.env.example`, and Git-ignored `.env.local`. Supports email/password sign-in and sign-up, persistent sessions, automatic token refresh, password recovery, sign-out, and optional Google OAuth (`VITE_SUPABASE_GOOGLE_OAUTH=true`). Guest Mode remains the default and works without Supabase environment variables. No login wall, sidebar, navbar, or avatar was added to the writing surface; everything lives inside **System → Account & sync**.
- **Database & RLS (6B):** Added version-controlled migrations in `supabase/migrations/` and a single-paste `supabase/setup.sql` for the Supabase SQL Editor covering `user_profiles`, `documents`, `document_orders`, `goal_categories`, `goals`, `goal_targets`, `tasks`, `task_completions`, `goal_entries`, `calendar_blocks`, `pinned_modules`, `snapshots`, `sync_operations`, and `sync_changes`. Enforces one live daily page per user per date, owner-scoped composite foreign keys, forced `auth.uid()` RLS policies (`SELECT`, `INSERT`, `UPDATE`, `DELETE` with `WITH CHECK`), an owner-enforcing trigger (`sp_enforce_owner_id`), and `SECURITY INVOKER` sync RPCs (`sync_push_batch`, `sync_pull_changes`, `sync_bootstrap`).
- **Offline-first sync (6C):** Preserved IndexedDB local-first saves with a persistent, account-scoped outbox (`super-productivity-sync-user-<id>`). Edits coalesce per entity and debounce network pushes (never uploading per keystroke), flush in bounded batches of 25 with idempotent operation IDs and exponential backoff, and converge via Supabase Realtime (`sync_changes`) plus incremental cursor pull on login, reconnect, window focus, app resume, and 8-second foreground polling. Unsynchronized local documents are never overwritten; conflicting edits and same-date collisions preserve both versions for review (`Keep mine`, `Use cloud version`, `Keep both`, `Merge`). Deletion tombstones prevent stale resurrection.
- **Migration & isolation (6D–6F):** First-time sign-in previews local record counts and offers **Import my existing local workspace**, **Open my cloud workspace**, or **Continue locally** without silently uploading or deleting guest data, using a SHA-256 import ledger and deterministic operation IDs to prevent duplicate imports on retry. Expired sessions pause transport (`Sync paused`) while retaining queued edits; explicit sign-out checks for pending edits and purges private local account data before returning to Guest Mode. Workbox (`vite.config.ts`) excludes Supabase and authenticated responses with `NetworkOnly`.

Verification passed for `pnpm exec tsc --noEmit`, `pnpm lint` (0 errors; 90 pre-existing repository warnings), `pnpm exec vitest run src --browser.headless` (20 test files, 186 tests including 8 new Node + Chromium sync tests), `pnpm exec playwright test --workers=3 --reporter=line` (42 Chromium scenarios including 4 new multi-context desktop/phone sync specs), and `pnpm build` (generating `dist/sw.js` with `NetworkOnly` rules). Cross-device Playwright tests ran the real `@supabase/supabase-js` client against a local Supabase-protocol HTTP test harness; verification against a live hosted Supabase project and physical phones remains pending manual credential setup.

## Phase 6 started · Clean labels and local transfer

The [paper preview](clean-labels.png) shows recognized goal and category names and compact time labels. Click or tap a label to edit the original syntax. A standalone range is display-only. Put the range after a named checkbox to schedule work. Unknown tags, fenced code and incomplete ranges remain literal. Copy, export and undo continue to use the underlying Markdown.

System → Account & sync → Export backup produces a versioned, unencrypted JSON file. Keep it private. The file includes ordered pages, tasks, pinned modules, local goals, progress, snapshots, completed-task history, Single content, time blocks and the source timezone. It excludes appearance settings and temporary modules.

Select Preview backup to verify the checksum and inspect counts. Restore as copy writes to fresh IndexedDB databases and scoped local storage, verifies the saved records, then opens the new local workspace. Use Local workspace to return to the original. An existing tab keeps its workspace until reload. A checksum detects accidental damage. Only restore files from a trusted source.

This is manual transfer. No notes are uploaded. Clerk sessions, the PostgreSQL service, account-specific offline queues, conflict handling and automatic cross-device updates remain pending. No live Clerk or PostgreSQL configuration was present for this pass.

## Phase 5 · Time blocking

Open Calendar from the footer date, System or the command palette. [Week on desktop](calendar-week.png) shows the drag preview. [Day on a phone](calendar-phone.png) shows overlaps and touch handles. The previews use sample tasks in isolated Chromium sessions.

- Drag a blank range in either direction. A click starts a 30-minute draft. The start snaps down to a quarter hour and the moving edge rounds to the nearest quarter hour, following Analog's week view. Drag blocks across columns, resize from below, or use the form for exact times. Undo reverses the latest block change.
- Unscheduled lists unchecked tasks on the selected paper without blocks. Drag one into the grid, tap it and then tap a time, or use Schedule. Block time for a task can add another session. On phones use the grip to move and swipe over the title to scroll. Agenda gives every title its own row.
- Select the month heading to jump to a date. Month opens a chosen date in Day. The inline calendar opens the same date and scope, with controls to clear the filter, edit a block or schedule a task.
- Overnight work appears on both dates with one ID. Try `- [ ] Read @11pm - @1am` or `- [ ] Read @11pm 2h`. The form treats an earlier end as tomorrow. Text ranges roll forward from PM to AM. A duration can span up to 24 wall hours.
- A deleted task's retained block offers Keep standalone or Remove block when its date is visible. A flushed completion stays linked. Finishing a time interval does not check the task.
- Calendar uses the browser's local time zone. Gemini Neon helped review daylight-saving conversion. The form suggests a valid time for skipped minutes and requires a choice for repeated times. Calendar saves record the chosen instants and zone. Typed times needing clarification show Resolve time in Calendar. Changing device zones does not automatically convert the displayed wall times.

This phase supersedes the same-day and automatic block removal limitations recorded below. Local data stays in the current browser. Account sync, external calendars and recurring events are outside this phase.

Verification passed for 178 unit and component tests and 36 Chromium scenarios, including a real pointer drag, simulated touch placement, scrolling and movement, inline filters, overnight editing, task removal, instant flush and New York daylight-saving transitions. The production build passed. Lint reported warnings without errors. All four views fit the 320 px phone viewport. Physical iOS and Android testing remains pending.

## Phase 4.5 · System, history and time blocks

The [System menu](system45.png) keeps Dashboard, Calendar, Goals and page actions visible. Activity & history includes unfinished tasks and snapshots. Appearance holds theme, paper, width, font and cursor. Preferences holds Focus, Editor and Task flush. Escape goes back one level. Account & sync explains where guest data lives. Float stays available on supported browsers.

The [first-month view](heat45.png) uses the local start date or earlier recorded activity. Pre-start days have no cells and future dates are muted. Later months switch to a Monday-first weekly grid. Available width determines how many weeks fit, up to 52. Earlier and recent controls page through the history. Inline and full-size views share these calculations.

In Multi mode type `- [ ] Gym @6am - @7:00 am` or `- [ ] Study @9am 90m`. A trailing range or duration on a named checkbox creates a live calendar block tied to the task ID. Dated pages use the paper date. Newly scheduled tasks on undated pages use the local date when entered. Editing or dragging a derived block updates the time text. A move to a different date keeps the paper in place and stores a date override. Deleting the derived block removes its timing, leaving the task intact. Removing the task also removes its derived block. Independent manual blocks are stored separately.

Gemini Neon drafted the time matcher. The implementation checks 12-hour input and rejects reversed, incomplete and overnight ranges. Single start times have no implicit length. Cross-midnight planning, cloud sync and physical-device verification are still pending.

Verification passed for 178 unit and component tests, 30 Chromium scenarios and the production build. Lint completed with warnings. Checked the submenus at 320 px, reviewed dark previews at 390 px and tested paging through older activity at 1440 px.

## Phase 4 · Inline modules

Type `/` on an empty line. Filter by typing, then tap a result or use arrows and Enter. Escape closes the list. Slash followed by Space stays literal. Indent beneath a recognized category or goal to inherit its scope.

- `/heatmap` shows activity and opens day details. See the [phone preview](module-heatmap.png).
- `/dashboard` opens the live Ardeo card in the paper. See the [desktop preview](module-dashboard.png).
- `/progress` shows a target and Log action. Choose the goal when the tag doesn't specify one.
- `/calendar` lists the paper date's blocks and unscheduled paper tasks. Select the date for the full time-block editor.

Pin a module to retain it on a Multi page. Temporary views disappear when the editor unmounts. Collapse with the chevron. Remove with the close button, backslash on a selected module or two presses of Backspace at its boundary. Ctrl/Cmd + Z restores it. Removing a view preserves the underlying records. The editor keeps the original indentation and stores pinned metadata separately from Markdown in the local page record. Single mode supports temporary modules only. Cloud sync and full backup restoration of modules remain pending.

Gemini Neon drafted the slash matcher. The final implementation reuses task parsing for tag scope and fenced code. The previews use isolated sample data. Chromium covered keyboard and emulated touch input. Physical phones remain unverified. All 175 unit and component tests and 28 browser tests passed. The production build passed with warnings. Lint reported style warnings. After a final caret adjustment, TypeScript and the four module browser tests passed again. The skipped-day regression now checks the fixture year so today's page cannot cause a false failure.

## Phase 3 · Ardeo dashboard

Open Dashboard from System or Ctrl/Cmd + K. Press 0 for Overview and 1–9 for categories, or use the scrolling category controls. Escape returns to the paper. The dashboard loads on demand. The [desktop](dashboard-desktop.png) and [phone](dashboard-phone.png) previews use isolated example data. The installed app reads local completed tasks and goal entries only.

Overview counts active dates once per week. Its heatmap counts individual events. The left streak follows the category while the bars, heatmap, remaining pace and target ring follow the selected goal and period. Activity days and successful weekly or monthly periods have separate streaks. Pending periods preserve the previous run. The historical goal run uses the current target because target version history is not yet available. Legacy Single mode records are excluded.

Select a heatmap date or use arrow keys and Enter to inspect it. Manual logs can be removed with confirmation. Task completions are corrected by reopening the original task. The grid adapts to width and allows paging to older activity. The totals above it cover the visible window.

Adapted the supplied Ardeo source in src/components/ui/ardeo-streak.tsx. Gemini Neon drafted the run algorithm. Astra simplified the date math, reviewed scope and accessibility, and verified both themes. 175 unit and component tests and 24 browser tests passed. Production build passed. Lint reported warnings. Phone checks used Chromium emulation.

## Phase 2 · Linked tasks and goals

Open **Manage goals** in System or Ctrl/Cmd + K. Create Walking in Gym with a 35,000-step weekly target. Use a daily or regular page in Multi mode.

```markdown
#gym
  #walking
    - [ ] Walk 4,500 steps
  - [ ] Pack gym bag
```

Walking inherits the Gym category. Checking the walk offers a 4,500-step confirmation. The bag counts only as a task. A trailing registered shortcut on a task overrides inheritance. Category and goal shortcuts are unique. Renaming a goal keeps its original shortcut. Weekly and monthly progress, manual entries, log removal, archive and restore are in Manage goals. Completion counts linked checkoffs, consistency counts unique dates, duration uses minutes, and quantity uses the configured unit.

Calendar stores the task ID. Reopen or complete a linked task in the block form. Set Task to Standalone to unlink. Pre-existing title-only blocks require an explicit selection. Review unfinished moves chosen tasks to today with their IDs and a visible trailing shortcut, keeping scheduled times fixed. Undo is available before leaving the review.

The guest database stores task anchors and completion records alongside multi-page text. Goal definitions and manual logs currently use browser local storage. Cross-device sync is pending. Single mode is still Ephe's standalone scratchpad. Arbitrary whole-document replacement, including old unscoped snapshots, cannot guarantee identity when duplicate titles are ambiguous. A deleted task leaves a recoverable standalone title on its block. Activity history and the full dashboard remain separate milestones.

Gemini Neon provided the first parser draft. Review covered case folding, conflicting tags, nested lists, duplicate titles, reordering, instant flush, Undo, date ranges, touch-sized layouts and calendar linkage. Tests are in src/features/goals/goals.test.ts and e2e/goals.spec.ts. Phase 1 notes below describe the earlier build.

## First development milestone · December 13, 2026

Run `pnpm dev` from the Ephe root. Open the URL shown by Vite. Use Ctrl/Cmd + K or System for New page, Browse pages, Jump to today and Calendar. The footer date opens Calendar directly.

### Available locally

- Daily and regular papers, searchable page browser, rename and date changes, up to four pins, and a sliding five-page dock. Multi-mode papers import from Ephe's local storage into IndexedDB on first launch. Original records remain in place. Save errors offer a recovery download.
- Full-screen Day, Week and Month calendar with local time blocks. Drag to create, move and resize in desktop Day or Week. On phones use the time form. Select an unchecked daily task to prefill a block title. Undo the last change. The snapping logic adapts Analog's week-view utilities under the [Analog license](ANALOG-LICENSE).
- Initial tested allocation function for Plan remaining. The user-facing goals workflow remains pending. Gemini Neon contributed draft dock, date and allocation logic. Astra reviewed and integrated the code.

### Verification

169 unit and browser-component tests passed. All 17 Playwright tests passed, including legacy pages, offline navigation, mobile date selection, calendar editing and Float. The touch calendar scenario passed four repeated runs after the footer fix. Lint passed with warnings. The production PWA was tested in a phone-sized Chromium context with its test server stopped and network disabled. Page and calendar edits survived reload. Real phone verification remains pending.

### Boundaries

Data is local to this browser profile and origin. Clearing site data can remove it. There is no hosted deployment, signed-in workspace or cross-device replication yet. Single-mode content, history and snapshots still use legacy storage. Blocks currently copy task titles and use same-day local times. Stable task links, timezone-aware scheduling and cross-midnight blocks are pending.

Next work follows the [implementation guide](SUPER_PRODUCTIVITY.md). Prioritize stable task identity and goal attribution, then shared activity history, Dashboard and inline modules. Validate account isolation and offline conflict recovery before deploying sync. The release test requires a phone to retrieve synced laptop changes while the laptop is off.

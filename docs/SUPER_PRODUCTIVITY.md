# Super Productivity | Implementation plan

**Revision 3 · Approved product scope · December 13, 2026**

**December 14 planning update** — [Category history and recurring goals](CATEGORY_GOALS.md) is the Gemini implementation brief for the next goal refinement. It supersedes the previous automatic first-goal selection. See [local implementation](PHASE_6_5_2_CATEGORY_GOALS.md) and [verification](ASTRA_REVIEW_HANDOFF_6_5_2.md).

Build on Ephe. Opening the app should feel like opening the original paper. The approved design replaces the earlier header, goal list dashboard and hashtag logging prototype. The [earlier concept](progress-concept.html) is historical only. Follow this document for implementation. No application features are delivered by this plan.

**Design references** — The owner's dark Ephe editor screenshot defines the resting page. The supplied [Ardeo source](reference/ardeo-streak.tsx.txt) and dark dashboard screenshot define the dashboard proportions and hierarchy. The preview controls outside the card are excluded.

**Reading order** — [Navigation](#1-paper-and-navigation) · [Goal rules](#2-goals-and-activity) · [Repo map](#3-repo-map-and-boundaries) · [Modules](#4-modules-dashboard-and-calendar) · [Data](#5-persistence-contract) · [Sync](#6-account-and-sync-design) · [Delivery](#7-delivery-order-and-review-gates) · [Handoff](#8-implementation-handoff)

The interaction model, five-page dock, optional carry-forward, independent category streaks and temporary modules are approved. Precise calculation rules, persistence details and technical defaults below are engineering recommendations where the owner left a choice. Later focus features stay outside the first release.

## Approved refinements for build

These requirements extend sections 1–8 and take precedence where they differ. Build incrementally, with the same paper, task and goal IDs used everywhere. Implementation status belongs in [Build log](BUILD.md).

### Navigation and routines

- Paper is home. Calendar, Dashboard and Goals are the three primary destinations. Preserve a stack of exact return contexts including caret, scroll, search, date and active category. Escape dismisses the innermost layer. System provides phone parity. No extra chrome on paper.
- The command palette puts relevant actions above global results. Under Gym show its dashboard, log and schedule actions. With a task selected, Schedule carries its ID into Calendar and returns to the same line. Search the local index by task, tag, name, date, “tomorrow” or “unfinished”. Resume restores the last meaningful local editing position or focus session, per device.
- Keep a working set of five dock positions. Pinned regular pages stay visible while the rest slide across daily and other pages. Leave at least one position for navigating unpinned pages. Search and Calendar reach archived dates. Review unfinished allows selected moves, scheduling or leaving tasks on their original dates. Never interrupt a blank morning with a backlog.
- Save a reusable paper as a named template. /morning, /workday, /weekend and /weeklyreview are examples of user-defined shortcuts. Preserve goal references and optionally pinned views. Allocate new task and module IDs, reset checkboxes and exclude old activity and calendar records. Prevent collisions with built-in slash commands.

### Reliable goal tracking

- Use a short sentence-style form with name, amount, unit, cadence, category and suggested alias. Infer quantity for steps, pages or km, duration for time, completion for workouts and sessions. Allow custom units. Add **consistency** as a fourth method counting distinct active dates for the linked goal. Five reading sessions on Monday equal one reading day. Allow an optional second period on one goal.
- Resolve explicit task links first, then inherited goal, then compatible unit and quantity inside a category, then a suggested match requiring confirmation. Otherwise preserve ordinary tasks. Parse “Walk 5,000 steps” or “Stretch for 15 minutes” locally. Offer the actual amount for editing or skipping on completion. Never silently count a guessed match. A direct completion link can earn one automatically.
- Show activity details from any heatmap date with linked source, edit and void controls. A single fact feeds every applicable period, chart and streak. Recompute historical corrections. Preserve independent daily activity streaks and add goal streaks for consecutive successful weeks or months. Recommend daily runs for daily commitments and period runs for non-daily goals. An unfinished current period does not end a run until its boundary. Exclude periods before the goal began.
- **Plan remaining** opens from the remaining amount. Distribute the positive remainder across chosen eligible dates, respecting whole sessions, distinct days and precision. Thursday at 21,000 of 35,000 steps suggests four days of 3,500. Preview and edit before adding tasks. Link generated work to goal, period and date. Replanning accounts for existing planned work, never silently overwrites user edits, duplicates tasks or earns credit. Handle infeasible consistency targets honestly.

### Calendar and cross-device release

- Match Analog's hands-on time blocking with click/drag creation, visible range preview, 15-minute snap, move, resize, autoscroll and quick replanning. Preserve Ephe's restrained presentation. Month shows subtle occupancy and opens a day's agenda, unfinished tasks, completed activity and original paper. Check off a linked task from either surface. Offer an editable suggestion for “Gym tomorrow at 6pm” with explicit confirmation. Support free time, changes of plan and standalone blocks. Reference [Cal Newport’s time-block planner](https://www.timeblockplanner.com/) and [weekly plan revision discussion](https://www.youtube.com/watch?v=pyJOpH3AJE0).
- Release requires a hosted HTTPS PWA, a sign-in shared by phone and laptop, an independently hosted API and durable database. Never require the desktop dev server to stay on. Keep offline edits locally and expose saving, queued, synced and conflict states in System. Sync on foreground, reconnect and write. Include templates, goal settings and permanent links. Account data must not leak into guest storage. Verify on two independent devices with the first device powered off after sync, then edit offline on the second and reconnect. Initial installation and sign-in require a connection.
- Keep daily reviews optional. Exclude permanent widgets, gamification, chatbots, social comparisons, unsolicited rescheduling and project-board complexity. Check keyboard access, touch, reduced motion and visual parity at every milestone.

## 1. Paper and navigation

### The resting page

Preserve Ephe's writing width, Markdown, cursor, typography, whitespace, themes, paper, focus mode and disappearing footer. No new header, persistent toolbar, sidebar, date strip, onboarding checklist, goal badges, dashboard buttons or statistics on the blank page. Keep System at bottom left and the existing date at bottom right. Retain single and multi mode, Float, formatting, task movement, Task Flush, Snapshots and History. Plain text and tasks work without a category, goal or sign-in.

```text
                  - [ ] Morning walk
                  - [ ] Finish project


 System                                      Sun, Dec 13    SP
```

### Three interactions and one shortcut

| Entry | Purpose | Contract |
| --- | --- | --- |
| `Ctrl/Cmd + K` or System | Navigate and manage | One shared command registry. Include Dashboard, Calendar, Manage goals, New page, Browse pages, Jump to today, Bring forward unfinished tasks, History, Float where supported and Settings. Preserve existing commands and recent actions. |
| `#` | Associate writing | Resolve existing categories and goals in Markdown. Never create goals or log amounts by interpreting a hashtag as a command. |
| `/` | Insert a view at the cursor | Scope suggestions to the surrounding goal, category or page. Keep writing possible with no selection. |
| Footer date | Schedule in one click | Open the full Calendar page for this daily page's date, or today for a regular page. |

On phones use the existing System entry to open a touch-friendly menu with the same destinations. Use at least 44 px touch targets. Provide non-gesture actions for page creation, indentation, scheduling and module management. Allow normal safe-area and keyboard insets and preserve selection when closing a sheet.

Calendar, Dashboard, Manage goals and Browse pages are dedicated destinations, separate from user-created papers. Opening them never occupies a dock slot. Keep one navigation history. Back returns to the previous destination and Escape dismisses the innermost picker, menu or view first. Restore the original editor page, cursor, selection, scroll and undo history. Retain focus in the correct window when Float is active. Loading another destination must never replace unsaved text.

### Pages and the dock

- Daily pages have a date. Regular pages have an optional custom name. Both use the same editor, can be pinned in Browse pages and can coexist in the dock. Support many saved pages. The visible dock holds at most five page shortcuts, with a separate add action. Keep existing dock reveal and reorder behavior. Order by stable page IDs. Store a device-local active page and visible range.
- With pages 1–5 visible, creating page 6 slides the window to 2–6. Page 1 is still reachable via previous navigation, search and Browse pages. Moving backward shifts the window back. No eviction, recycling or auto-archiving. Render the active editor and load additional content on demand. Keep existing undated documents intact as regular pages.
- Swipe right from an unused area of the paper, choose New page or press the dock +. Present Daily page with a date picker defaulting to today, or Regular page with a name. Cancel restores focus without writing. Ignore swipes starting on editable text, selections, the OS back edge, sheets, timelines or Float. Keep a command fallback when no safe swipe area exists.
- The user can skip Dec 14 and create Dec 15, then backfill Dec 14 later. Never generate skipped pages. Recommend one live daily page per owner per date. On a collision offer Open existing page or Choose another date. Changing a page date keeps task IDs, earned history and scheduled instants fixed. Explain this on confirmation.
- Show pinned pages first in Browse pages, then searchable history grouped by month. Jump to today can preview an empty day until the first edit or explicit Create. Keep an open editor stable across midnight.
- Bring forward unfinished tasks is an explicit command. Show unfinished tasks from past daily pages for selection. Move the chosen tasks to today once, preserving IDs, category and goal links, indentation context and scheduled blocks. Show an Undo action. Never auto-copy a backlog or move ordinary notes.

## 2. Goals and activity

### What the user defines

Open **Manage goals** from the palette or System. Group rows by category. A single form asks for name, category, tracking method, target, unit when applicable, weekly or monthly period and a suggested editable shortcut. Allow creating a category here. Show only relevant fields for the chosen method. A second target for the same goal can be added for the other period. Keep rename, reorder and archive here. Keep setup out of the editor.

| Concept | Example | Invariant |
| --- | --- | --- |
| Category | Gym, `#gym` | Groups tasks and goals, owns a category streak. A category can exist without a numeric goal. |
| Goal | Walking, `#walking` | One category, one tracking method and one base unit. Called Metric internally. |
| Target | 35,000 steps per week, 140,000 per month | Two independent thresholds on the same activity. No assumed four-week month. |
| Task | Morning walk | A piece of planned work. It may link to one goal or just a category. |
| Activity | 4,500 steps earned on Dec 13 | A dated fact used for totals and streaks. One fact can contribute to multiple views. |
| Time block | Morning walk, 8–8:30 am | Reserves time. A scheduled or elapsed block earns nothing. |

### Recognition and inheritance

```markdown
#gym
    #walking
        - [ ] Morning walk
        - [ ] Evening walk
    #workouts
        - [ ] Upper body
    - [ ] Pack gym bag
- [ ] Call family
```

Resolve a known, standalone hashtag on its own line. Suggest matching categories and goals as the user types. Preserve the text. Use unique case-insensitive aliases across categories and goals. A recognized tag opens a scope for more deeply indented lines. A sibling or outdent closes the corresponding scope. Blank lines alone do not change it. In this example Pack gym bag belongs only to Gym and Call family is unclassified. A goal used alone supplies its own category. Block a conflicting nested category/goal link and offer a correction instead of silently assigning it.

Use an indentation-aware parser that agrees with Ephe's task syntax. The example above must work even where generic Markdown would interpret four spaces as code. Preserve fenced code, deliberate code blocks, links, escapes, Markdown headings like `# Notes`, unknown aliases and IME input. A tag resembling `#walking 3500` has no logging side effect. Parsing, paste, restore, formatting and sync never execute rewards. Resolve locally offline and validate IDs on the server. Persist resolved IDs so renaming an alias does not orphan existing links. Reindentation changes future attribution only. Keep earned records tied to their original scope.

### How progress is earned

| Method | Example | When a task is checked |
| --- | --- | --- |
| Completion | Workouts, 5 per week | A direct link to Workouts earns one completion. One live task completion can contribute once. Category-only work never increments every goal. |
| Quantity | Walking, 35,000 steps per week | Offer a small inline Steps field with Save and Skip. No amount is inferred from text, duration or the checkbox. |
| Duration | Study, 9 hours per week | Offer a minutes field or Skip. Later, a confirmed focus session can supply its measured duration. Calendar reservations stay separate. |
| Consistency | Read on 5 different days | Count distinct earned dates among live goal-linked occurrences. Reversing one of two on the same day leaves that day active. |

Provide a scoped Log action on the dashboard for work done without a task. For completion tracking, log one occurrence. For quantities and durations, request a positive amount. Show the date, defaulting to today. Support corrections, void and Undo. Instant flush must keep any pending amount prompt attached to the completion ID even if its Markdown line disappears. Skipping leaves the task complete and its numeric contribution at zero.

**Worked example** — Gym has Walking and Workouts. Walking has 21,000 steps this week and 56,000 this month. Checking Morning walk earns an active day. Saving 3,500 steps produces 24,500 / 35,000 this week (70%, 10,500 left) and 59,500 / 140,000 this month (42.5%). Workouts is unchanged. Checking Upper body adds one workout. All three events on the same date still count as one active Gym day and one overall active day.

### Calculation defaults and corrections

- Overall streak counts distinct dates with any unreversed completion or positive unvoided log. Each category has an independent streak using only events attributed to it. An unclassified completion contributes only to Overview. Standalone entries count even without tasks. Writing, scheduling, opening a page and changing a target earn nothing.
- Start at today if active, otherwise yesterday. Walk backward through consecutive active dates. A blank today leaves yesterday's streak alive until midnight. Compute current and best runs from full history before slicing the heatmap. A missed date still breaks a run even if it has no paper.
- Use the shared account IANA timezone, initially the device zone. Store the original earned date separately from the instant. A task on an old paper earns credit on completion day. Explicit logs can be backdated and cannot be future-dated. Travel or renaming a page never moves earned dates. Use Monday–Sunday weeks and actual calendar months with half-open boundaries.
- Completion goals count unique live linked completions plus separate manual occurrences. Never create a second numeric reward for the same checkbox. Quantity and duration sum only saved entries. Use fixed-precision base units, such as steps or seconds. Version targets by effective period. Keep historical periods readable. Archive rather than purge history. A change of measurement type starts a new metric.
- Reopening a task reverses its completion and any derived completion credit. Independently saved steps or minutes stay recorded and can be corrected separately. An Undo for a log voids only that entry. Recompute affected totals and streaks after a correction. Deduplicate retries by operation ID and imported focus sessions by session ID.
- Show real totals even above target. Cap the ring at 100% and floor remaining at zero. Suggested pace equals remaining divided by calendar days left including today, rounded up to the unit. Label it as a suggested pace. Never combine steps, workouts and minutes into a single quantity.

## 3. Repo map and boundaries

Work from **ephe-main/ephe-main** relative to the supplied workspace. Use its pnpm package manager and Vite app. Analog lives at **Analog-main/Analog-main**. Both source trees include MIT notices. Preserve applicable notices when reusing code. Keep the supplied [Ardeo source](reference/ardeo-streak.tsx.txt) for reference with attribution and verify distribution rights before shipping it.

| Existing location relative to Ephe | Implementation change |
| --- | --- |
| src/main.tsx and src/page/editor-page.tsx | Preserve landing and fallback routes. Add lazy routes for papers, Calendar, Dashboard, Manage goals and Browse pages. Preserve editor state across navigation. Include sheets in existing modal and shortcut guards. |
| src/utils/atoms/active-content.ts and multi-document.ts | Resolve the active document by stable ID. Adapt multi-editor.tsx, document-navigation.tsx and dock-menu.tsx to show a five-page window over a dynamic collection. |
| src/features/editor/codemirror/use-markdown-editor.ts and persisted-edit.ts | Inject a per-document persistence adapter and task handler. Explicitly save format and restore transactions. Suppress remote echoes. Flush pending changes before switching pages. |
| src/features/editor/codemirror/tasklist/task-close.ts and src/features/editor/tasks/task-storage.ts | Replace global handler coupling and content-hash identity for new events. Audit click, keyboard, typed checkbox, reopen, reorder, paste and flush paths together. |
| src/features/snapshots/snapshot-storage.ts and src/features/history | Scope new snapshots to document ID and store task anchors. Preview legacy snapshots and ask for a destination. Scope the ephe:content-restored event to the intended editor. |
| src/features/menu and src/features/picture-in-picture | Register actions once. Keep floating mode editor-only. Test return focus, docking, snapshots and command menu shortcuts. |
| src/globals.css and src/utils/hooks/use-theme.ts | Keep existing Tailwind and theme handling. Pass resolved light/dark to Dashboard. Isolate chart styles. |

Suggested new directories under src/features are pages, goals, modules, dashboard, calendar and sync. Put date helpers and persistence interfaces under src/utils. Use Jotai for selection, panel state and reactive queries. Keep durable records in IndexedDB. Avoid serializing all day pages on every keystroke.

Extract and adapt code from Analog's apps/web/src/hooks/calendar/drag-and-drop/use-drag-to-create.ts and apps/web/src/components/calendar/week-view/ including week-view/utils.ts for calculateRelativeOffset and calculateTimeFromRelativeOffset. Test snapping, pointer behavior, autoscroll and layout independently. Its hook imports calendar providers and optimistic mutations. Implement the small interaction surface behind Ephe's own storage interface. Leave Analog's Bun workspace and application shell untouched.

## 4. Modules, Dashboard and Calendar

### Slash menu

At the start of an empty or indented line, `/` opens a small cursor-anchored menu. Filter as the user types. Offer Heatmap, Dashboard, Calendar and Goal progress. Under `#gym`, suggest Gym views first. Under `#walking`, scope to Walking. At the root use Overview or the page date. If a category contains multiple goals, a numeric module requires a visible goal choice. Do not guess a quantity. When at a tag, Enter followed by indentation and `/` reaches the same scope. Avoid intercepting ordinary URLs, fractions, paths, prose, paste, code and IME composition.

| Action | Result |
| --- | --- |
| `/` followed by Space | Preserve the literal slash and space. Close suggestions. |
| Escape | Dismiss suggestions without inserting a widget. |
| Enter on a visible selection or tap | Replace only the typed command with a live block at the cursor. Leave surrounding Markdown intact. |
| Pin, collapse or expand | Keep a live view on this page, reduce it to a summary line or expand it. Use hover, keyboard focus or long press on touch. |
| Backslash while selected | Remove the view. Ordinary typing of backslash remains available outside selection. |
| Backspace at a module boundary | First select the widget, then remove on the next press. Provide touch Remove and Ctrl/Cmd + Z. |

Modules are temporary by default and disappear on leaving the paper. Pinning persists the anchor, type, scope and view options across devices. Pinned views render current data. Removing a view never deletes the underlying goal, activity, calendar block or timer. A missing or archived scope shows a compact reference with Relink and Remove. Avoid layout shifts as charts load. Respect reduced motion and return the caret to the insertion point.

Use one registry for module names, aliases, context resolution, lazy rendering, keyboard handling and cleanup. Render CodeMirror block widgets with React and track anchors through editor transactions. Keep widget metadata outside Markdown. Export clean text and include pinned metadata in a full backup. Unmount observers and listeners when a view closes. Share domain queries and commands between inline and full-size surfaces. Keep the editor bundle independent of calendar and chart code until needed.

### Dashboard

Use the supplied Ardeo geometry. Put a restrained category selector above the card. Keep the larger left streak tile with flame, best run, Log action and daily bars, the right target tile with period, percentage, ring, remaining and pace, then the full-width heatmap with summary statistics. Retain jade and pine by default. Optional category accents appear only on these views and related modules.

- **Overview** shows the overall streak, daily activity and all-activity heatmap. Suggested weekly ring shows distinct active days out of seven, labeled Active days. It measures consistency. The Log action asks which goal to credit. Never average goal percentages or combine unlike units.
- **Category** switches the entire dashboard in place. Number keys 1–9 select categories in user order and 0 returns to Overview while the full dashboard has focus. Never intercept text inputs, editing or dialogs. Provide labeled clickable tabs for every category, overflow scrolling and a horizontally scrollable selector on phones. Keep the active choice visible.
- **All Gym** is the default when entering Gym, even with one goal. Keep the streak, bars, day details and Calendar/Heatmap scoped to the entire category. Use the pine tile for compact goal progress rows. Selecting a row opens the goal's own metrics and target ring, with one tap back to All Gym. See [category and goal behavior](CATEGORY_GOALS.md) for counting, rollover and acceptance tests.
- Preserve tile dimensions and focus during updates. Animate numeric and arc changes briefly. Stack tiles when needed. Shrink the number of visible weeks, allow earlier history and avoid horizontal page overflow. Each heatmap cell supports tap, keyboard and a dated text summary. For activity use event counts, for a goal use the actual daily amount. Distinguish missing, zero and future dates. A scoped inline heatmap can show just the grid. A progress widget shows one total, target and compact bar.

### Full Calendar and inline Calendar

**Full Calendar is a dedicated page.** Open via `Ctrl/Cmd + K → Calendar`, System → Calendar or the existing footer date. Provide Day and Week for time blocking. Include a navigable Month overview for seeing the whole calendar, with Today, previous/next and date jump. Selecting a date opens its Day. Keep the same anchor date when switching views. Use Ephe's surface colors, type and subtle separators. Keep task titles readable on phones with an agenda under the selected date. Avoid permanently visible sidebars.

**Inline Calendar** uses the same data and scheduling commands in a compact daily timeline. Inherit the page date and optional category/goal. Expand to full Calendar with the same date and filter, show the active filter and allow clearing it. Back returns to the same place on paper.

1. Show unchecked tasks with no scheduled block in Unscheduled. Drag a task to a time or choose Schedule and enter start/end. On mobile support tapping a task then a slot. Provide a keyboard-accessible form. Allow standalone blocks and multiple blocks for one task.
2. Adapt Analog's pointer-to-time math and 15-minute snapping. Default new blocks to 30 minutes. Allow moving, resizing and undoing edits. Present overlaps side by side and offer a chronological list. Display a cross-midnight block on both dates with one stored ID. For repeated local times ask which occurrence. Reject nonexistent times with a valid alternative.
3. Task completion updates linked blocks visually. Deleting a block keeps the task. Deleting a linked task offers Keep as standalone or Remove linked blocks. A flushed completion keeps its title and link. Passage of time never marks work done.
4. Internal time blocking only for v1. Leave external providers, calendar permissions, invites and recurring events out of scope.

### Adapting Ardeo

- Ephe already has React, TypeScript, Tailwind, Motion, Phosphor and a theme hook. No shadcn registry setup is needed by this component. Place the adapted view in src/components/ui/ardeo-streak.tsx as a reusable presentational boundary. Use relative imports in this project. The demo's @ alias is absent. Reuse equivalent Phosphor icons or add lucide-react with pnpm if preserving the supplied glyphs. No photos or additional theme provider required.
- Split into a streak summary, selected target ring and activity grid. Replace internal copies of days and goal with controlled values. Keep only focus, cursor and animation state local. Replace StudyDay.minutes with date, scoped activity counts and selected goal amount. Pass selected metric, unit, total, target, period and callbacks separately. Remove hour conversions, lesson increments, sampleDays and study-specific prompts. Use shared period selectors, replacing days.slice(-7).
- Generate a dense sequence through today with zeroes for known inactive dates and an explicit unknown state for unloaded history, padding future grid cells as disabled. Render up to 40 weeks as width permits. Compute the streak before slicing. Reuse keyboard arrows, accessible day details, live feedback and reduced motion. Test an empty dataset and long translated labels.
- EditorPage wraps children in strict LazyMotion. Use compatible lazy motion elements inside it or isolate the dashboard outside that boundary. Avoid importing full motion elements under the strict wrapper. Lazy-load chart code when a dashboard or chart is requested.

## 5. Persistence contract

Proposed records below share an owner scope, stable UUID, server revision, update timestamp and nullable deletion marker. Use a separate local namespace for each account and for guest data. Index by owner first.

| Record | Required fields and invariants |
| --- | --- |
| Document | kind daily/regular, optional title, nullable dateKey, Markdown, task and tag anchors, pinned status, revision. Unique live day per owner/date. Keep dock order separately. |
| Task | documentId, stable taskId, latest title, optional categoryId and metricId, state and flushed flag. A flushed task can exist without a visible anchor. |
| Completion | taskId, completedAt instant, earnedDate, original categoryId and metricId when linked, title snapshot, reversedAt. At most one live completion per task. |
| Snapshot | documentId, Markdown, anchors, pinned module metadata, createdAt. Old unscoped snapshots remain accessible. |
| Block | taskId optional, fallback title, start and end instants, zone. End must follow start. Index by time range. |
| Category and Metric | Both have name, unique alias, order and archivedAt. Metric has categoryId, method, base unit and precision. |
| Target | metricId, weekly/monthly, effectivePeriodStart, positive amount. Unique per metric, cadence and start. |
| GoalEntry | metricId, original categoryId, amount, earnedDate, createdAt, voidedAt, source and optional taskId or unique focusSessionId. Index by metric/date and date. |
| Pinned module | documentId, revision-bound anchor, type, scope IDs, collapsed state and view settings. No copied activity data. |
| Outbox and sync state | operationId, entity or atomic group, base revisions, payload, deviceId, retry state. Persist a pull cursor per owner. |

**Task identity is the first technical spike.** Keep plain Markdown portable. Maintain a CodeMirror StateField mapping task IDs to ranges, map through transaction changes, and persist the anchor map with the exact document revision. Carry IDs explicitly in reorder and Bring forward operations. Copies receive new IDs. Preserve IDs through undo via inverse effects. Format with an explicit mapping or prompt on ambiguous relinking. Never bind identical tasks by title alone. If an anchor cannot be resolved, retain the historical task and block for manual relinking.

Record the unchecked-to-checked transition once in the same local transaction as task state, Markdown, optional instant removal and outbox writes. For an instant flush, capture identity before deletion. Reopening or undoing reverses the matching event. Rechecking creates a new event. A restore is a document edit with a new revision and a safety snapshot. It must never replay completion rewards. Show discrepancies for explicit reconciliation. Route legacy history deletion and undo through task IDs for new records.

**Migration** — Before switching storage, provide a versioned export and round-trip test. Copy ephe:editor-content, ephe:documents, active index, snapshots and completion history into a staging namespace using deterministic import keys. Preserve undated documents as regular pages. Keep historical completions as imported records with original timestamps, derive dates using the selected zone and show a preview before including them in streaks. Never deduplicate by title. Validate counts and content, mark migration complete atomically, retain original keys for recovery and avoid dual writes. Abort on quota or validation error with the old editor available. Test retry after interruption. Same-device tabs broadcast committed revisions and reload only clean buffers.

## 6. Account and sync design

Proposed stack is Clerk sign-in, a small TypeScript API and PostgreSQL. Keep credentials and database connections server-side. No live services are needed for the local milestone. Sync daily and regular pages, pins, dock order, pinned modules, tasks, snapshots, history, blocks, categories, goals, targets, logs and timezone. Keep cursor, temporary modules, open views, PiP, device appearance and credentials local. Offer an explicit guest import preview on sign-in. Never upload guest notes silently.

1. Local edits commit to IndexedDB with outbox operations. Serialize saves per page. Show Saving until durable. Coalesce only unsent text changes with the same base. Never discard a pending draft after a failed write.
2. POST /sync/push accepts bounded batches of operations. Derive ownership from a verified session. Validate owner-scoped references, versions, dates, units and lengths. In a single database transaction deduplicate by owner/operationId, compare revisions, apply each dependent group atomically and append ordered changes. Return accepted revisions or conflicts. Retrying after a lost response returns the original result.
3. GET /sync/pull?after=cursor returns ordered changes, tombstones and next cursor. Apply a page and its cursor atomically. Use a per-owner commit-ordered sequence. Poll while active and refresh on focus, reconnect and successful push. Aim for changes visible within ten seconds on two foreground devices. Back off on failures. For expired cursors rebootstrap while preserving unsent operations.
4. Independent logs merge by ID. Duplicate completions converge on one live record. On conflicting document edits retain both versions and linked metadata, offer Compare, Keep both as note or Merge. Resolve same-date creation through the same flow. Never overwrite a dirty editor. Concurrent target changes or delete-versus-edit require an explicit choice. A deleted entity stays deleted on stale retries.
5. On session expiry retain queued work in its original scope and pause transport until the same account authenticates. Before sign-out offer sync or export for pending changes. Stop timers, clear in-memory state, close caches and remove signed-out private data after pending work is handled. Exclude authenticated responses from service-worker caches. Test switching users on a shared phone, invalid sessions and cross-owner references.

## 7. Delivery order and review gates

| Slice | Deliverable | Evidence required before continuing |
| --- | --- | --- |
| 0 | Baseline | Capture desktop and phone editor in both themes. Record existing test failures. Prepare five legacy documents, duplicate titles, snapshots and instant flush. |
| 1 | Paper, navigation and local persistence | Compare resting paper with Ephe. Create page 6 and retrieve page 1. Test swipe, date collision, skipped day, migration retry, offline reload, Browse pages, Float and undo. |
| 2 | Task identity, goals and hashtag inheritance | Verify nested and outdented tasks, six goals across five categories, rename, explicit carry-forward, duplicate titles, task movement, instant flush, reopen, restore and numeric corrections. |
| 3 | Dashboard | Compare the Ardeo layout with the reference. Test Overview, numbered categories, multi-goal picker, scoped streaks, period changes, empty states and accessibility. |
| 4 | Slash menu and inline modules | Test literal slash, code, keyboard, touch, scoped heatmap, progress and dashboard, pin, collapse, removal, undo and clean Markdown export. |
| 4.5 | System, adaptive history and typed schedules | Check submenu navigation and editor focus, first-month calendar, up to 52 weekly columns, same-day ranges, duration shortcuts and round-trip edits. |
| 5 | Analog-based Calendar | Full Day, Week and Month plus inline daily schedule. Verify shared edits, drag, keyboard, mobile schedule form, overlap, midnight, DST, date retention and Back. |
| 6 | Clerk and cross-device sync | Test concurrent offline edits, guest import, duplicate operations, stale cursors, pinned modules, conflicts, sign-out and isolation using two browser contexts. |
| 7 | Release | Restore an export into a clean profile. Verify 320, 390, 768 and 1440 px, installed PWA on iOS and Android, real keyboard and Float where supported, dark paper, large text and reduced motion. Review notices, performance and rollback. |

**After release** — Add `/pomodoro` with 25, 45, 60 and custom minutes, optional goal context and explicit Start. Track elapsed time via timestamps across navigation. Closing a widget leaves the timer running. Offer duration credit once on confirmation. Add `/rain` and ambient sound controls with explicit playback and independent stop. Later, a personal `/deepwork` preset can combine timer, ambience and existing Focus Mode. No permanent controls on paper.

**Calculation fixtures** — On Monday Dec 14, 2026, Sunday's 7,000 steps contribute to December and the previous week. Monday's 3,500 contribute 10% of a new 35,000-step week. A task and a log on Sunday plus Monday's log yield two active days. Void Monday's only log and the streak remains one on Monday, then becomes zero on Tuesday if still inactive. A 100-day streak must remain 100 when only 12 weeks are visible. Test month and year boundaries, leap day and both DST transitions.

**Regression commands** — From the Ephe root, use pnpm 10.28.0 with a Node runtime supporting the existing strip-types script. Install once with `pnpm install --frozen-lockfile`. Run `pnpm run copy:wasm`, `pnpm lint`, `pnpm exec vitest run src`, `pnpm build` and `pnpm test:e2e` with Playwright browsers installed. Extend e2e/editor.spec.ts and e2e/command-menu-shortcuts.spec.ts and add dedicated page, goal, dashboard, module, calendar and sync specs. Record actual results separately. These are planned checks.

## 8. Implementation handoff

Delegated implementation is approved. Use agy-1 with gemini-4-neon-medium for bounded tasks. Switch to agy-2 only on quota exhaustion. Astra owns creative direction, integration, UI checks and review. Supply only relevant sections, fixtures and files for each slice. Avoid repeated full-repo scans.

```text
Read docs/SUPER_PRODUCTIVITY.md and implement only slice <number> in Ephe.
Before editing, identify the affected files and the acceptance tests.
Follow the approved interaction model in sections 1–4. Preserve existing user data,
Markdown behavior and keyboard access. Keep Analog read-only. No deployment,
secrets, external account creation or unrelated refactors.
Return changed paths, test commands and actual results, screenshots for UI
changes, remaining risks and rollback steps. Stop at this slice's review gate.
```

Astra reviews the diff, reruns relevant checks, compares screenshots against Ephe, verifies data invariants and requests targeted corrections before advancing. Reject any change that adds dashboard clutter to Day, duplicates the card per goal, silently converts Markdown, loses an edit or counts an event twice.

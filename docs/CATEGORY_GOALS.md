# Super Productivity · Category history and recurring goals

Gemini Neon implementation brief · December 14, 2026 · [Local implementation and screenshots](PHASE_6_5_2_CATEGORY_GOALS.md)

Read SUPER_PRODUCTIVITY.md and the current working tree before changing code. Preserve existing dashboard work, including Lucide icons, original Ardeo colors, the Calendar/Heatmap switch and inline modules. Implement this refinement only. Keep cloud deletion remediation separate. Use isolated test data. Do not deploy, commit or modify the live database.

## 1. The user promise

Gym can last for years. Walking is something measured within Gym. 35,000 steps is a target for a particular month. A completed walk is a dated fact. Changing a target never changes what happened. A new month never requires a new category, goal or note.

The acceptance scenario is a person who walks in December, lifts weights in January and returns to walking in February. They can see all three months in Gym and only their walking amounts in Walking. A rest day can end a daily streak without deleting a single day of history.

## 2. Interaction contract

- Keep the paper unchanged. Enter through System, Ctrl/Cmd+K, number keys or the existing slash modules. Top navigation stays Overview, Gym, Study and other categories. Use the existing keyboard and mobile behavior.
- Entering Gym always opens All Gym, even with one goal. No automatic first goal. Overview still includes unclassified activity. Returning from a day detail or log dialog restores the exact current scope, chart, period, scroll and focus.
- Jade tile shows the labeled Gym daily streak, personal best and seven daily activity bars. The lower Calendar/Heatmap shows all Gym activity across goals and category-only tasks. Keep the existing switch and its device preference. Let people page through older dates. Show active days and activity counts for the visible range. Never sum steps, minutes and workouts together.
- Pine tile shows “Goals” with compact tappable rows. Example “Walking · Monthly” with “21,000 / 35,000 steps” and a thin 60% bar. A second row could show “Strength · Weekly” and “2 / 3 sessions”. Show at most three goals in user order, then “View all 5” in the existing sheet. One goal with two targets uses one row with two labeled values. No nested scrolling, extra dashboard cards or combined percentage. With no goals, keep the category history visible and offer Add goal.
- Tap Walking to focus it. Show a clear “All Gym” back action. Keep the jade daily streak explicitly labeled Gym. Label the seven bars Walking and show the chosen goal's amount, ring, remaining, pace, period streak and day details. Weekly/Monthly switches only when both exist. Calendar/Heatmap now shows Walking values. Zero steps must never be filled by Strength. Returning to All Gym restores its visible history position. Escape or Back dismisses the innermost sheet, then goal focus, then dashboard.
- Log from All Gym opens a Gym-only chooser. With one compatible goal open its clearly named amount form directly. Never auto-submit. Log from Walking preselects Walking. A goal row opens details without recording anything. Preserve explicit goal links for inline /dashboard and /heatmap. Under #gym show the category. Under #walking show the goal. Numeric /progress always requires a known goal.

## 3. Creating and editing goals

Keep Manage goals short. Allow creating Gym without a target or end date. Reuse existing category IDs and aliases. A sentence preview should read “Walk 35,000 steps every month in Gym”. Use Every week and Every month for recurring targets. Show the actual date range below. Reserve This week and This month for viewing progress.

Offer “This month only” or “This week only” under the relevant cadence as an optional end condition. Default to recurring, with explicit preview text. Keep the second target optional. Example “5,000 steps every week” and “35,000 steps every month” share one Walking goal. Do not infer one target from the other.

When the current calendar period ends, recurring progress starts at zero for the new period. A one-period target becomes inactive and remains in history. No automatic deletion, carryover, backfilling or duplicate goal creation. A goal without a current target stays available for history and setting another target. Archive hides it from normal logging and preserves prior activity. Never archive Gym automatically.

## 4. Counting rules

1. Derive one normalized activity stream for Overview, category, focused goal, inline modules and Manage goals. Reuse the existing task, entry and historical IDs. Deduplicate live, trashed and durable completions by task ID. Deduplicate synced entries by entry ID. A linked task and its amount log are one activity in Overview and Gym. Preserve the log amount in Walking. Distinct legitimate entries still contribute their individual amounts. Use the earned date. Never merge unrelated facts by title or date alone.
2. A completed category-only task counts in Gym and Overview. It earns no goal units. A positive standalone log earns activity in its category and Overview. A planned block, a hashtag, an unchecked task, an empty page and a target change earn nothing.
3. Completing a linked Walking task offers the existing amount confirmation. Skip earns the task completion but no steps. Confirming 5,000 steps earns exactly 5,000 for every applicable Walking period. Reversing just the entry leaves a still-completed task active. Reversing the task must not silently erase an independent log. Show linked actions and preserve existing undo behavior.
4. Quantity and Duration sum confirmed amounts. Completion counts distinct eligible completions or independent logged sessions. Consistency counts distinct qualifying local dates. Five eligible actions on Monday give one active day. An unfinished current day or period does not break a run before it ends. Keep category streak computation independent of the focused goal.
5. Use local civil dates, Monday through Sunday and calendar months. A week crossing January 1 remains a single week. Midnight, foreground return, timezone changes and offline reopen must refresh period boundaries without rewriting earned dates. Preserve historical corrections. Cap the ring visually at 100% while displaying the actual amount and overage.

## 5. Implementation sequence

**A. Fix dashboard scope first.** Inspect src/features/dashboard/dashboard.tsx. Remove the implicit available[0] selection. Model Overview, category and explicit goal separately. Resolve by stable IDs. Return to the parent on invalid or archived selection. Update src/components/ui/ardeo-streak.tsx with a compact category goals panel in the existing pine tile. Preserve the original ring for Overview and focused goals. Pass explicit labels and callbacks. Keep src/features/dashboard/window.ts responsive.

**B. Unify metrics.** Review src/features/dashboard/activity.ts, src/features/goals/model.ts, src/features/goals/tasks.ts, src/features/goals/historical-activity.ts and src/features/modules/panel.tsx. The existing category date set and goal amount filter have different purposes. Keep them separate and named. Check entry.taskId against completed tasks before counting events. Preserve the task's ID when confirming an amount. Never derive another goal's credit from category membership. Keep calculations pure and memoized outside editor keystroke handling.

**C. Version targets.** Existing weekly and monthly numbers are recurring targets. Use them for compatibility. Add effective period history only where needed for expiry and edits. Each version needs stable identity, goal ID, cadence, target amount, first applicable period and optional last inclusive period. Prevent overlapping versions for the same goal and cadence. Default edits to the next period and offer Apply to current period explicitly. Closed periods keep their original targets. Do not judge periods before a known start or invent historical targets for legacy data. Mark unknown historical attainment as unavailable while retaining recorded amounts. Keep units and categories stable once activity exists. Renaming remains safe.

**D. Protect existing data.** Implement persistence together with the feature. Trace the actual storage, outbox, bootstrap, pull, conflict handling, guest import, backup and restore paths. Add an additive migration and local test fixtures if needed. Preserve owner isolation and existing IDs. Keep setup SQL consistent. Test old clients and backups. Never silently drop version history. If cross-device support cannot be completed, keep new timing controls disabled and report the blocker. Category scope and deduplication can ship independently.

## 6. Required proof

- Seed Gym, Walking and Strength. December 14 has one linked completed walk with 5,000 steps, one Strength completion and one Gym-only task. Expect three Gym activities, one Gym active day, 5,000 steps and one Strength completion. An unrelated Study task changes only Study and Overview. Test the same facts after sync, reload, trash, restore and permanent deletion with minimal retained history.
- Add 16,000 steps on another December day. Walking shows 21,000 / 35,000, 60% and 14,000 remaining. Removing that entry restores 5,000. No duplicate activity from the linked task.
- Test December to January rollover, a cross-year week, leap February, next-period edits, one-period expiry, a missed day, archive and reactivation. January changes must leave December's target and progress intact.
- Exercise zero, one and six goals. Verify no automatic first-goal selection, no cross-category logs, correct period controls, explicit return to All Gym and matching inline and full views. Verify category-only activity with no goal. Check keyboard, touch, dark and light at 320, 390 and 1280px. No clipped labels or horizontal page overflow.
- Run pnpm exec tsc --noEmit, pnpm lint, pnpm exec vitest run src --browser.headless, pnpm build and pnpm exec playwright test --workers=3 --reporter=line --timeout=50000. Add regression tests and provide desktop and phone screenshots for All Gym and Walking. Report actual results, modified files, migrations and any unverified live or physical-device behavior. Stop for Astra review.

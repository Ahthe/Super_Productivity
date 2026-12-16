# Phase 8 — Focus and ambience

Gemini Neon, implement the following in the existing Super Productivity application, slice by slice. Astra will review your result. Begin with 8A and continue in order while each slice passes its tests. Preserve local changes, especially the Browse pages top-layer menu and its first-row regression test. Read git status, docs/SUPER_PRODUCTIVITY.md and docs/ASTRA_REVIEW_HANDOFF_7_1.md. Keep the Phase 7.1 recovery safeguards and cursor behavior intact. Do not deploy, access personal notes, change production data or run production migrations.

## Experience

Opening a blank page must look exactly as it does today. A person can write a Study task, type /pomodoro on the next indented line, select 45 minutes and press Start. They can dismiss the card, switch pages and return to the same running timer. When finished they can log the time to a compatible goal in one action. Every feature is optional, works without sign-in and stays quiet until requested.

Use the existing module registry, editor extension, panel and slash menu in src/features/modules. Reuse the System menu, Ctrl/Cmd+K, current text sizes, light/dark tokens, reduced motion, paper styles, and keyboard focus policy. Keep literal slash-space, Escape, undo, fenced code and module removal behavior. Avoid persisting control state in Markdown. Check all module consumers and validators, including backup/restore, sync and older clients, before persisting new kinds. A restored widget must never auto-start a session or sound. Preserve existing Notes, Calendar, Dashboard, goal, trash and History behavior.

## 8A — Timer

- Implement /pomodoro plus equivalent System and command palette entries. First invocation offers 25, 45, 60 and Custom in minutes. Validate whole minutes from 1 to 180, keep the last valid choice and require explicit Start. No automatic cycles. Show remaining MM:SS with tabular numerals, a thin progress line, Pause/Resume, Finish and a separate close control. Offer Cancel with protection against accidental loss. Hide unused controls.
- One active timer per local workspace across same-origin tabs. A second invocation reopens the same session. A different page or goal must not silently reassign it. If the original task is deleted, the timer still works. Closing the inline card, navigating, or removing the widget keeps the session running. System → Focus and the palette can always retrieve it. Preserve Batcat's Account and sync click.
- Put the session state machine and clock in src/features/focus, independent of the editor component. Persist stable session ID, workspace, optional document/task/category/goal IDs, planned duration, accumulated running time, running start timestamp, state and completion/logging metadata. Persist transitions, not ticks. Derive remaining time from timestamps on visibility change, resume, reload and wake. Exclude pauses, cap at planned duration, clamp negatives, handle clock changes and complete exactly once. Avoid whole-editor renders on ticks. Only animate while visible.
- Use existing workspace scoping for guest and account isolation. Coordinate tabs using durable atomic transitions and cross-tab invalidation. One completion, no duplicate sounds or entries. Stop and clear active runtime effects on sign-out or workspace switch. Keep live timer controls and audio device-local for this phase. Confirmed goal entries use existing automatic sync. No automatic takeover or sound on a second device. Document this boundary.
- Completion is a quiet, recoverable summary with actual elapsed time and Log or Dismiss. Optional chime off by default. Never require notifications or promise alarms while the OS suspends the PWA.

## 8B — Ambience

- Start with /rain. A compact card has Play/Pause, labeled volume, Stop and close. Require a user gesture before playback. Keep playback running across internal navigation with a single audio controller. If the card closes, expose a clear Stop in System and the palette. Silence immediately on sign-out. Reload restores preferences only.
- Use a high-quality seamless loop with short fades and no audible joins or clipping. Use an original generated sound or a redistributable asset with documented provenance. Lazy-load it, avoid large startup downloads and handle unavailable offline assets, interruptions, browser autoplay rejection and audio device changes gracefully. No third-party streams or microphone access.
- Give /ambience one simple sound picker. Add brown noise, fireplace, forest, café and distant thunder only when quality, rights and performance are verified. Keep /rain as the shortcut. Never ship empty placeholders or a crowded slash list. Verify headphone and speaker behavior on actual hardware before marking audio quality approved.

## 8C — Goal credit

- Resolve context through the existing task and category parser. Only a compatible, active Duration goal can receive time. Preselect an unambiguous goal and show its name. If multiple goals qualify, let the user choose or continue unlinked. Revalidate on confirmation. Never apply time to steps, completion counts or consistency goals.
- Use actual completed whole minutes, excluding pauses. Show exact elapsed time. A session shorter than a minute gets no automatic rounding up. Early Finish offers only actual elapsed minutes. Discarded sessions get no credit. The user explicitly confirms each log. Show the credited local date, defaulting to the completion date captured at finish, including sessions crossing midnight.
- Reuse src/features/goals/model.ts, the normal entry mutation, undo, history and sync paths. Use a stable entry identity derived from the session ID compatible with the existing schema. Enforce idempotency across rapid double taps, multiple tabs, offline replay, reload, timeouts and retries. Persist confirmation safely before displaying success. Undo must not trigger re-credit on replay. Do not log twice for weekly and monthly targets. Do not complete tasks, award unrelated progress or create time blocks automatically.
- Verify one confirmed duration entry updates the appropriate goal, category history, heatmap and streak through existing aggregation. Preserve historical target periods. Distinguish time already logged on a linked task from independent focus minutes and avoid accidental double credit.

## 8D — Deep work

- /deepwork opens one compact setup card with duration, ambience including Off, optional category/goal, existing Focus Mode and Begin. Reuse 8A–8C. Remember the last configuration per workspace. Support /deepwork 90 as a prefill only if parser changes preserve ordinary Markdown, literal slash-space and code fences.
- Apply selected effects only on Begin. Restore the previous Focus Mode and ambience on finish or cancel only if this session changed them and the user has not overridden them. Leave independently started rain alone. If audio fails, the timer still works. Preserve cursor, selection and scroll. No permanent toolbar or blocking completion dialog.

## 8E — Batcat polish

- Use the existing companion rig. Optional quiet resting behavior during focus and one brief completion reaction. No continuous distraction or layout shift. Respect disabled motion, reduced motion, battery and hidden tabs. Keep the current hit target, accessible label and Account and sync behavior. Do not replace the existing shortcut.

## Release checks and handoff

- Add deterministic clock tests and browser tests for each slice. Exercise long suspension, multiple pauses, cancel, reload, page switching, card removal, two tabs finishing together, offline logging and reconnect, midnight, archived goals, sign-out, restoration, audio failure and independent stop. Assert exact stored entry counts. Fail on unexpected console or page errors using the existing runtime guard.
- Check phone widths 320, 390 and 430 plus tablet 768 and desktop 1440. Test large text, keyboard open, portrait/landscape, touch and mouse, Escape, keyboard navigation, screen reader labels and reduced motion. Keep 44px touch targets, no horizontal scrolling, clipped actions, permanent header, keyboard popups or focus theft. Avoid announcing every timer tick. Check the first dated row and last regular row in Browse pages, including Trash, Confirm and Undo.
- Run pnpm exec tsc --noEmit, pnpm lint, pnpm exec vitest run src --browser.headless --maxWorkers=1, pnpm build and pnpm exec playwright test --workers=2 --reporter=line --timeout=65000. Resolve regressions without weakening tests.
- Write docs/ASTRA_REVIEW_HANDOFF_8.md with changed paths, decisions, test counts, real screenshots for idle/running/paused/completed states on phone and desktop, audio provenance, offline limitations, backup compatibility, rollback and known issues. Separate mock sync from live Supabase and emulation from physical testing. Stop for Astra review before deployment. If any server or schema change proves necessary, document the reason and a proposed backward-compatible migration for review.

# Super Productivity — Phase 9
## Final release checks, account controls and personal audio

Gemini Neon, read this document, docs/SUPER_PRODUCTIVITY.md, docs/ASTRA_REVIEW_HANDOFF_7_1.md and docs/ASTRA_REVIEW_HANDOFF_8.md. Inspect git status and preserve all current work, including uncommitted Astra fixes. Work inside ephe-main/ephe-main. Review one slice at a time. Keep the blank editor unchanged. No production deployment, live database migration, real data reset or access to personal notes is authorized by this brief. Use synthetic fixtures, disposable local projects and isolated browser profiles.

### Priorities

1. **9A** Verify everyday writing, installation, updates and cross-device sync.
2. **9B** Build and review Reset account data in isolation. Keep it unavailable in production until the server protections and older-client tests pass and the owner separately approves release.
3. **9C** Sync category colors after compatibility checks.
4. **9D** Prepare the release candidate, with explicit evidence and rollback instructions.
5. **9E** Optional personal MP3 playback. Defer until the core release is stable.

The personal release can proceed without 9B, 9C or 9E if a feature is unready and safely disabled. Any data-loss or account-isolation defect blocks release.

## 9A — Everyday reliability

- Reproduce the most recent production behavior before changing it. Verify the real Update button across two disposable production revisions. Open two tabs, edit in one, activate in the other, preserve text, selection and scroll, then reload deliberately. Verify one registration and no waiting worker or repeat notice for that same applied build. Keep the working update flow. Never force reload, clear storage, unregister workers or dismiss valid unsaved-change protections as a workaround.
- Exercise normal writing, long pages, punctuation, wrapped time labels, cursor motion, IME, predictive input, undo, focus and reduced motion. Fail tests on unexpected console errors. Test slash-menu arrow navigation through every option, wrap in both directions, Enter, Escape, mouse and touch in a short viewport. The selected command must remain visible without scrolling the editor. Preserve literal slash-space and code fences.
- Verify System → Browse pages, first dated row and last regular row, Trash, Undo and Restore. Check the action menu stays visible at all heights. Verify category color selection, unchanged Overview, timer recovery, no goal selection, independent audio and sign-out.
- Test 320, 390, 430, 768 and 1440 CSS pixels in both themes. Include landscape, keyboard shown/hidden, safe areas, increased text size, installed PWA, device sleep and cold relaunch. Check the footer, icons, launch background and keyboard focus.
- Verify automatic sync in both directions, offline queue replay, separate-line merges, overlapping edits, storage quota recovery, stale tabs, token refresh and account isolation. Never mark a test using mocked Supabase as live. Use an isolated account for real-device checks with permission. Record latency and whether Realtime or fallback polling delivered changes.
- Verify the current export by restoring it to a clean test profile. Compare pages, metadata, links, goals, entries, blocks, history and settings. Document any excluded data honestly. Do not import anything into an existing personal workspace.

## 9B — Reset account data

### Experience

Place a single quiet **Reset account data…** row at the bottom of System → Account and sync, separated from Sign out. It appears only for a signed-in user on a supported, connected backend. No shortcut, slash command or quick action. Opening this row must never mutate anything.

Reset means returning the signed-in workspace to first-use defaults while retaining the login, account identity and authentication methods. Keep guest notes, other accounts and externally downloaded files untouched. Account deletion is a separate action and outside scope.

1. **Review** — Identify the signed-in email and show server-backed counts. List what disappears, including notes, tasks, trash, snapshots, goals, calendar, activity, preferences and recovery history. Explain that all connected devices are affected, offline devices update when they reconnect, and offline-only edits may be lost. Ask the owner to bring other devices online first. Never claim to know the contents of disconnected devices.
2. **Backup** — Make Export backup the primary action. Show export coverage, including exclusions. Offer a validated download and a test restore in an isolated profile. Never imply that a browser download proves the user has a usable backup. If the user skips, require a separate explicit acknowledgement. If an attempted export fails, stop and let them retry or deliberately choose to skip.
3. **Verify identity** — Require fresh authentication through the existing Supabase sign-in method. Verify freshness and account binding on the server. A checkbox or client timestamp is insufficient. Never send passwords or tokens to logs. After reauthentication, require an explicit return to review. No automatic execution from a callback.
4. **Final confirmation** — Display the account again and ask the user to type RESET MY DATA exactly. Keep Cancel prominent and initially focused. Enable the destructive Reset all account data button only after every check passes. Pressing Enter, tapping outside, Escape, browser Back or reopening a dialog must never trigger deletion. Clear the phrase and invalidate pending confirmation on cancellation, timeout, email/account change or changed review state. Require a deliberate final button click. Explain that this cannot be undone in the app.
5. **Completion** — Show progress, prevent double submission, verify the committed result and return to one clean empty writing surface. Preserve sign-in. Show one quiet confirmation and no old titles, counters, completion reminders or drafts. Never show success on an ambiguous server result.

Example confirmation copy

> Reset all data for [signed-in email]?
>
> This permanently removes your pages, goals, calendar and history from this account. You can still sign in. Devices that are offline will reset when they reconnect, and their unsynced edits may be lost.
>
> Export a backup first if you want to keep a copy.

### Server and sync design

- Inventory the actual migrations, RPCs, triggers, RLS, storage buckets, backups and client persistence first. Produce a reset coverage table and threat model before wiring the destructive action. Avoid blanket deletes or broad permissions. Never put privileged credentials in the client.
- Use an authenticated server endpoint and a single atomic, owner-scoped database transaction. Derive ownership from the verified caller. Never trust a browser-supplied user ID. Require a short-lived, single-use, server-verified confirmation bound to the account, fresh authentication, operation ID, reviewed state and current workspace generation. Reject stale confirmations. Serialize reset with writes for that same account. Preserve RLS and permissions.
- Increment a durable server-side workspace generation in the same transaction. Keep minimal reset metadata for idempotent status checks. Every data-writing path must verify the expected generation atomically before applying changes. Include old RPC signatures, direct writes, sync outboxes, imports, background jobs and retries. Old clients lacking generation support must be refused for reset accounts and shown an upgrade path. A client-side check alone cannot prevent old notes returning. Do not enable reset until stale writers are safely blocked.
- Audit owner-scoped documents, page ordering, goals and target history, categories, tasks, completions, logs, calendar blocks, pinned modules, snapshots, archived/deleted content, retained activity, profile preferences, sync operations, change payloads and any other account content. Preserve authentication and minimum account identity. No global table truncation or global sequence reset. Keep only minimal metadata that cannot reconstruct cleared content. Describe hosting backup retention separately from app-level deletion.
- Preflight online status, save state, pending edits, conflicts, unresolved recovery writes, current account, session freshness, and server support. Block reset if local work is unsaved, sync is pending, or the review is stale. Handle other tabs and running focus sessions. Suspend writers before commit and keep a durable pending-operation record. If the network drops after submission, query status using the same operation ID. Never automatically issue a second reset or resume stale uploads until the outcome is known.
- After confirmed success, invalidate in-flight callbacks and all old-generation queues before bootstrapping. Reset account-scoped editor, timer, audio, recovery, history, backup staging, color preferences, goals, keyboard, cached document and restore-checkpoint state. Stop sounds, timers and active sessions. Notify other tabs. Check for blocked IndexedDB handles and incomplete cleanup. Use precise scoped deletion. Do not use localStorage.clear(), delete unrelated databases, clear auth tokens or erase another account or guest workspace. Audit globally shared settings before changing them.
- On launch, sign-in, reconnect, resume and account switch, check the server generation before pushing any local content. A stale device must invalidate old state, stop old timers and rebootstrap before syncing. Do not silently re-import guest notes or old backups. Offline files already downloaded by the user remain outside app control. A reset cannot remotely wipe a disconnected device immediately.
- If the transaction fails, roll back and retain the intact workspace. If commit succeeded but local cleanup failed, keep the affected workspace locked for recovery and retry cleanup without repeating server deletion. A rollback deployment must retain the server generation guard.

### Mandatory reset tests and approval gate

Use only disposable synthetic accounts A and B plus a guest profile. Verify cancellation at each step, missing or expired authentication, incorrect phrase, forged owner, stale counts, unsupported backend, reset while offline, quota failure, simultaneous writes, double click, replay, interrupted transaction, lost response after commit, blocked local database, and account change during reauthentication.

The decisive test is to leave device B offline with old writes for account A, reset account A on device A, create one new note, then reconnect device B. The old writes must be rejected and the new note must survive. Repeat with a previous production client and a stale tab. Verify account B, guest data and authentication are intact. Verify no old record can be retrieved through normal history, search, backup or sync.

Deliver proposed migrations and tests for review. Keep the production control disabled until an explicit separate approval. Never run a real reset as a demonstration. Do not ship a fake button that only wipes local storage.

## 9C — Category color sync

The current appearance palette is local and workspace-scoped. Use a validated optional palette name on the category with Jade fallback. Audit the Supabase category table, RPC push, bootstrap, incremental pull, merge, backup and restore. Preserve colors when older clients omit the field. Import existing local choices only when no server color exists. Resolve conflicts deterministically, update dashboard and inline heatmaps, and preserve the original Overview. Verify offline changes, multiple accounts, category deletion and reset. Prepare migration separately for approval.

## 9D — Personal release candidate

Run TypeScript, lint, complete Vitest, production build and full Playwright. Record exact revisions, warnings, failures and retries. Supply before-and-after screenshots, keyboard navigation recording, physical-device checklist, live sync results, backup coverage, service worker upgrade evidence and rollback plan. Review accessibility, contrast, motion, battery use and account privacy. Keep the active editor free of new permanent controls. Identify anything still unverified. Write docs/ASTRA_REVIEW_HANDOFF_9.md. Stop before any production deployment.

## 9E — Optional personal MP3 import

Add an unobtrusive Add audio file action inside Ambience. Use the device file picker, validate actual audio decoding, size and storage availability, then preview name, duration and size before saving. Store the original locally in workspace-scoped IndexedDB with no upload by default. Never embed audio bytes in page Markdown, localStorage, the sync queue or service-worker cache. Support rename, remove, play, pause, stop, volume and optional loop. Revoke object URLs, avoid loading multiple full decodes, handle media interruption, and stop on account changes. Never autoplay after reload. Integrate with Deep Work as an optional sound. If the file is missing, allow a silent timer. Clearly label device-only files and document backup exclusions. Reset removes only the app-managed copy, never the original on disk. Cloud audio storage requires a separate privacy, quota and cost decision.

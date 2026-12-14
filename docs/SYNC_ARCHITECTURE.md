# Super Productivity — Cross-Device Sync Architecture

Phase 6 introduces Supabase Authentication, PostgreSQL persistence with Row Level Security, and an offline-first synchronization engine while preserving Ephe's minimalist paper experience and existing IndexedDB storage.

---

## 1. Core Principles

- **Local-first durability:** Every edit commits immediately to local IndexedDB / scoped storage before any network request is attempted.
- **No keystroke uploads:** Interactive document edits coalesce in the persistent outbox by `entityKey` (`entityType:entityId`) and debounce network flushes (`1.4s`).
- **Workspace isolation:** Guest data (`guest`), restored local copies (`<copy-uuid>`), and each authenticated account (`user-<auth.uid()>`) live in separate IndexedDB databases and prefixed `localStorage` namespaces.
- **Hybrid delivery:** Supabase Realtime (`public.sync_changes`) delivers sub-second wakeups across active devices, backed by incremental cursor pull (`sync_pull_changes`), foreground fallback polling (`8s`), and lifecycle refreshes (login, reconnect, window focus, app resume).

---

## 2. Module Map (`src/features/sync/`)

| File | Responsibility |
| --- | --- |
| `supabase.ts` | Modular `@supabase/supabase-js` client (`persistSession`, `autoRefreshToken`, PKCE). Returns `null` safely when env vars are missing. |
| `auth.ts` | Jotai auth state (`unconfigured`, `loading`, `signed_out`, `signed_in`, `recovery`, `session_expired`), email/password auth, password recovery, optional Google OAuth, and safe sign-out. |
| `scope.ts` | Per-tab workspace isolation (`guest`, copy UUIDs, `user-<id>`), account workspace metadata, and `purgeAccountWorkspace()` on explicit sign-out. |
| `events.ts` | Local change event bus + `runWithoutSyncEcho()` guard preventing pulled remote updates from looping back into the outbox. |
| `outbox.ts` | Account-scoped IndexedDB (`super-productivity-sync-<scope>`) storing `outbox`, `meta` (`cursor`, `revisions`, `tombstones`, `lastSyncedAt`, `bootstrapped`, `importLedger`), and `conflicts`. |
| `transport.ts` | Typed RPC + Realtime transport (`sync_push_batch`, `sync_pull_changes`, `sync_bootstrap`, `sync_changes` channel) with explicit `SyncAuthError` classification. |
| `engine.ts` | Orchestrates coalesced queuing, dependency-ordered bounded batching (max 25 ops/call), exponential backoff, bootstrap, incremental pull, conflict preservation, and conflict resolution. |
| `migration.ts` | First-sign-in workspace inspection (record counts + SHA-256 fingerprint) and idempotent guest-to-account import without touching original guest data. |
| `account.tsx` | Minimalist auth, migration choice, understated sync status, and existing local backup UI inside `System → Account & sync`. |
| `conflict-dialog.tsx` | Accessible `.sp-dialog` sheet for inspecting and resolving conflicts (`Keep mine`, `Use cloud version`, `Keep both`, `Merge`). |
| `sync-coordinator.tsx` | Quiet background lifecycle coordinator mounted in `EditorPage` (renders nothing on the resting paper). |

---

## 3. Database Schema & Security (`supabase/migrations/`)

Normalized tables (all owned by `owner_id uuid NOT NULL DEFAULT auth.uid()`):

- `user_profiles` — timezone, `started_date`, Single-mode scratchpad content, preferences.
- `documents` — daily and regular pages with partial unique index enforcing **one live daily page per user per date**.
- `document_orders` — stable ordered array of page IDs.
- `goal_categories`, `goals`, `goal_targets`, `goal_entries` — normalized categories, goals, weekly/monthly targets, and dated progress logs.
- `tasks` & `task_completions` — anchored tasks and completion history preserving stable IDs.
- `calendar_blocks` — manual and task-linked time blocks with timezone/instant preservation.
- `pinned_modules` — pinned inline modules anchored to documents.
- `snapshots` — document snapshots.
- `sync_operations` — `(owner_id, operation_id)` idempotency ledger preventing duplicate writes on retries.
- `sync_changes` — ordered per-owner `seq` stream powering incremental pulls and Realtime notifications.

### Security guarantees

1. **Row Level Security (`ENABLE` + `FORCE`)** on all 14 tables with explicit `SELECT`, `INSERT` (`WITH CHECK`), `UPDATE` (`USING` + `WITH CHECK`), and `DELETE` policies scoped to `auth.uid() = owner_id`.
2. **No anonymous table access:** `REVOKE ALL` from `PUBLIC` and `anon`.
3. **Owner enforcement trigger (`sp_enforce_owner_id`):** Rejects unauthenticated writes and any cross-account `owner_id`, guaranteeing client-supplied owner IDs are never trusted.
4. **Owner-scoped composite foreign keys:** `FOREIGN KEY (owner_id, <fk>) REFERENCES <parent>(owner_id, id)` prevents Account A from linking to Account B's records.
5. **`SECURITY INVOKER` RPCs:** `sync_push_batch`, `sync_pull_changes`, and `sync_bootstrap` execute with the caller's JWT and RLS active.
6. **PWA cache exclusion (`vite.config.ts`):** Workbox applies `NetworkOnly` to `*.supabase.co`, `/auth/v1/*`, `/rest/v1/*`, `/realtime/v1/*`, `/storage/v1/*`, and any request carrying `Authorization` or `apikey` headers.

---

## 4. Conflict & Tombstone Model

- **Never overwrite unsynchronized local documents:** Before applying any remote change or bootstrap record, `SyncEngine` checks the persistent outbox. If the entity has pending local changes that differ from the remote payload, both versions are preserved in the `conflicts` store and sync status displays `Conflict detected`.
- **Server optimistic concurrency:** `sync_push_batch` compares `baseRevision` against the current server `revision`. Divergent edits and daily-page date collisions return `status: "conflict"` with the remote record intact.
- **Deletion tombstones:** Deletes set `deleted_at = now()` and advance `revision`. Stale upserts with `baseRevision < tombstoneRevision` are rejected (`deleted_tombstone`) so deleted records never resurrect.
- **Session expiry:** Auth errors pause transport (`Sync paused`) without discarding queued outbox operations. Re-authenticating as the same account resumes syncing automatically.
- **Sign-out cleanup:** If unsynced changes exist, the user is offered `Sync and sign out` or `Export backup`. Confirmed sign-out stops timers/Realtime, clears Supabase tokens, purges the signed-out account's IndexedDB databases and scoped `localStorage` keys, and switches back to the untouched `guest` workspace.

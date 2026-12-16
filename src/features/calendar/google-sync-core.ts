import { toRfc3339Instant, type CanonicalScheduleBlock } from "./canonical-schedule";

/**
 * Least-privilege scope: ONLY creates and manages the dedicated "Super Productivity"
 * secondary calendar created by this app. Zero access to Gmail, primary calendar,
 * other calendars, or unrelated user events.
 */
export const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";
export const DEDICATED_CALENDAR_SUMMARY = "Super Productivity";
export const DEDICATED_CALENDAR_DESCRIPTION =
  "One-way mirror of scheduled time blocks from Super Productivity. Edits made in Google Calendar do not flow back.";

export type GoogleCalendarEventPayload = {
  summary: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  reminders: {
    useDefault: false;
    overrides: Array<{ method: "popup"; minutes: number }>;
  };
  extendedProperties: {
    private: {
      spManaged: "1";
      spBlockId: string;
      spRevision: string;
      spGeneration: string;
    };
  };
};

export function isAllowedOAuthCallback(callbackUrl: string, allowlist: string[]): boolean {
  try {
    const parsed = new URL(callbackUrl);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
      return false;
    }
    const normalized = `${parsed.origin}${parsed.pathname}`;
    return allowlist.some((allowed) => {
      try {
        const a = new URL(allowed.trim());
        return `${a.origin}${a.pathname}` === normalized;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export async function generatePkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const codeVerifier = base64UrlEncode(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function buildGoogleEventPayload(
  block: CanonicalScheduleBlock,
  revision: number,
  workspaceGeneration: number,
): GoogleCalendarEventPayload {
  const overrides =
    block.effectiveReminderMinutes !== null
      ? [{ method: "popup" as const, minutes: block.effectiveReminderMinutes }]
      : [];

  return {
    summary: block.exportTitle,
    start: {
      dateTime: toRfc3339Instant(block.startAtMs),
      timeZone: block.timeZone,
    },
    end: {
      dateTime: toRfc3339Instant(block.endAtMs),
      timeZone: block.timeZone,
    },
    reminders: {
      useDefault: false,
      overrides,
    },
    extendedProperties: {
      private: {
        spManaged: "1",
        spBlockId: block.blockId,
        spRevision: String(revision),
        spGeneration: String(workspaceGeneration),
      },
    },
  };
}

export type GoogleSyncJob = {
  id: string;
  ownerId: string;
  workspaceGeneration: number;
  blockId: string;
  blockRevision: number;
  action: "upsert" | "delete";
  block?: CanonicalScheduleBlock;
  attempts: number;
  createdAtMs: number;
};

export type GoogleEventLink = {
  ownerId: string;
  blockId: string;
  googleEventId: string;
  lastSyncedRevision: number;
  lastSyncedHash: string;
  state: "active" | "deleted";
  workspaceGeneration: number;
};

export interface GoogleCalendarProvider {
  findEventByBlockId(calendarId: string, blockId: string): Promise<{ id: string } | null>;
  insertEvent(calendarId: string, payload: GoogleCalendarEventPayload): Promise<{ id: string }>;
  patchEvent(calendarId: string, eventId: string, payload: GoogleCalendarEventPayload): Promise<{ id: string }>;
  deleteEvent(calendarId: string, eventId: string): Promise<void>;
}

export class GoogleProviderError extends Error {
  public readonly status: number;
  public readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "GoogleProviderError";
    this.status = status;
    this.code = code;
  }
}

export interface GoogleSyncWorkerStore {
  getConnection(ownerId: string): Promise<{
    status: "connected" | "disconnected" | "reconnect_required";
    googleCalendarId: string | null;
    workspaceGeneration: number;
  } | null>;
  getLatestBlockRevision(ownerId: string, blockId: string): Promise<number | null>;
  getEventLink(ownerId: string, blockId: string): Promise<GoogleEventLink | null>;
  saveEventLink(link: GoogleEventLink): Promise<void>;
  markJobDone(jobId: string): Promise<void>;
  markJobStale(jobId: string, reason: string): Promise<void>;
  markJobRetry(jobId: string, nextRetryMs: number, errorMessage: string): Promise<void>;
  markReconnectRequired(ownerId: string, reason: string): Promise<void>;
}

export function computeGoogleRetryBackoffMs(attempts: number): number {
  return Math.min(300_000, 2_000 * 2 ** Math.min(attempts, 7));
}

/**
 * Coalesces and executes queued Google Calendar jobs with:
 * - Per-(ownerId, blockId) coalescing (older revisions marked `stale` immediately)
 * - Generation & latest-revision checks so stale jobs NEVER overwrite newer moves/deletes
 * - Idempotent insert recovery (checks `findEventByBlockId` before inserting to recover from
 *   ambiguous insert timeouts without ever creating duplicate Google events!)
 * - Single stable Google event ID per block across moves/resizes
 * - Immediate cancellation of future reminders on completion/trash/delete & single restore on undo
 * - Safe handling of 401/invalid_grant -> `reconnect_required` without deleting local data
 * - Never touches unrelated Google events lacking `spBlockId` link
 */
export async function processGoogleCalendarJobs(
  jobs: GoogleSyncJob[],
  store: GoogleSyncWorkerStore,
  provider: GoogleCalendarProvider,
  nowMs = Date.now(),
): Promise<{ applied: number; stale: number; retried: number; authErrors: number }> {
  let applied = 0;
  let stale = 0;
  let retried = 0;
  let authErrors = 0;

  // 1. Coalesce per (ownerId, blockId): keep highest (workspaceGeneration, blockRevision, createdAtMs)
  const grouped = new Map<string, GoogleSyncJob[]>();
  for (const job of jobs) {
    const key = `${job.ownerId}:${job.blockId}`;
    const list = grouped.get(key) ?? [];
    list.push(job);
    grouped.set(key, list);
  }

  for (const group of grouped.values()) {
    group.sort(
      (a, b) =>
        a.workspaceGeneration - b.workspaceGeneration ||
        a.blockRevision - b.blockRevision ||
        a.createdAtMs - b.createdAtMs,
    );
    const latest = group[group.length - 1];
    for (let i = 0; i < group.length - 1; i++) {
      await store.markJobStale(group[i].id, "superseded_by_newer_job");
      stale++;
    }

    const conn = await store.getConnection(latest.ownerId);
    if (conn?.status !== "connected" || !conn.googleCalendarId) {
      await store.markJobStale(latest.id, "connection_inactive");
      stale++;
      continue;
    }

    // Reject jobs from pre-reset workspace generations
    if (latest.workspaceGeneration !== conn.workspaceGeneration) {
      await store.markJobStale(latest.id, "stale_workspace_generation");
      stale++;
      continue;
    }

    // Recheck latest revision in canonical state before calling Google
    const latestRev = await store.getLatestBlockRevision(latest.ownerId, latest.blockId);
    if (latestRev !== null && latest.blockRevision < latestRev) {
      await store.markJobStale(latest.id, "stale_block_revision");
      stale++;
      continue;
    }

    const link = await store.getEventLink(latest.ownerId, latest.blockId);
    const effectiveAction: "upsert" | "delete" =
      latest.action === "delete" || !latest.block || latest.block.cancelled ? "delete" : "upsert";

    try {
      if (effectiveAction === "delete") {
        // Only delete an event explicitly linked to this app block (NEVER unrelated Google events)
        let targetEventId = link && link.state === "active" ? link.googleEventId : null;
        if (!targetEventId) {
          const existing = await provider.findEventByBlockId(conn.googleCalendarId, latest.blockId);
          targetEventId = existing?.id ?? null;
        }
        if (targetEventId) {
          try {
            await provider.deleteEvent(conn.googleCalendarId, targetEventId);
          } catch (err) {
            // 404/410 means already deleted in Google -> treat as idempotent success
            if (!(err instanceof GoogleProviderError && (err.status === 404 || err.status === 410))) {
              throw err;
            }
          }
          await store.saveEventLink({
            ownerId: latest.ownerId,
            blockId: latest.blockId,
            googleEventId: targetEventId,
            lastSyncedRevision: latest.blockRevision,
            lastSyncedHash: "deleted",
            state: "deleted",
            workspaceGeneration: latest.workspaceGeneration,
          });
        }
        await store.markJobDone(latest.id);
        applied++;
      } else if (latest.block) {
        // Skip no-op update if identical hash already active at >= revision
        if (
          link &&
          link.state === "active" &&
          link.workspaceGeneration === latest.workspaceGeneration &&
          link.lastSyncedHash === latest.block.contentHash
        ) {
          await store.markJobDone(latest.id);
          applied++;
          continue;
        }

        const payload = buildGoogleEventPayload(latest.block, latest.blockRevision, latest.workspaceGeneration);
        let googleEventId: string | null = link && link.state === "active" ? link.googleEventId : null;

        // Idempotency guard for ambiguous previous insert timeouts: probe by spBlockId first!
        if (!googleEventId) {
          const existing = await provider.findEventByBlockId(conn.googleCalendarId, latest.blockId);
          if (existing) googleEventId = existing.id;
        }

        if (googleEventId) {
          try {
            await provider.patchEvent(conn.googleCalendarId, googleEventId, payload);
          } catch (err) {
            // If user manually deleted the event in Google (404/410), recreate cleanly once
            if (err instanceof GoogleProviderError && (err.status === 404 || err.status === 410)) {
              const created = await provider.insertEvent(conn.googleCalendarId, payload);
              googleEventId = created.id;
            } else {
              throw err;
            }
          }
        } else {
          const created = await provider.insertEvent(conn.googleCalendarId, payload);
          googleEventId = created.id;
        }

        await store.saveEventLink({
          ownerId: latest.ownerId,
          blockId: latest.blockId,
          googleEventId,
          lastSyncedRevision: latest.blockRevision,
          lastSyncedHash: latest.block.contentHash,
          state: "active",
          workspaceGeneration: latest.workspaceGeneration,
        });
        await store.markJobDone(latest.id);
        applied++;
      }
    } catch (err) {
      if (
        err instanceof GoogleProviderError &&
        (err.status === 401 || err.code === "invalid_grant" || err.status === 403)
      ) {
        await store.markReconnectRequired(latest.ownerId, "Google Calendar access expired or was revoked.");
        await store.markJobRetry(latest.id, nowMs + 60_000, err.message);
        authErrors++;
      } else {
        const msg = err instanceof Error ? err.message : "Transient Google Calendar sync error";
        await store.markJobRetry(latest.id, nowMs + computeGoogleRetryBackoffMs(latest.attempts), msg);
        retried++;
      }
    }
  }

  return { applied, stale, retried, authErrors };
}

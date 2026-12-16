// ============================================================================
// Supabase Edge Function: google-calendar-worker
// Scheduled / triggered `service_role` worker draining `public.google_calendar_jobs`.
//
// Invariants:
// - Uses server-only encrypted refresh credentials (`google_calendar_credentials`).
// - Coalesces pending edits per (owner_id, block_id), checks workspace_generation
//   and latest revision, and marks superseded/stale jobs `stale`.
// - Probes by `privateExtendedProperty=spBlockId=<id>` before inserting so
//   ambiguous timeout retries NEVER create duplicate Google events.
// - Never touches unrelated Google events lacking our managed block link.
// - Marks `reconnect_required` on 401/invalid_grant without deleting local data.
// ============================================================================

import { decryptSecret } from "../_shared/google-crypto.ts";

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";

interface WorkerEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GCAL_TOKEN_ENCRYPTION_KEY: string;
  WORKER_SHARED_SECRET: string;
}

type PendingJobRow = {
  id: string;
  owner_id: string;
  workspace_generation: number;
  block_id: string;
  block_revision: number;
  action: "upsert" | "delete";
  payload: Record<string, unknown>;
  attempts: number;
  created_at: string;
};

async function mintAccessToken(
  ownerId: string,
  env: WorkerEnv,
  serviceHeaders: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; accessToken: string } | { ok: false; revoked: boolean; error: string }> {
  const credRes = await fetchImpl(
    `${env.SUPABASE_URL}/rest/v1/google_calendar_credentials?owner_id=eq.${encodeURIComponent(ownerId)}`,
    { headers: serviceHeaders },
  );
  const creds = (await credRes.json()) as Array<{ encrypted_refresh_token: string; encryption_iv: string }>;
  if (!creds[0]) return { ok: false, revoked: true, error: "Missing credentials" };

  const refreshToken = await decryptSecret(
    creds[0].encrypted_refresh_token,
    creds[0].encryption_iv,
    env.GCAL_TOKEN_ENCRYPTION_KEY,
  );
  const res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      revoked: res.status === 400 || res.status === 401 || body.error === "invalid_grant",
      error: body.error ?? `Token refresh HTTP ${res.status}`,
    };
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) return { ok: false, revoked: true, error: "Empty access token" };
  return { ok: true, accessToken: data.access_token };
}

export async function runGoogleCalendarWorker(
  req: Request,
  env: WorkerEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const secret = req.headers.get("x-worker-secret") ?? "";
  if (!env.WORKER_SHARED_SECRET || secret !== env.WORKER_SHARED_SECRET) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  const serviceHeaders = {
    "Content-Type": "application/json",
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  };

  const nowIso = new Date().toISOString();
  const jobsRes = await fetchImpl(
    `${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?status=eq.pending&next_retry_at=lte.${encodeURIComponent(nowIso)}&order=created_at.asc&limit=50`,
    { headers: serviceHeaders },
  );
  if (!jobsRes.ok) return new Response("Calendar queue unavailable", { status: 503 });
  const rows = (await jobsRes.json()) as PendingJobRow[];
  if (!Array.isArray(rows) || rows.length === 0) {
    return new Response(JSON.stringify({ processed: 0 }), { status: 200 });
  }

  // Coalesce per (owner_id, block_id)
  const byKey = new Map<string, PendingJobRow[]>();
  for (const row of rows) {
    const k = `${row.owner_id}:${row.block_id}`;
    const list = byKey.get(k) ?? [];
    list.push(row);
    byKey.set(k, list);
  }

  let applied = 0;
  let stale = 0;
  let retried = 0;

  for (const group of byKey.values()) {
    group.sort(
      (a, b) =>
        a.workspace_generation - b.workspace_generation ||
        a.block_revision - b.block_revision ||
        a.created_at.localeCompare(b.created_at),
    );
    const latest = group[group.length - 1];
    for (let i = 0; i < group.length - 1; i++) {
      await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?id=eq.${encodeURIComponent(group[i].id)}`, {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({ status: "stale", last_error: "superseded", updated_at: nowIso }),
      });
      stale++;
    }

    const connRes = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_connections?owner_id=eq.${encodeURIComponent(latest.owner_id)}`,
      { headers: serviceHeaders },
    );
    const conn = ((await connRes.json()) as Array<{
      status: string;
      google_calendar_id: string | null;
      workspace_generation: number;
    }>)[0];

    if (conn?.status !== "connected" || !conn.google_calendar_id || conn.workspace_generation !== latest.workspace_generation) {
      await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?id=eq.${encodeURIComponent(latest.id)}`, {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({ status: "stale", last_error: "inactive_or_stale_generation", updated_at: nowIso }),
      });
      stale++;
      continue;
    }

    const tokenResult = await mintAccessToken(latest.owner_id, env, serviceHeaders, fetchImpl);
    if (!tokenResult.ok) {
      if (tokenResult.revoked) {
        await fetchImpl(
          `${env.SUPABASE_URL}/rest/v1/google_calendar_connections?owner_id=eq.${encodeURIComponent(latest.owner_id)}`,
          {
            method: "PATCH",
            headers: serviceHeaders,
            body: JSON.stringify({
              status: "reconnect_required",
              last_error: "Google Calendar access expired or was revoked.",
              updated_at: nowIso,
            }),
          },
        );
      }
      const retryAt = new Date(Date.now() + Math.min(300_000, 2_000 * 2 ** Math.min(latest.attempts, 7))).toISOString();
      await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?id=eq.${encodeURIComponent(latest.id)}`, {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({
          attempts: latest.attempts + 1,
          next_retry_at: retryAt,
          last_error: tokenResult.error,
          updated_at: nowIso,
        }),
      });
      retried++;
      continue;
    }

    const gcalHeaders = {
      Authorization: `Bearer ${tokenResult.accessToken}`,
      "Content-Type": "application/json",
    };
    const calPath = `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(conn.google_calendar_id)}/events`;

    // Check existing stable event link
    const linkRes = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_event_links?owner_id=eq.${encodeURIComponent(latest.owner_id)}&block_id=eq.${encodeURIComponent(latest.block_id)}`,
      { headers: serviceHeaders },
    );
    if (!linkRes.ok) return new Response("Calendar links unavailable", { status: 503 });
    const existingLink = ((await linkRes.json()) as Array<{ google_event_id: string; state: string }>)[0];
    let eventId = existingLink?.state === "active" ? existingLink.google_event_id : null;

    if (!eventId) {
      // Idempotency probe by privateExtendedProperty
      const probeRes = await fetchImpl(
        `${calPath}?privateExtendedProperty=${encodeURIComponent(`spBlockId=${latest.block_id}`)}&maxResults=1`,
        { headers: gcalHeaders },
      );
      if (!probeRes.ok) return new Response("Event lookup failed", { status: 503 });
      if (probeRes.ok) {
        const probeData = (await probeRes.json()) as { items?: Array<{ id: string }> };
        eventId = probeData.items?.[0]?.id ?? null;
      }
    }

    let gcalRes: Response | null = null;
    if (latest.action === "delete") {
      if (eventId) {
        gcalRes = await fetchImpl(`${calPath}/${encodeURIComponent(eventId)}`, {
          method: "DELETE",
          headers: gcalHeaders,
        });
      }
      if (!gcalRes || gcalRes.ok || gcalRes.status === 404 || gcalRes.status === 410) {
        if (eventId) {
          await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_event_links`, {
            method: "POST",
            headers: { ...serviceHeaders, Prefer: "resolution=merge-duplicates" },
            body: JSON.stringify({
              owner_id: latest.owner_id,
              block_id: latest.block_id,
              google_event_id: eventId,
              last_synced_revision: latest.block_revision,
              last_synced_hash: "deleted",
              state: "deleted",
              workspace_generation: latest.workspace_generation,
              updated_at: nowIso,
            }),
          });
        }
        await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?id=eq.${encodeURIComponent(latest.id)}`, {
          method: "PATCH",
          headers: serviceHeaders,
          body: JSON.stringify({ status: "done", last_error: null, updated_at: nowIso }),
        });
        applied++;
        continue;
      }
    } else {
      gcalRes = eventId
        ? await fetchImpl(`${calPath}/${encodeURIComponent(eventId)}`, {
            method: "PATCH",
            headers: gcalHeaders,
            body: JSON.stringify(latest.payload),
          })
        : await fetchImpl(calPath, {
            method: "POST",
            headers: gcalHeaders,
            body: JSON.stringify(latest.payload),
          });

      if (gcalRes.ok) {
        const saved = (await gcalRes.json()) as { id: string };
        await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_event_links`, {
          method: "POST",
          headers: { ...serviceHeaders, Prefer: "resolution=merge-duplicates" },
          body: JSON.stringify({
            owner_id: latest.owner_id,
            block_id: latest.block_id,
            google_event_id: saved.id,
            last_synced_revision: latest.block_revision,
            last_synced_hash: String(latest.payload.contentHash ?? ""),
            state: "active",
            workspace_generation: latest.workspace_generation,
            updated_at: nowIso,
          }),
        });
        await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?id=eq.${encodeURIComponent(latest.id)}`, {
          method: "PATCH",
          headers: serviceHeaders,
          body: JSON.stringify({ status: "done", last_error: null, updated_at: nowIso }),
        });
        applied++;
        continue;
      }
    }

    // Handle failure / retry
    const retryAt = new Date(Date.now() + Math.min(300_000, 2_000 * 2 ** Math.min(latest.attempts, 7))).toISOString();
    await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?id=eq.${encodeURIComponent(latest.id)}`, {
      method: "PATCH",
      headers: serviceHeaders,
      body: JSON.stringify({
        attempts: latest.attempts + 1,
        next_retry_at: retryAt,
        last_error: `Google Calendar HTTP ${gcalRes?.status ?? 500}`,
        updated_at: nowIso,
      }),
    });
    retried++;
  }

  return new Response(JSON.stringify({ applied, stale, retried }), { status: 200 });
}

const denoGlobal = globalThis as unknown as {
  Deno?: {
    serve: (handler: (req: Request) => Promise<Response>) => void;
    env: { get: (name: string) => string | undefined };
  };
};

if (denoGlobal.Deno) {
  denoGlobal.Deno.serve((req: Request) =>
    runGoogleCalendarWorker(req, {
      SUPABASE_URL: denoGlobal.Deno?.env.get("SUPABASE_URL") ?? "",
      SUPABASE_SERVICE_ROLE_KEY: denoGlobal.Deno?.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      GOOGLE_CLIENT_ID: denoGlobal.Deno?.env.get("GOOGLE_CLIENT_ID") ?? "",
      GOOGLE_CLIENT_SECRET: denoGlobal.Deno?.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      GCAL_TOKEN_ENCRYPTION_KEY: denoGlobal.Deno?.env.get("GCAL_TOKEN_ENCRYPTION_KEY") ?? "",
      WORKER_SHARED_SECRET: denoGlobal.Deno?.env.get("WORKER_SHARED_SECRET") ?? "",
    }),
  );
}

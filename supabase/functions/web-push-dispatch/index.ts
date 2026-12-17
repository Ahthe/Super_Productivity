import { checkinPayload } from "./checkin.ts";
// ============================================================================
// Supabase Edge Function: web-push-dispatch
// Server-side Web Push scheduler & test-delivery endpoint using VAPID (ES256).
//
// Modes:
// 1. POST { action: "send_test", endpoint } (authenticated caller):
//    Sends a single privacy-safe test notification to the caller's registered device.
// 2. POST with `x-worker-secret` header (scheduled server cron):
//    Claims due jobs via `sp_claim_due_push_jobs`, verifies workspace generation,
//    active subscription, delivery window, and latest block status, delivers via
//    Web Push, expires stale jobs, and retires 404/410 subscriptions cleanly.
// ============================================================================

interface WebPushEnv {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string; // e.g. mailto:owner@example.com
  WORKER_SHARED_SECRET: string;
  ALLOWED_ORIGINS?: string;
}

type ClaimedJob = {
  id: string;
  ownerId: string;
  workspaceGeneration: number;
  blockId: string;
  blockRevision: number;
  remindAtMs: number;
  startAtMs: number;
  date: string;
  title: string;
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  authSecret: string;
  showTitleOnLockScreen: boolean;
  subscriptionActive: boolean;
  currentGeneration: number;
};

const PUSH_EXPIRY_GRACE_MS = 15 * 60_000;

import { deliver } from "../_shared/deliver.ts";

export async function handleWebPushDispatch(
  req: Request,
  env: WebPushEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-worker-secret",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  const origin = req.headers.get("origin") ?? "";
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowedOrigins.length === 0 || (origin && allowedOrigins.includes(origin))) {
    headers["Access-Control-Allow-Origin"] = origin || "*";
  }

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });

  const serviceHeaders = {
    "Content-Type": "application/json",
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  };

  // Mode 1: Authenticated user sending a test notification to their own device
  const authHeader = req.headers.get("authorization") ?? "";
  if (authHeader.startsWith("Bearer ") && !req.headers.get("x-worker-secret")) {
    const token = authHeader.slice(7).trim();
    const userRes = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: env.SUPABASE_ANON_KEY },
    });
    if (!userRes.ok) return new Response(JSON.stringify({ error: "Authentication required" }), { status: 401, headers });
    const user = (await userRes.json()) as { id?: string };
    const body = (await req.json().catch(() => ({}))) as { endpoint?: string };
    if (!user.id || !body.endpoint) {
      return new Response(JSON.stringify({ error: "Device push endpoint is required" }), { status: 400, headers });
    }

    const subRes = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/push_subscriptions?owner_id=eq.${encodeURIComponent(user.id)}&endpoint=eq.${encodeURIComponent(body.endpoint)}&active=eq.true`,
      { headers: serviceHeaders },
    );
    const subs = (await subRes.json()) as Array<{ id: string; endpoint: string; p256dh: string; auth_secret: string }>;
    if (!subs[0]) {
      return new Response(JSON.stringify({ error: "Active subscription not found for this device" }), { status: 404, headers });
    }

    const delivery = await deliver(
      { ...subs[0], authSecret: subs[0].auth_secret },
      { body: "Test received. Reminders are enabled on this device.", tag: "sp-test" },
      env, fetchImpl, 60,
    );
    if (!delivery.ok) {
      return new Response(JSON.stringify({ error: delivery.error }), { status: 502, headers });
    }
    return new Response(JSON.stringify({ sent: true }), { status: 200, headers });
  }

  // Mode 2: Scheduled server-side cron dispatch (service_role only)
  const workerSecret = req.headers.get("x-worker-secret") ?? "";
  if (!env.WORKER_SHARED_SECRET || workerSecret !== env.WORKER_SHARED_SECRET) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers });
  }

  const claimRes = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/sp_claim_due_push_jobs`, {
    method: "POST",
    headers: serviceHeaders,
    body: JSON.stringify({ p_limit: 50 }),
  });
  if (!claimRes.ok) {
    return new Response(JSON.stringify({ error: "Failed to claim due push jobs" }), { status: 500, headers });
  }
  const jobs = (await claimRes.json()) as ClaimedJob[];
  const nowMs = Date.now();
  let delivered = 0;
  let expired = 0;
  let retired = 0;
  let failed = 0;

  for (const job of jobs) {
    const complete = (status: string, error: string | null, retireSubscription = false) =>
      fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/sp_complete_push_job`, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({
          p_job_id: job.id,
          p_status: status,
          p_error: error,
          p_retire_subscription: retireSubscription,
        }),
      });

    if (!job.subscriptionActive || job.workspaceGeneration !== job.currentGeneration) {
      await complete("expired", "subscription_inactive_or_reset");
      expired++;
      continue;
    }

    if (nowMs > job.startAtMs + PUSH_EXPIRY_GRACE_MS) {
      await complete("expired", "delivery_window_elapsed");
      expired++;
      continue;
    }

    // Recheck latest manual calendar_block status in DB if not a paper block
    if (!job.blockId.startsWith("paper:")) {
      const blkRes = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/calendar_blocks?owner_id=eq.${encodeURIComponent(job.ownerId)}&id=eq.${encodeURIComponent(job.blockId)}&select=revision,deleted_at`,
        { headers: serviceHeaders },
      );
      const blk = ((await blkRes.json()) as Array<{ revision: number; deleted_at: string | null }>)[0];
      if (!blk || blk.deleted_at !== null || blk.revision > job.blockRevision) {
        await complete("cancelled", "block_deleted_or_superseded");
        expired++;
        continue;
      }
    }

    const res = await deliver(job, {
      body: (job.showTitleOnLockScreen ? job.title : "Scheduled block") +
        (job.startAtMs > nowMs ? " starts soon" : " is starting"),
      tag: "sp-" + job.id, date: job.date, blockId: job.blockId, ownerId: job.ownerId,
    }, env, fetchImpl, 300);
    if (res.ok) {
      await complete("delivered", null);
      delivered++;
    } else if (res.status === 404 || res.status === 410) {
      await complete("cancelled", `HTTP ${res.status}`, true);
      retired++;
    } else {
      await complete("failed", res.error, false);
      failed++;
    }
  }

  // A separate, authenticated claim preserves the user's start-alert channel.
  let checkins = 0;
  try {
    const res = await fetchImpl(env.SUPABASE_URL + "/rest/v1/rpc/sp_claim_mew_due", {
      method:"POST",headers:serviceHeaders,body:"{}",
    });
    if(!res.ok) throw Error("Claim unavailable");
    const due = await res.json() as Array<Parameters<typeof checkinPayload>[0] & Pick<ClaimedJob,"endpoint"|"p256dh"|"authSecret">>;
    for(const job of due){
      const sent=await deliver(job,checkinPayload(job),env,fetchImpl,300);
      if(sent.ok)checkins++;
      else failed++;
    }
  }catch{console.error("Mew check-in dispatch unavailable");failed++;}
  return new Response(JSON.stringify({ delivered, expired, retired, failed, checkins }), { status: 200, headers });
}

const denoGlobal = globalThis as unknown as {
  Deno?: {
    serve: (handler: (req: Request) => Promise<Response>) => void;
    env: { get: (name: string) => string | undefined };
  };
};

if (denoGlobal.Deno) {
  denoGlobal.Deno.serve((req: Request) =>
    handleWebPushDispatch(req, {
      SUPABASE_URL: denoGlobal.Deno?.env.get("SUPABASE_URL") ?? "",
      SUPABASE_ANON_KEY: denoGlobal.Deno?.env.get("SUPABASE_ANON_KEY") ?? "",
      SUPABASE_SERVICE_ROLE_KEY: denoGlobal.Deno?.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      VAPID_PUBLIC_KEY: denoGlobal.Deno?.env.get("VAPID_PUBLIC_KEY") ?? "",
      VAPID_PRIVATE_KEY: denoGlobal.Deno?.env.get("VAPID_PRIVATE_KEY") ?? "",
      VAPID_SUBJECT: denoGlobal.Deno?.env.get("VAPID_SUBJECT") ?? "",
      WORKER_SHARED_SECRET: denoGlobal.Deno?.env.get("WORKER_SHARED_SECRET") ?? "",
      ALLOWED_ORIGINS: denoGlobal.Deno?.env.get("ALLOWED_ORIGINS") ?? "",
    }),
  );
}

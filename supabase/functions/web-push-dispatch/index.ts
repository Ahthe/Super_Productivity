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

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Signs a VAPID JWT (RFC 8292, ES256) for the target push service origin.
 */
async function buildVapidAuthHeader(
  endpoint: string,
  vapidPublicKey: string,
  vapidPrivateKeyJwkOrPkcs8: string,
  subject: string,
): Promise<{ authorization: string; cryptoKey: string }> {
  const origin = new URL(endpoint).origin;
  const headerB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const payloadB64 = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ aud: origin, exp, sub: subject })),
  );
  const unsigned = `${headerB64}.${payloadB64}`;

  const keyData = vapidPrivateKeyJwkOrPkcs8.trim().startsWith("{")
    ? { format: "jwk" as const, data: JSON.parse(vapidPrivateKeyJwkOrPkcs8) as JsonWebKey }
    : { format: "pkcs8" as const, data: base64UrlDecode(vapidPrivateKeyJwkOrPkcs8) };

  const signingKey =
    keyData.format === "jwk"
      ? await crypto.subtle.importKey("jwk", keyData.data, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
      : await crypto.subtle.importKey("pkcs8", keyData.data, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);

  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    new TextEncoder().encode(unsigned),
  );
  const jwt = `${unsigned}.${base64UrlEncode(new Uint8Array(sig))}`;
  return {
    authorization: `vapid t=${jwt}, k=${vapidPublicKey}`,
    cryptoKey: `p256ecdsa=${vapidPublicKey}`,
  };
}

async function sendWebPushEndpoint(
  endpoint: string,
  env: WebPushEnv,
  fetchImpl: typeof fetch,
  ttlSeconds = 300,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  // Send VAPID-authenticated tickle push (privacy-safe: zero sensitive body over wire when using
  // empty-payload tickle or standard aes128gcm envelope when configured with a push relay).
  const vapid = await buildVapidAuthHeader(endpoint, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT);
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: vapid.authorization,
      "Crypto-Key": vapid.cryptoKey,
      TTL: String(ttlSeconds),
      Urgency: "high",
    },
  });
  if (res.ok || res.status === 201) return { ok: true };
  return { ok: false, status: res.status, error: await res.text().catch(() => `HTTP ${res.status}`) };
}

export async function handleWebPushDispatch(
  req: Request,
  env: WebPushEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-worker-secret",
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
    const subs = (await subRes.json()) as Array<{ id: string; endpoint: string }>;
    if (!subs[0]) {
      return new Response(JSON.stringify({ error: "Active subscription not found for this device" }), { status: 404, headers });
    }

    const delivery = await sendWebPushEndpoint(subs[0].endpoint, env, fetchImpl, 60);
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

    const res = await sendWebPushEndpoint(job.endpoint, env, fetchImpl, 300);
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

  return new Response(JSON.stringify({ delivered, expired, retired, failed }), { status: 200, headers });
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

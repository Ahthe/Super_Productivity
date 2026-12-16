// ============================================================================
// Supabase Edge Function: workspace-reset-reauth
// Verifies deliberate recent user reauthentication against Supabase Auth for
// the EXACT authenticated owner & session, then marks the single-use reset
// challenge as server-verified via `service_role` RPC
// `public.sp_mark_workspace_reset_reauthenticated`.
//
// SECURITY INVARIANTS:
// - Never trusts JWT `iat`, client timestamps, or client checkboxes.
// - Never accepts a browser-supplied owner_id or email.
// - Never logs passwords, OTP codes, or tokens.
// - Binds reauthentication strictly to (owner_id, challenge_id, session_id).
// ============================================================================

interface ReauthRequestBody {
  challengeId?: string;
  password?: string;
  otp?: string;
}

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const decoded = atob(padded);
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function handleWorkspaceResetReauth(
  req: Request,
  env: {
    SUPABASE_URL: string;
    SUPABASE_ANON_KEY: string;
    SUPABASE_SERVICE_ROLE_KEY: string;
    ALLOWED_ORIGINS?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const origin = req.headers.get("origin") ?? "";
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const corsOrigin =
    allowedOrigins.length === 0 || (origin && allowedOrigins.includes(origin))
      ? origin || "*"
      : "";

  const headers = {
    ...CORS_HEADERS,
    ...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin } : {}),
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });
  }

  const authHeader = req.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return new Response(JSON.stringify({ error: "Authentication required" }), { status: 401, headers });
  }

  let body: ReauthRequestBody;
  try {
    body = (await req.json()) as ReauthRequestBody;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid request body" }), { status: 400, headers });
  }

  const challengeId = typeof body.challengeId === "string" ? body.challengeId.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const otp = typeof body.otp === "string" ? body.otp.trim() : "";
  if (challengeId.length < 16 || (!password && !otp)) {
    return new Response(JSON.stringify({ error: "Challenge and fresh credential are required" }), {
      status: 400,
      headers,
    });
  }

  // 1. Verify active caller token directly with Supabase Auth (never trust unverified claims)
  const userRes = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/user`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: env.SUPABASE_ANON_KEY,
    },
  });
  if (!userRes.ok) {
    return new Response(JSON.stringify({ error: "Session is invalid or expired" }), { status: 401, headers });
  }
  const user = (await userRes.json()) as { id?: string; email?: string };
  if (!user.id || !user.email) {
    return new Response(JSON.stringify({ error: "Account email is required for reauthentication" }), {
      status: 401,
      headers,
    });
  }

  const jwtClaims = decodeJwtPayload(token);
  const sessionId = typeof jwtClaims?.session_id === "string" ? jwtClaims.session_id.trim() : "";
  if (!sessionId) {
    return new Response(JSON.stringify({ error: "Session binding missing from token" }), { status: 401, headers });
  }

  // 2. Verify deliberate user credential interactively against Supabase Auth
  let method: "password" | "otp" = "password";
  if (password) {
    const verifyRes = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: env.SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ email: user.email, password }),
    });
    if (!verifyRes.ok) {
      return new Response(JSON.stringify({ error: "Incorrect password. Verification failed." }), {
        status: 401,
        headers,
      });
    }
    const verifiedSession = (await verifyRes.json()) as { user?: { id?: string } };
    if (verifiedSession.user?.id !== user.id) {
      return new Response(JSON.stringify({ error: "Verified account mismatch" }), { status: 403, headers });
    }
    method = "password";
  } else {
    const verifyRes = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: env.SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ email: user.email, token: otp, type: "email" }),
    });
    if (!verifyRes.ok) {
      return new Response(JSON.stringify({ error: "Invalid or expired verification code." }), {
        status: 401,
        headers,
      });
    }
    method = "otp";
  }

  // 3. Stamp challenge as server-verified ONLY via service_role RPC
  const rpcRes = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/sp_mark_workspace_reset_reauthenticated`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({
      p_owner: user.id,
      p_challenge_id: challengeId,
      p_session_id: sessionId,
      p_method: method,
    }),
  });

  if (!rpcRes.ok) {
    return new Response(JSON.stringify({ error: "Reset challenge is expired or no longer valid." }), {
      status: 409,
      headers,
    });
  }

  const rpcData = await rpcRes.json();
  return new Response(JSON.stringify(rpcData), { status: 200, headers });
}

// Deno Edge Function entrypoint
const denoGlobal = globalThis as unknown as {
  Deno?: {
    serve: (handler: (req: Request) => Promise<Response>) => void;
    env: { get: (name: string) => string | undefined };
  };
};

if (denoGlobal.Deno) {
  denoGlobal.Deno.serve((req: Request) =>
    handleWorkspaceResetReauth(req, {
      SUPABASE_URL: denoGlobal.Deno?.env.get("SUPABASE_URL") ?? "",
      SUPABASE_ANON_KEY: denoGlobal.Deno?.env.get("SUPABASE_ANON_KEY") ?? "",
      SUPABASE_SERVICE_ROLE_KEY: denoGlobal.Deno?.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      ALLOWED_ORIGINS: denoGlobal.Deno?.env.get("ALLOWED_ORIGINS") ?? "",
    }),
  );
}

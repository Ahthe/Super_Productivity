// ============================================================================
// Supabase Edge Function: google-calendar-oauth
// Server-side OAuth 2.0 + PKCE + AES-256-GCM encrypted token storage for
// one-way mirroring to a dedicated "Super Productivity" secondary calendar.
//
// SECURITY INVARIANTS:
// - Scope is STRICTLY `https://www.googleapis.com/auth/calendar.app.created`.
// - No Gmail access, no inbox parsing, no primary calendar read/write, no invites.
// - Exact callback URL allowlist verified before generating auth URL or exchanging code.
// - Authenticated owner bound server-side via Supabase `/auth/v1/user` (never trusts browser user_id).
// - Refresh & access tokens are encrypted with AES-256-GCM (`GCAL_TOKEN_ENCRYPTION_KEY`)
//   and stored ONLY in `public.google_calendar_credentials` (zero browser permissions).
// - Tokens are NEVER returned to the browser, stored in localStorage, or logged.
// ============================================================================

const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";
const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";

export interface GoogleOAuthEnv {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_OAUTH_REDIRECT_ALLOWLIST: string;
  GCAL_TOKEN_ENCRYPTION_KEY: string; // 32-byte base64 key for AES-256-GCM
  ALLOWED_ORIGINS?: string;
}

function base64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export async function encryptSecret(plaintext: string, base64Key: string): Promise<{ ciphertext: string; iv: string }> {
  const keyBytes = fromBase64(base64Key);
  if (keyBytes.length !== 32) {
    throw new Error("GCAL_TOKEN_ENCRYPTION_KEY must be a 32-byte base64 key");
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return { ciphertext: toBase64(new Uint8Array(encrypted)), iv: toBase64(iv) };
}

export async function decryptSecret(ciphertextB64: string, ivB64: string, base64Key: string): Promise<string> {
  const keyBytes = fromBase64(base64Key);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(ivB64) },
    key,
    fromBase64(ciphertextB64),
  );
  return new TextDecoder().decode(decrypted);
}

function isAllowedCallback(callbackUrl: string, allowlistRaw: string): boolean {
  const allowlist = allowlistRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    const u = new URL(callbackUrl);
    if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") return false;
    const normalized = `${u.origin}${u.pathname}`;
    return allowlist.some((entry) => {
      try {
        const a = new URL(entry);
        return `${a.origin}${a.pathname}` === normalized;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

async function verifyAuthenticatedUser(
  req: Request,
  env: GoogleOAuthEnv,
  fetchImpl: typeof fetch,
): Promise<{ id: string; email?: string } | null> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  const res = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: env.SUPABASE_ANON_KEY },
  });
  if (!res.ok) return null;
  const user = (await res.json()) as { id?: string; email?: string };
  return user.id ? { id: user.id, email: user.email } : null;
}

export async function handleGoogleCalendarOAuth(
  req: Request,
  env: GoogleOAuthEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey",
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

  const user = await verifyAuthenticatedUser(req, env, fetchImpl);
  if (!user) return new Response(JSON.stringify({ error: "Authentication required" }), { status: 401, headers });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action ?? "");
  const serviceHeaders = {
    "Content-Type": "application/json",
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  };

  if (action === "start") {
    const redirectUri = String(body.redirectUri ?? "");
    if (!isAllowedCallback(redirectUri, env.GOOGLE_OAUTH_REDIRECT_ALLOWLIST)) {
      return new Response(JSON.stringify({ error: "OAuth redirect URI is not on the server allowlist" }), {
        status: 400,
        headers,
      });
    }

    const stateBytes = new Uint8Array(24);
    crypto.getRandomValues(stateBytes);
    const stateToken = base64Url(stateBytes);

    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const codeVerifier = base64Url(verifierBytes);
    const challengeDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
    const codeChallenge = base64Url(new Uint8Array(challengeDigest));

    const defaultReminder =
      body.defaultReminderMinutes === null || body.defaultReminderMinutes === undefined
        ? null
        : Number(body.defaultReminderMinutes);
    const privateTitles = Boolean(body.privateTitles);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

    const saveState = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_oauth_states`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({
        state_token: stateToken,
        owner_id: user.id,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        default_reminder_minutes: defaultReminder,
        private_titles: privateTitles,
        expires_at: expiresAt,
      }),
    });
    if (!saveState.ok) {
      return new Response(JSON.stringify({ error: "Could not initialize OAuth state" }), { status: 500, headers });
    }

    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: GOOGLE_CALENDAR_SCOPE,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "false",
      state: stateToken,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    return new Response(
      JSON.stringify({
        authorizationUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
        state: stateToken,
        scope: GOOGLE_CALENDAR_SCOPE,
      }),
      { status: 200, headers },
    );
  }

  if (action === "callback") {
    const code = String(body.code ?? "").trim();
    const state = String(body.state ?? "").trim();
    if (!code || !state) {
      return new Response(JSON.stringify({ error: "Missing OAuth code or state" }), { status: 400, headers });
    }

    // Load & verify single-use state bound to this exact authenticated owner
    const stateRes = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_oauth_states?state_token=eq.${encodeURIComponent(state)}&owner_id=eq.${encodeURIComponent(user.id)}&used_at=is.null`,
      { headers: serviceHeaders },
    );
    const rows = (await stateRes.json()) as Array<{
      code_verifier: string;
      redirect_uri: string;
      default_reminder_minutes: number | null;
      private_titles: boolean;
      expires_at: string;
    }>;
    const oauthState = rows[0];
    if (!oauthState || Date.parse(oauthState.expires_at) <= Date.now()) {
      return new Response(JSON.stringify({ error: "OAuth state is invalid, expired, or belongs to another account" }), {
        status: 400,
        headers,
      });
    }

    // Consume state immediately (single-use)
    await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_oauth_states?state_token=eq.${encodeURIComponent(state)}`,
      {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({ used_at: new Date().toISOString() }),
      },
    );

    // Exchange authorization code with PKCE verifier on the server
    const tokenRes = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code,
        code_verifier: oauthState.code_verifier,
        redirect_uri: oauthState.redirect_uri,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) {
      return new Response(JSON.stringify({ error: "Google token exchange failed" }), { status: 502, headers });
    }
    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!tokens.access_token || !tokens.refresh_token) {
      return new Response(JSON.stringify({ error: "Google did not return offline calendar access. Retry consent." }), {
        status: 502,
        headers,
      });
    }

    // Create dedicated secondary "Super Productivity" calendar (never touch user's primary calendar!)
    const calRes = await fetchImpl(`${GOOGLE_CALENDAR_API}/calendars`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        summary: "Super Productivity",
        description:
          "One-way mirror of scheduled time blocks from Super Productivity. Edits made in Google Calendar do not flow back.",
      }),
    });
    if (!calRes.ok) {
      return new Response(JSON.stringify({ error: "Could not create dedicated Super Productivity calendar" }), {
        status: 502,
        headers,
      });
    }
    const createdCal = (await calRes.json()) as { id: string; summary: string };

    // Encrypt refresh token with server-only AES-256-GCM key before persisting
    const encRefresh = await encryptSecret(tokens.refresh_token, env.GCAL_TOKEN_ENCRYPTION_KEY);
    const encAccess = await encryptSecret(tokens.access_token, env.GCAL_TOKEN_ENCRYPTION_KEY);
    const expiresAt = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();

    await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_credentials`, {
      method: "POST",
      headers: { ...serviceHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        owner_id: user.id,
        encrypted_refresh_token: encRefresh.ciphertext,
        encrypted_access_token: `${encAccess.iv}:${encAccess.ciphertext}`,
        access_token_expires_at: expiresAt,
        encryption_iv: encRefresh.iv,
        key_version: 1,
        scope: GOOGLE_CALENDAR_SCOPE,
        updated_at: new Date().toISOString(),
      }),
    });

    await fetchImpl(`${env.SUPABASE_URL}/rest/v1/google_calendar_connections`, {
      method: "POST",
      headers: { ...serviceHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        owner_id: user.id,
        status: "connected",
        google_calendar_id: createdCal.id,
        google_calendar_summary: createdCal.summary || "Super Productivity",
        default_reminder_minutes: oauthState.default_reminder_minutes,
        private_titles: oauthState.private_titles,
        last_error: null,
        updated_at: new Date().toISOString(),
      }),
    });

    return new Response(
      JSON.stringify({
        status: "connected",
        googleCalendarId: createdCal.id,
        googleCalendarSummary: createdCal.summary || "Super Productivity",
      }),
      { status: 200, headers },
    );
  }

  if (action === "disconnect") {
    const keepExportedEvents = body.keepExportedEvents !== false; // Default: KEEP exported events!

    // Retrieve encrypted refresh token to revoke with Google
    const credRes = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_credentials?owner_id=eq.${encodeURIComponent(user.id)}`,
      { headers: serviceHeaders },
    );
    const creds = (await credRes.json()) as Array<{ encrypted_refresh_token: string; encryption_iv: string }>;
    if (creds[0]) {
      try {
        const refreshToken = await decryptSecret(
          creds[0].encrypted_refresh_token,
          creds[0].encryption_iv,
          env.GCAL_TOKEN_ENCRYPTION_KEY,
        );
        await fetchImpl(`${GOOGLE_REVOKE_ENDPOINT}?token=${encodeURIComponent(refreshToken)}`, { method: "POST" });
      } catch {
        // Best-effort Google revocation; always purge server credentials locally
      }
    }

    await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_credentials?owner_id=eq.${encodeURIComponent(user.id)}`,
      { method: "DELETE", headers: serviceHeaders },
    );

    await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_jobs?owner_id=eq.${encodeURIComponent(user.id)}&status=eq.pending`,
      {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({ status: "stale", last_error: "disconnected", updated_at: new Date().toISOString() }),
      },
    );

    await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/google_calendar_connections?owner_id=eq.${encodeURIComponent(user.id)}`,
      {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({
          status: "disconnected",
          keep_events_on_disconnect: keepExportedEvents,
          last_error: null,
          updated_at: new Date().toISOString(),
        }),
      },
    );

    return new Response(JSON.stringify({ status: "disconnected", keepExportedEvents }), { status: 200, headers });
  }

  return new Response(JSON.stringify({ error: "Unsupported action" }), { status: 400, headers });
}

const denoGlobal = globalThis as unknown as {
  Deno?: {
    serve: (handler: (req: Request) => Promise<Response>) => void;
    env: { get: (name: string) => string | undefined };
  };
};

if (denoGlobal.Deno) {
  denoGlobal.Deno.serve((req: Request) =>
    handleGoogleCalendarOAuth(req, {
      SUPABASE_URL: denoGlobal.Deno?.env.get("SUPABASE_URL") ?? "",
      SUPABASE_ANON_KEY: denoGlobal.Deno?.env.get("SUPABASE_ANON_KEY") ?? "",
      SUPABASE_SERVICE_ROLE_KEY: denoGlobal.Deno?.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      GOOGLE_CLIENT_ID: denoGlobal.Deno?.env.get("GOOGLE_CLIENT_ID") ?? "",
      GOOGLE_CLIENT_SECRET: denoGlobal.Deno?.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      GOOGLE_OAUTH_REDIRECT_ALLOWLIST: denoGlobal.Deno?.env.get("GOOGLE_OAUTH_REDIRECT_ALLOWLIST") ?? "",
      GCAL_TOKEN_ENCRYPTION_KEY: denoGlobal.Deno?.env.get("GCAL_TOKEN_ENCRYPTION_KEY") ?? "",
      ALLOWED_ORIGINS: denoGlobal.Deno?.env.get("ALLOWED_ORIGINS") ?? "",
    }),
  );
}

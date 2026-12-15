import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type SupabaseConfig = {
  url: string;
  publishableKey: string;
  googleOAuthEnabled: boolean;
};

type DevSupabaseOverride = {
  url?: string;
  publishableKey?: string;
  googleOAuthEnabled?: boolean;
} | null;

function readConfig(): SupabaseConfig | null {
  // Strictly stripped in production builds by Vite dead-code elimination.
  // Checked BEFORE import.meta.env in DEV so isolated E2E tests using a local mock
  // server (or `null` for Guest Mode tests) NEVER touch a developer's real `.env.local` project.
  if (import.meta.env.DEV && typeof window !== "undefined") {
    const win = window as unknown as { __SP_DEV_SUPABASE__?: DevSupabaseOverride };
    if ("__SP_DEV_SUPABASE__" in win) {
      const devOverride = win.__SP_DEV_SUPABASE__;
      if (!devOverride) return null;
      if (devOverride.url?.trim() && devOverride.publishableKey?.trim()) {
        return {
          url: devOverride.url.trim(),
          publishableKey: devOverride.publishableKey.trim(),
          googleOAuthEnabled: Boolean(devOverride.googleOAuthEnabled),
        };
      }
      return null;
    }
  }

  const url = import.meta.env.VITE_SUPABASE_URL?.trim() ?? "";
  const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim() ?? "";
  if (url && publishableKey) {
    return {
      url,
      publishableKey,
      googleOAuthEnabled: import.meta.env.VITE_SUPABASE_GOOGLE_OAUTH === "true",
    };
  }

  return null;
}

let cachedClient: SupabaseClient | null = null;
let cachedKey = "";

export function getSupabaseConfig(): SupabaseConfig | null {
  return readConfig();
}

export function isSupabaseConfigured(): boolean {
  return readConfig() !== null;
}

export function isGoogleOAuthConfigured(): boolean {
  return Boolean(readConfig()?.googleOAuthEnabled);
}

export function getSupabaseClient(): SupabaseClient | null {
  const config = readConfig();
  if (!config) return null;

  const signature = `${config.url}::${config.publishableKey}`;
  if (cachedClient && cachedKey === signature) {
    return cachedClient;
  }

  cachedKey = signature;
  cachedClient = createClient(config.url, config.publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: "pkce",
      storageKey: "sp:supabase-auth",
    },
    realtime: {
      params: {
        eventsPerSecond: 4,
      },
    },
  });

  return cachedClient;
}

/** Test-only helper to clear the cached singleton between isolated test runs. */
export function resetSupabaseClientForTests(): void {
  cachedClient = null;
  cachedKey = "";
}

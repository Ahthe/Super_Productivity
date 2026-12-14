import type { Session, User } from "@supabase/supabase-js";
import { atom, getDefaultStore } from "jotai";
import { accountIdFromScope, guest, purgeAccountWorkspace, scope, switchWorkspace } from "./scope";
import { getSupabaseClient, isGoogleOAuthConfigured, isSupabaseConfigured } from "./supabase";

export type AuthStatus =
  | "unconfigured"
  | "loading"
  | "signed_out"
  | "signed_in"
  | "recovery"
  | "session_expired";

export type AuthState = {
  status: AuthStatus;
  user: User | null;
  session: Session | null;
  error: string | null;
  googleEnabled: boolean;
};

const initialStatus: AuthStatus = isSupabaseConfigured() ? "loading" : "unconfigured";

export const authStateAtom = atom<AuthState>({
  status: initialStatus,
  user: null,
  session: null,
  error: null,
  googleEnabled: isGoogleOAuthConfigured(),
});

let initialized = false;
let unsubscribeAuth: (() => void) | null = null;

function resolveSignedOutStatus(): AuthStatus {
  // If this tab is currently inside an account workspace and the session disappeared,
  // retain the account's local data + pending outbox and pause sync until re-auth.
  return accountIdFromScope(scope) ? "session_expired" : "signed_out";
}

function applySession(session: Session | null, event?: string): void {
  const store = getDefaultStore();
  const googleEnabled = isGoogleOAuthConfigured();
  if (event === "PASSWORD_RECOVERY" && session?.user) {
    store.set(authStateAtom, {
      status: "recovery",
      user: session.user,
      session,
      error: null,
      googleEnabled,
    });
    return;
  }

  if (session?.user) {
    const expectedOwner = accountIdFromScope(scope);
    // If another account signed in while viewing a different account's expired workspace,
    // treat the current scope as paused rather than mixing data across accounts.
    if (expectedOwner && expectedOwner !== session.user.id) {
      store.set(authStateAtom, {
        status: "signed_in",
        user: session.user,
        session,
        error: null,
        googleEnabled,
      });
      return;
    }

    store.set(authStateAtom, {
      status: "signed_in",
      user: session.user,
      session,
      error: null,
      googleEnabled,
    });
    return;
  }

  store.set(authStateAtom, {
    status: resolveSignedOutStatus(),
    user: null,
    session: null,
    error: null,
    googleEnabled,
  });
}

export async function initAuth(): Promise<void> {
  if (initialized) return;
  initialized = true;
  const store = getDefaultStore();
  const client = getSupabaseClient();
  if (!client) {
    store.set(authStateAtom, {
      status: "unconfigured",
      user: null,
      session: null,
      error: null,
      googleEnabled: false,
    });
    return;
  }

  try {
    const { data, error } = await client.auth.getSession();
    if (error) {
      store.set(authStateAtom, {
        status: resolveSignedOutStatus(),
        user: null,
        session: null,
        error: error.message,
        googleEnabled: isGoogleOAuthConfigured(),
      });
    } else {
      applySession(data.session);
    }
  } catch (err) {
    store.set(authStateAtom, {
      status: resolveSignedOutStatus(),
      user: null,
      session: null,
      error: err instanceof Error ? err.message : "Could not check account session.",
      googleEnabled: isGoogleOAuthConfigured(),
    });
  }

  const { data: listener } = client.auth.onAuthStateChange((event, session) => {
    applySession(session, event);
  });
  unsubscribeAuth = () => listener.subscription.unsubscribe();
}

export function markSessionExpired(): void {
  const store = getDefaultStore();
  const prev = store.get(authStateAtom);
  store.set(authStateAtom, {
    ...prev,
    status: "session_expired",
    session: null,
    error: "Your session expired. Sign in again to resume syncing.",
  });
}

export async function signInWithEmail(email: string, password: string): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim(),
    password,
  });
  if (error) return { error: error.message };
  applySession(data.session, "SIGNED_IN");
  return {};
}

export async function signUpWithEmail(
  email: string,
  password: string,
): Promise<{ error?: string; needsConfirmation?: boolean }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  const { data, error } = await client.auth.signUp({
    email: email.trim(),
    password,
    options: {
      emailRedirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
    },
  });
  if (error) return { error: error.message };
  if (data.session) {
    applySession(data.session, "SIGNED_IN");
    return { needsConfirmation: false };
  }
  return { needsConfirmation: true };
}

export async function signInWithGoogle(): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client || !isGoogleOAuthConfigured()) return { error: "Google sign-in is not configured." };
  const { error } = await client.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
    },
  });
  if (error) return { error: error.message };
  return {};
}

export async function requestPasswordReset(email: string): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  const { error } = await client.auth.resetPasswordForEmail(email.trim(), {
    redirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
  });
  if (error) return { error: error.message };
  return {};
}

export async function completePasswordRecovery(newPassword: string): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  const { data, error } = await client.auth.updateUser({ password: newPassword });
  if (error) return { error: error.message };
  const sessionResult = await client.auth.getSession();
  applySession(sessionResult.data.session, "USER_UPDATED");
  if (!sessionResult.data.session && data.user) {
    const store = getDefaultStore();
    store.set(authStateAtom, {
      status: "signed_out",
      user: null,
      session: null,
      error: null,
      googleEnabled: isGoogleOAuthConfigured(),
    });
  }
  return {};
}

export async function signOutAccount(options?: {
  onBeforeSignOut?: () => Promise<void>;
  purgeLocalAccountData?: boolean;
}): Promise<void> {
  const store = getDefaultStore();
  const currentState = store.get(authStateAtom);
  const activeAccountId = currentState.user?.id ?? accountIdFromScope(scope);

  await options?.onBeforeSignOut?.();

  const client = getSupabaseClient();
  if (client) {
    await client.auth.signOut().catch(() => undefined);
  }

  // Always clear stored Supabase auth keys in case signOut was called offline.
  if (typeof localStorage !== "undefined") {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k === "sp:supabase-auth" || k.startsWith("sp:supabase-auth-"))) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) localStorage.removeItem(k);
  }

  if (activeAccountId && options?.purgeLocalAccountData !== false) {
    await purgeAccountWorkspace(activeAccountId);
  }

  store.set(authStateAtom, {
    status: "signed_out",
    user: null,
    session: null,
    error: null,
    googleEnabled: isGoogleOAuthConfigured(),
  });

  if (scope !== guest && typeof window !== "undefined") {
    switchWorkspace(guest);
  }
}

export function teardownAuthForTests(): void {
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  initialized = false;
}

import type { Session, User } from "@supabase/supabase-js";
import { atom, getDefaultStore } from "jotai";
import { stopFocusRuntimeForSignOut } from "../focus/timer-engine";
import { detachDevicePushSubscription } from "../notifications/web-push";
import { accountIdFromScope, guest, purgeAccountWorkspace, scope, switchWorkspace } from "./scope";
import { getSupabaseClient, isGoogleOAuthConfigured, isSupabaseConfigured } from "./supabase";

export const MIN_PASSWORD_LENGTH = 6;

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
  notice: string | null;
  googleEnabled: boolean;
};

const initialStatus: AuthStatus = isSupabaseConfigured() ? "loading" : "unconfigured";

export const authStateAtom = atom<AuthState>({
  status: initialStatus,
  user: null,
  session: null,
  error: null,
  notice: null,
  googleEnabled: isGoogleOAuthConfigured(),
});

let initialized = false;
let unsubscribeAuth: (() => void) | null = null;

/**
 * Maps Supabase/GoTrue/network errors to concise, user-safe messages.
 * Never exposes raw provider payloads, JWTs, SQL errors, or stack traces.
 */
export function formatAuthError(error: unknown, fallback = "Something went wrong. Please try again."): string {
  const raw =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  const msg = raw.toLowerCase();

  if (!msg) return fallback;
  if (msg.includes("invalid login credentials") || msg.includes("invalid_grant")) {
    return "Incorrect email or password.";
  }
  if (msg.includes("email not confirmed")) {
    return "Please confirm your email address before signing in.";
  }
  if (msg.includes("already registered") || msg.includes("already exists")) {
    return "An account with this email already exists. Try signing in instead.";
  }
  if (msg.includes("password") && (msg.includes("short") || msg.includes("at least") || msg.includes("weak"))) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (msg.includes("invalid email") || msg.includes("unable to validate email")) {
    return "Enter a valid email address.";
  }
  if (msg.includes("rate limit") || msg.includes("too many requests") || msg.includes("over_email_send_rate_limit")) {
    return "Too many attempts. Please wait a moment before trying again.";
  }
  if (msg.includes("expired") || msg.includes("otp_expired") || msg.includes("access_denied") || msg.includes("invalid link")) {
    return "This link has expired or is no longer valid. Request a new email to continue.";
  }
  if (msg.includes("failed to fetch") || msg.includes("network") || msg.includes("offline") || msg.includes("load failed")) {
    return "Unable to reach the sync service. Check your connection and try again.";
  }
  if (msg.includes("same password") || msg.includes("different from the old password")) {
    return "Choose a new password that differs from your current one.";
  }
  return fallback;
}

function readCallbackAuthError(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const code = searchParams.get("error_code") || hashParams.get("error_code") || searchParams.get("error") || hashParams.get("error");
    const desc = searchParams.get("error_description") || hashParams.get("error_description");
    if (!code && !desc) return null;

    // Clean auth error params from URL without losing local state or reloading
    const cleanUrl = `${window.location.pathname}${window.location.search.replace(/[?&](error|error_code|error_description)=[^&]*/g, "").replace(/^&/, "?")}`;
    window.history.replaceState(null, "", cleanUrl || "/");

    return formatAuthError(
      `${code ?? ""} ${desc ?? ""}`.trim(),
      "That verification or recovery link could not be completed. Request a new link to try again.",
    );
  } catch {
    return null;
  }
}

function resolveSignedOutStatus(): AuthStatus {
  // If this tab is currently inside an account workspace and the session disappeared,
  // retain the account's local data + pending outbox and pause sync until re-auth.
  return accountIdFromScope(scope) ? "session_expired" : "signed_out";
}

function applySession(session: Session | null, event?: string, notice: string | null = null): void {
  const store = getDefaultStore();
  const googleEnabled = isGoogleOAuthConfigured();
  if (event === "PASSWORD_RECOVERY" && session?.user) {
    store.set(authStateAtom, {
      status: "recovery",
      user: session.user,
      session,
      error: null,
      notice: null,
      googleEnabled,
    });
    return;
  }

  if (session?.user) {
    store.set(authStateAtom, {
      status: "signed_in",
      user: session.user,
      session,
      error: null,
      notice: null,
      googleEnabled,
    });
    return;
  }

  store.set(authStateAtom, {
    status: resolveSignedOutStatus(),
    user: null,
    session: null,
    error: null,
    notice,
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
      notice: null,
      googleEnabled: false,
    });
    return;
  }

  const callbackError = readCallbackAuthError();

  try {
    const { data, error } = await client.auth.getSession();
    if (error) {
      store.set(authStateAtom, {
        status: resolveSignedOutStatus(),
        user: null,
        session: null,
        error: formatAuthError(error, "Could not verify your account session."),
        notice: callbackError,
        googleEnabled: isGoogleOAuthConfigured(),
      });
    } else {
      applySession(data.session, undefined, callbackError);
    }
  } catch (err) {
    store.set(authStateAtom, {
      status: resolveSignedOutStatus(),
      user: null,
      session: null,
      error: formatAuthError(err, "Could not check your account session."),
      notice: callbackError,
      googleEnabled: isGoogleOAuthConfigured(),
    });
  }

  const { data: listener } = client.auth.onAuthStateChange((event, session) => {
    applySession(session, event);
  });
  unsubscribeAuth = () => listener.subscription.unsubscribe();
}

export function clearAuthNotice(): void {
  const store = getDefaultStore();
  const prev = store.get(authStateAtom);
  if (prev.notice || prev.error) {
    store.set(authStateAtom, { ...prev, notice: null, error: null });
  }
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
  try {
    const { data, error } = await client.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    if (error) return { error: formatAuthError(error, "Could not sign in. Check your email and password.") };
    applySession(data.session, "SIGNED_IN");
    return {};
  } catch (err) {
    return { error: formatAuthError(err, "Could not sign in right now.") };
  }
}

export async function signUpWithEmail(
  email: string,
  password: string,
): Promise<{ error?: string; needsConfirmation?: boolean }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  try {
    const { data, error } = await client.auth.signUp({
      email: email.trim(),
      password,
      options: {
        emailRedirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
      },
    });
    if (error) return { error: formatAuthError(error, "Could not create your account.") };
    if (data.session) {
      applySession(data.session, "SIGNED_IN");
      return { needsConfirmation: false };
    }
    return { needsConfirmation: true };
  } catch (err) {
    return { error: formatAuthError(err, "Could not create your account right now.") };
  }
}

export async function resendConfirmationEmail(email: string): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  try {
    const { error } = await client.auth.resend({
      type: "signup",
      email: email.trim(),
      options: {
        emailRedirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
      },
    });
    if (error) return { error: formatAuthError(error, "Could not resend the verification email.") };
    return {};
  } catch (err) {
    return { error: formatAuthError(err, "Could not resend the verification email right now.") };
  }
}

export async function signInWithGoogle(): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client || !isGoogleOAuthConfigured()) return { error: "Google sign-in is not configured." };
  try {
    const { error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
      },
    });
    if (error) return { error: formatAuthError(error, "Could not start Google sign-in.") };
    return {};
  } catch (err) {
    return { error: formatAuthError(err, "Could not start Google sign-in.") };
  }
}

export async function requestPasswordReset(email: string): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  try {
    const { error } = await client.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
    });
    if (error) return { error: formatAuthError(error, "Could not send a password reset email.") };
    return {};
  } catch (err) {
    return { error: formatAuthError(err, "Could not send a password reset email right now.") };
  }
}

export async function completePasswordRecovery(newPassword: string): Promise<{ error?: string }> {
  const client = getSupabaseClient();
  if (!client) return { error: "Cloud sync is not configured." };
  try {
    const { data, error } = await client.auth.updateUser({ password: newPassword });
    if (error) return { error: formatAuthError(error, "Could not update your password.") };
    const sessionResult = await client.auth.getSession();
    applySession(sessionResult.data.session, "USER_UPDATED");
    if (!sessionResult.data.session && data.user) {
      const store = getDefaultStore();
      store.set(authStateAtom, {
        status: "signed_out",
        user: null,
        session: null,
        error: null,
        notice: "Password updated. Sign in with your new password.",
        googleEnabled: isGoogleOAuthConfigured(),
      });
    }
    return {};
  } catch (err) {
    return { error: formatAuthError(err, "Could not update your password right now.") };
  }
}

export async function signOutAccount(options?: {
  onBeforeSignOut?: () => Promise<void>;
  purgeLocalAccountData?: boolean;
}): Promise<void> {
  const store = getDefaultStore();
  const currentState = store.get(authStateAtom);
  const activeAccountId = currentState.user?.id ?? accountIdFromScope(scope);

  // Immediately halt active focus timer, ambient audio, and detach device push subscription before leaving workspace.
  stopFocusRuntimeForSignOut();
  await detachDevicePushSubscription("sign_out");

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
    notice: null,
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

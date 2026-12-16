import { EyeIcon, EyeSlashIcon, XIcon } from "@phosphor-icons/react";
import { useAtomValue } from "jotai";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { setFocusIntent } from "../../utils/focus-policy";
import { isGoogleCalendarFeatureEnabled } from "../calendar/google-calendar";
import { isWebPushFeatureEnabled } from "../notifications/web-push";
import { authStateAtom, completePasswordRecovery, initAuth, MIN_PASSWORD_LENGTH } from "./auth";
import { AuthDialog, type AuthDialogMode, type OpenAuthDialogDetail } from "./auth-dialog";
import { getSyncEngine } from "./engine";
import { openCloudWorkspaceForAccount } from "./migration";
import { isAccountResetFeatureEnabled } from "./reset";
import { accountIdFromScope, getAccountWorkspaceMeta, guest, scope } from "./scope";

const ResetAccountDialog = lazy(() =>
  import("./reset-dialog").then((m) => ({ default: m.ResetAccountDialog })),
);
const GoogleCalendarDialog = lazy(() =>
  import("../calendar/google-calendar-dialog").then((m) => ({ default: m.GoogleCalendarDialog })),
);
const NotificationsDialog = lazy(() =>
  import("../notifications/notifications-dialog").then((m) => ({ default: m.NotificationsDialog })),
);

export function openGoogleCalendarDialog(): void {
  window.dispatchEvent(new CustomEvent("sp-open-google-calendar"));
}

export function openNotificationsDialog(): void {
  window.dispatchEvent(new CustomEvent("sp-open-notifications"));
}

export function openResetAccountDialog(): void {
  window.dispatchEvent(new CustomEvent("sp-open-reset-account"));
}

function RecoveryDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    setFocusIntent("form");
    const node = ref.current;
    node?.showModal();
    return () => {
      node?.close();
      setFocusIntent("returning");
    };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlight.current || saving) return;
    setError("");
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    inFlight.current = true;
    setSaving(true);
    try {
      const res = await completePasswordRecovery(password);
      if (res.error) setError(res.error);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <dialog ref={ref} className="sp-dialog sp-auth-dialog" aria-labelledby={titleId}>
      <header className="sp-auth-header">
        <h2 id={titleId}>Set a new password</h2>
        <button type="button" className="sp-icon-btn" aria-label="Close" onClick={() => ref.current?.close()}>
          <XIcon size={18} />
        </button>
      </header>
      <div className="sp-auth-body">
        <form className="sp-auth-form" onSubmit={(e) => void submit(e)} noValidate>
          <div className="sp-auth-field">
            <label htmlFor={`${titleId}-pw`}>New password</label>
            <div className="sp-password-wrap">
              <input
                id={`${titleId}-pw`}
                className="sp-sync-input sp-password-input"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                enterKeyHint="next"
                required
                minLength={MIN_PASSWORD_LENGTH}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="sp-password-toggle"
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((prev) => !prev)}
              >
                {showPassword ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
              </button>
            </div>
          </div>
          <div className="sp-auth-field">
            <label htmlFor={`${titleId}-confirm`}>Confirm password</label>
            <input
              id={`${titleId}-confirm`}
              className="sp-sync-input"
              type={showPassword ? "text" : "password"}
              autoComplete="new-password"
              enterKeyHint="done"
              required
              minLength={MIN_PASSWORD_LENGTH}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>
          {error && (
            <p role="alert" className="sp-sync-error">
              {error}
            </p>
          )}
          <button type="submit" className="sp-btn sp-btn-primary sp-sync-primary" disabled={saving} aria-busy={saving}>
            {saving ? "Updating…" : "Update password"}
          </button>
        </form>
      </div>
    </dialog>
  );
}

/**
 * Quiet background coordinator for Supabase auth + offline-first sync.
 * Renders nothing on the resting writing surface; only mounts dialogs on explicit action or password recovery.
 */
export function SyncCoordinator() {
  const auth = useAtomValue(authStateAtom);
  const [authDialog, setAuthDialog] = useState<{ mode: AuthDialogMode; heading?: string } | null>(null);
  const [googleCalOpen, setGoogleCalOpen] = useState(false);
  const [pushDialogOpen, setPushDialogOpen] = useState(false);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);

  useEffect(() => {
    void initAuth();
  }, []);

  useEffect(() => {
    const onOpenAuth = (event: Event) => {
      const detail = (event as CustomEvent<OpenAuthDialogDetail>).detail;
      setAuthDialog({
        mode: detail?.mode ?? "signin",
        heading: detail?.heading,
      });
    };
    const onOpenGoogleCal = () => setGoogleCalOpen(true);
    const onOpenPush = () => setPushDialogOpen(true);
    const onOpenReset = () => setResetDialogOpen(true);
    window.addEventListener("sp-open-auth", onOpenAuth);
    window.addEventListener("sp-open-google-calendar", onOpenGoogleCal);
    window.addEventListener("sp-open-notifications", onOpenPush);
    window.addEventListener("sp-open-reset-account", onOpenReset);
    return () => {
      window.removeEventListener("sp-open-auth", onOpenAuth);
      window.removeEventListener("sp-open-google-calendar", onOpenGoogleCal);
      window.removeEventListener("sp-open-notifications", onOpenPush);
      window.removeEventListener("sp-open-reset-account", onOpenReset);
    };
  }, []);

  useEffect(() => {
    const scopeAccountId = accountIdFromScope(scope);
    // Returning signed-in user landing on guest enters their remembered account workspace directly
    if (!scopeAccountId && scope === guest && auth.status === "signed_in" && auth.user) {
      const meta = getAccountWorkspaceMeta(auth.user.id);
      if (meta && (meta.mode === "cloud" || meta.mode === "imported")) {
        openCloudWorkspaceForAccount({ userId: auth.user.id, email: auth.user.email });
      }
      return;
    }
    if (!scopeAccountId) return;

    const engine = getSyncEngine();
    // Always keep local observers active in an account workspace so offline or paused edits persist to outbox.
    engine.attachLocalObservers(scopeAccountId);

    if (auth.status === "signed_in" && auth.user?.id === scopeAccountId) {
      void engine.start(auth.user.id);
      return;
    }

    if (auth.status === "session_expired" || (auth.status === "signed_in" && auth.user?.id !== scopeAccountId)) {
      void engine.pause(
        auth.status === "session_expired"
          ? "Session expired. Sign in again to resume syncing."
          : "Signed into a different account. Switch workspace to sync.",
      );
    }
  }, [auth.status, auth.user?.id]);

  return (
    <>
      {auth.status === "recovery" && <RecoveryDialog />}
      {authDialog && (
        <AuthDialog
          initialMode={authDialog.mode}
          initialHeading={authDialog.heading}
          close={() => setAuthDialog(null)}
        />
      )}
      {resetDialogOpen && isAccountResetFeatureEnabled() && auth.user && (
        <Suspense fallback={null}>
          <ResetAccountDialog
            userId={auth.user.id}
            email={auth.user.email ?? auth.user.id}
            close={() => setResetDialogOpen(false)}
          />
        </Suspense>
      )}
      {googleCalOpen && isGoogleCalendarFeatureEnabled() && auth.user && (
        <Suspense fallback={null}>
          <GoogleCalendarDialog userId={auth.user.id} close={() => setGoogleCalOpen(false)} />
        </Suspense>
      )}
      {pushDialogOpen && isWebPushFeatureEnabled() && auth.user && (
        <Suspense fallback={null}>
          <NotificationsDialog close={() => setPushDialogOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

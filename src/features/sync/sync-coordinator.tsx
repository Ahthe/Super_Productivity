import { EyeIcon, EyeSlashIcon, XIcon } from "@phosphor-icons/react";
import { useAtomValue } from "jotai";
import { useEffect, useId, useRef, useState } from "react";
import { setFocusIntent } from "../../utils/focus-policy";
import { authStateAtom, completePasswordRecovery, initAuth, MIN_PASSWORD_LENGTH } from "./auth";
import { AuthDialog, type AuthDialogMode, type OpenAuthDialogDetail } from "./auth-dialog";
import { ConflictDialog } from "./conflict-dialog";
import { getSyncEngine } from "./engine";
import { openCloudWorkspaceForAccount } from "./migration";
import { accountIdFromScope, getAccountWorkspaceMeta, guest, scope } from "./scope";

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
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const [authDialog, setAuthDialog] = useState<{ mode: AuthDialogMode; heading?: string } | null>(null);

  useEffect(() => {
    void initAuth();
  }, []);

  useEffect(() => {
    const onOpenConflicts = () => setConflictsOpen(true);
    const onOpenAuth = (event: Event) => {
      const detail = (event as CustomEvent<OpenAuthDialogDetail>).detail;
      setAuthDialog({
        mode: detail?.mode ?? "signin",
        heading: detail?.heading,
      });
    };
    window.addEventListener("sp-open-conflicts", onOpenConflicts);
    window.addEventListener("sp-open-auth", onOpenAuth);
    return () => {
      window.removeEventListener("sp-open-conflicts", onOpenConflicts);
      window.removeEventListener("sp-open-auth", onOpenAuth);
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
      {conflictsOpen && <ConflictDialog close={() => setConflictsOpen(false)} />}
    </>
  );
}

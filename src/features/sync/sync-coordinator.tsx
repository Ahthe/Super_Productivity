import { useAtomValue } from "jotai";
import { useEffect, useRef, useState } from "react";
import { XIcon } from "@phosphor-icons/react";
import { authStateAtom, completePasswordRecovery, initAuth } from "./auth";
import { ConflictDialog } from "./conflict-dialog";
import { getSyncEngine } from "./engine";
import { accountIdFromScope, scope } from "./scope";

function RecoveryDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (password.length < 6) {
      setError("Use at least 6 characters.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setSaving(true);
    const res = await completePasswordRecovery(password);
    setSaving(false);
    if (res.error) setError(res.error);
  };

  return (
    <dialog ref={ref} className="sp-dialog" aria-labelledby="sp-recovery-title">
      <header>
        <h2 id="sp-recovery-title">Set a new password</h2>
        <button type="button" aria-label="Close" onClick={() => ref.current?.close()}>
          <XIcon />
        </button>
      </header>
      <form onSubmit={(e) => void submit(e)}>
        <label className="sp-field">
          New password
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label className="sp-field">
          Confirm password
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={6}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="sp-sync-error">
            {error}
          </p>
        )}
        <div className="sp-actions">
          <button type="submit" className="sp-primary" disabled={saving}>
            {saving ? "Updating…" : "Update password"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/**
 * Quiet background coordinator for Supabase auth + offline-first sync.
 * Renders nothing on the resting writing surface; only mounts sheets on explicit action or password recovery.
 */
export function SyncCoordinator() {
  const auth = useAtomValue(authStateAtom);
  const [conflictsOpen, setConflictsOpen] = useState(false);

  useEffect(() => {
    void initAuth();
  }, []);

  useEffect(() => {
    const onOpenConflicts = () => setConflictsOpen(true);
    window.addEventListener("sp-open-conflicts", onOpenConflicts);
    return () => window.removeEventListener("sp-open-conflicts", onOpenConflicts);
  }, []);

  useEffect(() => {
    const scopeAccountId = accountIdFromScope(scope);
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
      {conflictsOpen && <ConflictDialog close={() => setConflictsOpen(false)} />}
    </>
  );
}

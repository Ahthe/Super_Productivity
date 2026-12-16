import { useEffect, useRef, useState } from "react";
import { Sheet } from "../goals/goals-dialog";
import { getSyncEngine, syncStateAtom } from "./engine";
import {
  createSupabaseResetBackend,
  evaluateResetPreflight,
  isAccountResetFeatureEnabled,
  purgeAccountLocalStateForReset,
  readPendingReset,
  recoverPendingResetOutcome,
  RESET_CONFIRMATION_PHRASE,
  writePendingReset,
  type ResetChallenge,
  type WorkspaceResetBackend,
} from "./reset";
import { scope } from "./scope";
import { saveStatusAtom } from "../../utils/atoms/multi-document";
import { useAtomValue } from "jotai";

type Step = "review" | "backup" | "verify" | "confirm" | "submitting" | "done";

export type ResetAccountDialogProps = {
  userId: string;
  email: string;
  close: () => void;
  backend?: WorkspaceResetBackend | null;
  onResetComplete?: (newGeneration: number) => void;
};

export function ResetAccountDialog({
  userId,
  email,
  close,
  backend: providedBackend,
  onResetComplete,
}: ResetAccountDialogProps) {
  const saveStatus = useAtomValue(saveStatusAtom);
  const syncState = useAtomValue(syncStateAtom);
  const [step, setStep] = useState<Step>("review");
  const [challenge, setChallenge] = useState<ResetChallenge | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [backupExported, setBackupExported] = useState(false);
  const [backupFailed, setBackupFailed] = useState(false);
  const [skipBackupConfirmed, setSkipBackupConfirmed] = useState(false);
  const [password, setPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [reauthVerified, setReauthVerified] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [cleanupBlocked, setCleanupBlocked] = useState<string[]>([]);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const initialEmailRef = useRef(email);
  const initialUserIdRef = useRef(userId);
  const backendRef = useRef<WorkspaceResetBackend | null>(providedBackend ?? createSupabaseResetBackend());
  const featureEnabled = isAccountResetFeatureEnabled();

  const preflight = evaluateResetPreflight({
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    saveStatus,
    pendingSyncCount: syncState.pendingCount,
    unresolvedRecoveryErrors: syncState.consecutiveErrors > 0 && /storage|quota/i.test(syncState.lastError ?? "") ? 1 : 0,
    signedInUserId: userId,
    currentScope: scope,
    backendSupported: Boolean(backendRef.current),
  });

  // Invalidate confirmation if signed-in account changes while dialog is open
  useEffect(() => {
    if (email !== initialEmailRef.current || userId !== initialUserIdRef.current) {
      setPhrase("");
      setChallenge(null);
      setReauthVerified(false);
      setStep("review");
      setError("Signed-in account changed. Review and verify again before resetting.");
      initialEmailRef.current = email;
      initialUserIdRef.current = userId;
    }
  }, [email, userId]);

  const loadReview = async () => {
    setLoading(true);
    setError("");
    const backend = backendRef.current;
    if (!backend) {
      setLoading(false);
      setError("Account reset is not supported on this backend.");
      return;
    }
    try {
      // First check if a previous submission had an interrupted response
      const pending = readPendingReset(userId);
      if (pending) {
        const recovery = await recoverPendingResetOutcome({ userId, backend });
        if (recovery.outcome === "completed_and_cleaned") {
          setStep("done");
          onResetComplete?.(recovery.workspaceGeneration ?? 2);
          return;
        }
        if (recovery.outcome === "completed_cleanup_blocked") {
          setCleanupBlocked(recovery.blockedDatabases ?? []);
          setError("Server reset succeeded, but local cleanup was blocked by another tab. Close other tabs and retry cleanup.");
          return;
        }
      }

      const opId = `reset-${crypto.randomUUID()}`;
      const nextChallenge = await backend.prepareReset(opId);
      setChallenge(nextChallenge);
      // Server ALWAYS requires deliberate reauthentication bound to this exact challenge & session
      setReauthVerified(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load account summary from the server.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!featureEnabled) return;
    void loadReview();
  }, [userId, featureEnabled]);

  // Focus Cancel button initially when entering Final confirmation step
  useEffect(() => {
    if (step === "confirm") {
      setPhrase("");
      requestAnimationFrame(() => cancelBtnRef.current?.focus());
    }
  }, [step]);

  // Invalidate pending confirmation when challenge expires
  useEffect(() => {
    if (!challenge) return;
    const msLeft = Date.parse(challenge.expiresAt) - Date.now();
    if (msLeft <= 0) {
      setChallenge(null);
      setPhrase("");
      return;
    }
    const timer = window.setTimeout(() => {
      setChallenge(null);
      setPhrase("");
      if (step === "confirm") {
        setStep("review");
        setError("Your reset review expired. Refresh and review again.");
      }
    }, msLeft);
    return () => window.clearTimeout(timer);
  }, [challenge, step]);

  const handleExportBackup = async () => {
    setError("");
    setBackupFailed(false);
    try {
      await (await import("./backup")).download();
      setBackupExported(true);
    } catch {
      setBackupFailed(true);
      setError("Backup export failed. Retry exporting or explicitly acknowledge skipping backup.");
    }
  };

  const handleReauth = async () => {
    if (!password) {
      setError("Enter your password to verify your identity.");
      return;
    }
    if (!challenge || !backendRef.current) {
      setError("Reset session expired. Reload the review step and try again.");
      return;
    }
    setAuthBusy(true);
    setError("");
    try {
      const submittedPassword = password;
      setPassword("");
      const verified = await backendRef.current.verifyReauth({
        challengeId: challenge.challengeId,
        password: submittedPassword,
      });
      if (!verified.verified) {
        setError("Identity verification failed. Try again.");
        return;
      }
      setReauthVerified(true);
      setStep("confirm");
    } catch (err) {
      setReauthVerified(false);
      setError(err instanceof Error ? err.message : "Identity verification failed.");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleExecuteReset = async () => {
    if (submitting || !challenge || !backendRef.current) return;
    if (phrase !== RESET_CONFIRMATION_PHRASE) return;
    if (!preflight.ok || !reauthVerified) return;

    setSubmitting(true);
    setStep("submitting");
    setError("");

    writePendingReset(
      {
        userId,
        email,
        operationId: challenge.operationId,
        fromGeneration: challenge.workspaceGeneration,
        submittedAt: Date.now(),
      },
      userId,
    );

    try {
      // Suspend writers before server commit
      await getSyncEngine().stop();
      const result = await backendRef.current.executeReset({
        challengeId: challenge.challengeId,
        operationId: challenge.operationId,
        confirmationPhrase: phrase,
      });

      writePendingReset(
        {
          userId,
          email,
          operationId: challenge.operationId,
          fromGeneration: result.fromGeneration,
          submittedAt: Date.now(),
          committedGeneration: result.workspaceGeneration,
          cleanupIncomplete: true,
        },
        userId,
      );

      const cleanup = await purgeAccountLocalStateForReset(userId, {
        newGeneration: result.workspaceGeneration,
      });
      if (!cleanup.ok) {
        setCleanupBlocked(cleanup.blockedDatabases);
        setStep("review");
        setError("Server reset committed, but local storage cleanup was blocked. Close other tabs and retry cleanup.");
        return;
      }

      setPhrase("");
      setChallenge(null);
      setStep("done");
      onResetComplete?.(result.workspaceGeneration);
    } catch (err) {
      // Never show success on an ambiguous or failed result
      setStep("review");
      setPhrase("");
      setError(err instanceof Error ? err.message : "Could not confirm account reset. Your workspace was not cleared.");
    } finally {
      setSubmitting(false);
    }
  };

  if (!featureEnabled) return null;

  const canConfirmReset =
    !submitting &&
    Boolean(challenge) &&
    preflight.ok &&
    reauthVerified &&
    (backupExported || skipBackupConfirmed) &&
    phrase === RESET_CONFIRMATION_PHRASE;

  return (
    <Sheet
      title="Reset account data"
      close={() => {
        if (submitting) return;
        setPhrase("");
        close();
      }}
    >
      <div className="sp-reset-dialog">
        {cleanupBlocked.length > 0 && (
          <div className="sp-sync-notice" role="alert">
            <strong>Local cleanup needed</strong>
            <p>
              Close any other open tabs for this account, then retry cleanup ({cleanupBlocked.join(", ")}). Server
              deletion will not repeat.
            </p>
            <button type="button" className="sp-sync-primary" onClick={() => void loadReview()}>
              Retry local cleanup
            </button>
          </div>
        )}

        {step === "review" && (
          <>
            <p className="sp-sync-meta">
              Reset all data for <strong>{email}</strong>?
            </p>
            <p className="sp-sync-meta">
              This permanently removes your pages, tasks, trash, snapshots, goals, calendar, activity, preferences, and
              recovery history from this account. You will remain signed in, and guest notes or other accounts stay
              untouched.
            </p>
            <p className="sp-sync-meta">
              All connected devices are affected. Devices that are offline will reset when they reconnect, and their
              offline-only edits may be lost. Bring other devices online first if you need to check them.
            </p>

            {loading ? (
              <p className="sp-sync-meta">Loading server counts…</p>
            ) : challenge ? (
              <div className="sp-reset-counts">
                <span>{challenge.counts.activePages} active pages</span>
                <span>{challenge.counts.trashedPages} deleted pages</span>
                <span>{challenge.counts.goals} goals</span>
                <span>{challenge.counts.goalEntries} goal entries</span>
                <span>{challenge.counts.calendarBlocks} calendar blocks</span>
                <span>{challenge.counts.snapshots} snapshots</span>
                <span>{challenge.counts.completions} activity records</span>
              </div>
            ) : null}

            {!preflight.ok && (
              <ul className="sp-reset-blockers" role="alert">
                {preflight.blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}

            {error && (
              <p role="alert" className="sp-sync-error">
                {error}
              </p>
            )}

            <div className="sp-actions">
              <button type="button" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className="sp-primary"
                disabled={loading || !challenge || !preflight.ok}
                onClick={() => setStep("backup")}
              >
                Continue to backup
              </button>
            </div>
          </>
        )}

        {step === "backup" && (
          <>
            <p className="sp-sync-meta">
              Export a backup first if you want to keep a copy. Backups include pages, trash, goals, entries, calendar
              blocks, snapshots, and historical activity. Device-local recovery history, active timer state, and
              externally downloaded files are excluded.
            </p>
            <p className="sp-sync-meta">
              Downloading a file does not verify it on disk—you can test restoring it into a separate local copy from
              Account &amp; sync.
            </p>

            <button type="button" className="sp-sync-primary" onClick={() => void handleExportBackup()}>
              {backupExported ? "Export backup again" : "Export backup"}
            </button>

            {backupExported && <p className="sp-sync-meta">Backup download requested.</p>}

            {(!backupExported || backupFailed) && (
              <label className="sp-dw-check">
                <input
                  type="checkbox"
                  checked={skipBackupConfirmed}
                  onChange={(e) => setSkipBackupConfirmed(e.target.checked)}
                />
                <span>I understand and want to continue without a verified backup.</span>
              </label>
            )}

            {error && (
              <p role="alert" className="sp-sync-error">
                {error}
              </p>
            )}

            <div className="sp-actions">
              <button type="button" onClick={() => setStep("review")}>
                Back
              </button>
              <button
                type="button"
                className="sp-primary"
                disabled={!backupExported && !skipBackupConfirmed}
                onClick={() => setStep(reauthVerified ? "confirm" : "verify")}
              >
                Continue
              </button>
            </div>
          </>
        )}

        {step === "verify" && (
          <>
            <p className="sp-sync-meta">
              Confirm your identity for <strong>{email}</strong> before continuing to final confirmation.
            </p>
            <label className="sp-field">
              Password
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {error && (
              <p role="alert" className="sp-sync-error">
                {error}
              </p>
            )}
            <div className="sp-actions">
              <button type="button" onClick={() => setStep("backup")}>
                Back
              </button>
              <button
                type="button"
                className="sp-primary"
                disabled={authBusy || !password}
                onClick={() => void handleReauth()}
              >
                {authBusy ? "Verifying…" : "Verify identity"}
              </button>
            </div>
          </>
        )}

        {step === "confirm" && (
          <>
            <p className="sp-sync-meta">
              Final confirmation for <strong>{email}</strong>. This cannot be undone in the app.
            </p>
            <label className="sp-field">
              Type <strong>{RESET_CONFIRMATION_PHRASE}</strong> exactly
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
                onKeyDown={(e) => {
                  // Pressing Enter must NEVER trigger destructive deletion
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
              />
            </label>
            {error && (
              <p role="alert" className="sp-sync-error">
                {error}
              </p>
            )}
            <div className="sp-actions">
              <button ref={cancelBtnRef} type="button" className="sp-primary" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className="sp-reset-destructive"
                disabled={!canConfirmReset}
                onClick={() => void handleExecuteReset()}
              >
                Reset all account data
              </button>
            </div>
          </>
        )}

        {step === "submitting" && <p className="sp-sync-meta">Resetting account data…</p>}

        {step === "done" && (
          <>
            <p className="sp-sync-meta">
              Your workspace for <strong>{email}</strong> has been reset to a clean blank page. You are still signed in.
            </p>
            <div className="sp-actions">
              <button
                type="button"
                className="sp-primary"
                onClick={() => {
                  close();
                  if (typeof location !== "undefined") location.reload();
                }}
              >
                Open clean page
              </button>
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}

import { useAtomValue } from "jotai";
import { useEffect, useState } from "react";
import { saveStatusAtom } from "../../utils/atoms/multi-document";
import { scheduledBlocks } from "../calendar/schedule";
import {
  authStateAtom,
  requestPasswordReset,
  signInWithEmail,
  signInWithGoogle,
  signOutAccount,
  signUpWithEmail,
} from "./auth";
import type { preview } from "./backup";
import { getSyncEngine, syncStateAtom, type SyncDisplayStatus } from "./engine";
import {
  continueLocallyForAccount,
  importWorkspaceToAccount,
  inspectWorkspaceSummary,
  openCloudWorkspaceForAccount,
  type WorkspacePreviewSummary,
} from "./migration";
import {
  accountIdFromScope,
  copies,
  getAccountWorkspaceMeta,
  guest,
  scope,
  switchWorkspace,
  userScope,
} from "./scope";
import "./sync.css";

function count(value: number, unit: string) {
  return value + " " + unit + (value === 1 ? "" : "s");
}

function statusLabel(status: SyncDisplayStatus): string {
  switch (status) {
    case "saved":
      return "Saved";
    case "syncing":
      return "Syncing";
    case "offline":
      return "Offline";
    case "paused":
      return "Sync paused";
    case "conflict":
      return "Conflict detected";
  }
}

function formatLastSync(iso: string | null): string {
  if (!iso) return "Not synced yet";
  const diffSec = Math.floor((Date.now() - Date.parse(iso)) / 1000);
  if (diffSec < 10) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

type AuthFormMode = "signin" | "signup" | "reset";

export function Account() {
  const saved = useAtomValue(saveStatusAtom);
  const auth = useAtomValue(authStateAtom);
  const syncState = useAtomValue(syncStateAtom);

  const [authMode, setAuthMode] = useState<AuthFormMode>("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authMessage, setAuthMessage] = useState("");
  const [authError, setAuthError] = useState("");
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  const [migrationPreview, setMigrationPreview] = useState<WorkspacePreviewSummary | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [continuedLocally, setContinuedLocally] = useState(false);

  // Existing local backup / restore state (preserved from Astra's implementation)
  const [selected, set] = useState<Awaited<ReturnType<typeof preview>>>();
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);

  const list = copies();
  const scopeAccountId = accountIdFromScope(scope);
  const inOwnAccountWorkspace = Boolean(auth.user && scopeAccountId === auth.user.id);
  const existingMeta = auth.user ? getAccountWorkspaceMeta(auth.user.id) : null;
  const needsWorkspaceChoice =
    auth.status === "signed_in" &&
    Boolean(auth.user) &&
    !inOwnAccountWorkspace &&
    (!existingMeta || existingMeta.mode === "local") &&
    !continuedLocally;

  useEffect(() => {
    if (!needsWorkspaceChoice) return;
    let active = true;
    void inspectWorkspaceSummary(guest)
      .then((summary) => {
        if (active) setMigrationPreview(summary);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [needsWorkspaceChoice]);

  async function runBackupAction(action: () => Promise<void>) {
    fail("");
    pending(true);
    try {
      await action();
    } catch {
      fail("Could not verify or save this backup. Your current workspace is unchanged.");
    } finally {
      pending(false);
    }
  }

  async function submitAuth(e: React.FormEvent) {
    e.preventDefault();
    setAuthError("");
    setAuthMessage("");
    if (!email.trim()) {
      setAuthError("Enter your email address.");
      return;
    }
    setAuthBusy(true);
    try {
      if (authMode === "reset") {
        const res = await requestPasswordReset(email);
        if (res.error) setAuthError(res.error);
        else setAuthMessage("Check your email for a password reset link.");
        return;
      }
      if (password.length < 6) {
        setAuthError("Password must be at least 6 characters.");
        return;
      }
      if (authMode === "signin") {
        const res = await signInWithEmail(email, password);
        if (res.error) setAuthError(res.error);
        else {
          setPassword("");
          setContinuedLocally(false);
        }
      } else {
        const res = await signUpWithEmail(email, password);
        if (res.error) setAuthError(res.error);
        else if (res.needsConfirmation) {
          setAuthMessage("Check your email to confirm your account, then sign in.");
          setPassword("");
        } else {
          setPassword("");
          setContinuedLocally(false);
        }
      }
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleSignOut(syncFirst = false) {
    setAuthBusy(true);
    setAuthError("");
    try {
      if (syncFirst) {
        await getSyncEngine().syncNow();
      }
      await signOutAccount({
        onBeforeSignOut: async () => {
          await getSyncEngine().stop();
        },
      });
    } finally {
      setAuthBusy(false);
      setConfirmSignOut(false);
    }
  }

  const locked = busy || saved !== "saved";

  const renderAuthForm = (heading?: string) => (
    <form className="sp-sync-form" onSubmit={(e) => void submitAuth(e)}>
      {heading && <p className="sp-sync-meta">{heading}</p>}
      <fieldset className="sp-sync-tabs" aria-label="Account mode">
        <button
          type="button"
          aria-pressed={authMode === "signin"}
          onClick={() => {
            setAuthMode("signin");
            setAuthError("");
            setAuthMessage("");
          }}
        >
          Sign in
        </button>
        <button
          type="button"
          aria-pressed={authMode === "signup"}
          onClick={() => {
            setAuthMode("signup");
            setAuthError("");
            setAuthMessage("");
          }}
        >
          Create account
        </button>
      </fieldset>
      <label className="sp-sync-field">
        <span>Email</span>
        <input
          className="sp-sync-input"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      {authMode !== "reset" && (
        <label className="sp-sync-field">
          <span>Password</span>
          <input
            className="sp-sync-input"
            type="password"
            autoComplete={authMode === "signup" ? "new-password" : "current-password"}
            placeholder="At least 6 characters"
            required
            minLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
      )}
      {authError && (
        <p role="alert" className="sp-sync-error">
          {authError}
        </p>
      )}
      {authMessage && (
        <p aria-live="polite" className="sp-sync-notice">
          {authMessage}
        </p>
      )}
      <button type="submit" className="sp-sync-primary" disabled={authBusy}>
        {authBusy
          ? "Please wait…"
          : authMode === "reset"
            ? "Send reset link"
            : authMode === "signup"
              ? "Create account"
              : "Sign in"}
      </button>
      {auth.googleEnabled && authMode !== "reset" && (
        <button
          type="button"
          disabled={authBusy}
          onClick={() => {
            setAuthError("");
            void signInWithGoogle().then((res) => {
              if (res.error) setAuthError(res.error);
            });
          }}
        >
          Continue with Google
        </button>
      )}
      <button
        type="button"
        className="sp-sync-link"
        onClick={() => {
          setAuthMode(authMode === "reset" ? "signin" : "reset");
          setAuthError("");
          setAuthMessage("");
        }}
      >
        {authMode === "reset" ? "Back to sign in" : "Forgot password?"}
      </button>
    </form>
  );

  return (
    <div className="system-storage">
      <div className="sp-sync-section">
        {auth.status === "unconfigured" && (
          <>
            <div className="sp-sync-header">
              <strong>Guest mode</strong>
              <span className="sp-sync-status" data-status="saved">
                <span className="sp-sync-dot" aria-hidden="true" />
                Saved
              </span>
            </div>
            <p className="sp-sync-meta">
              Cloud sync is not configured. Your pages stay private on this device.
            </p>
          </>
        )}

        {auth.status === "loading" && (
          <div className="sp-sync-header">
            <strong>Checking account</strong>
            <span className="sp-sync-status" data-status="syncing">
              <span className="sp-sync-dot" aria-hidden="true" />
              Syncing
            </span>
          </div>
        )}

        {auth.status === "signed_out" && (
          <>
            <div className="sp-sync-header">
              <strong>Guest mode</strong>
              <span className="sp-sync-status" data-status="saved">
                <span className="sp-sync-dot" aria-hidden="true" />
                Saved
              </span>
            </div>
            <p className="sp-sync-meta">Sign in to sync across devices, or keep writing locally.</p>
            {renderAuthForm()}
          </>
        )}

        {auth.status === "session_expired" && (
          <>
            <div className="sp-sync-header">
              <strong>Account paused</strong>
              <span className="sp-sync-status" data-status="paused">
                <span className="sp-sync-dot" aria-hidden="true" />
                Sync paused
              </span>
            </div>
            <p className="sp-sync-meta">
              Your session expired. Unsynced edits ({syncState.pendingCount}) are safely kept on this device.
            </p>
            {renderAuthForm("Sign in again to resume syncing.")}
          </>
        )}

        {auth.status === "signed_in" && auth.user && (
          <>
            <div className="sp-sync-header">
              <span className="sp-sync-email" title={auth.user.email ?? auth.user.id}>
                {auth.user.email ?? "Signed in"}
              </span>
              <span
                className="sp-sync-status"
                data-status={inOwnAccountWorkspace ? syncState.status : "paused"}
              >
                <span className="sp-sync-dot" aria-hidden="true" />
                {inOwnAccountWorkspace ? statusLabel(syncState.status) : "Local only"}
              </span>
            </div>

            {inOwnAccountWorkspace ? (
              <>
                <p className="sp-sync-meta">
                  Last sync · {formatLastSync(syncState.lastSyncedAt)}
                  {syncState.pendingCount > 0 ? ` · ${count(syncState.pendingCount, "pending change")}` : ""}
                </p>

                {syncState.lastError && syncState.status !== "syncing" && (
                  <p role="alert" className="sp-sync-error">
                    {syncState.lastError}
                  </p>
                )}

                {syncState.conflictCount > 0 && (
                  <button
                    type="button"
                    className="sp-sync-primary"
                    onClick={() => window.dispatchEvent(new Event("sp-open-conflicts"))}
                  >
                    Review conflicts ({syncState.conflictCount})
                  </button>
                )}

                {confirmSignOut ? (
                  <div className="sp-sync-notice">
                    <p>
                      You have {count(syncState.pendingCount, "unsynced change")}. Sync or export before signing out.
                    </p>
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={authBusy}
                      onClick={() => void handleSignOut(true)}
                    >
                      Sync and sign out
                    </button>
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() => void handleSignOut(false)}
                    >
                      Sign out anyway
                    </button>
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() => setConfirmSignOut(false)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="sp-sync-row">
                    <button
                      type="button"
                      disabled={syncState.status === "syncing" || authBusy}
                      onClick={() => void getSyncEngine().syncNow()}
                    >
                      Sync now
                    </button>
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() => {
                        if (syncState.pendingCount > 0) setConfirmSignOut(true);
                        else void handleSignOut(false);
                      }}
                    >
                      Sign out
                    </button>
                  </div>
                )}
              </>
            ) : (
              <>
                {needsWorkspaceChoice ? (
                  <div className="sp-sync-notice">
                    <strong>Choose workspace</strong>
                    {migrationPreview ? (
                      <p>
                        Local workspace:{" "}
                        {[
                          count(migrationPreview.pages, "page"),
                          count(migrationPreview.goals, "goal"),
                          count(migrationPreview.blocks, "block"),
                          count(migrationPreview.snapshots, "snapshot"),
                        ].join(" · ")}
                      </p>
                    ) : (
                      <p>Inspecting your local workspace…</p>
                    )}
                    <p>Your original local workspace stays untouched.</p>
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={migrationBusy || locked}
                      onClick={() => {
                        if (!auth.user) return;
                        setMigrationBusy(true);
                        void importWorkspaceToAccount({
                          userId: auth.user.id,
                          email: auth.user.email,
                          sourceScope: guest,
                        }).catch(() => {
                          setMigrationBusy(false);
                          setAuthError("Could not import local workspace.");
                        });
                      }}
                    >
                      {migrationBusy ? "Importing…" : "Import my existing local workspace"}
                    </button>
                    <button
                      type="button"
                      disabled={migrationBusy || locked}
                      onClick={() => {
                        if (!auth.user) return;
                        openCloudWorkspaceForAccount({ userId: auth.user.id, email: auth.user.email });
                      }}
                    >
                      Open my cloud workspace
                    </button>
                    <button
                      type="button"
                      disabled={migrationBusy}
                      onClick={() => {
                        if (!auth.user) return;
                        continueLocallyForAccount({ userId: auth.user.id, email: auth.user.email });
                        setContinuedLocally(true);
                      }}
                    >
                      Continue locally
                    </button>
                  </div>
                ) : (
                  <>
                    <p className="sp-sync-meta">
                      Writing in local guest workspace. Nothing here is uploaded until you choose to import.
                    </p>
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={locked}
                      onClick={() => {
                        if (!auth.user) return;
                        switchWorkspace(userScope(auth.user.id));
                      }}
                    >
                      Open my cloud workspace
                    </button>
                    <button
                      type="button"
                      onClick={() => setContinuedLocally(false)}
                    >
                      Import local workspace…
                    </button>
                    <button type="button" disabled={authBusy} onClick={() => void handleSignOut(false)}>
                      Sign out
                    </button>
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>

      <div className="sp-sync-divider" />
      <div className="sp-sync-subhead">Local backup</div>
      <p className="sp-sync-meta">Backups include private notes and are saved as plain text.</p>

      {(list.length > 0 || scope !== guest) && (
        <select
          aria-label="Local workspace"
          value={scope}
          disabled={locked}
          onChange={(e) => switchWorkspace(e.target.value)}
        >
          <option value={guest}>Original workspace</option>
          {scopeAccountId && (
            <option value={scope}>Account workspace</option>
          )}
          {list.map((c, i) => (
            <option key={c.id} value={c.id}>
              Copy {i + 1} · {new Date(c.created).toLocaleDateString()}
            </option>
          ))}
        </select>
      )}

      <button
        type="button"
        disabled={busy}
        onClick={() =>
          runBackupAction(async () => {
            await (await import("./backup")).download();
          })
        }
      >
        Export backup
      </button>

      <label>
        Preview backup
        <input
          type="file"
          accept=".json,application/json"
          disabled={locked}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            set(undefined);
            if (file) void runBackupAction(async () => set(await (await import("./backup")).preview(file)));
          }}
        />
      </label>

      {selected && (
        <>
          <p>
            {[
              count(selected.data.pages.length, "page"),
              count(selected.goals, "goal"),
              count(selected.data.blocks.length + scheduledBlocks(selected.data.pages).length, "block"),
              count(selected.snapshots, "snapshot"),
            ].join(" · ")}
          </p>
          <p>Opens a separate local copy. Your current pages stay here.</p>
          <button
            type="button"
            disabled={locked}
            onClick={() =>
              runBackupAction(async () => switchWorkspace(await (await import("./backup")).restore(selected.data)))
            }
          >
            Restore as copy
          </button>
        </>
      )}

      {error && <p role="alert">{error}</p>}
    </div>
  );
}

import { useAtomValue } from "jotai";
import { lazy, Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { saveStatusAtom } from "../../utils/atoms/multi-document";
import { isGoogleCalendarFeatureEnabled } from "../calendar/google-calendar";
import { scheduledBlocks } from "../calendar/schedule";
import { isWebPushFeatureEnabled } from "../notifications/web-push";
import { authStateAtom, signOutAccount } from "./auth";
import { openAuthDialog } from "./auth-dialog";
import type { preview } from "./backup";
import { getSyncEngine, syncStateAtom, type SyncEngineState } from "./engine";
import { isAccountResetFeatureEnabled } from "./reset";
import {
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

const ResetAccountDialog = lazy(() =>
  import("./reset-dialog").then((m) => ({ default: m.ResetAccountDialog })),
);
const GoogleCalendarDialog = lazy(() =>
  import("../calendar/google-calendar-dialog").then((m) => ({ default: m.GoogleCalendarDialog })),
);
const NotificationsDialog = lazy(() =>
  import("../notifications/notifications-dialog").then((m) => ({ default: m.NotificationsDialog })),
);

function count(value: number, unit: string) {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

type CalmStatus = {
  dot: "saved" | "syncing" | "offline" | "paused" | "conflict";
  label: string;
};

function resolveRawStatus(
  syncState: SyncEngineState,
  saveStatus: "saving" | "error" | "saved",
): CalmStatus {
  if (saveStatus === "error") {
    return { dot: "conflict", label: "Changes saved locally. Sync needs attention." };
  }
  if (syncState.status === "offline") {
    return { dot: "offline", label: "Saved on this device" };
  }
  if (syncState.status === "paused") {
    return { dot: "paused", label: "Sign in to continue syncing" };
  }
  if (syncState.consecutiveErrors >= 3 || (syncState.consecutiveErrors > 0 && /storage|quota/i.test(syncState.lastError ?? ""))) {
    return { dot: "conflict", label: "Changes saved locally. Sync needs attention." };
  }
  if (!syncState.lastSyncedAt && syncState.status === "syncing") {
    return { dot: "syncing", label: "Connecting…" };
  }
  if (syncState.pendingCount > 0 || saveStatus === "saving" || syncState.status === "syncing") {
    return { dot: "syncing", label: "Saving…" };
  }
  // Never display "Synced" while the last sync attempt failed!
  if (syncState.consecutiveErrors > 0) {
    return { dot: "offline", label: "Saved on this device" };
  }
  if (syncState.lastSyncedAt) {
    return { dot: "saved", label: "Synced" };
  }
  return { dot: "offline", label: "Saved on this device" };
}

/**
 * Delays brief transient "Saving…" transitions by 350ms so normal typing never
 * flickers between Synced and Saving… on every keystroke, while never falsely
 * showing Synced once pending work remains queued.
 */
function useCalmSyncStatus(
  syncState: SyncEngineState,
  saveStatus: "saving" | "error" | "saved",
): CalmStatus {
  const raw = resolveRawStatus(syncState, saveStatus);
  const [displayed, setDisplayed] = useState<CalmStatus>(raw);

  useEffect(() => {
    if (raw.label === displayed.label && raw.dot === displayed.dot) return;
    const isTransientSaving = raw.label === "Saving…" && displayed.label === "Synced";
    if (!isTransientSaving) {
      setDisplayed(raw);
      return;
    }
    const timer = window.setTimeout(() => setDisplayed(raw), 350);
    return () => window.clearTimeout(timer);
  }, [raw.label, raw.dot, displayed.label, displayed.dot, raw]);

  return displayed;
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

export function Account({ onCloseMenu }: { onCloseMenu?: () => void }) {
  const saved = useAtomValue(saveStatusAtom);
  const auth = useAtomValue(authStateAtom);
  const syncState = useAtomValue(syncStateAtom);
  const calmStatus = useCalmSyncStatus(syncState, saved);

  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [googleCalOpen, setGoogleCalOpen] = useState(false);
  const [pushDialogOpen, setPushDialogOpen] = useState(false);

  const [migrationPreview, setMigrationPreview] = useState<WorkspacePreviewSummary | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);

  // Local backup / restore state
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
    (!existingMeta || existingMeta.mode === "local");

  useEffect(() => {
    if (!needsWorkspaceChoice || !auth.user) return;
    let active = true;
    const signedInUser = auth.user;
    void inspectWorkspaceSummary(guest)
      .then((summary) => {
        if (!active) return;
        if (!summary.hasMeaningfulData) {
          openCloudWorkspaceForAccount({ userId: signedInUser.id, email: signedInUser.email });
          return;
        }
        setMigrationPreview(summary);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [needsWorkspaceChoice, auth.user]);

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

  const launchAuth = (mode: "signin" | "signup", heading?: string) => {
    onCloseMenu?.();
    openAuthDialog({ mode, heading });
  };

  return (
    <div className="system-storage">
      <div className="sp-sync-section">
        {auth.status === "unconfigured" && (
          <>
            <div className="sp-sync-header">
              <strong>Guest mode</strong>
              <span className="sp-sync-status" data-status={saved === "error" ? "conflict" : "saved"}>
                <span className="sp-sync-dot" aria-hidden="true" />
                {saved === "error" ? "Couldn't save changes" : "Saved on this device"}
              </span>
            </div>
            <p className="sp-sync-meta">
              Cloud sync is not configured. Your pages stay private on this device.
            </p>
          </>
        )}

        {auth.status === "loading" && (
          <div className="sp-sync-header">
            <strong>Account</strong>
            <span className="sp-sync-status" data-status="syncing">
              <span className="sp-sync-dot" aria-hidden="true" />
              Connecting…
            </span>
          </div>
        )}

        {auth.status === "signed_out" && (
          <>
            <div className="sp-sync-header">
              <strong>Guest mode</strong>
              <span className="sp-sync-status" data-status={saved === "error" ? "conflict" : "saved"}>
                <span className="sp-sync-dot" aria-hidden="true" />
                {saved === "error" ? "Couldn't save changes" : "Saved on this device"}
              </span>
            </div>
            <p className="sp-sync-meta">Sign in to sync automatically across your devices.</p>
            {auth.notice && (
              <p role="alert" className="sp-sync-error">
                {auth.notice}
              </p>
            )}
            <button type="button" className="sp-sync-primary" onClick={() => launchAuth("signin")}>
              Sign in
            </button>
            <button type="button" onClick={() => launchAuth("signup")}>
              Create account
            </button>
          </>
        )}

        {auth.status === "session_expired" && (
          <>
            <div className="sp-sync-header">
              <strong>Account</strong>
              <span className="sp-sync-status" data-status="paused">
                <span className="sp-sync-dot" aria-hidden="true" />
                Sign in to continue syncing
              </span>
            </div>
            <p className="sp-sync-meta">
              Your edits ({syncState.pendingCount}) are safely saved on this device.
            </p>
            <button
              type="button"
              className="sp-sync-primary"
              onClick={() => launchAuth("signin", "Sign in to continue syncing")}
            >
              Sign in again
            </button>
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
                data-status={inOwnAccountWorkspace ? calmStatus.dot : "offline"}
              >
                <span className="sp-sync-dot" aria-hidden="true" />
                {inOwnAccountWorkspace ? calmStatus.label : "Saved on this device"}
              </span>
            </div>

            {inOwnAccountWorkspace ? (
              <>
                {confirmSignOut ? (
                  <div className="sp-sync-notice">
                    <p>
                      {count(syncState.pendingCount, "change")} still waiting to upload. Wait for sync or sign out now?
                    </p>
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={authBusy}
                      onClick={() => void handleSignOut(true)}
                    >
                      Sync and sign out
                    </button>
                    <button type="button" disabled={authBusy} onClick={() => void handleSignOut(false)}>
                      Sign out anyway
                    </button>
                    <button type="button" disabled={authBusy} onClick={() => setConfirmSignOut(false)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    {isGoogleCalendarFeatureEnabled() && (
                      <button type="button" onClick={() => setGoogleCalOpen(true)}>
                        Google Calendar…
                      </button>
                    )}
                    {isWebPushFeatureEnabled() && (
                      <button type="button" onClick={() => setPushDialogOpen(true)}>
                        App notifications…
                      </button>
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
                  </>
                )}

                <details className="sp-sync-details">
                  <summary>Details &amp; restore</summary>
                  <div className="sp-sync-details-body">
                    <p className="sp-sync-meta">
                      Last synced: {formatLastSync(syncState.lastSyncedAt)}
                      {syncState.pendingCount > 0 ? ` · ${count(syncState.pendingCount, "pending change")}` : ""}
                    </p>
                    {syncState.lastError && syncState.consecutiveErrors > 0 && (
                      <p role="alert" className="sp-sync-error">
                        {syncState.lastError}
                      </p>
                    )}
                    {(list.length > 0 || scope !== guest) && (
                      <select
                        aria-label="Local workspace"
                        value={scope}
                        disabled={locked}
                        onChange={(e) => switchWorkspace(e.target.value)}
                      >
                        <option value={guest}>Guest workspace</option>
                        {scopeAccountId && <option value={scope}>Account workspace</option>}
                        {list.map((c, i) => (
                          <option key={c.id} value={c.id}>
                            Copy {i + 1} · {new Date(c.created).toLocaleDateString()}
                          </option>
                        ))}
                      </select>
                    )}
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
                            ...(selected.trashedPages > 0 ? [count(selected.trashedPages, "deleted page")] : []),
                            count(selected.goals, "goal"),
                            count(selected.data.blocks.length + scheduledBlocks(selected.data.pages).length, "block"),
                            count(selected.snapshots, "snapshot"),
                          ].join(" · ")}
                        </p>
                        <p>Opens a separate local copy. Your current pages stay here.</p>
                        <button
                          type="button"
                          className="sp-sync-primary"
                          disabled={locked}
                          onClick={() =>
                            runBackupAction(async () =>
                              switchWorkspace(await (await import("./backup")).restore(selected.data)),
                            )
                          }
                        >
                          Restore as copy
                        </button>
                      </>
                    )}
                  </div>
                </details>
                {isAccountResetFeatureEnabled() && auth.user && (
                  <>
                    <div className="sp-sync-divider" />
                    <button
                      type="button"
                      className="sp-reset-trigger"
                      disabled={authBusy}
                      onClick={() => setResetDialogOpen(true)}
                    >
                      Reset account data…
                    </button>
                  </>
                )}
              </>
            ) : (
              <>
                {needsWorkspaceChoice ? (
                  <div className="sp-sync-notice">
                    <strong>Bring your notes into this account?</strong>
                    {migrationPreview ? (
                      <p>
                        Found on this device:{" "}
                        {[
                          count(migrationPreview.pages, "active page"),
                          ...(migrationPreview.trashedPages > 0
                            ? [count(migrationPreview.trashedPages, "deleted page")]
                            : []),
                          count(migrationPreview.goals, "goal"),
                          count(migrationPreview.blocks, "block"),
                        ].join(" · ")}
                      </p>
                    ) : (
                      <p>Checking notes on this device…</p>
                    )}
                    {authError && (
                      <p role="alert" className="sp-sync-error">
                        {authError}
                      </p>
                    )}
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={migrationBusy || locked || !migrationPreview}
                      onClick={() => {
                        if (!auth.user) return;
                        setAuthError("");
                        setMigrationBusy(true);
                        void importWorkspaceToAccount({
                          userId: auth.user.id,
                          email: auth.user.email,
                          sourceScope: guest,
                        })
                          .then((res) => {
                            if (res.reason === "already_initialized") {
                              setMigrationBusy(false);
                              setAuthError(
                                "This account already has saved notes. Choose Keep separate to open your cloud notes.",
                              );
                            }
                          })
                          .catch(() => {
                            setMigrationBusy(false);
                            setAuthError("Could not import local notes.");
                          });
                      }}
                    >
                      {migrationBusy ? "Bringing notes…" : "Bring my notes"}
                    </button>
                    <button
                      type="button"
                      disabled={migrationBusy || locked}
                      onClick={() => {
                        if (!auth.user) return;
                        openCloudWorkspaceForAccount({ userId: auth.user.id, email: auth.user.email });
                      }}
                    >
                      Keep separate
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={locked}
                      onClick={() => {
                        if (!auth.user) return;
                        switchWorkspace(userScope(auth.user.id));
                      }}
                    >
                      Open account workspace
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

      {!inOwnAccountWorkspace && (
        <>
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
              {scopeAccountId && <option value={scope}>Account workspace</option>}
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
                  ...(selected.trashedPages > 0 ? [count(selected.trashedPages, "deleted page")] : []),
                  count(selected.goals, "goal"),
                  count(selected.data.blocks.length + scheduledBlocks(selected.data.pages).length, "block"),
                  count(selected.snapshots, "snapshot"),
                ].join(" · ")}
              </p>
              <p>Opens a separate local copy. Your current pages stay here.</p>
              <button
                type="button"
                className="sp-sync-primary"
                disabled={locked}
                onClick={() =>
                  runBackupAction(async () => switchWorkspace(await (await import("./backup")).restore(selected.data)))
                }
              >
                Restore as copy
              </button>
            </>
          )}
        </>
      )}

      {error && (
        <p role="alert" className="sp-sync-error">
          {error}
        </p>
      )}
      {resetDialogOpen &&
        isAccountResetFeatureEnabled() &&
        auth.user &&
        createPortal(
          <Suspense fallback={null}>
            <ResetAccountDialog
              userId={auth.user.id}
              email={auth.user.email ?? auth.user.id}
              close={() => setResetDialogOpen(false)}
            />
          </Suspense>,
          document.body,
        )}
      {googleCalOpen &&
        isGoogleCalendarFeatureEnabled() &&
        auth.user &&
        createPortal(
          <Suspense fallback={null}>
            <GoogleCalendarDialog userId={auth.user.id} close={() => setGoogleCalOpen(false)} />
          </Suspense>,
          document.body,
        )}
      {pushDialogOpen &&
        isWebPushFeatureEnabled() &&
        auth.user &&
        createPortal(
          <Suspense fallback={null}>
            <NotificationsDialog close={() => setPushDialogOpen(false)} />
          </Suspense>,
          document.body,
        )}
    </div>
  );
}

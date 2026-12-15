import { useAtomValue } from "jotai";
import { useEffect, useState } from "react";
import { saveStatusAtom } from "../../utils/atoms/multi-document";
import { scheduledBlocks } from "../calendar/schedule";
import { authStateAtom, signOutAccount } from "./auth";
import { openAuthDialog } from "./auth-dialog";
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
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

function statusLabel(
  status: SyncDisplayStatus,
  pendingCount: number,
  lastSyncedAt: string | null,
  saveStatus: "saving" | "error" | "saved",
): string {
  if (saveStatus === "error") return "Couldn't save changes";
  switch (status) {
    case "conflict":
      return "Review changes";
    case "syncing":
      return "Syncing…";
    case "paused":
      return "Sync pending";
    case "offline":
      return "Saved on this device";
    case "saved":
      if (pendingCount > 0) return "Sync pending";
      return lastSyncedAt ? "Synced" : "Saved on this device";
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

export function Account({ onCloseMenu }: { onCloseMenu?: () => void }) {
  const saved = useAtomValue(saveStatusAtom);
  const auth = useAtomValue(authStateAtom);
  const syncState = useAtomValue(syncStateAtom);

  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  const [migrationPreview, setMigrationPreview] = useState<WorkspacePreviewSummary | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [continuedLocally, setContinuedLocally] = useState(false);

  // Existing local backup / restore state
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
            <strong>Checking account</strong>
            <span className="sp-sync-status" data-status="syncing">
              <span className="sp-sync-dot" aria-hidden="true" />
              Syncing…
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
            <p className="sp-sync-meta">Sign in to sync across devices, or keep writing locally.</p>
            {auth.notice && (
              <p role="alert" className="sp-sync-error">
                {auth.notice}
              </p>
            )}
            <button
              type="button"
              className="sp-sync-primary"
              onClick={() => launchAuth("signin")}
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={() => launchAuth("signup")}
            >
              Create account
            </button>
          </>
        )}

        {auth.status === "session_expired" && (
          <>
            <div className="sp-sync-header">
              <strong>Account paused</strong>
              <span className="sp-sync-status" data-status="paused">
                <span className="sp-sync-dot" aria-hidden="true" />
                Sync pending
              </span>
            </div>
            <p className="sp-sync-meta">
              Your session expired. Unsynced edits ({syncState.pendingCount}) are safely kept on this device.
            </p>
            <button
              type="button"
              className="sp-sync-primary"
              onClick={() => launchAuth("signin", "Sign in again to resume syncing.")}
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
                data-status={saved === "error" ? "conflict" : inOwnAccountWorkspace ? syncState.status : "paused"}
              >
                <span className="sp-sync-dot" aria-hidden="true" />
                {inOwnAccountWorkspace
                  ? statusLabel(syncState.status, syncState.pendingCount, syncState.lastSyncedAt, saved)
                  : saved === "error"
                    ? "Couldn't save changes"
                    : "Saved on this device"}
              </span>
            </div>

            {inOwnAccountWorkspace ? (
              <>
                <p className="sp-sync-meta">
                  {syncState.status === "offline"
                    ? "Offline · Writing continues locally and syncs when reconnected."
                    : `Last sync · ${formatLastSync(syncState.lastSyncedAt)}`}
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
                    onClick={() => {
                      onCloseMenu?.();
                      window.dispatchEvent(new Event("sp-open-conflicts"));
                    }}
                  >
                    Review changes ({syncState.conflictCount})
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
                          count(migrationPreview.pages, "active page"),
                          ...(migrationPreview.trashedPages > 0
                            ? [count(migrationPreview.trashedPages, "deleted page")]
                            : []),
                          count(migrationPreview.goals, "goal"),
                          count(migrationPreview.blocks, "block"),
                          count(migrationPreview.snapshots, "snapshot"),
                        ].join(" · ")}
                      </p>
                    ) : (
                      <p>Inspecting your local workspace…</p>
                    )}
                    <p>Your original local workspace stays untouched.</p>
                    {authError && (
                      <p role="alert" className="sp-sync-error">
                        {authError}
                      </p>
                    )}
                    <button
                      type="button"
                      className="sp-sync-primary"
                      disabled={migrationBusy || locked}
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
                                "This account workspace already has saved data. Open your cloud workspace instead so existing notes are not overwritten.",
                              );
                            }
                          })
                          .catch(() => {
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
                    <button type="button" onClick={() => setContinuedLocally(false)}>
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

      {error && (
        <p role="alert" className="sp-sync-error">
          {error}
        </p>
      )}
    </div>
  );
}

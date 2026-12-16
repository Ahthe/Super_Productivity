import { useAtomValue } from "jotai";
import { useEffect, useState } from "react";
import { documentsAtom } from "../../utils/atoms/multi-document";
import { Sheet } from "../goals/goals-dialog";
import {
  countFutureExportableEvents,
  reconcileCanonicalSchedule,
  type DefaultReminderSetting,
} from "./canonical-schedule";
import {
  createSupabaseGoogleCalendarBackend,
  DEFAULT_GCAL_STATE,
  isGoogleCalendarFeatureEnabled,
  type AlertChannel,
  type GoogleCalendarClientBackend,
  type GoogleCalendarConnectionState,
} from "./google-calendar";
import { storage } from "./storage";
import type { Block } from "./timeline";

export type GoogleCalendarDialogProps = {
  userId: string;
  close: () => void;
  backend?: GoogleCalendarClientBackend | null;
};

export function GoogleCalendarDialog({ userId, close, backend: providedBackend }: GoogleCalendarDialogProps) {
  const pages = useAtomValue(documentsAtom);
  const [state, setState] = useState<GoogleCalendarConnectionState>(DEFAULT_GCAL_STATE);
  const [manualBlocks, setManualBlocks] = useState<Block[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [keepOnDisconnect, setKeepOnDisconnect] = useState(true);
  const backend = providedBackend ?? createSupabaseGoogleCalendarBackend();
  const enabled = isGoogleCalendarFeatureEnabled();

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void (async () => {
      try {
        const db = await storage();
        const blocks = await db.getAll("blocks");
        db.close();
        if (active) setManualBlocks(blocks);
      } catch {
        // Non-fatal preview fallback
      }
      if (!backend) {
        if (active) setLoading(false);
        return;
      }
      try {
        const loaded = await backend.loadState();
        if (active) {
          setState(loaded);
          setKeepOnDisconnect(loaded.keepEventsOnDisconnect);
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Could not load Google Calendar status.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [enabled, backend]);

  if (!enabled) return null;

  const canonical = reconcileCanonicalSchedule({
    ownerId: userId,
    pages,
    manualBlocks,
    defaultReminder: state.defaultReminder,
    privateTitles: state.privateTitles,
  });
  const futureCount = countFutureExportableEvents(canonical);

  const handleConnect = async () => {
    if (!backend) {
      setError("Google Calendar OAuth backend is not configured on this environment.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const redirectUri = `${window.location.origin}/auth/google-calendar/callback`;
      const { authorizationUrl } = await backend.startOAuth({
        redirectUri,
        defaultReminder: state.defaultReminder,
        privateTitles: state.privateTitles,
      });
      window.location.assign(authorizationUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start Google Calendar connection.");
      setBusy(false);
    }
  };

  const handleSaveSettings = async (next: {
    defaultReminder: DefaultReminderSetting;
    privateTitles: boolean;
    alertChannel: AlertChannel;
  }) => {
    setState((prev) => ({ ...prev, ...next }));
    if (!backend || state.status !== "connected") return;
    setBusy(true);
    setError("");
    try {
      await backend.updateSettings({
        ...next,
        keepEventsOnDisconnect: keepOnDisconnect,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save Google Calendar settings.");
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (!backend) return;
    setBusy(true);
    setError("");
    try {
      await backend.disconnect({ keepExportedEvents: keepOnDisconnect });
      setState((prev) => ({
        ...prev,
        status: "disconnected",
        keepEventsOnDisconnect: keepOnDisconnect,
        lastError: null,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect Google Calendar.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="Google Calendar" close={close}>
      <div className="sp-reset-dialog">
        {loading ? (
          <p className="sp-sync-meta">Checking Google Calendar status…</p>
        ) : state.status === "disconnected" ? (
          <>
            <p className="sp-sync-meta">
              Create a dedicated <strong>Super Productivity</strong> secondary calendar on your Google account and
              mirror scheduled time blocks one way.
            </p>
            <p className="sp-sync-meta">
              <strong>One-way export only:</strong> edits made in Google Calendar do not flow back. Only scheduled
              block titles and times are exported—never note body text, goal logs, Gmail, or other calendars.
            </p>
            <p className="sp-sync-meta">
              <strong>Preview:</strong> {futureCount} future scheduled event{futureCount === 1 ? "" : "s"} will be
              exported.
            </p>

            <label className="sp-field">
              Default reminder
              <select
                aria-label="Default reminder"
                value={String(state.defaultReminder)}
                onChange={(e) => {
                  const v = e.target.value;
                  const defaultReminder: DefaultReminderSetting =
                    v === "off" ? "off" : (Number(v) as 0 | 5 | 10 | 15 | 30);
                  setState((prev) => ({ ...prev, defaultReminder }));
                }}
              >
                <option value="off">Off</option>
                <option value="0">At start</option>
                <option value="5">5 minutes before</option>
                <option value="10">10 minutes before</option>
                <option value="15">15 minutes before</option>
                <option value="30">30 minutes before</option>
              </select>
            </label>

            <label className="sp-dw-check">
              <input
                type="checkbox"
                checked={state.privateTitles}
                onChange={(e) => setState((prev) => ({ ...prev, privateTitles: e.target.checked }))}
              />
              <span>Private titles (export as &ldquo;Scheduled block&rdquo;)</span>
            </label>

            {error && (
              <p role="alert" className="sp-sync-error">
                {error}
              </p>
            )}

            <div className="sp-actions">
              <button type="button" onClick={close}>
                Cancel
              </button>
              <button type="button" className="sp-primary" disabled={busy} onClick={() => void handleConnect()}>
                {busy ? "Connecting…" : "Connect Google Calendar"}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="sp-sync-meta">
              Mirroring one way to <strong>{state.googleCalendarSummary}</strong>. Edits in Google Calendar do not
              flow back.
            </p>
            {state.status === "reconnect_required" && (
              <div className="sp-sync-notice" role="alert">
                <strong>Reconnect needed</strong>
                <p>{state.lastError || "Google Calendar access expired or was revoked."}</p>
                <button type="button" className="sp-sync-primary" disabled={busy} onClick={() => void handleConnect()}>
                  Reconnect Google Calendar
                </button>
              </div>
            )}

            <label className="sp-field">
              Default reminder
              <select
                aria-label="Default reminder"
                disabled={busy}
                value={String(state.defaultReminder)}
                onChange={(e) => {
                  const v = e.target.value;
                  const defaultReminder: DefaultReminderSetting =
                    v === "off" ? "off" : (Number(v) as 0 | 5 | 10 | 15 | 30);
                  void handleSaveSettings({
                    defaultReminder,
                    privateTitles: state.privateTitles,
                    alertChannel: state.alertChannel,
                  });
                }}
              >
                <option value="off">Off</option>
                <option value="0">At start</option>
                <option value="5">5 minutes before</option>
                <option value="10">10 minutes before</option>
                <option value="15">15 minutes before</option>
                <option value="30">30 minutes before</option>
              </select>
            </label>

            <label className="sp-field">
              Alert source
              <select
                aria-label="Alert source"
                disabled={busy}
                value={state.alertChannel}
                onChange={(e) => {
                  void handleSaveSettings({
                    defaultReminder: state.defaultReminder,
                    privateTitles: state.privateTitles,
                    alertChannel: e.target.value as AlertChannel,
                  });
                }}
              >
                <option value="google">Google Calendar alerts (avoid duplicates)</option>
                <option value="push">App notifications only</option>
                <option value="both">Both Google and app alerts</option>
              </select>
            </label>

            <label className="sp-dw-check">
              <input
                type="checkbox"
                disabled={busy}
                checked={state.privateTitles}
                onChange={(e) => {
                  void handleSaveSettings({
                    defaultReminder: state.defaultReminder,
                    privateTitles: e.target.checked,
                    alertChannel: state.alertChannel,
                  });
                }}
              />
              <span>Private titles (export as &ldquo;Scheduled block&rdquo;)</span>
            </label>

            <label className="sp-dw-check">
              <input
                type="checkbox"
                disabled={busy}
                checked={keepOnDisconnect}
                onChange={(e) => setKeepOnDisconnect(e.target.checked)}
              />
              <span>Keep already exported events in Google Calendar if disconnected</span>
            </label>

            {error && (
              <p role="alert" className="sp-sync-error">
                {error}
              </p>
            )}

            <div className="sp-actions">
              <button type="button" className="sp-danger mr-auto" disabled={busy} onClick={() => void handleDisconnect()}>
                Disconnect
              </button>
              <button type="button" className="sp-primary" onClick={close}>
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}

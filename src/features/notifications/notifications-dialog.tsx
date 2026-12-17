import { MewCheckins } from "./mew-checkins";
import { useEffect, useRef, useState } from "react";
import { Sheet } from "../goals/goals-dialog";
import {
  createSupabaseWebPushBackend,
  isWebPushFeatureEnabled,
  type DevicePushStatus,
  type WebPushClientBackend,
} from "./web-push";

export type NotificationsDialogProps = {
  close: () => void;
  backend?: WebPushClientBackend;
};

export function NotificationsDialog({ close, backend: providedBackend }: NotificationsDialogProps) {
  const backendRef = useRef<WebPushClientBackend>(providedBackend ?? createSupabaseWebPushBackend());
  const [status, setStatus] = useState<DevicePushStatus | null>(null);
  const [showTitle, setShowTitle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const enabled = isWebPushFeatureEnabled();

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void backendRef.current
      .getDeviceStatus()
      .then((res) => {
        if (!active) return;
        setStatus(res);
        setShowTitle(res.showTitleOnLockScreen);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Could not check device notification status.");
      });
    return () => {
      active = false;
    };
  }, [enabled]);

  if (!enabled) return null;

  const handleEnable = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await backendRef.current.enableOnThisDevice({ showTitleOnLockScreen: showTitle });
      setStatus(next);
      if (next.enabledOnThisDevice) {
        setNotice("Reminders enabled on this device.");
      } else if (next.permission === "denied") {
        setError("Notifications were blocked by the browser. Writing continues normally.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enable notifications on this device.");
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await backendRef.current.disableOnThisDevice("user_disabled");
      setStatus(next);
      setNotice("Notifications disabled on this device.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disable notifications.");
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async () => {
    if (!status?.endpoint) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await backendRef.current.sendTestNotification(status.endpoint);
      setNotice("Test notification sent. OS battery or network settings may briefly delay delivery.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send test notification.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="App notifications" close={close}>
      <div className="sp-reset-dialog">
        {!status ? (
          <p className="sp-sync-meta">Checking device notification support…</p>
        ) : !status.capability.supported ? (
          <>
            {status.capability.reason === "ios_install_required" && (
              <div className="sp-sync-notice">
                <strong>Install on Home Screen first</strong>
                <p>
                  On iPhone and iPad, Web Push notifications require installing Super Productivity first. Tap Share,
                  choose <strong>Add to Home Screen</strong>, then open the installed app and enable reminders here.
                </p>
              </div>
            )}
            {status.capability.reason === "insecure_context" && (
              <p className="sp-sync-meta">
                App notifications require a secure HTTPS connection. Writing and local features stay fully available.
              </p>
            )}
            {status.capability.reason === "unsupported" && (
              <p className="sp-sync-meta">
                This browser does not support background Web Push notifications. You can still write normally or use
                Google Calendar alerts instead.
              </p>
            )}
          </>
        ) : status.permission === "denied" ? (
          <div className="sp-sync-notice" role="status">
            <strong>Notifications are blocked in browser settings</strong>
            <p>
              Permission was denied for this site. To re-enable later, allow notifications for Super Productivity in
              your browser or OS site settings. Your editor and sync continue working normally without notifications.
            </p>
          </div>
        ) : status.enabledOnThisDevice ? (
          <>
            <p className="sp-sync-meta">
              Scheduled block reminders are enabled for <strong>this device</strong>. Delivered via your installed app
              service worker—no Google account required.
            </p>
            <p className="sp-sync-meta">
              Lock-screen privacy: {status.showTitleOnLockScreen ? "Block titles shown" : "Generic text only (private)"}.
              Operating system battery saver or offline conditions may delay delivery.
            </p>
            <MewCheckins />

            <div className="sp-actions">
              <button type="button" disabled={busy} onClick={() => void handleSendTest()}>
                Send test
              </button>
              <button type="button" className="sp-danger" disabled={busy} onClick={() => void handleDisable()}>
                Disable on this device
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="sp-sync-meta">
              Receive scheduled time-block alerts on this device without connecting Google Calendar. Permission is
              requested only when you enable below.
            </p>
            <p className="sp-sync-meta">
              If you also use Google Calendar alerts, choose one alert source in Google Calendar settings to avoid
              duplicate notifications.
            </p>
            <label className="sp-dw-check">
              <input
                type="checkbox"
                checked={showTitle}
                onChange={(e) => setShowTitle(e.target.checked)}
              />
              <span>Show task titles on lock screen (off by default for privacy)</span>
            </label>
            <p className="sp-sync-meta">
              Note: mobile OS battery optimization and network sleep can occasionally delay push notifications.
            </p>
            <div className="sp-actions">
              <button type="button" onClick={close}>
                Not now
              </button>
              <button type="button" className="sp-primary" disabled={busy} onClick={() => void handleEnable()}>
                {busy ? "Enabling…" : "Enable on this device"}
              </button>
            </div>
          </>
        )}

        {notice && <p className="sp-sync-meta">{notice}</p>}
        {error && (
          <p role="alert" className="sp-sync-error">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}

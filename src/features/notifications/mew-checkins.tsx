import { useEffect, useState } from "react";
import { getSupabaseClient } from "../sync/supabase";

export function MewCheckins() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const client = getSupabaseClient();
    if (client)
      void Promise.resolve(client.rpc("sp_mew_checkins", {}))
        .then(({ data, error }) => {
          if (!active) return;
          if (error || typeof data !== "boolean") setError("Couldn’t load Mew check-ins.");
          else setEnabled(data);
        })
        .catch(() => {
          if (active) setError("Couldn’t load Mew check-ins.");
        });
    return () => {
      active = false;
    };
  }, []);
  async function change(next: boolean) {
    const client = getSupabaseClient();
    if (!client || busy) return;
    setBusy(true);
    setError("");
    try {
      const { data, error } = await client.rpc("sp_mew_checkins", { p_enabled: next });
      if (error || data !== next) throw Error();
      setEnabled(data);
    } catch {
      setError("Couldn’t change check-ins. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {enabled !== null && (
        <>
          <label className="sp-dw-check">
            <input type="checkbox" checked={enabled} disabled={busy} onChange={(e) => void change(e.target.checked)} />
            <span>Mew check-ins</span>
          </label>
          <p className="sp-sync-meta">
            One private nudge 10 minutes after a scheduled task ends if it’s still open. Applies to all devices with app
            notifications, separately from start reminders.
          </p>
        </>
      )}
      {error && (
        <p role="status" className="sp-sync-meta">
          {error}
        </p>
      )}
    </>
  );
}

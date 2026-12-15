import { useAtomValue } from "jotai";
import { useEffect, useRef, useState } from "react";
import { XIcon } from "@phosphor-icons/react";
import { getSyncEngine, syncConflictsAtom } from "./engine";
import type { SyncConflict } from "./outbox";
import "./sync.css";

function describeConflict(conflict: SyncConflict): string {
  if (conflict.entityType === "goal") return `Goal · ${conflict.localPayload.name ?? conflict.entityId}`;
  const title =
    String(conflict.localPayload.title ?? "") ||
    String(conflict.localPayload.dateKey ?? "") ||
    String(conflict.remotePayload.title ?? "") ||
    String(conflict.remotePayload.dateKey ?? "") ||
    conflict.entityId;
  const prefix =
    conflict.kind === "date_collision"
      ? "Same-date daily page"
      : conflict.kind === "delete_conflict"
        ? "Edited vs deleted"
        : conflict.entityType === "calendar_block"
          ? "Calendar block"
          : "Document edit";
  return `${prefix} · ${title}`;
}

function previewPayload(conflict: SyncConflict, side: "local" | "remote"): string {
  const payload = side === "local" ? conflict.localPayload : conflict.remotePayload;
  if (payload.deleted) return "(Deleted on another device)";
  if (conflict.entityType === "document") {
    const content = String(payload.content ?? "");
    return content.trim() ? content : "(Empty page)";
  }
  if (conflict.entityType === "calendar_block") {
    return `${String(payload.title ?? "Untitled")} · ${String(payload.date ?? "")} (${String(payload.start ?? 0)}–${String(payload.end ?? 0)})`;
  }
  return JSON.stringify(payload, null, 2);
}

export function ConflictDialog({ close }: { close: () => void }) {
  const conflicts = useAtomValue(syncConflictsAtom);
  const [busyId, setBusyId] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  useEffect(() => {
    if (conflicts.length === 0) close();
  }, [conflicts.length, close]);

  const resolve = async (id: string, choice: "keep_local" | "use_cloud" | "keep_both" | "merge") => {
    setBusyId(id);
    try {
      await getSyncEngine().resolveConflict(id, choice);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <dialog ref={ref} className="sp-dialog" aria-labelledby="sp-conflicts-title" onCancel={close}>
      <header>
        <h2 id="sp-conflicts-title">Resolve sync conflicts</h2>
        <button type="button" aria-label="Close" onClick={close}>
          <XIcon />
        </button>
      </header>
      <p className="sp-sync-meta">
        Both versions were kept safely. Choose how to resolve each change.
      </p>
      <div className="sp-conflict-list">
        {conflicts.map((conflict) => {
          const isDoc = conflict.entityType === "document";
          const disabled = busyId === conflict.id;
          return (
            <article key={conflict.id} className="sp-conflict-card">
              <h3>{describeConflict(conflict)}</h3>
              <div className="sp-conflict-grid">
                <div className="sp-conflict-pane">
                  <strong>This device</strong>
                  <pre>{previewPayload(conflict, "local")}</pre>
                </div>
                <div className="sp-conflict-pane">
                  <strong>Cloud version</strong>
                  <pre>{previewPayload(conflict, "remote")}</pre>
                </div>
              </div>
              <div className="sp-conflict-actions">
                <button type="button" disabled={disabled} onClick={() => void resolve(conflict.id, "keep_local")}>
                  Keep mine
                </button>
                <button type="button" disabled={disabled} onClick={() => void resolve(conflict.id, "use_cloud")}>
                  Use cloud version
                </button>
                {isDoc && conflict.kind !== "delete_conflict" && (
                  <>
                    <button type="button" disabled={disabled} onClick={() => void resolve(conflict.id, "keep_both")}>
                      Keep both
                    </button>
                    <button type="button" disabled={disabled} onClick={() => void resolve(conflict.id, "merge")}>
                      Merge
                    </button>
                  </>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </dialog>
  );
}

export type SyncEntityType =
  | "profile"
  | "document"
  | "document_order"
  | "goal_category"
  | "goal"
  | "goal_entry"
  | "calendar_block"
  | "snapshot"
  | "completed_task"
  | "historical_activity";

export type LocalChangeEvent = {
  entityType: SyncEntityType;
  entityId: string;
  action: "upsert" | "delete";
  payload: Record<string, unknown>;
  /** Document version UUID or durable mutation token from IndexedDB persistence. */
  localVersion?: string;
  /** Monotonic durable mutation generation committed inside IndexedDB. */
  localGeneration?: number;
  /** When true, indicates interactive document typing that should debounce network push. */
  debounced?: boolean;
};

type Listener = (event: LocalChangeEvent) => void;

const listeners = new Set<Listener>();
let suppressDepth = 0;

export function isApplyingRemoteSync(): boolean {
  return suppressDepth > 0;
}

export async function runWithoutSyncEcho<T>(fn: () => Promise<T> | T): Promise<T> {
  suppressDepth++;
  try {
    return await fn();
  } finally {
    suppressDepth--;
  }
}

export function onLocalSyncChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyLocalSyncChange(event: LocalChangeEvent): void {
  if (suppressDepth > 0) return;
  for (const listener of listeners) {
    listener(event);
  }
}

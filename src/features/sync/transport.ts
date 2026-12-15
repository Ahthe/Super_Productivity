import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { SyncEntityType } from "./events";
import type { OutboxOperation } from "./outbox";

export type PushOperationResult = {
  operationId: string;
  entityType: SyncEntityType;
  entityId: string;
  status: "applied" | "conflict" | "rejected";
  revision?: number;
  deduplicated?: boolean;
  conflictKind?: "edit_conflict" | "date_collision" | "delete_conflict";
  remoteRevision?: number;
  remotePayload?: Record<string, unknown>;
  reason?: string;
};

export type PushBatchResponse = {
  serverTime: string;
  latestSeq: number;
  results: PushOperationResult[];
};

export type PullChangeItem = {
  seq: number;
  entityType: SyncEntityType;
  entityId: string;
  action: "upsert" | "delete";
  revision: number;
  payload: Record<string, unknown> | null;
  operationId?: string;
  deviceId?: string;
  createdAt: string;
};

export type PullChangesResponse = {
  changes: PullChangeItem[];
  nextSeq: number;
  hasMore: boolean;
  latestSeq: number;
  serverTime: string;
};

export type BootstrapResponse = {
  profile: {
    email?: string;
    timezone?: string;
    startedDate?: string;
    singleContent?: string;
    activeDocumentId?: string;
    preferences?: Record<string, unknown>;
    revision?: number;
  } | null;
  documents: Record<string, unknown>[];
  documentOrder: string[];
  goalCategories: Record<string, unknown>[];
  goals: Record<string, unknown>[];
  goalEntries: Record<string, unknown>[];
  calendarBlocks: Record<string, unknown>[];
  snapshots: Record<string, unknown>[];
  completedTasks: Record<string, unknown>[];
  historicalActivity?: Record<string, unknown>[];
  revisions: Record<string, number>;
  tombstones: Record<string, number>;
  latestSeq: number;
  serverTime: string;
};

export class SyncAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncAuthError";
  }
}

export type SyncTransport = {
  pushBatch(deviceId: string, operations: OutboxOperation[]): Promise<PushBatchResponse>;
  pullChanges(afterSeq: number, limit?: number): Promise<PullChangesResponse>;
  bootstrap(): Promise<BootstrapResponse>;
  subscribe(ownerId: string, onRemoteChange: (deviceId?: string) => void): () => void;
};

function isAuthError(error: { message?: string; code?: string; status?: number } | null): boolean {
  if (!error) return false;
  if (error.status === 401 || error.status === 403) return true;
  if (error.code === "42501" || error.code === "PGRST301" || error.code === "PGRST302") return true;
  const msg = (error.message ?? "").toLowerCase();
  return (
    msg.includes("jwt") ||
    msg.includes("token") ||
    msg.includes("authentication required") ||
    msg.includes("unauthorized") ||
    msg.includes("not authenticated")
  );
}

export function createSupabaseTransport(client: SupabaseClient): SyncTransport {
  return {
    async pushBatch(deviceId, operations) {
      const payload = operations.map((op) => ({
        operationId: op.operationId,
        entityType: op.entityType,
        entityId: op.entityId,
        action: op.action,
        baseRevision: op.baseRevision,
        payload: op.payload,
      }));
      const { data, error } = await client.rpc("sync_push_batch", {
        p_device_id: deviceId,
        p_operations: payload,
      });
      if (error) {
        if (isAuthError(error)) throw new SyncAuthError(error.message);
        throw new Error(error.message);
      }
      return data as PushBatchResponse;
    },

    async pullChanges(afterSeq, limit = 100) {
      const { data, error } = await client.rpc("sync_pull_changes", {
        p_after_seq: afterSeq,
        p_limit: limit,
      });
      if (error) {
        if (isAuthError(error)) throw new SyncAuthError(error.message);
        throw new Error(error.message);
      }
      return data as PullChangesResponse;
    },

    async bootstrap() {
      const { data, error } = await client.rpc("sync_bootstrap");
      if (error) {
        if (isAuthError(error)) throw new SyncAuthError(error.message);
        throw new Error(error.message);
      }
      return data as BootstrapResponse;
    },

    subscribe(ownerId, onRemoteChange) {
      let channel: RealtimeChannel | null = null;
      try {
        channel = client
          .channel(`sp-sync-${ownerId}`)
          .on(
            "postgres_changes",
            {
              event: "INSERT",
              schema: "public",
              table: "sync_changes",
              filter: `owner_id=eq.${ownerId}`,
            },
            (payload) => {
              const record = payload.new as { device_id?: string } | null;
              onRemoteChange(record?.device_id);
            },
          )
          .subscribe();
      } catch {
        // Fallback incremental polling handles delivery if Realtime fails to open.
      }
      return () => {
        if (channel) {
          void client.removeChannel(channel);
          channel = null;
        }
      };
    },
  };
}

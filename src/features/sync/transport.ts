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
  workspaceGeneration?: number;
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
  workspaceGeneration?: number;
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
  supportsCategoryColors?: boolean;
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
  workspaceGeneration?: number;
  serverTime: string;
};

export class SyncAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncAuthError";
  }
}

export class SyncGenerationMismatchError extends Error {
  public readonly serverGeneration?: number;
  constructor(message: string, serverGeneration?: number) {
    super(message);
    this.name = "SyncGenerationMismatchError";
    this.serverGeneration = serverGeneration;
  }
}

function parseGenerationMismatch(error: { message?: string } | null): SyncGenerationMismatchError | null {
  const msg = error?.message ?? "";
  if (!/generation_mismatch/i.test(msg)) return null;
  const m = /server=(\d+)/i.exec(msg);
  const serverGen = m ? Number.parseInt(m[1], 10) : undefined;
  return new SyncGenerationMismatchError(msg, Number.isInteger(serverGen) ? serverGen : undefined);
}

export type RealtimeChannelStatus = "SUBSCRIBED" | "CLOSED" | "CHANNEL_ERROR" | "TIMED_OUT";

export type SyncTransport = {
  pushBatch(
    deviceId: string,
    operations: OutboxOperation[],
    expectedGeneration?: number,
  ): Promise<PushBatchResponse>;
  pullChanges(afterSeq: number, limit?: number): Promise<PullChangesResponse>;
  bootstrap(): Promise<BootstrapResponse>;
  subscribe(
    ownerId: string,
    onRemoteChange: (deviceId?: string) => void,
    onStatusChange?: (status: RealtimeChannelStatus) => void,
  ): () => void;
  refreshSession?: () => Promise<boolean>;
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

const DEFAULT_RPC_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: PromiseLike<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      timer = null;
      reject(new Error(`${label} timed out. Will retry automatically.`));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function createSupabaseTransport(client: SupabaseClient, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): SyncTransport {
  return {
    async pushBatch(deviceId, operations, expectedGeneration) {
      const payload = operations.map((op) => ({
        operationId: op.operationId,
        entityType: op.entityType,
        entityId: op.entityId,
        action: op.action,
        baseRevision: op.baseRevision,
        payload: op.payload,
      }));
      const rpcParams: Record<string, unknown> = {
        p_device_id: deviceId,
        p_operations: payload,
      };
      if (typeof expectedGeneration === "number" && Number.isInteger(expectedGeneration) && expectedGeneration >= 1) {
        rpcParams.p_expected_generation = expectedGeneration;
      }
      const { data, error } = await withTimeout(
        client.rpc("sync_push_batch", rpcParams),
        timeoutMs,
        "Sync upload",
      );
      if (error) {
        const genErr = parseGenerationMismatch(error);
        if (genErr) throw genErr;
        if (isAuthError(error)) throw new SyncAuthError(error.message);
        throw new Error(error.message);
      }
      return data as PushBatchResponse;
    },

    async pullChanges(afterSeq, limit = 100) {
      const { data, error } = await withTimeout(
        client.rpc("sync_pull_changes", {
          p_after_seq: afterSeq,
          p_limit: limit,
        }),
        timeoutMs,
        "Sync pull",
      );
      if (error) {
        if (isAuthError(error)) throw new SyncAuthError(error.message);
        throw new Error(error.message);
      }
      return data as PullChangesResponse;
    },

    async bootstrap() {
      const { data, error } = await withTimeout(client.rpc("sync_bootstrap"), timeoutMs, "Workspace load");
      if (error) {
        if (isAuthError(error)) throw new SyncAuthError(error.message);
        throw new Error(error.message);
      }
      return data as BootstrapResponse;
    },

    async refreshSession() {
      try {
        const { data, error } = await withTimeout(client.auth.refreshSession(), timeoutMs, "Session refresh");
        return !error && Boolean(data.session?.access_token);
      } catch {
        return false;
      }
    },

    subscribe(ownerId, onRemoteChange, onStatusChange) {
      let channel: RealtimeChannel | null = null;
      try {
        channel = client
          .channel(`sp-sync-${ownerId}-${crypto.randomUUID().slice(0, 8)}`)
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
          .subscribe((status) => {
            if (
              status === "SUBSCRIBED" ||
              status === "CLOSED" ||
              status === "CHANNEL_ERROR" ||
              status === "TIMED_OUT"
            ) {
              onStatusChange?.(status);
            }
          });
      } catch {
        onStatusChange?.("CHANNEL_ERROR");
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

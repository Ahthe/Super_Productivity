import type { CanonicalScheduleBlock } from "../calendar/canonical-schedule";
import type { AlertChannel } from "../calendar/google-calendar";

export const PUSH_EXPIRY_GRACE_MS = 15 * 60_000; // Expire reminders more than 15 minutes past block start

export type PushSubscriptionRecord = {
  id: string;
  ownerId: string;
  deviceId: string;
  endpoint: string;
  p256dh: string;
  authSecret: string;
  showTitleOnLockScreen: boolean;
  active: boolean;
  workspaceGeneration: number;
};

export type PushReminderJob = {
  id: string;
  ownerId: string;
  workspaceGeneration: number;
  blockId: string;
  blockRevision: number;
  remindAtMs: number;
  startAtMs: number;
  date: string;
  title: string;
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  authSecret: string;
  showTitleOnLockScreen: boolean;
  subscriptionActive: boolean;
  currentGeneration: number;
};

export type PushNotificationPayload = {
  title: string;
  body: string;
  tag: string;
  ownerId: string;
  date: string;
  blockId: string;
};

export function pushJobDedupeKey(job: {
  ownerId: string;
  workspaceGeneration: number;
  blockId: string;
  blockRevision: number;
  remindAtMs: number;
  subscriptionId: string;
}): string {
  return `${job.ownerId}:${job.workspaceGeneration}:${job.blockId}:${job.blockRevision}:${job.remindAtMs}:${job.subscriptionId}`;
}

/**
 * Builds privacy-safe lock-screen Web Push payload.
 * Never includes private task titles on lock screens unless `showTitleOnLockScreen` is explicitly true.
 */
export function buildPushNotificationPayload(job: {
  ownerId: string;
  blockId: string;
  date: string;
  title: string;
  remindAtMs: number;
  startAtMs: number;
  showTitleOnLockScreen: boolean;
}): PushNotificationPayload {
  const leadMinutes = Math.max(0, Math.round((job.startAtMs - job.remindAtMs) / 60_000));
  const timingText = leadMinutes === 0 ? "Starting now" : `Starting in ${leadMinutes} min`;
  const safeBody = job.showTitleOnLockScreen && job.title.trim() ? `${job.title.trim()} · ${timingText}` : `Scheduled block · ${timingText}`;
  return {
    title: "Super Productivity",
    body: safeBody,
    tag: `sp-rem:${job.blockId}:${job.remindAtMs}`,
    ownerId: job.ownerId,
    date: job.date,
    blockId: job.blockId,
  };
}

/**
 * Plans durable server-side Web Push reminders from canonical scheduled blocks.
 * Respects `alertChannel` (Google-only suppresses Web Push to avoid duplicate alerts).
 */
export function planPushRemindersForBlocks(input: {
  blocks: CanonicalScheduleBlock[];
  blockRevisions: Record<string, number>;
  alertChannel: AlertChannel;
  nowMs?: number;
}): Array<{
  blockId: string;
  blockRevision: number;
  date: string;
  title: string;
  startAtMs: number;
  remindAtMs?: number;
  cancelled: boolean;
}> {
  const nowMs = input.nowMs ?? Date.now();
  const pushEnabledForChannel = input.alertChannel === "push" || input.alertChannel === "both";

  return input.blocks.map((block) => {
    const rev = input.blockRevisions[block.blockId] ?? 1;
    if (!pushEnabledForChannel || block.cancelled || block.effectiveReminderMinutes === null) {
      return {
        blockId: block.blockId,
        blockRevision: rev,
        date: block.date,
        title: block.exportTitle,
        startAtMs: block.startAtMs,
        cancelled: true,
      };
    }

    const remindAtMs = block.startAtMs - block.effectiveReminderMinutes * 60_000;
    const expired = block.startAtMs + PUSH_EXPIRY_GRACE_MS <= nowMs;
    return {
      blockId: block.blockId,
      blockRevision: rev,
      date: block.date,
      title: block.exportTitle,
      startAtMs: block.startAtMs,
      remindAtMs,
      cancelled: expired,
    };
  });
}

export interface WebPushSender {
  send(
    subscription: { endpoint: string; p256dh: string; authSecret: string },
    payload: PushNotificationPayload,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
}

export interface PushDispatchStore {
  getLatestBlockState(
    ownerId: string,
    blockId: string,
  ): Promise<{ exists: boolean; cancelled: boolean; revision: number } | null>;
  completeJob(args: {
    jobId: string;
    status: "delivered" | "expired" | "cancelled" | "failed";
    error?: string;
    retireSubscription?: boolean;
  }): Promise<void>;
}

/**
 * Server-side Web Push dispatcher:
 * - Deduplicates jobs by canonical composite key
 * - Rechecks workspace generation, subscription active state, block existence/completion/revision,
 *   and delivery expiry window BEFORE calling push service
 * - Retires 404/410 invalid subscriptions automatically
 * - Avoids sensitive lock-screen text by default
 */
export async function dispatchDuePushJobs(
  jobs: PushReminderJob[],
  store: PushDispatchStore,
  sender: WebPushSender,
  nowMs = Date.now(),
): Promise<{ delivered: number; expired: number; cancelled: number; retired: number; failed: number }> {
  let delivered = 0;
  let expired = 0;
  let cancelled = 0;
  let retired = 0;
  let failed = 0;

  const seenKeys = new Set<string>();

  for (const job of jobs) {
    const key = pushJobDedupeKey(job);
    if (seenKeys.has(key)) {
      await store.completeJob({ jobId: job.id, status: "cancelled", error: "duplicate_in_batch" });
      cancelled++;
      continue;
    }
    seenKeys.add(key);

    if (!job.subscriptionActive) {
      await store.completeJob({ jobId: job.id, status: "cancelled", error: "subscription_inactive" });
      cancelled++;
      continue;
    }

    if (job.workspaceGeneration !== job.currentGeneration) {
      await store.completeJob({ jobId: job.id, status: "expired", error: "workspace_reset" });
      expired++;
      continue;
    }

    if (nowMs > job.startAtMs + PUSH_EXPIRY_GRACE_MS) {
      await store.completeJob({ jobId: job.id, status: "expired", error: "delivery_window_elapsed" });
      expired++;
      continue;
    }

    const latest = await store.getLatestBlockState(job.ownerId, job.blockId);
    if (!latest?.exists || latest.cancelled || latest.revision > job.blockRevision) {
      await store.completeJob({ jobId: job.id, status: "cancelled", error: "block_changed_or_completed" });
      cancelled++;
      continue;
    }

    const payload = buildPushNotificationPayload(job);
    const result = await sender.send(
      { endpoint: job.endpoint, p256dh: job.p256dh, authSecret: job.authSecret },
      payload,
    );

    if (result.ok) {
      await store.completeJob({ jobId: job.id, status: "delivered" });
      delivered++;
    } else if (result.status === 404 || result.status === 410) {
      await store.completeJob({
        jobId: job.id,
        status: "cancelled",
        error: `HTTP ${result.status}: ${result.error}`,
        retireSubscription: true,
      });
      retired++;
    } else {
      await store.completeJob({
        jobId: job.id,
        status: "failed",
        error: `HTTP ${result.status}: ${result.error}`,
      });
      failed++;
    }
  }

  return { delivered, expired, cancelled, retired, failed };
}

/**
 * Verifies deep-link ownership before opening Calendar to a clicked notification's block.
 * Prevents cross-account block navigation after logout or account switch.
 */
export function resolveVerifiedNotificationDeepLink(
  input: { ownerId?: string | null; date?: string | null; blockId?: string | null },
  currentAuthUserId: string | null,
  currentScopeAccountId: string | null,
): { date: string; blockId: string } | null {
  if (!input.ownerId || !input.date || !input.blockId) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return null;
  if (!currentAuthUserId || !currentScopeAccountId) return null;
  if (input.ownerId !== currentAuthUserId || input.ownerId !== currentScopeAccountId) return null;
  return { date: input.date, blockId: input.blockId };
}

import { afterEach, describe, expect, it } from "vitest";
import type { Document } from "../../utils/atoms/multi-document";
import { reconcileCanonicalSchedule } from "../calendar/canonical-schedule";
import {
  buildPushNotificationPayload,
  dispatchDuePushJobs,
  planPushRemindersForBlocks,
  PUSH_EXPIRY_GRACE_MS,
  resolveVerifiedNotificationDeepLink,
  type PushDispatchStore,
  type PushNotificationPayload,
  type PushReminderJob,
  type WebPushSender,
} from "./push-scheduler";
import {
  detectIosNeedsHomeScreenInstall,
  detectPushCapability,
  isWebPushFeatureEnabled,
  setWebPushFeatureOverrideForTests,
} from "./web-push";

describe("Phase 10B — Installed app Web Push reminders (without Google)", () => {
  afterEach(() => {
    setWebPushFeatureOverrideForTests(null);
  });

  it("stays disabled by default in production and accurately detects iOS Home Screen install, HTTPS, and unsupported browsers", () => {
    expect(isWebPushFeatureEnabled()).toBe(false);

    expect(
      detectIosNeedsHomeScreenInstall({
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        standalone: false,
      }),
    ).toBe(true);

    expect(
      detectPushCapability({
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        standalone: false,
        isSecureContext: true,
        hasServiceWorker: true,
        hasPushManager: true,
        hasNotification: true,
      }),
    ).toEqual({ supported: false, reason: "ios_install_required" });

    expect(
      detectPushCapability({
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        standalone: true,
        isSecureContext: true,
        hasServiceWorker: true,
        hasPushManager: true,
        hasNotification: true,
      }),
    ).toEqual({ supported: true, reason: "ready" });

    expect(
      detectPushCapability({
        userAgent: "Mozilla/5.0 Chrome/130",
        isSecureContext: false,
        hasServiceWorker: true,
        hasPushManager: true,
        hasNotification: true,
      }),
    ).toEqual({ supported: false, reason: "insecure_context" });

    expect(
      detectPushCapability({
        userAgent: "Mozilla/5.0 Chrome/130",
        isSecureContext: true,
        hasServiceWorker: true,
        hasPushManager: false,
        hasNotification: true,
      }),
    ).toEqual({ supported: false, reason: "unsupported" });
  });

  it("uses privacy-safe lock-screen text by default, avoids duplicate Google+Push alerts, preserves DST instants, and suppresses stale/duplicate/completed/reset deliveries", async () => {
    const ownerId = "acct-A";
    const startAtMs = Date.parse("2026-11-01T05:30:00Z"); // DST fall-back night exact UTC instant
    const endAtMs = Date.parse("2026-11-01T06:30:00Z");

    const page: Document = {
      id: "daily-dst",
      dateKey: "2026-11-01",
      content: "- [ ] Private therapy @1:30am - @2:30am",
      lastModified: 1000,
      tasks: [{ id: "t-dst", title: "Private therapy @1:30am - @2:30am", checked: false, from: 0 }],
      scheduleInstants: {
        "t-dst": { startAt: startAtMs, endAt: endAtMs, zone: "America/New_York" },
      },
    };

    const canonical = reconcileCanonicalSchedule({
      ownerId,
      pages: [page],
      manualBlocks: [],
      defaultReminder: 10,
      privateTitles: false,
    });

    // When alertChannel === "google", Web Push jobs are cancelled to prevent duplicate alerts!
    const googleOnlyPlan = planPushRemindersForBlocks({
      blocks: canonical,
      blockRevisions: { "paper:t-dst": 1 },
      alertChannel: "google",
      nowMs: startAtMs - 3_600_000,
    });
    expect(googleOnlyPlan[0].cancelled).toBe(true);

    // When alertChannel === "push", exact DST-aware remindAtMs is scheduled
    const pushPlan = planPushRemindersForBlocks({
      blocks: canonical,
      blockRevisions: { "paper:t-dst": 1 },
      alertChannel: "push",
      nowMs: startAtMs - 3_600_000,
    });
    expect(pushPlan[0].cancelled).toBe(false);
    expect(pushPlan[0].remindAtMs).toBe(startAtMs - 10 * 60_000);

    // Privacy-safe default lock-screen body hides sensitive task title!
    const defaultPayload = buildPushNotificationPayload({
      ownerId,
      blockId: "paper:t-dst",
      date: "2026-11-01",
      title: "Private therapy",
      remindAtMs: startAtMs - 10 * 60_000,
      startAtMs,
      showTitleOnLockScreen: false,
    });
    expect(defaultPayload.body).toBe("Scheduled block · Starting in 10 min");
    expect(defaultPayload.body).not.toContain("therapy");

    // Server dispatch across 2 devices, duplicate job, expired job, completed/moved block, reset generation, and 410 Gone retirement
    const sent: Array<{ endpoint: string; payload: PushNotificationPayload }> = [];
    const completed: Array<{ jobId: string; status: string; error?: string; retireSubscription?: boolean }> = [];

    const sender: WebPushSender = {
      async send(sub, payload) {
        if (sub.endpoint.includes("gone-device")) {
          return { ok: false, status: 410, error: "Subscription expired" };
        }
        sent.push({ endpoint: sub.endpoint, payload });
        return { ok: true };
      },
    };

    const blockStates = new Map<string, { exists: boolean; cancelled: boolean; revision: number }>([
      ["paper:t-dst", { exists: true, cancelled: false, revision: 1 }],
      ["paper:moved", { exists: true, cancelled: false, revision: 2 }], // rev 1 job is stale!
      ["paper:done", { exists: true, cancelled: true, revision: 1 }], // completed early!
    ]);

    const store: PushDispatchStore = {
      async getLatestBlockState(_owner, blockId) {
        return blockStates.get(blockId) ?? null;
      },
      async completeJob(args) {
        completed.push(args);
      },
    };

    const baseJob: PushReminderJob = {
      id: "j-dev1",
      ownerId,
      workspaceGeneration: 1,
      blockId: "paper:t-dst",
      blockRevision: 1,
      remindAtMs: startAtMs - 10 * 60_000,
      startAtMs,
      date: "2026-11-01",
      title: "Private therapy",
      subscriptionId: "sub-phone",
      endpoint: "https://push.example/phone",
      p256dh: "p256-1",
      authSecret: "auth-1",
      showTitleOnLockScreen: false,
      subscriptionActive: true,
      currentGeneration: 1,
    };

    const summary = await dispatchDuePushJobs(
      [
        baseJob, // 1. Phone receives delivery (privacy-safe)
        { ...baseJob, id: "j-dev1-dup" }, // 2. Exact duplicate suppressed!
        { ...baseJob, id: "j-dev2", subscriptionId: "sub-laptop", endpoint: "https://push.example/laptop" }, // 3. Second device delivers!
        { ...baseJob, id: "j-gone", subscriptionId: "sub-old", endpoint: "https://push.example/gone-device" }, // 4. 410 Gone retires subscription!
        { ...baseJob, id: "j-moved", blockId: "paper:moved", blockRevision: 1 }, // 5. Stale revision cancelled!
        { ...baseJob, id: "j-done", blockId: "paper:done", blockRevision: 1 }, // 6. Completed early cancelled!
        { ...baseJob, id: "j-reset", subscriptionId: "sub-reset", workspaceGeneration: 1, currentGeneration: 2 }, // 7. Post-reset expired!
        { ...baseJob, id: "j-late", subscriptionId: "sub-late", startAtMs: startAtMs - PUSH_EXPIRY_GRACE_MS - 15 * 60_000, remindAtMs: startAtMs - 999_000 }, // 8. Expired window!
      ],
      store,
      sender,
      startAtMs - 9 * 60_000,
    );

    expect(summary).toEqual({ delivered: 2, expired: 2, cancelled: 3, retired: 1, failed: 0 });
    expect(sent.map((s) => s.endpoint)).toEqual(["https://push.example/phone", "https://push.example/laptop"]);
    expect(sent[0].payload.body).toBe("Scheduled block · Starting in 10 min");
    expect(completed.find((c) => c.jobId === "j-gone")?.retireSubscription).toBe(true);
  });

  it("verifies account ownership on notification click before opening Calendar block", () => {
    // Matching signed-in account & workspace -> allowed
    expect(
      resolveVerifiedNotificationDeepLink(
        { ownerId: "acct-A", date: "2026-12-20", blockId: "paper:task-walk" },
        "acct-A",
        "acct-A",
      ),
    ).toEqual({ date: "2026-12-20", blockId: "paper:task-walk" });

    // Signed out (guest) or different account -> strictly blocked!
    expect(
      resolveVerifiedNotificationDeepLink(
        { ownerId: "acct-A", date: "2026-12-20", blockId: "paper:task-walk" },
        null,
        null,
      ),
    ).toBeNull();

    expect(
      resolveVerifiedNotificationDeepLink(
        { ownerId: "acct-A", date: "2026-12-20", blockId: "paper:task-walk" },
        "acct-B",
        "acct-B",
      ),
    ).toBeNull();
  });
});

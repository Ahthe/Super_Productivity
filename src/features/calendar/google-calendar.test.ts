import { afterEach, describe, expect, it } from "vitest";
import type { Document } from "../../utils/atoms/multi-document";
import {
  countFutureExportableEvents,
  reconcileCanonicalSchedule,
  type CanonicalScheduleBlock,
} from "./canonical-schedule";
import {
  isGoogleCalendarFeatureEnabled,
  setGoogleCalendarFeatureOverrideForTests,
} from "./google-calendar";
import {
  buildGoogleEventPayload,
  generatePkcePair,
  GOOGLE_CALENDAR_SCOPE,
  GoogleProviderError,
  isAllowedOAuthCallback,
  processGoogleCalendarJobs,
  type GoogleCalendarEventPayload,
  type GoogleCalendarProvider,
  type GoogleEventLink,
  type GoogleSyncJob,
  type GoogleSyncWorkerStore,
} from "./google-sync-core";
import type { Block } from "./timeline";

class MockGoogleCalendarProvider implements GoogleCalendarProvider {
  readonly events = new Map<string, GoogleCalendarEventPayload & { id: string; calendarId: string }>();
  insertCalls = 0;
  patchCalls = 0;
  deleteCalls = 0;
  failNextInsertAmbiguously = false;
  failNextWith401 = false;
  failNextWith429 = false;
  private seq = 0;

  async findEventByBlockId(calendarId: string, blockId: string): Promise<{ id: string } | null> {
    for (const ev of this.events.values()) {
      if (ev.calendarId === calendarId && ev.extendedProperties.private.spBlockId === blockId) {
        return { id: ev.id };
      }
    }
    return null;
  }

  async insertEvent(calendarId: string, payload: GoogleCalendarEventPayload): Promise<{ id: string }> {
    this.insertCalls++;
    if (this.failNextWith401) {
      this.failNextWith401 = false;
      throw new GoogleProviderError("invalid_grant", 401, "invalid_grant");
    }
    if (this.failNextWith429) {
      this.failNextWith429 = false;
      throw new GoogleProviderError("Rate limited", 429, "rateLimitExceeded");
    }
    const id = `gcal-ev-${++this.seq}`;
    this.events.set(id, { ...payload, id, calendarId });
    if (this.failNextInsertAmbiguously) {
      // Simulate Google committing the event, then network dropping before HTTP 200 reaches our worker!
      this.failNextInsertAmbiguously = false;
      throw new GoogleProviderError("Gateway timeout after insert", 504);
    }
    return { id };
  }

  async patchEvent(calendarId: string, eventId: string, payload: GoogleCalendarEventPayload): Promise<{ id: string }> {
    this.patchCalls++;
    if (this.failNextWith401) {
      this.failNextWith401 = false;
      throw new GoogleProviderError("invalid_grant", 401, "invalid_grant");
    }
    const existing = this.events.get(eventId);
    if (!existing || existing.calendarId !== calendarId) {
      throw new GoogleProviderError("Not found", 404);
    }
    this.events.set(eventId, { ...payload, id: eventId, calendarId });
    return { id: eventId };
  }

  async deleteEvent(calendarId: string, eventId: string): Promise<void> {
    this.deleteCalls++;
    const existing = this.events.get(eventId);
    if (!existing || existing.calendarId !== calendarId) {
      throw new GoogleProviderError("Not found", 404);
    }
    this.events.delete(eventId);
  }
}

function createMemoryWorkerStore(ownerId: string, calendarId = "cal-sp-secondary") {
  const state = {
    status: "connected" as "connected" | "disconnected" | "reconnect_required",
    googleCalendarId: calendarId as string | null,
    workspaceGeneration: 1,
    latestRevisions: new Map<string, number>(),
    links: new Map<string, GoogleEventLink>(),
    doneJobs: [] as string[],
    staleJobs: [] as Array<{ id: string; reason: string }>,
    retriedJobs: [] as Array<{ id: string; nextRetryMs: number; error: string }>,
  };

  const store: GoogleSyncWorkerStore = {
    async getConnection(id) {
      if (id !== ownerId) return null;
      return {
        status: state.status,
        googleCalendarId: state.googleCalendarId,
        workspaceGeneration: state.workspaceGeneration,
      };
    },
    async getLatestBlockRevision(_owner, blockId) {
      return state.latestRevisions.get(blockId) ?? null;
    },
    async getEventLink(_owner, blockId) {
      return state.links.get(blockId) ?? null;
    },
    async saveEventLink(link) {
      state.links.set(link.blockId, link);
    },
    async markJobDone(id) {
      state.doneJobs.push(id);
    },
    async markJobStale(id, reason) {
      state.staleJobs.push({ id, reason });
    },
    async markJobRetry(id, nextRetryMs, error) {
      state.retriedJobs.push({ id, nextRetryMs, error });
    },
    async markReconnectRequired() {
      state.status = "reconnect_required";
    },
  };
  return { state, store };
}

describe("Phase 10A — Google Calendar one-way mirroring, reminders & security", () => {
  afterEach(() => {
    setGoogleCalendarFeatureOverrideForTests(null);
  });

  it("stays disabled by default in production, enforces calendar.app.created scope, PKCE S256, and exact callback allowlist", async () => {
    expect(isGoogleCalendarFeatureEnabled()).toBe(false);
    expect(GOOGLE_CALENDAR_SCOPE).toBe("https://www.googleapis.com/auth/calendar.app.created");

    const pkce = await generatePkcePair();
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge).not.toBe(pkce.codeVerifier);

    const allowlist = ["https://super-productivity-sigma.vercel.app/auth/google-calendar/callback"];
    expect(isAllowedOAuthCallback("https://super-productivity-sigma.vercel.app/auth/google-calendar/callback", allowlist)).toBe(true);
    expect(isAllowedOAuthCallback("https://evil.example/auth/google-calendar/callback", allowlist)).toBe(false);
    expect(isAllowedOAuthCallback("http://super-productivity-sigma.vercel.app/auth/google-calendar/callback", allowlist)).toBe(false);
  });

  it("ACCEPTANCE CASE: Walk @6am - @7am -> single 6-7 event -> move to 7-8 replaces alert cleanly -> early complete cancels -> undo restores once", async () => {
    const ownerId = "acct-A";
    const provider = new MockGoogleCalendarProvider();
    // Pre-populate an UNRELATED event in the same calendar to prove we NEVER touch it
    provider.events.set("unrelated-1", {
      id: "unrelated-1",
      calendarId: "cal-sp-secondary",
      summary: "Unrelated User Event",
      start: { dateTime: "2026-12-20T09:00:00.000Z", timeZone: "UTC" },
      end: { dateTime: "2026-12-20T10:00:00.000Z", timeZone: "UTC" },
      reminders: { useDefault: false, overrides: [] },
      extendedProperties: { private: { spManaged: "1", spBlockId: "someone-else", spRevision: "1", spGeneration: "1" } },
    });

    const { state, store } = createMemoryWorkerStore(ownerId);

    // 1. User types "Walk @6am - @7am" on dated page 2026-12-20 (plus an unscheduled task that must be ignored)
    const pageV1: Document = {
      id: "daily-2026-12-20",
      dateKey: "2026-12-20",
      content: "- [ ] Walk @6am - @7am\n- [ ] Unscheduled groceries\nPrivate diary note body that must NEVER be exported!",
      lastModified: 1000,
      tasks: [
        { id: "task-walk", title: "Walk @6am - @7am", checked: false, from: 0 },
        { id: "task-unsched", title: "Unscheduled groceries", checked: false, from: 23 },
      ],
      scheduleInstants: {
        "task-walk": {
          startAt: Date.parse("2026-12-20T06:00:00Z"),
          endAt: Date.parse("2026-12-20T07:00:00Z"),
          zone: "America/New_York",
        },
      },
    };

    const schedule1 = reconcileCanonicalSchedule({
      ownerId,
      pages: [pageV1],
      manualBlocks: [],
      defaultReminder: 0, // At start!
      privateTitles: false,
    });
    expect(schedule1).toHaveLength(1);
    expect(schedule1[0].blockId).toBe("paper:task-walk");
    expect(schedule1[0].exportTitle).toBe("Walk");
    expect(schedule1[0].effectiveReminderMinutes).toBe(0);
    expect(countFutureExportableEvents(schedule1, Date.parse("2026-12-19T00:00:00Z"))).toBe(1);

    state.latestRevisions.set("paper:task-walk", 1);
    await processGoogleCalendarJobs(
      [
        {
          id: "job-1",
          ownerId,
          workspaceGeneration: 1,
          blockId: "paper:task-walk",
          blockRevision: 1,
          action: "upsert",
          block: schedule1[0],
          attempts: 0,
          createdAtMs: 1000,
        },
      ],
      store,
      provider,
    );

    expect(provider.insertCalls).toBe(1);
    const createdEventId = state.links.get("paper:task-walk")?.googleEventId ?? "";
    expect(createdEventId).not.toBe("");
    const ev1 = provider.events.get(createdEventId);
    expect(ev1?.summary).toBe("Walk");
    expect(ev1?.start.dateTime).toBe("2026-12-20T06:00:00.000Z");
    expect(ev1?.start.timeZone).toBe("America/New_York");
    expect(ev1?.reminders.overrides).toEqual([{ method: "popup", minutes: 0 }]);
    // Ensure note body is NEVER present anywhere in payload
    expect(JSON.stringify(ev1)).not.toContain("Private diary");

    // 2. Move Walk from 6-7 to 7-8 on phone -> MUST patch the EXACT SAME Google event (original 6-7 alert gone, only one 7-8 event)
    const pageV2: Document = {
      ...pageV1,
      content: "- [ ] Walk @7am - @8am",
      tasks: [{ id: "task-walk", title: "Walk @7am - @8am", checked: false, from: 0 }],
      scheduleInstants: {
        "task-walk": {
          startAt: Date.parse("2026-12-20T07:00:00Z"),
          endAt: Date.parse("2026-12-20T08:00:00Z"),
          zone: "America/New_York",
          reminderMinutes: 10, // Per-block override
        },
      },
    };
    const schedule2 = reconcileCanonicalSchedule({
      ownerId,
      pages: [pageV2],
      manualBlocks: [],
      defaultReminder: 0,
      privateTitles: false,
    });
    state.latestRevisions.set("paper:task-walk", 2);
    await processGoogleCalendarJobs(
      [
        {
          id: "job-2",
          ownerId,
          workspaceGeneration: 1,
          blockId: "paper:task-walk",
          blockRevision: 2,
          action: "upsert",
          block: schedule2[0],
          attempts: 0,
          createdAtMs: 2000,
        },
      ],
      store,
      provider,
    );

    expect(provider.insertCalls).toBe(1); // NO second event inserted!
    expect(provider.patchCalls).toBe(1);
    const ev2 = provider.events.get(createdEventId);
    expect(ev2?.start.dateTime).toBe("2026-12-20T07:00:00.000Z");
    expect(ev2?.end.dateTime).toBe("2026-12-20T08:00:00.000Z");
    expect(ev2?.reminders.overrides).toEqual([{ method: "popup", minutes: 10 }]);

    // 3. Early completion cancels future reminder immediately (deletes mirrored event)
    const pageCompleted: Document = {
      ...pageV2,
      tasks: [{ id: "task-walk", title: "Walk @7am - @8am", checked: true, from: 0 }],
    };
    const scheduleCompleted = reconcileCanonicalSchedule({
      ownerId,
      pages: [pageCompleted],
      manualBlocks: [],
      defaultReminder: 0,
      privateTitles: false,
    });
    expect(scheduleCompleted[0].cancelled).toBe(true);
    state.latestRevisions.set("paper:task-walk", 3);
    await processGoogleCalendarJobs(
      [
        {
          id: "job-3",
          ownerId,
          workspaceGeneration: 1,
          blockId: "paper:task-walk",
          blockRevision: 3,
          action: "upsert",
          block: scheduleCompleted[0],
          attempts: 0,
          createdAtMs: 3000,
        },
      ],
      store,
      provider,
    );
    expect(provider.events.has(createdEventId)).toBe(false);
    expect(provider.events.has("unrelated-1")).toBe(true); // Unrelated event untouched!

    // 4. Undo completion restores ONCE cleanly
    state.latestRevisions.set("paper:task-walk", 4);
    await processGoogleCalendarJobs(
      [
        {
          id: "job-4",
          ownerId,
          workspaceGeneration: 1,
          blockId: "paper:task-walk",
          blockRevision: 4,
          action: "upsert",
          block: schedule2[0],
          attempts: 0,
          createdAtMs: 4000,
        },
      ],
      store,
      provider,
    );
    expect(provider.insertCalls).toBe(2); // Restored once
    expect(state.links.get("paper:task-walk")?.state).toBe("active");
  });

  it("handles ambiguous insert timeouts idempotently, coalesces stale jobs, protects private titles, deduplicates manual vs paper blocks, preserves overnight/DST instants, handles 401 revoke & reset generation", async () => {
    const ownerId = "acct-A";
    const provider = new MockGoogleCalendarProvider();
    const { state, store } = createMemoryWorkerStore(ownerId);

    const page: Document = {
      id: "daily-1",
      dateKey: "2026-11-01",
      content: "- [ ] Night shift @11pm - @1am",
      lastModified: 1000,
      tasks: [{ id: "t-night", title: "Night shift @11pm - @1am", checked: false, from: 0 }],
      scheduleInstants: {
        "t-night": {
          startAt: Date.parse("2026-11-02T03:00:00Z"),
          endAt: Date.parse("2026-11-02T06:00:00Z"), // Fall-back DST overnight span
          zone: "America/New_York",
        },
      },
    };
    // Duplicate manual block pointing to the SAME taskId must be deduplicated!
    const manualBlocks: Block[] = [
      {
        id: "manual-dup",
        taskId: "t-night",
        title: "Night shift",
        date: "2026-11-01",
        start: 1380,
        end: 1500,
        startAt: Date.parse("2026-11-02T03:00:00Z"),
        endAt: Date.parse("2026-11-02T06:00:00Z"),
        zone: "America/New_York",
      },
      {
        id: "manual-solo",
        title: "Therapy session",
        date: "2026-11-01",
        start: 600,
        end: 660,
        startAt: Date.parse("2026-11-01T15:00:00Z"),
        endAt: Date.parse("2026-11-01T16:00:00Z"),
        zone: "America/New_York",
      },
    ];

    const canonical = reconcileCanonicalSchedule({
      ownerId,
      pages: [page],
      manualBlocks,
      defaultReminder: 15,
      privateTitles: true, // Private titles enabled!
    });
    expect(canonical.map((b) => b.blockId)).toEqual(["manual-solo", "paper:t-night"]);
    expect(canonical[0].exportTitle).toBe("Scheduled block"); // Private title masks "Therapy session"
    expect(canonical[1].exportTitle).toBe("Scheduled block");
    expect(canonical[1].endMinute).toBe(1500); // Overnight range preserved!

    // 1. Ambiguous insert timeout: Google creates the event, response drops (504), worker retries -> MUST NOT create duplicate!
    provider.failNextInsertAmbiguously = true;
    state.latestRevisions.set("manual-solo", 1);
    const job: GoogleSyncJob = {
      id: "job-ambig-1",
      ownerId,
      workspaceGeneration: 1,
      blockId: "manual-solo",
      blockRevision: 1,
      action: "upsert",
      block: canonical[0],
      attempts: 0,
      createdAtMs: 1000,
    };
    const r1 = await processGoogleCalendarJobs([job], store, provider, 1000);
    expect(r1.retried).toBe(1);
    expect(provider.events.size).toBe(1); // Event was created on Google side despite timeout!

    // Retry finds existing event via spBlockId and patches it cleanly instead of inserting a duplicate!
    const r2 = await processGoogleCalendarJobs([{ ...job, attempts: 1 }], store, provider, 5000);
    expect(r2.applied).toBe(1);
    expect(provider.events.size).toBe(1);
    expect(provider.insertCalls).toBe(1);

    // 2. Coalescing multiple edits + skipping stale pre-reset generation jobs
    state.latestRevisions.set("paper:t-night", 3);
    const rCoalesce = await processGoogleCalendarJobs(
      [
        { id: "j-old", ownerId, workspaceGeneration: 1, blockId: "paper:t-night", blockRevision: 1, action: "upsert", block: canonical[1], attempts: 0, createdAtMs: 100 },
        { id: "j-new", ownerId, workspaceGeneration: 1, blockId: "paper:t-night", blockRevision: 3, action: "upsert", block: canonical[1], attempts: 0, createdAtMs: 300 },
      ],
      store,
      provider,
    );
    expect(rCoalesce.stale).toBe(1);
    expect(rCoalesce.applied).toBe(1);

    // 3. Stale workspace generation after reset -> marked stale, never touches Google
    state.workspaceGeneration = 2;
    const rReset = await processGoogleCalendarJobs(
      [
        { id: "j-stale-gen", ownerId, workspaceGeneration: 1, blockId: "manual-solo", blockRevision: 9, action: "upsert", block: canonical[0], attempts: 0, createdAtMs: 900 },
      ],
      store,
      provider,
    );
    expect(rReset.stale).toBe(1);
    expect(state.staleJobs.some((s) => s.id === "j-stale-gen" && s.reason === "stale_workspace_generation")).toBe(true);

    // 4. Revoked credentials (401 invalid_grant) -> marks reconnect_required quietly
    state.workspaceGeneration = 2;
    provider.failNextWith401 = true;
    const r401 = await processGoogleCalendarJobs(
      [
        { id: "j-401", ownerId, workspaceGeneration: 2, blockId: "manual-solo", blockRevision: 10, action: "upsert", block: { ...canonical[0], contentHash: "changed" }, attempts: 0, createdAtMs: 1000 },
      ],
      store,
      provider,
    );
    expect(r401.authErrors).toBe(1);
    expect(state.status).toBe("reconnect_required");

    // Payload helper sanity check for explicit Off reminder
    const offBlock: CanonicalScheduleBlock = { ...canonical[0], effectiveReminderMinutes: null };
    expect(buildGoogleEventPayload(offBlock, 1, 2).reminders.overrides).toEqual([]);
  });
});

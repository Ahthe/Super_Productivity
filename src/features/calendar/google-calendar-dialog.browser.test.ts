import { getDefaultStore } from "jotai";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentsAtom } from "../../utils/atoms/multi-document";
import {
  DEFAULT_GCAL_STATE,
  setGoogleCalendarFeatureOverrideForTests,
  type GoogleCalendarClientBackend,
} from "./google-calendar";
import { GoogleCalendarDialog } from "./google-calendar-dialog";

describe("Phase 10A — GoogleCalendarDialog UI states (browser test)", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    getDefaultStore().set(documentsAtom, [
      {
        id: "d-future",
        dateKey: "2099-06-15",
        content: "- [ ] Deep focus @9am - @10am",
        lastModified: Date.now(),
        tasks: [{ id: "t-1", title: "Deep focus @9am - @10am", checked: false, from: 0 }],
        scheduleInstants: {
          "t-1": {
            startAt: Date.parse("2099-06-15T13:00:00Z"),
            endAt: Date.parse("2099-06-15T14:00:00Z"),
            zone: "America/New_York",
          },
        },
      },
    ]);
  });

  afterEach(() => {
    setGoogleCalendarFeatureOverrideForTests(null);
    host.remove();
  });

  it("stays hidden when disabled, shows one-way consent preview when disconnected, and shows reconnect banner only when needed", async () => {
    setGoogleCalendarFeatureOverrideForTests(false);
    const root = createRoot(host);
    root.render(createElement(GoogleCalendarDialog, { userId: "acct-A", close: vi.fn() }));
    expect(host.querySelector("dialog")).toBeNull();

    setGoogleCalendarFeatureOverrideForTests(true);
    const backend: GoogleCalendarClientBackend = {
      loadState: vi.fn(async () => ({ ...DEFAULT_GCAL_STATE, status: "disconnected" as const })),
      startOAuth: vi.fn(async () => ({ authorizationUrl: "https://accounts.google.com/test", state: "s1" })),
      updateSettings: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };

    root.render(createElement(GoogleCalendarDialog, { userId: "acct-A", close: vi.fn(), backend }));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("One-way export only");
      expect(host.textContent).toContain("1 future scheduled event");
    });
    expect(host.textContent).not.toContain("Reconnect needed");

    // Verify reconnect_required displays quiet reconnect callout
    const reconnectBackend: GoogleCalendarClientBackend = {
      ...backend,
      loadState: vi.fn(async () => ({
        ...DEFAULT_GCAL_STATE,
        status: "reconnect_required" as const,
        lastError: "Access was revoked in Google Account.",
      })),
    };
    root.render(createElement(GoogleCalendarDialog, { userId: "acct-A", close: vi.fn(), backend: reconnectBackend }));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Reconnect needed");
      expect(host.textContent).toContain("Disconnecting leaves previously exported events");
    });
    root.unmount();
  });
});

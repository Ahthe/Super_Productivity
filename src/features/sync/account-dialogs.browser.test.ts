import { getDefaultStore } from "jotai";
import { createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setGoogleCalendarFeatureOverrideForTests } from "../calendar/google-calendar";
import { setWebPushFeatureOverrideForTests } from "../notifications/web-push";

const TEST_USER_ID = "acct-dialog-test";

vi.hoisted(() => {
  (window as unknown as { __SP_DEV_SUPABASE__?: null }).__SP_DEV_SUPABASE__ = null;
  window.localStorage.setItem("sp:workspace", "user-acct-dialog-test");
});

vi.mock("react-router-dom", () => ({
  Link: ({ to, children, ...props }: { to: string; children?: unknown }) =>
    createElement("a", { href: to, ...props }, children as never),
}));

import { SystemMenu } from "../menu/system-menu";
import { authStateAtom } from "./auth";
import { SyncCoordinator } from "./sync-coordinator";

describe("Account dialogs opened from System -> Account & sync (regression test)", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    setGoogleCalendarFeatureOverrideForTests(true);
    setWebPushFeatureOverrideForTests(true);
  });

  afterEach(() => {
    setGoogleCalendarFeatureOverrideForTests(null);
    setWebPushFeatureOverrideForTests(null);
    host.remove();
    window.localStorage.removeItem("sp:workspace");
  });

  it("keeps Google Calendar and App notifications dialogs open when interacting with their controls", async () => {
    const root = createRoot(host);
    root.render(
      createElement(
        Fragment,
        null,
        createElement(SystemMenu, null),
        createElement(SyncCoordinator, null),
      ),
    );

    // 1. Wait for mount & initial unconfigured auth pass, then set signed-in state
    let systemBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      systemBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "System");
      expect(systemBtn).toBeTruthy();
    });
    await new Promise((r) => window.setTimeout(r, 20));
    getDefaultStore().set(authStateAtom, {
      status: "signed_in",
      user: {
        id: TEST_USER_ID,
        email: "tester@example.com",
        app_metadata: {},
        user_metadata: {},
        aud: "authenticated",
        created_at: new Date().toISOString(),
      },
      googleEnabled: false,
      session: null,
      error: null,
      notice: null,
    });
    systemBtn?.click();

    await vi.waitFor(() => {
      const accountBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Account & sync"),
      );
      expect(accountBtn).toBeTruthy();
      accountBtn?.click();
    });

    await vi.waitFor(() => {
      const gcalBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Google Calendar"),
      );
      expect(gcalBtn).toBeTruthy();
      gcalBtn?.click();
    });

    // Dialog opens and System menu popover closes cleanly behind it
    await vi.waitFor(() => {
      const dlg = document.querySelector('dialog[open][aria-label="Google Calendar"]');
      expect(dlg).toBeTruthy();
      expect(dlg?.querySelector('select[aria-label="Default reminder"]')).toBeTruthy();
    });
    expect(host.querySelector('section[aria-label="System controls"]')).toBeNull();

    // Pointerdown + interacting with controls inside the dialog must NEVER dismiss it
    const reminderSelect = document.querySelector<HTMLSelectElement>(
      'dialog[open][aria-label="Google Calendar"] select[aria-label="Default reminder"]',
    );
    expect(reminderSelect).toBeTruthy();
    reminderSelect?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    if (reminderSelect) {
      reminderSelect.value = "5";
      reminderSelect.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const connectBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('dialog[open][aria-label="Google Calendar"] button'),
    ).find((b) => b.textContent?.includes("Connect Google Calendar"));
    expect(connectBtn).toBeTruthy();
    connectBtn?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));

    // Dialog is STILL open and preserves selected reminder value!
    expect(document.querySelector('dialog[open][aria-label="Google Calendar"]')).toBeTruthy();
    expect(reminderSelect?.value).toBe("5");

    // Close Google Calendar dialog
    document.querySelector<HTMLButtonElement>('dialog[open][aria-label="Google Calendar"] button[aria-label="Close"]')?.click();
    await vi.waitFor(() => {
      expect(document.querySelector('dialog[open][aria-label="Google Calendar"]')).toBeNull();
    });

    // 2. Open System -> Account & sync -> App notifications…
    systemBtn?.click();
    await vi.waitFor(() => {
      const accountBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Account & sync"),
      );
      expect(accountBtn).toBeTruthy();
      accountBtn?.click();
    });
    await vi.waitFor(() => {
      const pushBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("App notifications"),
      );
      expect(pushBtn).toBeTruthy();
      pushBtn?.click();
    });

    await vi.waitFor(() => {
      const dlg = document.querySelector('dialog[open][aria-label="App notifications"]');
      expect(dlg).toBeTruthy();
    });
    expect(host.querySelector('section[aria-label="System controls"]')).toBeNull();

    // Pointerdown inside App notifications dialog must NEVER dismiss it
    const pushDialog = document.querySelector<HTMLDialogElement>('dialog[open][aria-label="App notifications"]');
    pushDialog?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(document.querySelector('dialog[open][aria-label="App notifications"]')).toBeTruthy();

    document.querySelector<HTMLButtonElement>('dialog[open][aria-label="App notifications"] button[aria-label="Close"]')?.click();
    await vi.waitFor(() => {
      expect(document.querySelector('dialog[open][aria-label="App notifications"]')).toBeNull();
    });

    root.unmount();
  });
});

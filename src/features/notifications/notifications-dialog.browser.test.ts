import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsDialog } from "./notifications-dialog";
import { setWebPushFeatureOverrideForTests, type WebPushClientBackend } from "./web-push";

describe("Phase 10B — NotificationsDialog UI states (browser test)", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    setWebPushFeatureOverrideForTests(null);
    host.remove();
  });

  it("stays hidden when disabled, guides iOS Home Screen install, handles blocked permission, and supports opt-in enable + Send test + disable", async () => {
    setWebPushFeatureOverrideForTests(false);
    const root = createRoot(host);
    root.render(createElement(NotificationsDialog, { close: vi.fn() }));
    expect(host.querySelector("dialog")).toBeNull();

    setWebPushFeatureOverrideForTests(true);

    // 1. iOS Safari not installed -> shows Add to Home Screen guidance
    const iosBackend: WebPushClientBackend = {
      getDeviceStatus: vi.fn(async () => ({
        capability: { supported: false as const, reason: "ios_install_required" as const },
        permission: "default" as const,
        enabledOnThisDevice: false,
        endpoint: null,
        showTitleOnLockScreen: false,
      })),
      enableOnThisDevice: vi.fn(),
      disableOnThisDevice: vi.fn(),
      sendTestNotification: vi.fn(),
    };
    root.render(createElement(NotificationsDialog, { close: vi.fn(), backend: iosBackend }));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Add to Home Screen");
    });

    // 2. Permission denied -> shows clear blocked guidance
    const deniedBackend: WebPushClientBackend = {
      ...iosBackend,
      getDeviceStatus: vi.fn(async () => ({
        capability: { supported: true as const, reason: "ready" as const },
        permission: "denied" as const,
        enabledOnThisDevice: false,
        endpoint: null,
        showTitleOnLockScreen: false,
      })),
    };
    root.unmount();
    const root2 = createRoot(host);
    root2.render(createElement(NotificationsDialog, { close: vi.fn(), backend: deniedBackend }));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Notifications are blocked in browser settings");
    });

    // 3. Opt-in enable -> Send test -> Disable
    const sendTest = vi.fn(async () => undefined);
    const disable = vi.fn(async () => ({
      capability: { supported: true as const, reason: "ready" as const },
      permission: "granted" as const,
      enabledOnThisDevice: false,
      endpoint: null,
      showTitleOnLockScreen: false,
    }));
    const enable = vi.fn(async () => ({
      capability: { supported: true as const, reason: "ready" as const },
      permission: "granted" as const,
      enabledOnThisDevice: true,
      endpoint: "https://push.example/device-1",
      showTitleOnLockScreen: false,
    }));
    const readyBackend: WebPushClientBackend = {
      getDeviceStatus: vi.fn(async () => ({
        capability: { supported: true as const, reason: "ready" as const },
        permission: "default" as const,
        enabledOnThisDevice: false,
        endpoint: null,
        showTitleOnLockScreen: false,
      })),
      enableOnThisDevice: enable,
      disableOnThisDevice: disable,
      sendTestNotification: sendTest,
    };
    root2.unmount();
    const root3 = createRoot(host);
    root3.render(createElement(NotificationsDialog, { close: vi.fn(), backend: readyBackend }));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Enable on this device");
    });
    // Permission is NEVER requested before clicking Enable!
    expect(enable).not.toHaveBeenCalled();

    const enableBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Enable on this device"),
    );
    enableBtn?.click();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Send test");
    });
    expect(enable).toHaveBeenCalledTimes(1);

    const testBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Send test");
    testBtn?.click();
    await vi.waitFor(() => {
      expect(sendTest).toHaveBeenCalledWith("https://push.example/device-1");
      expect(host.textContent).toContain("Test notification sent");
    });

    const disableBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Disable on this device"),
    );
    await vi.waitFor(() => {
      expect(disableBtn?.disabled).toBe(false);
    });
    disableBtn?.click();
    await vi.waitFor(() => {
      expect(disable).toHaveBeenCalledTimes(1);
    });
    root3.unmount();
  });
});

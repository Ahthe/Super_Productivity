import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatcatButton } from "./batcat-button";

describe("Phase 8E — Contextual Batcat behavior", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it("enters calm focused resting pose during focus sessions, reacts once on completion, and preserves Account click", async () => {
    const onClick = vi.fn();
    const root = createRoot(host);
    root.render(createElement(BatcatButton, { onClick }));

    await vi.waitFor(() => {
      expect(host.querySelector('svg[data-companion="batcat"][data-mode="idle"]')).not.toBeNull();
    });
    // Allow React passive useEffect(startCompanionMind) to attach listeners
    await new Promise((resolve) => setTimeout(resolve, 60));

    const btn = host.querySelector<HTMLButtonElement>("button.sp-companion-btn");
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("aria-label")).toBe("Account and sync");

    // Preserve existing Account & sync click handler
    btn?.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    // Focus running -> calm focused resting pose
    window.dispatchEvent(new CustomEvent("sp-focus-state", { detail: { status: "running" } }));
    await vi.waitFor(() => {
      expect(host.querySelector('svg[data-companion="batcat"]')?.getAttribute("data-mode")).toBe("focused");
    });

    // Focus completed -> single brief curious reaction
    window.dispatchEvent(new CustomEvent("sp-focus-completed", { detail: { session: { id: "s1" } } }));
    await vi.waitFor(() => {
      expect(host.querySelector('svg[data-companion="batcat"]')?.getAttribute("data-mode")).toBe("curious");
    });

    // Return to idle cleanly
    window.dispatchEvent(new CustomEvent("sp-focus-state", { detail: { status: "idle" } }));

    root.unmount();
  });
});

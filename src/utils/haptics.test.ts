import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { haptic, initGlobalButtonHaptics, resetHapticsForTests } from "./haptics";

describe("haptics utility", () => {
  beforeEach(() => {
    resetHapticsForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    resetHapticsForTests();
    vi.unstubAllGlobals();
  });

  it("triggers navigator.vibrate with crisp semantic patterns and debounces rapid taps", () => {
    const vibrate = vi.fn(() => true);
    vi.stubGlobal("window", { matchMedia: vi.fn(() => ({ matches: false })) });
    vi.stubGlobal("navigator", { userAgent: "Android", vibrate });
    const nowSpy = vi.spyOn(performance, "now");
    nowSpy.mockReturnValue(100);

    expect(haptic("selection")).toBe(true);
    expect(vibrate).toHaveBeenCalledWith(8);

    // Debounced within 28ms
    nowSpy.mockReturnValue(110);
    expect(haptic("light")).toBe(false);
    expect(vibrate).toHaveBeenCalledTimes(1);

    // Fires again after debounce window
    nowSpy.mockReturnValue(200);
    expect(haptic("success")).toBe(true);
    expect(vibrate).toHaveBeenCalledWith([10, 42, 16]);
  });

  it("respects prefers-reduced-motion: reduce", () => {
    const vibrate = vi.fn(() => true);
    vi.stubGlobal("window", { matchMedia: vi.fn(() => ({ matches: true })) });
    vi.stubGlobal("navigator", { userAgent: "Android", vibrate });
    vi.spyOn(performance, "now").mockReturnValue(500);

    expect(haptic("medium")).toBe(false);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("wires universal button haptics on document clicks for buttons and toggles", () => {
    const vibrate = vi.fn(() => true);
    const listeners: Array<(e: MouseEvent) => void> = [];
    vi.stubGlobal("window", { matchMedia: vi.fn(() => ({ matches: false })) });
    vi.stubGlobal("navigator", { userAgent: "Android", vibrate });
    vi.stubGlobal("document", {
      addEventListener: vi.fn((type: string, fn: (e: MouseEvent) => void) => {
        if (type === "click") listeners.push(fn);
      }),
      removeEventListener: vi.fn(),
    });
    class FakeElement {
      tagName = "BUTTON";
      id = "";
      dataset: Record<string, string> = {};
      attrs: Record<string, string> = {};
      constructor(attrs: Record<string, string> = {}) {
        this.attrs = attrs;
      }
      getAttribute(name: string) {
        return this.attrs[name] ?? null;
      }
      hasAttribute(name: string) {
        return name in this.attrs;
      }
      closest() {
        return this;
      }
    }
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);

    const nowSpy = vi.spyOn(performance, "now");
    const cleanup = initGlobalButtonHaptics();
    expect(listeners).toHaveLength(1);

    // Regular button fires light haptic
    nowSpy.mockReturnValue(100);
    const regularBtn = new FakeElement();
    listeners[0]({ isTrusted: true, target: regularBtn, composedPath: () => [regularBtn] } as unknown as MouseEvent);
    expect(vibrate).toHaveBeenLastCalledWith(6);

    // Toggle button (aria-pressed) fires selection haptic
    nowSpy.mockReturnValue(200);
    const toggleBtn = new FakeElement({ "aria-pressed": "true" });
    listeners[0]({ isTrusted: true, target: toggleBtn, composedPath: () => [toggleBtn] } as unknown as MouseEvent);
    expect(vibrate).toHaveBeenLastCalledWith(8);

    cleanup();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { haptic, resetHapticsForTests } from "./haptics";

describe("haptics utility", () => {
  beforeEach(() => {
    resetHapticsForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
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
});

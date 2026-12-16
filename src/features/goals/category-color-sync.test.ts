import { describe, expect, it } from "vitest";
import {
  categoryPayload,
  palette,
  reconcileRemoteCategoryColor,
  resolveCategoryColor,
  validCategoryColor,
  type CategoryColor,
} from "./category-colors";

describe("Phase 9C — Category color sync compatibility & validation", () => {
  it("sends an explicit clear for a changed color but keeps an untouched legacy category uncolored", () => {
    const base: { id: string; color?: CategoryColor } = { id: "gym" };
    expect(categoryPayload(base, { ...base, color: "Ocean" })).toEqual({ ...base, color: "Jade" });
    expect(categoryPayload(base, base)).toEqual(base);
    expect(categoryPayload({ ...base, color: "Moss" }, base)).toEqual({ ...base, color: "Moss" });
  });

  it("validates only the 8 canonical palette names and falls back to Jade for Overview and unknown values", () => {
    for (const name of Object.keys(palette) as CategoryColor[]) {
      expect(validCategoryColor(name)).toBe(name);
    }
    expect(validCategoryColor("Crimson")).toBeUndefined();
    expect(validCategoryColor("")).toBeUndefined();
    expect(validCategoryColor(null)).toBeUndefined();
    expect(validCategoryColor(42)).toBeUndefined();

    // Overview (no category id) ALWAYS stays Jade
    expect(resolveCategoryColor(undefined, { "cat-1": "Iris" })).toBe("Jade");
    expect(resolveCategoryColor({ id: "" }, { "": "Iris" })).toBe("Jade");

    // Category color on model takes precedence over local map, else falls back to local map, else Jade
    expect(resolveCategoryColor({ id: "cat-1", color: "Ocean" }, { "cat-1": "Iris" })).toBe("Ocean");
    expect(resolveCategoryColor({ id: "cat-1" }, { "cat-1": "Iris" })).toBe("Iris");
    expect(resolveCategoryColor({ id: "cat-2" }, { "cat-1": "Iris" })).toBe("Jade");
  });

  it("imports existing local non-Jade choice ONLY when server has no color, preserves explicit Jade, and lets server color win deterministically", () => {
    // 1. Server already has a color -> server wins, no local import push
    expect(reconcileRemoteCategoryColor({ color: "Ember", hasColorField: true }, "Iris")).toEqual({
      color: "Ember",
      shouldImportLocal: false,
    });

    // 2. Server explicitly sent Jade -> explicit Jade preserved, does not import stale local choice
    expect(reconcileRemoteCategoryColor({ color: "Jade", hasColorField: true }, "Iris")).toEqual({
      color: "Jade",
      shouldImportLocal: false,
    });

    // 3. Server omitted color (pre-9C or unset) + user has local non-Jade choice -> import once!
    expect(reconcileRemoteCategoryColor({ hasColorField: false }, "Ocean")).toEqual({
      color: "Ocean",
      shouldImportLocal: true,
    });

    // 4. Server omitted color + user had Jade (or no local choice) -> no unnecessary push
    expect(reconcileRemoteCategoryColor({ hasColorField: false }, "Jade")).toEqual({
      color: undefined,
      shouldImportLocal: false,
    });
    expect(reconcileRemoteCategoryColor({ hasColorField: false }, undefined)).toEqual({
      color: undefined,
      shouldImportLocal: false,
    });
  });

  it("distinguishes legacy unset, explicit Jade, and named colors while preserving stored colors for legacy clients", () => {
    // Mirrors Proposed Migration 008 SQL sp_validate_category_color + ON CONFLICT clause:
    const applyServerCategoryUpsert = (
      existingColor: CategoryColor | null,
      payload: Record<string, unknown>,
    ): CategoryColor | null => {
      const hasColor = Object.hasOwn(payload, "color");
      if (!hasColor) return existingColor;
      if (payload.color === null) return null;
      const valid = validCategoryColor(payload.color);
      if (!valid) throw new Error("Invalid category color");
      return valid;
    };

    // Older client renames category without sending `color` -> existing Iris color preserved!
    expect(applyServerCategoryUpsert("Iris", { id: "c1", name: "Fitness", alias: "gym" })).toBe("Iris");

    // New client explicitly changes color to Ocean
    expect(applyServerCategoryUpsert("Iris", { id: "c1", name: "Fitness", alias: "gym", color: "Ocean" })).toBe(
      "Ocean",
    );

    // New client explicitly resets color to Jade -> persisted explicitly as "Jade" (distinct from legacy NULL)
    expect(applyServerCategoryUpsert("Ocean", { id: "c1", name: "Fitness", alias: "gym", color: "Jade" })).toBe("Jade");

    // Invalid palette name rejected deterministically
    expect(() =>
      applyServerCategoryUpsert("Ocean", { id: "c1", name: "Fitness", alias: "gym", color: "NeonPink" }),
    ).toThrow(/Invalid category color/);
  });
});

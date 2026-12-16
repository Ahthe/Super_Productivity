import { describe, expect, it } from "vitest";
import {
  palette,
  reconcileRemoteCategoryColor,
  resolveCategoryColor,
  validCategoryColor,
  type CategoryColor,
} from "./category-colors";

describe("Phase 9C — Category color sync compatibility & validation", () => {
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

  it("imports existing local non-Jade choice ONLY when server has no color, and lets server color win deterministically", () => {
    // 1. Server already has a color -> server wins, no local import push
    expect(reconcileRemoteCategoryColor({ color: "Ember", hasColorField: true }, "Iris")).toEqual({
      color: "Ember",
      shouldImportLocal: false,
    });

    // 2. Server explicitly sent Jade -> Jade default, does not import stale local choice
    expect(reconcileRemoteCategoryColor({ color: "Jade", hasColorField: true }, "Iris")).toEqual({
      color: undefined,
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

  it("preserves existing server color when an older client omits the color field on update", () => {
    // Mirrors Proposed Migration 008 SQL clause:
    // color = CASE WHEN v_has_color THEN v_cat_color ELSE existing.color END
    const applyServerCategoryUpsert = (
      existingColor: CategoryColor | null,
      payload: Record<string, unknown>,
    ): CategoryColor | null => {
      const hasColor = Object.hasOwn(payload, "color");
      if (!hasColor) return existingColor;
      const valid = validCategoryColor(payload.color);
      if (payload.color === null || valid === "Jade") return null;
      if (!valid) throw new Error("Invalid category color");
      return valid;
    };

    // Older client renames category without sending `color` -> existing Iris color preserved!
    expect(applyServerCategoryUpsert("Iris", { id: "c1", name: "Fitness", alias: "gym" })).toBe("Iris");

    // New client explicitly changes color to Ocean
    expect(applyServerCategoryUpsert("Iris", { id: "c1", name: "Fitness", alias: "gym", color: "Ocean" })).toBe(
      "Ocean",
    );

    // New client explicitly resets color to Jade -> normalized to NULL (Jade fallback)
    expect(applyServerCategoryUpsert("Ocean", { id: "c1", name: "Fitness", alias: "gym", color: "Jade" })).toBeNull();

    // Invalid palette name rejected deterministically
    expect(() =>
      applyServerCategoryUpsert("Ocean", { id: "c1", name: "Fitness", alias: "gym", color: "NeonPink" }),
    ).toThrow(/Invalid category color/);
  });
});

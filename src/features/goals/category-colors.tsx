import { atomWithStorage } from "jotai/utils";
import { CheckIcon } from "@phosphor-icons/react";
import { scoped } from "../sync/scope";

export const palette = {
  Jade: "#1fae86",
  Ocean: "#419be1",
  Iris: "#9780ec",
  Rose: "#e2749b",
  Ember: "#e78056",
  Honey: "#c39826",
  Lagoon: "#22a8b9",
  Moss: "#82a739",
};
export type CategoryColor = keyof typeof palette;

// Keep visual preferences separate from goal revisions and account data.
export const categoryColorsAtom = atomWithStorage<Record<string, CategoryColor>>(
  scoped("sp:category-colors"),
  {},
  undefined,
  { getOnInit: true },
);

export function validCategoryColor(value: unknown): CategoryColor | undefined {
  return typeof value === "string" && Object.hasOwn(palette, value) ? (value as CategoryColor) : undefined;
}

// An omitted key means "leave unchanged" to servers supporting legacy clients.
export function categoryPayload<T extends { color?: CategoryColor }>(category: T, previous?: T) {
  return previous?.color && !category.color ? { ...category, color: "Jade" as const } : { ...category };
}

export function colorName(colors: Record<string, CategoryColor>, id?: string): CategoryColor {
  const value = id && colors?.[id];
  return validCategoryColor(value) ?? "Jade";
}

export function resolveCategoryColor(
  category: { id: string; color?: CategoryColor } | undefined,
  localColors: Record<string, CategoryColor>,
): CategoryColor {
  if (!category?.id) return "Jade";
  return validCategoryColor(category.color) ?? colorName(localColors, category.id);
}

/**
 * Reconciles a remote category's color against existing local device preferences:
 * - Distinguishes 3 states:
 *   1. Explicit Jade from server (`color: "Jade"`): persists explicit `"Jade"`, clears non-Jade override, never imports local.
 *   2. Explicit named color from server (`"Ocean"`, etc.): persists that color, never imports local.
 *   3. Legacy unset (server omitted `color` key): imports local non-Jade preference ONCE.
 */
export function reconcileRemoteCategoryColor(
  remote: { color?: unknown; hasColorField?: boolean },
  localPreference: CategoryColor | undefined,
): { color?: CategoryColor; shouldImportLocal: boolean } {
  const remoteColor = validCategoryColor(remote.color);
  if (remoteColor) {
    return {
      color: remoteColor,
      shouldImportLocal: false,
    };
  }
  if (remote.hasColorField) {
    // Explicit null from server clears local override cleanly without triggering import
    return { color: undefined, shouldImportLocal: false };
  }
  const validLocal = validCategoryColor(localPreference);
  if (validLocal && validLocal !== "Jade") {
    return { color: validLocal, shouldImportLocal: true };
  }
  return { color: undefined, shouldImportLocal: false };
}

export function ColorChoices({ value, choose }: { value: CategoryColor; choose: (color: CategoryColor) => void }) {
  return (
    <fieldset className="category-colors" aria-label="Category color">
      {(Object.keys(palette) as CategoryColor[]).map((name) => (
        <button
          key={name}
          type="button"
          title={name}
          aria-label={name}
          aria-pressed={value === name}
          onClick={() => choose(name)}
        >
          <span style={{ backgroundColor: palette[name] }}>
            {value === name && <CheckIcon weight="bold" aria-hidden="true" />}
          </span>
        </button>
      ))}
    </fieldset>
  );
}

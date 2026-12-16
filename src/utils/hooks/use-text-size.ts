"use client";

import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { LOCAL_STORAGE_KEYS } from "../constants";

export type TextSize = "small" | "default" | "large";

export const TEXT_SIZE_METRICS: Record<TextSize, { label: string; fontSizePx: number; lineHeightPx: number }> = {
  small: { label: "Small", fontSizePx: 16, lineHeightPx: 26 },
  default: { label: "Default", fontSizePx: 17, lineHeightPx: 28 },
  large: { label: "Large", fontSizePx: 19, lineHeightPx: 32 },
};

export const TEXT_SIZE_OPTIONS: Array<{ value: TextSize; label: string }> = [
  { value: "small", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
];

export const textSizeAtom = atomWithStorage<TextSize>(LOCAL_STORAGE_KEYS.TEXT_SIZE, "default");

export function resolveTextSize(raw: unknown): TextSize {
  if (raw === "small" || raw === "default" || raw === "large") return raw;
  return "default";
}

export function useTextSize() {
  const [raw, setTextSize] = useAtom(textSizeAtom);
  const textSize = resolveTextSize(raw);
  return {
    textSize,
    metrics: TEXT_SIZE_METRICS[textSize],
    setTextSize,
  };
}

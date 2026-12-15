import { LOCAL_STORAGE_KEYS } from "./constants";

export const COLOR_THEME = {
  LIGHT: "light",
  DARK: "dark",
  SYSTEM: "system",
} as const;

export type ColorTheme = (typeof COLOR_THEME)[keyof typeof COLOR_THEME];

export const THEME_SURFACE_COLORS = {
  light: "#ffffff",
  dark: "#0d1117",
} as const;

function syncThemeColorMeta(isDark: boolean): void {
  if (typeof document === "undefined") return;
  const color = isDark ? THEME_SURFACE_COLORS.dark : THEME_SURFACE_COLORS.light;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]#sp-theme-color');
  if (!meta) {
    meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  }
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.id = "sp-theme-color";
    document.head.appendChild(meta);
  }
  meta.content = color;
}

// Apply theme to document based on current settings
export const applyTheme = (theme: ColorTheme): void => {
  const prefersDark =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false;

  const isDark = theme === COLOR_THEME.DARK || (theme === COLOR_THEME.SYSTEM && prefersDark);
  const root = document.documentElement;

  if (isDark) {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }

  root.style.colorScheme = isDark ? "dark" : "light";
  root.style.backgroundColor = isDark ? THEME_SURFACE_COLORS.dark : THEME_SURFACE_COLORS.light;
  syncThemeColorMeta(isDark);
};

// This script runs immediately to set theme before CSS loads
const initializeTheme = (): void => {
  let theme: ColorTheme = COLOR_THEME.SYSTEM;
  try {
    const storedTheme = localStorage.getItem(LOCAL_STORAGE_KEYS.THEME);
    if (storedTheme) {
      const parsed = JSON.parse(storedTheme) as ColorTheme;
      if (parsed === COLOR_THEME.LIGHT || parsed === COLOR_THEME.DARK || parsed === COLOR_THEME.SYSTEM) {
        theme = parsed;
      }
    }
  } catch {
    theme = COLOR_THEME.SYSTEM;
  }
  applyTheme(theme);
};

// Initialize on script load
initializeTheme();

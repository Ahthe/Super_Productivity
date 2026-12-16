import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useMemo } from "react";
import { getCursorColor, type CursorColor } from "../../../utils/hooks/use-cursor-color";
import type { PaperMode } from "../../../utils/hooks/use-paper-mode";
import { EDITOR_LAYOUT, paperBackgroundStyle } from "./paper-background";

/**
 * Manages the CodeMirror theme and highlight style based on dark mode, editor width, font family, and paper mode.
 */
export const useEditorTheme = (
  isDarkMode: boolean,
  isWideMode: boolean,
  fontFamily: string,
  cursorColor: CursorColor,
  paperMode: PaperMode,
  fontSizePx: number = EDITOR_LAYOUT.fontSizePx,
  lineHeightPx: number = EDITOR_LAYOUT.lineHeightPx,
) => {
  return useMemo(() => {
    const COLORS = isDarkMode ? EPHE_COLORS.dark : EPHE_COLORS.light;
    const CODE_SYNTAX_HIGHLIGHT = isDarkMode ? SYNTAX_HIGHLIGHT_STYLES.dark : SYNTAX_HIGHLIGHT_STYLES.light;
    const CURSOR = getCursorColor(cursorColor);

    const epheHighlightStyle = HighlightStyle.define([
      ...CODE_SYNTAX_HIGHLIGHT,

      // Markdown Style
      { tag: tags.heading, color: COLORS.heading },
      {
        tag: tags.heading1,
        color: COLORS.heading,
        fontSize: "1.2em",
        ...STAYS_WITHIN_ONE_ROW,
      },
      {
        tag: tags.heading2,
        color: COLORS.heading,
        fontSize: "1.2em",
        ...STAYS_WITHIN_ONE_ROW,
      },
      {
        tag: tags.heading3,
        color: COLORS.heading,
        fontSize: "1.1em",
        ...STAYS_WITHIN_ONE_ROW,
      },
      { tag: tags.emphasis, color: COLORS.emphasis, fontStyle: "italic" },
      { tag: tags.strong, color: COLORS.emphasis },
      { tag: tags.link, color: COLORS.string, textDecoration: "underline" },
      { tag: tags.url, color: COLORS.string, textDecoration: "underline" },
      { tag: tags.monospace, color: COLORS.constant, fontFamily: "monospace", ...STAYS_WITHIN_ONE_ROW },
    ]);

    const theme = {
      "&": {
        height: "100%",
        width: "100%",
        background: COLORS.background,
        color: COLORS.foreground,
      },
      ".cm-content": {
        fontFamily: fontFamily,
        fontSize: `${fontSizePx}px`,
        padding: `${EDITOR_LAYOUT.paddingYPx}px ${EDITOR_LAYOUT.paddingXPx}px calc(${EDITOR_LAYOUT.paddingYPx}px + var(--sp-footer-clearance, 56px))`,
        lineHeight: `${lineHeightPx}px`,
        maxWidth: isWideMode ? "100%" : `${EDITOR_LAYOUT.maxWidthPx}px`,
        margin: "0 auto",
        caretColor: isDarkMode ? CURSOR.valueDark : CURSOR.valueLight,
        fontFeatureSettings: fontFamily.includes("Mynerve") ? '"calt" off, "salt" off' : "normal",
        fontVariantLigatures: fontFamily.includes("Mynerve") ? "none" : "normal",
      },
      "&.sp-custom-caret-active .cm-content": {
        caretColor: "transparent",
      },
      ".sp-cursor-layer": {
        position: "absolute",
        inset: "0",
        pointerEvents: "none",
        zIndex: "4",
        overflow: "visible",
      },
      ".sp-cursor-caret": {
        position: "absolute",
        top: "0",
        left: "0",
        width: "2px",
        borderRadius: "1px",
        backgroundColor: isDarkMode ? CURSOR.valueDark : CURSOR.valueLight,
        pointerEvents: "none",
        transformOrigin: "center center",
      },
      ".sp-ninja-flyer": {
        position: "absolute",
        top: "0",
        left: "0",
        width: "8px",
        backgroundColor: isDarkMode ? CURSOR.valueDark : CURSOR.valueLight,
        pointerEvents: "none",
        opacity: "0",
        willChange: "transform, opacity",
      },
      ".sp-cursor-streak": {
        position: "absolute",
        top: "0",
        left: "0",
        background: `linear-gradient(to right, ${isDarkMode ? CURSOR.valueDark : CURSOR.valueLight}, transparent)`,
        pointerEvents: "none",
        transformOrigin: "4px center",
        opacity: "0.5",
        willChange: "transform, opacity",
      },
      ".sp-cursor-caret[data-blink='idle']": {
        animation: "sp-caret-blink 1.15s ease-in-out infinite",
      },
      "@keyframes sp-caret-blink": {
        "0%, 42%, 100%": { opacity: 1 },
        "58%, 82%": { opacity: 0 },
      },
      ".cm-content::selection, .cm-content ::selection, .cm-line::selection, .cm-line ::selection": {
        backgroundColor: `${isDarkMode ? CURSOR.selectionDark : CURSOR.selectionLight} !important`,
      },
      "&.cm-editor": {
        outline: "none",
        border: "none",
        background: "transparent",
      },
      "&.cm-focused": {
        outline: "none",
      },
      ".cm-scroller": {
        position: "relative",
        fontFamily: fontFamily,
        ...paperBackgroundStyle(paperMode, isDarkMode, isWideMode, lineHeightPx),
        fontFeatureSettings: fontFamily.includes("Mynerve")
          ? '"calt" off, "salt" off, "liga" off, "dlig" off, "clig" off'
          : "normal",
        fontVariantLigatures: fontFamily.includes("Mynerve") ? "none" : "normal",
      },
      ".cm-gutters": {
        background: "transparent",
        border: "none",
      },
      ".cm-activeLineGutter": {
        background: "transparent",
      },
      ".cm-line": {
        padding: "0 4px 0 0",
      },
    };

    return {
      editorTheme: EditorView.theme(theme),
      editorHighlightStyle: syntaxHighlighting(epheHighlightStyle, { fallback: true }),
    };
  }, [isDarkMode, isWideMode, fontFamily, cursorColor, paperMode, fontSizePx, lineHeightPx]);
};

/**
 * Inline text that changes the font's metrics — a larger size, another family —
 * would otherwise stretch its line past one row of paper: the browser aligns
 * that box with the line's strut on their shared baseline, so the taller box's
 * ascender sticks out above it. Sizing the inline box to its own glyphs keeps
 * it inside the strut, and every line stays exactly one row tall.
 */
const STAYS_WITHIN_ONE_ROW = { lineHeight: "1" } as const;

const EPHE_COLORS = {
  light: {
    background: "#FFFFFF",
    foreground: "#111111",
    comment: "#9E9E9E",
    keyword: "#111111",
    string: "#616161",
    number: "#555555",
    type: "#333333",
    function: "#555555",
    variable: "#666666",
    constant: "#555555",
    operator: "#757575",
    heading: "#000000",
    emphasis: "#000000",
  },
  dark: {
    background: "#0d1117",
    foreground: "#E6EDF3",
    comment: "#757575",
    keyword: "#F5F5F5",
    string: "#AAAAAA",
    number: "#BDBDBD",
    type: "#E0E0E0",
    function: "#C0C0C0",
    variable: "#D0D0D0",
    constant: "#E0E0E0",
    operator: "#999999",
    heading: "#FFFFFF",
    emphasis: "#FFFFFF",
  },
} as const;

const SYNTAX_HIGHLIGHT_STYLES = {
  light: [
    { tag: tags.comment, color: "#6a737d", fontStyle: "italic" },
    { tag: tags.keyword, color: "#d73a49" },
    { tag: tags.string, color: "#032f62" },
    { tag: tags.number, color: "#005cc5" },
    { tag: tags.typeName, color: "#e36209", fontStyle: "italic" },
    { tag: tags.function(tags.variableName), color: "#6f42c1" },
    { tag: tags.definition(tags.variableName), color: "#22863a" },
    { tag: tags.variableName, color: "#24292e" },
    { tag: tags.constant(tags.variableName), color: "#b31d28" },
    { tag: tags.operator, color: "#d73a49" },
  ],
  dark: [
    { tag: tags.comment, color: "#9ca3af", fontStyle: "italic" },
    { tag: tags.keyword, color: "#f97583" },
    { tag: tags.string, color: "#9ecbff" },
    { tag: tags.number, color: "#79b8ff" },
    { tag: tags.typeName, color: "#ffab70", fontStyle: "italic" },
    { tag: tags.function(tags.variableName), color: "#b392f0" },
    { tag: tags.definition(tags.variableName), color: "#85e89d" },
    { tag: tags.variableName, color: "#e1e4e8" },
    { tag: tags.constant(tags.variableName), color: "#f97583" },
    { tag: tags.operator, color: "#f97583" },
  ],
} as const;

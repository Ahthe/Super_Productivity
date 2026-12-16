import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  test: {
    includeSource: ["src/**/*.{js,ts}"],
    coverage: {
      provider: "v8",
    },
    projects: [
      {
        test: {
          name: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.browser.test.ts"],
          environment: "node",
        },
      },
      {
        // Prebundle editor dependencies before the first browser test mounts CodeMirror.
        optimizeDeps: {
          include: [
            "react-dom/client",
            "@codemirror/autocomplete",
            "@codemirror/lang-markdown",
            "@codemirror/language-data",
            "@dprint/formatter",
            "@dprint/markdown",
            "@lezer/highlight",
            "use-debounce",
          ],
        },
        test: {
          name: "browser",
          include: ["src/**/*.browser.test.ts"],
          browser: {
            enabled: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
});

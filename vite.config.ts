import { defineConfig } from "vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import wasm from "vite-plugin-wasm";
import tailwindcss from "@tailwindcss/vite";
import { visualizer } from "rollup-plugin-visualizer";
import { VitePWA } from "vite-plugin-pwa";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    wasm(),
    tailwindcss(),
    VitePWA({
      registerType: "prompt",
      injectRegister: false,
      includeAssets: [
        "favicon.ico",
        "favicon.svg",
        "icon-16.png",
        "icon-32.png",
        "apple-touch-icon.png",
        "icon-192.png",
        "icon-512.png",
        "icon-maskable-192.png",
        "icon-maskable-512.png",
      ],
      manifest: {
        id: "/",
        name: "Super Productivity",
        short_name: "Super",
        description: "A quiet paper for tasks, notes and time blocking.",
        theme_color: "#0d1117",
        background_color: "#0d1117",
        display: "standalone",
        orientation: "any",
        scope: "/",
        start_url: "/",
        icons: [
          {
            src: "icon-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "icon-maskable-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "maskable",
          },
          {
            src: "icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
          {
            src: "favicon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any",
          },
        ],
      },
      workbox: {
        importScripts: ["push-sw.js"],
        clientsClaim: true,
        globPatterns: [
          "index.html",
          "repair.html",
          "push-sw.js",
          "manifest.webmanifest",
          "*.{svg,png,ico}",
          "wasm/*.wasm",
          "assets/index-*.{js,css}",
          "assets/batcat-live-svg-*.js",
          "assets/calendar-*.{js,css}",
          "assets/dashboard-*.{js,css}",
          "assets/focus-sheet-*.js",
          "assets/deepwork-card-*.{js,css}",
        ],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024, // 3 MiB
        cleanupOutdatedCaches: true,
        navigateFallback: "index.html",
        navigateFallbackDenylist: [/^\/_/, /^\/(auth|rest|realtime|storage)\//, /\/[^/?]+\.[^/]+$/],
        runtimeCaching: [
          {
            // Never cache authenticated API or Supabase responses in PWA caches.
            urlPattern: ({ url, request }) =>
              url.hostname.endsWith(".supabase.co") ||
              url.hostname.endsWith(".supabase.in") ||
              url.pathname === "/auth/google-calendar/callback" ||
              url.pathname.startsWith("/auth/v1/") ||
              url.pathname.startsWith("/rest/v1/") ||
              url.pathname.startsWith("/realtime/v1/") ||
              url.pathname.startsWith("/storage/v1/") ||
              request.headers.has("authorization") ||
              request.headers.has("apikey"),
            handler: "NetworkOnly",
          },
          {
            // Cache hashed lazy-loaded JS/CSS chunks on demand so offline mode stays fast without bloating SW install.
            urlPattern: ({ url, request }) =>
              url.origin === self.location.origin &&
              url.pathname.startsWith("/assets/") &&
              (request.destination === "script" || request.destination === "style"),
            handler: "CacheFirst",
            options: {
              cacheName: "app-assets",
              expiration: {
                maxEntries: 80,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: ({ request }) => request.mode === "navigate",
            handler: "NetworkFirst",
            options: {
              cacheName: "pages",
              networkTimeoutSeconds: 3,
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "google-fonts-stylesheets",
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts-webfonts",
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 90, // 90 days
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
    }),
    visualizer({
      filename: "bundle-size.html",
      open: false,
      template: "treemap",
    }),
  ],
  optimizeDeps: {
    include: ["sonner"],
  },
  server: {
    port: 3000,
  },
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: true,
  },
});

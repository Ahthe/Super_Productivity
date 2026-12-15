#!/usr/bin/env node
/**
 * Reproducible production-build editor key-to-paint benchmark for Super Productivity.
 *
 * Serves `dist/` over localhost, measures real keystroke-to-paint latency across
 * 100, 1,000, 5,000, and 10,000 line documents under:
 *   - Desktop (1440x900, 1x CPU)
 *   - Simulated mobile (390x844, 4x CPU throttling via CDP Emulation)
 *
 * Reports p50, p95, p99, max, and long-task count (>50ms) per profile and document size.
 *
 * Usage:
 *   pnpm build
 *   pnpm benchmark:editor
 *   node scripts/benchmark-editor.mjs --json
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const DIST_DIR = path.resolve("dist");
const LINE_COUNTS = [100, 1000, 5000, 10000];
const PROFILES = [
  { name: "desktop-1x", viewport: { width: 1440, height: 900 }, cpuRate: 1, targetP95Ms: 32 },
  { name: "mobile-4x", viewport: { width: 390, height: 844 }, cpuRate: 4, targetP95Ms: 50 },
];
const KEYSTROKES_PER_RUN = 45;
const WARMUP_KEYSTROKES = 5;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

function startStaticDistServer() {
  if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
    throw new Error(`Missing production build at ${DIST_DIR}. Run "pnpm build" first.`);
  }
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    let filePath = path.join(DIST_DIR, reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, "index.html");
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function generateSyntheticDocument(lineCount) {
  const lines = ["#gym", "  #walking", "    - [x] Morning walk @6am - @7am"];
  for (let i = 3; i < lineCount; i++) {
    if (i % 25 === 0) {
      lines.push(`- [ ] Task item ${i} with notes #gym`);
    } else if (i % 17 === 0) {
      lines.push(`- [x] Completed milestone ${i} #walking`);
    } else {
      lines.push(`Line ${i}: Daily reflection and writing paragraph for realistic editor load.`);
    }
  }
  return lines.join("\n");
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function runCase(browser, baseUrl, profile, lineCount) {
  const context = await browser.newContext({
    viewport: profile.viewport,
    hasTouch: profile.name.startsWith("mobile"),
    isMobile: profile.name.startsWith("mobile"),
  });
  const page = await context.newPage();

  try {
    // Seed a realistic goal category and synthetic document into guest IndexedDB before loading
    const seedContent = generateSyntheticDocument(lineCount);
    await page.addInitScript(() => {
      localStorage.setItem(
        "sp:guest:goals",
        JSON.stringify({
          categories: [{ id: "cat-gym", name: "Gym", alias: "gym" }],
          goals: [
            {
              id: "goal-walk",
              categoryId: "cat-gym",
              name: "Walking",
              alias: "walking",
              method: "Quantity",
              unit: "steps",
              weekly: 35000,
            },
          ],
          entries: [],
        }),
      );
      localStorage.setItem("ephe:theme", JSON.stringify("dark"));
    });

    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.locator(".cm-content").waitFor();

    // Populate the active document directly via IndexedDB and reload so initial parsing is finished
    await page.evaluate(async (content) => {
      const req = indexedDB.open("super-productivity-guest", 1);
      const db = await new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const tx = db.transaction(["pages", "settings"], "readwrite");
      const orderReq = tx.objectStore("settings").get("order");
      const order = await new Promise((resolve) => {
        orderReq.onsuccess = () => resolve(orderReq.result);
      });
      const firstId = Array.isArray(order) && order[0] ? order[0] : crypto.randomUUID();
      const doc = {
        id: firstId,
        dateKey: new Date().toISOString().slice(0, 10),
        content,
        lastModified: Date.now(),
        version: crypto.randomUUID(),
      };
      tx.objectStore("pages").put(doc);
      tx.objectStore("settings").put([firstId], "order");
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, seedContent);

    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".cm-content").waitFor();

    // Position cursor at top editable line & focus editor
    await page.locator(".cm-line").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");

    // Apply CPU throttling AFTER document bootstrap so we measure typing responsiveness fairly
    const cdp = await context.newCDPSession(page);
    if (profile.cpuRate > 1) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuRate });
    }

    // Install LongTask observer + keydown-to-paint timing probe
    await page.evaluate(() => {
      window.__spBench = {
        samples: [],
        longTasks: 0,
        observer: null,
      };
      if (typeof PerformanceObserver !== "undefined") {
        try {
          const obs = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.duration > 50) window.__spBench.longTasks++;
            }
          });
          obs.observe({ entryTypes: ["longtask"] });
          window.__spBench.observer = obs;
        } catch {
          // Ignore if longtask unsupported
        }
      }
    });

    // Warmup characters
    for (let i = 0; i < WARMUP_KEYSTROKES; i++) {
      await page.keyboard.press("KeyA");
    }
    await page.evaluate(() => {
      window.__spBench.samples = [];
      window.__spBench.longTasks = 0;
    });

    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 ";

    // Measure actual real Playwright keystroke-to-paint (keydown -> next rAF after DOM mutation)
    await page.evaluate(() => {
      window.__spBench.samples = [];
      window.__spBench.longTasks = 0;
      const root = document.querySelector(".cm-content");
      window.__spKeyListener = () => {
        const t0 = performance.now();
        requestAnimationFrame(() => {
          window.__spBench.samples.push(performance.now() - t0);
        });
      };
      root?.addEventListener("keydown", window.__spKeyListener, { capture: true });
    });

    for (let i = 0; i < KEYSTROKES_PER_RUN; i++) {
      const ch = alphabet[i % alphabet.length];
      await page.keyboard.type(ch);
      // Natural realistic cadence (~65ms between keys = ~185 WPM burst)
      await page.waitForTimeout(35);
    }

    // Let final rAF flush
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const raw = await page.evaluate(() => {
      const root = document.querySelector(".cm-content");
      if (window.__spKeyListener) {
        root?.removeEventListener("keydown", window.__spKeyListener, { capture: true });
      }
      window.__spBench.observer?.disconnect();
      return {
        samples: window.__spBench.samples,
        longTasks: window.__spBench.longTasks,
      };
    });

    const sorted = [...raw.samples].sort((a, b) => a - b);
    return {
      profile: profile.name,
      lines: lineCount,
      samples: sorted.length,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      maxMs: percentile(sorted, 100),
      longTasks: raw.longTasks,
      targetP95Ms: profile.targetP95Ms,
      withinTarget: percentile(sorted, 95) < profile.targetP95Ms,
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const jsonOutput = process.argv.includes("--json");
  const server = await startStaticDistServer();
  const browser = await chromium.launch({ headless: true });

  const results = [];
  try {
    for (const profile of PROFILES) {
      for (const lineCount of LINE_COUNTS) {
        const metric = await runCase(browser, server.url, profile, lineCount);
        results.push(metric);
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }

  const report = {
    timestamp: new Date().toISOString(),
    environment: {
      platform: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model ?? "unknown",
      cores: os.cpus().length,
      node: process.version,
      browser: "Playwright Chromium (headless)",
      build: "production dist/",
    },
    results,
  };

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("\nSuper Productivity — Production Editor Key-to-Paint Benchmark");
  console.log(`Environment: ${report.environment.cpu} (${report.environment.cores} cores), ${report.environment.platform}`);
  console.log("---------------------------------------------------------------------------------------");
  console.log("Profile      | Lines  | Samples |  p50 (ms) |  p95 (ms) |  p99 (ms) |  max (ms) | LongTasks | Target");
  console.log("---------------------------------------------------------------------------------------");
  for (const r of results) {
    const status = r.withinTarget ? "PASS" : "OVER";
    console.log(
      `${r.profile.padEnd(12)} | ${String(r.lines).padStart(6)} | ${String(r.samples).padStart(7)} | ${String(r.p50Ms).padStart(9)} | ${String(r.p95Ms).padStart(9)} | ${String(r.p99Ms).padStart(9)} | ${String(r.maxMs).padStart(9)} | ${String(r.longTasks).padStart(9)} | <${r.targetP95Ms}ms (${status})`,
    );
  }
  console.log("---------------------------------------------------------------------------------------\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

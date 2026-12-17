import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { expect, test } from "@playwright/test";

const DIST_DIR = path.resolve("dist");

const MIME_TYPES: Record<string, string> = {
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

function createDisposableBuildRevision(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sp-pwa-${label}-`));
  fs.cpSync(DIST_DIR, dir, { recursive: true });

  // Inject distinct build revision meta tag into index.html
  const htmlPath = path.join(dir, "index.html");
  const originalHtml = fs.readFileSync(htmlPath, "utf8");
  const taggedHtml = originalHtml.replace("<head>", `<head><meta name="sp-build-rev" content="${label}">`);
  fs.writeFileSync(htmlPath, taggedHtml, "utf8");
  const htmlHash = crypto.createHash("md5").update(taggedHtml).digest("hex");

  // Update the generated production sw.js precache revision for index.html and append unique marker
  const swPath = path.join(dir, "sw.js");
  let swCode = fs.readFileSync(swPath, "utf8");
  swCode = swCode.replace(
    /(\{url:"index\.html",revision:")([^"]+)(")/,
    `$1${htmlHash}$3`,
  );
  swCode += `\n/* sp-disposable-revision:${label} */\n`;
  fs.writeFileSync(swPath, swCode, "utf8");

  return dir;
}

function createSwitchableProdServer(initialDir: string) {
  let activeDir = initialDir;
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    // Simulated authenticated Supabase-shaped API route to verify zero SW caching
    if (reqUrl.pathname.startsWith("/auth/v1/") || reqUrl.pathname.startsWith("/rest/v1/")) {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true, private: true }));
      return;
    }

    let filePath = path.join(activeDir, reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(activeDir, "index.html");
    }
    const ext = path.extname(filePath);
    const noCache = reqUrl.pathname === "/sw.js" || ext === ".html";
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      ...(noCache ? { "Cache-Control": "no-cache, no-store, must-revalidate" } : {}),
    });
    fs.createReadStream(filePath).pipe(res);
  });

  return {
    setRoot(dir: string) {
      activeDir = dir;
    },
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as AddressInfo;
      return `http://127.0.0.1:${addr.port}`;
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test.describe("Phase 6.5.1D — Real two-build production PWA update lifecycle", () => {
  test("never auto-reloads while typing or on other-tab activation, defers single update toast, preserves draft across deliberate update, and keeps single SW registration", async ({
    browser,
  }) => {
    test.setTimeout(45000);
    if (!fs.existsSync(path.join(DIST_DIR, "sw.js"))) {
      test.skip();
      return;
    }

    const v1Dir = createDisposableBuildRevision("v1");
    const v2Dir = createDisposableBuildRevision("v2");
    const server = createSwitchableProdServer(v1Dir);
    const baseUrl = await server.start();

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "allow",
    });

    try {
      const page1 = await context.newPage();
      await page1.goto(baseUrl, { waitUntil: "networkidle" });
      await page1.locator(".cm-content").waitFor();

      // Confirm v1 loaded and production Service Worker registered & controlling
      await expect(page1.locator('meta[name="sp-build-rev"]')).toHaveAttribute("content", "v1");
      await page1.evaluate(async () => {
        await navigator.serviceWorker.ready;
      });
      await page1.reload({ waitUntil: "networkidle" });
      await page1.locator(".cm-content").waitFor();

      const swStatus = await page1.evaluate(async () => {
        const regs = await navigator.serviceWorker.getRegistrations();
        return { count: regs.length, controlled: Boolean(navigator.serviceWorker.controller) };
      });
      expect(swStatus.count).toBe(1);
      expect(swStatus.controlled).toBe(true);

      // Navigate / -> /landing -> / and verify no duplicate SW registration
      await page1.getByRole("button", { name: "System" }).click();
      await page1.getByRole("link", { name: "About" }).click();
      await expect(page1).toHaveURL(/\/landing$/);
      await page1.goBack();
      await page1.locator(".cm-content").waitFor();
      const regsAfterNav = await page1.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);
      expect(regsAfterNav).toBe(1);

      // Mark page1 instance so we can detect ANY unexpected reload
      await page1.evaluate(() => {
        (window as unknown as { __spTab1Instance?: string }).__spTab1Instance = "alive-v1";
      });

      // Begin active typing in page1
      await page1.locator(".cm-content").click();
      await page1.keyboard.type("Live writing draft while v2 deploys");

      // Deploy v2 on server and trigger SW update check while user is actively typing
      server.setRoot(v2Dir);
      await page1.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        await reg?.update();
      });

      // Wait until v2 SW is installed & waiting
      await expect
        .poll(() =>
          page1.evaluate(async () => {
            const reg = await navigator.serviceWorker.getRegistration();
            return Boolean(reg?.waiting);
          }),
        )
        .toBe(true);

      // Keep typing to keep editing active, AND simulate another tab activating the waiting SW!
      await page1.keyboard.type(" — still typing safely");
      const page2 = await context.newPage();
      await page2.goto(baseUrl, { waitUntil: "networkidle" });
      const update = page2.getByRole("button", { name: "Update", exact: true });
      await expect(update).toHaveCount(1);
      await Promise.all([page2.waitForEvent("load"), update.click()]);
      await expect(page2.locator('meta[name="sp-build-rev"]')).toHaveAttribute("content", "v2");
      await page2.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      await expect.poll(() => page2.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration())?.waiting))).toBe(false);
      await expect(update).toHaveCount(0);

      // Wait for controllerchange to propagate to page1
      await page1.waitForTimeout(400);

      // CRITICAL ASSERTION: page1 MUST NOT have auto-reloaded while user was typing!
      const tab1StillAlive = await page1.evaluate(
        () => (window as unknown as { __spTab1Instance?: string }).__spTab1Instance,
      );
      expect(tab1StillAlive).toBe("alive-v1");
      await expect(page1.locator(".cm-content")).toContainText("Live writing draft while v2 deploys — still typing safely");

      // Once user stops typing (blur + quiet window), deferred update notification appears ONCE (no spam!)
      await page1.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
      });
      const updateToast = page1.getByText(/Super Productivity was updated|A new version of Super Productivity is ready/i);
      await expect(updateToast).toHaveCount(1, { timeout: 10000 });

      // Clicking deliberate "Reload" / "Update" button reloads cleanly to v2 and preserves our draft!
      const reloadBtn = page1.getByRole("button", { name: /^(Reload|Update)$/ });
      await expect(reloadBtn).toBeVisible();
      await Promise.all([page1.waitForEvent("load"), reloadBtn.click()]);
      await page1.locator(".cm-content").waitFor();

      await expect(page1.locator('meta[name="sp-build-rev"]')).toHaveAttribute("content", "v2");
      await expect(page1.locator(".cm-content")).toContainText("Live writing draft while v2 deploys — still typing safely");

      // Verify authenticated Supabase-shaped API calls are NEVER stored in any Service Worker cache
      await page1.evaluate(async () => {
        await fetch("/auth/v1/user", { headers: { Authorization: "Bearer secret-token" } });
        await fetch("/rest/v1/rpc/sync_bootstrap", {
          method: "POST",
          headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
          body: "{}",
        });
      });

      const cachedUrls = await page1.evaluate(async () => {
        const names = await caches.keys();
        const urls: string[] = [];
        for (const name of names) {
          const cache = await caches.open(name);
          const keys = await cache.keys();
          for (const req of keys) urls.push(req.url);
        }
        return urls;
      });
      expect(cachedUrls.some((u) => u.includes("/auth/v1/") || u.includes("/rest/v1/"))).toBe(false);

      await page2.close();
    } finally {
      await context.close();
      await server.stop();
      fs.rmSync(v1Dir, { recursive: true, force: true });
      fs.rmSync(v2Dir, { recursive: true, force: true });
    }
  });
});

test("installed phone resumes, updates from a waiting worker, and reopens offline with saved notes", async ({ browser }) => {
  test.setTimeout(65000);
  const v1 = createDisposableBuildRevision("phone-v1");
  const v2 = createDisposableBuildRevision("phone-v2");
  const server = createSwitchableProdServer(v1);
  const url = await server.start();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "allow",
  });
  try {
    await context.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    const page = await context.newPage();
    await page.goto(url);
    await page.locator(".cm-content").waitFor();
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload();
    await page.locator(".cm-content").click();
    await page.keyboard.insertText("Keep this on my phone");
    await expect(page.locator(".cm-content")).toContainText("Keep this on my phone");
    await page.waitForTimeout(1200);
    await page.evaluate(() => {
      const vv = window.visualViewport!;
      Object.defineProperty(vv, "height", { configurable: true, value: 0 });
      vv.dispatchEvent(new Event("resize"));
    });
    await page.waitForTimeout(100);
    expect((await page.locator(".sp-app-shell").boundingBox())?.height).toBeGreaterThan(400);
    await page.evaluate(() => {
      Reflect.deleteProperty(window.visualViewport!, "height");
      window.dispatchEvent(new Event("pageshow"));
    });
    server.setRoot(v2);
    await page.reload();
    await expect(page.locator('meta[name="sp-build-rev"]')).toHaveAttribute("content", "phone-v2", { timeout: 30000 });
    await expect(page.locator(".cm-content")).toContainText("Keep this on my phone");
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("button", { name: "System", exact: true })).toBeVisible();
    await expect(page.locator(".cm-content")).toContainText("Keep this on my phone");
  } finally {
    await context.close();
    await server.stop();
    for (const dir of [v1, v2]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed app module still offers a safe way back into the editor", async ({ browser }) => {
  const server = createSwitchableProdServer(DIST_DIR);
  const url = await server.start();
  const page = await browser.newPage({ viewport: { width: 360, height: 700 }, isMobile: true });
  try {
    await page.route("**/assets/index-*.js", (route) => route.abort());
    await page.goto(url);
    const repair = page.getByRole("link", { name: "Check for an update" });
    await expect(repair).toBeVisible({ timeout: 9000 });
    await page.unroute("**/assets/index-*.js");
    await repair.click();
    await page.getByRole("button", { name: "Check for update" }).click();
    await expect(page.locator(".cm-content")).toBeVisible({ timeout: 20000 });
  } finally {
    await page.close();
    await server.stop();
  }
});

test("one missing startup bundle retries once without a trip to repair", async ({ browser }) => {
  const server = createSwitchableProdServer(DIST_DIR);
  const url = await server.start();
  const page = await browser.newPage({ viewport: { width: 432, height: 780 }, isMobile: true });
  try {
    let attempts = 0;
    await page.route("**/assets/index-*.js", route => ++attempts === 1 ? route.abort() : route.continue());
    await page.goto(url);
    await expect(page.locator(".cm-content").first()).toBeVisible({ timeout: 15000 });
    expect(attempts).toBe(2);
  } finally {
    await page.close();
    await server.stop();
  }
});

test("missing startup bundle with query params auto-recovers smoothly without manual repair clicks", async ({ browser }) => {
  const server = createSwitchableProdServer(DIST_DIR);
  const url = await server.start();
  const page = await browser.newPage({ viewport: { width: 432, height: 780 }, isMobile: true });
  try {
    let attempts = 0;
    await page.route("**/assets/index-*.js", (route) => (++attempts === 1 ? route.abort() : route.continue()));
    await page.goto(`${url}/?from=notification`);
    await expect(page.locator(".cm-content").first()).toBeVisible({ timeout: 15000 });
    expect(attempts).toBe(2);
  } finally {
    await page.close();
    await server.stop();
  }
});

test("Shadcn loading and repair UI renders Batcat card cleanly and updates smoothly", async ({ browser }) => {
  const v1Dir = createDisposableBuildRevision("ui-v1");
  const v2Dir = createDisposableBuildRevision("ui-v2");
  const server = createSwitchableProdServer(v1Dir);
  const url = await server.start();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "allow",
  });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "networkidle" });
    await page.locator(".cm-content").waitFor();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });

    // Verify Shadcn repair page renders Batcat emblem, badge, card, and smoothly updates to v2
    server.setRoot(v2Dir);
    await page.goto(`${url}/repair.html`, { waitUntil: "networkidle" });
    await expect(page.locator(".sp-boot-card")).toBeVisible();
    await expect(page.locator(".sp-boot-avatar svg.batcat")).toBeVisible();
    await expect(page.locator(".sp-boot-badge")).toContainText("App Update");
    await page.getByRole("button", { name: "Check for update" }).click();
    await page.locator(".cm-content").waitFor({ timeout: 20000 });
    await expect(page.locator('meta[name="sp-build-rev"]')).toHaveAttribute("content", "ui-v2");
  } finally {
    await context.close();
    await server.stop();
    fs.rmSync(v1Dir, { recursive: true, force: true });
    fs.rmSync(v2Dir, { recursive: true, force: true });
  }
});

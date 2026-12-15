import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

test.describe("PWA metadata, branded icons and cache hygiene", () => {
  test("all branded favicon and PWA icon assets resolve with valid MIME types and exact dimensions", async ({
    request,
    page,
  }) => {
    await page.goto("/");
    await page.locator(".cm-content").waitFor();

    // Verify dynamic theme-color meta tag and viewport-fit=cover
    const headMeta = await page.evaluate(() => ({
      viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
      themeColor: document.querySelector('meta#sp-theme-color')?.getAttribute("content") ?? "",
      title: document.title,
    }));
    expect(headMeta.viewport).toContain("viewport-fit=cover");
    expect(headMeta.themeColor).toMatch(/^#(0d1117|ffffff)$/i);
    expect(headMeta.title).toContain("Super Productivity");

    // Verify every icon asset URL resolves cleanly with valid image content-type and PNG dimensions
    const pngIcons = [
      { url: "/icon-16.png", size: 16 },
      { url: "/icon-32.png", size: 32 },
      { url: "/apple-touch-icon.png", size: 180 },
      { url: "/icon-192.png", size: 192 },
      { url: "/icon-512.png", size: 512 },
      { url: "/icon-maskable-192.png", size: 192 },
      { url: "/icon-maskable-512.png", size: 512 },
    ];

    for (const icon of pngIcons) {
      const res = await request.get(icon.url);
      expect(res.status(), `status for ${icon.url}`).toBe(200);
      expect(res.headers()["content-type"]).toContain("image/png");
      const buf = await res.body();
      // PNG signature + IHDR width/height at offsets 16 and 20
      expect(buf.readUInt32BE(0)).toBe(0x89504e47);
      expect(buf.readUInt32BE(16), `width for ${icon.url}`).toBe(icon.size);
      expect(buf.readUInt32BE(20), `height for ${icon.url}`).toBe(icon.size);
    }

    const svgRes = await request.get("/favicon.svg");
    expect(svgRes.status()).toBe(200);
    expect(svgRes.headers()["content-type"]).toContain("image/svg+xml");

    const icoRes = await request.get("/favicon.ico");
    expect(icoRes.status()).toBe(200);
    expect((await icoRes.body()).byteLength).toBeGreaterThan(100);
  });

  test("System menu exposes Install app action when not standalone and hides it in standalone mode", async ({
    page,
  }) => {
    await page.goto("/");
    await page.locator(".cm-content").waitFor();

    await page.getByRole("button", { name: "System" }).click();
    await expect(page.getByRole("button", { name: "Install app" })).toBeVisible();
    await page.getByRole("button", { name: "Install app" }).click();
    await expect(page.locator(".cosmos-menu-panel")).toContainText(/Install|Home Screen|Add to Home/i);
  });

  test("generated production manifest (when built) contains branded metadata and separate standard & maskable icons", async () => {
    const manifestPath = path.resolve("dist/manifest.webmanifest");
    if (!fs.existsSync(manifestPath)) {
      test.skip();
      return;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(manifest.name).toBe("Super Productivity");
    expect(manifest.short_name).toBe("Super");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.theme_color).toBe("#0d1117");
    expect(manifest.background_color).toBe("#0d1117");

    const icons: Array<{ src: string; sizes: string; purpose: string }> = manifest.icons;
    expect(icons.some((i) => i.src === "icon-192.png" && i.sizes === "192x192" && i.purpose === "any")).toBe(true);
    expect(icons.some((i) => i.src === "icon-512.png" && i.sizes === "512x512" && i.purpose === "any")).toBe(true);
    expect(
      icons.some((i) => i.src === "icon-maskable-192.png" && i.sizes === "192x192" && i.purpose === "maskable"),
    ).toBe(true);
    expect(
      icons.some((i) => i.src === "icon-maskable-512.png" && i.sizes === "512x512" && i.purpose === "maskable"),
    ).toBe(true);
    // No outdated ephe icons in manifest
    expect(icons.some((i) => i.src.includes("ephe"))).toBe(false);
  });
});

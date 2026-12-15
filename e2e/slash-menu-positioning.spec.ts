import { expect, test } from "@playwright/test";

test.describe("Slash command menu opacity and viewport bounds", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`slash menu is strictly opaque and stays within viewport bounds in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 640 });
      await page.addInitScript((t) => {
        localStorage.setItem("ephe:theme", JSON.stringify(t));
      }, theme);

      await page.goto("/");
      await page.locator(".cm-content").waitFor();
      await page.locator(".cm-content").click();

      // Insert an inline dashboard first, then open slash menu beneath it on a small screen
      await page.keyboard.type("/dashboard");
      await page.keyboard.press("Enter");
      await expect(page.locator("[data-module]")).toHaveCount(1);

      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      const menu = page.locator(".sp-commands");
      await expect(menu).toBeVisible();

      // Wait for CodeMirror's 1-frame async tooltip layout pass to complete (from initial -10000px measure parking)
      await expect
        .poll(() => menu.evaluate((el) => el.getBoundingClientRect().top))
        .toBeGreaterThanOrEqual(0);

      const metrics = await menu.evaluate((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          bg: cs.backgroundColor,
          zIndex: Number(cs.zIndex) || 0,
          rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      });

      // Strictly opaque (never rgba(..., 0))
      expect(metrics.bg).not.toBe("rgba(0, 0, 0, 0)");
      expect(metrics.bg).not.toMatch(/rgba\([^)]+,\s*0(\.0+)?\)/);
      expect(metrics.zIndex).toBeGreaterThanOrEqual(50);

      // Inside viewport bounds and clear of footer
      expect(metrics.rect.left).toBeGreaterThanOrEqual(0);
      expect(metrics.rect.right).toBeLessThanOrEqual(metrics.vw);
      expect(metrics.rect.top).toBeGreaterThanOrEqual(0);
      expect(metrics.rect.bottom).toBeLessThanOrEqual(metrics.vh);

      // Escape dismisses cleanly
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    });
  }
});

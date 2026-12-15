import { expect, test } from "@playwright/test";

test.describe("Batcat footer companion stability", () => {
  test("keeps one permanent accessible button across lazy SVG hydration, stays transparent and compact, and opens Account & sync", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();

    // Old SP text link is replaced by Batcat companion button
    await expect(page.locator("footer").getByRole("link", { name: "SP" })).toHaveCount(0);

    // Exactly ONE permanent button is mounted — never duplicated during lazy loading
    const buttons = page.locator('footer button[aria-label="Account and sync"]');
    await expect(buttons).toHaveCount(1);
    const btn = buttons.first();
    await expect(btn).toBeVisible();

    // Capture DOM node identity immediately and verify it never unmounts/remounts as live SVG hydrates
    await btn.evaluate((el) => {
      (window as unknown as { __spBatcatBtn?: Element }).__spBatcatBtn = el;
    });

    const svg = btn.locator('svg[data-companion="batcat"]');
    await expect(svg).toBeVisible();
    await expect(svg).toHaveAttribute("aria-hidden", "true");

    // Wait for lazy SVG (or static fallback) to settle cleanly, then confirm DOM identity and exact geometry
    await expect
      .poll(async () =>
        btn.evaluate((el) => {
          const sameNode = (window as unknown as { __spBatcatBtn?: Element }).__spBatcatBtn === el;
          const svgEl = el.querySelector('svg[data-companion="batcat"]');
          const rect = el.getBoundingClientRect();
          const svgRect = svgEl?.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            sameNode,
            connected: el.isConnected,
            bg: cs.backgroundColor,
            btnWidth: Math.round(rect.width),
            btnHeight: Math.round(rect.height),
            svgWidth: svgRect ? Math.round(svgRect.width) : 0,
            svgHeight: svgRect ? Math.round(svgRect.height) : 0,
          };
        }),
      )
      .toEqual(
        expect.objectContaining({
          sameNode: true,
          connected: true,
          bg: "rgba(0, 0, 0, 0)",
        }),
      );

    const metrics = await btn.evaluate((el) => {
      const svgEl = el.querySelector('svg[data-companion="batcat"]');
      const rect = el.getBoundingClientRect();
      const svgRect = svgEl?.getBoundingClientRect();
      return {
        btnWidth: rect.width,
        btnHeight: rect.height,
        svgWidth: svgRect?.width ?? 0,
        svgHeight: svgRect?.height ?? 0,
      };
    });
    expect(metrics.btnWidth).toBeGreaterThanOrEqual(44);
    expect(metrics.btnHeight).toBeGreaterThanOrEqual(44);
    expect(metrics.svgWidth).toBeGreaterThanOrEqual(26);
    expect(metrics.svgWidth).toBeLessThanOrEqual(30);
    expect(metrics.svgHeight).toBeGreaterThanOrEqual(26);
    expect(metrics.svgHeight).toBeLessThanOrEqual(30);

    // Still strictly 1 button after hydration
    await expect(buttons).toHaveCount(1);

    // Clicking Batcat opens Account & sync cleanly
    await btn.click();
    await expect(page.locator(".cosmos-menu-panel")).toBeVisible();
    await expect(page.locator(".cosmos-menu-panel").getByText("Account & sync")).toBeVisible();
  });

  test("renders static version under reduced motion and keeps 44x44 touch target on mobile", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();

    const btn = page.locator('footer button[aria-label="Account and sync"]');
    await expect(btn).toHaveCount(1);
    const svg = btn.locator('svg[data-companion="batcat"]');
    await expect(svg).toBeVisible();
    await expect(svg).toHaveAttribute("data-mode", "reduced");

    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    const bg = await btn.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).toBe("rgba(0, 0, 0, 0)");
  });

  test("stays calm during typing and suspends cleanly when page visibility toggles", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();
    await page.locator(".cm-content").click();
    await page.keyboard.type("Calm writing session with Batcat watching quietly");

    const svg = page.locator('footer svg[data-companion="batcat"]');
    await expect(svg).toHaveAttribute("data-mode", /attentive|idle|static/);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await expect(page.locator('footer button[aria-label="Account and sync"]')).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test("shows live touch, typing, and task-completion expressions on mobile touch viewports", async ({ browser }) => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    try {
      await page.goto("/");
      await page.locator(".cm-content").waitFor();

      const svg = page.locator('footer svg[data-companion="batcat"]');
      await expect(svg).toBeVisible();
      // Wait for live Batcat rig hydration (leaves initial static fallback)
      await expect(svg).not.toHaveAttribute("data-mode", "static", { timeout: 5000 });
      await expect(svg).not.toHaveAttribute("data-mode", "reduced");

      // Capture resting pupil/eye transform before touch interaction
      const initialEarPath = await svg.locator("path").first().getAttribute("d");
      expect(initialEarPath).toBeTruthy();

      // 1. Touch tap on screen triggers curious glance expression on mobile
      await page.evaluate(() => {
        window.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            pointerType: "touch",
            clientX: 300,
            clientY: 220,
          }),
        );
      });
      await expect(svg).toHaveAttribute("data-mode", "curious", { timeout: 2000 });

      // 2. Typing on mobile transitions Batcat into attentive writing pose
      await page.locator(".cm-content").tap();
      await page.keyboard.type("- [ ] Mobile batcat task", { delay: 12 });
      await expect(svg).toHaveAttribute("data-mode", "attentive", { timeout: 2000 });

      // 3. Completing a task triggers a subtle curious celebration reaction
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("sp-task-completed"));
      });
      await expect(svg).toHaveAttribute("data-mode", "curious", { timeout: 2000 });

      expect(errors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});

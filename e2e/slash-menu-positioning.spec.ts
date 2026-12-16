import { expect, test } from "@playwright/test";
import { monitorPage } from "./runtime-guard";

test.describe("Slash command menu opacity and viewport bounds", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`slash menu is strictly opaque and stays within viewport bounds in ${theme} mode`, async ({ page }) => {
      const guard = monitorPage(page);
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
      guard.assertClean(`slash menu bounds (${theme})`);
    });
  }

  test("9A: slash-menu arrows step & wrap through all options in short viewport without scrolling editor, plus mouse/touch/fences", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 480 },
      hasTouch: true,
    });
    const page = await context.newPage();
    const guard = monitorPage(page);

    await page.goto("/");
    const editor = page.locator(".cm-content");
    await editor.waitFor();
    await editor.click();

    // 1. Literal "/ " and fenced code blocks must NOT open slash menu
    await page.keyboard.type("/ ");
    await expect(page.locator(".sp-commands")).toHaveCount(0);
    await page.keyboard.press("Enter");
    await page.keyboard.type("```");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    await expect(page.locator(".sp-commands")).toHaveCount(0);
    await page.keyboard.press("Enter");
    await page.keyboard.type("```");
    await page.keyboard.press("Enter");

    // 2. Open slash menu in short viewport and record editor scrollTop
    const scrollBefore = await page.locator(".cm-scroller").evaluate((el) => el.scrollTop);
    await page.keyboard.type("/");
    const menu = page.locator(".sp-commands");
    await expect(menu).toBeVisible();

    const optionCount = await menu.locator('button[role="option"]').count();
    expect(optionCount).toBeGreaterThanOrEqual(8);

    const assertActiveVisibleInMenu = async () => {
      const check = await menu.evaluate((el) => {
        const active = el.querySelector<HTMLElement>('[aria-selected="true"]');
        if (!active) return { found: false, topOk: false, bottomOk: false, label: "" };
        const mr = el.getBoundingClientRect();
        const ar = active.getBoundingClientRect();
        return {
          found: true,
          topOk: ar.top >= mr.top - 1,
          bottomOk: ar.bottom <= mr.bottom + 1,
          label: active.textContent ?? "",
        };
      });
      expect(check.found).toBe(true);
      expect(check.topOk, `Active option clipped at top: ${check.label}`).toBe(true);
      expect(check.bottomOk, `Active option clipped at bottom: ${check.label}`).toBe(true);
      return check.label;
    };

    const firstLabel = await assertActiveVisibleInMenu();
    const visited: string[] = [firstLabel];

    // Step ArrowDown through every option and wrap back to first
    for (let i = 0; i < optionCount; i++) {
      await page.keyboard.press("ArrowDown");
      const label = await assertActiveVisibleInMenu();
      visited.push(label);
    }
    expect(visited[visited.length - 1]).toBe(firstLabel);

    // Editor scroll must not have shifted while navigating menu
    const scrollAfterDown = await page.locator(".cm-scroller").evaluate((el) => el.scrollTop);
    expect(Math.abs(scrollAfterDown - scrollBefore)).toBeLessThanOrEqual(1);

    // ArrowUp wraps from first back to last
    await page.keyboard.press("ArrowUp");
    const lastLabel = await assertActiveVisibleInMenu();
    expect(lastLabel).toBe(visited[optionCount - 1]);

    // Escape closes cleanly
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Reopen and select via touch tap
    await page.keyboard.press("Backspace");
    await page.keyboard.type("/rain");
    await expect(menu).toBeVisible();
    await menu.locator('button[role="option"]').first().tap();
    await expect(page.locator("[data-ambience-state]")).toBeVisible();

    await context.close();
    guard.assertClean("9A slash menu navigation");
  });
});

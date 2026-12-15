import { expect, test } from "@playwright/test";

test.describe("Mobile keyboard and focus policy", () => {
  test("mobile touch interactions do not automatically summon or refocus CodeMirror", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();

    try {
      await page.goto("/");
      await page.locator(".cm-content").waitFor();

      const isEditorFocused = () =>
        page.evaluate(() => Boolean(document.activeElement?.closest(".cm-editor")));

      // 1. Opening on touch device must NOT focus CodeMirror
      expect(await isEditorFocused()).toBe(false);

      // 2. Repeatedly tapping System 10 times must NEVER focus CodeMirror
      const systemBtn = page.locator("footer").getByRole("button", { name: "System" }).first();
      for (let i = 0; i < 10; i++) {
        await systemBtn.tap();
        expect(await isEditorFocused()).toBe(false);
      }

      // 3. Tapping paper intentionally DOES start writing
      await page.locator(".cm-content").tap();
      expect(await isEditorFocused()).toBe(true);

      // 4. Tapping System while writing blurs CodeMirror once and opens menu
      await systemBtn.tap();
      await expect(page.locator(".cosmos-menu-panel")).toBeVisible();
      expect(await isEditorFocused()).toBe(false);

      // 5. Navigating submenus & changing Appearance must NOT refocus CodeMirror
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Appearance" }).tap();
      expect(await isEditorFocused()).toBe(false);
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Dark" }).tap();
      expect(await isEditorFocused()).toBe(false);
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Grid" }).tap();
      expect(await isEditorFocused()).toBe(false);
      await page.locator(".cosmos-menu-panel").getByLabel("Back to System").tap();
      expect(await isEditorFocused()).toBe(false);

      // 6. Opening and closing Calendar, Dashboard, and Browse pages must NOT refocus CodeMirror
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Dashboard" }).tap();
      await expect(page.locator("dialog.dashboard")).toBeVisible();
      await page.getByRole("button", { name: "Back to paper" }).tap();
      await page.waitForTimeout(100);
      expect(await isEditorFocused()).toBe(false);

      await systemBtn.tap();
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Calendar" }).tap();
      await expect(page.locator("dialog.calendar")).toBeVisible();
      await page.getByRole("button", { name: "Back to paper" }).tap();
      await page.waitForTimeout(100);
      expect(await isEditorFocused()).toBe(false);

      await systemBtn.tap();
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Browse pages" }).tap();
      await expect(page.locator("dialog.sp-dialog")).toBeVisible();
      await page.getByRole("button", { name: "Close" }).tap();
      await page.waitForTimeout(100);
      expect(await isEditorFocused()).toBe(false);

      // 7. Android Back (popstate) dismisses open overlay before navigating away without summoning keyboard
      await systemBtn.tap();
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Dashboard" }).tap();
      await expect(page.locator("dialog.dashboard")).toBeVisible();
      await page.goBack();
      await expect(page.locator("dialog.dashboard")).toHaveCount(0);
      expect(new URL(page.url()).pathname).toBe("/");
      expect(await isEditorFocused()).toBe(false);

      // 8. Rotation (landscape) & background/resume keep dark solid root background and no horizontal overflow
      await page.setViewportSize({ width: 844, height: 390 });
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const landscape = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      }));
      expect(landscape.overflow).toBeLessThanOrEqual(1);
      expect(landscape.htmlBg).not.toBe("rgba(0, 0, 0, 0)");

      // 9. Mobile inputs use >= 16px font size to prevent automatic mobile browser zoom
      await page.setViewportSize({ width: 390, height: 844 });
      await systemBtn.tap();
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "New page" }).tap();
      await page.getByRole("button", { name: "Regular page" }).tap();
      const inputFontPx = await page.getByLabel("Page name").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(inputFontPx).toBeGreaterThanOrEqual(16);
      await page.getByRole("button", { name: "Cancel" }).tap();
      expect(await isEditorFocused()).toBe(false);
    } finally {
      await context.close();
    }
  });
});

import { expect, test } from "@playwright/test";

for (const width of [1024, 1440]) {
  test("pointer can travel from the last card to New page at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await page.goto("/");
    await page.locator(".cm-content").first().waitFor();
    const dock = page.getByRole("toolbar", { name: "Open pages dock" });
    for (let i = 0; i < 4; i++) {
      await page.getByRole("button", { name: "System", exact: true }).click();
      await page.getByRole("button", { name: "New page", exact: true }).click();
      await page.getByRole("button", { name: "Regular page" }).click();
      await page.getByLabel("Page name").fill("Page " + i);
      await page.getByRole("button", { name: "Create page" }).click();
      await page.locator(".cm-content").first().click();
    }
    await dock.hover();
    const plus = dock.getByRole("button", { name: "New page" });
    await expect(plus).toBeVisible();
    const target = (await plus.boundingBox())!;
    const x = target.x + target.width / 2;
    const y = target.y + target.height / 2;
    await page.mouse.move(x - 120, y, { steps: 20 });
    await page.mouse.move(x - 30, y, { steps: 15 });
    await page.waitForTimeout(350);
    await page.mouse.move(x, y, { steps: 10 });
    await page.mouse.click(x, y);
    await expect(page.getByRole("button", { name: "Regular page" })).toBeVisible({timeout: 2000});
  });
}

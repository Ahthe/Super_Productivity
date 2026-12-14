import { expect, test } from "@playwright/test";

test("time block drag, resize, move and monthly view share one record", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Calendar,/ }).click();
  await expect(page.getByRole("dialog", { name: "Calendar" })).toBeVisible();
  const days = page.locator(".cal-day");
  await expect(days).toHaveCount(7);
  const box = await days.nth(1).boundingBox();
  if (!box) throw new Error("missing column");
  const x = box.x + 22,
    y = box.y + 9 * 60;
  const drag = async (x1: number, y1: number, x2: number, y2: number) => {
    await page.mouse.move(x1, y1);
    await page.mouse.down();
    await page.mouse.move(x2, y2, { steps: 8 });
    await page.mouse.up();
  };
  await drag(x, y, x, y + 45);
  await expect(page.getByLabel("Start", { exact: true })).toHaveValue("09:00");
  await expect(page.getByLabel("End", { exact: true })).toHaveValue("09:45");
  await page.getByLabel("Title", { exact: true }).fill("Long walk");
  await page.getByRole("button", { name: "Save block" }).click();
  const block = page.locator(".cal-block");
  await expect(block).toContainText("09:45");
  await drag(x, y + 43, x, y + 60);
  await expect(block).toContainText("10:00");
  await page.getByRole("button", { name: "Undo" }).waitFor();
  await drag(x, y + 10, x + box.width, y + 70);
  await expect(days.nth(2)).toContainText("10:00 – 11:00");
  await page.getByRole("button", { name: "Month", exact: true }).click();
  await expect(page.locator(".cal-month")).toContainText("Long walk");
  await page.keyboard.press("Escape");
  await page.reload();
  await page.getByRole("button", { name: /Calendar,/ }).click();
  await expect(block).toContainText("10:00 – 11:00");
  await block.click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(block).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(block).toHaveCount(1);
});
test("phone calendar from System, paper task to time block", async ({ browser }) => {
  const p = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  await p.goto("/");
  await p.locator(".cm-content").tap();
  await p.keyboard.insertText("- [ ] Studio time");
  await p.getByRole("button", { name: "System", exact: true }).tap();
  await p
    .locator(".cosmos-menu-panel")
    .getByRole("button", { name: /Calendar/ })
    .tap();
  await p.getByLabel("Block time for a task").selectOption({ label: "Studio time" });
  await p.getByRole("button", { name: "Save block" }).tap();
  await p.locator(".cal-block").tap();
  await expect(p.getByLabel("Title", { exact: true })).toHaveValue("Studio time");
  await p.getByRole("button", { name: "Cancel", exact: true }).tap();
  await p.getByRole("button", { name: "Back to paper" }).tap();
  await expect(p.locator(".cm-content")).toContainText("Studio time");
  await p.close();
});

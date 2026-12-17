import { test, expect } from "@playwright/test";
test("Superlog records and metric entry fit a narrow phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await page.locator(".cm-content").first().waitFor();
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByText("Gym & Calories", { exact: true }).first().click();
  await page.locator(".fit-insights summary").click();
  await page.getByRole("button", { name: "kg", exact: true }).click();
  await page.locator("#fit-exercise").fill("Press");
  await page.locator("#fit-lbs").fill("60");
  await page.getByRole("button", { name: "Log workout" }).click();
  const panel = page.locator(".fit-insights");
  await expect(panel).toContainText("60 kg");
  await panel.scrollIntoViewIfNeeded();
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "lbs", exact: true }).click();
  await expect(panel).toContainText("132.3 lbs");
});

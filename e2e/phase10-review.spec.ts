import { expect, test } from "@playwright/test";

test("complete, uppercase and reopened task bodies leave the marker alone", async ({ page }) => {
  await page.goto("/");
  const editor = page.locator(".cm-content").first();
  await editor.click();
  await page.keyboard.insertText("- [x] Morning walk\n  * [X] Second item\n- [ ] Open task");
  const done = editor.locator(".cm-completed-text");
  await expect(done).toHaveText(["Morning walk", "Second item"]);
  await expect(done.first()).toHaveCSS("text-decoration-line", "line-through");
  expect(await done.first().evaluate((e) => getComputedStyle(e).color !== getComputedStyle(e.closest(".cm-line")!).color)).toBe(true);
  await expect(editor).toContainText("[x]");
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("- [ ] Morning walk");
  await expect(done).toHaveCount(0);
});

test("calendar consent cancellation removes callback parameters", async ({ page }) => {
  await page.goto("/auth/google-calendar/callback?error=access_denied&state=synthetic");
  await expect(page.getByRole("heading", {name:"Calendar connection did not finish"})).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await page.getByText("Return to your pages").click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
});

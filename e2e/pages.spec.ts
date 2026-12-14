import { test, expect, type Page } from "@playwright/test";

async function command(page: Page, name: string) {
  await page.keyboard.press("ControlOrMeta+k");
  const box = page.getByPlaceholder("Type a command or search...");
  await box.fill(name);
  await box.press("Enter");
}

test("legacy papers, sixth page, pins and offline navigation", async ({ page, context }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("ephe:documents"))
      localStorage.setItem(
        "ephe:documents",
        JSON.stringify(
          Array.from({ length: 5 }, (_, i) => ({ id: "doc-" + i, content: "Paper " + i, lastModified: i })),
        ),
      );
  });
  await page.goto("/");
  await expect(page.locator(".cm-content")).toHaveText("Paper 0");
  await command(page, "New page");
  await page.getByRole("button", { name: "Regular page" }).click();
  await page.getByLabel("Page name").fill("Project notes");
  await page.getByRole("button", { name: "Create page" }).click();
  await expect(page.locator(".cm-content")).toHaveText("");
  await page.locator(".cm-content").click();
  await page.keyboard.type("Alpha");
  await command(page, "Browse pages");
  await page.getByRole("button", { name: "Pin Paper 0" }).click();
  await page.getByRole("button", { name: "Paper 0", exact: true }).click();
  await expect(page.locator(".cm-content")).toHaveText("Paper 0");
  await page.reload();
  await expect(page.locator(".cm-content")).toHaveText("Paper 0");
  await context.setOffline(true);
  await command(page, "Browse pages");
  await page.getByLabel("Search pages").fill("Alpha");
  await page.getByRole("button", { name: /^Project notes/ }).click();
  await expect(page.locator(".cm-content")).toHaveText("Alpha");
  await expect(page.locator("nav[aria-label='Document navigation'] button[draggable]")).toHaveCount(5);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("phone date picker guards occupied dates and preserves skipped days", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator(".cm-content")).toBeVisible();
  const create = async () => {
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("button", { name: /New page/ }).click();
    await page.getByLabel("Page date").fill("2024-12-13");
  };
  await create();
  await page.getByRole("button", { name: "Create page" }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.type("First");
  await create();
  await expect(page.getByRole("button", { name: "Open existing page" })).toBeVisible();
  await page.getByLabel("Page date").fill("2024-12-15");
  await page.getByRole("button", { name: "Create page" }).click();
  await expect(page.locator(".cm-content")).toHaveText("");
  await command(page, "Browse pages");
  await expect(page.getByText(/December 14, 2024/)).toHaveCount(0);
  await page.getByText("First", { exact: true }).click();
  await expect(page.locator(".cm-content")).toHaveText("First");
});

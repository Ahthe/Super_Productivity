import { expect, test, type Page } from "@playwright/test";

async function openBrowsePages(page: Page) {
  await page.getByRole("button", { name: "System" }).click();
  await page.getByRole("button", { name: "Browse pages" }).click();
  await expect(page.getByRole("dialog", { name: "Pages" })).toBeVisible();
}

async function createRegularPage(page: Page, name: string, body: string) {
  await page.getByRole("button", { name: "System" }).click();
  await page.getByRole("button", { name: "New page" }).click();
  await page.getByRole("button", { name: "Regular page" }).click();
  await page.getByLabel("Page name").fill(name);
  await page.getByRole("button", { name: "Create page" }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.insertText(body);
}

test.describe("Page deletion, permanent recoverable trash, historical activity and dock geometry", () => {
  test("delete 'United', undo deletion, delete again, restore from Recently deleted, and permanently delete", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();

    await createRegularPage(page, "United", "United notes that must survive undo and restore");
    await expect(page.locator(".cm-content")).toContainText("United notes");

    // Delete "United" via the three-dot menu in Browse pages
    await openBrowsePages(page);
    await page.getByRole("button", { name: "More actions for United" }).click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();

    await expect(page.getByText("Move “United” to Trash?")).toBeVisible();
    await expect(page.getByText(/restore it from Recently deleted/i)).toBeVisible();
    await page.getByRole("button", { name: "Move to trash" }).click();

    // Removed from active pages list
    await expect(page.getByRole("button", { name: "More actions for United" })).toHaveCount(0);

    // Undo banner inside dialog restores "United" cleanly
    const undoBtn = page.getByRole("dialog", { name: "Pages" }).getByRole("button", { name: "Undo" });
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect(page.getByRole("button", { name: "More actions for United" })).toBeVisible();

    // Move to trash again, verify it persists in Recently deleted across reload
    await page.getByRole("button", { name: "More actions for United" }).click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    await page.reload();
    await page.locator(".cm-content").waitFor();

    await openBrowsePages(page);
    await expect(page.getByRole("button", { name: "More actions for United" })).toHaveCount(0);
    await page.getByRole("tab", { name: /Recently deleted/i }).click();
    await expect(page.getByText("United", { exact: true })).toBeVisible();
    await expect(page.getByText(/Deleted [A-Z][a-z]+ \d{1,2}, \d{4}/)).toBeVisible();
    await expect(page.getByText("Deleted pages stay here until you permanently delete them.")).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Pages" })).not.toContainText(/days left|30 days/i);

    // Restore from Recently deleted
    await page.getByRole("button", { name: "Restore United" }).click();
    await page.getByRole("tab", { name: "Pages", exact: true }).click();
    await expect(page.getByRole("button", { name: "More actions for United" })).toBeVisible();

    // Move to trash and permanently delete with explicit confirmation
    await page.getByRole("button", { name: "More actions for United" }).click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Move to trash" }).click();
    await page.getByRole("tab", { name: /Recently deleted/i }).click();
    await page.getByRole("button", { name: "Delete permanently United" }).click();
    await expect(page.getByText("Delete “United” permanently?")).toBeVisible();
    await page.getByRole("button", { name: "Delete permanently" }).click();
    await expect(page.getByText("Recently deleted is empty.")).toBeVisible();
  });

  test("deleting the last remaining page creates a safe empty fallback paper and survives reload", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();
    await page.locator(".cm-content").click();
    await page.keyboard.insertText("Only page content");

    await openBrowsePages(page);
    const moreBtn = page.locator("button[aria-label^='More actions for ']").first();
    await moreBtn.click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Active editor must stay mounted, empty, and usable
    await expect(page.locator(".cm-content")).toBeVisible();
    await expect(page.locator(".cm-content")).not.toContainText("Only page content");

    await page.reload();
    await page.locator(".cm-content").waitFor();
    await expect(page.locator(".cm-content")).not.toContainText("Only page content");
  });

  test("duplicate-date restoration offers Compare both versions and Restore as regular page", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();
    await page.locator(".cm-content").click();
    await page.keyboard.insertText("Original daily notes v1");

    // Trash today's daily page
    await openBrowsePages(page);
    await page.locator("button[aria-label^='More actions for ']").first().click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Jump to today creates a fresh daily page for the same date
    await page.getByRole("button", { name: "System" }).click();
    await page.getByRole("button", { name: "Jump to today" }).click();
    await page.locator(".cm-content").click();
    await page.keyboard.insertText("New daily notes v2");

    // Attempt to restore the trashed daily page -> collision dialog appears
    await openBrowsePages(page);
    await page.getByRole("tab", { name: /Recently deleted/i }).click();
    await page.locator("button[aria-label^='Restore ']").first().click();

    await expect(page.getByRole("heading", { name: "Daily page already exists" })).toBeVisible();
    await page.getByRole("button", { name: "Compare both versions" }).click();
    await expect(page.locator(".sp-compare-card").getByText("Original daily notes v1")).toBeVisible();
    await expect(page.locator(".sp-compare-card").getByText("New daily notes v2")).toBeVisible();

    await page.getByRole("button", { name: "Restore as regular page" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator(".cm-content")).toContainText("Original daily notes v1");
  });

  test("deleting a pinned page with completed activity preserves other pins and historical activity", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();

    await createRegularPage(page, "KeepPinned", "Keep me pinned");
    await createRegularPage(page, "TrashWithActivity", "- [ ] Finish workout");
    // Complete task on TrashWithActivity
    await page.locator(".cm-line .cursor-pointer").first().click();
    await expect(page.locator(".cm-content")).toContainText("[x] Finish workout");

    // Pin both pages
    await openBrowsePages(page);
    await page.getByRole("button", { name: "Pin KeepPinned" }).click();
    await page.getByRole("button", { name: "Pin TrashWithActivity" }).click();

    // Move TrashWithActivity to trash -> confirmation mentions preserved activity
    await page.getByRole("button", { name: "More actions for TrashWithActivity" }).click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();
    await expect(page.getByText(/1 completed activity will remain/i)).toBeVisible();
    await page.getByRole("button", { name: "Move to trash" }).click();

    // KeepPinned must remain pinned!
    await expect(page.getByRole("button", { name: "Unpin KeepPinned" })).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Dashboard still reflects the completed activity after trashing
    await page.getByRole("button", { name: "System" }).click();
    await page.getByRole("button", { name: "Dashboard" }).click();
    await expect(page.getByRole("dialog", { name: "Dashboard" })).toContainText("1");
    await page.keyboard.press("Escape");

    // Permanently delete TrashWithActivity -> earned streak/activity STILL remains, deleted note text is NOT retained!
    await openBrowsePages(page);
    await page.getByRole("tab", { name: /Recently deleted/i }).click();
    await page.getByRole("button", { name: "Delete permanently TrashWithActivity" }).click();
    await expect(
      page.getByText(/Earned streaks and goal progress stay preserved without retaining your note text/i),
    ).toBeVisible();
    await page.getByRole("button", { name: "Delete permanently" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    await page.reload();
    await page.locator(".cm-content").waitFor();

    const storedHistorical = await page.evaluate(() => localStorage.getItem("sp:guest:historical-activity") ?? "");
    expect(storedHistorical).not.toBe("");
    expect(storedHistorical).not.toContain("Finish workout");
    expect(storedHistorical).not.toContain("TrashWithActivity");

    await page.getByRole("button", { name: "System" }).click();
    await page.getByRole("button", { name: "Dashboard" }).click();
    await expect(page.getByRole("dialog", { name: "Dashboard" })).toContainText("1");
    await page.keyboard.press("Escape");

    // Verify 5-card Page Dock + button does not overlap the rightmost card
    await createRegularPage(page, "DockA", "Alpha");
    await createRegularPage(page, "DockB", "Beta");
    await createRegularPage(page, "DockC", "Gamma");
    await page.locator("[role='toolbar'][aria-label='Open pages dock']").hover();
    await page.waitForTimeout(350);

    const cards = page.locator("nav[aria-label='Document navigation'] button[draggable]");
    await expect(cards).toHaveCount(5);
    const lastCardBox = await cards.last().boundingBox();
    const plusBox = await page.getByRole("button", { name: "New page" }).boundingBox();
    expect(lastCardBox).not.toBeNull();
    expect(plusBox).not.toBeNull();
    if (lastCardBox && plusBox) {
      expect(plusBox.x).toBeGreaterThanOrEqual(lastCardBox.x + lastCardBox.width - 2);
    }
  });
});

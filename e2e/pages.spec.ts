import { test, expect, type Page } from "@playwright/test";
import { RuntimeGuard } from "./runtime-guard";

let guard: RuntimeGuard;
test.beforeEach(({ page }) => {
  guard = new RuntimeGuard({
    allow: [
      // Offline test intentionally cuts network while dev server serves fonts without SW cache
      (e) => e.source === "console.error" && /Failed to load resource: net::ERR_INTERNET_DISCONNECTED/i.test(e.message),
    ],
  });
  guard.attachPage(page);
});
test.afterEach(() => {
  guard.assertClean("pages.spec.ts");
});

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

for (const width of [320, 390, 1440]) {
  test.describe("Browse actions at " + width, () => {
    test.use({ viewport: { width, height: 640 }, hasTouch: width < 500 });
    test("last page shows all actions without scrolling", async ({ page }) => {
      await page.goto("/");
      await expect(page.locator(".cm-content").first()).toBeVisible();
      await page.getByRole("button", { name: "System", exact: true }).click();
      await page.getByRole("button", { name: /Browse pages/ }).click();
      if (width < 500) await expect(page.getByLabel("Search pages")).not.toBeFocused();
      const trigger = page.getByRole("button", { name: /^More actions for/ }).last();
      await trigger.click();
      const trash = page.getByRole("menuitem", { name: "Move to trash" });
      await expect(trash).toBeInViewport({ ratio: 1 });
      await expect.poll(() => trash.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom - 2));
      })).toBe(true);
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    });
  });
}

test.describe("Phase 7E mobile Trash & Undo workflow", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("System -> Browse pages -> Last page -> Three-dot menu -> Move to trash -> Confirm -> Undo preserves metadata, goals, and calendar links", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        "sp:guest:goals",
        JSON.stringify({
          categories: [{ id: "cat-gym", name: "Gym", alias: "gym" }],
          goals: [
            {
              id: "goal-walk",
              categoryId: "cat-gym",
              name: "Walking",
              alias: "walking",
              method: "Quantity",
              unit: "steps",
              targets: [{ period: "weekly", amount: 35000, from: "2026-12-14" }],
            },
          ],
          entries: [],
        }),
      );
    });

    await page.goto("/");
    const editor = page.locator(".cm-content");
    await editor.waitFor();

    // Create a named page with a goal-linked, time-scheduled task
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("button", { name: "New page" }).click();
    await page.getByRole("button", { name: "Regular page" }).click();
    await page.getByLabel("Page name").fill("Training Plan");
    await page.getByRole("button", { name: "Create page" }).click();

    await editor.tap();
    await page.keyboard.insertText("- [ ] Morning walk @6am - @7am #walking\nNotes preserved");
    await expect(editor).toContainText("Notes preserved");

    // Full one-thumb mobile workflow: System -> Browse pages -> Last page -> Three-dot menu -> Move to trash -> Confirm -> Undo
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("button", { name: /Browse pages/ }).click();
    await expect(page.getByLabel("Search pages")).not.toBeFocused();

    const trigger = page.getByRole("button", { name: /^More actions for/ }).last();
    await trigger.click();

    const trashItem = page.getByRole("menuitem", { name: "Move to trash" });
    await expect(trashItem).toBeInViewport({ ratio: 1 });
    await trashItem.click();

    // Confirm move to trash
    await expect(page.getByRole("heading", { name: /Move .* to Trash\?/i })).toBeVisible();
    await page.getByRole("button", { name: "Move to trash" }).click();

    // Undo restores the page with all metadata, goal link, time link, and content intact
    const undoBtn = page.getByRole("dialog").getByRole("button", { name: "Undo" });
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();

    // Verify restored page appears in Browse list with original title and opens with full content
    await page.getByRole("button", { name: /Training Plan/ }).first().click();
    await expect(editor).toContainText("Morning walk");
    await expect(editor).toContainText("Notes preserved");
    await expect(page.locator(".sp-paper-time")).toHaveText("6:00–7:00 AM");
    await expect(page.locator(".sp-paper-goal")).toHaveText("Walking");
  });
});

test("first dated page actions escape a clipped, transformed list without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 738, height: 600 });
  await page.addInitScript(() => {
    localStorage.setItem("ephe:documents", JSON.stringify([
      { id: "daily", dateKey: "2026-12-14", content: "- [x] Bismillah", lastModified: 2 },
      { id: "regular", content: "", lastModified: 1 },
    ]));
  });
  await page.goto("/");
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("button", { name: /Browse pages/ }).click();
  const list = page.locator(".sp-dialog .sp-scroll");
  await expect(list.locator("[data-row-menu]")).toHaveCount(2);
  // A transform can turn an overflow ancestor into the containing block for fixed children.
  await page.addStyleTag({ content: ".sp-dialog .sp-scroll { transform: translateZ(0); }" });
  const before = await list.evaluate((el) => [el.scrollTop, el.scrollHeight]);
  await list.getByRole("button", { name: /More actions for .*December/ }).click();
  const trash = page.getByRole("menuitem", { name: "Move to trash" });
  await expect(trash).toBeInViewport({ ratio: 1 });
  expect(await list.evaluate((el) => [el.scrollTop, el.scrollHeight])).toEqual(before);
  const point = await trash.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.bottom - 4 };
  });
  await page.mouse.click(point.x, point.y);
  await expect(page.getByLabel("Confirm move to trash")).toBeVisible();
});

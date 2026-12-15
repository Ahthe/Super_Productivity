import { test, expect, type Page } from "@playwright/test";

async function goals(p: Page) {
  await p.keyboard.press("ControlOrMeta+k");
  const search = p.getByPlaceholder("Type a command or search...");
  await search.fill("Manage goals");
  await search.press("Enter");
  await expect(p.getByRole("dialog", { name: "Goals" })).toBeVisible();
}
async function create(p: Page, method: string) {
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  await goals(p);
  await p.getByRole("button", { name: "New goal" }).click();
  await p.getByPlaceholder("Walking", { exact: true }).fill("Walking");
  await p.getByPlaceholder("Gym").fill("Gym");
  await p.getByLabel("Track by").selectOption(method);
  await p.getByLabel(/Weekly/).fill(method === "Quantity" ? "35000" : "5");
  await p.getByRole("button", { name: "Save goal" }).click();
  await p.getByRole("button", { name: "Close", exact: true }).click();
  await p.locator(".cm-content").click();
}
test("duplicate tasks retain the correct linked block across rename, completion and reload", async ({ page: p }) => {
  await create(p, "Completion");
  await p.keyboard.insertText("#gym\n  #walking\n    - [ ] Walk\n    - [ ] Walk");
  const cal = p.getByRole("button", { name: /Calendar,/ });
  await cal.click();
  await p.getByLabel("Block time for a task").selectOption({ index: 2 });
  await p.getByText("Save block", { exact: true }).click();
  await expect(p.locator(".cal-block")).toContainText("Walk");
  await p.keyboard.press("Escape");
  await p.locator(".cm-content").focus();
  await p.keyboard.press("Control+End");
  await p.keyboard.insertText(" home");
  await p.locator(".cm-line .cursor-pointer").last().click();
  await goals(p);
  await expect(p.locator(".goals")).toContainText("1 / 5");
  await p.keyboard.press("Escape");
  await p.reload();
  await cal.click();
  await expect(p.locator(".cal-block")).toContainText("✓ Walk home");
  await p.locator(".cal-block").click();
  await p.getByRole("button", { name: "Reopen task" }).click();
  await expect(p.locator(".cal-block")).not.toContainText("✓");
  await p.keyboard.press("Escape");
  await expect(p.locator(".cm-content")).not.toContainText("[x]");
  await goals(p);
  await expect(p.locator(".goals")).toContainText("0 / 5");
});
test("copied checks give no credit and moving a linked task keeps its ID", async ({ page: p }) => {
  await create(p, "Completion");
  await p.keyboard.insertText("#walking\n  - [x] Already done\n  - [ ] First\n  - [ ] Second");
  const cal = p.getByRole("button", { name: /Calendar,/ });
  await cal.click();
  await p.getByLabel("Block time for a task").selectOption({ label: "Second" });
  await p.getByText("Save block", { exact: true }).click();
  await expect(p.locator(".cal-block")).toContainText("Second");
  await p.keyboard.press("Escape");
  await p.locator(".cm-content").focus();
  await p.keyboard.press("Control+End");
  await p.keyboard.press("Control+ArrowUp");
  await p.keyboard.press("End");
  await p.keyboard.insertText(" moved");
  await cal.click();
  await expect(p.locator(".cal-block")).toContainText("Second moved");
  await p.keyboard.press("Escape");
  await goals(p);
  await expect(p.locator(".goals")).toContainText("0 / 5");
});
test("quantity confirmation credits both goal and paper without changing Markdown", async ({ page: p }) => {
  await create(p, "Quantity");
  await p.keyboard.insertText("#gym\n  #walking\n    - [ ] Walk 4,500 steps");
  await p.locator(".cm-line .cursor-pointer").last().click();
  await expect(p.getByRole("spinbutton")).toHaveValue("4500");
  await p.getByRole("button", { name: "Save entry" }).click();
  await goals(p);
  await expect(p.locator(".goals")).toContainText("4,500 / 35,000");
});
test("bring a scheduled task forward without cloning it", async ({ page: p }) => {
  await p.addInitScript(() =>
    localStorage.setItem("ephe:documents", JSON.stringify([{ id: "regular", content: "", lastModified: 0 }])),
  );
  await create(p, "Completion");
  const run = async (name: string) => {
    await p.keyboard.press("ControlOrMeta+k");
    const search = p.getByPlaceholder("Type a command or search...");
    await search.fill(name);
    await search.press("Enter");
  };
  await run("New page");
  await p.getByLabel("Page date").fill("2020-01-02");
  await p.getByRole("button", { name: "Create page" }).click();
  await p.locator(".cm-content").click();
  await p.keyboard.insertText("#walking\n  - [ ] Loop");
  await run("Calendar");
  await p.getByLabel("Block time for a task").selectOption({ label: "Loop" });
  await p.getByText("Save block", { exact: true }).click();
  await expect(p.locator(".cal-block")).toContainText("Loop");
  await p.keyboard.press("Escape");
  await run("Review unfinished");
  await p.getByRole("checkbox", { name: /Loop/ }).check();
  await p.getByRole("button", { name: "Move to today" }).click();
  await p.getByRole("button", { name: "Undo", exact: true }).click();
  await p.getByRole("checkbox", { name: /Loop/ }).check();
  await p.getByRole("button", { name: "Move to today" }).click();
  await p.getByRole("button", { name: "Open today" }).click();
  await expect(p.getByRole("alert")).toHaveCount(0);
  await expect(p.locator(".cm-content")).toContainText("Loop Walking");
  await p.locator(".cm-line .cursor-pointer").last().click();
  await goals(p);
  await expect(p.locator(".goals")).toContainText("1 / 5");
  await p.keyboard.press("Escape");
  await run("New page");
  await p.getByLabel("Page date").fill("2020-01-02");
  await p.getByRole("button", { name: "Open existing page" }).click();
  await expect(p.locator(".cm-content")).not.toContainText("Loop");
  await run("Calendar");
  await expect(p.locator(".cal-block")).toContainText("✓ Loop");
});
test("instant flush preserves activity and Undo restores the same identity", async ({ page: p }) => {
  await p.addInitScript(() => localStorage.setItem("ephe:task-auto-flush-mode", JSON.stringify("instant")));
  await create(p, "Completion");
  await p.keyboard.insertText("#walking\n  - [ ] Lunch");
  await p.locator(".cm-line .cursor-pointer").last().click();
  await expect(p.locator(".cm-content")).not.toContainText("Lunch");
  await goals(p);
  await expect(p.locator(".goals")).toContainText("1 / 5");
  await p.keyboard.press("Escape");
  await p.locator(".cm-content").focus();
  await p.keyboard.press("Control+z");
  await expect(p.locator(".cm-content")).toContainText("Lunch");
});

test("a standalone Gym category survives an expiring Walking target", async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 11, 14, 12));
  await page.goto("/");
  await page.locator(".cm-content").waitFor();
  await goals(page);
  await page.getByRole("button", { name: "New category" }).click();
  await page.getByPlaceholder("Gym", { exact: true }).fill("Gym");
  await page.getByRole("button", { name: "Save category" }).click();
  await page.keyboard.press("Escape");
  const open = async () => {
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.locator(".cosmos-menu-panel").getByText("Dashboard").click();
    await page.locator(".dashboard nav").getByText("Gym").click();
  };
  await open();
  await page.getByRole("button", { name: "Add goal", exact: true }).click();
  await expect(page.getByPlaceholder("Gym", { exact: true })).toHaveValue("Gym");
  await page.getByPlaceholder("Walking", { exact: true }).fill("Walking");
  await page.getByLabel(/Monthly/).fill("35000");
  await page.getByLabel("This month only").check();
  await page.getByRole("button", { name: "Save goal" }).click();
  const row = page.getByRole("button", { name: "Open Walking" });
  await expect(row).toContainText("35,000 steps");
  await page.clock.setFixedTime(new Date(2027, 0, 1, 12));
  await page.reload();
  await open();
  await expect(row).toContainText("No current target");
});

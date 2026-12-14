import { test, expect } from "@playwright/test";
test.beforeEach(async ({ page: p }) => {
  await p.addInitScript(() => {
    const categories = [{ name: "Gym", id: "gym", alias: "gym" }];
    const goals = ["Walking", "Running"].map((name) => ({
      name,
      id: name,
      categoryId: "gym",
      unit: "steps",
      weekly: 35000,
      method: "Quantity",
      alias: name.toLowerCase(),
    }));
    localStorage.setItem("sp:guest:goals", JSON.stringify({ goals, categories, entries: [] }));
  });
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
});
test("literal text, escape, paste and code", async ({ page: p }) => {
  const menu = p.locator(".sp-commands");
  await p.keyboard.type("/");
  await expect(menu).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await p.keyboard.type(" https://example.org 1/2");
  await p.keyboard.press("Enter");
  await p.keyboard.type("/ ");
  await expect(menu).toHaveCount(0);
  await p.keyboard.insertText("\n/heatmap");
  await expect(menu).toHaveCount(0);
  await p.keyboard.insertText("\n~~~ts\n");
  await p.keyboard.type("/");
  await expect(menu).toHaveCount(0);
});
test("scoped modules, clean paper, remove and undo, pin survives reload", async ({ page: p }) => {
  const k = p.keyboard;
  await k.insertText("#gym\n  #walking\n    ");
  await k.type("/hea");
  await expect(p.locator(".sp-commands")).toContainText("Walking");
  await k.press("Enter");
  const widget = p.locator("[data-module]");
  await expect(widget.locator(".as-hc.now")).toBeVisible();
  await expect(p.locator(".cm-line")).toHaveCount(3);
  await expect(p.locator(".cm-line").last()).not.toContainText("/");
  await k.press("Backspace");
  await expect(widget).toBeFocused();
  await k.press("Backspace");
  await expect(widget).toHaveCount(0);
  await k.press("ControlOrMeta+z");
  await widget.getByLabel("Pin", { exact: true }).click();
  await widget.getByLabel("Collapse").click();
  await expect(widget.getByLabel("Expand")).toBeVisible();
  await p.reload();
  await expect(widget.getByLabel("Expand")).toBeVisible();
  await widget.getByLabel("Expand").click();
  await expect(widget).toContainText("Walking");
  await widget.focus();
  await k.press("Backslash");
  await expect(widget).toHaveCount(0);
  await k.type("/hea");
  await expect(p.locator(".sp-commands")).toContainText("Walking");
});
test("touch goal choice and live progress", async ({ browser }) => {
  const p = await browser.newPage({ hasTouch: true, viewport: { width: 390, height: 844 } });
  await p.addInitScript(() => {
    const categories = [{ name: "Gym", id: "gym", alias: "gym" }];
    const goals = ["Walking", "Running"].map((name) => ({
      name,
      id: name,
      categoryId: "gym",
      unit: "steps",
      weekly: 35000,
      method: "Quantity",
      alias: name.toLowerCase(),
    }));
    localStorage.setItem("sp:guest:goals", JSON.stringify({ goals, categories, entries: [] }));
  });
  await p.goto("/");
  await p.locator(".cm-content").tap();
  await p.keyboard.insertText("#gym\n  ");
  await p.keyboard.type("/");
  await p.getByRole("option", { name: /Goal progress/ }).tap();
  const widget = p.locator("[data-module]");
  await widget.locator("select").selectOption("Running");
  await widget.getByText("+ Log").tap();
  await p.getByRole("spinbutton").fill("2500");
  await p.getByText("Save entry").tap();
  await expect(widget).toContainText("2,500 of 35,000 steps");
  await widget.getByLabel("Remove module").tap();
  await expect(widget).toHaveCount(0);
  await expect
    .poll(() => p.evaluate(() => JSON.parse(localStorage.getItem("sp:guest:goals") ?? "{}").entries[0].amount))
    .toBe(2500);
  await p.close();
});
test("dashboard and agenda are temporary", async ({ page: p }) => {
  const k = p.keyboard;
  await k.type("/");
  await k.press("ArrowDown");
  await k.press("Enter");
  await expect(p.locator(".sp-inline")).toContainText("Daily streak");
  await k.type("/calendar");
  await k.press("Enter");
  await expect(p.locator(".sp-agenda")).toContainText("No time blocks");
  await p.locator(".sp-agenda button").click();
  await expect(p.locator("dialog.calendar")).toBeVisible();
  await k.press("Escape");
  await p.reload();
  await p.locator(".cm-content").waitFor();
  await expect(p.locator("[data-module]")).toHaveCount(0);
});

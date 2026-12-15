import { expect, test, type Page } from "@playwright/test";

async function open(p: Page, text = "") {
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  if (text) {
    await p.locator(".cm-content").click();
    await p.keyboard.insertText(text);
  }
  await p.getByRole("button", { name: /Calendar,/ }).click();
  await p.locator(".cal-day").first().waitFor();
}
test("drag a paper task into the week, undo and schedule again", async ({ page: p }) => {
  await open(p, "- [ ] Quiet reading");
  await p.getByText(/Unscheduled ·/).click();
  const handle = p.locator(".cal-tray button").first();
  const rect = await p.locator(".cal-day").nth(2).boundingBox();
  if (!rect) throw Error();
  await handle.hover();
  await p.mouse.down();
  await p.mouse.move(rect.x + 20, rect.y + 545, { steps: 12 });
  await expect(p.locator(".cal-preview")).toContainText("09:00 – 09:30");
  await p.mouse.up();
  await expect(p.locator(".cal-block")).toContainText("Quiet reading");
  await p.getByText("Undo", { exact: true }).click();
  await expect(p.locator(".cal-block")).toHaveCount(0);
  await p.getByText(/Unscheduled ·/).click();
  await p.getByText("Schedule", { exact: true }).click();
  await p.getByText("Save block").click();
  await expect(p.locator(".cal-block")).toHaveCount(1);
});
test("phone tap to place, drag handle, agenda and return to paper", async ({ browser }) => {
  const p = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 740 } });
  await open(p, "- [ ] Call home");
  await p.getByText(/Unscheduled ·/).tap();
  await p.locator(".cal-tray button").first().tap();
  await expect(p.getByText(/Tap a time/)).toBeVisible();
  const rect = await p.locator(".cal-day").boundingBox();
  if (!rect) throw Error();
  await p.touchscreen.tap(rect.x + 30, rect.y + 545);
  await expect(p.locator(".cal-block")).toContainText("09:00 – 09:30");
  const box = await p.locator(".cal-grip").boundingBox();
  if (!box) throw Error();
  const c = await p.context().newCDPSession(p);
  for (const [type, dy] of [
    ["touchStart", 0],
    ["touchMove", 20],
    ["touchMove", 60],
    ["touchEnd", 60],
  ] as const)
    await c.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x: box.x + 12, y: box.y + 10 + dy }],
    });
  await expect(p.locator(".cal-preview")).toHaveCount(0);
  await expect(p.locator(".cal-block[data-dragging=false]")).toContainText("10:00 – 10:30");
  await expect(p.locator(".cal-block")).toHaveAttribute("aria-label", /10:00/);
  await p.getByRole("button", { name: "Agenda", exact: true }).tap();
  await expect(p.locator(".cal-agenda")).toContainText("Call home");
  await p.getByRole("button", { name: "Day", exact: true }).tap();
  const scroller = p.locator(".cal-scroll");
  const before = await scroller.evaluate((e) => e.scrollTop);
  const body = await p.locator(".cal-block").boundingBox();
  if (!body) throw Error();
  for (const [type, dy] of [
    ["touchStart", 0],
    ["touchMove", -45],
    ["touchMove", -80],
    ["touchEnd", -80],
  ] as const)
    await c.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x: body.x + 30, y: body.y + 8 + dy }],
    });
  await expect.poll(() => scroller.evaluate((e) => e.scrollTop)).toBeGreaterThan(before);
  await expect(p.locator(".cal-block")).toContainText("10:00 – 10:30");

  await p.getByLabel("Back to paper").tap();
  await expect(p.locator(".cm-content")).toContainText("Call home");
  await p.close();
});
test("overnight is one editable block on both days", async ({ page: p }) => {
  await open(p, "- [ ] Night shift @11pm - @1am");
  await p.getByRole("button", { name: "Day", exact: true }).click();
  await expect(p.locator(".cal-block")).toContainText("23:00 – 24:00");
  await p.getByLabel("Next", { exact: true }).click();
  await expect(p.locator(".cal-block")).toContainText("00:00 – 01:00");
  await p.locator(".cal-block").click();
  await expect(p.getByLabel("Start", { exact: true })).toHaveValue("23:00");
  await p.getByText("Delete", { exact: true }).click();
  await p.getByLabel("Previous", { exact: true }).click();
  await expect(p.locator(".cal-block")).toHaveCount(0);
});
test("New York spring gap and fall repeated time", async ({ browser }) => {
  const p = await browser.newPage({ timezoneId: "America/New_York" });
  await open(p);
  await p.locator(".cal-new").click();
  const form = p.getByRole("dialog", { name: "Time block", exact: true });
  await form.getByLabel("Title").fill("Early train");
  await form.getByLabel("Date", { exact: true }).fill("2026-03-08");
  await form.getByLabel("Start", { exact: true }).fill("02:30");
  await expect(form).toContainText("Try 03:00");
  await expect(form.getByText("Save block")).toBeDisabled();
  await form.getByLabel("Date", { exact: true }).fill("2026-11-01");
  await form.getByLabel("Start", { exact: true }).fill("01:30");
  await expect(form.getByText("Save block")).toBeDisabled();
  await form.getByLabel(/Start occurs twice/).selectOption({ index: 2 });
  await form.getByText("Save block").click();
  await p.getByLabel("Jump to date").fill("2026-11-01");
  await p.locator(".cal-block").click();
  await expect(form.getByLabel(/Start occurs twice/).locator("option:checked")).toContainText("Second");
  await p.close();
});

test("scoped inline agenda opens the linked day and clears the filter", async ({ page: p }) => {
  await p.addInitScript(() =>
    localStorage.setItem(
      "sp:guest:goals",
      JSON.stringify({ goals: [], entries: [], categories: [{ id: "g", alias: "gym", name: "Gym" }] }),
    ),
  );
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  await p.keyboard.insertText("- [ ] Coffee @8am 30m\n#gym\n  - [ ] Swim @9am 1h\n  ");
  await p.keyboard.type("/calendar");
  await p.keyboard.press("Enter");
  await expect(p.locator(".sp-agenda")).toContainText("Swim");
  await expect(p.locator(".sp-agenda")).not.toContainText("Coffee");
  await p.locator(".sp-agenda button").first().click();
  await expect(p.locator(".cal-block")).toHaveCount(1);
  await p.getByLabel("Clear filter").click();
  await expect(p.locator(".cal-block")).toHaveCount(2);
  await p.getByLabel("Back to paper").click();
  await expect(p.locator(".sp-agenda")).toContainText("Swim");
});
test("a removed timed task offers to keep the block and instant flush retains a checked block", async ({ page: p }) => {
  await p.addInitScript(() => localStorage.setItem("ephe:task-auto-flush-mode", JSON.stringify("instant")));
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  await p.keyboard.insertText("- [ ] Lunch @12pm 1h");
  await p.locator(".cm-line .cursor-pointer").last().click();
  await expect(p.locator(".cm-content")).not.toContainText("Lunch");
  await p.getByRole("button", { name: /Calendar,/ }).click();
  await expect(p.locator(".cal-block")).toContainText("✓ Lunch");
  await p.getByLabel("Back to paper").click();
  await p.locator(".cm-content").focus();
  await p.keyboard.insertText("- [ ] Run @8am 1h");
  await p.keyboard.press("Control+a");
  await p.keyboard.press("Backspace");
  await p.getByRole("button", { name: /Calendar,/ }).click();
  await p.getByText("Keep standalone").click();
  await expect(p.locator(".cal-block")).toHaveCount(2);
  await p.reload();
  await p.getByRole("button", { name: /Calendar,/ }).click();
  await expect(p.locator(".cal-block")).toHaveCount(2);
  await expect(p.getByText("Keep standalone")).toHaveCount(0);
});

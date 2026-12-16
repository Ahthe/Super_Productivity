import { test, expect } from "@playwright/test";
test("dashboard switches scope, logs to the selected goal and inspects activity", async ({ page: p }) => {
  await p.addInitScript(() => {
    const categories = ["Gym", "Study", "Work", "Faith", "Family"].map((name) => ({
      id: name,
      name,
      alias: name.toLowerCase(),
    }));
    const goals = ["Walking", "Running"].map((name) => ({
      id: name,
      name,
      categoryId: "Gym",
      method: "Quantity",
      unit: "steps",
      alias: name.toLowerCase(),
      weekly: 35000,
      monthly: 140000,
    }));
    localStorage.setItem("sp:guest:goals", JSON.stringify({ goals, categories, entries: [] }));
  });
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  await p.keyboard.insertText("Keep this paper");
  await p.keyboard.press("ControlOrMeta+k");
  const search = p.getByPlaceholder("Type a command or search...");
  await search.fill("Dashboard");
  await search.press("Enter");
  const dash = p.locator(".dashboard");
  await expect(dash.getByText("Active days this week")).toBeVisible();
  await p.keyboard.press("1");
  await expect(dash.getByRole("button", { name: "Open Walking" })).toBeVisible();
  await dash.getByRole("button", { name: "Open Running" }).click();
  await dash.getByRole("button", { name: "Log", exact: true }).click();
  await p.getByRole("spinbutton").fill("3500");
  await p.getByRole("button", { name: "Save entry" }).click();
  await expect(dash.getByText("3,500 of 35,000 steps")).toBeVisible();
  await expect(dash.locator(".as-goal-percent")).toHaveText("10");
  await dash.getByText("Month", { exact: true }).click();
  await expect(dash.getByText("3,500 of 140,000 steps")).toBeVisible();
  await expect(dash.locator(".as-goal-percent")).toHaveText("3");
  await dash.locator(".as-hc.now").focus();
  await p.keyboard.press("ArrowLeft");
  await p.keyboard.press("ArrowRight");
  await p.keyboard.press("Enter");
  await expect(dash.getByRole("button", { name: "Remove" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(dash.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await dash.getByRole("button", { name: "All Gym" }).click();
  await expect(dash.getByRole("button", { name: "Open Running" })).toContainText("3,500");
  await p.keyboard.press("0");
  await expect(dash.getByText("1 of 7 days")).toBeVisible();
  await expect(dash.locator(".as-goal-percent")).toHaveText("14");
  await p.keyboard.press("Escape");
  await expect(p.locator(".cm-content")).toHaveText("Keep this paper");
});
test("empty mobile dashboard and first goal creation", async ({ browser }) => {
  const p = await browser.newPage({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 320, height: 710 },
    reducedMotion: "reduce",
  });
  await p.goto("/");
  await p.getByRole("button", { name: "System", exact: true }).tap();
  await p
    .locator(".cosmos-menu-panel")
    .getByRole("button", { name: /Dashboard/ })
    .tap();
  await expect(p.getByText("0 of 7 days")).toBeVisible();
  expect(await p.locator(".dashboard").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await p.getByRole("button", { name: "New goal" }).tap();
  await expect(p.getByRole("dialog", { name: "Goals", exact: true })).toBeVisible();
  await p.close();
});

test("first-day heatmap is selectable, responsive and remembered", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const open = async () => {
    await page.goto("/");
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.locator(".cosmos-menu-panel").getByText("Dashboard").click();
  };
  await open();
  const dash = page.locator(".dashboard");
  const view = dash.getByRole("group", { name: "Activity view" });
  await view.getByText("Heatmap").click();
  await expect(dash.getByText("Last 39 weeks")).toBeVisible();
  await expect(dash.locator(".as-hc.now")).toHaveCount(1);
  await expect(dash.locator(".as-coral .lucide-flame")).toBeVisible();
  await expect(dash.locator(".as-root")).toHaveCSS("--as-coral", "#1fae86");
  await page.setViewportSize({ width: 320, height: 680 });
  await expect(dash.getByText("Last 39 weeks")).toHaveCount(0);
  expect(await dash.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await open();
  await expect(view.getByText("Heatmap")).toHaveAttribute("aria-pressed", "true");
  await expect(view.getByText("Heatmap")).toHaveCSS("white-space", "nowrap");
  await view.getByText("Calendar").click();
  await expect(dash.locator(".as-hc.now[data-month]")).toBeVisible();
});

test("Gym keeps category history for one or six goals and filters the log chooser", async ({ page }) => {
  await page.addInitScript(() => {
    const categories = ["Gym", "Study"].map(name => ({ id: name, name, alias: name.toLowerCase() }));
    const goals = ["Walking", "Weights", "Running", "Bike", "Swim", "Yoga", "Books"].map(name => ({
      id: name, name, alias: name.toLowerCase(), method: "Quantity", monthly: 35000,
      unit: name === "Walking" ? "steps" : "minutes", categoryId: name === "Books" ? "Study" : "Gym",
    }));
    localStorage.setItem("sp:guest:goals", JSON.stringify({ goals, categories, entries: [] }));
  });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/");
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.locator(".cosmos-menu-panel").getByText("Dashboard").click();
  const dash = page.locator(".dashboard");
  await dash.getByRole("button", { name: /Study/ }).click();
  await expect(dash.getByRole("button", { name: "Open Books" })).toBeVisible();
  await dash.getByRole("button", { name: /Gym/ }).click();
  await expect(dash.locator(".category-goal")).toHaveCount(3);
  await dash.getByText("View all 6").click();
  await dash.getByRole("button", { name: "Open Yoga" }).click();
  await expect(dash.getByRole("heading", { name: "Monthly goal", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dash.getByText("View all 6")).toBeVisible();
  await dash.getByRole("button", { name: "Log", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Log progress" });
  await expect(sheet).toContainText("Walking");
  await expect(sheet).not.toContainText("Books");
  expect(await dash.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
});

test("mobile category colors persist independently and leave Overview jade", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 710 });
  const open = async () => {
    await page.goto("/");
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.locator(".cosmos-menu-panel").getByText("Dashboard").click();
  };
  await open();
  const dash = page.locator(".dashboard");
  const card = dash.locator(".as-root");
  const goals = page.getByRole("dialog", { name: "Goals", exact: true });
  await dash.getByRole("button", { name: "Goals", exact: true }).click();
  await goals.getByRole("button", { name: "New category" }).click();
  await page.getByPlaceholder("Gym", { exact: true }).fill("Gym");
  await page.getByRole("button", { name: "Ocean", exact: true }).click();
  await page.getByRole("button", { name: "Save category" }).click();
  await goals.getByRole("button", { name: /Change color for Gym, Ocean/ }).click();
  await goals.getByRole("button", { name: "Iris", exact: true }).click();
  expect(await goals.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await goals.getByRole("button", { name: "Close", exact: true }).click();
  await dash.getByRole("navigation").getByText("Gym").click();
  await expect(card).toHaveCSS("--as-coral", "#9780ec");
  await open();
  await expect(card).toHaveCSS("--as-coral", "#1fae86");
  await dash.getByRole("navigation").getByText("Gym").click();
  await expect(card).toHaveCSS("--as-coral", "#9780ec");
});

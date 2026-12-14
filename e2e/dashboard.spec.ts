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
  await dash.getByRole("combobox").selectOption("Running");
  await dash.getByRole("button", { name: "Log", exact: true }).click();
  await p.getByRole("spinbutton").fill("3500");
  await p.getByRole("button", { name: "Save entry" }).click();
  await expect(dash.getByText("3,500 of 35,000 steps")).toBeVisible();
  await dash.getByText("Month", { exact: true }).click();
  await expect(dash.getByText("3,500 of 140,000 steps")).toBeVisible();
  await dash.locator(".as-hc.now").focus();
  await p.keyboard.press("ArrowLeft");
  await p.keyboard.press("ArrowRight");
  await p.keyboard.press("Enter");
  await expect(dash.getByRole("button", { name: "Remove" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(dash.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await p.keyboard.press("0");
  await expect(dash.getByText("1 of 7 days")).toBeVisible();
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

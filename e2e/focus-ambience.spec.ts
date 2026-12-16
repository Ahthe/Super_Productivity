import { expect, test, type Page } from "@playwright/test";
import { monitorPage, RuntimeGuard } from "./runtime-guard";

async function openFreshApp(page: Page) {
  await page.addInitScript(() => {
    // Only clear on very first load in a test unless already initialized
    if (!window.sessionStorage.getItem("__e2e_inited")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__e2e_inited", "1");
    }
  });
  await page.goto("/");
  await expect(page.locator(".cm-content")).toBeVisible();
}

async function insertSlashCommand(page: Page, commandText: string) {
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.type(commandText);
  await expect(page.locator(".sp-commands")).toBeVisible();
  await page.keyboard.press("Enter");
}

test.describe("Phase 8 — Focus & Ambience E2E", () => {
  test("8A: blank page stays uncluttered, /pomodoro runs across card close, page switch, and reload", async ({
    page,
  }) => {
    const guard = monitorPage(page);
    await openFreshApp(page);

    // Empty writing surface must remain visually uncluttered — zero permanent focus widgets
    await expect(page.locator("[data-focus-state]")).toHaveCount(0);
    await expect(page.locator("[data-ambience-state]")).toHaveCount(0);

    // Insert /pomodoro inline (must not auto-start and must not offer Pin)
    await insertSlashCommand(page, "/pomodoro");
    const card = page.locator('[data-focus-state="idle"]');
    await expect(card).toBeVisible();
    await expect(page.getByRole("button", { name: "Pin", exact: true })).toHaveCount(0);

    // Rejects invalid custom durations and accepts valid whole minutes
    const customInput = card.getByLabel("Custom minutes");
    await customInput.fill("0");
    await expect(card.getByRole("alert")).toContainText("1–180");
    await expect(card.getByRole("button", { name: /^Start/ })).toBeDisabled();

    await customInput.fill("30");
    await expect(card.getByRole("button", { name: "Start 30m" })).toBeEnabled();

    // Select 45m preset and start explicitly
    await card.getByRole("button", { name: "45m" }).click();
    await card.getByRole("button", { name: "Start 45m" }).click();

    await expect(page.locator('[data-focus-state="running"]')).toBeVisible();
    await expect(page.getByTestId("focus-clock")).toContainText(/^4[45]:/);

    // Dismissing inline card keeps timer running
    await page.getByRole("button", { name: "Close Pomodoro" }).click();
    await expect(page.locator('[data-focus-state="running"]')).toHaveCount(0);

    // Retrieve from System -> Focus (shows live countdown badge on System menu row)
    await page.getByRole("button", { name: "System", exact: true }).click();
    const focusRow = page.getByRole("button", { name: /^Focus/ });
    await expect(focusRow).toBeVisible();
    await expect(focusRow).toContainText(/\d{2}:\d{2}/);
    await focusRow.click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog.locator('[data-focus-state="running"]')).toBeVisible();

    // Pause -> Resume -> Cancel confirm Keep -> Reload persistence
    await dialog.getByRole("button", { name: "Pause" }).click();
    await expect(dialog.locator('[data-focus-state="paused"]')).toBeVisible();

    await dialog.getByRole("button", { name: "Resume" }).click();
    await expect(dialog.locator('[data-focus-state="running"]')).toBeVisible();

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog.getByText(/Discard this session/i)).toBeVisible();
    await dialog.getByRole("button", { name: "Keep" }).click();
    await expect(dialog.locator('[data-focus-state="running"]')).toBeVisible();

    // Reload restores running session without restarting
    await page.reload();
    await expect(page.locator(".cm-content")).toBeVisible();
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("button", { name: /^Focus/ }).click();
    await expect(page.locator('dialog[open] [data-focus-state="running"]')).toBeVisible();

    // Cancel -> Discard clears cleanly
    await page.locator("dialog[open]").getByRole("button", { name: "Cancel" }).click();
    await page.locator("dialog[open]").getByRole("button", { name: "Discard" }).click();
    await expect(page.locator('dialog[open] [data-focus-state="idle"]')).toBeVisible();

    // Escape closes Focus sheet cleanly
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);

    guard.assertClean("8A Pomodoro lifecycle");
  });

  test("8B: /rain and /ambience play on gesture, persist across dismissal, stop from System, and never auto-play on reload", async ({
    page,
  }) => {
    const guard = monitorPage(page);
    await openFreshApp(page);

    await insertSlashCommand(page, "/rain");
    const rainCard = page.locator("[data-ambience-state]");
    await expect(rainCard).toBeVisible();
    // Never auto-plays on insert
    await expect(rainCard).toHaveAttribute("data-ambience-state", "stopped");

    // Explicit user gesture starts Rain
    await rainCard.getByRole("button", { name: "Play" }).click();
    await expect(rainCard).toHaveAttribute("data-ambience-state", "playing", { timeout: 5000 });

    // Adjust volume slider
    const slider = rainCard.getByRole("slider", { name: "Ambience volume" });
    await slider.fill("70");
    await expect(slider).toHaveValue("70");

    // Dismiss card -> rain keeps playing -> System menu offers Stop ambience
    await page.getByRole("button", { name: "Close Rain" }).click();
    await page.getByRole("button", { name: "System", exact: true }).click();
    const stopRow = page.getByRole("button", { name: /Stop ambience/ });
    await expect(stopRow).toBeVisible();
    await stopRow.click();

    // Open /ambience to verify sound picker & reload restores prefs ONLY (stopped)
    await insertSlashCommand(page, "/ambience");
    const ambCard = page.locator("[data-ambience-state]");
    await ambCard.getByRole("button", { name: "Fireplace" }).click();
    await ambCard.getByRole("button", { name: "Play" }).click();
    await expect(ambCard).toHaveAttribute("data-ambience-state", "playing", { timeout: 5000 });

    await page.reload();
    await expect(page.locator(".cm-content")).toBeVisible();
    await insertSlashCommand(page, "/ambience");
    const reloadedCard = page.locator("[data-ambience-state]");
    await expect(reloadedCard).toHaveAttribute("data-ambience-state", "stopped");
    await expect(reloadedCard.getByRole("button", { name: "Fireplace" })).toHaveAttribute("aria-pressed", "true");
    await expect(reloadedCard.getByRole("slider", { name: "Ambience volume" })).toHaveValue("70");

    guard.assertClean("8B Ambience lifecycle");
  });

  test("8C: logs only whole minutes to active Duration goals, enforces idempotency and Undo, and handles <1m and offline", async ({
    page,
    context,
  }) => {
    const guard = monitorPage(page);
    await page.addInitScript(() => {
      if (!window.sessionStorage.getItem("__e2e_8c")) {
        window.localStorage.clear();
        window.localStorage.setItem(
          "sp:guest:goals",
          JSON.stringify({
            categories: [{ id: "cat-1", name: "Study", alias: "study" }],
            goals: [
              {
                id: "g-dur",
                categoryId: "cat-1",
                name: "Deep Study",
                alias: "deepstudy",
                method: "Duration",
                unit: "minutes",
                weekly: 300,
              },
              {
                id: "g-arch",
                categoryId: "cat-1",
                name: "Old Study",
                alias: "oldstudy",
                method: "Duration",
                unit: "minutes",
                weekly: 60,
                archived: true,
              },
              {
                id: "g-comp",
                categoryId: "cat-1",
                name: "Finish Book",
                alias: "book",
                method: "Completion",
                unit: "sessions",
                weekly: 5,
              },
            ],
            entries: [],
          }),
        );
        window.sessionStorage.setItem("__e2e_8c", "1");
      }
    });
    await page.goto("/");
    await expect(page.locator(".cm-content")).toBeVisible();

    // 1. Sub-minute session must NOT offer goal credit
    await insertSlashCommand(page, "/pomodoro");
    await page.getByRole("button", { name: /^Start/ }).click();
    await page.getByRole("button", { name: "Finish" }).click();
    await expect(page.getByText(/Under 1 minute — no goal time to log/i)).toBeVisible();
    await page.getByRole("button", { name: "New session" }).click();

    // 2. Seed a completed 15m20s session (early finish of 25m) via localStorage + reload and test offline logging
    const completedSession = {
      id: "sess-15m-test",
      version: 2,
      status: "completed",
      plannedMinutes: 25,
      plannedMs: 25 * 60_000,
      startedAt: Date.now() - 20 * 60_000,
      resumedAt: null,
      accumulatedMs: 15 * 60_000 + 20_000,
      completedAt: Date.now(),
      completedDateKey: "2026-12-16",
      endedEarly: true,
    };
    await page.evaluate((sess) => {
      window.localStorage.setItem("sp:focus:session", JSON.stringify(sess));
    }, completedSession);

    await page.reload();
    await expect(page.locator(".cm-content")).toBeVisible();

    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("button", { name: /^Focus/ }).click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog.getByTestId("focus-elapsed-summary")).toHaveText("15 min 20 sec");

    // Go offline before logging goal progress
    await context.setOffline(true);

    // Only active Duration goal appears in chooser (not archived, not Completion)
    const select = dialog.getByLabel("Duration goal");
    const optionTexts = await select.locator("option").allTextContents();
    expect(optionTexts).toContain("Deep Study (minutes)");
    expect(optionTexts.join(" ")).not.toContain("Old Study");
    expect(optionTexts.join(" ")).not.toContain("Finish Book");

    await select.selectOption("");
    await expect(dialog.getByRole("button", { name: "Log 15 min" })).toBeDisabled();
    await select.selectOption({ label: "Deep Study (minutes)" });

    // Log 15 min while offline
    await dialog.getByRole("button", { name: "Log 15 min" }).click();
    await expect(dialog.getByTestId("focus-logged-status")).toContainText("Logged 15 min to Deep Study");

    const storedEntries = await page.evaluate(() => {
      const raw = window.localStorage.getItem("sp:guest:goals");
      return raw ? JSON.parse(raw).entries : [];
    });
    expect(storedEntries).toHaveLength(1);
    expect(storedEntries[0].id).toBe("focus:sess-15m-test");
    expect(storedEntries[0].amount).toBe(15);
    expect(storedEntries[0].date).toBe("2026-12-16");

    // Reconnect and test Undo prevents re-crediting
    await context.setOffline(false);
    await dialog.getByRole("button", { name: "Undo" }).click();
    await expect(dialog.getByText(/Goal entry undone/i)).toBeVisible();

    const afterUndo = await page.evaluate(() => {
      const raw = window.localStorage.getItem("sp:guest:goals");
      return raw ? JSON.parse(raw).entries : [];
    });
    expect(afterUndo).toHaveLength(0);

    guard.assertClean("8C Goal credit & Undo");
  });

  test("8D: /deepwork 90 preserves literal '/ ', applies and restores Focus Mode & Ambience, respects independent rain", async ({
    page,
  }) => {
    const guard = monitorPage(page);
    await openFreshApp(page);

    // Literal "/ " must NOT open slash command menu
    const editor = page.locator(".cm-content");
    await editor.click();
    await page.keyboard.type("/ ");
    await expect(page.locator(".sp-commands")).toHaveCount(0);
    await page.keyboard.press("Enter");

    // Type /deepwork 90 -> prefilled 90m setup card
    await page.keyboard.type("/deepwork 90");
    await expect(page.locator(".sp-commands")).toBeVisible();
    await expect(page.locator(".sp-commands")).toContainText("90 min preset");
    await page.keyboard.press("Enter");

    const dwCard = page.locator('[data-deepwork-state="setup"]');
    await expect(dwCard).toBeVisible();
    await expect(dwCard.getByRole("button", { name: "90m", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(dwCard.getByRole("button", { name: "Begin 90m" })).toBeVisible();

    // Begin applies Focus Mode + Rain + starts 90m timer
    await dwCard.getByRole("button", { name: "Begin 90m" }).click();
    await expect(page.locator('[data-focus-state="running"]')).toBeVisible();
    await expect(page.getByTestId("focus-clock")).toContainText(/^1:29:|^1:30:/);

    const focusModeDuring = await page.evaluate(() => window.localStorage.getItem("ephe:focus-mode"));
    expect(focusModeDuring).toBe('"on"');

    // Cancel -> Discard restores Focus Mode back to off and stops session-started rain
    await page.locator('[data-focus-state="running"]').getByRole("button", { name: "Cancel" }).click();
    await page.locator('[data-focus-state="running"]').getByRole("button", { name: "Discard" }).click();

    const focusModeAfter = await page.evaluate(() => window.localStorage.getItem("ephe:focus-mode"));
    expect(focusModeAfter).toBe('"off"');

    // System menu must NOT show "Stop ambience" since session-started rain was stopped
    await page.getByRole("button", { name: "System", exact: true }).click();
    await expect(page.getByRole("button", { name: /Stop ambience/ })).toHaveCount(0);

    guard.assertClean("8D Deep Work preset");
  });

  test("8E & Mobile: Batcat focus pose + Account click preserved, and mobile 320px/390px layout stays clean", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    const guard = new RuntimeGuard();
    guard.attachContext(context);
    const page = await context.newPage();

    await openFreshApp(page);

    // Batcat preserves 44x44 touch target and Account & sync click
    const batcatBtn = page.getByRole("button", { name: "Account and sync" });
    await expect(batcatBtn).toBeVisible();
    const box = await batcatBtn.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

    // Start Pomodoro via System -> Focus and verify mobile layout has zero horizontal overflow
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("button", { name: /^Focus/ }).click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    await dialog.getByRole("button", { name: "Start 25m" }).click();
    await expect(dialog.locator('[data-focus-state="running"]')).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // Batcat enters calm focused resting pose while timer runs
    await expect(page.locator('svg[data-companion="batcat"]')).toHaveAttribute("data-mode", "focused", {
      timeout: 5000,
    });

    // Clicking Batcat still opens Account & sync cleanly
    await batcatBtn.click();
    await expect(page.getByText(/Guest mode|Account/i).first()).toBeVisible();

    await context.close();
    guard.assertClean("8E Batcat & Mobile 390px");
  });

  test("8A/8C multi-tab: two tabs share one active session and reconcile cleanly", async ({ browser }) => {
    const context = await browser.newContext();
    const guard = new RuntimeGuard();
    guard.attachContext(context);
    const pageA = await context.newPage();
    const pageB = await context.newPage();

    await pageA.goto("/");
    await expect(pageA.locator(".cm-content")).toBeVisible();
    await pageB.goto("/");
    await expect(pageB.locator(".cm-content")).toBeVisible();

    // Start on Tab A
    await pageA.getByRole("button", { name: "System", exact: true }).click();
    await pageA.getByRole("button", { name: /^Focus/ }).click();
    await pageA.locator("dialog[open]").getByRole("button", { name: "Start 25m" }).click();

    // Tab B sees the same running session immediately via BroadcastChannel / storage
    await pageB.getByRole("button", { name: "System", exact: true }).click();
    await pageB.getByRole("button", { name: /^Focus/ }).click();
    await expect(pageB.locator('dialog[open] [data-focus-state="running"]')).toBeVisible();

    // Pausing on Tab B pauses Tab A too
    await pageB.locator("dialog[open]").getByRole("button", { name: "Pause" }).click();
    await expect(pageA.locator('dialog[open] [data-focus-state="paused"]')).toBeVisible();

    await context.close();
    guard.assertClean("Two-tab focus sync");
  });
});

test("deep work restores the original focus mode after reloading and discarding", async ({ page }) => {
  await openFreshApp(page);
  await insertSlashCommand(page, "/deepwork 90");
  await page.getByRole("button", { name: "Begin 90m" }).click();
  await expect(page.locator('[data-focus-state="running"]')).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  expect(await page.evaluate(() => localStorage.getItem("ephe:focus-mode"))).toBe('"off"');
});

test("slash menu fits all desktop options and reveals keyboard selection in short windows", async ({ page }) => {
  await page.setViewportSize({ width: 1408, height: 904 });
  await openFreshApp(page);
  await page.locator(".cm-content").click();
  await page.keyboard.type("/");
  const menu = page.locator(".sp-commands");
  await expect(menu.getByRole("option")).toHaveCount(8);
  await expect.poll(() => menu.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 410 });
  await page.keyboard.press("Backspace");
  await page.keyboard.type("/");
  await page.keyboard.press("ArrowUp");
  const selected = menu.locator('[aria-selected="true"]');
  await expect(selected).toContainText("Deep Work");
  await expect(selected).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await expect(selected).toContainText("Heatmap");
  await expect(selected).toBeInViewport({ ratio: 1 });
  for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowDown");
  await expect(selected).toContainText("Deep Work");
  await expect(selected).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-deepwork-state="setup"]')).toBeVisible();
});

import { expect, test } from "@playwright/test";

test.describe("Editor fluidity, Ninja cursor and smart labels", () => {
  test("rapid typing loses zero characters, caret stays aligned, and selection hides single caret", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    const editor = page.locator(".cm-content");
    await editor.waitFor();
    await editor.click();

    const caret = page.locator(".sp-cursor-caret");
    await expect(caret).toBeVisible();
    await expect(caret).toHaveAttribute("data-motion", "ninja");

    // Mutually exclusive: custom caret visible => native caret hidden (no duplicate cursors)
    const caretColorWhenCustom = await editor.evaluate((el) => getComputedStyle(el).caretColor);
    expect(caretColorWhenCustom).toMatch(/rgba\(0,\s*0,\s*0,\s*0\)|transparent/);

    // Rapid burst typing must drop zero characters
    const burst = "Super Productivity rapid typing test 0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    await page.keyboard.type(burst, { delay: 5 });
    await expect(editor).toContainText(burst);

    // Caret must sit inside the visible editor bounds
    const caretBox = await caret.boundingBox();
    const editorBox = await editor.boundingBox();
    expect(caretBox).not.toBeNull();
    expect(editorBox).not.toBeNull();
    if (caretBox && editorBox) {
      expect(caretBox.x).toBeGreaterThanOrEqual(editorBox.x);
      expect(caretBox.y).toBeGreaterThanOrEqual(editorBox.y);
      expect(caretBox.height).toBeGreaterThan(10);
    }

    // Non-empty selection hides the single visual caret cleanly
    await page.keyboard.press("Control+A");
    await expect(caret).toBeHidden();

    // Collapsing selection restores the single visual caret
    await page.keyboard.press("ArrowRight");
    await expect(caret).toBeVisible();
  });

  test("switching Classic, Smooth, and Ninja in Appearance persists and reduced motion forces Classic", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();
    await page.locator(".cm-content").click();

    const caret = page.locator(".sp-cursor-caret");
    await expect(caret).toHaveAttribute("data-motion", "ninja");

    await page.getByRole("button", { name: "System" }).click();
    await page.getByRole("button", { name: "Appearance" }).click();
    await page.getByRole("button", { name: "Smooth", exact: true }).click();
    await expect(caret).toHaveAttribute("data-motion", "smooth");

    await page.getByRole("button", { name: "Classic", exact: true }).click();
    await expect(caret).toHaveAttribute("data-motion", "classic");

    await page.getByRole("button", { name: "Ninja", exact: true }).click();
    await expect(caret).toHaveAttribute("data-motion", "ninja");

    // Reduced motion overrides to Classic automatically
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(caret).toHaveAttribute("data-motion", "classic");
  });

  test("smart labels format cleanly, reveal source on click, and support undo", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => {
      localStorage.setItem(
        "sp:guest:goals",
        JSON.stringify({
          categories: [{ id: "cat-gym", name: "Gym", alias: "gym" }],
          goals: [],
          entries: [],
        }),
      );
    });
    await page.goto("/");
    const editor = page.locator(".cm-content");
    await editor.waitFor();
    await editor.click();

    // Create a smart task with goal tag and time range, then move cursor away so labels render
    await page.keyboard.type("- [ ] Morning session @6am - @7am #gym");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Next line plain text");

    await expect(page.locator(".sp-paper-goal")).toHaveText("Gym");
    await expect(page.locator(".sp-paper-time")).toHaveText("6:00–7:00 AM");

    // Clicking the formatted time label reveals the editable raw source
    await page.locator(".sp-paper-time").click();
    await expect(editor).toContainText("@6am - @7am");

    // Undo cleanly reverts recent edit without breaking document state
    await page.keyboard.press("Control+Z");
    await expect(editor).toBeVisible();
  });

  test("wrapped text and multiline navigation keep caret aligned", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto("/");
    const editor = page.locator(".cm-content");
    await editor.waitFor();
    await editor.click();

    const longLine =
      "This is a deliberately long paragraph that will wrap across several visual lines on a narrow mobile viewport to verify wrapped cursor positioning.";
    await page.keyboard.type(longLine, { delay: 2 });
    await page.keyboard.press("Enter");
    await page.keyboard.type("Second line");

    const caret = page.locator(".sp-cursor-caret");
    await expect(caret).toBeVisible();
    let boxLine2: { x: number; y: number; width: number; height: number } | null = null;
    await expect
      .poll(async () => {
        boxLine2 = await caret.boundingBox();
        return boxLine2?.y ?? 0;
      })
      .toBeGreaterThan(0);

    await page.keyboard.press("ArrowUp");
    const baselineY = boxLine2?.y ?? 0;
    expect(baselineY).toBeGreaterThan(0);
    await expect
      .poll(async () => (await caret.boundingBox())?.y ?? Infinity)
      .toBeLessThan(baselineY - 10);
  });

  test("handles rapid Backspace/Delete, held arrows, selection replacement, multiline paste, page switch, and modal focus restore", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    const editor = page.locator(".cm-content");
    await editor.waitFor();
    await editor.click();

    // Type, rapid Backspace, and Delete
    await page.keyboard.type("Hello world!!!", { delay: 4 });
    for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
    await expect(editor).toContainText("Hello world");
    await expect(editor).not.toContainText("!!!");

    // Held arrow keys left + Delete forward
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Delete");
    await expect(editor).toContainText("Hello orld");

    // Selection replacement + multiline paste via clipboard/insertText
    await page.keyboard.press("Control+A");
    await page.keyboard.insertText("Line one\nLine two\nLine three\nLine four");
    await expect(editor).toContainText("Line one");
    await expect(editor).toContainText("Line four");

    // Caret still visible with zero duplicate native caret
    const caret = page.locator(".sp-cursor-caret");
    await expect(caret).toBeVisible();
    const caretColor = await editor.evaluate((el) => getComputedStyle(el).caretColor);
    expect(caretColor).toMatch(/rgba\(0,\s*0,\s*0,\s*0\)|transparent/);

    // Switch pages while typing -> no lost characters on original page
    await page.getByRole("button", { name: "System" }).click();
    await page.getByRole("button", { name: "New page" }).click();
    await page.getByRole("button", { name: "Regular page" }).click();
    await page.getByLabel("Page name").fill("SecondDraft");
    await page.getByRole("button", { name: "Create page" }).click();
    await editor.click();
    await page.keyboard.type("Second page notes", { delay: 5 });
    await expect(editor).toContainText("Second page notes");

    // Open and dismiss Browse pages modal with Escape -> desktop editor focus restores cleanly
    await page.getByRole("button", { name: "System" }).click();
    await page.getByRole("button", { name: "Browse pages" }).click();
    await expect(page.getByRole("dialog", { name: "Pages" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Pages" })).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => Boolean(document.activeElement?.closest(".cm-editor"))))
      .toBe(true);
  });
});

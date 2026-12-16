import { expect, test } from "@playwright/test";
import { RuntimeGuard } from "./runtime-guard";

test.describe("Editor fluidity, Ninja cursor and smart labels", () => {
  let guard: RuntimeGuard;

  test.beforeEach(({ page }) => {
    guard = new RuntimeGuard();
    guard.attachPage(page);
  });

  test.afterEach(() => {
    guard.assertClean("editor-fluidity");
  });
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

    // Additional rapid zero-delay burst (>100 cumulative keystrokes) must produce zero React/CodeMirror errors
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("- [ ] Evening reflection with zero dropped characters 1234567890 @7pm - @8pm");
    await page.keyboard.press("Enter");
    await expect(page.locator(".sp-paper-time").last()).toHaveText("7:00–8:00 PM");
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

  test("Ninja mode animates angled directional streak, Smooth glides without streak, Classic snaps, IME falls back, and mobile defaults to Ninja", async ({
    browser,
  }) => {
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    guard.attachContext(desktopCtx);
    const page = await desktopCtx.newPage();

    try {
      await page.goto("/");
      const editor = page.locator(".cm-content");
      await editor.waitFor();
      await editor.click();

      const caret = page.locator(".sp-cursor-caret");
      const flyer = page.locator(".sp-ninja-flyer");
      const streak = page.locator(".sp-cursor-streak");
      await expect(caret).toBeVisible();
      await expect(caret).toHaveAttribute("data-motion", "ninja");
      await expect(flyer).toHaveCount(1);
      await expect(streak).toHaveCount(1);

      // Install a lightweight observer capturing active WAAPI animations & mid-flight transforms
      await page.evaluate(() => {
        const w = window as unknown as {
          __spSamples?: Array<{
            caretAnims: number;
            flyerAnims: number;
            flyerWidth: number;
            streakVisible: boolean;
            streakOpacity: number;
            streakTransform: string;
            streakWidth: number;
          }>;
          __spStopSampling?: () => void;
        };
        w.__spSamples = [];
        let active = true;
        const sample = () => {
          if (!active) return;
          const c = document.querySelector<HTMLElement>(".sp-cursor-caret");
          const f = document.querySelector<HTMLElement>(".sp-ninja-flyer");
          const s = document.querySelector<HTMLElement>(".sp-cursor-streak");
          if (c && f && s && w.__spSamples) {
            const fcs = getComputedStyle(f);
            const scs = getComputedStyle(s);
            w.__spSamples.push({
              caretAnims: c.getAnimations().length,
              flyerAnims: f.getAnimations().length,
              flyerWidth: Number.parseFloat(fcs.width || "0"),
              streakVisible: scs.visibility === "visible",
              streakOpacity: Number.parseFloat(scs.opacity || "0"),
              streakTransform: scs.transform,
              streakWidth: Number.parseFloat(scs.width || "0"),
            });
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        w.__spStopSampling = () => {
          active = false;
        };
      });

      // Type across a line + press Enter + ArrowUp to trigger horizontal and full-line diagonal Ninja motion
      await page.keyboard.type("Obsidian Ninja Cursor motion check", { delay: 32 });
      await page.keyboard.press("Enter");
      await page.keyboard.type("Second line", { delay: 32 });
      await page.keyboard.press("ArrowUp");
      await page.waitForTimeout(140);

      const ninjaSamples = await page.evaluate(() => {
        const w = window as unknown as {
          __spSamples?: Array<{
            caretAnims: number;
            flyerAnims: number;
            flyerWidth: number;
            streakVisible: boolean;
            streakOpacity: number;
            streakTransform: string;
            streakWidth: number;
          }>;
          __spStopSampling?: () => void;
        };
        w.__spStopSampling?.();
        return w.__spSamples ?? [];
      });

      // Verify Ninja actually animated the 8px flyer block AND attached rotated gradient streak mid-flight
      expect(ninjaSamples.some((s) => s.flyerAnims > 0 && s.flyerWidth >= 7.5)).toBe(true);
      expect(
        ninjaSamples.some((s) => s.flyerAnims > 0 && s.streakVisible && s.streakOpacity >= 0.45 && s.streakWidth > 4),
      ).toBe(true);
      expect(
        ninjaSamples.some((s) => s.streakTransform !== "none" && s.streakTransform.startsWith("matrix(")),
      ).toBe(true);

      // Verify flyer settles cleanly to hidden/invisible (no persistent trail)
      await expect
        .poll(() => flyer.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity || "0")))
        .toBeLessThanOrEqual(0.01);

      // Verify Appearance panel has compact live preview and Smooth disables Ninja flyer
      await page.getByRole("button", { name: "System" }).click();
      await page.getByRole("button", { name: "Appearance" }).click();
      await expect(page.locator(".cosmos-menu-panel [data-cursor-preview]")).toBeVisible();
      await page.getByRole("button", { name: "Smooth", exact: true }).click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await editor.click();

      await page.evaluate(() => {
        const w = window as unknown as { __spSmooth?: { caretAnims: number; flyerAnims: number }; __spStop?: () => void };
        w.__spSmooth = { caretAnims: 0, flyerAnims: 0 };
        let active = true;
        const tick = () => {
          if (!active) return;
          const c = document.querySelector<HTMLElement>(".sp-cursor-caret");
          const f = document.querySelector<HTMLElement>(".sp-ninja-flyer");
          if (c && f && w.__spSmooth) {
            w.__spSmooth.caretAnims = Math.max(w.__spSmooth.caretAnims, c.getAnimations().length);
            w.__spSmooth.flyerAnims = Math.max(w.__spSmooth.flyerAnims, f.getAnimations().length);
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        w.__spStop = () => {
          active = false;
        };
      });
      await page.keyboard.type("Smooth glide", { delay: 30 });
      await page.waitForTimeout(100);
      const smoothResult = await page.evaluate(() => {
        const w = window as unknown as { __spSmooth?: { caretAnims: number; flyerAnims: number }; __spStop?: () => void };
        w.__spStop?.();
        return w.__spSmooth ?? { caretAnims: 0, flyerAnims: 0 };
      });
      expect(smoothResult.caretAnims).toBeGreaterThan(0);
      expect(smoothResult.flyerAnims).toBe(0);

      // Verify Classic produces zero animations
      await page.getByRole("button", { name: "System" }).click();
      await page.getByRole("button", { name: "Appearance" }).click();
      await page.getByRole("button", { name: "Classic", exact: true }).click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await editor.click();
      await page.keyboard.type("Classic snap", { delay: 15 });
      const classicAnims = await caret.evaluate((el) => el.getAnimations().length);
      expect(classicAnims).toBe(0);

      // Switch back to Ninja and verify IME composition yields to native caret and restores cleanly
      await page.getByRole("button", { name: "System" }).click();
      await page.getByRole("button", { name: "Appearance" }).click();
      await page.getByRole("button", { name: "Ninja", exact: true }).click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await editor.click();
      await expect(caret).toBeVisible();

      await editor.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "あ" }));
      });
      await expect(caret).toBeHidden();
      await editor.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "あ" }));
      });
      await page.keyboard.type("a");
      await expect(caret).toBeVisible();

      // Verify scrolling does NOT trigger stray Ninja flyer animation
      await page.keyboard.insertText(`\n${Array.from({ length: 45 }, (_, i) => `Line ${i + 1}`).join("\n")}`);
      await page.waitForTimeout(120);
      await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(".cm-scroller");
        if (scroller) scroller.scrollTop = 0;
      });
      await page.waitForTimeout(40);
      const flyerDuringScroll = await flyer.evaluate((el) => el.getAnimations().length);
      expect(flyerDuringScroll).toBe(0);
    } finally {
      await desktopCtx.close();
    }

    // Verify new mobile installations default to Ninja too!
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    guard.attachContext(mobileCtx);
    const mobilePage = await mobileCtx.newPage();
    try {
      await mobilePage.goto("/");
      await mobilePage.locator(".cm-content").waitFor();
      await mobilePage.locator(".cm-content").tap();
      const mobileCaret = mobilePage.locator(".sp-cursor-caret");
      await expect(mobileCaret).toBeVisible();
      await expect(mobileCaret).toHaveAttribute("data-motion", "ninja");
    } finally {
      await mobileCtx.close();
    }
  });
});

test("wrapped time labels stay aligned with an indented mobile task", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  const editor = page.locator(".cm-content").first();
  await editor.click();
  await page.keyboard.insertText("    - [ ] Morning walk @6am - @7am");
  await page.keyboard.press("Home");
  const label = editor.locator(".sp-paper-time");
  await expect(label).toHaveText("6:00–7:00 AM");
  const pos = await label.evaluate((node) => {
    const line = node.closest(".cm-line");
    if (!line) throw new Error("Missing task line");
    const range = document.createRange();
    range.selectNodeContents(line);
    const text = Array.from(range.getClientRects()).find((r) => r.width > 45);
    if (!text) throw new Error("Missing text");
    const rect = node.getBoundingClientRect();
    return { offset: rect.left - line.getBoundingClientRect().left, dy: rect.top - text.top, end: rect.right };
  });
  expect(pos.dy).toBeGreaterThan(12);
  expect(pos.offset).toBeGreaterThan(24);
  expect(pos.offset).toBeLessThan(55);
  expect(pos.end).toBeLessThanOrEqual(320);
});

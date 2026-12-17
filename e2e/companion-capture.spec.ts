import { test, expect } from "@playwright/test";
import path from "node:path";
import os from "node:os";

for (const width of [320, 390, 444, 540, 1280]) {
  test("Mew previews an editable task on the current page at " + width, async ({ page }) => {
    await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light" });
    await page.setViewportSize({ width, height: 710 });
    await page.goto("/");
    const editor = page.locator(".cm-content").first();
    await editor.waitFor();
    const mew = page.getByRole("button", { name: "Open Mew" });
    await mew.click();
    const pill = page.getByRole("dialog", { name: "Mew quick capture" });
    await expect(pill).toBeVisible();
    await expect(pill.locator("canvas")).toBeVisible();
    await page.waitForTimeout(420);
    expect(await pill.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    if (width <= 540) {
      await expect(page.locator(".sp-app-footer")).toBeHidden();
      const rect = await pill.boundingBox();
      expect(rect!.x).toBeGreaterThanOrEqual(19);
      expect(Math.abs(width - rect!.width - 2 * rect!.x)).toBeLessThan(2);
    }
    if (process.env.MEW_CAPTURE) {
      await page.screenshot({ path: path.join(os.tmpdir(), "mew" + width + ".png") });
    }
    await page.getByRole("button", { name: "Type a task instead" }).click();
    const input = page.getByLabel("Task text");
    await expect(input).toBeFocused();
    await input.fill("Walk to the library");
    await expect(editor).not.toContainText("Walk to the library");
    await page.getByRole("button", { name: "Add task" }).click();
    await expect(pill).toHaveCount(0);
    await expect(editor).toContainText("- [ ] Walk to the library");
    await editor.click();
    await page.keyboard.press("Control+z");
    await expect(editor).not.toContainText("Walk to the library");
  });
}

test("Mew waits for a final speech result, allows editing and cancels without writing", async ({ page }) => {
  await page.addInitScript(() => {
    class Recognizer {
      onstart!: () => void;
      onend!: () => void;
      onresult!: (e: object) => void;
      start() { this.onstart(); }
      stop() {
        setTimeout(() => {
          this.onresult({ results: [{ 0: { transcript: "Walk from 6 am to 7 am" }, isFinal: true }] });
          this.onend();
        }, 650);
      }
      abort() {}
    }
    Object.defineProperty(window, "SpeechRecognition", { value: Recognizer });
  });
  await page.goto("/");
  await page.locator(".cm-content").first().waitFor();
  await page.getByRole("button", { name: "Open Mew" }).click();
  await page.getByRole("button", { name: "Start listening" }).click();
  await expect(page.getByText("Listening…")).toBeVisible();
  await page.getByRole("button", { name: "Stop listening" }).click();
  await expect(page.getByText("Thinking…")).toBeVisible();
  await expect(page.getByLabel("Task text")).toHaveValue("Walk @6am - @7am");
  await page.getByRole("button", { name: "Close Mew" }).click();
  await expect(page.locator(".cm-content").first()).not.toContainText("Walk");
});

test("Mew retries a desktop speech failure and appends to an edited draft after a quick pause", async ({ page }) => {
  await page.addInitScript(() => {
    let count = 0;
    class Recognizer {
      onstart!: () => void;
      onend!: () => void;
      onerror!: (e: object) => void;
      onresult!: (e: object) => void;
      start() {
        if (++count === 1) this.onerror({ error: "network" });
        else this.onstart();
      }
      stop() {
        setTimeout(() => {
          this.onresult({ results: [{ 0: { transcript: count === 2 ? "Hello" : "again" }, isFinal: true }] });
          this.onend();
        }, 550);
      }
      abort() {}
    }
    Object.defineProperty(window, "SpeechRecognition", { value: Recognizer });
  });
  await page.goto("/");
  const click = (name: string) => page.getByRole("button", {name, exact: true}).click();
  await click("Open Mew");
  await click("Start listening");
  await expect(page.getByRole("alert")).toContainText("Speech service unavailable");
  await page.getByLabel("Task text").fill("Say");
  await click("Continue listening");
  await click("Stop listening");
  await click("Continue listening");
  await expect(page.getByText("Listening…")).toBeVisible();
  await click("Stop listening");
  await expect(page.getByLabel("Task text")).toHaveValue("Say Hello again");
  await click("Add task");
  await expect(page.locator(".cm-content").first()).toContainText("Say Hello again");
});

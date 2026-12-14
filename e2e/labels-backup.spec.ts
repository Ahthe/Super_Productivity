import { test, expect, type Page } from "@playwright/test";
async function account(p: Page) {
  await p.locator(".cm-content").waitFor();
  await p.getByRole("button", { name: "System", exact: true }).first().click();
  await p.getByText("Account & sync", { exact: true }).click();
}
test("clean time labels preserve syntax, code and unknown tags", async ({ page: p }) => {
  await p.addInitScript(() =>
    localStorage.setItem(
      "sp:guest:goals",
      JSON.stringify({ categories: [{ id: "gym", alias: "gym", name: "Gym" }], goals: [], entries: [] }),
    ),
  );
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  await p.keyboard.insertText("#gym\n  - [ ] Walk @6am - @7am\n#unknown\n~~~\n@6am - @7am\n~~~\n@6am - @7am");
  await expect(p.locator(".sp-paper-goal")).toHaveText("Gym");
  await expect(p.locator(".sp-paper-time")).toHaveText(["6:00–7:00 AM", "6:00–7:00 AM"]);
  await expect(p.locator(".cm-content")).toContainText("#unknown");
  await p.locator(".sp-paper-time").first().click();
  await expect(p.locator(".cm-line").nth(1)).toContainText("@6am - @7am");
  await p.keyboard.press("Escape");
  await p.keyboard.press("End");
  await expect(p.locator(".sp-paper-time")).toHaveCount(2);
});
test("restore a verified export in a second browser without replacing the original", async ({ page: p, browser }) => {
  await p.goto("/");
  await p.locator(".cm-content").waitFor();
  await p.keyboard.insertText("- [ ] Walk @6am - @7am");
  await account(p);
  const event = p.waitForEvent("download");
  await p.getByRole("button", { name: "Export backup" }).click();
  const file = await (await event).path();
  const other = await browser.newPage();
  await other.goto("/");
  await other.locator(".cm-content").waitFor();
  await other.keyboard.insertText("Keep my original");
  await account(other);
  const input = other.locator('input[type="file"]');
  await input.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await expect(other.getByRole("alert")).toContainText("unchanged");
  await input.setInputFiles(file);
  await expect(other.getByText(/1 page/)).toContainText("1 block");
  await Promise.all([other.waitForEvent("load"), other.getByRole("button", { name: "Restore as copy" }).click()]);
  await expect(other.locator(".sp-paper-time")).toHaveText("6:00–7:00 AM");
  await account(other);
  await Promise.all([other.waitForEvent("load"), other.getByLabel("Local workspace").selectOption("guest")]);
  await expect(other.locator(".cm-content")).toHaveText("Keep my original");
  await other.close();
});

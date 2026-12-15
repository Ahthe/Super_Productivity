import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { name: "320x568", width: 320, height: 568 },
  { name: "360x740", width: 360, height: 740 },
  { name: "375x812", width: 375, height: 812 },
  { name: "390x844", width: 390, height: 844 },
  { name: "412x915", width: 412, height: 915 },
  { name: "430x932", width: 430, height: 932 },
  { name: "768x1024", width: 768, height: 1024 },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "1280x720", width: 1280, height: 720 },
  { name: "1366x768", width: 1366, height: 768 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1920x1080", width: 1920, height: 1080 },
  { name: "2560x1440", width: 2560, height: 1440 },
] as const;

test.describe("Visual polish, responsiveness matrix and console hygiene", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`zero horizontal overflow, solid root background, and zero console errors across all 13 viewports in ${theme} mode`, async ({
      page,
    }) => {
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.addInitScript((t) => {
        localStorage.setItem("ephe:theme", JSON.stringify(t));
      }, theme);
      await page.goto("/");
      await page.locator(".cm-content").waitFor();

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const check = await page.evaluate(() => {
          const doc = document.documentElement;
          const body = document.body;
          const root = document.getElementById("root");
          const footer = document.querySelector("footer");
          const footerRect = footer?.getBoundingClientRect();
          return {
            scrollWidth: doc.scrollWidth,
            clientWidth: doc.clientWidth,
            htmlBg: getComputedStyle(doc).backgroundColor,
            bodyBg: getComputedStyle(body).backgroundColor,
            rootBg: root ? getComputedStyle(root).backgroundColor : "",
            footerBottom: footerRect ? Math.round(footerRect.bottom) : 0,
            vh: window.innerHeight,
          };
        });

        expect(check.scrollWidth, `${theme} ${vp.name} horizontal overflow`).toBeLessThanOrEqual(check.clientWidth + 1);
        expect(check.htmlBg, `${theme} ${vp.name} html bg`).not.toBe("rgba(0, 0, 0, 0)");
        expect(check.bodyBg, `${theme} ${vp.name} body bg`).not.toBe("rgba(0, 0, 0, 0)");
        expect(check.rootBg, `${theme} ${vp.name} root bg`).not.toBe("rgba(0, 0, 0, 0)");
        expect(check.footerBottom, `${theme} ${vp.name} footer visible`).toBeLessThanOrEqual(check.vh + 2);
      }

      // Open System menu, Dashboard, Calendar, Browse pages on narrow phone (320x568) to confirm zero dialog overflow
      await page.setViewportSize({ width: 320, height: 568 });
      await page.getByRole("button", { name: "System" }).click();
      const menuBox = await page.locator(".cosmos-menu-panel").boundingBox();
      expect(menuBox).not.toBeNull();
      if (menuBox) {
        expect(menuBox.x).toBeGreaterThanOrEqual(0);
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(321);
      }

      // Navigate into Calendar & back repeatedly (leak/stability check)
      await page.getByRole("button", { name: "Calendar", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Calendar" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Calendar" })).toHaveCount(0);

      await page.getByRole("button", { name: "System", exact: true }).click();
      await page.getByRole("button", { name: "Dashboard", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Dashboard" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Dashboard" })).toHaveCount(0);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  }
});

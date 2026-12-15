import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

function createAuthMockServer(options?: { requireEmailConfirmation?: boolean }) {
  let signInCalls = 0;
  let signUpCalls = 0;
  let resendCalls = 0;
  const server = http.createServer((req, res) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (req.method === "OPTIONS") return send(204);

    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (url.pathname === "/auth/v1/token" && req.method === "POST") {
        signInCalls++;
        if (body.password !== "correct123") {
          return send(400, { error: "invalid_grant", error_description: "Invalid login credentials" });
        }
        return send(200, {
          access_token: "jwt-auth-ui",
          token_type: "bearer",
          expires_in: 3600,
          refresh_token: "ref-auth-ui",
          user: {
            id: "user-auth-ui",
            aud: "authenticated",
            role: "authenticated",
            email: String(body.email),
          },
        });
      }

      if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
        signUpCalls++;
        if (options?.requireEmailConfirmation) {
          return send(200, {
            id: "user-pending-verify",
            email: String(body.email),
            confirmation_sent_at: new Date().toISOString(),
          });
        }
        return send(200, {
          access_token: "jwt-signup",
          token_type: "bearer",
          expires_in: 3600,
          refresh_token: "ref-signup",
          user: {
            id: "user-signup",
            aud: "authenticated",
            role: "authenticated",
            email: String(body.email),
          },
        });
      }

      if (url.pathname === "/auth/v1/resend" && req.method === "POST") {
        resendCalls++;
        return send(200, {});
      }

      send(404, { message: "Not found" });
    });
  });

  return {
    async start() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as AddressInfo;
      return `http://127.0.0.1:${addr.port}`;
    },
    counts: () => ({ signInCalls, signUpCalls, resendCalls }),
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseRgb(rgb: string): [number, number, number] {
  const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function luminance([r, g, b]: [number, number, number]): number {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(bg: string, fg: string): number {
  const l1 = luminance(parseRgb(bg));
  const l2 = luminance(parseRgb(fg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test.describe("Authentication UI visibility, contrast, and submission", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`primary auth buttons have high contrast in ${theme} mode`, async ({ page }) => {
      const mock = createAuthMockServer();
      const serverUrl = await mock.start();
      try {
        await page.addInitScript(
          ({ url, t }) => {
            (window as unknown as { __SP_DEV_SUPABASE__?: unknown }).__SP_DEV_SUPABASE__ = {
              url,
              publishableKey: "sb_publishable_test",
              googleOAuthEnabled: false,
            };
            localStorage.setItem("ephe:theme", JSON.stringify(t));
          },
          { url: serverUrl, t: theme },
        );

        await page.goto("/");
        await page.locator(".cm-content").waitFor();

        // Check root background is nontransparent
        const rootBg = await page.evaluate(() => ({
          html: getComputedStyle(document.documentElement).backgroundColor,
          body: getComputedStyle(document.body).backgroundColor,
          root: getComputedStyle(document.getElementById("root") as HTMLElement).backgroundColor,
        }));
        expect(rootBg.html).not.toBe("rgba(0, 0, 0, 0)");
        expect(rootBg.body).not.toBe("rgba(0, 0, 0, 0)");
        expect(rootBg.root).not.toBe("rgba(0, 0, 0, 0)");

        // Open System -> Account & sync
        await page.locator("footer").getByRole("button", { name: "System" }).first().click();
        await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Account & sync" }).click();

        // Check primary Sign in button inside System menu
        const menuSignIn = page.locator(".cosmos-menu-panel .sp-sync-primary");
        await expect(menuSignIn).toBeVisible();
        const menuStyles = await menuSignIn.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { bg: cs.backgroundColor, color: cs.color };
        });
        expect(menuStyles.bg).not.toBe(menuStyles.color);
        expect(contrastRatio(menuStyles.bg, menuStyles.color)).toBeGreaterThanOrEqual(7);

        // Open dedicated Auth dialog
        await menuSignIn.click();
        const dialog = page.locator("dialog.sp-auth-dialog");
        await expect(dialog).toBeVisible();

        const submitBtn = dialog.locator('button[type="submit"]');
        await expect(submitBtn).toBeVisible();
        const dialogStyles = await submitBtn.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { bg: cs.backgroundColor, color: cs.color };
        });
        expect(dialogStyles.bg).not.toBe(dialogStyles.color);
        expect(contrastRatio(dialogStyles.bg, dialogStyles.color)).toBeGreaterThanOrEqual(7);
      } finally {
        await mock.stop();
      }
    });
  }

  test("Enter submits once, handles mismatch/errors cleanly, and shows email verification screen", async ({ page }) => {
    const mock = createAuthMockServer({ requireEmailConfirmation: true });
    const serverUrl = await mock.start();
    try {
      await page.addInitScript((url) => {
        (window as unknown as { __SP_DEV_SUPABASE__?: unknown }).__SP_DEV_SUPABASE__ = {
          url,
          publishableKey: "sb_publishable_test",
          googleOAuthEnabled: false,
        };
      }, serverUrl);

      await page.goto("/");
      await page.locator(".cm-content").waitFor();
      await page.locator(".cm-content").click();
      await page.keyboard.insertText("Guest note before sign in");

      await page.locator("footer").getByRole("button", { name: "System" }).first().click();
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Account & sync" }).click();
      await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Sign in" }).click();

      const dialog = page.locator("dialog.sp-auth-dialog");
      await expect(dialog).toBeVisible();

      // Invalid credentials via Enter key -> submits exactly once & does not focus editor
      await dialog.getByLabel("Email").fill("tester@example.com");
      await dialog.getByLabel("Password", { exact: true }).fill("wrongpass");
      await dialog.getByLabel("Password", { exact: true }).press("Enter");
      await expect(dialog.getByRole("alert")).toContainText("Incorrect email or password.");
      expect(mock.counts().signInCalls).toBe(1);
      const editorFocusedAfterErr = await page.evaluate(() =>
        Boolean(document.activeElement?.closest(".cm-editor")),
      );
      expect(editorFocusedAfterErr).toBe(false);

      // Switch to Create account -> password mismatch explained clearly
      await dialog.getByRole("button", { name: "Create account" }).click();
      await dialog.getByLabel("Password", { exact: true }).fill("secret123");
      await dialog.getByLabel("Confirm password", { exact: true }).fill("different");
      await dialog.locator('button[type="submit"]').click();
      await expect(dialog.getByRole("alert")).toContainText("Passwords do not match");
      expect(mock.counts().signUpCalls).toBe(0);

      // Fix mismatch -> submits once and shows verification screen
      await dialog.getByLabel("Confirm password", { exact: true }).fill("secret123");
      await dialog.getByLabel("Confirm password", { exact: true }).press("Enter");
      await expect(dialog.getByRole("heading", { name: "Check your email" })).toBeVisible();
      await expect(dialog).toContainText("tester@example.com");
      await expect(dialog.getByRole("button", { name: /Resend email \(\d+s\)/ })).toBeDisabled();
      expect(mock.counts().signUpCalls).toBe(1);

      // Return to sign in -> sign in with valid password via Enter
      await dialog.getByRole("button", { name: "Return to sign in" }).click();
      await dialog.getByLabel("Password", { exact: true }).fill("correct123");
      await dialog.getByLabel("Password", { exact: true }).press("Enter");
      await expect(dialog.getByRole("heading", { name: "Bring your notes into this account?" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Bring my notes" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Keep separate" })).toBeVisible();
      expect(mock.counts().signInCalls).toBe(2);
    } finally {
      await mock.stop();
    }
  });
});

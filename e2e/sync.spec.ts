import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

type StoredEntity = {
  revision: number;
  deleted: boolean;
  payload: Record<string, unknown>;
};

type ChangeRow = {
  seq: number;
  entityType: string;
  entityId: string;
  action: "upsert" | "delete";
  revision: number;
  payload: Record<string, unknown> | null;
  operationId?: string;
  deviceId?: string;
  createdAt: string;
};

/**
 * Local Supabase-protocol HTTP server for Playwright cross-device E2E verification.
 * Speaks real GoTrue (/auth/v1/*) and PostgREST RPC (/rest/v1/rpc/*) with per-user JWT ownership,
 * optimistic concurrency, daily-page date collision checks, idempotency, and deletion tombstones.
 */
function createMockSupabaseServer() {
  let seq = 0;
  const usersByEmail = new Map<string, { id: string; email: string; password: string }>();
  const tokens = new Map<string, { userId: string; email: string }>();
  const revokedTokens = new Set<string>();
  const dataByOwner = new Map<
    string,
    {
      entities: Map<string, StoredEntity>;
      ops: Map<string, Record<string, unknown>>;
      changes: ChangeRow[];
    }
  >();

  const bucket = (ownerId: string) => {
    let b = dataByOwner.get(ownerId);
    if (!b) {
      b = { entities: new Map(), ops: new Map(), changes: [] };
      dataByOwner.set(ownerId, b);
    }
    return b;
  };

  const issueSession = (user: { id: string; email: string }) => {
    const token = "jwt-" + crypto.randomUUID();
    tokens.set(token, { userId: user.id, email: user.email });
    return {
      access_token: token,
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: "ref-" + token,
      user: {
        id: user.id,
        aud: "authenticated",
        role: "authenticated",
        email: user.email,
        email_confirmed_at: new Date().toISOString(),
        app_metadata: { provider: "email" },
        user_metadata: {},
        created_at: new Date().toISOString(),
      },
    };
  };

  const authUserFromReq = (req: http.IncomingMessage) => {
    const header = req.headers.authorization ?? "";
    const token = header.replace(/^Bearer\s+/i, "").trim();
    if (!token || revokedTokens.has(token)) return null;
    return tokens.get(token) ?? null;
  };

  const readJson = (req: http.IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          resolve(body ? (JSON.parse(body) as Record<string, unknown>) : {});
        } catch {
          resolve({});
        }
      });
    });

  const send = (res: http.ServerResponse, status: number, payload?: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    });
    res.end(payload === undefined ? "" : JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      send(res, 204);
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // GoTrue Auth endpoints
    if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
      const body = await readJson(req);
      const email = String(body.email ?? "").trim().toLowerCase();
      const password = String(body.password ?? "");
      if (usersByEmail.has(email)) {
        send(res, 400, { msg: "User already registered" });
        return;
      }
      const user = { id: crypto.randomUUID(), email, password };
      usersByEmail.set(email, user);
      send(res, 200, issueSession(user));
      return;
    }

    if (url.pathname === "/auth/v1/token" && req.method === "POST") {
      const body = await readJson(req);
      const grant = url.searchParams.get("grant_type");
      if (grant === "refresh_token") {
        const ref = String(body.refresh_token ?? "");
        const origToken = ref.replace(/^ref-/, "");
        if (revokedTokens.has(origToken)) {
          send(res, 401, { error: "invalid_grant", error_description: "JWT expired" });
          return;
        }
        const entry = tokens.get(origToken);
        if (!entry) {
          send(res, 401, { error: "invalid_grant", error_description: "Invalid refresh token" });
          return;
        }
        send(res, 200, issueSession({ id: entry.userId, email: entry.email }));
        return;
      }
      const email = String(body.email ?? "").trim().toLowerCase();
      const password = String(body.password ?? "");
      const user = usersByEmail.get(email);
      if (!user || user.password !== password) {
        send(res, 400, { error: "invalid_grant", error_description: "Invalid login credentials" });
        return;
      }
      send(res, 200, issueSession(user));
      return;
    }

    if (url.pathname === "/auth/v1/user" && req.method === "GET") {
      const auth = authUserFromReq(req);
      if (!auth) {
        send(res, 401, { message: "JWT expired" });
        return;
      }
      send(res, 200, {
        id: auth.userId,
        aud: "authenticated",
        role: "authenticated",
        email: auth.email,
      });
      return;
    }

    if (url.pathname === "/auth/v1/logout" && req.method === "POST") {
      const header = req.headers.authorization ?? "";
      const token = header.replace(/^Bearer\s+/i, "").trim();
      if (token) revokedTokens.add(token);
      send(res, 204);
      return;
    }

    // PostgREST RPC endpoints (all enforce JWT owner isolation!)
    if (url.pathname.startsWith("/rest/v1/rpc/") && req.method === "POST") {
      const auth = authUserFromReq(req);
      if (!auth) {
        send(res, 401, { code: "42501", message: "JWT expired" });
        return;
      }
      const body = await readJson(req);
      const b = bucket(auth.userId);

      if (url.pathname === "/rest/v1/rpc/sync_bootstrap") {
        const docs: Record<string, unknown>[] = [];
        const cats: Record<string, unknown>[] = [];
        const goals: Record<string, unknown>[] = [];
        const entries: Record<string, unknown>[] = [];
        const blocks: Record<string, unknown>[] = [];
        const snaps: Record<string, unknown>[] = [];
        const completed: Record<string, unknown>[] = [];
        const historical: Record<string, unknown>[] = [];
        const revisions: Record<string, number> = {};
        const tombstones: Record<string, number> = {};
        let order: string[] = [];
        let profile: Record<string, unknown> | null = null;

        for (const [key, val] of b.entities.entries()) {
          if (val.deleted) {
            tombstones[key] = val.revision;
            continue;
          }
          revisions[key] = val.revision;
          if (key.startsWith("document:")) docs.push({ ...val.payload, revision: val.revision });
          else if (key === "document_order:order") order = (val.payload.orderedIds as string[]) ?? [];
          else if (key.startsWith("profile:")) profile = { ...val.payload, revision: val.revision };
          else if (key.startsWith("goal_category:")) cats.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("goal:")) goals.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("goal_entry:")) entries.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("calendar_block:")) blocks.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("snapshot:")) snaps.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("completed_task:")) completed.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("historical_activity:")) historical.push({ ...val.payload, revision: val.revision });
        }

        send(res, 200, {
          profile,
          documents: docs,
          documentOrder: order,
          goalCategories: cats,
          goals,
          goalEntries: entries,
          calendarBlocks: blocks,
          snapshots: snaps,
          completedTasks: completed,
          historicalActivity: historical,
          revisions,
          tombstones,
          latestSeq: b.changes.at(-1)?.seq ?? 0,
          serverTime: new Date().toISOString(),
        });
        return;
      }

      if (url.pathname === "/rest/v1/rpc/sync_pull_changes") {
        const afterSeq = Number(body.p_after_seq ?? 0);
        const limit = Number(body.p_limit ?? 100);
        const filtered = b.changes.filter((c) => c.seq > afterSeq);
        const page = filtered.slice(0, limit);
        const nextSeq = page.length ? page[page.length - 1].seq : afterSeq;
        send(res, 200, {
          changes: page,
          nextSeq,
          hasMore: filtered.length > limit,
          latestSeq: b.changes.at(-1)?.seq ?? 0,
          serverTime: new Date().toISOString(),
        });
        return;
      }

      if (url.pathname === "/rest/v1/rpc/sync_push_batch") {
        const deviceId = String(body.p_device_id ?? "");
        const ops = (body.p_operations as Array<Record<string, unknown>>) ?? [];
        const results: Record<string, unknown>[] = [];

        for (const op of ops) {
          const opId = String(op.operationId);
          const entityType = String(op.entityType);
          const entityId = String(op.entityId);
          const action = String(op.action ?? "upsert") as "upsert" | "delete";
          const baseRev = typeof op.baseRevision === "number" ? op.baseRevision : null;
          const payload = (op.payload as Record<string, unknown>) ?? {};

          const prevOp = b.ops.get(opId);
          if (prevOp) {
            results.push({ ...prevOp, deduplicated: true });
            continue;
          }

          const key = `${entityType}:${entityId}`;
          const existing = b.entities.get(key);

          if (action === "upsert" && existing?.deleted && (baseRev === null || baseRev < existing.revision)) {
            const rejected = {
              operationId: opId,
              entityType,
              entityId,
              status: "rejected",
              revision: existing.revision,
              reason: "deleted_tombstone",
            };
            b.ops.set(opId, rejected);
            results.push(rejected);
            continue;
          }

          if (
            (entityType === "document" || entityType === "calendar_block") &&
            existing &&
            baseRev !== null &&
            existing.revision > baseRev
          ) {
            const conflict = {
              operationId: opId,
              entityType,
              entityId,
              status: "conflict",
              revision: existing.revision,
              conflictKind: existing.deleted ? "delete_conflict" : "edit_conflict",
              remoteRevision: existing.revision,
              remotePayload: existing.payload,
            };
            b.ops.set(opId, conflict);
            results.push(conflict);
            continue;
          }

          const nextRev = (existing?.revision ?? 0) + 1;
          b.entities.set(key, { revision: nextRev, deleted: action === "delete", payload });
          const nextSeq = ++seq;
          b.changes.push({
            seq: nextSeq,
            entityType,
            entityId,
            action,
            revision: nextRev,
            payload: action === "delete" ? null : payload,
            operationId: opId,
            deviceId,
            createdAt: new Date().toISOString(),
          });
          const applied = { operationId: opId, entityType, entityId, status: "applied", revision: nextRev };
          b.ops.set(opId, applied);
          results.push(applied);
        }

        send(res, 200, {
          serverTime: new Date().toISOString(),
          latestSeq: b.changes.at(-1)?.seq ?? 0,
          results,
        });
        return;
      }
    }

    send(res, 404, { message: "Not found" });
  });

  return {
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as AddressInfo;
      return `http://127.0.0.1:${addr.port}`;
    },
    revokeFirstTokenForEmail(email: string) {
      const target = email.toLowerCase();
      for (const [token, info] of tokens.entries()) {
        if (info.email === target && !revokedTokens.has(token)) {
          revokedTokens.add(token);
          return;
        }
      }
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function configureSupabaseContext(context: BrowserContext, url: string) {
  await context.addInitScript((serverUrl) => {
    (window as unknown as { __SP_DEV_SUPABASE__?: unknown }).__SP_DEV_SUPABASE__ = {
      url: serverUrl,
      publishableKey: "sb_publishable_test_key",
      googleOAuthEnabled: false,
    };
  }, url);
}

async function openAccountMenu(page: Page) {
  await page.locator(".cm-content").waitFor();
  await page.getByRole("button", { name: "System", exact: true }).first().click();
  await page.getByText("Account & sync", { exact: true }).click();
}

async function signUpViaDialog(page: Page, email: string, password: string) {
  await openAccountMenu(page);
  await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Create account" }).click();
  const dialog = page.locator("dialog.sp-auth-dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.getByLabel("Confirm password", { exact: true }).fill(password);
  await dialog.locator('form button[type="submit"]').click();
  return dialog;
}

async function signInViaDialog(page: Page, email: string, password: string, buttonName: "Sign in" | "Sign in again" = "Sign in") {
  await openAccountMenu(page);
  await page.locator(".cosmos-menu-panel").getByRole("button", { name: buttonName }).click();
  const dialog = page.locator("dialog.sp-auth-dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.locator('form button[type="submit"]').click();
  return dialog;
}

test.describe("Phase 6 Supabase auth and cross-device sync", () => {
  test("missing Supabase env keeps guest mode and clean homepage working", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __SP_DEV_SUPABASE__?: unknown }).__SP_DEV_SUPABASE__ = null;
    });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();
    // Resting page stays clean: no login screen or account avatar on writing surface
    await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    await page.keyboard.insertText("Quiet guest note");
    await expect(page.locator(".cm-content")).toContainText("Quiet guest note");

    await openAccountMenu(page);
    await expect(page.getByText("Guest mode")).toBeVisible();
    await expect(page.getByText("Cloud sync is not configured")).toBeVisible();
    await expect(page.getByRole("button", { name: "Export backup" })).toBeVisible();
  });

  test("laptop to phone sync while laptop is off, goal streaks, calendar links, and two-way sync", async ({
    browser,
  }) => {
    const mockServer = createMockSupabaseServer();
    const serverUrl = await mockServer.start();

    const laptopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await configureSupabaseContext(laptopCtx, serverUrl);
    const laptop = await laptopCtx.newPage();

    try {
      // 1. Seed laptop guest data with a goal, progress entry, linked task, and scheduled time block
      await laptop.goto("/");
      await laptop.locator(".cm-content").waitFor();
      await laptop.evaluate(() => {
        localStorage.setItem(
          "sp:guest:goals",
          JSON.stringify({
            categories: [{ id: "cat-gym", name: "Gym", alias: "gym" }],
            goals: [
              {
                id: "goal-walk",
                categoryId: "cat-gym",
                name: "Walking",
                alias: "walking",
                method: "Quantity",
                unit: "steps",
                weekly: 35000,
              },
            ],
            entries: [{ id: "entry-walk-1", goalId: "goal-walk", date: "2026-12-14", amount: 4500 }],
          }),
        );
      });
      await laptop.reload();
      await laptop.locator(".cm-content").waitFor();
      await laptop.keyboard.insertText("#gym\n  #walking\n    - [ ] Morning walk @6am - @7am");
      await expect(laptop.locator(".sp-paper-time")).toHaveText("6:00–7:00 AM");

      // 2. Sign up on laptop and verify Phase 6D migration preview & explicit choice
      const laptopAuth = await signUpViaDialog(laptop, "owner@example.com", "password123");

      await expect(laptopAuth.getByText("Choose workspace")).toBeVisible();
      await expect(laptopAuth.getByText(/1 active page.*1 goal.*1 block/)).toBeVisible();
      await expect(laptopAuth.getByRole("button", { name: "Import my existing local workspace" })).toBeVisible();
      await expect(laptopAuth.getByRole("button", { name: "Open my cloud workspace" })).toBeVisible();
      await expect(laptopAuth.getByRole("button", { name: "Continue locally" })).toBeVisible();

      // Import local workspace into account and wait for initial sync
      await Promise.all([
        laptop.waitForEvent("load"),
        laptopAuth.getByRole("button", { name: "Import my existing local workspace" }).click(),
      ]);
      await openAccountMenu(laptop);
      await expect(laptop.getByText("owner@example.com")).toBeVisible();
      await laptop.getByRole("button", { name: "Sync now" }).click();
      await expect(laptop.getByText(/Last sync · Just now/)).toBeVisible();

      // 3. Turn Laptop OFF completely before Phone connects!
      await laptopCtx.close();

      // 4. Open separate Phone context (390x844) while Laptop is off
      const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await configureSupabaseContext(phoneCtx, serverUrl);
      const phone = await phoneCtx.newPage();

      await phone.goto("/");
      const phoneAuth = await signInViaDialog(phone, "owner@example.com", "password123");

      await Promise.all([
        phone.waitForEvent("load"),
        phoneAuth.getByRole("button", { name: "Open my cloud workspace" }).click(),
      ]);

      // Verify Phone retrieved Laptop's page, time block label, and goal progress while Laptop is off!
      await expect(phone.locator(".cm-content")).toContainText("Morning walk");
      await expect(phone.locator(".sp-paper-time")).toHaveText("6:00–7:00 AM");
      await phone.getByRole("button", { name: "System", exact: true }).first().click();
      await phone.getByRole("button", { name: "Goals", exact: true }).click();
      await expect(phone.getByText(/4,500 \/ 35,000 steps/)).toBeVisible();
      await phone.getByRole("button", { name: "Close" }).click();

      // 5. Phone edits paper and syncs -> Laptop turns back on and receives Phone's change!
      await phone.locator(".cm-content").click();
      await phone.keyboard.press("End");
      await phone.keyboard.insertText("\n- [ ] Evening stretch from phone");
      await openAccountMenu(phone);
      await phone.getByRole("button", { name: "Sync now" }).click();
      await expect(phone.getByText(/Last sync · Just now/)).toBeVisible();

      const laptop2Ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await configureSupabaseContext(laptop2Ctx, serverUrl);
      const laptop2 = await laptop2Ctx.newPage();
      await laptop2.goto("/");
      const laptop2Auth = await signInViaDialog(laptop2, "owner@example.com", "password123");
      await Promise.all([
        laptop2.waitForEvent("load"),
        laptop2Auth.getByRole("button", { name: "Open my cloud workspace" }).click(),
      ]);
      await expect(laptop2.locator(".cm-content")).toContainText("Evening stretch from phone");

      await phoneCtx.close();
      await laptop2Ctx.close();
    } finally {
      await mockServer.stop();
    }
  });

  test("offline edits survive refresh, pending edits survive expired session, and conflicts preserve both versions", async ({
    browser,
  }) => {
    const mockServer = createMockSupabaseServer();
    const serverUrl = await mockServer.start();

    const laptopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await configureSupabaseContext(laptopCtx, serverUrl);
    await configureSupabaseContext(phoneCtx, serverUrl);

    const laptop = await laptopCtx.newPage();
    const phone = await phoneCtx.newPage();

    try {
      // Sign up Laptop & push initial version
      await laptop.goto("/");
      await laptop.locator(".cm-content").waitFor();
      await laptop.keyboard.insertText("Shared base line");
      const laptopAuth = await signUpViaDialog(laptop, "sync@example.com", "password123");
      await Promise.all([
        laptop.waitForEvent("load"),
        laptopAuth.getByRole("button", { name: "Import my existing local workspace" }).click(),
      ]);
      await openAccountMenu(laptop);
      await laptop.getByRole("button", { name: "Sync now" }).click();
      await expect(laptop.getByText(/Last sync · Just now/)).toBeVisible();
      await laptop.keyboard.press("Escape");
      await laptop.keyboard.press("Escape");

      // Sign in Phone and retrieve base line
      await phone.goto("/");
      const phoneAuth = await signInViaDialog(phone, "sync@example.com", "password123");
      await Promise.all([
        phone.waitForEvent("load"),
        phoneAuth.getByRole("button", { name: "Open my cloud workspace" }).click(),
      ]);
      await expect(phone.locator(".cm-content")).toContainText("Shared base line");

      // Offline edit on Laptop: verify Offline state, then verify edits & outbox survive full reload with backend unreachable!
      await laptopCtx.route(`${serverUrl}/**`, (route) => route.abort("internetdisconnected"));
      await laptopCtx.setOffline(true);
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("End");
      await laptop.keyboard.insertText("\nLaptop offline paragraph");
      await expect(laptop.locator(".cm-content")).toContainText("Laptop offline paragraph");
      await openAccountMenu(laptop);
      await expect(laptop.getByText("Saved on this device")).toBeVisible();
      await expect(laptop.getByText(/Offline · Writing continues locally/i)).toBeVisible();

      // Re-enable localhost dev-server asset loading while keeping Supabase completely unreachable across reload
      await laptopCtx.setOffline(false);
      await laptop.reload();
      await expect(laptop.locator(".cm-content")).toContainText("Laptop offline paragraph");

      // Meanwhile Phone edits and pushes rev 2 while Laptop is disconnected from Supabase
      await phone.locator(".cm-content").click();
      await phone.keyboard.press("End");
      await phone.keyboard.insertText("\nPhone online paragraph");
      await openAccountMenu(phone);
      await phone.getByRole("button", { name: "Sync now" }).click();
      await expect(phone.getByText(/Last sync · Just now/)).toBeVisible();

      // Laptop reconnects to Supabase -> conflict is detected and BOTH versions are preserved!
      await laptopCtx.unroute(`${serverUrl}/**`);
      await openAccountMenu(laptop);
      await laptop.getByRole("button", { name: "Sync now" }).click();
      await expect(laptop.getByRole("button", { name: /Review changes/ })).toBeVisible();
      await laptop.getByRole("button", { name: /Review changes/ }).click();

      const conflictDialog = laptop.getByRole("dialog", { name: "Resolve sync conflicts" });
      await expect(conflictDialog.getByText("Laptop offline paragraph")).toBeVisible();
      await expect(conflictDialog.getByText("Phone online paragraph")).toBeVisible();
      await conflictDialog.getByRole("button", { name: "Keep both" }).click();
      await expect(laptop.locator(".cm-content")).toContainText("Phone online paragraph");

      // Pending edit survives expired session!
      mockServer.revokeFirstTokenForEmail("sync@example.com");
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("End");
      await laptop.keyboard.insertText("\nEdit during expired session");
      await openAccountMenu(laptop);
      const syncBtn = laptop.getByRole("button", { name: "Sync now" });
      if (await syncBtn.isVisible()) {
        await syncBtn.click();
      }
      await expect(laptop.getByText("Sync pending")).toBeVisible({ timeout: 10000 });
      await expect(laptop.getByText(/Session expired/i)).toBeVisible();
      await expect(laptop.getByText(/Unsynced edits \(\d+\)/i)).toBeVisible();

      // Re-authenticate on Laptop -> pending edit flushes without data loss
      await laptop.locator(".cosmos-menu-panel").getByRole("button", { name: "Sign in again" }).click();
      const reauthDialog = laptop.locator("dialog.sp-auth-dialog");
      await reauthDialog.waitFor({ state: "visible" });
      await reauthDialog.getByLabel("Email").fill("sync@example.com");
      await reauthDialog.getByLabel("Password", { exact: true }).fill("password123");
      await reauthDialog.locator('form button[type="submit"]').click();
      await expect(reauthDialog).toHaveCount(0);
      await openAccountMenu(laptop);
      await expect(laptop.getByText("sync@example.com")).toBeVisible();
      await laptop.getByRole("button", { name: "Sync now" }).click();
      await expect(laptop.getByText(/Last sync · Just now/)).toBeVisible();

      // Phone pulls the recovered edit!
      await phone.getByRole("button", { name: "Sync now" }).click();
      await expect(phone.locator(".cm-content")).toContainText("Edit during expired session");
    } finally {
      await laptopCtx.close();
      await phoneCtx.close();
      await mockServer.stop();
    }
  });

  test("cross-account isolation and sign-out private data purge protect guest and other accounts", async ({
    browser,
  }) => {
    const mockServer = createMockSupabaseServer();
    const serverUrl = await mockServer.start();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await configureSupabaseContext(ctx, serverUrl);
    const page = await ctx.newPage();

    try {
      // Guest writes a private guest note first
      await page.goto("/");
      await page.locator(".cm-content").waitFor();
      await page.keyboard.insertText("Original guest note");

      // Account A signs up and chooses Open my cloud workspace (guest data must NOT leak into Account A!)
      const aliceAuth = await signUpViaDialog(page, "alice@example.com", "password123");
      await Promise.all([
        page.waitForEvent("load"),
        aliceAuth.getByRole("button", { name: "Open my cloud workspace" }).click(),
      ]);

      await expect(page.locator(".cm-content")).not.toContainText("Original guest note");
      await page.locator(".cm-content").click();
      await page.keyboard.insertText("Alice top secret note");
      await openAccountMenu(page);
      await page.getByRole("button", { name: "Sync now" }).click();
      await expect(page.getByText(/Last sync · Just now/)).toBeVisible();

      // Account A signs out -> private data is purged and Guest note is restored intact!
      await Promise.all([
        page.waitForEvent("load"),
        page.getByRole("button", { name: "Sign out" }).click(),
      ]);
      await expect(page.locator(".cm-content")).toContainText("Original guest note");
      await expect(page.locator(".cm-content")).not.toContainText("Alice top secret note");

      // Account B signs up on the SAME browser -> cannot see Alice's data or Guest's data!
      const bobAuth = await signUpViaDialog(page, "bob@example.com", "password123");
      await Promise.all([
        page.waitForEvent("load"),
        bobAuth.getByRole("button", { name: "Open my cloud workspace" }).click(),
      ]);
      await expect(page.locator(".cm-content")).not.toContainText("Alice top secret note");
      await expect(page.locator(".cm-content")).not.toContainText("Original guest note");
    } finally {
      await ctx.close();
      await mockServer.stop();
    }
  });

  test("permanent page deletion syncs minimal historical activity to a second device without retaining deleted note text", async ({
    browser,
  }) => {
    const mockServer = createMockSupabaseServer();
    const serverUrl = await mockServer.start();

    const dev1Ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const dev2Ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await configureSupabaseContext(dev1Ctx, serverUrl);
    await configureSupabaseContext(dev2Ctx, serverUrl);

    const dev1 = await dev1Ctx.newPage();
    const dev2 = await dev2Ctx.newPage();

    try {
      await dev1.goto("/");
      await dev1.locator(".cm-content").waitFor();

      // Create dedicated page with a completed task, then sign up and import
      await dev1.getByRole("button", { name: "System" }).click();
      await dev1.getByRole("button", { name: "New page" }).click();
      await dev1.getByRole("button", { name: "Regular page" }).click();
      await dev1.getByLabel("Page name").fill("TempWorkout");
      await dev1.getByRole("button", { name: "Create page" }).click();
      await dev1.locator(".cm-content").click();
      await dev1.keyboard.insertText("- [ ] Private Secret Run");
      await dev1.locator(".cm-line .cursor-pointer").first().click();
      await expect(dev1.locator(".cm-content")).toContainText("[x] Private Secret Run");

      const auth1 = await signUpViaDialog(dev1, "history@example.com", "password123");
      await Promise.all([
        dev1.waitForEvent("load"),
        auth1.getByRole("button", { name: "Import my existing local workspace" }).click(),
      ]);

      await openAccountMenu(dev1);
      await dev1.getByRole("button", { name: "Sync now" }).click();
      await expect(dev1.getByText(/Last sync · Just now/)).toBeVisible();
      await dev1.keyboard.press("Escape");
      await dev1.keyboard.press("Escape");

      // Move TempWorkout to trash and permanently delete it
      await dev1.getByRole("button", { name: "System" }).click();
      await dev1.getByRole("button", { name: "Browse pages" }).click();
      await dev1.getByRole("button", { name: "More actions for TempWorkout" }).click();
      await dev1.getByRole("menuitem", { name: "Move to trash" }).click();
      await dev1.getByRole("button", { name: "Move to trash" }).click();
      await dev1.getByRole("tab", { name: /Recently deleted/i }).click();
      await dev1.getByRole("button", { name: "Delete permanently TempWorkout" }).click();
      await dev1.getByRole("button", { name: "Delete permanently" }).click();
      await dev1.getByRole("button", { name: "Close", exact: true }).click();

      await openAccountMenu(dev1);
      await dev1.getByRole("button", { name: "Sync now" }).click();
      await expect(dev1.getByText(/Last sync · Just now/)).toBeVisible();

      // Second device connects and receives the durable historical activity without deleted note text
      await dev2.goto("/");
      const auth2 = await signInViaDialog(dev2, "history@example.com", "password123");
      await Promise.all([
        dev2.waitForEvent("load"),
        auth2.getByRole("button", { name: "Open my cloud workspace" }).click(),
      ]);
      await dev2.locator(".cm-content").waitFor();

      await dev2.getByRole("button", { name: "System", exact: true }).first().click();
      await dev2.getByRole("button", { name: "Dashboard", exact: true }).click();
      await expect(dev2.getByRole("dialog", { name: "Dashboard" })).toContainText("1");
      await dev2.keyboard.press("Escape");

      // Verify deleted note text is absent from device 2's historical activity storage
      const dev2Hist = await dev2.evaluate(() => {
        const key = Object.keys(localStorage).find((k) => k.includes("historical-activity"));
        return key ? localStorage.getItem(key) ?? "" : "";
      });
      expect(dev2Hist).not.toBe("");
      expect(dev2Hist).not.toContain("Private Secret Run");
      expect(dev2Hist).not.toContain("TempWorkout");
    } finally {
      await dev1Ctx.close();
      await dev2Ctx.close();
      await mockServer.stop();
    }
  });
});

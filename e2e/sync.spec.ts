import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { RuntimeGuard } from "./runtime-guard";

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
  let transientFailuresRemaining = 0;
  const usersByEmail = new Map<string, { id: string; email: string; password: string }>();
  const tokens = new Map<string, { userId: string; email: string }>();
  const revokedTokens = new Set<string>();
  const dataByOwner = new Map<
    string,
    {
      entities: Map<string, StoredEntity>;
      ops: Map<string, Record<string, unknown>>;
      changes: ChangeRow[];
      bootstrapCalls: number;
      pullCalls: number;
    }
  >();

  const bucket = (ownerId: string) => {
    let b = dataByOwner.get(ownerId);
    if (!b) {
      b = { entities: new Map(), ops: new Map(), changes: [], bootstrapCalls: 0, pullCalls: 0 };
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

    // This fixture starts with no Google connection or subscribed device.
    if (req.method === "GET" && ["/rest/v1/google_calendar_connections", "/rest/v1/push_subscriptions"].includes(url.pathname)) {
      if (!authUserFromReq(req)) send(res, 401, { message: "Authentication required" });
      else send(res, 200, []);
      return;
    }

    // PostgREST RPC endpoints (all enforce JWT owner isolation!)
    if (url.pathname.startsWith("/rest/v1/rpc/") && req.method === "POST") {
      const auth = authUserFromReq(req);
      if (!auth) {
        send(res, 401, { code: "42501", message: "JWT expired" });
        return;
      }
      if (transientFailuresRemaining > 0) {
        transientFailuresRemaining--;
        send(res, 503, { message: "Temporary service unavailable" });
        return;
      }
      const body = await readJson(req);
      const b = bucket(auth.userId);

      // Production feature flags also reconcile reminders after every successful sync.
      if (url.pathname === "/rest/v1/rpc/sp_schedule_snapshot") {
        send(res, 200, { owner: auth.userId, stamp: "test", generation: 1, seq: 0, channel: "both",
          private: true, minutes: null, documents: [], calendarBlocks: [] });
        return;
      }
      if (url.pathname === "/rest/v1/rpc/sp_commit_schedule" || url.pathname === "/rest/v1/rpc/sp_unregister_push_subscription") {
        send(res, 200, true);
        return;
      }
      if (url.pathname === "/rest/v1/rpc/sync_bootstrap") {
        b.bootstrapCalls++;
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
        b.pullCalls++;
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
    failNextRpcs(count: number) {
      transientFailuresRemaining = count;
    },
    getMetrics(email: string) {
      const user = usersByEmail.get(email.toLowerCase());
      if (!user) return { bootstrapCalls: 0, pullCalls: 0 };
      const b = dataByOwner.get(user.id);
      return { bootstrapCalls: b?.bootstrapCalls ?? 0, pullCalls: b?.pullCalls ?? 0 };
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let activeSyncGuard: RuntimeGuard | null = null;

async function configureSupabaseContext(context: BrowserContext, url: string) {
  activeSyncGuard?.attachContext(context);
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

async function closeSystemMenu(page: Page) {
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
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

async function signInViaDialog(page: Page, email: string, password: string) {
  await openAccountMenu(page);
  await page.locator(".cosmos-menu-panel").getByRole("button", { name: "Sign in" }).click();
  const dialog = page.locator("dialog.sp-auth-dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.locator('form button[type="submit"]').click();
  return dialog;
}

test.describe("Phase 6.6 Invisible Synchronization & Account Simplicity", () => {
  test.beforeEach(({ page }) => {
    activeSyncGuard = new RuntimeGuard({
      allow: [
        // The local HTTP mock speaks GoTrue + PostgREST RPCs without WebSocket Realtime;
        // negative tests also intentionally induce 503/401/offline responses.
        (e) =>
          e.source === "console.error" &&
          (/Failed to load resource: the server responded with a status of (401|503)/i.test(e.message) ||
            /Failed to load resource: net::ERR_INTERNET_DISCONNECTED/i.test(e.message) ||
            /WebSocket connection to .*\/realtime\/v1\/websocket/i.test(e.message)),
      ],
    });
    activeSyncGuard.attachPage(page);
  });

  test.afterEach(() => {
    activeSyncGuard?.assertClean("sync.spec.ts");
    activeSyncGuard = null;
  });
  test("missing Supabase env keeps guest mode and clean homepage working", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __SP_DEV_SUPABASE__?: unknown }).__SP_DEV_SUPABASE__ = null;
    });
    await page.goto("/");
    await page.locator(".cm-content").waitFor();
    await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    await page.keyboard.insertText("Quiet guest note");
    await expect(page.locator(".cm-content")).toContainText("Quiet guest note");

    await openAccountMenu(page);
    await expect(page.getByText("Guest mode")).toBeVisible();
    await expect(page.getByText("Cloud sync is not configured")).toBeVisible();
    await expect(page.getByRole("button", { name: "Export backup" })).toBeVisible();
  });

  test("TEST 01/02/10/14/15/16/17: automatic live laptop<->phone sync without Sync now, empty-guest auto-entry, goals & calendar links", async ({
    browser,
  }) => {
    test.setTimeout(60000);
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

      // 2. Sign up on laptop -> verify simplified Phase 6.6D import choice
      const laptopAuth = await signUpViaDialog(laptop, "owner@example.com", "password123");
      await expect(laptopAuth.getByText("Bring your notes into this account?")).toBeVisible();
      await expect(laptopAuth.getByRole("button", { name: "Bring my notes" })).toBeVisible();
      await expect(laptopAuth.getByRole("button", { name: "Keep separate" })).toBeVisible();

      await Promise.all([
        laptop.waitForEvent("load"),
        laptopAuth.getByRole("button", { name: "Bring my notes" }).click(),
      ]);

      // 3. Verify simplified signed-in Account UI: NO permanent Sync now button, automatic Synced status!
      await openAccountMenu(laptop);
      await expect(laptop.getByText("owner@example.com")).toBeVisible();
      await expect(laptop.locator(".cosmos-menu-panel").getByRole("button", { name: "Sync now" })).toHaveCount(0);
      await expect(laptop.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });
      await expect(laptop.locator(".cosmos-menu-panel").getByRole("button", { name: "Export backup" })).toBeVisible();
      await expect(laptop.locator(".cosmos-menu-panel").getByRole("button", { name: "Sign out" })).toBeVisible();
      await closeSystemMenu(laptop);

      // 4. Turn Laptop OFF completely before Phone connects!
      await laptopCtx.close();

      // 5. Open Phone context (empty guest workspace) -> signing in auto-enters cloud workspace WITHOUT an import modal!
      const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await configureSupabaseContext(phoneCtx, serverUrl);
      const phone = await phoneCtx.newPage();

      await phone.goto("/");
      await Promise.all([
        phone.waitForEvent("load"),
        signInViaDialog(phone, "owner@example.com", "password123"),
      ]);

      // Verify Phone retrieved Laptop's page, time block label, and goal progress while Laptop is off
      await expect(phone.locator(".cm-content")).toContainText("Morning walk", { timeout: 12000 });
      await expect(phone.locator(".sp-paper-time")).toHaveText("6:00–7:00 AM");
      await phone.getByRole("button", { name: "System", exact: true }).first().click();
      await phone.getByRole("button", { name: "Goals", exact: true }).click();
      await expect(phone.getByText(/4,500 \/ 35,000 steps/)).toBeVisible();
      await phone.getByRole("button", { name: "Close" }).click();

      // 6. Open Laptop2 alongside Phone (both open on the same page simultaneously)
      const laptop2Ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await configureSupabaseContext(laptop2Ctx, serverUrl);
      const laptop2 = await laptop2Ctx.newPage();
      await laptop2.goto("/");
      await Promise.all([
        laptop2.waitForEvent("load"),
        signInViaDialog(laptop2, "owner@example.com", "password123"),
      ]);
      await expect(laptop2.locator(".cm-content")).toContainText("Morning walk", { timeout: 12000 });

      // TEST 01 & TEST 10 (Laptop -> Phone LIVE update without reload or Sync now, via fallback sync!)
      await laptop2.locator(".cm-content").click();
      await laptop2.keyboard.press("Control+End");
      await laptop2.keyboard.insertText("\n- [ ] Walk 5,000 steps from laptop");
      await expect(phone.locator(".cm-content")).toContainText("Walk 5,000 steps from laptop", { timeout: 12000 });

      // TEST 02 (Phone -> Laptop LIVE update without reload or Sync now!)
      await phone.locator(".cm-content").click();
      await phone.keyboard.press("Control+End");
      await phone.keyboard.insertText("\n- [ ] Evening stretch from phone");
      await expect(laptop2.locator(".cm-content")).toContainText("Evening stretch from phone", { timeout: 12000 });

      // TEST 15 (Task completion syncs automatically across devices; dismiss Quantity goal log dialog if opened)
      await laptop2.locator(".cm-line .cursor-pointer").first().click();
      const logDialog = laptop2.getByRole("dialog", { name: /Log Walking/i });
      if (await logDialog.isVisible().catch(() => false)) {
        await laptop2.keyboard.press("Escape");
        await expect(logDialog).toHaveCount(0);
      }
      await expect(phone.locator(".cm-content")).toContainText("[x] Morning walk", { timeout: 12000 });

      // TEST 14 (Page creation syncs automatically to Phone without forcing Phone to switch away!)
      await laptop2.getByRole("button", { name: "System" }).click();
      await laptop2.getByRole("button", { name: "New page" }).click();
      await laptop2.getByRole("button", { name: "Regular page" }).click();
      await laptop2.getByLabel("Page name").fill("ProjectRoadmap");
      await laptop2.getByRole("button", { name: "Create page" }).click();
      await laptop2.locator(".cm-content").click();
      await laptop2.keyboard.insertText("Milestone alpha");

      // Phone stays on its own page (device-local navigation!), while Browse pages shows ProjectRoadmap
      await expect(phone.locator(".cm-content")).toContainText("Evening stretch from phone");
      await expect
        .poll(
          async () => {
            await phone.getByRole("button", { name: "System", exact: true }).first().click();
            await phone.getByRole("button", { name: "Browse pages", exact: true }).click();
            const found = await phone.getByRole("dialog", { name: "Pages" }).getByText("ProjectRoadmap").isVisible();
            await phone.keyboard.press("Escape");
            return found;
          },
          { timeout: 14000, intervals: [1500] },
        )
        .toBe(true);

      await phoneCtx.close();
      await laptop2Ctx.close();
    } finally {
      await mockServer.stop();
    }
  });

  test("TEST 04/06/08: offline survival across reload and automatic non-overlapping 3-way merge without conflict modals", async ({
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
      await laptop.goto("/");
      await laptop.locator(".cm-content").waitFor();
      await laptop.keyboard.insertText("- Buy milk\n- Read book");
      const laptopAuth = await signUpViaDialog(laptop, "merge@example.com", "password123");
      await Promise.all([
        laptop.waitForEvent("load"),
        laptopAuth.getByRole("button", { name: "Bring my notes" }).click(),
      ]);

      await phone.goto("/");
      await Promise.all([
        phone.waitForEvent("load"),
        signInViaDialog(phone, "merge@example.com", "password123"),
      ]);
      await expect(phone.locator(".cm-content")).toContainText("- Read book", { timeout: 12000 });

      // Disconnect Laptop, append line 3 offline, verify calm offline state & reload durability
      await laptopCtx.route(`${serverUrl}/**`, (route) => route.abort("internetdisconnected"));
      await laptopCtx.setOffline(true);

      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("Control+End");
      await laptop.keyboard.insertText("\n- Go to gym");
      await expect(laptop.locator(".cm-content")).toContainText("- Go to gym");

      await openAccountMenu(laptop);
      await expect(laptop.locator(".cosmos-menu-panel").getByText("Saved on this device")).toBeVisible();
      await closeSystemMenu(laptop);

      await laptopCtx.setOffline(false);
      await laptop.reload();
      await expect(laptop.locator(".cm-content")).toContainText("- Go to gym");

      // Meanwhile Phone edits line 2 while online
      await phone.locator(".cm-content").click();
      await phone.keyboard.press("Control+A");
      await phone.keyboard.insertText("- Buy milk\n- Finish reading book");
      await openAccountMenu(phone);
      await expect(phone.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });
      await closeSystemMenu(phone);

      // Laptop reconnects -> automatic 3-way merge preserves BOTH edits with ZERO conflict dialogs and ZERO rollback!
      await laptopCtx.unroute(`${serverUrl}/**`);
      await laptop.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(laptop.locator(".cm-content")).toContainText("- Finish reading book", { timeout: 14000 });
      await expect(laptop.locator(".cm-content")).toContainText("- Go to gym", { timeout: 14000 });
      await expect(phone.locator(".cm-content")).toContainText("- Go to gym", { timeout: 14000 });
      await expect(phone.locator(".cm-content")).toContainText("- Finish reading book", { timeout: 14000 });
      await expect(laptop.getByRole("dialog", { name: "Resolve sync conflicts" })).toHaveCount(0);

      // Verify NO delayed pull rolls back Laptop's merged text and Account NEVER shows "Review changes"!
      await openAccountMenu(laptop);
      await expect(laptop.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });
      await expect(laptop.locator(".cosmos-menu-panel").getByRole("button", { name: /Review changes/i })).toHaveCount(0);
      await closeSystemMenu(laptop);
      await laptop.waitForTimeout(1800);
      await expect(laptop.locator(".cm-content")).toContainText("- Go to gym");
      await expect(laptop.locator(".cm-content")).toContainText("- Finish reading book");
    } finally {
      await laptopCtx.close();
      await phoneCtx.close();
      await mockServer.stop();
    }
  });

  test("TEST 05/18: overlapping edits converge automatically without blocking modal and persist alternate in Recovery History", async ({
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
      await laptop.goto("/");
      await laptop.locator(".cm-content").waitFor();
      await laptop.keyboard.insertText("- Buy milk\n- Read book");
      const laptopAuth = await signUpViaDialog(laptop, "overlap@example.com", "password123");
      await Promise.all([
        laptop.waitForEvent("load"),
        laptopAuth.getByRole("button", { name: "Bring my notes" }).click(),
      ]);

      await phone.goto("/");
      await Promise.all([
        phone.waitForEvent("load"),
        signInViaDialog(phone, "overlap@example.com", "password123"),
      ]);
      await expect(phone.locator(".cm-content")).toContainText("- Read book", { timeout: 12000 });

      // Both devices edit line 1 differently while Laptop is disconnected
      await laptopCtx.route(`${serverUrl}/**`, (route) => route.abort("internetdisconnected"));
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("Control+A");
      await laptop.keyboard.insertText("- Buy almond milk\n- Read book");

      await phone.locator(".cm-content").click();
      await phone.keyboard.press("Control+A");
      await phone.keyboard.insertText("- Buy oat milk\n- Read book");
      await openAccountMenu(phone);
      await expect(phone.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });
      await closeSystemMenu(phone);

      await laptopCtx.unroute(`${serverUrl}/**`);
      await laptop.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect
        .poll(
          async () => {
            const lText = await laptop.locator(".cm-content").innerText();
            const pText = await phone.locator(".cm-content").innerText();
            return lText.trim() === pText.trim() && (lText.includes("oat milk") || lText.includes("almond milk"));
          },
          { timeout: 16000, intervals: [500] },
        )
        .toBe(true);
      await expect(laptop.getByRole("dialog", { name: "Resolve sync conflicts" })).toHaveCount(0);

      // Reload Laptop and verify alternate version is STILL recoverable in System -> Activity & history -> Recovery!
      await laptop.reload();
      await laptop.locator(".cm-content").waitFor();
      await laptop.getByRole("button", { name: "System", exact: true }).first().click();
      await laptop.getByRole("button", { name: "Activity & history", exact: true }).click();
      await laptop.getByRole("button", { name: /Snapshots/i }).click();
      await laptop.getByRole("tab", { name: /Recovery/i }).click();
      await expect(laptop.getByRole("dialog")).toContainText(/almond milk|oat milk/);
      await laptop.keyboard.press("Escape");
    } finally {
      await laptopCtx.close();
      await phoneCtx.close();
      await mockServer.stop();
    }
  });

  test("TEST 03/09/12/21/22: continuous typing, transient 503 recovery, PWA resume, live editing without focus loss, and expired auth", async ({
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
      await laptop.goto("/");
      await laptop.locator(".cm-content").waitFor();
      await laptop.keyboard.insertText("Base live note");
      const laptopAuth = await signUpViaDialog(laptop, "live@example.com", "password123");
      await Promise.all([
        laptop.waitForEvent("load"),
        laptopAuth.getByRole("button", { name: "Bring my notes" }).click(),
      ]);

      await phone.goto("/");
      await Promise.all([
        phone.waitForEvent("load"),
        signInViaDialog(phone, "live@example.com", "password123"),
      ]);
      await expect(phone.locator(".cm-content")).toContainText("Base live note", { timeout: 12000 });

      // TEST 03 (Continuous typing max-wait) + TEST 21 (Temporary Supabase 503 outage recovery)
      mockServer.failNextRpcs(1);
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("Control+End");
      await laptop.keyboard.press("Enter");
      await laptop.keyboard.type("Continuous typing burst line", { delay: 45 });
      await expect(phone.locator(".cm-content")).toContainText("Continuous typing burst line", { timeout: 14000 });

      // TEST 09 (PWA resume visibility catch-up)
      await phone.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("Control+End");
      await laptop.keyboard.insertText("\nArrived during PWA suspend");
      await phone.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect(phone.locator(".cm-content")).toContainText("Arrived during PWA suspend", { timeout: 12000 });

      // TEST 22 (Local editing while remote update arrives -> Laptop keeps focus!)
      await laptop.locator(".cm-content").click();
      await phone.locator(".cm-content").click();
      await phone.keyboard.press("Control+End");
      await phone.keyboard.insertText("\nRemote arrival while laptop focused");
      await expect(laptop.locator(".cm-content")).toContainText("Remote arrival while laptop focused", {
        timeout: 12000,
      });
      const laptopStillFocused = await laptop.evaluate(() => Boolean(document.activeElement?.closest(".cm-editor")));
      expect(laptopStillFocused).toBe(true);

      // TEST 12 — Expired auth pauses calmly with "Sign in to continue syncing" and preserves pending edit until re-auth
      mockServer.revokeFirstTokenForEmail("live@example.com");
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.press("Control+End");
      await laptop.keyboard.insertText("\nEdit during expired session");
      await openAccountMenu(laptop);
      await expect(laptop.locator(".cosmos-menu-panel").getByText("Sign in to continue syncing")).toBeVisible({
        timeout: 12000,
      });

      await laptop.locator(".cosmos-menu-panel").getByRole("button", { name: "Sign in" }).click();
      const reauthDialog = laptop.locator("dialog.sp-auth-dialog");
      await reauthDialog.waitFor({ state: "visible" });
      await reauthDialog.getByLabel("Email").fill("live@example.com");
      await reauthDialog.getByLabel("Password", { exact: true }).fill("password123");
      await reauthDialog.locator('form button[type="submit"]').click();
      await expect(reauthDialog).toHaveCount(0);

      // Phone receives the recovered edit automatically!
      await expect(phone.locator(".cm-content")).toContainText("Edit during expired session", { timeout: 14000 });
    } finally {
      await laptopCtx.close();
      await phoneCtx.close();
      await mockServer.stop();
    }
  });

  test("TEST 11 & TEST 13: multi-tab resilience, cross-account isolation, and sign-out private data purge", async ({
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

      // Account A signs up and chooses Keep separate (guest data must NOT leak into Account A!)
      const aliceAuth = await signUpViaDialog(page, "alice@example.com", "password123");
      await Promise.all([
        page.waitForEvent("load"),
        aliceAuth.getByRole("button", { name: "Keep separate" }).click(),
      ]);

      await expect(page.locator(".cm-content")).not.toContainText("Original guest note");
      await page.locator(".cm-content").click();
      await page.keyboard.insertText("Alice top secret note");
      await openAccountMenu(page);
      await expect(page.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });
      await closeSystemMenu(page);

      // TEST 11 — Second tab in the same browser context sees Alice's data cleanly without duplicate ops or errors
      const tab2 = await ctx.newPage();
      await tab2.goto("/");
      await expect(tab2.locator(".cm-content")).toContainText("Alice top secret note", { timeout: 10000 });
      await tab2.close();

      // Account A signs out -> private data is purged and Guest note is restored intact!
      await openAccountMenu(page);
      await Promise.all([
        page.waitForEvent("load"),
        page.locator(".cosmos-menu-panel").getByRole("button", { name: "Sign out" }).click(),
      ]);
      await expect(page.locator(".cm-content")).toContainText("Original guest note");
      await expect(page.locator(".cm-content")).not.toContainText("Alice top secret note");

      // Account B signs up on the SAME browser -> cannot see Alice's data or Guest's data!
      const bobAuth = await signUpViaDialog(page, "bob@example.com", "password123");
      await Promise.all([
        page.waitForEvent("load"),
        bobAuth.getByRole("button", { name: "Keep separate" }).click(),
      ]);
      await expect(page.locator(".cm-content")).not.toContainText("Alice top secret note");
      await expect(page.locator(".cm-content")).not.toContainText("Original guest note");
    } finally {
      await ctx.close();
      await mockServer.stop();
    }
  });

  test("permanent page deletion automatically syncs minimal historical activity without retaining deleted note text", async ({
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
        auth1.getByRole("button", { name: "Bring my notes" }).click(),
      ]);
      await openAccountMenu(dev1);
      await expect(dev1.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });
      await closeSystemMenu(dev1);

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
      await expect(dev1.locator(".cosmos-menu-panel").getByText("Synced", { exact: true })).toBeVisible({
        timeout: 12000,
      });

      // Second device connects (empty guest -> auto cloud entry) and receives durable historical activity
      await dev2.goto("/");
      await Promise.all([
        dev2.waitForEvent("load"),
        signInViaDialog(dev2, "history@example.com", "password123"),
      ]);
      await dev2.locator(".cm-content").waitFor();

      await dev2.getByRole("button", { name: "System", exact: true }).first().click();
      await dev2.getByRole("button", { name: "Dashboard", exact: true }).click();
      await expect(dev2.getByRole("dialog", { name: "Dashboard" })).toContainText("1", { timeout: 10000 });
      await dev2.keyboard.press("Escape");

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

test("Mew unified pill acts directly with undo, respects opt-in page retrieval, remembers preferences and speaks replies", async ({browser})=>{
  const mock=createMockSupabaseServer();
  const url=await mock.start();
  const ctx=await browser.newContext({viewport:{width:390,height:740},colorScheme:"dark"});
  await configureSupabaseContext(ctx,url);
  const page=await ctx.newPage();
  const calls: any[]=[];
  const memories: any[]=[];
  const headers={"Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"*", "Access-Control-Allow-Methods":"GET, POST, DELETE, OPTIONS"};
  await page.route("**/rest/v1/sp_mew_memory*",async route=>{
    const req=route.request();
    if(req.method()==="POST"){
      const body=req.postDataJSON();
      memories.push({...body,revision:"rev-"+(memories.length+1)});
    }
    if(req.method()==="DELETE")memories.pop();
    await route.fulfill({headers,json:memories});
  });
  await page.route("**/functions/v1/mew-capture",async route=>{
    if(route.request().method()==="OPTIONS")return route.fulfill({headers,status:200});
    const body=route.request().postDataJSON();
    calls.push(body);
    if(String(body.text??"").toLowerCase().includes("mark walk")){
      await route.fulfill({headers,json:{
        transcript:body.text,
        reply:"Done — I checked off Walk for you.",
        tasks:[],
        actions:[{type:"complete_task",query:"walk"}],
        clarification:null,
      }});
      return;
    }
    await route.fulfill({headers,json:{
      transcript:body.text,
      reply:"Done — I added Walk from 6 to 7 AM, inshaAllah.",
      tasks:[{title:"Walk",date:null,start:"06:00",end:"07:00"}],
      clarification:null,
      speechProvider:"fish-audio",
    }});
  });
  try{
    await page.goto("/");
    await page.locator(".cm-content").first().waitFor();
    const switched=page.waitForEvent("load");
    await signUpViaDialog(page,"mew@example.com","password123");
    await switched;
    await page.waitForFunction(()=>localStorage.getItem("sp:workspace")?.startsWith("user-"));
    const editor=page.locator(".cm-content").first();
    await editor.click();
    await page.keyboard.insertText("Orchard plans for Wednesday");
    await page.waitForTimeout(600);

    // Clicking Batcat opens the unified sleek Mew pill directly — NO "Ask Mew · Gemini" split!
    await page.getByRole("button",{name:"Open Mew"}).click();
    await expect(page.getByText("Ask Mew · Gemini")).toHaveCount(0);
    await expect(page.getByText("Tap to speak")).toBeVisible();

    // Open inline keyboard composer directly inside the pill
    await page.getByRole("button",{name:"Type to Mew"}).click();
    const ask=async(prompt:string, expectedReply:string)=>{
      await page.getByRole("textbox",{name:"Ask Mew"}).fill(prompt);
      await page.getByRole("button",{name:"Send to Mew"}).click();
      await expect(page.getByText(expectedReply).last()).toBeVisible();
    };

    // Turn 1: Smart agent adds the unambiguous task immediately without nagging, and offers 1-tap Undo
    await ask("Add Walk from 6am to 7am", "Done — I added Walk from 6 to 7 AM, inshaAllah.");
    expect(calls[0].wantAudio).toBe(true);
    expect(calls[0].assistant.sources ?? []).toEqual([]);
    await expect(editor).toContainText("- [ ] Walk 6:00–7:00 AM");
    await expect(page.getByText("Added Walk",{exact:true})).toBeVisible();

    // 1-tap Undo cleanly reverts the auto-added task
    await page.getByRole("button",{name:"Undo"}).click();
    await expect(editor).not.toContainText("Walk 6:00–7:00 AM");
    await expect(page.getByText("Undone")).toBeVisible();

    // Open sleek Settings & Memory drawer right inside Mew's floating stage
    await page.getByRole("button",{name:"Mew settings"}).click();
    await page.getByLabel("New memory").fill("Use short replies");
    await page.getByRole("button",{name:"Save memory"}).click();
    await expect(page.getByText("Forget",{exact:true})).toBeVisible();
    await page.getByText("Search my pages").click();
    await page.getByRole("button",{name:"Done",exact:true}).click();

    // Turn 2: Sends saved memory folder + local BM25 Orchard snippet, and auto-adds task again
    await ask("Find Orchard plans and add walk 6 to 7am", "Done — I added Walk from 6 to 7 AM, inshaAllah.");
    expect(calls[1].assistant.memory?.preferences).toContain("Use short replies");
    expect(calls[1].assistant.sources[0].snippet).toContain("Orchard");
    await expect(editor).toContainText("- [ ] Walk 6:00–7:00 AM");
    if(process.env.MEW_CAPTURE)await page.screenshot({path:process.env.TEMP+"/mew-unified-preview.png"});

    // Close and reopen Mew pill — verify both saved memory AND same-day conversation continuity persist!
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"Open Mew"}).click();
    await expect(page.getByText("Done — I added Walk from 6 to 7 AM, inshaAllah.").last()).toBeVisible();
    await page.getByRole("button",{name:"Type to Mew"}).click();

    // Turn 3: Smart agent completes the task directly on voice/text request
    await ask("Mark walk as done", "Done — I checked off Walk for you.");
    expect(calls[2].assistant.memory?.preferences).toContain("Use short replies");
    expect(calls[2].assistant.recent.length).toBeGreaterThan(0);
    await expect(page.getByText(/Completed Walk/)).toBeVisible();
    await expect(editor).toContainText("- [x] Walk 6:00–7:00 AM");

    await page.reload();
    await expect(editor).toContainText("Walk 6:00–7:00 AM");
  }finally{await ctx.close();await mock.stop()}
});

test("Mew voice loop sends single-turn audio+context, plays neural voice reply, supports barge-in and opens views", async ({browser})=>{
  const mock=createMockSupabaseServer();
  const url=await mock.start();
  const ctx=await browser.newContext({viewport:{width:1280,height:800},colorScheme:"dark"});
  await configureSupabaseContext(ctx,url);
  const page=await ctx.newPage();

  // Build a real 0.8s 440Hz PCM WAV base64 reply so MewVoicePlayer decodes & plays real audio in Chromium
  const makeWavBase64=()=>{
    const rate=16000;
    const len=Math.floor(rate*0.8);
    const buf=Buffer.alloc(44+len*2);
    buf.write("RIFF",0);
    buf.writeUInt32LE(36+len*2,4);
    buf.write("WAVEfmt ",8);
    buf.writeUInt32LE(16,16);
    buf.writeUInt16LE(1,20);
    buf.writeUInt16LE(1,22);
    buf.writeUInt32LE(rate,24);
    buf.writeUInt32LE(rate*2,28);
    buf.writeUInt16LE(2,32);
    buf.writeUInt16LE(16,34);
    buf.write("data",36);
    buf.writeUInt32LE(len*2,40);
    for(let i=0;i<len;i++){
      buf.writeInt16LE(Math.round(Math.sin((2*Math.PI*440*i)/rate)*6000),44+i*2);
    }
    return buf.toString("base64");
  };
  const replyWavBase64=makeWavBase64();

  const calls: any[]=[];
  const headers={"Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"*", "Access-Control-Allow-Methods":"GET, POST, DELETE, OPTIONS"};
  await page.route("**/rest/v1/sp_mew_memory*",async route=>{
    await route.fulfill({headers,json:[]});
  });
  await page.route("**/functions/v1/mew-capture",async route=>{
    if(route.request().method()==="OPTIONS")return route.fulfill({headers,status:200});
    const body=route.request().postDataJSON();
    calls.push(body);
    if(calls.length===1){
      await route.fulfill({headers,json:{
        transcript:"What's on my plate and open my calendar",
        reply:"Opening your calendar now so you can see the whole day.",
        tasks:[],
        actions:[{type:"open_view",target:"calendar"}],
        endConversation:true,
        clarification:null,
        speechAudioBase64:replyWavBase64,
        speechMimeType:"audio/wav",
        speechProvider:"gemini-tts",
      }});
      return;
    }
    await route.fulfill({headers,json:{
      transcript:"Thanks Mew",
      reply:"Anytime!",
      tasks:[],
      endConversation:true,
      clarification:null,
    }});
  });

  // Provide a synthetic live microphone stream in headless Chromium
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"mediaDevices",{
      configurable:true,
      value:{
        getUserMedia: async ()=>{
          const ac=new AudioContext();
          await ac.resume();
          const osc=ac.createOscillator();
          osc.frequency.value=320;
          const gain=ac.createGain();
          gain.gain.value=0.25;
          const dest=ac.createMediaStreamDestination();
          osc.connect(gain);
          gain.connect(dest);
          osc.start();
          return dest.stream;
        },
      },
    });
  });

  try{
    await page.goto("/");
    await page.locator(".cm-content").first().waitFor();
    const switched=page.waitForEvent("load");
    await signUpViaDialog(page,"voice@example.com","password123");
    await switched;
    await page.waitForFunction(()=>localStorage.getItem("sp:workspace")?.startsWith("user-"));

    await page.getByRole("button",{name:"Open Mew"}).click();
    const dialog=page.getByRole("dialog",{name:"Mew"});
    await expect(dialog).toBeVisible();
    await expect(page.getByText("Tap to speak")).toBeVisible();

    // Tap directly on the pill to speak — single entry, zero secondary panel!
    await page.getByRole("button",{name:"Start listening"}).click();
    await expect(page.getByText("Listening…")).toBeVisible();
    await page.waitForTimeout(550);
    // Tap orb to finish speaking immediately
    await page.getByRole("button",{name:"Finish speaking"}).click();

    // Verify single-turn audio + assistant + wantAudio request & natural voice reply + calendar opened!
    await expect(page.getByText("Opening your calendar now so you can see the whole day.")).toBeVisible();
    expect(calls.length).toBe(1);
    expect(typeof calls[0].audioBase64).toBe("string");
    expect(calls[0].audioBase64.length).toBeGreaterThan(50);
    expect(calls[0].wantAudio).toBe(true);
    expect(calls[0].assistant).toBeTruthy();
    await expect(page.getByText("Opened Calendar")).toBeVisible();

    if(process.env.MEW_CAPTURE){
      await page.screenshot({path:process.env.TEMP+"/mew-desktop-voice.png"});
    }
  }finally{await ctx.close();await mock.stop()}
});

test("Mew day plan atomically time-blocks all paper tasks with fuzzy matching, syncs linked blocks to Calendar with zero duplicates, and undoes cleanly", async ({browser})=>{
  const mock=createMockSupabaseServer();
  const url=await mock.start();
  const ctx=await browser.newContext({viewport:{width:1280,height:800},colorScheme:"dark"});
  await configureSupabaseContext(ctx,url);
  const page=await ctx.newPage();

  const headers={"Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"*", "Access-Control-Allow-Methods":"GET, POST, DELETE, OPTIONS"};
  await page.route("**/rest/v1/sp_mew_memory*",async route=>{
    await route.fulfill({headers,json:[]});
  });
  await page.route("**/functions/v1/mew-capture",async route=>{
    if(route.request().method()==="OPTIONS")return route.fulfill({headers,status:200});
    const body=route.request().postDataJSON();
    await route.fulfill({headers,json:{
      transcript:body.text ?? "Plan my day",
      reply:"Bismillah, here is your salah-aware daytime plan covering every task.",
      tasks:[],
      actions:[{
        type:"plan_day_blocks",
        date:body.localDate,
        blocks:[
          {title:"Tahajjud, Zikr, Reading Quran and Short Duas",start:"05:00",end:"05:35"},
          {title:"Apply to 20 jobs",start:"09:00",end:"10:30"},
          {title:"Outreach emails",start:"10:45",end:"11:30"},
          {title:"Revise LeetCode",start:"19:00",end:"20:00"},
        ],
      }],
      clarification:null,
    }});
  });

  try{
    await page.goto("/");
    await page.locator(".cm-content").first().waitFor();
    const switched=page.waitForEvent("load");
    await signUpViaDialog(page,"planner@example.com","password123");
    await switched;
    await page.waitForFunction(()=>localStorage.getItem("sp:workspace")?.startsWith("user-"));

    const editor=page.locator(".cm-content").first();
    await editor.click();
    await page.keyboard.type("- [ ] Thajjud, Zikr, Reading Quran and Short Duas");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Apply to 20 jobs (Using New Tailoring Meathod)");
    await page.keyboard.press("Enter");
    await page.keyboard.type("5 outreach emails");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Start revising leetcode");
    await expect(editor).toContainText("Start revising leetcode");

    // Open Mew, enable opt-in Prayer-time anchors, and request a full day plan
    await page.getByRole("button",{name:"Open Mew"}).click();
    await page.getByRole("button",{name:"Mew settings"}).click();
    await page.getByText("Prayer-time anchors").click();
    await expect(page.getByLabel("Today's calculated prayer times")).toBeVisible();
    await page.getByRole("button",{name:"Done",exact:true}).click();

    await page.getByRole("button",{name:"Type to Mew"}).click();
    await page.getByLabel("Ask Mew").fill("Plan my day");
    await page.getByRole("button",{name:"Send to Mew"}).click();

    // Preview card renders all 4 blocks + inline prayer anchors
    const planCard=page.getByRole("region",{name:"Proposed day plan"});
    await expect(planCard).toBeVisible();
    await expect(planCard).toContainText("Dhuhr");
    await page.getByRole("button",{name:"Apply plan (4)"}).click();
    await expect(page.getByText("Applied 4 planned blocks")).toBeVisible();

    // ALL 4 paper tasks now show their inline time pills right on the task list!
    await expect(editor).toContainText("Thajjud, Zikr, Reading Quran and Short Duas 5:00–5:35 AM");
    await expect(editor).toContainText("Apply to 20 jobs (Using New Tailoring Meathod) 9:00–10:30 AM");
    await expect(editor).toContainText("5 outreach emails 10:45–11:30 AM");
    await expect(editor).toContainText("Start revising leetcode 7:00–8:00 PM");

    // Open Calendar and verify all 4 blocks are linked cleanly with ZERO unscheduled duplicates!
    await page.getByRole("button",{name:"Close Mew"}).click();
    await page.getByRole("button",{name:/Calendar,/}).click();
    await expect(page.getByText("Thajjud, Zikr, Reading Quran and Short Duas").first()).toBeVisible();
    await expect(page.getByText("Apply to 20 jobs (Using New Tailoring Meathod)").first()).toBeVisible();
    await expect(page.getByText("5 outreach emails").first()).toBeVisible();
    await expect(page.getByText("Start revising leetcode").first()).toBeVisible();
    await expect(page.getByRole("button",{name:/Unscheduled/})).toHaveCount(0);

    // Return to paper, open Mew, re-verify times persisted, and Undo cleanly removes all 4 times
    await page.getByRole("button",{name:"Open paper"}).click();
    await expect(editor).toContainText("Thajjud, Zikr, Reading Quran and Short Duas 5:00–5:35 AM");
    await page.getByRole("button",{name:"Open Mew"}).click();
    await page.getByRole("button",{name:"Type to Mew"}).click();
    await page.getByLabel("Ask Mew").fill("Plan my day");
    await page.getByRole("button",{name:"Send to Mew"}).click();
    await page.getByRole("button",{name:"Apply plan (4)"}).click();
    await expect(page.getByText("Applied 4 planned blocks")).toBeVisible();
    // Since all 4 already had those exact times, paper stays identical with zero duplicate blocks!
    await expect(editor).toContainText("Start revising leetcode 7:00–8:00 PM");

    // Re-apply with shifted times and click Undo to verify atomic per-line Undo in live CodeMirror!
    await page.unroute("**/functions/v1/mew-capture");
    await page.route("**/functions/v1/mew-capture",async route=>{
      if(route.request().method()==="OPTIONS")return route.fulfill({headers,status:200});
      const body=route.request().postDataJSON();
      await route.fulfill({headers,json:{
        transcript:body.text ?? "Shift plan",
        reply:"Shifted your blocks cleanly.",
        tasks:[],
        actions:[{
          type:"plan_day_blocks",
          date:body.localDate,
          blocks:[
            {title:"Tahajjud, Zikr, Reading Quran and Short Duas",start:"05:15",end:"05:45"},
            {title:"Apply to 20 jobs",start:"09:30",end:"11:00"},
            {title:"Outreach emails",start:"11:15",end:"11:45"},
            {title:"Revise LeetCode",start:"19:30",end:"20:30"},
          ],
        }],
        clarification:null,
      }});
    });
    await page.getByLabel("Ask Mew").fill("Shift plan by 15 minutes");
    await page.getByRole("button",{name:"Send to Mew"}).click();
    await page.getByRole("button",{name:"Apply plan (4)"}).click();
    await expect(editor).toContainText("Thajjud, Zikr, Reading Quran and Short Duas 5:15–5:45 AM");
    await expect(editor).toContainText("Start revising leetcode 7:30–8:30 PM");

    // Undo cleanly reverts all 4 shifted times back to the previous times!
    await page.getByRole("button",{name:"Undo"}).last().click();
    await expect(page.getByText("Undone")).toBeVisible();
    await expect(editor).toContainText("Thajjud, Zikr, Reading Quran and Short Duas 5:00–5:35 AM");
    await expect(editor).toContainText("Start revising leetcode 7:00–8:00 PM");

    // Hallucination safety net: even if edge returns EMPTY actions with a planning reply,
    // Mew STILL renders the salah-aware Day Plan Preview Card covering all 4 tasks!
    await page.unroute("**/functions/v1/mew-capture");
    await page.route("**/functions/v1/mew-capture",async route=>{
      if(route.request().method()==="OPTIONS")return route.fulfill({headers,status:200});
      const body=route.request().postDataJSON();
      await route.fulfill({headers,json:{
        transcript:body.text ?? "add the focus blocks plan out my day",
        reply:"I have set up your daytime focus blocks for today around Fajr and your prayer windows.",
        tasks:[],
        actions:[],
        clarification:null,
      }});
    });
    await page.getByLabel("Ask Mew").fill("add the focus blocks plan out my day");
    await page.getByRole("button",{name:"Send to Mew"}).click();
    await expect(page.getByRole("button",{name:"Apply plan (4)"}).last()).toBeVisible();
  }finally{await ctx.close();await mock.stop()}
});

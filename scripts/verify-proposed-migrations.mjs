#!/usr/bin/env node
/**
 * Real Disposable PostgreSQL Verification Harness for Proposed Migrations 007–010.
 *
 * Applies migrations 001–006 followed by proposed migrations (007, 008, and optionally 009/010)
 * against a REAL PostgreSQL engine (via PGlite WASM or a real PostgreSQL connection) with
 * Supabase-compatible `auth` schema, `anon`, `authenticated`, and `service_role` roles,
 * `FORCE ROW LEVEL SECURITY`, and real transaction isolation.
 *
 * NEVER touches production Supabase! Always runs against a brand-new disposable database.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const pgliteRunnerPath = process.env.PGLITE_MODULE_PATH ||
  path.resolve(
    process.env.USERPROFILE || "",
    ".gemini/antigravity-cli/brain/98bc4965-a32d-46ce-aa84-561ae75437f6/scratch/pg-runner/node_modules/@electric-sql/pglite/dist/index.cjs",
  );

const require = createRequire(import.meta.url);
const { PGlite } = require(pgliteRunnerPath);

const ACCT_A = "11111111-1111-4111-8111-111111111111";
const ACCT_B = "22222222-2222-4222-8222-222222222222";

async function asRole(db, role, userId, claims, fn) {
  await db.exec("BEGIN");
  try {
    await db.exec(`SET LOCAL ROLE ${role}`);
    if (userId) {
      await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [userId]);
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: userId, role, ...claims }),
      ]);
    } else {
      await db.query("SELECT set_config('request.jwt.claim.sub', '', true)");
      await db.query("SELECT set_config('request.jwt.claims', '{}', true)");
    }
    const result = await fn();
    await db.exec("COMMIT");
    return result;
  } catch (err) {
    await db.exec("ROLLBACK");
    throw err;
  }
}

async function expectSqlError(promise, pattern, label) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `Expected SQL error for: ${label}`);
  assert.match(String(caught.message || caught), pattern, `Unexpected error for ${label}: ${caught.message}`);
}

async function createDisposableDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS auth;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

    CREATE TABLE auth.users (
      id uuid PRIMARY KEY,
      email text
    );
    INSERT INTO auth.users (id, email) VALUES
      ('${ACCT_A}', 'a@disposable.test'),
      ('${ACCT_B}', 'b@disposable.test');

    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    CREATE OR REPLACE FUNCTION auth.jwt()
    RETURNS jsonb LANGUAGE sql STABLE AS $$
      SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
    $$;
  `);

  const baseMigrations = [
    "supabase/migrations/20261214000001_initial_schema.sql",
    "supabase/migrations/20261214000002_rls_and_security.sql",
    "supabase/migrations/20261214000003_sync_functions_and_realtime.sql",
    "supabase/migrations/20261214000004_document_trash.sql",
    "supabase/migrations/20261214000005_historical_activity.sql",
    "supabase/migrations/20261214000006_goal_history_and_sync_privacy.sql",
    "supabase/migrations/proposed/20261216000007_workspace_generation_and_reset.sql",
    "supabase/migrations/proposed/20261216000008_category_color_sync.sql",
  ];

  const optionalProposed = [
    "supabase/migrations/proposed/20261216000009_google_calendar_sync.sql",
    "supabase/migrations/proposed/20261216000010_web_push_reminders.sql",
    "supabase/migrations/proposed/20261216000011_schedule_bridge.sql",
  ];

  for (const rel of baseMigrations) {
    const sql = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    await db.exec(sql);
  }
  const appliedOptional = [];
  for (const rel of optionalProposed) {
    const full = path.join(repoRoot, rel);
    if (fs.existsSync(full)) {
      await db.exec(fs.readFileSync(full, "utf8"));
      appliedOptional.push(rel);
    }
  }
  return { db, appliedOptional };
}

async function runTests() {
  const { db, appliedOptional } = await createDisposableDb();
  const results = [];
  const check = async (name, fn) => {
    await fn();
    results.push({ name, status: "PASS" });
    console.log("  [PASS]", name);
  };

  try {
    const pgVer = (await db.query("SELECT version()")).rows[0].version;
    console.log("Running real disposable PostgreSQL migration tests on:", pgVer);

    await check("1. Privilege lockdown: internal/privileged helpers revoked from PUBLIC, anon, authenticated", async () => {
      const priv = await db.query(`
        SELECT
          has_function_privilege('anon', 'public.sp_workspace_reset_state(uuid)', 'EXECUTE') AS anon_state,
          has_function_privilege('authenticated', 'public.sp_workspace_reset_state(uuid)', 'EXECUTE') AS auth_state,
          has_function_privilege('anon', 'public.sp_mark_workspace_reset_reauthenticated(uuid, text, text, text)', 'EXECUTE') AS anon_reauth,
          has_function_privilege('authenticated', 'public.sp_mark_workspace_reset_reauthenticated(uuid, text, text, text)', 'EXECUTE') AS auth_reauth,
          has_function_privilege('service_role', 'public.sp_mark_workspace_reset_reauthenticated(uuid, text, text, text)', 'EXECUTE') AS svc_reauth,
          has_function_privilege('anon', 'public.sp_prepare_workspace_reset(text)', 'EXECUTE') AS anon_prep,
          has_function_privilege('authenticated', 'public.sp_prepare_workspace_reset(text)', 'EXECUTE') AS auth_prep,
          has_function_privilege('anon', 'public.sp_execute_workspace_reset(text, text, text)', 'EXECUTE') AS anon_exec,
          has_function_privilege('authenticated', 'public.sp_execute_workspace_reset(text, text, text)', 'EXECUTE') AS auth_exec
      `);
      const r = priv.rows[0];
      assert.equal(r.anon_state, false);
      assert.equal(r.auth_state, false);
      assert.equal(r.anon_reauth, false);
      assert.equal(r.auth_reauth, false);
      assert.equal(r.svc_reauth, true);
      assert.equal(r.anon_prep, false);
      assert.equal(r.auth_prep, true);
      assert.equal(r.anon_exec, false);
      assert.equal(r.auth_exec, true);

      // Verify authenticated caller actually gets permission denied calling internal helper directly
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_workspace_reset_state($1)", [ACCT_B]),
        ),
        /permission denied/i,
        "authenticated calling sp_workspace_reset_state",
      );
    });

    await check("2. Migration 008: legacy unset (omit color), explicit Jade (persist & return Jade), 7 named colors, invalid rejection, legacy omission preservation, and conflict protection", async () => {
      // Seed Account A & Account B categories
      // 2a. Legacy client (2-arg sync_push_batch, omitting color) inserts cat-legacy
      const legacyInsert = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb) AS res", [
          "legacy-dev",
          JSON.stringify([
            { operationId: "op-cat-1", entityType: "goal_category", entityId: "cat-legacy", action: "upsert", payload: { id: "cat-legacy", name: "Fitness", alias: "fit" } },
          ]),
        ]),
      );
      assert.equal(legacyInsert.rows[0].res.workspaceGeneration, 1);
      assert.equal(legacyInsert.rows[0].res.results[0].status, "applied");

      // Bootstrap MUST publish supportsCategoryColors=true and OMIT `color` on cat-legacy
      const boot1 = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_bootstrap() AS res"),
      );
      assert.equal(boot1.rows[0].res.supportsCategoryColors, true);
      assert.equal(boot1.rows[0].res.workspaceGeneration, 1);
      const legacyCatBoot = boot1.rows[0].res.goalCategories.find((c) => c.id === "cat-legacy");
      assert.equal(Object.hasOwn(legacyCatBoot, "color"), false, "Legacy unset category MUST omit color key");

      // 2b. New client sets explicit 'Ocean' on cat-legacy and explicit 'Jade' on cat-jade
      await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3) AS res", [
          "new-dev",
          JSON.stringify([
            { operationId: "op-cat-2", entityType: "goal_category", entityId: "cat-legacy", action: "upsert", baseRevision: 1, payload: { id: "cat-legacy", name: "Fitness", alias: "fit", color: "Ocean" } },
            { operationId: "op-cat-3", entityType: "goal_category", entityId: "cat-jade", action: "upsert", payload: { id: "cat-jade", name: "Study", alias: "study", color: "Jade" } },
          ]),
          1,
        ]),
      );

      const boot2 = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_bootstrap() AS res"),
      );
      assert.equal(boot2.rows[0].res.goalCategories.find((c) => c.id === "cat-legacy").color, "Ocean");
      assert.equal(boot2.rows[0].res.goalCategories.find((c) => c.id === "cat-jade").color, "Jade", "Explicit Jade MUST persist and return 'Jade'");

      // 2c. Legacy client renames cat-legacy WITHOUT sending color -> MUST preserve 'Ocean' in DB AND emit 'Ocean' in sync_changes!
      await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb) AS res", [
          "legacy-dev",
          JSON.stringify([
            { operationId: "op-cat-4", entityType: "goal_category", entityId: "cat-legacy", action: "upsert", baseRevision: 2, payload: { id: "cat-legacy", name: "Gym", alias: "fit" } },
          ]),
        ]),
      );
      const pull = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_pull_changes(0, 100) AS res"),
      );
      assert.equal(pull.rows[0].res.workspaceGeneration, 1);
      const latestCatChange = pull.rows[0].res.changes.filter((c) => c.entityId === "cat-legacy").at(-1);
      assert.equal(latestCatChange.payload.name, "Gym");
      assert.equal(latestCatChange.payload.color, "Ocean", "Legacy edit MUST emit canonical stored color in sync_changes");

      // 2d. Stale revision conflict on goal_category MUST NOT overwrite newer Ocean with stale Ember
      const conflictRes = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3) AS res", [
          "stale-dev",
          JSON.stringify([
            { operationId: "op-cat-5", entityType: "goal_category", entityId: "cat-legacy", action: "upsert", baseRevision: 1, payload: { id: "cat-legacy", name: "Old", alias: "fit", color: "Ember" } },
          ]),
          1,
        ]),
      );
      assert.equal(conflictRes.rows[0].res.results[0].status, "conflict");
      assert.equal(conflictRes.rows[0].res.results[0].remotePayload.color, "Ocean");

      // 2e. Resetting cat-legacy explicitly back to Jade persists & returns 'Jade'
      await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3) AS res", [
          "new-dev",
          JSON.stringify([
            { operationId: "op-cat-6", entityType: "goal_category", entityId: "cat-legacy", action: "upsert", baseRevision: 3, payload: { id: "cat-legacy", name: "Gym", alias: "fit", color: "Jade" } },
          ]),
          1,
        ]),
      );
      const boot3 = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_bootstrap() AS res"),
      );
      assert.equal(boot3.rows[0].res.goalCategories.find((c) => c.id === "cat-legacy").color, "Jade");

      // 2f. Invalid color name rejected
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3)", [
            "new-dev",
            JSON.stringify([
              { operationId: "op-cat-bad", entityType: "goal_category", entityId: "cat-bad", action: "upsert", payload: { id: "cat-bad", name: "Bad", alias: "bad", color: "NeonPink" } },
            ]),
            1,
          ]),
        ),
        /Invalid category color/i,
        "invalid category color rejected",
      );

      // 2g. Cross-account isolation on sp_build_category_payload
      await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3)", [
          "dev-b",
          JSON.stringify([
            { operationId: "op-b-cat", entityType: "goal_category", entityId: "cat-b", action: "upsert", payload: { id: "cat-b", name: "B Private", alias: "bpriv", color: "Rose" } },
            { operationId: "op-b-doc", entityType: "document", entityId: "doc-b", action: "upsert", payload: { id: "doc-b", title: "B Note", content: "Account B secret", lastModified: 1000 } },
          ]),
          1,
        ]),
      );
      const crossRead = await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sp_build_category_payload($1, 'cat-b') AS res", [ACCT_B]),
      );
      assert.equal(crossRead.rows[0].res, null, "RLS must prevent Account A from reading Account B category payload");
    });

    await check("3. Migration 007: server-verified reauth, same-count revision invalidation, session binding, cross-account protection, idempotent replay, post-reset saves & legacy/stale rejection", async () => {
      // Seed Account A document at rev 1
      await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3)", [
          "dev-a",
          JSON.stringify([
            { operationId: "op-a-doc1", entityType: "document", entityId: "doc-a1", action: "upsert", payload: { id: "doc-a1", title: "A Note", content: "v1 text", lastModified: 1000 } },
          ]),
          1,
        ]),
      );

      // Prepare reset challenge
      const prep1 = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_prepare_workspace_reset('op-reset-1') AS res"),
        )
      ).rows[0].res;
      assert.equal(prep1.reauthRequired, true);
      assert.equal(prep1.counts.activePages, 1);

      // 3a. Execute WITHOUT server-verified reauth -> REJECTED even with fresh JWT!
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1", iat: Math.floor(Date.now() / 1000) }, () =>
          db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA')", [prep1.challengeId, prep1.operationId]),
        ),
        /server-verified reauthentication/i,
        "execute reset without server reauth",
      );

      // 3b. Mark reauth via service_role for sess-a1
      await asRole(db, "service_role", null, {}, () =>
        db.query("SELECT public.sp_mark_workspace_reset_reauthenticated($1, $2, $3, 'password')", [
          ACCT_A,
          prep1.challengeId,
          "sess-a1",
        ]),
      );

      // 3c. Cross-session replay (different session_id) -> REJECTED!
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a-other" }, () =>
          db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA')", [prep1.challengeId, prep1.operationId]),
        ),
        /different session/i,
        "cross-session replay rejected",
      );

      // 3d. Account B attempting to use Account A's challenge -> REJECTED!
      await expectSqlError(
        asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA')", [prep1.challengeId, prep1.operationId]),
        ),
        /Invalid or mismatched/i,
        "forged owner reset rejected",
      );

      // 3e. Same-count edit (still 1 active page, content edited -> revision 1 -> 2) MUST invalidate review!
      await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
        db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3)", [
          "dev-a",
          JSON.stringify([
            { operationId: "op-a-doc1-edit", entityType: "document", entityId: "doc-a1", action: "upsert", baseRevision: 1, payload: { id: "doc-a1", title: "A Note", content: "v2 edited text", lastModified: 2000 } },
          ]),
          1,
        ]),
      );
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA')", [prep1.challengeId, prep1.operationId]),
        ),
        /changed since review/i,
        "same-count revision change invalidates review",
      );

      // 3f. Fresh prepare + service_role reauth + execute -> succeeds atomically (gen 1 -> 2)!
      const prep2 = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_prepare_workspace_reset('op-reset-final') AS res"),
        )
      ).rows[0].res;
      await asRole(db, "service_role", null, {}, () =>
        db.query("SELECT public.sp_mark_workspace_reset_reauthenticated($1, $2, $3, 'password')", [
          ACCT_A,
          prep2.challengeId,
          "sess-a1",
        ]),
      );
      const execRes = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA') AS res", [prep2.challengeId, prep2.operationId]),
        )
      ).rows[0].res;
      assert.equal(execRes.status, "completed");
      assert.equal(execRes.fromGeneration, 1);
      assert.equal(execRes.workspaceGeneration, 2);

      // 3g. Idempotent retry & status lookup for lost response (does NOT advance generation to 3!)
      const retryRes = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA') AS res", [prep2.challengeId, prep2.operationId]),
        )
      ).rows[0].res;
      assert.equal(retryRes.workspaceGeneration, 2);
      const statusRes = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sp_get_workspace_reset_status('op-reset-final') AS res"),
        )
      ).rows[0].res;
      assert.equal(statusRes.status, "completed");
      assert.equal(statusRes.workspaceGeneration, 2);

      // 3h. Legitimate post-reset save at gen=2 SUCCEEDS cleanly through direct-write trigger!
      const postResetSave = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3) AS res", [
            "dev-a",
            JSON.stringify([
              { operationId: "op-a-gen2", entityType: "document", entityId: "doc-fresh", action: "upsert", payload: { id: "doc-fresh", title: "Fresh", content: "New life at gen 2", lastModified: 3000 } },
            ]),
            2,
          ]),
        )
      ).rows[0].res;
      assert.equal(postResetSave.workspaceGeneration, 2);
      assert.equal(postResetSave.results[0].status, "applied");

      // 3i. Stale offline Device B (expectedGeneration=1) -> REJECTED!
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a2" }, () =>
          db.query("SELECT public.sync_push_batch($1, $2::jsonb, $3)", [
            "dev-b-stale",
            JSON.stringify([
              { operationId: "op-stale-1", entityType: "document", entityId: "doc-a1", action: "upsert", payload: { id: "doc-a1", title: "Zombie", content: "Old", lastModified: 1500 } },
            ]),
            1,
          ]),
        ),
        /generation_mismatch/i,
        "stale gen=1 client rejected",
      );

      // 3j. Legacy 2-arg production client (omitting expectedGeneration) -> REJECTED once gen > 1!
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a2" }, () =>
          db.query("SELECT public.sync_push_batch($1, $2::jsonb)", [
            "legacy-prod-client",
            JSON.stringify([
              { operationId: "op-legacy-zombie", entityType: "document", entityId: "doc-a1", action: "upsert", payload: { id: "doc-a1", title: "Zombie", content: "Old", lastModified: 1500 } },
            ]),
          ]),
        ),
        /generation_mismatch/i,
        "legacy 2-arg client rejected after reset",
      );

      // 3k. Direct PostgREST table write bypassing sync_push_batch -> REJECTED by trigger once gen > 1!
      await expectSqlError(
        asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a2" }, () =>
          db.query("INSERT INTO public.documents (owner_id, id, kind, content) VALUES ($1, 'direct-zombie', 'regular', 'bypass')", [ACCT_A]),
        ),
        /generation_mismatch/i,
        "direct table write rejected after reset",
      );

      // 3l. Verify Account A has ONLY doc-fresh and Account B is 100% untouched!
      const bootA = (
        await asRole(db, "authenticated", ACCT_A, { email: "a@disposable.test", session_id: "sess-a1" }, () =>
          db.query("SELECT public.sync_bootstrap() AS res"),
        )
      ).rows[0].res;
      assert.deepEqual(bootA.documents.map((d) => d.id), ["doc-fresh"]);
      assert.equal(bootA.goalCategories.length, 0);
      assert.equal(bootA.workspaceGeneration, 2);

      const bootB = (
        await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
          db.query("SELECT public.sync_bootstrap() AS res"),
        )
      ).rows[0].res;
      assert.deepEqual(bootB.documents.map((d) => d.id), ["doc-b"]);
      assert.equal(bootB.goalCategories[0].color, "Rose");
      assert.equal(bootB.workspaceGeneration, 1);
    });

    if (appliedOptional.length > 0) {
      await check("4. Proposed 009 (Google Calendar) & 010 (Web Push): privilege lockdown, transactional queueing, deduplication & reset cleanup triggers", async () => {
        for (const rel of appliedOptional) {
          if (rel.includes("009")) {
            const credPriv = await db.query(`
              SELECT
                has_table_privilege('anon', 'public.google_calendar_credentials', 'SELECT') AS anon_cred,
                has_table_privilege('authenticated', 'public.google_calendar_credentials', 'SELECT') AS auth_cred,
                has_table_privilege('service_role', 'public.google_calendar_credentials', 'SELECT') AS svc_cred
            `);
            assert.equal(credPriv.rows[0].anon_cred, false);
            assert.equal(credPriv.rows[0].auth_cred, false, "Browser clients MUST NEVER read encrypted Google credentials");
            assert.equal(credPriv.rows[0].svc_cred, true);

            // Seed connected state for Account B (gen=1), enqueue two edits for same block -> coalesced!
            await asRole(db, "service_role", null, {}, () =>
              db.query(`
                INSERT INTO public.google_calendar_connections (owner_id, status, google_calendar_id, workspace_generation)
                VALUES ($1, 'connected', 'cal-b-1', 1)
                ON CONFLICT (owner_id) DO UPDATE SET status = 'connected', google_calendar_id = 'cal-b-1', workspace_generation = 1
              `, [ACCT_B]),
            );
            const q1 = (
              await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
                db.query("SELECT public.sp_enqueue_google_calendar_jobs($1::jsonb, 1) AS res", [
                  JSON.stringify([
                    { blockId: "paper:walk", blockRevision: 1, action: "upsert", payload: { summary: "Walk" } },
                    { blockId: "paper:walk", blockRevision: 2, action: "upsert", payload: { summary: "Walk moved" } },
                  ]),
                ]),
              )
            ).rows[0].res;
            assert.equal(q1.queued, 2);
            const pendingGcal = await db.query(
              "SELECT status, block_revision FROM public.google_calendar_jobs WHERE owner_id = $1 AND block_id = 'paper:walk' ORDER BY block_revision ASC",
              [ACCT_B],
            );
            assert.deepEqual(pendingGcal.rows, [
              { status: "stale", block_revision: 1 },
              { status: "pending", block_revision: 2 },
            ]);
          }
          if (rel.includes("010")) {
            const pushPriv = await db.query(`
              SELECT
                has_function_privilege('anon', 'public.sp_claim_due_push_jobs(integer)', 'EXECUTE') AS anon_claim,
                has_function_privilege('authenticated', 'public.sp_claim_due_push_jobs(integer)', 'EXECUTE') AS auth_claim,
                has_function_privilege('service_role', 'public.sp_claim_due_push_jobs(integer)', 'EXECUTE') AS svc_claim
            `);
            assert.equal(pushPriv.rows[0].anon_claim, false);
            assert.equal(pushPriv.rows[0].auth_claim, false);
            assert.equal(pushPriv.rows[0].svc_claim, true);

            // Register device subscription for Account B, schedule reminder twice -> unique constraint prevents duplicates!
            const reg = (
              await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
                db.query("SELECT public.sp_register_push_subscription('dev-b-phone', 'https://push.test/b1', 'p256dh-1234567890abcdef', 'auth-12345678', 'TestUA', false) AS res"),
              )
            ).rows[0].res;
            assert.equal(reg.active, true);

            const schedule = (sql, args = []) => asRole(db, "authenticated", ACCT_B, { session_id: "sess-b1" }, () => db.query(sql, args));
            const snapshot = (await schedule("SELECT sp_schedule_snapshot() AS res")).rows[0].res;
            assert.equal(snapshot.owner, ACCT_B);
            const commit = "SELECT sp_commit_schedule($1,$2::jsonb) AS ok";
            assert.equal((await schedule(commit, ["old", "[]"])).rows[0].ok, false);
            const entries = JSON.stringify([{blockId:"paper:bridge", blockRevision:3, date:"2030-01-01", startAtMs: Date.now()+600000, endAtMs: Date.now()+650000, remindAtMs: Date.now()+550000, payload:{summary:"Example"}}]);
            for (let i=0;i<2;i++) assert.equal((await schedule(commit,[snapshot.stamp,entries])).rows[0].ok,true);
            assert.equal((await schedule("SELECT sp_schedule_snapshot() AS res")).rows[0].res, null);
            for (const table of ["push_reminder_jobs","google_calendar_jobs"]) {
              assert.equal((await db.query("SELECT id FROM "+table+" WHERE block_id='paper:bridge' AND status='pending'")).rows.length,1);
            }
            const pastMs = Date.now() - 10_000;
            const startMs = Date.now() + 60_000;
            await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
              db.query("SELECT public.sp_schedule_push_reminders($1::jsonb, 1)", [
                JSON.stringify([
                  { blockId: "paper:walk", blockRevision: 2, date: "2026-12-20", title: "Walk", startAtMs: startMs, remindAtMs: pastMs, cancelled: false },
                ]),
              ]),
            );
            const claimed = (
              await asRole(db, "service_role", null, {}, () =>
                db.query("SELECT public.sp_claim_due_push_jobs(10) AS res"),
              )
            ).rows[0].res;
            assert.equal(claimed.length, 1);
            assert.equal(claimed[0].showTitleOnLockScreen, false);

            // Reset Account B -> verify triggers expire remaining jobs and detach subscriptions!
            const prepB = (
              await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
                db.query("SELECT public.sp_prepare_workspace_reset('op-reset-b-10') AS res"),
              )
            ).rows[0].res;
            await asRole(db, "service_role", null, {}, () =>
              db.query("SELECT public.sp_mark_workspace_reset_reauthenticated($1, $2, 'sess-b1', 'password')", [ACCT_B, prepB.challengeId]),
            );
            await asRole(db, "authenticated", ACCT_B, { email: "b@disposable.test", session_id: "sess-b1" }, () =>
              db.query("SELECT public.sp_execute_workspace_reset($1, $2, 'RESET MY DATA')", [prepB.challengeId, prepB.operationId]),
            );
            const subsAfter = await db.query("SELECT active, retire_reason FROM public.push_subscriptions WHERE owner_id = $1", [ACCT_B]);
            assert.equal(subsAfter.rows[0].active, false);
            assert.equal(subsAfter.rows[0].retire_reason, "workspace_reset");
            const gcalAfter = await db.query("SELECT status, last_error FROM public.google_calendar_jobs WHERE owner_id = $1 AND block_revision = 2", [ACCT_B]);
            assert.equal(gcalAfter.rows[0].status, "stale");
            assert.equal(gcalAfter.rows[0].last_error, "workspace_reset");
          }
        }
      });
    }

    console.log(`\nALL ${results.length} REAL POSTGRESQL VERIFICATION CHECKS PASSED!`);
  } finally {
    await db.close();
  }
}

runTests().catch((err) => {
  console.error("POSTGRESQL VERIFICATION FAILED:", err);
  process.exit(1);
});

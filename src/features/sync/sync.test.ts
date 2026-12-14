import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeBackoffMs, entityKeyOf } from "./outbox";
import { accountIdFromScope, guest, isAccountScope, scoped, userScope } from "./scope";

const root = path.resolve(import.meta.dirname, "../../..");

describe("Phase 6 sync security & schema invariants", () => {
  it("isolates guest and account scopes cleanly", () => {
    const u1 = userScope("11111111-1111-1111-1111-111111111111");
    const u2 = userScope("22222222-2222-2222-2222-222222222222");
    expect(isAccountScope(guest)).toBe(false);
    expect(isAccountScope(u1)).toBe(true);
    expect(accountIdFromScope(u1)).toBe("11111111-1111-1111-1111-111111111111");
    expect(accountIdFromScope(guest)).toBeNull();

    expect(scoped("sp:guest:goals", guest)).toBe("sp:guest:goals");
    expect(scoped("sp:guest:goals", u1)).toBe(`sp:${u1}:sp:guest:goals`);
    expect(scoped("sp:guest:goals", u1)).not.toBe(scoped("sp:guest:goals", u2));
    expect(entityKeyOf("document", "abc")).toBe("document:abc");
    expect(computeBackoffMs(0, 1000, 60000)).toBeGreaterThanOrEqual(1000);
  });

  it("excludes authenticated and Supabase API responses from PWA Workbox caches", () => {
    const viteConfig = fs.readFileSync(path.join(root, "vite.config.ts"), "utf8");
    expect(viteConfig).toContain('handler: "NetworkOnly"');
    expect(viteConfig).toContain(".supabase.co");
    expect(viteConfig).toContain("/auth/v1/");
    expect(viteConfig).toContain("/rest/v1/");
    expect(viteConfig).toContain("/realtime/v1/");
    expect(viteConfig).toContain('request.headers.has("authorization")');
  });

  it("enforces RLS, WITH CHECK policies, owner-scoped foreign keys, and one daily page per user per date in SQL migrations", () => {
    const m1 = fs.readFileSync(
      path.join(root, "supabase/migrations/20261214000001_initial_schema.sql"),
      "utf8",
    );
    const m2 = fs.readFileSync(
      path.join(root, "supabase/migrations/20261214000002_rls_and_security.sql"),
      "utf8",
    );
    const m3 = fs.readFileSync(
      path.join(root, "supabase/migrations/20261214000003_sync_functions_and_realtime.sql"),
      "utf8",
    );
    const setup = fs.readFileSync(path.join(root, "supabase/setup.sql"), "utf8");

    expect(m1).toContain("documents_unique_live_daily_idx");
    expect(m1).toContain("FOREIGN KEY (owner_id, category_id)");
    expect(m1).toContain("FOREIGN KEY (owner_id, document_id)");
    expect(m1).toContain("FOREIGN KEY (owner_id, goal_id)");

    expect(m2).toContain("ENABLE ROW LEVEL SECURITY");
    expect(m2).toContain("FORCE ROW LEVEL SECURITY");
    expect(m2).toContain("WITH CHECK (auth.uid() = owner_id)");
    expect(m2).toContain("sp_enforce_owner_id");
    expect(m2).toContain("REVOKE ALL ON TABLE public.%I FROM anon");

    expect(m3).toContain("SECURITY INVOKER");
    expect(m3).not.toContain("SECURITY DEFINER");
    expect(m3).toContain("sync_push_batch");
    expect(m3).toContain("sync_pull_changes");
    expect(m3).toContain("sync_bootstrap");
    expect(m3).toContain("ALTER PUBLICATION supabase_realtime ADD TABLE public.sync_changes");

    expect(setup).toContain("sync_push_batch");
    expect(setup).toContain("ENABLE ROW LEVEL SECURITY");
  });

  it("contains .env.example with required keys and keeps .env.local gitignored without secret keys in src", () => {
    const envExample = fs.readFileSync(path.join(root, ".env.example"), "utf8");
    const gitignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    const supabaseClient = fs.readFileSync(path.join(root, "src/features/sync/supabase.ts"), "utf8");

    expect(envExample).toContain("VITE_SUPABASE_URL=");
    expect(envExample).toContain("VITE_SUPABASE_PUBLISHABLE_KEY=");
    expect(gitignore).toContain(".env*");
    expect(gitignore).toContain("!.env.example");
    expect(supabaseClient).not.toMatch(/service_role|sb_secret/i);
  });
});

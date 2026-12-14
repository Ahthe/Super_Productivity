# Super Productivity — Supabase Setup Guide

This guide walks you through connecting Super Productivity to your own **free-tier** Supabase project for cross-device authentication and synchronization.

You do **not** need a separate backend server, paid services, or Clerk.

---

## 1. Create a Free Supabase Project

1. Go to [supabase.com](https://supabase.com) and sign in.
2. Click **New project**.
3. Choose an organization, enter a project name (for example, `super-productivity`), set a strong database password, and pick the region closest to you.
4. Click **Create new project** and wait ~1 minute for provisioning to finish.

---

## 2. Run the SQL Setup Script

Open your project in the Supabase Dashboard:

1. In the left sidebar, click **SQL Editor**.
2. Click **New query**.
3. Open [`supabase/setup.sql`](../supabase/setup.sql) from this repository, copy its entire contents, and paste it into the SQL Editor.
4. Click **Run** (or press `Ctrl/Cmd + Enter`).

You should see `Success. No rows returned.`

> **Using Supabase CLI instead?**
> The exact same schema is maintained as version-controlled migrations in `supabase/migrations/`:
> 1. `20261214000001_initial_schema.sql` — Normalized tables, constraints, indexes, and `updated_at` triggers.
> 2. `20261214000002_rls_and_security.sql` — Strict Row Level Security (`auth.uid()`) and owner-enforcement triggers on every user-owned table.
> 3. `20261214000003_sync_functions_and_realtime.sql` — Transactional RPCs (`sync_push_batch`, `sync_pull_changes`, `sync_bootstrap`) and Realtime publication for `sync_changes`.

---

## 3. Configure Environment Variables

1. In the Supabase Dashboard, go to **Project Settings → API** (or **Connect → App Frameworks**).
2. Copy:
   - **Project URL** (looks like `https://abcdefghijkl.supabase.co`)
   - **Publishable key** (`sb_publishable_...`, or legacy `anon` public key)
3. In `ephe-main/ephe-main`, copy `.env.example` to `.env.local`:

   ```bash
   cp .env.example .env.local
   ```

4. Fill in `.env.local`:

   ```env
   VITE_SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
   VITE_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
   ```

> **Security rule:** Never put the `service_role` or `sb_secret_...` key in `.env.local` or frontend code. `.env.local` is ignored by Git (`.gitignore`).

---

## 4. Configure Authentication URLs

1. In Supabase Dashboard, go to **Authentication → Providers** and confirm **Email** is enabled.
2. Go to **Authentication → URL Configuration**:
   - Set **Site URL** to your app URL (for local development: `http://localhost:3000`; for production: your hosted HTTPS URL).
   - Under **Redirect URLs**, add every origin you will sign in from (e.g. `http://localhost:3000/**` and your hosted HTTPS URL `https://your-domain.com/**`).
   - This enables email confirmation links, password recovery links, and optional OAuth redirects.

---

## 5. Optional: Enable Google OAuth

Google sign-in is disabled by default so the UI never displays a broken button. To enable it:

1. Create an OAuth 2.0 Client ID in Google Cloud Console with the Authorized Redirect URI shown in Supabase (**Authentication → Providers → Google**, usually `https://YOUR-PROJECT-REF.supabase.co/auth/v1/callback`).
2. In Supabase Dashboard → **Authentication → Providers → Google**, enable Google and paste your Google Client ID and Client Secret.
3. In `.env.local`, add:

   ```env
   VITE_SUPABASE_GOOGLE_OAUTH=true
   ```

4. Restart `pnpm dev` (or rebuild with `pnpm build`). The **Continue with Google** button will now appear inside **System → Account & sync**.

---

## 6. Verify Realtime and RLS

1. **Realtime:** In Supabase Dashboard → **Database → Publications**, open `supabase_realtime` and verify `public.sync_changes` is enabled. (`supabase/setup.sql` enables this automatically.)
2. **Row Level Security:** In **Database → Tables**, confirm every `public.*` table shows **RLS enabled**.
3. Start the app locally:

   ```bash
   pnpm dev
   ```

4. Open **System → Account & sync**, create an account, choose **Import my existing local workspace** (or **Open my cloud workspace**), and test signing in from a second device or private browser window.

---

## Guest Mode & Missing Credentials

If `.env.local` is absent or empty, Super Productivity runs normally in **Guest Mode** with zero errors or network requests. All notes, goals, calendar blocks, and local backup/restore tools continue working offline.

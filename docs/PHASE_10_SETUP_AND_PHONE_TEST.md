# Super Productivity — staging and phone setup

The local changes are a release candidate. The public app does not yet expose these integrations. Proposed migrations 007–011 and Edge Functions need a staging pass before production approval. Keep account reset disabled. Do not share client secrets, tokens, private keys or screenshots containing them in chat.

## Owner setup on a laptop

1. Use a disposable Supabase project and stable HTTPS staging domain. Use two test accounts for isolation and a separate Google test account. Export a backup before any eventual production migration. Compare the applied versions with the repository first. Never rerun old SQL blindly.
2. In Google Cloud Console create or select a project, open APIs & Services → Library and enable Google Calendar API. Open Google Auth Platform, set Branding and Audience, and add your test email under Test users. In Data Access request only https://www.googleapis.com/auth/calendar.app.created. No Gmail scopes.
3. Create a Web application OAuth client. Register the staging callback exactly, including /auth/google-calendar/callback. For the eventual production client the full authorized redirect URI is https://super-productivity-sigma.vercel.app/auth/google-calendar/callback. The staging client and production client should have distinct credentials. Save the ID and secret directly in the corresponding Supabase Edge Function secrets. External OAuth apps left in Testing can require reconnecting after seven days.
4. On a trusted machine generate distinct random values for encryption and worker authorization. Run the following twice and keep each result private.

       node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"

   Generate a Web Push VAPID pair once per environment with the web-push CLI. Use its base64url public and private values. Changing the pair later requires resubscribing devices.

       npx web-push@3.6.7 generate-vapid-keys

## Engineering checklist

- Apply 001–006 on a fresh staging project, then the reviewed proposed SQL files 007, 008, 009, 010 and 011 in that order. The last file connects committed workspaces to the two queues. The proposed 008 and 010 files changed during review. If a prior copy has already been applied, prepare a delta migration. The disposable PGlite tests do not validate hosted Auth, gateway policies or cron.
- In Supabase Edge Functions secrets set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT_ALLOWLIST (exact callback URL), ALLOWED_ORIGINS (origin only), GCAL_TOKEN_ENCRYPTION_KEY, WORKER_SHARED_SECRET, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto address). Verify the project URL and standard Supabase credentials are available to functions. Never put server credentials in the Vite build.
- Deploy google-calendar-oauth, google-calendar-worker and web-push-dispatch with the _shared modules included. Verify the OAuth callback rewrite in vercel.json works on a direct visit. Ensure the Edge gateway accepts the project's authenticated user requests and authorized scheduled invocations. Reject unauthenticated calls. Keep workspace-reset-reauth separate.
- Configure two Supabase Cron invocations, one per minute, POST to each worker endpoint under /functions/v1/, with x-worker-secret from Vault and the required gateway authorization. Never put secrets in source or logs. Check both response status and actual job outcomes. A minute schedule and OS delivery can delay an alert.
- In the staging frontend configure its own Supabase project, VITE_ENABLE_GOOGLE_CALENDAR=true, VITE_ENABLE_WEB_PUSH=true, VITE_WEB_PUSH_VAPID_PUBLIC_KEY matching the server public key and VITE_ENABLE_ACCOUNT_RESET=false. Rebuild. Verify one user cannot see the other user's events, jobs or device details.
- Test disconnect, reconnect, denied consent, simultaneous worker invocations, retries after provider failures, deleting a task, moving a block offline, DST, duplicate alerts and changing accounts. The current bridge runs after successful app sync. Test closing the app immediately after an edit and verify the queue catches up on resume. Do not rely on an offline change until it syncs. Verify Google reconnect does not create duplicate calendars or stale links before general release.
- To pause the rollout, pause both cron jobs, disable both frontend flags and rebuild. Existing exported events may still send Google alerts. Do not roll back workspace generation or delete user records.

## On your Android phone after the build is live

1. Open the approved URL in Chrome. Use ⋮ → Add to Home screen → Install. If installed already, finish syncing and accept the new version. Open from the launcher. Sign in to the same Super Productivity account as the laptop.
2. Open System → Account & sync → Google Calendar. Choose At start or 5 minutes before. Consider Private titles. Connect in the same browser profile and consent with the Google account you use in Calendar. Return to your pages. This creates a separate Super Productivity calendar. Edits flow from the app to Google.
3. Open Google Calendar → ☰ and enable Super Productivity for that account. Under Settings select that calendar and verify Sync. In Android Settings → Apps → Calendar allow notifications. For this first test select Google Calendar alerts in Super Productivity.
4. For direct notifications open System → Account & sync → App notifications. Leave lock-screen titles off, enable on this device, tap Allow and Send test. Choose App notifications only in the Google Calendar settings if using both integrations. Both deliberately sends two channels. Without a connected Google calendar, the direct default is at start.
5. Make a Walk block 10 minutes ahead, wait for sync and check the one event on the phone. Move it five minutes later. Lock the phone and check that only the new reminder fires. Tap it, verify the correct date, then complete a second future task early and verify no alert. Reverse the laptop and phone roles. Do not use important appointments for testing.
6. Missing buttons indicate an old build, signed-out session or disabled integration. If the permission prompt was denied, review Android notification permissions for the installed app and Chrome site settings. Avoid clearing storage with unsynced edits.

For iPhone use Safari → Share → Add to Home Screen and launch from that icon on iOS 16.4 or later. Request notifications inside the installed app.

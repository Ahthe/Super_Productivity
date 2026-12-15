# Phase 6.5.2 · Verification and rollout

[User flows and screenshots](PHASE_6_5_2_CATEGORY_GOALS.md) · [Migration 006](../supabase/migrations/20261214000006_goal_history_and_sync_privacy.sql)

## Production update · December 14, 2026

Supabase production matched migration 003 by SQL function fingerprint. The SQL Editor committed 004, 005 and 006 together, with locks and a guard requiring zero historical cleanup candidates. The four sync functions matched the tested 006 fingerprint after commit. All 14 public tables retained RLS and all 56 policies remained. An authenticated, read-only startup check using a synthetic subject returned arrays for page order, historical activity and goals. There was no CLI migration ledger. Check the live schema before using a ledger-based deployment tool.

Vercel deployment `dpl_6nT8KAomYgjxaCD3H96mEXe6xxsX` serves [the production app](https://super-productivity-sigma.vercel.app). The entry HTML, main script, dashboard, backup chunk, manifest and service worker matched the local production files. This was a direct prebuilt deployment. The local changes still need to be committed before a later Git-triggered deployment to avoid regression.

Physical device verification remains separate. On the same account, create a regular page named **Sync Check 652**. Confirm **Laptop 652** arrives on the phone, append **Phone 652** there and confirm it reaches the laptop. With the phone disconnected append **Offline 652**, reconnect, then verify all three lines appear exactly once after reopening both devices.

## Earlier local results

- Production build including TypeScript passed. Lint exited successfully with 77 warnings and 79 informational diagnostics.
- Vitest browser suite passed 223 tests in 23 files. Playwright Chromium passed 70 of 70 with three workers and a 65-second timeout per test. Includes one and six goals, scoped logging, first-month views and one-time expiry across New Year.
- Isolated Chromium screenshot checks at 320, 390 and 1280 CSS pixels used sample activity. No horizontal overflow in the captured dashboards.
- PGlite 0.6.3 with a stub auth schema and authenticated database role passed migrations 001–006. Tested pre-migration deletion cleanup, page order bootstrap, older client omission of targetHistory, stale revision conflict and new permanent deletion after two versions plus a conflict. The mock browser sync service and local PostgreSQL test are separate. No hosted Supabase, live email, physical Android or production installation was tested.

## Original rollout notes before deployment

Check the installed migration sequence first. On an isolated staging copy apply missing migrations through 005, then 006 before releasing clients. Use setup.sql for fresh installations only. Migration 006 replaces the push and bootstrap functions, fixes page order serialization, removes prior document upserts covered by deletion events and strips cached remote document conflict payloads. It preserves delete events and subsequent restored versions. This cleanup is irreversible. Back up according to the owner's retention policy before rollout. It does not purge independent snapshots, user exports, offline devices or provider backups.

Validate with two staging accounts and two devices, including a device offline across deletion and an edit conflict. Confirm owner isolation, version timing, reconnect, and clean startup on a fresh device. Upgrade clients together. A client that predates version history cannot display expiry or scheduled changes. No live migrations, commits or deployments performed.

## Reproduce the isolated SQL check

Run from the app directory. Save the code below as smoke.mjs in a temporary directory containing @electric-sql/pglite@0.6.3. Invoke node with that file's absolute path while keeping the app directory as the working directory. Only the in-memory database is used.

```js
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const db=new PGlite()
const owner='00000000-0000-0000-0000-000000000001'
try {
await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key); insert into auth.users values ('${owner}'); create function auth.uid() returns uuid language sql as $$select '${owner}'::uuid$$; grant usage on schema auth to authenticated;`)
const files=fs.readdirSync('supabase/migrations').sort().filter(f=>f.endsWith('.sql'))
const migration=files.splice(files.findIndex(f=>f.startsWith('20261214000006')),1)[0]
const apply=async f=>db.exec(fs.readFileSync('supabase/migrations/'+f,'utf8'))
for(const f of files.filter(f=>f<migration))await apply(f)
await db.exec('set role authenticated')
let op=0
async function push(entityType,id,body,baseRevision=null){
const payload = {id,...body}
const ops=[{entityType,entityId:id,action:body?'upsert':'delete',operationId:'op'+ ++op,baseRevision,payload}]
const r=(await db.query('select public.sync_push_batch($1,$2::jsonb) as r',['device',JSON.stringify(ops)])).rows[0].r
assert.equal(r.results[0].status,body?.content==='stale'||body?.targetHistory?.length===0?'conflict':'applied')
}
await push('document','old',{content:'secret from migration 005'})
await push('document','old',null,1)
await db.exec('reset role')
await apply(migration)
await db.exec('set role authenticated')
await push('document_order','order',{orderedIds:['live']})
const history=[{id:"v1",goalId:"walk",period:"monthly",amount:35000,from:"2026-12-01"}]
const g={name:'Walking',alias:'walking',method:'Quantity',categoryId:'gym',unit:'steps',monthly:35000}
await push('goal_category','gym',{name:'Gym',alias:'gym'})
await push('goal','walk',{...g,targetHistory:history})
await push('goal','walk',g,1)
const boot=(await db.query('select public.sync_bootstrap() as r')).rows[0].r
assert.deepEqual(boot.documentOrder,['live'])
assert.deepEqual(boot.goals[0].targetHistory,history)
await push('goal','walk',{...g,targetHistory:[]},1)
assert.deepEqual((await db.query('select public.sync_bootstrap() as r')).rows[0].r.goals[0].targetHistory,history)
await push('document','p',{content:'secret A'})
await push('document','p',{content:'secret B'},1)
await push('document','p',{content:'stale'},1)
await push('document','p',null,2)
for (const table of ['sync_changes','sync_operations','documents']) assert(!JSON.stringify((await db.query('select * from '+table)).rows).includes('secret'),table)
assert.deepEqual((await db.query("select action from sync_changes where entity_type='document'")).rows,[{action:'delete'},{action:'delete'}])
console.log("PASS")
} catch(e){console.log(e.message,e.where,e.detail,e.position);process.exitCode=1}
await db.close()
```

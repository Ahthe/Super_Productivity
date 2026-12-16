# Phase 7.1 review handoff

Local corrective pass on Phase 7 commit `f0fa0f4`. No production deployment, data migration, authentication changes or Phase 8 features.

## Editor recovery

`use-markdown-editor.ts` now saves the displaced draft to the existing workspace-scoped Recovery History before applying an overlapping deferred merge. If independent edits also produce a hybrid result, both displaced originals are saved. Existing history deduplication handles repeated writes. Identical text and clean merges do not add history entries.

Composition completion and interrupted typing reconciliation run after the current CodeMirror event. The callback verifies that the same view is still mounted. The editor leaves the local text visible if recovery storage rejects a write, warns the user, retains the common base and retries after three seconds using the latest text.

Recovery History is device-local. While storage is unavailable, keep the affected page open. Retrying depends on the mounted editor and cannot guarantee persistence across page closure while storage rejects writes. Free device space without clearing site data.

## Visual refinements

- At widths up to 600 CSS pixels, timed tasks use hanging indentation calculated from leading spaces and tabs, capped at 30% of the line width. The underlying Markdown is unchanged.
- The Ardeo secondary text mix on the dark goal card uses 80% light foreground, up from 70%. The count animation explicitly sets the final value on completion. Existing goal arithmetic and the cap for incomplete goals stay intact.
- The 320-pixel test checks label placement and viewport bounds. The dashboard test checks 3,500 of 35,000 (10%), 3,500 of 140,000 (3% after rounding), and 1 of 7 days (14%).

## Verification boundaries

Chromium integration tests mount the actual editor and simulate composition and quota errors. Playwright sync scenarios use isolated browser contexts with mock Supabase services. Neither verifies a physical keyboard, an installed phone PWA or live Supabase delivery.

After authorized deployment, use a disposable page on two signed-in devices. Type with predictive input on the phone while editing the same line on the laptop. Finish composition, check convergence, then verify the displaced draft under History → Recovery on the affected device. Repeat with separate lines and confirm both edits survive without a recovery entry. Check the wrapped time label in portrait and after rotation. Confirm the weekly and monthly numbers after animations settle.

## Automated results

- TypeScript and production build passed. Biome exited successfully with 82 warnings and 85 informational diagnostics.
- Vitest passed 251 tests across 26 files, including seven editor recovery scenarios. The browser test project prebundles the mounted editor dependencies to avoid a first-run Vite reload.
- The full Playwright run passed all 80 tests before the final composition ordering fix.
- A subsequent regression test reproduced a late IME write leaving the store at Kyoto while the editor displayed Tokyo. The editor now commits the winning text even when it matches the deferred remote version, and the displaced version remains in History. The new test failed before the change and passed afterward.
- After the final fix, the 14 Playwright editor-fluidity and sync tests passed again.

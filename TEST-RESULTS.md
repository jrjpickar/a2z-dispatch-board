# Verification — 2026-12-11

## Regression suite

**349 passed, 0 failed, 0 skipped.** Includes the original 335 tests and 14 new health/time-clock integration tests.

Command: `node --experimental-test-module-mocks --import ./test/legacy-auth-off.mjs --test test/*.test.mjs`

The original archive baseline also passed its 335 tests before implementation. Tests run locally using PGlite and synthetic records; external delivery is stubbed.

## Health and clock integration

Final focused run: **14 passed, 0 failed** after the last changes.

Command: `node --experimental-test-module-mocks --import ./test/legacy-auth-off.mjs --test test/health-clock-admin.test.mjs`

Verified senior authorization; ordinary-admin/viewer/anonymous denial; same-origin write checks; arbitrary check rejection; safe checks without external sends; schema and rollback probes; provider error redaction; warning detection; admin-only time edits; manual clock-out payload without signature/certification/GPS; idempotent replay and reused-ID rejection; audited adjustments; stale revision, missing reason, future/reversed/overlapping/unchanged time rejection; transaction rollback on audit failure; duplicate clock-out rejection; invalid calendar day rejection; matching phone and board clock states; exactly 10-second timeout despite caller overrides; uncertain delivery after timeout; late geocoder response preserving corrections; optional provider reads without POSTs.

## Browser checks

**Passed in headless Google Chrome for senior admin, admin and viewer.** All APIs intercepted; no production data or services used.

Command: `PLAYWRIGHT_MODULE=/path/to/playwright node test/health-clock-smoke.cjs`

Verified Health immediately left of Admin, visible only for senior admins; all-safe, selected and individual check controls; report download; browser/app checks; observed-error display/clear; narrow 390px Health layout without internal horizontal overflow; worker picker including workers without shifts; current on/off clock state; adjustment dialog/save; manual clock-out/save; updated phone-clock preview; no edit controls for viewers; no uncaught page errors. Desktop Health and adjustment dialog screenshots were visually inspected.

Playwright is optional QA tooling, following the repository's existing smoke-test pattern. No project dependencies or lockfiles changed.

## Build

**Passed:** `node scripts/build.mjs` (the script behind `npm run build`). Checks board/field-app inline JavaScript, library/function syntax, blueprint JSON and manifest JSON; regenerates deployable public assets. Generated `public/index.html` matches `index.html`.

## Delivery integrity

The changed-files ZIP is built by comparing file bytes against the supplied archive. It includes only new/modified files at repository-relative paths. Dependency folders, temporary files, screenshots and unchanged files are excluded. ZIP CRC and extracted-file byte checks passed. Applying the patch to the original archive reproduces all working project files.

## Deployment limits

No production deploy or live payroll changes were performed. GPS permission/background/offline behavior must be checked on the worker's actual phone. SMS receipt, provider rate limits, real Make scenarios and payroll mappings require deployed/provider verification. Optional live provider checks can be run by a senior admin after deployment. Existing exported payroll data must be reconciled separately after time adjustments.

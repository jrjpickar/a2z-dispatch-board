# Health page + phone clock update — 2026-12-11

Based on `a2z-dispatch-board-main (5).zip`, revision `b8e323a04368a4b413fd29bd03e08d63758ea682`.

## Changes

- **Health checks — false warnings removed**
  - GHL sync counts only stuck pending updates (older than 45 s). Acknowledged rows no longer warn forever. Shows failed vs waiting.
  - Feed caches: jobs feed warns after 1 hour; on-demand rosters (assets, drivers, labor) warn after 24 hours. Assets only reload when Logistics opens.
  - Clock integrity: phones with the app closed are reported, not a warning. 16+ hour shifts, duplicate clocks, bad times and missing job pins still warn.
  - Sign-ins: refused tries grouped by phone.
  - Each non-passing check carries a one-line `fix` naming where to go.
- **Health page — simpler and visual**: one verdict, pass ring, count chips; "Needs attention" cards with a Fix line; passing checks as tiles (click to re-run); one button for live GHL/SMS/maps; browser, errors and phone checklist folded below. Report download unchanged.
- **Worker phone clock** moved from Jobs Scheduled > Time Clock to **Admin > Field App Access**, drawn as an iPhone. Admin-only now. Same server state as before (`/api/time-clock?worker=`); buttons are preview only.

No schema, API contract, settings or credential changes.

## Deployment

1. Extract this changed-files ZIP over the exact source above, keeping paths. It is a patch, not a full site.
2. Deploy through the normal Netlify build (`npm run build`).
3. Open Health as a senior admin, run checks. Expect clocks and sign-ins to warn until those items are handled.

## Verification

- `node --experimental-test-module-mocks --import ./test/legacy-auth-off.mjs --test test/*.test.mjs` — **353 passed, 0 failed** (349 before + 4 new in `test/health-triage.test.mjs`; new tests fail on the old health code).
- `node scripts/build.mjs` — passed; `public/index.html` matches `index.html`.
- Health page and iPhone preview checked visually in a local browser with synthetic data.
- Not run: `test/health-clock-smoke.cjs` (Playwright not installed). Script updated for the new layout.

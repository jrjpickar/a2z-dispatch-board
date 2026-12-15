# Slack conversation lookup: local sandbox

Status: fixture sandbox. Uses synthetic data and the same shipped panel as production (`slack-lookup/`), with a fixture adapter instead of the server API. Replies here are simulated and labeled. For the live path see `docs/slack-live-setup.md`.
Logic adapted with attribution from the local Estimating Desk sandbox (`a2zestimatingdesk/slack-sandbox`).

## Run it
```sh
export PATH=/Users/imac/.local/share/node-v24.24.0-darwin-x64/bin:$PATH
node scripts/slack-sandbox-server.cjs        # http://127.0.0.1:4178/  (optional port argument)
```
Open the URL: the real `index.html` loads with three synthetic jobs. Each row has a **Slack conversations** link under "Job cost". The drawer's **Simulate** menu triggers loading, no results, error, permission-limited, partial, expired and rate-limited states.

## How it stays out of production
- The standard build ships `slack-lookup/` (core, panel, loader) only. `slack-sandbox/` (fixtures, boot) and the local server never ship; `test/slack-lookup.test.mjs` asserts this and that no synthetic data is in `public/`.
- `index.html` has the hook line `${window.A2ZSlack ? window.A2ZSlack.jobButton(j) : ''}` and a deferred loader tag. The loader adds nothing unless `/api/slack-lookup?status=1` says lookup is enabled for this user.
- The server binds 127.0.0.1, serves GET/HEAD only, injects the sandbox scripts on the way out, strips the Google Fonts links and sends a CSP with `connect-src 'self'`. The boot script refuses non-localhost pages, answers the board's `/api/*` calls with synthetic data and rejects every cross-origin request.

## Files
| File | Role |
|---|---|
| `slack-lookup/slack-core.js` (shipped) | Pure: term building, address normalization, scoring with reasons, dedupe by workspace+channel+root ts, string timestamp compare, URL validation |
| `slack-lookup/slack-loader.js` (shipped) | HTTP adapter, row-button hook, status check |
| `slack-sandbox/slack-fixtures.js` | Synthetic jobs/threads and the deterministic adapter (`search`, `loadThread`, simulated `postReply`; cancellable, bounded, paginated) |
| `slack-lookup/slack-panel.js` (shipped) | Drawer attached to `<body>`, per-job state, stale-response guards, textContent only |
| `slack-sandbox/sandbox-boot.js` | Localhost guard, synthetic `/api`, installs the loader with the fixture adapter |
| `scripts/slack-sandbox-server.cjs` | Local server |
| `test/slack-lookup.test.mjs` | In `npm test` |
| `test/slack-lookup-smoke.cjs`, `test/slack-live-smoke.cjs` | Optional Playwright checks (sandbox; production path against a fake Slack) |
| `docs/slack-sandbox-screenshots/` | Screenshots of synthetic content |

## Behavior
- Terms: opportunity ID, 8-character short ID (the board's Job ID), full address (or job name when there is no street number), client, plus editable aliases. Chips are removable and saved per job in `localStorage` (`a2z.dispatchSlackSandbox.v1`; terms and include/exclude only).
- Ranking: ID/address/job name = strong; alias = medium; street name or client alone = weak. A street number alone never counts, and a different suffix ("Ct" vs "Dr") is a different street. Two weak signals = **ambiguous**: listed in their own group, never auto-selected, only bound by the user's "Include for this job".
- Reply-only hits resolve to the parent thread. Standalone posts (0 replies) are included. Deleted/edited messages are marked; a deleted parent shows a tombstone.
- Never "exhaustive" unless every page of every readable source was read. Restricted sources are named as not searched.
- The drawer is outside the job table, so polling and `render()` cannot rebuild it. Open job, selection, search state, half-typed alias and focus survive re-renders; unsaved row inputs are untouched (tested). Switching jobs cancels the old job's requests and drops late responses.
- Keyboard: row button opens it, focus moves to the title, Escape closes and returns focus to that job's (rebuilt) row button, Tab is trapped on phones. Under 720px it is a full-width sheet.

## Limits
- Replies in the sandbox are simulated: in-memory, marked "SIMULATED, not sent to Slack", gone on reload.
- Plain text only (no mrkdwn, mentions, files, reactions). "Open in Slack" on a synthetic `.invalid` link shows a notice and never navigates; future real links must pass `safeSlackUrl` (https, `*.slack.com`, no credentials or port).
- Dispatch viewer-profile and per-location permissions are not modelled; the fixture only has a permitted-job list. See the contract doc.
- Screenshots show the sandbox, not Slack.

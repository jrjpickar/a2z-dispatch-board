# Future live Slack adapter: contract and open decisions

Superseded in part by `docs/slack-live-setup.md` (server adapter now implemented, untested against real Slack). Decisions taken: shared `SLACK_USER_TOKEN` with a required channel allow-list, replies posted by `SLACK_BOT_TOKEN` (or the token owner if unset) stamped with the Dispatch user's name, all non-viewer profiles. The list below is kept as the contract and the remaining open items.

Originally: nothing here was verified. Before any live code, check current official Slack documentation for: supported search APIs (e.g. `search.messages` vs newer real-time/data-access search), token types and scopes, membership and visibility rules, rate limits per method/app type, pagination, thread access (`conversations.replies`, deleted parents), Enterprise Grid differences, and token revocation behavior.

## Adapter interface (same as `slack-fixtures.js`)
- `search({ job, terms, cursor, signal }) -> { threads[], nextCursor, complete, restricted[], notices[] }`
  - thread = `{ workspace, channelId, channelName, root{ts,user,text,edited?,deleted?}, replyCount, hitReplies[], permalink }`; timestamps are strings.
  - `complete` is true only when every page of every readable source was read. Relevance-ranked search is not an exhaustive index; do not claim completeness otherwise.
- `loadThread({ workspace, channelId, ts, cursor, signal }) -> { root, replies[], replyCount, nextCursor }` (bounded pages, chronological).
- Errors carry `code`: `token_expired`, `ratelimited` (+ `retryAfterSec`), `job_not_permitted`, `thread_not_found`, `server_error`.
- `postReply({ channelId, threadTs, text, requestId }) -> { ok, message, replayed? }` (server stamps the viewer's name; idempotent per `requestId`).

## Server-side requirements
1. Secrets stay server-side; the browser never sees tokens or raw Slack payloads beyond what the viewer may read.
2. Every request enforces **both** (a) Dispatch job/location permission for the signed-in user and (b) the viewing user's own Slack visibility. A shared credential must not broaden access: results the viewer cannot see in Slack must not be returned, and a shared token must not be used as a substitute for per-viewer checks.
3. Terms are built from the job on the server or validated against it; the client may add aliases but cannot search arbitrary text across the workspace.
4. Deduplicate by workspace + channel + root ts. Reply-only hits are resolved to the parent via thread fetch.
5. Handle 429 + `Retry-After`, bounded pages and scan limits, cancellation, edits/deletes/tombstones, channels the viewer later loses, and token revocation. Drop cached content when access is lost; define any cache retention and per-viewer filtering before caching.
6. Validate every permalink (`safeSlackUrl`) before it can be navigated; escape all message text.
7. No migrations, env vars or functions are added in this phase.

## Unresolved (record answers before building)
- Token model: per-user OAuth (results match each person's visibility, likely safest) vs a shared token with allow-listing (cannot reproduce Slack visibility; risk of broadening access).
- Workspace/location mapping: which GHL location maps to which Slack workspace (and Grid org); whether multiple workspaces per location exist.
- Dispatch permissions: which board profiles (admin, senior, user, viewer) may use lookup; whether viewers may read conversation content.
- Permitted channels: allow-list vs everything the viewer can see; handling of private channels, DMs (excluded by default) and externally shared channels.
- Search strategy: live search API vs event-driven index with per-job cache; retention period.
- Whether job aliases and include/exclude decisions should move from `localStorage` to shared server storage, and who may change them.
- Audit logging of lookups.

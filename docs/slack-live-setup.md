# Slack conversation lookup and replies: live setup

Status: code complete and tested against a fake Slack only. Not deployed. Never run against real Slack. Off until configured.

## What it does
Each job row has **Slack conversations**. The drawer finds threads about the job (opportunity ID, short ID, address, client, your aliases), shows root + replies, opens the thread in Slack, and lets a dispatcher **reply in an existing thread** (after an explicit confirm step). It never creates new threads or channels.
Replies read `*Alex Rivera* replied via Dispatch:` + the message. The name is the signed-in board user's, taken from the session on the server (the browser cannot choose it).

## Netlify environment (server-side only)
| Variable | Required | Meaning |
|---|---|---|
| `SLACK_USER_TOKEN` | yes | The same `xoxp-` token the Estimating Desk uses. Used for search and thread reads. |
| `SLACK_ALLOWED_CHANNELS` | no | Optional comma-separated channel IDs (`C…`/`G…`) to restrict Dispatch to. Leave unset to use whatever the Slack token(s) can read (the bot's scopes and channel memberships). DMs and group DMs are never used. |
| `SLACK_BOT_TOKEN` | no | `xoxb-` token. If set, replies post **as the bot**. If not, replies post with `SLACK_USER_TOKEN` and appear under that token owner's Slack name (still stamped "<name> replied via Dispatch"). |
| `SLACK_TEAM_ID` | no | If set, the token's workspace must match. |
| `SLACK_REPLIES_LIMIT` | no | Thread page size (default 50, max 200). Slack may clamp it. |

To post as a real bot (not a person) create/install a bot with `chat:write`, invite it to each allowed channel and set `SLACK_BOT_TOKEN`.
**Private channels.** Reading a thread works if the user-token owner is a member (needs `groups:history`), or, failing that, if the bot is invited to the channel and has `groups:history` (and `channels:history` for public ones): the server tries the user token first, then the bot token. Posting needs the posting token's `chat:write` and membership. **Finding** private threads by search only covers what the user token's owner can see; a private channel only the bot is in can be opened and replied to, but won't turn up in search results. Scopes were not verified against the real Slack app (no live access here): confirm with `auth.test` / the app's scope page before launch.
Assumed scopes (checked against docs.slack.dev on 2026-12-14, re-check before launch): user token `search:read`, `channels:history`, `groups:history`, `channels:read`, `groups:read`, `users:read`; posting token `chat:write`.

**Token types matter.** `SLACK_USER_TOKEN` must be a user token (`xoxp-…`): Slack bots cannot call `search.messages`, and Slack answers `not_allowed_token_type`. Put the bot token (`xoxb-…`) in `SLACK_BOT_TOKEN`. Dispatch refuses to start with a plain explanation if they are swapped.

## Access model (read this)
- Without `SLACK_ALLOWED_CHANNELS`, access follows the Slack tokens: search shows what the user token's owner can see, and threads and replies work in any channel the user or bot token can read. DMs and group DMs are always refused. Set the list to narrow it.
- Who may use it: any signed-in, non-blocked, **non-viewer** profile (server-enforced on every call; viewers get no button). The board has no per-job ACL, so any such user can look up any job on the board. Location is the single A2Z GHL location the session already proves.
- This is **not** per-viewer Slack visibility: every dispatcher sees what the shared token sees. Set `SLACK_ALLOWED_CHANNELS` if some channels should stay out.

## Safety built in
- Secrets only in the function; status/errors never include tokens or channel IDs. Slack is called only at `https://slack.com/api/`.
- Replies: same-origin signed session required; thread must exist and be a thread root in an allowed channel; text is escaped (`<!channel>`, `<@U…>`, links neutralised), `parse:none`, no unfurl, no broadcast; max 3,000 characters; `requestId` makes retries post once; audit row `slack_reply` (job, channel, thread, length, no text) in the admin activity log.
- Limits: 429/Retry-After surfaced with a countdown; bounded search (≤5 Slack calls per request, paged by cursor, ≤8 thread resolutions); results are never labelled exhaustive when anything was skipped.
- No database migration, no new table, no tokens stored.

## Known limits / decide before launch
- Slack lists `search.messages` as legacy (Real-time Search API recommended). Whether it applies to this app is unverified.
- Newer non-Marketplace apps may be limited to 1 `conversations.replies` request/minute and 15 messages per page. Lookup degrades gracefully (notices, retry) but long threads will be slow in that case.
- Search is relevance-based, not an exhaustive index. Edits/deletes show as Slack returns them (no event subscription).
- Posting as the token owner (no bot token) shows their name in Slack: use `SLACK_BOT_TOKEN` if that is not wanted.
- `search.messages` thread markers rely on the permalink `thread_ts`; if absent a reply hit is shown as its own item.
- Per-user visibility (per-user OAuth or membership checks), per-job permissions, retention of aliases/decisions (still browser `localStorage`), and a bot-in-channel check are open.

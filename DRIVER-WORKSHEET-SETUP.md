## Driver worksheet and receipts

### Driver logs on the board and in Slack (Dec 24, 2026)

- **Stored on our server.** The day the driver sent is in `driver_worksheet_days.sent_log`. Receipt files are in the Netlify Blobs store `driver-receipts`, with one `driver_receipts` row each. Nothing is deleted. Receipts uploaded before this change were not kept here and show as "not saved here".
- **Board: Completed > Driver logs.** One card per driver per day, sent or not. Any signed-in board user sees trips, hours and tons. Dump fees, payment methods and receipt files are hidden from view-only users.
- **Slack.** Each sent log makes one post, with a threaded reply per trip and the receipt files in the same thread. An edited log changes the same messages. Fees and receipts are in the thread, so everyone in that channel sees them.
- Slack runs after the driver has their answer, so a Slack problem never holds a driver up. The card then shows **Slack failed** and the reason; **Retry Slack** carries on where it stopped.
- **Setup:** set `SLACK_DRIVER_LOG_CHANNEL` to the channel ID (`C...` or `G...`) and `SLACK_BOT_TOKEN_2` in Netlify. The bot needs `chat:write` and `files:write`, and must be invited to the channel. `SLACK_BOT_TOKEN` is a different bot, used for job conversations; driver logs never use it. Until both are set, nothing posts and cards show **Slack off**.
- **Slack app:** create it from `docs/slack-app/manifest.json` and upload `docs/slack-app/icon.png` under Basic Information > Display Information.
- Do not also post driver logs to Slack from Make, or each log shows up twice.
- If Slack takes a message but its answer is lost, a retry can post that one message twice.

### Make (optional)

Without `DRIVER_WORKSHEET_WEBHOOK_URL`, logs and receipts are still kept and posted to Slack; nothing goes to Make.

Set `DRIVER_WORKSHEET_WEBHOOK_URL` to a dedicated Make Custom Webhook in the Dispatch Board function environment. If the webhook uses a Make API key, it must accept the existing `MAKE_API_KEY`. The app uses the server-side driver roster cache and the manually added driver list. Drivers also need Field App access and a route assigned for today. They clock in on the route, upload receipts during the shift, then clock out using the Field App sign-off before sending the worksheet. Clock punches also use the existing Field App Make flow and have a `jobId` beginning with `driver-route:`. Review that routing in Make before enabling the integration. If a roster driver is missing, refresh the driver roster on the board and check that their sign-in phone matches the roster.

Route the events by `flow`:

| Flow | Fields | Make handling |
|---|---|---|
| `driver_receipt` | `eventId`, `worksheetId`, `shiftId`, `routeId`, `opportunityId`, `rowId`, `receiptId`, `driverName`, `date`, `file_base64`, `fileName`, `fileExtension`, `mimeType` | Decode the base64 into a file and store it in the approved receipt folder. |
| `driver_worksheet` | `eventId`, `worksheetId`, `version`, `edited`, `driverName`, `date`, `day`, `shiftId`, `routeId`, `routeIds`, `shifts[]`, `opportunityId`, `clockInAt`, `clockOutAt`, `workedMinutes`, `rows` (including `dumpFee` and `paymentMethod`) | Upsert the worksheet by `worksheetId`; keep the highest `version`. Join stored receipts by `worksheetId` and `rows[].receiptIds`. |

### Whole-day worksheet, saved and editable (Dec 21, 2026)

- **One worksheet per driver per Pacific day.** It covers every route shift clocked in that day: `clockInAt` is the first clock in, `clockOutAt` the last clock out, `workedMinutes` the sum of the shifts, `shifts[]` and `routeIds` list them. `shiftId` / `routeId` are the first shift, kept for older Make routes. Auto-closed (forgotten) shifts are left out, as before.
- **Saved all day.** Every change in the Field App autosaves to the server (`driver_worksheet_days` table, one row per driver and day), so stops, typed values, completed stops and receipt IDs survive a reload, a closed app or a new phone. Drafts never reach Make.
- **Sent by itself** when the driver clocks out for the day (signed), if any trip was logged. If Make does not confirm, the driver sees it on the day card and the app tries again while open. After sending, the worksheet stays open: saving a trip sends the update by itself, and **Send update** under More still works. Make then gets the same `worksheetId` with `version` + 1 and `edited: true`. Re-sending identical content (a retry) sends the same `eventId`.
- Drivers can open and change a worksheet for the last 7 days through the API (`GET /api/driver-worksheet?day=YYYY-MM-DD`); the app shows today. Clock punch times are still corrected by admins in **Time Clock** (audited).
- API: `GET ?day=` returns the saved day and its shifts; `POST { action: 'save', day, worksheetId, rows }` saves a draft; `POST { day, worksheetId, rows }` sends; `POST ?action=receipt&day=…` uploads a receipt. Older app versions that send `shiftId` instead of `day` still work.

### Unscheduled trips

- **Log unscheduled trip** in the Field App adds a row to today's worksheet for a trip dispatch did not schedule. It starts as a drop off. The address is required to send.
- The row has `unscheduled: true`. Other rows do not have the field.
- No route clock in is needed when every row is unscheduled. Then `shiftId`, `routeId`, `opportunityId`, `clockInAt`, `clockOutAt` and `workedMinutes` are null, and `shifts` and `routeIds` are empty. Null minutes mean no clock record, not zero hours. Make routes that read these fields must accept null.
- If the driver also ran a route that day, the trip goes with that day's worksheet, after every route is clocked out and signed.
- It does not create a route, a board job or a clock punch.

Use `eventId` as the idempotency key in Make. Retries can reach Make again after an ambiguous response. The app sends receipts immediately, so a receipt can arrive before its worksheet or without a final worksheet. A successful response means Make accepted the event. Slack posting is done by the board server, not Make (see above). The existing board driver-log and job-cost receipt scenarios have separate endpoints.

Both events use the route’s GHL opportunity ID as `opportunityId`. It is null when the route has no linked GHL opportunity.

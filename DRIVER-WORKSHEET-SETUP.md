## Driver worksheet and receipts

Set `DRIVER_WORKSHEET_WEBHOOK_URL` to a dedicated Make Custom Webhook in the Dispatch Board function environment. If the webhook uses a Make API key, it must accept the existing `MAKE_API_KEY`. The app uses the server-side driver roster cache and the manually added driver list. Drivers also need Field App access and a route assigned for today. They clock in on the route, upload receipts during the shift, then clock out using the Field App sign-off before sending the worksheet. Clock punches also use the existing Field App Make flow and have a `jobId` beginning with `driver-route:`. Review that routing in Make before enabling the integration. If a roster driver is missing, refresh the driver roster on the board and check that their sign-in phone matches the roster.

Route the events by `flow`:

| Flow | Fields | Make handling |
|---|---|---|
| `driver_receipt` | `eventId`, `worksheetId`, `shiftId`, `routeId`, `opportunityId`, `rowId`, `receiptId`, `driverName`, `date`, `file_base64`, `fileName`, `fileExtension`, `mimeType` | Decode the base64 into a file and store it in the approved receipt folder. |
| `driver_worksheet` | `eventId`, `worksheetId`, `version`, `edited`, `driverName`, `date`, `day`, `shiftId`, `routeId`, `routeIds`, `shifts[]`, `opportunityId`, `clockInAt`, `clockOutAt`, `workedMinutes`, `rows` (including `dumpFee` and `paymentMethod`) | Upsert the worksheet by `worksheetId`; keep the highest `version`. Join stored receipts by `worksheetId` and `rows[].receiptIds`. |

### Whole-day worksheet, saved and editable (Dec 21, 2026)

- **One worksheet per driver per Pacific day.** It covers every route shift clocked in that day: `clockInAt` is the first clock in, `clockOutAt` the last clock out, `workedMinutes` the sum of the shifts, `shifts[]` and `routeIds` list them. `shiftId` / `routeId` are the first shift, kept for older Make routes. Auto-closed (forgotten) shifts are left out, as before.
- **Saved all day.** Every change in the Field App autosaves to the server (`driver_worksheet_days` table, one row per driver and day), so stops, typed values, completed stops and receipt IDs survive a reload, a closed app or a new phone. Drafts never reach Make.
- **Send** needs every route of the day clocked out and signed. After sending, the worksheet stays open: the driver can edit it and tap **Send update**. Make then gets the same `worksheetId` with `version` + 1 and `edited: true`. Re-sending identical content (a retry) sends the same `eventId`.
- Drivers can open and change a worksheet for the last 7 days through the API (`GET /api/driver-worksheet?day=YYYY-MM-DD`); the app shows today. Clock punch times are still corrected by admins in **Time Clock** (audited).
- API: `GET ?day=` returns the saved day and its shifts; `POST { action: 'save', day, worksheetId, rows }` saves a draft; `POST { day, worksheetId, rows }` sends; `POST ?action=receipt&day=…` uploads a receipt. Older app versions that send `shiftId` instead of `day` still work.

### Unscheduled trips

- **Manually log unscheduled trip** in the Field App adds a row to today's worksheet for a trip dispatch did not schedule. It starts as a drop off. The address is required to send.
- The row has `unscheduled: true`. Other rows do not have the field.
- No route clock in is needed when every row is unscheduled. Then `shiftId`, `routeId`, `opportunityId`, `clockInAt`, `clockOutAt` and `workedMinutes` are null, and `shifts` and `routeIds` are empty. Null minutes mean no clock record, not zero hours. Make routes that read these fields must accept null.
- If the driver also ran a route that day, the trip goes with that day's worksheet, after every route is clocked out and signed.
- It does not create a route, a board job or a clock punch.

Use `eventId` as the idempotency key in Make. Retries can reach Make again after an ambiguous response. The app sends receipts immediately, so a receipt can arrive before its worksheet or without a final worksheet. A successful response means Make accepted the event. Keep any future Slack posting in Make and post a link to the stored receipt rather than the base64 payload. The existing board driver-log and job-cost receipt scenarios have separate endpoints.

Both events use the route’s GHL opportunity ID as `opportunityId`. It is null when the route has no linked GHL opportunity. In Make, filter on a nonempty `opportunityId` before looking up a job-specific Slack thread.

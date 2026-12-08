## Driver worksheet and receipts

Set `DRIVER_WORKSHEET_WEBHOOK_URL` to a dedicated Make Custom Webhook in the Dispatch Board function environment. If the webhook uses a Make API key, it must accept the existing `MAKE_API_KEY`. The app uses the server-side driver roster cache and the manually added driver list. Drivers also need Field App access and a route assigned for today. They clock in on the route, upload receipts during the shift, then clock out using the Field App sign-off before sending the worksheet. Clock punches also use the existing Field App Make flow and have a `jobId` beginning with `driver-route:`. Review that routing in Make before enabling the integration. If a roster driver is missing, refresh the driver roster on the board and check that their sign-in phone matches the roster.

Route the events by `flow`:

| Flow | Fields | Make handling |
|---|---|---|
| `driver_receipt` | `eventId`, `worksheetId`, `shiftId`, `routeId`, `opportunityId`, `rowId`, `receiptId`, `driverName`, `date`, `file_base64`, `fileName`, `fileExtension`, `mimeType` | Decode the base64 into a file and store it in the approved receipt folder. |
| `driver_worksheet` | `eventId`, `worksheetId`, `driverName`, `date`, `shiftId`, `routeId`, `opportunityId`, `clockInAt`, `clockOutAt`, `workedMinutes`, `rows` (including `dumpFee` and `paymentMethod`) | Save the worksheet. Join stored receipts by `worksheetId` and `rows[].receiptIds`. |

Use `eventId` as the idempotency key in Make. Retries can reach Make again after an ambiguous response. The app sends receipts immediately, so a receipt can arrive before its worksheet or without a final worksheet. A successful response means Make accepted the event. Keep any future Slack posting in Make and post a link to the stored receipt rather than the base64 payload. The existing board driver-log and job-cost receipt scenarios have separate endpoints.

Both events use the route’s GHL opportunity ID as `opportunityId`. It is null when the route has no linked GHL opportunity. In Make, filter on a nonempty `opportunityId` before looking up a job-specific Slack thread.

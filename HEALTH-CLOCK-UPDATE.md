# Health and time-clock update — 2026-12-11

Based on `a2z-dispatch-board-main (4).zip`, revision `b6bc5ebbceb2a77e636c59324b8956903296cecf` (archive timestamp 2026-12-10 23:13; timezone unspecified).

## Changes

- Health tab immediately left of Admin. Only trusted senior admins can see or call it. Regular admins, viewers and untrusted senior sign-ins are refused by the API.
- Ten safe system checks: database connection; schema; transactional write/read/rollback; authentication/integration configuration; Make/SMS queue; CRM sync; feed freshness; time-clock integrity; refused field-app sign-ins; nine synthetic clock-validation cases.
- Three optional live provider reads: GHL location, Twilio account status, and a public-address geocode. They do not send SMS, invoke Make webhooks or modify business records.
- Browser checks for connectivity, HTTPS, location API support, storage, service-worker support and deployed field-app files. Bounded, in-memory browser error and API failure list; downloadable diagnostic JSON without credentials or request bodies.
- Jobs Scheduled > Time Clock: choose a worker and View current clock. This shares the field app's state-reading code. It displays the server state the phone receives, plus recent history and last location timestamp. It does not inspect the phone screen or prove the phone has refreshed.
- Admins can manually clock out an open shift or adjust existing start/end times. Changes require a reason and retain actor, timestamp and original/revised punches. Users and viewers cannot edit time. The Health menu remains senior-only.
- Time edits reject future/reversed/overlapping times, stale revisions, duplicate/reused requests and unchanged edits. Audit, shift and manual clock-out queue save in one transaction. A failed audit rolls everything back.
- Manual clock-out does not invent a worker signature, certification or GPS reading. It queues a normal `clockOut` event with `manual`, `adjustedBy` and `adjustmentReason` fields. Check Health/Admin for delivery failures.
- Adjustments to existing punches update the board and field-app state only. They do not resend previously delivered payroll events. Reconcile previous Make, payroll and accounting exports separately. Existing signatures and sign-off records are preserved, with original times retained in audit history.
- Clock-in/out Make requests, including senior retries, always use a 10-second timeout. Other workflows retain their existing timeout. An uncertain send stays visible for review; check Make history before retrying.
- Late geocoding cannot overwrite a manual punch correction. A worker clock-out based on a concurrently changed start time must refresh first.

## Deployment

1. Extract this changed-files ZIP over the exact source repository used above, preserving relative paths. It is a patch, not a standalone site bundle.
2. Deploy through the normal Netlify build (`npm run build`). This deploy includes functions and redirects; uploading HTML alone is insufficient.
3. The existing schema initializer creates `time_clock_audit` and its index on the first database initialization, and ensures the existing nightly queue's `send_at` column is present. No manual SQL or credential changes are required when the current database role already supports the app's schema initializer.
4. Open Health as a senior admin and run safe checks. Run optional provider reads as needed. Review any warnings. Refresh the selected worker's phone to verify the deployed state.

## Verification

See the delivered TEST-RESULTS.md for final results and exact commands. Automated database tests use an isolated PGlite database. Browser tests intercept APIs with synthetic data and do not contact production.

No local test can guarantee every possible failure. Real-device GPS permissions, offline/background behavior, handset SMS receipt, production provider permissions/rate limits, Make scenario execution and payroll mappings need deployment checks. Health includes this checklist. Hosting logs remain in Netlify.

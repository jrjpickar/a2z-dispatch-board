# Attendance strikes (Admin > Employee stats)

Merge the contents of this ZIP into the repository root, keeping the paths. It holds
changed and new files only, against dispatch board 1.9.0 (the main snapshot of Dec 9, 2026).
No new dependencies and no new environment variables. Tables are created by the
existing schema check on the first request after deploy (Netlify Database).

## What it does

- **Admin > Employee stats** is a dropdown on the Admin page, folded by default.
  Senior admins only until a senior admin opens it to all admins (Customize layout).
- **Strikes:** two tardies = 1 strike, then 1 per tardy after. Call off = 1. No-show = 2.
  Limit 3. Strikes clear after 90 days (rolling, or fixed periods from a start date).
  Older events stay in each employee's Details as history.
- **Automatic, from the Time Clock:** a tardy is a clock in more than 5 minutes after the
  worker's start time on that job. A no-show is a crew member with no clock in 60 minutes
  after the start. Only workers with Field App access are judged. Call offs are never guessed.
  A timer (`attendance-sweep.mjs`) checks every 15 minutes, 5 AM to 9 PM Pacific. "Check the
  clock now" runs it on demand.
- **Manual override:** Excuse (stops counting, reason kept), change an event's type, add an
  event by hand, and notes on any employee. A check never undoes an override.
- **Sandbox** (senior admins): change any rule and everyone is recounted on real history
  before saving. Save rules writes them to `dispatch_settings` (`attendanceRules`).

## Database use

New tables `attendance_events` and `attendance_notes`. Nothing is deleted: excuses and
deleted notes are marked. Each sweep reads today's and yesterday's active jobs and, only if
a job has a crew, their shifts; it writes only new events. The panel does not load until it
is opened. History reads cover the last 500 days.

## Files

New: `lib/attendance.mjs`, `lib/attendance-auto.mjs`, `netlify/functions/attendance.mjs`,
`netlify/functions/attendance-sweep.mjs`, `test/attendance.test.mjs`,
`test/attendance-auto.test.mjs`, `scripts/build-attendance-sandbox.mjs`,
`sandbox/attendance-mock.js`, `sandbox/attendance-sandbox.html`.
Changed: `index.html` (and `public/index.html`, same file), `lib/layout.mjs` (panel list),
`netlify/functions/db.mjs` (tables), `netlify.toml` (`/api/attendance`).

## Checked

17 unit tests (strike math, windows, automatic detection) pass. The table and query SQL ran
against an in-memory Postgres (PGlite): tables create twice without error, a repeated check
inserts nothing new, and an excused event is never logged again. Not run: the full existing
test suite, the live Netlify functions, or any live database.

## Before merging

Verify main has not changed `index.html`, `db.mjs`, `layout.mjs` or `netlify.toml` since
1.9.0, or merge by hand. The core Supabase storage change (a separate PR) does not touch
these files; attendance stays on Netlify Database.

# A2Z Dispatch 1.9

## Day ready meters and drag to pick crew (Jan 1, 2027)

- Labor Dispatch shows **Today ready** and **Tomorrow ready**. A job is ready with a saved report time and a full crew. Jobs with no crew size are counted as not ready and named under the meter.
- **Next job to finish** jumps to the next job on screen that is not ready. **Hide ready jobs** leaves only the rest.
- **Drag a worker** from the roster onto a job to open its picker with that worker ticked. Nothing is assigned or texted until the picker's button is pressed. Mouse only; on phones use **+ Assign crew**.
- No server, database or Make change.

## Logistics: one row per move, date and time save themselves (Jan 1, 2027)

- Each move is one short row: job, date and time, driver and vehicle, status. Moves that need something come first in their day group. Rentals and Contract lanes stack.
- **Details** on a row shows the move, value, route, notes, loads and the dump truck picker.
- **No Lock button.** Date and time save when you leave the pair or press Enter, and only when both are filled in. Half filled shows "Not saved" and the saved schedule stays. The driver picker opens once a date and time are saved.
- The server rule and the driver time clock are unchanged.

## Text crew replaces Send now on job rows (Nov 20, 2026)

- **Send now is gone from job rows.** In its place, **Text crew** opens a dropdown of the job's crew (with each worker's planned text time when one is waiting).
- **Hold a name for 5 seconds**, then a prompt asks **Send text** or **Cancel**. A quick click or a shorter hold sends nothing. Send text works like Send now did, for that one worker: their run goes to the worker webhook now (their waiting `assign` / split day run, or a fresh `rapid_assign` when none is waiting, so the GHL appointment and job log texts happen), and they get the schedule text (Twilio + GHL log), even if they already got it or were put on without a text. Logged in Activity as "Sent schedule text".
- **Remove as before:** a worker sent this way is marked notified, so taking them off sends the `remove` run. Nothing is sent again at the 12 hour mark.
- **Server:** `POST /api/workflow-effect { op: "worker_text_now", jobId, worker: { contactId, workerName, workerPhone } }` (`textWorkerNow` in lib/daily-dispatch.mjs). Refuses a closed job, a job with no date, a worker not on the job and a worker with no phone. The Schedule text tracker shows a texted Don't text worker as texted.
- Admin > problems still has Send now for a whole job.

## Schedule text per worker, off by default (Nov 20, 2026)

- **+ Assign crew:** the single "Don't text workers" box is gone. Each ticked worker shows in **Text schedule to** with their own checkbox, unticked by default (**Text all** / **Text none** toggles them).
- **Unticked workers** are saved on the board only, the same as Don't text was: `dontText: true`, recorded as Don't text in the Schedule text tracker, no run to the worker webhook or split day webhook, no Twilio text, never sent at the 12 hour mark.
- **Ticked workers** follow Text at as before (12 hours before start, Now or a picked time). **Send schedule now** only shows when at least one worker is ticked and only sends to the ticked ones. Nobody ticked: the button reads **Assign without texting**.
- `workerIndex` / `workerCount` on worker webhook runs now count only the workers being sent.

## Simpler logistics rows, clock out dayOfWeek (Nov 13, 2026)

- **One tap assign:** on a logistics move, picking a driver, vehicle or dump truck from its dropdown assigns it right away. The Assign, Add Vehicle and Add Dump Truck buttons are gone. The same prompts still ask first (driver or vehicle on other moves, vehicle with a labor crew). Saying no puts the dropdown back and sends nothing. The driver dropdown still needs a saved time.
- **Fewer buttons per row:** each open move shows **Complete** and a **More** menu. More holds Edit details, EOD Sheet, Unschedule (moved from next to the status) and Cancel move. The menu stays open through board refreshes and closes after a pick or a click outside.
- **Clock webhook:** clock out runs now carry `dayOfWeek` (Pacific, lowercase, e.g. `tuesday`). Empty on clock in. See MAKE-SETUP.md.
- **Field app schedule:** no change. Workers already see every job they are on for today and the next 6 days (checked by a new test for jobs 1 and 2 days out).

## Crew texts held on the server until 12 hours before the job (Nov 4, 2026)

- **Assign selected** no longer goes to Make on the click. The server holds it and, 12 hours before the job's start (`CREW_HOLD_HOURS`, default 12; no start time counts as 6:30 AM), sends each worker still on the job their `assign` run to the worker webhook and the schedule text (Twilio, that job only). Assigned inside the 12 hours: it all goes right away. **Send schedule now** still goes right away.
- **Moves and removals:** a worker taken off before being notified gets nothing. A worker who was already notified (inside the 12 hours or Send schedule now) gets the `remove` run right away. Moved to another job: only the new job is sent.
- **Cancelled job:** when the cancel goes out (after the 30 second undo), only `s2ijm...` is hit for a crew that was never notified, waiting runs are wiped, and nobody is texted. Workers already notified get their `remove` run. Completed and EOD sheets close the day quietly.
- **No duplicates:** the new `crew_notify` table records who was sent each job and day, decided under a per job lock before anything is sent. The schedule text is claimed per job, day and phone before Twilio is called. A second Send schedule now for the same worker and job is skipped.
- **Don't text** workers are never sent or texted, even at the 12 hour mark.
- **Timer that lets the database sleep:** `nightly-dispatch.mjs` now runs every 5 minutes and only reads a Netlify Blob with the next due time; `nightly-dispatch-background.mjs` waits for the exact moment and sends (several jobs due together go one every 15 seconds). New dependency `@netlify/blobs`. The old 6:30 PM run is gone.
- **First deploy:** workers whose assign already went to Make are marked as notified and texted, so the server never texts them again.
- **Send now** on a job row shows when its changes go out.
- **New times after the crew was sent the job:** saving new times on a job whose crew already got it opens **Crew already has this job** with the old and new time. **Text the new times** sends each of those workers a new `assign` run (`timesChanged: true` plus `previousReportDate`, `previousReportTime`, `previousReportEndDate`, `previousReportEndTime`) and the schedule text again with the new times, once (a double click or a second board sends nothing more). **Don't text** sends nothing. Both show in the Activity log. Workers not sent the job yet need nothing: theirs goes out 12 hours before the new start.

## Field app sign in activity, logistics notes, dark mode (Nov 4, 2026)

- **Admin > Field App Access:** new Last opened column and a Sign in activity list (every try, signed in or refused, with device). New table `field_app_signins`.
- **Logistics:** a Notes box on each open move (saves when you click away, Esc undoes). Lunch is gone from Logistics and from the driver log runs. Split view lanes are now **Rentals** and **Contract**.
- Dark mode: the Field App Access and Logistics table headers are readable again.

## Crew schedule text is editable (Nov 3, 2026)

- **Admin > Crew schedule text** (senior admins). Edit the layout of the text each worker gets (6:30 PM run, Send now, Send schedule now). Tap a field like `{DATE}`, `{ADDRESS}`, `{TIME}` or `{CREW}` to drop it in; the crew line (`* {NAME}{SPLIT}`) sets how each worker is listed. A line whose fields come out empty (no end time, not hourly) is left out.
- Live preview with the sample job, the length, and how many texts each worker is billed for. Unknown fields, a missing `{NAME}` in the crew line, an unmatched `{` or a layout over 1,200 characters can't be saved; a layout without the crew, day, address or time saves with a warning.
- **Reset to default** puts back the original text exactly. If a saved layout can't be read, texts go out with the default, so a bad layout never stops a send. A Retry from Make / GHL problems resends the same text the first try built.
- Saved in `dispatch_settings` (`crewTextTemplate`); changes show in the Activity log.

## Field app clock in / clock out with location (Nov 3, 2026)

- **Clock In / Clock Out** on each of today's job cards in the field app (`/driver/`). Location is required for both: no location, no punch. A blocked phone gets iPhone / Android steps to turn it back on (English and Spanish).
- **Live location while on the clock.** With the app open, the phone sends a reading when the worker moves 150 ft or more, and every 15 minutes either way (moves only after 10 hours on the clock, nothing after 16). Phones stop sending when the app is closed or the screen locks.
- **Sign-off on clock out.** Below the work summary the worker checks "By signing I hereby certify that I was given my breaks in accordance with labor laws and the above information is true to the best of my knowledge." and "I consent to my location being tracked during my shifts.", and signs with a finger. All three are required to clock out (English and Spanish). The Time Clock shows each worker's certification, consent and signature.
- **Work summary on clock out.** Required "Work done today" (quick add buttons, each one goes in once) and an optional note for dispatch.
- **Tomorrow's job** shows on its own card (and moves to the top right after clock out).
- **Forgotten clock out:** a shift still open 16 hours later is closed when the worker next clocks in, at the last location the phone sent, sent to Make with `autoClosed: true` and flagged "Never clocked out" on the Time Clock.
- **Make:** every clock in and clock out posts one run to `https://hook.us2.make.com/l4gm9c07tjmikwnv3xhwvf65a4irt3ql` (override with `CLOCK_WEBHOOK`). See MAKE-SETUP.md.
- **Dispatch board: Time Clock** (Jobs Scheduled, next to EOD Done). One expandable row per job for the picked day: who is on the clock, hours, clock in / live / clock out location, the work summary and note, and "Need a look" flags (off site, no update in 20 minutes, no clock out 30 minutes after the end time, a note for dispatch). **Map** opens a map on the board with the job pin, the on-site area, clock in / out spots, the path and a live dot; **Map the whole crew** shows everyone on that job. Refreshes every minute while open. Read only (`GET /api/time-clock`). The map uses Leaflet from cdnjs and OpenStreetMap tiles, loaded the first time a map opens. Everything else on the board works as before.
- **View PDF on the page.** EOD Done > Completed job log: View PDF (on the row and in Edit job log) now opens the PDF in a viewer on the board, with Open in new tab and Download. It works inside GHL too (a new tab couldn't sign in there). Ctrl / Cmd click still opens a tab.
- Shifts are saved in the new `field_shifts` table (created on the first request after deploy).
- **Job map pins are free:** each job address is looked up once with the US Census Geocoder (free, no key), then OpenStreetMap if the Census has no match. No Google account needed.
- New, optional env vars: `GOOGLE_MAPS_API_KEY` (only if you ever want Google's lookup first; not needed), `CLOCK_ONSITE_FT` (500), `CLOCK_NEAR_FT` (1000), `CLOCK_MAX_ACCURACY_FT` (1000). Tests: `test/field-clock.test.mjs`.

## Assign goes to Make right away (Nov 3, 2026)

- **Assign selected** now posts each worker's `assign` run to the worker webhook (`dk8dm3t7...`) on the click, instead of waiting for the 6:30 PM run. Make has its own delay before it texts.
- The crew schedule text (Twilio) is unchanged: it still goes out at 6:30 PM for tomorrow's jobs, or when Send now is held on the job.
- Remove runs (x on a crew chip, Unschedule) and split day assigns still wait for 6:30 PM / Send now. Send schedule now is unchanged.

## Let the database sleep (Nov 2, 2026)

The Netlify bill was almost all **Database compute** (about 176 credits a day, every day including weekends). Functions were about 4 a day. The database sleeps after 5 minutes with no queries, but it never got there:

- **No more 5-minute backup send job.** `effect-dispatcher` ran every 5 minutes from 4 AM to 9 PM and woke the database each time, so it never slept during those hours. It is gone. Each Completed/Cancelled held send now starts its own timer (`held-send-background`) that waits out the undo window and sends. The board still sends at the end of the countdown, on Send now, and when the tab closes. The 6:30 PM run also sweeps anything left over.
- **Idle boards stop polling.** After 15 untouched minutes the board stops checking for changes (it used to keep checking every 5 minutes, all night). Any click, key, scroll or coming back to the tab refreshes right away and starts it again.
- **Driver app** stops its 45 s refresh after 15 minutes with no taps. A tap or reopening the app refreshes it.
- Assign / remove worker webhooks were unchanged by this update: they still went out at 6:30 PM (or on Send now for that job), and Send schedule now still goes right away.

## 8 hour default, fewer Netlify credits, cleaner look (Oct 21, 2026)

- **EOD crew hours** now start at 8 hours for every worker, whatever the job times are. Dispatch can still change any of them. Workers sent home still show the hours picked when they were sent home.
- **Idle boards poll less.** A board left open and untouched for 15 minutes checks for changes every 5 minutes (was every 60 s). Any click, key or scroll refreshes right away. Hidden tabs still never poll.
- **Backup send job** (`effect-dispatcher`) runs every 5 minutes in work hours (was every 2). About 6,100 runs a month instead of 15,300. The board still sends on its own at the end of the countdown, on Send now, and when the tab closes.
- **No deploy for docs only pushes.** `netlify.toml` now has `ignore = "bash scripts/netlify-ignore.sh"`. A push that only changes .md, .txt, test/ or make-blueprints/ files is skipped. Anything else builds as usual, and a manual Trigger deploy always builds.
- **Look.** Rounder cards with soft shadows, Job ID, Client and Value on one line with the address bigger under them, pill crew chips, styled Crew view picker on the same line as the date legend, focus rings, thin scrollbars. Dark mode matches. No behavior changes.

## KPI dashboard feed (1.9)

Adds what the A2Z KPI dashboard needs. Dispatchers see no change.

- **Job day log.** Complete EOD Sheet (and Completed) now saves that day's report date/times, crew and sent-home hours to a new `job_day_log` table before the board clears them. One row per job per day. Days worked since 1.8 are rebuilt from the job log payloads already kept on Make runs.
- **Move run log.** A logistics move's Reset day (driver log) and Complete save the run (date, movement type, container size, driver, vehicles, loads, opportunity) to `move_run_log` before the schedule, driver and vehicles are cleared. Unschedule is not logged.
- **Closed moves keep their history.** Complete/Cancel now also store `closedAt`, `completedAt`, `closedSchedule` (the date/time it was scheduled for), `closedDriverName`, `closedAssetIds` and `closedBy`.
- **`GET /api/metrics-export`** (read only): jobs, moves, move runs, job days, board bookings (who booked what), EOD sheet totals, rosters, worker temperatures and Make run health. Contract job rows also carry `projectConfiguredAt`, `timesFirstLockedAt` and `scheduleSavedAt` (ISO or null; the Project Schedule comes after the first time lock). Job rows also carry `lat`/`lng` when the address has been looked up (each read looks up at most 8 missing ones afterwards) and `clockedIn` when people are on the clock there. Needs header `x-metrics-key`.
- **New env var `METRICS_EXPORT_KEY`** (Functions scope): a long random string (`openssl rand -hex 32`). Put the same value in the KPI dashboard's `DISPATCH_EXPORT_KEY`. Without it the feed answers 503 and nothing else changes.
- Tables are created automatically on the first request after deploy. Tests: `test/metrics-export.test.mjs`.

Read START-HERE.md for deployment and MAKE-SETUP.md for the two Make response changes.

- `npm run build`: validates browser/functions/blueprints/driver app and produces public/index.html and public/driver/.
- `npm test`: mutation and PostgreSQL integration tests.
- Deploy this complete project to the existing Netlify site and database.

Includes the backend, edited dashboard, the read-only Field App for drivers/crew, tests, dependency lockfile, and minimal Make JSON templates. Credentials and production site linkage are not included.

## Don't text, remove confirmation, Pacific time

- **Don't text workers** (+ Assign crew, above Assign selected). Saves the crew on the board (and GHL's schedule fields) only. No Make run goes out: the worker webhook `https://hook.us2.make.com/dk8dm3t7opzdpmemah0gor2wiq3swq5l` is not hit, nor the split day webhook. Send schedule now hides while it's ticked and the button reads **Assign without texting**.
- **Remove worker confirmation.** The x on a crew chip now opens a Remove worker box (Keep is focused; Esc or clicking outside cancels) with **Don't text <name>**. Ticked: the worker comes off the job on the board only and the worker webhook (`remove` run) is not hit.
- **Unschedule** (labor jobs with a crew) has the same **Don't text the crew** box.
- Anything the worker webhook route does in Make besides texting (GHL association, labor status) also doesn't run for a no text assign or removal.
- **Pacific time.** The board uses America/Los_Angeles no matter where the browser is: today, Today / Tomorrow groups, on now, Worker sent home hours, default dates and every shown timestamp. The Project Schedule PDF's Issued date is Pacific too (`BOARD_TIME_ZONE` overrides it, like the dashboard stats). Assignment runs to Make also carry `timeZone: "America/Los_Angeles"`. Make's own time zone (Organization settings) should be Pacific too, since Make schedules the 12 hour reminder text.
- Fix: a 5 second hold no longer gets cancelled when focus moves to the button you're holding (Unschedule in its box couldn't be held because Keep it has focus).

## Worker sent home, job search, Completed tab

- **+ Assign crew picker.** Has a search box (name, phone or temperature; Enter ticks the only match, Esc clears). The worker list is built only when the picker opens, which cut the jobs table from about 16,000 page elements to about 1,300 with 40 jobs and 80 workers; a refresh while it is open keeps the search, Split day, ticks and picks.
- **Split day booking.** In **+ Assign crew**, turn on Split day: each ticked worker (available or already booked) goes on this job and one other job you must pick, with their own times at each, and Make gets one run with both jobs as numbered fields (`jobAddress1`, `jobAddress2`, `workerReportTime1`, `workerReportTime2`, ...) at `https://hook.us2.make.com/pnoqc8i87kix7qiyjkmfek9axgvjh4z6` (override with `SPLIT_DAY_WEBHOOK`), action `split_day_assign`. Every assignment also sends `workerReportTime` / `workerReportEndTime` (custom per worker via **Custom times for a worker**). See MAKE-SETUP.md.
- **Hold to confirm.** **Completed**, **Cancelled** (job rows) and **Unschedule** (in its confirmation box) only act after a 5 second press and hold (Enter or Space held also works). A fill shows progress; letting go early cancels; a quick click shows a hint.
- **Light polling.** Live updates ask only for changes since the last answer (`/api/shared-state?since=` and `/api/logistics-state?since=`), redraw only when something changed, run every 30 s while the board is in use and every 60 s after 3 idle minutes, stop while the tab is hidden, poll moves only while Logistics is open, and only nudge `/api/workflow-effect` while this browser has a Completed/Cancelled waiting. The Admin tab no longer loads all of Logistics (just the driver roster).
- **Unschedule.** A small **Unschedule** button sits next to the status on every scheduled labor job (on logistics moves it is in the row's **More** menu), with an in page confirmation (Keep it / Unschedule; Esc or clicking outside cancels). Labor: clears the times and takes the crew off (one Make `remove` run on the worker webhook with `removedWorkers`, plus `reason: "unscheduled"`), and GHL's schedule fields are cleared like Reset Day. Logistics: clears the time, driver and vehicles (no driver log); an assigned driver gets the usual `remove_driver` run with `reason: "unscheduled"`. Both move to Unscheduled.
- **Button colors.** Project Schedule is solid yellow (dark text); Completed (and Logistics Complete) is solid green.
- **Worker sent home** (top bar, left of Dark Mode). Lists every worker on an open job (on today first, with search). Dispatch picks the worker and the hours worked (half hour steps up to 16; filled in from the job's start time when it started today). The worker is released from that job right away, and the board posts to `https://hook.us2.make.com/mo2wtttzdfhpl4liym6c8uw3pbq6mmth` (override with `WORKER_SENT_HOME_WEBHOOK`). No removal text goes to the worker. The hours are also kept on the job (`sentHome`) and in the Activity log. See MAKE-SETUP.md.
- **Search bar** on Jobs Scheduled: matches address, client, crew, scope, job ID and change order parent. Shows "x of y"; Esc clears it.
- **Completed tab** (after Schedule). Jobs marked Completed or Cancelled on the board now leave Labor Dispatch (and the Jobs Scheduled count) and are listed here, newest first, with search and a filter (All closed, Completed, Cancelled, Still active in GHL). A job GHL still lists as active is flagged and has **Reopen job**, which puts it back on Labor Dispatch. Name, client and value are saved when a job closes so the row still reads right after GHL drops it; jobs closed before this deploy show what the board had.

## Fix: jobs stuck as "closed" (can't add crew or schedule)

- **Cause.** Completed / Cancelled closes the job on the board right away, then asks Make to move the GHL stage. If GHL still lists the job as active afterwards (the Make stage update didn't go through, someone moved it back in GHL, Completed was clicked on the wrong row, or it's a change order, since the Change Order pipeline isn't filtered by stage), the row looked completely normal but every save was refused with "This job is closed. Reopen it explicitly", and there was no way to reopen it.
- **Now** that row shows a grey Completed / Cancelled tag, "Closed on the board by <name> <date>, but GHL still shows it as an active job", and a **Reopen job** button. Crew assign and time editing are hidden until it's reopened, and the error message points to Reopen job.
- **Reopen job** makes it editable again on the board only (GHL already shows it as active). Times and details are kept; the crew stays cleared since it was released when the job closed.
- Completed, Cancelled and Reopened are now recorded on the job (`closedBy`, `closedAt`, `reopenedBy`, `reopenedAt`) and in the Activity log, so the next one can be traced.
- Tests: `test/reopen.test.mjs` (in `npm test`) and the optional browser check `test/closed-job-smoke.cjs`.

## Change orders linked to the parent job

- **Link job as change order** in Edit Job Details. Pick the parent job from the board (jobs for the same client are listed first, then everything else, with search). The job is moved into the Change Order pipeline in GHL (status stays won) and then linked. If GHL refuses the move, nothing is linked and GHL's reason is shown. A job already in the Change Order pipeline just gets linked.
- **Change parent job** and **Unlink** show once a job is linked. Unlinking leaves the job in the Change Order pipeline in GHL.
- **On the board**, the parent job shows a note under its address listing each change order with its value (and Completed or Cancelled once closed); click one to jump to its row. The change order shows its Change Order badge with "for <parent job>".
- No nesting: a change order can't be a parent, and a job with change orders can't become one.
- Stored on the change order's shared record (`parentJobId`, `parentJobName`, `changeOrderName`, `changeOrderLinkedBy`, `changeOrderLinkedAt`) through `/api/shared-state` actions `link_change_order` / `unlink_change_order`. Links and unlinks show in the Activity log.
- **Comebacks.** Book Job > Job Type > **Comeback** books a fix-up visit on a contract job. The server (not Make) finds or creates the GHL contact, creates the opportunity in the Comebacks pipeline (first stage, Scheduled; status won), reads it back and moves it if GHL placed it elsewhere. It lists with contract work and shows a **Comeback** tag under the Job ID. After that, one run goes to `COMEBACK_WEBHOOK` (action `comebackBooked`: `jobId`, `reportDate`, `reportTime`, `reportEndDate`, `reportEndTime`, address, client, crew size); a failed run shows under Admin > Make / GHL problems with Retry, and never undoes the booking. `JOB_ACTION_WEBHOOK` is not called to book a comeback. Netlify env vars: `COMEBACK_PIPELINE_ID` (required; booking is refused with a 503 until set), `COMEBACK_WEBHOOK`, `COMEBACK_STAGE_ID` (optional, otherwise the pipeline's first stage), `COMEBACK_COMPLETED_STAGE_ID` (optional, hides finished comebacks from the board). The GHL token needs contacts write and opportunities write. No Project Schedule is required for a comeback.
- GHL: the stage is the Change Order pipeline's first stage, or `CHANGE_ORDER_STAGE_ID` if set. `CHANGE_ORDER_PIPELINE_ID` still overrides the pipeline. The token's existing opportunity scopes cover it.
- Tests: `test/change-order.test.mjs` (in `npm test`) and the optional browser check `test/change-order-smoke.cjs`.

## What's new in 1.8

- **Complete EOD Sheet also fires the job log webhook** (`vqurtuiu…`, kind `job_log`, override with `JOB_LOG_WEBHOOK`): job details, the day's report/end date and time, and the crew as `assignedWorkers`, captured before the reset. JSON, independent of the EOD sheet call; each is confirmed and retryable on its own. See MAKE-SETUP.md.
- **Fix: empty Complete EOD runs in Make.** The EOD sheet used to post one big JSON body with the ~200 KB workbook inside it as base64 text, and Make logged those runs with no data. It now posts like the Project Schedule does: `multipart/form-data`, the .xlsx as a real binary `file`, every other field as a plain form field. The dashboard and server also refuse to post a blank EOD (no job id or no filled line). **Make change needed, see MAKE-SETUP.md.** `EOD_SHEET_FORMAT=json` in Netlify brings the old JSON body back if you need it temporarily.
- **Signed-in user.** Top left under the logo, like the dialer: name, email and ADMIN / USER. Inside GHL it signs in automatically the same way the Triple Line dialer does (GHL Custom Page encrypted user context, checked with `GHL_APP_SHARED_SECRET`). Outside GHL it asks once ("Who's using the board?") and the browser remembers; Switch user shows only then.
- **Admin page** (new tab to the right of Schedule, admins only). This is the only place laborers are added or removed; the board itself has no add/remove buttons.
  - **Admins:** senior admins see every GHL user with **Enroll** / **Revoke**; other admins see the admin list read-only.
  - **Workers:** **+ Add from GHL** (contact search; Crew and/or Driver; optional Field App sign-in), **On the board** (every crew member and driver, one row per person, with search and **Remove**), **Added from GHL**, and **Removed from the board** with **Restore**. Remove takes the person off the crew and driver pickers and revokes Field App access. GHL and the Make rosters are untouched.
  - **Temperature:** each worker's GHL contact field Temperature (`{{contact.temperature}}`, field id `xOi9gCcAt2UvgA6POHMB`) shows as a colored tag on the board roster, the + Assign crew picker, the driver picker, the Admin Workers list and Field App Access. Read only, through `/api/worker-temperatures`, cached 10 minutes per contact (`WORKER_TEMPERATURE_CACHE_SECONDS`). Workers without a contact id on the roster are matched by phone. The function works in 6 second slices (Netlify cuts functions off at 10 seconds) and the board keeps asking until every worker is filled in. The Admin page Refresh button re-reads it from GHL right away. `GHL_TEMPERATURE_FIELD_ID` overrides the field id. **Admins can change it:** Edit worker on the Admin page has a Temperature dropdown (options read from the GHL field, Hot/Warm/Cold if the token can't read field settings). It saves through `/api/manual-workers` `{ action: "edit", temperature }` in the same contact PUT as name/phone (needs contacts.write), updates the temperature cache by contact id and phone, and is refused for non admins. Roster workers with no contact id are found by phone (`GET /api/manual-workers?phone=`).
  - **Field App Access** moved here from Logistics.
- **Senior admin** (Jesse Pickar; `SENIOR_ADMINS`, formerly `BOOTSTRAP_ADMINS`): always admin, can't be revoked, and the only role that can enroll or revoke admins. Shown as SENIOR ADMIN.
- **Senior admin section** (bottom of the Admin page, senior admins only):
  - **Make / GHL problems:** Make runs that weren't confirmed (EOD, notifications, job stage/details, driver logs) and GHL schedule syncs that failed, with **Retry** (same run and eventId sent again) and **Mark resolved**. Runs from before this deploy can only be marked resolved (their payload wasn't kept).
  - **Settings:** default Assigned User for Book Job (default: whoever is signed in) and an admin PIN (stored hashed; works alongside `DASHBOARD_ADMIN_PIN`).
  - **Activity log:** who enrolled/revoked admins, added/removed/restored workers, enabled/revoked Field App access, retried or resolved problems, and changed settings.
  - **Send history:** every EOD sheet and Project Schedule PDF sent (or failed), grouped by job, searchable. Starts with this deploy; Project Schedules sent earlier show their last send.
- **Edit workers** (admins): **Edit** next to a laborer, a GHL-added worker, or anyone in Field App Access opens first name, last name and phone, loaded fresh from GHL. **Save to GHL** writes them to the GHL contact (phone saved as +1XXXXXXXXXX), then the board follows: GHL-added list, Field App sign-in moves to the new phone, crews on open jobs and drivers on open moves get the new name/phone, and the Make roster cache is cleared so the next load re-reads it. If GHL refuses (e.g. duplicate phone), nothing changes and GHL's reason is shown.
- **Send schedule now** in the crew picker, next to Assign selected: same assignment, but each worker's run to the worker webhook has `action: "rapid_assign"` (plus `rapidAssign: true`) so Make can send the schedule immediately. See MAKE-SETUP.md.
- **Make runs are optimistic.** After a save, notifications / EOD / job stage runs to Make are treated as sent right away. The board waits up to 45 seconds for Make's `{"ok":true}`; only then does it show a toast and list it under Make / GHL problems. A plain "Accepted" reply is named as such (the route is missing its Webhook response). `MAKE_TIMEOUT_MS` changes the server wait.
- Every Make/GHL problem that existed before this deploy is acknowledged once, automatically, so the list starts clean. **Acknowledge** / **Acknowledge all** clear items without sending anything.
- The server enforces all of it: admins for laborers, worker edits and Field App access, senior admins for the admin list and the senior section.
- **Assigned User is required on Book Job** and starts on whoever is signed in. It can be changed per booking; each new booking starts on you again. The server fills in the signed-in user if a booking arrives without one. Make also gets `bookedBy` / `bookedByUserId`.

## What's new in 1.7

- **Project Schedule plans with crew and days together.** Each phase has its own Crew, Work days and Loads boxes; nothing is worked out from building size anymore. Building size, dumpster size and usable capacity are gone from the form, the preview and the PDF. Crew-days = crew x work days.
- Stretching a bar on the Schedule tab changes only its days; the crew stays as set.
- Schedules saved before 1.7 are converted once when read, so their crew, days and loads stay the same.
- The Project Schedule webhook no longer sends `squareFeet`, `dumpsterSize` or `dumpsterUsable`; each phase in `phases` now has `crew`, `workDays`, `loads`, `crewDays`, `fromDay`, `toDay`.

## What's new in 1.6

- **Night work.** A Night work switch on Book Job and Edit Job Details, and a Night tick box next to the end time on the board. With it on, an end time earlier than the start (8:00 PM to 5:00 AM) means the next morning: a blank or same-day end date rolls forward one day on its own, and the sheet shows when the shift ends. An explicit later end date is kept as typed. Without it, an overnight end is refused with a hint to turn Night work on.
- Stored on the job (`nightWork` in shared state; a day reset keeps it) and shown as a NIGHT badge on the board.
- Sent to Make as `nightWork` (true/false) and `shiftType` ("night"/"day") on: **Completed / Cancelled** (job stage webhook, now also with the job's report/end date and time), the **EOD sheet**, create job, edit job details, and worker assignment notifications. No GHL field is needed; map it in Make where you want it.

## What's new in 1.4

- **Project Schedule for Contract (Demo) jobs.** A "Project Schedule" button on every contract job opens the sheet: building SF, dumpster size, schedule mode, and per-phase crew or target days. The four formulas (person-days, work days rounded up, crew worked backward, dumpster loads) run live with a preview of the printed page.
- **Save** stores the schedule on the board (shared with every dispatcher, versioned so two people can't overwrite each other). **Submit** saves it, draws the PDF on the server, and posts it to Make as multipart/form-data: the PDF is binary in field `file`, with flat fields (`jobId`, `jobName`, `startDate`, `plannedFinish`, `totalWorkdays`, `totalLoads`, `crewDays`, `peakCrew`, ...) and JSON strings `phases` and `safety`.
- **Schedule tab.** Lists every contract job; expand one to see its totals, a day-by-day timeline, and the phase table, with Edit and View PDF.
- **Drag the timeline.** On the Schedule tab, drag a bar to move a phase (the layout becomes Custom), drag either end to change its days (the crew is worked backward to fit), and drag the grip to reorder. Arrow keys move a focused bar, Shift+arrows change its length, Alt+Up/Down reorders. **Update PDF** saves the changes and sends a fresh PDF to the same webhook; **Save changes** keeps them without sending. In order / All at once lines everything back up.
- Days-first phases now book exactly the days you set (crew = person-days / days, rounded up). Peak crew counts phases that overlap on the same day.
- **Blank PDF** (`/api/project-schedule?blank=1`) is a fill-by-hand version of the form.
- Webhook: `https://hook.us2.make.com/ym8j30bvydhops1cbq53y4yjypzx7z8k`. Override with the `PROJECT_SCHEDULE_WEBHOOK` env var. A plain "Accepted" response counts as success; a JSON reply with `ok: false` is shown as an error.
- New dependency: `pdf-lib` (pinned). New table: `project_schedules` (created automatically).

## What's new in 1.3

- **Phone-only sign-in for the Field App.** No more access codes to hand out or type. A dispatcher enables a person once (Field App Access panel), and from then on they just enter their phone number.
- **Spanish/English toggle in the Field App.** An EN/ES switch in the top bar translates the sign-in screen and every route/job/stop label. The choice is remembered on that phone.

## What's new in 1.2

- **Multi-stop routes.** A logistics move can now carry an ordered list of stops (address, type, date/time window, notes) instead of just one pickup and one destination. Add stops from the "Book Standalone Container" and "Edit" sheets on the Logistics tab. Older single-address moves keep working unchanged.
- **Field App**: a read-only mobile web app for drivers and crew at `/driver/` (installable to the home screen). Drivers see their assigned route's stops (in order) and can check a stop off as complete; nothing else is editable. Crew members see the labor job they're on and who else is on that crew. Everything else about a job or move (schedule, pricing, client details, assignment) stays dispatcher-only.
- Turn on access for each person from the "Field App Access" panel on the Logistics tab (pulls from the existing Driver and Labor rosters). Give them the `/driver/` link. They sign in with just their phone number, no code to remember.

## Book Job: GHL assigned user

The Book Job sheet has an **Assigned User** selector (live GHL location users via `/api/ghl-users`; the last pick is remembered on that browser). After Make returns the new opportunity ID, `job-action` checks the lead in GHL:

- Contact has no assigned user: it's set to the selected user.
- Contact already has one: left alone.
- Opportunity has no assigned user: set to whoever owns the contact.

This never fails the booking. If GHL rejects it, the job is still created and the dashboard shows a warning. `GHL_API_TOKEN` needs `users.readonly`, `contacts.readonly` and `contacts.write` (plus the opportunity scopes it already has). Optional `DEFAULT_ASSIGNED_USER_ID` is used if no user was picked (e.g. the user list couldn't load).

## Admin page layout and charts

The Admin page is a grid of panels with one shared layout (`dispatch_settings` key `adminLayout`, served by `/api/admin-dashboard`). A senior admin clicks **Customize layout** to drag panels into a new order, drag the bottom-right corner to resize (width snaps to a 12-column grid; double-click the corner for auto height), hide/show panels, and set **Who sees it** per panel: all admins or senior admins only. Settings is always senior only. Any admin can collapse a panel on their own browser.

"Who sees it" is enforced on the server, not just hidden: Problems, Activity log and Send history can be shared read-only with admins (Retry/Acknowledge stay senior only), and limiting Laborers or Field App Access to senior admins also blocks those admin actions (`lib/layout.mjs` `requirePanel`).

Charts (`lib/dashboard-stats.mjs`, board time zone `BOARD_TIME_ZONE`, default America/Los_Angeles): jobs on site per day and crew booked per day (next 14 days), job value by week (last 8 + next 4, by start week), and Make run health (last 14 days). Job value and Make health start as senior only.

## Truck mileage photo to clock in (Dec 22, 2026)

- Drivers clock in once to start the day and clock out once to end it. The Field App shows the day clock and the driver's routes; tool requests and the whole-day worksheet are under **More**. **Mark Done** on a stop opens that stop's worksheet (filled in from the route) with receipt upload; saving it marks the stop. The worksheet goes to Make by itself when the driver clocks out for the day. **Log unscheduled trip** and **Upload receipt** are at the bottom of the main screen. The day is saved on the first route scheduled that day (`driver-route:<moveId>`), so a driver needs a route that day to clock in, and clock runs to Make carry that first route for the whole day.
- Jobs Scheduled > Time Clock shows one row per driver: truck, next stop, stops done, hours and what needs a look. Crew jobs are listed below, one row per job. Sandbox: `node sandbox/time-clock-board-server.mjs`.
- A driver must take a photo of the truck's mileage before **Clock In** shows on a route. The server also refuses a route clock in with no photo, or one over 2 hours old. Crew job clock ins are unchanged.
- Each route clock in needs its own photo. Files are kept in Netlify Blobs (store `truck-mileage`). After 10 days a nightly function (`truck-mileage-archive`, 10:30 UTC) moves them to the store `truck-mileage-archive`. Nothing is deleted.
- Board: **Jobs Scheduled > Time Clock** shows the photo on the driver's shift. **Mileage photos** lists all of them: Last 10 days or Archived, with search and a day filter.
- No new environment variables. The table `truck_mileage_photos` is created on the first request after deploy.
- Test: `test/truck-mileage.test.mjs`, `test/truck-mileage-smoke.cjs` (browser). The local sandbox below includes it.

## Driver worksheet saves the whole day and stays editable (Dec 21, 2026)

- One worksheet per driver per day, covering every route shift. Autosaves to the server as the driver types; survives reloads and new phones.
- Send needs every route of the day clocked out and signed. After sending the driver can edit and tap **Send update** (same `worksheetId`, next `version`, `edited: true`). Details: DRIVER-WORKSHEET-SETUP.md.
- **Log unscheduled trip** adds a drop off that is not on the schedule. It works with no route clock in; the row reaches Make with `unscheduled: true`.
- Local sandbox: `node sandbox/driver-worksheet-server.mjs`, then open http://localhost:8787/driver/ (real worksheet code on PGlite, Make mocked).

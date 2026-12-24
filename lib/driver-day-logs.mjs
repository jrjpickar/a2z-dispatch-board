// Driver day logs: what each driver sent for the day, kept on our server and posted to Slack.
//
// The day itself is a driver_worksheet_days row. sent_log is the copy the driver sent; rows is
// their live draft, which can change afterwards. Receipt files live in Netlify Blobs (store
// "driver-receipts") with one driver_receipts row each. Nothing here is ever deleted.
//
// Slack: one post per driver per day, one threaded reply per trip, receipt files in the same
// thread. An edited log updates those messages in place. Off until both are set in Netlify:
//   SLACK_DRIVER_LOG_CHANNEL   channel ID (C... or G...), not the channel name
//   SLACK_BOT_TOKEN_2          the driver log bot. Scopes: chat:write, files:write. Invite the bot.
// SLACK_BOT_TOKEN is a different bot (job conversations, lib/slack-live.mjs) and is never used here.
import { StateError } from './state.mjs';
import { SlackError, createSlackCaller, slackEscape } from './slack-live.mjs';

const TZ = 'America/Los_Angeles';
const PAGE = 40;
const POST_BUDGET_MS = 40000;
const ACTIONS = { drop_off: 'Drop off', pick_up: 'Pick up', swap: 'Swap' };
const PAYMENTS = { cash: 'cash', check: 'check', card: 'card', account: 'on account', other: 'other' };
const asJson = value => typeof value === 'string' ? JSON.parse(value) : value;
const iso = value => value ? new Date(value).toISOString() : null;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

let storePromise;
export const receiptStore = () => storePromise ||= import('@netlify/blobs')
  .then(({ getStore }) => getStore({ name: 'driver-receipts', consistency: 'strong' }))
  .catch(error => { storePromise = undefined; throw error; });

/* ---------- Receipt files ---------- */
export async function saveReceipt(sql, store, { id, workerKey, day, worksheetId, rowId, fileName, mimeType, bytes }) {
  // The id is a hash of the driver, trip and file, so a retry writes the same file again.
  await store.set(id, new Blob([bytes], { type: mimeType }), { metadata: { mimeType } });
  await sql`insert into driver_receipts (id, worker_key, day, worksheet_id, row_id, file_name, mime_type, size_bytes)
    values (${id}, ${workerKey}, ${day}, ${worksheetId}, ${rowId}, ${fileName}, ${mimeType}, ${bytes.length}) on conflict (id) do nothing`;
}

export async function readReceipt(sql, store, id) {
  const [row] = await sql`select file_name, mime_type from driver_receipts where id = ${id}`;
  const data = row && await store.get(id, { type: 'arrayBuffer' });
  if (!data) throw new StateError('Receipt not found.', 404);
  return { data, mimeType: row.mime_type, fileName: row.file_name };
}

/* ---------- The list on the board (Completed > Driver logs) ---------- */
// Unknown stays null, never 0.
const total = (rows, field) => {
  const known = rows.map(row => row[field]).filter(value => value !== null && value !== undefined && value !== '').map(Number).filter(Number.isFinite);
  return known.length ? Math.round(known.reduce((sum, value) => sum + value, 0) * 100) / 100 : null;
};

function slackView(row, slack) {
  if (!row.sent_at) return null;
  const link = asJson(row.slack)?.link || '';
  if (row.slack_hash && row.slack_hash === row.sent_hash) return { state: 'posted', link };
  if (row.slack_busy) return { state: 'posting', link };
  if (!slack.enabled) return { state: 'off', reason: slack.reason, link };
  return { state: row.slack_error ? 'failed' : 'waiting', reason: row.slack_error || '', link };
}

// money: dump fees, how they were paid, and receipts. Everyone but view-only profiles.
export async function listDriverLogs(sql, slack, { q = '', day = '', show = 'all', offset = 0, money = false } = {}) {
  const words = String(q).trim().toLowerCase().slice(0, 100);
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new StateError('day must be YYYY-MM-DD');
  if (!['all', 'sent', 'unsent'].includes(show)) throw new StateError('Unknown filter.');
  const from = Number.isInteger(offset) && offset > 0 ? Math.min(offset, 1000000) : 0;
  const found = await sql`select d.*, coalesce(d.slack_claimed_at > now() - interval '2 minutes', false) as slack_busy
    from driver_worksheet_days d
    cross join lateral (select case when jsonb_typeof(d.sent_log->'rows') = 'array' then d.sent_log->'rows'
      when jsonb_typeof(d.rows) = 'array' then d.rows else '[]'::jsonb end as list) log
    where (d.sent_at is not null or jsonb_array_length(log.list) > 0)
      and (${show}::text = 'all' or (d.sent_at is not null) = (${show}::text = 'sent'))
      and (${day}::text = '' or d.day = ${day}::text)
      and (${words}::text = '' or strpos(lower(concat_ws(' ', d.driver_name,
        (select string_agg(concat_ws(' ', r->>'address', r->>'customer'), ' ') from jsonb_array_elements(log.list) r))), ${words}::text) > 0)
    order by d.day desc, d.driver_name, d.worker_key limit ${PAGE + 1}::int offset ${from}::int`;
  const page = found.slice(0, PAGE).map(row => ({ ...row, log: asJson(row.sent_log), draft: asJson(row.rows) || [] }));
  const shiftIds = page.flatMap(row => (row.log?.shifts || []).map(shift => shift.id));
  const [photos, files] = await Promise.all([
    shiftIds.length ? sql`select shift_id from truck_mileage_photos where shift_id = any(${shiftIds})` : [],
    money && page.length ? sql`select id, worker_key, day, row_id, mime_type from driver_receipts
      where worker_key = any(${[...new Set(page.map(row => row.worker_key))]}) and day = any(${[...new Set(page.map(row => row.day))]}) order by uploaded_at, id` : []
  ]);
  const hasPhoto = new Set(photos.map(photo => photo.shift_id));
  const logs = page.map(row => {
    const trips = row.log?.rows || row.draft;
    const own = files.filter(file => file.worker_key === row.worker_key && file.day === row.day);
    return {
      worksheetId: row.worksheet_id, day: row.day, driverName: row.driver_name, savedAt: iso(row.saved_at), sentAt: iso(row.sent_at), version: row.sent_count,
      clockInAt: row.log?.clockInAt || null, clockOutAt: row.log?.clockOutAt || null, workedMinutes: row.log?.workedMinutes ?? null,
      mileagePhotos: (row.log?.shifts || []).map(shift => shift.id).filter(id => hasPhoto.has(id)),
      tons: total(trips, 'tons'), receipts: new Set(trips.flatMap(trip => trip.receiptIds || [])).size,
      ...(money ? { dumpFees: total(trips, 'dumpFee') } : {}),
      slack: slackView(row, slack),
      trips: trips.map(trip => ({ action: trip.action || '', address: trip.address || '', customer: trip.customer || '', containerType: trip.containerType || '',
        tons: total([trip], 'tons'), unscheduled: trip.unscheduled === true, receipts: (trip.receiptIds || []).length,
        ...(money ? { dumpFee: total([trip], 'dumpFee'), paymentMethod: trip.paymentMethod || '', checkNumber: trip.checkNumber || '',
          files: own.filter(file => (trip.receiptIds || []).includes(file.id)).map(file => ({ id: file.id, pdf: file.mime_type === 'application/pdf' })) } : {}) }))
    };
  });
  return { logs, money, next: found.length > PAGE ? from + PAGE : null };
}

/* ---------- The Slack messages ---------- */
const time = at => new Date(at).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const hours = minutes => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
const usd = value => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const clean = value => slackEscape(String(value || '').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim());

export function buildSlackPost({ driverName, day, version, sentAt, log }) {
  const rows = log.rows || [];
  const date = new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const tons = total(rows, 'tons'), fees = total(rows, 'dumpFee'), receipts = new Set(rows.flatMap(row => row.receiptIds || [])).size;
  return [
    `:truck: *${clean(driverName) || 'Driver'}* | ${date}`,
    log.clockInAt && log.clockOutAt ? `${time(log.clockInAt)} to ${time(log.clockOutAt)} (${hours(log.workedMinutes || 0)})` : 'No clock in this day',
    [plural(rows.length, 'trip'), tons === null ? '' : `${tons} tons`, fees === null ? '' : `${usd(fees)} dump fees`, plural(receipts, 'receipt')].filter(Boolean).join(' | '),
    version > 1 ? `_Edited ${time(sentAt)}, version ${version}_` : ''
  ].filter(Boolean).join('\n');
}

export function buildSlackTrip(row, number, missing = 0) {
  const receipts = (row.receiptIds || []).length, fee = total([row], 'dumpFee'), tons = total([row], 'tons');
  const paid = [row.paymentMethod === 'check' && row.checkNumber ? '' : PAYMENTS[row.paymentMethod], row.checkNumber ? `check ${clean(row.checkNumber)}` : ''].filter(Boolean);
  return [
    `*${number}. ${[ACTIONS[row.action] || 'Stop', clean(row.containerType)].filter(Boolean).join(', ')}*${row.unscheduled ? ' (unscheduled)' : ''}`,
    [clean(row.address) || 'No address', clean(row.customer)].filter(Boolean).join(' | '),
    [tons === null ? '' : `${tons} tons`, fee === null ? '' : `${usd(fee)} dump fee${paid.length ? ` (${paid.join(', ')})` : ''}`,
      receipts ? plural(receipts, 'receipt') + (missing ? ` (${plural(missing, 'file')} not on our server)` : '') : 'No receipt'].filter(Boolean).join(' | ')
  ].join('\n');
}

export function driverLogSlack(env = process.env, fetchImpl = globalThis.fetch) {
  const channel = String(env.SLACK_DRIVER_LOG_CHANNEL || '').trim();
  const token = String(env.SLACK_BOT_TOKEN_2 || '').trim();
  const reason = !channel ? 'SLACK_DRIVER_LOG_CHANNEL is not set.'
    : !/^[CG][A-Z0-9]{6,}$/.test(channel) ? 'SLACK_DRIVER_LOG_CHANNEL must be a channel ID like C0123ABCD.'
    : !token ? 'SLACK_BOT_TOKEN_2 is not set.' : '';
  const call = createSlackCaller(fetchImpl);
  const send = (method, params, options = {}) => call(token, method, params, { post: true, signal: AbortSignal.timeout(9000), ...options });
  return {
    enabled: !reason, reason, channel, send,
    async upload(threadTs, { bytes, fileName, title }) {
      const ticket = await send('files.getUploadURLExternal', { filename: fileName, length: bytes.byteLength }, { form: true });
      const target = new URL(ticket.upload_url);
      if (target.protocol !== 'https:' || !/(^|\.)slack\.com$/.test(target.hostname)) throw new SlackError('Slack gave an unexpected upload address.', 'server_error');
      const response = await fetchImpl(target.href, { method: 'POST', body: bytes, signal: AbortSignal.timeout(15000) }).catch(() => null);
      if (!response?.ok) throw new SlackError('Slack did not take the receipt file.', 'unavailable');
      await send('files.completeUploadExternal', { files: [{ id: ticket.file_id, title }], channel_id: channel, thread_ts: threadTs });
      return ticket.file_id;
    }
  };
}

const slackProblem = error => {
  if (!(error instanceof SlackError)) return 'Could not post to Slack.';
  if (error.code === 'thread_not_found') return 'The Slack bot is not in the driver log channel. Invite it, then retry.';
  if (error.code === 'missing_scope') return 'The Slack bot needs the chat:write and files:write permissions.';
  return error.message;
};

// Posts, or brings up to date, one driver day. Every message is recorded as soon as Slack takes
// it, so a run that stops half way carries on from there. Never throws: the log is already saved.
export async function postDriverLog({ sql, store, slack, workerKey, day, budgetMs = POST_BUDGET_MS, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  if (!slack.enabled) return { state: 'off' };
  let [row] = await sql`update driver_worksheet_days set slack_claimed_at = now() where worker_key = ${workerKey} and day = ${day}
    and sent_at is not null and slack_hash is distinct from sent_hash
    and (slack_claimed_at is null or slack_claimed_at < now() - interval '2 minutes') returning *`;
  if (!row) return { state: 'skipped' }; // already posted, or another run has it and will pick up the newest version
  const deadline = Date.now() + budgetMs;
  const step = async action => {
    for (;;) {
      if (Date.now() > deadline) throw new SlackError('Slack was too slow. Retry to finish.', 'unavailable');
      try { return await action(); } catch (error) {
        const wait = (error.retryAfterSec || 0) * 1000;
        if (error.code !== 'ratelimited' || Date.now() + wait > deadline) throw error;
        await sleep(wait);
      }
    }
  };
  try {
    for (;;) {
      await postVersion(row);
      const [done] = await sql`update driver_worksheet_days set slack_hash = ${row.sent_hash}, slack_error = null, slack_claimed_at = null
        where worker_key = ${workerKey} and day = ${day} and sent_hash = ${row.sent_hash} returning day`;
      if (done) return { state: 'posted' };
      [row] = await sql`select * from driver_worksheet_days where worker_key = ${workerKey} and day = ${day}`; // edited meanwhile
    }
  } catch (error) {
    console.error('Driver log Slack post failed', error?.slackError || error?.code || error?.message);
    const reason = slackProblem(error);
    await sql`update driver_worksheet_days set slack_error = ${reason}, slack_claimed_at = null where worker_key = ${workerKey} and day = ${day}`;
    return { state: 'failed', reason };
  }

  async function postVersion(current) {
    const log = asJson(current.sent_log) || { rows: asJson(current.rows) || [] };
    let state = asJson(current.slack);
    if (state?.channel !== slack.channel) state = { channel: slack.channel, trips: {}, files: {} };
    const save = () => sql`update driver_worksheet_days set slack = ${sql.json(state)} where worker_key = ${workerKey} and day = ${day}`;
    const say = (text, threadTs) => step(() => slack.send('chat.postMessage', { channel: slack.channel, text, ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false }));
    const change = (ts, text) => step(() => slack.send('chat.update', { channel: slack.channel, ts, text }));
    const gone = error => error.slackError === 'message_not_found';

    const post = buildSlackPost({ driverName: current.driver_name, day, version: current.sent_count, sentAt: current.sent_at, log });
    if (state.ts && state.text !== post) {
      try { await change(state.ts, post); state.text = post; await save(); }
      catch (error) { if (!gone(error)) throw error; state = { channel: slack.channel, trips: {}, files: {} }; } // someone deleted the post: start a new one
    }
    if (!state.ts) {
      state.ts = (await say(post)).ts; state.text = post; await save();
      state.link = await slack.send('chat.getPermalink', { channel: slack.channel, message_ts: state.ts }, { post: false }).then(answer => answer.permalink, () => '');
      await save();
    }

    const ids = log.rows.flatMap(trip => trip.receiptIds || []);
    const files = new Map((ids.length ? await sql`select id, file_name from driver_receipts where worker_key = ${workerKey} and id = any(${ids})` : []).map(file => [file.id, file]));
    for (const [index, trip] of log.rows.entries()) {
      const receipts = trip.receiptIds || [];
      const text = buildSlackTrip(trip, index + 1, receipts.filter(id => !files.has(id)).length);
      const known = state.trips[trip.id];
      if (known && known.text !== text) {
        try { await change(known.ts, text); known.text = text; await save(); }
        catch (error) { if (!gone(error)) throw error; delete state.trips[trip.id]; }
      }
      if (!state.trips[trip.id]) { state.trips[trip.id] = { ts: (await say(text, state.ts)).ts, text }; await save(); }
      for (const [n, id] of receipts.entries()) {
        if (state.files[id] || !files.has(id)) continue;
        const bytes = await store.get(id, { type: 'arrayBuffer' });
        if (!bytes) throw new SlackError('A receipt file is missing on our server.', 'server_error');
        state.files[id] = await step(() => slack.upload(state.ts, { bytes, fileName: files.get(id).file_name, title: `Trip ${index + 1} receipt${receipts.length > 1 ? ` ${n + 1}` : ''}` }));
        await save();
      }
    }
    const removed = 'Trip removed by the driver';
    for (const [id, known] of Object.entries(state.trips)) {
      if (known.text === removed || log.rows.some(trip => trip.id === id)) continue;
      await change(known.ts, removed).catch(error => { if (!gone(error)) throw error; });
      known.text = removed; await save();
    }
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { canUseDriverWorksheet } from '../lib/driver-worksheet.mjs';
import { handleDriverWorksheet } from '../netlify/functions/driver-worksheet.mjs';
import { StateError } from '../lib/state.mjs';

const identity = { driverKey: 'phone:2025550101', name: 'Test Driver', phone: '+12025550101' };
const driver = { name: 'Test Driver', phone: '2025550101' };
const URL = 'https://example.test/api/driver-worksheet';
const shiftId = 'shift-test-route-123';
const shift = { id: shiftId, job_id: 'driver-route:route-1', signed: true, opportunity_id: 'ghl-opportunity-fixture',
  clock_in: { at: '2026-12-09T06:00:00Z' }, clock_out: { at: '2026-12-09T14:00:00Z' } };
const id = randomUUID();
const rowId = randomUUID();
const worksheet = { worksheetId: id, shiftId, rows: [{ id: rowId, containerType: '40 yd',
  action: 'pick_up', tons: '2.5', dumpFee: '56.75', paymentMethod: 'card' }] };

const submit = data => new Request(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
const receipt = bytes => new Request(URL + '?' + new URLSearchParams({ action: 'receipt', worksheetId: id, rowId, shiftId }), { method: 'POST', body: bytes });
function memoryDays() {
  const days = new Map();
  return {
    days,
    loadDay: async (who, day) => days.get(who.driverKey + day) || null,
    saveDay: async (who, day, patch) => {
      const prior = days.get(who.driverKey + day) || {};
      const next = { ...prior, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), saved_at: new Date().toISOString() };
      if (!patch.rows.length && prior.rows?.length) next.rows = prior.rows;
      days.set(who.driverKey + day, next);
      return next;
    }
  };
}
const baseDeps = () => ({ identity: () => identity, shift: async () => shift, dayShifts: async () => [shift], today: () => '2026-12-09',
  authorize: async () => {}, deliver: async () => {}, ...memoryDays() });
const deps = baseDeps();

test('worksheet permission recognizes roster drivers but denies crew and hidden drivers', async () => {
  const roster = (manual, cached, hidden = []) => async ([query]) => query.includes('manual_workers') ? manual : query.includes('roster_cache') ? cached : hidden;
  assert.equal(await canUseDriverWorksheet(roster([], [{ data: { data: { drivers: [driver] } } }]), identity), true);
  assert.equal(await canUseDriverWorksheet(roster([driver], []), identity), true);
  assert.equal(await canUseDriverWorksheet(roster([], []), identity), false);
  assert.equal(await canUseDriverWorksheet(roster([driver], [], [driver]), identity), false);
  assert.equal(await canUseDriverWorksheet(roster([{ ...driver, phone: '2025550102' }], []), identity), false);
});

test('rejects missing sessions, crew and revoked driver access before forwarding', async () => {
  const deliver = () => assert.fail('must not reach Make');
  assert.equal((await handleDriverWorksheet(submit(worksheet), { ...deps, deliver, identity: () => null })).status, 401);
  for (const status of [401, 403]) {
    const authorize = () => { throw new StateError('Denied', status); };
    assert.equal((await handleDriverWorksheet(receipt(Buffer.from('%PDF-fake')), { ...deps, authorize, deliver })).status, status);
  }
});

test('sends a typed worksheet with clock minutes, signed identity and stable event ID', async () => {
  const sent = [];
  const deliver = payload => sent.push(payload);
  for (let i = 0; i < 2; i++) {
    const response = await handleDriverWorksheet(submit({ ...worksheet, driverName: 'Spoofed', opportunityId: 'spoofed' }), { ...baseDeps(), deliver });
    assert.equal(response.status, 200);
  }
  assert.equal(sent[0].driverName, identity.name);
  assert.equal(sent[0].opportunityId, shift.opportunity_id);
  assert.equal(sent[0].workedMinutes, 480);
  assert.equal(sent[0].rows[0].tons, 2.5);
  assert.equal(sent[0].eventId, sent[1].eventId);
  assert.equal(sent[0].date, '2026-12-08');
  assert.equal(sent[0].rows[0].paymentMethod, 'card');
  const withoutMethod = { ...worksheet, rows: [{ ...worksheet.rows[0], paymentMethod: '' }] };
  assert.equal((await handleDriverWorksheet(submit(withoutMethod), deps)).status, 400);
  assert.equal((await handleDriverWorksheet(submit(worksheet), { ...deps, shift: async () => null })).status, 404);
  assert.equal((await handleDriverWorksheet(submit(worksheet), { ...deps, dayShifts: async () => [{ ...shift, clock_out: null }] })).status, 409);
});

test('sends supported receipt bytes with a stable row ID and rejects invalid or oversized files', async () => {
  const bytes = Buffer.from('%PDF-test');
  const sent = [];
  const deliver = payload => sent.push(payload);
  for (let i = 0; i < 2; i++) {
    const response = await handleDriverWorksheet(receipt(bytes), { ...deps, deliver });
    assert.equal(response.status, 200);
  }
  assert.equal(sent[0].file_base64, bytes.toString('base64'));
  assert.equal(sent[0].rowId, rowId);
  assert.equal(sent[0].opportunityId, shift.opportunity_id);
  assert.equal(sent[0].eventId, sent[1].eventId);
  assert.equal((await handleDriverWorksheet(receipt(Buffer.from('not an image')), deps)).status, 415);
  assert.equal((await handleDriverWorksheet(receipt(Buffer.alloc(4 * 1024 * 1024)), deps)).status, 413);
});

test('keeps an unlinked route usable and reports a null opportunityId', async () => {
  const deliver = payload => {
    assert.equal(payload.routeId, 'route-1');
    assert.equal(payload.opportunityId, null);
  };
  const response = await handleDriverWorksheet(submit(worksheet), {
    ...baseDeps(), deliver, dayShifts: async () => [{ ...shift, opportunity_id: null }]
  });
  assert.equal(response.status, 200);
});

const day = '2026-12-08';
const route2 = { ...shift, id: 'shift-test-route-456', job_id: 'driver-route:route-2', opportunity_id: null,
  clock_in: { at: '2026-12-09T15:00:00Z' }, clock_out: { at: '2026-12-09T17:30:00Z' } };
const get = query => new Request(URL + (query ? '?' + new URLSearchParams(query) : ''), { method: 'GET' });

test('the worksheet covers the whole day: every route shift, first clock in to last clock out', async () => {
  const sent = [];
  const d = { ...baseDeps(), dayShifts: async () => [route2, shift], deliver: payload => sent.push(payload) };
  const response = await handleDriverWorksheet(submit({ worksheetId: id, day, rows: worksheet.rows }), d);
  assert.equal(response.status, 200);
  assert.equal(sent[0].clockInAt, shift.clock_in.at);
  assert.equal(sent[0].clockOutAt, route2.clock_out.at);
  assert.equal(sent[0].workedMinutes, 480 + 150);
  assert.deepEqual(sent[0].routeIds, ['route-1', 'route-2']);
  assert.equal(sent[0].shifts.length, 2);
  assert.equal(sent[0].opportunityId, shift.opportunity_id);
  assert.equal(sent[0].version, 1);
  assert.equal(sent[0].edited, false);
  // A route still open, or one not signed, blocks sending.
  for (const bad of [{ ...route2, clock_out: null }, { ...route2, signed: false }]) {
    const blocked = await handleDriverWorksheet(submit({ worksheetId: id, day, rows: worksheet.rows }), { ...d, dayShifts: async () => [shift, bad] });
    assert.equal(blocked.status, 409);
  }
  // Auto-closed (forgotten) shifts are not part of the day.
  const auto = { ...route2, summary: { auto: true } };
  const ok = await handleDriverWorksheet(submit({ worksheetId: id, day, rows: worksheet.rows }), { ...d, dayShifts: async () => [shift, auto] });
  assert.equal(ok.status, 200);
  assert.equal(sent.at(-1).workedMinutes, 480);
});

test('drafts save all day while on the clock and reload with the typed values', async () => {
  const d = { ...baseDeps(), dayShifts: async () => [{ ...shift, clock_out: null, signed: false }], deliver: () => assert.fail('drafts never reach Make') };
  const draft = [{ id: rowId, containerType: '20 yd', tons: '1.', dumpFee: '40', paymentMethod: '', completed: true, receiptIds: [] }];
  const save = await handleDriverWorksheet(submit({ action: 'save', worksheetId: id, day, rows: draft }), d);
  assert.equal(save.status, 200);
  const loaded = await (await handleDriverWorksheet(get({ day }), d)).json();
  assert.equal(loaded.worksheetId, id);
  assert.equal(loaded.rows[0].tons, '1.');
  assert.equal(loaded.rows[0].dumpFee, '40');
  assert.equal(loaded.rows[0].completed, true);
  assert.equal(loaded.open, true);
  assert.equal(loaded.ready, false);
  assert.equal(loaded.sentAt, null);
  // Another phone with a different worksheet ID cannot overwrite the day.
  const other = await handleDriverWorksheet(submit({ action: 'save', worksheetId: randomUUID(), day, rows: draft }), d);
  assert.equal(other.status, 409);
});

test('a sent worksheet stays editable: resending the same content is a retry, an edit is a new version', async () => {
  const sent = [];
  const d = { ...baseDeps(), deliver: payload => sent.push(payload) };
  const send = rows => handleDriverWorksheet(submit({ worksheetId: id, day, rows }), d);
  assert.equal((await send(worksheet.rows)).status, 200);
  assert.equal((await send(worksheet.rows)).status, 200);
  assert.equal(sent[0].eventId, sent[1].eventId);
  assert.equal(sent[1].version, 1);
  let view = await (await handleDriverWorksheet(get({ day }), d)).json();
  assert.ok(view.sentAt);
  assert.equal(view.sentVersion, 1);
  assert.equal(view.rows[0].containerType, '40 yd');
  const edited = [{ ...worksheet.rows[0], tons: '3' }];
  const response = await send(edited);
  assert.equal((await response.json()).version, 2);
  assert.notEqual(sent[2].eventId, sent[0].eventId);
  assert.equal(sent[2].worksheetId, id);
  assert.equal(sent[2].edited, true);
  assert.equal(sent[2].rows[0].tons, 3);
  view = await (await handleDriverWorksheet(get({ day }), d)).json();
  assert.equal(view.sentVersion, 2);
  assert.equal(view.rows[0].tons, '3');
});

test('only the last 7 days can be opened or changed', async () => {
  const d = baseDeps();
  assert.equal((await handleDriverWorksheet(get({ day: '2026-11-30' }), d)).status, 400);
  assert.equal((await handleDriverWorksheet(get({ day: '2026-12-10' }), d)).status, 400);
  assert.equal((await handleDriverWorksheet(get({ day: 'nope' }), d)).status, 400);
  assert.equal((await handleDriverWorksheet(get(), d)).status, 200);
  const old = await handleDriverWorksheet(submit({ worksheetId: id, day: '2026-11-30', rows: worksheet.rows }), d);
  assert.equal(old.status, 409);
});

test('receipts can be attached by day while the driver is still on the clock', async () => {
  const sent = [];
  const d = { ...baseDeps(), dayShifts: async () => [{ ...shift, clock_out: null, signed: false }], deliver: payload => sent.push(payload) };
  const request = new Request(URL + '?' + new URLSearchParams({ action: 'receipt', worksheetId: id, rowId, day }), { method: 'POST', body: Buffer.from('%PDF-x') });
  assert.equal((await handleDriverWorksheet(request, d)).status, 200);
  assert.equal(sent[0].day, day);
  assert.equal(d.days.get(identity.driverKey + day).worksheet_id, id);
  const none = new Request(URL + '?' + new URLSearchParams({ action: 'receipt', worksheetId: id, rowId, day }), { method: 'POST', body: Buffer.from('%PDF-x') });
  assert.equal((await handleDriverWorksheet(none, { ...d, dayShifts: async () => [] })).status, 404);
});

const trip = { id: randomUUID(), unscheduled: true, action: 'drop_off', address: '9 Test Way', containerType: '20 yd' };

test('an unscheduled trip saves, takes a receipt and sends with no route shift', async () => {
  const sent = [];
  const d = { ...baseDeps(), dayShifts: async () => [], deliver: payload => sent.push(payload) };
  const post = body => handleDriverWorksheet(submit({ worksheetId: id, day, ...body }), d);
  const upload = extra => handleDriverWorksheet(new Request(URL + '?' + new URLSearchParams({ action: 'receipt', worksheetId: id, rowId: trip.id, day, ...extra }),
    { method: 'POST', body: Buffer.from('%PDF-x') }), d);
  // Scheduled stops still need a shift.
  assert.equal((await post({ action: 'save', rows: worksheet.rows })).status, 404);
  assert.equal((await post({ rows: worksheet.rows })).status, 404);
  assert.equal((await upload({})).status, 404);

  assert.equal((await post({ action: 'save', rows: [trip] })).status, 200);
  const view = await (await handleDriverWorksheet(get({ day }), d)).json();
  assert.equal(view.rows[0].unscheduled, true);
  assert.equal((await upload({ unscheduled: '1' })).status, 200);
  assert.equal(sent[0].routeId, null);

  assert.equal((await post({ rows: [trip, worksheet.rows[0]] })).status, 409);
  assert.equal((await post({ rows: [{ ...trip, address: ' ' }] })).status, 400);
  assert.equal((await post({ rows: [trip] })).status, 200);
  const payload = sent.at(-1);
  assert.equal(payload.rows[0].unscheduled, true);
  assert.equal(payload.rows[0].action, 'drop_off');
  assert.equal(payload.shiftId, null);
  assert.equal(payload.workedMinutes, null);
  assert.deepEqual(payload.routeIds, []);
  // The trip can be taken off a saved day again.
  assert.equal((await post({ action: 'save', rows: [{ id: rowId }] })).status, 200);
});

test('an unscheduled trip joins the route worksheet and does not skip clock out', async () => {
  const sent = [];
  const rows = [worksheet.rows[0], trip];
  const d = { ...baseDeps(), deliver: payload => sent.push(payload) };
  const open = { ...d, dayShifts: async () => [{ ...shift, clock_out: null, signed: false }] };
  assert.equal((await handleDriverWorksheet(submit({ worksheetId: id, day, rows }), open)).status, 409);
  assert.equal((await handleDriverWorksheet(submit({ worksheetId: id, day, rows }), d)).status, 200);
  assert.equal(sent[0].workedMinutes, 480);
  assert.equal('unscheduled' in sent[0].rows[0], false);
  assert.equal(sent[0].rows[1].unscheduled, true);
});

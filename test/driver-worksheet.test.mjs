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
const deps = { identity: () => identity, shift: async () => shift, authorize: async () => {}, deliver: async () => {} };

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
    const response = await handleDriverWorksheet(submit({ ...worksheet, driverName: 'Spoofed', opportunityId: 'spoofed' }), { ...deps, deliver });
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
  assert.equal((await handleDriverWorksheet(submit(worksheet), { ...deps, shift: async () => ({ ...shift, clock_out: null }) })).status, 409);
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
    ...deps, deliver, shift: async () => ({ ...shift, opportunity_id: null })
  });
  assert.equal(response.status, 200);
});

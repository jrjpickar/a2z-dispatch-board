import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, rowDueAt } from '../lib/daily-dispatch.mjs';
const worker = { contactId: 'w1', workerName: 'Alex Sample', workerPhone: '5550101000' };
const payload = { action: 'remove', removedWorkers: [worker] };
const ledger = [{ worker_key: 'c:w1', report_date: '2027-01-04', contact_id: 'w1' }];
test('custom removal waits for its time while legacy removals remain immediate', () => {
  const custom = { ...payload, removeTextAtMode: 'custom', textAt: '2027-01-03T12:00:00-08:00' };
  const row = { effect_id: 'e1', payload: custom };
  const due = rowDueAt({}, row);
  assert.equal(due, Date.parse(custom.textAt));
  const options = { crew: [], ledger, today: '2027-01-03', date: '2027-01-04', mode: 'removes', eligible: () => false };
  assert.deepEqual(decide([row], options).keep, ['e1']);
  assert.equal(decide([row], { ...options, eligible: () => true }).send.length, 1);
  const legacy = { ...row, payload };
  assert.equal(rowDueAt({}, legacy), null);
  assert.equal(decide([legacy], options).send.length, 1);
});

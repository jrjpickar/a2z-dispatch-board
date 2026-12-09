import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDispatch } from '../lib/create.mjs';

const LABOR = { firstName: 'Ann', lastName: 'Lee', jobAddress: '1 Test St', clientPhone: '+15555555555', paymentTerms: 'net-30', crewSize: 2, reportDate: new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), reportTime: '08:00' };
test('new labor bookings require a value, and confirmation of zero and $10,000+ values', async () => {
  const insertReached = new Error('Reached creation insert');
  const transaction = async strings => {
    if (strings[0].includes('insert into dispatch_creations')) throw insertReached;
    return [];
  };
  transaction.json = value => value;
  const sql = { begin: callback => callback(transaction) };
  const create = (monetaryValue, confirmedOpportunityValue) => createDispatch(sql, 'job', {
    ...LABOR, action: 'create', requestId: crypto.randomUUID(), monetaryValue, confirmedOpportunityValue
  });

  // A blank value is refused outright (only Comebacks may skip it), even when confirmed.
  for (const raw of [undefined, null, '', '  ']) {
    await assert.rejects(create(raw), { status: 400, message: /Enter the job value/ });
    await assert.rejects(create(raw, null), { status: 400 });
  }
  for (const [raw, value] of [[0, 0], ['0', 0], [10000, 10000], [15000, 15000]]) {
    await assert.rejects(create(raw), { status: 428 });
    await assert.rejects(create(raw, 25000), { status: 428 });
    await assert.rejects(create(raw, value), error => error === insertReached);
  }
  for (const value of [0.01, 9999.99]) {
    await assert.rejects(create(value), error => error === insertReached);
  }
  for (const value of [-1, 'invalid', false, []]) {
    await assert.rejects(create(value), { status: 400 });
  }
});

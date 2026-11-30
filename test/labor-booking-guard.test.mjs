import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDispatch, addressKey, reportDateIssue, checkLaborFields } from '../lib/create.mjs';

const soon = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
const LABOR = { firstName: 'Ann', lastName: 'Lee', jobAddress: '123 N Main Street, Irvine', clientPhone: '+15555555555', paymentTerms: 'net-30', crewSize: 2, reportDate: soon, reportTime: '08:00', monetaryValue: 2500 };

test('address key matches loose spellings of the same address', () => {
  assert.equal(addressKey('123 N Main Street, Irvine CA'), addressKey('123 main st'));
  assert.notEqual(addressKey('123 Main St'), addressKey('125 Main St'));
  assert.equal(addressKey(''), '');
});

test('report date issue flags past and far future dates only', () => {
  const now = new Date('2026-11-30T20:00:00Z');
  assert.match(reportDateIssue('2026-11-29', now), /past/);
  assert.equal(reportDateIssue('2026-11-30', now), '');
  assert.equal(reportDateIssue('2027-01-15', now), '');
  assert.match(reportDateIssue('2027-11-30', now), /4 months/);
});

test('required labor fields are enforced on the server', () => {
  assert.doesNotThrow(() => checkLaborFields(LABOR));
  assert.throws(() => checkLaborFields({ ...LABOR, jobAddress: ' ' }), /job address/);
  assert.throws(() => checkLaborFields({ ...LABOR, clientPhone: '555-1234' }), /phone/);
  assert.throws(() => checkLaborFields({ ...LABOR, paymentTerms: '' }), /Payment Terms/);
  assert.throws(() => checkLaborFields({ ...LABOR, crewSize: 0 }), /Crew size/);
  assert.throws(() => checkLaborFields({ ...LABOR, reportTime: '' }), /time/);
});

function mockSql(existing) {
  const insertReached = new Error('Reached creation insert');
  const tx = async strings => {
    if (strings[0].includes('insert into dispatch_creations')) throw insertReached;
    if (strings[0].includes('from job_shared_state')) return existing;
    return [];
  };
  tx.json = v => v;
  return { sql: { begin: cb => cb(tx) }, insertReached };
}
const create = (sql, extra) => createDispatch(sql, 'job', { ...LABOR, action: 'create', requestId: crypto.randomUUID(), ...extra });

test('same address on the same day needs a confirm', async () => {
  const { sql, insertReached } = mockSql([{ job_id: 'abc', address: '123 Main St' }]);
  await assert.rejects(create(sql), e => e.status === 428 && /already booked/.test(e.message));
  await assert.rejects(create(sql, { confirmedDuplicate: true }), e => e === insertReached);
  const other = mockSql([{ job_id: 'abc', address: '900 Elm St' }]);
  await assert.rejects(create(other.sql), e => e === other.insertReached);
});

test('past report date needs a confirm for that exact date', async () => {
  const past = '2020-01-01';
  const { sql, insertReached } = mockSql([]);
  await assert.rejects(create(sql, { reportDate: past }), e => e.status === 428 && /past/.test(e.message));
  await assert.rejects(create(sql, { reportDate: past, confirmedReportDate: soon }), e => e.status === 428);
  await assert.rejects(create(sql, { reportDate: past, confirmedReportDate: past }), e => e === insertReached);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { peekPoll, rememberPoll, invalidatePollCache } from '../lib/poll-cache.mjs';
import { cachedOk, rememberOk, clearAuthCache, dueOnce, resetDebounce } from '../lib/ttl-cache.mjs';
import { touchSeen } from '../lib/field-signins.mjs';

test('poll cache answers only repeat polls with nothing newer', () => {
  invalidatePollCache();
  const t0 = Date.now();
  rememberPoll('jobs', { max: t0 - 10000, serverTime: 'S', extra: [] }, t0);
  assert.equal(peekPoll('jobs', null, t0), null, 'no since: always read');
  assert.equal(peekPoll('jobs', new Date(t0 - 20000), t0), null, 'client behind the newest row: read');
  assert.equal(peekPoll('jobs', new Date(t0 - 5000), t0).serverTime, 'S');
  assert.equal(peekPoll('jobs', new Date(t0 - 5000), t0 + 6000), null, 'expired');
  invalidatePollCache('jobs');
  assert.equal(peekPoll('jobs', new Date(t0 - 5000), t0), null, 'cleared by a save');
});

test('auth cache remembers allowed only and clears', () => {
  clearAuthCache();
  assert.equal(cachedOk('read:u1'), false);
  rememberOk('read:u1');
  assert.equal(cachedOk('read:u1'), true);
  assert.equal(cachedOk('read:u1', Date.now() + 31000), false, 'expires after 30 s');
  clearAuthCache();
  assert.equal(cachedOk('read:u1'), false);
});

test('touchSeen skips the query within 10 minutes', async () => {
  resetDebounce();
  let calls = 0;
  const sql = async () => { calls++; return []; };
  await touchSeen(sql, 'k1'); await touchSeen(sql, 'k1'); await touchSeen(sql, 'k2');
  assert.equal(calls, 2);
  assert.equal(dueOnce('x', 1000, 0), true);
  assert.equal(dueOnce('x', 1000, 500), false);
  assert.equal(dueOnce('x', 1000, 1500), true);
});

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const rows = new Map();
mock.module('@netlify/blobs', { namedExports: { getStore: () => ({
  async setJSON(key, value) { rows.set(key, value); }, async delete(key) { rows.delete(key); },
}) } });
const offline = async () => { throw Object.assign(new Error('Core offline'), { code: 'ECONNREFUSED' }); };
mock.module('postgres', { defaultExport: () => offline });
const { setOpportunityValue } = await import('../lib/ghl.mjs');

test('a Core outage keeps the GHL result and queues the confirmed event', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  Object.assign(process.env, { USE_CORE_STORAGE: 'true', USE_CORE_OPPORTUNITY_EVENTS: 'true', GHL_API_TOKEN: 'fixture', CORE_DB_URL: 'postgres://fixture.invalid/db' });
  const opportunity = { id: 'job-2', monetaryValue: 50, updatedAt: '2026-12-27T01:02:03.000Z' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ opportunity }));
  assert.deepEqual(await setOpportunityValue('job-2', 50), { ok: true, value: 50 });
  assert.deepEqual([...rows.values()], [{ opportunity, operation: 'updated' }]);
});

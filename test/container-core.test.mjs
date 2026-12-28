import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const events = [];
mock.module('../lib/core-store.mjs', { namedExports: {
  mirrorConfirmed: async (...args) => events.push(args), mirrorIfEnabled: async () => null, mirrorOpportunityEvent: async () => null
} });
const { sendWorkflow } = await import('../lib/effects.mjs');

test('container changes send the opportunity GHL returned to Supabase with the right operation', async t => {
  process.env.GHL_API_TOKEN = 'fixture';
  const opportunity = { id: 'container-1', updatedAt: '2026-12-28T00:00:00Z' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ opportunity }));
  for (const [action, operation] of [['complete', 'completed'], ['cancel', 'cancelled'], ['update_job', 'updated']]) {
    await sendWorkflow('container', { action, jobId: opportunity.id, jobAddress: '1 Test St' }, 'e');
    assert.deepEqual(events.pop(), [opportunity, operation, opportunity.id]);
  }
  assert.equal(events.length, 0);
});

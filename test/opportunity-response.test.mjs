import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const writes = [];
mock.module('../lib/core-store.mjs', {
  namedExports: { mirrorOpportunityEvent: async (...args) => writes.push(args) },
});
const { sendWorkflow } = await import('../lib/effects.mjs');

test('Make workflows forward a confirmed opportunity without changing the ACK contract', async t => {
  const opportunity = { id: 'fixture-job-1', pipelineStageId: 'done', status: 'won', updatedAt: '2026-12-01T00:00:00Z' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const payload = { jobId: opportunity.id, action: 'complete' };
  await sendWorkflow('job_stage', payload, 'effect-1');
  assert.deepEqual(writes, []);
  fetch.mock.mockImplementation(async () => Response.json({ ok: false, opportunity }));
  await assert.rejects(sendWorkflow('job_stage', payload, 'effect-2'));
  assert.deepEqual(writes, []);
  fetch.mock.mockImplementation(async () => Response.json({ ok: true, opportunity }));
  assert.deepEqual(await sendWorkflow('job_stage', payload, 'effect-3'), { fileName: '' });
  assert.deepEqual(writes.shift(), [opportunity, 'completed', opportunity.id]);
  await sendWorkflow('job_stage', { ...payload, action: 'cancel' }, 'effect-4');
  assert.deepEqual(writes.shift(), [opportunity, 'cancelled', opportunity.id]);
  await sendWorkflow('job_details', { ...payload, action: 'update_details' }, 'effect-5');
  assert.deepEqual(writes.shift(), [opportunity, 'updated', opportunity.id]);
  assert.equal(writes.length, 0);
});

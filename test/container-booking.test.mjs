import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from '../netlify/functions/db.mjs';
import { createDispatch } from '../lib/create.mjs';
import { saveState } from '../lib/store.mjs';
import { recordEffect, deliverEffect } from '../lib/effect-queue.mjs';
import { CONTAINER_STAGES, PAYMENT_TERMS_FIELD_ID, containerSlackRun } from '../lib/container-booking.mjs';

const pg = new PGlite();
const adapter = engine => {
  const sql = async (strings, ...values) => (await engine.query(strings.reduce((text, part, i) => text + (i ? '$' + i : '') + part, ''), values)).rows;
  sql.json = value => JSON.stringify(value);
  sql.begin = callback => engine.transaction(tx => callback(adapter(tx)));
  return sql;
};
const sql = adapter(pg);
await ensureSchema(sql);
test.after(() => pg.close());
Object.assign(process.env, { GHL_API_TOKEN: 'fixture', SLACK_BOT_TOKEN_3: 'fixture' });
delete process.env.USE_CORE_STORAGE;

const booking = extra => ({ action: 'create', targetType: 'standalone', bookingMode: 'standalone', jobType: 'container', sourceType: 'container',
  requestId: crypto.randomUUID(), firstName: 'Ann', lastName: 'Lee', clientPhone: '(555) 555-0100', jobAddress: '12 "Quoted" St\nUnit 4', paymentTerms: 'net-1',
  reportDate: '2027-01-05', reportTime: '08:00', monetaryValue: 850, containerSize: '40 Yard', equipment: '40 Yard Container', movementType: 'container_drop', ...extra });

let next = 0;
// Fake GHL + Slack. `on` can answer (or throw for) one call first; undefined falls through.
function fake(t, on = () => undefined) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET', body = init.body ? JSON.parse(init.body) : null;
    const call = { host: u.hostname, path: u.pathname, method, body, u };
    calls.push(call);
    const answer = await on(call, calls);
    if (answer) return answer;
    if (u.hostname === 'slack.com') return Response.json({ ok: true, ts: '1700000000.000100' });
    assert.equal(u.hostname, 'services.leadconnectorhq.com', 'nothing else is called, Make included');
    if (u.pathname === '/contacts/search/duplicate') return Response.json({ contact: null });
    if (u.pathname === '/contacts/upsert') return Response.json({ contact: { id: 'newContact123' } });
    if (u.pathname === '/opportunities/search') return Response.json({ opportunities: [] });
    if (method === 'POST') return Response.json({ opportunity: { id: `containerOpp${1000 + ++next}`, ...body } });
    return Response.json({ opportunity: { id: u.pathname.split('/').pop(), ...body } });
  });
  const creates = () => calls.filter(c => c.method === 'POST' && c.path === '/opportunities/');
  return { calls, creates, slack: () => calls.filter(c => c.host === 'slack.com').map(c => c.body) };
}

test('booking creates the contact and opportunity in GHL, seeds the board and posts to Slack once', async t => {
  const f = fake(t), p = booking();
  const first = await createDispatch(sql, 'move', p);
  const again = await createDispatch(sql, 'move', p);
  assert.equal(first.opportunityId, again.opportunityId);
  assert.equal(first.state.moveId, first.opportunityId);
  assert.equal(f.creates().length, 1);
  const made = f.creates()[0].body;
  assert.deepEqual([made.name, made.status, made.pipelineStageId, made.contactId, made.monetaryValue], [p.jobAddress, 'won', CONTAINER_STAGES.booked, 'newContact123', 850]);
  assert.deepEqual(made.customFields, [{ id: PAYMENT_TERMS_FIELD_ID, field_value: 'net-1' }]);
  assert.equal(f.calls.find(c => c.path === '/contacts/upsert').body.customFields[0].field_value, 'Hot');
  const [root, reply] = f.slack();
  assert.equal(f.slack().length, 2);
  assert.equal(root.text, p.jobAddress);
  assert.equal(reply.thread_ts, '1700000000.000100');
  assert.equal(reply.text, '2027-01-05..net-1..container_drop..40 Yard Container..850..40 Yard..08:00');
});

test('an existing client is reused and never rewritten; a blank value is not sent as 0', async t => {
  const f = fake(t, c => c.path === '/contacts/search/duplicate' && Response.json({ contact: { id: 'knownContact1' } }));
  await createDispatch(sql, 'move', booking({ monetaryValue: null }));
  await createDispatch(sql, 'move', booking({ clientContactId: 'pickedContact1', clientPhone: '' }));
  assert.deepEqual(f.creates().map(c => c.body.contactId), ['knownContact1', 'pickedContact1']);
  assert.equal(Object.hasOwn(f.creates()[0].body, 'monetaryValue'), false);
  assert.ok(!f.calls.some(c => c.path === '/contacts/upsert'));
});

test('bad input is refused before GHL is called', async t => {
  const f = fake(t);
  for (const [bad, message] of [[{ clientPhone: '+1' }, /phone/], [{ paymentTerms: '' }, /Payment Terms/], [{ jobAddress: ' ' }, /delivery address/], [{ reportTime: '' }, /time/], [{ monetaryValue: -1 }, /value/]]) {
    await assert.rejects(createDispatch(sql, 'move', booking(bad)), e => e.status === 400 && message.test(e.message));
  }
  assert.equal(f.calls.length, 0);
});

test('a GHL refusal shows its reason, and the same request can be sent again', async t => {
  let refuse = true;
  const f = fake(t, c => refuse && c.method === 'POST' && c.path === '/opportunities/' && Response.json({ message: 'contactId is invalid' }, { status: 400 }));
  const p = booking();
  await assert.rejects(createDispatch(sql, 'move', p), e => e.status === 502 && /contactId is invalid/.test(e.message));
  refuse = false;
  assert.ok((await createDispatch(sql, 'move', p)).opportunityId);
  assert.equal(f.creates().length, 2);
});

test('a create GHL never answered is found in GHL, not booked twice', async t => {
  let visible = false;
  const p = booking({ jobAddress: '9 Timeout Rd' });
  const f = fake(t, c => {
    if (c.method === 'POST' && c.path === '/opportunities/') throw new DOMException('timed out', 'TimeoutError');
    if (c.path === '/opportunities/search') return Response.json({ opportunities: [
      { id: 'olderJob1234', name: '9 Timeout Rd', createdAt: '2026-01-01T00:00:00Z' },
      ...(visible ? [{ id: 'lostContainer1', name: '9 Timeout Rd', createdAt: new Date().toISOString() }] : [])] });
  });
  await assert.rejects(createDispatch(sql, 'move', p), e => e.status === 502 && /checks GHL first/.test(e.message));
  await assert.rejects(createDispatch(sql, 'move', p), e => e.status === 409);
  visible = true;
  assert.equal((await createDispatch(sql, 'move', p)).opportunityId, 'lostContainer1');
  assert.equal(f.creates().length, 1);
  // A second booking of that address must not take over the first one's opportunity.
  await assert.rejects(createDispatch(sql, 'move', booking({ jobAddress: '9 Timeout Rd' })), e => e.status === 502);
});

test('a Slack failure leaves the booking good and shows as its own retryable run', async t => {
  fake(t, c => c.host === 'slack.com' && Response.json({ ok: false, error: 'not_in_channel' }));
  const made = await createDispatch(sql, 'move', booking());
  const [run] = await sql`select status, payload from dispatch_effects where kind = 'container_slack' and payload->>'jobId' = ${made.opportunityId}`;
  assert.equal(run.status, 'uncertain');
});

test('complete, cancel and edit go to GHL; only complete posts to Slack', async t => {
  const f = fake(t);
  const { opportunityId: id, state } = await createDispatch(sql, 'move', booking());
  let version = state.version, slackBefore = f.slack().length;
  const run = async (action, extra = {}) => {
    const requestId = crypto.randomUUID();
    const saved = await saveState(sql, 'move', { ...extra, moveId: id, jobId: id, action, requestId, expectedVersion: version });
    version = saved.state.version;
    const payload = { action, targetType: 'standalone', moveId: id, jobId: id, opportunityId: id, jobAddress: 'New name', ...extra };
    const { effectId } = await recordEffect(sql, { requestId, kind: 'container', payload });
    return deliverEffect(sql, { effect_id: effectId, kind: 'container', payload });
  };
  assert.equal(await run('update_job', { monetaryValue: null, paymentTerms: 'net-45', reportDate: '2027-01-06', reportTime: '09:00' }), true);
  assert.deepEqual(f.calls.at(-1).body, { name: 'New name', customFields: [{ id: PAYMENT_TERMS_FIELD_ID, field_value: 'net-45' }] });
  assert.equal(f.slack().length, slackBefore);
  assert.equal(await run('complete', { equipment: '40 Yard Container', reportDate: '2027-01-05' }), true);
  const put = f.calls.filter(c => c.method === 'PUT').at(-1);
  assert.deepEqual([put.path, put.body], [`/opportunities/${id}`, { pipelineStageId: CONTAINER_STAGES.completed, status: 'won' }]);
  assert.deepEqual(f.slack().slice(slackBefore).map(b => b.text), ['New name', '2027-01-05..40 Yard Container']);
  slackBefore = f.slack().length;
  const cancel = { action: 'cancel', jobId: id, opportunityId: id };
  assert.equal(await deliverEffect(sql, { effect_id: 'x', kind: 'container', payload: cancel }), true);
  assert.deepEqual(f.calls.at(-1).body, { pipelineStageId: CONTAINER_STAGES.cancelled, status: 'lost' });
  assert.equal(f.slack().length, slackBefore);
});

test('an add-on can never change its parent opportunity', async t => {
  const f = fake(t);
  assert.equal(await deliverEffect(sql, { effect_id: 'y', kind: 'container', payload: { action: 'cancel', targetType: 'job_addon', jobId: 'parentJob123' } }), false);
  assert.equal(f.calls.length, 0);
});

test('Slack text cannot mention a channel', async () => {
  const { sendContainerSlack } = await import('../lib/container-booking.mjs');
  const sent = [];
  await sendContainerSlack(containerSlackRun('containerBooked', { jobAddress: '<!channel> 1 St', scopeOfWork: 'a & b' }, 'x'), async (_url, init) => { sent.push(JSON.parse(init.body).text); return Response.json({ ok: true, ts: '1.1' }); });
  assert.deepEqual(sent, ['&lt;!channel&gt; 1 St', 'a &amp; b']);
});

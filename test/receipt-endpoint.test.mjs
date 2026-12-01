import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
const blobs = new Map();
mock.module('@netlify/blobs', { namedExports: { getStore: () => ({
  async set(k, v, o) { blobs.set(k, { data: v, metadata: o?.metadata || {} }); },
  async setJSON(k, v) { blobs.set(k, { json: v }); },
  async get(k) { return blobs.get(k)?.json ?? null; },
  async getMetadata(k) { const b = blobs.get(k); return b ? { metadata: b.metadata } : null; },
  async getWithMetadata(k) { const b = blobs.get(k); return b ? { data: new Uint8Array(b.data).buffer, metadata: b.metadata } : null; }
}) } });
const { default: handler } = await import('../netlify/functions/receipt.mjs');
const post = body => handler(new Request('https://board.test/api/receipt', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://board.test' }, body: JSON.stringify(body) }));
test('upload stores, reads with Gemini, falls back, flags duplicates, serves the file', async () => {
  process.env.GEMINI_API_KEY = 'k'; process.env.CF_ACCOUNT_ID = 'a'; process.env.CF_API_TOKEN = 't';
  let geminiDown = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes('generativelanguage')
    ? (geminiDown ? new Response('{}', { status: 503 }) : Response.json({ candidates: [{ content: { parts: [{ text: '{"vendor":"HD","total":12.5,"type":"materials","summary":"Tape"}' }] } }] }))
    : Response.json({ success: true, result: { response: '{"vendor":"Ace","total":40,"type":"equipment","summary":"Saw"}' } });
  try {
    const data = Buffer.from('fake jpeg bytes').toString('base64');
    let r = await (await post({ jobId: 'job-1', mimeType: 'image/jpeg', data })).json();
    assert.equal(r.extracted, null); assert.equal(r.needsBackup, true); assert.match(r.receiptId, /^rc-[a-f0-9]{32}$/);
    const backup = await (await post({ receiptId: r.receiptId, engine: 'cloudflare' })).json();
    assert.equal(backup.extracted.total, 40); assert.equal(backup.engine, 'cloudflare');
    const again = await (await post({ jobId: 'job-2', mimeType: 'image/jpeg', data })).json();
    assert.equal(again.duplicate.jobId, 'job-1'); assert.equal(again.extracted.total, 40);
    geminiDown = false;
    const fresh = await (await post({ jobId: 'job-1', mimeType: 'image/png', data: Buffer.from('other').toString('base64') })).json();
    assert.equal(fresh.engine, 'gemini'); assert.equal(fresh.extracted.total, 12.5);
    const bad = await post({ jobId: 'job-1', mimeType: 'text/html', data });
    assert.equal(bad.status, 400);
    const toMake = [];
    globalThis.fetch = async (url, init) => { toMake.push({ url: String(url), body: JSON.parse(init.body) }); return new Response('Accepted'); };
    const sent = await (await post({ action: 'send_to_make', receiptId: r.receiptId, jobId: 'job-1', jobName: '123 Main St' })).json();
    assert.equal(sent.ok, true);
    assert.equal(toMake.length, 1); assert.match(toMake[0].url, /hook\.us2\.make\.com\/18ie2t0ygwf7qjkial7glselkmv69o5w/);
    const m = toMake[0].body;
    assert.equal(m.flow, 'receipt_upload'); assert.equal(m.action, undefined); assert.equal(m.opportunityId, 'job-1'); assert.equal(m.opportunity_name, '123 Main St');
    assert.equal(Buffer.from(m.file_base64, 'base64').toString(), 'fake jpeg bytes'); assert.equal(m.vendor, 'Ace'); assert.equal(m.total, 40);
    assert.match(m.fileName, /^Receipt 123 Main St .*Ace\.jpg$/);
    assert.equal((await (await post({ action: 'send_to_make', receiptId: r.receiptId, jobId: 'job-1' })).json()).alreadySent, true);
    assert.equal(toMake.length, 1);
    const file = await handler(new Request(`https://board.test/api/receipt?id=${r.receiptId}`));
    assert.equal(file.headers.get('content-type'), 'image/jpeg'); assert.equal(Buffer.from(await file.arrayBuffer()).toString(), 'fake jpeg bytes');
  } finally { globalThis.fetch = realFetch; }
});

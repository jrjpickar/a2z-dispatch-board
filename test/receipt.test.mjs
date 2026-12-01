import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReceipt, readWithGemini, readWithCloudflare } from '../lib/receipt.mjs';
import { sheetCost, extraCost } from '../lib/job-cost.mjs';
const RID = 'rc-' + 'a'.repeat(32);
const reply = (status, body) => Promise.resolve({ ok: status < 300, status, json: async () => body });

test('normalize cleans any engine answer', () => {
  assert.deepEqual(normalizeReceipt('Sure! {"vendor":"Home Depot","date":"2026-11-30","subtotal":"$1,100.00","tax":"88","total":0,"type":"MATERIALS","summary":"Lumber — 2x4"}'),
    { isReceipt: true, vendor: 'Home Depot', date: '2026-11-30', subtotal: 1100, tax: 88, total: 1188, type: 'materials', summary: 'Lumber 2x4' });
  const bad = normalizeReceipt('no json here');
  assert.equal(bad.total, 0); assert.equal(bad.date, ''); assert.equal(bad.type, 'materials');
  assert.equal(normalizeReceipt({ date: '2026-13-45', total: -5, type: 'fuel' }).date, '');
});
test('Gemini: sends the image and schema, parses the answer', async () => {
  let sent;
  const fetchImpl = (url, init) => { sent = { url, init }; return reply(200, { candidates: [{ content: { parts: [{ text: '{"isReceipt":true,"vendor":"Sunbelt","date":"2026-11-29","total":285,"type":"equipment","summary":"Saw"}' }] } }] }); };
  const out = await readWithGemini({ base64: 'AAA', mimeType: 'image/jpeg' }, { env: { GEMINI_API_KEY: 'k' }, fetchImpl });
  assert.equal(out.total, 285); assert.equal(out.type, 'equipment');
  assert.match(sent.url, /gemini-2\.5-flash:generateContent$/);
  assert.equal(sent.init.headers['x-goog-api-key'], 'k');
  assert.equal(JSON.parse(sent.init.body).generationConfig.responseMimeType, 'application/json');
  await assert.rejects(readWithGemini({ base64: 'A', mimeType: 'image/jpeg' }, { env: {}, fetchImpl }), /GEMINI_API_KEY/);
  await assert.rejects(readWithGemini({ base64: 'A', mimeType: 'image/jpeg' }, { env: { GEMINI_API_KEY: 'k' }, fetchImpl: () => reply(429, { error: { message: 'quota' } }) }), /429: quota/);
});
test('Gemini times out instead of hanging', async () => {
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(readWithGemini({ base64: 'A', mimeType: 'image/jpeg' }, { env: { GEMINI_API_KEY: 'k' }, fetchImpl, timeoutMs: 30 }), /timed out/);
});
test('Cloudflare backup: agrees to the model license once, then reads', async () => {
  const calls = [];
  const fetchImpl = (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    if (body.prompt === 'agree') return reply(200, { success: true });
    if (calls.length === 1) return reply(403, { success: false, errors: [{ message: 'Prior to using this model, you must submit the prompt agree' }] });
    return reply(200, { success: true, result: { response: '{"vendor":"Ace","total":42.5,"type":"materials","summary":"Bits"}' } });
  };
  const out = await readWithCloudflare({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg' }, { env: { CF_ACCOUNT_ID: 'acc', CF_API_TOKEN: 't' }, fetchImpl });
  assert.equal(out.total, 42.5); assert.equal(calls.length, 3); assert.deepEqual(calls[0].image, [1, 2, 3]);
  await assert.rejects(readWithCloudflare({ bytes: new Uint8Array(1), mimeType: 'application/pdf' }, { env: { CF_ACCOUNT_ID: 'a', CF_API_TOKEN: 't' }, fetchImpl }), /photos/);
});
test('receipt ids ride along on cost lines and added costs, junk ids are dropped', () => {
  const c = sheetCost({ materials: [{ description: 'Tape', amount: 10, receiptId: RID }, { description: 'X', amount: 5, receiptId: 'rc-<script>' }] }, []);
  assert.equal(c.materials[0].receiptId, RID); assert.equal(c.materials[1].receiptId, undefined);
  assert.equal(extraCost({ date: '2026-11-30', type: 'materials', amount: 10, receiptId: RID }).receiptId, RID);
});

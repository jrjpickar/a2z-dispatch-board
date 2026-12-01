// Receipt reading for the job cost tally. Gemini reads the receipt first; if
// Gemini fails or times out, the board asks again with engine=cloudflare
// (Cloudflare Workers AI, a vision model run over its REST API). Whatever an
// engine returns is cleaned here and only PREFILLS the form: a person checks
// the amount before it is added to the job, and the image is always kept.
//
// Netlify env vars:
//   GEMINI_API_KEY (required for Gemini), GEMINI_MODEL (default gemini-2.5-flash)
//   CF_ACCOUNT_ID + CF_API_TOKEN (token needs Workers AI Read), CF_VISION_MODEL
//   (default @cf/meta/llama-3.2-11b-vision-instruct)
export const RECEIPT_TYPES = ['equipment', 'materials', 'other'];
const money = v => {
  const n = Number(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n >= 0 && n < 1e7 ? Math.round(n * 100) / 100 : null;
};
const text = (v, max = 120) => String(v ?? '').replace(/[\u0000-\u001F\u007F"\\{}\[\]`<>]/g, ' ').replace(/\s*[\u2014\u2013]\s*/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export const RECEIPT_PROMPT = `You read construction job receipts for a demolition company.
Return JSON only, with these keys:
isReceipt (true if the image is a receipt, invoice or rental contract),
vendor (store or company name),
date (purchase date as YYYY-MM-DD, empty if not shown),
subtotal (number, before tax), tax (number), total (number, the amount paid, including tax),
type ("equipment" for equipment or tool rentals, "materials" for anything bought, "other" for fuel, food or anything else),
summary (under 60 characters: what was rented or bought).
Use numbers without $ or commas. If a value is not on the receipt, use 0 or "".`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    isReceipt: { type: 'BOOLEAN' }, vendor: { type: 'STRING' }, date: { type: 'STRING' },
    subtotal: { type: 'NUMBER' }, tax: { type: 'NUMBER' }, total: { type: 'NUMBER' },
    type: { type: 'STRING', enum: RECEIPT_TYPES }, summary: { type: 'STRING' }
  },
  required: ['isReceipt', 'vendor', 'date', 'total', 'type', 'summary']
};

// Any engine's answer -> the fields the board uses. Never throws.
export function normalizeReceipt(raw) {
  let r = raw;
  if (typeof r === 'string') {
    const m = r.match(/\{[\s\S]*\}/);
    try { r = m ? JSON.parse(m[0]) : {}; } catch { r = {}; }
  }
  if (!r || typeof r !== 'object') r = {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(r.date || '')) && !Number.isNaN(Date.parse(r.date + 'T12:00:00Z')) ? r.date : '';
  const subtotal = money(r.subtotal), tax = money(r.tax);
  let total = money(r.total);
  if (!total && subtotal) total = Math.round((subtotal + (tax || 0)) * 100) / 100;
  const type = RECEIPT_TYPES.includes(String(r.type || '').toLowerCase()) ? String(r.type).toLowerCase() : 'materials';
  return { isReceipt: r.isReceipt !== false, vendor: text(r.vendor, 80), date, subtotal: subtotal || 0, tax: tax || 0, total: total || 0, type, summary: text(r.summary, 80) };
}

async function withTimeout(ms, run) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await run(ctrl.signal); }
  catch (error) { throw new Error(ctrl.signal.aborted ? `timed out after ${ms / 1000}s` : error.message); }
  finally { clearTimeout(timer); }
}

export async function readWithGemini({ base64, mimeType }, { env = process.env, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
  const model = env.GEMINI_MODEL || 'gemini-2.5-flash';
  return withTimeout(timeoutMs, async signal => {
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mimeType, data: base64 } }, { text: RECEIPT_PROMPT }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA }
      })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}${body?.error?.message ? ': ' + String(body.error.message).slice(0, 160) : ''}`);
    const out = body?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    if (!out) throw new Error('Gemini returned no text');
    return normalizeReceipt(out);
  });
}

// Cloudflare Workers AI over REST (no Worker to deploy). Images only, not PDFs.
// Meta's vision model needs a one time license "agree" per account: done here on demand.
export async function readWithCloudflare({ bytes, mimeType }, { env = process.env, fetchImpl = fetch, timeoutMs = 9000 } = {}) {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) throw new Error('CF_ACCOUNT_ID and CF_API_TOKEN are not set');
  if (!/^image\//.test(mimeType)) throw new Error('The backup reader only reads photos, not PDFs');
  const model = env.CF_VISION_MODEL || '@cf/meta/llama-3.2-11b-vision-instruct';
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/ai/run/${model}`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${env.CF_API_TOKEN}` };
  return withTimeout(timeoutMs, async signal => {
    const run = body => fetchImpl(url, { method: 'POST', signal, headers, body: JSON.stringify(body) }).then(async r => ({ ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) }));
    const ask = () => run({ messages: [{ role: 'user', content: RECEIPT_PROMPT }], image: [...bytes], max_tokens: 400, temperature: 0 });
    let res = await ask();
    const err = JSON.stringify(res.body?.errors || '');
    if (!res.ok && /agree/i.test(err)) { await run({ prompt: 'agree' }); res = await ask(); }
    if (!res.ok || res.body?.success === false) throw new Error(`Cloudflare HTTP ${res.status}: ${JSON.stringify(res.body?.errors || '').slice(0, 160)}`);
    const out = res.body?.result?.response;
    if (!out) throw new Error('Cloudflare returned no text');
    return normalizeReceipt(typeof out === 'string' ? out : JSON.stringify(out));
  });
}

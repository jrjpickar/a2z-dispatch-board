// Field App: Mark Done opens that stop's worksheet, unscheduled trips and receipts are on the
// main screen, and receipts reach the (mocked) Make webhook. Local sandbox only.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { spawn } = require('node:child_process');
const path = require('node:path'), assert = require('node:assert/strict');
const PORT = process.env.SMOKE_PORT || '8796', app = `http://localhost:${PORT}`;
(async () => {
  const server = spawn(process.execPath, [path.resolve(__dirname, '../sandbox/driver-worksheet-server.mjs')], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    await new Promise((ok, no) => { server.stdout.once('data', ok); server.once('exit', code => no(new Error('sandbox exited ' + code))); });
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'en-US', serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: 47.61, longitude: -122.33, accuracy: 10 } });
    const page = await phone.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message)); page.setDefaultTimeout(10000);
    await page.addInitScript(() => addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '#sbx{display:none}'; document.head.append(s); }));
    const shot = name => process.env.SHOT_DIR ? page.screenshot({ path: path.join(process.env.SHOT_DIR, name) }) : null;
    const op = body => page.evaluate(b => fetch('/__sandbox/op', { method: 'POST', body: b }), body);
    const made = async flow => (await page.evaluate(() => fetch('/__sandbox/state').then(r => r.json()))).make.filter(m => m.flow === flow);
    const saved = () => page.evaluate(() => fetch('/api/driver-worksheet').then(r => r.json()));
    const settle = async check => { for (let i = 0; i < 40; i++) { const day = await saved(); if (check(day)) return day; await page.waitForTimeout(150); } assert.fail('worksheet was not saved: ' + JSON.stringify((await saved()).rows)); };
    const ready = async () => { await page.locator('#unscheduledBtn:not([disabled])').waitFor(); };
    const jpeg = Buffer.from(await (async () => { await page.goto(app + '/driver/'); return page.evaluate(() => { const c = document.createElement('canvas'); c.width = 3000; c.height = 2000; const x = c.getContext('2d'); x.fillStyle = '#eee'; x.fillRect(0, 0, 3000, 2000); return c.toDataURL('image/jpeg').split(',')[1]; }); })(), 'base64');
    const photo = { name: 'receipt.jpg', mimeType: 'image/jpeg', buffer: jpeg };
    const pdf = { name: 'receipt.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF') };
    const stop = text => page.locator('.stop', { hasText: text });
    const active = page.locator('#tripSlot fieldset.active'), status = active.locator('[role=status]:not([data-completed-stop])');
    const pick = async (click, file) => { const [chooser] = await Promise.all([page.waitForEvent('filechooser'), click()]); await chooser.setFiles(file); };

    // Mark Done opens this stop's worksheet, filled in from the route.
    await op('reset'); await page.reload(); await ready();
    assert.equal(await page.locator('#receiptBtn').isVisible(), true); assert.equal(await page.locator('#moreBox').evaluate(d => d.open), false);
    await stop('Transfer station').locator('.stop-toggle').click();
    assert.equal(await active.locator('[name=address]').inputValue(), 'Transfer station'); assert.equal(await active.locator('[name=customer]').inputValue(), 'Harbor Remodel');
    assert.equal(await page.locator('#tripSlot fieldset:visible').count(), 1, 'only this trip');
    await shot('trip-1-open.png');
    // Cancel: nothing is marked, nothing is left on the worksheet.
    await page.click('#tripCancel'); assert.equal(await stop('Transfer station').evaluate(e => e.classList.contains('done')), false);
    assert.equal(await page.locator('#worksheetRows [name=address]').evaluateAll(els => els.filter(e => e.value).length), 0);
    // Receipt with no signal, then retry. The trip can't be saved with a receipt still waiting.
    await stop('Transfer station').locator('.stop-toggle').click();
    await page.route('**/api/driver-worksheet?action=receipt*', r => r.abort(), { times: 1 });
    await pick(() => active.locator('[data-receipt=photo]').click(), photo);
    await active.locator('[data-receipt=retry]').waitFor(); assert.equal(await page.locator('#tripSave').isDisabled(), true);
    await active.locator('[data-receipt=retry]').click(); await page.waitForFunction(() => /Uploaded/.test(document.querySelector('#tripSlot fieldset.active [role=status]:not([data-completed-stop])').textContent));
    await pick(() => active.locator('[data-receipt=file]').click(), pdf); await page.waitForFunction(() => /2 receipts/.test(document.querySelector('#tripSlot fieldset.active [role=status]:not([data-completed-stop])').textContent));
    await shot('trip-2-receipt.png');
    // A dump fee needs a payment method before the stop is marked.
    await active.locator('[name=tons]').fill('3.2'); await active.locator('[name=dumpFee]').fill('120'); await page.click('#tripSave');
    assert.equal(await page.locator('#tripSheet').isVisible(), true); await active.locator('[name=paymentMethod]').selectOption('card');
    // A failed Mark Done keeps the window and what was typed.
    await page.route('**/api/driver-stop-action', r => r.abort(), { times: 1 });
    await page.click('#tripSave'); await page.waitForFunction(() => document.getElementById('tripErr').textContent); assert.equal(await active.locator('[name=tons]').inputValue(), '3.2');
    await page.click('#tripSave'); await page.locator('#tripSheet').waitFor({ state: 'hidden' });
    await stop('Transfer station').locator('[data-trip-stop]').waitFor(); assert.match(await stop('Transfer station').innerText(), /2 receipts/);
    const receipts = await made('driver_receipt');
    assert.deepEqual(receipts.map(r => r.mimeType).sort(), ['application/pdf', 'image/jpeg'], 'each receipt reaches Make once');
    let day = await settle(d => d.rows.some(x => x.completed && x.receiptIds.length === 2));
    const row = day.rows.find(x => x.receiptIds.length); assert.equal(day.rows.length, 1); assert.deepEqual([row.tons, row.dumpFee, row.paymentMethod], ['3.2', '120', 'card']);
    assert.ok(receipts.every(r => r.rowId === row.id && row.receiptIds.includes(r.receiptId)), 'receipts belong to the row of the stop');

    // After a reload the same stop opens the same row.
    await page.reload(); await ready(); await stop('Transfer station').locator('[data-trip-stop]').click();
    assert.equal(await active.locator('[name=tons]').inputValue(), '3.2'); assert.match(await status.innerText(), /2 receipts/); await page.click('#tripCancel');

    // Unscheduled trip, from the main screen.
    await page.click('#unscheduledBtn'); await page.click('#tripSave'); assert.equal(await page.locator('#tripSheet').isVisible(), true, 'address is required');
    await active.locator('[name=address]').fill('55 Extra Way');
    await pick(() => active.locator('[data-receipt=photo]').click(), photo); await page.waitForFunction(() => /Uploaded/.test(document.querySelector('#tripSlot fieldset.active [role=status]:not([data-completed-stop])').textContent));
    await page.click('#tripSave'); await page.locator('.trip-item', { hasText: '55 Extra Way' }).waitFor();
    await page.locator('#tripBox').scrollIntoViewIfNeeded(); await shot('trip-3-bottom.png');
    // Upload receipt asks for the trip, then opens the picker.
    await page.click('#receiptBtn'); await shot('trip-4-pick.png');
    await pick(() => page.locator('[data-pick]', { hasText: '88 Pine Ave' }).click(), pdf);
    await page.waitForFunction(() => /Uploaded/.test(document.querySelector('#tripSlot fieldset.active [role=status]:not([data-completed-stop])').textContent));
    assert.equal(await page.locator('#tripSave').innerText(), 'Save trip'); await page.click('#tripSave');
    assert.equal(await stop('88 Pine Ave').evaluate(e => e.classList.contains('done')), false, 'a receipt alone does not mark the stop');
    day = await settle(d => d.rows.length === 3 && d.rows.every(x => x.completed)); assert.equal((await made('driver_receipt')).length, 4);

    // Clocked out: the worksheet goes to Make by itself, with every trip.
    await op('clockOut'); await page.reload(); await ready(); await page.click('#moreLabel'); await page.locator('#driverWorksheet > summary').click();
    assert.equal(await page.locator('#worksheetRows > fieldset:visible').count(), 3); 
    await page.waitForFunction(() => /Worksheet sent/.test(document.getElementById('dayCard').innerText)); const sent = await made('driver_worksheet'); assert.equal(sent.length, 1); assert.equal(sent[0].rows.length, 3);

    // Not clocked in: the stop is still marked. An unscheduled trip and its receipt still work.
    await op('noRoutes'); await page.reload(); await ready();
    await stop('88 Pine Ave').locator('.stop-toggle').click(); await page.locator('.stop.done').waitFor(); assert.equal(await page.locator('#tripSheet').isVisible(), false);
    await page.click('#receiptBtn'); assert.equal(await page.locator('.trip-pick button').count(), 1);
    await pick(() => page.locator('.trip-pick button').click(), photo);
    await page.waitForFunction(() => /Uploaded/.test(document.querySelector('#tripSlot fieldset.active [role=status]:not([data-completed-stop])').textContent));
    assert.equal((await made('driver_receipt'))[0].shiftId, null);
    // A trip still being typed is never sent, even after a reload. Saving it sends it.
    await page.waitForTimeout(1500); await page.reload(); await ready(); await page.waitForTimeout(500); assert.equal((await made('driver_worksheet')).length, 0);
    await page.locator('[data-trip-row]').click(); await active.locator('[name=address]').fill('7 Solo Rd'); await page.click('#tripSave');
    await page.waitForFunction(() => /Worksheet sent/.test(document.getElementById('dayCard').innerText)); assert.equal((await made('driver_worksheet'))[0].workedMinutes, null);
    // A past day still due (phone was off) is sent from what the server saved, then forgotten.
    const posts = []; const past = '2020-01-02';
    await page.route('**/api/driver-worksheet**', r => {
      const u = new URL(r.request().url()), post = r.request().method() === 'POST', b = post ? r.request().postData() : '';
      if (u.searchParams.get('day') === past) return r.fulfill({ json: { day: past, worksheetId: 'w', rows: [{ id: 'x', address: '1 Old St' }, { id: 'y' }] } });
      if (post && b.includes(past)) { posts.push(JSON.parse(b)); return r.fulfill({ json: { ok: true, version: 1, sentAt: new Date().toISOString() } }); }
      return r.continue();
    });
    await page.evaluate(d => localStorage.setItem('a2zWorksheetDue', d + '|Sandbox Driver'), past); await page.reload();
    await page.waitForFunction(() => !localStorage.getItem('a2zWorksheetDue')); assert.equal(posts.length, 1); assert.deepEqual(posts[0].rows.map(x => x.id), ['x']);
    assert.deepEqual(errors, []);
    console.log('Driver trip smoke passed');
  } finally { await browser?.close(); server.kill(); }
})().catch(e => { console.error(e); process.exitCode = 1; });

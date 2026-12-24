// The whole path on real screens: a driver logs a trip with a receipt and ends the day, Slack (made
// up) gets a post and thread, and the board shows the log under Completed. Local sandbox only.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { spawn } = require('node:child_process');
const path = require('node:path'), assert = require('node:assert/strict');
const PORT = process.env.SMOKE_PORT || '8798', app = `http://localhost:${PORT}`;
(async () => {
  const server = spawn(process.execPath, [path.resolve(__dirname, '../sandbox/driver-worksheet-server.mjs')], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    await new Promise((ok, no) => { server.stdout.once('data', ok); server.once('exit', code => no(new Error('sandbox exited ' + code))); });
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const errors = [], shot = (page, name) => process.env.SHOT_DIR ? page.screenshot({ path: path.join(process.env.SHOT_DIR, name) }) : null;
    const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'en-US', serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: 47.61, longitude: -122.33 } })).newPage();
    const desk = await (await browser.newContext({ viewport: { width: 1300, height: 900 } })).newPage();
    for (const page of [phone, desk]) { page.on('pageerror', e => errors.push(e.message)); page.setDefaultTimeout(10000); }
    await phone.addInitScript(() => addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '#sbx{display:none}'; document.head.append(s); }));
    const op = body => phone.evaluate(b => fetch('/__sandbox/op', { method: 'POST', body: b }), body);
    const channel = () => phone.evaluate(() => fetch('/__sandbox/slack').then(r => r.json()));
    const until = async check => { for (let i = 0; i < 60; i++) { const v = await check(); if (v) return v; await phone.waitForTimeout(150); } assert.fail('timed out: ' + check); };

    // Driver: one trip with a receipt, then the day ends and the log goes by itself.
    await phone.goto(app + '/driver/'); await phone.locator('#unscheduledBtn:not([disabled])').waitFor();
    assert.equal((await channel()).length, 3, 'sample posts');
    await phone.locator('.stop', { hasText: 'Transfer station' }).locator('.stop-toggle').click();
    const trip = phone.locator('#tripSlot fieldset.active'), jpeg = Buffer.from(await phone.evaluate(() => { const c = document.createElement('canvas'); c.width = 300; c.height = 200; c.getContext('2d').fillRect(0, 0, 300, 200); return c.toDataURL('image/jpeg').split(',')[1]; }), 'base64');
    const [chooser] = await Promise.all([phone.waitForEvent('filechooser'), trip.locator('[data-receipt=photo]').click()]); await chooser.setFiles({ name: 'r.jpg', mimeType: 'image/jpeg', buffer: jpeg });
    await phone.waitForFunction(() => /Uploaded/.test(document.querySelector('#tripSlot fieldset.active [role=status]:not([data-completed-stop])').textContent));
    await trip.locator('[name=tons]').fill('3.2'); await trip.locator('[name=dumpFee]').fill('120'); await trip.locator('[name=paymentMethod]').selectOption('card');
    await phone.click('#tripSave'); await phone.locator('#tripSheet').waitFor({ state: 'hidden' });

    // Board: a draft is listed as not sent, and Slack has nothing.
    await desk.goto(app + '/board/'); const mine = desk.locator('.dl-log', { hasText: 'Sandbox Driver' });
    await mine.waitFor(); assert.match(await mine.innerText(), /Not sent yet/); assert.equal((await channel()).length, 3);
    assert.equal(await desk.locator('.dl-log').count(), 4);

    // Slack is down when the driver sends: the driver is not held up, the board says so, Retry posts it.
    await op('slackDown'); await op('clockOut'); await phone.reload();
    await phone.evaluate(async () => { const day = await (await fetch('/api/driver-worksheet')).json(); const r = await fetch('/api/driver-worksheet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ worksheetId: day.worksheetId, day: day.day, rows: day.rows }) }); if (!r.ok) throw new Error(await r.text()); });
    await until(async () => { await desk.selectOption('#dlShow', 'sent'); await desk.locator('#dlShow').dispatchEvent('change'); await desk.waitForTimeout(200); return /Slack failed/.test(await desk.locator('#dlList').innerText()); });
    await mine.locator('summary').click(); await shot(desk, 'logs-1-slack-failed.png');
    await op('slackUp'); await mine.locator('[data-dl-slack]').click(); await mine.locator('.dl-tag', { hasText: 'In Slack' }).waitFor();
    const post = (await channel()).at(-1);
    assert.match(post.text, /Sandbox Driver/); assert.match(post.text, /1 trip \| 3\.2 tons \| \$120\.00 dump fees \| 1 receipt/);
    assert.equal(post.replies.length, 2); assert.equal(post.replies[1].files.length, 1);

    // Board: the log, the receipt picture, search, and back to jobs.
    assert.equal(await mine.locator('details, .dl-body').first().isVisible(), true, 'stays open after Retry');
    await desk.waitForFunction(() => [...document.querySelectorAll('.dl-log[open] .dl-files img')].some(i => i.complete && i.naturalWidth));
    assert.match(await mine.innerText(), /\$120\.00/); await shot(desk, 'logs-2-board.png');
    await desk.fill('#dlSearch', 'dock'); await until(async () => await desk.locator('.dl-log').count() === 1);
    await desk.fill('#dlSearch', 'zzz'); await until(async () => /No driver logs match/.test(await desk.locator('#dlMsg').innerText()));
    await desk.click('[data-completed-show=jobs]'); assert.equal(await desk.locator('#completedTable').isVisible(), true); assert.equal(await desk.locator('#completedLogs').isVisible(), false);
    await desk.click('[data-completed-show=logs]'); await desk.fill('#dlSearch', ''); await until(async () => await desk.locator('.dl-log').count() === 4);
    await desk.setViewportSize({ width: 390, height: 844 }); await desk.locator('.dl-log').nth(1).locator('summary').click(); await shot(desk, 'logs-3-narrow.png');
    assert.equal(await desk.evaluate(() => { const list = document.getElementById('completedLogs'); return list.scrollWidth <= list.clientWidth + 1; }), true, 'no sideways scroll');

    await desk.setViewportSize({ width: 1300, height: 900 }); await desk.goto(app + '/slack/'); await desk.locator('.f img:visible').first().waitFor(); await shot(desk, 'logs-4-slack.png');
    assert.deepEqual(errors, []);
    console.log('driver day logs smoke passed');
  } finally { await browser?.close(); server.kill(); }
})().catch(error => { console.error(error); process.exit(1); });

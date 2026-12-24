// Drivers clock in and out once a day. Field App (day card, routes only) and the board's
// Time Clock (one row per driver), each on its local sandbox. Never contacts production services.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { spawn } = require('node:child_process');
const path = require('node:path'), assert = require('node:assert/strict');
const start = async (file, PORT) => {
  const server = spawn(process.execPath, [path.resolve(__dirname, '../sandbox/' + file)], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, no) => { server.stdout.once('data', ok); server.once('exit', code => no(new Error(file + ' exited ' + code))); });
  return server;
};
const shot = (page, name) => process.env.SHOT_DIR ? page.screenshot({ path: path.join(process.env.SHOT_DIR, name) }) : null;
(async () => {
  const servers = []; let browser;
  try {
    servers.push(await start('driver-worksheet-server.mjs', '8794'), await start('time-clock-board-server.mjs', '8795'));
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const errors = [];

    // ----- Field App -----
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'en-US', serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: 47.61, longitude: -122.33, accuracy: 10 } });
    const page = await phone.newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '#sbx{display:none}'; document.head.append(s); }));
    const op = async body => { await page.evaluate(b => fetch('/__sandbox/op', { method: 'POST', body: b }), body); await page.reload(); await page.locator('#dayCard').waitFor(); };
    await page.goto('http://localhost:8794/driver/'); await page.locator('#dayCard').waitFor();
    await op('noRoutes');
    assert.match(await page.locator('#dayCard').innerText(), /Not started/i);
    assert.equal(await page.locator('.route-card').count(), 2);
    assert.equal(await page.locator('.route-card [data-clock]').count(), 0, 'no clock on a route');
    for (const id of ['requestBtn', 'driverWorksheet']) assert.equal(await page.locator('#' + id).isVisible(), false, id + ' is not on the main screen');
    await shot(page, 'phone-1-start.png');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-clock=mileage]')]);
    const png = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 400; c.height = 300; c.getContext('2d').fillRect(0, 0, 400, 300); return c.toDataURL('image/png').split(',')[1]; });
    await chooser.setFiles({ name: 'odometer.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await page.click('[data-clock=in]'); await page.locator('[data-clock=out]').waitFor();
    assert.equal(await page.locator('[data-clock=out]').count(), 1, 'one Clock Out for the day');
    assert.match(await page.locator('#dayCard').innerText(), /Day started at/);
    // Finishing stops never touches the clock.
    await page.locator('[data-action=toggle]').first().click(); await page.click('#tripSave'); await page.locator('.stop.done').waitFor();
    assert.equal(await page.locator('[data-clock=out]').count(), 1);
    await shot(page, 'phone-2-on.png');
    // Clock Out asks for the sign off, once.
    await page.click('[data-clock=out]'); await page.locator('#sumForm').waitFor();
    await page.fill('#sumWork', 'Finished both routes'); await page.check('#sumCert'); await page.check('#sumConsent');
    await page.locator('#sigPad').scrollIntoViewIfNeeded(); const box = await page.locator('#sigPad').boundingBox();
    await page.mouse.move(box.x + 20, box.y + 40); await page.mouse.down(); await page.mouse.move(box.x + 160, box.y + 90, { steps: 6 }); await page.mouse.up();
    // Make is down for the first try: the driver sees it, and one tap sends the worksheet.
    const sheets = async () => (await page.evaluate(() => fetch('/__sandbox/state').then(r => r.json()))).make.filter(m => m.flow === 'driver_worksheet');
    assert.equal((await sheets()).length, 0, 'nothing is sent while on the clock');
    let down = true;
    await page.route('**/api/driver-worksheet', r => down && r.request().method() === 'POST' && !/"action":"save"/.test(r.request().postData() || '') ? r.fulfill({ status: 502, json: { error: 'Make did not confirm delivery. Please retry.' } }) : r.continue());
    await page.click('#sumForm [type=submit]'); await page.waitForFunction(() => /Day ended/.test(document.getElementById('dayCard').innerText));
    assert.equal(await page.locator('#dayCard .clock-btn').count(), 0, 'no big Clock In after the day ended');
    await page.waitForFunction(() => /not sent/i.test(document.getElementById('dayCard').innerText)); assert.equal((await sheets()).length, 0);
    down = false; await page.click('[data-clock=send]');
    await page.waitForFunction(() => /Worksheet sent/.test(document.getElementById('dayCard').innerText));
    let sent = await sheets(); assert.equal(sent.length, 1, 'sent once'); assert.equal(sent[0].version, 1); assert.equal(sent[0].rows.length, 1);
    // Nothing changed: a reload sends nothing. A trip saved after that sends the update by itself.
    await page.reload(); await page.waitForFunction(() => /Worksheet sent/.test(document.getElementById('dayCard').innerText)); await page.waitForTimeout(500); assert.equal((await sheets()).length, 1);
    await page.locator('[data-trip-stop]').first().click(); await page.locator('#tripSlot fieldset.active [name=tons]').fill('2.5'); await page.click('#tripSave');
    for (let i = 0; i < 40 && (sent = await sheets()).length < 2; i++) await page.waitForTimeout(150);
    assert.equal(sent.length, 2); assert.equal(sent[0].version, 2); assert.equal(sent[0].rows[0].tons, 2.5);
    await shot(page, 'phone-3-ended.png');
    await page.click('#moreLabel'); assert.equal(await page.locator('#driverWorksheet').isVisible(), true, 'worksheet is under More');
    // Someone who is not a driver keeps the crew screen: request button on top, no day card.
    await page.route('**/api/driver-moves', r => r.fulfill({ json: { routes: [], jobs: [], canLogWorksheet: false } }));
    await page.reload(); await page.locator('#requestBtn').waitFor(); await page.locator('.empty-state').waitFor();
    assert.equal(await page.locator('#dayCard').count(), 0); assert.equal(await page.locator('#moreBox').isVisible(), false);

    // ----- Board -----
    const board = await browser.newPage({ viewport: { width: 1024, height: 900 }, timezoneId: 'America/Los_Angeles' }); board.on('pageerror', e => errors.push(e.message));
    await board.goto('http://localhost:8795/'); await board.locator('.tc-driver').first().waitFor();
    assert.equal(await board.locator('.tc-driver').count(), 3, 'one row per driver');
    assert.equal(await board.locator('[data-tc-job]').count(), 4, 'and one crew job');
    const one = board.locator('.tc-driver', { hasText: 'Sample Driver One' });
    const line = await one.locator('summary').innerText();
    for (const want of [/Truck 7/, /Next: Swap, 88 Pine Ave/, /3 of 6 stops/, /On the clock/]) assert.match(line, want);
    assert.doesNotMatch(await board.locator('#tcJobs').innerText(), /away/i, 'no distance from a route address on a driver');
    assert.match(await board.locator('.tc-driver', { hasText: 'Driver Two' }).locator('summary').innerText(), /No update since/);
    await shot(board, 'board-1-rows.png');
    await one.locator('summary').click(); assert.equal(await one.locator('.tc-routes').count(), 1); assert.equal(await one.locator('.tc-route').count(), 4, 'three routes and the worksheet, once');
    assert.ok(await one.evaluate(el => el.scrollWidth <= el.clientWidth), 'no sideways scroll');
    await one.scrollIntoViewIfNeeded(); await shot(board, 'board-2-open.png');
    await board.fill('#jobSearch', 'lakeview'); assert.equal(await board.locator('[data-tc-job]').count(), 1, 'search finds a driver by stop');
    assert.deepEqual(errors, []);
    console.log('Driver day clock smoke passed');
  } finally { await browser?.close(); servers.forEach(s => s.kill()); }
})().catch(e => { console.error(e); process.exitCode = 1; });

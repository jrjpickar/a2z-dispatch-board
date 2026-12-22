// Mileage photo: Field App clock in (against the local sandbox server) and the board's
// Time Clock photos (intercepted APIs). Never contacts production services.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const PORT = process.env.SMOKE_PORT || '8793', app = `http://localhost:${PORT}`;
const shot = (page, name) => process.env.SHOT_DIR ? page.screenshot({ path: path.join(process.env.SHOT_DIR, name) }) : null;
(async () => {
  const server = spawn(process.execPath, [path.resolve(__dirname, '../sandbox/driver-worksheet-server.mjs')], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    await new Promise((ok, no) => { server.stdout.once('data', ok); server.once('exit', code => no(new Error('sandbox exited ' + code))); });
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const errors = [];

    // ----- Field App -----
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: 47.61, longitude: -122.33, accuracy: 10 } });
    const page = await phone.newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.goto(app + '/driver/');
    await page.evaluate(() => fetch('/__sandbox/op', { method: 'POST', body: 'noRoutes' }));
    await page.reload();
    await page.addStyleTag({ content: '#sbx{display:none}' });
    const picture = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 3000; c.height = 2000; const x = c.getContext('2d'); x.fillStyle = '#123'; x.fillRect(0, 0, 3000, 2000); x.fillStyle = '#fff'; x.font = '400px monospace'; x.fillText('128,406', 500, 1100); return c.toDataURL('image/jpeg').split(',')[1]; });
    const file = { name: 'odometer.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(picture, 'base64') };
    const route = 'driver-route:sbx-route-1', take = page.locator(`[data-clock=mileage][data-job="${route}"]`), clockIn = page.locator(`[data-clock=in][data-job="${route}"]`);
    await take.waitFor(); assert.equal(await page.locator('[data-clock=in]').count(), 0, 'no Clock In button before a photo');
    await shot(page, 'driver-1-photo.png');
    const pick = async button => { const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]); await chooser.setFiles(file); };
    await pick(take); await clockIn.waitFor(); await page.waitForFunction(() => document.querySelector('.clock-photo img')?.naturalWidth === 1600);
    await shot(page, 'driver-2-ready.png');
    // No signal while the photo is sent: the photo stays, and a second tap finishes the clock in.
    await page.route('**/api/truck-mileage?*', r => r.abort(), { times: 1 });
    await clockIn.click(); await page.locator('.clock-msg.bad').waitFor(); assert.equal(await page.locator('.clock-photo img').count(), 1);
    // The server says the photo is too old: the app asks for a new one.
    await page.route('**/api/field-clock', r => r.fulfill({ status: 422, json: { error: 'x', code: 'mileage_photo_required' } }), { times: 1 });
    await clockIn.click(); await take.waitFor(); assert.match(await page.locator('.clock-msg.bad').innerText(), /new photo/);
    await pick(take); await clockIn.click();
    await page.locator(`[data-clock=out][data-job="${route}"]`).waitFor();
    assert.equal(await page.locator('.clock-photo').count(), 0);
    await shot(page, 'driver-3-in.png');
    const saved = await page.evaluate(() => fetch('/api/truck-mileage?view=recent').then(r => r.json()));
    const mine = saved.photos.filter(p => p.clockedIn); assert.equal(mine.length, 1);
    const stored = Buffer.from(await page.evaluate(id => fetch('/api/truck-mileage?photo=' + id).then(r => r.arrayBuffer()).then(b => [...new Uint8Array(b)]), mine[0].id));
    assert.ok(stored.length > 5000 && stored.length < 1024 * 1024, 'photo is made smaller before upload');

    // ----- Board -----
    const board = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Los_Angeles' }); board.on('pageerror', e => errors.push(e.message));
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date()), at = new Date(Date.now() - 60000).toISOString();
    const shift = (id, jobId, extra) => ({ id, revision: id, workerKey: id, workerName: 'Driver ' + id, workerPhone: '', jobId, jobAddress: '1 Test St', clientName: 'Test', clockIn: { at, lat: 33, lng: -117, status: 'onsite', dist: 50 }, clockOut: null, last: null, trail: [], summary: null, ...extra });
    const photo = (id, archived) => ({ id, driverName: '<b>' + id, at, archived, clockedIn: true, jobAddress: '9 Dock St', clientName: 'Harbor' });
    const asked = [];
    await board.route('**/*', r => {
      const u = new URL(r.request().url()), reply = data => r.fulfill({ json: data });
      if (u.hostname !== 'a2z.test') return r.fulfill({ body: '' });
      if (u.pathname === '/') return r.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8') });
      if (u.pathname === '/api/session') return reply({ signedIn: true, user: { id: 'test', name: 'Test User' }, isAdmin: true, isSenior: false, isViewer: false, via: 'pin' });
      if (u.pathname === '/api/dashboard-data') return reply({ jobs: [], sharedState: [] });
      if (u.pathname === '/api/shared-state') return reply({ sharedState: [], pendingSync: [] });
      if (u.pathname === '/api/roster') return reply([]);
      if (u.pathname === '/api/logistics-data') return reply({ moves: [] });
      if (u.pathname === '/api/manual-workers') return reply({ workers: [], hidden: [] });
      if (u.pathname === '/api/workflow-effect') return reply({ issues: [] });
      if (u.pathname === '/api/truck-mileage') {
        if (u.searchParams.has('photo')) return r.fulfill({ contentType: 'image/jpeg', body: stored });
        asked.push(u.search); const archived = u.searchParams.get('view') === 'archived', offset = Number(u.searchParams.get('offset'));
        return reply({ photos: u.searchParams.get('q') ? [] : [photo(archived ? 'old' + offset : 'new', archived)], next: archived && !offset ? 48 : null });
      }
      if (u.pathname === '/api/time-clock') return reply({ day, today: day, shifts: [shift('s1', 'driver-route:1', { mileagePhoto: { at, archived: false } }), shift('s2', 'driver-route:1', { mileagePhoto: null }), shift('s3', 'driver-route:1')], drivers: {}, routesError: false, audit: [], pins: {}, rules: {} });
      return reply({});
    });
    await board.goto('https://a2z.test/');
    await board.waitForFunction(() => document.getElementById('whoamiText').textContent.includes('Test User'));
    await board.click('#laborViewTab'); await board.click('#timeClockViewBtn'); await board.locator('[data-tc-job] > summary').click();
    await board.waitForFunction(() => document.querySelector('.tc-odo img')?.naturalWidth === 1600);
    assert.equal(await board.locator('.tc-odo').count(), 1); assert.equal(await board.getByText('No mileage photo').count(), 1, 'only the route shift without one says so');
    await shot(board, 'board-1-shift.png');
    await board.click('#tcPhotosBtn'); await board.locator('#tcPhotosGrid a').waitFor();
    assert.match(await board.locator('#tcPhotosGrid').innerText(), /<b>new/, 'text is escaped');
    await shot(board, 'board-2-photos.png');
    await board.click('[data-tc-photos=archived]'); await board.click('#tcPhotosMore'); await board.waitForFunction(() => document.querySelectorAll('#tcPhotosGrid a').length === 2);
    await board.fill('#tcPhotosSearch', 'nobody'); await board.waitForFunction(() => document.getElementById('tcPhotosMsg').textContent === 'No photos match.');
    assert.ok(asked.some(q => /view=archived&q=nobody/.test(q)));
    await board.click('#tcPhotosClose'); assert.equal(await board.locator('#tcPhotos').isVisible(), false);
    assert.deepEqual(errors, []);
    console.log('Truck mileage smoke passed');
  } finally { await browser?.close(); server.kill(); }
})().catch(e => { console.error(e); process.exitCode = 1; });

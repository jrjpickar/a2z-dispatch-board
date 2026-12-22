// Time Clock > driver routes. Uses intercepted APIs; never contacts production services.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Los_Angeles' });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
    const now = Date.now(), at = m => new Date(now - m * 60000).toISOString();
    const shift = (id, key, name, a, b) => ({ id, revision: id, workerKey: key, workerName: name, workerPhone: '', jobId: 'j1', jobAddress: '1 Test St', clientName: 'Test', clockIn: { at: at(a), lat: 33, lng: -117, status: 'onsite', dist: 50 }, clockOut: { at: at(b), lat: 33, lng: -117, status: 'onsite', dist: 50 }, last: null, trail: [], summary: { work: 'Roll off truck', notes: '', breaksCertified: true, locationConsent: true } });
    let routesError = false;
    const drivers = { d1: { routes: [{ moveId: 'm1', clocked: true, status: 'in_progress', clientName: '<img src=x onerror=alert(1)>', equipment: '40 yd roll off', movementType: '', assetName: 'Truck 7', scheduledTime: '07:00',
      stops: [{ type: 'pickup', address: '10 Yard Rd', completedAt: at(3) }, { type: 'dropoff', address: '20 Site Ave', scheduledTime: '13:30', completedAt: '' }] }],
      worksheet: { savedAt: at(1), sentAt: null, rows: [{ action: 'drop_off', address: '30 Extra Blvd', customer: 'Walk up', containerType: '20 yd', tons: '2.5', checkNumber: '', completed: true, unscheduled: true, receipts: 1 }] } } };
    await page.route('**/*', route => {
      const u = new URL(route.request().url()), reply = data => route.fulfill({ json: data });
      if (u.hostname !== 'a2z.test') return route.fulfill({ body: '' });
      if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8') });
      if (u.pathname === '/api/session') return reply({ signedIn: true, user: { id: 'test', name: 'Test User' }, isAdmin: true, isSenior: false, isViewer: false, via: 'pin' });
      if (u.pathname === '/api/dashboard-data') return reply({ jobs: [{ id: 'j1', name: '1 Test St', sourceType: 'labor', customFields: [] }], sharedState: [] });
      if (u.pathname === '/api/shared-state') return reply({ sharedState: [], pendingSync: [] });
      if (u.pathname === '/api/roster') return reply([]);
      if (u.pathname === '/api/logistics-data') return reply({ moves: [] });
      if (u.pathname === '/api/manual-workers') return reply({ workers: [], hidden: [] });
      if (u.pathname === '/api/workflow-effect') return reply({ issues: [] });
      if (u.pathname === '/api/time-clock') return reply({ day, today: day, shifts: [shift('s1', 'd1', 'Sample Driver', 9, 5), shift('s2', 'd1', 'Sample Driver', 4, 3), shift('s3', 'w1', 'Sample Laborer', 9, 2)], drivers: routesError ? {} : drivers, routesError, audit: [], pins: {}, rules: {} });
      return reply({});
    });
    await page.goto('https://a2z.test/');
    await page.waitForFunction(() => document.getElementById('whoamiText').textContent.includes('Test User'));
    await page.click('#laborViewTab'); await page.click('#timeClockViewBtn'); await page.waitForSelector('[data-tc-job]');
    await page.locator('[data-tc-job] > summary').click();
    assert.equal(await page.locator('.tc-routes').count(), 1, 'once per driver, none for the laborer');
    const text = await page.locator('.tc-routes').innerText();
    for (const want of [/Routes \(1\)/i, /10 Yard Rd/, /20 Site Ave/, /1 of 2 stops done/, /in progress/, /1:30 PM/, /Draft, not sent/, /30 Extra Blvd/, /Unscheduled/, /<img src=x/]) assert.match(text, want);
    assert.equal(await page.locator('.tc-routes img').count(), 0, 'text is escaped');
    if (process.env.SHOT_DIR) { await page.evaluate(() => document.body.classList.add('dark-mode')); await page.locator('#timeClockView').screenshot({ path: path.join(process.env.SHOT_DIR, 'routes.png') }); }
    routesError = true; await page.click('#tcRefresh');
    await page.waitForFunction(() => document.getElementById('tcJobs').textContent.includes('Driver routes could not be loaded'));
    assert.deepEqual(errors, []);
    console.log('Time Clock routes smoke passed');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });

// Admin phone preview: worker's 7-day schedule. Synthetic data on the local sandbox server only.
const assert = require('node:assert/strict');
const { server } = require('../scripts/slack-sandbox-server.cjs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE, headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction(() => typeof workerWeekSchedule === 'function');
  const out = await page.evaluate(() => {
    const t = toLocalYMD(new Date()), d = n => addDaysYMD(t, n);
    const crew = [{ id: 'w1', name: 'Pat Worker', phone: '(555) 010-0101' }];
    dashboardData.jobs = [
      { id: 'a', name: '12 Oak St', shared: { reportDate: t, reportTime: '07:00', reportEndTime: '15:30' } },
      { id: 'b', name: '9 Elm Ave', shared: { reportDate: d(2), reportEndDate: d(4), reportTime: '08:00', reportEndTime: '16:00' } },
      { id: 'c', name: 'Other crew job', shared: { reportDate: t, reportTime: '09:00', crew: [{ name: 'Someone Else' }] } },
      { id: 'd', name: 'Next month', shared: { reportDate: d(20), reportTime: '07:00' } },
    ];
    logisticsData.moves = [{ moveId: 'm1', driverName: 'Pat Worker', scheduledDate: d(1), scheduledTime: '10:00', jobAddress: '5 Pine Rd' }];
    dashboardData.jobs.forEach(j => { j.shared.crew = j.shared.crew || crew; }); getSharedState = j => j.shared; getCrew = j => j.shared.crew;
    const w = { id: 'w1', name: 'Pat Worker', phone: '5550100101' };
    const wk = workerWeekSchedule(w);
    return { counts: wk.days.map(x => x.items.length), html: workerWeekHtml(wk), titles: wk.days.flatMap(x => x.items.map(i => i.title)) };
  });
  assert.equal(out.counts.length, 7);
  assert.deepEqual(out.counts, [1, 1, 1, 1, 1, 0, 0]);
  assert.ok(!out.titles.includes('Other crew job') && !out.titles.includes('Next month'));
  assert.match(out.html, /Today/); assert.match(out.html, /Tomorrow/); assert.match(out.html, /Delivery: 5 Pine Rd/); assert.match(out.html, /Day 2 of 3/);
  assert.match(out.html, /7:00 AM – 3:30 PM/); assert.match(out.html, /No job scheduled/);
  console.log('ok   worker week: 7 days, own jobs + deliveries only, multi-day labels');
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });

// Optional browser QA for the Slack lookup sandbox (real board + synthetic data, local server only).
// Needs Playwright and Chrome: PLAYWRIGHT_MODULE=/path/to/playwright CHROME_EXECUTABLE=/path/to/chrome node test/slack-lookup-smoke.cjs
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const { server } = require('../scripts/slack-sandbox-server.cjs');
const Fx = require('../slack-sandbox/slack-fixtures.js');
const [J1, J2] = Fx.JOBS;

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [], external = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { const u = new URL(r.url()); if (!/^(127\.0\.0\.1)$/.test(u.hostname) && u.protocol.startsWith('http')) external.push(r.url()); });
  page.on('popup', p => errors.push('unexpected popup ' + p.url()));
  const results = [];
  const step = async (name, fn) => { try { await fn(); results.push('ok   ' + name); } catch (e) { results.push('FAIL ' + name + ': ' + e.message); process.exitCode = 1; } };
  const btn = id => page.locator(`[data-slack-job="${id}"]`);
  const panel = page.locator('.sx-root');
  const stateOf = id => page.evaluate(i => { const s = A2ZSlack.getPanel().getState(i); return s && { raw: s.raw.length, sel: s.selectedKey, phase: s.phase, aliases: s.aliases }; }, id);
  const pick = async text => { const v = await page.evaluate(t => [...document.querySelectorAll('#sx-thread option')].find(o => o.textContent.includes(t))?.value, text); assert.ok(v, 'option for ' + text); await page.selectOption('#sx-thread', v); };

  await page.goto(base);
  await page.waitForSelector(`[data-slack-job="${J1.id}"]`);

  await step('keyboard opens the panel for the job and focuses its title', async () => {
    await btn(J1.id).focus(); await page.keyboard.press('Enter');
    await panel.waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'sx-title');
    await page.waitForFunction(() => /conversations? found/.test(document.querySelector('.sx-status').textContent));
    assert.match(await page.locator('.sx-job').innerText(), /1420 N\. Maple Ridge/);
  });
  await step('strong matches grouped, ambiguous never auto-selected, results not labeled exhaustive while pages remain', async () => {
    assert.equal(await page.inputValue('#sx-thread'), '');
    assert.match(await page.locator('.sx-status').innerText(), /not an exhaustive search/);
    const more = page.locator('.sx-root button:has-text("Load more results")');
    for (let i = 0; i < 10 && await more.isVisible(); i++) { await more.click(); await page.waitForTimeout(600); }
    await page.waitForFunction(() => document.querySelector('.sx-status').textContent.includes('Search finished'));
    assert.ok(await page.locator('#sx-thread optgroup[label^="Ambiguous"]').count());
  });
  await step('selected thread shows root then chronological replies and visible reasons', async () => {
    await pick('Site walk at 1420');
    await page.waitForSelector('.sx-msg');
    const t = await page.locator('.sx-msg .sx-txt').allInnerTexts();
    assert.match(t[0], /Site walk/); assert.deepEqual(t.slice(1), ['I can be there at 6:45.', 'Perfect, gate code is in the job file.']);
    assert.match(await page.locator('.sx-why').innerText(), /Strong match · Full address/);
  });
  await step('HTML/script-like text is escaped and inert', async () => {
    await pick('Pasting for');
    await page.waitForSelector('.sx-msg');
    assert.equal(await page.locator('.sx-txt img, .sx-txt script, .sx-txt svg, .sx-txt b, .sx-txt a').count(), 0);
    assert.match(await page.locator('.sx-msgs').innerText(), /<script>alert\('pwned'\)<\/script>/);
    assert.equal(await page.evaluate(() => window.__xss === undefined), true);
  });
  await step('Open in Slack with a synthetic link never navigates', async () => {
    const before = page.url(); await page.click('.sx-root button:has-text("Open in Slack")');
    assert.match(await page.locator('.sx-status').innerText(), /Synthetic Slack link/); assert.equal(page.url(), before);
  });
  await step('long thread paginates (45 replies in 3 pages)', async () => {
    await pick('Permit status'); await page.waitForSelector('.sx-msg');
    for (let i = 0; i < 2; i++) { const n = await page.locator('.sx-msg').count(); await page.click('.sx-root button:has-text("Load more replies")'); await page.waitForFunction(c => document.querySelectorAll('.sx-msg').length > c, n); }
    assert.equal(await page.locator('.sx-msg').count(), 46);
    assert.equal(await page.locator('.sx-root button:has-text("Load more replies"):visible').count(), 0);
    assert.ok(await page.locator('.sx-msgs').getAttribute('tabindex') === '0');
    assert.ok(await page.locator('.sx-gone').count() >= 1 && /\(edited\)/.test(await page.locator('.sx-msgs').innerText()));
  });
  await step('reply: confirm step, stamped simulated message, draft kept per thread, no duplicate on double click', async () => {
    await pick('Site walk at 1420'); await page.waitForSelector('.sx-msg');
    await page.fill('#sx-reply', 'Crew arrives 6:45 <b>x</b>');
    await page.keyboard.press('Control+Enter');
    await page.waitForSelector('.sx-confirm:not([hidden])');
    assert.match(await page.locator('.sx-confirm').innerText(), /Simulated: add this reply to the thread in #field-ops/);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'sx-confirm-send');
    await page.click('#sx-confirm-send'); await page.click('.sx-root button:has-text("Reply in Slack"), .sx-root button:has-text("Send (simulated)")', { timeout: 500 }).catch(() => {});
    await page.waitForFunction(() => document.querySelectorAll('.sx-msg').length === 4);
    const last = page.locator('.sx-msg').last();
    assert.match(await last.innerText(), /SIMULATED, not sent to Slack/); assert.match(await last.innerText(), /Sandbox Dispatcher replied via Dispatch:\nCrew arrives 6:45 <b>x<\/b>/);
    assert.equal(await page.locator('.sx-msg .sx-txt b').count(), 0, 'reply text stays inert');
    assert.equal(await page.inputValue('#sx-reply'), '');
    await page.fill('#sx-reply', 'draft for site walk'); await pick('Pasting for'); await page.waitForSelector('.sx-msg');
    assert.equal(await page.inputValue('#sx-reply'), '', 'other thread has its own draft');
    await pick('Site walk at 1420'); await page.waitForSelector('.sx-msg');
    assert.equal(await page.inputValue('#sx-reply'), 'draft for site walk');
    await page.fill('#sx-reply', '');
  });
  await step('alias via keyboard becomes a visible search term and persists per job', async () => {
    await page.fill('.sx-root input[placeholder^="Add alias"]', 'Maple TI'); await page.keyboard.press('Enter');
    assert.ok((await page.locator('.sx-chip').allInnerTexts()).some(t => /Alias: Maple TI/.test(t)));
    assert.deepEqual((await stateOf(J1.id)).aliases, ['Maple TI']);
  });
  await step('board re-render keeps panel state, selection, focus and unsaved board edits', async () => {
    const dateIn = page.locator(`tr[data-job-row="${J2.id}"] .report-date-input`);
    await dateIn.fill('2026-03-09');
    await page.fill('.sx-root input[placeholder^="Add alias"]', 'half typed'); await page.focus('.sx-root input[placeholder^="Add alias"]');
    const sel = await page.inputValue('#sx-thread');
    for (let i = 0; i < 3; i++) await page.evaluate(() => render());
    assert.equal(await panel.isVisible(), true);
    assert.equal(await page.inputValue('#sx-thread'), sel);
    assert.equal(await page.inputValue('.sx-root input[placeholder^="Add alias"]'), 'half typed');
    assert.equal(await page.evaluate(() => document.activeElement.placeholder), 'Add alias or nickname');
    assert.equal(await page.locator(`tr[data-job-row="${J2.id}"] .report-date-input`).inputValue(), '2026-03-09', 'unsaved board edit survives');
    await page.fill('.sx-root input[placeholder^="Add alias"]', '');
  });
  await step('job 2 has its own terms, selection and results (no cross-job state)', async () => {
    await page.keyboard.press('Escape');
    await btn(J2.id).click();
    await page.waitForFunction(() => /conversations? found/.test(document.querySelector('.sx-status').textContent));
    assert.match(await page.locator('.sx-job').innerText(), /1402 Maple Ridge/);
    assert.equal(await page.inputValue('#sx-thread'), '');
    const opts = await page.locator('#sx-thread option').allInnerTexts();
    assert.ok(!opts.some(o => /Site walk at 1420|Permit status/.test(o)), 'job 1 threads absent: ' + opts.join(' | '));
    assert.equal((await stateOf(J2.id)).aliases.length, 0);
    await page.keyboard.press('Escape');
    await btn(J1.id).click();
    assert.ok((await page.locator('.sx-chip').allInnerTexts()).some(t => /Maple TI/.test(t)));
    assert.match(await page.locator('#sx-thread option:checked').innerText(), /Site walk at 1420/, 'job 1 selection retained');
  });
  await step('Escape closes and focus returns to the (rebuilt) row button', async () => {
    await page.evaluate(() => render());
    await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.slackJob), J1.id);
  });
  await step('stale response: switching jobs mid-search discards the old job result', async () => {
    await page.evaluate(() => { A2ZSlack.adapter.setScenario('slow'); });
    await page.evaluate(id => { delete A2ZSlack.getPanel()._store[id]; }, Fx.JOBS[2].id);
    await btn(Fx.JOBS[2].id).click();
    await page.waitForTimeout(150);
    await page.evaluate(() => { A2ZSlack.adapter.setScenario('normal'); });
    await page.keyboard.press('Escape'); await btn(J2.id).click();
    await page.waitForTimeout(3200);
    const s3 = await stateOf(Fx.JOBS[2].id);
    assert.ok(s3.raw === 0 && s3.phase !== 'ok', 'job 3 slow response was dropped: ' + JSON.stringify(s3));
    const opts = await page.locator('#sx-thread option').allInnerTexts();
    assert.ok(!opts.some(o => /Cedar Court/.test(o)));
  });
  await step('error then Retry; rate-limit shows countdown; expired offers reconnect', async () => {
    await page.selectOption('#sx-sim', 'error'); await page.click('.sx-root button:has-text("Search")');
    await page.waitForSelector('.sx-status.sx-bad'); assert.match(await page.locator('.sx-status').innerText(), /500/);
    await page.click('.sx-status button:has-text("Retry")'); await page.waitForSelector('.sx-status.sx-good, .sx-status.sx-warn');
    await page.selectOption('#sx-sim', 'ratelimited'); await page.click('.sx-root button:has-text("Refresh")');
    await page.waitForSelector('.sx-status button:has-text("Retry in")');
    await page.selectOption('#sx-sim', 'expired'); await page.click('.sx-root button:has-text("Refresh")');
    await page.waitForSelector('.sx-status button:has-text("Reconnect")'); await page.click('.sx-status button:has-text("Reconnect")');
    await page.waitForSelector('.sx-status.sx-good, .sx-status.sx-warn');
  });
  await step('permission-limited, partial and no-results states', async () => {
    await page.selectOption('#sx-sim', 'limited'); await page.click('.sx-root button:has-text("Refresh")');
    await page.waitForFunction(() => /not searched/.test(document.querySelector('.sx-status').textContent));
    assert.doesNotMatch(await page.locator('.sx-status').innerText(), /Search finished/);
    await page.selectOption('#sx-sim', 'partial'); await page.click('.sx-root button:has-text("Refresh")');
    await page.waitForFunction(() => /not an exhaustive search/.test(document.querySelector('.sx-status').textContent));
    await page.selectOption('#sx-sim', 'none'); await page.click('.sx-root button:has-text("Refresh")');
    await page.waitForFunction(() => /No conversations found/.test(document.querySelector('.sx-status').textContent));
    await page.selectOption('#sx-sim', 'normal');
  });
  await step('mobile: full-width sheet, no horizontal overflow, Tab stays inside', async () => {
    await page.setViewportSize({ width: 375, height: 700 });
    const box = await panel.boundingBox(); assert.ok(box.width <= 376 && box.x <= 1, JSON.stringify(box));
    assert.ok(await page.evaluate(() => document.querySelector('.sx-root').scrollWidth <= document.querySelector('.sx-root').clientWidth + 1));
    await page.focus('.sx-root h2'); for (let i = 0; i < 40; i++) await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(() => document.querySelector('.sx-root').contains(document.activeElement)), 'focus trapped in sheet');
    await page.keyboard.press('Escape'); await page.setViewportSize({ width: 1280, height: 900 });
  });
  await step('no outbound requests; board /api traffic is answered in the browser', async () => {
    assert.deepEqual(external, []);
    const log = await page.evaluate(() => window.__sandboxFetchLog);
    assert.ok(log.every(l => /^(GET|POST) \/api\//.test(l)), log.join(', '));
    assert.deepEqual(errors, []);
  });
  console.log(results.join('\n'));
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });

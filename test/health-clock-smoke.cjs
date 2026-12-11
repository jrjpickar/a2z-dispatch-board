// Browser checks use intercepted APIs; they never contact production services.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
(async () => {
  const { CHECKS, DEFAULT_CHECKS } = await import('../lib/health.mjs');
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  try {
    for (const role of ['senior','admin','viewer']) {
      const page = await browser.newPage({viewport:{width:1440,height:1000},timezoneId:'America/Los_Angeles'});
      const errors=[], edits=[]; page.on('pageerror',e=>errors.push(e.message));
      const day = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
      const shift={id:'test-shift',workerKey:'phone:5550000001',workerName:'Ana Test',workerPhone:'+15550000001',jobId:'j1',jobAddress:'1 Test St',clientName:'Test',revision:'r1',clockIn:{at:new Date(Date.now()-3600000).toISOString(),lat:33,lng:-117,status:'onsite',dist:0},clockOut:null,last:{at:new Date().toISOString(),lat:33,lng:-117,status:'onsite'},trail:[],summary:null};
      const job={id:'j1',name:'1 Test St',sourceType:'labor',customFields:[]};
      const state={jobId:'j1',version:1,active:true,reportDate:day,reportTime:'07:00',reportEndDate:day,reportEndTime:'17:00',crew:[{name:'Ana Test',phone:'+15550000001'}]};
      let healthRequests=0;
      await page.route('**/*',async route=>{
        const req=route.request(),u=new URL(req.url()),reply=data=>route.fulfill({json:data});
        if(u.hostname!=='a2z.test')return route.fulfill({body:''});
        if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:fs.readFileSync(path.resolve(__dirname,'../index.html'),'utf8')});
        if(u.pathname==='/api/session')return reply({signedIn:true,user:{id:'test',name:'Test User'},isAdmin:role!=='viewer',isSenior:role==='senior',isViewer:role==='viewer',via:'pin'});
        if(u.pathname==='/api/dashboard-data')return reply({jobs:[job],sharedState:[state]});
        if(u.pathname==='/api/shared-state')return reply({sharedState:[state],pendingSync:[]});
        if(u.pathname==='/api/roster')return reply(u.searchParams.get('kind')==='labor'?[{name:'Ana Test',phone:'+15550000001'},{name:'No Shift Worker',phone:'+15550000002'}]:[]);
        if(u.pathname==='/api/logistics-data')return reply({moves:[]});
        if(u.pathname==='/api/manual-workers')return reply({workers:[],hidden:[]});
        if(u.pathname==='/api/workflow-effect')return reply({issues:[]});
        if(u.pathname==='/api/health'){
          healthRequests++;
          const ids=req.method()==='POST'?req.postDataJSON().checks:DEFAULT_CHECKS;
          return reply({at:new Date().toISOString(),catalog:CHECKS,checks:ids.map(id=>({...CHECKS.find(c=>c.id===id),status:'pass',detail:'Test fixture passed',ms:1}))});
        }
        if(u.pathname==='/api/time-clock'){
          if(req.method()==='POST'){
            const b=req.postDataJSON();edits.push(b);shift.revision='r'+(edits.length+1);
            shift.clockIn={...shift.clockIn,at:b.clockInAt};
            if(b.op==='clockOut')shift.clockOut={at:b.clockOutAt,status:'manual',lat:null,lng:null};
            return reply({ok:true,sync:b.op==='clockOut'?'queued':'board-only'});
          }
          if(u.searchParams.has('worker'))return reply({at:new Date().toISOString(),workerState:{open:shift.clockOut||u.searchParams.get('worker')!=='phone:5550000001'?null:{...shift,lastAt:shift.last.at},recent:[],rules:{},day}});
          return reply({day,today:day,shifts:[shift],audit:[],pins:{},rules:{}});
        }
        if(u.pathname==='/driver/')return route.fulfill({contentType:'text/html',body:'<html>Field app</html>'});
        if(u.pathname==='/driver/manifest.webmanifest')return reply({start_url:'/driver/',icons:[{src:'icon-192.png'}]});
        if(u.pathname==='/driver/sw.js')return route.fulfill({contentType:'application/javascript',body:'// test'});
        if(u.pathname.endsWith('.png'))return route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1kAAAAASUVORK5CYII=','base64')});
        return reply({});
      });
      await page.goto('https://a2z.test/');
      await page.waitForFunction(()=>document.getElementById('whoamiText').textContent.includes('Test User'));
      if(role==='senior'){
        assert.equal(await page.locator('#healthViewTab').isVisible(),true);
        assert.equal(await page.locator('#healthViewTab').evaluate(el=>el.nextElementSibling.id),'adminViewTab');
        await page.click('#healthViewTab');await page.waitForSelector('.health-card[data-status=pass]');
        assert.match(await page.locator('#healthStatus').innerText(),/10 passed/);
        await page.click('[data-health-run=selftest]');
        await page.waitForFunction(()=>document.getElementById('healthStatus').textContent.includes('1 passed'));
        await page.click('#healthLive');await page.waitForSelector('#healthLive:enabled');
        assert.equal(healthRequests,3);
        await page.click('#healthBrowser');await page.waitForFunction(()=>document.getElementById('healthBrowserResults').textContent.includes('/driver/icon-512.png'));
        assert.match(await page.locator('#healthBrowserResults').innerText(),/\/driver\/sw.js[\s\S]*PASS/);
        const download=page.waitForEvent('download');await page.click('#healthExport');assert.match((await download).suggestedFilename(),/a2z-health/);
        await page.evaluate(()=>window.dispatchEvent(new Event('error')));assert.match(await page.locator('#healthErrors').innerText(),/Browser script/);
        await page.click('#healthClear');assert.match(await page.locator('#healthErrors').innerText(),/No errors/);
        if(process.env.SHOT_DIR){fs.mkdirSync(process.env.SHOT_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.SHOT_DIR,'health-desktop.png'),fullPage:true});}
        // Test a narrow viewport for the new Health view.
        await page.setViewportSize({width:390,height:844});
        const sizes=await page.locator('#healthDispatchView').evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));assert.ok(sizes.scroll<=sizes.width+2,JSON.stringify(sizes));
        await page.setViewportSize({width:1440,height:1000});
      }else{assert.equal(await page.locator('#healthViewTab').isVisible(),false);assert.equal(healthRequests,0);}
      await page.click('#laborViewTab');await page.click('#timeClockViewBtn');await page.waitForSelector('[data-tc-job]');
      await page.locator('[data-tc-job] > summary').click();
      // Phone clock preview lives in Admin > Field App Access; viewers never get it.
      if(role!=='viewer'){
        await page.evaluate(v=>{const s=document.getElementById('tcWorker');s.value=v;s.dispatchEvent(new Event('change'));},'phone:5550000002');await page.waitForFunction(()=>document.getElementById('tcWorkerClock').textContent.includes('OFF THE CLOCK'));
        await page.evaluate(v=>{const s=document.getElementById('tcWorker');s.value=v;s.dispatchEvent(new Event('change'));},shift.workerKey);await page.waitForFunction(()=>document.getElementById('tcWorkerClock').textContent.includes('ON THE CLOCK'));
        assert.equal(await page.locator('#tcWorkerClock .iphone').count(),1);
        assert.equal(await page.locator('#timeClockView #tcWorker').count(),0);
      }
      if(role==='viewer'){assert.equal(await page.locator('[data-clock-edit]').count(),0);}
      else{
        await page.click('[data-clock-edit][data-op=adjust]');await page.waitForSelector('dialog[open]');
        if(process.env.SHOT_DIR&&role==='senior')await page.screenshot({path:path.join(process.env.SHOT_DIR,'clock-adjust-dialog.png')});
        const cin=await page.locator('dialog input[name=cin]').inputValue();
        const d=new Date(cin);d.setMinutes(d.getMinutes()-10);await page.locator('dialog input[name=cin]').fill(d.toISOString().slice(0,16));
        await page.locator('dialog textarea').fill('Correct missed start');await page.locator('dialog [type=submit]').click();
        await page.waitForSelector('dialog',{state:'detached'});assert.equal(edits[0].op,'adjust');assert.ok(edits[0].requestId);
        await page.waitForSelector('[data-clock-edit][data-op=clockOut]');await page.click('[data-clock-edit][data-op=clockOut]');
        await page.locator('dialog textarea').fill('Worker requested clock out');await page.locator('dialog [type=submit]').click();
        await page.waitForSelector('dialog',{state:'detached'});assert.equal(edits[1].op,'clockOut');
        await page.waitForFunction(()=>document.getElementById('tcWorkerClock').textContent.includes('OFF THE CLOCK'));
      }
      assert.deepEqual(errors,[],role+' browser errors');await page.close();
      console.log(role+': menu authorization, clock preview and allowed clock controls passed');
    }
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});

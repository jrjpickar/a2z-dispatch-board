import test from 'node:test';
import assert from 'node:assert/strict';
import { mutateJob } from '../lib/state.mjs';
import { createDispatch } from '../lib/create.mjs';
const times = { reportDate:'2026-10-22', reportTime:'08:00', reportEndDate:'2026-10-22', reportEndTime:'17:00' };
const contract = { active:true, data:{ jobType:'contract', crew:[] } };
test('board contract creation is refused before any database or Make call', async () => {
  for (const payload of [{jobType:'contract'}, {sourceType:'demo'}, {pipelineId:'d5Ix1SlN3YpZ5gQewZUo'}]) {
    await assert.rejects(createDispatch(null, 'job', payload), /must be created in GHL or Make/);
  }
});
test('import remains available but imported configuration flags are not trusted', () => {
  const next = mutateJob(null, {action:'import', jobType:'contract', projectConfiguredAt:'forged', timesFirstLockedAt:'forged'});
  assert.equal(next.data.jobType,'contract');
  assert.equal(next.data.projectConfiguredAt,undefined);
  assert.equal(next.data.timesFirstLockedAt,undefined);
});
test('contract details must be saved before first lock; schedule comes after the lock; client flags cannot bypass', () => {
  assert.throws(()=>mutateJob(contract,{action:'save_times',...times,projectConfiguredAt:'forged',scheduleReady:true}),/Configure this project/);
  const configured = mutateJob(contract,{action:'update_details',crewSize:4});
  assert.ok(configured.data.projectConfiguredAt);
  const locked = mutateJob(configured,{action:'save_times',...times});
  assert.ok(locked.data.timesFirstLockedAt);
  const reset = mutateJob(locked,{action:'reset_dispatch'});
  assert.ok(reset.data.timesFirstLockedAt);
  assert.ok(reset.data.projectConfiguredAt);
  assert.doesNotThrow(()=>mutateJob(reset,{action:'save_times',...times}));
});
test('GHL contract context protects jobs without imported jobType metadata', () => {
  assert.throws(()=>mutateJob({active:true,data:{}},{action:'save_times',...times},{contract:true}),/Configure/);
  const configured=mutateJob({active:true,data:{}},{action:'update_details',crewSize:3},{contract:true});
  assert.ok(configured.data.projectConfiguredAt);
  const locked=mutateJob(configured,{action:'save_times',...times},{contract:true});
  assert.ok(locked.data.timesFirstLockedAt);
});
test('hourly times do not require configuration or project schedules', () => {
  assert.doesNotThrow(()=>mutateJob({active:true,data:{jobType:'hourly'}},{action:'save_times',...times}));
});
test('contract crew cannot be assigned until a Project Schedule is saved; hourly jobs are not affected', () => {
  const worker = { crewChanges: [{ name: 'Ana (sample)', phone: '+15555550101' }] };
  const locked = { active: true, data: { jobType: 'contract', projectConfiguredAt: 'x', timesFirstLockedAt: 'x', crew: [] } };
  assert.throws(() => mutateJob(locked, { action: 'assign', ...worker }), /Save the Project Schedule/);
  assert.throws(() => mutateJob({ active: true, data: { crew: [] } }, { action: 'assign', ...worker }, { contract: true }), /Save the Project Schedule/);
  const done = mutateJob(locked, { action: 'assign', ...worker }, { scheduleReady: true });
  assert.equal(done.data.crew.length, 1);
  assert.doesNotThrow(() => mutateJob({ active: true, data: { jobType: 'hourly', crew: [] } }, { action: 'assign', ...worker }));
});

test('board shows the "save the Project Schedule first" hint for contract jobs only, after the times-locked hint', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const lock = html.indexOf('save &amp; lock times first');
  const hint = html.indexOf('save the Project Schedule first');
  assert.ok(lock > 0 && hint > lock, 'hint sits after the lock-times hint');
  assert.match(html, /!isHourlyJob\(j\) && psSchedulesLoaded && !psScheduleSaved\(jobId\)/);
  assert.match(html, /const psScheduleSaved = jobId =>/);
});

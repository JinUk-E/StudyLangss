import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInsightsStore } from '../lib/insights-store.mjs';
import { createInsightRoutes } from '../lib/insight-routes.mjs';
import { createResearchRunner } from '../lib/stella-research/runner.mjs';
import { createBackgroundLock } from '../lib/stella-research/background-lock.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { SOURCE_TEXTS, fakeUpstream, pack } from './fixtures/insight-fixture.mjs';

// The daily topic suggestion (spec §15.7): fake clock, fake model, fake store inputs only; no search, no network.
const kst = (day, hm) => Date.parse(`2026-12-${day}T${hm}:00+09:00`);
const SLOT = day => new Date(kst(day, '07:30')).toISOString();
let dir, store, now, busy, lock, runners, seq;
const hosts = ['alpha', 'beta', 'gamma', 'delta'];
const found = hosts.map((h, i) => ({ title: `자료 ${i + 1}`, url: `https://${h}.example.org/post/${i + 1}`, snippet: SOURCE_TEXTS[i] }));
const fetchSource = async url => { if (url.includes('delta')) throw new Error('blocked'); const i = hosts.findIndex(h => url.includes(h)); return { title: `자료 ${i + 1}`, url, publisher: hosts[i], publishedAt: '2026-11-03', text: SOURCE_TEXTS[i] }; };
const runnerFor = upstream => {
  const runner = createResearchRunner({ upstream, search: async () => found, fetchSource, store, clock: () => new Date(now), isBusy: () => busy, lock, notify: async () => {} }, { leakGuard: createLeakGuard(), auto: false, busyPollMs: 5 });
  runners.push(runner); return runner;
};
const asks = upstream => upstream.calls.filter(c => c.messages[0].content.includes('새 주제 후보'));
const answer = name => () => JSON.stringify(name === null ? { name: null } : { name, direction: '작은 모델 여러 개를 함께 쓰는 방식이 왜 늘어나는지 살펴봐요' });
/** A finished job that still holds a source pack (what the daily suggestion reads). */
const material = (state = 'held', failure = null, text = '로컬 언어 모델') => {
  const job = store.createJob({ topicText: text, trigger: 'web', requestKey: 'web:m' + seq++ + Math.random().toString(36).slice(2, 8) }).job;
  return store.setState(job.id, state, { pack: pack(), ...(failure ? { failure } : {}) });
};
const hang = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'daily-')); now = kst('19', '20:00'); seq = 0; busy = false; lock = createBackgroundLock(); runners = []; store = createInsightsStore({ file: join(dir, 'i.sqlite'), clock: () => new Date(now) }); });
afterEach(() => { for (const r of runners) r.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

test('daily: nothing before 07:30; at 07:30 with no waiting job one model call makes a suggestion and the slot is recorded; the same day again does nothing', async () => {
  material('held');
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } }), runner = runnerFor(upstream);
  now = kst('20', '07:29'); assert.equal(await runner.tick(), false); assert.equal(asks(upstream).length, 0);
  now = kst('20', '07:30'); assert.equal(await runner.tick(), true);
  assert.equal(asks(upstream).length, 1);
  const sched = store.getSchedule();
  assert.equal(sched.lastSuggestSlot, SLOT('20')); assert.equal(sched.lastSuggestOutcome, 'made');
  assert.equal(store.listSuggestions()[0].name, '작은 모델 묶어 쓰기');
  assert.equal(asks(upstream)[0].options.options.num_predict, 400);
  assert.ok(store.db.prepare("SELECT 1 FROM insight_events WHERE action='suggest_daily' AND detail='made'").get());
  now = kst('20', '07:31'); assert.equal(await runner.tick(), false); assert.equal(asks(upstream).length, 1);
  assert.equal(lock.held(), null);
});

test('daily: a waiting job runs first; the suggestion follows inside the window', async () => {
  let n = 0;
  const upstream = fakeUpstream({ script: { suggest: () => (n++ === 0 ? JSON.stringify({ name: null }) : answer('작은 모델 묶어 쓰기')()) } }), runner = runnerFor(upstream);
  now = kst('20', '07:30');
  const job = store.createJob({ topicText: '로컬 언어 모델', trigger: 'web', requestKey: 'web:first-job-1' }).job;
  assert.equal(await runner.tick(), true);
  assert.equal(store.getJob(job.id).state, 'stored');
  assert.equal(store.getSchedule().lastSuggestOutcome, null); assert.equal(store.listSuggestions().length, 0);   // the job's own «after a review copy» call said none; the daily one has not run yet
  now = kst('20', '07:45'); assert.equal(await runner.tick(), true);
  assert.equal(store.getSchedule().lastSuggestOutcome, 'made'); assert.equal(store.listSuggestions().length, 1);
});

test('daily: a conversation means no record and a retry next minute inside the window; after the 60-minute window the slot is recorded as missed', async () => {
  material('held');
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } }), runner = runnerFor(upstream);
  now = kst('20', '07:31'); busy = true; assert.equal(await runner.tick(), false);
  assert.equal(store.getSchedule().lastSuggestOutcome, null); assert.equal(asks(upstream).length, 0);
  now = kst('20', '07:45'); busy = false; assert.equal(await runner.tick(), true); assert.equal(store.getSchedule().lastSuggestOutcome, 'made');
  now = kst('21', '07:35'); busy = true; assert.equal(await runner.tick(), false);
  now = kst('21', '08:31'); busy = false; assert.equal(await runner.tick(), false);
  assert.deepEqual([store.getSchedule().lastSuggestOutcome, store.getSchedule().lastSuggestSlot], ['missed', SLOT('21')]); assert.equal(asks(upstream).length, 1);
});

test('daily: a conversation that starts during the model call cuts it off and leaves no record', async () => {
  material('held');
  const upstream = fakeUpstream({ script: { suggest: signal => { busy = true; return hang(signal); } } }), runner = runnerFor(upstream);
  now = kst('20', '07:30'); assert.equal(await runner.tick(), false);
  assert.equal(store.getSchedule().lastSuggestOutcome, null); assert.equal(store.listSuggestions().length, 0); assert.equal(lock.held(), null);
});

test('daily: the switch off means no model call and the outcome «off»', async () => {
  material('held'); store.setSchedule({ suggestDaily: false });
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } });
  now = kst('20', '07:30'); await runnerFor(upstream).tick();
  assert.equal(asks(upstream).length, 0); assert.equal(store.getSchedule().lastSuggestOutcome, 'off'); assert.equal(store.getSchedule().suggestDaily, false);
});

test('daily: no room (today\'s cap) means no model call and «no_room»', async () => {
  material('held'); store.setSchedule({ autoRegister: false });
  now = kst('20', '06:00');
  store.addSuggestion({ name: '첫째 주제 이름', direction: '방향이에요' }); store.addSuggestion({ name: '둘째 다른 이야기', direction: '방향이에요' });
  assert.equal(store.suggestionRoom(), false);
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } });
  now = kst('20', '07:30'); await runnerFor(upstream).tick();
  assert.equal(asks(upstream).length, 0); assert.equal(store.getSchedule().lastSuggestOutcome, 'no_room');
});

test('daily: no pack in the last three days means no model call and «no_material»', async () => {
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } }), runner = runnerFor(upstream);
  now = kst('20', '07:30'); await runner.tick();
  assert.equal(asks(upstream).length, 0); assert.equal(store.getSchedule().lastSuggestOutcome, 'no_material');
  material('held'); now = kst('24', '07:30'); await runner.tick();   // the pack is five days old now
  assert.equal(asks(upstream).length, 0); assert.equal(store.getSchedule().lastSuggestOutcome, 'no_material');
});

test('daily: a withdrawn job is not material; a model error ends the day as «error»; a missed slot with the switch off reads «off»', async () => {
  const gone = material('held'); store.withdraw(gone.id);
  assert.ok(!store.latestPackJob(3));
  material('held');
  const boom = fakeUpstream({ script: { suggest: () => { throw new Error('boom'); } } }), runner = runnerFor(boom);
  now = kst('20', '07:30'); assert.equal(await runner.tick(), true);
  assert.equal(store.getSchedule().lastSuggestOutcome, 'error'); assert.equal(lock.held(), null);
  store.setSchedule({ suggestDaily: false }); now = kst('21', '09:00'); await runner.tick();
  assert.equal(store.getSchedule().lastSuggestOutcome, 'off');
});

test('daily: the pack of a failed(no_news) job is material, and the newest pack wins', async () => {
  material('held', null, '오래된 재료 주제');
  now = kst('19', '23:00'); const newest = material('failed', 'no_news', '새 소식 없던 주제');
  assert.equal(store.latestPackJob(3).id, newest.id);
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } });
  now = kst('20', '07:30'); await runnerFor(upstream).tick();
  const [ask] = asks(upstream);
  assert.equal(ask.messages.length, 2); assert.ok(ask.messages[1].content.includes('새 소식 없던 주제') && ask.messages[1].content.includes('<<<SOURCE 1 |'));
  assert.equal(store.db.prepare('SELECT jobId FROM insight_suggestions').get().jobId, newest.id);
  assert.equal(store.getSchedule().lastSuggestOutcome, 'made');
});

test('daily: a name like an existing topic is «rejected» with no suggestion row; a null answer is «none»', async () => {
  material('held'); store.addTopic({ name: '로컬 모델 보안', direction: '' });
  const answers = [answer('로컬 모델 보안 정리'), answer(null)], upstream = fakeUpstream({ script: { suggest: () => answers.shift()() } }), runner = runnerFor(upstream);
  now = kst('20', '07:30'); await runner.tick();
  assert.equal(store.getSchedule().lastSuggestOutcome, 'rejected'); assert.equal(store.listSuggestions().length, 0);
  now = kst('21', '07:30'); await runner.tick();
  assert.equal(store.getSchedule().lastSuggestOutcome, 'none'); assert.equal(store.listSuggestions().length, 0); assert.equal(asks(upstream).length, 2);
});

test('daily: with autoRegister on and fewer than 20 active topics the suggestion becomes a topic through the existing path; off leaves it pending', async () => {
  material('held');
  const upstream = fakeUpstream({ script: { suggest: answer('작은 모델 묶어 쓰기') } }), runner = runnerFor(upstream);
  now = kst('20', '07:30'); await runner.tick();
  assert.equal(store.listSuggestions()[0].status, 'auto_registered');
  const topic = store.listTopics().find(t => t.name === '작은 모델 묶어 쓰기'); assert.ok(topic); assert.equal(topic.source, 'auto'); assert.equal(topic.enabled, true);
  store.setSchedule({ autoRegister: false });
  const second = fakeUpstream({ script: { suggest: answer('다른 새 이야기 하나') } });
  now = kst('21', '07:30'); await runnerFor(second).tick();
  assert.equal(store.listSuggestions().find(s => s.name === '다른 새 이야기 하나').status, 'pending');
});

test('daily: the admin schedule API shows suggestDaily and the last outcome, and a PUT of suggestDaily alone keeps every other field', async () => {
  store.setSchedule({ enabled: true, days: [1, 4], time: '03:30', perDay: 2 });
  store.recordSuggest({ slot: SLOT('20'), outcome: 'none' });
  const routes = createInsightRoutes({ store, submitter: {}, runner: { status: () => ({}), kick() {} }, leakGuard: createLeakGuard(), clock: () => new Date(now) });
  const call = async (method, input) => { let out; await routes({ req: { user: { id: 'owner' }, url: '/schedule', headers: {} }, res: {}, path: '/api/chat/insights/schedule', method, body: async () => input, json: (_r, status, value) => { out = { status, value }; } }); return out; };
  const before = (await call('GET')).value.schedule;
  assert.deepEqual([before.suggestDaily, before.lastSuggestOutcome, before.lastSuggestSlot], [true, 'none', SLOT('20')]);
  store.addSuggestion({ name: '작은 모델 묶어 쓰기', direction: '방향이에요' }); store.recordSuggest({ slot: SLOT('20'), outcome: 'made' });
  assert.equal((await call('GET')).value.schedule.lastSuggestName, '작은 모델 묶어 쓰기');
  store.recordSuggest({ slot: SLOT('20'), outcome: 'none' });
  const after = (await call('PUT', { suggestDaily: false })).value.schedule;
  assert.equal(after.suggestDaily, false);
  for (const key of ['enabled', 'days', 'times', 'perDay', 'autoRegister', 'indexAllowed', 'lastSlot', 'lastSuggestOutcome']) assert.deepEqual(after[key], before[key], key);
});

test('migration: the new columns are added once, an old row gets suggestDaily on, and opening twice changes nothing', () => {
  store.setSchedule({ enabled: false, days: [1], time: '03:30' }); store.close();
  const raw = new DatabaseSync(join(dir, 'i.sqlite'));
  for (const [table, column] of [['insight_schedule', 'suggestDaily'], ['insight_schedule', 'lastSuggestSlot'], ['insight_schedule', 'lastSuggestOutcome'], ['insight_jobs', 'findings']]) raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  raw.close();
  for (let i = 0; i < 2; i++) {
    store = createInsightsStore({ file: join(dir, 'i.sqlite'), clock: () => new Date(now) });
    const names = table => store.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    assert.ok(['suggestDaily', 'lastSuggestSlot', 'lastSuggestOutcome'].every(c => names('insight_schedule').includes(c))); assert.ok(names('insight_jobs').includes('findings'));
    assert.equal(store.getSchedule().suggestDaily, true); assert.deepEqual(store.getSchedule().days, [1]);
    if (i === 0) store.close();
  }
});

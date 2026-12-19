import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import * as sqlite from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInsightsStore } from '../lib/insights-store.mjs';
import { createInsightSubmitter } from '../lib/insight/trigger.mjs';
import { createInsightRoutes } from '../lib/insight-routes.mjs';
import { createInsightScheduler, SCHEDULER_DEPENDENCIES } from '../lib/insight/scheduler.mjs';
import { latestSlot, nextSlot, dueSlot, slotGapsOk, orderTopics, pickTopic, slotLabel, nextAttempt, attemptKey } from '../lib/insight/schedule.mjs';
import { judgeFreshness, normalizeUrl } from '../lib/insight/freshness.mjs';
import { createResearchRunner } from '../lib/stella-research/runner.mjs';
import { createBackgroundLock } from '../lib/stella-research/background-lock.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { LIMITS } from '../lib/stella-research/limits.mjs';
import { SOURCE_TEXTS, fakeUpstream } from './fixtures/insight-fixture.mjs';

const GRACE = LIMITS.schedule.graceMs;
const MON = '2026-12-13T18:30:00.000Z';   // Monday 12/14 03:30 KST
const THU = '2026-12-09T18:30:00.000Z';   // Thursday 12/10 03:30 KST
const at = (iso, plusMs = 0) => new Date(Date.parse(iso) + plusMs);
const base = { days: [1, 4], time: '03:30' };

test('slots are computed in fixed Korea time whatever the server TZ is', () => {
  const original = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/New_York', 'Pacific/Auckland', 'Asia/Seoul']) {
      process.env.TZ = tz;
      assert.equal(latestSlot({ now: at(THU), ...base }), THU, tz);
      assert.equal(latestSlot({ now: at(THU, -60000), ...base }), '2026-12-06T18:30:00.000Z', tz);   // Monday 12/07 03:30 KST
      assert.equal(nextSlot({ now: at(THU), ...base }), MON, tz);
      assert.equal(latestSlot({ now: at('2026-12-12T15:10:00.000Z'), days: [0], time: '00:10' }), '2026-12-12T15:10:00.000Z', tz);   // Sunday 00:10 KST crosses the UTC date
      assert.equal(slotLabel(MON), '12/14(월) 03:30', tz);
    }
  } finally { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; }
});

test('dueSlot: due at the slot and for six hours, then missed; handled slots are idle', () => {
  assert.deepEqual(dueSlot({ now: at(THU), ...base, lastSlot: null, graceMs: GRACE }), { slot: THU, state: 'due' });
  assert.equal(dueSlot({ now: at(THU, 60000), ...base, lastSlot: null, graceMs: GRACE }).state, 'due');
  assert.equal(dueSlot({ now: at(THU, GRACE), ...base, lastSlot: null, graceMs: GRACE }).state, 'due');
  assert.equal(dueSlot({ now: at(THU, GRACE + 1), ...base, lastSlot: null, graceMs: GRACE }).state, 'missed');
  assert.equal(dueSlot({ now: at(THU, 60000), ...base, lastSlot: THU, graceMs: GRACE }).state, 'idle');
  assert.equal(dueSlot({ now: at(THU, GRACE * 10), ...base, lastSlot: THU, graceMs: GRACE }).state, 'idle');
  // after days asleep only the latest slot counts, never the older ones
  assert.deepEqual(dueSlot({ now: at(MON, 60000), ...base, lastSlot: '2026-12-02T18:30:00.000Z', graceMs: GRACE }), { slot: MON, state: 'due' });
  assert.equal(dueSlot({ now: at(MON), days: [], time: '03:30', lastSlot: null, graceMs: GRACE }).state, 'idle');
});

test('topics are ordered by the longest unused first; never used first, ties by id, disabled last', () => {
  const t = (id, lastUsedAt, enabled = true) => ({ id, lastUsedAt, enabled });
  const topics = [t(1, '2026-12-05T00:00:00Z'), t(2, null), t(3, '2026-12-01T00:00:00Z'), t(4, null, false), t(5, null)];
  assert.deepEqual(orderTopics(topics).map(x => x.id), [2, 5, 3, 1, 4]);
  assert.equal(pickTopic(topics).id, 2);
  assert.equal(pickTopic([t(1, null, false)]), null);
});

test('freshness: needs three new originals, one of them dated; same article at another address is not new', () => {
  const s = (n, url, publishedAt = null, method = 'original') => ({ n, url, publishedAt, method });
  const history = { latestAt: '2026-12-03T05:00:00.000Z', urls: ['https://old.example.org/a/?utm_source=1#x'] };
  const check = pack => judgeFreshness({ pack, history, recent: [{ id: 'p', urls: ['https://seen.example.org/b'] }] });
  const three = [s(1, 'https://n1.example.org/x', '2026-12-08'), s(2, 'https://n2.example.org/x'), s(3, 'https://n3.example.org/x')];
  assert.deepEqual(check(three), { ok: true, fresh: 3, dated: 1, since: '2026-12-03', originals: 3, excluded: { topic: 0, other: 0, dup: 0, old: 0 } });
  assert.equal(check(three.slice(0, 2)).ok, false);
  assert.equal(check(three.map(x => ({ ...x, publishedAt: null }))).ok, false);                       // nothing dated
  assert.equal(check([...three.slice(0, 2), s(3, 'https://OLD.example.org/a', '2026-12-08')]).ok, false);   // known URL: normalised host, query, hash, slash
  assert.equal(check([...three.slice(0, 2), s(3, 'https://seen.example.org/b/', '2026-12-08')]).ok, false); // seen in the last 90 days
  assert.equal(check([...three.slice(0, 2), s(3, 'https://n3.example.org/x', '2026-12-03')]).ok, false);   // published on or before the last post
  assert.equal(check([...three.slice(0, 2), s(3, 'https://n3.example.org/x', '2026-12-08', 'snippet')]).ok, false);
  assert.equal(normalizeUrl('https://Example.org/A/b/?utm_source=x&fbclid=1&ref=t#z'), normalizeUrl('https://example.org/A/b'));
  assert.equal(normalizeUrl('https://n.example.org/articleView.html?b=2&idxno=123'), normalizeUrl('https://n.example.org/articleView.html?idxno=123&b=2&utm_medium=m'));
  assert.notEqual(normalizeUrl('https://n.example.org/articleView.html?idxno=123'), normalizeUrl('https://n.example.org/articleView.html?idxno=124'));
  // articles told apart only by their query are different articles; the same article twice counts once
  const byQuery = [1, 2, 3].map(i => s(i, `https://n.example.org/articleView.html?idxno=${i}&utm_source=a`, '2026-12-08'));
  assert.equal(check(byQuery).fresh, 3);
  assert.equal(check([...byQuery.slice(0, 2), s(3, 'https://n.example.org/articleView.html?idxno=1', '2026-12-08'), s(4, 'https://n.example.org/articleView.html/?idxno=2&fbclid=z')]).fresh, 2);
});

let dir, store, now, submitter, notices, schedulers;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sched-')); now = Date.parse('2026-12-09T03:00:00Z'); store = createInsightsStore({ file: join(dir, 'i.sqlite'), clock: () => new Date(now) }); submitter = createInsightSubmitter({ store, leakGuard: createLeakGuard() }); notices = []; schedulers = []; });
afterEach(() => { for (const s of schedulers) s.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
const scheduler = (deps = {}) => { const s = createInsightScheduler({ store, submitter, clock: () => new Date(now), notify: async e => { notices.push(e); }, ...deps }, { auto: false }); schedulers.push(s); return s; };
const enable = () => store.setSchedule({ enabled: true, ...base });
const jobsOf = trigger => store.listJobs().filter(j => j.trigger === trigger);

test('settings: off by default, one row, one or two weekdays, HH:MM; turning on marks the latest slot as handled', () => {
  assert.deepEqual(store.getSchedule(), { enabled: false, days: [0, 1, 2, 3, 4, 5, 6], times: ['09:00', '14:00', '20:00'], time: '09:00', perDay: 3, autoRegister: true, indexAllowed: false, suggestDaily: true, lastSuggestSlot: null, lastSuggestOutcome: null, lastSlot: null, lastOutcome: null, lastAt: null });
  for (const bad of [{ days: [] }, { days: [1, 2, 3, 4, 5, 6, 0, 1] }, { times: ['09:00', '10:00'] }, { times: ['09:00', '14:00', '20:00', '23:00'] }, { times: ['09:00', '09:00'] }, { times: [] }, { perDay: 4 }, { perDay: 0 }, { autoRegister: 'yes' }, { days: [1, 1] }, { days: [7] }, { days: [1.5] }, { time: '3:30' }, { time: '24:00' }, { enabled: 'yes' }]) assert.throws(() => store.setSchedule({ enabled: true, ...base, ...bad }), e => e.status === 400, JSON.stringify(bad));
  now = Date.parse(THU) + 60000;
  const saved = store.setSchedule({ enabled: true, days: [4, 1], time: '03:30' });
  assert.deepEqual([saved.enabled, saved.days, saved.lastSlot], [true, [1, 4], THU]);
  now += 3600000; assert.equal(store.setSchedule({ enabled: true, days: [1, 4], time: '03:30' }).lastSlot, THU);
  store.setSchedule({ enabled: false, days: [1, 4], time: '03:30' });
  now = Date.parse(MON) + 60000; assert.equal(store.setSchedule({ enabled: true, days: [1, 4], time: '03:30' }).lastSlot, MON);   // off and on again: the slot passed meanwhile is not run
  now = Date.parse(THU) + 3600000;
  assert.equal(store.setSchedule({ enabled: true, days: [1, 4], time: '04:30' }).lastSlot, '2026-12-09T19:30:00.000Z');   // a new time never runs the moment it is saved
  store.recordSchedule({ outcome: 'missed' }); assert.equal(store.getSchedule().lastSlot, '2026-12-09T19:30:00.000Z');
});

test('a due slot queues one job for the longest unused enabled topic, once, even after a restart', async () => {
  const a = store.addTopic({ name: '주제 A' }), b = store.addTopic({ name: '주제 B' }); store.addTopic({ name: '주제 C' }); store.setTopicEnabled(3, false);
  now = Date.parse(THU) - 3600000; enable();
  const first = scheduler();
  assert.equal(await first.tick(), null); assert.equal(jobsOf('schedule').length, 0);
  now = Date.parse(THU);
  const outcome = await first.tick(), job = jobsOf('schedule')[0];
  assert.equal(outcome, `queued:${job.code}`); assert.equal(job.topicId, a.id); assert.equal(job.state, 'queued');
  assert.equal(store.getSchedule().lastOutcome, outcome); assert.equal(store.getSchedule().lastSlot, THU);
  assert.equal(await first.tick(), null); assert.equal(await scheduler().tick(), null);   // same minute, and a restarted scheduler
  assert.equal(jobsOf('schedule').length, 1);
  store.db.prepare('UPDATE insight_schedule SET lastSlot=?').run(null);                   // a crash between submit and record: the request key still makes it one job
  store.setTopicEnabled(a.id, false); store.setTopicEnabled(b.id, false);                  // and a topic that turned unusable meanwhile cannot cause a wrong skip
  assert.equal(await scheduler().tick(), outcome); assert.equal(jobsOf('schedule').length, 1); assert.deepEqual(notices, []);
  store.setTopicEnabled(a.id, true); store.setTopicEnabled(b.id, true);
  assert.equal(store.getJob(job.id).requestKey, `schedule:${THU}`);
  assert.deepEqual(notices, []);
  // the next slot picks the other topic: the first one was just used
  store.setState(job.id, 'failed', { failure: 'no_news' }); now = Date.parse(MON);
  await scheduler().tick();
  assert.deepEqual(jobsOf('schedule').map(j => j.topicId).sort(), [a.id, b.id]);
});

test('a running job retries within the grace time; a missed slot is only recorded; off and no topics do nothing', async () => {
  store.addTopic({ name: '주제 A' }); now = Date.parse(THU) - 3600000; enable();
  const running = store.createJob({ topicText: '수동 작업', trigger: 'web', requestKey: 'web:manual-1' }).job;
  now = Date.parse(THU); const s = scheduler();
  assert.equal(await s.tick(), null); assert.notEqual(store.getSchedule().lastSlot, THU);
  now += 3 * 3600000; store.setState(running.id, 'failed', { failure: 'timeout' });
  assert.match(await s.tick(), /^queued:/); assert.equal(store.getSchedule().lastSlot, THU);
  // missed: older than six hours, no job, no notice
  store.setState(jobsOf('schedule')[0].id, 'failed', { failure: 'no_news' });
  now = Date.parse(MON) + GRACE + 60000;
  assert.equal(await s.tick(), 'missed'); assert.equal(store.getSchedule().lastSlot, MON); assert.equal(jobsOf('schedule').length, 1); assert.deepEqual(notices, []);
  // off
  store.setSchedule({ enabled: false, ...base }); now = Date.parse('2026-12-16T18:30:00Z'); assert.equal(await s.tick(), null);
  // no enabled topic
  store.setSchedule({ enabled: true, ...base }); store.setTopicEnabled(1, false); now = Date.parse('2026-12-20T18:30:00Z') + 0;
  store.db.prepare('UPDATE insight_schedule SET lastSlot=?').run('2026-12-16T18:30:00.000Z');
  assert.equal(await s.tick(), 'skipped_no_topic'); assert.deepEqual(notices, []);
});

test('day limit and a full review shelf use up the slot and tell Nijika once; a banned topic word is reported without its name', async () => {
  store.addTopic({ name: '주제 A' }); now = Date.parse(THU) - 3600000; enable();
  store.setSchedule({ perDay: 2 });
  for (let i = 0; i < 2; i++) { const j = store.createJob({ topicText: '수동' + i, trigger: 'web', requestKey: 'web:full-' + i + 'xx' }).job; store.setState(j.id, 'stored'); }
  now = Date.parse(THU); const s = scheduler();
  assert.equal(await s.tick(), 'skipped_limit');
  assert.equal(jobsOf('schedule').length, 0); assert.equal(store.getSchedule().lastSlot, THU); assert.equal(await s.tick(), null);
  assert.equal(notices.length, 1); assert.equal(notices[0].kind, 'skipped_limit'); assert.equal(notices[0].next, MON); assert.match(notices[0].reason, /2편/);
  for (const [reason, kind] of [['reviews', 'skipped_reviews'], ['leak', 'skipped_leak'], ['no_topic', 'skipped_no_topic']]) {
    store.db.prepare('UPDATE insight_schedule SET lastSlot=?').run(null); notices.length = 0;
    const fake = { submit: () => ({ ok: false, reason, status: 409, reply: '이유예요.' }) };
    assert.equal(await scheduler({ submitter: fake }).tick(), kind);
    assert.deepEqual(notices.map(n => n.kind), [kind]);
    if (kind === 'skipped_leak') assert.deepEqual(Object.keys(notices[0]).sort(), ['kind', 'next', 'reason', 'topicId']);
  }
});

test('the scheduler takes exactly {store, submitter, clock, notify}', () => {
  assert.deepEqual([...SCHEDULER_DEPENDENCIES], ['store', 'submitter', 'clock', 'notify']);
  for (const extra of ['library', 'planner', 'ideas', 'upstream', 'chatStore']) assert.throws(() => createInsightScheduler({ store, submitter, [extra]: {} }, { auto: false }), new RegExp(extra));
});

test('intake refusals carry a reason code', () => {
  store.setSchedule({ perDay: 2 });
  const create = n => store.createJob({ topicText: '주제' + n, trigger: 'web', requestKey: 'web:reason-' + n + 'xx' }).job;
  const j = create(1);
  assert.throws(() => create(2), e => e.reason === 'running' && e.status === 409);
  store.setState(j.id, 'stored'); const j2 = create(3); store.setState(j2.id, 'stored');
  assert.throws(() => create(4), e => e.reason === 'day' && e.status === 429);
  assert.equal(submitter.submit({ text: '모래게임즈 일정', trigger: 'chat', requestKey: 'chat:abcd' }).reason, 'leak');
  assert.equal(submitter.submit({ topicId: 99, trigger: 'chat', requestKey: 'chat:abce' }).reason, 'no_topic');
});

test('five open reviews refuse with the reviews reason', () => {
  for (let i = 0; i < 5; i++) {
    now += 86400000;
    const j = store.createJob({ topicText: '검토' + i, trigger: 'web', requestKey: 'web:shelf-' + i + 'xx' }).job;
    store.saveReview(j.id, { title: '제목' + i, summary: '요약', body: '본문 [1].', tags: [], sources: [{ n: 1, title: '자료', url: 'https://a.example.org/' + i, method: 'original' }] });
  }
  now += 86400000;
  assert.throws(() => store.createJob({ topicText: '여섯째', trigger: 'web', requestKey: 'web:shelf-6xx' }), e => e.reason === 'reviews');
});

test('topic history, editing only direction and excluded words, and the latest job per topic', () => {
  const topic = store.addTopic({ name: '주제 A', direction: '처음', exclude: ['가'] });
  assert.equal(store.topicHistory(topic.id), null);
  const job = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'schedule', requestKey: 'schedule:h1' }).job;
  store.saveReview(job.id, { title: '제목', summary: '요약', body: '본문 [1].', tags: [], sources: [{ n: 1, title: '자료', url: 'https://a.example.org/one', method: 'original' }] });
  const history = store.topicHistory(topic.id);
  assert.deepEqual(history, { latestAt: new Date(now).toISOString(), urls: ['https://a.example.org/one'] });
  assert.equal(store.topicHistory(topic.id, job.id), null);   // the job itself does not count
  const edited = store.updateTopic(topic.id, { direction: '바뀐 방향', exclude: ['나', '다'] });
  assert.deepEqual([edited.name, edited.direction, edited.exclude], ['주제 A', '바뀐 방향', ['나', '다']]);
  assert.throws(() => store.updateTopic(topic.id, { direction: 'x'.repeat(301), exclude: [] }), e => e.status === 400);
  assert.throws(() => store.updateTopic(99, { direction: '', exclude: [] }), e => e.status === 404);
  assert.deepEqual(store.topicLastJobs().map(j => [j.topicId, j.trigger, j.state]), [[topic.id, 'schedule', 'stored']]);
});

test('admin API: schedule read and write, topic list in next-up order, topic edit with the leak check', async () => {
  store.addTopic({ name: '주제 A' }); store.addTopic({ name: '주제 B' }); store.setTopicEnabled(1, false);
  now = Date.parse(THU) + 3600000;
  const routes = createInsightRoutes({ store, submitter, runner: { status: () => ({}), kick() {} }, leakGuard: createLeakGuard(), clock: () => new Date(now) });
  const call = async (path, method, input) => { let out; await routes({ req: { user: { id: 'owner' }, url: path, headers: {} }, res: {}, path: '/api/chat/insights' + path, method, body: async () => input, json: (_r, status, value) => { out = { status, value }; } }); return out; };
  assert.equal((await call('/schedule', 'GET')).value.schedule.enabled, false);
  const put = (await call('/schedule', 'PUT', { enabled: true, days: [1, 4], time: '03:30' })).value.schedule;
  assert.deepEqual([put.enabled, put.next, put.nextTopic], [true, MON, '주제 B']);
  await assert.rejects(call('/schedule', 'PUT', { enabled: true, days: [1, 2, 3, 4, 5, 6, 0, 1], time: '03:30' }), e => e.status === 400);
  const list = (await call('/topics', 'GET')).value.topics;
  assert.deepEqual(list.map(t => [t.id, t.nextUp]), [[2, 1], [1, null]]);
  assert.equal((await call('/topics/2', 'PATCH', { direction: '새 방향', exclude: ['제외'] })).value.topic.direction, '새 방향');
  await assert.rejects(call('/topics/2', 'PATCH', { direction: '모래게임즈 얘기', exclude: [] }), e => e.status === 400);
  assert.equal((await call('/topics/2', 'PATCH', { enabled: false })).value.topic.enabled, false);
  const only = (await call('/topics/2', 'PATCH', { exclude: ['하나'] })).value.topic;       // one side only: the other keeps its value
  assert.deepEqual([only.direction, only.exclude], ['새 방향', ['하나']]);
  const other = (await call('/topics/2', 'PATCH', { direction: '다른 방향' })).value.topic;
  assert.deepEqual([other.direction, other.exclude], ['다른 방향', ['하나']]);
});

// ---- the news check inside the runner (fake model, fake search, fake clock)
const hosts = ['alpha', 'beta', 'gamma', 'delta'];
const found = hosts.map((h, i) => ({ title: `자료 ${i + 1}`, url: `https://${h}.example.org/post/${i + 1}`, snippet: SOURCE_TEXTS[i] }));
const publishedAt = '2026-12-10';
const runnerFor = (upstream, results = found) => createResearchRunner({
  upstream, search: async () => results,
  fetchSource: async url => { const i = results.findIndex(r => r.url === url); if (i === 3) throw new Error('blocked'); return { title: results[i].title, url, publisher: 'p' + i, publishedAt, text: SOURCE_TEXTS[i] }; },
  store, clock: () => new Date(now), isBusy: () => false, lock: createBackgroundLock(), notify: async e => { notices.push(e); }
}, { leakGuard: createLeakGuard(), auto: false });
function topicWithPost(urls) {
  const topic = store.addTopic({ name: '로컬 모델' });
  const old = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'web', requestKey: 'web:old-post-xx' }).job;
  store.saveReview(old.id, { title: '지난 글', summary: '요약', body: '본문 [1].', tags: [], sources: urls.map((url, i) => ({ n: i + 1, title: '자료', url, method: 'original' })) });
  now += 86400000;
  return topic;
}

test('an automatic run with no news since the last post ends as failed(no_news): not counted, Nijika told, no model writing', async () => {
  const topic = topicWithPost(found.slice(0, 3).map(r => r.url));
  const job = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'schedule', requestKey: 'schedule:t1' }).job;
  const upstream = fakeUpstream(), runner = runnerFor(upstream);
  await runner.tick(); runner.close();
  const done = store.getJob(job.id);
  assert.deepEqual([done.state, done.failure], ['failed', 'no_news']);
  assert.ok(upstream.calls.every(c => !c.messages[0].content.includes('문단 개요를 만들어요')));       // stopped before the outline
  assert.ok(upstream.calls[0].messages[0].content.includes('2026-12-09 이후 소식 위주'));
  assert.equal(notices[0].reason, 'no_news'); assert.equal(notices[0].text, '지난 글 이후 새 소식이 적어요');
  // failed jobs are not counted: the day still has room for the owner's own request
  assert.equal(store.createJob({ topicText: '다른 주제', trigger: 'web', requestKey: 'web:after-no-news' }).duplicate, false);
});

test('enough new originals pass; a first post and a handwritten request are never judged', async () => {
  const fresh = found.map(r => ({ ...r, url: r.url.replace('.example.org', '-new.example.org') }));
  const topic = topicWithPost(found.map(r => r.url));
  const auto = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'schedule', requestKey: 'schedule:t2' }).job;
  await runnerFor(fakeUpstream(), fresh).tick();
  assert.equal(store.getJob(auto.id).state, 'stored');
  // handwritten request on the same topic with the same old sources: no news check (the gate may still object, but never no_news)
  store.setState(auto.id, 'withdrawn'); now += 86400000;
  const manual = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'web', requestKey: 'web:manual-xx1' });
  const upstream = fakeUpstream(); await runnerFor(upstream).tick();
  assert.notEqual(store.getJob(manual.job.id).failure, 'no_news');
  assert.ok(!upstream.calls[0].messages[0].content.includes('이후 소식 위주'));
});

test('a no_news job keeps its numbers (findings) and its pack, stays failed and quiet, and a too_few_sources job keeps the first two numbers', async () => {
  const topic = topicWithPost(found.slice(0, 3).map(r => r.url));
  const job = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'schedule', requestKey: 'schedule:f1' }).job;
  await runnerFor(fakeUpstream()).tick();
  const done = store.getJob(job.id);
  assert.deepEqual([done.state, done.failure], ['failed', 'no_news']);
  assert.deepEqual(done.findings, { pages: 4, originals: 3, fresh: 0, dated: 0, since: '2026-12-09', excluded: { topic: 3, other: 0, dup: 0, old: 0 }, need: { minNew: 3, minDated: 1 } });
  assert.equal(done.pack.length, 4);
  assert.equal(store.claimNextReport(), null);   // QUIET_ROUND: an automatic no_news is not reported job by job
  const second = store.createJob({ topicText: '자료 없는 주제', trigger: 'web', requestKey: 'web:f2-xxxx' }).job;
  const dead = createResearchRunner({ upstream: fakeUpstream(), search: async () => found, fetchSource: async () => { throw new Error('nope'); }, store, clock: () => new Date(now), isBusy: () => false, lock: createBackgroundLock(), notify: async () => {} }, { leakGuard: createLeakGuard(), auto: false });
  await dead.tick(); dead.close();
  const few = store.getJob(second.id);
  assert.deepEqual([few.state, few.failure], ['failed', 'too_few_sources']);
  assert.deepEqual(few.findings, { pages: 4, originals: 0 }); assert.equal(few.pack, null);
});

test('the admin job list and detail carry findings and still leave the pack out', async () => {
  const topic = topicWithPost(found.slice(0, 3).map(r => r.url));
  const job = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'schedule', requestKey: 'schedule:f3' }).job;
  await runnerFor(fakeUpstream()).tick();
  const routes = createInsightRoutes({ store, submitter: {}, runner: { status: () => ({}), kick() {} }, leakGuard: createLeakGuard(), clock: () => new Date(now) });
  const call = async path => { let out; await routes({ req: { user: { id: 'owner' }, url: path, headers: {} }, res: {}, path: '/api/chat/insights' + path, method: 'GET', body: async () => ({}), json: (_r, status, value) => { out = { status, value }; } }); return out; };
  const listed = (await call('/jobs')).value.jobs.find(j => j.id === job.id), detail = (await call(`/jobs/${job.code}`)).value.job;
  for (const view of [listed, detail]) { assert.equal(view.findings.originals, 3); assert.equal(view.findings.excluded.topic, 3); assert.ok(!('pack' in view)); }
});

// ---- other topics' sources count as «past» only inside crossDays (spec §14.3)
function crossSetup(ageDays) {
  const mine = store.addTopic({ name: '내 주제' }), theirs = store.addTopic({ name: '다른 주제' });
  const post = (topic, key, urls) => { const j = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'web', requestKey: key }).job; store.saveReview(j.id, { title: '글', summary: '요약', body: '본문 [1].', tags: [], sources: urls.map((url, i) => ({ n: i + 1, title: '자료', url, method: 'original' })) }); };
  post(theirs, 'web:cross-other-1', found.slice(0, 3).map(r => r.url));
  post(mine, 'web:cross-mine-01', ['https://mine-old.example.org/a']);
  now += ageDays * 86400000;
  return store.createJob({ topicId: mine.id, topicText: mine.name, trigger: 'schedule', requestKey: 'schedule:cross' }).job;
}
test('another topic\'s sources from 8 days ago are no longer «past»: the run is not stopped as no_news', async () => {
  const job = crossSetup(8);
  await runnerFor(fakeUpstream()).tick();
  const done = store.getJob(job.id);
  assert.notEqual(done.failure, 'no_news'); assert.equal(done.findings, null); assert.ok(done.pack);
});
test('another topic\'s sources from 2 days ago still count as past: no_news with «other» counted', async () => {
  const job = crossSetup(2);
  await runnerFor(fakeUpstream()).tick();
  const done = store.getJob(job.id);
  assert.equal(done.failure, 'no_news'); assert.equal(done.findings.excluded.other, 3); assert.equal(done.findings.excluded.topic, 0); assert.equal(done.findings.fresh, 0);
});
test('crossDays 90 behaves as before: 8-day-old sources of another topic still stop the run', async () => {
  const job = crossSetup(8);
  const limits = { ...LIMITS, freshness: { ...LIMITS.freshness, crossDays: 90 } };
  const runner = createResearchRunner({ upstream: fakeUpstream(), search: async () => found, fetchSource: async url => { const i = found.findIndex(r => r.url === url); if (i === 3) throw new Error('blocked'); return { title: found[i].title, url, publisher: 'p' + i, publishedAt, text: SOURCE_TEXTS[i] }; }, store, clock: () => new Date(now), isBusy: () => false, lock: createBackgroundLock(), notify: async () => {} }, { leakGuard: createLeakGuard(), auto: false, limits });
  await runner.tick(); runner.close();
  const done = store.getJob(job.id);
  assert.equal(done.failure, 'no_news'); assert.equal(done.findings.excluded.other, 3);
});

test('an automatic run on a topic with no earlier post is not judged', async () => {
  const topic = store.addTopic({ name: '새 주제' });
  const job = store.createJob({ topicId: topic.id, topicText: topic.name, trigger: 'schedule', requestKey: 'schedule:t3' }).job;
  const upstream = fakeUpstream(); await runnerFor(upstream).tick();
  assert.notEqual(store.getJob(job.id).failure, 'no_news'); assert.ok(!upstream.calls[0].messages[0].content.includes('이후 소식 위주'));
});

test('freshness counts: a post of this topic is «topic» whatever the age, one reason per original, and the numbers add up to the originals', () => {
  const s = (n, url, publishedAt = null, method = 'original') => ({ n, url, publishedAt, method });
  const history = { latestAt: '2026-12-03T05:00:00.000Z', urls: ['https://topic.example.org/a', 'https://both.example.org/c'] };
  const recent = [{ id: 'p', urls: ['https://other.example.org/b', 'https://both.example.org/c/'] }];
  const pack = [
    s(1, 'https://topic.example.org/a/', '2026-12-08'),   // this topic's earlier post
    s(2, 'https://other.example.org/b', '2026-12-08'),    // another topic's post in the window
    s(3, 'https://both.example.org/c', '2026-12-08'),     // in both: counted once, as «topic»
    s(4, 'https://new.example.org/x', '2026-12-08'),      // fresh
    s(5, 'https://new.example.org/x/?utm_source=a', '2026-12-08'),   // the same article again
    s(6, 'https://stale.example.org/y', '2026-12-03'),    // not after the last post
    s(7, 'https://snip.example.org/z', null, 'snippet')   // not an original: not counted at all
  ];
  const out = judgeFreshness({ pack, history, recent });
  assert.deepEqual(out.excluded, { topic: 2, other: 1, dup: 1, old: 1 });
  assert.equal(out.originals, 6); assert.equal(out.fresh, 1);
  assert.equal(out.fresh + Object.values(out.excluded).reduce((a, b) => a + b, 0), out.originals);
});

// ---- three slots a day (spec §14.1)
const SLOTS = ['09:00', '14:00', '20:00'], DAILY = { days: [0, 1, 2, 3, 4, 5, 6], times: SLOTS };
const kst = (day, hm) => new Date(Date.parse(`2026-12-${day}T${hm}:00+09:00`)).toISOString();

test('slots: latest and next across three times a day, in any order, over midnight, and the old single `time` still works', () => {
  const f = (iso, p) => p({ now: new Date(iso), ...DAILY });
  assert.equal(f(kst(14, '09:00'), latestSlot), kst(14, '09:00'));
  assert.equal(f(kst(14, '13:59'), latestSlot), kst(14, '09:00'));
  assert.equal(f(kst(14, '14:00'), latestSlot), kst(14, '14:00'));
  assert.equal(f(kst(14, '23:30'), latestSlot), kst(14, '20:00'));
  assert.equal(f(kst(14, '08:00'), latestSlot), kst(13, '20:00'));       // before the first slot: yesterday's last
  assert.equal(f(kst(14, '09:00'), nextSlot), kst(14, '14:00'));
  assert.equal(f(kst(14, '20:00'), nextSlot), kst(15, '09:00'));
  assert.equal(latestSlot({ now: new Date(kst(14, '15:00')), days: DAILY.days, times: ['20:00', '09:00', '14:00'] }), kst(14, '14:00'));
  assert.equal(latestSlot({ now: new Date(kst(14, '15:00')), days: [1], time: '03:30' }), kst(14, '03:30'));   // legacy input
  assert.equal(slotGapsOk(['09:00', '14:00', '20:00'], 90), true); assert.equal(slotGapsOk(['09:00', '10:00'], 90), false);
  assert.equal(slotGapsOk(['00:30', '23:30'], 90), false); assert.equal(slotGapsOk(['12:00'], 90), true);   // the wrap to the next day counts
  const handled = kst(14, '09:00');
  assert.equal(dueSlot({ now: new Date(kst(14, '14:05')), ...DAILY, lastSlot: handled, graceMs: GRACE }).state, 'due');
  assert.equal(dueSlot({ now: new Date(kst(14, '14:05')), ...DAILY, lastSlot: kst(14, '14:00'), graceMs: GRACE }).state, 'idle');
  assert.equal(dueSlot({ now: new Date(kst(14, '17:30')), ...DAILY, lastSlot: handled, graceMs: GRACE }).state, 'missed');   // 3.5 h late > 3 h grace
});

test('three slots in one day queue three topics in turn, then the day limit shuts the fourth (manual too)', async () => {
  for (const n of ['A', 'B', 'C', 'D']) store.addTopic({ name: '주제 ' + n });
  now = Date.parse(kst(14, '08:00')); store.setSchedule({ enabled: true, ...DAILY });
  const s = scheduler(); const seen = [];
  for (const hm of SLOTS) {
    now = Date.parse(kst(14, hm)) + 60000;
    const out = await s.tick(); assert.match(out, /^queued:/, hm);
    const job = jobsOf('schedule')[0]; seen.push(job.topicText); assert.equal(job.createdAt.slice(0, 10) === new Date(now).toISOString().slice(0, 10), true);
    store.setState(job.id, 'stored'); assert.equal(await s.tick(), null);
  }
  assert.deepEqual(seen, ['주제 A', '주제 B', '주제 C']);
  assert.throws(() => store.createJob({ topicText: '수동', trigger: 'web', requestKey: 'web:manual-4th' }), e => e.reason === 'day');
  now = Date.parse(kst(15, '09:00')) + 60000;
  store.db.prepare("UPDATE insight_posts SET status='published'").run();
  assert.match(await s.tick(), /^queued:/); assert.equal(jobsOf('schedule')[0].topicText, '주제 D');   // next day, the longest unused topic
});

test('a no_news slot does not use up the day: failed jobs are not counted', async () => {
  for (const n of ['A', 'B', 'C', 'D']) store.addTopic({ name: '주제 ' + n });
  now = Date.parse(kst(14, '08:00')); store.setSchedule({ enabled: true, ...DAILY }); const s = scheduler();
  for (const hm of SLOTS) { now = Date.parse(kst(14, hm)) + 60000; assert.match(await s.tick(), /^queued:/); store.setState(jobsOf('schedule')[0].id, 'failed', { failure: 'no_news' }); }
  assert.equal(store.createJob({ topicText: '수동 글', trigger: 'web', requestKey: 'web:manual-ok1' }).duplicate, false);
});

test('settings: the old single time and weekdays migrate to three daily slots; an enabled run does not fire on deploy', () => {
  const file = join(dir, 'old.sqlite');
  const { DatabaseSync } = sqlite;
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE insight_schedule (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER NOT NULL DEFAULT 0, days TEXT NOT NULL, time TEXT NOT NULL, lastSlot TEXT, lastOutcome TEXT, lastAt TEXT)");
  db.prepare("INSERT INTO insight_schedule (id,enabled,days,time,lastSlot,lastOutcome,lastAt) VALUES (1,1,'[1,4]','03:30','2026-12-09T18:30:00.000Z','queued:ABCD','2026-12-10T03:30:00.000Z')").run(); db.close();
  now = Date.parse(kst(14, '10:00'));
  const migrated = createInsightsStore({ file, clock: () => new Date(now) });
  const got = migrated.getSchedule();
  assert.deepEqual([got.enabled, got.days, got.times, got.perDay, got.autoRegister, got.lastSlot, got.lastOutcome], [true, [0, 1, 2, 3, 4, 5, 6], SLOTS, 3, true, kst(14, '09:00'), 'queued:ABCD']);
  migrated.close();
  const again = createInsightsStore({ file, clock: () => new Date(now) });   // a second start changes nothing
  assert.deepEqual(again.getSchedule().times, SLOTS); again.close();
  // a legacy client that sends only {enabled, days, time} still works: that one time becomes the only slot
  const legacy = store.setSchedule({ enabled: true, days: [1, 4], time: '03:30' });
  assert.deepEqual([legacy.times, legacy.days, legacy.perDay], [['03:30'], [1, 4], 3]);
});

test('setSchedule refuses: gap under 90 minutes, a repeated time, four times, a perDay outside 1~3; each leaves the settings untouched', () => {
  store.setSchedule({ enabled: false, ...DAILY });
  const before = JSON.stringify(store.getSchedule());
  for (const bad of [{ times: ['09:00', '10:29'] }, { times: ['09:00', '09:00'] }, { times: ['06:00', '09:00', '14:00', '20:00'] }, { times: ['22:00', '23:00'] }, { times: ['23:30', '00:30'] }, { perDay: 0 }, { perDay: 4 }, { perDay: 1.5 }, { times: ['9:00'] }]) assert.throws(() => store.setSchedule({ enabled: true, ...bad }), e => e.status === 400, JSON.stringify(bad));
  assert.equal(JSON.stringify(store.getSchedule()), before);
  assert.deepEqual(store.setSchedule({ times: ['09:00', '10:30'] }).times, ['09:00', '10:30']);   // exactly 90 minutes is fine
});

test('the gap rule only looks at slots that really follow each other: the night wrap counts only when the next day also runs', () => {
  assert.equal(slotGapsOk(['00:30', '23:30'], 90, [0, 1, 2, 3, 4, 5, 6]), false);
  assert.equal(slotGapsOk(['00:30', '23:30'], 90, [1]), true);          // Monday only: 23:30 is never followed by a Tuesday 00:30
  assert.equal(slotGapsOk(['00:30', '23:30'], 90, [1, 3]), true);
  assert.equal(slotGapsOk(['00:30', '23:30'], 90, [6, 0]), false);      // Saturday then Sunday follow each other
  assert.equal(slotGapsOk(['00:30', '23:30'], 90, [0, 6]), false);      // the same pair, listed the other way round
  assert.equal(slotGapsOk(['09:00', '09:30'], 90, [1]), false);         // inside one day it always counts
  assert.doesNotThrow(() => store.setSchedule({ enabled: false, days: [2], times: ['00:30', '23:30'] }));
});

test('the migration is one transaction and per-column: a half-done start is finished by the next start, and a failure leaves nothing behind', () => {
  const file = join(dir, 'half.sqlite');
  const db = new sqlite.DatabaseSync(file);
  db.exec("CREATE TABLE insight_schedule (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER NOT NULL DEFAULT 0, days TEXT NOT NULL, time TEXT NOT NULL, lastSlot TEXT, lastOutcome TEXT, lastAt TEXT, times TEXT)");   // `times` added, the rest not
  db.exec("CREATE TABLE insight_topics (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, direction TEXT NOT NULL, exclude TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, lastUsedAt TEXT, createdAt TEXT NOT NULL)");
  db.exec("INSERT INTO insight_topics (name,direction,exclude,createdAt) VALUES ('옛 주제','','[]','2026-12-01T00:00:00Z')");
  db.prepare("INSERT INTO insight_schedule (id,enabled,days,time) VALUES (1,0,'[1,4]','03:30')").run(); db.close();
  const done = createInsightsStore({ file, clock: () => new Date(now) });
  assert.deepEqual([done.getSchedule().times, done.getSchedule().days.length, done.getSchedule().perDay, done.getSchedule().autoRegister, done.listTopics()[0].source], [SLOTS, 7, 3, true, 'owner']);
  done.close();
  // a failure inside the migration rolls everything back
  const broken = join(dir, 'broken.sqlite'), bad = new sqlite.DatabaseSync(broken);
  bad.exec("CREATE TABLE insight_schedule (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER NOT NULL DEFAULT 0, days TEXT NOT NULL, time TEXT NOT NULL, lastSlot TEXT, lastOutcome TEXT, lastAt TEXT)");
  bad.exec("CREATE VIEW insight_topics AS SELECT 1 AS id"); bad.close();   // CREATE TABLE IF NOT EXISTS skips it, and ALTER on a view fails
  assert.throws(() => createInsightsStore({ file: broken, clock: () => new Date(now) }));
  const check = new sqlite.DatabaseSync(broken); assert.equal(check.prepare('PRAGMA table_info(insight_schedule)').all().some(c => c.name === 'times'), false); check.close();
});

test('a slot held up by a running job says «busy»; past the grace time it ends as missed_busy, and a slot nobody saw ends as missed', async () => {
  store.addTopic({ name: '주제 A' }); now = Date.parse(kst(14, '08:00')); store.setSchedule({ enabled: true, ...DAILY }); const s = scheduler();
  const running = store.createJob({ topicText: '수동 글', trigger: 'web', requestKey: 'web:busy-run1' }).job;
  now = Date.parse(kst(14, '09:00')) + 60000; assert.equal(await s.tick(), null);
  assert.equal(store.getSchedule().lastOutcome, 'busy'); assert.notEqual(store.getSchedule().lastSlot, kst(14, '09:00'));   // the slot stays open
  now = Date.parse(kst(14, '09:00')) + GRACE + 120000; assert.equal(await s.tick(), 'missed_busy');
  store.setState(running.id, 'failed', { failure: 'x' });
  now = Date.parse(kst(15, '09:00')) + GRACE + 120000; assert.equal(await s.tick(), 'missed');   // the server was not looking at all
});

// ---- follow-up: no news → the next topic in the same round (spec §14.2)

const NINE = kst(14, '09:00');
const round = (names = ['A', 'B', 'C', 'D'], deps = {}) => { for (const n of names) store.addTopic({ name: '주제 ' + n }); now = Date.parse(kst(14, '08:00')); store.setSchedule({ enabled: true, ...DAILY }); now = Date.parse(NINE) + 60000; return scheduler(deps); };
const attemptsOf = slot => [1, 2, 3, 4].map(n => store.getJobByRequestKey(n === 1 ? `schedule:${slot}` : `schedule:${slot}:${n}`)).filter(Boolean);
const noNews = (job, failure = 'no_news') => store.setState(job.id, 'failed', { failure });

test('follow-up: a first try with no news is followed by the next topic under the key «:2», never the topic already tried', async () => {
  const s = round();
  assert.match(await s.tick(), /^queued:/); assert.equal(await s.tick(), null);   // still running: wait
  noNews(attemptsOf(NINE)[0]);
  const out = await s.tick(), [first, second] = attemptsOf(NINE);
  assert.equal(out, `queued:${second.code}`); assert.equal(second.requestKey, `schedule:${NINE}:2`); assert.equal(second.trigger, 'schedule');
  assert.deepEqual([first.topicText, second.topicText], ['주제 A', '주제 B']); assert.equal(store.getSchedule().lastOutcome, out); assert.deepEqual(notices, []);
  assert.equal(await s.tick(), null); assert.equal(attemptsOf(NINE).length, 2);
  noNews(second); await s.tick();
  assert.deepEqual(attemptsOf(NINE).map(j => j.topicText), ['주제 A', '주제 B', '주제 C']);
  // the topics that had no news go to the back of the line: the next round starts with the one not used yet
  store.setState(attemptsOf(NINE)[2].id, 'stored'); now = Date.parse(kst(14, '14:00')) + 60000;
  await s.tick(); assert.equal(jobsOf('schedule').find(j => j.requestKey === `schedule:${kst(14, '14:00')}`).topicText, '주제 D');
});

test('follow-up: too_few_sources is treated like no_news; anything else (stored, held, another failure) ends the round', async () => {
  const s = round();
  await s.tick(); noNews(attemptsOf(NINE)[0], 'too_few_sources'); await s.tick();
  assert.equal(attemptsOf(NINE).length, 2);
  for (const end of [j => store.setState(j.id, 'stored'), j => store.setState(j.id, 'held', { failure: 'check_failed' }), j => noNews(j, 'timeout'), j => noNews(j, 'model_error')]) {
    end(attemptsOf(NINE).at(-1)); assert.equal(await s.tick(), null); assert.equal(attemptsOf(NINE).length, 2); assert.deepEqual(notices, []);
    store.db.prepare("UPDATE insight_jobs SET state='queued', failure=NULL WHERE id=?").run(attemptsOf(NINE).at(-1).id);
  }
});

test('follow-up: three tries with no news end the round with «skipped_news» and one notice, then nothing more', async () => {
  const s = round();
  await s.tick(); for (let i = 0; i < 2; i++) { noNews(attemptsOf(NINE).at(-1), i ? 'too_few_sources' : 'no_news'); await s.tick(); }
  assert.equal(attemptsOf(NINE).length, 3); noNews(attemptsOf(NINE)[2]);
  assert.equal(await s.tick(), 'skipped_news');
  assert.equal(store.getSchedule().lastOutcome, 'skipped_news'); assert.equal(store.getSchedule().lastSlot, NINE);
  assert.equal(notices.length, 1); assert.deepEqual(notices[0], { kind: 'skipped_news', topics: ['주제 A', '주제 B', '주제 C'], next: kst(14, '14:00') });
  assert.equal(await s.tick(), null); assert.equal(await scheduler().tick(), null); assert.equal(notices.length, 1); assert.equal(attemptsOf(NINE).length, 3);
});

test('follow-up: with only two enabled topics there are two tries; a disabled topic is never used', async () => {
  const s = round(['A', 'B', 'C']); store.setTopicEnabled(3, false);
  await s.tick(); noNews(attemptsOf(NINE)[0]); await s.tick(); noNews(attemptsOf(NINE)[1]);
  assert.equal(await s.tick(), 'skipped_news'); assert.deepEqual(notices[0].topics, ['주제 A', '주제 B']); assert.equal(attemptsOf(NINE).length, 2);
  // the same with a single topic: the round ends after the first try
  const solo = scheduler(); store.setTopicEnabled(2, false); store.setSchedule({ enabled: true, ...DAILY });
  now = Date.parse(kst(14, '14:00')) + 60000; await solo.tick(); noNews(attemptsOf(kst(14, '14:00'))[0]);
  assert.equal(await solo.tick(), 'skipped_news'); assert.equal(notices.length, 2);
});

test('follow-up: past the grace time the round is given up; a new round ends the old one without more tries', async () => {
  const s = round();
  await s.tick(); noNews(attemptsOf(NINE)[0]); now = Date.parse(NINE) + GRACE + 60000;   // 12:01, the 14:00 round has not come yet
  assert.equal(await s.tick(), 'skipped_news'); assert.equal(attemptsOf(NINE).length, 1); assert.deepEqual(notices[0].topics, ['주제 A']);
  // a new round comes while the old one is still being followed: only the new round is looked at
  const t = scheduler(); store.db.prepare("UPDATE insight_schedule SET lastOutcome='queued:X'").run();
  now = Date.parse(kst(14, '14:00')) + 60000; assert.match(await t.tick(), /^queued:/);
  assert.deepEqual(attemptsOf(kst(14, '14:00')).map(j => j.topicText), ['주제 B']); assert.equal(notices.length, 1);
});

test('follow-up: a handwritten job that is running holds the next try for a minute without touching the last result; then it goes in', async () => {
  const s = round();
  await s.tick(); noNews(attemptsOf(NINE)[0]); const outcome = store.getSchedule().lastOutcome;
  const manual = store.createJob({ topicText: '수동 글', trigger: 'web', requestKey: 'web:follow-1' }).job;
  assert.equal(await s.tick(), null); assert.equal(store.getSchedule().lastOutcome, outcome); assert.equal(attemptsOf(NINE).length, 1);
  store.setState(manual.id, 'failed', { failure: 'timeout' });
  assert.match(await s.tick(), /^queued:/); assert.equal(attemptsOf(NINE).length, 2);
});

test('follow-up: a second try that already exists (a crash after submit) is never submitted again, even from a restarted scheduler', async () => {
  const s = round();
  await s.tick(); noNews(attemptsOf(NINE)[0]);
  const twin = store.createJob({ topicId: 2, topicText: '주제 B', trigger: 'schedule', requestKey: `schedule:${NINE}:2` }).job;   // submitted, then the server died before it was recorded
  assert.equal(await s.tick(), null); assert.equal(await scheduler().tick(), null); assert.equal(attemptsOf(NINE).length, 2);
  noNews(twin); assert.match(await scheduler().tick(), /^queued:/); assert.equal(attemptsOf(NINE).length, 3);
  assert.equal(jobsOf('schedule').filter(j => j.requestKey === `schedule:${NINE}:2`).length, 1);
});

test('follow-up: tries with no news do not use up the day, and the one that is written counts once; a refusal on a try is reported like a first-try refusal', async () => {
  const s = round(['A', 'B', 'C']); const counted = () => store.db.prepare("SELECT COUNT(*) n FROM insight_jobs WHERE state NOT IN ('failed','withdrawn')").get().n;
  await s.tick(); noNews(attemptsOf(NINE)[0]); await s.tick(); noNews(attemptsOf(NINE)[1]); await s.tick();
  assert.equal(counted(), 1); store.setState(attemptsOf(NINE)[2].id, 'stored');
  store.setSchedule({ perDay: 1 }); assert.throws(() => store.createJob({ topicText: '수동 글', trigger: 'web', requestKey: 'web:day-limit-1' }), e => e.reason === 'day');
  // a refusal on the second try (a full review shelf): the round ends with that outcome and the usual notice
  now = Date.parse(kst(14, '14:00')) + 60000; store.setSchedule({ perDay: 3 }); await s.tick(); noNews(attemptsOf(kst(14, '14:00'))[0]);
  const refusing = scheduler({ submitter: { submit: () => ({ ok: false, reason: 'reviews', status: 409, reply: '검토 대기 글이 5편이에요.' }) } });
  assert.equal(await refusing.tick(), 'skipped_reviews'); assert.equal(notices.at(-1).kind, 'skipped_reviews'); assert.equal(store.getSchedule().lastOutcome, 'skipped_reviews');
  assert.equal(await refusing.tick(), null);
});

test('follow-up: switching the schedule off in the middle of a round ends it with its one line and no new try; manual jobs never move on', async () => {
  const s = round(); await s.tick(); noNews(attemptsOf(NINE)[0]);
  store.setSchedule({ enabled: false, ...DAILY });
  assert.equal(await s.tick(), 'skipped_news'); assert.equal(attemptsOf(NINE).length, 1); assert.deepEqual(notices, [{ kind: 'skipped_news', topics: ['주제 A'], next: null }]);
  assert.equal(await s.tick(), null); assert.equal(notices.length, 1);
  const manual = store.createJob({ topicId: 1, topicText: '주제 A', trigger: 'web', requestKey: 'web:manual-news' }).job; store.setState(manual.id, 'failed', { failure: 'no_news' });
  assert.equal(jobsOf('schedule').length, 1);
});

test('follow-up: the round is the one of the last result, so changing the times in the middle of it does not lose it', async () => {
  const s = round(); await s.tick(); noNews(attemptsOf(NINE)[0]);
  store.setSchedule({ enabled: true, days: DAILY.days, times: ['10:00', '15:00', '21:00'] });   // moves lastSlot
  assert.notEqual(store.getSchedule().lastSlot, NINE);
  assert.match(await s.tick(), /^queued:/); assert.equal(attemptsOf(NINE).length, 2); assert.equal(attemptsOf(NINE)[1].topicText, '주제 B');
});

test('nextAttempt and pickTopic are pure: wait, done, retry and gave_up, and a topic list that can leave topics out', () => {
  const slot = NINE, soon = new Date(Date.parse(NINE) + 600000), late = new Date(Date.parse(NINE) + GRACE + 1);
  const job = (state, failure = null) => ({ state, failure }), ask = (attempts, now = soon) => nextAttempt({ attempts, now, slot, graceMs: GRACE, maxTries: 3 });
  assert.equal(ask([]), 'done');
  for (const state of ['queued', 'researching', 'outlining', 'drafting', 'checking', 'reviewing']) assert.equal(ask([job(state)]), 'wait', state);
  for (const state of ['stored', 'held', 'withdrawn', 'published']) assert.equal(ask([job(state)]), 'done', state);
  assert.equal(ask([job('failed', 'timeout')]), 'done'); assert.equal(ask([job('failed', 'no_news')]), 'retry'); assert.equal(ask([job('failed', 'too_few_sources')]), 'retry');
  assert.equal(ask([job('failed', 'no_news'), job('failed', 'no_news')]), 'retry'); assert.equal(ask([job('failed'), job('failed', 'no_news'), job('failed', 'no_news')]), 'gave_up');
  assert.equal(ask([job('failed', 'no_news')], late), 'gave_up'); assert.equal(ask([job('failed', 'no_news')], new Date(Date.parse(NINE) + GRACE)), 'retry');
  assert.equal(attemptKey(slot, 1), `schedule:${slot}`); assert.equal(attemptKey(slot, 3), `schedule:${slot}:3`);
  const t = (id, lastUsedAt = null, enabled = true) => ({ id, lastUsedAt, enabled });
  assert.equal(pickTopic([t(1), t(2), t(3)], { exclude: [1, 2] }).id, 3); assert.equal(pickTopic([t(1), t(2)], { exclude: [1, 2] }), null); assert.equal(pickTopic([t(1), t(2, null, false)], { exclude: [1] }), null);
  assert.equal(pickTopic([t(1), t(2)]).id, 1);
});

test('the admin view says how many topics a «skipped_news» round tried', async () => {
  const s = round(['A', 'B']); await s.tick(); noNews(attemptsOf(NINE)[0]); await s.tick(); noNews(attemptsOf(NINE)[1]); assert.equal(await s.tick(), 'skipped_news');
  const routes = createInsightRoutes({ store, submitter, runner: { status: () => ({}), kick() {} }, leakGuard: createLeakGuard(), clock: () => new Date(now) });
  let out; await routes({ req: { user: { id: 'owner' }, url: '/schedule', headers: {} }, res: {}, path: '/api/chat/insights/schedule', method: 'GET', body: async () => ({}), json: (_r, status, value) => { out = value; } });
  assert.equal(out.schedule.lastOutcome, 'skipped_news'); assert.equal(out.schedule.attempts, 2);
});

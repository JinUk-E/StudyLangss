import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createNewsStore, NEWS_TOPICS } from '../lib/news-store.mjs';
import { createNewsRunner, NEWS_RUNNER_DEPENDENCIES } from '../lib/stella-news/runner.mjs';
import { createNewsAutoRoutes } from '../lib/stella-news/routes.mjs';
import { checkItems, assembleReport, filterFresh, deliveryId } from '../lib/stella-news/check.mjs';
import { createBackgroundLock } from '../lib/stella-research/background-lock.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { createTelegramAgent } from '../lib/telegram-agent.mjs';
import { LIMITS } from '../lib/stella-research/limits.mjs';

const SLOT = '2026-12-10T21:00:00.000Z';            // 12/11 06:00 KST
const at = iso => new Date(iso);
const TEXT = '밀란은 일요일 경기에서 2대1로 이겼다. 이번 승리로 승점 30점이 되었다. 구단은 선수 한 명의 부상 복귀를 12월 15일로 안내했다. '.repeat(3);
const page = (n, extra = {}) => ({ title: `자료 ${n}`, url: `https://club${n}.example.org/news/${n}`, publisher: `클럽${n}`, publishedAt: '2026-12-10', text: TEXT, ...extra });

/** Everything the runner touches is fake: clock, Ollama, search, page reader, conversation flag. */
function setup({ pages = [page(1), page(2)], answers = {}, official = [], enable = true, busy = () => false, topic = 'milan', now = '2026-12-10T21:30:00.000Z', onEvent = () => {} } = {}) {
  const db = new DatabaseSync(':memory:'), news = createNewsStore(db), lock = createBackgroundLock();
  const clock = { now: at(now) }, calls = [], searched = [];
  const reply = {
    queries: () => '{"queries":["AC 밀란 경기 결과","AC 밀란 이적 소식"]}',
    write: () => JSON.stringify({ status: 'news', title: '밀란 승리와 부상 복귀 일정', items: [{ text: '밀란이 일요일 경기에서 2대1로 이겼다. 승점은 30점이 되었다.', sources: [1] }, { text: '구단은 부상 선수의 복귀를 12월 15일로 안내했다.', sources: [2] }] }),
    review: () => '{"results":[{"n":1,"supported":true},{"n":2,"supported":true}]}',
    ...answers
  };
  const kindOf = messages => messages[0].content.includes('검색어를 3~4개') ? 'queries' : messages[0].content.includes('뒷받침') ? 'review' : 'write';
  const upstream = {
    async *generate(model, messages, signal) {
      const kind = kindOf(messages); calls.push({ kind, model, user: messages[1].content });
      const out = reply[kind](messages, signal);
      if (out instanceof Promise) { yield { message: { content: await out } }; return; }
      yield { message: { content: out } };
    }
  };
  const byUrl = new Map(pages.map(p => [p.url, p]));
  const fetchSource = async url => { const found = byUrl.get(url) || (official.includes(url) ? page(9, { url, title: '공식 목록' }) : null); if (!found) throw new Error('unreachable'); return found; };
  const search = async query => { searched.push(query); return pages.map(p => ({ url: p.url, title: p.title, snippet: 's' })); };
  const events = [];
  const runner = createNewsRunner({ upstream, search, fetchSource, news, clock: () => clock.now, isBusy: busy, lock, leakGuard: createLeakGuard() }, { auto: false, busyPollMs: 10, onEvent: e => { events.push(e); return onEvent(e); } });
  if (enable) news.setAutoSettings({ enabled: true });
  for (const id of ['jpop', 'twins']) if (id !== topic) news.setAutoTopic(id, { enabled: false });   // one topic unless a test turns more on
  return { db, news, runner, lock, clock, calls, searched, events, topic, upstream };
}
const reports = (news, topic = 'milan') => news.list(topic);

test('built-in topics carry default search sentences, jobs stays out, and the global switch starts off', () => {
  const db = new DatabaseSync(':memory:'), news = createNewsStore(db);
  const by = id => news.topics().find(t => t.id === id);
  for (const id of ['jpop', 'twins', 'milan']) assert.ok(by(id).query.length > 5, id);
  for (const name of ['결속밴드', '녹황색사회', 'Aimer', 'YOASOBI', 'LiSA']) assert.ok(by('jpop').query.includes(name), name);
  assert.match(by('twins').query, /LG 트윈스/); assert.match(by('milan').query, /AC 밀란/);
  assert.deepEqual(news.autoSettings(), { enabled: false, time: '06:00' });
  assert.deepEqual(news.autoTargets().filter(t => t.enabled).map(t => t.id), ['jpop', 'twins', 'milan']);
  assert.throws(() => news.setAutoTopic('jobs', { enabled: true }), /제외/);
  assert.throws(() => news.setAutoTopic('milan', { days: [] }), /요일/);
  assert.throws(() => news.setAutoSettings({ time: '25:00' }), /HH:MM/);
  assert.equal(Object.isFrozen(NEWS_TOPICS[0].sourceUrls), true);
});

test('registered topics keep their autoCollect when planted, and the topic form and the switch stay in step', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE news_topics (id TEXT PRIMARY KEY, name TEXT NOT NULL, normalizedName TEXT UNIQUE NOT NULL, query TEXT NOT NULL, sourceUrls TEXT NOT NULL, theme TEXT NOT NULL, autoCollect INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, requestId TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, createdAt TEXT NOT NULL);
    INSERT INTO news_topics VALUES ('custom-a','A','a','q','[]','blue',1,1,'r1','d','2026-01-01'),('custom-b','B','b','q','[]','blue',0,1,'r2','d','2026-01-02');`);
  const news = createNewsStore(db), on = id => news.autoTargets().find(t => t.id === id).enabled;
  assert.equal(on('custom-a'), true); assert.equal(on('custom-b'), false);
  news.setAutoTopic('custom-b', { enabled: true, days: [1, 3] });
  assert.equal(on('custom-b'), true); assert.equal(news.topics().find(t => t.id === 'custom-b').autoCollect, true);
  news.updateTopic('custom-b', { name: 'B', query: 'q', sourceUrls: [], theme: 'blue', autoCollect: false, revision: 2 });   // setAutoTopic above already raised it
  assert.equal(on('custom-b'), false);
  const added = news.addTopic({ name: 'C', query: 'q', sourceUrls: [], theme: 'blue', autoCollect: true, requestId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(on(added.topic.id), true);
  assert.deepEqual(createNewsStore(db).autoTargets().find(t => t.id === 'custom-b').days, [1, 3]);
});

test('rounds: nothing while the switch is off, nothing before 06:00 KST, one run at 06:00, a miss after the grace time', async () => {
  const off = setup({ enable: false }); off.news.setAutoTopic('milan', { enabled: true });
  assert.equal(await off.runner.tick(), false); assert.equal(off.calls.length, 0);
  const t = setup(); for (const id of ['jpop', 'twins']) t.news.setAutoTopic(id, { enabled: false });
  t.clock.now = at('2026-12-10T20:59:00.000Z');                  // 05:59 KST
  assert.equal(await t.runner.tick(), false); assert.equal(t.calls.length, 0);
  t.clock.now = at(SLOT);
  assert.equal(await t.runner.tick(), true);
  assert.equal(t.news.latestRun('milan').slot, SLOT); assert.equal(t.news.latestRun('milan').state, 'done');
  assert.equal(await t.runner.tick(), false);                     // the same slot is never run twice
  // the next day, a machine that was asleep until 10:01 KST (grace 4 h over) records «missed» and runs nothing
  t.clock.now = at('2026-12-12T01:01:00.000Z');
  assert.equal(await t.runner.tick(), false);
  const missed = t.news.latestRun('milan'); assert.equal(missed.state, 'missed'); assert.equal(missed.slot, '2026-12-11T21:00:00.000Z');
  const before = t.calls.length; await t.runner.tick(); assert.equal(t.calls.length, before);
});

test('rounds: the last minute of the grace time still runs, weekdays are respected, and no local-time function is used', async () => {
  const t = setup({ now: '2026-12-11T00:59:00.000Z' });          // 09:59 KST on 12/11, never ran
  for (const id of ['jpop', 'twins']) t.news.setAutoTopic(id, { enabled: false });
  assert.equal(await t.runner.tick(), true);
  const day = (new Date(Date.parse(SLOT) + 9 * 3600000)).getUTCDay();   // 12/11 is a Friday
  const w = setup({ now: '2026-12-10T22:00:00.000Z' }); for (const id of ['jpop', 'twins']) w.news.setAutoTopic(id, { enabled: false });
  w.news.setAutoTopic('milan', { days: [(day + 1) % 7] });
  assert.equal(await w.runner.tick(), false); assert.equal(w.calls.length, 0);
  const lib = resolve(dirname(fileURLToPath(import.meta.url)), '../lib');
  for (const f of readdirSync(join(lib, 'stella-news'))) assert.doesNotMatch(readFileSync(join(lib, 'stella-news', f), 'utf8'), /\.(getHours|getDate|getDay|getMonth|getMinutes)\(|toLocale/, f);
});

test('one row per slot across timers and restarts; an interrupted slot is retried once, a busy one too, never a third time', async () => {
  const t = setup(); for (const id of ['jpop', 'twins']) t.news.setAutoTopic(id, { enabled: false });
  await Promise.all([t.runner.tick(), t.runner.tick()]);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM news_runs WHERE topicId='milan'").get().n, 1);
  const restart = createNewsRunner({ upstream: t.upstream, search: async () => [], fetchSource: async () => { throw new Error('x'); }, news: createNewsStore(t.db), clock: () => t.clock.now, isBusy: () => false, lock: t.lock, leakGuard: createLeakGuard() }, { auto: true, tickMs: 3600000 });
  await new Promise(r => setImmediate(r)); restart.close();
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM news_runs WHERE topicId='milan'").get().n, 1);
  // interrupted: a run that was still «running» when the server stopped
  const k = setup(); for (const id of ['jpop', 'twins']) k.news.setAutoTopic(id, { enabled: false });
  k.news.beginRun({ topicId: 'milan', slot: SLOT, now: k.clock.now });
  assert.equal(k.news.recoverRuns(k.clock.now), 1);
  assert.equal(k.news.runForSlot('milan', SLOT).reason, 'interrupted');
  assert.equal(await k.runner.tick(), true);
  assert.equal(k.news.runForSlot('milan', SLOT).state, 'done'); assert.equal(k.news.runForSlot('milan', SLOT).attempts, 2);
  // busy twice: the third try never happens
  let busy = true;
  const b = setup({ busy: () => busy }); for (const id of ['jpop', 'twins']) b.news.setAutoTopic(id, { enabled: false });
  const gate = createNewsStore(b.db); gate.beginRun({ topicId: 'milan', slot: SLOT, now: b.clock.now }); gate.finishRun(1, { state: 'failed', reason: 'busy', now: b.clock.now }); b.db.prepare('UPDATE news_runs SET attempts=2').run();
  busy = false; assert.equal(await b.runner.tick(), false); assert.equal(b.calls.length, 0);
});

test('one topic per tick, the lock is released after each, and a held lock or a conversation keeps the runner quiet', async () => {
  const t = setup(); t.news.setAutoTopic('jpop', { enabled: true }); t.news.setAutoTopic('twins', { enabled: false });
  const release = t.lock.tryAcquire('insight');
  assert.equal(await t.runner.tick(), false); assert.equal(t.calls.length, 0); release();
  assert.equal(await t.runner.tick(), true); assert.equal(t.lock.held(), null);
  assert.deepEqual([t.news.latestRun('jpop')?.state, t.news.latestRun('milan')?.state], ['done', undefined]);
  assert.equal(await t.runner.tick(), true); assert.equal(t.news.latestRun('milan').state, 'done');
  const c = setup({ busy: () => true }); assert.equal(await c.runner.tick(), false); assert.equal(c.calls.length, 0);
});

test('a conversation that starts mid-run cuts the model request and the run ends as busy with the lock released', async () => {
  let busy = false;
  const t = setup({ busy: () => busy, answers: { write: (_m, signal) => new Promise((_ok, fail) => { busy = true; signal.addEventListener('abort', () => fail(new Error('aborted')), { once: true }); }) } });
  for (const id of ['jpop', 'twins']) t.news.setAutoTopic(id, { enabled: false });
  await t.runner.tick();
  const run = t.news.latestRun('milan'); assert.equal(run.state, 'failed'); assert.equal(run.reason, 'busy'); assert.equal(t.lock.held(), null);
  assert.equal(reports(t.news).length, 0);
});

test('filtering: used URLs and old pages never reach the model, official list pages are exempt, nothing left means no model call', async () => {
  const t = setup(); const past = page(1);
  t.news.publish({ topic: 'milan', deliveryId: 'milan:2026-12-05:old1', title: '지난 소식', body: '지난 본문 [1]', reportDate: '2026-12-05', sources: [{ title: 'x', url: past.url + '?utm_source=a' }] });
  t.db.prepare("UPDATE news_reports SET receivedAt='2026-12-05T00:00:00Z'").run();
  const kept = filterFresh({ pages: [{ ...past, method: 'original' }, { ...page(2), publishedAt: '2026-12-01', method: 'original' }, { ...page(3), method: 'original' }, { ...page(4), method: 'snippet' }, { ...past, official: true, method: 'original' }], pastUrls: [past.url], since: '2026-12-05' });
  assert.deepEqual(kept.map(p => p.url), [page(3).url, past.url]);
  const none = setup({ pages: [past] });
  none.news.publish({ topic: 'milan', deliveryId: 'milan:2026-12-05:old1', title: '지난 소식', body: '지난 본문 [1]', reportDate: '2026-12-05', sources: [{ title: 'x', url: past.url }] });
  await none.runner.runNow('milan').done;
  const run = none.news.latestRun('milan');
  assert.equal(run.state, 'no_news'); assert.equal(run.fresh, 0);
  assert.deepEqual(none.calls.map(c => c.kind), ['queries']);      // no write, no review
  assert.equal(reports(none.news).length, 1);
});

test('the model gets the topic, the wanted-news sentence, five titles and the pack, and a cut base date comes from the last report', async () => {
  const t = setup();
  for (let i = 1; i <= 7; i++) t.news.publish({ topic: 'milan', deliveryId: `milan:2026-12-0${i}:old${i}`, title: `지난 제목 ${i}`, body: '본문 [1]', reportDate: `2026-12-0${i}`, sources: [{ title: 'x', url: `https://old.example.org/${i}` }] });
  await t.runner.runNow('milan').done;
  const write = t.calls.find(c => c.kind === 'write'), head = JSON.parse(write.user.split('\n\n')[0]);
  assert.equal(head.since, '2026-12-07'); assert.equal(head.alreadySent.length, 5); assert.equal(head.topic, 'AC 밀란 소식'); assert.match(head.wanted, /AC 밀란/);
  assert.ok(!write.user.includes('본문 [1]'));
  assert.ok(t.calls.every(c => !/모래|태스크|자료실/.test(c.user)));
});

test('status none stores nothing and queues no notification', async () => {
  const t = setup({ answers: { write: () => '{"status":"none"}' } });
  await t.runner.runNow('milan').done;
  assert.equal(t.news.latestRun('milan').state, 'no_news'); assert.equal(reports(t.news).length, 0);
  assert.deepEqual(t.news.telegramNotificationStatus(), { queued: 0, unknown: 0 });
});

test('checks drop items with unknown sources, invented numbers, links, dashes or snippet-only evidence; all gone means no news', () => {
  const pack = [{ n: 1, title: 'a', url: 'https://a.example.org/1', method: 'original', text: '밀란이 2대1로 이겼다. 승점 30점.', publishedAt: '2026-12-10' }, { n: 2, title: 'b', url: 'https://b.example.org/1', method: 'snippet', text: '발췌 77점' }];
  const items = [
    { text: '밀란이 2대1로 이겼다.', sources: [1] },
    { text: '밀란이 승점 31점을 얻었다.', sources: [1] },
    { text: '밀란이 이겼다.', sources: [9] },
    { text: '밀란이 이겼다.', sources: [] },
    { text: '자세한 내용은 https://a.example.org/1 에서 확인할 수 있다.', sources: [1] },
    { text: '밀란이 이겼다 — 놀랍게도 그렇다.', sources: [1] },
    { text: '밀란이 77점을 얻었다.', sources: [2] },
    { text: '', sources: [1] }
  ];
  const { kept, dropped } = checkItems({ items, pack });
  assert.deepEqual(kept.map(k => k.text), ['밀란이 2대1로 이겼다.']);
  assert.equal(dropped.length, 7);
  assert.equal(checkItems({ items: items.slice(1), pack }).kept.length, 0);
});

test('gemma drops unsupported items, an unreadable verdict fails the run, and nothing is stored unless something survives', async () => {
  const some = setup({ answers: { review: () => '```json\n{"results":[{"n":1,"supported":true},{"n":2,"supported":false}]}\n```' } });
  await some.runner.runNow('milan').done;
  const [only] = reports(some.news), saved = some.news.get(only.id);
  assert.equal(some.news.latestRun('milan').state, 'done'); assert.equal(saved.sources.length, 1); assert.doesNotMatch(saved.body, /12월 15일/);
  const bad = setup({ answers: { review: () => '잘 모르겠어요' } });
  await bad.runner.runNow('milan').done;
  assert.equal(bad.news.latestRun('milan').state, 'failed'); assert.equal(bad.news.latestRun('milan').reason, 'review_unparsable'); assert.equal(reports(bad.news).length, 0);
  assert.equal(bad.calls.filter(c => c.kind === 'review').length, 2);
  const all = setup({ answers: { review: () => '{"results":[{"n":1,"supported":false},{"n":2,"supported":false}]}' } });
  await all.runner.runNow('milan').done; assert.equal(all.news.latestRun('milan').state, 'no_news'); assert.equal(reports(all.news).length, 0);
});

test('the saved report is a stella report in the usual shape: delivery id, cited sources only, footer, queued notification', async () => {
  const t = setup({ pages: [page(1), page(2), page(3)] });
  await t.runner.tick();
  const [row] = reports(t.news), report = t.news.get(row.id), run = t.news.latestRun('milan');
  assert.equal(report.origin, 'stella'); assert.equal(report.reportDate, '2026-12-11');
  assert.equal(t.db.prepare('SELECT deliveryId FROM news_reports WHERE id=?').get(row.id).deliveryId, 'milan:2026-12-11:stella');
  assert.deepEqual(report.sources.map(s => s.url), [page(1).url, page(2).url]);
  assert.match(report.body, /\[1\]/); assert.match(report.body, /\[2\]/); assert.ok(!/https?:/.test(report.body)); assert.match(report.body, /한국 시간 12월 11일 아침 확인\.$/);
  assert.equal(run.reportId, row.id); assert.equal(run.fresh, 3);
  assert.deepEqual(t.news.telegramNotificationStatus(), { queued: 1, unknown: 0 });
  assert.equal(t.calls.find(c => c.kind === 'write').model, 'qwen3.8:27b'); assert.equal(t.calls.find(c => c.kind === 'review').model, 'gemma4:12b');
});

test('assembleReport renumbers footnotes in order of use, marks undated sources and cuts items past the body limit', () => {
  const pack = [1, 2, 3].map(n => ({ n, title: `자료 ${n}`, url: `https://s${n}.example.org/a`, method: 'original', publishedAt: n === 3 ? null : '2026-12-10', text: 't' }));
  const made = assembleReport({ title: '', items: [{ text: '둘째 자료의 소식이다.', sources: [3] }, { text: '첫째 자료의 소식이다.', sources: [1, 3] }], pack, now: at(SLOT) });
  assert.deepEqual(made.sources.map(s => s.url), [pack[2].url, pack[0].url]);
  assert.match(made.body, /^둘째 자료의 소식이다\. \(발행일 확인 못 함\) \[1\]\n\n첫째 자료의 소식이다\. \[2\]\[1\]/);
  assert.equal(made.title, '둘째 자료의 소식이다.');
  const long = Array.from({ length: 5 }, (_, i) => ({ text: '가'.repeat(390), sources: [i % 3 + 1] }));
  const cut = assembleReport({ title: '제목', items: long, pack, now: at(SLOT) });
  assert.ok(cut.body.length <= LIMITS.news.bodyMax); assert.equal(cut.used, 3);
  assert.equal(assembleReport({ title: '줄표 — 제목', items: long.slice(0, 1), pack, now: at(SLOT) }).title.includes('—'), false);
  assert.equal(deliveryId('milan', at(SLOT), true), 'milan:2026-12-11:stella-m0600');
});

test('a second run right after finds nothing new, and a delivery id that already exists is reused instead of stored twice', async () => {
  const t = setup();
  await t.runner.runNow('milan').done;
  const first = reports(t.news)[0];
  t.clock.now = at('2026-12-10T21:45:00.000Z'); await t.runner.runNow('milan').done;
  assert.equal(t.news.latestRun('milan').state, 'no_news'); assert.equal(t.news.latestRun('milan').fresh, 0); assert.equal(reports(t.news).length, 1);
  const d = setup();
  const old = d.news.publish({ topic: 'milan', deliveryId: 'milan:2026-12-11:stella-m0630', title: '먼저 저장됨', body: '본문 [1]', reportDate: '2026-12-01', sources: [{ title: 'x', url: 'https://old.example.org/1' }] }).report;
  await d.runner.runNow('milan').done;
  assert.equal(d.news.latestRun('milan').state, 'done'); assert.equal(d.news.latestRun('milan').reportId, old.id); assert.equal(reports(d.news).length, 1);
  assert.ok(first.id);
});

test('daily limit counts manual and automatic runs and nothing else; jobs and a busy runner are refused', async () => {
  const t = setup({ answers: { write: () => '{"status":"none"}' } });
  for (let i = 0; i < LIMITS.news.perDay; i++) t.news.beginRun({ topicId: 'milan', slot: `manual:${i}`, now: t.clock.now });
  t.news.recordMissed({ topicId: 'milan', slot: 'x', now: t.clock.now });
  assert.equal(t.news.runsToday(t.clock.now), 16);
  assert.equal(await t.runner.tick(), false);
  const refused = t.runner.runNow('milan'); assert.equal(refused.ok, false); assert.equal(refused.reason, 'limit');
  assert.equal(t.runner.runNow('jobs').reason, 'excluded'); assert.equal(t.runner.runNow('nope').status, 404);
  const u = setup({ answers: { write: () => '{"status":"none"}' } });
  const first = u.runner.runNow('milan'); assert.equal(first.ok, true);
  assert.equal(u.runner.runNow('twins').reason, 'running'); await first.done;
  const next = u.runner.runNow('twins'); assert.equal(next.ok, true); await next.done;
  assert.equal(u.news.runsToday(u.clock.now), 2);
  const c = setup({ busy: () => true }); assert.equal(c.runner.runNow('milan').reason, 'conversation');
  const l = setup(); l.lock.tryAcquire('maintenance'); assert.equal(l.runner.runNow('milan').reason, 'locked');
});

test('search words with blocked terms are never searched; when all are blocked the run is skipped', async () => {
  const t = setup({ answers: { queries: () => '{"queries":["모래게임즈 소식","관리자 a@b.com"]}' } });
  await t.runner.runNow('milan').done;
  assert.deepEqual(t.searched, []); const run = t.news.latestRun('milan'); assert.equal(run.state, 'skipped'); assert.equal(run.reason, 'leak');
  const ok = setup({ answers: { queries: () => '{"queries":["모래게임즈 소식","AC 밀란 경기"]}' } });
  await ok.runner.runNow('milan').done; assert.deepEqual(ok.searched, ['AC 밀란 경기']);
});

test('official sources are read first and kept even when their address was cited before; unreadable ones are skipped', async () => {
  const list = 'https://www.acmilan.example/news', dead = 'https://www.youtube.example/@acm';
  const t = setup({ official: [list] });
  t.db.exec(`INSERT INTO news_topics VALUES ('custom-x','밀란 공식','밀란 공식','경기 소식','${JSON.stringify([dead, list])}','blue',1,1,'rx','d','2026-01-01')`);
  const fresh = createNewsStore(t.db); fresh.setAutoSettings({ enabled: true });
  t.news.publish({ topic: 'custom-x', deliveryId: 'custom-x:2026-12-05:old1', title: '지난', body: '본문 [1]', reportDate: '2026-12-05', sources: [{ title: 'x', url: list }] });
  await t.runner.runNow('custom-x').done;
  assert.equal(t.news.latestRun('custom-x').state, 'done');
  assert.ok(t.news.latestRun('custom-x').fresh >= 2);
});

test('failed runs: three in a row raise one event, a success or an empty day resets the count, nothing else is announced', async () => {
  const t = setup({ answers: { write: () => 'not json at all' } });
  for (let i = 0; i < 3; i++) { t.clock.now = at(`2026-12-1${i}T12:00:00.000Z`); await t.runner.runNow('milan').done; }
  assert.equal(t.news.latestRun('milan').state, 'failed'); assert.equal(t.news.failureStreak('milan'), 3);
  assert.deepEqual(t.events, [{ kind: 'failure_streak', topicId: 'milan', name: 'AC 밀란 소식' }]);
  const e = setup({ answers: { write: () => '{"status":"none"}' } }); await e.runner.runNow('milan').done; assert.equal(e.events.length, 0);
});

test('stella reports arrive silently before 07:00 KST; other reports and later hours ring; three failures send one line', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stella-news-')), db = new DatabaseSync(':memory:'), news = createNewsStore(db), sent = [];
  let secret, hour = '2026-12-10T21:30:00.000Z';
  const api = async (_t, method, payload) => { if (method === 'getMe') return { is_bot: true, username: 'Bochi_j_bot' }; if (method === 'setWebhook') { secret = payload.secret_token; return true; } if (method === 'sendMessage') sent.push(payload); return true; };
  const agent = createTelegramAgent({ directory, keychain: { read: async () => 'fake' }, upstream: {}, planner: {}, news, api, newsOptions: { now: () => at(hour) } });
  const pairing = await agent.connect('https://example.org');
  await agent.update(secret, { update_id: 1, message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: `/start ${pairing.code}` } });
  const mk = (id, origin) => news.publish({ topic: 'twins', deliveryId: `twins:2026-12-11:${id}`, title: `소식 ${id}`, body: '본문 [1]', reportDate: '2026-12-11', sources: [{ title: 's', url: 'https://example.org/a' }] }, origin);
  mk('early1', 'stella'); await agent.notifyNews();
  hour = '2026-12-10T22:30:00.000Z'; mk('late001', 'stella'); await agent.notifyNews();
  hour = '2026-12-10T21:30:00.000Z'; mk('gpt0001', 'chatgpt'); await agent.notifyNews();
  const news3 = sent.filter(s => /새 소식/.test(s.text));
  assert.deepEqual(news3.map(s => s.disable_notification === true), [true, false, false]);
  await agent.notifyNewsAuto({ kind: 'failure_streak', topicId: 'twins', name: 'LG 트윈스 소식' });
  await agent.notifyNewsAuto({ kind: 'no_news' });
  const line = sent.filter(s => /연속 실패/.test(s.text)); assert.equal(line.length, 1); assert.match(line[0].text, /«LG 트윈스 소식».*3번 연속 실패했어요/);
  rmSync(directory, { recursive: true, force: true });
});

test('the runner accepts exactly the fixed dependency list and nothing from the team material', () => {
  assert.deepEqual([...NEWS_RUNNER_DEPENDENCIES], ['upstream', 'search', 'fetchSource', 'news', 'clock', 'isBusy', 'lock', 'leakGuard']);
  const ok = Object.fromEntries(NEWS_RUNNER_DEPENDENCIES.map(k => [k, () => {}]));
  for (const extra of ['library', 'planner', 'ideas', 'teamTasks', 'chatStore', 'insights', 'persona']) assert.throws(() => createNewsRunner({ ...ok, [extra]: {} }, { auto: false }), new RegExp(extra));
  createNewsRunner({ ...ok, news: { recoverRuns() {} } }, { auto: false }).close();
});

test('the news modules never import the library, tasks, planner, ideas, chat history, the insight store or the news store', () => {
  const lib = resolve(dirname(fileURLToPath(import.meta.url)), '../lib');
  const banned = ['team-library', 'library-agent', 'morae-tasks', 'maintenance-context', 'planner', 'ideas', 'sketch-workflow', 'news-store', 'chat-store', 'chat-agent', 'library-maintenance', 'telegram-agent', 'chat-upstream', 'insights-store', 'insight-routes'];
  const closure = (file, seen = new Set()) => {
    const path = resolve(lib, file); if (seen.has(path)) return seen; seen.add(path);
    for (const m of readFileSync(path, 'utf8').matchAll(/(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]/g)) { const target = resolve(dirname(path), m[1]); if (target.startsWith(lib)) closure(target.slice(lib.length + 1), seen); }
    return seen;
  };
  for (const f of readdirSync(join(lib, 'stella-news'))) {
    const names = [...closure(`stella-news/${f}`)].map(p => p.split('/').at(-1).replace(/\.mjs$/, ''));
    for (const b of banned) assert.ok(!names.includes(b), `${f} reaches ${b}`);
  }
});

test('insight limits and the insight job table are untouched by news runs', async () => {
  const t = setup(); await t.runner.runNow('milan').done;
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%job%' OR name LIKE '%insight%'").get().n, 0);
  assert.equal(LIMITS.schedule.perDayMax, 3); assert.equal(LIMITS.perDay, undefined); assert.equal(LIMITS.perWeek, undefined); assert.equal(LIMITS.news.perDay, 16);
});

test('owner API: view, settings, per-topic switch, run refusal and run history', async () => {
  const t = setup({ enable: false });
  const route = createNewsAutoRoutes({ news: t.news, runner: t.runner, clock: () => t.clock.now });
  const call = async (method, path, payload) => {
    let out; const json = (_res, status, value) => { out = { status, value }; };
    const handled = await route({ req: { url: path }, res: {}, path: path.split('?')[0], method, body: async () => payload, json });
    return handled ? out : null;
  };
  let view = (await call('GET', '/api/chat/news/auto')).value;
  assert.equal(view.settings.enabled, false); assert.equal(view.topics.find(x => x.id === 'jobs').excluded, true); assert.equal(view.topics.find(x => x.id === 'milan').next, null);
  view = (await call('PUT', '/api/chat/news/auto', { enabled: true, time: '06:30' })).value;
  assert.equal(view.settings.time, '06:30'); assert.match(view.topics.find(x => x.id === 'milan').nextLabel, /^12\/12\(토\) 06:30$/);
  await assert.rejects(call('PUT', '/api/chat/news/auto/jobs', { enabled: true }), /제외/);
  view = (await call('PUT', '/api/chat/news/auto/milan', { enabled: false })).value; assert.equal(view.topics.find(x => x.id === 'milan').enabled, false);
  const accepted = await call('POST', '/api/chat/news/auto/milan/run'); assert.equal(accepted.status, 202);
  const second = await call('POST', '/api/chat/news/auto/twins/run'); assert.equal(second.status, 409);
  await new Promise(r => setTimeout(r, 50));
  const runs = (await call('GET', '/api/chat/news/runs?topic=milan')).value.runs; assert.equal(runs.length, 1); assert.equal(runs[0].manual, true);
  assert.equal(await call('GET', '/api/chat/news/topics'), null);
});

test('the pack budget gives every page a fair share; official pages are capped at two and search articles still get in', async () => {
  assert.ok(LIMITS.news.pageChars * LIMITS.news.sources <= LIMITS.news.packChars); assert.equal(LIMITS.news.officialMax, 2);
  const long = 'x'.repeat(5000), articles = [1, 2, 3, 4].map(n => page(n, { text: `기사 ${n} ` + long }));
  const officials = ['https://o1.example.org/n', 'https://o2.example.org/n', 'https://o3.example.org/n'];
  const t = setup({ pages: articles, official: officials });
  t.db.exec(`INSERT INTO news_topics VALUES ('custom-o','공식','공식','소식','${JSON.stringify(officials)}','blue',1,1,'ro','d','2026-01-01')`);
  await t.runner.runNow('custom-o').done;
  const prompt = t.calls.find(c => c.kind === 'write').user, sources = [...prompt.matchAll(/<<<SOURCE (\d+) \|/g)].length;
  assert.equal(sources, 6); assert.equal(prompt.split('공식 목록').length - 1, 2);
  assert.ok(articles.every(a => prompt.includes(a.title)));
  assert.ok(!/<<<SOURCE \d+ [^>]*>>>\n<<<END/.test(prompt));
  assert.equal(t.news.latestRun('custom-o').fresh, 6);
});

test('an original with no text left is refused as evidence', () => {
  const pack = [{ n: 1, title: 'a', url: 'https://a.example.org/1', method: 'original', text: '', publishedAt: null }];
  assert.equal(checkItems({ items: [{ text: '밀란이 이겼다.', sources: [1] }], pack }).kept.length, 0);
});

test('an existing delivery id for the slot ends the run before any model call', async () => {
  const t = setup();
  const old = t.news.publish({ topic: 'milan', deliveryId: 'milan:2026-12-11:stella', title: '이미 저장', body: '본문 [1]', reportDate: '2026-12-11', sources: [{ title: 'x', url: 'https://old.example.org/1' }] }).report;
  await t.runner.tick();
  assert.equal(t.calls.length, 0); assert.equal(t.news.latestRun('milan').reportId, old.id); assert.equal(t.news.latestRun('milan').state, 'done');
});

test('dates follow the slot, not the moment the model finished', async () => {
  const t = setup({ now: '2026-12-11T00:50:00.000Z' });            // 09:50 KST, still the 12/11 06:00 slot
  await t.runner.tick();
  const [row] = reports(t.news), saved = t.news.get(row.id);
  assert.equal(saved.reportDate, '2026-12-11'); assert.match(t.db.prepare('SELECT deliveryId FROM news_reports').get().deliveryId, /^milan:2026-12-11:stella$/);
});

test('a failing beginRun in «지금 확인» releases the lock and throws', () => {
  const t = setup(); t.news.beginRun = () => { throw new Error('db'); };
  assert.throws(() => t.runner.runNow('milan'), /db/);
  assert.equal(t.lock.held(), null); assert.equal(t.runner.status().running, false);
});

test('switching a registered topic automatically bumps its revision; conversation yields do not count as failures', () => {
  const t = setup(); const added = t.news.addTopic({ name: 'D', query: 'q', sourceUrls: [], theme: 'blue', autoCollect: true, requestId: '22222222-2222-4222-8222-222222222222' }).topic;
  t.news.setAutoTopic(added.id, { enabled: false });
  assert.equal(t.news.topics().find(x => x.id === added.id).revision, added.revision + 1);
  assert.throws(() => t.news.updateTopic(added.id, { name: 'D', query: 'q', sourceUrls: [], theme: 'blue', autoCollect: true, revision: added.revision }), e => e.status === 409);
  const now = t.clock.now;
  for (const [slot, reason] of [['m1', 'model_error'], ['m2', 'busy'], ['m3', 'timeout'], ['m4', 'busy'], ['m5', 'model_error']]) { const id = t.news.beginRun({ topicId: 'milan', slot: 'manual:' + slot, now: new Date(now.getTime() + Number(slot[1]) * 1000) }); t.news.finishRun(id, { state: 'failed', reason, now }); }
  assert.equal(t.news.failureStreak('milan'), 3);
});

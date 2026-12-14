import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInsightsStore } from '../lib/insights-store.mjs';
import { createResearchRunner } from '../lib/stella-research/runner.mjs';
import { createBackgroundLock } from '../lib/stella-research/background-lock.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { LIMITS } from '../lib/stella-research/limits.mjs';
import { startLibraryMaintenance } from '../lib/library-maintenance.mjs';
import { SOURCE_TEXTS, fakeUpstream, goodDraft, draftText } from './fixtures/insight-fixture.mjs';

let dir, store, now, busy, lock, notices, searches, runners;
const hosts = ['alpha', 'beta', 'gamma', 'delta'];
const results = hosts.map((h, i) => ({ title: `자료 ${i + 1}`, url: `https://${h}.example.org/post/${i + 1}`, snippet: SOURCE_TEXTS[i] }));
const search = async (query, signal, options) => { searches.push({ query, options }); return results; };
const fetchSource = async url => { if (url.includes('delta')) throw new Error('blocked'); const i = hosts.findIndex(h => url.includes(h)); return { title: `자료 ${i + 1}`, url, publisher: hosts[i], publishedAt: '2026-11-03', text: SOURCE_TEXTS[i] }; };
const make = (upstream, { limits = LIMITS, deps = {}, options = {} } = {}) => {
  const runner = createResearchRunner({ upstream, search, fetchSource, store, clock: () => new Date(now), isBusy: () => busy, lock, notify: async event => { notices.push(event); }, ...deps }, { leakGuard: createLeakGuard(), auto: false, busyPollMs: 5, limits, ...options });
  runners.push(runner); return runner;
};
const queue = (text = '로컬 언어 모델') => { now += 60000; return store.createJob({ topicText: text, trigger: 'web', requestKey: 'web:' + Math.random().toString(36).slice(2, 10) }).job; };
const variant = tag => ({ search: async () => results.map(r => ({ ...r, url: r.url.replace('.example.org', `${tag}.example.org`) })), fetchSource: async url => ({ ...await fetchSource(url.replace(`${tag}.example.org`, '.example.org')), url }) });
const hang = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
const shortDraft = () => draftText({ head: goodDraft().head, body: '짧은 글이에요 [1].' });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'runner-')); now = Date.parse('2026-12-09T03:00:00Z'); store = createInsightsStore({ file: join(dir, 'i.sqlite'), clock: () => new Date(now) }); busy = false; lock = createBackgroundLock(); notices = []; searches = []; runners = []; });
afterEach(() => { for (const r of runners) r.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

test('a job runs through every stage, saves each result and ends as a review copy with a pending request', async () => {
  const upstream = fakeUpstream(), job = queue();
  assert.equal(await make(upstream).tick(), true);
  const done = store.getJob(job.id);
  assert.equal(done.state, 'stored'); assert.equal(done.failure, null);
  for (const key of ['queries', 'pack', 'outline', 'draft', 'checks', 'review']) assert.ok(done[key], key);
  assert.equal(done.pack.length, 4); assert.equal(done.pack[3].method, 'snippet'); assert.equal(done.checks.ok, true); assert.equal(done.review.verdict, 'pass');
  assert.ok(searches.length === 2 && searches.every(s => s.options.n === LIMITS.resultsPerQuery));
  const post = store.listPosts()[0], full = store.getPost(post.id);
  assert.equal(full.status, 'review'); assert.equal(full.author, 'stella'); assert.equal(full.approval.status, 'pending'); assert.equal(full.sources.length, 4);
  const models = upstream.calls.map(c => c.model); assert.deepEqual([...new Set(models)], ['qwen3.8:27b', 'gemma4:12b']);
  assert.ok(upstream.calls.every(c => !c.options.tools));
  assert.ok(upstream.calls.filter(c => c.model === 'qwen3.8:27b' && c.messages[0].content.includes('개요')).every(c => c.options.options.num_ctx === 40960 && c.options.options.num_predict === 8192));
  assert.deepEqual(notices, []); assert.equal(lock.held(), null);
});

test('a finished stage is never done again after a restart or a retry', async () => {
  const job = queue();
  store.updateJob(job.id, { queries: ['저장된 검색어'], pack: JSON.parse(JSON.stringify((await (async () => { const r = []; for (const [i, x] of results.entries()) r.push({ n: i + 1, title: x.title, url: x.url, publisher: hosts[i], publishedAt: null, method: i === 3 ? 'snippet' : 'original', text: SOURCE_TEXTS[i] }); return r; })()))) });
  const upstream = fakeUpstream();
  await make(upstream).tick();
  assert.equal(searches.length, 0); assert.ok(!upstream.calls.some(c => c.messages[0].content.includes('검색어를 3~6개')));
  assert.equal(store.getJob(job.id).state, 'stored');
});

test('a server restart resumes a job once and fails it the second time, telling Nijika', async () => {
  const job = queue(); store.setState(job.id, 'drafting');
  const runner = make(fakeUpstream());
  runner.recover(); assert.equal(store.getJob(job.id).state, 'queued'); assert.equal(store.getJob(job.id).interruptions, 1);
  store.setState(job.id, 'reviewing'); runner.recover();
  await new Promise(r => setImmediate(r));
  assert.equal(store.getJob(job.id).state, 'failed'); assert.equal(store.getJob(job.id).failure, 'interrupted');
  assert.equal(notices.length, 1); assert.equal(notices[0].kind, 'failed'); assert.equal(notices[0].job.code, job.code);
});

test('a failed check gets one automatic fix with the reasons; a second failure holds the job with no review copy', async () => {
  let drafts = 0;
  const upstream = fakeUpstream({ script: { draft: () => (drafts++ === 0 ? shortDraft() : draftText(goodDraft())) } });
  const job = queue(); await make(upstream).tick();
  assert.equal(store.getJob(job.id).state, 'stored'); assert.equal(store.getJob(job.id).autoFixUsed, 1); assert.equal(drafts, 2);
  const fixPrompt = upstream.calls.filter(c => c.messages[0].content.includes('아래 지적을 모두 고쳐서'))[0];
  assert.ok(fixPrompt.messages[1].content.includes('length')); assert.ok(fixPrompt.messages[1].content.includes('짧은 글이에요'));
  now += 24 * 3600000;
  const stubborn = fakeUpstream({ script: { draft: () => shortDraft() } }), second = queue('다른 주제');
  await make(stubborn, { deps: variant('x1') }).tick();
  const held = store.getJob(second.id);
  assert.equal(held.state, 'held'); assert.equal(held.failure, 'check_failed'); assert.equal(held.checks.ok, false); assert.equal(store.getPost(store.listPosts().find(p => p.jobId === second.id)?.id ?? 'x'), null);
  assert.equal(notices.at(-1).kind, 'held'); assert.match(notices.at(-1).text, /검사/);
});

test('the cross-check can send a draft back once; an unreadable cross-check holds the job', async () => {
  let reviews = 0;
  const block = JSON.stringify({ claims: [{ sentence: '지어낸 문장', sourceIds: [1], support: 'no' }], invented: [], private: [] });
  const upstream = fakeUpstream({ script: { review: () => (reviews++ === 0 ? block : undefined) } });
  const job = queue(); await make(upstream).tick();
  assert.equal(store.getJob(job.id).state, 'stored'); assert.equal(store.getJob(job.id).autoFixUsed, 1);
  assert.ok(upstream.calls.find(c => c.messages[0].content.includes('아래 지적을 모두 고쳐서') && c.messages[1].content.includes('지어낸 문장')));
  now += 24 * 3600000;
  const second = queue('둘째'); await make(fakeUpstream({ script: { review: () => '이건 JSON이 아니에요' } }), { deps: variant('x2') }).tick();
  assert.equal(store.getJob(second.id).state, 'held'); assert.equal(store.getJob(second.id).failure, 'review_unparsable');
});

test('jobs without enough material fail with a plain reason', async () => {
  const noThesis = queue(); await make(fakeUpstream({ thesis: null })).tick();
  assert.equal(store.getJob(noThesis.id).failure, 'no_thesis'); assert.match(notices.at(-1).text, /쓸 거리/);
  const noSearch = queue('검색 실패'); await make(fakeUpstream(), { deps: { search: async () => { throw new Error('down'); } } }).tick();
  assert.equal(store.getJob(noSearch.id).failure, 'search_unavailable');
  now += 24 * 3600000;
  const noPages = queue('원문 실패'); await make(fakeUpstream(), { deps: { fetchSource: async () => { throw new Error('nope'); } } }).tick();
  assert.equal(store.getJob(noPages.id).failure, 'too_few_sources');
});

test('search terms that touch the blocklist never reach the search engine', async () => {
  const upstream = fakeUpstream({ queries: ['모래게임즈 매출', '로컬 모델 동향'] }), job = queue();
  await make(upstream).tick();
  assert.deepEqual(searches.map(s => s.query), ['로컬 모델 동향']); assert.equal(store.getJob(job.id).state, 'stored');
  now += 24 * 3600000;
  const second = queue('둘째'); await make(fakeUpstream({ queries: ['ProjectP 정보', '어드민 태스크'] })).tick();
  assert.equal(store.getJob(second.id).failure, 'leak_queries');
});

test('a broken model answer is retried once, then the job fails as a model error', async () => {
  let n = 0;
  const flaky = fakeUpstream({ script: { queries: () => (n++ === 0 ? '검색어 없음' : JSON.stringify({ queries: ['로컬 모델'] })) } }), job = queue();
  await make(flaky).tick(); assert.equal(store.getJob(job.id).state, 'stored'); assert.equal(n, 2);
  now += 24 * 3600000;
  const broken = queue('둘째'); await make(fakeUpstream({ script: { queries: () => '항상 엉터리' } })).tick();
  assert.equal(store.getJob(broken.id).failure, 'model_error');
});

test('conversation comes first: no start while busy, a running model call is cut off, and three pushes end the job', async () => {
  const job = queue(), runner = make(fakeUpstream());
  busy = true; assert.equal(await runner.tick(), false); assert.equal(store.getJob(job.id).state, 'queued'); assert.equal(searches.length, 0);
  busy = false;
  let started;
  const slow = fakeUpstream({ script: { outline: async signal => { started = true; setTimeout(() => { busy = true; }, 20); return hang(signal); } } });
  const slowRunner = make(slow);
  await slowRunner.tick();
  assert.ok(started); assert.equal(store.getJob(job.id).state, 'queued'); assert.equal(store.getJob(job.id).deferrals, 1);
  assert.ok(store.getJob(job.id).pack, 'earlier stages are kept');
  busy = false; await make(slow).tick(); busy = false; await make(slow).tick();
  const ended = store.getJob(job.id);
  assert.equal(ended.state, 'failed'); assert.equal(ended.failure, 'busy'); assert.match(notices.at(-1).text, /대화/);
  assert.equal(lock.held(), null);
});

test('the whole job has ninety minutes, waiting included; one stage cannot run past its own limit', async () => {
  const job = queue(); now += 91 * 60000;
  await make(fakeUpstream()).tick();
  assert.equal(store.getJob(job.id).state, 'failed'); assert.equal(store.getJob(job.id).failure, 'timeout');
  now += 24 * 3600000;
  const second = queue('둘째'), limits = { ...LIMITS, stageMs: { ...LIMITS.stageMs, draft: 40 } };
  await make(fakeUpstream({ script: { draft: hang } }), { limits }).tick();
  assert.equal(store.getJob(second.id).failure, 'timeout');
});

test('the runner and the library maintenance share one background lock', async () => {
  const job = queue(), holder = lock.tryAcquire('maintenance');
  assert.equal(await make(fakeUpstream()).tick(), false); assert.equal(store.getJob(job.id).state, 'queued'); holder();
  let during = null;
  const gate = fakeUpstream({ script: { queries: () => { during = lock.held(); return JSON.stringify({ queries: ['로컬 모델'] }); } } });
  await make(gate).tick(); assert.equal(during, 'insight'); assert.equal(lock.held(), null);

  const calls = [];
  const library = { projects: () => [], sync: async () => { calls.push(lock.held()); } };
  const maintenance = startLibraryMaintenance({ library, store: { announce() {}, drafts: {}, db: {} }, upstream: { capabilities: async () => [] }, directory: join(dir, 'maintenance'), auto: false, lock, now: () => new Date(now) });
  const insightHeld = lock.tryAcquire('insight');
  assert.equal(await maintenance.run('2026-12-09'), null); assert.deepEqual(calls, []);
  insightHeld();
  await maintenance.run('2026-12-09'); assert.deepEqual(calls, ['maintenance', 'maintenance']); assert.equal(lock.held(), null);
  maintenance.close();

  const broken = startLibraryMaintenance({ library, store: { announce() {}, drafts: {}, db: {} }, upstream: { capabilities: async () => [] }, directory: join(dir, 'maintenance2'), auto: false, lock, now: () => new Date(now) });
  const fs = await import('node:fs');
  fs.mkdirSync(join(dir, 'maintenance2'), { recursive: true });
  fs.rmSync(join(dir, 'maintenance2'), { recursive: true, force: true });
  await assert.rejects(broken.run('2026-12-10'));
  assert.equal(lock.held(), null); assert.equal(broken.status().running, false);
  broken.close();
});

test('a draft with a big heading, a code fence and a dash is corrected mechanically with no second model call', async () => {
  const messy = goodDraft();
  messy.body = messy.body.replace('## 숫자로 본 흐름', '# 숫자로 본 흐름').replace('이 글에서는 그 흐름이', '이 글에서는 — 그 흐름이').replace('## 사람들의 변화\n', '## 사람들의 변화\n\n```\nunity -batchmode\n```\n');
  const upstream = fakeUpstream({ draft: draftText(messy) }), job = queue();
  await make(upstream).tick();
  const done = store.getJob(job.id);
  assert.equal(done.state, 'stored'); assert.equal(done.autoFixUsed, 0); assert.equal(done.redrafts, 0);
  assert.equal(upstream.calls.filter(c => c.messages[0].content.includes('인사이트 글을 써요') || c.messages[0].content.includes('아래 지적')).length, 1);
  const post = store.getPost(store.listPosts().find(p => p.jobId === job.id).id);
  assert.ok(!/^#\s|```|—/m.test(post.body));
});

test('a draft that is only too short gets one expand rewrite without using the owner redraft count', async () => {
  const short = goodDraft(); short.body = short.body.split('\n\n').filter(p => !p.startsWith('#')).slice(0, 5).join('\n\n');
  assert.ok(short.body.length < 1200);
  let drafts = 0;
  const upstream = fakeUpstream({ script: { draft: () => (drafts++ === 0 ? draftText(short) : draftText(goodDraft())) } }), job = queue();
  await make(upstream).tick();
  const done = store.getJob(job.id);
  assert.equal(done.state, 'stored'); assert.equal(drafts, 2); assert.equal(done.redrafts, 0); assert.equal(done.lengthExpanded, 1); assert.equal(done.autoFixUsed, 0);
  assert.ok(upstream.calls.some(c => c.messages[0].content.includes('문단을 보강해 늘려')));
});

test('the expand rewrite happens once; a still-short result goes to the ordinary automatic fix and the owner keeps both redrafts', async () => {
  const short = goodDraft(); short.body = short.body.split('\n\n').filter(p => !p.startsWith('#')).slice(0, 5).join('\n\n');
  let drafts = 0;
  const upstream = fakeUpstream({ script: { draft: () => (drafts++ < 2 ? draftText(short) : draftText(goodDraft())) } }), job = queue();
  await make(upstream).tick();
  const done = store.getJob(job.id);
  assert.equal(drafts, 3); assert.equal(done.lengthExpanded, 1); assert.equal(done.autoFixUsed, 1); assert.equal(done.redrafts, 0); assert.equal(done.state, 'stored');
  assert.equal(upstream.calls.filter(c => c.messages[0].content.includes('문단을 보강해 늘려')).length, 1);
  assert.equal(store.redraft(job.id, '').redrafts, 1); assert.equal(store.getJob(job.id).lengthExpanded, 0);
});

test('the writing and the cross-check model may be the same name: nothing in the run assumes two model families', async () => {
  const upstream = fakeUpstream(), job = queue();
  await make(upstream, { options: { writerModel: 'one:model', reviewModel: 'one:model' } }).tick();
  assert.equal(store.getJob(job.id).state, 'stored');
  assert.ok(upstream.calls.length >= 4 && upstream.calls.every(c => c.model === 'one:model'));
});

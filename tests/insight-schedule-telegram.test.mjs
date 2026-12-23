import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTelegramAgent } from '../lib/telegram-agent.mjs';
import { createInsightsStore } from '../lib/insights-store.mjs';
import { createInsightSubmitter } from '../lib/insight/trigger.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';

const ORIGIN = 'https://starlightforge.duckdns.org';
let dir, store, agent, calls, secret, now, seq;
const sent = () => calls.filter(c => c.method === 'sendMessage');
const msg = (id, user, text) => ({ update_id: id, message: { from: { id: user }, chat: { id: user, type: 'private' }, text } });
const source = [{ n: 1, title: '자료', url: 'https://alpha.example.org/a', method: 'original' }];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ins-sched-tg-')); now = Date.parse('2026-12-09T03:00:00Z'); seq = 0; calls = [];
  store = createInsightsStore({ file: join(dir, 'i.sqlite'), clock: () => new Date(now) });
  const api = async (_t, method, payload) => {
    calls.push({ method, payload });
    if (method === 'getMe') return { is_bot: true, username: 'Bochi_j_bot' };
    if (method === 'setWebhook') { secret = payload.secret_token; return true; }
    if (method === 'getWebhookInfo') return { url: ORIGIN + '/api/chat/telegram/webhook', allowed_updates: ['message'] };
    return method === 'sendMessage' && payload.reply_markup ? { message_id: 100 + seq++ } : {};
  };
  agent = createTelegramAgent({ directory: dir, keychain: { read: async () => 'token' }, upstream: {}, planner: {}, insights: { store, submitter: createInsightSubmitter({ store, leakGuard: createLeakGuard() }), origin: ORIGIN }, api });
  const pair = await agent.connect(ORIGIN);
  await agent.update(secret, msg(1, 42, `/start ${pair.code}`));
  calls.length = 0;
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const job = (trigger, topicText = '유니티 빌드') => { now += 60000; seq++; return store.createJob({ topicText, trigger, requestKey: `${trigger}:key-${seq}-abc` }).job; };
const review = j => store.saveReview(j.id, { title: '제목이에요', summary: '비밀 요약이에요', body: '비밀 본문이에요 [1].', tags: [], sources: source });

test('an approval request from an automatic run is silent and says so; a handwritten one is unchanged', async () => {
  const auto = job('schedule'); review(auto); await agent.sendInsightApprovals();
  const [first] = sent();
  assert.equal(first.payload.disable_notification, true); assert.ok(first.payload.text.startsWith('자동 인사이트 승인 요청\n제목이에요\n미리보기: '));
  assert.ok(!first.payload.text.includes('비밀'));
  store.setState(auto.id, 'withdrawn'); store.db.prepare("UPDATE insight_posts SET status='withdrawn'").run(); store.db.prepare("UPDATE insight_approvals SET status='superseded'").run();
  calls.length = 0; const manual = job('web'); review(manual); await agent.sendInsightApprovals();
  const [second] = sent();
  assert.ok(!('disable_notification' in second.payload)); assert.ok(second.payload.text.startsWith('인사이트 승인 요청\n'));
});

test('a stopped automatic job is reported silently with «자동» in the first line; a handwritten one is not', async () => {
  const auto = job('schedule'); const stopped = store.setState(auto.id, 'held', { failure: 'check_failed', checks: { ok: false, results: [], reasons: ['length: 모자라요'] } });
  await agent.notifyInsight({ kind: 'held', job: stopped });
  let [report] = sent(); assert.equal(report.payload.disable_notification, true); assert.ok(report.payload.text.startsWith(`자동 인사이트 #${stopped.code}를 멈췄어요.`));
  store.setState(auto.id, 'withdrawn'); calls.length = 0;
  const manual = job('web'); const failed = store.setState(manual.id, 'failed', { failure: 'timeout' });
  await agent.notifyInsight({ kind: 'failed', job: failed });
  [report] = sent(); assert.ok(!('disable_notification' in report.payload)); assert.ok(report.payload.text.startsWith(`인사이트 #${failed.code}를`));
});

test('an automatic no_news or too_few_sources job is not reported job by job: the scheduler tells once per round; a handwritten one is reported as before', async () => {
  store.setSchedule({ enabled: true, days: [1, 4], time: '03:30' });
  for (const failure of ['no_news', 'too_few_sources']) {
    const auto = job('schedule', '로컬 모델'); const failed = store.setState(auto.id, 'failed', { failure });
    await agent.notifyInsight({ kind: 'failed', job: failed });
  }
  assert.equal(sent().length, 0); assert.equal(store.claimNextReport(), null);
  const manual = job('web', '손으로 고른 주제'); const failed = store.setState(manual.id, 'failed', { failure: 'too_few_sources' });
  await agent.notifyInsight({ kind: 'failed', job: failed });
  const [report] = sent(); assert.ok(!('disable_notification' in report.payload)); assert.ok(report.payload.text.startsWith(`인사이트 #${failed.code}를 완성하지 못했어요.`)); assert.match(report.payload.text, /자료가 부족해요/);
  // an automatic job that stopped for another reason is still reported, silently
  calls.length = 0; const other = job('schedule', '다른 이유'); await agent.notifyInsight({ kind: 'failed', job: store.setState(other.id, 'failed', { failure: 'timeout' }) });
  assert.equal(sent()[0].payload.disable_notification, true); assert.ok(sent()[0].payload.text.startsWith(`자동 인사이트 #${other.code}를`));
});

test('a round with no news in every try is one silent line with the topics and the next run; no reasons, no link, no text of any post', async () => {
  store.setSchedule({ enabled: true, days: [1, 4], time: '03:30' });
  await agent.notifyInsightSchedule({ kind: 'skipped_news', topics: ['아트리소스 자동화', '유니티 ai 연계', '가'.repeat(60)], next: '2026-12-13T18:30:00.000Z' });
  const [line] = sent();
  assert.equal(line.payload.disable_notification, true); assert.equal(line.payload.chat_id, '42');
  assert.equal(line.payload.text, `이번 회차는 주제 3개(«아트리소스 자동화», «유니티 ai 연계», «${'가'.repeat(40)}»)에 새 소식이 적어 쉬었어요. 다음 자동 실행: 12/14(월) 03:30`);
  assert.equal(line.payload.text.split('\n').length, 1); assert.ok(!/https?:|관리 화면|#/.test(line.payload.text));
  calls.length = 0; await agent.notifyInsightSchedule({ kind: 'skipped_news', topics: ['하나'], next: null });
  assert.equal(sent()[0].payload.text, '이번 회차는 주제 1개(«하나»)에 새 소식이 적어 쉬었어요. 자동 실행은 꺼져 있어요');
});

test('skipped runs: one silent line each, with the reason and the next time; a banned topic is named by number only', async () => {
  await agent.notifyInsightSchedule({ kind: 'skipped_limit', topicId: 3, reason: '오늘 인사이트는 2편까지예요.', next: '2026-12-13T18:30:00.000Z' });
  await agent.notifyInsightSchedule({ kind: 'skipped_reviews', topicId: 3, reason: '검토 대기 글이 5편이에요. 먼저 승인하거나 거두어 주세요.', next: '2026-12-13T18:30:00.000Z' });
  await agent.notifyInsightSchedule({ kind: 'skipped_leak', topicId: 7, reason: '모래게임즈 단어가 들어 있어요', next: null });
  const texts = sent().map(c => c.payload.text);
  assert.equal(texts[0], '자동 인사이트를 이번엔 쉬었어요: 오늘 인사이트는 2편까지예요. 다음: 12/14(월) 03:30');
  assert.equal(texts[1], '자동 인사이트를 이번엔 쉬었어요: 검토 대기 글이 5편이에요. 먼저 승인하거나 거두어 주세요. 다음: 12/14(월) 03:30');
  assert.equal(texts[2], '자동 인사이트 주제 #7에 공개 글에 쓸 수 없는 단어가 있어요. 관리 화면에서 고쳐 주세요.');
  assert.ok(sent().every(c => c.payload.disable_notification === true && c.payload.chat_id === '42'));
  assert.ok(!texts.join('').includes('모래게임즈'));
});

test('without a paired chat the skip notice is dropped quietly', async () => {
  const lone = createTelegramAgent({ directory: mkdtempSync(join(tmpdir(), 'ins-sched-lone-')), keychain: { read: async () => 'token' }, upstream: {}, planner: {}, insights: { store, submitter: {}, origin: ORIGIN }, api: async (_t, m, p) => { calls.push({ method: m, payload: p }); return {}; } });
  await lone.notifyInsightSchedule({ kind: 'skipped_limit', topicId: 1, reason: '이유', next: null }); assert.equal(sent().length, 0);
});

test('with the morning digest on, automatic reports and skipped rounds are queued as one line each; manual reports and approvals stay immediate', async () => {
  const dir2 = mkdtempSync(join(tmpdir(), 'ins-digest-tg-')), out = [];
  let secret2;
  const api = async (_t, method, payload) => {
    out.push({ method, payload });
    if (method === 'getMe') return { is_bot: true, username: 'Bochi_j_bot' };
    if (method === 'setWebhook') { secret2 = payload.secret_token; return true; }
    if (method === 'getWebhookInfo') return { url: ORIGIN + '/api/chat/telegram/webhook', allowed_updates: ['message'] };
    return method === 'sendMessage' && payload.reply_markup ? { message_id: 500 + seq++ } : {};
  };
  const digestAgent = createTelegramAgent({ directory: dir2, keychain: { read: async () => 'token' }, upstream: {}, planner: {}, reminderDb: new DatabaseSync(':memory:'), reminderOptions: { auto: false }, insights: { store, submitter: createInsightSubmitter({ store, leakGuard: createLeakGuard() }), origin: ORIGIN }, api });
  const pair = await digestAgent.connect(ORIGIN);
  await digestAgent.update(secret2, msg(1, 42, `/start ${pair.code}`));
  out.length = 0; calls.length = 0;
  const lines = () => new DatabaseSync(join(dir2, 'agent.sqlite')).prepare('SELECT kind,key,line FROM brief_digest ORDER BY rowid').all();
  const sentOut = () => out.filter(c => c.method === 'sendMessage');

  const auto = job('schedule', '유니티 AI 연계');
  const held = store.setState(auto.id, 'held', { failure: 'check_failed', checks: { ok: false, results: [], reasons: ['length: 모자라요 «비밀 초안 문장»', 'citations: 출처가 «이런 문장이라» 모자라요'] } });
  await digestAgent.notifyInsight({ kind: 'held', job: held }); await digestAgent.notifyInsight({ kind: 'held', job: held });
  assert.equal(sentOut().length, 0); assert.equal(lines().length, 1);
  const [l] = lines(); assert.equal(l.kind, 'insight'); assert.equal(l.key, `insight-report:${held.id}:${held.draftRev}`);
  assert.equal(l.line, `• #${held.code} «유니티 AI 연계»를 멈췄어요 (length, citations)`);
  assert.ok(!/모자라요|비밀|이런 문장/.test(l.line));

  await digestAgent.notifyInsightSchedule({ kind: 'skipped_news', topics: ['가', '나', '다'], next: null });
  assert.equal(sentOut().length, 0); assert.equal(lines().length, 2);
  assert.match(lines()[1].key, /^insight-schedule:skipped_news:\d{4}-\d\d-\d\dT\d\d:\d\d$/); assert.match(lines()[1].line, /주제 3개에 새 소식이 적어 쉬었어요\.$/);
  // skipped_leak is never stacked: the owner has to fix the topic, so it goes out at once and silently, with the old wording
  await digestAgent.notifyInsightSchedule({ kind: 'skipped_leak', topicId: 4 });
  assert.equal(sentOut().length, 1); assert.equal(lines().length, 2);
  assert.equal(sentOut()[0].payload.text, '자동 인사이트 주제 #4에 공개 글에 쓸 수 없는 단어가 있어요. 관리 화면에서 고쳐 주세요.'); assert.equal(sentOut()[0].payload.disable_notification, true);
  out.length = 0;

  const manual = job('web', '손으로 고른 주제'); const failed = store.setState(manual.id, 'failed', { failure: 'timeout' });
  await digestAgent.notifyInsight({ kind: 'failed', job: failed });
  assert.equal(sentOut().length, 1); assert.ok(sentOut()[0].payload.text.startsWith(`인사이트 #${failed.code}를`)); assert.equal(lines().length, 2);

  out.length = 0; const approval = job('schedule'); review(approval); await digestAgent.sendInsightApprovals();
  assert.ok(sentOut()[0].payload.text.startsWith('자동 인사이트 승인 요청')); assert.ok(sentOut()[0].payload.reply_markup);
  rmSync(dir2, { recursive: true, force: true });
});

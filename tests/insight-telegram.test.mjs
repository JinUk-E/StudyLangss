import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTelegramAgent } from '../lib/telegram-agent.mjs';
import { createInsightsStore } from '../lib/insights-store.mjs';
import { createInsightSubmitter } from '../lib/insight/trigger.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';

const ORIGIN = 'https://starlightforge.duckdns.org';
let dir, store, agent, calls, secret, now, kicked, webhook, nextMessage, chatAnswers, failSend, failPlain;
const clock = () => new Date(now);
const sent = method => calls.filter(c => c.method === method);
const tick = () => agent.sendInsightApprovals();
const msg = (id, user, text, extra = {}) => ({ update_id: id, message: { from: { id: user }, chat: { id: user, type: 'private' }, text, ...extra } });
const press = (id, data, { user = 42, chat = user, type = 'private', bot = false, messageId = 100 } = {}) => ({ update_id: id, callback_query: { id: 'cb' + id, from: { id: user, is_bot: bot }, message: { message_id: messageId, chat: { id: chat, type } }, data } });
const wait = ms => new Promise(r => setTimeout(r, ms));
let seq = 0;
/** A review copy waiting for approval; returns ids after the request message has been sent to Telegram (message 100). */
async function pendingRequest(title = '로컬 모델 이야기') {
  now += 60000; seq++;
  const job = store.createJob({ topicText: '주제' + seq, trigger: 'web', requestKey: 'web:key-' + seq + '-abc' }).job;
  const { post, approval } = store.saveReview(job.id, { title, summary: '비밀스러운 요약 문장이에요', body: '비밀스러운 본문 문장이에요 [1].', tags: ['a'], sources: [{ n: 1, title: '자료', url: 'https://alpha.example.org/a', method: 'original' }] });
  nextMessage = 100; await tick();
  return { job, post, approval };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ins-tg-')); now = Date.parse('2026-12-09T03:00:00Z'); seq = 0; failSend = false; failPlain = false; calls = []; kicked = 0; nextMessage = 100;
  store = createInsightsStore({ file: join(dir, 'i.sqlite'), clock });
  const submitter = createInsightSubmitter({ store, leakGuard: createLeakGuard(), kick: () => { kicked++; } });
  webhook = { url: ORIGIN + '/api/chat/telegram/webhook', allowed_updates: ['message'] };
  chatAnswers = [];
  const api = async (_token, method, payload) => {
    calls.push({ method, payload });
    if (method === 'getMe') return { is_bot: true, username: 'Bochi_j_bot' };
    if (method === 'setWebhook') { secret = payload.secret_token; webhook = { url: payload.url, allowed_updates: payload.allowed_updates }; return true; }
    if (method === 'getWebhookInfo') return webhook;
    if (method === 'sendMessage' && !payload.reply_markup && failPlain) throw new Error('network');
    if (method === 'sendMessage' && payload.reply_markup) { if (failSend) throw new Error('network'); return { message_id: nextMessage++ }; }
    return {};
  };
  const upstream = { capabilities: async () => [], async *generate() { chatAnswers.push('chat'); yield { message: { content: '평소 대화예요' }, done: true }; } };
  agent = createTelegramAgent({ directory: dir, keychain: { read: async () => 'token' }, upstream, planner: {}, insights: { store, submitter, origin: ORIGIN }, api });
  const pair = await agent.connect(ORIGIN);
  await agent.update(secret, msg(1, 42, `/start ${pair.code}`));
  calls.length = 0;
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

test('«인사이트 <주제>» from the paired chat starts one job, once per update', async () => {
  assert.equal(await agent.update(secret, msg(10, 42, '인사이트 로컬 언어 모델')), true);
  assert.equal(await agent.update(secret, msg(10, 42, '인사이트 로컬 언어 모델')), true);
  const jobs = store.listJobs(); assert.equal(jobs.length, 1); assert.equal(jobs[0].trigger, 'telegram'); assert.equal(jobs[0].topicText, '로컬 언어 모델'); assert.equal(kicked, 1);
  const replies = sent('sendMessage'); assert.equal(replies.length, 1); assert.match(replies[0].payload.text, new RegExp(`#${jobs[0].code}`));
  await wait(30); assert.deepEqual(chatAnswers, []);
});

test('refusals answer once and create nothing; ordinary talk about insights stays ordinary chat', async () => {
  await agent.update(secret, msg(11, 42, '인사이트 모래게임즈 매출')); await agent.update(secret, msg(11, 42, '인사이트 모래게임즈 매출'));
  assert.equal(store.listJobs().length, 0); assert.equal(sent('sendMessage').length, 1); assert.match(sent('sendMessage')[0].payload.text, /쓸 수 없는 단어/);
  await agent.update(secret, msg(12, 42, '인사이트 결과 알려 줘')); await wait(40);
  assert.equal(store.listJobs().length, 0); assert.deepEqual(chatAnswers, ['chat']);
  await agent.update(secret, msg(13, 42, '인사이트 첫째 주제')); store.setState(store.listJobs()[0].id, 'stored');
  await agent.update(secret, msg(14, 42, '인사이트 둘째 주제')); store.setState(store.listJobs()[0].id, 'stored');
  const before = store.listJobs().length;
  await agent.update(secret, msg(15, 42, '인사이트 셋째 주제')); store.setState(store.listJobs()[0].id, 'stored');
  const full = store.listJobs().length;
  await agent.update(secret, msg(16, 42, '인사이트 넷째 주제'));
  assert.equal(store.listJobs().length, full); assert.ok(full > before); assert.match(sent('sendMessage').at(-1).payload.text, /오늘 인사이트는 3편/);
});

test('strangers, groups, bots, a wrong secret and updates from before pairing cannot start work', async () => {
  assert.equal(await agent.update('wrong', msg(20, 42, '인사이트 몰래 시작')), false);
  await agent.update(secret, msg(21, 99, '인사이트 남의 요청'));
  await agent.update(secret, { update_id: 22, message: { from: { id: 42 }, chat: { id: -5, type: 'group' }, text: '인사이트 그룹에서' } });
  await agent.update(secret, { update_id: 23, message: { from: { id: 42, is_bot: true }, chat: { id: 42, type: 'private' }, text: '인사이트 봇이' } });
  await agent.update(secret, msg(1, 42, '인사이트 오래된 업데이트'));
  assert.equal(store.listJobs().length, 0);
});

test('an approval request carries only the title, a preview link and the expiry, with two buttons', async () => {
  const { post, approval } = await pendingRequest('제목만 나가요');
  const [message] = sent('sendMessage'); assert.ok(message);
  assert.equal(message.payload.chat_id, '42');
  assert.ok(message.payload.text.includes('제목만 나가요')); assert.ok(message.payload.text.includes(`${ORIGIN}/chat/insights/${post.id}`));
  for (const secretText of ['비밀스러운', '본문', '요약', 'alpha.example.org']) assert.ok(!message.payload.text.includes(secretText), secretText);
  assert.deepEqual(message.payload.reply_markup.inline_keyboard[0].map(b => b.callback_data), [`ins:a:${approval.id}`, `ins:h:${approval.id}`]);
  assert.ok(message.payload.reply_markup.inline_keyboard[0].every(b => b.callback_data.length <= 64));
  assert.equal(store.getApproval(approval.id).status, 'sent'); assert.equal(store.getApproval(approval.id).telegramMessageId, 100);
  await tick(); assert.equal(sent('sendMessage').length, 1, 'no second send');
});

test('with no paired chat an approval request is left pending, not claimed', async () => {
  store.createJob({ topicText: '대기', trigger: 'web', requestKey: 'web:nochat-key' });
  const job = store.listJobs()[0], { approval } = store.saveReview(job.id, { title: 't', summary: 's', body: 'b [1].', tags: [], sources: [{ n: 1, title: 'x', url: 'https://alpha.example.org/', method: 'original' }] });
  const unpaired = createTelegramAgent({ directory: join(dir, 'u'), keychain: { read: async () => 'token' }, upstream: {}, planner: {}, insights: { store, submitter: { submit() {} }, origin: ORIGIN }, api: async () => ({}) });
  await unpaired.sendInsightApprovals();
  assert.equal(store.getApproval(approval.id).status, 'pending');
});

test('a send that fails is marked failed and is not retried by itself', async () => {
  failSend = true;
  const { approval } = await pendingRequest('전송 실패');
  assert.equal(store.getApproval(approval.id).status, 'send_failed');
  failSend = false; await tick(); await tick();
  assert.equal(sent('sendMessage').filter(c => c.payload.reply_markup).length, 1, 'only the failed attempt');
  assert.equal(store.getApproval(approval.id).status, 'send_failed');
  const again = store.requestApproval(store.getApproval(approval.id).postId); await tick();
  assert.equal(store.getApproval(again.id).status, 'sent');
});

test('only the paired owner pressing a real button on its own message can publish; every forgery is ignored', async () => {
  const { post, approval } = await pendingRequest();
  const data = `ins:a:${approval.id}`;
  const published = () => store.getPost(post.id).status === 'published';
  assert.equal(await agent.update('wrong', press(30, data)), false);
  for (const [id, forged] of [[31, press(31, data, { user: 99 })], [32, press(32, data, { type: 'group', chat: -7 })], [33, press(33, data, { bot: true })], [34, press(34, data, { messageId: 101 })], [35, press(35, 'ins:a:short')], [36, press(36, `ins:x:${approval.id}`)], [37, press(37, `ins:a:${approval.id}x`)], [38, press(38, data, { chat: 43 })], [1, press(1, data)]]) {
    await agent.update(secret, forged); assert.equal(published(), false, `forgery ${id}`);
  }
  assert.equal(sent('answerCallbackQuery').length, 0, 'forgeries get no reaction'); assert.equal(sent('editMessageText').length, 0);
  assert.equal(store.getApproval(approval.id).status, 'sent');
  await agent.update(secret, press(40, data));
  assert.equal(published(), true);
  assert.equal(sent('answerCallbackQuery').length, 1); const edit = sent('editMessageText')[0].payload;
  assert.deepEqual(edit.reply_markup.inline_keyboard, []); assert.ok(edit.text.includes(`${ORIGIN}/insights/${post.id}`)); assert.ok(!edit.text.includes('본문'));
  await agent.update(secret, press(40, data)); await agent.update(secret, press(41, data));
  assert.equal(sent('editMessageText').length, 1); assert.match(sent('answerCallbackQuery').at(-1).payload.text, /이미 처리/);
});

test('hold keeps the copy private; a late press after 48 hours is expired and the message loses its buttons', async () => {
  const held = await pendingRequest('보류할 글');
  await agent.update(secret, press(50, `ins:h:${held.approval.id}`));
  assert.equal(store.getPost(held.post.id).status, 'review'); assert.equal(store.getJob(held.job.id).state, 'held'); assert.match(sent('editMessageText').at(-1).payload.text, /보류/);
  const late = await pendingRequest('늦은 글');
  now += 48 * 3600000 + 1000; calls.length = 0;
  await tick();
  assert.equal(store.getApproval(late.approval.id).status, 'expired'); assert.equal(sent('editMessageText').length, 1); assert.deepEqual(sent('editMessageText')[0].payload.reply_markup.inline_keyboard, []);
  await agent.update(secret, press(51, `ins:a:${late.approval.id}`, { messageId: 101 }));
  assert.equal(store.getPost(late.post.id).status, 'review');
});

test('a changed draft or a re-pairing makes the old button useless', async () => {
  const stale = await pendingRequest('바뀔 글');
  store.editPost(stale.post.id, { expectedRevision: 1, body: '다른 본문이에요 [1].' });
  await agent.update(secret, press(60, `ins:a:${stale.approval.id}`));
  assert.equal(store.getPost(stale.post.id).status, 'review'); assert.match(sent('editMessageText').at(-1).payload.text, /바뀌어서/);
  const other = await pendingRequest('짝 바뀔 글');
  const pair = await agent.connect(ORIGIN); await agent.update(secret, msg(70, 77, `/start ${pair.code}`));
  await agent.update(secret, press(71, `ins:a:${other.approval.id}`, { user: 77, messageId: 101 }));
  await agent.update(secret, press(72, `ins:a:${other.approval.id}`, { user: 42, messageId: 101 }));
  assert.equal(store.getPost(other.post.id).status, 'review');
});

test('turning the buttons on adds callback_query and nothing else', async () => {
  webhook = { url: ORIGIN + '/api/chat/telegram/webhook', allowed_updates: ['message'] };
  assert.deepEqual(await agent.syncWebhook(ORIGIN), { changed: true });
  const set = sent('setWebhook').at(-1).payload;
  assert.deepEqual(set.allowed_updates, ['message', 'callback_query']); assert.equal(set.url, ORIGIN + '/api/chat/telegram/webhook'); assert.equal(set.secret_token, secret); assert.equal(set.drop_pending_updates, undefined);
  assert.equal(agent.status().paired, true);
  const before = sent('setWebhook').length;
  assert.deepEqual(await agent.syncWebhook(ORIGIN), { changed: false }); assert.equal(sent('setWebhook').length, before);
  assert.equal(await agent.update(secret, msg(80, 42, '평소 대화')), true);
});

const stop = (state, failure, patch = {}) => {
  const job = store.createJob({ topicText: '유니티 cli', trigger: 'web', requestKey: 'web:rep-' + Math.random().toString(36).slice(2, 10) }).job;
  return store.setState(job.id, state, { failure, ...patch });
};
const reasons = ['length: 본문이 1441자예요(1500~2500자)', 'format: 코드 블록과 큰 제목을 쓰지 않아요', 'citations: 각주 없는 문단이 1개예요: «' + 'Unity CLI는 GUI 없이 빌드를 돌리는 방법을 소개하는 아주 긴 인용 문장이에요 계속' + '…»', 'style: 해요체 문장이 48%예요(85% 이상), 줄표를 쓰지 않아요', 'x: 다섯째', 'y: 여섯째는 잘려요'];

test('a held job is reported once: topic, check codes with reasons, admin link, no draft text', async () => {
  const job = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons }, draft: JSON.stringify({ head: { title: '비밀 제목' }, body: '비밀 본문이에요' }) });
  await agent.notifyInsight({ kind: 'held', job });
  const [report] = sent('sendMessage'); assert.ok(report);
  const text = report.payload.text;
  assert.equal(report.payload.chat_id, '42'); assert.match(text, new RegExp(`#${job.code}`)); assert.ok(text.includes('주제: 유니티 cli'));
  assert.ok(text.includes('- length: 본문이 1441자예요(1500~2500자)')); assert.ok(text.includes('style: 해요체 문장이 48%예요'));
  assert.equal(text.split('\n').filter(l => l.startsWith('- ')).length, 5); assert.ok(!text.includes('여섯째'));
  assert.ok(text.includes(`${ORIGIN}/chat/insights/`)); assert.ok(!text.includes('비밀'));
  assert.ok(!text.includes('Unity CLI')); assert.ok(text.includes('«…»'));
  await tick(); await agent.notifyInsight({ kind: 'held', job }); assert.equal(sent('sendMessage').length, 1);
});

test('a failed job is reported with its failure text; owner holds and expiries are not', async () => {
  stop('failed', 'too_few_sources'); stop('held', 'approval_hold'); stop('held', 'approval_expired');
  await tick();
  const messages = sent('sendMessage'); assert.equal(messages.length, 1);
  assert.match(messages[0].payload.text, /완성하지 못했어요/); assert.ok(messages[0].payload.text.includes('too_few_sources: 자료가 부족해요'));
});

test('a redraft that stops again is reported again, but the same draftRev is not', async () => {
  const first = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: ['length: 짧아요'] } });
  await tick(); assert.equal(sent('sendMessage').length, 1);
  const queued = store.redraft(first.id, ''); assert.equal(queued.draftRev, 2);
  store.setState(first.id, 'held', { failure: 'check_failed', checks: { ok: false, results: [], reasons: ['style: 해요체 낮음'] } });
  await tick(); await tick(); assert.equal(sent('sendMessage').length, 2); assert.ok(sent('sendMessage')[1].payload.text.includes('style: 해요체 낮음'));
});

test('unpaired chats wait: nothing is claimed or sent', async () => {
  const unpaired = createTelegramAgent({ directory: join(dir, 'u2'), keychain: { read: async () => 'token' }, upstream: {}, planner: {}, insights: { store, submitter: { submit() {} }, origin: ORIGIN }, api: async () => ({}) });
  const job = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: ['length: 짧아요'] } });
  await unpaired.sendInsightApprovals(); assert.equal(store.getJob(job.id).reportedRev, null); assert.equal(sent('sendMessage').length, 0);
});

test('a failed send releases the report and does not retry within a minute', async () => {
  const job = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: ['length: 짧아요'] } });
  failPlain = true; await tick(); await tick();
  assert.equal(sent('sendMessage').length, 1); assert.equal(store.getJob(job.id).reportedRev, null);
  failPlain = false; assert.equal(store.claimNextReport().id, job.id);
});

test('draft quotes in reasons never leave, even secrets, banned words or an unclosed quote', async () => {
  const secretLike = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const job = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: [`citations: 각주 없는 문단이 1개예요: «${secretLike}…», 둘째 «모래게임즈 매출…»`, `repetition: 같은 문장이 반복돼요: «토큰 ${secretLike} 뒤에 » 가 섞여요…»`, `x: 끝이 열린 «${secretLike}`] } });
  await agent.notifyInsight({ kind: 'held', job });
  const text = sent('sendMessage')[0].payload.text;
  assert.ok(!text.includes('sk-')); assert.ok(!text.includes('모래게임즈')); assert.ok(!text.includes('섞여요…')); assert.ok(text.includes('citations: 각주 없는 문단이 1개예요: «…»'));
});

test('a permanently failing report is given up after three tries and cannot block later reports', async () => {
  const first = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: ['length: 짧아요'] } });
  for (let i = 0; i < 3; i++) { const claimed = store.claimNextReport(); assert.equal(claimed.id, first.id); store.releaseReport(claimed.id, claimed.draftRev); }
  assert.equal(store.claimNextReport(), null);
  const later = stop('failed', 'too_few_sources'); assert.equal(store.claimNextReport().id, later.id);
});

test('a job whose send failed once waits behind fresh stops', async () => {
  const a = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: ['a: x'] } });
  const c = store.claimNextReport(); store.releaseReport(c.id, c.draftRev); assert.equal(c.id, a.id); const b = stop('held', 'check_failed', { checks: { ok: false, results: [], reasons: ['b: y'] } });
  assert.equal(store.claimNextReport().id, b.id);
});

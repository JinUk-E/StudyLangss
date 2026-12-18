import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInsightsStore, createInsightsReader } from '../lib/insights-store.mjs';
import { parseBody } from '../lib/insight-render.mjs';

let dir, file, now, store, reader;
const clock = () => new Date(now);
const minutes = n => { now += n * 60000; };
const sources = [{ n: 1, title: '자료', url: 'https://alpha.example.org/a', publisher: '알파', method: 'original' }];
const content = (extra = {}) => ({ title: '제목', summary: '요약', body: '본문이에요 [1].', tags: ['태그'], visibility: 'public', sources, topic: '주제', ...extra });
let seq = 0;
const newJob = (extra = {}) => { minutes(1); return store.createJob({ topicText: '주제 ' + ++seq, trigger: 'web', requestKey: `web:req-${seq}-${Math.random().toString(36).slice(2, 6)}`, ...extra }).job; };
/** A review copy whose request has been "sent" to Telegram chat 42, message 7. */
function reviewed(extra = {}) {
  const job = newJob();
  const { post, approval } = store.saveReview(job.id, content(extra));
  store.claimNextApproval(); store.markSent(approval.id, { chatId: '42', messageId: 7 });
  return { job, post, approval };
}
const press = (approval, extra = {}) => store.decide({ approvalId: approval.id, action: 'approve', updateId: ++seq + 1000, chatId: '42', messageId: 7, ...extra });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'insights-')); file = join(dir, 'sub', 'insights.sqlite'); now = Date.parse('2026-12-09T03:00:00Z'); store = createInsightsStore({ file, clock }); reader = createInsightsReader(file); seq = 0; });
afterEach(() => { reader.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

test('the data folder is private and the portfolio reader cannot write', () => {
  assert.equal(statSync(join(dir, 'sub')).mode & 0o777, 0o700); assert.equal(statSync(file).mode & 0o777, 0o600);
  const { post } = reviewed(); press(store.getPost(post.id).approval);
  assert.equal(reader.listPublic().items.length, 1);
  assert.equal(reader.run, undefined); assert.equal(reader.db, undefined);
  const readonly = new DatabaseSync(file, { readOnly: true });
  assert.throws(() => readonly.exec("UPDATE insight_posts SET status='published'"), /readonly|read-only/i);
  readonly.close();
});

test('a missing board file is an empty public board, not an error', () => {
  const empty = createInsightsReader(join(dir, 'nothing.sqlite'));
  assert.deepEqual(empty.listPublic(), { items: [], nextCursor: null }); assert.equal(empty.getPublic('00000000-0000-0000-0000-000000000000'), null);
});

test('intake limits: one active job, three per day; failed jobs are not counted; repeats are idempotent', () => {
  const first = store.createJob({ topicText: '첫 주제', trigger: 'chat', requestKey: 'chat:one-key' });
  assert.equal(store.createJob({ topicText: '첫 주제', trigger: 'chat', requestKey: 'chat:one-key' }).duplicate, true);
  assert.throws(() => store.createJob({ topicText: '둘째', trigger: 'web', requestKey: 'web:second' }), e => e.status === 409 && e.message.includes(first.job.code));
  store.setState(first.job.id, 'stored');
  store.createJob({ topicText: '둘째', trigger: 'web', requestKey: 'web:second' });
  store.setState(store.listJobs()[0].id, 'stored');
  store.createJob({ topicText: '셋째', trigger: 'web', requestKey: 'web:third' });
  store.setState(store.listJobs()[0].id, 'stored');
  assert.throws(() => store.createJob({ topicText: '넷째', trigger: 'web', requestKey: 'web:fourth' }), e => e.status === 429 && e.reason === 'day' && /오늘 인사이트는 3편/.test(e.message));
  store.setSchedule({ perDay: 2 });   // the daily limit is a setting (1~3)
  assert.throws(() => store.createJob({ topicText: '다섯째', trigger: 'web', requestKey: 'web:fifth' }), e => /2편/.test(e.message));
  store.setSchedule({ perDay: 3 });
  minutes(24 * 60);
  for (let i = 0; i < 5; i++) { store.createJob({ topicText: 'n' + i, trigger: 'web', requestKey: 'web:day-' + i }); store.setState(store.listJobs()[0].id, 'failed', { failure: 'x' }); }
  store.createJob({ topicText: '실패는 세지 않아요', trigger: 'web', requestKey: 'web:after-failed' });
});
test('no weekly cap: three a day for eight days all go through (a rolling week would refuse the 22nd)', () => {
  for (let day = 0; day < 8; day++) { for (let i = 0; i < 3; i++) { newJob(); store.setState(store.listJobs()[0].id, 'stored'); store.db.prepare("UPDATE insight_posts SET status='published'").run(); minutes(5 * 60); } minutes(9 * 60); }
  assert.equal(store.listJobs({ limit: 100 }).length, 24);
});
test('five review copies block a new request', () => {
  for (let i = 0; i < 5; i++) { const job = newJob(); store.saveReview(job.id, content({ title: 't' + i })); store.setState(job.id, 'stored'); if (i % 2) minutes(24 * 60); }
  minutes(24 * 60);
  assert.throws(() => newJob(), e => e.status === 409 && /검토 대기 글이 5편/.test(e.message));
});

test('saving a review copy creates the post, its sources and one 48 hour request in a single step', () => {
  const job = newJob();
  const { post, approval } = store.saveReview(job.id, content());
  assert.equal(post.status, 'review'); assert.equal(post.author, 'stella'); assert.equal(approval.status, 'pending');
  assert.equal(Date.parse(approval.expiresAt) - now, 48 * 3600000);
  assert.equal(store.getJob(job.id).state, 'stored'); assert.equal(store.getPost(post.id).sources.length, 1);
  assert.equal(reader.getPublic(post.id), null); assert.deepEqual(reader.listPublic().items, []);
  assert.throws(() => store.saveReview(job.id, content({ sources: [{ ...sources[0], url: 'http://insecure.example.org/' }] })).post, /HTTPS/);
  assert.throws(() => store.saveReview(job.id, content({ title: 'x'.repeat(81) })), /제목/);
});

test('approval publishes exactly once: right chat, right message, fresh digest', () => {
  const { post, approval } = reviewed();
  assert.equal(press(approval, { chatId: '99' }).outcome, 'invalid');
  assert.equal(press(approval, { messageId: 8 }).outcome, 'invalid');
  assert.equal(press(approval, { action: 'maybe' }).outcome, 'invalid');
  assert.equal(reader.listPublic().items.length, 0);
  assert.equal(press(approval, { updateId: 5001 }).outcome, 'published');
  assert.equal(press(approval, { updateId: 5001 }).outcome, 'duplicate');
  assert.equal(press(approval, { updateId: 5002 }).outcome, 'duplicate');
  const view = reader.getPublic(post.id);
  assert.equal(view.title, '제목'); assert.equal(view.author, 'stella'); assert.equal(view.revision, undefined); assert.equal(view.digest, undefined);
  assert.equal(store.getJob(post.jobId).state, 'published');
  assert.equal(store.decide({ approvalId: 'nope', action: 'approve', updateId: 9, chatId: '42', messageId: 7 }).outcome, 'invalid');
});

test('the same update id can decide only one request', () => {
  const a = reviewed(), b = reviewed();
  assert.equal(press(a.approval, { updateId: 777 }).outcome, 'published');
  assert.equal(press(b.approval, { updateId: 777 }).outcome, 'duplicate');
  assert.equal(reader.listPublic().items.length, 1);
});

test('an edit after the request was sent makes the old button stale and sends a new request', () => {
  const { post, approval } = reviewed();
  const edited = store.editPost(post.id, { expectedRevision: 1, body: '고친 본문이에요 [1].' });
  assert.equal(edited.revision, 2); assert.equal(store.getApproval(approval.id).status, 'superseded');
  assert.equal(press(approval).outcome, 'stale'); assert.equal(reader.listPublic().items.length, 0);
  assert.equal(edited.approval.status, 'pending'); assert.notEqual(edited.approval.id, approval.id); assert.notEqual(edited.approval.digest, approval.digest);
  assert.throws(() => store.editPost(post.id, { expectedRevision: 1, title: '낡은 수정' }), e => e.status === 409);
  assert.equal(store.editPost(post.id, { expectedRevision: 2, tags: ['태그'] }).revision, 3);
});

test('digest and draft revision must match; a redraft invalidates the old request', () => {
  const { job, post, approval } = reviewed();
  store.db.prepare('UPDATE insight_posts SET digest=? WHERE id=?').run('tampered', post.id);
  assert.equal(press(approval).outcome, 'stale'); assert.equal(store.getApproval(approval.id).status, 'stale');
  const second = reviewed(); store.setState(second.job.id, 'held', { failure: 'check_failed' });
  const next = store.redraft(second.job.id, '더 짧게'); assert.equal(next.draftRev, 2); assert.equal(next.state, 'queued'); assert.equal(store.getApproval(second.approval.id).status, 'superseded');
  assert.equal(press(second.approval).outcome, 'stale');
  const again = store.saveReview(second.job.id, content({ title: '새 회차' }));
  assert.equal(again.post.id, second.post.id); assert.equal(again.post.revision, 2); assert.equal(again.post.draftRev, 2);
  store.setState(second.job.id, 'held'); store.redraft(second.job.id); store.setState(second.job.id, 'held');
  assert.throws(() => store.redraft(second.job.id), e => e.status === 409 && /2번/.test(e.message));
  void job;
});

test('expiry after 48 hours, with or without the button having been sent', () => {
  const first = reviewed(); minutes(48 * 60 + 1);
  assert.equal(press(first.approval).outcome, 'expired');
  const sent = reviewed(), pending = store.saveReview(newJob().id, content({ title: '대기' })).approval;
  minutes(48 * 60 + 1);
  const due = store.expireDue();
  assert.deepEqual(due.map(a => a.id), [sent.approval.id]);
  assert.equal(store.getApproval(sent.approval.id).status, 'expired'); assert.equal(store.getApproval(pending.id).status, 'expired');
  assert.equal(store.getJob(sent.post.jobId).state, 'held'); assert.equal(store.getJob(sent.post.jobId).failure, 'approval_expired');
  assert.equal(press(sent.approval).outcome, 'expired');
  const retry = store.requestApproval(sent.post.id); assert.equal(retry.status, 'pending');
});

test('withdrawn copies cannot be approved; hold keeps the copy private', () => {
  const w = reviewed(); store.withdraw(w.job.id);
  assert.equal(store.getPost(w.post.id).status, 'withdrawn'); assert.equal(press(w.approval).outcome, 'stale'); assert.equal(reader.listPublic().items.length, 0);
  assert.throws(() => store.editPost(w.post.id, { expectedRevision: 1, title: 'x' }), /거둔 글/);
  const h = reviewed(); assert.equal(press(h.approval, { action: 'hold' }).outcome, 'held');
  assert.equal(store.getPost(h.post.id).status, 'review'); assert.equal(store.getJob(h.job.id).state, 'held'); assert.equal(reader.listPublic().items.length, 0);
  assert.equal(press(h.approval).outcome, 'duplicate');
});

test('taking a post down and putting it back needs the same approved text', () => {
  const { post, approval } = reviewed(); press(approval);
  assert.throws(() => store.unpublish(post.id, ''), /이유/);
  store.unpublish(post.id, '사실 확인 중'); assert.equal(reader.getPublic(post.id), null);
  assert.equal(store.getPost(post.id).unpublishReason, '사실 확인 중');
  assert.equal(store.republish(post.id).status, 'published'); store.unpublish(post.id, '다시');
  store.editPost(post.id, { expectedRevision: store.getPost(post.id).revision, body: '바뀐 본문이에요 [1].' });
  assert.throws(() => store.republish(post.id), e => e.status === 409 && /승인 요청/.test(e.message));
  const fresh = store.requestApproval(post.id); store.claimNextApproval(); store.markSent(fresh.id, { chatId: '42', messageId: 9 });
  assert.equal(press(fresh, { messageId: 9 }).outcome, 'published'); assert.equal(reader.getPublic(post.id).blocks[0].inline[0].v, '바뀐 본문이에요 ');
});

test('send bookkeeping: claim once, failures stay failed after a restart, no automatic resend', () => {
  const job = newJob(); const { approval } = store.saveReview(job.id, content());
  const claimed = store.claimNextApproval(); assert.equal(claimed.approval.id, approval.id); assert.equal(store.claimNextApproval(), null);
  assert.equal(store.recoverSending(), 1); assert.equal(store.getApproval(approval.id).status, 'send_failed'); assert.equal(store.claimNextApproval(), null);
  assert.equal(press(approval).outcome, 'invalid');
  const retry = store.requestApproval(claimed.post.id); assert.equal(retry.status, 'pending');
});

test('public listing: visibility, tags, paging; members-only posts need an account', () => {
  const ids = [];
  for (let i = 0; i < 4; i++) { const r = reviewed({ title: `글 ${i}`, tags: i % 2 ? ['짝'] : ['홀'], visibility: i === 3 ? 'members' : 'public' }); minutes(1); press(r.approval); ids.push(r.post.id); minutes(1); if (i % 2) minutes(24 * 60); }
  const all = reader.listPublic({ limit: 2 });
  assert.equal(all.items.length, 2); assert.deepEqual(all.items.map(i => i.title), ['글 2', '글 1']); assert.ok(all.nextCursor);
  const next = reader.listPublic({ limit: 2, cursor: all.nextCursor }); assert.deepEqual(next.items.map(i => i.title), ['글 0']); assert.equal(next.nextCursor, null);
  assert.deepEqual(reader.listPublic({ tag: '짝' }).items.map(i => i.title), ['글 1']);
  assert.deepEqual(reader.listPublic({ includeMembers: true }).items.map(i => i.title)[0], '글 3');
  assert.deepEqual(reader.getPublic(ids[3]), { restricted: true }); assert.equal(reader.getPublic(ids[3], { includeMembers: true }).title, '글 3');
  assert.equal(reader.getPublic('not-an-id'), null);
});

test('body rendering never produces HTML, links or images', () => {
  const blocks = parseBody('## 제목 <b>\n\n문단 **굵게** *기울임* `코드` [1] <script>alert(1)</script> [링크](javascript:alert(1)) ![x](a.png)\n\n- 하나\n- 둘 [2]\n\n> 인용 <img src=x onerror=alert(1)>');
  assert.deepEqual(blocks.map(b => b.type), ['h2', 'p', 'list', 'quote']);
  const flat = JSON.stringify(blocks);
  assert.ok(flat.includes('<script>alert(1)</script>')); // present only as literal text
  for (const block of blocks) for (const token of (block.inline || block.items.flat())) assert.ok(['text', 'strong', 'em', 'code', 'fn'].includes(token.t));
  assert.ok(blocks[1].inline.some(t => t.t === 'fn' && t.n === 1)); assert.ok(!blocks.some(b => b.type === 'a' || b.type === 'img'));
});

test('old working data is cleared after thirty days and events record the history', () => {
  const { job, post, approval } = reviewed(); press(approval);
  store.updateJob(job.id, { pack: [{ n: 1 }], draft: 'x', review: { verdict: 'pass' } });
  minutes(31 * 24 * 60); assert.equal(store.purge(), 1);
  const cleared = store.getJob(job.id); assert.equal(cleared.pack, null); assert.equal(cleared.draft, null);
  assert.deepEqual(store.events(post.id).map(e => e.action), ['publish', 'review_saved', 'approval_requested']);
});

test('interrupted jobs resume once and fail on the second interruption', () => {
  const job = newJob(); store.setState(job.id, 'drafting');
  assert.deepEqual(store.recoverInterrupted(), [{ id: job.id, failed: false }]); assert.equal(store.getJob(job.id).state, 'queued');
  store.setState(job.id, 'drafting');
  assert.deepEqual(store.recoverInterrupted(), [{ id: job.id, failed: true }]); assert.equal(store.getJob(job.id).failure, 'interrupted');
});

test('a published post cannot be edited in place; widening it needs a take-down and a fresh approval', () => {
  const { post, approval } = reviewed({ visibility: 'members' }); press(approval);
  assert.throws(() => store.editPost(post.id, { expectedRevision: 1, visibility: 'public' }), e => e.status === 409 && /내린 뒤/.test(e.message));
  assert.throws(() => store.editPost(post.id, { expectedRevision: 1, body: '몰래 바꾼 본문이에요 [1].' }), e => e.status === 409);
  assert.equal(reader.getPublic(post.id, {}).restricted, true);
  store.unpublish(post.id, '고치려고');
  store.editPost(post.id, { expectedRevision: 1, visibility: 'public' });
  assert.throws(() => store.republish(post.id), e => e.status === 409);
  const fresh = store.requestApproval(post.id); store.claimNextApproval(); store.markSent(fresh.id, { chatId: '42', messageId: 55 });
  assert.equal(press(fresh, { messageId: 55 }).outcome, 'published');
  assert.equal(reader.getPublic(post.id).title, '제목');
});

test('adding the report columns backfills old stopped jobs except those that stopped in the last 24 hours', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ins-mig-')), file = join(dir, 'o.sqlite'), t = Date.parse('2026-12-10T03:00:00Z');
  try {
    const first = createInsightsStore({ file, clock: () => new Date(t) });
    const mk = (key, state, ageHours) => { const job = first.createJob({ topicText: key, trigger: 'web', requestKey: 'web:' + key + '-abcd' }).job; first.setState(job.id, state, { failure: 'check_failed' }); first.db.prepare('UPDATE insight_jobs SET updatedAt=? WHERE id=?').run(new Date(t - ageHours * 3600000).toISOString(), job.id); return job.id; };
    const oldId = mk('old', 'held', 48), recentId = mk('recent', 'held', 3);
    first.db.exec('ALTER TABLE insight_jobs DROP COLUMN reportedRev; ALTER TABLE insight_jobs DROP COLUMN reportTries; ALTER TABLE insight_jobs DROP COLUMN lengthExpanded'); first.close();
    const second = createInsightsStore({ file, clock: () => new Date(t) });
    assert.equal(second.getJob(oldId).reportedRev, 1); assert.equal(second.getJob(recentId).reportedRev, null);
    assert.equal(second.claimNextReport().id, recentId); assert.equal(second.claimNextReport(), null);
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('search output: pure feed functions escape everything, the reader lists public posts only, and the switch defaults off', async () => {
  const { rssXml, sitemapXml, robotsTxt, insightsHead, applyInsightsHead, escapeXml } = await import('../lib/insight-feed.mjs');
  assert.equal(escapeXml('a&b<c>"d\'e\x00\x1f'), 'a&amp;b&lt;c&gt;&quot;d&#39;e');
  const origin = 'https://site.example', items = [{ id: 'i1', title: '<제목>', summary: 'a & b', publishedAt: '2026-12-01T03:00:00.000Z' }];
  const rss = rssXml({ origin, items }); assert.ok(rss.includes('<title>&lt;제목&gt;</title>') && rss.includes('<pubDate>Tue, 01 Dec 2026 03:00:00 GMT</pubDate>') && rss.includes('<atom:link href="https://site.example/insights/rss.xml"'));
  assert.equal(rssXml({ origin, items: [] }).includes('<item>'), false);
  assert.ok(sitemapXml({ origin, posts: items }).includes('<loc>https://site.example/insights/i1</loc><lastmod>2026-12-01</lastmod>'));
  assert.equal(robotsTxt({ origin, indexing: false }), 'User-agent: *\nDisallow: /admin\nDisallow: /api/\nDisallow: /chat\nDisallow: /insights\nDisallow: /study\n');   // byte for byte the old file
  assert.ok(robotsTxt({ origin, indexing: true }).endsWith('Sitemap: https://site.example/insights/sitemap.xml\n'));
  const page = applyInsightsHead('<html><head><meta name="robots" content="noindex,nofollow"><title>x</title></head></html>', insightsHead({ origin, post: { id: 'i1', title: '"><script>', summary: 's' }, indexing: false }));
  assert.ok(!page.includes('<script>') && page.includes('content="noindex,nofollow"') && page.includes('rel="canonical" href="https://site.example/insights/i1"'));
  const reader = createInsightsReader(join(dir, 'nothing.sqlite')); assert.deepEqual(reader.feed(), []); assert.equal(reader.indexAllowed(), false);
  assert.equal(store.getSchedule().indexAllowed, false);
  assert.equal(store.setSchedule({ indexAllowed: true }).indexAllowed, true); assert.throws(() => store.setSchedule({ indexAllowed: 'yes' }), e => e.status === 400);
});

test('the sentence-step counters are added to an old database as 0 and an owner redraft puts them back to 0', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ins-spot-')), file = join(dir, 'o.sqlite'), t = Date.parse('2026-12-18T03:00:00Z');
  try {
    const first = createInsightsStore({ file, clock: () => new Date(t) });
    const job = first.createJob({ topicText: '문장 단계', trigger: 'web', requestKey: 'web:spot-abcd' }).job;
    first.db.exec('ALTER TABLE insight_jobs DROP COLUMN spotFixUsed; ALTER TABLE insight_jobs DROP COLUMN pruneUsed'); first.close();
    const second = createInsightsStore({ file, clock: () => new Date(t) });
    assert.equal(second.getJob(job.id).spotFixUsed, 0); assert.equal(second.getJob(job.id).pruneUsed, 0);
    second.setState(job.id, 'held', { failure: 'check_failed' }); second.updateJob(job.id, { spotFixUsed: 1, pruneUsed: 2, checks: { ok: false, spot: { pruned: [] } } });
    assert.equal(second.getJob(job.id).pruneUsed, 2);
    const again = second.redraft(job.id, '');
    assert.equal(again.spotFixUsed, 0); assert.equal(again.pruneUsed, 0); assert.equal(again.checks, null);
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

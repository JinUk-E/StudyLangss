import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredentials, loadAuth } from '../lib/auth.mjs';
import { createInsightsStore } from '../lib/insights-store.mjs';

let directory, accounts, upstream, chat, portfolio, store, member, outsider, player;
const modelRequests = [], children = new Set();
const passwords = { owner: 'owner-insight-password-2026', member: 'member-insight-password-2026', outsider: 'outsider-insight-password-2026', player: 'player-insight-password-2026' };
const auth = name => ({ Authorization: `Basic ${Buffer.from(`${name}:${passwords[name]}`).toString('base64')}` });
const call = (service, name, path, method = 'GET', value) => fetch(service.base + path, { method, headers: { ...(name ? auth(name) : {}), 'Content-Type': 'application/json', Connection: 'close' }, body: value === undefined ? undefined : JSON.stringify(value) });
async function start(script, env, args = []) {
  const child = spawn(process.execPath, [...args, script], { cwd: new URL('..', import.meta.url), env: { ...process.env, AUTH_FILE: join(directory, 'auth.json'), AUTH_USERS_FILE: join(directory, 'accounts.sqlite'), INSIGHTS_DB: join(directory, 'insights', 'insights.sqlite'), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timeout: ${errors}`)), 15000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`exited ${code}: ${errors}`)); });
    child.stdout.on('data', chunk => { const m = chunk.toString().match(/http:\/\/127.0.0.1:\d+/); if (m) { clearTimeout(timer); resolve(m[0]); } });
  });
  return { child, base };
}
const sources = [{ n: 1, title: '자료', url: 'https://alpha.example.org/a', publisher: '알파', method: 'original' }];
let seq = 0, clockMs = Date.parse('2026-12-01T00:00:00Z');
/** Publish a post the real way: review copy, request sent, pressed. */
function publish({ title, visibility = 'public', tags = ['태그'], keep = false }) {
  clockMs += 24 * 3600000; seq++;
  const job = store.createJob({ topicText: '주제' + seq, trigger: 'web', requestKey: 'web:seed-' + seq + '-key' }).job;
  const { post, approval } = store.saveReview(job.id, { title, summary: title + ' 요약', body: '## 소제목\n\n<script>alert(1)</script> **굵게** [1] [링크](javascript:alert(1)) 본문이에요.', tags, visibility, sources });
  store.claimNextApproval(); store.markSent(approval.id, { chatId: '42', messageId: seq });
  if (!keep) store.decide({ approvalId: approval.id, action: 'approve', updateId: 9000 + seq, chatId: '42', messageId: seq });
  return post;
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stella-insights-http-'));
  await writeFile(join(directory, 'auth.json'), JSON.stringify(await createCredentials('owner', passwords.owner)), { mode: 0o600 });
  const previous = process.env.AUTH_USERS_FILE;
  process.env.AUTH_USERS_FILE = join(directory, 'accounts.sqlite');
  let authenticate;
  try { authenticate = await loadAuth(join(directory, 'auth.json')); } finally { if (previous === undefined) delete process.env.AUTH_USERS_FILE; else process.env.AUTH_USERS_FILE = previous; }
  accounts = authenticate.accounts;
  member = await accounts.create({ username: 'member', password: passwords.member, permissions: ['chat'] });
  player = await accounts.create({ username: 'player', password: passwords.player, permissions: ['play'] });
  outsider = await accounts.create({ username: 'outsider', password: passwords.outsider, permissions: ['study'] });
  upstream = createServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-model', capabilities: ['completion'] }] }));
    if (req.url.startsWith('/search/web')) return res.end(JSON.stringify({ results: [] }));
    if (req.url === '/api/chat') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      modelRequests.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      return res.end(JSON.stringify({ message: { content: '{"queries":["테스트 검색어"]}' }, done: true }) + '\n');
    }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const url = `http://127.0.0.1:${upstream.address().port}`;
  chat = await start('chat-server.mjs', { CHAT_DATA_DIR: join(directory, 'chat'), CHAT_PORT: '0', CHAT_HOST: '127.0.0.1', CHAT_OLLAMA_URL: url, CHAT_SEARCH_URL: url, STELLA_CHAT_MODEL: 'test-model' });
  portfolio = await start('portfolio-server.mjs', { PORTFOLIO_DATA_DIR: directory, PUSH_DATA_DIR: join(directory, 'push'), PUSH_CONFIG_FILE: join(directory, 'push', 'missing.json'), PORTFOLIO_PORT: '0' }, ['--import', './tests/fixtures/github-visibility.mjs']);
  store = createInsightsStore({ file: join(directory, 'insights', 'insights.sqlite'), clock: () => new Date(clockMs) });
});
after(async () => {
  for (const child of children) if (child.exitCode === null) { const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended; }
  store?.close(); accounts?.close();
  if (upstream) { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); }
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('the admin pages and API are for the owner only', async () => {
  const api = ['/api/chat/insights/topics', '/api/chat/insights/jobs', '/api/chat/insights/posts', '/api/chat/insights/blocklist', '/api/chat/insights/status'];
  for (const path of [...api, '/chat/insights/', '/chat/insights/app.js']) {
    assert.equal((await call(chat, null, path)).status, 401, path);
    assert.equal((await call(chat, 'member', path)).status, 403, path);
    assert.equal((await call(chat, 'outsider', path)).status, 403, path);
    assert.equal((await call(chat, 'owner', path)).status, 200, path);
  }
  for (const [method, path, value] of [['POST', '/api/chat/insights/jobs', { topicText: '남의 요청', requestId: 'abcdefgh1' }], ['POST', '/api/chat/insights/topics', { name: '남의 주제' }], ['PUT', '/api/chat/insights/blocklist', { terms: ['abc'] }], ['POST', '/api/chat/insights/webhook/sync', {}], ['DELETE', '/api/chat/insights/topics/1', undefined], ['PUT', '/api/chat/insights/schedule', { enabled: true }]]) { for (const who of ['member', 'outsider']) assert.equal((await call(chat, who, path, method, value)).status, 403, `${who} ${method} ${path}`); }
  assert.equal((await call(chat, null, '/api/chat/insights/topics/1', 'DELETE')).status, 401);
  const page = await call(chat, 'owner', '/chat/insights/'); assert.match(await page.text(), /스텔라 인사이트/);
  assert.equal((await call(chat, 'owner', '/chat/insights/00000000-0000-0000-0000-000000000000')).status, 200);
  assert.equal((await call(chat, 'owner', '/shared/insight-blocks.js')).status, 200);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/posts/00000000-0000-0000-0000-000000000000')).status, 404);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/publish', 'POST', {})).status, 404, 'no publish route exists');
});

test('topics, blocked words and job requests: blocked words refused, repeats idempotent, limits explained', async () => {
  assert.equal((await call(chat, 'owner', '/api/chat/insights/topics', 'POST', { name: '모래게임즈 소식' })).status, 400);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/topics', 'POST', { name: '로컬 AI', direction: '개인 컴퓨터 관점', exclude: ['광고'] })).status, 201);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/topics', 'POST', { name: '로컬 AI' })).status, 409);
  const topics = (await (await call(chat, 'owner', '/api/chat/insights/topics')).json()).topics; assert.equal(topics.length, 1);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/blocklist', 'PUT', { terms: ['특별금지어'] })).status, 200);
  assert.deepEqual((await (await call(chat, 'owner', '/api/chat/insights/blocklist')).json()).terms, ['특별금지어']);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/jobs', 'POST', { topicText: '특별 금지어 이야기', requestId: 'req-blocked-1' })).status, 400);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/jobs', 'POST', { topicText: '정상 주제', requestId: 'x' })).status, 400);
  const first = await call(chat, 'owner', '/api/chat/insights/jobs', 'POST', { topicText: '정상 주제', requestId: 'req-ok-0001' });
  assert.equal(first.status, 202); const job = (await first.json()).job;
  const again = await (await call(chat, 'owner', '/api/chat/insights/jobs', 'POST', { topicText: '정상 주제', requestId: 'req-ok-0001' })).json();
  assert.equal(again.duplicate, true); assert.equal(again.job.id, job.id);
  assert.equal((await call(chat, 'owner', '/api/chat/insights/jobs')).status, 200);
  assert.equal(store.getJob(job.id).topicText, '정상 주제');
});

test('the chat trigger answers without a model and the research prompts never carry the project role', async () => {
  const owner = await (await call(chat, 'owner', '/api/chat/threads', 'POST', { model: 'test-model' })).json();
  const result = await call(chat, 'owner', `/api/chat/threads/${owner.thread.id}/messages`, 'POST', { content: '인사이트 조용한 주제 하나', model: 'test-model' });
  const events = (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(e => e.type === 'done'));
  const text = events.filter(e => e.type === 'delta').map(e => e.text).join('');
  assert.match(text, /인사이트 작업 #[A-Z0-9]{4}|오늘 인사이트는|진행 중/);
  const thread = await (await call(chat, 'owner', `/api/chat/threads/${owner.thread.id}`)).json();
  assert.equal(thread.messages.length, 2); assert.equal(thread.messages[1].status, 'complete');
  await new Promise(r => setTimeout(r, 300));
  assert.ok(modelRequests.length > 0, 'the research job did call the model');
  assert.ok(!modelRequests.some(r => r.messages.some(m => /모래게임즈|어드민/.test(m.content))), 'no project role in any research prompt');
  assert.ok(!modelRequests.some(r => r.messages.some(m => m.content.includes('인사이트 조용한 주제 하나') && m.role === 'user' && !m.content.includes('"topic"'))), 'the conversation message is never forwarded as chat');
  const memberThread = await (await call(chat, 'member', '/api/chat/threads', 'POST', { model: 'test-model' })).json();
  const jobsBefore = (await (await call(chat, 'owner', '/api/chat/insights/jobs')).json()).jobs.length;
  const memberAnswer = await call(chat, 'member', `/api/chat/threads/${memberThread.thread.id}/messages`, 'POST', { content: '인사이트 멤버도 해볼래', model: 'test-model' });
  assert.equal(memberAnswer.status, 200); await memberAnswer.text();
  assert.equal((await (await call(chat, 'owner', '/api/chat/insights/jobs')).json()).jobs.length, jobsBefore, 'a member cannot start insight work');
});

test('the public board shows only approved posts, hides the working fields, and keeps members-only posts for accounts', async () => {
  const open = publish({ title: '공개 글' }), closed = publish({ title: '로그인 글', visibility: 'members', tags: ['멤버'] }), waiting = publish({ title: '대기 글', keep: true });
  const list = await (await call(portfolio, null, '/api/portfolio/insights/public')).json();
  assert.deepEqual(list.items.map(i => i.title), ['공개 글']);
  for (const field of ['revision', 'digest', 'jobId', 'body', 'status']) assert.equal(list.items[0][field], undefined, field);
  assert.deepEqual((await (await call(portfolio, 'member', '/api/portfolio/insights/public')).json()).items.map(i => i.title), ['로그인 글', '공개 글']);
  assert.deepEqual((await (await call(portfolio, null, '/api/portfolio/insights/public?tag=' + encodeURIComponent('멤버'))).json()).items, []);
  const detail = await (await call(portfolio, null, `/api/portfolio/insights/public/${open.id}`)).json();
  assert.equal(detail.post.author, 'stella'); assert.equal(detail.post.sources[0].url, 'https://alpha.example.org/a'); assert.equal(detail.post.digest, undefined); assert.equal(detail.post.revision, undefined); assert.equal(detail.post.approval, undefined);
  assert.ok(JSON.stringify(detail.post.blocks).includes('<script>alert(1)</script>'), 'raw text stays text'); assert.ok(!JSON.stringify(detail.post).includes('"a"'));
  assert.equal((await call(portfolio, null, `/api/portfolio/insights/public/${waiting.id}`)).status, 404);
  assert.equal((await call(portfolio, 'member', `/api/portfolio/insights/public/${waiting.id}`)).status, 404);
  assert.equal((await call(portfolio, null, `/api/portfolio/insights/public/${closed.id}`)).status, 401);
  assert.equal((await call(portfolio, 'member', `/api/portfolio/insights/public/${closed.id}`)).status, 200);
  assert.equal((await call(portfolio, null, '/api/portfolio/insights/public/not-an-id')).status, 404);
  assert.equal((await call(portfolio, null, '/api/portfolio/insights/public', 'POST', {})).status, 401, 'public API is read only; writes stay behind login');
  const owner = await (await call(chat, 'owner', `/api/chat/insights/posts/${open.id}`)).json();
  store.unpublish(open.id, '시험으로 내려요');
  assert.equal((await call(portfolio, null, `/api/portfolio/insights/public/${open.id}`)).status, 404);
  assert.equal(owner.post.status, 'published');
});

test('public pages are served with noindex and the owner can edit, take down and put back through the API', async () => {
  const page = await call(portfolio, null, '/insights/'); assert.equal(page.status, 200); assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow'); assert.match(await page.text(), /noindex/);
  const one = publish({ title: '글 하나' });
  assert.equal((await call(portfolio, null, `/insights/${one.id}`)).status, 200);
  assert.equal((await call(portfolio, null, '/insights')).status, 200);
  assert.equal((await call(portfolio, null, '/site/insights.js')).status, 200); assert.equal((await call(portfolio, null, '/shared/insight-blocks.js')).status, 200);
  assert.match(await (await call(portfolio, null, '/robots.txt')).text(), /Disallow: \/insights/);
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}`, 'PUT', { expectedRevision: 1, title: '고친 제목' })).status, 409, 'no editing while public');
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}/unpublish`, 'POST', { reason: '' })).status, 400);
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}/unpublish`, 'POST', { reason: '확인 필요' })).status, 200);
  assert.equal((await call(portfolio, null, `/api/portfolio/insights/public/${one.id}`)).status, 404);
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}`, 'PUT', { expectedRevision: 1, body: '모래게임즈 이야기예요 [1].' })).status, 400);
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}`, 'PUT', { expectedRevision: 1, title: '고친 제목' })).status, 200);
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}/republish`, 'POST', {})).status, 409);
  assert.equal((await call(chat, 'owner', `/api/chat/insights/posts/${one.id}/request-approval`, 'POST', {})).status, 200);
  const sync = await call(chat, 'owner', '/api/chat/insights/webhook/sync', 'POST', {});
  assert.equal(sync.status, 403, 'needs a same-site origin');
  const nullOrigin = await fetch(chat.base + '/api/chat/insights/webhook/sync', { method: 'POST', headers: { ...auth('owner'), 'Content-Type': 'application/json', Origin: 'null' }, body: '{}' });
  assert.equal(nullOrigin.status, 403);
});

test('RSS, sitemap, robots and head tags: public posts only, escaped, cached, closed to search until the switch is on', async () => {
  const mine = publish({ title: 'A&B <글> "따옴표"' }), hidden = publish({ title: '로그인 전용', visibility: 'members' }), waiting = publish({ title: '대기 중', keep: true });
  const text = async path => (await call(portfolio, null, path)).text();
  // switch off (default): robots closed, noindex on pages, but the files exist
  assert.match(await text('/robots.txt'), /Disallow: \/insights/); assert.doesNotMatch(await text('/robots.txt'), /Sitemap/);
  const off = await call(portfolio, null, `/insights/${mine.id}`); assert.equal(off.headers.get('x-robots-tag'), 'noindex, nofollow');
  const offHtml = await off.text(); assert.match(offHtml, /<meta name="robots" content="noindex,nofollow">/); assert.match(offHtml, new RegExp(`<link rel="canonical" href="https://starlightforge.duckdns.org/insights/${mine.id}">`));
  assert.match(offHtml, /<title>A&amp;B &lt;글&gt; &quot;따옴표&quot; · 별빛공방<\/title>/); assert.ok(!offHtml.includes('<글>'));
  const rss = await call(portfolio, null, '/insights/rss.xml'), rssText = await rss.text();
  assert.match(rss.headers.get('content-type'), /application\/rss\+xml; charset=utf-8/); assert.equal(rss.headers.get('cache-control'), 'public, max-age=600');
  assert.ok(rssText.includes('A&amp;B &lt;글&gt; &quot;따옴표&quot;') && rssText.includes(`https://starlightforge.duckdns.org/insights/${mine.id}`));
  assert.ok(!rssText.includes('로그인 전용') && !rssText.includes('대기 중') && !rssText.includes('alert(1)') && !rssText.includes('본문이에요'), 'members-only, waiting posts and bodies stay out');
  const map = await call(portfolio, null, '/insights/sitemap.xml'), mapText = await map.text();
  assert.match(map.headers.get('content-type'), /application\/xml/); assert.ok(mapText.includes(`/insights/${mine.id}</loc>`) && mapText.includes('/insights/</loc>')); assert.ok(!mapText.includes(hidden.id) && !mapText.includes(waiting.id));
  // an unknown post and a members-only post never get indexable tags, even with the switch on
  store.setSchedule({ indexAllowed: true });
  const on = await call(portfolio, null, `/insights/${mine.id}`); assert.equal(on.headers.get('x-robots-tag'), null); assert.match(await on.text(), /<meta name="robots" content="index,follow">/);
  assert.equal((await call(portfolio, null, '/api/portfolio/insights/public')).headers.get('x-robots-tag'), 'noindex, nofollow');
  const robots = await text('/robots.txt'); assert.match(robots, /Allow: \/insights/); assert.match(robots, /Sitemap: https:\/\/starlightforge\.duckdns\.org\/insights\/sitemap\.xml/); assert.match(robots, /Disallow: \/api\//);
  const members = await (await call(portfolio, null, `/insights/${hidden.id}`)).text(), unknown = await (await call(portfolio, null, '/insights/00000000-0000-0000-0000-000000000000')).text();
  for (const html of [members, unknown]) { assert.match(html, /noindex,nofollow/); assert.doesNotMatch(html, /rel="canonical"|로그인 전용/); }
  assert.match(await text('/insights/'), /<meta name="robots" content="index,follow">/);
  store.setSchedule({ indexAllowed: false }); assert.match(await text('/robots.txt'), /Disallow: \/insights/);
});

test('members-only posts need a study or chat account; a play-only account does not see them', async () => {
  const closed = publish({ title: '플레이 계정에겐 닫힌 글', visibility: 'members', tags: ['멤버'] });
  assert.ok((await (await call(portfolio, 'outsider', '/api/portfolio/insights/public')).json()).items.some(i => i.title === closed.title));
  assert.equal((await call(portfolio, 'outsider', `/api/portfolio/insights/public/${closed.id}`)).status, 200);
  assert.ok(!(await (await call(portfolio, 'player', '/api/portfolio/insights/public')).json()).items.some(i => i.title === closed.title));
  assert.equal((await call(portfolio, 'player', `/api/portfolio/insights/public/${closed.id}`)).status, 401);
});

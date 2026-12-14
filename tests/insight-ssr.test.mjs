import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredentials } from '../lib/auth.mjs';
import { createInsightsStore } from '../lib/insights-store.mjs';
import { parseBody } from '../lib/insight-render.mjs';
import { blocksHtml, sourcesHtml, esc } from '../public/shared/insight-html.js';
import { adsConfig, adsTxt, cspWithAds } from '../lib/insight-ads.mjs';
import { jsonLdScript, postMain, listMain } from '../lib/insight-pages.mjs';

const DEFAULT_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const SAMPLES = {
  full: '첫 문단이에요 [1].\n\n## 소제목\n\n문단 **굵게** *기울임* `코드` [2].\n\n- 하나 [1]\n- 둘\n\n1. 첫째\n2) 둘째\n\n> 인용이에요\n\n### 작은 제목\n\n끝이에요.',
  hostile: '<script>alert(1)</script>\n\n[링크](javascript:alert(1)) <img src=x onerror=alert(1)> **<b>x</b>**\n\n## <h1>제목</h1> "따옴표" \'작은\' &amp; [99]\n\n- <a href="https://evil.example">x</a>',
  broken: '**열고 안 닫음\n\n*한쪽 `코드\n\n## \n\n###제목없음\n\n[]() [1 [abc] **\n\n> \n\n-',
  empty: ''
};

// ---- the same block tree must give the same structure as the DOM builder this module replaced (kept here as the reference)
const fake = (tag, text) => { const node = { tag, attrs: [], kids: [] }; if (text !== undefined) node.kids.push({ text: String(text) }); return node; };
const referenceInline = (parent, tokens) => {
  for (const t of tokens) {
    if (t.t === 'fn') { const sup = fake('sup'), a = fake('a', `[${t.n}]`); a.attrs.push(['href', `#source-${t.n}`]); sup.kids.push(a); parent.kids.push(sup); }
    else parent.kids.push(t.t === 'text' ? { text: t.v } : fake({ strong: 'strong', em: 'em', code: 'code' }[t.t] || 'span', t.v));
  }
};
const referenceBlocks = blocks => blocks.map(b => {
  if (b.type === 'list') { const list = fake(b.ordered ? 'ol' : 'ul'); for (const item of b.items) { const li = fake('li'); referenceInline(li, item); list.kids.push(li); } return list; }
  const node = fake({ p: 'p', h2: 'h2', h3: 'h3', quote: 'blockquote' }[b.type] || 'p'); referenceInline(node, b.inline); return node;
});
const serialize = node => node.text !== undefined ? esc(node.text) : `<${node.tag}${node.attrs.map(([k, v]) => ` ${k}="${esc(v)}"`).join('')}>${node.kids.map(serialize).join('')}</${node.tag}>`;
const referenceSources = sources => { const list = fake('ol'); list.attrs.push(['class', 'insight-sources']); for (const s of sources) { const li = fake('li'); li.attrs.push(['id', `source-${s.n}`]); const a = fake('a', s.title); a.attrs.push(['href', s.url], ['target', '_blank'], ['rel', 'noopener noreferrer nofollow']); li.kids.push(a, fake('span', ` · ${s.publisher || ''}${s.publishedAt ? ` · ${s.publishedAt}` : ''} · ${s.method === 'original' ? '원문' : '발췌'}`)); list.kids.push(li); } return serialize(list); };

test('server and browser share one renderer: same tree, same structure as the DOM builder it replaced', () => {
  for (const [name, text] of Object.entries(SAMPLES)) {
    const blocks = parseBody(text);
    assert.equal(blocksHtml(blocks), referenceBlocks(blocks).map(serialize).join(''), name);
  }
  const sources = [{ n: 1, title: '자료 <b>', url: 'https://alpha.example.org/a?x=1&y="2"', publisher: '알파', publishedAt: '2026-12-01', method: 'original' }, { n: 2, title: '둘', url: 'https://beta.example.org/', publisher: '', method: 'excerpt' }];
  assert.equal(sourcesHtml(sources), referenceSources(sources));
  // the one deliberate difference: only https becomes a link, on both sides
  const bad = sourcesHtml([{ n: 1, title: '나쁨', url: 'javascript:alert(1)', method: 'original' }, { n: 2, title: '평문', url: 'http://plain.example/', method: 'original' }, { n: 3, title: '깨짐', url: 'not a url', method: 'original' }]);
  assert.ok(!bad.includes('<a ') && !bad.includes('javascript:alert(1)"'));
  const hostile = blocksHtml(parseBody(SAMPLES.hostile));
  assert.ok(!/<script|<img|<b>|<h1>|<a href="https:\/\/evil|<a href="javascript|onerror=alert\(1\)>/.test(hostile), hostile);
});
test('a broken date never breaks a page', () => {
  const post = { id: 'p1', title: 't', summary: 's', tags: [], blocks: [], sources: [], publishedAt: 'not a date' };
  assert.doesNotThrow(() => postMain({ post, ads: null })); assert.doesNotThrow(() => listMain({ items: [{ ...post }], page: 1, pages: 1, tag: null }));
  assert.doesNotThrow(() => postMain({ post: { ...post, publishedAt: null }, ads: null }));
});
test('JSON-LD cannot close its script tag and carries the required fields', () => {
  const post = { id: 'p1', title: '</script><script>alert(1)</script> & \u2028', summary: '요약 "x"', publishedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' };
  const html = jsonLdScript({ origin: 'https://site.example', post });
  assert.equal(html.match(/<\/script>/g).length, 1); assert.ok(!html.includes('<script>alert') && !/[\u2028\u2029]/.test(html));
  const data = JSON.parse(/<script type="application\/ld\+json">(.*)<\/script>/s.exec(html)[1]);
  assert.deepEqual([data['@type'], data.headline, data.description, data.datePublished, data.dateModified, data.author.name, data.mainEntityOfPage['@id']], ['Article', post.title, post.summary, post.publishedAt, post.updatedAt, '별빛공방', 'https://site.example/insights/p1']);
});
test('ads settings: only a well-formed publisher id turns them on; the CSP gains origins only where ads need them', () => {
  assert.equal(adsConfig({}), null); assert.equal(adsConfig({ INSIGHT_ADS_CLIENT: 'pub-123' }), null); assert.equal(adsConfig({ INSIGHT_ADS_CLIENT: 'ca-pub-12345678901234"><script>' }), null);
  assert.deepEqual(adsConfig({ INSIGHT_ADS_CLIENT: 'ca-pub-1234567890123456', INSIGHT_ADS_SLOT_TOP: '1234567890', INSIGHT_ADS_SLOT_BOTTOM: 'x"' }), { client: 'ca-pub-1234567890123456', top: '1234567890', bottom: null });
  const ON = { INSIGHT_ADS_CLIENT: 'ca-pub-1234567890123456' }, record = 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0';
  assert.equal(adsTxt({}), null); assert.equal(adsTxt({ ...ON }), null); assert.equal(adsTxt({ INSIGHT_ADS_TXT: record }), null, 'ads off: no ads.txt');
  assert.equal(adsTxt({ ...ON, INSIGHT_ADS_TXT: `# 주석\\n${record}\\nexample.com, 123, RESELLER\\nOWNERDOMAIN=site.example` }), `# 주석\n${record}\nexample.com, 123, RESELLER\nOWNERDOMAIN=site.example\n`);
  for (const bad of ['<script>alert(1)</script>', 'google.com, pub-1, MAYBE', 'hello world', `${record}\\nnot a line`, 'google.com pub-1 DIRECT']) assert.equal(adsTxt({ ...ON, INSIGHT_ADS_TXT: bad }), null, bad);
  const csp = cspWithAds(DEFAULT_CSP), directive = name => csp.split('; ').find(p => p.startsWith(name + ' '));
  for (const name of ['script-src', 'frame-src', 'img-src', 'connect-src']) assert.match(directive(name), /googlesyndication|doubleclick/, name);
  assert.ok(!/\*/.test(csp.slice(csp.indexOf('script-src'))), 'no wildcard hosts'); assert.ok(!csp.includes('googletagservices'));
  assert.ok(directive('script-src').startsWith("script-src 'self' ") && directive('img-src').includes('blob:'));
  for (const name of ['default-src', 'style-src', 'frame-ancestors', 'base-uri', 'form-action']) assert.equal(directive(name), DEFAULT_CSP.split('; ').find(p => p.startsWith(name + ' ')), name + ' unchanged');
});

// ---- HTTP: two real portfolio servers on one board file, ads off and ads on
let directory, store, off, on;
const children = new Set(), passwords = { owner: 'owner-insight-password-2026' };
let seq = 0, clockMs = Date.parse('2026-12-01T00:00:00Z');
const sources = [{ n: 1, title: '자료 하나', url: 'https://alpha.example.org/a', publisher: '알파', method: 'original' }, { n: 2, title: '둘째 자료', url: 'https://beta.example.org/b?x=1&y=2', publisher: '', method: 'excerpt' }];
function publish({ title, body, visibility = 'public', tags = ['태그'], keep = false }) {
  clockMs += 24 * 3600000; seq++;
  const job = store.createJob({ topicText: '주제' + seq, trigger: 'web', requestKey: 'web:ssr-' + seq + '-key' }).job;
  const { post, approval } = store.saveReview(job.id, { title, summary: title + ' 요약', body: body ?? SAMPLES.full, tags, visibility, sources });
  store.claimNextApproval(); store.markSent(approval.id, { chatId: '42', messageId: seq });
  if (!keep) store.decide({ approvalId: approval.id, action: 'approve', updateId: 9000 + seq, chatId: '42', messageId: seq });
  return post;
}
async function start(name, env) {
  const own = join(directory, name);
  const child = spawn(process.execPath, ['--import', './tests/fixtures/github-visibility.mjs', 'portfolio-server.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, AUTH_FILE: join(directory, 'auth.json'), AUTH_USERS_FILE: join(own, 'accounts.sqlite'), INSIGHTS_DB: join(directory, 'insights', 'insights.sqlite'), PORTFOLIO_DATA_DIR: join(own, 'portfolio'), PUSH_DATA_DIR: join(own, 'push'), PUSH_CONFIG_FILE: join(own, 'push', 'missing.json'), PORTFOLIO_PORT: '0', INSIGHT_ADS_CLIENT: '', INSIGHT_ADS_TXT: '', INSIGHT_ADS_SLOT_TOP: '', INSIGHT_ADS_SLOT_BOTTOM: '', SITE_CONTACT: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let errors = ''; child.stderr.on('data', c => { errors += c; });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout: ' + errors)), 15000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`exited ${code}: ${errors}`)); });
    child.stdout.on('data', c => { const m = c.toString().match(/http:\/\/127.0.0.1:\d+/); if (m) { clearTimeout(timer); resolve(m[0]); } });
  });
}
const get = (base, path, headers = {}) => fetch(base + path, { headers: { Connection: 'close', ...headers } });
const text = async (base, path) => (await get(base, path)).text();
const ADS_ENV = { INSIGHT_ADS_CLIENT: 'ca-pub-1234567890123456', INSIGHT_ADS_SLOT_TOP: '1111111111', INSIGHT_ADS_TXT: 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0', SITE_CONTACT: 'hello@site.example' };

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stella-insights-ssr-'));
  await writeFile(join(directory, 'auth.json'), JSON.stringify(await createCredentials('owner', passwords.owner)), { mode: 0o600 });
  store = createInsightsStore({ file: join(directory, 'insights', 'insights.sqlite'), clock: () => new Date(clockMs) });
  store.getSchedule();   // creates the file and tables
  [off, on] = await Promise.all([start('off', {}), start('on', ADS_ENV)]);
});
after(async () => {
  for (const child of children) if (child.exitCode === null) { const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended; }
  store?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('a public post is a finished page: title, summary, body, footnotes, sources, JSON-LD, cache headers, 304', async () => {
  const post = publish({ title: '완성된 글' });
  const res = await get(off, `/insights/${post.id}`), html = await res.text();
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /text\/html; charset=utf-8/);
  assert.match(html, /<h1 id="title">완성된 글<\/h1>/); assert.match(html, /<h2>소제목<\/h2>/); assert.match(html, /<ul><li>하나 <sup><a href="#source-1">\[1\]<\/a><\/sup><\/li><li>둘<\/li><\/ul>/);
  assert.match(html, /<ol class="insight-sources"><li id="source-1"><a href="https:\/\/alpha\.example\.org\/a"[^>]*rel="noopener noreferrer nofollow">자료 하나<\/a>/);
  assert.match(html, /href="https:\/\/beta\.example\.org\/b\?x=1&amp;y=2"/);
  assert.match(html, /이 글은 별빛공방의 AI 비서 스텔라가 자료를 찾아 쓰고, 운영자가 확인한 뒤 올렸어요/);
  assert.match(html, new RegExp(`<link rel="canonical" href="https://starlightforge.duckdns.org/insights/${post.id}">`)); assert.match(html, /<title>완성된 글 · 별빛공방<\/title>/);
  const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)[1]); assert.equal(ld.headline, '완성된 글'); assert.equal(ld.author.name, '별빛공방');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300'); const etag = res.headers.get('etag'); assert.match(etag, /^"[a-f0-9]{24}"$/);
  const again = await get(off, `/insights/${post.id}`, { 'If-None-Match': etag }); assert.equal(again.status, 304); assert.equal((await again.text()), ''); assert.equal(again.headers.get('etag'), etag);
  const other = publish({ title: '다른 글' }); assert.notEqual((await get(off, `/insights/${other.id}`)).headers.get('etag'), etag);
  const head = await fetch(off + `/insights/${post.id}`, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal(res.headers.get('content-security-policy'), DEFAULT_CSP);
  // hydration contract: the page tells the script it is already drawn, and the script then asks for nothing
  assert.match(html, /<main class="pub-shell" data-ssr="post">/); assert.match(await readFile(new URL('../public/site/insights.js', import.meta.url), 'utf8'), /rendered === 'post' \|\| rendered === 'guide'/);
});

test('hostile text and addresses stay inert on the page', async () => {
  const post = publish({ title: '<img src=x onerror=alert(1)> "제목"', body: SAMPLES.hostile });
  const html = await text(off, `/insights/${post.id}`);
  const scripts = [...html.matchAll(/<script[^>]*>/g)].map(m => m[0]);
  assert.deepEqual(scripts.map(s => /src="([^"]+)"|ld\+json/.exec(s)?.[1] ?? 'ld'), ['/shared/shell.js', '/site/insights.js', 'ld'], 'only the known scripts');
  assert.ok(!/<img|<h1>제목|onerror=alert\(1\)>|href="javascript|<a href="https:\/\/evil/.test(html.replace(/<title>.*?<\/title>|<meta[^>]*>/gs, '')));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &quot;제목&quot;/);
});

test('public scope: members-only, unpublished, waiting and unknown posts get no server-rendered page anywhere', async () => {
  const members = publish({ title: '로그인 전용 글', body: '비밀 본문이에요 [1].', visibility: 'members' }), waiting = publish({ title: '대기 중인 글', body: '대기 본문이에요 [1].', keep: true });
  const gone = publish({ title: '내린 글', body: '내린 본문이에요 [1].' }); store.unpublish(gone.id, '시험');
  store.setSchedule({ indexAllowed: true });
  try {
    for (const [post, secret] of [[members, '비밀 본문'], [waiting, '대기 본문'], [gone, '내린 본문'], [{ id: '00000000-0000-0000-0000-000000000000' }, '']]) {
      const res = await get(off, `/insights/${post.id}`), html = await res.text();
      assert.equal(res.status, 200); assert.match(html, /<meta name="robots" content="noindex,nofollow">/); assert.doesNotMatch(html, /rel="canonical"|ld\+json|data-ssr|insight-sources|adsbygoogle/); assert.ok(!html.includes('로그인 전용 글') && !html.includes('대기 중인 글') && !html.includes('내린 글'));
      if (secret) assert.ok(!html.includes(secret)); assert.match(html, /pub-foot/, 'guide links stay');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    const everywhere = (await Promise.all(['/insights/', '/insights/rss.xml', '/insights/sitemap.xml', '/insights/about', '/insights/privacy', '/insights/contact'].map(p => text(off, p)))).join('\n');
    for (const secret of ['로그인 전용', '비밀 본문', '대기 중인', '대기 본문', '내린 글', '내린 본문', members.id, waiting.id, gone.id]) assert.ok(!everywhere.includes(secret), secret);
  } finally { store.setSchedule({ indexAllowed: false }); }
});

test('list page: public posts only, 20 per page, ?page= links, tag filter is noindex', async () => {
  for (let i = 0; i < 22; i++) publish({ title: `목록 글 ${i}`, tags: [i % 2 ? '홀' : '짝'] });
  const first = await text(off, '/insights/'), second = await text(off, '/insights/?page=2'), junk = await text(off, '/insights/?page=abc');
  assert.equal((first.match(/class="pub-card"/g) || []).length, 20); assert.match(first, /rel="next" href="\/insights\/\?page=2"/); assert.doesNotMatch(first, /rel="prev"/);
  assert.match(second, /rel="prev" href="\/insights\/"/); assert.ok((second.match(/class="pub-card"/g) || []).length >= 1);
  assert.match(second, /<link rel="canonical" href="https:\/\/starlightforge.duckdns.org\/insights\/\?page=2">/); assert.equal(first, junk);
  assert.match(first, /<a class="pub-card" href="\/insights\/[a-f0-9-]{36}"><h2>목록 글 21<\/h2>/, 'newest first');
  const tagged = await text(off, '/insights/?tag=' + encodeURIComponent('홀')); assert.match(tagged, /<meta name="robots" content="noindex,follow">/); assert.ok(!tagged.includes('목록 글 0<'));
  const res = await get(off, '/insights/'); assert.equal(res.headers.get('cache-control'), 'public, max-age=60'); assert.equal((await get(off, '/insights/', { 'If-None-Match': res.headers.get('etag') })).status, 304);
  assert.match(first, /data-ssr="list"/);
  assert.equal(await text(off, '/insights/?page=0'), first); assert.equal(await text(off, '/insights/?page=-3'), first);
  for (const past of ['/insights/?page=99', '/insights/?page=3']) { const r = await get(off, past); assert.equal(r.status, 404, past); }
  assert.match(tagged, /<a href="\/insights\/" aria-current="true">홀<\/a>/); assert.doesNotMatch(tagged, /aria-pressed/);
  assert.equal((await get(off, '/insights/?tag=' + encodeURIComponent('없는태그'))).status, 200, 'an empty first page is not a missing page');
});

test('guide pages: about, privacy, contact, linked from every page, plain Korean without dashes or emoji', async () => {
  const post = publish({ title: '푸터 시험' });
  for (const path of ['/insights/', `/insights/${post.id}`, '/insights/about', '/insights/privacy', '/insights/contact', '/insights/about/']) {
    const html = await text(off, path); for (const link of ['/insights/about', '/insights/privacy', '/insights/contact']) assert.ok(html.includes(`<a href="${link}">`), `${path} links ${link}`);
  }
  for (const kind of ['about', 'privacy', 'contact']) {
    const res = await get(off, `/insights/${kind}`), html = await res.text(), main = /<main[\s\S]*<\/main>/.exec(html)[0].replace(/<[^>]+>/g, ' ');
    assert.equal(res.status, 200); assert.match(html, new RegExp(`<link rel="canonical" href="https://starlightforge.duckdns.org/insights/${kind}">`)); assert.doesNotMatch(main, /[—–―]|\p{Extended_Pictographic}/u, kind);
  }
  assert.match(await text(off, '/insights/contact'), /준비 중/); assert.match(await text(on, '/insights/contact'), /<a href="mailto:hello@site\.example">hello@site\.example<\/a>/);
  assert.match(await text(off, '/insights/privacy'), /광고를 켠 뒤 적용/); assert.match(await text(on, '/insights/privacy'), /광고 \(적용 중\)/);
  const privacy = await text(off, '/insights/privacy'); assert.match(privacy, /쿠키를 만들지 않아요/); assert.match(privacy, /서버 프로그램은 방문 기록을 따로 저장하지 않아요/);
  assert.equal((await get(off, '/insights/privacy')).headers.get('cache-control'), 'public, max-age=600');
});

test('ads switch off changes nothing: no ad markup, default CSP, no ads.txt, no ad script', async () => {
  const post = publish({ title: '광고 꺼짐' });
  const res = await get(off, `/insights/${post.id}`), html = await res.text();
  assert.doesNotMatch(html, /google|adsbygoogle|ad-slot|insight-ads/i); assert.equal(res.headers.get('content-security-policy'), DEFAULT_CSP);
  for (const path of ['/', '/insights/', '/insights/about', '/api/portfolio/public', '/robots.txt']) assert.equal((await get(off, path)).headers.get('content-security-policy'), DEFAULT_CSP, path);
  assert.equal((await get(off, '/ads.txt')).status, 404); assert.equal((await get(off, '/site/insight-ads.js')).status, 404);
  // switching ads on only adds the loader tags and the slots: take them out and the page is byte for byte the ads-off page
  const onHtml = await text(on, `/insights/${post.id}`);
  const stripped = onHtml.replace(/<script async src="https:\/\/pagead2[^>]*><\/script><script type="module" src="\/site\/insight-ads\.js"><\/script>/, '').replace(/<aside class="ad-slot".*?<\/aside>/g, '');
  assert.equal(stripped, html);
  // the unknown and members-only static page is not touched by ads either
  assert.equal(await text(on, '/insights/00000000-0000-0000-0000-000000000000'), await text(off, '/insights/00000000-0000-0000-0000-000000000000'));
});

test('ads switch on: loader and slots on post pages, wider CSP on those pages only, ads.txt as configured', async () => {
  const post = publish({ title: '광고 켜짐' });
  const res = await get(on, `/insights/${post.id}`), html = await res.text(), csp = res.headers.get('content-security-policy');
  assert.match(html, /<head>.*<script async src="https:\/\/pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js\?client=ca-pub-1234567890123456" crossorigin="anonymous"><\/script><script type="module" src="\/site\/insight-ads\.js"><\/script>.*<\/head>/s);
  const top = html.indexOf('data-ad-position="top"'), body = html.indexOf('id="body"'), bottom = html.indexOf('data-ad-position="bottom"');
  assert.ok(top > 0 && top < body && body < bottom); assert.match(html, /<ins class="adsbygoogle" data-ad-client="ca-pub-1234567890123456" data-ad-slot="1111111111"/); assert.match(html, /<aside class="ad-slot" data-ad-position="bottom" aria-label="광고"><\/aside>/);
  for (const name of ['script-src', 'frame-src', 'img-src', 'connect-src']) assert.match(csp.split('; ').find(p => p.startsWith(name + ' ')), /googlesyndication/, name);
  assert.ok(csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'") && csp.includes("style-src 'self'"));
  for (const path of ['/', '/insights/', '/insights/about', '/insights/00000000-0000-0000-0000-000000000000', '/api/portfolio/public', '/admin/']) assert.equal((await get(on, path)).headers.get('content-security-policy'), DEFAULT_CSP, path + ' keeps the default policy');
  assert.doesNotMatch(await text(on, '/insights/'), /adsbygoogle|googlesyndication/); assert.doesNotMatch(await text(on, '/insights/privacy'), /adsbygoogle|googlesyndication/);
  const txt = await get(on, '/ads.txt'); assert.equal(txt.status, 200); assert.match(txt.headers.get('content-type'), /text\/plain/); assert.equal(await txt.text(), 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n');
  assert.equal((await get(on, '/site/insight-ads.js')).status, 200);
  assert.notEqual((await get(on, `/insights/${post.id}`)).headers.get('etag'), (await get(off, `/insights/${post.id}`)).headers.get('etag'), 'the ad settings are part of the ETag');
});

test('the index switch still decides: off keeps noindex and the robots block, on opens the pages, /api stays closed', async () => {
  const post = publish({ title: '색인 시험' });
  const offRes = await get(off, `/insights/${post.id}`), offHtml = await offRes.text();
  assert.equal(offRes.headers.get('x-robots-tag'), 'noindex, nofollow'); assert.match(offHtml, /content="noindex,nofollow"/); assert.match(await text(off, '/robots.txt'), /Disallow: \/insights/);
  assert.doesNotMatch(await text(off, '/insights/sitemap.xml'), /\/insights\/(about|privacy|contact)</, 'switch off: the sitemap lists no guide pages');
  store.setSchedule({ indexAllowed: true });
  try {
    const onRes = await get(off, `/insights/${post.id}`); assert.equal(onRes.headers.get('x-robots-tag'), null); assert.match(await onRes.text(), /content="index,follow"/);
    assert.notEqual(onRes.headers.get('etag'), offRes.headers.get('etag'));
    assert.match(await text(off, '/insights/about'), /content="index,follow"/);
    const map = await text(off, '/insights/sitemap.xml'); for (const kind of ['about', 'privacy', 'contact']) assert.ok(map.includes(`/insights/${kind}</loc>`), kind);
    const robots = await text(off, '/robots.txt'); assert.match(robots, /Allow: \/insights/); assert.match(robots, /Disallow: \/api\//);
    assert.equal((await get(off, '/api/portfolio/insights/public')).headers.get('x-robots-tag'), 'noindex, nofollow');
  } finally { store.setSchedule({ indexAllowed: false }); }
});

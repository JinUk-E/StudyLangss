import './lib/network-defaults.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAuth } from './lib/auth.mjs';
import { assert } from './lib/validation.mjs';
import { createPortfolioStore } from './lib/portfolio-store.mjs';
import { careerResume } from './content/career-content.mjs';
import { servePwaAsset } from './lib/pwa-assets.mjs';
import { createPushService } from './lib/push-service.mjs';
import { pushPaths } from './lib/push-paths.mjs';
import { requireAccess, hasPermission } from './lib/access.mjs';
import { createPrivatePlay, createPrivatePlayList, createSharedList, createNameList } from './lib/private-play.mjs';
import { createSiteUpdater } from './lib/site-update.mjs';
import { createRuntimeHealth } from './lib/runtime-health.mjs';
import { sendError } from './lib/error-response.mjs';
import { webGameForSlug } from './content/web-games.mjs';
import { createPublicRepositoryFilter } from './lib/public-repository-links.mjs';
import { createInsightsReader } from './lib/insights-store.mjs';
import { rssXml, sitemapXml, robotsTxt, insightsHead, applyInsightsHead } from './lib/insight-feed.mjs';
import { adsConfig, adsTxt, cspWithAds, adsHead } from './lib/insight-ads.mjs';
import { PAGE_SIZE, GUIDE_PAGES, postMain, listMain, guideMain, jsonLdScript, replaceMain, withFooter } from './lib/insight-pages.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const runtimeHealth = await createRuntimeHealth(root, 'portfolio');
const updater = createSiteUpdater(root);
let authenticate;
try { authenticate = await loadAuth(resolve(process.env.AUTH_FILE || resolve(root, 'data/auth.json'))); }
catch (error) { console.error(error.message); process.exit(1); }
const store = createPortfolioStore(resolve(process.env.PORTFOLIO_DATA_DIR || resolve(root, 'data/portfolio')));
const publicLinks = createPublicRepositoryFilter();
// Web builds: every folder under data/private-play/<slug>/ is a game for the owner; play-permission accounts only get those named in shared.txt.
const privatePlayDir = resolve(process.env.PRIVATE_PLAY_DIR || resolve(root, 'data/private-play'));
const privatePlay = createPrivatePlay(privatePlayDir), listPrivatePlay = createPrivatePlayList(privatePlayDir), sharedPlay = createSharedList(privatePlayDir), playNames = createNameList(privatePlayDir);
async function privateGames(user) {
  const all = (await listPrivatePlay()).filter(slug => !webGameForSlug(slug)), shared = await sharedPlay(), owner = hasPermission(user, 'admin');
  const games = owner ? all : all.filter(slug => shared.has(slug)), names = Object.fromEntries([...await playNames()].filter(([slug]) => games.includes(slug)));   // only names of listed games
  return owner ? { games, ownerOnly: all.filter(slug => !shared.has(slug)), names } : { games, names };
}
// Read-only view of the insight board; the chat server is the only writer.
const insights = createInsightsReader(resolve(process.env.INSIGHTS_DB || resolve(root, 'data/insights/insights.sqlite')));
// Public address used in feeds, the sitemap and canonical links (only this server builds them; override with SITE_ORIGIN).
const siteOrigin = (() => { const value = process.env.SITE_ORIGIN || 'https://starlightforge.duckdns.org'; try { const url = new URL(value); return url.protocol === 'https:' ? url.origin : 'https://starlightforge.duckdns.org'; } catch { return 'https://starlightforge.duckdns.org'; } })();
// Ad slots, ads.txt and the contact line of the guide pages: all from the environment, all off or empty by default (spec §11.2).
const ads = adsConfig(), adsTxtText = adsTxt(), siteContact = String(process.env.SITE_CONTACT || '').trim().slice(0, 200);
const defaultCsp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const bootId = Date.now().toString(36);   // a restart (new code) changes every page ETag
const publicData = () => publicLinks({ profile: store.profile(), projects: store.projects().filter(p => p.published) });
const push = await createPushService({ ...pushPaths(root), isAccountActive: id => authenticate.accounts.isActive(id) });
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
const files = new Map([
  ['/', ['index.html', 'text/html']], ['/site/styles.css', ['styles.css', 'text/css']],
  ['/site/app.js', ['app.js', 'text/javascript']], ['/site/shared.js', ['shared.js', 'text/javascript']],
  ['/site/web-games.mjs', ['../../content/web-games.mjs', 'text/javascript']],
  ['/site/portfolio-groups.mjs', ['../../content/portfolio-groups.mjs', 'text/javascript']],
  ['/site/play.js', ['play.js', 'text/javascript']], ['/site/play.css', ['play.css', 'text/css']],
  ['/site/assets/starlight-glass-star.png', ['assets/starlight-glass-star.png', 'image/png']],
  ['/site/admin.js', ['admin.js', 'text/javascript']], ['/admin/', ['admin.html', 'text/html']],
  ['/portfolio/', ['index.html', 'text/html']], ['/resume/', ['resume.html', 'text/html']], ['/site/resume.js', ['resume.js', 'text/javascript']], ['/site/editorial.css', ['editorial.css', 'text/css']],
  ['/insights/', ['insights.html', 'text/html']], ...Object.values(GUIDE_PAGES).flatMap(g => [[g.path, ['insights.html', 'text/html']], [`${g.path}/`, ['insights.html', 'text/html']]]), ['/site/insights.js', ['insights.js', 'text/javascript']], ['/site/insights.css', ['insights.css', 'text/css']],
  ['/accounts/', ['../accounts/index.html', 'text/html']], ['/accounts/app.js', ['../accounts/app.js', 'text/javascript']], ['/accounts/styles.css', ['../accounts/styles.css', 'text/css']],
  ['/admin/system/', ['../updates/index.html', 'text/html']], ['/admin/system/app.js', ['../updates/app.js', 'text/javascript']], ['/admin/system/styles.css', ['../updates/styles.css', 'text/css']], ['/admin/system/guide.html', ['../../docs/updates/guide.html', 'text/html']]
]);
if (ads) files.set('/site/insight-ads.js', ['insight-ads.js', 'text/javascript']);
/** The static board page, or a server-rendered one (public post, list, guide pages). Anything else (unknown, members-only) stays the static page with noindex. */
function insightsPage(req, path, template, indexing) {
  const query = new URL(req.url, 'http://localhost').searchParams, id = /^\/insights\/([a-f0-9-]{36})\/?$/.exec(path)?.[1], guide = Object.entries(GUIDE_PAGES).find(([, g]) => path === g.path || path === `${g.path}/`)?.[0];
  const adsKey = ads ? `${ads.client}|${ads.top}|${ads.bottom}` : '-', tag = (query.get('tag') || '').slice(0, 20) || null;
  const done = (key, cache, build) => ({ etag: `"${createHash('sha1').update(`${bootId}|${indexing}|${key}`).digest('hex').slice(0, 24)}"`, cache, build });
  if (id) {
    const post = insights.getPublic(id);
    if (!post || post.restricted) return { html: withFooter(applyInsightsHead(template, insightsHead({ origin: siteOrigin, post: null, indexing }))) };
    return done(`post|${id}|${post.updatedAt}|${adsKey}`, 'public, max-age=300', () => {
      const head = insightsHead({ origin: siteOrigin, post: { id, title: post.title, summary: post.summary }, indexing });
      head.tags += jsonLdScript({ origin: siteOrigin, post }) + adsHead(ads);
      return { html: replaceMain(applyInsightsHead(template, head), postMain({ post, ads })), csp: ads ? cspWithAds(defaultCsp) : null };
    });
  }
  if (guide) return done(`guide|${guide}|${siteContact}|${Boolean(ads)}`, 'public, max-age=600', () => ({ html: replaceMain(applyInsightsHead(template, insightsHead({ origin: siteOrigin, post: 'none', indexing, page: GUIDE_PAGES[guide] })), guideMain(guide, { contact: siteContact, adsOn: Boolean(ads) })) }));
  const requested = /^\d{1,5}$/.test(query.get('page') || '') ? Math.max(1, Number(query.get('page'))) : 1, { items, total } = insights.listPage({ page: requested, perPage: PAGE_SIZE, tag });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (requested > pages) return { notFound: true };   // a page past the end is not an empty 200
  const listing = createHash('sha1').update(JSON.stringify(items)).digest('hex');
  return done(`list|${requested}|${tag}|${total}|${listing}`, 'public, max-age=60', () => {
    const head = insightsHead({ origin: siteOrigin, post: 'none', indexing, page: requested > 1 ? { path: `/insights/?page=${requested}`, title: `인사이트 ${requested}쪽`, description: '스텔라가 자료를 찾아 쓰고, 운영자가 확인한 글이에요.' } : null });
    if (tag) head.robots = '<meta name="robots" content="noindex,follow">';
    return { html: replaceMain(applyInsightsHead(template, head), listMain({ items, page: requested, pages, tag })) };
  });
}
async function bytes(req, limit) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; assert(size <= limit, '파일 또는 요청이 너무 큽니다.', 413); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function body(req, limit = 128 * 1024) {
  assert((req.headers['content-type'] || '').startsWith('application/json'), 'JSON 형식이 필요합니다.', 415);
  const raw = await bytes(req, limit);
  try { const value = JSON.parse(raw.toString('utf8')); assert(value && typeof value === 'object' && !Array.isArray(value), '객체가 필요합니다.'); return value; }
  catch { assert(false, '올바른 JSON 객체를 보내 주세요.'); }
}
function sameOrigin(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  assert(req.headers['sec-fetch-site'] !== 'cross-site', '다른 사이트에서의 변경 요청은 허용하지 않습니다.', 403);
  if (req.headers.origin) {
    let origin; try { origin = new URL(req.headers.origin); } catch { assert(false, '요청 출처를 확인해 주세요.', 403); }
    assert(['http:', 'https:'].includes(origin.protocol) && origin.host === req.headers.host, '다른 사이트에서의 변경 요청은 허용하지 않습니다.', 403);
  }
}
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', defaultCsp);
  try {
    if (runtimeHealth(req, res)) return;
    if (await servePwaAsset(req, res, root)) return;
    const path = new URL(req.url, 'http://localhost').pathname, method = req.method;
    const read = ['GET', 'HEAD'].includes(method);
    // Indexing stays off until the owner turns the switch on in the insight settings; the API is never indexed.
    const indexing = (path.startsWith('/insights') || path === '/robots.txt') && insights.indexAllowed();
    if (path.startsWith('/api/portfolio/insights') || (path.startsWith('/insights') && !indexing)) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (read && ['/insights/rss.xml', '/insights/sitemap.xml'].includes(path)) {
      const rss = path.endsWith('rss.xml'), body = rss ? rssXml({ origin: siteOrigin, items: insights.feed(30) }) : sitemapXml({ origin: siteOrigin, posts: insights.feed(5000), pages: indexing ? Object.values(GUIDE_PAGES).map(g => g.path) : [] });
      res.setHeader('Cache-Control', 'public, max-age=600');
      res.writeHead(200, { 'Content-Type': `${rss ? 'application/rss+xml' : 'application/xml'}; charset=utf-8` }); return res.end(method === 'HEAD' ? undefined : body);
    }
    if (read && ['/portfolio', '/resume', '/insights'].includes(path)) { res.writeHead(302, { Location: `${path}/` }); return res.end(); }
    if (read && ['/shared/shell.css', '/shared/shell.js', '/shared/insight-blocks.js', '/shared/insight-html.js'].includes(path)) {
      const content = await readFile(resolve(root, 'public', path.slice(1)));
      res.writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' }); return res.end(method === 'HEAD' ? undefined : content);
    }
    if (path === '/api/portfolio/public' && read) {
      if (method === 'HEAD') { res.writeHead(200); return res.end(); }
      return json(res, 200, await publicData());
    }
    // Public insight board: answered before privateRoute so /api/portfolio/ authentication does not apply (members-only posts need a study or chat account here).
    if (path.startsWith('/api/portfolio/insights/public') && read) {
      const user = await authenticate(req, res, { optional: true }), includeMembers = hasPermission(user, 'study') || hasPermission(user, 'chat');
      if (path === '/api/portfolio/insights/public') { const query = new URL(req.url, 'http://localhost').searchParams; return json(res, 200, insights.listPublic({ tag: query.get('tag'), cursor: query.get('cursor'), includeMembers })); }
      const one = /^\/api\/portfolio\/insights\/public\/([a-f0-9-]{36})$/.exec(path);
      const found = one && insights.getPublic(one[1], { includeMembers });
      assert(found, '공개된 글을 찾을 수 없어요.', 404);
      assert(!found.restricted, '로그인한 계정에게만 공개된 글이에요.', 401);
      return json(res, 200, { post: found });
    }
    if (path === '/ads.txt' && read && adsTxtText) { res.setHeader('Cache-Control', 'public, max-age=3600'); res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(method === 'HEAD' ? undefined : adsTxtText); }
    if (path === '/robots.txt' && read) { res.setHeader('Cache-Control', 'public, max-age=600'); res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(method === 'HEAD' ? undefined : robotsTxt({ origin: siteOrigin, indexing })); }
    if (path.startsWith('/media/') && read) {
      const image = store.image(path); assert(image, '이미지를 찾을 수 없습니다.', 404);
      if (!store.publicImage(path)) {
        if (!await authenticate(req, res)) return;
        if (!requireAccess(req, res, 'admin')) return;
      }
      res.writeHead(200, { 'Content-Type': image.mime }); return res.end(method === 'HEAD' ? undefined : Buffer.from(image.content));
    }
    const play = read && /^\/play\/([a-z0-9-]+)(?:\/(.*))?$/.exec(path);
    const playUser = play && !webGameForSlug(play[1]) ? await authenticate(req, res, { optional: true }) : null;
    if (hasPermission(playUser, 'play')) {
      if (play[2] === undefined) { res.writeHead(302, { Location: `/play/${play[1]}/` }); return res.end(); }   // same for every slug, so it reveals nothing
      if ((hasPermission(playUser, 'admin') || (await sharedPlay()).has(play[1])) && await privatePlay(req, res, play[1], play[2])) return;
    }
    let asset = files.get(path);
    if (read && path.startsWith('/play/')) {
      const slug = /^\/play\/([a-z0-9-]+)\/?$/.exec(path)?.[1];
      const game = webGameForSlug(slug);
      assert(game && store.project(game.projectId)?.published, '공개된 웹 게임을 찾을 수 없습니다.', 404);
      if (!path.endsWith('/')) { res.writeHead(302, { Location: `/play/${game.slug}/` }); return res.end(); }
      res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-src ${game.url}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
      res.setHeader('Permissions-Policy', 'fullscreen=(self "https://jinuk-e.github.io"), autoplay=(self "https://jinuk-e.github.io"), camera=(), microphone=(), geolocation=(), payment=()');
      asset = ['play.html', 'text/html'];
    }
    if (/^\/insights\/[a-f0-9-]{36}\/?$/.test(path) && read) asset = files.get('/insights/');
    if (/^\/projects\/[a-f0-9-]{36}$/.test(path) && read) {
      assert(store.project(path.split('/').pop())?.published, '공개된 프로젝트를 찾을 수 없습니다.', 404);
      asset = files.get('/');
    }
    if (path === '/api/portfolio/session' && read) return json(res, 200, { user: await authenticate(req, res, { optional: true }) || null, loginKept:authenticate.hasLogin(req) });
    const privateRoute = path.startsWith('/admin') || path === '/site/admin.js' || path.startsWith('/api/portfolio/') || path === '/app' || path.startsWith('/app/') || path === '/accounts' || path.startsWith('/accounts/');
    if (path === '/resume/' && !store.resume().published) {
      if (!await authenticate(req, res)) return;
      if (!requireAccess(req, res, 'admin')) return;
    }
    if (path === '/api/portfolio/resume' && read && store.resume().published) return json(res, 200, { resume: store.resume(), ...await publicData() });
    if (privateRoute && !await authenticate(req, res)) return;
    const memberRoute = path === '/app' || path.startsWith('/app/') || path === '/api/portfolio/me' || path === '/api/portfolio/login-session' || path === '/api/portfolio/private-play' || path.startsWith('/api/portfolio/push/');
    if (privateRoute && !memberRoute && !requireAccess(req, res, 'admin')) return;
    sameOrigin(req);
    if(path==='/api/portfolio/login-session'&&['POST','DELETE'].includes(method)) {
      assert(typeof req.headers.origin==='string','요청 출처를 확인해 주세요.',403);
      if(method==='POST')authenticate.keepLogin(req,res);else authenticate.clearLogin(req,res);
      return json(res,200,{loginKept:method==='POST'});
    }
    if (path === '/admin/system' && read) { res.writeHead(302, { Location: '/admin/system/' }); return res.end(); }
    if (path === '/api/portfolio/updates' && method === 'GET') return json(res, 200, await updater.status());
    const updateAction = path.match(/^\/api\/portfolio\/updates\/(check|apply)$/);
    if (updateAction && method === 'POST') {
      const input = await body(req, 2048);
      assert(authenticate.accounts.current(req.user, 'admin'), '관리자 계정을 확인해 주세요.', 403);
      return json(res, 202, await updater.enqueue(req, updateAction[1], input));
    }
    if (path === '/accounts' && read) { res.writeHead(302, { Location: '/accounts/' }); return res.end(); }
    if (path === '/api/portfolio/private-play' && method === 'GET') { if (!requireAccess(req, res, 'play')) return; return json(res, 200, await privateGames(req.user)); }
    if (path === '/api/portfolio/me' && method === 'GET') return json(res, 200, { user: req.user });
    if (path === '/api/portfolio/accounts') {
      if (method === 'GET') return json(res, 200, { accounts: authenticate.accounts.list() });
      if (method === 'POST') return json(res, 201, { account: await authenticate.accounts.create(await body(req, 16384)) });
    }
    const accountMatch = path.match(/^\/api\/portfolio\/accounts\/(owner|[a-f0-9-]{36})$/);
    if (accountMatch && method === 'PATCH') return json(res, 200, { account: await authenticate.accounts.update(accountMatch[1], await body(req, 16384)) });
    if (path === '/app' && read) { res.writeHead(302, { Location: '/app/' }); return res.end(); }
    if (path === '/app/' && read) {
      const content = await readFile(resolve(root, 'public/pwa/index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(method === 'HEAD' ? undefined : content);
    }
    if (path.startsWith('/api/portfolio/push/')) {
      if (!read && req.headers.origin && push.info().configured) assert(req.headers.origin === push.info().origin, '설정된 HTTPS 사이트에서 요청해 주세요.', 403);
      if (path === '/api/portfolio/push/config' && method === 'GET') return json(res, 200, { ...push.info(), user: req.user });
      if (path === '/api/portfolio/push/devices') {
        if (method === 'GET') return json(res, 200, { devices: push.list(req.user.id) });
        if (method === 'POST') return json(res, 201, await push.subscribe(await body(req, 16384), req.user.id));
      }
      if (path === '/api/portfolio/push/match' && method === 'POST') {
        const input = await body(req, 16384);
        assert(typeof input.endpoint === 'string' && input.endpoint.length <= 4096, '기기 구독 정보가 올바르지 않습니다.');
        return json(res, 200, { device: push.match(input.endpoint, req.user.id) });
      }
      if (path === '/api/portfolio/push/test' && method === 'POST') {
        const input = await body(req, 16384);
        assert(typeof input.id === 'string' && /^[a-f0-9-]{36}$/.test(input.id), '기기를 선택해 주세요.');
        return json(res, 200, await push.test(input.id, req.user.id));
      }
      const deviceMatch = path.match(/^\/api\/portfolio\/push\/devices\/([a-f0-9-]{36})$/);
      if (deviceMatch && method === 'DELETE') return json(res, 200, { deleted: push.remove(deviceMatch[1], req.user.id) });
      return sendError(req, res, 404, '요청한 알림 경로를 찾을 수 없습니다.');
    }
    if (path === '/admin' && read) { res.writeHead(302, { Location: '/admin/' }); return res.end(); }
    if (asset && read) {
      let content = await readFile(resolve(root, 'public/site', asset[0]));
      if (asset[0] === 'insights.html') {   // public posts, the list and the guide pages are rendered here; an unknown or members-only post stays the static page with noindex
        const page = insightsPage(req, path, content.toString('utf8'), indexing);
        if (page.notFound) return sendError(req, res, 404, '없는 쪽이에요.');
        if (page.build) {
          if (String(req.headers['if-none-match'] || '').split(',').some(tag => tag.trim().replace(/^W\//, '') === page.etag)) { res.setHeader('ETag', page.etag); res.setHeader('Cache-Control', page.cache); res.writeHead(304); return res.end(); }
          const built = page.build();
          res.setHeader('ETag', page.etag); res.setHeader('Cache-Control', page.cache); if (built.csp) res.setHeader('Content-Security-Policy', built.csp);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(method === 'HEAD' ? undefined : built.html);
        }
        content = page.html;
      }
      if (path === '/admin/system/guide.html') res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.writeHead(200, { 'Content-Type': asset[1].startsWith('image/') ? asset[1] : `${asset[1]}; charset=utf-8` }); return res.end(method === 'HEAD' ? undefined : content);
    }
    if (path === '/api/portfolio/manage' && method === 'GET') return json(res, 200, { profile: store.profile(), projects: store.projects(), resume: store.resume() });
    if (path === '/api/portfolio/career-template' && method === 'GET') return json(res, 200, { resume: careerResume });
    if (path === '/api/portfolio/resume' && method === 'GET') return json(res, 200, { resume: store.resume(), ...await publicData() });
    if (path === '/api/portfolio/resume' && method === 'PUT') return json(res, 200, { resume: store.saveResume(await body(req)) });
    if (path === '/api/portfolio/profile' && method === 'PUT') return json(res, 200, { profile: store.saveProfile(await body(req)) });
    if (path === '/api/portfolio/images' && method === 'POST') return json(res, 201, store.addImage(await bytes(req, 8 * 1024 * 1024)));
    if (path === '/api/portfolio/projects' && method === 'POST') return json(res, 201, { project: store.saveProject(await body(req)) });
    const match = path.match(/^\/api\/portfolio\/projects\/([a-f0-9-]{36})$/);
    if (match) {
      assert(store.project(match[1]), '프로젝트를 찾을 수 없습니다.', 404);
      if (method === 'PUT') return json(res, 200, { project: store.saveProject(await body(req), match[1]) });
      if (method === 'DELETE') { store.remove(match[1]); return json(res, 200, { deleted: true }); }
    }
    sendError(req, res, 404, '페이지를 찾을 수 없습니다.');
  } catch (error) { sendError(req, res, error.status || 500, error.status ? error.message : undefined); }
});
server.requestTimeout = 60000; server.headersTimeout = 10000;
const host = process.env.PORTFOLIO_HOST || '127.0.0.1', port = Number(process.env.PORTFOLIO_PORT || 3212);
server.listen(port, host, () => console.log(`Starlight Portfolio is running at http://${host}:${server.address().port}`));
let closing = false;
function shutdown() { if (closing) return; closing = true; server.close(() => { push.close(); insights.close(); store.db.close(); authenticate.accounts.close(); process.exit(0); }); server.closeIdleConnections(); setTimeout(() => server.closeAllConnections(), 5000).unref(); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

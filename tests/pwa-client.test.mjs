import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../public/pwa/app.js', import.meta.url), 'utf8');
const settle = async () => { for (let index = 0; index < 8; index++) await new Promise(resolve => setImmediate(resolve)); };
class Element {
  textContent = ''; dataset = {}; children = []; value = ''; disabled = false; hidden = false; events = new Map(); style = { props: {}, setProperty(name, value) { this.props[name] = value; } };
  addEventListener(name, callback) { this.events.set(name, callback); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = [...items]; }
  setAttribute(name, value) { this[name] = value; }
  click() { return this.events.get('click')?.(); }
}
function browser(options = {}) {
  const elements = new Map(), all = [], requests = [], counters = { assigned: [], permission: 0, subscribed: 0, unsubscribed: 0 }, windowEvents = new Map();
  const element = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  const device = { id: 'device-1', label: '내 휴대폰', createdAt: '2026-10-20T01:00:00.000Z', lastAttemptAt: null, lastStatus: null };
  let currentSubscription = options.subscription ? { endpoint: 'https://fcm.googleapis.com/test-secret-endpoint', options: { applicationServerKey: new Uint8Array(options.oldKey || [1, 2, 3, 4]).buffer }, toJSON() { return { endpoint: this.endpoint, keys: {} }; }, async unsubscribe() { counters.unsubscribed++; currentSubscription = null; return true; } } : null;
  const registration = { active: {}, pushManager: { async getSubscription() { return currentSubscription; }, async subscribe() { counters.subscribed++; currentSubscription = { endpoint: 'https://fcm.googleapis.com/new-endpoint', options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer }, toJSON() { return { endpoint: this.endpoint, keys: {} }; }, async unsubscribe() { counters.unsubscribed++; currentSubscription = null; return true; } }; return currentSubscription; } } };
  const Notification = { permission: options.permission || 'default', requestPermission() { counters.permission++; return options.permissionPromise || Promise.resolve(Notification.permission = 'granted'); } };
  const window = { isSecureContext: true, Notification, PushManager: class {}, matchMedia: () => ({ matches: options.standalone || false }), addEventListener: (name, callback) => windowEvents.set(name, callback) };
  const context = vm.createContext({ window, document: { querySelector: element, querySelectorAll: () => all.filter(item => item.dataset.removeDevice), createElement() { const value = new Element(); all.push(value); return value; } }, navigator: { userAgent: options.ios ? 'iPhone' : 'Chrome', platform: options.ios ? 'iPhone' : 'Linux', maxTouchPoints: 0, serviceWorker: { async register() { return registration; }, ready: options.neverReady ? new Promise(() => {}) : Promise.resolve(registration) } }, Notification, location: { origin: 'https://forge.example', assign: href => counters.assigned.push(href) }, AbortController, Uint8Array, atob: value => Buffer.from(value, 'base64').toString('binary'), setTimeout: options.fastTimers ? (fn, ms) => setTimeout(fn, Math.min(20, ms)) : setTimeout, clearTimeout, console,
    async fetch(url, init = {}) {
      const path = url.replace('/api/portfolio/push', ''); requests.push({ path, ...init });
      const custom = options.respond?.(path, init);
      if (custom) return { ok: custom.ok ?? true, status: custom.status || 200, async json() { return custom.data; } };
      const data = path === '/config' ? { configured: true, applicationServerKey: 'AQIDBA', origin: 'https://forge.example' } : path === '/devices' && init.method === 'POST' ? { device } : path === '/devices' ? { devices: options.subscription ? [device] : [] } : path === '/match' ? { device: options.subscription ? device : null } : path === '/test' ? { status: 'accepted' } : { deleted: true };
      return { ok: true, status: 200, async json() { return data; } };
    }
  });
  vm.runInContext(source, context);
  return { element, counters, requests, Notification, windowEvents };
}
test('permission is requested only by enable click and before the async registration step', async () => {
  let resolvePermission;
  const permissionPromise = new Promise(resolve => { resolvePermission = resolve; });
  const b = browser({ permissionPromise }); await settle();
  assert.equal(b.counters.permission, 0); assert.equal(b.counters.subscribed, 0);
  const pending = b.element('#enable-push').click();
  assert.equal(b.counters.permission, 1, 'permission must be requested synchronously in the click');
  assert.equal(b.counters.subscribed, 0);
  b.Notification.permission = 'granted'; resolvePermission('granted'); await pending;
  assert.equal(b.counters.subscribed, 1); assert.match(b.element('#push-state').textContent, /이 기기를 연결했습니다/);
});
test('failed server registration never claims the device is connected', async () => {
  const b = browser({ permission: 'granted', respond(path, init) { if (path === '/devices' && init.method === 'POST') return { ok: false, status: 503, data: { error: '서버 저장 실패' } }; } }); await settle();
  await b.element('#enable-push').click();
  assert.equal(b.element('#push-state').textContent, '서버 저장 실패'); assert.equal(b.element('#subscription-state').textContent, '이 기기 등록 없음'); assert.equal(b.element('#test-push').disabled, true);
});
test('server disconnect failure does not unsubscribe the browser or claim success', async () => {
  const b = browser({ subscription: true, permission: 'granted', respond(path, init) { if (path === '/devices/device-1' && init.method === 'DELETE') return { ok: false, status: 503, data: { error: '삭제 실패' } }; } }); await settle();
  await b.element('#disable-push').click();
  assert.equal(b.counters.unsubscribed, 0); assert.equal(b.element('#push-state').textContent, '삭제 실패'); assert.equal(b.element('#subscription-state').textContent, '이 기기 연결됨');
});
test('existing key changes are passive until user click and failed deletion stops key replacement', async () => {
  const b = browser({ subscription: true, permission: 'granted', oldKey: [8, 9], respond(path, init) { if (path === '/devices/device-1' && init.method === 'DELETE') return { ok: false, status: 503, data: { error: '이전 연결 삭제 실패' } }; } }); await settle();
  assert.equal(b.counters.unsubscribed, 0); assert.equal(b.counters.subscribed, 0); assert.match(b.element('#push-state').textContent, /키가 변경/);
  await b.element('#enable-push').click();
  assert.equal(b.counters.unsubscribed, 0); assert.equal(b.counters.subscribed, 0); assert.equal(b.element('#push-state').textContent, '이전 연결 삭제 실패');
});
test('remote removal clears server status but explains remaining browser permission', async () => {
  let removed = false;
  const b = browser({ subscription: true, permission: 'granted', respond(path) { if (removed && path === '/devices') return { data: { devices: [] } }; if (removed && path === '/match') return { data: { device: null } }; } }); await settle();
  removed = true; await b.element('#refresh-devices').click();
  assert.equal(b.element('#subscription-state').textContent, '이 기기 등록 없음'); assert.equal(b.element('#permission-state').textContent, '허용됨'); assert.match(b.element('#push-state').textContent, /현재 계정에는 등록되어 있지 않습니다/); assert.equal(b.element('#test-push').disabled, true); assert.equal(b.counters.unsubscribed, 0);
  await b.element('#disable-push').click();
  assert.equal(b.counters.unsubscribed, 1); assert.match(b.element('#push-state').textContent, /다른 계정의 서버 등록을 삭제하거나 가져오지는 않았습니다/);
  assert.equal(b.requests.some(request => request.path === '/devices/device-1' && request.method === 'DELETE'), false);
});
test('iPhone outside home-screen mode cannot request permission; readiness timeout is recoverable', async () => {
  const iphone = browser({ ios: true }); await settle();
  assert.equal(iphone.element('#enable-push').disabled, true); await iphone.element('#enable-push').click(); assert.equal(iphone.counters.permission, 0); assert.match(iphone.element('#push-state').textContent, /홈 화면/);
  const stalled = browser({ neverReady: true, fastTimers: true });
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.match(stalled.element('#push-state').textContent, /준비가 지연/); assert.equal(stalled.element('#refresh-devices').disabled, false);
});

const playUser = { id: 'p1', username: 'player', isAdmin: false, permissions: ['play'] };
const playBrowser = (user, extra = {}) => browser({ respond(path, init) {
  if (path === '/config') return { data: { configured: true, applicationServerKey: 'AQIDBA', origin: 'https://forge.example', user } };
  if (path === '/devices' && extra.devicesFail) return { ok: false, status: 503, data: { error: '실패' } };
  if (path === '/api/portfolio/private-play') return extra.list ?? { data: { games: ['secret-demo'] } };
  if (path === '/api/portfolio/session') return { data: { loginKept: extra.kept === true } };
  if (path === '/api/portfolio/login-session') return extra.keep ?? { data: { loginKept: true } };
} });
test('private game card is hidden and never fetched without play permission', async () => {
  const b = playBrowser({ id: 's1', username: 'learner', isAdmin: false, permissions: ['study'] }); await settle();
  assert.equal(b.element('#play-card').hidden, true); assert.equal(b.requests.some(request => request.path.includes('private-play')), false);
});
test('private game card lists slugs and keeps login before navigating', async () => {
  const b = playBrowser(playUser); await settle();
  assert.equal(b.element('#play-card').hidden, false); const link = b.element('#play-list').children[0].children[0];
  assert.equal(link.href, '/play/secret-demo/');
  let prevented = false; await link.events.get('click')({ button: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.deepEqual(b.counters.assigned, ['/play/secret-demo/']);
  assert.equal(b.requests.some(request => request.path === '/api/portfolio/login-session' && request.method === 'POST'), true);
});
test('private game link skips keep-login when already kept and stays put when keeping fails', async () => {
  const kept = playBrowser(playUser, { kept: true }); await settle();
  await kept.element('#play-list').children[0].children[0].events.get('click')({ button: 0, preventDefault() {} });
  assert.equal(kept.requests.some(request => request.path === '/api/portfolio/login-session'), false); assert.equal(kept.counters.assigned.length, 1);
  const failed = playBrowser(playUser, { keep: { ok: false, status: 503, data: {} } }); await settle();
  await failed.element('#play-list').children[0].children[0].events.get('click')({ button: 0, preventDefault() {} });
  assert.deepEqual(failed.counters.assigned, []); assert.equal(failed.element('#play-state').dataset.error, 'true');
});
test('private game card shows an empty line when no game exists', async () => {
  const b = playBrowser({ ...playUser, isAdmin: true }, { list: { data: { games: [] } } }); await settle();
  assert.equal(b.element('#play-state').textContent, '아직 올라온 게임이 없어요.');
});
test('private game card survives a failing devices call', async () => {
  const b = playBrowser(playUser, { devicesFail: true }); await settle();
  assert.equal(b.element('#play-card').hidden, false); assert.equal(b.element('#play-list').children[0].children[0].href, '/play/secret-demo/');
});
test('modified or non-primary clicks on a game link are left to the browser', async () => {
  const b = playBrowser(playUser); await settle(); const click = b.element('#play-list').children[0].children[0].events.get('click');
  for (const extra of [{ button: 1 }, { button: 0, metaKey: true }, { button: 0, ctrlKey: true }, { button: 0, shiftKey: true }, { button: 0, altKey: true }]) {
    let prevented = false; await click({ preventDefault() { prevented = true; }, ...extra }); assert.equal(prevented, false);
  }
  assert.deepEqual(b.counters.assigned, []);
});
test('owner sees a text tag on games that only the owner can open; shared games have none', async () => {
  const b = playBrowser({ ...playUser, isAdmin: true }, { list: { data: { games: ['secret-demo', 'shared-demo'], ownerOnly: ['secret-demo'] } } }); await settle();
  const [first, second] = b.element('#play-list').children;
  assert.equal(first.children[0].children[2].textContent, '나만 보기'); assert.equal(second.children[0].children.length, 2);
  const p = playBrowser(playUser); await settle(); assert.equal(p.element('#play-list').children[0].children[0].children.length, 2);
});
test('game tile shows the given name as written, keeps the folder hue, and falls back to the folder name', async () => {
  const plain = playBrowser(playUser, { list: { data: { games: ['secret-demo', 'constructor', 'x'] } } }), named = playBrowser(playUser, { list: { data: { games: ['secret-demo', 'constructor', 'x'], names: { 'secret-demo': 'my Game name', x: 'Zed' } } } }); await settle();
  const tile = b => b.element('#play-list').children.map(li => li.children[0]), [one, two, three] = tile(named), [base] = tile(plain);
  assert.equal(one.children[0].textContent, 'MG'); assert.equal(one.children[1].textContent, 'my Game name'); assert.equal(one.children[1].className, 'game-name named'); assert.equal(one.style.props['--hue'], base.style.props['--hue']);
  assert.equal(two.children[1].textContent, 'constructor'); assert.equal(two.children[1].className, 'game-name'); assert.equal(three.children[0].textContent, 'Z'); assert.equal(three.children[1].textContent, 'Zed');
  assert.equal(base.children[1].textContent, 'secret demo'); assert.equal(base.children[0].textContent, 'SD');
});
test('game tile shows initials from the first two hyphen words, a spaced name and a stable hue', async () => {
  const list = { data: { games: ['secret-demo-run', 'x'] } }, b = playBrowser(playUser, { list }); await settle();
  const [one, two] = b.element('#play-list').children.map(li => li.children[0]), again = playBrowser(playUser, { list }); await settle();
  assert.equal(one.children[0].textContent, 'SD'); assert.equal(one.children[1].textContent, 'secret demo run'); assert.equal(two.children[0].textContent, 'X');
  const hue = one.style.props['--hue']; assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360); assert.equal(one.children[0]['aria-hidden'], 'true');
  assert.equal(one.className, 'game-tile'); assert.equal(hue, again.element('#play-list').children[0].children[0].style.props['--hue']);
});

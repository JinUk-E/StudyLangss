import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredentials } from '../lib/auth.mjs';
import { createChatStore } from '../lib/chat-store.mjs';
import { localEndpoint } from '../lib/chat-upstream.mjs';
import { STELLA_PERSONA } from '../lib/persona.mjs';

const credentials = 'test-chat:chat-test-password-2026';
const authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;
let directory, upstream, child, base, lastPayload, downstreamAuth, slowStarted, slowClosed;
const calls = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'starlight-chat-test-'));
  await writeFile(join(directory, 'auth.json'), JSON.stringify(await createCredentials('test-chat', 'chat-test-password-2026')), { mode: 0o600 });
  upstream = createServer(async (req, res) => {
    downstreamAuth = req.headers.authorization;
    const url = new URL(req.url, 'http://localhost'); calls.push(url.pathname);
    if (url.pathname === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-model', capabilities: ['completion'] }, { name: 'embedding-only', capabilities: ['embedding'] }] }));
    if (url.pathname === '/search/web') {
      if (url.searchParams.get('q').includes('search-fail')) { res.writeHead(503); return res.end(); }
      return res.end(JSON.stringify({ results: [
        { title: '<img src=x onerror=alert(1)>', url: 'https://example.org/source', snippet: 'Reference material' },
        { title: 'Unsafe', url: 'javascript:alert(1)', snippet: 'discard' }
      ] }));
    }
    if (url.pathname === '/api/chat') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      lastPayload = JSON.parse(raw);
      const content = lastPayload.messages.at(-1).content;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (content === 'slow') {
        slowStarted = true; res.write(JSON.stringify({ message: { content: 'partial' }, done: false }) + '\n');
        const timer = setTimeout(() => res.end(JSON.stringify({ message: { content: ' done' }, done: true }) + '\n'), 10000);
        res.on('close', () => { clearTimeout(timer); slowClosed = true; }); return;
      }
      if (content === 'broken') return res.end(JSON.stringify({ message: { content: 'incomplete' } }) + '\n');
      const bytes = Buffer.from(JSON.stringify({ message: { content: '안녕하세요 **별빛** [1]' }, done: false }) + '\n' + JSON.stringify({ done: true }) + '\n');
      res.write(bytes.subarray(0, 27)); setTimeout(() => res.end(bytes.subarray(27)), 10); return;
    }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  child = spawn(process.execPath, ['chat-server.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, STELLA_CHAT_MODEL: 'test-model', CHAT_PORT: '0', CHAT_HOST: '127.0.0.1', CHAT_DATA_DIR: directory, AUTH_FILE: join(directory, 'auth.json'), AUTH_USERS_FILE: join(directory, 'accounts.sqlite'), CHAT_OLLAMA_URL: upstreamUrl, CHAT_SEARCH_URL: upstreamUrl }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chat startup timeout')), 10000);
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Chat exited ${code}`)); });
    child.stdout.on('data', chunk => { const match = chunk.toString().match(/http:\/\/127.0.0.1:\d+/); if (match) { base = match[0]; clearTimeout(timeout); resolve(); } });
  });
});
after(async () => {
  if (child && child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit; }
  if (upstream) { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); }
  if (directory) await rm(directory, { recursive: true, force: true });
});
const api = (path, options = {}) => fetch(base + path, { ...options, headers: { Authorization: authorization, 'Content-Type': 'application/json', ...options.headers } });
const create = async () => (await (await api('/api/chat/threads', { method: 'POST', body: JSON.stringify({ model: 'test-model' }) })).json()).thread.id;
const send = async (id, content, search = false) => {
  const response = await api(`/api/chat/threads/${id}/messages`, { method: 'POST', body: JSON.stringify({ content, search, model: 'test-model' }) });
  return { response, events: (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
};

test('chat page, history, and generation all require authentication; origin and routes are restricted', async () => {
  for (const path of ['/chat/app.js', '/chat/styles.css', '/api/chat/models', '/api/chat/threads', '/api/chat/health']) {
    assert.equal((await fetch(base + path)).status, 401, path);
  }
  const publicPage=await fetch(base+'/chat/');assert.equal(publicPage.status,200);assert.match(await publicPage.text(),/관리자에게 문의/);
  assert.equal((await fetch(base+'/chat/access.js')).status,200);
  assert.equal((await fetch(base + '/api/chat/threads', { method: 'POST' })).status, 401);
  assert.equal((await api('/api/chat/threads', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: JSON.stringify({ model: 'test-model' }) })).status, 403);
  assert.equal((await api('/api/chat/threads', { method: 'POST', body: '{broken' })).status, 400);
  assert.equal((await api('/api/chat/threads', { method: 'POST', body: JSON.stringify({ model: 'x'.repeat(70000) }) })).status, 413);
  assert.equal((await api('/api/pull', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await api('/chat/%2e%2e/auth.json')).status, 404);
  const page = await api('/chat/'); assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  const portrait = await fetch(base + '/pwa/stella-mio.png');
  assert.equal(portrait.status, 200); assert.equal(portrait.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await portrait.arrayBuffer()).subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
  for (const endpoint of ['https://127.0.0.1', 'http://external.example', 'http://user:pass@localhost', 'http://localhost/path']) assert.throws(() => localEndpoint(endpoint));
});

test('streaming, search citations, conversation persistence and deletion work without leaking authentication', async () => {
  const models = await (await api('/api/chat/models')).json(); assert.deepEqual(models.models.map(m => m.name), ['test-model']);
  const id = await create();
  const result = await send(id, '안녕 <script>alert(1)</script>', true);
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get('x-accel-buffering'), 'no');
  assert.ok(result.events.some(e => e.type === 'done'));
  assert.equal(result.events.find(e => e.type === 'sources').sources.length, 1);
  assert.equal(result.events.find(e => e.type === 'delta').text, '안녕하세요 **별빛** [1]');
  assert.equal(downstreamAuth, undefined);
  assert.equal(lastPayload.stream, true); assert.match(lastPayload.messages[0].content, /신뢰할 수 없는/);
  assert.match(lastPayload.messages[0].content, /스텔라\(Stella\)/);
  assert.match(lastPayload.messages[0].content, /부드럽고 지적/);
  assert.match(lastPayload.messages[0].content, /꼼꼼하고 배려심/);
  assert.equal(lastPayload.messages[0].role, 'system'); assert.ok(lastPayload.messages[0].content.startsWith(STELLA_PERSONA));
  assert.match(lastPayload.messages[0].content, /https:\/\/example.org\/source/);
  const saved = await (await api(`/api/chat/threads/${id}`)).json();
  assert.equal(saved.messages.length, 2); assert.equal(saved.messages[1].status, 'complete'); assert.equal(saved.messages[1].sources.length, 1);
  await send(id, '두 번째 질문'); assert.equal(lastPayload.messages.length, 4);
  assert.equal(lastPayload.messages[0].role, 'system'); assert.ok(lastPayload.messages[0].content.startsWith(STELLA_PERSONA));
  assert.equal((await api(`/api/chat/threads/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await api(`/api/chat/threads/${id}`)).status, 404);
});

test('Stella uses the configured model even when a client submits another model', async () => {
  const created = await api('/api/chat/threads', { method: 'POST', body: JSON.stringify({ model: 'other-model' }) });
  assert.equal(created.status, 201);
  const thread = (await created.json()).thread;
  assert.equal(thread.model, 'test-model');
  const result = await api(`/api/chat/threads/${thread.id}/messages`, { method: 'POST', body: JSON.stringify({ content: '고정 모델 확인', model: 'other-model' }) });
  assert.equal(result.status, 200);
  await result.text();
  assert.equal(lastPayload.model, 'test-model');
});

test('failed search is explicit and truncated generation is saved as an error', async () => {
  const id = await create();
  const result = await send(id, 'search-fail', true);
  assert.ok(result.events.some(e => e.type === 'warning')); assert.ok(result.events.some(e => e.type === 'done'));
  assert.match(lastPayload.messages[0].content, /웹 검색 근거가 없습니다/);
  const broken = await send(id, 'broken'); assert.ok(broken.events.some(e => e.type === 'error')); assert.ok(!broken.events.some(e => e.type === 'done'));
  const saved = await (await api(`/api/chat/threads/${id}`)).json(); assert.equal(saved.messages.at(-1).status, 'error');
});

test('disconnect cancels upstream generation and concurrent sends cannot interleave', async () => {
  const id = await create(), controller = new AbortController(); slowClosed = false;
  const response = await api(`/api/chat/threads/${id}/messages`, { method: 'POST', signal: controller.signal, body: JSON.stringify({ content: 'slow', model: 'test-model' }) });
  const reader = response.body.getReader();
  for (let i = 0; i < 40 && !slowStarted; i++) await sleep(25);
  assert.equal(slowStarted, true);
  assert.equal((await api(`/api/chat/threads/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'race', model: 'test-model' }) })).status, 409);
  assert.equal((await api(`/api/chat/threads/${id}`, { method: 'DELETE' })).status, 409);
  controller.abort(); await reader.cancel().catch(() => {});
  for (let i = 0; i < 80 && !slowClosed; i++) await sleep(25);
  assert.equal(slowClosed, true);
  let saved;
  for (let i = 0; i < 40; i++) { saved = await (await api(`/api/chat/threads/${id}`)).json(); if (!saved.busy) break; await sleep(25); }
  assert.equal(saved.busy, false); assert.equal(saved.messages.at(-1).status, 'interrupted');
});

test('chat storage is separate and recovers incomplete answers on restart', async () => {
  const isolated = join(directory, 'persistence'); let store = createChatStore(isolated);
  const thread = store.create('test-model'); store.begin(thread.id, 'persist', 'test-model'); store.db.close();
  store = createChatStore(isolated);
  assert.equal(store.messages(thread.id)[0].content, 'persist'); assert.equal(store.messages(thread.id)[1].status, 'interrupted'); store.db.close();
});

test('idea archive requires authentication and keeps uploaded images private', async () => {
  assert.equal((await fetch(base+'/api/chat/ideas')).status,401);
  const created=await api('/api/chat/ideas',{method:'POST',body:JSON.stringify({title:'테스트 아이디어',content:'게임 메모',project:'테스트'})});
  assert.equal(created.status,201);const {item}=await created.json();
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const uploaded=await api(`/api/chat/ideas/${item.id}/images`,{method:'POST',body:JSON.stringify({image:png})});assert.equal(uploaded.status,201);const image=await uploaded.json();
  assert.equal((await fetch(base+`/api/chat/ideas/images/${image.id}`)).status,401);
  assert.equal((await api(`/api/chat/ideas/images/${image.id}`)).headers.get('content-type'),'image/png');
  assert.equal((await api(`/api/chat/ideas/${item.id}`,{method:'DELETE'})).status,200);
  assert.equal((await api(`/api/chat/ideas/images/${image.id}`)).status,404);
});

test('schedule reminder settings require authentication and validate options', async () => {
  assert.equal((await fetch(base+'/api/chat/reminders')).status,401);
  const before=await api('/api/chat/reminders');assert.equal(before.status,200);const initial=await before.json();assert.equal(initial.minutes,30);
  const changed=await api('/api/chat/reminders',{method:'PUT',body:JSON.stringify({enabled:true,minutes:60})});assert.equal(changed.status,200);assert.equal((await changed.json()).minutes,60);
  const invalid=await api('/api/chat/reminders',{method:'PUT',body:JSON.stringify({enabled:true,minutes:5})});assert.equal(invalid.status,400);
  await api('/api/chat/reminders',{method:'PUT',body:JSON.stringify({enabled:initial.enabled,minutes:initial.minutes})});
});

test('per-event reminder API preserves global default and rejects stale changes',async()=>{
 const result=await api('/api/chat/plans',{method:'POST',body:JSON.stringify({plan:{kind:'event',title:'개별 알림',notes:'',startAt:'2030-04-03T19:30:00+09:00',endAt:null,dueAt:null}})});assert.equal(result.status,201);const {item}=await result.json();
 const url=`/api/chat/plans/${item.id}/reminder`;assert.equal((await fetch(base+url)).status,401);
 const saved=await api(url,{method:'PUT',body:JSON.stringify({revision:item.revision,minutes:1440})});assert.equal(saved.status,200);assert.equal((await (await api(url)).json()).minutes,1440);
 assert.equal((await api(url,{method:'PUT',body:JSON.stringify({revision:999,minutes:30})})).status,409);
 assert.equal((await (await api('/api/chat/reminders')).json()).minutes,30);
});

test('project dashboard and sketch previews are private owner resources',async()=>{
 for(const path of ['/api/chat/project-dashboard','/api/chat/sketches/latest','/api/chat/personal-brief/settings'])assert.equal((await fetch(base+path)).status,401);
 const dashboard=await api('/api/chat/project-dashboard');assert.equal(dashboard.status,200);const d=await dashboard.json();assert.ok(Array.isArray(d.sources));
 const latest=await api('/api/chat/sketches/latest');assert.equal(latest.status,200);assert.equal((await latest.json()).job,null);
 const brief=await api('/api/chat/personal-brief/settings');assert.equal(brief.status,200);assert.equal((await brief.json()).morning,true);
});

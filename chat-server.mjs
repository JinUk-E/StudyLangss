import './lib/network-defaults.mjs';
import { createIdeas } from './lib/ideas.mjs';
import { readMoraeTasks } from './lib/morae-tasks.mjs';
import { createYuhwaClient, createYuhwaKeychain } from './lib/yuhwa-client.mjs';
import { createSketchWorkflow } from './lib/sketch-workflow.mjs';
import { createNewsStore } from './lib/news-store.mjs';
import { generateCandidates, timelineInputs } from './lib/today-brief.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createNewsOAuth } from './lib/news-oauth.mjs';
import { newsMcpResponse, supportedNewsProtocol } from './lib/news-mcp.mjs';
import { startLibraryMaintenance } from './lib/library-maintenance.mjs';
import { createTeamLibrary } from './lib/team-library.mjs';
import { scopedLibrary } from './lib/library-agent.mjs';
import { startLibraryHealth } from './lib/library-health.mjs';
import { runChatAgent } from './lib/chat-agent.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAuth } from './lib/auth.mjs';
import { assert } from './lib/validation.mjs';
import { createChatStore } from './lib/chat-store.mjs';
import { createUpstream, localEndpoint, modelContext } from './lib/chat-upstream.mjs';
import { servePwaAsset } from './lib/pwa-assets.mjs';
import { requireAccess } from './lib/access.mjs';
import { createUserStores } from './lib/user-stores.mjs';
import { createRuntimeHealth } from './lib/runtime-health.mjs';
import { createAppTts } from './lib/qwen-tts.mjs';
import { resolveChatSpeechSource } from './lib/tts-source.mjs';
import { sendSpeech } from './lib/tts-response.mjs';
import { sendError, publicErrorMessage } from './lib/error-response.mjs';
import { createTelegramKeychain } from './lib/telegram-keychain.mjs';
import { createTelegramAgent } from './lib/telegram-agent.mjs';
import { createWeeklyPlans } from './lib/weekly-plans.mjs';
import { collectScheduleCandidates } from './lib/schedule-candidates.mjs';
import { createInsightsStore } from './lib/insights-store.mjs';
import { createLeakGuard } from './lib/stella-research/leak-guard.mjs';
import { createBackgroundLock } from './lib/stella-research/background-lock.mjs';
import { createSourceFetcher } from './lib/stella-research/source-fetcher.mjs';
import { createResearchRunner } from './lib/stella-research/runner.mjs';
import { createInsightSubmitter, parseInsightCommand } from './lib/insight/trigger.mjs';
import { createInsightRoutes } from './lib/insight-routes.mjs';
import { createInsightScheduler } from './lib/insight/scheduler.mjs';
import { createNewsRunner } from './lib/stella-news/runner.mjs';
import { createNewsAutoRoutes } from './lib/stella-news/routes.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const telegramKeychain = createTelegramKeychain(root);
const runtimeHealth = await createRuntimeHealth(root, 'chat');
const data = resolve(process.env.CHAT_DATA_DIR || resolve(root, 'data/chat'));
let authenticate;
try { authenticate = await loadAuth(resolve(process.env.AUTH_FILE || resolve(root, 'data/auth.json'))); }
catch (error) { console.error(error.message); process.exit(1); }
const stores = createUserStores(data, createChatStore, 'chat.sqlite');
const tts = createAppTts({ root, cacheDir: resolve(data, 'tts-cache'), namespace: 'chat' });
const upstream = createUpstream({ ollama: localEndpoint(process.env.CHAT_OLLAMA_URL || 'http://127.0.0.1:11434'), search: localEndpoint(process.env.CHAT_SEARCH_URL || 'http://127.0.0.1:8811') });
const stellaModel = process.env.STELLA_CHAT_MODEL || 'gemma4:12b';
const host = process.env.CHAT_HOST || '127.0.0.1', port = Number(process.env.CHAT_PORT || 3211);
const active = new Map();
const news=createNewsStore(stores.owner.db);
const ideas=createIdeas(stores.owner.db);
const weeklyPlans=createWeeklyPlans(stores.owner.db,stores.owner.planner);
const execFileAsync=promisify(execFile);
let naverMailRequest=null;
let briefingRequest=null;
const newsOrigin='https://starlightforge.duckdns.org';
const newsOAuth=createNewsOAuth(stores.owner.db,{origin:newsOrigin,accounts:authenticate.accounts,authenticate});
const insightsFile = resolve(process.env.INSIGHTS_DB || resolve(root, 'data/insights/insights.sqlite'));
const insights = createInsightsStore({ file: insightsFile });
const blocklistFile = resolve(dirname(insightsFile), 'blocklist.json');
const leakGuard = createLeakGuard({ file: blocklistFile });
const backgroundLock = createBackgroundLock();
let insightRunner = null;
const insightSubmitter = createInsightSubmitter({ store: insights, leakGuard, kick: () => insightRunner?.kick() });
const library = createTeamLibrary(process.env.STELLA_LIBRARY_DIR || resolve(data,'team-library'));
const libraryHealth = startLibraryHealth(library,resolve(data,'maintenance'));
const maintenance = startLibraryMaintenance({library,store:stores.owner,upstream,directory:resolve(data,'maintenance'),model:process.env.STELLA_MAINTENANCE_MODEL||'qwen3.8:27b',isBusy:()=>active.size>0,lock:backgroundLock});
let sketches;
const telegramAgent = createTelegramAgent({ directory:resolve(data,'telegram'), keychain:telegramKeychain, upstream, planner:stores.owner.planner, reminderDb:stores.owner.db, ideas, getSketches:()=>sketches, news, collectSchedule:()=>collectScheduleCandidates({includeTimelines:false,readMail:async()=>JSON.parse((await execFileAsync('/usr/bin/python3',[resolve(root,'scripts/news/naver_mail.py'),'collect-schedule'],{timeout:110000,maxBuffer:128*1024})).stdout)}), insights:{store:insights,submitter:insightSubmitter,origin:newsOrigin}, acquire:()=>{if(active.size)return null;const key='telegram:agent';active.set(key,new AbortController());return ()=>active.delete(key);} });
insightRunner = createResearchRunner({ upstream, search: (query, signal, options) => upstream.search(query, signal, options), fetchSource: createSourceFetcher().fetch, store: insights, clock: () => new Date(), isBusy: () => active.size > 0, lock: backgroundLock, notify: event => telegramAgent.notifyInsight(event) },
  { writerModel: process.env.STELLA_INSIGHT_MODEL || 'qwen3.8:27b', reviewModel: process.env.STELLA_INSIGHT_REVIEW_MODEL || 'gemma4:12b', leakGuard });
const insightScheduler = createInsightScheduler({ store: insights, submitter: insightSubmitter, clock: () => new Date(), notify: event => telegramAgent.notifyInsightSchedule(event) });
const newsRunner = createNewsRunner({ upstream, search: (query, signal, options) => upstream.search(query, signal, options), fetchSource: createSourceFetcher().fetch, news, clock: () => new Date(), isBusy: () => active.size > 0, lock: backgroundLock, leakGuard },
  { writerModel: process.env.STELLA_NEWS_MODEL || 'qwen3.8:27b', reviewModel: process.env.STELLA_NEWS_REVIEW_MODEL || 'gemma4:12b', onEvent: event => telegramAgent.notifyNewsAuto(event) });
const newsAutoRoutes = createNewsAutoRoutes({ news, runner: newsRunner });
const insightRoutes = createInsightRoutes({ store: insights, submitter: insightSubmitter, runner: insightRunner, leakGuard, blocklistFile, syncWebhook: origin => telegramAgent.syncWebhook(origin), origin: newsOrigin });
sketches=createSketchWorkflow({db:stores.owner.db,ideas,client:createYuhwaClient({keychain:createYuhwaKeychain(root)}),notify:(image,title)=>telegramAgent.sendSketchPreview(image,title)});
const ownerLibrary = user => { assert(user.id === 'owner','자료실은 소유자 전용입니다.',403); assert(library,'자료실이 연결되지 않았습니다.',503); return library; };
const validProject = project => {assert(typeof project==='string' && library.projects().some(p=>p.id===project),'프로젝트를 선택하세요.');return project;};
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
const staticFiles = new Map([
  ['/chat/', ['index.html', 'text/html']], ['/chat/app.js', ['app.js', 'text/javascript']], ['/chat/styles.css', ['styles.css', 'text/css']],
  ['/chat/speech.js', ['../speech.js', 'text/javascript']],
  ['/chat/planner.js', ['planner.js', 'text/javascript']],
  ['/chat/ideas.js', ['ideas.js', 'text/javascript']],
  ['/chat/library.js', ['library.js', 'text/javascript']],
  ['/chat/news/', ['news/index.html', 'text/html']], ['/chat/news/app.js', ['news/app.js', 'text/javascript']], ['/chat/news/styles.css', ['news/styles.css', 'text/css']], ['/chat/news/report-format.js', ['news/report-format.js', 'text/javascript']],
  ['/chat/insights/', ['insights/index.html', 'text/html']], ['/chat/insights/app.js', ['insights/app.js', 'text/javascript']], ['/chat/insights/styles.css', ['insights/styles.css', 'text/css']],
  ['/shared/insight-blocks.js', ['../shared/insight-blocks.js', 'text/javascript']], ['/shared/insight-html.js', ['../shared/insight-html.js', 'text/javascript']],
  ['/shared/shell.js', ['../shared/shell.js', 'text/javascript']], ['/shared/shell.css', ['../shared/shell.css', 'text/css']]
]);

async function body(req, limit = 65536) {
  assert((req.headers['content-type'] || '').toLowerCase().startsWith('application/json'), 'JSON 요청이 필요합니다.', 415);
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; assert(size <= limit, '요청이 너무 큽니다.', 413); chunks.push(chunk); }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { assert(false, 'JSON 형식이 올바르지 않습니다.'); }
  assert(value && typeof value === 'object' && !Array.isArray(value), '객체 형식이 필요합니다.');
  return value;
}

function sameOrigin(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  assert(req.headers['sec-fetch-site'] !== 'cross-site', '다른 사이트에서의 요청은 허용하지 않습니다.', 403);
  if (req.headers.origin) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch { assert(false, '요청 출처가 올바르지 않습니다.', 403); }
    assert(['https:', 'http:'].includes(origin.protocol) && origin.host === req.headers.host, '다른 사이트에서의 요청은 허용하지 않습니다.', 403);
  }
}

/** «인사이트 <주제>» in the Stella chat. A plain rule, no model: only the topic text goes on, never the conversation. */
function insightFromChat(res, id, input, store, command) {
  const assistantId = store.begin(id, input.content.trim(), input.model);
  const result = insightSubmitter.submit({ topicId: command.topicNumber ?? null, text: command.topicText ?? null, trigger: 'chat', requestKey: `chat:${assistantId}` });
  const text = result.reply || `인사이트 작업 #${result.job.code}는 이미 접수했어요.`;
  store.finish(assistantId, text, 'complete', []);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.write(`${JSON.stringify({ type: 'start', thread: store.thread(id) })}\n${JSON.stringify({ type: 'delta', text })}\n${JSON.stringify({ type: 'done', complete: true, messageId: assistantId })}\n`);
  res.end();
}

async function send(req, res, id, input, store, user) {
  input = { ...input, model: stellaModel };
  assert(typeof input.content === 'string' && input.content.trim().length > 0 && input.content.length <= 12000, '메시지는 1~12,000자로 입력하세요.');
  assert(typeof input.model === 'string' && input.model.length <= 160, '모델을 선택하세요.');
  assert(input.search === undefined || typeof input.search === 'boolean', '검색 설정이 올바르지 않습니다.');
  const insightCommand = user.id === 'owner' ? parseInsightCommand(input.content) : null;
  if (insightCommand) return insightFromChat(res, id, input, store, insightCommand);
  assert(!active.size, '다른 답변을 작성 중입니다. 완료 후 다시 보내 주세요.', 409);
  const controller = new AbortController();
  const activeKey = `${user.id}:${id}`;
  active.set(activeKey, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
  const disconnect = () => { if (!res.writableEnded) controller.abort(); };
  res.on('close', disconnect);
  let assistantId, text = '', sources = [], status = 'error', heartbeat;
  const accessCheck = setInterval(() => {
    try { if (!authenticate.accounts.current(user, 'chat')) controller.abort(); }
    catch { controller.abort(); }
  }, 2000);
  const emit = event => { if (!res.destroyed) res.write(`${JSON.stringify(event)}\n`); };
  try {
    const models = await upstream.models(signal);
    assert(models.some(model => model.name === input.model), '이 Mac에 설치된 대화 모델을 선택하세요.');
    signal.throwIfAborted();
    assert(authenticate.accounts.current(user, 'chat'), '계정이나 AI 대화 권한이 변경되어 답변을 중단했습니다.', 403);
    assistantId = store.begin(id, input.content.trim(), input.model);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
    emit({ type: 'start', thread: store.thread(id) });
    heartbeat = setInterval(() => emit({ type: 'ping' }), 15000);
    if (input.search) {
      emit({ type: 'status', text: '웹에서 관련 자료를 찾고 있어요…' });
      try {
        sources = await upstream.search(input.content.trim(), signal);
        emit({ type: 'sources', sources });
        if (!sources.length) emit({ type: 'warning', text: '검색 결과가 없어 모델의 지식으로 답합니다.' });
      } catch {
        signal.throwIfAborted();
        emit({ type: 'warning', text: '웹 검색에 연결하지 못했습니다. 검색 근거 없이 답합니다.' });
      }
    }
    emit({ type: 'status', text: '답변을 작성하고 있어요…' });
    const capabilities = await upstream.capabilities(input.model, signal);
    const project=store.thread(id).project;
    if(project){ownerLibrary(user);validProject(project);}
    text = await runChatAgent({ upstream, model: input.model, messages: modelContext(store.messages(id), sources), planner: store.planner, ideas: user.id === 'owner' ? ideas : null, sketches: user.id === 'owner' ? sketches : null, teamTasks: user.id === 'owner' ? readMoraeTasks : null, projectOverview: user.id === 'owner' ? ()=>timelineInputs(library) : null, reminderStatus: user.id === 'owner' ? telegramAgent.reminderSettings() : null, reminders: user.id === 'owner' ? telegramAgent.reminderTools : null, assistantId, signal, capabilities, library: scopedLibrary(library,project,store.drafts),
      emit: event => { if (event.type === 'delta') text += event.text; emit(event); },
      checkAccess: () => assert(authenticate.accounts.current(user, 'chat'), '계정이나 AI 대화 권한이 변경되었습니다.', 403)
    });
    assert(text.trim(), '모델이 빈 답변을 반환했습니다. 다시 시도해 주세요.', 502);
    status = 'complete';
    store.finish(assistantId, text, status, sources);
    emit({ type: 'done', complete: true, messageId: assistantId });
  } catch (error) {
    status = signal.aborted ? 'interrupted' : 'error';
    if (assistantId) store.finish(assistantId, text, status, sources);
    const message = signal.aborted ? '답변이 중단되었거나 제한 시간(5분)을 초과했습니다.' : publicErrorMessage(error.status || 502, error.message);
    if (res.headersSent) emit({ type: 'error', text: message });
    else if (!res.destroyed) sendError(req, res, error.status || 502, message);
  } finally {
    clearInterval(heartbeat); clearInterval(accessCheck); controller.abort(); active.delete(activeKey); res.off('close', disconnect);
    if (!res.destroyed) res.end();
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    if (runtimeHealth(req, res)) return;
    if (await servePwaAsset(req, res, root)) return;
    const path = new URL(req.url, 'http://localhost').pathname, method = req.method;
    if (path === '/api/chat/telegram/webhook') {
      if (method !== 'POST') return json(res, 405, { error:'Method not allowed' });
      const accepted = await telegramAgent.update(req.headers['x-telegram-bot-api-secret-token'], await body(req));
      return json(res, accepted ? 200 : 403, { ok:accepted });
    }
    if(await newsOAuth.route(req,res))return;
    if(path==='/api/chat/bridge/mcp') {
      if(req.headers.origin && req.headers.origin!==newsOrigin)return json(res,403,{error:'Origin not allowed'});
      if(!newsOAuth.authenticate(req.headers.authorization)&&!news.authenticate(req.headers.authorization,authenticate.accounts)){res.setHeader('WWW-Authenticate',newsOAuth.challenge);return json(res,401,{error:'News connector authentication required'});}
      if(method!=='POST'){res.setHeader('Allow','POST');return json(res,405,{error:'Stateless MCP uses POST'});}
      if(!supportedNewsProtocol(req.headers['mcp-protocol-version']))return json(res,400,{error:'Unsupported MCP protocol version'});
      const accept=req.headers.accept||'';
      if(!accept.includes('application/json')||!accept.includes('text/event-stream'))return json(res,406,{error:'Accept application/json and text/event-stream'});
      const result=newsMcpResponse(await body(req),news,newsOrigin);
      if(result.status===202){res.writeHead(202);return res.end();}
      return json(res,result.status,result.body);
    }
    if (method === 'GET' && path === '/api/chat/session') return json(res, 200, { user: await authenticate(req, res, { optional: true }) || null });
    if (['GET','HEAD'].includes(method) && ['/chat/access.js','/chat/access.css'].includes(path)) {
      const file=path.endsWith('.js')?'access.js':'access.css';
      const content=await readFile(resolve(root,'public/chat',file));
      res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8'});return res.end(method==='HEAD'?undefined:content);
    }
    if (['GET','HEAD'].includes(method) && (path === '/chat' || path === '/chat/')) {
      const user=await authenticate(req,res,{optional:true});
      if (!user || !(user.isAdmin || user.permissions?.includes('chat'))) {
        const content=await readFile(resolve(root,'public/chat/access.html'));
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(method==='HEAD'?undefined:content);
      }
    }
    if (!await authenticate(req, res)) return;
    sameOrigin(req);
    const sharedAsset = ['/shared/shell.js', '/shared/shell.css', '/shared/insight-blocks.js', '/shared/insight-html.js'].includes(path) && ['GET', 'HEAD'].includes(method);
    if (!sharedAsset && !requireAccess(req, res, 'chat')) return;
    if(path.startsWith('/chat/insights')||path.startsWith('/api/chat/insights'))assert(req.user.id==='owner','인사이트 관리는 소유자 전용입니다.',403);
    if(path==='/chat/insights'&&['GET','HEAD'].includes(method)){res.writeHead(302,{Location:'/chat/insights/'});return res.end();}
    if(/^\/chat\/insights\/[a-f0-9-]{36}$/.test(path)&&['GET','HEAD'].includes(method)){const content=await readFile(resolve(root,'public/chat/insights/index.html'));res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(method==='HEAD'?undefined:content);}
    if(path==='/chat/news'){assert(req.user.id==='owner','소식은 소유자 전용입니다.',403);res.writeHead(302,{Location:'/chat/news/'});return res.end();}
    if(path.startsWith('/chat/news/')||path.startsWith('/api/chat/news'))assert(req.user.id==='owner','소식은 소유자 전용입니다.',403);
    if (path === '/chat' && ['GET', 'HEAD'].includes(method)) { res.writeHead(302, { Location: '/chat/' }); return res.end(); }
    if (staticFiles.has(path) && ['GET', 'HEAD'].includes(method)) {
      const [file, mime] = staticFiles.get(path);
      const content = await readFile(resolve(root, 'public/chat', file));
      res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` }); return res.end(method === 'HEAD' ? undefined : content);
    }
    if (await insightRoutes({ req, res, path, method, body, json })) return;
    if (path.startsWith('/api/chat/news/') && await newsAutoRoutes({ req, res, path, method, body, json })) return;
    if (path === '/api/chat/health' && method === 'GET') return json(res, 200, { ok: true });
    if (path === '/api/chat/me' && method === 'GET') return json(res, 200, { user: { id: req.user.id, username: req.user.username, permissions: req.user.permissions, isAdmin: req.user.isAdmin } });
    if (path === '/api/chat/telegram/token') {
      assert(req.user.id === 'owner', '소유자만 텔레그램을 설정할 수 있습니다.', 403);
      if (method === 'GET') {
        try { return json(res, 200, { configured: await telegramKeychain.status(), ...telegramAgent.status() }); }
        catch { return json(res, 503, { error: 'Mac 키체인 상태를 확인하지 못했습니다.' }); }
      }
      if (method === 'POST') {
        assert(typeof req.headers.origin === 'string' && new URL(req.headers.origin).host === req.headers.host, '같은 사이트에서만 등록할 수 있습니다.', 403);
        const input = await body(req);
        try { await telegramKeychain.save(input.token); }
        catch (error) { if (error.status === 400) throw error; return json(res, 503, { error: 'Mac 키체인에 저장하지 못했습니다.' }); }
        return json(res, 200, { configured: true, connected: false });
      }
    }
    if (path === '/api/chat/telegram/connect' && method === 'POST') {
      assert(req.user.id === 'owner', '소유자만 텔레그램을 설정할 수 있습니다.', 403);
      assert(typeof req.headers.origin === 'string' && new URL(req.headers.origin).host === req.headers.host, '같은 사이트에서만 연결할 수 있습니다.', 403);
      try { return json(res, 200, await telegramAgent.connect(newsOrigin)); }
      catch { return json(res, 502, { error:'봇 인증 또는 웹훅 등록에 실패했습니다. 토큰과 네트워크를 확인해 주세요.' }); }
    }
    if (path === '/api/chat/models' && method === 'GET') return json(res, 200, { models: (await upstream.models(AbortSignal.timeout(10000))).filter(model => model.name === stellaModel) });
    if (path === '/api/chat/tts/voices' && method === 'GET') return json(res, 200, await tts.voices());
    if(path==='/api/chat/news'&&method==='GET')return json(res,200,{reports:news.list(new URL(req.url,'http://localhost').searchParams.get('topic')||'jpop')});
    if(path==='/api/chat/news/topics'&&method==='GET')return json(res,200,{topics:news.topics()});
    if(path==='/api/chat/news/naver-mail'&&method==='GET') {
      try {
        if(!naverMailRequest)naverMailRequest=execFileAsync('/usr/bin/python3',[resolve(root,'scripts/news/naver_mail.py'),'collect'],{timeout:110000,maxBuffer:128*1024}).finally(()=>{naverMailRequest=null;});
        const {stdout}=await naverMailRequest;
        const result=JSON.parse(stdout);return json(res,200,result);
      } catch(error) {
        let message='네이버 메일 조회에 실패했습니다. 연결 설정을 확인해 주세요.';
        try {const value=JSON.parse(error.stdout);if(typeof value.error==='string')message=value.error;}catch{}
        return json(res,502,{error:message});
      }
    }
    if(path==='/api/chat/news/topics'&&method==='POST')return json(res,201,news.addTopic(await body(req)));
    const topicMatch=path.match(/^\/api\/chat\/news\/topics\/(custom-[a-f0-9-]{36})$/);
    if(topicMatch&&method==='PATCH')return json(res,200,news.updateTopic(topicMatch[1],await body(req)));
    const newsMatch=path.match(/^\/api\/chat\/news\/reports\/([a-f0-9-]{36})$/);
    if(newsMatch&&method==='GET'){const report=news.get(newsMatch[1]);assert(report,'리포트를 찾을 수 없습니다.',404);return json(res,200,{report});}
    if(path==='/api/chat/news/connection'&&method==='GET') {
      let pluginUrl=null;try{const config=JSON.parse(await readFile(resolve(data,'news-plugin.json'),'utf8'));const url=new URL(config.pluginUrl);if(url.protocol==='https:'&&url.hostname==='chatgpt.com')pluginUrl=url.href;}catch{}
      const connection=news.connection();if(connection.enabled&&!authenticate.accounts.current({id:'owner',revision:connection.ownerRevision},'admin'))connection.enabled=false;
      delete connection.ownerRevision;
      const oauth=newsOAuth.status();
      return json(res,200,{...connection,enabled:oauth.enabled||connection.enabled,oauthEnabled:oauth.enabled,method:'oauth',endpoint:newsOrigin+'/api/chat/bridge/mcp',pluginUrl});
    }
    if(path==='/api/chat/news/connection/token'&&method==='POST')return json(res,201,{token:news.issue(req.user.revision)});
    if(path==='/api/chat/news/connection/token'&&method==='DELETE'){news.revoke();newsOAuth.revoke();return json(res,200,{revoked:true});}
    if(path.startsWith('/api/chat/sketches')){
      assert(req.user.id==='owner','스케치는 소유자 전용입니다.',403);
      if(path==='/api/chat/sketches/latest'&&method==='GET')return json(res,200,{job:sketches.latest()||null});
      if(path==='/api/chat/sketches'&&method==='POST'){const input=await body(req);return json(res,202,{job:await sketches.submit({ideaId:input.ideaId})});}
      const match=path.match(/^\/api\/chat\/sketches\/([a-f0-9-]{36})(?:\/(image|save|discard))?$/);
      if(match&&method==='GET'&&match[2]==='image'){const image=sketches.image(match[1]);res.writeHead(200,{'Content-Type':'image/png'});return res.end(image);}
      if(match&&method==='GET'&&!match[2]){const job=sketches.get(match[1]);assert(job,'스케치를 찾을 수 없습니다.',404);return json(res,200,{job});}
      if(match&&method==='POST'&&['save','discard'].includes(match[2]))return json(res,200,sketches.decide(match[1],match[2]==='save'));
    }
    if(path.startsWith('/api/chat/ideas')) {
      assert(req.user.id==='owner','아이디어는 소유자 전용입니다.',403);
      const item=path.match(/^\/api\/chat\/ideas\/([a-f0-9-]{36})$/);
      const photo=path.match(/^\/api\/chat\/ideas\/images\/([a-f0-9-]{36})$/);
      const upload=path.match(/^\/api\/chat\/ideas\/([a-f0-9-]{36})\/images$/);
      if(path==='/api/chat/ideas'&&method==='GET')return json(res,200,{items:ideas.list(new URL(req.url,'http://localhost').searchParams.get('q')||'')});
      if(path==='/api/chat/ideas'&&method==='POST')return json(res,201,ideas.create(await body(req)));
      if(item&&method==='GET')return json(res,200,ideas.get(item[1]));
      if(item&&method==='DELETE')return json(res,200,ideas.remove(item[1]));
      if(upload&&method==='POST')return json(res,201,ideas.addImage(upload[1],(await body(req,2900000)).image));
      if(photo&&method==='GET'){const image=ideas.image(photo[1]);assert(image,'이미지를 찾을 수 없습니다.',404);res.writeHead(200,{'Content-Type':image.mime,'Content-Disposition':'inline'});return res.end(image.bytes);}
    }
    const store = stores.get(req.user);
    if(path==='/api/chat/project-dashboard'&&method==='GET'){assert(req.user.id==='owner','프로젝트 진행판은 소유자 전용입니다.',403);return json(res,200,{...timelineInputs(library),teamTasks:readMoraeTasks()});}
    if(path==='/api/chat/today-brief/candidates'&&method==='POST') {
      assert(req.user.id==='owner','타임라인 브리핑은 소유자 전용입니다.',403);
      assert(!briefingRequest,'이미 타임라인을 확인하고 있습니다. 잠시 후 다시 시도해 주세요.',409);
      assert(active.size===0&&!maintenance.status().running,'스텔라가 다른 작업을 처리하고 있습니다. 잠시 후 다시 시도해 주세요.',409);
      const model=process.env.STELLA_MAINTENANCE_MODEL||'qwen3.8:27b';
      briefingRequest=generateCandidates({library,upstream,model,signal:AbortSignal.timeout(180000)});
      try{return json(res,200,await briefingRequest);}finally{briefingRequest=null;}
    }
    if(path === '/api/chat/notices' && method === 'GET') {assert(req.user.id==='owner','소유자 전용 공지입니다.',403);return json(res,200,{notices:store.notices()});}
    if(path === '/api/chat/library' && method === 'GET') {
      assert(req.user.id==='owner','자료실은 소유자 전용입니다.',403);
      return json(res,200,{connected:!!library,projects:library?.projects()||[],status:library?.status()||null,health:libraryHealth.latest(),maintenance:maintenance.status()});
    }
    if(path === '/api/chat/library/maintenance/retry' && method === 'POST') {
      assert(req.user.id==='owner','자료실은 소유자 전용입니다.',403);
      const status=maintenance.status(), day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
      assert(status.enabled&&!status.running&&active.size===0,'스텔라가 사용 중이거나 자료실을 사용할 수 없습니다.',409);
      assert(status.last?.day===day&&(status.last.error||status.last.failed?.length),'오늘 다시 처리할 실패 항목이 없습니다.',409);
      maintenance.run(day,{retry:true}).catch(()=>{});
      return json(res,202,{started:true});
    }
    if(path.startsWith('/api/chat/library/')) {
      const lib=ownerLibrary(req.user), query=new URL(req.url,'http://localhost').searchParams;
      if(path==='/api/chat/library/search'&&method==='GET')return json(res,200,lib.search(validProject(query.get('project')),query.get('q')||''));
      if(path==='/api/chat/library/read'&&method==='GET')return json(res,200,lib.read(validProject(query.get('project')),query.get('path'),{offset:Number(query.get('offset')||0),tail:query.get('tail')==='true',limit:12000}));
      if(path==='/api/chat/library/audit'&&method==='GET')return json(res,200,lib.audit(validProject(query.get('project'))));
      if(path==='/api/chat/library/drafts'&&method==='GET')return json(res,200,{drafts:store.drafts.list(validProject(query.get('project')))});
      if(path==='/api/chat/library/sync'&&method==='POST')return json(res,200,await lib.sync());
      const draftMatch=path.match(/^\/api\/chat\/library\/drafts\/([a-f0-9-]{36})\/(apply|discard)$/);
      if(draftMatch&&method==='POST') {
        const draft=store.drafts.get(draftMatch[1]);assert(draft,'초안을 찾을 수 없습니다.',404);validProject(draft.project);
        if(draftMatch[2]==='discard'){store.drafts.discard(draft.id);return json(res,200,{discarded:true});}
        assert(draft.state!=='discarded','폐기한 초안입니다.',409);
        if(draft.state==='applied')return json(res,200,draft.receipt);
        const receipt=lib.apply(draft);store.drafts.applied(draft.id,receipt);return json(res,200,receipt);
      }
    }
    if(path==='/api/chat/personal-brief/settings'){assert(req.user.id==='owner','생활 브리핑은 소유자 전용입니다.',403);if(method==='GET')return json(res,200,telegramAgent.personalBriefSettings());if(method==='PUT')return json(res,200,telegramAgent.configurePersonalBrief(await body(req)));}
    if(path==='/api/chat/reminders') {
      assert(req.user.id==='owner','일정 알림은 소유자 전용입니다.',403);
      if(method==='GET')return json(res,200,telegramAgent.reminderSettings());
      if(method==='PUT')return json(res,200,telegramAgent.configureReminders(await body(req)));
    }
    if (path === '/api/chat/plans' && method === 'GET') {
      const query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
      return json(res, 200, store.planner.list(query));
    }
    if(path==='/api/chat/weekly-plans'&&method==='GET'){assert(req.user.id==='owner','소유자만 반복 일정을 관리할 수 있습니다.',403);return json(res,200,{series:weeklyPlans.list()});}
    const weeklyMatch=path.match(/^\/api\/chat\/weekly-plans\/([a-f0-9-]{36})\/stop$/);
    if(weeklyMatch&&method==='POST'){assert(req.user.id==='owner','소유자만 반복 일정을 관리할 수 있습니다.',403);return json(res,200,{stopped:weeklyPlans.stop(weeklyMatch[1])});}
    if (path === '/api/chat/plans' && method === 'POST') {
      const input = await body(req);
      return json(res, 201, store.planner.mutate('create', input.plan, { operationId: `manual:${input.requestId || randomUUID()}` }));
    }
    const planReminder=path.match(/^\/api\/chat\/plans\/([a-f0-9-]{36})\/reminder$/);
    if(planReminder){assert(req.user.id==='owner','일정 알림은 소유자 전용입니다.',403);if(method==='GET')return json(res,200,telegramAgent.reminderTools.getOverride(planReminder[1]));if(method==='PUT'){const input=await body(req);return json(res,200,telegramAgent.reminderTools.setOverride({id:planReminder[1],revision:input.revision,minutes:input.minutes}));}}
    const planMatch = path.match(/^\/api\/chat\/plans\/([a-f0-9-]{36})$/);
    if (planMatch && method === 'PATCH') {
      const input = await body(req);
      return json(res, 200, store.planner.mutate('update', { id:planMatch[1], revision:input.revision, changes:input.changes }, { operationId: `manual:${input.requestId || randomUUID()}` }));
    }
    if (path === '/api/chat/tts/audio' && method === 'POST') return await sendSpeech(req, res, { tts, source: resolveChatSpeechSource(store, await body(req)), accounts: authenticate.accounts, permission: 'chat' });
    if (path === '/api/chat/threads') {
      if (method === 'GET') return json(res, 200, { threads: store.list() });
      if (method === 'POST') {
        const input = await body(req);
        assert(typeof input.model === 'string' && input.model.length > 0 && input.model.length <= 160, '모델을 선택하세요.');
        const project=input.project==null?null:(ownerLibrary(req.user),validProject(input.project));
        return json(res, 201, { thread: store.create(stellaModel,project) });
      }
    }
    const match = path.match(/^\/api\/chat\/threads\/([a-f0-9-]{36})(\/messages)?$/);
    if (match) {
      const id = match[1], thread = store.thread(id), activeKey = `${req.user.id}:${id}`;
      assert(thread, '대화를 찾을 수 없습니다.', 404);
      if (!match[2] && method === 'GET') return json(res, 200, { thread, messages: store.messages(id), busy: active.has(activeKey) });
      if (!match[2] && method === 'DELETE') {
        assert(!active.has(activeKey), '답변을 중지한 뒤 삭제해 주세요.', 409);
        store.remove(id); return json(res, 200, { deleted: true });
      }
      if (match[2] && method === 'POST') return await send(req, res, id, await body(req), store, req.user);
    }
    sendError(req, res, 404, '요청한 경로를 찾을 수 없습니다.');
  } catch (error) {
    sendError(req, res, error.status || 500, error.status ? error.message : undefined);
  }
});
server.requestTimeout = 30000; server.headersTimeout = 10000;
server.listen(port, host, () => console.log(`Starlight Chat is running at http://${host}:${server.address().port}`));
let closing = false;
function shutdown() {
  if (closing) return; closing = true;
  libraryHealth.close(); maintenance.close(); sketches.close(); insightRunner.close(); insightScheduler.close(); newsRunner.close();
  for (const controller of active.values()) controller.abort();
  const closed = Promise.resolve(tts.close()).catch(() => {});
  server.close(() => { closed.finally(() => { stores.close(); insights.close(); authenticate.accounts.close(); process.exit(0); }); });
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 5000).unref();
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

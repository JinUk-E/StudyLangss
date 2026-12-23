import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { runChatAgent } from './chat-agent.mjs';
import { NIJIKA_PERSONA } from '../content/nijika-persona.mjs';
import { telegramNewsReply } from './telegram-news.mjs';
import { createScheduleReview } from './schedule-review.mjs';
import { createScheduleReminders } from './schedule-reminders.mjs';
import { createPersonalBrief } from './personal-brief.mjs';
import { createInsightTelegram } from './insight-telegram.mjs';

const WEBHOOK_UPDATES = ['message', 'callback_query'];

/** Informational notices (news, automatic insight stops) wait for the morning briefing. false, or no briefing DB: they go out at once as before. */
const MORNING_DIGEST = true;
const BOT = 'Bochi_j_bot', MODEL = 'qwen3.8:27b';
const digest = s => createHash('sha256').update(s).digest('hex');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));

export function createTelegramAgent({ directory, keychain, upstream, planner, reminderDb = null, reminderOptions = {}, ideas = null, getSketches = () => null, news = null, collectSchedule = null, reviewOptions = {}, acquire = () => () => {}, insights = null, newsOptions = {}, api = telegramApi, download = telegramDownload }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const statePath = join(directory, 'connection.json');
  let state = {};
  try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const save = () => { const temp = statePath + '.tmp'; writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, statePath); };
  const db = new DatabaseSync(join(directory, 'agent.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS inbox(updateId INTEGER PRIMARY KEY, chatId TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule_review_updates(updateId INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS sketch_review_updates(updateId INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS insight_trigger_updates(updateId INTEGER PRIMARY KEY);
    UPDATE inbox SET status='queued' WHERE status='processing';`);
  let running = false;
  async function call(method, payload = {}) { return await api(await keychain.read(), method, payload); }
  const review = collectSchedule ? createScheduleReview({db,planner,collect:collectSchedule,isPaired:()=>Boolean(state.userId),allowSource:source=>!source.startsWith('AI-Team '),send:text=>call('sendMessage',{chat_id:state.userId,text}),now:reviewOptions.now,auto:reviewOptions.auto}) : null;
  const reminders=reminderDb ? createScheduleReminders({db:reminderDb,planner,isPaired:()=>Boolean(state.userId),now:reminderOptions.now,auto:reminderOptions.auto,send:{async prepare(){const token=await keychain.read();const target=state.userId;return async text=>{if(!target||state.userId!==target)throw new Error('pairing changed');await api(token,'sendMessage',{chat_id:target,text});};}}}) : null;
  const personalBrief=reminderDb ? createPersonalBrief({db,planner,isPaired:()=>Boolean(state.userId),auto:reminderOptions.auto,adminUrl:insights?.origin?`${insights.origin}/chat/insights/`:null,send:{async prepare(){const token=await keychain.read(),target=state.userId;return async text=>{if(!target||state.userId!==target)throw new Error('pairing changed');await api(token,'sendMessage',{chat_id:target,text});};}}}) : null;
  const queue = MORNING_DIGEST && personalBrief ? personalBrief.queue : null;
  const insight = insights ? createInsightTelegram({ store: insights.store, submitter: insights.submitter, origin: insights.origin, state: () => state, call, queue }) : null;
  if (insight) {
    insights.store.recoverSending();
    const insightTimer = setInterval(() => insight.tick().catch(() => {}), 5000); insightTimer.unref();
  }
  let notifying = false;
  async function sendNewsNotifications() {
    if (notifying || !state.userId || !news?.nextTelegramNotification) return;
    notifying = true;
    try {
      while (state.userId) {
        const entry = news.nextTelegramNotification();
        if (!entry) break;
        let token; try { token=await keychain.read(); } catch { break; }
        const userId=state.userId;
        const topic=news.topics().find(t=>t.id===entry.topic)?.name || '별빛공방 소식';
        const url=`https://starlightforge.duckdns.org/chat/news/?topic=${encodeURIComponent(entry.topic)}&report=${encodeURIComponent(entry.reportId)}`;
        const quiet=entry.origin==='stella'&&new Date((newsOptions.now?.()??new Date()).getTime()+9*3600000).getUTCHours()<7;   // an early automatic report arrives silently
        if (queue) {   // stack first: if it throws the row stays 'queued' and the next tick retries (INSERT OR IGNORE keeps it single)
          const title=entry.title.length>80?`${entry.title.slice(0,79)}…`:entry.title;
          try { queue('news',`news:${entry.reportId}`,`• [${topic}] ${title} (기준일 ${entry.reportDate})\n  ${url}`); } catch { break; }
          if (!news.claimTelegramNotification(entry.reportId)) break;
          news.finishTelegramNotification(entry.reportId,true); continue;
        }
        if (!news.claimTelegramNotification(entry.reportId)) break;
        try { await api(token,'sendMessage',{chat_id:userId,...(quiet?{disable_notification:true}:{}),text:`새 소식이 도착했어요!\n\n[${topic}] ${entry.title}\n기준일 ${entry.reportDate}\n${url}`}); news.finishTelegramNotification(entry.reportId,true); }
        catch { news.finishTelegramNotification(entry.reportId,false); }
      }
    } catch { /* A later polling cycle can retry items not yet claimed. */ }
    finally { notifying=false; }
  }
  if (news?.recoverTelegramNotifications) {
    news.recoverTelegramNotifications();
    setImmediate(() => sendNewsNotifications());
    const timer=setInterval(() => sendNewsNotifications(),5000); timer.unref();
  }
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (true) {
        const item = db.prepare("SELECT * FROM inbox WHERE status='queued' ORDER BY updateId LIMIT 1").get();
        if (!item) break;
        if (item.chatId !== state.userId) { db.prepare("UPDATE inbox SET status='discarded' WHERE updateId=?").run(item.updateId); continue; }
        const release = acquire();
        if (!release) { setTimeout(() => drain(), 5000).unref(); break; }
        db.prepare("UPDATE inbox SET status='processing' WHERE updateId=?").run(item.updateId);
        let typingBusy = false;
        const indicateTyping = async () => {
          if (typingBusy || item.chatId !== state.userId) return;
          typingBusy = true;
          try { await call('sendChatAction', { chat_id:item.chatId, action:'typing' }); } catch {}
          finally { typingBusy = false; }
        };
        void indicateTyping();
        const typingTimer = setInterval(indicateTyping, 4000); typingTimer.unref();
        let stage = 'prepare';
        try {
          const history = db.prepare('SELECT role,content FROM history ORDER BY id DESC LIMIT 16').all().reverse();
          const signal = AbortSignal.timeout(300000);
          const checkAccess = () => { if (item.chatId !== state.userId) throw new Error('Telegram pairing changed'); };
          let answer = telegramNewsReply(item.content, news);
          if (!answer) {
            stage = 'model';
            const capabilities = await upstream.capabilities(MODEL, signal);
            answer = await runChatAgent({ upstream, model: MODEL, messages: [{ role: 'system', content: NIJIKA_PERSONA }, ...history, { role:'user', content:item.content }], planner, ideas, sketches:getSketches(), careerCandidates:collectSchedule, reminderStatus:reminders?.settings()||null, reminders, assistantId: 'telegram:'+item.updateId+':'+randomUUID(), signal, capabilities, emit:()=>{}, checkAccess });
          }
          checkAccess();
          db.prepare('INSERT INTO history(role,content) VALUES (?,?)').run('user', item.content);
          db.prepare('INSERT INTO history(role,content) VALUES (?,?)').run('assistant', answer);
          // Never auto-repeat an already generated message after a network timeout.
          db.prepare("UPDATE inbox SET status='sending' WHERE updateId=?").run(item.updateId);
          stage = 'send';
          await call('sendMessage', { chat_id: item.chatId, text: answer.slice(0, 4000) });
          db.prepare("UPDATE inbox SET status='done' WHERE updateId=?").run(item.updateId);
        } catch (error) {
          const category = error?.name === 'TimeoutError' ? 'timeout' : error?.message === '모델이 빈 답변을 반환했습니다. 다시 시도해 주세요.' ? 'empty_response' : error?.message === '작업 처리 한도에 도달했습니다. 이미 저장된 내용은 작업 카드와 일정·할 일에서 확인해 주세요.' ? 'round_limit' : 'other';
          console.error(`[nijika] stage=${stage} category=${category}`);
          db.prepare("UPDATE inbox SET status='failed' WHERE updateId=?").run(item.updateId);
          if (item.chatId === state.userId) try { await call('sendMessage', { chat_id:item.chatId, text:'요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.' }); } catch {}
        } finally { clearInterval(typingTimer); release(); }
      }
    } finally { running = false; }
  }
  setImmediate(() => drain());
  return {
    async sendSketchPreview(image,title) {
      if(!state.userId)throw Error('텔레그램 연결이 필요합니다.');const target=state.userId,token=await keychain.read();if(!target||state.userId!==target)throw Error('연결이 변경되었습니다.');
      await telegramPhoto(token,target,image,`유화가 스케치를 그렸어요!\n${title}\n\n마음에 들면 “스케치 저장”, 보관하지 않으려면 “스케치 버려”라고 답해 주세요.`);
    },
    notifyNews: sendNewsNotifications,
    /** The automatic news raises one event: a topic failed three times in a row. Empty days and single failures stay on the news screen. */
    async notifyNewsAuto(event) {
      if (event?.kind !== 'failure_streak' || !state.userId) return;
      if (queue) { try { queue('news', `news-streak:${event.topicId}:${new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)}`, `• 소식 주제 «${String(event.name).slice(0, 50)}» 확인이 3번 연속 실패했어요.`); } catch { /* the news screen shows the failures */ } return; }
      try { await call('sendMessage', { chat_id: state.userId, text: `소식 주제 «${String(event.name).slice(0, 50)}» 확인이 3번 연속 실패했어요. 소식 화면에서 확인해 주세요.` }); } catch { /* the news screen shows the failures */ }
    },
    notifyInsight: event => insight?.notifyJob(event),
    notifyInsightSchedule: event => insight?.notifySchedule(event),
    sendInsightApprovals: () => insight?.tick(),
    reminderTools: reminders,
    reminderSettings: () => reminders?.settings(),
    configureReminders: value => reminders?.configure(value),
    checkReminders: () => reminders?.tick(),
    reviewSchedules: () => review?.tick(),
    checkPersonalBrief: () => personalBrief?.tick(),
    personalBriefSettings: () => personalBrief?.settings(),
    configurePersonalBrief: input => personalBrief?.configure(input),
    status: () => ({ webhookConfigured:Boolean(state.webhookSecret), paired:Boolean(state.userId), bot:BOT, model:MODEL, notifications:news?.telegramNotificationStatus?.() || {queued:0,unknown:0} }),
    async connect(origin) {
      const me = await call('getMe');
      if (!me.is_bot || me.username?.toLowerCase() !== BOT.toLowerCase()) throw new Error('저장한 토큰이 지정된 봇과 일치하지 않습니다.');
      const code = randomBytes(6).toString('hex');
      const old = { ...state };
      state = { ...state, webhookSecret: state.webhookSecret || randomBytes(32).toString('hex'), pairingHash:digest(code), pairingExpires:Date.now()+10*60*1000 };
      save();
      try { await call('setWebhook', { url: `${origin}/api/chat/telegram/webhook`, secret_token:state.webhookSecret, allowed_updates:WEBHOOK_UPDATES, max_connections:1 }); }
      catch (error) { state = old; save(); throw error; }
      return { code, bot: BOT, expiresInSeconds:600 };
    },
    /** Add callback_query to the webhook without touching URL, secret, pairing or pending updates. Called only on the owner's request. */
    async syncWebhook(origin) {
      if (!state.webhookSecret) throw new Error('웹훅이 아직 연결되지 않았습니다.');
      const info = await call('getWebhookInfo');
      if (info?.url && WEBHOOK_UPDATES.every(kind => info.allowed_updates?.includes(kind))) return { changed: false };
      await call('setWebhook', { url: info?.url || `${origin}/api/chat/telegram/webhook`, secret_token: state.webhookSecret, allowed_updates: WEBHOOK_UPDATES, max_connections: 1 });
      return { changed: true };
    },
    async update(secret, data) {
      if (!state.webhookSecret || !equal(secret, state.webhookSecret)) return false;
      if (data?.callback_query) { if (insight) try { await insight.callback(data); } catch { /* a bad button press never breaks the webhook */ } return true; }
      const m=data?.message, from=m?.from, chat=m?.chat;
      if (!Number.isSafeInteger(data?.update_id) || !from || from.is_bot || chat?.type !== 'private' || !Number.isSafeInteger(from.id) || !Number.isSafeInteger(chat.id) || from.id !== chat.id) return true;
      const userId=String(from.id), text=typeof m.text==='string'?m.text.trim():'';
      const match=/^\/start(?:@\w+)?\s+([a-f0-9]{12})$/i.exec(text);
      if (match && state.pairingHash && Date.now() < state.pairingExpires && equal(digest(match[1].toLowerCase()), state.pairingHash)) {
        if (state.userId && state.userId !== userId) db.exec('DELETE FROM history');
        state.userId=userId; state.pairedAfter=data.update_id; delete state.pairingHash; delete state.pairingExpires; save();
        try { await call('sendMessage', { chat_id:chat.id, text:'별빛공방과 연결됐어요. 이제 여기에서 편하게 이야기해 주세요.' }); } catch {}
        return true;
      }
      if (!state.userId || state.userId !== userId || data.update_id <= (state.pairedAfter ?? -1)) return true;
      if (ideas && Array.isArray(m.photo) && /^\/(?:idea|아이디어)(?:@\w+)?(?:\s|$)/i.test(m.caption||'')) {
        const description=m.caption.replace(/^\/(?:idea|아이디어)(?:@\w+)?\s*/i,'').trim();
        if(!description || description.length>1024) { try {await call('sendMessage',{chat_id:userId,text:'사진 설명에 /아이디어 다음으로 아이디어 내용을 적어 주세요.'});} catch {} return true; }
        try {
          const photo=m.photo.at(-1);if(!photo || typeof photo.file_id!=='string' || photo.file_id.length>512 || (photo.file_size && photo.file_size>2097152)) throw Error('invalid image');
          const file=await call('getFile',{file_id:photo.file_id});
          if (state.userId!==userId) return true;
          const image=await download(await keychain.read(),file);
          if (state.userId!==userId) return true;
          const title=description.split('\n')[0].slice(0,160);
          const result=ideas.importImage('telegram:'+data.update_id,{title,content:description,project:''},image);
          if(!result.duplicate)try {await call('sendMessage',{chat_id:userId,text:`아이디어와 사진을 보관했어요: ${title}\n별빛공방의 아이디어 보관함에서 확인할 수 있어요.`});} catch {}
        } catch { if(state.userId===userId)try {await call('sendMessage',{chat_id:userId,text:'사진을 저장하지 못했어요. 2MB 이하의 사진을 /아이디어 설명과 함께 다시 보내 주세요.'});}catch{} }
        return true;
      }
      if (!text || text.length > 12000 || text.startsWith('/start')) return true;
      if(db.prepare('SELECT 1 FROM sketch_review_updates WHERE updateId=?').get(data.update_id))return true;
      const sketch=getSketches()?.latest();
      const saveSketch=/^스케치\s*(?:저장|저장해|저장해줘|저장할게)[.! ]*$/.test(text);
      const discardSketch=/^스케치\s*(?:버려|버릴게|폐기|취소)[.! ]*$/.test(text);
      if(sketch&&['ready','notified'].includes(sketch.state)&&(saveSketch||discardSketch)){
        db.prepare('INSERT OR IGNORE INTO sketch_review_updates VALUES (?)').run(data.update_id);
        try{getSketches().decide(sketch.id,saveSketch);await call('sendMessage',{chat_id:userId,text:saveSketch?'좋아요! 아이디어 보관함에 스케치를 저장했어요.':'알겠어요. 이번 스케치는 보관하지 않을게요.'});}catch{try{await call('sendMessage',{chat_id:userId,text:'스케치를 처리하지 못했어요. 별빛공방에서 확인해 주세요.'});}catch{}}
        return true;
      }
      if(insight&&/^인사이트\s/.test(text)) {
        if(db.prepare('SELECT 1 FROM insight_trigger_updates WHERE updateId=?').get(data.update_id))return true;
        const reply=insight.command(text,data.update_id);
        if(reply!==null){db.prepare('INSERT OR IGNORE INTO insight_trigger_updates VALUES (?)').run(data.update_id);if(reply)try{await call('sendMessage',{chat_id:userId,text:reply});}catch{}return true;}
      }
      if(db.prepare('SELECT 1 FROM schedule_review_updates WHERE updateId=?').get(data.update_id))return true;
      if(db.prepare('SELECT 1 FROM inbox WHERE updateId=?').get(data.update_id))return true;
      if(review?.isReply(text,m.date)) {
        const inserted=db.prepare('INSERT OR IGNORE INTO schedule_review_updates VALUES (?)').run(data.update_id);
        if(inserted.changes)try {await review.reply(text);}catch {try{await call('sendMessage',{chat_id:userId,text:'일정 후보를 처리하지 못했어요. 별빛공방 일정장을 확인해 주세요.'});}catch{}}
        return true;
      }
      const accepted=db.prepare("INSERT OR IGNORE INTO inbox(updateId,chatId,content,status) VALUES (?,?,?,'queued')").run(data.update_id,userId,text);
      if (accepted.changes) setImmediate(() => drain());
      return true;
    }
  };
}

async function telegramApi(token, method, payload) {
  if (!/^[0-9]{5,20}:[A-Za-z0-9_-]{20,200}$/.test(token)) throw new Error('텔레그램 토큰을 확인해 주세요.');
  let response, result;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload), redirect:'error', signal:AbortSignal.timeout(15000) });
    result=await response.json();
  } catch { throw new Error('텔레그램 서버에 연결하지 못했습니다.'); }
  if (!response.ok || !result.ok) throw new Error('텔레그램 요청이 실패했습니다. 토큰과 연결 설정을 확인해 주세요.');
  return result.result;
}

async function telegramDownload(token,file) {
  if (!/^[0-9]{5,20}:[A-Za-z0-9_-]{20,200}$/.test(token) || typeof file?.file_path!=='string' || !/^[A-Za-z0-9_\/-]+\.jpg$/.test(file.file_path) || file.file_path.split('/').includes('..') || (file.file_size && file.file_size>2097152)) throw Error('invalid file');
  const response=await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`,{redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok || Number(response.headers.get('content-length')||0)>2097152 || !response.body) throw Error('download failed');
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>2097152)throw Error('file too large');chunks.push(chunk);}
  const bytes=Buffer.concat(chunks);return 'data:image/jpeg;base64,'+bytes.toString('base64');
}

async function telegramPhoto(token,chatId,image,caption) {
 if(!/^[0-9]{5,20}:[A-Za-z0-9_-]{20,200}$/.test(token)||!/^\d{1,20}$/.test(chatId))throw Error('연결 정보를 확인해 주세요.');
 const form=new FormData();form.set('chat_id',chatId);form.set('caption',caption);form.set('photo',new Blob([image],{type:'image/png'}),'sketch.png');
 let response,result;try{response=await fetch(`https://api.telegram.org/bot${token}/sendPhoto`,{method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(20000)});result=await response.json();}catch{throw Error('텔레그램 전송 결과를 확인하지 못했어요.');}if(!response.ok||!result.ok)throw Error('텔레그램 전송에 실패했어요.');
}

import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { assert } from './validation.mjs';
import { TIME_PATTERN } from './insight/schedule.mjs';
import { LIMITS } from './stella-research/limits.mjs';

/** Built-in topics are code constants; `query` and `sourceUrls` are the default search sentence and official sources of the automatic news (docs/stella-news/spec.md §2). `jobs` is not collected automatically. */
export const NEWS_TOPICS=Object.freeze([
  Object.freeze({id:'jpop',name:'J-POP 공연 알림',description:'공연 소식과 예매 일정을 모아 봐요.',query:'한국 내한·일본 공연 소식과 예매 일정. 결속밴드(結束バンド), 녹황색사회(緑黄色社会), Aimer(에이머), YOASOBI(요아소비), LiSA(리사) 위주',sourceUrls:Object.freeze([])}),
  Object.freeze({id:'twins',name:'LG 트윈스 소식',description:'경기와 구단 소식을 한곳에서 확인해요.',query:'LG 트윈스 구단 소식(경기 결과·이적·부상·일정)',sourceUrls:Object.freeze([])}),
  Object.freeze({id:'milan',name:'AC 밀란 소식',description:'로쏘네리의 경기와 구단 소식을 모아 봐요.',query:'AC 밀란 구단 소식(경기·이적·부상)',sourceUrls:Object.freeze([])}),
  Object.freeze({id:'jobs',name:'주간 채용 소식',description:'Unity/C# 채용 공고와 지원 우선순위를 모아 봐요.',query:'',sourceUrls:Object.freeze([])})
]);
export const NEWS_AUTO_EXCLUDED=Object.freeze(['jobs']);
const ALL_DAYS='[0,1,2,3,4,5,6]',KST=9*3600000,DAY=86400000;
const kstDate=now=>new Date(now.getTime()+KST).toISOString().slice(0,10);
const addDays=(date,n)=>new Date(Date.parse(date+'T00:00:00Z')+n*DAY).toISOString().slice(0,10);
const hash=value=>createHash('sha256').update(value).digest('hex');
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
export function validateNews(input,topics=NEWS_TOPICS) {
  assert(object(input),'리포트 객체가 필요합니다.');
  assert(Object.keys(input).every(k=>['topic','deliveryId','title','body','reportDate','sources'].includes(k)),'지원하지 않는 리포트 항목입니다.');
  assert(topics.some(t=>t.id===input.topic),'소식 종류를 선택하세요.');
  assert(typeof input.deliveryId==='string'&&/^[A-Za-z0-9._:-]{8,160}$/.test(input.deliveryId),'전달 ID는 영문·숫자·._:-로 8~160자여야 합니다.');
  assert(typeof input.title==='string'&&input.title.trim()&&input.title.length<=160&&!/[\x00-\x1f]/.test(input.title),'제목은 한 줄, 160자 이내여야 합니다.');
  assert(typeof input.body==='string'&&input.body.trim()&&input.body.length<=18000&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(input.body),'본문은 1~18,000자로 작성하세요.');
  assert(typeof input.reportDate==='string'&&/^20\d\d-\d{2}-\d{2}$/.test(input.reportDate)&&Number.isFinite(Date.parse(input.reportDate))&&new Date(input.reportDate).toISOString().slice(0,10)===input.reportDate,'리포트 기준일을 YYYY-MM-DD로 입력하세요.');
  assert(Array.isArray(input.sources)&&input.sources.length>=1&&input.sources.length<=20,'확인한 출처를 1~20개 포함하세요.');
  const sources=input.sources.map(s=>{
    assert(object(s)&&Object.keys(s).every(k=>['title','url'].includes(k))&&typeof s.title==='string'&&s.title.trim()&&s.title.length<=250&&typeof s.url==='string'&&s.url.length<=2000,'출처 제목과 URL을 확인하세요.');
    let url;try{url=new URL(s.url);}catch{assert(false,'출처 URL을 확인하세요.');}
    assert(url.protocol==='https:'&&!url.username&&!url.password&&!url.hash&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname),'출처는 자격 증명이 없는 HTTPS URL이어야 합니다.');
    return {title:s.title.trim(),url:url.href};
  });
  return {topic:input.topic,deliveryId:input.deliveryId,title:input.title.trim(),body:input.body.trim(),reportDate:input.reportDate,sources};
}
export function createNewsStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS news_reports (id TEXT PRIMARY KEY, topic TEXT NOT NULL, deliveryId TEXT NOT NULL, digest TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, reportDate TEXT NOT NULL, sources TEXT NOT NULL, receivedAt TEXT NOT NULL, origin TEXT NOT NULL, UNIQUE(topic,deliveryId));
    CREATE INDEX IF NOT EXISTS news_topic_date ON news_reports(topic,reportDate DESC,receivedAt DESC);
    CREATE TABLE IF NOT EXISTS news_bridge (singleton INTEGER PRIMARY KEY CHECK(singleton=1), digest TEXT NOT NULL, ownerRevision INTEGER NOT NULL, createdAt TEXT NOT NULL, lastUsedAt TEXT);
    CREATE TABLE IF NOT EXISTS news_telegram_notifications (reportId TEXT PRIMARY KEY REFERENCES news_reports(id) ON DELETE CASCADE, status TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS news_topics (id TEXT PRIMARY KEY, name TEXT NOT NULL, normalizedName TEXT UNIQUE NOT NULL, query TEXT NOT NULL, sourceUrls TEXT NOT NULL, theme TEXT NOT NULL, autoCollect INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, requestId TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS news_auto_settings (singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL DEFAULT 0, time TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS news_auto (topicId TEXT PRIMARY KEY, enabled INTEGER NOT NULL, days TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS news_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, topicId TEXT NOT NULL, slot TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, reportId TEXT, fresh INTEGER NOT NULL DEFAULT 0, startedAt TEXT NOT NULL, finishedAt TEXT, attempts INTEGER NOT NULL DEFAULT 1, UNIQUE(topicId,slot));`);
  db.prepare('INSERT OR IGNORE INTO news_auto_settings (singleton,enabled,time) VALUES (1,0,?)').run(LIMITS.news.defaultTime);
  /** First planting only (INSERT OR IGNORE): registered topics keep their autoCollect, the built-in three follow the global switch, jobs stays off. */
  const seedAuto=()=>{const put=db.prepare('INSERT OR IGNORE INTO news_auto (topicId,enabled,days) VALUES (?,?,?)');for(const t of NEWS_TOPICS)put.run(t.id,NEWS_AUTO_EXCLUDED.includes(t.id)?0:1,ALL_DAYS);for(const t of db.prepare('SELECT id,autoCollect FROM news_topics').all())put.run(t.id,t.autoCollect?1:0,ALL_DAYS);};
  seedAuto();
  const autoEnabled=()=>new Map(db.prepare('SELECT topicId,enabled FROM news_auto').all().map(r=>[r.topicId,!!r.enabled]));
  const topicRow=row=>({...row,sourceUrls:JSON.parse(row.sourceUrls),autoCollect:!!row.autoCollect,custom:true,description:row.query});
  const topics=()=>{const auto=autoEnabled();return [...NEWS_TOPICS.map(t=>({...t,sourceUrls:[...t.sourceUrls],custom:false,autoCollect:auto.get(t.id)??false})),...db.prepare('SELECT id,name,query,sourceUrls,theme,autoCollect,revision,createdAt FROM news_topics ORDER BY createdAt,id').all().map(r=>{const t=topicRow(r);return {...t,autoCollect:auto.get(t.id)??t.autoCollect};})];};
  const normalized=value=>value.normalize('NFKC').trim().toLowerCase();
  function validateTopic(input){
    assert(object(input)&&Object.keys(input).every(k=>['name','query','sourceUrls','theme','autoCollect','requestId','revision'].includes(k)),'관심 주제 항목을 확인하세요.');
    for(const [key,max,label] of [['name',50,'주제 이름'],['query',500,'받고 싶은 소식']])assert(typeof input[key]==='string'&&input[key].trim()&&input[key].length<=max&&!/[\x00-\x1f]/.test(input[key]),`${label}을 ${max}자 이내로 입력하세요.`);
    assert(['violet','rose','green','red','blue'].includes(input.theme),'카드 색상을 선택하세요.');
    assert(typeof input.autoCollect==='boolean','자동 소식 받기 설정을 확인하세요.');
    assert(Array.isArray(input.sourceUrls)&&input.sourceUrls.length<=5,'공식 출처는 최대 5개까지 등록할 수 있습니다.');
    const sourceUrls=input.sourceUrls.map(value=>{
      assert(typeof value==='string'&&value.length<=2000,'출처 주소를 확인하세요.');let url;
      try{url=new URL(value);}catch{assert(false,'출처는 HTTPS 주소로 입력하세요.');}
      assert(url.protocol==='https:'&&!url.username&&!url.password&&!url.hash&&!url.port&&!url.hostname.startsWith('[')&&url.hostname.includes('.')&&!/^[\d.]+$/.test(url.hostname)&&!url.hostname.endsWith('.local')&&!url.hostname.endsWith('.localhost'),'출처는 공개된 공식 사이트의 HTTPS 주소로 입력하세요.');
      return url.href;
    });
    return {name:input.name.trim(),query:input.query.trim(),sourceUrls:[...new Set(sourceUrls)],theme:input.theme,autoCollect:input.autoCollect};
  }
  const unpack=row=>row?{...row,sources:JSON.parse(row.sources)}:null;
  const get=id=>unpack(db.prepare('SELECT id,topic,title,body,reportDate,sources,receivedAt,origin FROM news_reports WHERE id=?').get(id));
  return {
    get,
    topics,
    addTopic(input){
      const value=validateTopic(input);assert(typeof input.requestId==='string'&&/^[a-f0-9-]{36}$/.test(input.requestId),'저장 요청을 다시 시작하세요.');
      const digest=hash(JSON.stringify(value)),old=db.prepare('SELECT id,digest FROM news_topics WHERE requestId=?').get(input.requestId);
      if(old){assert(old.digest===digest,'같은 요청의 내용이 변경되었습니다. 다시 저장하세요.',409);return {topic:topics().find(t=>t.id===old.id),duplicate:true};}
      assert(topics().length<24,'관심 주제는 최대 24개까지 등록할 수 있습니다.',409);
      assert(!topics().some(t=>normalized(t.name)===normalized(value.name)),'같은 이름의 관심 주제가 있습니다.',409);
      const id='custom-'+randomUUID();db.prepare('INSERT INTO news_topics (id,name,normalizedName,query,sourceUrls,theme,autoCollect,requestId,digest,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,value.name,normalized(value.name),value.query,JSON.stringify(value.sourceUrls),value.theme,Number(value.autoCollect),input.requestId,digest,new Date().toISOString());
      seedAuto();
      return {topic:topics().find(t=>t.id===id),duplicate:false};
    },
    updateTopic(id,input){
      assert(topics().some(t=>t.custom&&t.id===id),'직접 등록한 주제를 선택하세요.',404);const value=validateTopic(input);
      assert(Number.isSafeInteger(input.revision)&&input.revision>0,'주제를 새로 불러온 뒤 수정하세요.');
      assert(!topics().some(t=>t.id!==id&&normalized(t.name)===normalized(value.name)),'같은 이름의 관심 주제가 있습니다.',409);
      const result=db.prepare('UPDATE news_topics SET name=?,normalizedName=?,query=?,sourceUrls=?,theme=?,autoCollect=?,revision=revision+1 WHERE id=? AND revision=?').run(value.name,normalized(value.name),value.query,JSON.stringify(value.sourceUrls),value.theme,Number(value.autoCollect),id,input.revision);
      assert(result.changes===1,'다른 화면에서 수정된 주제입니다. 새로 불러온 뒤 수정하세요.',409);
      db.prepare('INSERT INTO news_auto (topicId,enabled,days) VALUES (?,?,?) ON CONFLICT(topicId) DO UPDATE SET enabled=excluded.enabled').run(id,Number(value.autoCollect),ALL_DAYS);return {topic:topics().find(t=>t.id===id)};
    },
    /** Automatic news (docs/stella-news/spec.md). */
    autoSettings(){const r=db.prepare('SELECT enabled,time FROM news_auto_settings WHERE singleton=1').get();return {enabled:!!r.enabled,time:r.time};},
    setAutoSettings(input){
      assert(object(input)&&Object.keys(input).every(k=>['enabled','time'].includes(k)),'자동 소식 설정을 확인하세요.');
      const now=this.autoSettings(),enabled=input.enabled??now.enabled,time=input.time??now.time;
      assert(typeof enabled==='boolean','전체 스위치 값을 확인하세요.');assert(typeof time==='string'&&TIME_PATTERN.test(time),'시각은 HH:MM 형식으로 입력하세요.');
      db.prepare('UPDATE news_auto_settings SET enabled=?,time=? WHERE singleton=1').run(Number(enabled),time);return {enabled,time};
    },
    /** Every topic in screen order with its automatic-news switch, weekdays and search material. `enabled` is the topic's own switch; the global one is autoSettings(). */
    autoTargets(){
      const days=new Map(db.prepare('SELECT topicId,days FROM news_auto').all().map(r=>[r.topicId,JSON.parse(r.days)]));
      return topics().map(t=>({id:t.id,name:t.name,query:t.query,sourceUrls:t.sourceUrls,custom:t.custom,enabled:t.autoCollect&&!NEWS_AUTO_EXCLUDED.includes(t.id),excluded:NEWS_AUTO_EXCLUDED.includes(t.id),days:days.get(t.id)||JSON.parse(ALL_DAYS)}));
    },
    setAutoTopic(id,input){
      assert(topics().some(t=>t.id===id),'소식 주제를 선택하세요.',404);
      assert(object(input)&&Object.keys(input).every(k=>['enabled','days'].includes(k)),'주제 설정을 확인하세요.');
      const old=this.autoTargets().find(t=>t.id===id),enabled=input.enabled??old.enabled,days=input.days??old.days;
      assert(typeof enabled==='boolean','켜기 값을 확인하세요.');
      assert(!(enabled&&NEWS_AUTO_EXCLUDED.includes(id)),'이 주제는 자동 소식에서 제외돼요.');
      assert(Array.isArray(days)&&days.length>=1&&days.length<=7&&days.every(d=>Number.isInteger(d)&&d>=0&&d<=6)&&new Set(days).size===days.length,'요일을 하나 이상 고르세요.');
      db.prepare('INSERT INTO news_auto (topicId,enabled,days) VALUES (?,?,?) ON CONFLICT(topicId) DO UPDATE SET enabled=excluded.enabled,days=excluded.days').run(id,Number(enabled),JSON.stringify([...days].sort()));
      db.prepare('UPDATE news_topics SET autoCollect=?,revision=revision+1 WHERE id=?').run(Number(enabled),id);
      return this.autoTargets().find(t=>t.id===id);
    },
    /** What the automatic run needs to know about a topic's earlier reports: the base date, the sources of the last 60 days and the last five titles. */
    history(topic,now=new Date()){
      const today=kstDate(now),latest=db.prepare('SELECT MAX(reportDate) AS d FROM news_reports WHERE topic=?').get(topic).d;
      const urls=db.prepare('SELECT sources FROM news_reports WHERE topic=? AND reportDate>=?').all(topic,addDays(today,-LIMITS.news.pastDays)).flatMap(r=>JSON.parse(r.sources).map(s=>s.url));
      const titles=db.prepare('SELECT title FROM news_reports WHERE topic=? ORDER BY reportDate DESC,receivedAt DESC LIMIT ?').all(topic,LIMITS.news.titles).map(r=>r.title);
      return {since:latest||addDays(today,-LIMITS.news.sinceDays),hasReports:!!latest,urls,titles};
    },
    beginRun({topicId,slot,now}){
      try{const r=db.prepare("INSERT INTO news_runs (topicId,slot,state,startedAt) VALUES (?,?,'running',?)").run(topicId,slot,now.toISOString());return Number(r.lastInsertRowid);}
      catch(e){if(/UNIQUE/i.test(e.message))return null;throw e;}
    },
    reopenRun(id,now){return db.prepare("UPDATE news_runs SET state='running',reason=NULL,reportId=NULL,fresh=0,startedAt=?,finishedAt=NULL,attempts=attempts+1 WHERE id=? AND state='failed'").run(now.toISOString(),id).changes===1;},
    finishRun(id,{state,reason=null,reportId=null,fresh=0,now}){db.prepare('UPDATE news_runs SET state=?,reason=?,reportId=?,fresh=?,finishedAt=? WHERE id=?').run(state,reason,reportId,fresh,now.toISOString(),id);},
    recordMissed({topicId,slot,now}){db.prepare("INSERT OR IGNORE INTO news_runs (topicId,slot,state,startedAt,finishedAt) VALUES (?,?,'missed',?,?)").run(topicId,slot,now.toISOString(),now.toISOString());},
    runForSlot(topicId,slot){return db.prepare('SELECT * FROM news_runs WHERE topicId=? AND slot=?').get(topicId,slot)||null;},
    lastScheduledSlot(topicId){return db.prepare("SELECT MAX(slot) AS s FROM news_runs WHERE topicId=? AND slot NOT LIKE 'manual:%'").get(topicId).s||null;},
    latestRun(topicId){return db.prepare('SELECT * FROM news_runs WHERE topicId=? ORDER BY startedAt DESC,id DESC LIMIT 1').get(topicId)||null;},
    runs(topicId,limit=20){return db.prepare('SELECT * FROM news_runs WHERE topicId=? ORDER BY startedAt DESC,id DESC LIMIT ?').all(topicId,limit);},
    /** Runs that cost a model call today (Korea time); `missed` costs nothing and is not counted. */
    runsToday(now=new Date()){return db.prepare("SELECT count(*) AS n FROM news_runs WHERE state<>'missed' AND startedAt>=?").get(new Date(Date.parse(kstDate(now)+'T00:00:00Z')-KST).toISOString()).n;},
    recoverRuns(now=new Date()){return db.prepare("UPDATE news_runs SET state='failed',reason='interrupted',finishedAt=? WHERE state='running'").run(now.toISOString()).changes;},
    purgeRuns(now=new Date()){db.prepare('DELETE FROM news_runs WHERE startedAt<?').run(new Date(now.getTime()-LIMITS.news.retentionMs).toISOString());},
    /** Consecutive failed runs, newest first; `no_news`/`done` end the streak, `missed`/`skipped` and a conversation yielding (`busy`) are ignored. */
    failureStreak(topicId){let n=0;for(const r of db.prepare("SELECT state FROM news_runs WHERE topicId=? AND state IN ('done','no_news','failed') AND NOT (state='failed' AND reason='busy') ORDER BY startedAt DESC,id DESC LIMIT 10").all(topicId)){if(r.state!=='failed')break;n++;}return n;},
    list(topic) {assert(topics().some(t=>t.id===topic),'소식 종류를 선택하세요.');return db.prepare('SELECT id,topic,title,substr(body,1,200) AS preview,reportDate,receivedAt,origin FROM news_reports WHERE topic=? ORDER BY reportDate DESC,receivedAt DESC LIMIT 100').all(topic);},
    recoverTelegramNotifications() { db.prepare("UPDATE news_telegram_notifications SET status='unknown',updatedAt=? WHERE status='sending'").run(new Date().toISOString()); },
    telegramNotificationStatus() {const row=db.prepare("SELECT SUM(status='queued') AS queued,SUM(status='unknown') AS unknown FROM news_telegram_notifications").get();return {queued:row.queued||0,unknown:row.unknown||0};},
    nextTelegramNotification() {return db.prepare("SELECT n.reportId,r.topic,r.title,r.reportDate,r.origin FROM news_telegram_notifications n JOIN news_reports r ON r.id=n.reportId WHERE n.status='queued' ORDER BY n.createdAt,n.rowid LIMIT 1").get() || null;},
    claimTelegramNotification(id) {return db.prepare("UPDATE news_telegram_notifications SET status='sending',updatedAt=? WHERE reportId=? AND status='queued'").run(new Date().toISOString(),id).changes===1;},
    finishTelegramNotification(id,success) {db.prepare("UPDATE news_telegram_notifications SET status=?,updatedAt=? WHERE reportId=? AND status='sending'").run(success?'sent':'unknown',new Date().toISOString(),id);},
    publish(input,origin='chatgpt') {
      const value=validateNews(input,topics()),digest=hash(JSON.stringify(value));
      const old=db.prepare('SELECT id,digest FROM news_reports WHERE topic=? AND deliveryId=?').get(value.topic,value.deliveryId);
      if(old){assert(old.digest===digest,'같은 전달 ID에 다른 내용이 있습니다. 새 회차 ID를 사용하세요.',409);return {saved:true,duplicate:true,report:get(old.id)};}
      assert(db.prepare('SELECT count(*) AS n FROM news_reports').get().n<5000,'소식 보관함이 가득 찼습니다. 운영자 확인이 필요합니다.',409);
      const id=randomUUID(),now=new Date().toISOString();db.exec('BEGIN IMMEDIATE');
      try {db.prepare('INSERT INTO news_reports VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,value.topic,value.deliveryId,digest,value.title,value.body,value.reportDate,JSON.stringify(value.sources),now,origin);db.prepare("INSERT INTO news_telegram_notifications VALUES (?,'queued',?,?)").run(id,now,now);db.exec('COMMIT');}
      catch(error){db.exec('ROLLBACK');throw error;}
      return {saved:true,duplicate:false,report:get(id)};
    },
    delivery(topic,id) {assert(topics().some(t=>t.id===topic)&&typeof id==='string'&&id.length<=160,'전달 ID를 확인하세요.');const row=db.prepare('SELECT id,receivedAt FROM news_reports WHERE topic=? AND deliveryId=?').get(topic,id);return row?{found:true,id:row.id,receivedAt:row.receivedAt}:{found:false};},
    connection() {const row=db.prepare('SELECT ownerRevision,createdAt,lastUsedAt FROM news_bridge WHERE singleton=1').get();return row?{enabled:true,...row}:{enabled:false};},
    issue(ownerRevision) {const token='sf_news_'+randomBytes(32).toString('base64url');db.prepare('INSERT OR REPLACE INTO news_bridge VALUES (1,?,?,?,NULL)').run(hash(token),ownerRevision,new Date().toISOString());return token;},
    revoke(){db.prepare('DELETE FROM news_bridge').run();},
    authenticate(authorization,accounts) {
      const row=db.prepare('SELECT * FROM news_bridge WHERE singleton=1').get();
      const token=typeof authorization==='string'&&authorization.startsWith('Bearer ')?authorization.slice(7):'';
      if(!row||token.length>200||!timingSafeEqual(Buffer.from(hash(token),'hex'),Buffer.from(row.digest,'hex'))||!accounts.current({id:'owner',revision:row.ownerRevision},'admin'))return false;
      db.prepare('UPDATE news_bridge SET lastUsedAt=? WHERE singleton=1').run(new Date().toISOString());return true;
    }
  };
}

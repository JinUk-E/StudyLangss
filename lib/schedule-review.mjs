import { randomUUID } from 'node:crypto';

const localClock=date=>{const d=new Date(date.getTime()+9*3600000);return {day:d.toISOString().slice(0,10),hour:d.getUTCHours()};};
function parseTime(text,now){
  const m=/^(20\d\d-\d{2}-\d{2})\s+([01]\d|2[0-3]):([0-5]\d)$/.exec(text.trim());if(!m)return null;
  const d=Date.parse(m[1]+'T00:00:00Z');if(!Number.isFinite(d)||new Date(d).toISOString().slice(0,10)!==m[1])return null;
  const value=`${m[1]}T${m[2]}:${m[3]}:00+09:00`;return Date.parse(value)>now.getTime()?value:null;
}
const display=value=>value?new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'full',timeStyle:'short'}).format(new Date(value)):'시작 일시 확인 필요';

export function createScheduleReview({db,planner,collect,send,isPaired,allowSource=()=>true,now=()=>new Date(),auto=true}) {
  db.exec(`CREATE TABLE IF NOT EXISTS schedule_candidates(id TEXT PRIMARY KEY,sourceKey TEXT NOT NULL UNIQUE,source TEXT NOT NULL,title TEXT NOT NULL,startAt TEXT,status TEXT NOT NULL,createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule_review_state(id INTEGER PRIMARY KEY CHECK(id=1),day TEXT,lastAttempt INTEGER NOT NULL DEFAULT 0,complete INTEGER NOT NULL DEFAULT 0,notified INTEGER NOT NULL DEFAULT 0);`);
  if(!db.prepare('PRAGMA table_info(schedule_review_state)').all().some(c=>c.name==='notified'))db.exec('ALTER TABLE schedule_review_state ADD COLUMN notified INTEGER NOT NULL DEFAULT 0');
  if(!db.prepare('PRAGMA table_info(schedule_candidates)').all().some(c=>c.name==='askedAt'))db.exec('ALTER TABLE schedule_candidates ADD COLUMN askedAt TEXT');
  if(!db.prepare('PRAGMA table_info(schedule_candidates)').all().some(c=>c.name==='kind'))db.exec("ALTER TABLE schedule_candidates ADD COLUMN kind TEXT NOT NULL DEFAULT 'event'");
  let ticking=false,asking=false;
  const pending=()=>db.prepare("SELECT * FROM schedule_candidates WHERE status IN ('asked','send_unknown') ORDER BY createdAt,id").all().find(item=>allowSource(item.source));
  async function askNext(){
    if(asking||!isPaired()||pending())return;
    const item=db.prepare("SELECT * FROM schedule_candidates WHERE status='new' ORDER BY createdAt,id").all().find(item=>allowSource(item.source));if(!item)return;
    asking=true;
    try {
      db.prepare("UPDATE schedule_candidates SET status='asked',askedAt=? WHERE id=? AND status='new'").run(now().toISOString(),item.id);
      const question=`일정으로 확인할 내용이 있어요.\n\n출처: ${item.source}\n내용: ${item.title}\n${item.kind==='task'?'마감':'시작'}: ${display(item.startAt)}\n\n${item.startAt?'맞으면 “등록”, 아니면 “건너뛰기”라고 답해 주세요.':'등록하려면 시작 일시를 2026-11-10 19:40 형식으로 보내 주세요. 원하지 않으면 “건너뛰기”라고 답해 주세요.'}`;
      try {await send(question);}catch{db.prepare("UPDATE schedule_candidates SET status='send_unknown' WHERE id=? AND status='asked'").run(item.id);}
    } finally {asking=false;}
  }
  async function tick(){
    const clock=localClock(now());if(ticking||clock.hour<20||!isPaired())return;
    const state=db.prepare('SELECT * FROM schedule_review_state WHERE id=1').get();
    if(state?.day===clock.day&&state.complete){await askNext();return;}
    if(state?.day===clock.day&&now().getTime()-state.lastAttempt<30*60*1000)return;
    ticking=true;db.prepare('INSERT INTO schedule_review_state(id,day,lastAttempt,complete,notified) VALUES (1,?,?,0,0) ON CONFLICT(id) DO UPDATE SET notified=CASE WHEN day=excluded.day THEN notified ELSE 0 END,day=excluded.day,lastAttempt=excluded.lastAttempt,complete=0').run(clock.day,now().getTime());
    try {
      const result=await collect();const insert=db.prepare("INSERT OR IGNORE INTO schedule_candidates(id,sourceKey,source,title,startAt,status,createdAt,kind) VALUES (?,?,?,?,?,'new',?,?)");
      for(const item of result.candidates)if(allowSource(item.source))insert.run(randomUUID(),item.key,item.source,item.title,item.startAt,now().toISOString(),item.kind==='task'?'task':'event');
      if(!result.errors.length)db.prepare('UPDATE schedule_review_state SET complete=1 WHERE id=1').run();
      else if(!db.prepare('SELECT notified FROM schedule_review_state WHERE id=1').get().notified){db.prepare('UPDATE schedule_review_state SET notified=1 WHERE id=1').run();try{await send(`${result.errors.join(', ')} 확인을 완료하지 못했어요. 잠시 후 다시 확인할게요.`);}catch{}}
      await askNext();
    } finally {ticking=false;}
  }
  async function reply(text){
    const item=pending();if(!item)return false;const answer=text.trim();
    if(/^(건너뛰기|아니|아니요|취소|제외|싫어)[.!\s]*$/.test(answer)){
      db.prepare("UPDATE schedule_candidates SET status='skipped' WHERE id=? AND status IN ('asked','send_unknown')").run(item.id);await send('알겠어요. 이 후보는 일정에 등록하지 않을게요.');if(localClock(now()).hour>=20)await askNext();return true;
    }
    const corrected=parseTime(answer,now());
    if(corrected){db.prepare("UPDATE schedule_candidates SET startAt=? WHERE id=? AND status IN ('asked','send_unknown')").run(corrected,item.id);await send(`${item.title}\n${display(corrected)} ${item.kind==='task'?'마감':'시작'}으로 정리했어요. 일정장에 넣으려면 “등록”이라고 답해 주세요.`);return true;}
    if(!/^(등록|등록해\s*줘|등록해줘)[.!\s]*$/.test(answer))return false;
    if(!item.startAt||Date.parse(item.startAt)<=now().getTime()){await send('시작 일시가 없거나 이미 지났어요. 2026-11-10 19:40 형식으로 알려 주세요.');return true;}
    const result=planner.mutate('create',{kind:item.kind,title:item.title,notes:`일정 후보 출처: ${item.source}`,startAt:item.kind==='event'?item.startAt:null,endAt:null,dueAt:item.kind==='task'?item.startAt:null},{operationId:'schedule-candidate:'+item.id});
    db.prepare("UPDATE schedule_candidates SET status='registered' WHERE id=? AND status IN ('asked','send_unknown')").run(item.id);
    await send(`등록했어요: ${result.item.title} · ${display((result.item.startAt||result.item.dueAt))}${result.conflicts?.length?'\n겹치는 일정이 있어요. 별빛공방에서 확인해 주세요.':''}`);if(localClock(now()).hour>=20)await askNext();return true;
  }
  function isReply(text,messageDate){const item=pending();if(!item||typeof text!=='string'||!Number.isSafeInteger(messageDate)||!item.askedAt||messageDate<Math.floor(Date.parse(item.askedAt)/1000))return false;const answer=text.trim();return /^(건너뛰기|아니|아니요|취소|제외|싫어|등록|등록해\s*줘|등록해줘)[.!\s]*$/.test(answer)||Boolean(parseTime(answer,now()));}
  let timer;if(auto){timer=setInterval(()=>tick().catch(()=>{}),60000);timer.unref();setImmediate(()=>tick().catch(()=>{}));}
  return {tick,reply,isReply,close(){if(timer)clearInterval(timer);}};
}

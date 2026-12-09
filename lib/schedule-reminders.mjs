// Owner-only reminders. A claim is persisted before sending to prevent duplicates
// after an ambiguous network failure or a server restart.
export function createScheduleReminders({db,planner,send,isPaired,now=()=>new Date(),auto=true,intervalMs=30000}) {
  db.exec(`CREATE TABLE IF NOT EXISTS schedule_reminder_settings (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, minutes INTEGER NOT NULL);
    INSERT OR IGNORE INTO schedule_reminder_settings VALUES (1,1,30);
    CREATE TABLE IF NOT EXISTS schedule_reminder_overrides (planId TEXT PRIMARY KEY, minutes INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule_reminder_deliveries (planId TEXT NOT NULL, startAt TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(planId,startAt));`);
  db.prepare("UPDATE schedule_reminder_deliveries SET status='unknown' WHERE status='sending'").run();
  const settings=()=>{const s=db.prepare('SELECT enabled,minutes FROM schedule_reminder_settings WHERE id=1').get();return {enabled:Boolean(s.enabled),minutes:s.minutes,paired:Boolean(isPaired()),unknown:db.prepare("SELECT COUNT(*) n FROM schedule_reminder_deliveries WHERE status='unknown'").get().n};};
  function configure({enabled,minutes}) {
    if(typeof enabled!=='boolean'||![10,30,60,1440].includes(minutes))throw Object.assign(new Error('알림 설정을 확인해 주세요.'),{status:400});
    db.prepare('UPDATE schedule_reminder_settings SET enabled=?,minutes=? WHERE id=1').run(Number(enabled),minutes);return settings();
  }
  function getOverride(planId) {const item=planner.get(planId);if(!item||item.kind!=='event')throw Object.assign(new Error('일정을 찾을 수 없습니다.'),{status:404});const row=db.prepare('SELECT minutes FROM schedule_reminder_overrides WHERE planId=?').get(planId);return {minutes:row?.minutes??null};}
  function setOverride({id,revision,minutes}) {const item=planner.get(id);if(!item||item.kind!=='event'||item.status!=='open')throw Object.assign(new Error('진행 중인 일정을 확인해 주세요.'),{status:404});if(!Number.isInteger(revision)||revision!==item.revision)throw Object.assign(new Error('일정이 변경됐어요. 다시 확인해 주세요.'),{status:409});if(minutes!==null&&![0,10,30,60,1440].includes(minutes))throw Object.assign(new Error('알림 시점을 확인해 주세요.'),{status:400});if(minutes===null)db.prepare('DELETE FROM schedule_reminder_overrides WHERE planId=?').run(id);else db.prepare('INSERT INTO schedule_reminder_overrides VALUES (?,?) ON CONFLICT(planId) DO UPDATE SET minutes=excluded.minutes').run(id,minutes);return {saved:true,type:'reminder',item,minutes,settings:settings()};}
  const lead=(id,settings)=>db.prepare('SELECT minutes FROM schedule_reminder_overrides WHERE planId=?').get(id)?.minutes??settings.minutes;
  let running=false;
  async function tick() {
    if(running)return; running=true;
    try {
      const s=settings();if(!s.enabled||!s.paired)return;
      const time=now().getTime();
      // Only pending events, from the configured reminder time until the event starts.
      const rows=db.prepare("SELECT id,json FROM plans WHERE json_extract(json,'$.kind')='event' AND json_extract(json,'$.status')='open' AND json_extract(json,'$.startAt')>=? AND json_extract(json,'$.startAt')<=? AND NOT EXISTS (SELECT 1 FROM schedule_reminder_deliveries d WHERE d.planId=plans.id AND d.startAt=json_extract(plans.json,'$.startAt')) ORDER BY json_extract(json,'$.startAt') LIMIT 5000").all(new Date(time).toISOString(),new Date(time+1440*60000).toISOString());
      for(const row of rows){
        const item=planner.get(row.id);if(!item||item.kind!=='event'||item.status!=='open')continue;
        const start=Date.parse(item.startAt);if(lead(item.id,s)===0)continue;if(start<now().getTime() || start>now().getTime()+lead(item.id,s)*60000)continue;
        if(db.prepare('SELECT 1 FROM schedule_reminder_deliveries WHERE planId=? AND startAt=?').get(item.id,item.startAt))continue;
        // Check secrets before claiming so keychain lock can be retried safely.
        const dispatch=await send.prepare();const latest=settings();if(!latest.enabled||!isPaired())break;if(lead(item.id,latest)===0||start<now().getTime()||start>now().getTime()+lead(item.id,latest)*60000)continue;
        const current=planner.get(item.id);if(!current||current.status!=='open'||current.startAt!==item.startAt)continue;
        const claim=db.prepare("INSERT OR IGNORE INTO schedule_reminder_deliveries VALUES (?,?,'sending',?)").run(item.id,item.startAt,now().toISOString());if(!claim.changes)continue;
        const formatted=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'full',timeStyle:'short'}).format(new Date(item.startAt));
        try {await dispatch(`일정 알림이에요!\n\n${current.title}\n${formatted} (한국 시간)\n\n별빛공방 일정장에서 확인할 수 있어요.\nhttps://starlightforge.duckdns.org/chat/`);db.prepare("UPDATE schedule_reminder_deliveries SET status='sent' WHERE planId=? AND startAt=?").run(item.id,item.startAt);}
        catch {db.prepare("UPDATE schedule_reminder_deliveries SET status='unknown' WHERE planId=? AND startAt=?").run(item.id,item.startAt);}
      }
    } finally {running=false;}
  }
  let timer;if(auto){setImmediate(()=>tick().catch(()=>{}));timer=setInterval(()=>tick().catch(()=>{}),intervalMs);timer.unref();}
  return {settings,configure,getOverride,setOverride,tick,close(){if(timer)clearInterval(timer);}};
}

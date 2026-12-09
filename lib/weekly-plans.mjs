import { randomUUID } from 'node:crypto';

// Materialize a rolling window. The stable operation ID preserves edits and
// cancellations when the service restarts or fills the window again.
export function createWeeklyPlans(db, planner, { now = () => new Date(), auto = true } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS weekly_plans(id TEXT PRIMARY KEY, title TEXT NOT NULL, weekday INTEGER NOT NULL, hour INTEGER NOT NULL, minute INTEGER NOT NULL, startDate TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);`);
  function list() { return db.prepare('SELECT * FROM weekly_plans ORDER BY weekday,hour,minute').all(); }
  function add({title,weekday,hour,minute,startDate}) {
    if(typeof title!=='string'||!title.trim()||title.length>160||!Number.isInteger(weekday)||weekday<0||weekday>6||!Number.isInteger(hour)||hour<0||hour>23||!Number.isInteger(minute)||minute<0||minute>59||!/^20\d\d-\d\d-\d\d$/.test(startDate))throw new Error('반복 일정 설정을 확인해 주세요.');
    const existing=db.prepare('SELECT * FROM weekly_plans WHERE title=? AND weekday=? AND hour=? AND minute=? AND enabled=1').get(title.trim(),weekday,hour,minute);
    if(existing)return existing;
    const id=randomUUID();db.prepare('INSERT INTO weekly_plans VALUES (?,?,?,?,?,?,1)').run(id,title.trim(),weekday,hour,minute,startDate);return db.prepare('SELECT * FROM weekly_plans WHERE id=?').get(id);
  }
  function expand() {
    const today=new Date(now().getTime()+9*3600000).toISOString().slice(0,10), day0=Date.parse(today+'T00:00:00Z');
    for(const row of list().filter(x=>x.enabled)) for(let day=0;day<=183;day++) {
      const date=new Date(day0+day*86400000),dateKey=date.toISOString().slice(0,10);
      if(dateKey<row.startDate||date.getUTCDay()!==row.weekday)continue;
      const startAt=`${dateKey}T${String(row.hour).padStart(2,'0')}:${String(row.minute).padStart(2,'0')}:00+09:00`;
      if(Date.parse(startAt)<now().getTime())continue;
      planner.mutate('create',{kind:'event',title:row.title,notes:'매주 반복 일정',startAt,endAt:null,dueAt:null},{operationId:`weekly:${row.id}:${dateKey}`});
    }
  }
  function stop(id){return db.prepare('UPDATE weekly_plans SET enabled=0 WHERE id=? AND enabled=1').run(id).changes===1;}
  let timer;if(auto){expand();timer=setInterval(()=>{try{expand();}catch{}},60*60*1000);timer.unref();}
  return {add,list,expand,stop,close(){if(timer)clearInterval(timer);}};
}

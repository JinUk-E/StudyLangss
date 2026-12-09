import { createHash } from 'node:crypto';

const hash=value=>createHash('sha256').update(value).digest('hex');
const localDay=date=>new Date(date.getTime()+9*3600000).toISOString().slice(0,10);

export function detectCandidates({mail=[],timelines=[],now=new Date()}) {
  const result=[],today=localDay(now);
  for(const item of mail.slice(0,100)) {
    if(!item)continue;
    const received=Date.parse(item.date||'');
    if(!Number.isFinite(received)||received>now.getTime()+86400000||received<now.getTime()-7*86400000)continue;
    const title=String(item.subject||'').replace(/[\x00-\x1f]/g,' ').trim().slice(0,120);if(!title)continue;
    const hints=Array.isArray(item.scheduleHints)?item.scheduleHints.slice(0,4):[];let included=0;
    for(const hint of hints){
      if(!hint||!/^20\d\d-\d{2}-\d{2}$/.test(hint.date||'')||!Number.isFinite(Date.parse(hint.date+'T00:00:00Z'))||new Date(hint.date+'T00:00:00Z').toISOString().slice(0,10)!==hint.date||hint.date<today||!['event','task'].includes(hint.kind))continue;
      const hasTime=typeof hint.time==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(hint.time);
      const startAt=hasTime?`${hint.date}T${hint.time}:00+09:00`:null;if(startAt&&Date.parse(startAt)<=now.getTime())continue;
      result.push({key:hash(JSON.stringify(['mail-schedule',item.subject,item.sender,item.date,hint])),source:'채용 메일 일정 후보',title:hasTime?title:`${title} (${hint.date}, 시간 확인 필요)`,kind:hint.kind,startAt});included++;
    }
    if(!included&&/(면접|인터뷰|채용.{0,15}일정|전형.{0,15}일정|입사.{0,15}일정|설명회|오리엔테이션|interview)/i.test(title))result.push({key:hash(JSON.stringify(['mail',item.subject,item.sender,item.date])),source:'채용 메일 제목',title,kind:'event',startAt:null});
  }
  for(const source of timelines.slice(0,100)) {
    for(const raw of source.text.split('\n').slice(-100)) {
      const line=raw.trim();if(line.length<8||line.length>500||!/(마감|예정|회의|일정|미팅|발표|면접|deadline|meeting)/i.test(line))continue;
      const dates=[...line.matchAll(/\b(20\d\d-\d{2}-\d{2})\b/g)].map(x=>x[1]);
      if(dates.length!==1||dates[0]<today||!Number.isFinite(Date.parse(dates[0]+'T00:00:00Z'))||new Date(dates[0]+'T00:00:00Z').toISOString().slice(0,10)!==dates[0])continue;
      const time=/(?:\b|\s)([01]\d|2[0-3]):([0-5]\d)(?:\b|\s)/.exec(line);
      const startAt=time?`${dates[0]}T${time[1]}:${time[2]}:00+09:00`:null;
      const title=line.replace(/^[\s\-*#\d.]+/,'').slice(0,140);
      result.push({key:hash(JSON.stringify(['timeline',source.project,line])),source:`AI-Team ${source.project}`,title,startAt});
    }
  }
  return result.slice(0,40);
}

export async function collectScheduleCandidates({library,readMail,includeTimelines=true,now=new Date()}) {
  let mail=[],errors=[];
  try { const data=await readMail();if(!Array.isArray(data.items))throw new Error();mail=data.items; } catch { errors.push('채용 메일'); }
  let timelines=[];
  if(includeTimelines)try {
    if(!library)throw new Error();
    const projects=library.projects();let failed=0;
    for(const project of projects.slice(0,100)) {
      try {const source=library.snapshot(project.id).sources.find(s=>s.path==='_timeline.md');if(source?.text?.trim())timelines.push({project:project.id,text:source.text.slice(-1200)});}
      catch {failed++;}
    }
    if(failed||projects.length>100)errors.push('AI-Team 타임라인 일부');
  } catch { errors.push('AI-Team 타임라인'); }
  return {candidates:detectCandidates({mail,timelines,now}),errors};
}

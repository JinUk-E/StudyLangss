import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPlanner } from '../lib/planner.mjs';
import { createWeeklyPlans } from '../lib/weekly-plans.mjs';
import { detectCandidates } from '../lib/schedule-candidates.mjs';
import { createScheduleReview } from '../lib/schedule-review.mjs';

test('weekly schedules extend idempotently and preserve individual cancellations',()=>{
  const db=new DatabaseSync(':memory:'),planner=createPlanner(db);let date=new Date('2026-11-07T11:35:00Z');
  const weekly=createWeeklyPlans(db,planner,{now:()=>date,auto:false});
  weekly.add({title:'보컬 레슨',weekday:6,hour:17,minute:0,startDate:'2026-11-07'});weekly.add({title:'테니스 레슨',weekday:2,hour:19,minute:40,startDate:'2026-11-07'});weekly.expand();
  const entries=planner.list({from:'2026-11-08T00:00:00+09:00',to:'2026-11-15T00:00:00+09:00'}).items;
  assert.equal(entries.length,2);assert.equal(entries.find(x=>x.title==='테니스 레슨').startAt,'2026-11-10T10:40:00.000Z');assert.equal(entries.find(x=>x.title==='보컬 레슨').startAt,'2026-11-14T08:00:00.000Z');
  const e=entries[0];planner.mutate('update',{id:e.id,revision:e.revision,changes:{status:'cancelled'}});weekly.expand();assert.equal(planner.get(e.id).status,'cancelled');
  assert.equal(weekly.list().length,2);weekly.stop(weekly.list()[0].id);date=new Date('2027-06-01T00:00:00Z');weekly.expand();assert.equal(weekly.list().filter(x=>x.enabled).length,1);db.close();
});

test('candidate detection only takes interview headers and explicit future timeline dates',()=>{
  const found=detectCandidates({now:new Date('2026-11-07T11:00:00Z'),mail:[{subject:'면접 일정 안내',sender:'회사',date:'2026-11-06T12:00:00+09:00'},{subject:'마케팅 광고',sender:'회사',date:'2026-11-06T12:00:00+09:00'}],timelines:[{project:'Game',text:'- 2026-11-09 14:30 회의 예정\n- 2026-10-01 12:00 회의 완료'}]});
  assert.equal(found.length,2);assert.equal(found[0].startAt,null);assert.equal(found[1].startAt,'2026-11-09T14:30:00+09:00');
});

test('evening review never saves without an explicit registration reply and deduplicates',async()=>{
  const db=new DatabaseSync(':memory:'),planner=createPlanner(db),sent=[];let clock=new Date('2026-11-07T10:59:00Z');
  const review=createScheduleReview({db,planner,now:()=>clock,auto:false,isPaired:()=>true,send:async text=>sent.push(text),collect:async()=>({candidates:[{key:'one',source:'채용 메일 제목',title:'면접 안내',startAt:null}],errors:[]})});
  await review.tick();assert.equal(sent.length,0);clock=new Date('2026-11-07T11:00:00Z');await review.tick();assert.equal(sent.length,1);
  assert.equal(await review.reply('등록'),true);assert.equal(planner.list().total,0);
  assert.equal(await review.reply('2026-11-10 19:40'),true);assert.equal(planner.list().total,0);
  assert.equal(await review.reply('등록'),true);assert.equal(planner.list().total,1);
  assert.equal(await review.reply('등록'),false);await review.tick();assert.equal(planner.list().total,1);db.close();
});

test('career mail schedule hints require confirmation and keep deadlines as tasks',async()=>{
 const date=new Date('2026-11-07T11:00:00Z');const found=detectCandidates({now:date,mail:[{subject:'채용 안내',sender:'회사',date:'2026-11-06T12:00:00+09:00',scheduleHints:[{date:'2026-11-10',time:'18:00',kind:'task'},{date:'2026-11-11',time:'19:30',kind:'event'}]}]});assert.equal(found.length,2);assert.equal(found[0].kind,'task');
 const db=new DatabaseSync(':memory:'),planner=createPlanner(db),messages=[];let clock=new Date('2026-11-07T11:00:00Z');const review=createScheduleReview({db,planner,now:()=>clock,auto:false,isPaired:()=>true,send:async t=>messages.push(t),collect:async()=>({candidates:[found[0]],errors:[]})});await review.tick();assert.equal(planner.list().total,0);assert.match(messages[0],/마감/);await review.reply('등록');const saved=planner.list().items[0];assert.equal(saved.kind,'task');assert.equal(saved.dueAt,'2026-11-10T09:00:00.000Z');db.close();
});
test('Nijika skips old AI-Team candidates while preserving them in storage',async()=>{
 const db=new DatabaseSync(':memory:'),planner=createPlanner(db),messages=[];const review=createScheduleReview({db,planner,auto:false,now:()=>new Date('2026-11-07T11:00:00Z'),isPaired:()=>true,allowSource:s=>!s.startsWith('AI-Team '),send:async x=>messages.push(x),collect:async()=>({candidates:[{key:'project',source:'AI-Team Game',title:'프로젝트',startAt:null},{key:'mail',source:'채용 메일 제목',title:'면접',startAt:null}],errors:[]})});await review.tick();assert.equal(messages.length,1);assert.match(messages[0],/면접/);assert.doesNotMatch(messages[0],/프로젝트/);db.close();
});

test('on-demand career mail lookup never creates an event before separate confirmation',async()=>{const {runChatAgent}=await import('../lib/chat-agent.mjs');const db=new DatabaseSync(':memory:'),planner=createPlanner(db);let round=0;const upstream={async *generate(){if(round++===0)yield {message:{tool_calls:[{function:{name:'check_career_mail_schedules',arguments:{}}}]}};else if(round===2)yield {message:{tool_calls:[{function:{name:'create_plan',arguments:{kind:'event',title:'면접',startAt:'2026-11-10T19:40:00+09:00'}}}]}};else yield {message:{content:'찾았어요'}};}};await runChatAgent({upstream,model:'fake',messages:[{role:'system',content:'니지카'},{role:'user',content:'메일 면접 일정을 찾아 등록해줘'}],planner,careerCandidates:async()=>({candidates:[{title:'면접',startAt:'2026-11-10T19:40:00+09:00'}],errors:[]}),assistantId:'one',signal:AbortSignal.timeout(5000),emit(){},checkAccess(){},capabilities:['tools']});assert.equal(planner.list().total,0);db.close();});

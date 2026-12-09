import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlanner } from '../lib/planner.mjs';
import { createTelegramAgent } from '../lib/telegram-agent.mjs';

test('paired Telegram reply registers one confirmed candidate despite webhook replay',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'telegram-review-')),db=new DatabaseSync(':memory:'),planner=createPlanner(db),messages=[];let secret;
  const api=async(_t,method,payload)=>{if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'};if(method==='setWebhook'){secret=payload.secret_token;return true;}if(method==='sendMessage')messages.push(payload.text);return true;};
  const agent=createTelegramAgent({directory:dir,keychain:{read:async()=> 'token'},upstream:{},planner,api,collectSchedule:async()=>({candidates:[{key:'one',source:'채용 메일 일정 후보',title:'면접 일정',startAt:'2026-11-10T19:40:00+09:00'}],errors:[]}),reviewOptions:{auto:false,now:()=>new Date('2026-11-07T11:00:00Z')}});
  const p=await agent.connect('https://example.org');const update=(id,text)=>({update_id:id,message:{date:Math.floor(new Date('2026-11-07T11:00:00Z').getTime()/1000),from:{id:42},chat:{id:42,type:'private'},text}});
  await agent.update(secret,update(10,`/start ${p.code}`));await agent.reviewSchedules();assert.match(messages.at(-1),/등록/);assert.equal(planner.list().total,0);
  await agent.update(secret,update(11,'등록'));await agent.update(secret,update(11,'등록'));assert.equal(planner.list().total,1);assert.match(messages.at(-1),/등록했어요/);
  rmSync(dir,{recursive:true,force:true});db.close();
});

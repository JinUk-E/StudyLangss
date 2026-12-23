import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNewsStore } from '../lib/news-store.mjs';
import { createTelegramAgent } from '../lib/telegram-agent.mjs';

test('new report sends one notification to paired owner, duplicate report never repeats it',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'news-push-')),db=new DatabaseSync(':memory:'),news=createNewsStore(db), sent=[];let secret;
  const api=async(_t,method,payload)=>{if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'};if(method==='setWebhook'){secret=payload.secret_token;return true;}if(method==='sendMessage')sent.push(payload);return true;};
  const agent=createTelegramAgent({directory,keychain:{read:async()=> 'fake'},upstream:{},planner:{},news,api});
  const pairing=await agent.connect('https://example.org');
  await agent.update(secret,{update_id:1,message:{from:{id:123},chat:{id:123,type:'private'},text:`/start ${pairing.code}`}});
  const report={topic:'twins',deliveryId:'twins:2026-11-07:morning',title:'새 공지',body:'본문',reportDate:'2026-11-07',sources:[{title:'공식',url:'https://example.org/a'}]};
  const result=news.publish(report);assert.equal(news.publish(report).duplicate,true);
  await agent.notifyNews();await agent.notifyNews();
  assert.equal(sent.length,2);assert.match(sent[1].text,/새 공지/);assert.ok(sent[1].text.includes(result.report.id));
  assert.equal(db.prepare('SELECT status FROM news_telegram_notifications WHERE reportId=?').get(result.report.id).status,'sent');
  assert.deepEqual(news.telegramNotificationStatus(),{queued:0,unknown:0});
  rmSync(directory,{recursive:true,force:true});
});

test('with the briefing DB, a new report and a failure streak are queued, not sent; the source row closes as sent and a repeat adds no line',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'news-digest-')),db=new DatabaseSync(':memory:'),news=createNewsStore(db),sent=[];let secret;
  const api=async(_t,method,payload)=>{if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'};if(method==='setWebhook'){secret=payload.secret_token;return true;}if(method==='sendMessage')sent.push(payload);return true;};
  const agent=createTelegramAgent({directory,keychain:{read:async()=> 'fake'},upstream:{},planner:{},news,reminderDb:new DatabaseSync(':memory:'),reminderOptions:{auto:false},api});
  const pairing=await agent.connect('https://example.org');
  await agent.update(secret,{update_id:1,message:{from:{id:123},chat:{id:123,type:'private'},text:`/start ${pairing.code}`}});
  sent.length=0;
  const result=news.publish({topic:'twins',deliveryId:'twins:2026-11-07:morning',title:'새 공지',body:'본문',reportDate:'2026-11-07',sources:[{title:'공식',url:'https://example.org/a'}]});
  await agent.notifyNews();await agent.notifyNews();await agent.notifyNewsAuto({kind:'failure_streak',topicId:'milan',name:'AC 밀란 소식'});await agent.notifyNewsAuto({kind:'failure_streak',topicId:'milan',name:'AC 밀란 소식'});
  assert.equal(sent.length,0);
  assert.equal(db.prepare('SELECT status FROM news_telegram_notifications WHERE reportId=?').get(result.report.id).status,'sent');
  const lines=new DatabaseSync(join(directory,'agent.sqlite')).prepare('SELECT kind,key,line FROM brief_digest ORDER BY rowid').all();
  assert.equal(lines.length,2);assert.equal(lines[0].key,`news:${result.report.id}`);assert.match(lines[0].line,/^• \[.+\] 새 공지 \(기준일 2026-11-07\)\n  https:\/\/.+report=/);
  assert.match(lines[1].key,/^news-streak:milan:\d{4}-\d\d-\d\d$/);assert.equal(lines[1].line,'• 소식 주제 «AC 밀란 소식» 확인이 3번 연속 실패했어요.');
  rmSync(directory,{recursive:true,force:true});
});

test('a failing stack leaves the notification queued and the next tick stacks it once; long titles are cut to 80 characters',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'news-digest-retry-')),db=new DatabaseSync(':memory:'),news=createNewsStore(db),sent=[];let secret;
  const api=async(_t,method,payload)=>{if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'};if(method==='setWebhook'){secret=payload.secret_token;return true;}if(method==='sendMessage')sent.push(payload);return true;};
  const agent=createTelegramAgent({directory,keychain:{read:async()=> 'fake'},upstream:{},planner:{},news,reminderDb:new DatabaseSync(':memory:'),reminderOptions:{auto:false},api});
  const pairing=await agent.connect('https://example.org');
  await agent.update(secret,{update_id:1,message:{from:{id:123},chat:{id:123,type:'private'},text:`/start ${pairing.code}`}});
  sent.length=0;
  const result=news.publish({topic:'twins',deliveryId:'twins:2026-11-08:morning',title:'긴'.repeat(120),body:'본문',reportDate:'2026-11-08',sources:[{title:'공식',url:'https://example.org/a'}]});
  const briefDb=new DatabaseSync(join(directory,'agent.sqlite'));
  briefDb.exec('ALTER TABLE brief_digest RENAME TO brief_digest_away');   // the next stack throws
  await agent.notifyNews();
  assert.equal(db.prepare('SELECT status FROM news_telegram_notifications WHERE reportId=?').get(result.report.id).status,'queued');
  briefDb.exec('ALTER TABLE brief_digest_away RENAME TO brief_digest');
  await agent.notifyNews();await agent.notifyNews();
  assert.equal(db.prepare('SELECT status FROM news_telegram_notifications WHERE reportId=?').get(result.report.id).status,'sent');
  const lines=briefDb.prepare('SELECT line FROM brief_digest').all();
  assert.equal(lines.length,1);assert.ok(lines[0].line.includes('긴'.repeat(79)+'…'));assert.ok(!lines[0].line.includes('긴'.repeat(80)));assert.equal(sent.length,0);
  briefDb.close();rmSync(directory,{recursive:true,force:true});
});

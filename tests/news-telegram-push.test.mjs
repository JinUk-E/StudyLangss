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

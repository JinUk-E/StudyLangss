import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTelegramAgent } from '../lib/telegram-agent.mjs';

test('webhook requires Telegram secret, pairs once, rejects other users and deduplicates messages', async () => {
  const dir=mkdtempSync(join(tmpdir(),'telegram-agent-')), calls=[];
  let secret;
  const api=async (_token,method,payload)=>{ calls.push({method,payload}); if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'}; if(method==='setWebhook'){secret=payload.secret_token;return true;} return {}; };
  const upstream={capabilities:async()=>[],async *generate(model,messages){assert.equal(model,'qwen3.8:27b');assert.match(messages[0].content,/니지카/);yield {message:{content:'반가워요'},done:true};}};
  const news={topics:()=>[{id:'twins',name:'LG 트윈스 소식'}],list:()=>[{id:'r1'}],get:()=>({id:'r1',title:'트윈스 공지',body:'공식 발표',reportDate:'2026-11-06',receivedAt:'2026-11-06T00:00:00Z'})};
  const agent=createTelegramAgent({directory:dir,keychain:{read:async()=> 'token'},upstream,planner:{},news,api});
  const pairing=await agent.connect('https://example.org');
  const update=(id,user,text)=>({update_id:id,message:{from:{id:user},chat:{id:user,type:'private'},text}});
  assert.equal(await agent.update('wrong',update(1,42,`/start ${pairing.code}`)),false);
  assert.equal(await agent.update(secret,update(1,42,`/start ${pairing.code}`)),true);
  assert.equal(agent.status().paired,true);
  await agent.update(secret,update(2,99,'다른 사용자'));
  await agent.update(secret,update(3,42,'안녕'));
  await agent.update(secret,update(3,42,'안녕'));
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(calls.filter(c=>c.method==='sendMessage').length,2);
  assert.ok(calls.some(c=>c.method==='sendChatAction' && c.payload.action==='typing'));
  assert.equal(calls.at(-1).payload.text,'반가워요');
  await agent.update(secret,update(4,42,'엘지 소식 알려줘'));
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.match(calls.at(-1).payload.text,/트윈스 공지/);
  assert.match(calls.at(-1).payload.text,/topic=twins&report=r1/);
  rmSync(dir,{recursive:true,force:true});
});

test('paired owner can save a captioned photo exactly once, other users cannot', async () => {
  const {DatabaseSync}=await import('node:sqlite');const {createIdeas}=await import('../lib/ideas.mjs');
  const dir=mkdtempSync(join(tmpdir(),'telegram-idea-')),db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');const ideas=createIdeas(db),calls=[];let secret,downloads=0;
  const api=async (_token,method,payload)=>{calls.push({method,payload});if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'};if(method==='setWebhook'){secret=payload.secret_token;return true;}if(method==='getFile')return {file_path:'photos/file_1.jpg'};return {};};
  const download=async()=>{downloads++;return 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==';};
  const agent=createTelegramAgent({directory:dir,keychain:{read:async()=> 'token'},upstream:{},planner:{},ideas,api,download});const pair=await agent.connect('https://example.org');
  const msg=(id,user,extra)=>({update_id:id,message:{from:{id:user},chat:{id:user,type:'private'},...extra}});
  await agent.update(secret,msg(1,42,{text:`/start ${pair.code}`}));
  const payload={photo:[{file_id:'photo',file_size:100}],caption:'/아이디어 달 탐험 게임'};
  await agent.update(secret,msg(2,99,payload));assert.equal(downloads,0);
  await agent.update('wrong',msg(2,42,payload));assert.equal(downloads,0);
  await agent.update(secret,msg(3,42,{...payload,caption:'그냥 사진'}));assert.equal(downloads,0);
  await agent.update(secret,msg(4,42,payload));await agent.update(secret,msg(4,42,payload));
  assert.equal(ideas.list().length,1);assert.equal(ideas.get(ideas.list()[0].id).images.length,1);assert.equal(calls.filter(x=>x.method==='sendMessage'&&x.payload.text.includes('사진을 보관')).length,1);
  db.close();rmSync(dir,{recursive:true,force:true});
});

test('sketch is saved only after paired owner approval and webhook replay is ignored',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'telegram-sketch-'));let secret,decisions=[];const api=async (_token,method,payload)=>{if(method==='getMe')return {is_bot:true,username:'Bochi_j_bot'};if(method==='setWebhook'){secret=payload.secret_token;return true;}return {};};let active=true;const sketches={latest:()=>active?{id:'job',state:'notified'}:null,decide:(id,save)=>{decisions.push({id,save});active=false;return {saved:true};}};const agent=createTelegramAgent({directory:dir,keychain:{read:async()=> 'token'},upstream:{},planner:{},api,getSketches:()=>sketches});const p=await agent.connect('https://example.org');const m=(id,user,text)=>({update_id:id,message:{from:{id:user},chat:{id:user,type:'private'},text}});await agent.update(secret,m(1,42,`/start ${p.code}`));await agent.update(secret,m(2,99,'스케치 저장'));assert.equal(decisions.length,0);await agent.update(secret,m(3,42,'스케치 저장'));await agent.update(secret,m(3,42,'스케치 저장'));assert.deepEqual(decisions,[{id:'job',save:true}]);rmSync(dir,{recursive:true,force:true});
});

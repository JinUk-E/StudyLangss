import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {createPlanner} from '../lib/planner.mjs';import {createPersonalBrief} from '../lib/personal-brief.mjs';
test('private morning and evening briefings use calendar, preserve times and do not repeat',async()=>{const db=new DatabaseSync(':memory:'),planner=createPlanner(db),out=[];let clock=new Date('2026-11-10T07:02:00+09:00');planner.mutate('create',{kind:'event',title:'테니스',startAt:'2026-11-10T19:40:00+09:00'});planner.mutate('create',{kind:'event',title:'회의',startAt:'2026-11-11T10:00:00+09:00'});const b=createPersonalBrief({db,planner,isPaired:()=>true,send:{prepare:async()=>async text=>out.push(text)},now:()=>clock,auto:false});await b.tick();await b.tick();assert.equal(out.length,1);assert.match(out[0],/테니스/);assert.doesNotMatch(out[0],/회의/);clock=new Date('2026-11-10T20:00:00+09:00');await b.tick();assert.equal(out.length,2);assert.match(out[1],/회의/);db.close();});

test('daily briefing includes submission deadlines without auto-registering them',async()=>{const db=new DatabaseSync(':memory:'),planner=createPlanner(db),out=[];planner.mutate('create',{kind:'task',title:'지원서 제출',dueAt:'2026-11-10T18:00:00+09:00'});const b=createPersonalBrief({db,planner,isPaired:()=>true,send:{prepare:async()=>async t=>out.push(t)},now:()=>new Date('2026-11-10T07:00:00+09:00'),auto:false});await b.tick();assert.match(out[0],/제출·할 일 마감/);assert.match(out[0],/지원서 제출/);assert.equal(planner.list().total,1);db.close();});

const digestBrief=(opts={})=>{const db=new DatabaseSync(':memory:'),planner=createPlanner(db),out=[],state={fail:false,at:new Date('2026-12-23T07:02:00+09:00')};const b=createPersonalBrief({db,planner,isPaired:()=>true,send:{prepare:async()=>async text=>{if(state.fail)throw new Error('x');out.push(text);}},now:()=>state.at,auto:false,adminUrl:'https://example.org/chat/insights/',...opts});return{db,b,out,state};};
const at=(state,iso)=>{state.at=new Date(iso);};

test('digest lines ride the 07:02 briefing once, between the body and the closing, and not again the next day',async()=>{
  const {db,b,out,state}=digestBrief();
  b.queue('news','news:r1','• [LG 트윈스 소식] 스토브리그 정리 (기준일 2026-12-23)\n  https://example.org/chat/news/?topic=twins&report=r1');
  b.queue('insight','insight-report:j1:1','• #R534 «유니티 AI 연계»를 멈췄어요 (length, citations)');
  b.queue('news','news-streak:milan:2026-12-23','• 소식 주제 «AC 밀란 소식» 확인이 3번 연속 실패했어요.');
  await b.tick();await b.tick();
  assert.equal(out.length,1);
  const text=out[0];
  assert.match(text,/^좋은 아침이에요! 오늘 일정을 함께 볼게요\./);
  assert.match(text,/\n\n밤사이 소식 3건\n새 소식\n• \[LG 트윈스 소식\][^\n]*\n  https:[^\n]*\n• 소식 주제 «AC 밀란 소식»[^\n]*\n자동 인사이트\n• #R534[^\n]*\n인사이트 관리 화면: https:\/\/example\.org\/chat\/insights\/\n\n별빛공방 일정장에서/);
  at(state,'2026-12-24T07:02:00+09:00');await b.tick();
  assert.equal(out.length,2);assert.doesNotMatch(out[1],/밤사이/);db.close();});

test('the same digest key is kept once',()=>{const {db,b}=digestBrief();assert.equal(b.queue('news','k','• a'),true);assert.equal(b.queue('news','k','• b'),false);assert.equal(db.prepare('SELECT COUNT(*) n FROM brief_digest').get().n,1);db.close();});

test('a failed send leaves the briefing unknown for the day but frees the lines for the next morning',async()=>{
  const {db,b,out,state}=digestBrief();b.queue('news','news:r1','• 한 줄');
  state.fail=true;await b.tick();assert.equal(out.length,0);assert.equal(db.prepare("SELECT status FROM personal_brief_deliveries WHERE day='2026-12-23'").get().status,'unknown');
  state.fail=false;await b.tick();assert.equal(out.length,0);
  at(state,'2026-12-24T07:02:00+09:00');await b.tick();assert.equal(out.length,1);assert.match(out[0],/밤사이 소식 1건\n새 소식\n• 한 줄/);db.close();});

test('no waiting lines means no digest section',async()=>{const {db,b,out}=digestBrief();await b.tick();assert.equal(out.length,1);assert.doesNotMatch(out[0],/밤사이/);db.close();});

test('with the morning briefing off, only the digest goes out; with nothing waiting nothing is sent',async()=>{
  const {db,b,out,state}=digestBrief();b.configure({morning:false,evening:true});
  await b.tick();assert.equal(out.length,0);
  b.queue('insight','insight-schedule:skipped_leak:2026-12-23T03:00','• 자동 인사이트 주제 #4에 공개 글에 쓸 수 없는 단어가 있어요.');
  await b.tick();await b.tick();assert.equal(out.length,1);
  assert.equal(out[0],'좋은 아침이에요! 밤사이 소식을 모았어요.\n\n밤사이 소식 1건\n자동 인사이트\n• 자동 인사이트 주제 #4에 공개 글에 쓸 수 없는 단어가 있어요.\n인사이트 관리 화면: https://example.org/chat/insights/');db.close();});

test('each kind shows ten lines and counts the rest',async()=>{
  const {db,b,out}=digestBrief();for(let i=0;i<13;i++)b.queue('news',`news:${i}`,`• 소식 ${i}`);b.queue('insight','i1','• 인사이트');
  await b.tick();const t=out[0];assert.match(t,/밤사이 소식 14건/);assert.match(t,/• 소식 9\n외 3건은 관리 화면에서 볼 수 있어요\.\n자동 인사이트/);assert.doesNotMatch(t,/소식 10/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM brief_digest WHERE day IS NULL').get().n,0);db.close();});

test('the evening briefing does not carry the digest and its failure does not free the morning lines',async()=>{
  const {db,b,out,state}=digestBrief();b.queue('news','news:r1','• 한 줄');await b.tick();assert.match(out[0],/밤사이/);
  b.queue('news','news:r2','• 두 번째');at(state,'2026-12-23T20:01:00+09:00');state.fail=true;await b.tick();state.fail=false;
  assert.equal(db.prepare("SELECT COUNT(*) n FROM brief_digest WHERE day='2026-12-23'").get().n,1);
  at(state,'2026-12-24T20:01:00+09:00');await b.tick();assert.equal(out.length,2);assert.doesNotMatch(out.at(-1),/밤사이/);db.close();});

test('a restart frees the lines of a morning briefing left as sending, so the next morning carries them',async()=>{
  const {db,b,out,state}=digestBrief();b.queue('news','news:r1','• 한 줄');
  db.prepare("UPDATE brief_digest SET day='2026-12-23'").run();db.prepare("INSERT INTO personal_brief_deliveries VALUES ('2026-12-23','morning','sending')").run();
  const planner=createPlanner(db),b2=createPersonalBrief({db,planner,isPaired:()=>true,send:{prepare:async()=>async text=>out.push(text)},now:()=>state.at,auto:false});
  assert.equal(db.prepare('SELECT COUNT(*) n FROM brief_digest WHERE day IS NULL').get().n,1);
  assert.equal(db.prepare("SELECT status FROM personal_brief_deliveries WHERE day='2026-12-23'").get().status,'unknown');
  at(state,'2026-12-24T07:02:00+09:00');await b2.tick();assert.equal(out.length,1);assert.match(out[0],/한 줄/);db.close();});

test('an over-long briefing is cut to fit one Telegram message, sent once, and its lines do not come back',async()=>{
  const {db,b,out,state}=digestBrief();
  for(let i=0;i<10;i++){b.queue('news',`n${i}`,`• 소식 ${i} ${'가'.repeat(300)}`);b.queue('insight',`i${i}`,`• 인사이트 ${i} ${'나'.repeat(300)}`);}
  await b.tick();assert.equal(out.length,1);assert.ok(out[0].length<=4096);assert.ok(out[0].endsWith('\n…(길어서 줄였어요. 관리 화면에서 확인해 주세요)'));
  assert.equal(db.prepare("SELECT status FROM personal_brief_deliveries WHERE period='morning'").get().status,'sent');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM brief_digest WHERE day IS NULL').get().n,0);
  at(state,'2026-12-24T07:02:00+09:00');await b.tick();assert.equal(out.length,2);assert.doesNotMatch(out[1],/소식 0/);db.close();});

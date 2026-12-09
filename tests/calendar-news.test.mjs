import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createNewsStore } from '../lib/news-store.mjs';
import { telegramNewsReply } from '../lib/telegram-news.mjs';
import { calendarItemOccurs } from '../public/chat/planner.js';

test('calendar places midnight boundaries and multiday events in Korean time',()=>{
  const event={kind:'event',startAt:'2026-11-06T16:00:00Z',endAt:'2026-11-08T15:00:00Z'};
  assert.equal(calendarItemOccurs(event,'2026-11-06'),false);
  assert.equal(calendarItemOccurs(event,'2026-11-07'),true);
  assert.equal(calendarItemOccurs(event,'2026-11-08'),true);
  assert.equal(calendarItemOccurs(event,'2026-11-09'),false);
  assert.equal(calendarItemOccurs({kind:'task',dueAt:'2026-11-06T15:30:00Z'},'2026-11-07'),true);
});

test('telegram returns matching saved news with actual date and private card link',()=>{
  const db=new DatabaseSync(':memory:'), news=createNewsStore(db);
  const saved=news.publish({topic:'twins',deliveryId:'twins:2026-11-06:morning',title:'트윈스 공지',body:'공식 발표 내용',reportDate:'2026-11-06',sources:[{title:'공식',url:'https://example.org/a'}]});
  assert.equal(news.nextTelegramNotification().reportId,saved.report.id);
  assert.equal(news.claimTelegramNotification(saved.report.id),true);
  assert.equal(news.claimTelegramNotification(saved.report.id),false);
  news.recoverTelegramNotifications();
  assert.equal(db.prepare('SELECT status FROM news_telegram_notifications WHERE reportId=?').get(saved.report.id).status,'unknown');
  news.publish({topic:'milan',deliveryId:'milan:2026-11-06:morning',title:'밀란 공지',body:'밀란 내용',reportDate:'2026-11-06',sources:[{title:'공식',url:'https://example.org/b'}]});
  const reply=telegramNewsReply('엘지 소식 알려줘',news);
  assert.match(reply,/트윈스 공지/);assert.match(reply,/2026-11-06/);assert.ok(reply.includes(saved.report.id));assert.doesNotMatch(reply,/밀란 공지/);
  assert.equal(telegramNewsReply('오늘 일정 알려줘',news),null);
  assert.equal(telegramNewsReply('채용 면접 일정 등록해 줘',news),null);
  db.close();
});

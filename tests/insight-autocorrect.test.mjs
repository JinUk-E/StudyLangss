import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoCorrect } from '../lib/insight/autocorrect.mjs';
import { draftMessages } from '../lib/insight/writer.mjs';
import { runGate } from '../lib/insight/gate.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { goodDraft, pack } from './fixtures/insight-fixture.mjs';

const head = { title: '제목 — 부제', summary: '요약이에요', tags: [] };

test('big headings become plain paragraphs, code fences lose only the fence, dashes become commas', () => {
  const body = '# 큰 제목\n\n#### 넷째 제목\n\n## 소제목은 그대로\n\n```bash\nunity -batchmode\n```\n\n빌드를 돌려요 — 아주 빨라요 [1]. 이것도 – 저것도 [1].';
  const out = autoCorrect({ head, body });
  assert.equal(out.body, '큰 제목\n\n넷째 제목\n\n## 소제목은 그대로\n\nunity -batchmode\n\n빌드를 돌려요, 아주 빨라요 [1]. 이것도, 저것도 [1].');
  assert.equal(out.head.title, '제목, 부제'); assert.deepEqual(out.fixes.sort(), ['code_fence', 'dash', 'heading']);
});

test('a clean draft is returned unchanged with no fixes; list markers and compound hyphens survive', () => {
  const clean = goodDraft(), out = autoCorrect(clean);
  assert.equal(out.body, clean.body); assert.deepEqual(out.fixes, []);
  assert.equal(autoCorrect({ head, body: '- 목록이에요\n- 둘째예요\n\nCI-CD는 좋아요 [1].' }).body.includes('- 둘째예요'), true);
});

test('a corrected draft passes the formatting and dash checks that failed before', () => {
  const messy = goodDraft(); messy.body = messy.body.replace('## 숫자로 본 흐름', '# 숫자로 본 흐름').replace('이 글에서는 그 흐름이', '이 글에서는 — 그 흐름이');
  const gate = d => runGate({ head: d.head, body: d.body, pack: pack(), leakGuard: createLeakGuard() });
  const before = gate(messy); assert.ok(before.reasons.some(r => r.startsWith('format')));
  assert.ok(!gate(autoCorrect(messy)).reasons.some(r => /^(format|style)/.test(r) && /줄표|큰 제목/.test(r)));
});

test('the writing prompt carries the target length, the forbidden forms and a polite-style example', () => {
  const messages = draftMessages({ topic: { text: '주제' }, outline: { thesis: '논점', outline: [] }, packText: '자료' });
  const text = messages[0].content;
  for (const needle of ['1,800~2,200자', '제목(#)', '코드 블록', '줄표', '문단마다 각주 [n]', '해요체']) assert.ok(text.includes(needle), needle);
  assert.ok(draftMessages({ topic: { text: '주제' }, outline: { thesis: '논점', outline: [] }, packText: '자료', previous: '이전', expand: true })[0].content.includes('문단을 보강해 늘려'));
});

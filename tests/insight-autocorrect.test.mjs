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
  const before = gate(messy); assert.ok(before.warnings.some(r => r.startsWith('format')) && before.warnings.some(r => r.startsWith('style')));
  assert.ok(!gate(autoCorrect(messy)).warnings.some(r => /^(format|style)/.test(r) && /줄표|큰 제목/.test(r)));
});

test('the writing prompt carries the target length, the forbidden forms and a polite-style example', () => {
  const messages = draftMessages({ topic: { text: '주제' }, outline: { thesis: '논점', outline: [] }, packText: '자료' });
  const text = messages[0].content;
  for (const needle of ['2,500~3,500자', '제목(#)', '소제목 `## 소제목` 2~4개', '2~4문장', '2~3문장으로 요약', '코드 블록', '줄표', '각주 [n]은 자료에서 가져온 사실', '해요체']) assert.ok(text.includes(needle), needle);
  assert.ok(draftMessages({ topic: { text: '주제' }, outline: { thesis: '논점', outline: [] }, packText: '자료', previous: '이전', expand: true })[0].content.includes('문단을 보강해 늘려'));
  const expand = draftMessages({ topic: { text: '주제' }, outline: { thesis: '논점', outline: [] }, packText: '자료', previous: '이전', expand: true, currentLength: 812 })[0].content;
  assert.ok(expand.includes('지금 본문은 812자예요') && expand.includes('2,500자 이상') && expand.includes('지우지 말고'));
});

test('only dash characters outside quotation marks change; spaced hyphens, lists, ranges, options and rules survive', () => {
  for (const kept of ['  - 중첩 항목 [2]', '1 - 2', '2023 - 2024', '옵션 --headless', '---', '«A — B»', '“A — B”', '‘A – B’', '"A ― B"']) assert.equal(autoCorrect({ head, body: kept }).body, kept.trim(), kept);
  assert.equal(autoCorrect({ head, body: '앞 — 뒤 «A — B» 끝 — 끝' }).body, '앞, 뒤 «A — B» 끝, 끝');
  assert.equal(autoCorrect({ head: { title: '«A — B» 와 C — D', summary: 's', tags: [] }, body: '본문' }).head.title, '«A — B» 와 C, D');
});

test('the style check flags dash characters and inline spaced hyphens but not list markers or ranges without spaces', () => {
  const gate = body => runGate({ head: goodDraft().head, body, pack: pack(), leakGuard: createLeakGuard() }).results.find(r => r.code === 'style');
  const base = goodDraft().body;
  assert.equal(gate(base + '\n\n- 첫째예요\n  - 둘째예요\n').level, 'pass');
  assert.equal(gate(base + '\n\n앞 — 뒤예요.').level, 'warn');
  assert.equal(gate(base + '\n\n앞 - 뒤예요.').level, 'warn');
});

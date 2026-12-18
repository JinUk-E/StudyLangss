import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSpots, applySpotFixes, pruneSpots, prunedWarning } from '../lib/insight/spots.mjs';
import { LIMITS } from '../lib/stella-research/limits.mjs';
import { bodyParagraphs } from '../lib/insight-render.mjs';
import { autoCorrect } from '../lib/insight/autocorrect.mjs';

// A small body with known sentences. Every paragraph cites a footnote; the first one is the summary before the first heading.
const S1 = '이 글은 로컬 모델이 가까워진 이유를 자료로 정리해요 [1].', S2 = '그래서 천천히 살펴볼게요 [1].';
const A1 = '첫 번째 사실은 조사에서 나온 수치예요 [1].', A2 = '두 번째 사실은 현장의 이야기를 담고 있어요 [2].', A3 = '세 번째 사실은 앞으로 지켜볼 대목이에요 [3].';
const B1 = '여기서는 사람들의 변화를 짚어 볼게요 [2].', B2 = '배우는 모임이 늘고 있다고 해요 [3].';
const C1 = '조심해야 할 점도 함께 이야기해요 [4].', C2 = '출처를 확인하는 습관이 중요하다고 해요 [4].';
const body = [`${S1} ${S2}`, '## 첫째 소제목', `${A1} ${A2} ${A3}`, '## 둘째 소제목', `${B1} ${B2}`, `${C1} ${C2}`].join('\n\n');
const fail = (code, spots) => ({ results: [{ code, level: 'fail', detail: '', spots }] });
const copy = text => fail('copy_overlap', [{ window: text.replace(/\s*\[\d+\]/g, '').replace(/\s+/g, ' ').slice(0, 20) }]);
const spotsFor = (text, b = body) => findSpots({ body: b, gate: copy(text) });
const many = (...lists) => lists.flat().map((s, i) => ({ ...s, id: i + 1 }));
const notes = text => text.match(/\[\d+\]/g) || [];

test('taking out one sentence takes its footnote with it and leaves the rest as it was', () => {
  const spots = spotsFor(A2), r = pruneSpots(body, spots, { originalLength: body.length });
  assert.equal(spots.length, 1); assert.equal(spots[0].kind, 'sentence'); assert.equal(spots[0].sentence, A2);
  assert.ok(r.ok, r.reason); assert.ok(!r.body.includes(A2)); assert.ok(r.body.includes(`${A1} ${A3}`));
  assert.equal(notes(r.body).length, notes(body).length - 1); assert.deepEqual(r.pruned, [{ code: 'copy_overlap', para: 2, chars: A2.length }]);
  assert.equal(r.body.replace(`${A1} ${A3}`, `${A1} ${A2} ${A3}`), body);
});

test('a paragraph left too short or without a footnote goes whole', () => {
  const short = body.replace(B2, '짧아요.'), r = pruneSpots(short, spotsFor(B1, short), { originalLength: short.length });
  assert.ok(r.ok, r.reason); assert.ok(!r.body.includes(B1) && !r.body.includes('짧아요'));
  assert.equal(bodyParagraphs(r.body).length, bodyParagraphs(short).length - 1);
  const bare = body.replace(B2, '각주 없이 길게 이어지는 문장이라서 마흔 글자를 넘기지만 근거가 달려 있지 않아요.'), r2 = pruneSpots(bare, spotsFor(B1, bare), { originalLength: bare.length });
  assert.ok(r2.ok, r2.reason); assert.ok(!r2.body.includes('각주 없이 길게'));
  assert.equal(r2.pruned.length, 1); assert.ok(r2.pruned[0].chars >= B1.length);
});

test('a heading goes when all its paragraphs go; a heading flagged by itself goes alone', () => {
  const wide = body.replace('## 둘째 소제목', '다른 문단도 첫째 소제목 아래에 있어요 [1].\n\n## 둘째 소제목');
  const r = pruneSpots(wide, many(spotsFor(B1, wide), spotsFor(B2, wide), spotsFor(C1, wide), spotsFor(C2, wide)), { originalLength: 100000 });
  assert.ok(r.ok, r.reason); assert.ok(!r.body.includes('## 둘째 소제목') && r.body.includes('## 첫째 소제목') && !r.body.includes(B1) && !r.body.includes(C2));
  // a number in a heading line: only the heading line leaves, the paragraphs below stay (they join the section before)
  const numbered = body.replace('## 둘째 소제목', '## 2031년의 전망'), heading = findSpots({ body: numbered, gate: fail('facts', [{ heading: true, token: '2031' }]) });
  assert.deepEqual(heading.map(s => [s.kind, s.para]), [['heading', 0]]);
  const h = pruneSpots(numbered, heading, { originalLength: numbered.length });
  assert.ok(h.ok, h.reason); assert.ok(!h.body.includes('2031') && h.body.includes(B1) && h.body.includes(C1));
});

test('a post that fell apart is not pruned: over a quarter gone, the summary gone whole, or fewer than three paragraphs left', () => {
  const quarter = pruneSpots(body, many(spotsFor(A1), spotsFor(A2), spotsFor(A3), spotsFor(B1)), { originalLength: body.length });
  assert.equal(quarter.ok, false); assert.match(quarter.reason, /^빼면 글이 무너져요: 뺀 글자가 처음의 25%를 넘어요/); assert.equal(quarter.body, body);
  assert.equal(pruneSpots(body, spotsFor(A2), { originalLength: body.length, prunedBefore: 10000 }).ok, false);
  const summary = pruneSpots(body, many(spotsFor(S1), spotsFor(S2)), { originalLength: 10000 }), kept = pruneSpots(body, spotsFor(S2), { originalLength: 10000 });
  assert.equal(summary.ok, false); assert.match(summary.reason, /요약 문단/); assert.ok(kept.ok, kept.reason);
  const small = [`${S1} ${S2}`, '## 소제목', '두 번째 문단도 마흔 글자를 넘기도록 길게 써요 [2].', `${A1} 더 있어요 [1].`].join('\n\n'), two = pruneSpots(small, spotsFor('두 번째 문단도 마흔 글자를 넘기도록 길게 써요 [2].', small), { originalLength: 10000 });
  assert.equal(two.ok, false); assert.match(two.reason, /남은 문단이 2개/);
});

test('footnote numbers are never renumbered', () => {
  const r = pruneSpots(body, spotsFor(B1), { originalLength: body.length });
  assert.ok(r.ok); assert.deepEqual([...new Set(notes(r.body))].sort(), ['[1]', '[2]', '[3]', '[4]']);
  const r2 = pruneSpots(body, many(spotsFor(B1), spotsFor(B2)), { originalLength: body.length });
  assert.ok(r2.ok, r2.reason); assert.ok(r2.body.includes(A3) && r2.body.includes('[4]'));   // [3] still points at the third source in the sentence that kept it
});

test('a cross-check sentence quoted a little differently still finds its sentence; one that cannot be found flags the whole paragraph', () => {
  const review = problems => ({ verdict: 'block', problems });
  const near = findSpots({ body, review: review([{ para: 2, at: 2, kind: 'unsupported', text: '두 번째 사실은 현장 이야기를 담고 있어요' }]) });
  assert.deepEqual(near.map(s => [s.kind, s.para, s.sentence, s.codes]), [['sentence', 2, A2, ['unsupported']]]);
  const lost = findSpots({ body, review: review([{ para: 2, at: 2, kind: 'unsupported', text: '전혀 다른 말을 지어낸 문장이에요 zzz qqq' }]) });
  assert.deepEqual(lost.map(s => [s.kind, s.para]), [['paragraph', 2]]); assert.ok(lost[0].sentence.includes(A1) && lost[0].sentence.includes(A3));
  // invented numbers: the sentence that holds the number (commas ignored); partial: the sentence named by the cross-check
  const money = body.replace(A3, '모금은 1,476,000달러였어요 [3].');
  assert.deepEqual(findSpots({ body: money, review: review([{ para: 2, at: 2, kind: 'invented', text: '1476000' }]) }).map(s => s.sentence), ['모금은 1,476,000달러였어요 [3].']);
  assert.deepEqual(findSpots({ body, review: review([{ para: 2, at: 2, kind: 'partial', text: '자료의 일부만 뒷받침해요', sentence: A1 }]) }).map(s => [s.kind, s.codes]), [['sentence', ['partial']]]);
  // a private name is never a spot, and a review that passed has none
  assert.deepEqual(findSpots({ body, review: review([{ para: 2, at: 2, kind: 'private', text: '김철수' }]) }), []);
  assert.deepEqual(findSpots({ body, review: { verdict: 'pass', problems: [] } }), []);
  // an old review without `at` counted only the paragraphs of 40 characters or more
  assert.equal(findSpots({ body, review: review([{ para: 1, kind: 'unsupported', text: S1 }]) })[0].para, 1);
});

test('model fixes: a plain cited sentence goes in; a wrong footnote, two sentences, too long, a list mark or null stay for the removal step', () => {
  const [spot] = spotsFor(A2), fix = text => applySpotFixes(body, [spot], [{ id: spot.id, text }]);
  const good = '현장의 이야기를 자기 말로 풀어 쓴 문장이에요 [2].';
  assert.equal(fix(good), body.replace(A2, good));
  for (const bad of ['각주 번호가 문단 밖이에요 [4].', '각주가 아예 없는 문장이에요.', '문장이 둘이에요 [2]. 정말로 둘이에요 [2].', `${'가'.repeat(LIMITS.spot.sentenceChars)} [2].`, '- 목록 표지가 붙었어요 [2].', '## 소제목처럼 써요 [2].', '줄이\n바뀌어요 [2].', null, '', 42]) assert.equal(fix(bad), body, String(bad).slice(0, 20));
  assert.equal(applySpotFixes(body, [spot], [{ id: 99, text: good }]), body);
  // a heading keeps its prefix, stays short and takes no footnote
  const numbered = body.replace('## 둘째 소제목', '## 2031년의 전망'), [h] = findSpots({ body: numbered, gate: fail('facts', [{ heading: true, token: '2031' }]) });
  assert.equal(applySpotFixes(numbered, [h], [{ id: h.id, text: '앞으로의 전망' }]), numbered.replace('## 2031년의 전망', '## 앞으로의 전망'));
  for (const bad of ['전망 [2]', '끝에 마침표가 있어요.', '가'.repeat(41)]) assert.equal(applySpotFixes(numbered, [h], [{ id: h.id, text: bad }]), numbered);
});

test('the caution line counts the removed sentences by code', () => {
  assert.equal(prunedWarning([{ code: 'copy_overlap', para: 2, chars: 20 }, { code: 'unsupported', para: 3, chars: 30 }, { code: 'unsupported', para: 5, chars: 12 }]), 'pruned: 검사에 걸린 문장 3개를 뺐어요(copy_overlap 1, unsupported 2)');
});

test('a heading with no blank line around it is separated mechanically first, so editing sentences keeps the order of the post', () => {
  const raw = `${S1} ${S2}\n## 첫째 소제목\n${A1} ${A2}\n## 둘째 소제목\n${B1} ${B2}\n${C1} ${C2}`;
  const fixed = autoCorrect({ head: { title: 't', summary: 's', tags: [] }, body: raw });
  assert.ok(fixed.fixes.includes('heading_gap')); assert.equal(fixed.body, `${S1} ${S2}\n\n## 첫째 소제목\n\n${A1} ${A2}\n\n## 둘째 소제목\n\n${B1} ${B2}\n${C1} ${C2}`);
  assert.equal(autoCorrect({ head: { title: 't', summary: 's', tags: [] }, body: fixed.body }).fixes.includes('heading_gap'), false);
  const [spot] = spotsFor(A2, fixed.body), out = applySpotFixes(fixed.body, [spot], [{ id: spot.id, text: '현장의 이야기를 풀어 쓴 문장이에요 [2].' }]);
  assert.equal(out, fixed.body.replace(A2, '현장의 이야기를 풀어 쓴 문장이에요 [2].'));
});

test('a fix may not grow far beyond the sentence it replaces', () => {
  const [spot] = spotsFor(A2), long = `${'아주 길게 풀어 쓴 설명이에요 '.repeat(8)}[2].`;
  assert.ok(long.length < LIMITS.spot.sentenceChars && long.length > A2.length * 1.5);
  assert.equal(applySpotFixes(body, [spot], [{ id: spot.id, text: long }]), body);
});

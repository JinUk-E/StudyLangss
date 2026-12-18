import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../lib/insight/gate.mjs';
import { runReview } from '../lib/insight/review.mjs';
import { findSpots, isUncitedSentence } from '../lib/insight/spots.mjs';
import { draftMessages, spotMessages } from '../lib/insight/writer.mjs';
import { bodyParagraphs } from '../lib/insight-render.mjs';
import { autoCorrect } from '../lib/insight/autocorrect.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { goodDraft, pack, fakeUpstream } from './fixtures/insight-fixture.mjs';

// Spec §8.8: a footnote is a promise that the sentence is in the sources, so only footnoted sentences are cross-checked.
const signal = new AbortController().signal, leakGuard = createLeakGuard();
const SENTENCE_END = /(?<=[.!?])\s+/;
const hasNote = s => /\[\d{1,2}\]/.test(s);
const strip = s => s.replace(/\s*\[\d{1,2}\]/g, '').trim();
const paragraphOf = messages => messages[1].content.split('문단:\n')[1].split('\n\n자료:')[0];
const paragraphs = body => bodyParagraphs(body).filter(p => p.length >= 40);
/** The interpretation sentences of the fixture (it already writes them without a footnote): the sentences a sloppy cross-check model flags anyway. */
const INTERP = new Set(paragraphs(goodDraft().body).flatMap(p => p.split(SENTENCE_END)).filter(s => !hasNote(s)).map(strip));
/** The #5E85 shape: the same post, but every interpretation sentence carries a footnote too (what the old instruction produced). */
const oldStyle = () => goodDraft().body.split('\n\n').map(p => p.startsWith('#') ? p : p.split(SENTENCE_END).map(s => hasNote(s) ? s : s.replace(/([.!?])$/, ' [1]$1')).join(' ')).join('\n\n');
/** A cross-check model that judges every sentence it recognises as an interpretation «partial» and every other sentence «yes». */
const sloppy = (signal_, messages) => JSON.stringify({ claims: paragraphOf(messages).split(SENTENCE_END).map(s => ({ sentence: strip(s), sourceIds: [1], support: INTERP.has(strip(s)) ? 'partial' : 'yes' })), invented: [], private: [] });
const review = (body, script, extra = {}) => runReview({ upstream: fakeUpstream({ script: { review: script } }), model: 'gemma', body, pack: pack(), signal, ...extra });

test('the fixture really has interpretation sentences without a footnote in more than 30% of the paragraphs', () => {
  const ps = paragraphs(goodDraft().body), withInterp = ps.filter(p => p.split(SENTENCE_END).some(s => INTERP.has(strip(s))));
  assert.ok(INTERP.size > 5 && withInterp.length / ps.length > 0.3, `${withInterp.length}/${ps.length}`);
});

test('interpretation sentences (no footnote) that come back in claims are ignored and do not block', async () => {
  const result = await review(goodDraft().body, sloppy);
  assert.equal(result.verdict, 'pass'); assert.deepEqual(result.problems, []);
  assert.ok(result.verdicts.every(v => v.verdict.claims.length === 0), 'no partial claim is kept');
  const no = await review(goodDraft().body, (s, m) => JSON.stringify({ claims: paragraphOf(m).split(SENTENCE_END).filter(x => !hasNote(x)).map(x => ({ sentence: strip(x), sourceIds: [1], support: 'no' })), invented: [], private: [] }));
  assert.equal(no.verdict, 'pass', 'a «no» on a sentence without a footnote is dropped too');
});

test('a model that disobeys and footnotes the interpretation sentences is caught as before (fix, with the sentences listed)', async () => {
  const body = oldStyle();
  assert.ok(paragraphs(body).every(p => hasNote(p)));
  const result = await review(body, sloppy);
  assert.equal(result.verdict, 'fix');
  const partial = result.problems.filter(p => p.kind === 'partial');
  assert.ok(partial.length > 0 && partial.every(p => INTERP.has(strip(p.sentence))));
  const spots = findSpots({ body, review: result });
  assert.ok(spots.length > 0 && spots.every(s => s.kind === 'sentence' && s.codes.includes('partial')));
});

test('a footnoted fact sentence that is only partly supported is still a rewrite target', async () => {
  const body = goodDraft().body, last = p => p.split(SENTENCE_END).at(-1);
  const result = await review(body, (s, m) => JSON.stringify({ claims: [{ sentence: strip(last(paragraphOf(m))), sourceIds: [1], support: 'partial' }], invented: [], private: [] }));
  assert.equal(result.verdict, 'fix');
  assert.ok(result.problems.every(p => p.kind === 'partial' && hasNote(last(paragraphOf([null, { content: `문단:\n${bodyParagraphs(body)[p.at - 1]}\n\n자료:` }])))));
  const hit = findSpots({ body, review: result });
  assert.ok(hit.length > 0 && hit.every(s => hasNote(s.sentence)));
  const one = await review(body, (s, m) => paragraphOf(m).includes('먼저 사실부터') ? JSON.stringify({ claims: [{ sentence: '조사에 참여한 개발자 1200명 가운데 38퍼센트가 로컬 모델을 쓴다고 답했고, 배경으로는 메모리가 넉넉한 노트북이 늘어난 점이 꼽혔어요', sourceIds: [1], support: 'no' }], invented: [], private: [] }) : JSON.stringify({ claims: [], invented: [], private: [] }));
  assert.equal(one.verdict, 'block'); assert.equal(one.problems[0].kind, 'unsupported');
});

test('a claim that matches no sentence of the paragraph is kept, not dropped', async () => {
  const result = await review(goodDraft().body, () => JSON.stringify({ claims: [{ sentence: '전혀 다른 말이에요 xyz', sourceIds: [1], support: 'no' }], invented: [], private: [] }));
  assert.equal(result.verdict, 'block');
  assert.equal(isUncitedSentence('앞 문장이에요 [1]. 뒤 문장이에요.', '뒤 문장이에요.'), true);
  assert.equal(isUncitedSentence('앞 문장이에요 [1]. 뒤 문장이에요.', '앞 문장이에요'), false);
  assert.equal(isUncitedSentence('앞 문장이에요 [1]. 뒤 문장이에요.', '전혀 다른 말 qqq'), false);
});

test('an invented fact in a sentence without a footnote still blocks, through the invented list and through facts', async () => {
  const sentence = '시장 규모는 4,321억 원까지 커졌다는 말도 있어요.';
  const body = goodDraft().body.replace('이런 접근은 숫자보다 맥락을 함께 보라는 제안으로 읽혀요 [1].', `이런 접근은 숫자보다 맥락을 함께 보라는 제안으로 읽혀요 [1]. ${sentence}`);
  assert.ok(body.includes(sentence));
  const gate = runGate({ head: goodDraft().head, body, pack: pack(), leakGuard, recent: [] });
  const facts = gate.results.find(r => r.code === 'facts');
  assert.equal(facts.level, 'fail'); assert.match(facts.detail, /4,321/);
  const spots = findSpots({ body, gate });
  assert.ok(spots.some(s => s.sentence.includes('4,321') && s.codes.includes('facts')));
  const blocked = await review(body, (s, m) => paragraphOf(m).includes('4,321') ? JSON.stringify({ claims: [], invented: ['4,321억 원'], private: [] }) : JSON.stringify({ claims: [], invented: [], private: [] }));
  assert.equal(blocked.verdict, 'block'); assert.equal(blocked.problems[0].kind, 'invented');
  assert.ok(findSpots({ body, review: blocked }).some(s => s.sentence.includes('4,321') && s.codes.includes('invented')));
});

test('a number in an uncited paragraph is still looked up in all sources, and three paragraphs with no footnote at all still fail citations (one or two only warn, as before)', () => {
  const run = body => runGate({ head: goodDraft().head, body, pack: pack(), leakGuard, recent: [] });
  const bare = '각주가 하나도 없는 문단이에요. 이 문단은 서른 글자를 훨씬 넘기는 길이로 쓰였어요. 그래서 인용 검사에 걸려야 해요.';
  const base = goodDraft().body, withBare = `${base}\n\n${bare}\n\n${bare}\n\n${bare}`;
  assert.ok(run(withBare).results.some(r => r.code === 'citations' && r.level === 'fail'));
  const uncitedNumber = run(`${base}\n\n각주 없는 문단에 자료에 없는 숫자 98765가 들어 있어요. 이 문단은 인용 검사에도 걸려요.`);
  assert.ok(uncitedNumber.results.some(r => r.code === 'facts' && r.level === 'fail'));
});

test('writing instructions: footnotes only on facts, at least one fact sentence per paragraph, no new facts in interpretations', () => {
  const outline = { thesis: '논점', outline: [] }, topic = { text: '주제' };
  const task = messages => messages[0].content;
  for (const t of [draftMessages({ topic, outline, packText: 'x' }), draftMessages({ topic, outline, packText: 'x', problems: ['a'], previous: 'p' }), draftMessages({ topic, outline, packText: 'x', expand: true, previous: 'p' })].map(task)) {
    assert.ok(t.includes('각주 [n]은 자료에서 가져온 사실') && t.includes('해석·연결·전망·마무리 문장에는 각주를 붙이지 않아요'), t.slice(-300));
  }
  assert.ok(task(draftMessages({ topic, outline, packText: 'x' })).includes('요약 문단을 포함해 모든 문단에 각주 단 사실 문장이 하나 이상') && task(draftMessages({ topic, outline, packText: 'x' })).includes('자료에 없는 숫자·고유명사·날짜를 넣지 않아요'));
  const spot = task(spotMessages({ topic, spots: [{ id: 1, kind: 'sentence', sentence: 's', hint: 'h', paragraph: 'p', cites: [] }], pack: pack() }));
  assert.ok(spot.includes('사실 문장이므로') && spot.includes('각주를 피하는 일은 하지 않아요'));
});

test('footnote spellings are normalised before the checks, and a double space before a footnote keeps it with its sentence', () => {
  const fixed = autoCorrect({ head: goodDraft().head, body: '첫 문장이에요 ［1］. 둘째 문장이에요 [1, 2]. 셋째 문장이에요 [3，4].' });
  assert.equal(fixed.body, '첫 문장이에요 [1]. 둘째 문장이에요 [1][2]. 셋째 문장이에요 [3][4].'); assert.ok(fixed.fixes.includes('footnote'));
  assert.equal(autoCorrect({ head: goodDraft().head, body: '그대로예요 [1].' }).fixes.includes('footnote'), false);
  assert.equal(isUncitedSentence('앞 문장이에요.  [1] 뒤 문장이에요.', '앞 문장이에요.'), false);
});

test('an uncited «no» with a digit or a quotation mark blocks; a pure interpretation «no» or «partial» is dropped', async () => {
  const body = goodDraft().body, target = '이런 접근은 숫자보다 맥락을 함께 보라는 제안으로 읽혀요';
  const make = (sentence, support) => (s, m) => paragraphOf(m).includes(target) ? JSON.stringify({ claims: [{ sentence, sourceIds: [1], support }], invented: [], private: [] }) : JSON.stringify({ claims: [], invented: [], private: [] });
  const withSentence = extra => body.replace(`${target} [1].`, `${target} [1]. ${extra}`);
  const num = 'X사는 3배 늘 것으로 보여요.', quote = '한 연구자는 “곧 끝난다”고 말할 것 같아요.', plain = '앞으로 더 쉬워질 것으로 보여요.';
  for (const [sentence, support, verdict] of [[num, 'no', 'block'], [quote, 'no', 'block'], [plain, 'no', 'pass'], [num, 'partial', 'pass'], [plain, 'partial', 'pass']]) {
    const result = await review(withSentence(sentence), make(sentence.replace(/\.$/, ''), support));
    assert.equal(result.verdict, verdict, `${sentence} ${support}`);
  }
});

test('an old stored verdict with a partial claim on an uncited sentence is cleaned when it is reused', async () => {
  const body = goodDraft().body, ps = paragraphs(body);
  const uncited = ps.map(p => p.split(SENTENCE_END).find(s => !hasNote(s))).find(Boolean), host = ps.find(p => p.includes(uncited));
  const previous = ps.map(text => ({ text, verdict: { claims: text === host ? [{ sentence: strip(uncited), sourceIds: [1], support: 'partial' }] : [], invented: [], private: [] } }));
  const result = await review(body, () => { throw new Error('no model call expected'); }, { previous });
  assert.equal(result.verdict, 'pass'); assert.ok(result.verdicts.every(v => v.verdict.claims.length === 0));
});

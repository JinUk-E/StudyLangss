import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../lib/insight/gate.mjs';
import { runReview } from '../lib/insight/review.mjs';
import { findSpots } from '../lib/insight/spots.mjs';
import { writingRules } from '../lib/insight/writer.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { goodDraft, pack, fakeUpstream } from './fixtures/insight-fixture.mjs';

// Spec §8.9: a wrong «invented» flag is dropped against the sources, an «invented» without a digit or quotation is graded like «partial», and writing rules copied into the post are caught.
const signal = new AbortController().signal, leakGuard = createLeakGuard();
const paragraphOf = messages => messages[1].content.split('문단:\n')[1].split('\n\n자료:')[0];
const empty = { claims: [], invented: [], private: [] };
const review = (body, script, extra = {}) => runReview({ upstream: fakeUpstream({ script: { review: script } }), model: 'gemma', body, pack: extra.pack ?? pack(), signal, ...extra });
const FACT = '먼저 사실부터';   // the paragraph of the fixture that cites only [1]
/** The #5E85 shape: the first source holds «3년 TCO», «2~3년» and «최근»; the model flags them anyway. */
const withTerms = () => pack().map(s => s.n === 1 ? { ...s, text: `${s.text} 도입 후 3년 TCO를 비교하면 2~3년 안에 차이가 보인다. 최근 자료다.` } : s);
const flag = invented => (_s, m) => JSON.stringify({ ...empty, invented: paragraphOf(m).includes(FACT) ? invented : [] });

test('an «invented» string that is in the cited sources is dropped, with spacing, quotes, full-width and comma differences ignored', async () => {
  const result = await review(goodDraft().body, flag(['3년 TCO', '3년', '2~3년', '“최근”', '３년  TCO', '1,200명']), { pack: withTerms() });
  assert.equal(result.verdict, 'pass', JSON.stringify(result.problems));
  assert.deepEqual(result.verdicts.flatMap(v => v.verdict.invented), []);
});

test('an «invented» string that is only in a source the paragraph does not cite stays; a paragraph that cites none is matched against all sources', async () => {
  const body = goodDraft().body, onlyIn2 = pack().map(s => s.n === 2 ? { ...s, text: `${s.text} 사무실 임대료 77만 원.` } : s);
  const kept = await review(body, flag(['임대료 77만 원']), { pack: onlyIn2 });
  assert.equal(kept.verdicts.filter(v => v.verdict.invented.length).length, 1);
  const bare = '요즘 로컬 언어 모델 이야기가 부쩍 많이 들려요. 임대료 77만 원 이야기도 나와요.';
  const dropped = await review(bare, () => JSON.stringify({ ...empty, invented: ['임대료 77만 원'] }), { pack: onlyIn2 });
  assert.deepEqual(dropped.verdicts[0].verdict.invented, []);
});

test('a plain word that is only in a source the paragraph does not cite is dropped; a number in the same place stays', async () => {
  const onlyIn2 = pack().map(s => s.n === 2 ? { ...s, text: `${s.text} 최근 77년 일이다.` } : s);
  const result = await review(goodDraft().body, flag(['최근', '77년']), { pack: onlyIn2 });
  assert.deepEqual(result.verdicts.flatMap(v => v.verdict.invented), ['77년']);
});

test('a reused verdict is cleaned the same way', async () => {
  const body = goodDraft().body, host = body.split('\n\n').find(p => p.includes(FACT));
  const previous = [{ text: host, verdict: { claims: [], invented: ['3년', '7년'], private: [] } }];
  const result = await review(body, () => JSON.stringify(empty), { pack: withTerms(), previous });
  assert.deepEqual(result.verdicts.find(v => v.text === host).verdict.invented, ['7년']);
  assert.equal(result.verdict, 'block');
});

test('an «invented» with a digit or a quotation that the sources lack still blocks', async () => {
  for (const text of ['7년', '“자료에 없는 말”']) {
    const result = await review(goodDraft().body, flag([text]), { pack: withTerms() });
    assert.equal(result.verdict, 'block', text); assert.equal(result.problems[0].kind, 'invented');
  }
});

test('an «invented» without a digit or a quotation is graded like a partial: over 30% of the paragraphs → fix on its sentence, under → pass', async () => {
  const body = goodDraft().body.replace('개인정보를 바깥 서버로', '사무실 개인정보를 바깥 서버로');
  const few = await review(body, flag(['사무실']));
  assert.equal(few.verdict, 'pass');
  const all = await review(body, () => JSON.stringify({ ...empty, invented: ['사무실'] }));
  assert.equal(all.verdict, 'fix');
  assert.ok(all.problems.every(p => p.kind === 'invented' && p.text === '사무실'));
  const spots = findSpots({ body, review: all });
  assert.ok(spots.some(s => s.kind === 'sentence' && s.sentence.includes('사무실') && s.codes.includes('invented')));
  const mixed = await review(body, () => JSON.stringify({ ...empty, invented: ['사무실', '7년'] }));
  assert.equal(mixed.verdict, 'block'); assert.ok(mixed.problems.every(p => p.text === '7년'));
});

// ---- rule_echo
const ECHO = "발행일이 확인되지 않은 자료는 '최근'으로 단정하지 않고, 사실 관계만 인용하는 것이 신중해요 [5].";
const gate = (sentence, rules = writingRules()) => runGate({ head: goodDraft().head, body: `${goodDraft().body}\n\n${sentence}`, pack: pack(), leakGuard, rules }).results.find(r => r.code === 'rule_echo');

test('the rules come from the writing guide and the format rules', () => {
  const rules = writingRules();
  assert.ok(rules.some(r => r.includes('발행일을 확인하지 못한 자료를')) && rules.some(r => r.includes('모든 문장을 해요체')));
});

test('a rule put into other words is caught by the key-word table (the 40-character window alone does not see it)', () => {
  const rules = writingRules().join(' ').replace(/\s+/g, ' '), plain = ECHO.replace(/\s*\[\d+\]/, '');
  for (let i = 0; i + 40 <= plain.length; i++) assert.ok(!rules.includes(plain.slice(i, i + 40)));
  const result = gate(ECHO);
  assert.equal(result.level, 'fail'); assert.equal(result.code, 'rule_echo');
});

test('a rule copied word for word is caught by the 40-character window', () => {
  const rules = writingRules(), rule = rules.find(r => r.startsWith('사실은 여전히'));
  assert.ok(rule && !/발행일|각주|해요체|소제목/.test(rule), 'a rule sentence without a key word');
  assert.equal(gate(`${rule.slice(0, 60)} [1].`).level, 'fail');
});

test('a normal sentence passes, with or without rules; the key words alone do not catch', () => {
  for (const ok of ['최근 발표된 자료에 따르면 로컬 모델을 쓰는 개발자가 늘었다고 해요 [1].', '이 조사의 발행일은 3월이고 최근 자료로 보여요 [1].', '소제목 아래의 글도 같은 방식으로 읽혀요 [2].']) assert.equal(gate(ok).level, 'pass', ok);
  assert.equal(gate(ECHO, []).level, 'pass');
});

test('a rule_echo sentence is a sentence-level spot', () => {
  const body = `${goodDraft().body}\n\n로컬 모델 이야기를 한 번 더 정리해요. ${ECHO} 마지막으로 한 번 더 확인해요 [1].`;
  const g = runGate({ head: goodDraft().head, body, pack: pack(), leakGuard, rules: writingRules() });
  const spots = findSpots({ body, gate: g });
  assert.deepEqual(spots.map(s => [s.kind, s.codes[0]]), [['sentence', 'rule_echo']]);
  assert.ok(spots[0].sentence.startsWith('발행일이'));
});

// ---- review fixes of §8.9
test('a flag is matched as a whole number or word, not inside a longer one; a one-character flag is never dropped', async () => {
  const text = pack().map(s => s.n === 1 ? { ...s, text: `${s.text} 2025년에 38퍼센트가 said 했다. 3.5년도 있다.` } : s);
  const result = await review(goodDraft().body, flag(['5년', '8퍼센트', '3', 'ai', '38퍼센트', '2025년']), { pack: text });
  assert.deepEqual(result.verdicts.flatMap(v => v.verdict.invented), ['5년', '8퍼센트', '3', 'ai']);
});

test('a full-width number still blocks, and a Latin name no source holds blocks while a Korean plain word only grades', async () => {
  assert.equal((await review(goodDraft().body, flag(['３７년']))).verdict, 'block');
  assert.equal((await review(goodDraft().body, flag(['GPU']))).verdict, 'block');
  assert.equal((await review(goodDraft().body, flag(['사무실']))).verdict, 'pass');
  const held = pack().map(s => s.n === 3 ? { ...s, text: `${s.text} GPU 이야기.` } : s);
  assert.equal((await review(goodDraft().body, flag(['GPU']), { pack: held })).verdict, 'pass');
});

test('ordinary sentences with the same key words as a rule pass; the #5E85 sentence and a quoted one are caught', () => {
  for (const ok of ['최근 발행일 기준으로 보면 이 매체는 휴간 없이 매주 글을 냈어요 [1].', '연말 발행일이 최근 몇 년 사이 앞당겨졌다고 해요 [1].', '이 설명서는 해요체 문장으로 쓰여 있어서 읽기 편해요 [2].', '각주를 다는 습관은 독자와의 약속으로 이어진다고 해요 [2].']) assert.equal(gate(ok).level, 'pass', ok);
  assert.equal(gate(ECHO).level, 'fail');
  assert.equal(gate('발행일이 확인되지 않은 자료는 “최근”으로 단정하지 않는 것이 좋아요 [5].').level, 'fail');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../lib/insight/gate.mjs';
import { runReview } from '../lib/insight/review.mjs';
import { parseDraft, parseOutline, parseQueries } from '../lib/insight/writer.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { LIMITS } from '../lib/stella-research/limits.mjs';
import { extractJson } from '../lib/stella-research/model.mjs';
import { goodDraft, pack, fakeUpstream, draftText } from './fixtures/insight-fixture.mjs';

const leakGuard = createLeakGuard();
const gate = (change = {}) => { const d = goodDraft(), head = { ...d.head, ...(change.head || {}) }, body = change.body ?? d.body; return runGate({ head, body, pack: change.pack ?? pack(), leakGuard, recent: change.recent || [] }); };
const failing = result => result.results.filter(r => r.level === 'fail').map(r => r.code);
const warning = result => result.results.filter(r => r.level === 'warn').map(r => r.code);

test('a good draft passes all eleven rows of the mechanical check', () => {
  const result = gate();
  assert.equal(result.ok, true, result.reasons.join('\n')); assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.results.map(r => r.code), ['length', 'format', 'citations', 'facts', 'quote_size', 'copy_overlap', 'leak_terms', 'secret_pattern', 'style', 'repetition', 'duplicate']);
});

test('length, format, citations and facts fail on their fixtures', () => {
  const { body } = goodDraft();
  assert.deepEqual(failing(gate({ body: body.slice(0, 800) })).includes('length'), true);
  assert.ok(failing(gate({ head: { title: 'x'.repeat(81) } })).includes('length'));
  for (const bad of [body + '\n\n<script>alert(1)</script>', body + '\n\n[자세히](https://x.example.org)', body + '\n\n![그림](a.png)', body + '\n\n| a | b |\n| - | - |', ]) assert.ok(failing(gate({ body: bad })).includes('format'), bad.slice(-30));
  for (const soft of [body + '\n\n```js\nx\n```', '# 큰 제목\n' + body, body + '\n\n#### 넷째 제목']) { const r = gate({ body: soft }); assert.ok(warning(r).includes('format') && !failing(r).includes('format') && r.ok, soft.slice(-30)); }
  assert.ok(failing(gate({ head: { tags: ['a', 'b', 'c', 'd', 'e', 'f'] } })).includes('format'));
  assert.ok(failing(gate({ body: body.replaceAll('[3]', '[9]') })).includes('citations'));
  // length: outside 1,200~5,000 blocks, inside but outside the 2,500~3,500 target only warns
  const mid = body.split('\n\n').slice(0, 16).join('\n\n'); assert.ok(mid.length > 1200 && mid.length < 2500);
  assert.ok(gate({ body: mid }).ok && warning(gate({ body: mid })).includes('length'));
  const long = [body, ...Array.from({ length: 5 }, (_, i) => `덧붙인 이야기 ${'가나다라마바사아자차카타파하'.repeat(18)}${i}번째 문단이에요 [1].`)].join('\n\n'); assert.ok(long.length > 3500 && long.length < 5000);
  assert.ok(warning(gate({ body: long })).includes('length') && !failing(gate({ body: long })).includes('length'));
  assert.ok(failing(gate({ body: long + '\n\n' + long.slice(0, 1500) })).includes('length'));
  // bare paragraphs: one or two warn, three block
  const bare = n => body + Array.from({ length: n }, (_, i) => `\n\n각주가 없는 문단 ${i}번이에요 ${'가'.repeat(30)} 이렇게 끝나요.`).join('');
  assert.ok(warning(gate({ body: bare(2) })).includes('citations') && !failing(gate({ body: bare(2) })).includes('citations'));
  assert.ok(failing(gate({ body: bare(3) })).includes('citations'));
  assert.ok(failing(gate({ body: body.replace(/ \[2\]/g, '').replace(/ \[3\]/g, '') })).includes('citations'));
  const sameDomain = pack().map(s => ({ ...s, url: s.url.replace(/https:\/\/\w+\./, 'https://one.') }));
  assert.ok(failing(gate({ pack: sameDomain })).includes('citations'));
  assert.ok(failing(gate({ pack: pack().map(s => ({ ...s, method: 'snippet' })) })).includes('citations'));
  assert.ok(failing(gate({ body: body.replace('38퍼센트', '57퍼센트') })).includes('facts'));
  assert.ok(failing(gate({ body: body.replace('64기가바이트', '128기가바이트') })).includes('facts'));
  assert.equal(runGate({ ...{ head: goodDraft().head, body: body.replace('38퍼센트', '57퍼센트'), pack: pack(), leakGuard }, strictFacts: false }).results.find(r => r.code === 'facts').level, 'warn');
});

test('quote size, copied sentences, leaks, secrets, style and repetition fail on their fixtures', () => {
  const { body } = goodDraft();
  assert.ok(failing(gate({ body: body + `\n\n“${'가'.repeat(160)}” [1]` })).includes('quote_size'));
  assert.ok(failing(gate({ body: body + '\n\n' + pack()[1].text.slice(0, 80) + ' [2]' })).includes('copy_overlap'));
  assert.ok(!failing(gate({ body: body + `\n\n“${pack()[1].text.slice(0, 60)}” [2] 라고 해요.` })).includes('copy_overlap'));
  for (const word of ['모래게임즈', 'ProjectHB', '유현', 'duckdns']) assert.ok(failing(gate({ body: body + `\n\n${word} 이야기도 있어요 [1].` })).includes('leak_terms'), word);
  for (const secret of ['sk-abcdefghijklmnopqrstuvwx', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'a.b@example.com', '010-1234-5678', '192.168.0.4', '/Users/jinuk/x', 'zero​width', 'bidi‮flip']) assert.ok(failing(gate({ body: body + `\n\n${secret} 이야기예요 [1].` })).includes('secret_pattern'), secret);
  // style and repetition only warn
  for (const soft of [body.replace(/요\./g, '다.'), body + '\n\n결과는 좋았어요 — 정말로요 [1].', body + '\n\n멋져요 🎉 [1].', body + '\n\n물론이죠 [1].', '<think>음</think>' + body]) { const r = gate({ body: soft }); assert.ok(warning(r).includes('style') && !failing(r).includes('style'), soft.slice(-20)); assert.ok(r.warnings.some(w => w.startsWith('style'))); }
  const sentence = '같은 문장이 그대로 다시 나오는 것은 곤란하다고 생각해요 [1].';
  { const r = gate({ body: `${body}\n\n${sentence} ${sentence}` }); assert.ok(warning(r).includes('repetition') && !failing(r).includes('repetition') && r.ok); }
});

test('a draft whose sources overlap recent posts by half or more is refused as a duplicate', () => {
  const urls = pack().map(s => s.url);
  assert.ok(failing(gate({ recent: [{ id: 'x', urls: urls.slice(0, 3) }] })).includes('duplicate'));
  assert.ok(!failing(gate({ recent: [{ id: 'x', urls: ['https://other.example.org/'] }] })).includes('duplicate'));
});

test('draft, outline and query replies are parsed strictly', () => {
  const parsed = parseDraft('```\n' + draftText(goodDraft()) + '\n```');
  assert.equal(parsed.head.title, goodDraft().head.title); assert.ok(parsed.body.startsWith('요즘'));
  for (const bad of ['본문만 있어요', '{"title":"x"}', '{"title":"x"}\n\n', '[1,2]\n\n본문']) assert.throws(() => parseDraft(bad), bad);
  assert.equal(parseOutline('{"thesis":null}', [1]).thesis, null);
  assert.throws(() => parseOutline('{"thesis":"t","outline":[{"heading":"h","points":[],"sourceIds":[7]},{"heading":"h","points":[],"sourceIds":[1]}]}', [1]));
  assert.deepEqual(parseQueries('앞말 {"queries":["a b","a b","  ","xxxxx"]} 뒷말', LIMITS), ['a b', 'xxxxx']);
  assert.deepEqual(extractJson('```json\n{"a":{"b":"}"}}\n```'), { a: { b: '}' } });
});

test('cross-check verdicts: pass, fix and block, with one retry and then an unparsable hold', async () => {
  const body = goodDraft().body, signal = new AbortController().signal;
  const review = script => runReview({ upstream: fakeUpstream({ script }), model: 'gemma', body, pack: pack(), signal });
  const claim = support => JSON.stringify({ claims: [{ sentence: 's', sourceIds: [1], support }], invented: [], private: [] });
  assert.equal((await review({ review: () => claim('yes') })).verdict, 'pass');
  assert.equal((await review({ review: () => claim('partial') })).verdict, 'fix');
  const blocked = await review({ review: () => claim('no') });
  assert.equal(blocked.verdict, 'block'); assert.equal(blocked.problems[0].kind, 'unsupported');
  assert.equal((await review({ review: () => JSON.stringify({ claims: [], invented: ['77%'], private: [] }) })).verdict, 'block');
  assert.equal((await review({ review: () => JSON.stringify({ claims: [], invented: [], private: ['홍길동'] }) })).problems[0].kind, 'private');
  let calls = 0;
  const flaky = await review({ review: () => (calls++ === 0 ? '말만 있어요' : claim('yes')) });
  assert.equal(flaky.verdict, 'pass');
  await assert.rejects(review({ review: () => '계속 JSON이 아니에요' }), e => e.code === 'review_unparsable');
});

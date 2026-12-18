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

test('a good draft passes all thirteen rows of the mechanical check', () => {
  const result = gate();
  assert.equal(result.ok, true, result.reasons.join('\n')); assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.results.map(r => r.code), ['length', 'format', 'citations', 'facts', 'quote_size', 'copy_overlap', 'rule_echo', 'leak_terms', 'secret_pattern', 'style', 'repetition', 'analysis', 'duplicate']);
});

test('a summary that never interprets gets a soft analysis warning and still passes', () => {
  const { body } = goodDraft(), flat = body.replace(/보여요|가능성이|것 같아요|뜻해요|의미해요|시사해요|해석할 수|볼 수 있어요|생각해요/g, '해요');
  const r = gate({ body: flat }); assert.ok(r.ok, r.reasons.join('\n')); assert.ok(warning(r).includes('analysis')); assert.match(r.warnings.find(w => w.startsWith('analysis')), /자료 요약에 그쳐요/);
  assert.ok(!warning(gate()).includes('analysis'));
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

// ---- layout: subheadings and short paragraphs (spec §8.5)
import { parseBody, bodyParagraphs, bodyWithoutHeadings } from '../lib/insight-render.mjs';
import { autoCorrect } from '../lib/insight/autocorrect.mjs';

test('layout: 2~4 subheadings are fine; none, one or five only warn; heading lines do not count as length or as paragraphs', () => {
  const body = goodDraft().body, plain = bodyWithoutHeadings(body);
  assert.equal((body.match(/^## /gm) || []).length, 3);
  let r = gate({ body }); assert.equal(r.ok, true); assert.deepEqual(r.warnings, []);
  const none = body.replace(/^## .*\n\n/gm, '');
  r = gate({ body: none }); assert.ok(r.ok && r.warnings.some(w => w.startsWith('format') && w.includes('소제목(##)은 2~4개예요(지금 0개)')));
  r = gate({ body: body.replace('## 사람들의 변화', '## 하나\n\n내용 [1].\n\n## 둘\n\n내용 [1].\n\n## 사람들의 변화') }); assert.ok(r.warnings.some(w => w.includes('지금 5개')));
  assert.equal(bodyParagraphs(body).some(p => /^#/.test(p)), false);
  assert.ok(plain.length < body.length && !/^## /m.test(plain));
  // a heading directly above its text (no blank line) must not hide that text from the paragraph checks
  assert.deepEqual(bodyParagraphs('## 제목\n본문이에요 [1].\n\n둘째예요 [2].'), ['본문이에요 [1].', '둘째예요 [2].']);
  // a heading line with no footnote and no polite ending is not a «bare paragraph» or a style miss
  assert.ok(!gate({ body }).results.some(x => ['citations', 'style'].includes(x.code) && x.level !== 'pass'));
});

test('layout: two or more paragraphs over four sentences warn once; one long paragraph is allowed', () => {
  const body = goodDraft().body, long = '첫째예요 [1]. 둘째예요 [1]. 셋째예요 [1]. 넷째예요 [1]. 다섯째예요 [1].';
  assert.ok(!gate({ body: body + '\n\n' + long }).warnings.some(w => w.includes('긴 문단')));
  const two = gate({ body: body + '\n\n' + long + '\n\n' + long.replace('첫째', '여섯째') });
  assert.ok(two.ok && two.warnings.some(w => w.includes('긴 문단 2개')));
});

test('layout: a ## heading with a footnote or a closing period is cleaned mechanically; # and #### still go', () => {
  const out = autoCorrect({ head: { title: '제목', summary: '요약' }, body: '## 첫 소제목 [1]\n\n문단이에요 [1].\n\n### 둘째 소제목.\n\n# 큰 제목\n\n## 멀쩡한 소제목' });
  assert.equal(out.body, '## 첫 소제목\n\n문단이에요 [1].\n\n### 둘째 소제목\n\n큰 제목\n\n## 멀쩡한 소제목');
  assert.deepEqual(out.fixes.sort(), ['heading', 'heading_note']);
});

test('render: ## becomes h2 and h3 stays h3, text stays literal, and an old post without headings renders as before', () => {
  const blocks = parseBody('요약이에요 [1].\n\n## 소제목 <b>x</b>\n본문이에요 **굵게** [2].\n\n- 하나\n- 둘\n\n### 작은 제목\n\n끝이에요.');
  assert.deepEqual(blocks.map(b => b.type), ['p', 'h2', 'p', 'list', 'h3', 'p']);
  assert.deepEqual(blocks[1].inline, [{ t: 'text', v: '소제목 <b>x</b>' }]);   // no HTML: the browser sets textContent
  assert.ok(!JSON.stringify(blocks).includes('"type":"h1"'));
  assert.deepEqual(parseBody('# 큰 제목\n\n일반 문단이에요.').map(b => b.type), ['p', 'p']);   // # is not a heading: literal text
  const old = parseBody('첫 문단이에요 [1].\n\n둘째 문단이에요 [2].\n\n셋째 문단이에요 [3].');
  assert.deepEqual(old.map(b => b.type), ['p', 'p', 'p']);
});

test('review: heading lines are not counted as paragraphs and each short paragraph is checked with only its own sources', async () => {
  const seen = [], upstream = { async capabilities() { return []; }, async *generate(_m, messages) { seen.push(messages[1].content); yield { message: { content: JSON.stringify({ claims: [{ sentence: 's', sourceIds: [1], support: 'yes' }], invented: [], private: [] }) }, done: false }; yield { done: true }; } };
  const body = goodDraft().body, review = await runReview({ upstream, model: 'm', body, pack: pack(), signal: new AbortController().signal });
  assert.equal(review.verdict, 'pass'); assert.equal(review.paragraphs, bodyParagraphs(body).filter(p => p.length >= 40).length);
  assert.ok(seen.every(text => !/^문단:\n##/.test(text)) && seen.every(text => !text.includes('문단:\n## ')));
});

test('headings skip the footnote and review checks, so they are capped: 40 characters, six at most, numbers still checked', () => {
  const body = goodDraft().body;
  const long = gate({ body: body.replace('## 숫자로 본 흐름', '## ' + '길'.repeat(41)) }); assert.ok(!long.ok && long.reasons.some(r => r.includes('소제목은 40자')));
  assert.ok(gate({ body: body.replace('## 숫자로 본 흐름', '## ' + '길'.repeat(40)) }).ok);
  const many = body.replace('## 사람들의 변화', ['하나', '둘', '셋', '넷'].map(n => `## ${n}\n\n내용이에요 [1].`).join('\n\n') + '\n\n## 사람들의 변화');
  const six = gate({ body: many }); assert.ok(!six.ok && six.reasons.some(r => r.includes('소제목은 6개까지')));   // 7 headings
  const five = gate({ body: body.replace('## 사람들의 변화', '## 하나\n\n내용이에요 [1].\n\n## 둘\n\n내용이에요 [1].\n\n## 사람들의 변화') }); assert.ok(five.ok && five.warnings.some(w => w.includes('지금 5개')));   // 5~6: soft
  const number = gate({ body: body.replace('## 숫자로 본 흐름', '## 2031년의 전망') }); assert.ok(!number.ok && number.reasons.some(r => r.startsWith('facts')));   // not in any source
  assert.ok(gate({ body: body.replace('## 숫자로 본 흐름', '## 개발자 1200명의 답') }).ok);   // 1200 is in the sources
});

// 3SCC (2026-12-16 11:00): a comma after a number is punctuation, so «$947,730,» must be found in a source that has «$947,730»
const withFigures = text => pack().map(s => s.n === 1 ? { ...s, text: `${s.text} 연구비는 $947,730 이고 지원 인원은 1,476,000 명이며 전년 대비 2.1~2.6배 늘었다.` } : s);
const figures = sentence => { const { body } = goodDraft(); return body.replace(/^(요즘 로컬.*)$/m, `$1\n\n${sentence} [1]`); };
const factsOf = result => result.results.find(r => r.code === 'facts');

test('numbers followed by a comma or period match the source (3SCC reproduction)', () => {
  const r = gate({ pack: withFigures(), body: figures('연구비는 $947,730, 지원 인원은 1,476,000, 늘어난 폭은 2.1~2.6배 정도라고 해요.') });
  assert.equal(factsOf(r).level, 'pass', factsOf(r).detail);
  const dot = gate({ pack: withFigures(), body: figures('이 조사는 2025년 이후의 흐름이고 인원은 1,476,000.') });
  assert.equal(factsOf(dot).level, 'pass', factsOf(dot).detail);
});

test('a trailing period or an unknown number still fails with a clean token in the detail', () => {
  const { body } = goodDraft();
  const wrong = gate({ pack: withFigures(), body: figures('연구비는 $41,730, 지원 인원은 1,476,000.') });
  assert.equal(factsOf(wrong).level, 'fail'); assert.match(factsOf(wrong).detail, /41,730/); assert.doesNotMatch(factsOf(wrong).detail, /41,730,|1,476,000/);
  const year = gate({ body: body.replace('38퍼센트', '2026.') }); assert.equal(factsOf(year).level, 'fail'); assert.doesNotMatch(factsOf(year).detail, /2026\./);
});

test('copy_overlap reports every copied place, one per line, with the matching 40 characters', () => {
  const { body } = goodDraft(), [, two, three] = pack().map(s => s.text);
  const copied = body.replace('## 사람들의 변화', `${two.slice(0, 70)} [2]\n\n## 사람들의 변화`).replace('## 해석과 남은 질문', `${three.slice(0, 70)} [3]\n\n## 해석과 남은 질문`);
  const result = gate({ body: copied }).results.find(r => r.code === 'copy_overlap');
  assert.equal(result.level, 'fail'); assert.equal(result.spots.length, 2);
  assert.ok(result.spots.every(s => s.window.length === 40)); assert.ok(two.includes(result.spots[0].window) && three.includes(result.spots[1].window));
  assert.match(result.detail, /^자료와 40자 이상 같은 문장이 있어요: «/);
  assert.equal(gate().results.find(r => r.code === 'copy_overlap').spots, undefined);
  // facts spots carry the paragraph number (from 1) or mark a heading
  const wrong = gate({ body: body.replace('38퍼센트', '57퍼센트').replace('## 숫자로 본 흐름', '## 2031년의 전망') }).results.find(r => r.code === 'facts');
  assert.deepEqual(wrong.spots, [{ para: 2, token: '57' }, { heading: true, token: '2031' }]);
});

test('two copied places in one line are both reported', () => {
  const { body } = goodDraft(), [, two, three] = pack().map(s => s.text);
  const line = body.replace('필요해요 [2].', `필요해요 [2]. ${two.slice(0, 50)} [2]. ${three.slice(0, 50)} [3].`);
  assert.equal(gate({ body: line }).results.find(r => r.code === 'copy_overlap').spots.length, 2);
});

import { LIMITS } from '../stella-research/limits.mjs';
import { bodyParagraphs, bodyWithoutHeadings, HEADING_LINE } from '../insight-render.mjs';
import { domainOf } from '../stella-research/search.mjs';

/** Mechanical checks on a draft (spec §8). Pure: data in, verdict out. */
const FOOTNOTE = /\[(\d{1,2})\]/g;
const stripNotes = text => text.replace(FOOTNOTE, '');
const squash = text => text.replace(/\s+/g, ' ').trim();
const QUOTE = /“([^”]*)”|"([^"]*)"|「([^」]*)」/g;
export const BANNED = ['물론이죠', '알겠습니다', '도움이 되었', '도움이 되길', '알아보겠습니다', '살펴보겠습니다', '무엇이든 물어', 'AI로서', '언어 모델로서', '저는 AI', '혁신적인', '획기적인', '놀랍게도'];
export const SECRET = [/\bsk-[A-Za-z0-9_-]{16,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, /\b\d{5,12}:[A-Za-z0-9_-]{30,}\b/, /\b[A-Za-z0-9+/_-]{40,}={0,2}(?![가-힣])/, /(?<!\d)0\d{1,2}-\d{3,4}-\d{4}(?!\d)/, /\+82[\s-]?\d/, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/, /\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|127\.\d+\.\d+\.\d+)\b/, /\/Users\//, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/, /[‪-‮⁦-⁩]/, /[​-‏⁠﻿]/];
const sentencesOf = body => stripNotes(body).split('\n').filter(l => !/^\s*(#{1,3}\s|>)/.test(l)).map(l => l.replace(/^\s*(?:[-*]|\d{1,2}[.)])\s+/, '')).join('\n').split(/(?<=[.!?。…])\s+|\n+/).map(s => s.trim()).filter(s => s.length >= 6);

const result = (code, level, detail = '') => ({ code, level, detail });
const pass = code => result(code, 'pass');
const fail = (code, detail) => result(code, 'fail', detail);
const warn = (code, detail) => result(code, 'warn', detail);
const fmt = n => n.toLocaleString('en-US');
/** Hard problems block; a check that only has soft problems warns (spec §8.4). */
const graded = (code, hard, soft) => hard.length ? fail(code, [...hard, ...soft].join(', ')) : soft.length ? warn(code, soft.join(', ')) : pass(code);

function checkLength(head, fullBody, limits) {
  const body = bodyWithoutHeadings(fullBody);
  const { title, summary, min, max, targetMin, targetMax } = limits.body;
  const hard = [], soft = [];
  if (typeof head.title !== 'string' || !head.title.trim() || head.title.length > title) hard.push(`제목은 1~${title}자예요`);
  if (typeof head.summary !== 'string' || !head.summary.trim() || head.summary.length > summary) hard.push(`요약은 1~${summary}자예요`);
  if (body.length < min || body.length > max) hard.push(`본문이 ${fmt(body.length)}자예요(${fmt(min)}~${fmt(max)}자)`);
  else if (body.length < targetMin || body.length > targetMax) soft.push(`본문이 ${fmt(body.length)}자예요(목표 ${fmt(targetMin)}~${fmt(targetMax)}자)`);
  return graded('length', hard, soft);
}
function checkFormat(head, body, limits) {
  const problems = [], soft = [];
  if (!Array.isArray(head.tags) || head.tags.length > 5 || head.tags.some(t => typeof t !== 'string' || !t.trim() || t.length > 20)) problems.push('태그는 20자 이내로 5개까지예요');
  if (/<\/?[a-z!][^>]*>/i.test(body)) problems.push('HTML을 쓰지 않아요');
  if (/<\/?think>/i.test(`${head.title}\n${head.summary}`)) problems.push('제목·요약에 모델의 생각 표식이 남아 있어요');
  if (/\[[^\]]*\]\([^)]*\)|https?:\/\/|www\./i.test(body)) problems.push('본문에 링크를 쓰지 않아요');
  if (/!\[/.test(body)) problems.push('이미지를 쓰지 않아요');
  if (/^\s*\|.*\|\s*$/m.test(body)) problems.push('표를 쓰지 않아요');
  if (/^\s*```/m.test(body) || /^\s*#\s/m.test(body) || /^\s*#{4,}\s/m.test(body)) soft.push('코드 블록과 큰 제목을 쓰지 않아요');
  const { headingsMin, headingsMax, headingsHardMax, headingChars, sentencesMax, longParagraphs } = limits.layout, headingLines = body.split('\n').filter(l => HEADING_LINE.test(l)), headings = headingLines.length;
  // a heading line skips the footnote and review checks, so it stays short and few (the numbers in it are checked by `facts`)
  if (headingLines.some(l => l.replace(/^\s*#{2,3}\s+/, '').trim().length > headingChars)) problems.push(`소제목은 ${headingChars}자 이내예요`);
  if (headings > headingsHardMax) problems.push(`소제목은 ${headingsHardMax}개까지예요(지금 ${headings}개)`);
  else if (headings < headingsMin || headings > headingsMax) soft.push(`소제목(##)은 ${headingsMin}~${headingsMax}개예요(지금 ${headings}개)`);
  const tooLong = bodyParagraphs(body).filter(p => stripNotes(p).split(/(?<=[.!?。…])\s+/).filter(x => x.trim()).length > sentencesMax);
  if (tooLong.length >= longParagraphs) soft.push(`문단은 ${sentencesMax}문장 이내로 짧게 나눠요(긴 문단 ${tooLong.length}개)`);
  return graded('format', problems, soft);
}
function checkCitations(body, pack, limits) {
  const ids = new Map(pack.map(s => [s.n, s])), cited = new Set(), problems = [];
  for (const m of body.matchAll(FOOTNOTE)) { const n = Number(m[1]); if (!ids.has(n)) problems.push(`[${n}]은 자료에 없어요`); else cited.add(n); }
  const sources = [...cited].map(n => ids.get(n));
  if (cited.size < 3) problems.push(`인용한 출처가 ${cited.size}개예요(3개 이상)`);
  if (new Set(sources.map(s => domainOf(s.url))).size < 2) problems.push('서로 다른 도메인 2곳 이상을 인용해야 해요');
  if (sources.filter(s => s.method === 'original').length < 2) problems.push('원문을 읽은 출처를 2개 이상 인용해야 해요');
  const bare = bodyParagraphs(body).filter(p => p.length >= 30 && !/\[\d{1,2}\]/.test(p)), soft = [];
  if (bare.length) (bare.length >= limits.bareMax ? problems : soft).push(`각주 없는 문단이 ${bare.length}개예요: «${bare[0].slice(0, 30)}…»`);
  return graded('citations', [...new Set(problems)].slice(0, 6), soft);
}
const withoutCommas = text => text.replace(/(\d),(?=\d{3})/g, '$1');
/** A number token ends on a digit: a comma or period after it is sentence punctuation, not part of the value («$947,730,» → «947,730»; «2.1~2.6» stays two numbers). */
const NUMBER = /\d(?:[\d,]*\d)?(?:\.\d+)?/g;
export function checkFacts(body, pack, strict) {
  const byId = new Map(pack.map(s => [s.n, s])), all = withoutCommas(pack.map(s => s.text).join('\n')), missing = [], spots = [];
  for (const [index, paragraph] of bodyParagraphs(body).entries()) {
    const cited = [...paragraph.matchAll(FOOTNOTE)].map(m => byId.get(Number(m[1]))).filter(Boolean);
    const source = withoutCommas((cited.length ? cited : pack).map(s => s.text).join('\n'));
    for (const token of stripNotes(paragraph).match(NUMBER) || []) {
      const plain = withoutCommas(token);
      if (plain.replace(/\D/g, '').length < 2) continue;
      if (!source.includes(plain) && !(cited.length === 0 && all.includes(plain))) { missing.push(token); spots.push({ para: index + 1, token }); }
    }
  }
  for (const line of body.split('\n').filter(l => HEADING_LINE.test(l))) for (const token of line.match(NUMBER) || []) {   // a heading cites nothing, so its numbers must appear somewhere in the sources
    const plain = withoutCommas(token);
    if (plain.replace(/\D/g, '').length >= 2 && !all.includes(plain)) { missing.push(token); spots.push({ heading: true, token }); }
  }
  if (!missing.length) return pass('facts');
  const detail = `자료에 없는 숫자·날짜: ${[...new Set(missing)].slice(0, 6).join(', ')}`;
  return { ...(strict ? fail('facts', detail) : result('facts', 'warn', detail)), spots };   // `spots`: where each missing number sits (paragraph number counted like bodyParagraphs, from 1), for the sentence step (spec §8.7)
}
function checkQuotes(body) {
  const quotes = [...body.matchAll(QUOTE)].map(m => m[1] ?? m[2] ?? m[3] ?? ''), total = quotes.reduce((n, q) => n + q.length, 0);
  if (quotes.some(q => q.length > 150)) return fail('quote_size', '인용 한 번은 150자 이내예요');
  if (total > body.length * 0.15) return fail('quote_size', '인용이 전체의 15%를 넘어요');
  return pass('quote_size');
}
function checkCopy(body, pack) {
  const source = squash(pack.map(s => s.text).join(' ')), own = body.replace(QUOTE, '\n').split(/\n+/).map(l => squash(stripNotes(l))), spots = [];
  for (const line of own) for (let i = 0; i + 40 <= line.length; i++) if (source.includes(line.slice(i, i + 40))) { spots.push({ window: line.slice(i, i + 40) }); i += 39; }   // every copied place of every line, one window each (spec §8.7)
  if (!spots.length) return pass('copy_overlap');
  const first = spots[0].window, line = own.find(l => l.includes(first));
  return { ...fail('copy_overlap', `자료와 40자 이상 같은 문장이 있어요: «${line.slice(line.indexOf(first), line.indexOf(first) + 20)}…»`), spots };
}
/** Writing-guide sentences that a model copies into the post, told by key words (spec §8.9). A sentence is caught when every pattern of one row is in it. The 40-character window below does not see a rule that was put in other words. */
export const RULE_PAIRS = [
  [/발행일/, /최근/, /않|못하|없이? 쓰|말아|말고/, /(?:이)?라고|으로 (?:쓰|단정|표현)/],   // «발행일을 확인하지 못한 자료를 «최근»이라고 쓰지 않아요»
  [/각주/, /약속/, /자료에 있다/],                                                       // «각주는 «이 문장은 자료에 있다»는 약속이에요»
  [/해요체/, /문장/, /끝내|맺/],
  [/소제목/, /명사구/, /짧은|한 줄/]
];
/** rules: the sentences the writer is given as rules (strings, any length; the caller reads them from the writing guide). Pure: nothing is read here. */
function checkRuleEcho(body, rules) {
  const source = squash((rules || []).join(' ')), spots = [];
  if (!source) return pass('rule_echo');
  for (const sentence of sentencesOf(body)) {
    const text = squash(sentence);
    let hit = RULE_PAIRS.some(row => row.every(p => p.test(text)));
    for (let i = 0; !hit && i + 40 <= text.length; i++) if (source.includes(text.slice(i, i + 40))) hit = true;
    if (hit) spots.push({ text });
  }
  return spots.length ? { ...fail('rule_echo', `글쓰기 규칙을 옮겨 쓴 문장이 있어요: «${spots[0].text.slice(0, 20)}…»`), spots } : pass('rule_echo');
}
function checkStyle(head, body) {
  const problems = [], text = `${head.title}\n${head.summary}\n${body}`;
  const sentences = sentencesOf(body), polite = sentences.filter(s => /(?:요|죠|네요|까요)[\s.!?…~)"”’'\]]*$/.test(s)).length;
  if (sentences.length && polite / sentences.length < 0.85) problems.push(`해요체 문장이 ${Math.round(polite / sentences.length * 100)}%예요(85% 이상)`);
  if (/[—–―]|(?<=\S)[ \t]+-[ \t]+(?=\S)|--/.test(text)) problems.push('줄표를 쓰지 않아요');
  if (/\p{Extended_Pictographic}/u.test(text)) problems.push('이모지를 쓰지 않아요');
  const phrase = BANNED.find(p => text.includes(p)); if (phrase) problems.push(`쓰지 않는 표현이 있어요: ${phrase}`);
  if (/<\/?think>/i.test(text)) problems.push('모델의 생각 표식이 남아 있어요');
  return problems.length ? warn('style', problems.join(', ')) : pass('style');
}
/** Soft only (spec §8.6): a post that never interprets (no «~로 보여요», «가능성이 있어요» and the like) is a summary of its sources. The markers are the ones the writing guide asks for when a paragraph is interpretation. */
const INTERPRETING = /보여요|가능성이|것 같아요|뜻해요|의미해요|시사해요|해석할 수|볼 수 있어요|생각해요/;
function checkAnalysis(body) {
  return bodyParagraphs(body).some(p => INTERPRETING.test(p)) ? pass('analysis') : warn('analysis', '자료 요약에 그쳐요. 비교·의미·한계를 풀이하는 해설 문단이 없어요(«~로 보여요»처럼 해석임을 밝혀요)');
}
function checkRepetition(body) {
  const seen = new Set();
  for (const s of sentencesOf(body)) { const key = s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); if (key.length < 10) continue; if (seen.has(key)) return warn('repetition', `같은 문장이 반복돼요: «${s.slice(0, 30)}…»`); seen.add(key); }
  return pass('repetition');
}
function checkDuplicate(body, pack, recent) {
  const cited = new Set([...body.matchAll(FOOTNOTE)].map(m => Number(m[1]))), urls = pack.filter(s => cited.has(s.n)).map(s => s.url);
  if (!urls.length) return pass('duplicate');
  const hit = recent.find(post => urls.filter(u => post.urls.includes(u)).length / urls.length >= 0.5);
  return hit ? fail('duplicate', '최근 90일 안의 글과 출처가 절반 넘게 겹쳐요') : pass('duplicate');
}

/** head: {title,summary,tags}, body: markdown, pack: numbered sources, leakGuard: createLeakGuard(), recent: [{id,urls}], rules: the writing-guide sentences (§8.9) */
export function runGate({ head, body, pack, leakGuard, recent = [], strictFacts = true, limits = LIMITS, rules = [] }) {
  const all = `${head.title}\n${head.summary}\n${(head.tags || []).join(' ')}\n${body}`;
  const leak = leakGuard.check(all);
  const results = [
    checkLength(head, body, limits), checkFormat(head, body, limits), checkCitations(body, pack, limits), checkFacts(body, pack, strictFacts), checkQuotes(body), checkCopy(body, pack), checkRuleEcho(body, rules),
    leak.ok ? pass('leak_terms') : fail('leak_terms', '공개 글에 쓸 수 없는 단어가 있어요'),
    SECRET.some(p => p.test(all)) ? fail('secret_pattern', '비밀값·연락처·내부 주소 꼴이 있어요') : pass('secret_pattern'),
    checkStyle(head, body), checkRepetition(body), checkAnalysis(body), checkDuplicate(body, pack, recent)
  ];
  const failures = results.filter(r => r.level === 'fail');
  return { ok: failures.length === 0, results, reasons: failures.map(r => `${r.code}: ${r.detail}`), warnings: results.filter(r => r.level === 'warn').map(r => `${r.code}: ${r.detail}`) };
}

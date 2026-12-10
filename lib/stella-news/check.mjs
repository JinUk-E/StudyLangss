import { checkFacts, BANNED } from '../insight/gate.mjs';
import { normalizeUrl } from '../insight/freshness.mjs';
import { LIMITS } from '../stella-research/limits.mjs';

/** Pure rules of the automatic news (docs/stella-news/spec.md §5): what counts as new, which items survive, how the report is put together. */
const KST = 9 * 3600000;
const kst = now => new Date(now.getTime() + KST);
export const kstDate = now => kst(now).toISOString().slice(0, 10);

/** Originals only, minus sources the topic already used in the last 60 days and pages dated before the base date. Official list pages are exempt from the used-URL rule: their address never changes. */
export function filterFresh({ pages, pastUrls, since }) {
  const past = new Set(pastUrls.map(normalizeUrl)), seen = new Set();
  return pages.filter(page => {
    const key = normalizeUrl(page.url);
    if (page.method !== 'original' || seen.has(key) || (!page.official && past.has(key)) || (page.publishedAt && page.publishedAt < since)) return false;
    seen.add(key); return true;
  });
}

const DASH = /[—–―]|(?<=\S)[ \t]+-[ \t]+(?=\S)|--/;
const plainProblem = text => {
  if (/[\x00-\x1f\x7f]/.test(text)) return '제어 문자';
  if (/<\/?[a-z!][^>]*>/i.test(text) || /https?:\/\/|www\./i.test(text) || /\[[^\]]*\]\([^)]*\)/.test(text)) return '링크·HTML';
  if (/^\s*\|.*\|\s*$/m.test(text)) return '표';
  if (DASH.test(text)) return '줄표';
  if (/\p{Extended_Pictographic}/u.test(text)) return '이모지';
  const phrase = BANNED.find(p => text.includes(p));
  return phrase ? `금지 표현 ${phrase}` : null;
};

/** items: [{text, sources:[n]}] from the model. A failing item is dropped on its own, never repaired. */
export function checkItems({ items, pack, limits = LIMITS.news }) {
  const byId = new Map(pack.map(s => [s.n, s])), kept = [], dropped = [];
  items.forEach((item, index) => {
    const reject = reason => dropped.push({ index, reason });
    const text = typeof item?.text === 'string' ? item.text.replace(/\s*\[\d{1,2}\]/g, '').replace(/\s+/g, ' ').trim() : '';
    const sources = [...new Set(Array.isArray(item?.sources) ? item.sources.filter(Number.isInteger) : [])];
    if (!text || text.length > limits.itemChars) return reject('length');
    if (!sources.length || sources.some(n => !byId.has(n))) return reject('source_number');
    if (!sources.some(n => byId.get(n).method === 'original' && byId.get(n).text?.trim())) return reject('not_original');
    const problem = plainProblem(text);
    if (problem) return reject(`style: ${problem}`);
    const facts = checkFacts(`${text} ${sources.map(n => `[${n}]`).join('')}`, pack, true);
    if (facts.level === 'fail') return reject(`facts: ${facts.detail}`);
    kept.push({ text, sources });
  });
  return { kept, dropped };
}

const cleanTitle = value => {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return title && title.length <= LIMITS.news.title && !plainProblem(title) ? title : null;
};

/** The report fields the store validates: one paragraph per item, footnotes renumbered in order of use, only cited sources. Items that would push the body past the limit are cut from the end. */
export function assembleReport({ title, items, pack, now, manual = false, limits = LIMITS.news }) {   // now: the slot's time (a manual run: its start)
  const byId = new Map(pack.map(s => [s.n, s]));
  const local = kst(now), footer = `한국 시간 ${local.getUTCMonth() + 1}월 ${local.getUTCDate()}일 ${!manual && local.getUTCHours() < 12 ? '아침 ' : ''}확인.`;
  const paragraphs = [];
  let order = [], length = footer.length;
  for (const item of items) {
    const trial = [...order];
    for (const n of item.sources) if (!trial.includes(n)) trial.push(n);
    const undated = item.sources.every(n => !byId.get(n).publishedAt);
    const paragraph = `${item.text}${undated ? ' (발행일 확인 못 함)' : ''} ${item.sources.map(n => `[${trial.indexOf(n) + 1}]`).join('')}`;
    if (paragraphs.length && length + paragraph.length + 2 > limits.bodyMax) break;
    order = trial; paragraphs.push(paragraph); length += paragraph.length + 2;
  }
  const first = items[0].text, derived = first.length > 40 ? `${[...first].slice(0, 40).join('')}…` : first;
  return {
    title: cleanTitle(title) || cleanTitle(derived) || '새 소식',
    body: [...paragraphs, footer].join('\n\n'),
    sources: order.map(n => ({ title: String(byId.get(n).title || byId.get(n).url).slice(0, 250), url: byId.get(n).url })),
    used: paragraphs.length
  };
}

export function deliveryId(topicId, now, manual) {
  const local = kst(now);
  return `${topicId}:${kstDate(now)}:stella${manual ? `-m${String(local.getUTCHours()).padStart(2, '0')}${String(local.getUTCMinutes()).padStart(2, '0')}` : ''}`;
}

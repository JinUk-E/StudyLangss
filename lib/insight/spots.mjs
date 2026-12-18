import { LIMITS } from '../stella-research/limits.mjs';
import { HEADING_LINE, bodyWithoutHeadings } from '../insight-render.mjs';

/** The sentence step of the insight check (spec §8.7). Pure and model-free: find the flagged sentences, put model-fixed ones in, or take them out.
 * Imports only `insight-render.mjs` and `limits.mjs` (spec §5). */
const FOOTNOTE = /\[(\d{1,2})\]/g;
const stripNotes = text => text.replace(FOOTNOTE, '');
const squash = text => text.replace(/\s+/g, ' ').trim();
/** One way to compare a flagged string with a text (the cross-check and the sentence step share it, spec §8.9): NFKC, thousands commas out, quotes out, brackets and white space as one space, dashes and tildes alike, case ignored. */
const QUOTES = /["'“”‘’«»「」『』]/g, BRACKETS = /[()（）\[\]]/g;
export const normalizeFlag = text => String(text).normalize('NFKC').replace(/(\d),(?=\d{3})/g, '$1').replace(QUOTES, '').replace(BRACKETS, ' ').replace(/[–—―∼〜]/g, '~').replace(/\s+/g, ' ').trim().toLowerCase();
/** True when the normalized `flag` is in the normalized `text` as a whole token: a flag that begins or ends on a digit does not sit inside a longer number («5년» in «2025년»), one that begins or ends on a Latin letter does not sit inside a longer word («ai» in «said»). */
export function hasFlag(text, flag) {
  if (!flag) return false;
  const digit = c => /\d/.test(c), latin = c => /[a-z]/.test(c), first = flag[0], last = flag.at(-1);
  for (let at = text.indexOf(flag); at >= 0; at = text.indexOf(flag, at + 1)) {
    const before = text[at - 1] ?? '', after = text[at + flag.length] ?? '';
    if (digit(first) && (digit(before) || (before === '.' && digit(text[at - 2] ?? '')))) continue;
    if (digit(last) && (digit(after) || (after === '.' && digit(text[at + flag.length + 1] ?? '')))) continue;
    if (latin(first) && latin(before)) continue;
    if (latin(last) && latin(after)) continue;
    return true;
  }
  return false;
}
const notesIn = text => [...new Set([...text.matchAll(FOOTNOTE)].map(m => Number(m[1])))];
/** Same sentence ends as the gate (`.!?。…` then white space, or a line break); a footnote after the full stop stays with the sentence before it. */
const SPLIT = /((?<=[.!?。…](?:\s*\[\d{1,2}\])*)\s+(?!\s*\[\d{1,2}\])|\n+)/;
const LIST_OR_QUOTE = /^\s*(#|[-*>]|\d{1,2}[.)]\s)/;
const HINT = {
  copy_overlap: '자료의 문장과 40자 이상 똑같아요. 자기 말로 바꿔 써요',
  rule_echo: '글쓰기 규칙을 옮겨 쓴 문장이에요. 자료의 사실로 바꿔 쓰거나 빼요',
  facts: '자료에 없는 숫자가 있어요',
  unsupported: '인용한 자료에서 근거를 찾지 못했어요',
  invented: '인용한 자료에 없는 내용이 있어요',
  partial: '인용한 자료가 일부만 뒷받침해요'
};

/** The body as units in reading order: heading lines and paragraphs (numbered like `bodyParagraphs`, from 1). A paragraph keeps its sentences with the white space that followed each, so putting one back or taking one out leaves the rest as it was. */
function parse(body) {
  const units = [];
  let n = 0;
  for (const block of String(body).replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lead = [], tail = [], text = [];
    for (const line of block.split('\n')) (HEADING_LINE.test(line) ? (text.length ? tail : lead) : text).push(line);
    const joined = text.join('\n').trim();
    for (const raw of lead) units.push({ type: 'heading', raw: raw.trim() });
    if (joined) {
      const pieces = joined.split(SPLIT), items = [];
      for (let i = 0; i < pieces.length; i += 2) if (pieces[i]) items.push({ text: pieces[i], sep: pieces[i + 1] ?? '' });
      units.push({ type: 'para', n: ++n, items });
    }
    for (const raw of tail) units.push({ type: 'heading', raw: raw.trim() });
  }
  return units;
}
const paraText = unit => unit.items.map(i => i.text + i.sep).join('').trim();
const render = units => units.map(u => u.type === 'heading' ? u.raw : paraText(u)).filter(Boolean).join('\n\n');
const headingText = raw => raw.replace(/^\s*#{2,3}\s+/, '').trim();
/** The sentences of a paragraph as one text (`stripNotes` + `squash`, like the copy check) and where each one starts in it. */
function flat(unit) {
  const parts = [], starts = [];
  let at = 0;
  for (const item of unit.items) { const t = squash(stripNotes(item.text)); starts.push(at); parts.push(t); at += t.length + 1; }
  return { text: parts.join(' '), starts, ends: parts.map((t, i) => starts[i] + t.length) };
}
const bigrams = text => { const t = squash(stripNotes(text)).replace(/\s/g, ''), set = new Map(); for (let i = 0; i + 2 <= t.length; i++) { const g = t.slice(i, i + 2); set.set(g, (set.get(g) || 0) + 1); } return set; };
/** Dice overlap of the two-letter pairs, 0..1. */
function similarity(a, b) {
  const x = bigrams(a), y = bigrams(b); let shared = 0, nx = 0, ny = 0;
  for (const [g, c] of x) { nx += c; shared += Math.min(c, y.get(g) || 0); }
  for (const c of y.values()) ny += c;
  return nx + ny ? 2 * shared / (nx + ny) : 0;
}

/** True when the sentence of `paragraph` that best matches `quote` (similarity of at least `limits.spot.match`) carries no footnote. A quote that matches nothing is not judged (false), so the claim stays. Used by the cross-check: only cited sentences are judged (spec §8.8). */
export function isUncitedSentence(paragraph, quote, limits = LIMITS) {
  const unit = parse(paragraph).find(u => u.type === 'para');
  if (!unit || typeof quote !== 'string') return false;
  let best = -1, score = 0;
  unit.items.forEach((item, i) => { const s = similarity(quote, item.text); if (s > score) { score = s; best = i; } });
  return best >= 0 && score >= limits.spot.match && notesIn(unit.items[best].text).length === 0;
}

/** gate: the result of `runGate`; review: the result of `runReview`. → [{ id, para, kind, sentence, paragraph, codes, hint, cites, unit, index }]
 * `para` is the paragraph number (0 for a heading line), `index` the sentence number inside it (null: the whole paragraph or heading). */
export function findSpots({ body, gate = null, review = null, limits = LIMITS }) {
  const units = parse(body), found = new Map(), paras = units.filter(u => u.type === 'para');
  const add = (unitIndex, index, code, hint) => {
    const key = `${unitIndex}:${index}`, spot = found.get(key) || { unit: unitIndex, index, codes: [], hints: [] };
    if (!spot.codes.includes(code)) spot.codes.push(code);
    if (!spot.hints.includes(hint)) spot.hints.push(hint);
    found.set(key, spot);
  };
  const whole = (u, code, hint) => add(u, null, code, hint);
  const unitOf = para => units.findIndex(u => u.type === 'para' && u.n === para);
  const sentenceHits = (u, test) => units[u].items.map((item, i) => test(item.text) ? i : -1).filter(i => i >= 0);

  for (const result of gate?.results || []) {
    if (result.level !== 'fail' || !result.spots) continue;
    for (const spot of result.spots) {
      if (result.code === 'copy_overlap') {
        units.forEach((unit, u) => {
          if (unit.type === 'heading') { if (squash(stripNotes(headingText(unit.raw))).includes(spot.window)) { whole(u, 'copy_overlap', HINT.copy_overlap); } return; }
          const f = flat(unit), at = f.text.indexOf(spot.window);   // a window that only touches the full stop of the sentence before it does not count
          if (at < 0) return;
          unit.items.forEach((_, i) => { if (/[^\s.!?。…]/.test(f.text.slice(Math.max(at, f.starts[i]), Math.min(at + spot.window.length, f.ends[i])))) { add(u, i, 'copy_overlap', HINT.copy_overlap); } });
        });
      } else if (result.code === 'rule_echo') {
        units.forEach((unit, u) => {
          if (unit.type !== 'para') return;
          unit.items.forEach((item, i) => { const t = squash(stripNotes(item.text)); if (t.length >= 6 && t.includes(spot.text)) add(u, i, 'rule_echo', HINT.rule_echo); });
        });
      } else if (result.code === 'facts') {
        if (spot.heading) { units.forEach((unit, u) => { if (unit.type === 'heading' && unit.raw.includes(spot.token)) whole(u, 'facts', `${HINT.facts}(${spot.token})`); }); continue; }
        const u = unitOf(spot.para);
        if (u < 0) continue;
        const hits = sentenceHits(u, text => text.includes(spot.token));
        if (hits.length) for (const i of hits) add(u, i, 'facts', `${HINT.facts}(${spot.token})`); else whole(u, 'facts', `${HINT.facts}(${spot.token})`);
      }
    }
  }
  if (review && review.verdict !== 'pass') {
    const longParas = paras.filter(p => paraText(p).length >= limits.spot.paragraphMin);   // an old review without `at` counted only the paragraphs of 40 characters or more
    for (const problem of review.problems || []) {
      if (problem.kind === 'private') continue;
      const target = problem.at ? paras.find(p => p.n === problem.at) : longParas[problem.para - 1];
      if (!target) continue;
      const u = units.indexOf(target);
      if (problem.kind === 'invented') {
        const needle = normalizeFlag(problem.text), hits = sentenceHits(u, text => hasFlag(normalizeFlag(text), needle));
        const hint = `${HINT.invented}(${problem.text})`;
        if (hits.length) for (const i of hits) add(u, i, 'invented', hint); else whole(u, 'invented', hint);
        continue;
      }
      const quote = problem.sentence ?? (problem.kind === 'unsupported' ? problem.text : null);
      let best = -1, score = 0;
      if (quote) target.items.forEach((item, i) => { const s = similarity(quote, item.text); if (s > score) { score = s; best = i; } });
      if (best >= 0 && score >= limits.spot.match) add(u, best, problem.kind, HINT[problem.kind]); else whole(u, problem.kind, HINT[problem.kind]);
    }
  }
  return [...found.values()].sort((a, b) => a.unit - b.unit || (a.index ?? -1) - (b.index ?? -1)).map((spot, i) => {
    const unit = units[spot.unit], heading = unit.type === 'heading';
    return {
      id: i + 1, para: heading ? 0 : unit.n, kind: heading ? 'heading' : spot.index === null ? 'paragraph' : 'sentence',
      sentence: heading ? headingText(unit.raw) : spot.index === null ? paraText(unit) : unit.items[spot.index].text,
      paragraph: heading ? '' : paraText(unit), codes: spot.codes, hint: spot.hints.join('; '), cites: heading ? [] : notesIn(paraText(unit)), unit: spot.unit, index: spot.index
    };
  });
}

/** A model fix is accepted only when it is one plain sentence of at most `sentenceChars`, cites at least one footnote and only footnotes the paragraph already cited. A heading stays a short phrase with no footnote. */
function acceptable(text, spot, limits) {
  if (typeof text !== 'string') return false;
  const value = text.trim();
  if (!value || /\n/.test(value) || value.length > Math.min(limits.spot.sentenceChars, Math.max(limits.spot.minChars, spot.sentence.length * limits.spot.growth)) || LIST_OR_QUOTE.test(value)) return false;
  const notes = notesIn(value);
  if (spot.kind === 'heading') return notes.length === 0 && stripNotes(value).length <= limits.layout.headingChars && !/[.。!?]$/.test(value);
  if (!notes.length || !notes.every(n => spot.cites.includes(n))) return false;
  return value.split(SPLIT).filter((piece, i) => i % 2 === 0 && piece.trim()).length === 1;
}

/** fixes: [{id, text|null}]. Returns the body with the accepted fixes put in; everything else is untouched. A `null` or a refused answer leaves the sentence for the removal step. */
export function applySpotFixes(body, spots, fixes, limits = LIMITS) {
  const units = parse(body), byId = new Map(spots.map(s => [s.id, s]));
  let changed = false;
  for (const fix of fixes) {
    const spot = byId.get(fix.id);
    if (!spot || !acceptable(fix.text, spot, limits)) continue;
    const unit = units[spot.unit], text = fix.text.trim();
    if (spot.kind === 'heading') { if (unit?.type !== 'heading') continue; unit.raw = `${/^\s*(#{2,3})/.exec(unit.raw)[1]} ${text}`; }
    else if (spot.index === null) { if (unit?.type !== 'para') continue; unit.items = [{ text, sep: '' }]; }
    else { if (unit?.type !== 'para' || !unit.items[spot.index]) continue; unit.items[spot.index].text = text; }
    changed = true;
  }
  return changed ? render(units) : body;
}

/** Takes the flagged sentences out, with these follow-ups: a paragraph left under `paragraphMin` characters or without a footnote goes whole; a heading whose paragraphs are all gone goes too; a heading flagged by itself goes alone.
 * Footnote numbers stay as they are (they number the source pack, not the order). `originalLength` is the body length (without headings) of the first check, `prunedBefore` the characters already taken out by an earlier removal.
 * The post is judged broken (→ `ok: false`, body untouched) when more than `maxPrunedShare` of the original is gone, the opening summary goes whole, or fewer than `minParagraphs` paragraphs are left. Length, sources, footnotes and format are left to the gate that runs next. */
export function pruneSpots(body, spots, { originalLength, prunedBefore = 0, limits = LIMITS }) {
  const units = parse(body), gone = new Set(), removed = new Map();   // removed: spot id → characters
  const hadParagraphs = new Map();   // heading unit index → it had paragraphs under it before
  let current = null;
  units.forEach((unit, u) => { if (unit.type === 'heading') { current = u; hadParagraphs.set(u, false); } else if (current !== null) hadParagraphs.set(current, true); });
  const firstPara = units.findIndex(u => u.type === 'para'), firstHeading = units.findIndex(u => u.type === 'heading');
  const summary = firstPara >= 0 && (firstHeading < 0 || firstPara < firstHeading) ? firstPara : -1;
  const dropped = new Set(), lost = (spot, chars) => removed.set(spot.id, (removed.get(spot.id) || 0) + chars);
  for (const spot of spots) {
    const unit = units[spot.unit];
    if (!unit) continue;
    if (unit.type === 'heading') { dropped.add(spot.unit); lost(spot, unit.raw.length); continue; }
    if (spot.index === null) { dropped.add(spot.unit); lost(spot, paraText(unit).length); continue; }
    const item = unit.items[spot.index];
    if (item && !gone.has(item)) { gone.add(item); lost(spot, item.text.length); }
  }
  const owner = new Map(spots.filter(s => s.kind !== 'heading').map(s => [s.unit, s]));   // who pays for a paragraph that goes after its sentences did
  units.forEach((unit, u) => {
    if (unit.type !== 'para' || dropped.has(u)) return;
    const rest = unit.items.filter(i => !gone.has(i));
    if (rest.length === unit.items.length) return;
    const text = rest.map(i => i.text).join(' ');
    if (squash(stripNotes(text)).length < limits.spot.paragraphMin || !notesIn(text).length) { dropped.add(u); const spot = owner.get(u); if (spot) lost(spot, text.length); }
    else unit.items = rest;
  });
  for (const [h, had] of hadParagraphs) {
    if (!had || dropped.has(h)) continue;
    let alive = false;
    for (let u = h + 1; u < units.length && units[u].type !== 'heading'; u++) if (units[u].type === 'para' && !dropped.has(u)) alive = true;
    if (!alive) dropped.add(h);
  }
  const kept = units.filter((_, u) => !dropped.has(u)), next = render(kept);
  const total = [...removed.values()].reduce((a, b) => a + b, 0);
  const broken = [];
  if (originalLength > 0 && prunedBefore + total > originalLength * limits.spot.maxPrunedShare) broken.push(`뺀 글자가 처음의 ${Math.round(limits.spot.maxPrunedShare * 100)}%를 넘어요(${(prunedBefore + total).toLocaleString('en-US')}/${originalLength.toLocaleString('en-US')}자)`);
  if (summary >= 0 && dropped.has(summary)) broken.push('맨 앞 요약 문단이 통째로 빠져요');
  const left = kept.filter(u => u.type === 'para').length;
  if (left < limits.spot.minParagraphs) broken.push(`남은 문단이 ${left}개예요(${limits.spot.minParagraphs}개 이상)`);
  if (broken.length) return { ok: false, body, pruned: [], reason: `빼면 글이 무너져요: ${broken.join(', ')}` };
  return { ok: true, body: next, pruned: spots.filter(s => removed.has(s.id)).map(s => ({ code: s.codes[0], para: s.para, chars: removed.get(s.id) })), reason: '' };
}

/** The line shown in «주의 사항» of the approval request and the admin screen (spec §8.7). */
export function prunedWarning(pruned) {
  const counts = new Map();
  for (const p of pruned) counts.set(p.code, (counts.get(p.code) || 0) + 1);
  return `pruned: 검사에 걸린 문장 ${pruned.length}개를 뺐어요(${[...counts].map(([code, n]) => `${code} ${n}`).join(', ')})`;
}
/** The characters of a first check's body the 25% limit is counted on. */
export const bodyLength = body => bodyWithoutHeadings(body).length;

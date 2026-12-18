/** Minimal mechanical fixes for what the gate rejects, with no model call (spec §8.1). Pure: draft in, draft out.
 * Only gate-banned forms are touched: big headings (# and ####+), code fences, dash characters. ## and ### stay. */
const DASHES = /[ \t]*[—–―][ \t]*/g;
const QUOTED = /(«[^»]*»|“[^”]*”|‘[^’]*’|"[^"]*")/;
/** Dash characters outside quotation marks become commas. Spaced hyphens (lists, ranges, CLI options, rules) are left to the model fix. */
const noDashes = text => typeof text === 'string' ? text.split(QUOTED).map((part, i) => i % 2 ? part : part.replace(DASHES, ', ')).join('') : text;

/** Footnote spellings the checks do not read become `[n]`: full-width `［1］`, and `[1, 2]` → `[1][2]` (spec §8.8: a footnote written another way would count as no footnote). */
const noteForms = text => text.replace(/［(\d{1,2})］/g, '[$1]').replace(/\[(\d{1,2}(?:\s*[,，]\s*\d{1,2})+)\]/g, (m, list) => list.split(/\s*[,，]\s*/).map(n => `[${n}]`).join(''));

export function autoCorrect({ head, body }) {
  const fixes = new Set();
  const lines = String(body).replace(/\r\n?/g, '\n').split('\n').flatMap(original => {
    let line = noteForms(original);
    if (line !== original) fixes.add('footnote');
    if (/^\s*```/.test(line)) { fixes.add('code_fence'); return []; }
    const heading = /^\s*(#|#{4,6})\s+(.*)$/.exec(line);
    if (heading) { fixes.add('heading'); return [heading[2].trim()]; }
    const titled = /^(\s*#{2,3}\s+)(.*)$/.exec(line);   // a footnote or a closing period in a ##/### heading is cut
    if (titled && /\[\d{1,2}\]|[.。]\s*$/.test(titled[2])) { fixes.add('heading_note'); line = `${titled[1]}${titled[2].replace(/\s*\[\d{1,2}\]/g, '').replace(/[.。]\s*$/, '').trim()}`; }
    const fixed = noDashes(line);
    if (fixed !== line) fixes.add('dash');
    return [fixed];
  });
  const fixedHead = { ...head, title: noDashes(head.title), summary: noDashes(head.summary) };
  if (fixedHead.title !== head.title || fixedHead.summary !== head.summary) fixes.add('dash');
  // a ##/### line stands alone between blank lines, so the paragraphs the gate counts and the sentence step edits (spec §8.7) are the same ones
  const spaced = lines.flatMap(line => /^\s*#{2,3}\s+\S/.test(line) ? ['', line, ''] : [line]).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (spaced !== lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()) fixes.add('heading_gap');
  return { head: fixedHead, body: spaced, fixes: [...fixes] };
}

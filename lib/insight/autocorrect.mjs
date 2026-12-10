/** Minimal mechanical fixes for what the gate rejects, with no model call (spec §8.1). Pure: draft in, draft out.
 * Only gate-banned forms are touched: big headings (# and ####+), code fences, dash characters. ## and ### stay. */
const DASHES = /[ \t]*[—–―][ \t]*/g;
const QUOTED = /(«[^»]*»|“[^”]*”|‘[^’]*’|"[^"]*")/;
/** Dash characters outside quotation marks become commas. Spaced hyphens (lists, ranges, CLI options, rules) are left to the model fix. */
const noDashes = text => typeof text === 'string' ? text.split(QUOTED).map((part, i) => i % 2 ? part : part.replace(DASHES, ', ')).join('') : text;

export function autoCorrect({ head, body }) {
  const fixes = new Set();
  const lines = String(body).replace(/\r\n?/g, '\n').split('\n').flatMap(line => {
    if (/^\s*```/.test(line)) { fixes.add('code_fence'); return []; }
    const heading = /^\s*(#|#{4,6})\s+(.*)$/.exec(line);
    if (heading) { fixes.add('heading'); return [heading[2].trim()]; }
    const fixed = noDashes(line);
    if (fixed !== line) fixes.add('dash');
    return [fixed];
  });
  const fixedHead = { ...head, title: noDashes(head.title), summary: noDashes(head.summary) };
  if (fixedHead.title !== head.title || fixedHead.summary !== head.summary) fixes.add('dash');
  return { head: fixedHead, body: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), fixes: [...fixes] };
}

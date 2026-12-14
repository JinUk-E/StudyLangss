// Insight block tree -> HTML string. One implementation for both sides: the portfolio server renders the public post page with it,
// and the browser (insight-blocks.js) fills a <template> with the same string. No DOM here; every value is escaped, the tree holds plain text only.
const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = value => String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/[&<>"']/g, c => ENTITY[c]);
const INLINE_TAG = { strong: 'strong', em: 'em', code: 'code' };
const inlineHtml = tokens => tokens.map(t => t.t === 'fn' ? `<sup><a href="#source-${Number(t.n) || 0}">[${Number(t.n) || 0}]</a></sup>` : INLINE_TAG[t.t] ? `<${INLINE_TAG[t.t]}>${esc(t.v)}</${INLINE_TAG[t.t]}>` : esc(t.v)).join('');
const BLOCK_TAG = { p: 'p', h2: 'h2', h3: 'h3', quote: 'blockquote' };
export function blocksHtml(blocks) {
  return blocks.map(b => {
    if (b.type === 'list') { const tag = b.ordered ? 'ol' : 'ul'; return `<${tag}>${b.items.map(item => `<li>${inlineHtml(item)}</li>`).join('')}</${tag}>`; }
    const tag = BLOCK_TAG[b.type] || 'p';
    return `<${tag}>${inlineHtml(b.inline)}</${tag}>`;
  }).join('');
}
/** Only https addresses become links (the same rule on both sides); anything else stays plain text. */
export const httpsUrl = value => { try { return new URL(String(value)).protocol === 'https:' ? String(value) : null; } catch { return null; } };
export function sourcesHtml(sources) {
  return `<ol class="insight-sources">${sources.map(s => {
    const href = httpsUrl(s.url), title = href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(s.title)}</a>` : `<span>${esc(s.title)}</span>`;
    return `<li id="source-${Number(s.n) || 0}">${title}<span>${esc(` · ${s.publisher || ''}${s.publishedAt ? ` · ${s.publishedAt}` : ''} · ${s.method === 'original' ? '원문' : '발췌'}`)}</span></li>`;
  }).join('')}</ol>`;
}

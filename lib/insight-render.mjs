/** Insight body → block tree. The tree holds plain text only; the browser builds DOM with textContent, so no HTML is ever interpolated.
 * Allowed: paragraphs, ## / ###, lists, quotes, **bold**, *italic*, `code`, footnote [n]. Raw HTML, images, tables and links stay literal text. */
const INLINE = /\*\*([^*\n]+?)\*\*|\*([^*\n]+?)\*|`([^`\n]+?)`|\[(\d{1,2})\]/g;

export function parseInline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push({ t: 'text', v: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ t: 'strong', v: m[1] });
    else if (m[2] !== undefined) out.push({ t: 'em', v: m[2] });
    else if (m[3] !== undefined) out.push({ t: 'code', v: m[3] });
    else out.push({ t: 'fn', n: Number(m[4]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ t: 'text', v: text.slice(last) });
  return out;
}

export function parseBody(markdown) {
  const blocks = [];
  let paragraph = [], list = null, quote = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'p', inline: parseInline(paragraph.join(' ')) });
    if (quote.length) blocks.push({ type: 'quote', inline: parseInline(quote.join(' ')) });
    if (list) blocks.push(list);
    paragraph = []; quote = []; list = null;
  };
  for (const raw of String(markdown).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    let m;
    if (!line) { flush(); continue; }
    if ((m = /^(#{2,3})\s+(.+)$/.exec(line))) { flush(); blocks.push({ type: m[1].length === 2 ? 'h2' : 'h3', inline: parseInline(m[2]) }); continue; }
    if ((m = /^(?:[-*]\s+(.+)|(\d{1,2})[.)]\s+(.+))$/.exec(line))) {
      const ordered = m[2] !== undefined;
      if (!list || list.ordered !== ordered) { flush(); list = { type: 'list', ordered, items: [] }; }
      list.items.push(parseInline(m[1] ?? m[3])); continue;
    }
    if ((m = /^>\s?(.*)$/.exec(line))) { if (paragraph.length || list) flush(); quote.push(m[1]); continue; }
    if (quote.length || list) flush();
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Plain paragraphs of a body (headings and list lines excluded), used by the gate and the review. */
export const bodyParagraphs = markdown => String(markdown).replace(/\r\n?/g, '\n').split(/\n\s*\n/).map(p => p.trim()).filter(p => p && !/^#{2,3}\s/.test(p));

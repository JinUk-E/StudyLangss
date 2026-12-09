// Builds DOM from the server's block tree with textContent only. No HTML string ever reaches the page.
const el = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
function inline(parent, tokens) {
  for (const token of tokens) {
    if (token.t === 'fn') { const sup = el('sup'), a = el('a', `[${token.n}]`); a.href = `#source-${token.n}`; sup.append(a); parent.append(sup); }
    else parent.append(token.t === 'text' ? document.createTextNode(token.v) : el({ strong: 'strong', em: 'em', code: 'code' }[token.t] || 'span', token.v));
  }
}
export function renderBlocks(blocks) {
  const root = document.createDocumentFragment();
  for (const block of blocks) {
    if (block.type === 'list') { const list = el(block.ordered ? 'ol' : 'ul'); for (const item of block.items) { const li = el('li'); inline(li, item); list.append(li); } root.append(list); continue; }
    const node = el({ p: 'p', h2: 'h2', h3: 'h3', quote: 'blockquote' }[block.type] || 'p'); inline(node, block.inline); root.append(node);
  }
  return root;
}
export function renderSources(sources) {
  const list = el('ol', undefined); list.className = 'insight-sources';
  for (const s of sources) {
    const li = el('li'); li.id = `source-${s.n}`;
    const a = el('a', s.title); a.href = s.url; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow';
    li.append(a, el('span', ` · ${s.publisher || ''}${s.publishedAt ? ` · ${s.publishedAt}` : ''} · ${s.method === 'original' ? '원문' : '발췌'}`));
    list.append(li);
  }
  return list;
}

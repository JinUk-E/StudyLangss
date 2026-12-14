import { renderBlocks, renderSources } from '/shared/insight-blocks.js';
const $ = s => document.querySelector(s);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
const date = v => v ? new Date(v).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric' }) : '';
const id = /^\/insights\/([a-f0-9-]{36})\/?$/.exec(location.pathname)?.[1];
let tag = new URLSearchParams(location.search).get('tag') || '', cursor = null, seen = new Set();

const rendered = document.querySelector('main[data-ssr]')?.dataset.ssr;   // the server already drew this page: a post, the list or a guide page
async function detail() {
  $('#list-view').hidden = true; $('#detail-view').hidden = false;
  const r = await fetch('/api/portfolio/insights/public/' + id, { cache: 'no-store' });
  if (r.status === 401) { $('#status').textContent = '로그인한 계정에게만 공개된 글이에요. 로그인한 뒤 다시 열어 주세요.'; return; }
  if (!r.ok) { $('#status').textContent = '공개된 글을 찾을 수 없어요.'; return; }
  const post = (await r.json()).post;
  document.title = `${post.title} · 별빛공방`;
  $('#title').textContent = post.title; $('#meta').textContent = `스텔라 작성 · ${date(post.publishedAt)}${post.tags.length ? ' · ' + post.tags.join(', ') : ''}`;
  $('#body').replaceChildren(renderBlocks(post.blocks)); $('#sources').replaceChildren(renderSources(post.sources));
}
async function list(more = false) {
  if (!more) { cursor = null; seen = new Set(); $('#cards').replaceChildren(); }
  const q = new URLSearchParams(); if (tag) q.set('tag', tag); if (cursor) q.set('cursor', cursor);
  const r = await fetch('/api/portfolio/insights/public?' + q, { cache: 'no-store' });
  if (!r.ok) { $('#status').textContent = '목록을 불러오지 못했어요.'; return; }
  const data = await r.json();
  for (const item of data.items) {
    if (seen.has(item.id)) continue; seen.add(item.id);
    const card = el('a', undefined, 'pub-card'); card.href = '/insights/' + item.id;
    card.append(el('h2', item.title), el('p', item.summary), ...item.tags.map(t => el('span', t, 'pill')), el('span', `스텔라 · ${date(item.publishedAt)}`, 'muted'));
    $('#cards').append(card);
    for (const t of item.tags) if (![...$('#tags').children].some(b => b.textContent === t)) { const b = el('button', t); b.type = 'button'; b.setAttribute('aria-pressed', String(t === tag)); b.onclick = () => { tag = tag === t ? '' : t; for (const x of $('#tags').children) x.setAttribute('aria-pressed', String(x.textContent === tag)); list(); }; $('#tags').append(b); }
  }
  cursor = data.nextCursor; $('#more').hidden = !cursor; $('#empty').hidden = $('#cards').children.length > 0;
}
$('#more').onclick = () => list(true);
// A drawn post or guide page needs nothing more. A drawn list lists public posts only, so a signed-in account gets the full list (members-only posts too) from the API.
const signedIn = () => fetch('/api/portfolio/session', { credentials: 'same-origin', cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(data => Boolean(data?.user)).catch(() => false);
(rendered === 'post' || rendered === 'guide' ? Promise.resolve() : rendered === 'list' ? signedIn().then(yes => { if (!yes) return; $('#tags').replaceChildren(); $('#pager')?.remove(); return list(); }) : id ? detail() : list()).catch(() => { $('#status').textContent = '불러오지 못했어요. 잠시 뒤 다시 시도해 주세요.'; });

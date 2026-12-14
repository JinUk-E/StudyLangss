import { escapeXml as esc, SITE, BOARD_DESCRIPTION } from './insight-feed.mjs';
import { blocksHtml, sourcesHtml } from '../public/shared/insight-html.js';
import { adSlotHtml } from './insight-ads.mjs';
/** Server-rendered pages of the public insight board (spec §11.2): post, list and the three guide pages. Pure text in, text out.
 * Bodies come from the same insight-html.js the browser uses; every other value is escaped here. Only public posts ever reach these functions. */
export const PAGE_SIZE = 20;
export const GUIDE_PAGES = {
  about: { path: '/insights/about', title: '소개', description: '별빛공방 인사이트가 어떤 글이고 어떻게 쓰는지, 출처를 어떻게 다루는지 알려 드려요.' },
  privacy: { path: '/insights/privacy', title: '개인정보 처리방침', description: '인사이트 게시판을 읽을 때 어떤 정보를 어떻게 다루는지 알려 드려요.' },
  contact: { path: '/insights/contact', title: '문의', description: '인사이트 글이나 사이트에 대한 문의 방법을 알려 드려요.' }
};
const dateText = iso => Number.isFinite(Date.parse(iso)) ? new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(iso)) : '';
export const footerHtml = `<footer class="pub-foot"><nav aria-label="사이트 안내"><a href="${GUIDE_PAGES.about.path}">소개</a><a href="${GUIDE_PAGES.privacy.path}">개인정보 처리방침</a><a href="${GUIDE_PAGES.contact.path}">문의</a></nav></footer>`;
/** The static page's <main> replaced by a server-rendered one. */
export const replaceMain = (html, main) => html.replace(/<main class="pub-shell"[^>]*>[\s\S]*<\/main>/, () => main);
/** Pages that stay as they were (unknown post, members-only post) only get the guide links. */
export const withFooter = html => html.replace('</main>', () => `${footerHtml}</main>`);

export function postMain({ post, ads }) {
  const tags = post.tags.length ? ' · ' + post.tags.join(', ') : '';
  return `<main class="pub-shell" data-ssr="post"><article id="detail-view"><p><a href="/insights/">← 인사이트 목록</a></p><p class="pub-notice">이 글은 별빛공방의 AI 비서 스텔라가 자료를 찾아 쓰고, 운영자가 확인한 뒤 올렸어요.</p><h1 id="title">${esc(post.title)}</h1><p id="meta" class="muted">${esc(`스텔라 작성 · ${dateText(post.publishedAt)}${tags}`)}</p>${adSlotHtml(ads, 'top')}<div id="body" class="insight-article">${blocksHtml(post.blocks)}</div>${adSlotHtml(ads, 'bottom')}<h2>출처</h2><div id="sources">${sourcesHtml(post.sources)}</div></article><p id="status" class="muted" role="status"></p>${footerHtml}</main>`;
}
/** items: public list items of one page; page/pages are 1-based. Tag links show the tags of the posts on this page. */
export function listMain({ items, page, pages, tag }) {
  const tags = [...new Set(items.flatMap(i => i.tags))];
  const link = (p, t) => { const q = new URLSearchParams(); if (t) q.set('tag', t); if (p > 1) q.set('page', p); return `/insights/${q.size ? '?' + q : ''}`; };
  const cards = items.map(i => `<a class="pub-card" href="/insights/${esc(i.id)}"><h2>${esc(i.title)}</h2><p>${esc(i.summary)}</p>${i.tags.map(t => `<span class="pill">${esc(t)}</span>`).join('')}<span class="muted">${esc(`스텔라 · ${dateText(i.publishedAt)}`)}</span></a>`).join('');
  const pager = pages > 1 ? `<nav id="pager" class="pub-pager" aria-label="쪽 이동">${page > 1 ? `<a rel="prev" href="${esc(link(page - 1, tag))}">← 이전</a>` : '<span></span>'}<span class="muted">${page} / ${pages}</span>${page < pages ? `<a rel="next" href="${esc(link(page + 1, tag))}">다음 →</a>` : '<span></span>'}</nav>` : '';
  return `<main class="pub-shell" data-ssr="list"><section id="list-view"><p class="eyebrow">STARLIGHT INSIGHTS</p><h1>인사이트</h1><p class="muted">${esc(BOARD_DESCRIPTION)}</p><div id="tags" class="pub-tags">${tags.map(t => `<a href="${esc(link(1, tag === t ? '' : t))}"${t === tag ? ' aria-current="true"' : ''}>${esc(t)}</a>`).join('')}</div><div id="cards" class="pub-cards">${cards}</div>${pager}<button id="more" type="button" hidden>더 보기</button><p id="empty" class="muted"${items.length ? ' hidden' : ''}>아직 공개된 글이 없어요.</p></section><p id="status" class="muted" role="status"></p>${footerHtml}</main>`;
}
/** Absolute JSON-LD for one post. `<`, `>`, `&` and the line separators are written as \u escapes so no value can close the script tag. */
export function jsonLdScript({ origin, post }) {
  const url = `${origin}/insights/${post.id}`;
  const data = { '@context': 'https://schema.org', '@type': 'Article', headline: post.title, description: post.summary, datePublished: post.publishedAt, dateModified: post.updatedAt || post.publishedAt, inLanguage: 'ko', author: { '@type': 'Organization', name: SITE, url: `${origin}/` }, publisher: { '@type': 'Organization', name: SITE }, mainEntityOfPage: { '@type': 'WebPage', '@id': url } };
  const text = JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return `<script type="application/ld+json">${text}</script>`;
}

const contactHtml = contact => {
  if (!contact) return '<p>문의 연락처는 준비 중이에요. 준비되는 대로 이 페이지에 적을게요.</p>';
  if (/^[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}$/.test(contact)) return `<p>메일로 보내 주세요. <a href="mailto:${esc(contact)}">${esc(contact)}</a></p>`;
  try { if (new URL(contact).protocol === 'https:') return `<p>이 주소로 알려 주세요. <a href="${esc(contact)}" rel="noopener nofollow">${esc(contact)}</a></p>`; } catch { /* plain text below */ }
  return `<p>${esc(contact)}</p>`;
};
const guideBody = {
  about: () => `<p>별빛공방 인사이트는 AI 비서 스텔라가 주제를 정해 자료를 찾고, 읽은 내용을 바탕으로 쓰는 글을 모아 두는 곳이에요. 글은 운영자가 확인하고 승인한 뒤에만 공개돼요.</p>
<h2>글은 이렇게 써요</h2><ol><li>스텔라가 웹에서 자료를 검색하고, 공개된 원문을 읽어요.</li><li>읽은 자료만 바탕으로 해요체 글을 써요. 소제목으로 나누고 문단마다 각주 번호를 달아요.</li><li>기계 검사와 다른 모델의 대조 검수를 거쳐요. 출처와 맞지 않는 문장, 숫자, 긴 인용, 베낀 문장을 걸러 내요.</li><li>운영자가 읽어 보고 승인하면 공개돼요. 승인하지 않은 글은 올라오지 않아요.</li></ol>
<h2>출처 원칙</h2><ul><li>글마다 서로 다른 사이트의 출처를 여러 개 달고, 그중 원문을 직접 읽은 것이 있어야 해요.</li><li>각주 번호는 글 아래 출처 목록과 이어져요. 출처 링크는 새 창에서 열려요.</li><li>인용은 짧게만 하고, 원문을 그대로 옮기지 않아요.</li><li>개인 일정, 대화 기록, 비공개 자료는 글을 쓰는 데 쓰지 않아요.</li></ul>
<h2>AI가 쓴 글이에요</h2><p>모든 글에는 AI가 썼다는 안내가 붙어요. 틀린 내용이 있을 수 있으니 중요한 판단 전에는 출처를 직접 확인해 주세요. 잘못된 내용을 발견하면 <a href="${GUIDE_PAGES.contact.path}">문의</a>로 알려 주세요. 확인한 뒤 고치거나 글을 내려요.</p>`,
  privacy: ({ adsOn, contact }) => `<p>이 방침은 별빛공방 인사이트 게시판(<code>/insights</code> 아래 페이지)을 읽을 때의 정보 처리를 설명해요. 최종 수정일은 2026년 12월 14일이에요.</p>
<h2>읽을 때 수집하는 정보</h2><ul><li>계정이나 로그인 없이 읽을 수 있어요. 이름, 메일 주소 같은 정보를 입력받지 않아요.</li><li>공개 글을 읽을 때 이 사이트는 쿠키를 만들지 않아요. 로그인 쿠키는 계정 소유자가 로그인할 때만 생겨요.</li><li>이 사이트의 서버 프로그램은 방문 기록을 따로 저장하지 않아요.</li><li>서버 앞에서 요청을 받는 웹 서버는 요청 속도를 제한하려고 접속 IP 주소를 쓰고, 설정에 따라 접속 IP, 시각, 요청한 주소, 브라우저 종류를 접속 기록으로 남길 수 있어요. 이 기록은 오류 확인과 보안 점검에만 써요.</li><li>알림 기능을 위해 서비스 워커를 등록하지만, 글이나 방문 정보를 저장하지 않아요.</li><li>외부 글꼴, 방문 분석 스크립트, 소셜 위젯은 쓰지 않아요.</li></ul>
<h2>외부 사이트로 가는 링크</h2><p>출처 링크를 누르면 해당 사이트로 이동해요. 이동한 뒤의 정보 처리는 그 사이트의 방침을 따라요. 이 사이트는 이동할 때 이전 주소를 넘기지 않도록 설정해 두었어요.</p>
<h2>광고 (${adsOn ? '적용 중' : '광고를 켠 뒤 적용'})</h2>${adsOn ? '' : '<p>지금은 광고를 넣지 않았어요. 아래 내용은 광고를 켠 뒤부터 적용돼요.</p>'}<ul><li>광고를 켜면 Google 애드센스를 통해 광고가 표시될 수 있어요. Google을 포함한 광고 사업자가 쿠키나 비슷한 기술로 방문 기록을 바탕으로 광고를 보여 줄 수 있어요.</li><li>방문자는 <a href="https://adssettings.google.com" rel="noopener nofollow" target="_blank">Google 광고 설정</a>에서 맞춤 광고를 끌 수 있어요. 자세한 내용은 <a href="https://policies.google.com/technologies/partner-sites" rel="noopener nofollow" target="_blank">Google이 광고 파트너 사이트에서 정보를 쓰는 방식</a>에서 볼 수 있어요.</li><li>광고가 켜진 뒤에는 광고 때문에 생기는 쿠키와 접속 정보가 이 방침에 더해져요.</li></ul>
<h2>보관과 삭제</h2><p>접속 기록의 보관 기간은 서버 설정을 따르고, 오류 확인과 보안 점검 말고는 쓰지 않아요. 쿠키를 만들지 않으므로 방문자가 따로 지울 정보는 없어요. 처리하는 정보에 대해 궁금한 점은 <a href="${GUIDE_PAGES.contact.path}">문의</a>로 알려 주세요.</p>
<h2>방침이 바뀔 때</h2><p>내용이 바뀌면 이 페이지를 고치고 최종 수정일을 바꿔요.</p>`,
  contact: ({ contact }) => `<p>글 내용 오류, 출처 문제, 삭제 요청, 사이트 문의는 아래 방법으로 알려 주세요.</p><h2>연락 방법</h2>${contactHtml(contact)}<h2>알려 주실 때</h2><ul><li>해당 글의 주소를 함께 적어 주세요.</li><li>틀린 부분과 근거를 알려 주시면 확인이 빨라요.</li></ul>`
};
export function guideMain(kind, { contact = '', adsOn = false } = {}) {
  const meta = GUIDE_PAGES[kind];
  return `<main class="pub-shell" data-ssr="guide"><article class="insight-article"><p><a href="/insights/">← 인사이트 목록</a></p><h1>${esc(meta.title)}</h1>${guideBody[kind]({ contact, adsOn })}</article>${footerHtml}</main>`;
}

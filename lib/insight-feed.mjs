/** Search-facing output of the public insight board: RSS, sitemap, robots.txt and the head tags of /insights pages (spec §11.1). Pure text in, text out.
 * Every value is escaped for XML or an HTML attribute here; post bodies never appear (title, summary, address and date only). */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
export const escapeXml = value => String(value ?? '').replace(CONTROL, '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const date = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t) : null; };
const postUrl = (origin, id) => `${origin}/insights/${id}`;
export const SITE = '별빛공방', BOARD_TITLE = `인사이트 · ${SITE}`, BOARD_DESCRIPTION = '스텔라가 자료를 찾아 쓰고, 운영자가 확인한 글이에요.';

/** items: [{id, title, summary, publishedAt}] newest first, public posts only. */
export function rssXml({ origin, items }) {
  const entries = items.map(p => {
    const d = date(p.publishedAt);
    return `<item><title>${escapeXml(p.title)}</title><link>${escapeXml(postUrl(origin, p.id))}</link><guid isPermaLink="true">${escapeXml(postUrl(origin, p.id))}</guid>${d ? `<pubDate>${d.toUTCString()}</pubDate>` : ''}<description>${escapeXml(p.summary)}</description></item>`;
  }).join('');
  const newest = items.map(p => date(p.publishedAt)).filter(Boolean).sort((a, b) => b - a)[0];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${escapeXml(BOARD_TITLE)}</title><link>${escapeXml(`${origin}/insights/`)}</link><description>${escapeXml(BOARD_DESCRIPTION)}</description><language>ko</language>${newest ? `<lastBuildDate>${newest.toUTCString()}</lastBuildDate>` : ''}<atom:link href="${escapeXml(`${origin}/insights/rss.xml`)}" rel="self" type="application/rss+xml"/>${entries}</channel></rss>\n`;
}
/** posts: [{id, publishedAt}] public posts only. The list page comes first; pages: guide page paths, passed only while the index switch is on. */
export function sitemapXml({ origin, posts, pages = [] }) {
  const day = iso => { const d = date(iso); return d ? `<lastmod>${d.toISOString().slice(0, 10)}</lastmod>` : ''; };
  const newest = posts.map(p => p.publishedAt).filter(Boolean).sort().at(-1);
  const urls = [`<url><loc>${escapeXml(`${origin}/insights/`)}</loc>${newest ? day(newest) : ''}</url>`, ...posts.map(p => `<url><loc>${escapeXml(postUrl(origin, p.id))}</loc>${day(p.publishedAt)}</url>`), ...pages.map(path => `<url><loc>${escapeXml(origin + path)}</loc></url>`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>\n`;
}
/** `indexing` false (the default) keeps the old file byte for byte: /insights stays closed. */
export function robotsTxt({ origin, indexing }) {
  const closed = ['/admin', '/api/', '/chat', '/study'];
  return indexing
    ? `User-agent: *\n${closed.map(p => `Disallow: ${p}`).join('\n')}\nAllow: /insights\nSitemap: ${origin}/insights/sitemap.xml\n`
    : `User-agent: *\n${[...closed.slice(0, 3), '/insights', '/study'].map(p => `Disallow: ${p}`).join('\n')}\n`;
}
/** Head tags of the board page. post: {id, title, summary} for one public post, 'none' for the list, null for a post that is unknown or members-only (never indexed).
 * page: {path, title, description} for the list under another address and for the guide pages (about, privacy, contact); it only changes title, description and canonical. */
export function insightsHead({ origin, post, indexing, page = null }) {
  const one = post && post !== 'none', title = page ? `${page.title} · ${SITE}` : one ? `${post.title} · ${SITE}` : BOARD_TITLE, description = page ? page.description : one ? post.summary : BOARD_DESCRIPTION;
  const url = page ? `${origin}${page.path}` : one ? postUrl(origin, post.id) : `${origin}/insights/`, indexable = indexing && post !== null;
  const meta = (k, v, attr = 'name') => `<meta ${attr}="${k}" content="${escapeXml(v)}">`;
  return {
    title,
    robots: meta('robots', indexable ? 'index,follow' : 'noindex,nofollow'),
    tags: post === null ? '' : [
      `<link rel="canonical" href="${escapeXml(url)}">`, meta('description', description),
      meta('og:type', one ? 'article' : 'website', 'property'), meta('og:site_name', SITE, 'property'), meta('og:locale', 'ko_KR', 'property'), meta('og:title', title, 'property'), meta('og:description', description, 'property'), meta('og:url', url, 'property'),
      meta('og:image', `${origin}/site/assets/starlight-glass-star.png`, 'property'), meta('twitter:card', 'summary'),
      `<link rel="alternate" type="application/rss+xml" title="${escapeXml(BOARD_TITLE)}" href="/insights/rss.xml">`
    ].join('')
  };
}
/** The static page with its robots meta and title replaced and the extra tags added before </head>. */
export function applyInsightsHead(html, head) {
  return html.replace(/<meta name="robots"[^>]*>/, () => head.robots).replace(/<title>[^<]*<\/title>/, () => `<title>${escapeXml(head.title)}</title>`).replace('</head>', () => `${head.tags}</head>`);
}

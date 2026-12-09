import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { LIMITS } from './limits.mjs';

const REDIRECTS = 3;
const ALLOWED_TYPES = ['text/html', 'text/plain', 'application/xhtml+xml'];

export class FetchRefused extends Error { constructor(message) { super(message); this.name = 'FetchRefused'; } }

function v4Blocked([a, b, c]) {
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 88 && c === 99) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113);
}
function expandV6(address) {
  let text = address.toLowerCase().split('%')[0];
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) { const [x, y, z, w] = tail.slice(1).map(Number); text = text.slice(0, tail.index) + ((x << 8) | y).toString(16) + ':' + ((z << 8) | w).toString(16); }
  const [head, rest] = text.split('::');
  const left = head ? head.split(':') : [], right = rest === undefined ? [] : rest ? rest.split(':') : [];
  const fill = rest === undefined ? [] : Array(Math.max(8 - left.length - right.length, 0)).fill('0');
  return [...left, ...fill, ...right].map(h => parseInt(h || '0', 16));
}
/** True for anything that is not an ordinary public unicast address. Unparsable input is blocked. */
export function isBlockedAddress(address) {
  const kind = isIP(String(address));
  if (kind === 4) return v4Blocked(address.split('.').map(Number));
  if (kind !== 6) return true;
  const g = expandV6(address);
  if (g.length !== 8 || g.some(Number.isNaN)) return true;
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4Blocked([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]); // mapped, compatible, ::, ::1
  if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true; // unique local, link local, multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002 || (g[0] === 0x64 && g[1] === 0xff9b) || (g[0] === 0x2001 && g[1] === 0) || (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0)) return true; // 6to4, NAT64, discard
  return false;
}
export function isBlockedHostname(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || isIP(host.replace(/^\[|\]$/g, '')) || host.startsWith('[')) return true;
  return host === 'localhost' || ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.duckdns.org'].some(s => host.endsWith(s)) || host === 'duckdns.org';
}
function assertUrl(url) {
  if (url.protocol !== 'https:') throw new FetchRefused('HTTPS 주소만 읽어요.');
  if (url.username || url.password) throw new FetchRefused('자격 증명이 든 주소는 읽지 않아요.');
  if (url.port && url.port !== '443') throw new FetchRefused('443 포트만 읽어요.');
  if (isBlockedHostname(url.hostname)) throw new FetchRefused('내부 주소는 읽지 않아요.');
}

function defaultTransport({ address, family, hostname, path, signal, headers }) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: address, family, port: 443, servername: hostname, method: 'GET', path, headers: { ...headers, Host: hostname }, signal, agent: false }, res => resolve({ status: res.statusCode, headers: res.headers, body: res }));
    req.on('error', reject); req.end();
  });
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', ndash: '–', mdash: '—' };
const decodeEntities = text => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code) => {
  if (code[0] === '#') { const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)); try { return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '; } catch { return ' '; } }
  return entities[code.toLowerCase()] ?? all;
});
const attrs = tag => Object.fromEntries([...tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(m => [m[1].toLowerCase(), decodeEntities(m[2] ?? m[3] ?? '')]));
const metaValue = (html, ...names) => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const a = attrs(tag), key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (names.includes(key) && a.content) return a.content.trim();
  }
  return null;
};
function confirmedDate(value, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || '').trim());
  if (!m) return null;
  const time = Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return Number.isFinite(time) && time <= now + 86400000 && Number(m[1]) >= 1990 ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function publishedAt(html, now) {
  const meta = metaValue(html, 'article:published_time', 'og:article:published_time', 'datepublished', 'date');
  const time = (/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["']/i.exec(html) || [])[1];
  const ld = (/"datePublished"\s*:\s*"([^"]+)"/.exec(html) || [])[1];
  for (const value of [meta, ld, time]) { const date = confirmedDate(value, now); if (date) return date; }
  return null;
}
const HIDDEN = /<([a-z][a-z0-9]*)\b[^>]*?(?:\shidden(?=[\s=>])|aria-hidden\s*=\s*["']true["']|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0)[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi;
/** Text of a page. Scripts, styles, comments, hidden and navigation elements are dropped; the result is plain text only. */
export function extractPage(html, { url, now = Date.now(), limits = LIMITS } = {}) {
  const title = decodeEntities(((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '').replace(/\s+/g, ' ').trim()).slice(0, 250);
  const publisher = (metaValue(html, 'og:site_name') || (url ? new URL(url).hostname.replace(/^www\./, '') : '')).slice(0, 120);
  const date = publishedAt(html, now);
  let body = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|template|svg|iframe|object|embed|canvas|head|nav|footer|aside|form)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  for (let i = 0; i < 3; i++) body = body.replace(HIDDEN, ' ');
  const article = /<(article|main)\b[\s\S]*?<\/\1\s*>/i.exec(body);
  const strip = value => decodeEntities(value.replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/blockquote)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, ' ')).replace(/[ \t\f\v ]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let text = strip(article ? article[0] : body);
  if (article && text.length < 500) text = strip(body);
  return { title, publisher, publishedAt: date, text: text.slice(0, limits.pageChars) };
}

function decode(buffer, contentType) {
  let label = (/charset\s*=\s*["']?([\w-]+)/i.exec(contentType) || [])[1];
  if (!label) label = (/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(buffer.subarray(0, 2048).toString('latin1')) || [])[1];
  try { return new TextDecoder(label || 'utf-8').decode(buffer); } catch { return buffer.toString('utf8'); }
}

/** The only code in the chat server that reads arbitrary web pages. Connects to the resolved IP, never to the name. */
export function createSourceFetcher({ lookup = dnsLookup, transport = defaultTransport, limits = LIMITS, now = Date.now } = {}) {
  async function page(rawUrl, signal) {
    let url;
    try { url = new URL(rawUrl); } catch { throw new FetchRefused('주소 형식이 올바르지 않아요.'); }
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      assertUrl(url);
      const found = await lookup(url.hostname, { all: true, verbatim: true });
      if (!found.length || found.some(a => isBlockedAddress(a.address))) throw new FetchRefused('내부 주소로 이어지는 이름은 읽지 않아요.');
      const target = found[0];
      const response = await transport({ address: target.address, family: target.family, hostname: url.hostname, path: url.pathname + url.search, signal, headers: { 'User-Agent': 'StarlightForge-Insight/1', Accept: 'text/html,text/plain;q=0.8', 'Accept-Encoding': 'identity' } });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
        response.body.destroy?.();
        try { url = new URL(response.headers.location, url); } catch { throw new FetchRefused('이동 주소가 올바르지 않아요.'); }
        continue;
      }
      if (response.status !== 200) { response.body.destroy?.(); throw new FetchRefused(`응답 ${response.status}`); }
      const type = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_TYPES.includes(type)) { response.body.destroy?.(); throw new FetchRefused('읽을 수 없는 형식이에요.'); }
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.length; if (size > limits.pageBytes) { response.body.destroy?.(); throw new FetchRefused('페이지가 너무 커요.'); } chunks.push(chunk); }
      return { url, type, text: decode(Buffer.concat(chunks), response.headers['content-type'] || '') };
    }
    throw new FetchRefused('이동이 너무 많아요.');
  }
  return {
    async fetch(rawUrl, outer) {
      const signal = AbortSignal.any([outer, AbortSignal.timeout(limits.stageMs.fetchPage)].filter(Boolean));
      const { url, type, text } = await page(rawUrl, signal);
      const result = type === 'text/plain'
        ? { title: url.pathname.split('/').pop() || url.hostname, publisher: url.hostname.replace(/^www\./, ''), publishedAt: null, text: text.replace(/[ \t]+/g, ' ').trim().slice(0, limits.pageChars) }
        : extractPage(text, { url: url.href, now: now(), limits });
      if (result.text.length < 200) throw new FetchRefused('읽을 만한 본문이 없어요.');
      return { ...result, url: url.href };
    }
  };
}

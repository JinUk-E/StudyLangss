import { LIMITS } from './limits.mjs';

/** A page cannot close the SOURCE fence: delimiter-like runs are replaced. */
export const escapeSource = text => String(text).replace(/<<</g, '‹‹‹').replace(/>>>/g, '›››');

/** pages: [{title,url,publisher,publishedAt,method,text}] in source order → numbered pack within the character budget. */
export function buildPack(pages, limits = LIMITS) {
  let budget = limits.packChars;
  return pages.map((page, index) => {
    const text = String(page.text || '').slice(0, Math.min(limits.pageChars, Math.max(budget, 0)));
    budget -= text.length;
    return { n: index + 1, title: String(page.title || page.url).slice(0, 250), url: page.url, publisher: String(page.publisher || '').slice(0, 120), publishedAt: page.publishedAt || null, method: page.method === 'original' ? 'original' : 'snippet', text };
  });
}

export function renderPack(pack) {
  return pack.map(s => `<<<SOURCE ${s.n} | ${escapeSource(s.title)} | ${escapeSource(s.publisher)} | 발행일 ${s.publishedAt || '확인 못 함'} | ${s.method === 'original' ? '원문' : '발췌'}>>>\n${escapeSource(s.text)}\n<<<END ${s.n}>>>`).join('\n\n');
}

export const packFits = (pack, limits = LIMITS) => Buffer.byteLength(JSON.stringify(pack)) <= limits.packBytes;

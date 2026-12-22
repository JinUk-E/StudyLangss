import { LIMITS } from './limits.mjs';

const TRACKING = /^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$)/i;

export function normalizeUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  url.hostname = url.hostname.toLowerCase();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
  return url.href;
}
export const domainOf = value => new URL(value).hostname.replace(/^www\./, '');

/** Run every query against the injected search, normalise and de-duplicate. A query that failed fast is tried once more (one that timed out is not), then skipped; zero successes throws. */
export async function collectCandidates({ queries, search, signal, limits = LIMITS }) {
  const seen = new Map();
  let succeeded = 0;
  for (const query of queries) {
    signal.throwIfAborted();
    let results;
    for (let attempt = 0; attempt < 2; attempt++) {   // one immediate retry of a fast failure (5xx, bad body)
      try { results = await search(query, signal, { n: limits.resultsPerQuery }); succeeded++; break; }
      catch (error) {
        signal.throwIfAborted();
        if (error?.name === 'TimeoutError') break;   // the 20 s per-search deadline (chat-upstream.mjs) already ran out: a retry would spend it twice
      }
    }
    if (!results) continue;
    for (const item of results) {
      const url = normalizeUrl(item?.url);
      if (!url || seen.has(url)) continue;
      seen.set(url, { url, title: String(item.title || '').slice(0, 250), snippet: String(item.snippet || '').slice(0, 1000) });
      if (seen.size >= limits.candidates) break;
    }
    if (seen.size >= limits.candidates) break;
  }
  if (!succeeded) throw Object.assign(new Error('검색에 연결하지 못했어요.'), { code: 'search_unavailable' });
  return [...seen.values()];
}

/** Search order kept, at most perDomain pages per domain and `sources` pages overall. */
export function selectSources(candidates, limits = LIMITS) {
  const perDomain = new Map(), chosen = [];
  for (const candidate of candidates) {
    const domain = domainOf(candidate.url), count = perDomain.get(domain) || 0;
    if (count >= limits.perDomain) continue;
    perDomain.set(domain, count + 1); chosen.push(candidate);
    if (chosen.length >= limits.sources) break;
  }
  return chosen;
}

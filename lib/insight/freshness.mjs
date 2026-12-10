import { LIMITS } from '../stella-research/limits.mjs';

/** «Is there news since the last post on this topic?» Pure; no model (spec §14.3). */
const TRACKING = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref|ref_src|spm)$/i;
/** Host (lowercase) + path without the trailing slash + the query minus tracking parameters, keys sorted. Article ids in a query (`?idxno=123`) stay. */
export function normalizeUrl(value) {
  try {
    const u = new URL(value), query = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0);
    return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${query.length ? '?' + new URLSearchParams(query) : ''}`;
  } catch { return String(value).trim().toLowerCase(); }
}
const koreaDate = iso => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);

/** history: {latestAt, urls} of the topic's earlier posts. recent: store.recentSources(). Returns {ok, fresh, dated, since}. */
export function judgeFreshness({ pack, history, recent = [], limits = LIMITS }) {
  const since = koreaDate(history.latestAt);
  const past = new Set([...history.urls, ...recent.flatMap(r => r.urls)].map(normalizeUrl));
  const seen = new Set();   // the same article listed twice counts once
  const fresh = pack.filter(s => {
    const key = normalizeUrl(s.url);
    if (s.method !== 'original' || past.has(key) || seen.has(key) || (s.publishedAt && s.publishedAt <= since)) return false;
    seen.add(key); return true;
  });
  const dated = fresh.filter(s => s.publishedAt).length;
  return { ok: fresh.length >= limits.freshness.minNew && dated >= limits.freshness.minDated, fresh: fresh.length, dated, since };
}
export const sinceDate = koreaDate;

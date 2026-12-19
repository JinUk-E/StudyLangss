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

/** history: {latestAt, urls} of the topic's earlier posts. recent: store.recentSources(): other posts' sources inside the cross window.
 * Returns {ok, fresh, dated, since, originals, excluded}. Each original is counted once, for the first reason that applies: topic (this topic's earlier post) → other (another post in the window) → dup (same article twice in this pack) → old (published on or before `since`); so fresh + the excluded counts = originals. */
export function judgeFreshness({ pack, history, recent = [], limits = LIMITS }) {
  const since = koreaDate(history.latestAt);
  const ofTopic = new Set(history.urls.map(normalizeUrl)), ofOthers = new Set(recent.flatMap(r => r.urls).map(normalizeUrl));
  const seen = new Set();   // the same article listed twice counts once
  const excluded = { topic: 0, other: 0, dup: 0, old: 0 };
  let originals = 0;
  const fresh = pack.filter(s => {
    if (s.method !== 'original') return false;
    originals++;
    const key = normalizeUrl(s.url);
    if (ofTopic.has(key)) { excluded.topic++; return false; }
    if (ofOthers.has(key)) { excluded.other++; return false; }
    if (seen.has(key)) { excluded.dup++; return false; }
    if (s.publishedAt && s.publishedAt <= since) { excluded.old++; return false; }
    seen.add(key); return true;
  });
  const dated = fresh.filter(s => s.publishedAt).length;
  return { ok: fresh.length >= limits.freshness.minNew && dated >= limits.freshness.minDated, fresh: fresh.length, dated, since, originals, excluded };
}
export const sinceDate = koreaDate;

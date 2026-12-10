import { LIMITS } from '../stella-research/limits.mjs';

/** «Is there news since the last post on this topic?» Pure; no model (spec §14.3). */
export function normalizeUrl(value) {
  try { const u = new URL(value); return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`; } catch { return String(value).trim().toLowerCase(); }
}
const koreaDate = iso => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);

/** history: {latestAt, urls} of the topic's earlier posts. recent: store.recentSources(). Returns {ok, fresh, dated, since}. */
export function judgeFreshness({ pack, history, recent = [], limits = LIMITS }) {
  const since = koreaDate(history.latestAt);
  const past = new Set([...history.urls, ...recent.flatMap(r => r.urls)].map(normalizeUrl));
  const fresh = pack.filter(s => s.method === 'original' && !past.has(normalizeUrl(s.url)) && (!s.publishedAt || s.publishedAt > since));
  const dated = fresh.filter(s => s.publishedAt).length;
  return { ok: fresh.length >= limits.freshness.minNew && dated >= limits.freshness.minDated, fresh: fresh.length, dated, since };
}
export const sinceDate = koreaDate;

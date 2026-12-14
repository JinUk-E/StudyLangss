import { escapeXml } from './insight-feed.mjs';
/** Ad slots of the public insight pages (spec §11.2). Everything is off until INSIGHT_ADS_CLIENT holds a publisher id; with no value nothing here changes a byte.
 * Only the /insights pages that carry the ad tags get the wider CSP; every other page keeps the server's default policy. */
const CLIENT = /^ca-pub-\d{10,20}$/, SLOT = /^\d{6,20}$/;
const GOOGLE = {
  'script-src': ['https://pagead2.googlesyndication.com', 'https://*.googlesyndication.com', 'https://*.adtrafficquality.google', 'https://partner.googleadservices.com', 'https://www.googletagservices.com'],
  'frame-src': ['https://googleads.g.doubleclick.net', 'https://tpc.googlesyndication.com', 'https://*.safeframe.googlesyndication.com', 'https://*.adtrafficquality.google', 'https://www.google.com'],
  'img-src': ['https://pagead2.googlesyndication.com', 'https://*.googlesyndication.com', 'https://*.adtrafficquality.google', 'https://www.google.com'],
  'connect-src': ['https://pagead2.googlesyndication.com', 'https://*.googlesyndication.com', 'https://*.adtrafficquality.google', 'https://www.google.com']
};
export function adsConfig(env = process.env) {
  const client = String(env.INSIGHT_ADS_CLIENT || '').trim();
  if (!CLIENT.test(client)) return null;
  const slot = name => SLOT.test(String(env[name] || '').trim()) ? String(env[name]).trim() : null;
  return { client, top: slot('INSIGHT_ADS_SLOT_TOP'), bottom: slot('INSIGHT_ADS_SLOT_BOTTOM') };
}
/** ads.txt text exactly as configured (a literal \n becomes a line break because a service environment holds one line); null when unset. */
export function adsTxt(env = process.env) {
  const value = String(env.INSIGHT_ADS_TXT || '').replace(/\\n/g, '\n').trim();
  return value ? `${value}\n` : null;
}
/** The server's default policy plus the Google ad origins, only for the directives ads need (frame-src is added when the base has none). */
export function cspWithAds(base) {
  const parts = base.split(';').map(p => p.trim()).filter(Boolean), seen = new Set();
  const out = parts.map(part => { const [name, ...values] = part.split(/\s+/); if (!GOOGLE[name]) return part; seen.add(name); return [name, ...values, ...GOOGLE[name]].join(' '); });
  for (const name of Object.keys(GOOGLE)) if (!seen.has(name)) out.push(`${name} ${GOOGLE[name].join(' ')}`);
  return out.join('; ');
}
/** The loader tag for <head> (the script loads from Google; the per-slot push lives in our own /site/insight-ads.js because inline script is blocked by CSP). */
export const adsHead = ads => ads ? `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${escapeXml(ads.client)}" crossorigin="anonymous"></script><script type="module" src="/site/insight-ads.js"></script>` : '';
/** A place above or below the post. With a slot id it is a real ad unit, without one only an empty marker. */
export function adSlotHtml(ads, position) {
  if (!ads) return '';
  const slot = ads[position];
  return slot ? `<aside class="ad-slot" data-ad-position="${position}" aria-label="광고"><ins class="adsbygoogle" data-ad-client="${escapeXml(ads.client)}" data-ad-slot="${escapeXml(slot)}" data-ad-format="auto" data-full-width-responsive="true"></ins></aside>` : `<aside class="ad-slot" data-ad-position="${position}" aria-label="광고"></aside>`;
}

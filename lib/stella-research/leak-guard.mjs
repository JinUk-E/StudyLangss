import { readFileSync } from 'node:fs';

/** Words that must never reach an outside search engine or a public post (spec §5). 스텔라·니지카·별빛공방 are allowed. */
export const BASE_BLOCKLIST = Object.freeze(['MoraeGames', '모래게임즈', '모래봇', '모래공방', '어드민', 'ProjectP', 'ProjectHB', 'BlindMaze', '유현', '유화', '유담', '유진', 'duckdns']);
const PATTERNS = [
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ['private_ip', /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})\b/],
  ['local_path', /\/Users\/[^\s]+/]
];
const squash = text => text.normalize('NFKC').toLowerCase().replace(/[\s​-‏⁠﻿\-_.·]+/g, '');
const ascii = term => /^[\x20-\x7e]+$/.test(term);
const escapeRe = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** terms() returns extra words (owner blocklist file). Matching ignores case, spacing and separators. */
export function createLeakGuard({ file = null, terms = () => [] } = {}) {
  const extra = () => {
    let fromFile = [];
    if (file) { try { const value = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(value.terms)) fromFile = value.terms; } catch { /* missing file means no extra words */ } }
    return [...fromFile, ...terms()].filter(t => typeof t === 'string' && t.trim().length >= 2).slice(0, 500);
  };
  return {
    base: BASE_BLOCKLIST,
    extra,
    check(text) {
      const value = String(text ?? '');
      const squashed = squash(value), hits = [];
      for (const term of [...BASE_BLOCKLIST, ...extra()]) {
        const needle = squash(term);
        if (!needle) continue;
        const found = ascii(term) ? new RegExp(`(?<![a-z0-9])${escapeRe(needle)}(?![a-z0-9])`).test(squashed) : squashed.includes(needle);
        if (found) hits.push(term);
      }
      for (const [name, pattern] of PATTERNS) if (pattern.test(value)) hits.push(name);
      return { ok: hits.length === 0, hits };
    }
  };
}

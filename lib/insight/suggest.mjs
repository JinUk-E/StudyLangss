import { LIMITS } from '../stella-research/limits.mjs';
import { SECRET } from './gate.mjs';

/** Topic suggestion rules (spec §15). Pure: a model answer in, a checked {name, direction} or null out. */
const squash = text => String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const bigrams = text => { const set = new Set(); for (let i = 0; i + 2 <= text.length; i++) set.add(text.slice(i, i + 2)); return set; };

/** Same letters, one contains the other (3+ letters), or most letter pairs shared. */
export function similar(a, b, threshold = LIMITS.suggest.similarity) {
  const x = squash(a), y = squash(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x))) return true;
  const p = bigrams(x), q = bigrams(y);
  if (!p.size || !q.size) return false;
  let shared = 0; for (const g of p) if (q.has(g)) shared++;
  return (2 * shared) / (p.size + q.size) >= threshold;
}

/** A bare address such as «phish.example.com» counts as a link. Only common top-level domains are listed, so «Node.js» or «3.5» pass. */
const TLD = 'com|net|org|io|kr|co|me|app|dev|ai|xyz|info|biz|us|uk|jp|cn|de|fr|ru|tv|cc|gl|ly|link|site|online|top|shop|store|tech|cloud|page|so|to|sh|gg|im|ws|in|eu|ca|au|br|it|nl|es|pw|tk|ml|ga|cf|club|vip|live|work|click|zip|mov';
const UNSAFE = new RegExp(`https?:|www\\.|\\]\\(|\`|@|[—–―\\\\]|\\b[a-z0-9-]+\\.(?:${TLD})(?![a-z0-9])`, 'i');

/** raw: parsed model JSON. taken: names that must not be repeated (topics, this job's topic, recent suggestions). */
export function checkSuggestion(raw, { leakGuard, taken = [], limits = LIMITS }) {
  if (!raw || typeof raw.name !== 'string' || typeof raw.direction !== 'string') return null;
  const name = raw.name.trim().replace(/\s+/g, ' '), direction = raw.direction.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > limits.topicName || !direction || direction.length > limits.topicDirection) return null;
  if (UNSAFE.test(name) || UNSAFE.test(direction) || SECRET.some(p => p.test(`${name}\n${direction}`))) return null;
  if (!leakGuard.check(`${name}\n${direction}`).ok) return null;
  if (taken.some(t => similar(name, t, limits.suggest.similarity))) return null;
  return { name, direction };
}

/** Pure time rules of the automatic insight run (spec §14). No imports: Korea has no daylight saving, so the offset is fixed at +9 hours. */
const KST = 9 * 3600000, DAY = 86400000;
export const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = time => { const m = TIME_PATTERN.exec(time); return Number(m[1]) * 60 + Number(m[2]); };

/** The slot times of one input: `times` (up to 3 «HH:MM», any order) or the old single `time`. */
const timesOf = ({ times, time }) => [...new Set(times ?? [time])].map(minutesOf).sort((a, b) => a - b);
/** Gaps between slots that really follow each other are all at least `minGapMin` minutes: inside a day, and from the last slot to the next day's first only when `days` has two consecutive days. A lone time always passes. */
export function slotGapsOk(times, minGapMin, days = [0, 1, 2, 3, 4, 5, 6]) {
  const m = timesOf({ times }), wraps = days.some(d => days.includes((d + 1) % 7));   // the last→first gap only exists when a next day also runs
  return m.every((x, i) => i + 1 < m.length ? m[i + 1] - x >= minGapMin : !wraps || m.length < 2 || m[0] + 1440 - x >= minGapMin);
}

/** The closest slot to `now` (ISO) looking back (`dir` -1: at or before now) or ahead (`dir` 1: after now), within a week; null when none. */
function findSlot(input, dir) {
  const { now, days } = input, minutes = timesOf(input);
  const t = now.getTime(), local = t + KST, midnight = local - (((local % DAY) + DAY) % DAY);
  for (let step = 0; step <= 7; step++) {
    const day = midnight + dir * step * DAY;
    if (!days.includes(new Date(day).getUTCDay())) continue;
    const slots = minutes.map(min => day + min * 60000 - KST).filter(slot => dir < 0 ? slot <= t : slot > t);
    if (slots.length) return new Date(dir < 0 ? Math.max(...slots) : Math.min(...slots)).toISOString();
  }
  return null;
}
export const latestSlot = input => findSlot(input, -1);
export const nextSlot = input => findSlot(input, 1);
/** idle: nothing new · due: run it now · missed: the latest slot is older than the grace time. */
export function dueSlot({ now, days, time, times, lastSlot, graceMs }) {
  const slot = latestSlot({ now, days, time, times });
  if (!slot || (lastSlot && slot <= lastSlot)) return { slot, state: 'idle' };
  return { slot, state: now.getTime() - Date.parse(slot) <= graceMs ? 'due' : 'missed' };
}
/** Enabled topics, the one used longest ago first (never used first, then by id); disabled topics after them. The first one is the next run's topic.
 * «Never used first» is for the owner's topics only: an auto-registered topic (`source: 'auto'`) counts as used when it was registered, so it waits one full turn behind the owner's topics (spec §15.5). */
export function orderTopics(topics) {
  const used = t => t.lastUsedAt || (t.source === 'auto' ? t.createdAt : null) || null;
  const byUse = (a, b) => (used(a) ? 1 : 0) - (used(b) ? 1 : 0) || (used(a) < used(b) ? -1 : used(a) > used(b) ? 1 : 0) || a.id - b.id;
  return [...topics.filter(t => t.enabled).sort(byUse), ...topics.filter(t => !t.enabled).sort((a, b) => a.id - b.id)];
}
/** `exclude`: topic ids already tried in this round (spec §14.2, following up on «no news»). */
export const pickTopic = (topics, { exclude = [] } = {}) => orderTopics(topics).find(t => t.enabled && !exclude.includes(t.id)) || null;

/** The request key of the n-th attempt (1-based) of a round: the first is the round itself, later ones add `:n`. */
export const attemptKey = (slot, n) => n <= 1 ? `schedule:${slot}` : `schedule:${slot}:${n}`;
const FINISHED = ['stored', 'held', 'failed', 'withdrawn', 'published'], NO_NEWS = ['no_news', 'too_few_sources'];
/** What to do about a round that was queued (spec §14.2). `attempts`: the round's jobs in order (`{state, failure}`).
 * wait: the last one is still running · done: it ended some other way, its own report applies · retry: take the next topic · gave_up: no news for the whole round, or no time/topics left. */
export function nextAttempt({ attempts, now, slot, graceMs, maxTries }) {
  const last = attempts.at(-1);
  if (!last) return 'done';
  if (!FINISHED.includes(last.state)) return 'wait';
  if (last.state !== 'failed' || !NO_NEWS.includes(last.failure)) return 'done';
  return attempts.length >= maxTries || now.getTime() - Date.parse(slot) > graceMs ? 'gave_up' : 'retry';
}

const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];
/** «12/14(월) 03:30» in Korea time. */
export function slotLabel(iso) {
  const local = new Date(Date.parse(iso) + KST);
  return `${local.getUTCMonth() + 1}/${local.getUTCDate()}(${WEEKDAY[local.getUTCDay()]}) ${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
}

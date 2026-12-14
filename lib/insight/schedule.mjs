/** Pure time rules of the automatic insight run (spec §14). No imports: Korea has no daylight saving, so the offset is fixed at +9 hours. */
const KST = 9 * 3600000, DAY = 86400000;
export const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = time => { const m = TIME_PATTERN.exec(time); return Number(m[1]) * 60 + Number(m[2]); };

/** The slot times of one input: `times` (up to 3 «HH:MM», any order) or the old single `time`. */
const timesOf = ({ times, time }) => [...new Set(times ?? [time])].map(minutesOf).sort((a, b) => a - b);
/** Gaps between the slot times (the wrap to the next day included) are all at least `minGapMin` minutes; a lone time always passes. */
export function slotGapsOk(times, minGapMin) {
  const m = timesOf({ times });
  return m.every((x, i) => m.length < 2 || (i + 1 < m.length ? m[i + 1] - x : m[0] + 1440 - x) >= minGapMin);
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
/** Enabled topics, the one used longest ago first (never used first, then by id); disabled topics after them. The first one is the next run's topic. */
export function orderTopics(topics) {
  const byUse = (a, b) => (a.lastUsedAt ? 1 : 0) - (b.lastUsedAt ? 1 : 0) || (a.lastUsedAt < b.lastUsedAt ? -1 : a.lastUsedAt > b.lastUsedAt ? 1 : 0) || a.id - b.id;
  return [...topics.filter(t => t.enabled).sort(byUse), ...topics.filter(t => !t.enabled).sort((a, b) => a.id - b.id)];
}
export const pickTopic = topics => orderTopics(topics).find(t => t.enabled) || null;

const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];
/** «12/14(월) 03:30» in Korea time. */
export function slotLabel(iso) {
  const local = new Date(Date.parse(iso) + KST);
  return `${local.getUTCMonth() + 1}/${local.getUTCDate()}(${WEEKDAY[local.getUTCDay()]}) ${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
}

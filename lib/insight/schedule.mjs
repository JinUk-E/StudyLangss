/** Pure time rules of the automatic insight run (spec §14). No imports: Korea has no daylight saving, so the offset is fixed at +9 hours. */
const KST = 9 * 3600000, DAY = 86400000;
export const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = time => { const m = TIME_PATTERN.exec(time); return Number(m[1]) * 60 + Number(m[2]); };

/** The latest slot at or before `now` (ISO), or null when there is none in the last week. */
export function latestSlot({ now, days, time }) {
  const t = now.getTime(), local = t + KST, midnight = local - (((local % DAY) + DAY) % DAY);
  for (let back = 0; back <= 7; back++) {
    const day = midnight - back * DAY;
    if (!days.includes(new Date(day).getUTCDay())) continue;
    const slot = day + minutesOf(time) * 60000 - KST;
    if (slot <= t) return new Date(slot).toISOString();
  }
  return null;
}
/** The first slot after `now` (ISO), or null when days is empty. */
export function nextSlot({ now, days, time }) {
  const t = now.getTime(), local = t + KST, midnight = local - (((local % DAY) + DAY) % DAY);
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = midnight + ahead * DAY;
    if (!days.includes(new Date(day).getUTCDay())) continue;
    const slot = day + minutesOf(time) * 60000 - KST;
    if (slot > t) return new Date(slot).toISOString();
  }
  return null;
}
/** idle: nothing new · due: run it now · missed: the latest slot is older than the grace time. */
export function dueSlot({ now, days, time, lastSlot, graceMs }) {
  const slot = latestSlot({ now, days, time });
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

import { LIMITS } from '../stella-research/limits.mjs';
import { dueSlot, nextSlot, pickTopic, nextAttempt, attemptKey } from './schedule.mjs';

/** The only things the scheduler may be handed (spec §14.5). It reaches the pipeline through the submitter alone. */
export const SCHEDULER_DEPENDENCIES = Object.freeze(['store', 'submitter', 'clock', 'notify']);
const SKIPPED = { day: 'skipped_limit', reviews: 'skipped_reviews', leak: 'skipped_leak', no_topic: 'skipped_no_topic' };

/** One-minute timer inside the chat server: when a slot is due, hands the least recently used enabled topic to `submitter.submit`. */
export function createInsightScheduler(deps, { tickMs = 60000, graceMs = LIMITS.schedule.graceMs, auto = true } = {}) {
  const unknown = Object.keys(deps).filter(k => !SCHEDULER_DEPENDENCIES.includes(k));
  if (unknown.length) throw new Error(`자동 실행기가 받을 수 없는 항목이에요: ${unknown.join(', ')}`);
  const { store, submitter, clock = () => new Date(), notify = async () => {} } = deps;
  const { topicTries } = LIMITS.schedule;
  let running = false;
  const say = event => Promise.resolve().then(() => notify(event)).catch(() => {});

  /** Returns the outcome code, or null when nothing was due (or the slot is retried next minute). */
  async function tick() {
    if (running) return null;
    running = true;
    try {
      const schedule = store.getSchedule();
      if (!schedule.enabled) return schedule.lastOutcome?.startsWith('queued:') ? await followUp({ schedule, now: clock() }) : null;   // switched off in the middle of a round: it is closed with its one line
      const now = clock(), { slot, state } = dueSlot({ now, days: schedule.days, times: schedule.times, lastSlot: schedule.lastSlot, graceMs });
      if (state === 'idle') return schedule.lastOutcome?.startsWith('queued:') ? await followUp({ schedule, now }) : null;
      const finish = outcome => { store.recordSchedule({ lastSlot: slot, outcome }); return outcome; };
      if (state === 'missed') return finish(schedule.lastOutcome === 'busy' ? 'missed_busy' : 'missed');   // busy: the server was up but the earlier job ran past the grace time
      const earlier = store.getJobByRequestKey(`schedule:${slot}`);   // a crash after submit: that slot already has its job, whatever the topics look like now
      if (earlier) return finish(`queued:${earlier.code}`);
      const topic = pickTopic(store.listTopics());
      if (!topic) return finish('skipped_no_topic');
      const result = submitter.submit({ topicId: topic.id, trigger: 'schedule', requestKey: `schedule:${slot}` });
      if (result.ok) return finish(`queued:${result.job.code}`);
      if (result.reason === 'running') { store.recordSchedule({ outcome: 'busy' }); return null; }   // the slot stays open for the next minute; `lastSlot` is not written
      const outcome = SKIPPED[result.reason];
      if (!outcome) throw new Error(result.reply || 'schedule refused');
      finish(outcome);
      await say({ kind: outcome, topicId: topic.id, reason: result.reply, next: nextSlot({ now, days: schedule.days, times: schedule.times }) });
      return outcome;
    } finally { running = false; }
  }
  /** A round that was queued (spec §14.2): when its topic had no news, the next topic goes in under the same round, up to `topicTries`. Returns the outcome code when something was decided, else null. */
  async function followUp({ schedule, now }) {
    // the round is the one of the job the last result names, not the slot the clock shows: the owner may have changed the times meanwhile
    const last = store.getJob(schedule.lastOutcome.slice('queued:'.length)), slot = /^schedule:(.+?)(?::\d)?$/.exec(last?.requestKey || '')?.[1];
    if (!slot) return null;
    const attempts = [];
    for (let n = 1; n <= topicTries; n++) { const job = store.getJobByRequestKey(attemptKey(slot, n)); if (!job) break; attempts.push(job); }
    let verdict = nextAttempt({ attempts, now, slot, graceMs, maxTries: topicTries });
    if (!schedule.enabled && verdict === 'retry') verdict = 'gave_up';   // off: no new try, but the round still ends with its one line
    const next = schedule.enabled ? nextSlot({ now, days: schedule.days, times: schedule.times }) : null;
    if (verdict === 'wait' || verdict === 'done') return null;
    const topic = verdict === 'retry' ? pickTopic(store.listTopics(), { exclude: attempts.map(j => j.topicId) }) : null;
    if (!topic) {   // the whole round had no news (or no topic is left): one line to Nijika, nothing is retried again
      store.recordSchedule({ outcome: 'skipped_news' });
      await say({ kind: 'skipped_news', topics: attempts.map(j => j.topicText), next });
      return 'skipped_news';
    }
    const result = submitter.submit({ topicId: topic.id, trigger: 'schedule', requestKey: attemptKey(slot, attempts.length + 1) });
    if (result.ok) { const outcome = `queued:${result.job.code}`; store.recordSchedule({ outcome }); return outcome; }
    if (result.reason === 'running') return null;   // a handwritten job is running: the same check next minute, inside the grace time
    const outcome = SKIPPED[result.reason];
    if (!outcome) throw new Error(result.reply || 'schedule refused');
    store.recordSchedule({ outcome });
    await say({ kind: outcome, topicId: topic.id, reason: result.reply, next: nextSlot({ now, days: schedule.days, times: schedule.times }) });
    return outcome;
  }
  const timer = auto ? setInterval(() => tick().catch(() => {}), tickMs) : null;
  timer?.unref();
  if (auto) tick().catch(() => {});
  return { tick, close() { if (timer) clearInterval(timer); } };
}

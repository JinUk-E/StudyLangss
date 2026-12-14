import { LIMITS } from '../stella-research/limits.mjs';
import { dueSlot, nextSlot, pickTopic } from './schedule.mjs';

/** The only things the scheduler may be handed (spec §14.5). It reaches the pipeline through the submitter alone. */
export const SCHEDULER_DEPENDENCIES = Object.freeze(['store', 'submitter', 'clock', 'notify']);
const SKIPPED = { day: 'skipped_limit', reviews: 'skipped_reviews', leak: 'skipped_leak', no_topic: 'skipped_no_topic' };

/** One-minute timer inside the chat server: when a slot is due, hands the least recently used enabled topic to `submitter.submit`. */
export function createInsightScheduler(deps, { tickMs = 60000, graceMs = LIMITS.schedule.graceMs, auto = true } = {}) {
  const unknown = Object.keys(deps).filter(k => !SCHEDULER_DEPENDENCIES.includes(k));
  if (unknown.length) throw new Error(`자동 실행기가 받을 수 없는 항목이에요: ${unknown.join(', ')}`);
  const { store, submitter, clock = () => new Date(), notify = async () => {} } = deps;
  let running = false;
  const say = event => Promise.resolve().then(() => notify(event)).catch(() => {});

  /** Returns the outcome code, or null when nothing was due (or the slot is retried next minute). */
  async function tick() {
    if (running) return null;
    running = true;
    try {
      const schedule = store.getSchedule();
      if (!schedule.enabled) return null;
      const now = clock(), { slot, state } = dueSlot({ now, days: schedule.days, times: schedule.times, lastSlot: schedule.lastSlot, graceMs });
      if (state === 'idle') return null;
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
  const timer = auto ? setInterval(() => tick().catch(() => {}), tickMs) : null;
  timer?.unref();
  if (auto) tick().catch(() => {});
  return { tick, close() { if (timer) clearInterval(timer); } };
}

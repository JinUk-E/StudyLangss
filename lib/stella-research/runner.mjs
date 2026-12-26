import { LIMITS } from './limits.mjs';
import { ModelError, collectText } from './model.mjs';
import { collectCandidates, selectSources, domainOf } from './search.mjs';
import { buildPack, renderPack, packFits } from './pack.mjs';
import { queriesMessages, parseQueries, outlineMessages, parseOutline, draftMessages, parseDraft, suggestMessages, parseSuggestion, spotMessages, parseSpotFixes, writingRules } from '../insight/writer.mjs';
import { checkSuggestion } from '../insight/suggest.mjs';
import { runGate } from '../insight/gate.mjs';
import { autoCorrect } from '../insight/autocorrect.mjs';
import { runReview, ReviewUnparsable } from '../insight/review.mjs';
import { findSpots, applySpotFixes, pruneSpots, prunedWarning, bodyLength } from '../insight/spots.mjs';
import { judgeFreshness, sinceDate } from '../insight/freshness.mjs';
import { dueSlot } from '../insight/schedule.mjs';

/** The only things the runner may be handed. The library, tasks, planner, ideas, news and chat history have no slot (spec §5). */
export const RUNNER_DEPENDENCIES = Object.freeze(['upstream', 'search', 'fetchSource', 'store', 'clock', 'isBusy', 'lock', 'notify']);

export const FAILURE_TEXT = Object.freeze({
  search_unavailable: '검색에 연결하지 못했어요', too_few_sources: '자료가 부족해요', no_thesis: '이번 자료로는 쓸 거리가 없어요', leak_queries: '안전한 검색어를 만들지 못했어요',
  model_error: '모델 응답을 받지 못했어요', busy: '대화가 이어져 작업을 마치지 못했어요', timeout: '시간이 너무 오래 걸렸어요', interrupted: '서버가 다시 시작되어 끊겼어요',
  check_failed: '검사를 통과하지 못했어요', review_unparsable: '대조 검수 답을 읽지 못했어요', review_queue_full: '검토 대기 글이 가득 찼어요', no_news: '지난 글 이후 새 소식이 적어요'
});

/** `extra`: columns saved with the failed state (`findings`, `pack`: spec §14.3 failure record). */
class JobFailure extends Error { constructor(code, detail = '', extra = {}) { super(code); this.code = code; this.detail = detail; this.extra = extra; } }
class Deferred extends Error {}
class Closed extends Error {}
const BUSY = Symbol('conversation');
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
/** Mechanical failures that sit in single sentences: they go to the sentence step (spec §8.7). Every other failure is about the whole post. */
const SPOT_GATE = ['copy_overlap', 'facts', 'rule_echo'];

/** Background research + insight writing. One job at a time, behind the shared background lock, yielding to conversation. */
export function createResearchRunner(deps, { writerModel = 'qwen3.8:27b', reviewModel = 'gemma4:12b', leakGuard, limits = LIMITS, tickMs = 60000, auto = true, strictFacts = true, busyPollMs = 1000 } = {}) {
  const unknown = Object.keys(deps).filter(k => !RUNNER_DEPENDENCIES.includes(k));
  if (unknown.length) throw new Error(`연구 작업기가 받을 수 없는 항목이에요: ${unknown.join(', ')}`);
  const { upstream, search, fetchSource, store, clock = () => new Date(), isBusy = () => false, lock, notify = async () => {} } = deps;
  const closeCtl = new AbortController(), rules = writingRules();
  let running = false, lastPurge = 0;
  const modelOptions = { num_ctx: limits.model.numCtx, num_predict: limits.model.numPredict };
  const say = (event) => Promise.resolve().then(() => notify(event)).catch(() => {});

  /** A model stage: yields to conversation (abort → Deferred), times out, and retries a broken answer once. */
  async function model(ms, job, run) {
    let lastError;
    // the whole job has `jobMs`: a stage never runs past what is left of it (spec §9)
    const left = limits.jobMs - (clock().getTime() - Date.parse(job.startedAt));
    if (left <= 0) throw new JobFailure(job.deferrals ? 'busy' : 'timeout');
    ms = Math.min(ms, left);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (isBusy()) throw new Deferred();
      const ctl = new AbortController(), watch = setInterval(() => { if (isBusy()) ctl.abort(BUSY); }, busyPollMs);
      const signal = AbortSignal.any([ctl.signal, closeCtl.signal, AbortSignal.timeout(ms)]);
      try { return await run(signal); }
      catch (error) {
        if (closeCtl.signal.aborted) throw new Closed();
        if (ctl.signal.aborted && ctl.signal.reason === BUSY) throw new Deferred();
        if (signal.aborted) throw new JobFailure('timeout');
        if (error instanceof ReviewUnparsable) throw error;
        lastError = error;
      } finally { clearInterval(watch); }
    }
    throw new JobFailure(lastError?.code || 'model_error');
  }
  const ask = (model_, messages, signal, options) => collectText(upstream, model_, messages, signal, { options });
  async function plain(ms, run) {
    const signal = AbortSignal.any([closeCtl.signal, AbortSignal.timeout(ms)]);
    try { return await run(signal); } catch (error) { if (closeCtl.signal.aborted) throw new Closed(); if (signal.aborted) throw new JobFailure('timeout'); throw error; }
  }

  async function research(job, topic) {
    store.setState(job.id, 'researching');
    // Automatic runs only: a topic that already has posts needs news since the last one (spec §14.3). Handwritten requests are never judged.
    const history = job.trigger === 'schedule' && job.topicId ? store.topicHistory(job.topicId, job.id) : null;
    if (!job.queries) {
      const since = history && sinceDate(history.latestAt);
      const raw = await model(limits.stageMs.queries, job, signal => ask(writerModel, queriesMessages({ topic, now: clock(), since }), signal).then(text => parseQueries(text, limits)));
      const queries = raw.filter(q => leakGuard.check(q).ok);
      if (!queries.length) throw new JobFailure('leak_queries');
      job = store.updateJob(job.id, { queries, step: 'queries' });
    }
    if (!job.pack) {
      const pages = await plain(limits.stageMs.fetchAll + limits.stageMs.fetchPage * 2, async signal => {
        let candidates;
        try { candidates = await collectCandidates({ queries: job.queries, search, signal, limits }); }
        catch (error) { if (error.code === 'search_unavailable') throw new JobFailure('search_unavailable'); throw error; }
        const out = [], started = Date.now();
        for (const candidate of selectSources(candidates, limits)) {
          signal.throwIfAborted();
          const room = Date.now() - started < limits.stageMs.fetchAll;
          try {
            if (!room) throw new Error('time');
            const page = await fetchSource(candidate.url, signal);
            out.push({ title: page.title || candidate.title, url: page.url || candidate.url, publisher: page.publisher, publishedAt: page.publishedAt, method: 'original', text: page.text });
          } catch { signal.throwIfAborted(); if (candidate.snippet) out.push({ title: candidate.title, url: candidate.url, publisher: domainOf(candidate.url), publishedAt: null, method: 'snippet', text: candidate.snippet }); }
        }
        return out;
      });
      const originals = pages.filter(p => p.method === 'original').length;
      if (originals < limits.minOriginals) throw new JobFailure('too_few_sources', '', { findings: { pages: pages.length, originals } });
      const pack = buildPack(pages, limits);
      if (!packFits(pack, limits)) throw new JobFailure('model_error', 'pack too large');
      if (history) {
        const { ok, ...found } = judgeFreshness({ pack, history, recent: store.recentSources(limits.freshness.crossDays, job.id), limits });
        if (!ok) throw new JobFailure('no_news', '', { pack, findings: { pages: pack.length, ...found, need: { minNew: limits.freshness.minNew, minDated: limits.freshness.minDated } } });
      }
      job = store.updateJob(job.id, { pack, step: 'pack' });
    }
    return job;
  }

  async function write(job, topic) {
    const ids = job.pack.map(s => s.n), packText = renderPack(job.pack);
    if (!job.outline) {
      store.setState(job.id, 'outlining');
      const outline = await model(limits.stageMs.outline, job, signal => ask(writerModel, outlineMessages({ topic, packText, note: job.note }), signal, modelOptions).then(text => parseOutline(text, ids)));
      if (outline.thesis === null) throw new JobFailure('no_thesis');
      job = store.updateJob(job.id, { outline, step: 'outline' });
    }
    if (!job.draft) {
      store.setState(job.id, 'drafting');
      const draft = await model(limits.stageMs.draft, job, signal => ask(writerModel, draftMessages({ topic, outline: job.outline, packText, note: job.note }), signal, modelOptions).then(parseDraft));
      job = store.updateJob(job.id, { draft: JSON.stringify(draft), step: 'draft' });
    }
    return job;
  }

  /** Warnings only: one fix attempt when time allows (spec §8.4). The fixed draft replaces the old one only if it has no blocking failure and no more warnings; any trouble keeps the old draft. */
  async function softFix(job, topic, draft, packText) {
    const warnings = job.checks.warnings, keep = () => store.updateJob(job.id, { checks: { ...job.checks, softTried: true } });
    if (clock().getTime() - Date.parse(job.startedAt) + limits.stageMs.fix + limits.stageMs.review >= limits.jobMs) return keep();
    store.setState(job.id, 'drafting');
    try {
      const fixed = await model(limits.stageMs.fix, job, signal => ask(writerModel, draftMessages({ topic, outline: job.outline, packText, note: job.note, problems: warnings, previous: draft.body }), signal, modelOptions).then(parseDraft));
      const corrected = autoCorrect(fixed), next = { head: corrected.head, body: corrected.body };
      const gate = runGate({ head: next.head, body: next.body, pack: job.pack, leakGuard, recent: store.recentSources(90, job.id), strictFacts, limits, rules });
      const codes = list => new Set(list.map(w => w.split(':')[0])), before = codes(warnings);
      if (gate.ok && [...codes(gate.warnings)].every(c => before.has(c))) { store.setState(job.id, 'checking'); return store.updateJob(job.id, { draft: JSON.stringify(next), checks: { ...gate, softTried: true }, step: 'soft_fix' }); }
    } catch (error) { if (error instanceof Deferred || error instanceof Closed || error instanceof ReviewUnparsable) throw error; }
    store.setState(job.id, 'checking');
    return keep();
  }

  /** The one short call both suggestion paths share (spec §15.1, §15.7): at most one new topic, checked, then stored. Returns 'made' · 'none' (the model had nothing) · 'rejected' (the checks refused it) · 'no_room' (a cap was reached on the way in) · null (conversation came first: nothing is recorded, try again). */
  async function offerTopic({ job, topic }) {
    const names = store.listTopics().map(t => t.name);
    let raw;
    try { raw = await model(limits.stageMs.suggest, job, signal => ask(writerModel, suggestMessages({ topic, names, packText: renderPack(job.pack) }), signal, { ...modelOptions, num_predict: limits.suggest.numPredict }).then(parseSuggestion)); }
    catch (error) { if (error instanceof Deferred) return null; throw error; }   // conversation first; the job is already done
    if (!raw) return 'none';
    const checked = checkSuggestion(raw, { leakGuard, taken: [...names, topic.text, ...store.recentSuggestionNames(limits.suggest.recentDays)], limits });
    if (!checked) return 'rejected';
    return store.addSuggestion({ ...checked, jobId: job.id }) ? 'made' : 'no_room';
  }

  /** One short call after a stored review copy: at most one new topic for the owner to accept (spec §15). Never changes the job. */
  async function suggest(id, topic) {
    if (isBusy() || closeCtl.signal.aborted || !store.suggestionRoom()) return;
    const job = store.getJob(id);
    if (!job?.pack || job.state !== 'stored') return;
    await offerTopic({ job, topic });
  }

  /** The daily suggestion (spec §15.7): once a day, from the newest kept source pack of the last `materialDays` days, whatever state its job ended in. No search, no page reading. Returns the outcome code to record, or null to try again next minute. */
  async function dailySuggest() {
    if (!store.getSchedule().suggestDaily) return 'off';
    if (!store.suggestionRoom()) return 'no_room';
    const source = store.latestPackJob(limits.suggest.materialDays);
    if (!source) return 'no_material';
    const stub = { id: source.id, pack: source.pack, startedAt: clock().toISOString(), deferrals: 0 };   // the stage clock of a suggestion is its own, not the finished job's
    return offerTopic({ job: stub, topic: { text: source.topicText } });
  }

  /** The sentence step (spec §8.7) for flagged sentences: one model rewrite of just those sentences, then taking out what is still flagged. Every change goes back through the gate and the cross-check. */
  async function spotStep(job, topic, draft, spots, problems) {
    const spot = job.checks.spot || {}, base = spot.baseLength ?? bodyLength(draft.body), prev = job.review?.verdicts ?? spot.prev ?? null;
    const recheck = extra => ({ ...job.checks, ok: false, recheck: true, spot: { baseLength: base, pruned: spot.pruned || [], prev, ...extra } });
    const elapsed = clock().getTime() - Date.parse(job.startedAt);
    // a whole flagged paragraph is not rewritten (one sentence would replace it and the lost characters would not count toward the 25% limit): it goes straight to the removal
    const rewritable = spots.filter(s => s.kind !== 'paragraph');
    if (rewritable.length && job.spotFixUsed < limits.spot.rewrites && elapsed + limits.stageMs.spot + limits.stageMs.review < limits.jobMs) {
      store.setState(job.id, 'drafting');
      let fixes = [];
      try { fixes = await model(limits.stageMs.spot, job, signal => ask(writerModel, spotMessages({ topic, spots: rewritable, pack: job.pack }), signal, { ...modelOptions, num_predict: limits.spot.numPredict }).then(text => parseSpotFixes(text, rewritable.map(s => s.id)))); }
      catch (error) { if (!(error instanceof JobFailure)) throw error; }   // an unreadable or late answer is not a failure: what is flagged is taken out next
      const body = applySpotFixes(draft.body, rewritable, fixes, limits);
      return store.updateJob(job.id, { draft: JSON.stringify({ head: draft.head, body }), spotFixUsed: job.spotFixUsed + 1, checks: recheck(), review: null, step: 'spot_fix' });
    }
    if (job.pruneUsed < limits.spot.prunes) {
      const result = pruneSpots(draft.body, spots, { originalLength: base, prunedBefore: (spot.pruned || []).reduce((n, p) => n + p.chars, 0), limits });
      if (!result.ok) throw new JobFailure('check_failed', result.reason.slice(0, 500));
      return store.updateJob(job.id, { draft: JSON.stringify({ head: draft.head, body: result.body }), pruneUsed: job.pruneUsed + 1, checks: recheck({ pruned: [...(spot.pruned || []), ...result.pruned] }), review: null, step: 'prune' });
    }
    throw new JobFailure('check_failed', problems.join(' / ').slice(0, 500));
  }

  /** Gate → review → (sentence step | one automatic fix) → saved review copy. */
  async function verify(job, topic) {
    const packText = renderPack(job.pack);
    for (;;) {
      let draft = JSON.parse(job.draft);
      if (!job.checks || job.checks.recheck) {
        const corrected = autoCorrect(draft);
        if (corrected.fixes.length) { draft = { head: corrected.head, body: corrected.body }; job = store.updateJob(job.id, { draft: JSON.stringify(draft) }); }
        store.setState(job.id, 'checking');
        const gate = runGate({ head: draft.head, body: draft.body, pack: job.pack, leakGuard, recent: store.recentSources(90, job.id), strictFacts, limits, rules });
        job = store.updateJob(job.id, { checks: { ...gate, ...(job.checks?.spot ? { spot: job.checks.spot } : {}) }, step: 'checks' });   // `spot`: what the sentence step carries between checks
      }
      let problems = job.checks.ok ? null : [...job.checks.reasons, ...(job.checks.warnings || [])];
      if (!problems) {
        if (job.checks.warnings?.length && !job.autoFixUsed && !job.spotFixUsed && !job.pruneUsed && !job.checks.softTried && !job.review) {
          job = await softFix(job, topic, draft, packText);
          draft = JSON.parse(job.draft);
        }
        if (!job.review) {
          store.setState(job.id, 'reviewing');
          const review = await model(limits.stageMs.review + 60000, job, signal => runReview({ upstream, model: reviewModel, body: draft.body, pack: job.pack, signal, limits, previous: job.checks.spot?.prev ?? null }));
          job = store.updateJob(job.id, { review, step: 'review' });
        }
        if (job.review.verdict === 'pass') {
          const pruned = job.checks.spot?.pruned || [];
          if (pruned.length && !job.checks.warnings?.some(w => w.startsWith('pruned:'))) job = store.updateJob(job.id, { checks: { ...job.checks, warnings: [prunedWarning(pruned), ...(job.checks.warnings || [])] } });   // shown with the other cautions on the approval request and the admin screen
          return store.saveReview(job.id, { ...draft.head, body: draft.body, sources: job.pack, topic: topic.text });
        }
        problems = job.review.problems.map(p => `${p.para}문단 ${p.kind}: ${p.text}`);
      }
      const failed = job.checks.ok ? [] : job.checks.results.filter(r => r.level === 'fail');
      // flagged sentences only (no whole-post failure, no private name): the sentence step instead of a rewrite of the whole post
      if (!failed.some(r => !SPOT_GATE.includes(r.code)) && !(job.checks.ok && job.review.problems.some(p => p.kind === 'private'))) {
        const spots = findSpots({ body: draft.body, gate: job.checks, review: job.checks.ok ? job.review : null, limits });
        if (spots.length) { job = await spotStep(job, topic, draft, spots, job.checks.ok ? problems : job.checks.reasons); continue; }
      }
      // a post that lost sentences is not rewritten as a whole: that would bring in sentences nobody checked
      if (job.pruneUsed) throw new JobFailure('check_failed', (job.checks.ok ? problems : job.checks.reasons).join(' / ').slice(0, 500));
      if (!job.lengthExpanded && failed.length === 1 && failed[0].code === 'length' && bodyLength(draft.body) < limits.body.min) {
        store.setState(job.id, 'drafting');
        const longer = await model(limits.stageMs.fix, job, signal => ask(writerModel, draftMessages({ topic, outline: job.outline, packText, note: job.note, previous: draft.body, expand: true, currentLength: bodyLength(draft.body) }), signal, modelOptions).then(parseDraft));
        job = store.updateJob(job.id, { draft: JSON.stringify(longer), lengthExpanded: 1, checks: null, review: null, step: 'expand' });
        continue;
      }
      if (job.autoFixUsed) throw new JobFailure('check_failed', (job.checks.ok ? problems : job.checks.reasons).join(' / ').slice(0, 500));
      store.setState(job.id, 'drafting');
      const fixed = await model(limits.stageMs.fix, job, signal => ask(writerModel, draftMessages({ topic, outline: job.outline, packText, note: job.note, problems, previous: draft.body }), signal, modelOptions).then(parseDraft));
      job = store.updateJob(job.id, { draft: JSON.stringify(fixed), autoFixUsed: 1, checks: null, review: null, step: 'fix' });
    }
  }

  async function runJob(id) {
    let job = store.getJob(id);
    const topicRow = job.topicId ? store.getTopic(job.topicId) : null;
    const topic = { text: job.topicText, direction: topicRow?.direction || '', directionAuto: topicRow?.source === 'auto', exclude: topicRow?.exclude || [] };
    try {
      const over = () => { if (clock().getTime() - Date.parse(job.startedAt) > limits.jobMs) throw new JobFailure(job.deferrals ? 'busy' : 'timeout'); };
      over(); job = await research(job, topic);
      over(); job = await write(job, topic);
      over(); await verify(job, topic);
      try { await suggest(id, topic); } catch { /* a suggestion never affects the job */ }
    } catch (error) {
      if (error instanceof Closed) return;
      if (error instanceof Deferred) {
        const fresh = store.getJob(id), deferrals = fresh.deferrals + 1;
        if (deferrals >= limits.deferrals) return fail(id, 'busy');
        store.setState(id, 'queued', { deferrals }); return;
      }
      if (error instanceof ReviewUnparsable) return hold(id, 'review_unparsable', '');
      if (error instanceof JobFailure && error.code === 'check_failed') return hold(id, 'check_failed', error.detail);
      if (error instanceof JobFailure) return fail(id, error.code, error.extra);
      if (error?.status === 409 || error?.status === 429) return fail(id, 'review_queue_full');
      return fail(id, error instanceof ModelError && error.code ? error.code : 'model_error');
    }
  }
  const fail = (id, reason, extra = {}) => { const job = store.setState(id, 'failed', { failure: reason, ...extra }); return say({ kind: 'failed', job, reason, text: FAILURE_TEXT[reason] || '작업을 마치지 못했어요' }); };
  const hold = (id, reason, detail) => { const job = store.setState(id, 'held', { failure: reason }); return say({ kind: 'held', job, reason, detail, text: FAILURE_TEXT[reason] || '작업을 멈췄어요' }); };

  async function tick() {
    if (closeCtl.signal.aborted || running || isBusy()) return false;
    if (clock().getTime() - lastPurge > 3600000) { lastPurge = clock().getTime(); try { store.purge(); } catch { /* retried next hour */ } }
    const next = store.nextRunnable();
    if (!next) return daily();
    const release = lock.tryAcquire('insight');
    if (!release) return false;
    running = true;
    try { await runJob(next.id); } finally { running = false; release(); }
    return true;
  }
  /** Only when no job is waiting: once a day at `dailyTime` (Korea), within `dailyWindowMs`. A busy lock or a conversation just means «next minute» inside the window; after it the slot is recorded as missed. */
  async function daily() {
    const slot = dueSlot({ now: clock(), days: ALL_DAYS, times: [limits.suggest.dailyTime], lastSlot: store.getSchedule().lastSuggestSlot, graceMs: limits.suggest.dailyWindowMs });
    if (slot.state === 'idle') return false;
    if (slot.state === 'missed') { store.recordSuggest({ slot: slot.slot, outcome: store.getSchedule().suggestDaily ? 'missed' : 'off' }); return false; }
    const release = lock.tryAcquire('insight');
    if (!release) return false;
    running = true;
    try {
      let outcome;
      try { outcome = await dailySuggest(); } catch { outcome = closeCtl.signal.aborted ? null : 'error'; }   // a suggestion never breaks the runner
      if (outcome) store.recordSuggest({ slot: slot.slot, outcome });
      return Boolean(outcome);
    } finally { running = false; release(); }
  }
  function recover() {
    for (const item of store.recoverInterrupted()) if (item.failed) fail(item.id, 'interrupted');
  }
  const timer = auto ? setInterval(() => tick().catch(() => {}), tickMs) : null;
  timer?.unref();
  if (auto) { recover(); setImmediate(() => tick().catch(() => {})); }
  return {
    tick, recover,
    kick() { if (auto) setImmediate(() => tick().catch(() => {})); },
    status: () => ({ running }),
    close() { closeCtl.abort(); if (timer) clearInterval(timer); }
  };
}

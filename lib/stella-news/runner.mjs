import { LIMITS } from '../stella-research/limits.mjs';
import { ModelError, collectText } from '../stella-research/model.mjs';
import { collectCandidates, selectSources } from '../stella-research/search.mjs';
import { buildPack, renderPack, packFits } from '../stella-research/pack.mjs';
import { dueSlot } from '../insight/schedule.mjs';
import { normalizeUrl } from '../insight/freshness.mjs';
import { queriesMessages, parseQueries, newsMessages, parseNews, reviewMessages, parseReview } from './writer.mjs';
import { filterFresh, checkItems, assembleReport, deliveryId } from './check.mjs';

/** The only things the news runner may be handed. The library, tasks, planner, ideas, insights and chat history have no slot (docs/stella-news/spec.md §6). */
export const NEWS_RUNNER_DEPENDENCIES = Object.freeze(['upstream', 'search', 'fetchSource', 'news', 'clock', 'isBusy', 'lock', 'leakGuard']);

export const NEWS_FAILURE_TEXT = Object.freeze({
  search_unavailable: '검색에 연결하지 못했어요', model_error: '모델 응답을 받지 못했어요', busy: '대화가 이어져 작업을 마치지 못했어요', timeout: '시간이 너무 오래 걸렸어요',
  interrupted: '서버가 다시 시작되어 끊겼어요', review_unparsable: '대조 답을 읽지 못했어요', leak: '안전한 검색어를 만들지 못했어요', publish_failed: '리포트를 저장하지 못했어요'
});
/** The last report titles, each cut to 160 characters, within the character budget. */
function pastTitles(titles, budget) {
  const out = [];
  for (const title of titles) { const cut = title.slice(0, 160); if (cut.length > budget) break; out.push(cut); budget -= cut.length; }
  return out;
}
const RETRYABLE = new Set(['interrupted', 'busy']);

class JobFailure extends Error { constructor(code) { super(code); this.code = code; } }
class Deferred extends Error {}
class Closed extends Error {}
const BUSY = Symbol('conversation');

/** One topic at a time behind the shared background lock, yielding to conversation. Writes a report only when something survives every check. */
export function createNewsRunner(deps, { writerModel = 'qwen3.8:27b', reviewModel = 'gemma4:12b', limits = LIMITS.news, tickMs = 60000, auto = true, busyPollMs = 1000, onEvent = () => {} } = {}) {
  const unknown = Object.keys(deps).filter(k => !NEWS_RUNNER_DEPENDENCIES.includes(k));
  if (unknown.length) throw new Error(`소식 작업기가 받을 수 없는 항목이에요: ${unknown.join(', ')}`);
  const { upstream, search, fetchSource, news, clock = () => new Date(), isBusy = () => false, lock, leakGuard } = deps;
  const closeCtl = new AbortController();
  let running = false, lastPurge = 0;
  const modelOptions = { num_ctx: limits.model.numCtx, num_predict: limits.model.numPredict };
  const say = event => Promise.resolve().then(() => onEvent(event)).catch(() => {});

  /** A model stage: yields to conversation, times out, retries a broken answer once. */
  async function model(ms, run) {
    let lastError;
    for (let attempt = 0; attempt < limits.retries; attempt++) {
      if (isBusy()) throw new Deferred();
      const ctl = new AbortController(), watch = setInterval(() => { if (isBusy()) ctl.abort(BUSY); }, busyPollMs);
      const signal = AbortSignal.any([ctl.signal, closeCtl.signal, AbortSignal.timeout(ms)]);
      try { return await run(signal); }
      catch (error) {
        if (closeCtl.signal.aborted) throw new Closed();
        if (ctl.signal.aborted && ctl.signal.reason === BUSY) throw new Deferred();
        if (signal.aborted) throw new JobFailure('timeout');
        lastError = error;
      } finally { clearInterval(watch); }
    }
    throw new JobFailure(lastError?.code || 'model_error');
  }
  const ask = (name, messages, signal) => collectText(upstream, name, messages, signal, { options: modelOptions });
  async function plain(ms, run) {
    const signal = AbortSignal.any([closeCtl.signal, AbortSignal.timeout(ms)]);
    try { return await run(signal); } catch (error) { if (closeCtl.signal.aborted) throw new Closed(); if (signal.aborted) throw new JobFailure('timeout'); throw error; }
  }

  /** Official sources first, then search results, until `sources` originals are read. */
  async function gather({ target, queries, past }) {
    return plain(limits.stageMs.fetchAll + 20000, async signal => {
      const pages = [], started = Date.now(), room = () => Date.now() - started < limits.stageMs.fetchAll;
      const read = async (url, official) => {
        signal.throwIfAborted();
        try { const page = await fetchSource(url, signal); pages.push({ title: page.title || url, url: page.url || url, publisher: page.publisher, publishedAt: page.publishedAt, method: 'original', text: page.text, official }); }
        catch { signal.throwIfAborted(); }
      };
      for (const url of target.sourceUrls.slice(0, limits.officialMax)) if (room() && pages.length < limits.sources) await read(url, true);
      let candidates = [], searchFailed = false;
      try { candidates = await collectCandidates({ queries, search, signal, limits }); }
      catch (error) { if (error.code !== 'search_unavailable') throw error; searchFailed = true; }
      const taken = new Set(pages.map(p => normalizeUrl(p.url)));
      for (const candidate of selectSources(candidates.filter(c => !past.has(normalizeUrl(c.url)) && !taken.has(normalizeUrl(c.url))), { ...limits, sources: limits.candidates })) {
        if (pages.length >= limits.sources || !room()) break;
        await read(candidate.url, false);
      }
      if (searchFailed && !pages.length) throw new JobFailure('search_unavailable');
      return pages;
    });
  }

  /** Returns {state, reason?, reportId?, fresh}. Throws JobFailure / Deferred / Closed. */
  async function research({ target, started, when, manual }) {
    const over = () => { if (clock().getTime() - started.getTime() > limits.jobMs) throw new JobFailure('timeout'); };
    const id = deliveryId(target.id, when, manual), existing = news.delivery(target.id, id);
    if (existing.found) return { state: 'done', reportId: existing.id, fresh: 0 };   // this slot's report is already stored: no model call
    const history = news.history(target.id, started), topic = { name: target.name, query: target.query };
    const queries = (await model(limits.stageMs.queries, signal => ask(writerModel, queriesMessages({ topic, since: history.since, now: started }), signal).then(text => parseQueries(text, limits)))).filter(q => leakGuard.check(q).ok);
    if (!queries.length) return { state: 'skipped', reason: 'leak', fresh: 0 };
    over();
    const past = new Set(history.urls.map(normalizeUrl));
    const fresh = filterFresh({ pages: await gather({ target, queries, past }), pastUrls: history.urls, since: history.since });
    if (!fresh.length) return { state: 'no_news', fresh: 0 };
    // a page the character budget left empty is no original any more
    const pack = buildPack(fresh, limits).filter(s => s.text.trim());
    if (!pack.length) return { state: 'no_news', fresh: 0 };
    if (!packFits(pack, limits)) throw new JobFailure('model_error');
    over();
    const packText = renderPack(pack);
    const draft = await model(limits.stageMs.write, signal => ask(writerModel, newsMessages({ topic, since: history.since, now: started, titles: pastTitles(history.titles, limits.titleChars), packText }), signal).then(text => parseNews(text, pack.map(s => s.n))));
    if (draft.status === 'none') return { state: 'no_news', fresh: pack.length };
    const checked = checkItems({ items: draft.items.slice(0, limits.items), pack, limits });
    if (!checked.kept.length) return { state: 'no_news', fresh: pack.length };
    over();
    const verdict = await model(limits.stageMs.review, signal => ask(reviewModel, reviewMessages({ items: checked.kept, packText }), signal).then(text => parseReview(text, checked.kept.length)));
    const items = checked.kept.filter((_, i) => verdict[i]);
    if (!items.length) return { state: 'no_news', fresh: pack.length };
    const report = assembleReport({ title: draft.title, items, pack, now: when, manual, limits });
    const local = new Date(when.getTime() + 9 * 3600000);
    try {
      const saved = news.publish({ topic: target.id, deliveryId: id, title: report.title, body: report.body, reportDate: local.toISOString().slice(0, 10), sources: report.sources }, 'stella');
      return { state: 'done', reportId: saved.report.id, fresh: pack.length };
    } catch { throw new JobFailure('publish_failed'); }
  }

  async function execute({ target, runId, when, manual }) {
    const started = clock(), finish = outcome => news.finishRun(runId, { ...outcome, now: clock() });
    try { finish(await research({ target, started, when, manual })); }
    catch (error) {
      if (error instanceof Closed) return;
      const reason = error instanceof Deferred ? 'busy' : error instanceof JobFailure ? error.code : error instanceof ModelError && error.code ? error.code : 'model_error';
      finish({ state: 'failed', reason });
      if (news.failureStreak(target.id) === 3) await say({ kind: 'failure_streak', topicId: target.id, name: target.name });
    }
  }

  /** What to do with a topic right now: run its slot, record it as missed, or give a cut-short slot one more try inside the grace time. */
  function decide(target, now, settings) {
    const lastSlot = news.lastScheduledSlot(target.id);
    const { slot, state } = dueSlot({ now, days: target.days, time: settings.time, lastSlot, graceMs: limits.graceMs });
    if (!slot) return null;
    if (state === 'due') return { kind: 'run', slot };
    if (state === 'missed') return lastSlot ? { kind: 'missed', slot } : null;   // a topic that never ran has nothing to miss
    const row = news.runForSlot(target.id, slot);
    if (row?.state === 'failed' && RETRYABLE.has(row.reason) && row.attempts < 2 && now.getTime() - Date.parse(slot) <= limits.graceMs) return { kind: 'retry', slot, row };
    return null;
  }

  async function tick() {
    if (closeCtl.signal.aborted || running) return false;
    const settings = news.autoSettings();
    if (!settings.enabled || isBusy()) return false;
    const now = clock();
    if (now.getTime() - lastPurge > 3600000) { lastPurge = now.getTime(); try { news.purgeRuns(now); } catch { /* retried next hour */ } }
    let chosen = null;
    for (const target of news.autoTargets()) {
      if (!target.enabled) continue;
      const plan = decide(target, now, settings);
      if (!plan) continue;
      if (plan.kind === 'missed') { news.recordMissed({ topicId: target.id, slot: plan.slot, now }); continue; }
      chosen = { target, plan }; break;
    }
    if (!chosen || news.runsToday(now) >= limits.perDay) return false;
    const release = lock.tryAcquire('news');
    if (!release) return false;
    running = true;
    try {
      const { target, plan } = chosen;
      let runId;
      if (plan.kind === 'retry') { if (!news.reopenRun(plan.row.id, now)) return false; runId = plan.row.id; }
      else { runId = news.beginRun({ topicId: target.id, slot: plan.slot, now }); if (runId === null) return false; }
      await execute({ target, runId, when: new Date(plan.slot), manual: false });
    } finally { running = false; release(); }
    return true;
  }

  /** «지금 확인»: one topic right away, outside the schedule but inside the daily limit. Returns before the work ends; `done` settles when it does. */
  function runNow(topicId) {
    const target = news.autoTargets().find(t => t.id === topicId);
    if (!target) return { ok: false, status: 404, reason: 'unknown_topic', message: '소식 주제를 찾을 수 없어요.' };
    if (target.excluded) return { ok: false, status: 400, reason: 'excluded', message: '이 주제는 자동 소식에서 제외돼요.' };
    const now = clock();
    if (closeCtl.signal.aborted || running) return { ok: false, status: 409, reason: 'running', message: '다른 소식을 확인하고 있어요.' };
    if (isBusy()) return { ok: false, status: 409, reason: 'conversation', message: '대화 중이에요. 끝난 뒤에 다시 눌러 주세요.' };
    if (news.runsToday(now) >= limits.perDay) return { ok: false, status: 409, reason: 'limit', message: `오늘은 ${limits.perDay}번까지 확인할 수 있어요.` };
    const release = lock.tryAcquire('news');
    if (!release) return { ok: false, status: 409, reason: 'locked', message: '다른 배경 작업이 끝난 뒤에 다시 눌러 주세요.' };
    let runId;
    try { runId = news.beginRun({ topicId, slot: `manual:${now.toISOString()}`, now }); } catch (error) { release(); throw error; }
    if (runId === null) { release(); return { ok: false, status: 409, reason: 'duplicate', message: '잠시 뒤에 다시 눌러 주세요.' }; }
    running = true;
    const done = execute({ target, runId, when: now, manual: true }).catch(() => {}).finally(() => { running = false; release(); });
    return { ok: true, runId, done };
  }

  const timer = auto ? setInterval(() => tick().catch(() => {}), tickMs) : null;
  timer?.unref();
  if (auto) { news.recoverRuns(clock()); setImmediate(() => tick().catch(() => {})); }
  return {
    tick, runNow,
    recover: () => news.recoverRuns(clock()),
    status: () => ({ running }),
    close() { closeCtl.abort(); if (timer) clearInterval(timer); }
  };
}

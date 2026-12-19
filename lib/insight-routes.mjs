import { writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assert } from './validation.mjs';
import { nextSlot, orderTopics, attemptKey } from './insight/schedule.mjs';
import { LIMITS } from './stella-research/limits.mjs';

/** Owner-only admin API of the insight board, mounted by the chat server under /api/chat/insights (spec §11).
 * There is no publish route: a post only becomes public through the Telegram approval. */
const UUID = '[a-f0-9-]{36}', REF = `(${UUID}|[A-Za-z0-9]{4})`;
const query = req => new URL(req.url, 'http://localhost').searchParams;

export function createInsightRoutes({ store, submitter, runner, leakGuard, blocklistFile, syncWebhook, origin, clock = () => new Date() }) {
  const found = (value, message = '찾을 수 없어요.') => { assert(value, message, 404); return value; };
  const cleanTerms = terms => { assert(Array.isArray(terms) && terms.length <= 200 && terms.every(t => typeof t === 'string' && t.trim().length >= 2 && t.length <= 40), '금지어는 2~40자로 200개까지예요.'); return [...new Set(terms.map(t => t.trim()))]; };
  const leakFree = (...values) => assert(leakGuard.check(values.flat().join('\n')).ok, '공개 글에 쓸 수 없는 단어가 들어 있어요.');
  /** Topics in the order the automatic run will pick them, with each one's latest job. */
  const topicList = () => {
    const last = new Map(store.topicLastJobs().map(j => [j.topicId, j]));
    let rank = 0;
    return orderTopics(store.listTopics()).map(t => ({ ...t, nextUp: t.enabled ? ++rank : null, lastJob: last.get(t.id) ? { code: last.get(t.id).code, state: last.get(t.id).state, failure: last.get(t.id).failure, trigger: last.get(t.id).trigger } : null }));
  };
  /** The settings plus what the server worked out itself: the next slot, its topic, and how the last run ended. */
  const scheduleView = () => {
    const schedule = store.getSchedule(), next = schedule.enabled ? nextSlot({ now: clock(), days: schedule.days, times: schedule.times }) : null;
    const code = /^queued:(\w+)$/.exec(schedule.lastOutcome || '')?.[1], job = code ? store.getJob(code) : null;
    const tries = schedule.lastOutcome === 'skipped_news' && schedule.lastSlot ? Array.from({ length: LIMITS.schedule.topicTries }, (_, i) => store.getJobByRequestKey(attemptKey(schedule.lastSlot, i + 1))).filter(Boolean).length : null;   // «주제 N개 시도»
    return { ...schedule, next, nextTopic: topicList().find(t => t.enabled)?.name ?? null, lastSuggestName: schedule.lastSuggestOutcome === 'made' ? store.latestSuggestionName() : null, lastJob: job && { code: job.code, state: job.state, failure: job.failure }, attempts: tries };
  };
  return async function route({ req, res, path, method, body, json }) {
    if (!path.startsWith('/api/chat/insights')) return false;
    assert(req.user.id === 'owner', '인사이트 관리는 소유자 전용입니다.', 403);
    const rest = path.slice('/api/chat/insights'.length);
    let m;
    if (rest === '/status' && method === 'GET') return json(res, 200, { runner: runner.status(), blocklistFile: Boolean(blocklistFile) }), true;
    if (rest === '/topics') {
      if (method === 'GET') return json(res, 200, { topics: topicList() }), true;
      if (method === 'POST') {
        const input = await body(req);
        leakFree(input.name, input.direction, input.exclude || []);
        return json(res, 201, { topic: store.addTopic(input) }), true;
      }
    }
    if ((m = new RegExp('^/topics/(\\d{1,9})$').exec(rest)) && method === 'DELETE') { store.deleteTopic(Number(m[1])); return json(res, 200, { ok: true }), true; }
    if ((m = new RegExp('^/topics/(\\d{1,9})$').exec(rest)) && method === 'PATCH') {
      const input = await body(req), id = Number(m[1]);
      if (input.direction !== undefined || input.exclude !== undefined) {
        const current = found(store.getTopic(id), '주제를 찾을 수 없어요.'), next = { direction: input.direction ?? current.direction, exclude: input.exclude ?? current.exclude };
        leakFree(next.direction, next.exclude);
        return json(res, 200, { topic: store.updateTopic(id, next) }), true;
      }
      assert(typeof input.enabled === 'boolean', '켜기·끄기 값을 확인해 주세요.');
      return json(res, 200, { topic: store.setTopicEnabled(id, input.enabled) }), true;
    }
    if (rest === '/suggestions' && method === 'GET') { return json(res, 200, { suggestions: store.listSuggestions() }), true; }
    if ((m = /^\/suggestions\/([A-Za-z0-9_-]{22})\/(register|dismiss)$/.exec(rest)) && method === 'POST') {
      const result = store.decideSuggestion({ id: m[1], action: m[2] });
      assert(result.outcome !== 'invalid', '제안을 찾을 수 없거나 지금은 처리할 수 없어요.', 404);
      assert(result.outcome !== 'expired', '제안 기간이 지났어요.', 409);
      assert(result.outcome !== 'duplicate', '이미 처리한 제안이에요.', 409);
      return json(res, 200, { outcome: result.outcome, topic: result.topic ?? null }), true;
    }
    if (rest === '/schedule') {
      if (method === 'GET') return json(res, 200, { schedule: scheduleView() }), true;
      if (method === 'PUT') { const input = await body(req); store.setSchedule({ enabled: input.enabled, days: input.days, times: input.times, time: input.time, perDay: input.perDay, autoRegister: input.autoRegister, indexAllowed: input.indexAllowed, suggestDaily: input.suggestDaily }); return json(res, 200, { schedule: scheduleView() }), true; }
    }
    if (rest === '/jobs' && method === 'POST') {
      const input = await body(req);
      assert(typeof input.requestId === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(input.requestId), '요청 번호를 확인해 주세요.');
      assert(Number.isInteger(input.topicId) || typeof input.topicText === 'string', '주제를 입력하거나 고르세요.');
      const result = submitter.submit({ topicId: Number.isInteger(input.topicId) ? input.topicId : null, text: input.topicText ?? null, trigger: 'web', requestKey: `web:${input.requestId}` });
      assert(result.ok, result.reply, result.status || 400);
      return json(res, 202, { job: result.job, duplicate: result.duplicate }), true;
    }
    if (rest === '/jobs' && method === 'GET') return json(res, 200, { jobs: store.listJobs({ state: query(req).get('state') || null }).map(({ pack, draft, ...job }) => job) }), true;
    if ((m = new RegExp(`^/jobs/${REF}$`).exec(rest)) && method === 'GET') { const { pack, draft, ...job } = found(store.getJob(m[1])); return json(res, 200, { job, events: store.events(job.id) }), true; }
    if ((m = new RegExp(`^/jobs/${REF}/(redraft|withdraw)$`).exec(rest)) && method === 'POST') {
      const input = m[2] === 'redraft' ? await body(req) : {};
      const job = m[2] === 'redraft' ? store.redraft(m[1], input.note || '') : store.withdraw(m[1]);
      if (m[2] === 'redraft') runner.kick();
      const { pack, draft, ...safe } = job; return json(res, 200, { job: safe }), true;
    }
    if (rest === '/posts' && method === 'GET') return json(res, 200, { posts: store.listPosts({ status: query(req).get('status') || null }) }), true;
    if ((m = new RegExp(`^/posts/(${UUID})$`).exec(rest))) {
      if (method === 'GET') return json(res, 200, { post: found(store.getPost(m[1])) }), true;
      if (method === 'PUT') { const input = await body(req); leakFree(input.title ?? '', input.summary ?? '', input.body ?? '', input.tags ?? []); return json(res, 200, { post: store.editPost(m[1], input) }), true; }
    }
    if ((m = new RegExp(`^/posts/(${UUID})/(unpublish|republish|request-approval)$`).exec(rest)) && method === 'POST') {
      if (m[2] === 'unpublish') return json(res, 200, { post: store.unpublish(m[1], (await body(req)).reason) }), true;
      if (m[2] === 'republish') return json(res, 200, { post: store.republish(m[1]) }), true;
      return json(res, 200, { approval: store.requestApproval(m[1]) }), true;
    }
    if (rest === '/blocklist') {
      if (method === 'GET') return json(res, 200, { base: leakGuard.base, terms: leakGuard.extra() }), true;
      if (method === 'PUT') {
        assert(blocklistFile, '금지어 파일 위치가 없어요.', 503);
        const terms = cleanTerms((await body(req)).terms);
        mkdirSync(dirname(blocklistFile), { recursive: true, mode: 0o700 });
        writeFileSync(`${blocklistFile}.tmp`, JSON.stringify({ terms }), { mode: 0o600 }); renameSync(`${blocklistFile}.tmp`, blocklistFile);
        return json(res, 200, { base: leakGuard.base, terms }), true;
      }
    }
    if (rest === '/webhook/sync' && method === 'POST') {
      let same = false;
      try { same = typeof req.headers.origin === 'string' && new URL(req.headers.origin).host === req.headers.host; } catch { /* Origin: null */ }
      assert(same, '같은 사이트에서만 맞출 수 있어요.', 403);
      try { return json(res, 200, await syncWebhook(origin)), true; }
      catch { return json(res, 502, { error: '웹훅을 맞추지 못했어요. 봇 연결과 네트워크를 확인해 주세요.' }), true; }
    }
    return false;
  };
}

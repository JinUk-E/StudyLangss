import { assert } from '../validation.mjs';
import { nextSlot, slotLabel } from '../insight/schedule.mjs';
import { LIMITS } from '../stella-research/limits.mjs';
import { NEWS_FAILURE_TEXT } from './runner.mjs';

/** Owner-only admin API of the automatic news, mounted by the chat server under /api/chat/news/auto and /runs. The caller has already checked that the user is the owner. */
const STATE_TEXT = Object.freeze({ running: '확인 중', done: '저장했어요', no_news: '새 소식 없음', failed: '실패', missed: '놓침', skipped: '건너뜀' });
const query = req => new URL(req.url, 'http://localhost').searchParams;

export function createNewsAutoRoutes({ news, runner, clock = () => new Date() }) {
  const lastView = run => run && { id: run.id, state: run.state, stateText: STATE_TEXT[run.state] || run.state, reason: run.reason, reasonText: run.reason ? NEWS_FAILURE_TEXT[run.reason] || run.reason : null, fresh: run.fresh, reportId: run.reportId, manual: run.slot.startsWith('manual:'), startedAt: run.startedAt, finishedAt: run.finishedAt };
  function view() {
    const now = clock(), settings = news.autoSettings();
    return {
      settings, perDay: LIMITS.news.perDay, usedToday: news.runsToday(now), running: runner.status().running,
      topics: news.autoTargets().map(t => {
        const next = settings.enabled && t.enabled ? nextSlot({ now, days: t.days, time: settings.time }) : null;
        return { id: t.id, name: t.name, enabled: t.enabled, excluded: t.excluded, days: t.days, last: lastView(news.latestRun(t.id)), next, nextLabel: next && slotLabel(next) };
      })
    };
  }
  return async function route({ req, res, path, method, body, json }) {
    if (path === '/api/chat/news/runs' && method === 'GET') {
      const topic = query(req).get('topic') || '';
      assert(news.topics().some(t => t.id === topic), '소식 주제를 선택하세요.');
      return json(res, 200, { runs: news.runs(topic, 20).map(lastView) }), true;
    }
    if (!path.startsWith('/api/chat/news/auto')) return false;
    if (path === '/api/chat/news/auto') {
      if (method === 'GET') return json(res, 200, view()), true;
      if (method === 'PUT') { news.setAutoSettings(await body(req)); return json(res, 200, view()), true; }
      return false;
    }
    const topic = /^\/api\/chat\/news\/auto\/([a-z0-9-]{1,64})(\/run)?$/.exec(path);
    if (!topic) return false;
    if (!topic[2] && method === 'PUT') { news.setAutoTopic(topic[1], await body(req)); return json(res, 200, view()), true; }
    if (topic[2] && method === 'POST') {
      const result = runner.runNow(topic[1]);
      if (!result.ok) return json(res, result.status, { error: result.message, reason: result.reason }), true;
      return json(res, 202, { accepted: true, runId: result.runId }), true;
    }
    return false;
  };
}

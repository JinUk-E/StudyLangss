import { LIMITS } from '../stella-research/limits.mjs';

/** «인사이트 <주제>» as a plain rule. It runs before any model and passes only the topic text on (spec §4, §5). */
const NOT_A_COMMAND = /^(?:결과|목록|상태|진행|현황|요약|어떻|뭐|왜|언제|누가|알려|보여|다시)/;
export function parseInsightCommand(text) {
  if (typeof text !== 'string' || /[\r\n]/.test(text.trim())) return null;
  const m = /^인사이트\s+(.{1,200})$/.exec(text.trim());
  if (!m) return null;
  const topic = m[1].trim();
  if (/^\d{1,4}$/.test(topic)) return { topicNumber: Number(topic) };
  return topic.length < 2 || NOT_A_COMMAND.test(topic) || /[?？]$/.test(topic) ? null : { topicText: topic };
}

/** Intake shared by chat, Telegram and the admin API. Never throws for an expected refusal. */
export function createInsightSubmitter({ store, leakGuard, kick = () => {} }) {
  return {
    submit({ text = null, topicId = null, trigger, requestKey }) {
      let topic = null;
      if (topicId !== null) {
        topic = store.getTopic(topicId);
        if (!topic || !topic.enabled) return { ok: false, reason: 'no_topic', reply: '그 번호의 등록 주제가 없어요.' };
        text = topic.name;
      }
      if (typeof text !== 'string' || text.trim().length < 2 || text.length > LIMITS.topicText) return { ok: false, reply: `주제는 2~${LIMITS.topicText}자로 적어 주세요.` };
      if (!leakGuard.check([text, topic?.direction, ...(topic?.exclude || [])].join('\n')).ok) return { ok: false, reason: 'leak', reply: '이 주제에는 공개 글에 쓸 수 없는 단어가 들어 있어요. 다른 말로 바꿔 주세요.' };
      try {
        const { job, duplicate } = store.createJob({ topicId: topic?.id ?? null, topicText: text.trim(), trigger, requestKey });
        if (!duplicate) kick();
        return { ok: true, job, duplicate, reply: duplicate ? null : `인사이트 작업 #${job.code}를 시작할게요. 끝나면 니지카가 승인 요청을 보내 드려요.` };
      } catch (error) {
        if (error.status) return { ok: false, reply: error.message, status: error.status, reason: error.reason };
        throw error;
      }
    }
  };
}

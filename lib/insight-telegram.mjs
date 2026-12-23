import { parseInsightCommand } from './insight/trigger.mjs';
import { FAILURE_TEXT } from './stella-research/runner.mjs';
import { nextSlot, slotLabel } from './insight/schedule.mjs';

/** Nijika's insight duties: «인사이트 <주제>» command, approval requests with buttons, button presses, expiry and problem notices.
 * Only titles, preview links and expiry times are ever sent (spec §5, §7). */
const CALLBACK = /^ins:([ahrno]):([A-Za-z0-9_-]{22})$/;
const when = iso => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

const REASON_LIMIT = 200, MAX_REASONS = 5;
/** Gate reasons may quote the draft («…»). Quotes never leave: only the code and the wording are sent. */
const hideQuotes = text => text.replace(/«.*?…»/g, '«…»').replace(/«(?!…»).*$/, '«…»').slice(0, REASON_LIMIT);
/** Lines for a held/failed job: the gate's own reasons, else the review's paragraph and kind (never its text), else the plain failure text. No draft content. */
export function reportReasons(job) {
  const lines = job.checks && job.checks.ok === false && Array.isArray(job.checks.reasons) ? job.checks.reasons.map(String) : [];
  if (!lines.length && job.review?.verdict && job.review.verdict !== 'pass' && Array.isArray(job.review.problems)) lines.push(...job.review.problems.map(p => `review: ${p.para}문단 ${p.kind}`));
  if (!lines.length) lines.push(`${job.failure}: ${FAILURE_TEXT[job.failure] || '작업을 마치지 못했어요'}`);
  return lines.slice(0, MAX_REASONS).map(hideQuotes);
}

/** Warning lines for the approval request: code and short wording only, no draft quotes, five lines at most (spec §8.4). */
export function warningLines(job) {
  const lines = Array.isArray(job?.checks?.warnings) ? job.checks.warnings.map(String) : [];
  return lines.slice(0, MAX_REASONS).map(hideQuotes);
}
const oneLine = (text, max) => String(text).replace(/\s+/g, ' ').trim().slice(0, max);

export function createInsightTelegram({ store, submitter, origin, state, call, clock = () => new Date(), queue = null }) {
  let sending = false, reportRetryAt = 0;
  const target = () => (typeof state().userId === 'string' && state().userId) || null;

  /** Automatic runs happen at night: everything about them goes out silently (spec §14.4). */
  const auto = job => job?.trigger === 'schedule';
  const nextRun = () => { const s = store.getSchedule(); const slot = s.enabled ? nextSlot({ now: clock(), days: s.days, times: s.times }) : null; return slot ? slotLabel(slot) : '자동 실행은 꺼져 있어요'; };
  const nextText = () => { const label = nextRun(); return label.startsWith('자동') ? label : `다음 자동 실행: ${label}`; };
  const silent = (to, text) => call('sendMessage', { chat_id: to, text, disable_notification: true });

  const link = id => `${origin}/chat/insights/${id}`;
  const publicLink = id => `${origin}/insights/${id}`;
  const outcomes = {
    published: ({ post }) => `공개했어요.\n${post.title}\n${publicLink(post.id)}`,
    held: ({ post }) => `보류했어요. 관리 화면에서 다시 쓰거나 승인 요청을 다시 보낼 수 있어요.\n${post.title}`,
    stale: () => '글이 바뀌어서 이 요청은 더 쓸 수 없어요. 관리 화면에서 새 요청을 확인해 주세요.',
    expired: () => '48시간이 지나 만료됐어요. 관리 화면에서 승인 요청을 다시 보낼 수 있어요.'
  };

  const suggestionOutcomes = {
    registered: ({ name }) => `주제로 등록했어요: ${oneLine(name, 40)}`,
    dismissed: () => '넘겼어요. 같은 주제는 다시 제안하지 않아요.',
    exists: () => '이미 같은 이름의 주제가 있어요. 제안은 넘김으로 닫았어요.',
    expired: () => '제안 기간이 지났어요.',
    off: ({ name }) => `껐어요: ${oneLine(name, 40)}. 관리 화면에서 다시 켤 수 있어요.`
  };

  return {
    /** Text from the paired chat. Returns a reply to send, or null when it is not an insight command. */
    command(text, updateId) {
      const cmd = parseInsightCommand(text);
      if (!cmd) return null;
      const result = submitter.submit({ topicId: cmd.topicNumber ?? null, text: cmd.topicText ?? null, trigger: 'telegram', requestKey: `telegram:${updateId}` });
      return result.duplicate ? '' : result.reply;
    },
    /** Tell the paired chat once that a job stopped: topic, check codes with reasons, the admin link. Never article text (spec §8.3). */
    async reportNext() {
      const to = target();
      if (!to || Date.now() < reportRetryAt) return;
      const job = store.claimNextReport();
      if (!job) return;
      if (queue && auto(job)) {   // morning digest (2026-12-23): one line, check codes only, never reasons or draft quotes
        const codes = [...new Set(reportReasons(job).map(r => r.split(':')[0].trim()))].join(', ');
        const topic = `«${oneLine(job.topicText, 40)}»`;
        const line = job.failure === 'no_news' ? `이번 회차는 ${topic}에 새 소식이 적어 건너뛰었어요.` : `#${job.code} ${topic}를 ${job.state === 'held' ? '멈췄어요' : '완성하지 못했어요'} (${codes})`;
        try { queue('insight', `insight-report:${job.id}:${job.draftRev}`, `• ${line}`); }
        catch { store.releaseReport(job.id, job.draftRev); reportRetryAt = Date.now() + 60000; }
        return;
      }
      const verb = job.state === 'held' ? '멈췄어요' : '완성하지 못했어요';
      const text = job.failure === 'no_news' && auto(job)
        ? `이번 회차는 «${String(job.topicText).slice(0, 40)}»에 새 소식이 적어 건너뛰었어요. ${nextText()}`
        : `${auto(job) ? '자동 ' : ''}인사이트 #${job.code}를 ${verb}.\n주제: ${String(job.topicText).slice(0, 60)}\n${reportReasons(job).map(r => `- ${r}`).join('\n')}\n관리 화면: ${link('')}`;
      try { await call('sendMessage', auto(job) ? { chat_id: to, text, disable_notification: true } : { chat_id: to, text }); }
      catch { store.releaseReport(job.id, job.draftRev); reportRetryAt = Date.now() + 60000; }
    },
    async sendApproval(to) {
      const claimed = store.claimNextApproval();
      if (!claimed) return;
      const { approval, post } = claimed;
      try {
        const job = store.getJob(post.jobId), byTimer = auto(job), warnings = warningLines(job);
        const message = await call('sendMessage', {
          chat_id: to,
          ...(byTimer ? { disable_notification: true } : {}),
          text: `${byTimer ? '자동 ' : ''}인사이트 승인 요청\n${post.title}\n미리보기: ${link(post.id)}\n${when(approval.expiresAt)}까지 답해 주세요.${warnings.length ? `\n주의 사항:\n${warnings.map(w => `- ${w}`).join('\n')}` : ''}`,
          reply_markup: { inline_keyboard: [[{ text: '승인', callback_data: `ins:a:${approval.id}` }, { text: '보류', callback_data: `ins:h:${approval.id}` }]] }
        });
        if (!store.markSent(approval.id, { chatId: to, messageId: message.message_id })) store.markSendFailed(approval.id);
      } catch { store.markSendFailed(approval.id); }
    },
    /** A new-topic suggestion goes out silently with [등록][넘기기] (spec §15.2). */
    async sendSuggestion(to) {
      const row = store.claimNextSuggestion();
      if (!row) return;
      try {
        const message = await call('sendMessage', {
          chat_id: to, disable_notification: true,
          text: `새 주제 제안: ${oneLine(row.name, 40)}\n${oneLine(row.direction, 300)}`,
          reply_markup: { inline_keyboard: [[{ text: '등록', callback_data: `ins:r:${row.id}` }, { text: '넘기기', callback_data: `ins:n:${row.id}` }]] }
        });
        if (!store.markSuggestionSent(row.id, { chatId: to, messageId: message.message_id })) store.markSuggestionSendFailed(row.id);
      } catch { store.markSuggestionSendFailed(row.id); }
    },
    /** A topic the model suggested was registered by itself: one silent line with [끄기] (spec §15.5). */
    async sendAutoNotice(to) {
      const row = store.claimNextAutoNotice();
      if (!row) return;
      try {
        const message = await call('sendMessage', { chat_id: to, disable_notification: true, text: `새 주제를 자동으로 등록했어요: ${oneLine(row.name, 40)}`, reply_markup: { inline_keyboard: [[{ text: '끄기', callback_data: `ins:o:${row.id}` }]] } });
        store.markAutoNoticeSent(row.id, { chatId: to, messageId: message.message_id });
      } catch { /* a missing notice is only a notice */ }
    },
    /** Send the next pending approval request, then the next suggestion, after any stop report. Called every few seconds. */
    async tick() {
      if (sending || !target()) return;
      sending = true;
      try {
        await this.reportNext().catch(() => {});
        try {
          for (const a of store.expireDue()) if (a.telegramChatId && a.telegramMessageId) await call('editMessageText', { chat_id: a.telegramChatId, message_id: a.telegramMessageId, text: '승인 요청이 만료됐어요.', reply_markup: { inline_keyboard: [] } }).catch(() => {});
        } catch { /* retried */ }
        try {
          for (const r of store.expireSuggestions()) if (r.telegramChatId && r.telegramMessageId) await call('editMessageText', { chat_id: r.telegramChatId, message_id: r.telegramMessageId, text: '주제 제안 기간이 지났어요.', reply_markup: { inline_keyboard: [] } }).catch(() => {});
        } catch { /* retried */ }
        const to = target();
        if (!to) return;
        await this.sendApproval(to);
        await this.sendSuggestion(to);
        await this.sendAutoNotice(to);
      } finally { sending = false; }
    },
    /** callback_query update. Anything that is not exactly the paired owner pressing a known button is ignored without a trace. */
    async callback(update) {
      const cq = update?.callback_query, paired = target();
      if (!cq || !paired || !Number.isSafeInteger(update.update_id) || update.update_id <= (state().pairedAfter ?? -1)) return false;
      const { from, message, data } = cq;
      if (!from || from.is_bot || String(from.id) !== paired || message?.chat?.type !== 'private' || String(message.chat.id) !== paired || !Number.isSafeInteger(message.message_id)) return false;
      const m = typeof data === 'string' ? CALLBACK.exec(data) : null;
      if (!m) return false;
      const topicButton = ['r', 'n', 'o'].includes(m[1]);
      const result = m[1] === 'o'
        ? store.turnOffAutoTopic({ id: m[2], updateId: update.update_id, chatId: paired, messageId: message.message_id })
        : topicButton
        ? store.decideSuggestion({ id: m[2], action: m[1] === 'r' ? 'register' : 'dismiss', updateId: update.update_id, chatId: paired, messageId: message.message_id })
        : store.decide({ approvalId: m[2], action: m[1] === 'a' ? 'approve' : 'hold', updateId: update.update_id, chatId: paired, messageId: message.message_id });
      if (result.outcome === 'invalid') return false;
      const text = result.outcome === 'duplicate' ? '이미 처리한 요청이에요.' : (topicButton ? suggestionOutcomes : outcomes)[result.outcome](result);
      await call('answerCallbackQuery', { callback_query_id: String(cq.id).slice(0, 64), text: text.split('\n')[0].slice(0, 190) }).catch(() => {});
      if (result.outcome !== 'duplicate') await call('editMessageText', { chat_id: paired, message_id: message.message_id, text, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return true;
    },
    /** The scheduler skipped a run before any job existed: one silent line, never a topic name or a banned word (spec §14.4). */
    async notifySchedule(event) {
      const to = target();
      if (!to) return;
      if (queue) {   // morning digest (2026-12-23): same facts as the silent message, as one line
        const line = event.kind === 'skipped_leak' ? `자동 인사이트 주제 #${event.topicId}에 공개 글에 쓸 수 없는 단어가 있어요.`
          : event.kind === 'skipped_news' ? `${when(clock())} 회차는 주제 ${event.topics.length}개에 새 소식이 적어 쉬었어요.`
          : `자동 인사이트를 이번엔 쉬었어요: ${String(event.reason).replace(/[.。]\s*$/, '')}.`;
        try { queue('insight', `insight-schedule:${event.kind}:${new Date(Math.floor(clock().getTime() / 60000) * 60000 + 9 * 3600000).toISOString().slice(0, 16)}`, `• ${line}`); } catch { /* a missing notice is only a notice */ }
        return;
      }
      const text = event.kind === 'skipped_leak'
        ? `자동 인사이트 주제 #${event.topicId}에 공개 글에 쓸 수 없는 단어가 있어요. 관리 화면에서 고쳐 주세요.`
        : event.kind === 'skipped_news'
        ? `이번 회차는 주제 ${event.topics.length}개(${event.topics.map(t => `«${String(t).slice(0, 40)}»`).join(', ')})에 새 소식이 적어 쉬었어요. ${event.next ? `다음 자동 실행: ${slotLabel(event.next)}` : '자동 실행은 꺼져 있어요'}`
        : `자동 인사이트를 이번엔 쉬었어요: ${String(event.reason).replace(/[.。]\s*$/, '')}. 다음: ${event.next ? slotLabel(event.next) : '꺼져 있어요'}`;
      await silent(to, text).catch(() => {});
    },
    /** The runner stopped a job: report it now instead of waiting for the next tick (the queue dedupes by draftRev). */
    notifyJob() { return this.reportNext().catch(() => {}); }
  };
}

import { parseInsightCommand } from './insight/trigger.mjs';

/** Nijika's insight duties: «인사이트 <주제>» command, approval requests with buttons, button presses, expiry and problem notices.
 * Only titles, preview links and expiry times are ever sent (spec §5, §7). */
const CALLBACK = /^ins:([ah]):([A-Za-z0-9_-]{22})$/;
const when = iso => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

export function createInsightTelegram({ store, submitter, origin, state, call }) {
  let sending = false;
  const target = () => (typeof state().userId === 'string' && state().userId) || null;

  async function say(text) { const to = target(); if (to) try { await call('sendMessage', { chat_id: to, text }); } catch { /* a later notice can retry */ } }
  const link = id => `${origin}/chat/insights/${id}`;
  const publicLink = id => `${origin}/insights/${id}`;
  const outcomes = {
    published: ({ post }) => `공개했어요.\n${post.title}\n${publicLink(post.id)}`,
    held: ({ post }) => `보류했어요. 관리 화면에서 다시 쓰거나 승인 요청을 다시 보낼 수 있어요.\n${post.title}`,
    stale: () => '글이 바뀌어서 이 요청은 더 쓸 수 없어요. 관리 화면에서 새 요청을 확인해 주세요.',
    expired: () => '48시간이 지나 만료됐어요. 관리 화면에서 승인 요청을 다시 보낼 수 있어요.'
  };

  return {
    /** Text from the paired chat. Returns a reply to send, or null when it is not an insight command. */
    command(text, updateId) {
      const cmd = parseInsightCommand(text);
      if (!cmd) return null;
      const result = submitter.submit({ topicId: cmd.topicNumber ?? null, text: cmd.topicText ?? null, trigger: 'telegram', requestKey: `telegram:${updateId}` });
      return result.duplicate ? '' : result.reply;
    },
    /** Send the next pending approval request. Called every few seconds. */
    async tick() {
      if (sending || !target()) return;
      sending = true;
      try {
        try {
          for (const a of store.expireDue()) if (a.telegramChatId && a.telegramMessageId) await call('editMessageText', { chat_id: a.telegramChatId, message_id: a.telegramMessageId, text: '승인 요청이 만료됐어요.', reply_markup: { inline_keyboard: [] } }).catch(() => {});
        } catch { /* retried */ }
        const to = target();
        if (!to) return;
        const claimed = store.claimNextApproval();
        if (!claimed) return;
        const { approval, post } = claimed;
        try {
          const message = await call('sendMessage', {
            chat_id: to,
            text: `인사이트 승인 요청\n${post.title}\n미리보기: ${link(post.id)}\n${when(approval.expiresAt)}까지 답해 주세요.`,
            reply_markup: { inline_keyboard: [[{ text: '승인', callback_data: `ins:a:${approval.id}` }, { text: '보류', callback_data: `ins:h:${approval.id}` }]] }
          });
          if (!store.markSent(approval.id, { chatId: to, messageId: message.message_id })) store.markSendFailed(approval.id);
        } catch { store.markSendFailed(approval.id); }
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
      const result = store.decide({ approvalId: m[2], action: m[1] === 'a' ? 'approve' : 'hold', updateId: update.update_id, chatId: paired, messageId: message.message_id });
      if (result.outcome === 'invalid') return false;
      const text = result.outcome === 'duplicate' ? '이미 처리한 요청이에요.' : outcomes[result.outcome](result);
      await call('answerCallbackQuery', { callback_query_id: String(cq.id).slice(0, 64), text: text.split('\n')[0].slice(0, 190) }).catch(() => {});
      if (result.outcome !== 'duplicate') await call('editMessageText', { chat_id: paired, message_id: message.message_id, text, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return true;
    },
    /** A job stopped for a reason the owner should know. One line, no article text. */
    notifyJob({ kind, job, text }) {
      return say(`인사이트 #${job.code}를 ${kind === 'held' ? '멈췄어요' : '완성하지 못했어요'} · ${text} · 관리 화면에서 확인해 주세요.`);
    }
  };
}

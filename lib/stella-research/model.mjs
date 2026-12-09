/** One model call with no tools: collect the stream into text. Never imports persona or tool code. */
export class ModelError extends Error {
  constructor(message, code = 'model_error') { super(message); this.code = code; }
}

export function stripThinking(content) {
  let value = String(content).replace(/<think>[\s\S]*?<\/think>/gi, '');
  if (/<\/think>/i.test(value)) value = value.split(/<\/think>/i).at(-1);
  if (/<think>/i.test(value)) throw new ModelError('모델 답변이 완료되지 않았어요.');
  return value.trim();
}

export async function collectText(upstream, model, messages, signal, { options, maxChars = 60000 } = {}) {
  const capabilities = await upstream.capabilities?.(model, signal) ?? [];
  const think = capabilities.includes('thinking') ? false : undefined;
  let text = '';
  for await (const chunk of upstream.generate(model, messages, signal, { think, ...(options ? { options } : {}) })) {
    if (chunk.message?.tool_calls?.length) throw new ModelError('도구 호출은 허용하지 않아요.');
    if (typeof chunk.message?.content === 'string') text += chunk.message.content;
    if (text.length > maxChars) throw new ModelError('모델 답변이 너무 길어요.');
  }
  return stripThinking(text);
}

/** First balanced JSON object in the text (models like to wrap JSON in prose or fences). */
export function extractJson(text) {
  const source = String(text);
  for (let start = source.indexOf('{'); start !== -1; start = source.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < source.length; i++) {
      const c = source[i];
      if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue; }
      if (c === '"') inString = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) {
        try { return JSON.parse(source.slice(start, i + 1)); } catch { break; }
      }
    }
  }
  throw new ModelError('모델 답변의 JSON 형식이 올바르지 않아요.');
}

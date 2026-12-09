// Shared fixtures for the insight tests: a source pack, a draft that passes every mechanical check, and a scripted fake Ollama.
export const SOURCE_TEXTS = [
  '로컬 언어 모델은 2025년 이후 개인 컴퓨터에서도 실용적인 속도로 돌아가기 시작했다. 한 조사에서는 개발자 1200명 가운데 38퍼센트가 로컬 모델을 일상 업무에 쓴다고 답했다. 메모리가 넉넉한 노트북이 늘어난 점이 배경으로 꼽혔다.'.repeat(1) + ' 양자화 기법이 발전하면서 같은 품질을 더 작은 메모리로 낼 수 있게 되었다는 설명도 덧붙었다. 연구팀은 모델 크기보다 데이터 품질이 체감 성능을 좌우한다고 정리했다. 이 글은 공개 자료만을 바탕으로 작성되었으며 각 수치는 조사 시점의 값이다.'.repeat(1),
  '개인정보를 외부 서버로 보내지 않아도 된다는 점이 로컬 실행의 가장 큰 장점으로 자주 언급된다. 반면 대형 모델은 여전히 64기가바이트 이상의 메모리를 요구한다. 전력 사용량은 서버 호출보다 적게 들지만 발열과 팬 소음은 사용자가 감수해야 한다. 업계 관계자는 작은 모델을 여러 개 묶어 쓰는 방식이 늘고 있다고 말했다.',
  '지역 커뮤니티의 한 운영자는 모임에서 로컬 모델 설치 방법을 공유하고 있다고 밝혔다. 참가자 대부분이 처음에는 설정 단계에서 어려움을 겪었지만 두 번째 모임부터는 스스로 문제를 해결했다고 한다. 설치 자동화 도구가 널리 퍼진 것도 진입 장벽을 낮췄다고 평가했다. 이런 흐름은 교육 현장으로도 번지고 있다.',
  '보안 전문가들은 로컬 모델이 만능은 아니라고 지적한다. 모델 파일을 내려받는 과정에서 출처를 확인하지 않으면 위험한 파일이 섞일 수 있다는 것이다. 또 웹 자료를 읽어 오는 기능을 붙이면 외부 문서 속 지시문에 모델이 휘둘릴 가능성이 생긴다. 따라서 도구 권한을 최소로 두는 설계가 권장된다.'
];
export const pack = () => SOURCE_TEXTS.map((text, i) => ({ n: i + 1, title: `자료 ${i + 1}`, url: `https://${['alpha', 'beta', 'gamma', 'delta'][i]}.example.org/post/${i + 1}`, publisher: ['알파', '베타', '감마', '델타'][i], publishedAt: '2026-11-0' + (i + 1), method: i === 3 ? 'snippet' : 'original', text }));

const PARAGRAPHS = [
  '요즘 로컬 언어 모델 이야기가 부쩍 많이 들려요. 개인 컴퓨터에서도 쓸 만한 속도가 나오기 시작했다는 조사가 나왔고, 개발자의 상당수가 이미 일상 업무에 쓰고 있다고 해요 [1]. 이 글에서는 그 흐름이 무엇을 뜻하는지 차분히 살펴볼게요.',
  '먼저 사실부터 정리해 볼게요. 조사에 참여한 개발자 1200명 가운데 38퍼센트가 로컬 모델을 쓴다고 답했고, 배경으로는 메모리가 넉넉한 노트북이 늘어난 점이 꼽혔어요 [1]. 양자화 기법이 좋아져 같은 품질을 더 작은 메모리로 낼 수 있게 된 것도 한몫했다고 해요 [1].',
  '장점으로 가장 자주 나오는 이야기는 개인정보를 바깥 서버로 보내지 않아도 된다는 점이에요 [2]. 전력은 서버를 부르는 것보다 적게 들지만 발열과 팬 소음은 사용자가 받아들여야 한다고 해요 [2]. 반대로 큰 모델은 아직도 64기가바이트 이상의 메모리가 필요해요 [2].',
  '배우는 사람 쪽에서도 변화가 보여요. 한 지역 모임의 운영자는 설치 방법을 함께 나누고 있고, 참가자들이 두 번째 모임부터는 스스로 문제를 풀었다고 전했어요 [3]. 설치를 자동으로 해 주는 도구가 퍼지면서 처음 시작하는 문턱이 낮아졌다는 평가예요 [3].',
  '현장의 분위기도 조금 달라졌어요. 모임에 처음 나온 사람들은 설정 화면 앞에서 한참 망설였지만, 한 번 돌아가는 모습을 보고 나면 표정이 달라졌다고 해요 [3]. 직접 해 보는 경험이 두려움을 덜어 준다는 이야기도 함께 나왔어요 [3].',
  '비용 쪽 이야기도 빼놓을 수 없어요. 서버를 부를 때마다 요금이 드는 방식과 달리 한 번 준비해 두면 추가 부담이 작다는 점이 자주 언급돼요 [2]. 다만 컴퓨터를 새로 마련해야 한다면 이야기가 달라질 수 있다고 보여요 [2].',
  '그렇다고 모든 것이 좋아졌다고 보기는 어려워요. 보안 전문가들은 모델 파일의 출처를 확인하지 않으면 위험한 파일이 섞일 수 있다고 지적해요 [4]. 웹 문서를 읽어 오는 기능을 붙일 때는 문서 속 지시문에 모델이 휘둘릴 수 있다는 점도 함께 짚었어요 [4].',
  '도구 권한 이야기도 한 번 더 짚어 볼게요. 모델에게 파일이나 명령을 다루는 힘을 주지 않으면, 잘못된 지시문이 섞여 들어와도 피해가 작게 머문다고 해요 [4]. 그래서 권한을 최소로 두는 설계를 권한다는 설명이 이어졌어요 [4].',
  '여기까지를 제 해석으로 묶어 보면, 로컬 모델의 장점은 분명하지만 안전한 사용 습관이 같이 자라야 한다고 보여요 [1][4]. 작은 모델을 여러 개 묶어 쓰는 방식이 늘고 있다는 업계의 말도 같은 방향을 가리키는 것 같아요 [2].',
  '남은 질문도 있어요. 모델의 크기보다 데이터의 품질이 체감 성능을 좌우한다는 연구팀의 정리가 앞으로도 맞을지는 더 지켜봐야 해요 [1]. 교육 현장으로 번지는 흐름이 실제 학습 효과로 이어지는지도 확인이 필요해 보여요 [3].',
  '정리하면, 로컬 모델은 가까워졌지만 조심할 점도 함께 따라와요 [4]. 속도와 편의, 그리고 안전한 설정을 같이 챙기는 쪽이 좋은 출발점이라고 생각해요 [1][4].'
];
export const goodDraft = () => {
  const body = [PARAGRAPHS[0], '## 숫자로 본 흐름', PARAGRAPHS[1], PARAGRAPHS[2], '## 사람들의 변화', PARAGRAPHS[3], PARAGRAPHS[4], PARAGRAPHS[5], PARAGRAPHS[6], PARAGRAPHS[7], '## 해석과 남은 질문', PARAGRAPHS[8], PARAGRAPHS[9], PARAGRAPHS[10]].join('\n\n');
  return { head: { title: '로컬 언어 모델, 이제 생활 속으로', summary: '개인 컴퓨터에서 도는 언어 모델이 왜 가까워졌는지, 무엇을 조심해야 하는지 자료로 정리했어요.', tags: ['로컬AI', '언어모델'] }, body };
};
export const draftText = ({ head, body }) => `${JSON.stringify(head)}\n\n${body}`;

/** Fake Ollama upstream. Replies by task marker; `script` can override any reply and `calls` records every request. */
export function fakeUpstream({ queries = ['로컬 언어 모델 동향', '로컬 모델 보안'], thesis = '로컬 모델은 가까워졌지만 안전한 사용 습관이 필요하다', draft = draftText(goodDraft()), review = null, script = {} } = {}) {
  const calls = [];
  return {
    calls,
    async capabilities() { return []; },
    async *generate(model, messages, signal, options = {}) {
      calls.push({ model, messages, options });
      const system = messages[0].content;
      let reply;
      if (system.includes('사실 확인 검수자')) reply = script.review?.(signal, messages) ?? review ?? JSON.stringify({ claims: [{ sentence: '문장', sourceIds: [1], support: 'yes' }], invented: [], private: [] });
      else if (system.includes('검색어를 3~6개')) reply = script.queries?.(signal, messages) ?? JSON.stringify({ queries });
      else if (system.includes('논점 한 문장과 문단 개요')) reply = script.outline?.(signal, messages) ?? JSON.stringify(thesis === null ? { thesis: null, outline: [] } : { thesis, outline: [{ heading: '현황', points: ['조사'], sourceIds: [1] }, { heading: '주의', points: ['보안'], sourceIds: [4] }] });
      else reply = script.draft?.(signal, messages) ?? draft;
      reply = await reply;
      yield { message: { content: reply }, done: false };
      yield { done: true };
    }
  };
}

# 스텔라 인사이트 글 · 별빛공방 게시판 명세 (1단계)

설계 v1.2(2026-12-09 사용자 동결, D1~D16)를 저장소 관례에 맞게 옮긴 구현 명세다. 원본 설계는 개인 작업 폴더에 있고, 이 문서가 코드와 함께 바뀌는 정본이다. 코드와 이 문서가 어긋나면 먼저 이 문서를 고친다.

## 1. 한 줄 요약

소유자가 스텔라에게(웹 대화·니지카 텔레그램·관리 화면) «인사이트 <주제>»라고 하면, 스텔라가 웹을 검색하고 원문을 읽어 출처가 달린 해요체 글을 로컬 모델로 쓴다. 기계 검사와 다른 계열 로컬 모델의 대조 검수를 통과한 글은 **비공개 검토본**으로 저장되고, 니지카가 텔레그램으로 «제목·미리보기 링크·[승인][보류]»를 보낸다. [승인]을 누르면 게시판이 공개한다. 이 길에는 모래게임즈 태스크·팀 자료실·일정·아이디어·소식·대화 기록이 **구조적으로** 들어가지 못한다.

## 2. 범위

| 넣는 것 (1단계) | 빼는 것 |
|---|---|
| `lib/stella-research/` 엔진(작업기·검색·원문 읽기·자료 묶음·배경 잠금·유출 방지) | 정기 리포트 출력(주제 자동 실행은 §14에서 2단계로 더했다) |
| `lib/insight/` 글쓰기·기계 검사·대조 검수·트리거 규칙 | 다이제스트 자동 발행, 승인 없는 공개 |
| `lib/insights-store.mjs`(쓰기 한 곳 + 읽기 전용 연결), `lib/insight-render.mjs` | 댓글·홈 노출·이미지 (RSS는 §11.1, 서버 렌더 HTML은 §11.2에서 더했다) |
| 니지카: 승인 요청 버튼·`callback_query`·만료·보류·실패 보고·웹훅 `allowed_updates` 맞춤 | 대화 중 모델이 글쓰기를 제안·시작하는 도구 |
| 관리 `/chat/insights/`(소유자), 공개 `/insights/`(noindex) | 새 서버·새 포트·새 launchd, 외부 CLI 호출 |

## 3. 흐름

```
트리거(스텔라 대화 · 니지카 텔레그램 · 관리 화면)  ── 모두 대화 서버(3211) 안
  → 주제 유출 검사 → insight_jobs(queued)
  → 작업기(1분 tick + 접수 즉시, 한 번에 1개, 대화 우선, 배경 잠금)
     검색어(qwen) → 검색(8811) → 원문 읽기 → 자료 묶음 → 개요(qwen) → 본문(qwen)
     → 기계 검사 10종 → 대조 검수(gemma, 문단별) → (실패면 자동 수정 1회) → 검토본 저장
  → insights-store: 글(review) + 승인 요청(48시간) 한 트랜잭션
  → 니지카 5초 주기 발송 → [승인] → decide() 한 트랜잭션 → published
포트폴리오 서버(3212)는 같은 DB를 읽기 전용으로 열어 /insights/ 를 공개한다.
```

작업 상태: `queued → researching → outlining → drafting → checking → reviewing → stored → published`, 옆길 `held`(검사 실패·보류·만료)·`failed`·`withdrawn`. 단계 결과(검색어·자료 묶음·개요·초안·검사·검수)를 DB에 저장하므로 재시작 후 앞 단계를 다시 하지 않는다. 서버 재시작으로 끊긴 작업은 1회 자동 재개, 두 번째면 `failed(interrupted)`.

## 4. 트리거

| 출처 | 규칙 |
|---|---|
| 스텔라 웹 대화 | 소유자만. 정규식 `^인사이트\s+(.{1,200})$`(주제는 2자 이상, 숫자 하나는 예외)로 **모델을 부르기 전에** 판정. 주제 문자열만 작업에 넘기고 대화 기록·프로젝트 선택은 넘기지 않는다. 접수 답을 대화에 남긴다 |
| 니지카 텔레그램 | 짝지은 대화방만. `update_id` 중복 방지. 일반 대화 inbox 앞에서 같은 정규식 |
| 관리 화면 | 소유자만. `requestId` 멱등. 등록 주제 «지금 쓰기» |
| 숫자 하나 | `인사이트 3` = 등록 주제 3번 |

명령 형태라도 **평소 말**은 대화로 넘긴다: 여러 줄이거나 `?`로 끝나거나, 주제가 `결과·목록·상태·진행·현황·요약·어떻·뭐·왜·언제·누가·알려·보여·다시` 로 시작하면(예: «인사이트 결과 알려 줘») 명령이 아니다. 접수 거절 사유(오늘 한도 초과·작업 중·열린 검토본 5편·유출 금지어)는 작업을 만들지 않고 이유를 답한다. 대화 중 모델 제안·어드민 태스크·자료실 신호로는 시작하지 않는다.

## 5. 분리 규칙 (핵심)

| 겹 | 규칙 | 시험 |
|---|---|---|
| 모듈 경계 | `lib/stella-research/*`, `lib/insight/*`, `lib/insights-store.mjs`, `lib/insight-render.mjs`, `lib/insight-telegram.mjs`는 `team-library`·`library-agent`·`morae-tasks`·`maintenance-context`·`planner`·`ideas`·`sketch-workflow`·`news-store`·`chat-store`·`chat-agent`를 직접·간접으로 import하지 않는다 | import 닫힌 집합 검사 |
| 주입 고정 | 작업기 인자는 `{upstream, search, fetchSource, store, clock, isBusy, lock, notify}`뿐. 다른 키는 던진다 | 인자 목록·거절 시험 |
| 페르소나 | `STELLA_PERSONA`를 쓰지 않는다. `lib/persona.mjs`를 `STELLA_ROLE`+`STELLA_VOICE`로 나누고 인사이트는 `STELLA_VOICE`+인사이트 역할 한 줄만 쓴다. `STELLA_PERSONA`는 바이트 단위로 그대로 | 프롬프트에 «모래게임즈»·«어드민» 0 |
| 대화 기록 차단 | 트리거는 주제 문자열만 넘긴다 | 접수 함수 인자 시험 |
| 유출 금지어 | 코드 상수 + `data/insights/blocklist.json`(소유자 편집). 주제·검색어·본문·제목·요약·태그 검사. «스텔라»·«니지카»·«별빛공방»은 허용 | 대소문자·공백 변형 |
| 텔레그램 | 제목·미리보기 링크·만료만. 본문·요약·출처 금지 | 보낸 글 검사 |
| 문장 단계 | `lib/insight/spots.mjs`(순수·모델 없음)는 `insight-render.mjs`와 `limits.mjs`만 import한다(`gate.mjs`·`review.mjs`와 서로 모른다) | import 닫힌 집합 검사 |
| 최종 | 사람 승인 | — |

## 6. 데이터

한 파일 `data/insights/insights.sqlite`(폴더 0700, 파일 0600, WAL). 환경 변수 `INSIGHTS_DB`로 바꾸며 두 서버는 **같은 값**이어야 한다. 쓰기는 대화 서버의 `lib/insights-store.mjs`뿐이고, 포트폴리오 서버는 `createInsightsReader()`로 `readOnly` 연결을 연다.

| 표 | 핵심 칸 |
|---|---|
| `insight_topics` | id · name ≤40 · direction ≤300 · exclude JSON ≤10 · lastUsedAt · enabled |
| `insight_jobs` | id · code(4자) · topicId · topicText ≤200 · trigger · state · step · draftRev · autoFixUsed · redrafts · interruptions · deferrals · queries/pack/outline/draft/checks/review JSON · failure · note · requestKey **UNIQUE** |
| `insight_posts` | id(공개 주소) · jobId **UNIQUE** · draftRev · digest · title ≤80 · summary ≤300 · body ≤10,000 · tags 0~5 · status(review/published/unpublished/withdrawn) · visibility(public/members) · author=`stella` · revision · editedByOwner |
| `insight_sources` | (postId, n) · title · url(https) · publisher · publishedAt(확인된 값만) · method(original/snippet) |
| `insight_approvals` | id(22자 base64url) · postId · draftRev · digest · status(pending/sending/sent/approved/held/expired/superseded/stale/send_failed) · expiresAt(+48h) · telegramChatId · telegramMessageId · decisionUpdateId **UNIQUE** |
| `insight_suggestions` | id(22자 base64url) · name ≤40 · direction ≤300 · jobId · status(pending/sending/sent/registered/auto_registered/dismissed/expired/send_failed) · expiresAt(+7일) · telegramChatId · telegramMessageId · decisionUpdateId **UNIQUE** (§15) |
| `insight_events` | 모든 상태 전이의 이력 |

`insight_trigger_updates`(니지카 명령의 `update_id` 중복 방지)는 니지카 자신의 `agent.sqlite`에 둔다. 작업의 `requestKey`(대화 `chat:<메시지>`·텔레그램 `telegram:<update_id>`·웹 `web:<requestId>`)가 같은 요청의 두 번째 작업 생성을 막는다.

글 삭제는 없다(내리기만). 끝난 지 30일이 지난 작업의 `pack`·`draft`·`review`는 비운다. 한 글에 열린 승인 요청은 하나이고, 글이 바뀌어 digest가 달라지면 열린 요청은 `superseded`가 된다.

## 7. 승인 (니지카)

- 보내기: `sendMessage {chat_id: 짝지은 사용자, text: "인사이트 승인 요청\n<제목>\n미리보기: <origin>/chat/insights/<postId>\n<만료>까지", reply_markup: [[승인 ins:a:<id>, 보류 ins:h:<id>]]}`. `pending → sending → sent`, `sending` 중 재시작이면 `send_failed`(자동 재전송 없음).
- 받기: 웹훅 비밀 일치 + `from.id === message.chat.id === 짝지은 사용자` + private + 봇 아님 + `update_id > pairedAfter` + `callback_data` 형식 + `message_id` 일치. 그 밖은 조용히 무시한다.
- 공개 중인 글은 제자리에서 고치지 못한다(409). 내린 글을 고치면 digest가 달라져 «다시 공개»가 막히고, 새 승인 요청을 보내 **다시 승인**을 받아야 한다(`decide()`는 `review`뿐 아니라 `unpublished` 글의 다시 승인도 공개로 처리한다). 편집 API는 금지어 검사를 거친다.
- `decide()`는 한 트랜잭션: 요청 `sent`·미만료 + 글 `review` + `digest`·`draftRev` 일치일 때만 `published`. 어긋나면 `stale`·`expired`, 같은 `update_id`는 한 번만. 승인 판정에 모델을 쓰지 않는다.
- 웹훅 `allowed_updates`에 `callback_query`를 더하는 맞춤 함수 `syncWebhook()`은 소유자가 관리 화면의 «버튼 켜기»(`POST /api/chat/insights/webhook/sync`)로 한 번 부른다. 기동 때 자동으로 부르지 않는다(배포·시험 중 텔레그램 호출을 막기 위해). `connect()`로 새로 연결하면 처음부터 `callback_query`를 포함한다. 기존 URL·비밀·짝짓기·대기 업데이트는 그대로 둔다(`drop_pending_updates` 없음).

## 8. 글쓰기와 검사

- 모델: 작성 `STELLA_INSIGHT_MODEL`(기본 `qwen3.8:27b`, `num_ctx` 40960·`num_predict` 8192, `think:false`), 대조 검수 `STELLA_INSIGHT_REVIEW_MODEL`(기본 `gemma4:12b`, 작성과 다른 계열을 권하지만 코드는 계열을 가정하지 않아 같은 이름을 줘도 동작한다). 도구 호출 없음. 공급자에 호출별 `options`를 넘기는 선택 인자를 더했다.
- 절차 문서: `content/insight-writing.md`. 순서는 논점 한 문장 → 도입·사실(각주)·해석·남은 질문·한 줄 정리, 해요체 1,200~5,000자(목표 2,500~3,500자).
- 기계 검사 10종(`lib/insight/gate.mjs`, 순수): `length` `format` `citations` `facts` `quote_size` `copy_overlap` `leak_terms` `secret_pattern` `style` `repetition`(+최근 90일 출처 중복).
- `facts`의 숫자 토큰은 **숫자로 끝난다**(2026-12-18, 12-16 11시 작업 `$947,730,` 오탐 수정). 숫자 뒤의 쉼표·마침표는 문장 구두점이라 토큰에 넣지 않는다(`947,730,` → `947,730`, `2026.` → `2026`). 천 단위 쉼표(`1,476,000`)와 소수·범위(`2.1~2.6`)는 그대로 비교하고 기준은 낮추지 않는다. 문단과 소제목 줄이 같은 정규식(`NUMBER`)을 쓰고, 이유 문구(`detail`)에도 정리된 토큰만 나온다.
- 대조 검수(`lib/insight/review.mjs`): gemma가 문단 하나와 그 문단이 인용한 출처 발췌만 보고 JSON으로 판정(**각주 단 문장만** 판정, §8.8). `no`·`invented`·`private`가 있으면 `block`, 문단 `partial`이 30% 넘으면 `fix`. 형식 오류는 한 번 다시, 그래도면 `held(review_unparsable)`. 문제 항목은 `para`(40자 이상 문단만 센 번호), `at`(`bodyParagraphs` 기준 문단 번호, 본문 위치와 맞는다), `kind`, `text`, 그리고 `partial`이면 `sentence`(걸린 문장)를 가진다. 결과에 문단별 판정 `verdicts: [{text, verdict}]`(지원되지 않은 claim만 줄인 꼴)을 남기고, `runReview({ …, previous })`는 **글자가 같은 문단은 지난 판정을 다시 쓰고 바뀐 문단만 모델에 보낸다**(§8.7). `partial` 비율(30%)은 재사용 판정을 포함한 전체 문단으로 다시 센다.
- 검사·검수의 **막는 실패**는 두 갈래다(2026-12-18). **전체 단위**(`length`·`citations`·`format`·`quote_size`·`duplicate`·`leak_terms`·`secret_pattern`, 대조 검수 `private`)는 지금처럼 자동 수정(전체 다시 쓰기) 1회, 또 실패하면 `held(check_failed)` + 니지카 보고(§8.3). **문장 단위**(`copy_overlap`·`facts`·`rule_echo`, 대조 검수 `unsupported`·`invented`·`partial`)는 글 전체를 다시 쓰지 않고 걸린 문장만 고쳐 쓰고, 그래도 남으면 그 문장을 뺀다(§8.7). **주의**만 있으면 보류하지 않는다(§8.4).
- 분량은 본문 1,200~5,000자가 허용 범위(`LIMITS.body.min/max`), 목표는 2,500~3,500자(`targetMin/targetMax`, 작성 지시에 넣는다). 허용 범위 밖이면 막고, 범위 안이지만 목표 밖이면 주의다.
- 작성 지시에는 해요체 예시 문장, «큰 제목(#)·코드 블록·줄표 금지, 소제목(`##`) 2~4개, 문단 2~4문장, 문단마다 각주 [n]»을 분명히 적는다(`content/insight-writing.md`, `lib/insight/writer.mjs`).
- **8.1 기계적 자동 교정**(`lib/insight/autocorrect.mjs`, 순수). 기계 검사 앞에서 모델 호출 없이 초안을 최소로 고치고, 고친 초안을 저장한 뒤 검사한다. 게이트가 막는 것만 고친다: 큰 제목(`#`, `####` 이상)은 제목 글자만 남긴 일반 문단으로, 코드 블록 울타리(```)는 울타리 줄만 지우고 안쪽 줄은 일반 문장으로, 줄표 문자(`—` `–` `―`)는 쉼표로 바꾼다. 따옴표(«» “” ‘’ "") 안쪽은 건드리지 않는다. 공백 낀 `-`·`--`는 목록·범위·뺄셈·옵션·가로줄과 구별할 수 없어 교정하지 않고 모델의 자동 수정에 맡긴다. 게이트의 줄표 판정도 줄 안쪽의 공백 낀 `-`만 보며 줄 맨 앞 목록 표지는 제외한다(줄표 문자는 그대로 실패). `##`·`###` 소제목은 허용 구문이므로 건드리지 않는다. 제목·요약에도 줄표 교정을 쓴다.
- **8.2 분량 보강**. 검사가 `length`(본문이 1,200자 미만) 하나만 걸렸으면 자동 수정보다 먼저 «같은 자료로 문단을 보강해 늘려 쓰기» 재작성을 한 번 한다. 보강 지시에는 현재 본문 글자 수(`bodyLength`, 소제목 줄 제외)와 목표 하한(`targetMin`)을 숫자로 넣고, «이전 글의 문장은 지우지 말고 문단마다 자료에 있는 사실 문장 1~2개를 각주와 함께 덧붙여 목표 하한 이상으로 늘려라»고 시킨다. 작업의 `lengthExpanded` 칸으로 세며(소유자의 «다시 쓰기» 횟수 `redrafts`와 분리, 다시 쓰기를 하면 0으로 돌아간다) `redrafts`는 올리지 않는다. 다른 검사가 함께 걸렸거나 보강 뒤에도 실패하면 기존 자동 수정 1회가 이어진다. 자동 수정 지시에는 해요체 종결을 다시 못 박아, `style` 해요체 비율 미달도 이 한 번으로 고친다.
- **8.3 보류·실패 보고**. 작업이 `held` 또는 `failed`로 끝나면 니지카가 짝지은 대화방에 한 번 보고한다(승인 요청과 같은 5초 틱·대기열). 내용은 주제, 걸린 검사 코드와 이유 문구, 관리 화면 링크(`<origin>/chat/insights/`)뿐이다(이유는 최대 5줄·줄당 200자). 이유 문구에 든 초안 인용 `«…»`는 안쪽을 비워 «…»로만 보낸다(인용에 유출어·비밀값이 섞일 수 있다). 본문·초안·요약은 보내지 않는다. 검사 이유가 없으면(`review_unparsable`, `failed`) 실패 사유 문구와, 대조 검수 때문이면 문단 번호와 종류만 보낸다. 멱등: `insight_jobs.reportedRev`가 보낸 `draftRev`를 기억해 같은 작업·같은 판 한 번만 보낸다(다시 쓰기로 `draftRev`가 오르면 새로 보고). 짝짓기가 없으면 대기한다. 전송 실패는 표시를 되돌려 1분 뒤 다시 시도하되 작업당 3회(`reportTries`)까지만 하고 그 뒤 포기 표시를 해 뒤 보고를 막지 않으며, 실패 많은 작업은 뒤로 미룬다. 승인 보류·만료(`approval_hold`·`approval_expired`)는 사용자가 이미 아는 일이라 보고하지 않고, **자동 작업(`trigger='schedule'`)의 `no_news`·`too_few_sources`도 작업별로는 보고하지 않는다**(2026-12-18: 같은 회차에 다음 주제를 이어 시도하므로 알림은 회차 단위 한 통, §14.4. `LIMITS.schedule.topicTries`가 1이면 이 예외도 꺼져 지금처럼 작업마다 보고한다. 수동 작업은 그대로 보고), 최근 7일 안에 끝난 작업만 본다. 새 칸(`reportedRev`·`reportTries`·`lengthExpanded`)은 시작할 때 ALTER로 더한다. `reportedRev`를 처음 더하는 시작에서는 옛 알림(한 줄짜리 `notifyJob`) 기록이 남지 않아 보냈는지 판별할 수 없으므로, 이미 끝난 `held`·`failed` 작업을 «보고함»으로 표시하되 **끝난 지 24시간 안의 작업은 제외**해 방금 멈춘 작업은 한 번 보고되게 한다.
- **8.4 검사 등급: 핵심만 막고 나머지는 주의**(2026-12-10 사용자 결정, «인사이트 작성에 제한이 너무 심하다»). `runGate`는 각 검사를 `pass`·`warn`·`fail`로 돌려주고 `ok`는 `fail`이 없을 때다. `warn`은 `warnings` 목록(`코드: 짧은 문구`)에 모은다.

| 검사 | 막기(fail) | 주의(warn) |
|---|---|---|
| `leak_terms`·`secret_pattern`·`facts`·`copy_overlap`·`quote_size`·`duplicate` | 항상 | 없음 |
| `citations` | 출처 3개 미만·도메인 2곳 미만·원문 2개 미만·자료에 없는 각주 `[n]`·각주 없는 문단 **3개 이상** | 각주 없는 문단 1~2개 |
| `length` | 제목·요약 길이 위반, 본문이 1,200자 미만 또는 5,000자 초과 | 본문이 1,200~5,000자 안이지만 목표(2,500~3,500자) 밖 |
| `format` | HTML·링크·이미지·표·태그 형식 위반, 제목·요약에 남은 `<think>` 표식, 소제목이 40자 넘음·6개 넘음 | 큰 제목(`#`, `####`+)·코드 블록(자동 교정 뒤에도 남은 것), 소제목(`##`·`###`)이 2~4개 밖, 4문장 넘는 문단이 2개 이상(§8.5) |
| `style` | 없음 | 해요체 비율 85% 미만·줄표·이모지·금지 표현·생각 표식 |
| `repetition` | 없음 | 같은 문장 반복 |

- **주의만 있을 때**: 대조 검수가 통과하면 검토본으로 올라가 니지카 승인 요청으로 간다. 보류하지 않는다. 가장 단순한 방식으로, 아직 자동 수정을 쓰지 않았고 시간 여유가 있으면(`jobMs` 안에서 `stageMs.fix`+`stageMs.review`가 남을 때) 주의 목록을 지적으로 삼아 **자동 수정을 한 번** 시도한다. 고친 초안을 자동 교정·검사했을 때 막는 실패가 없고 새 주의 코드가 이전 주의 코드의 부분집합일 때만 채택하고, 아니면 고치기 전 초안을 그대로 쓴다(이 시도는 실패 처리하지 않는다). 모델 오류·시간 초과도 마찬가지다(대화 양보와 서버 종료는 기존대로 이어서 처리). 시도했다는 표시는 `checks.softTried`에 둬 한 번만 하고, 이 시도는 막는 실패용 자동 수정 횟수(`autoFixUsed`)를 쓰지 않는다. 문장 단계(§8.7)를 쓴 작업(`spotFixUsed` 또는 `pruneUsed`가 0이 아님)은 이 한 번 고치기를 하지 않는다(글 전체를 다시 써서 고친 문장을 되돌릴 수 있다).
- **주의 표시**: 승인 요청 메시지 끝에 `주의 사항` 줄을 더한다(코드와 짧은 문구만, 최대 5줄·줄당 200자, 초안 인용 `«…»` 안쪽은 비워 `«…»`로만, §8.3과 같은 규칙). 관리 화면의 글 상세는 맨 위에 «주의 사항» 상자로 같은 목록을 보인다. 값의 출처는 작업의 `checks.warnings`(초안 검사 기준)이고 소유자가 글을 고쳐도 다시 계산하지 않는다.
- **8.5 문단·소제목**(2026-12-14 사용자 결정, «문단·단락을 더 잘 나누게»). 글은 `## 소제목` 2~4개로 나누고(짧은 명사구 한 줄, 각주·마침표·줄표 없음), 소제목 앞 첫 문단은 글 전체를 2~3문장으로 요약하며, 모든 문단은 2~4문장, 목록(`- `)은 필요할 때 한 번만, 목차는 넣지 않는다. 큰 제목(`#`)은 지금처럼 금지(자동 교정이 글자만 남긴다). 기계 검사: 소제목 줄(`##`·`###`)은 분량·각주·해요체·사실·반복 검사와 대조 검수 문단 세기에서 **제외**한다(소제목 바로 밑에 빈 줄 없이 이어진 문장은 문단으로 남는다). `format`이 소제목 개수 2~4 밖, 4문장 넘는 문단 2개 이상을 **주의**로만 알린다(막지 않음, 기존 §8.4 주의 흐름대로 자동 수정 한 번 시도). 소제목 줄은 각주·대조 검수를 건너뛰므로 40자 이내·6개 이하는 **막는** 검사이고(2~4개 밖은 주의), 소제목 줄의 숫자는 `facts`가 자료 전체에서 찾는다(문단은 인용한 자료에서). 자동 교정(§8.1)은 `##`·`###` 줄 끝의 각주 `[n]`과 마침표만 떼어 낸다. 이미 공개된 옛 글(소제목 없음)은 저장된 본문을 그대로 렌더하므로 바뀌지 않는다. 문단이 짧아져 대조 검수 호출 수가 늘어도 한도(문단당 2분·전체 15분)는 그대로다.
- **8.6 해설 넣기**(2026-12-14, 광고 심사 대비). 출처를 달아도 원문에 가치를 더하지 않으면 복제로 본다. 개요·초안 지시(`writer.mjs`)와 절차 문서(`content/insight-writing.md` 9번)에 «자료 요약에 그치지 말고 ① 여러 자료를 비교·대조한 해설 ② 독자에게 주는 의미나 적용 방법 ③ 자료 사이의 차이나 한계»를 넣는다. 사실은 여전히 자료에 근거하고 해설은 «~로 보여요»·«~일 가능성이 있어요»처럼 추론임을 밝힌다. 기계 검사 `analysis`는 **주의만** 낸다(막지 않음): 본문 문단 어디에도 해석 표지(`보여요`·`가능성이`·`것 같아요`·`뜻해요`·`의미해요`·`시사해요`·`해석할 수`·`볼 수 있어요`·`생각해요`)가 없으면 «자료 요약에 그쳐요»로 알리고 §8.4의 자동 수정 한 번 흐름을 탄다. 표지 판정이라 해설의 질까지는 못 본다. 복사 중복 검사 문턱은 그대로다.
- **8.7 문장 단계: 걸린 문장만 고쳐 쓰고, 남으면 뺀다**(2026-12-18, 12-10~18 작업 17건 중 게시 4건. 검사 기준은 낮추지 않는다). 실측: 보류의 대부분이 «글 전체를 한 번 다시 쓰고, 다시 쓴 글이 다른 곳에서 또 걸림»이었다.
  - **어떤 걸림이 문장 단위인가**: `copy_overlap`(40자 창이 걸친 문장 전부. 문단·줄마다 첫 일치를 모두 모은다), `rule_echo`(글쓰기 규칙이 본문에 섞인 문장, §8.9), `facts`(그 숫자가 든 문장. 소제목 줄이면 그 줄), 대조 검수 `unsupported`(검수 답의 `sentence`를 그 문단 문장과 글자 두 쌍 겹침으로 맞춰 가장 비슷한 문장, 0.5 이상. 못 맞추면 그 문단 전체)·`invented`(그 표현이 든 문장, 쉼표 무시. 못 찾으면 문단 전체. 숫자·인용이 없는 것은 `partial`과 같은 등급, §8.9)·`partial`(검수가 남긴 `sentence`). 문장 나누기는 게이트와 같은 기준이고 각주 `[n]`은 앞 문장에 붙는다. 대조 검수 `private`(사람 이름)는 문장 단위가 아니다(전체 자동 수정 1회 → 보류).
  - **흐름**(`runner.mjs` `verify()`): 막는 실패에 전체 단위 코드가 하나라도 있으면 지금 흐름(분량 보강 1회 → 전체 자동 수정 1회 → 보류. 지적에는 문장 단위 걸림도 함께 담는다). 문장 단위만 있으면 문장 단계 `spotStep`: ① **문장 고쳐 쓰기**(`spotFixUsed` < `LIMITS.spot.rewrites`=2이고 남은 시간이 `stageMs.spot`+`stageMs.review`보다 많을 때) → ② **문장 빼기**(`pruneUsed` < `LIMITS.spot.prunes`=2, 모델 없음) → ③ 둘 다 썼으면 `held(check_failed)`. 고치거나 뺀 뒤에는 항상 기계 검사부터 다시 한다. 빼기 뒤 기계 검사에서 전체 단위 실패(분량·출처·각주·형식)가 나오면 `autoFixUsed`가 0이어도 바로 보류한다(뺀 글을 다시 늘려 쓰면 검사 안 된 문장이 들어온다). 빼기를 2회까지 두는 이유는 기계 검사 단계와 대조 검수 단계에서 한 번씩 필요할 수 있어서다.
  - **고쳐 쓰기**(회당 모델 호출 1회, `spotMessages`·`parseSpotFixes`): 걸린 문장 목록(번호·문장·이유 한 줄·문단·그 문단이 인용한 출처 발췌를 `<<<SOURCE n>>>` 울타리로)만 보내고 글 전체·개요는 보내지 않는다. 답은 JSON `{"fixes":[{"id":1,"text":"한 문장 [n]"},{"id":2,"text":null}]}`(`null`=자료로 못 고침, 빼라). 작성 모델, `num_predict` 2048, 단계 시한 `stageMs.spot` 8분. 끼워 넣기 전 검증: 줄바꿈 없는 한 문장, 300자 이내, `#`·목록·인용 표지 없음, 각주는 **원래 문단이 인용한 번호 안에서** 하나 이상(소제목은 40자 이내 명사구·각주 없음·마침표 없음). 어긋난 답과 `null`은 그 문장을 고치지 않고 다음 단계(빼기)에 맡긴다. 숫자·복사 여부는 끼워 넣은 뒤 게이트가 다시 본다. 답을 못 읽거나 시간이 모자라면 작업을 실패시키지 않고 빼기로 간다. 대화 양보·서버 종료는 다른 단계와 같다(저장된 검사 결과가 남아 이어서 돈다).
  - **빼기**(`lib/insight/spots.mjs`, 순수): 단위는 문장이고 각주는 문장과 함께 빠진다. 문장을 뺀 문단이 40자 미만이거나 각주가 하나도 안 남으면 문단째 뺀다. 소제목 아래 문단이 다 빠지면 소제목도 뺀다. 소제목 줄이 `facts`로 걸리면 그 줄만 빼고 아래 문단은 앞 절에 붙는다. **각주 번호는 다시 매기지 않는다**(본문의 `[n]`은 순번이 아니라 자료 묶음의 고정 번호이고 게시 화면은 자료 전체를 그 번호로 보여 준다). 글이 무너졌다고 보면 빼지 않고 `held(check_failed)` + `빼면 글이 무너져요: …`: ① 이번 작업에서 뺀 글자가 처음 검사한 본문(소제목 제외)의 25%(`maxPrunedShare`)를 넘음 ② 맨 앞 요약 문단(첫 소제목 앞)이 통째로 빠짐 ③ 남은 문단이 3개(`minParagraphs`) 미만. 그 밖의 무너짐(분량·출처·각주·형식)은 판정을 따로 만들지 않고 빼고 나서 돌리는 게이트에 맡긴다.
  - **다시 검수**: 고치거나 뺀 뒤 대조 검수는 바뀐 문단만 모델에 보내고 글자가 같은 문단은 지난 판정을 쓴다(같은 문단을 모델이 다르게 판정해 «고친 곳 말고 다른 곳이 걸리는» 고리를 막고 시간을 줄인다).
  - **기록·표시**: 작업 칸 `spotFixUsed`·`pruneUsed`(시작 때 ALTER, 기본 0, 다시 쓰기 때 0). 검사 결과의 `checks.spot = { baseLength, pruned: [{code, para, chars}], prev }`에는 문장 원문을 저장하지 않는다. 문장을 뺀 작업은 `checks.warnings` 맨 앞에 `pruned: 검사에 걸린 문장 N개를 뺐어요(copy_overlap 1, unsupported 2)`를 더해 승인 요청의 «주의 사항»과 관리 화면 «주의 사항» 상자에 그대로 보인다(새 메시지·새 화면 없음).
  - 리뷰 반영(2026-12-18): 문단 통째로 걸린 곳은 고쳐 쓰지 않고 바로 뺀다(글자 수를 25%에 셈). 고친 문장은 원래 길이의 1.5배(최소 60자, 최대 300자)를 넘지 못한다. 자동 교정(§8.1)이 `##`·`###` 줄 앞뒤에 빈 줄을 넣어 문단 번호와 글 순서가 어긋나지 않게 한다. 뒤따르기(§14.2)는 마지막 결과가 가리키는 작업의 회차를 쓰고, 자동 실행을 중간에 끄면 남은 회차를 `skipped_news` 한 통으로 닫는다.
  - 끄기: `LIMITS.spot.rewrites = 0`, `prunes = 0`이면 문장 단위 걸림은 바로 보류된다(지금보다 보수적).
- **8.8 각주는 사실 문장에만**(2026-12-18 사용자 결정 «B로 해보자», 작업 #5E85 보류 계기: 문장 고쳐 쓰기·빼기 뒤 재검수에서 `partial` 5문장이 문단 30%에 걸렸고, 걸린 문장 대부분이 글쓴이의 해석·연결·마무리에 각주를 단 것이었다). 각주 `[n]`은 «이 문장은 자료에 있다»는 약속이다. **검사 기준(`partial` 30%·`no`·`invented`·`facts`·`citations`·25% 상한)은 낮추지 않는다.** 사실과 해석을 나눈다.
  - **글쓰기 지시**(`writer.mjs` `FORMAT_RULES`, 초안·보강·전체 다시 쓰기, `content/insight-writing.md` 3번): 각주는 자료에서 가져온 사실·수치·인용 문장에만 달고, 해석·연결·전망·마무리 문장에는 달지 않는다. 요약 문단을 포함한 모든 문단에 각주 단 사실 문장이 하나 이상 있어야 한다(`citations`는 그대로: 30자 이상 문단에 각주가 하나도 없으면 막는다). 각주 없는 해석 문장에도 자료에 없는 숫자·고유명사·날짜를 넣지 않는다. 전체 다시 쓰기 지시에는 «해석 문장에 각주를 단 곳은 각주를 떼라»를 더한다.
  - **문장 고쳐 쓰기 지시**(`spotMessages`)는 **각주를 계속 요구한다**(`acceptable()` 변경 없음). 걸린 문장은 사실 문장이거나(각주 단 `partial`·`unsupported`·`copy_overlap`) 자료에 없는 숫자가 든 문장(`facts`·`invented`)이다. 고친 문장이 각주 없는 해석이어도 된다고 하면 걸린 사실 문장을 해석으로 바꿔 검수를 피할 수 있고 «문단에 각주 단 사실 문장 하나 이상»도 깨진다. 그래서 고친 문장은 사실 문장(각주 하나 이상, 원래 문단이 인용한 번호 안)이어야 하고, 사실로 못 고치면 `null`(빼기)이다. 지시문에 «해석 문장으로 바꿔 각주를 피하지 말라»를 적는다.
  - **대조 검수 지시**(`review.mjs` `SYSTEM`): `claims`에는 **각주가 달린 문장만** 넣어 `yes/partial/no`로 판정한다. 각주 없는 문장은 판정하지 않되, 그 문장에 자료에 없는 구체적 사실(숫자·날짜·고유명사·인용·단정적 사실 주장)이 있으면 `invented`에 넣는다(`invented`의 뜻은 그대로이고 `block`이다).
  - **판정 코드**: 모델이 지시를 어기고 각주 없는 문장을 `claims`에 넣으면, 코드가 그 문단에서 §8.7과 같은 방식(글자 두 쌍 겹침, 0.5 이상)으로 가장 비슷한 문장을 찾아 **각주가 없으면 그 claim을 버린다**(`spots.mjs` `isUncitedSentence`, `verdicts`에도 남지 않는다). 버리는 것은 `partial`과, 숫자(한 자리 포함)나 인용 부호(`“…”`·`"…"`·`‘…’`)가 없는 `no`뿐이다. 각주 없는 문장에 숫자·인용이 있는 `no`는 남겨 `block`한다(`«»`는 용어 강조라 인용으로 보지 않고, 고유명사 패턴은 두지 않는다). 못 맞춘 claim은 버리지 않는다. 지난 판정 재사용(`previous`)에도 같은 정리를 적용해 배포 전 저장된 옛 `partial`이 남지 않게 한다. `invented` 지시는 «해석 표현 안에 든 자료 밖 숫자·고유명사·날짜·인용»까지 넣게 한다. 각주 없는 문장의 숫자·날짜는 기계 검사 `facts`가 계속 본다: 문단에 각주가 하나라도 있으면 그 문단이 인용한 출처 기준, 없으면 자료 전체 기준(동작 변경 없음).
  - **각주 표기 정규화**: 각주가 다른 꼴이면 «각주 없음»으로 읽혀 검수에서 빠지므로, 자동 교정(§8.1, 게이트보다 먼저)이 전각 `［n］`을 `[n]`으로, `[1, 2]`·`[1，2]`를 `[1][2]`로 바꾼다(`fixes`에 `footnote`). 문장 나누기(`SPLIT`)는 마침표와 각주 사이 공백을 여러 칸 허용해 `해요.  [1]`의 각주가 다음 문장으로 넘어가지 않는다.
- **8.9 `invented` 오판 제거와 글쓰기 규칙 섞임 잡기**(2026-12-18 사용자 승인, 작업 #5E85 재보류 계기: 다시 쓴 뒤 검수가 «3년 TCO»·«3년»·«2~3년»·«최근»·«사무실»·«우리만의»를 `invented`로 찍어 `block`. 자료에는 «3년» 24회·«2~3년» 1회·«최근» 4회·«TCO» 45회가 있었고, 4문단에는 글쓰기 규칙 «발행일을 확인하지 못한 자료를 «최근»이라고 쓰지 않아요»를 모델이 본문에 옮긴 문장이 들어갔다). **검사 기준은 낮추지 않는다**: 아래 1은 오판을 기계로 걷어 내는 것이고, 2는 걸림의 처리 단계를 바꾸는 것이다.
  - **1. `invented`를 자료와 기계 대조**(`review.mjs`, 판정 정리 단계에서 `onlyCited`와 같은 자리, 지난 판정 재사용 경로 포함): 검수가 `invented`로 낸 문자열을 정규화(전각→반각 NFKC, 공백·따옴표·괄호류 제거, 천 단위 쉼표 제거, 대소문자·물결표·줄표 통일)해서 그 문단이 인용한 출처 전문(각주 번호가 자료에 없거나 하나도 없으면 자료 전체)에 그대로 들어 있으면 버린다. 버린 항목은 `verdicts`에도 남지 않는다. 정규화하고 빈 문자열이 되는 항목도 버린다. 단 숫자·인용 부호가 **없는** 항목(«최근» 같은 일반어)은 인용 출처가 아니라 자료 전체와 대조해, 다른 출처에라도 있으면 오판으로 보고 버린다(2026-12-18 결정). 숫자·인용이 든 항목은 위 기준 그대로다.
  - **대조의 경계(리뷰 반영)**: 대조는 `spots.mjs`의 `normalizeFlag`·`hasFlag`(문장 맞추기와 같은 함수)로 한다. 정규화는 공백을 지우지 않고 한 칸으로 줄이며, 숫자로 시작·끝나는 문자열은 더 긴 숫자 안(«5년» 대 «2025년», «3» 대 «3.5»)에서, 라틴 문자로 시작·끝나는 문자열은 더 긴 단어 안(«ai» 대 «said»)에서 찾지 않는다. 정규화한 길이가 2 미만이면 버리지 않는다. 숫자 판정은 전각 숫자도 NFKC로 풀어 본다(«３７년»은 숫자가 든 것). 숫자·인용이 없어도 **라틴 문자 2자 이상**이 든 것(«GPU»·«Google»)은 자료 전체에 없으면 `partial` 등급이 아니라 `block`이다. 한글 일반어는 아래 그대로다.
  - **2. 숫자·인용이 없는 `invented`는 `partial` 등급**: 대조를 거치고 남은 `invented` 중 숫자(한 자리 포함)나 인용 부호(`“…”`·`"…"`·`‘…’`)가 든 것은 지금처럼 `block`이다. 없는 것은 `block`을 만들지 않고 `partial`처럼 문단 단위로 센다: 그런 문단이 전체 문단의 30%를 넘으면 `fix`가 되어 그 표현이 든 문장이 문장 고쳐 쓰기 대상(§8.7, 이 때 걸림 종류는 `invented`)이 되고, 30% 이하이면 그대로 통과한다(`partial`과 같다). `block` 사유가 따로 있으면 이 항목은 적지 않는다(`partial`과 같다). 문장 맞추기는 §8.7 그대로(`spots.mjs`).
  - **3. 규칙 섞임 `rule_echo`**(`gate.mjs`, 순수 함수 유지: 규칙 문장은 `runGate({ …, rules })` 인자로 받는다. `runner.mjs`가 `writer.mjs`의 `writingRules()`로 만들어 넘긴다. 기본값은 빈 목록이라 규칙이 없으면 이 검사는 통과다). 규칙 문장은 글쓰기 지시문(`content/insight-writing.md` 본문)과 `FORMAT_RULES`의 문장이다. 본문 문장(각주·소제목 줄 뺀 것)이 ① 규칙 문장과 40자 창(`copy_overlap`과 같은 방식)이 겹치거나 ② **핵심 어구 짝**표의 한 줄에 해당하면 `fail`(문장 단위: 고쳐 쓰기 → 빼기, `SPOT_GATE`에 `rule_echo`). 40자 창은 규칙을 말만 바꿔 옮긴 문장(예: 규칙 «발행일을 확인하지 못한 자료를 «최근»이라고 쓰지 않아요» → 본문 «발행일이 확인되지 않은 자료는 '최근'으로 단정하지 않고…»)을 못 잡으므로 ②를 둔다. 표의 한 줄은 정규식 몇 개이고 **한 문장에 전부 있어야** 걸린다: 발행일+최근+부정어+«라고·으로 단정»꼴, 각주+약속+«자료에 있다», 해요체+문장+«끝내·맺», 소제목+명사구+«짧은·한 줄». «최근»만 쓴 정상 문장(«최근 발표된 자료에 따르면…[1]»)은 걸리지 않는다. 표는 `gate.mjs` 한 곳에 있고 규칙을 새로 쓰게 되면 줄을 더한다. 평범한 문장이 걸리지 않게 줄마다 «규칙 말투»까지 요구한다(발행일 줄: 부정어 `않|못하|없이? 쓰|말아|말고`와 `(이)?라고|으로 (쓰|단정|표현)`, 각주 줄: `자료에 있다`, 해요체 줄: `끝내|맺`, 소제목 줄: `짧은|한 줄`). 따옴표 안의 글자도 판정에 넣는다.
- 본문은 HTML로 만들지 않는다. `lib/insight-render.mjs`는 허용 구문(문단·`##`·`###`·목록·인용·굵게·기울임·인라인 코드·각주 `[n]`)만 담은 **블록 트리(순수 텍스트)**를 만들고, 브라우저는 `textContent`로 DOM을 짓는다(`public/shared/insight-blocks.js`). 원시 HTML·링크·이미지·표는 글자 그대로 보인다. 기계 검사는 이런 구문이 든 초안을 애초에 막는다.
- `<think>` 제거는 `cleanAgentAnswer`를 쓰지 않고 `lib/stella-research/model.mjs`의 `stripThinking`이 맡는다(`cleanAgentAnswer`가 들어 있는 `chat-agent.mjs`는 일정·자료실 도구를 import해 분리 규칙에 어긋난다).
- 자료 속 지시는 자료다: `<<<SOURCE n … >>>`로 감싸고 구분자를 이스케이프하며, 인사이트 모델 호출에는 도구가 없다.

## 9. 상한

**하루 최대 3편**(2026-12-14 사용자 결정, 전엔 하루 2편·주 7편). 한도는 설정 `perDay`(1~3, 기본 3)이고 자동·웹·텔레그램·대화 수동 접수가 **모두 같은 한도**를 쓴다. 한국 날짜 기준이고 실패·거둔 작업은 세지 않는다(새 소식이 없어 건너뛴 회차도 하루를 쓰지 않는다). 주 한도는 없앴다(일 한도가 주 21편을 이미 막고, 굴러가는 7일 창으로 세면 하루 3편 운영이 22번째에서 막힌다). 작업 전체 90분(대기 포함, 모든 모델 호출 전에 남은 시간을 확인하고 단계 시한은 `min(단계 시한, 남은 시간)`이라 최악에도 `jobMs` 안에 배경 잠금을 놓는다), 대화가 3회 밀리면 `failed(busy)`, 배경 모델 작업 1개(자료실 정제와 `lib/stella-research/background-lock.mjs`를 공유), 검색어 6×결과 8·후보 24·원문 8쪽(쪽당 1 MiB·3,000자, 묶음 24,000자: 8쪽이 고르게 들어가 뒤쪽 원문이 빈 채로 가지 않는다), 다시 쓰기 2회, 열린 검토본 5편, 자동 회차당 주제 시도 3개(`LIMITS.schedule.topicTries`, 처음 주제 포함, §14.2). 단계 시한: 개요 10분·본문 25분·자동 수정 25분·문장 고쳐 쓰기 8분·대조 검수 15분(문단당 2분). 문장 단계: 고쳐 쓰기 2회·빼기 2회·뺀 글자 처음 본문의 25% 이하(§8.7). 매일 주제 제안 `suggest.dailyTime`(`07:30` 한국)·`dailyWindowMs`(60분)·`materialDays`(3일, §15.7). 새 소식 판정에서 다른 주제 글 출처를 «지난 것»으로 보는 기간 `freshness.crossDays`(기본 7일, §14.3). 실패한 검색어는 1회 다시 시도한다(`collectCandidates`, 새 소식 작업도 같다). 시간 초과로 실패한 검색어는 다시 시도하지 않는다(검색 1회 시한 20초를 두 번 쓰면 합산 시한이 먼저 닿는다). 다시 해도 실패하면 그 검색어는 건너뛰고, 전부 실패하면 `search_unavailable`이다. 한도는 `lib/stella-research/limits.mjs` 한 곳. 제안 한도는 §15.

## 10. 원문 읽기 (새 네트워크 출구)

HTTPS 443만, 자격 증명 URL·IP 리터럴 호스트 거부. DNS 결과와 모든 리다이렉트 대상에 같은 차단(루프백·사설·링크 로컬·CGNAT·메타데이터·멀티캐스트·예약, `localhost`·`.local`·`.localhost`·`duckdns.org`)을 적용하고 **해석한 IP로 직접 연결**(DNS 재바인딩 차단). 리다이렉트 3회, 1 MiB, 10초, `text/html`·`text/plain`·`application/xhtml+xml`만, 쿠키·스크립트 없음, `Accept-Encoding: identity`, User-Agent `StarlightForge-Insight/1`. 스텔라 일반 대화에는 주지 않는다. 발행일은 페이지가 밝힌 값만 쓴다.

## 11. HTTP

| 경로 | 서버 | 누가 |
|---|---|---|
| `GET /api/portfolio/insights/public?tag=&cursor=` · `…/public/<id>` | 3212 | 누구나(`members` 글은 로그인 계정만, 아니면 401). 인증 판정 **앞**에 둔다 |
| `GET /insights/` · `/insights/<id>` | 3212 | 누구나(`noindex`) |
| `/api/chat/insights/{topics,jobs,posts,blocklist,webhook,schedule,suggestions}` 아래 | 3211 | 소유자(403) |
| `/chat/insights/` · `/chat/insights/<id>` | 3211 | 소유자 |

### 11.1 RSS·사이트맵·색인 스위치 (2026-12-14)

포트폴리오 서버(읽기 전용)가 만든다(`lib/insight-feed.mjs`, 순수). 공개 주소는 `SITE_ORIGIN`(https만, 기본 `https://starlightforge.duckdns.org`)이다.

| 경로 | 내용 |
|---|---|
| `GET /insights/rss.xml` | 최근 30편(공개 범위 `public`만). 제목·요약·주소·공개일만, 본문 전문 없음. `Cache-Control: public, max-age=600` |
| `GET /insights/sitemap.xml` | 목록과 공개 글 전부(최대 5,000), 색인 스위치가 켜져 있으면 안내 페이지 3개(`about`·`privacy`·`contact`)도. 같은 캐시 |
| `GET /robots.txt` | 스위치 꺼짐: 기존 파일과 같다(`/insights` 막음). 켬: `/insights` 허용 + `Sitemap:` 줄 |
| `/insights/`·`/insights/<id>` | `<title>`·`<meta robots>`·`<link rel=canonical>`·`description`·Open Graph·RSS `<link rel=alternate>`를 서버가 머리에 넣는다. 값은 모두 속성 이스케이프. 모르는 글·`members` 글은 canonical 없이 항상 noindex |

**색인 스위치** `insight_schedule.indexAllowed`(기본 **꺼짐**, 관리 화면 «주제» 탭 «검색 엔진 색인 허용», `PUT /schedule`의 `indexAllowed`). 꺼짐이면 `X-Robots-Tag: noindex`·`meta robots noindex`가 그대로다. 켜면 `/insights` 페이지만 `index,follow`가 되고 API(`/api/…`)는 계속 noindex·robots 차단이다. 본문은 §11.2의 서버 렌더가 완성된 HTML로 응답하므로 검색 엔진이 `/api/` 없이 본문을 읽는다. 켜기 전에 한 번 확인한다.

### 11.2 서버 렌더·안내 페이지·광고 자리 (2026-12-14, «검색 엔진이 본문까지 읽게»)

포트폴리오 서버가 공개(`public`) 글만 완성된 HTML로 응답한다(`lib/insight-pages.mjs`, 순수). 본문 렌더는 `public/shared/insight-html.js` **한 구현**을 서버와 브라우저가 함께 쓴다(브라우저의 `insight-blocks.js`는 같은 문자열을 `<template>`에 넣어 노드로 바꾸기만 한다). 파서(`insight-render.mjs`)·허용 범위·이스케이프가 같고, 출처 링크는 https만 링크로 그리며(`rel="noopener noreferrer nofollow"`) 그 밖의 주소는 글자로 둔다. 로그인 전용·없는·내려간·검토 중 글은 서버 렌더 없이 기존 정적 페이지(noindex, canonical 없음, 상태 200)다.

| 경로 | 내용 | `Cache-Control` |
|---|---|---|
| `/insights/<id>` | 제목·요약 머리 태그, 본문(`<h2>`·문단·목록·각주), 출처 목록, JSON-LD `Article`, AI 작성 안내문(기존 화면의 문구 그대로) | `public, max-age=300`, `ETag`(글 수정 시각·색인 스위치·광고 설정·서버 기동 시각), `If-None-Match`면 렌더 없이 304 |
| `/insights/` | 최근 공개 글 20편씩, `?page=N`(`rel=prev/next`, 2쪽부터 자기 canonical, 0·음수·숫자 아님은 1쪽, 끝을 넘으면 404), `?tag=`(noindex,follow) | `public, max-age=60`, 목록 해시 ETag |
| `/insights/about` · `privacy` · `contact` | 소개, 개인정보 처리방침, 문의(`SITE_CONTACT`, 없으면 «준비 중») | `public, max-age=600` |
| `/ads.txt` | `INSIGHT_ADS_TXT` 내용(글자 `\n`은 줄바꿈). 광고가 꺼져 있거나(`INSIGHT_ADS_CLIENT` 없음) 값이 없거나, 한 줄이라도 `ads.txt` 형식(`도메인, 게시자ID, DIRECT·RESELLER[, 인증ID]`, `OWNERDOMAIN=…` 같은 변수, `#` 주석)이 아니면 404 | `public, max-age=3600` |

모든 `/insights` 페이지 하단에 안내 세 링크가 있다. 브라우저 스크립트(`insights.js`)는 서버가 그린 글·안내 페이지에서는 아무것도 요청하지 않고(`data-ssr` 표지), 서버가 그린 목록에서는 로그인한 계정일 때만 API로 전체 목록(로그인 전용 글 포함)을 다시 받는다. DB 읽기는 글 1회(글+출처 2질의), 목록 1회(개수+쪽 2질의), 안내 페이지 0회다.

**환경변수**(모두 비어 있으면 지금과 같다):

| 이름 | 뜻 |
|---|---|
| `SITE_CONTACT` | 문의 페이지의 연락처(메일 주소·https 주소·글, 200자) |
| `INSIGHT_ADS_CLIENT` | `ca-pub-` + 숫자 10~20자리. 있을 때만 글 페이지 `<head>`에 애드센스 로더와 `/site/insight-ads.js`, 본문 위·아래 자리, 글 페이지 CSP 확장 |
| `INSIGHT_ADS_SLOT_TOP` · `INSIGHT_ADS_SLOT_BOTTOM` | 광고 단위 번호(숫자 6~20자리, 선택). 없으면 그 자리는 빈 표지만 둔다 |
| `INSIGHT_ADS_TXT` | `/ads.txt` 내용 |

광고를 켜면 **공개 글 페이지에만** CSP의 `script-src`·`frame-src`·`img-src`·`connect-src`에 구글 광고 출처가 더해진다(`lib/insight-ads.mjs`). 와일드카드 없이 정확한 호스트의 최소 집합이다(`script-src`는 `pagead2.googlesyndication.com` 하나, `frame-src`는 `googleads.g.doubleclick.net`·`tpc.googlesyndication.com`·`ep2.adtrafficquality.google`·`www.google.com`, `img-src`·`connect-src`는 `pagead2`·`ep1.adtrafficquality.google`(+`www.google.com`은 img)). 실제 광고로 확인하지 못한 값이다. 그 밖의 페이지(목록·안내·정적 페이지·API·관리 화면)는 서버 기본 CSP 그대로다. 관리 화면에는 광고 설정이 없다(환경변수만). **켜기 전 실측(절차)**: 광고를 켠 직후 글 페이지를 열어 브라우저 콘솔의 CSP 위반 메시지를 보고, 메시지가 이름 댄 호스트만 `GOOGLE`에 더한다. 두 가지는 실측 전까지 건드리지 않는다. (1) 애드센스가 인라인 스타일을 요구해 `style-src 'self'`와 충돌하는지(충돌하면 그 글 페이지에만 해시나 `'unsafe-inline'` 여부를 따로 정한다). (2) 서버 기본 `Referrer-Policy: no-referrer`가 광고 검증·수익에 영향을 줄 수 있는지(글 페이지에만 `strict-origin-when-cross-origin`으로 바꾸는 스위치는 아직 만들지 않았다). 광고 심사 크롤러도 `robots.txt`를 따르므로 광고를 켤 때는 색인 스위치도 켜 두는 것이 맞다.

쓰기 요청 64 KiB. 외부 커넥터 열쇠는 없다. 관리 화면에 «공개» 버튼은 없다(공개는 텔레그램 승인 한 길). 오류 응답은 `lib/error-response.mjs`.

## 12. 운영 반영 (매번 사용자 확인)

1. 브랜치 리뷰 → `starlightForge` 머지 → 기존 업데이트 경로로 배포(대화·포트폴리오 두 서버 재시작).
2. `data/insights/` 생성은 서버가 한다(0700). `blocklist.json` 초기 값 확인.
3. 관리 화면에서 «버튼 켜기»(`syncWebhook`)를 한 번 눌러 `allowed_updates`에 `callback_query`를 더한다.
4. nginx 예제의 정적 파일 예산 지도에 새 정적 경로가 들어갔으므로 운영 설정에도 반영한다.
5. 첫 글은 사용자가 주제를 주고 [승인]까지 지켜본다. 실제 모델 속도·품질을 보고 §9 상한을 조정한다.

## 13. 결정 (동결값)

D1 전체 공개+1단계 noindex+`members` 칸 · D2 니지카 [승인][보류] · D3 등록 주제+수동 «인사이트 <주제>» · D4 1단계 수동 · D5 해요체 1,200~5,000자(목표 2,500~3,500자, 2026-12-10 완화) · D6 엔진 하나·출력 둘(1단계는 엔진+인사이트) · D7 원문 읽기 허용 · D8 gemma 대조 검수 · D10 글 머리 «이 글은 별빛공방의 AI 비서 스텔라가 자료를 찾아 쓰고, 운영자가 확인한 뒤 올렸어요.» · D11 상한(§9) · D12 인라인 버튼 · D13 같은 DB·쓰기 한 곳 · D14 48시간 만료 · D15 `qwen3.8:27b` · D16 관리 화면은 대화 서버.

## 14. 2단계: 등록 주제 자동 실행

설계 `auto-topics-v1`(2026-12-10 사용자 동결, D1~D10 추천안)을 옮긴 절이다. 관리 화면에서 요일·시각(최대 3개)을 정해 두면 대화 서버 안 1분 타이머가 **하루 최대 3개 시각(슬롯)** 마다 **켜진 등록 주제 중 가장 오래 안 쓴 것 하나**를 기존 접수 함수(`submitter.submit`, `trigger:'schedule'`)로 접수한다. 이후 작업기·검사·대조 검수·니지카 [승인]은 1단계와 같다. 새 서버·launchd·외부 호출·비용은 없다.

### 14.1 설정 (`insight_schedule` 단일 행, 쓰기는 `insights-store.mjs`)

| 칸 | 뜻 | 기본 |
|---|---|---|
| `enabled` | 자동 실행 | **0(꺼짐)**. 배포만으로는 아무것도 돌지 않는다 |
| `days` | 요일 JSON(0=일 … 6=토), 1~7개 | 매일 `[0..6]` |
| `times` | `HH:MM` 한국 시각 JSON, 1~3개, 서로 90분 이상 띄움(실제로 이어지는 슬롯끼리만: 하루 안, 그리고 마지막 슬롯에서 다음 날 첫 슬롯까지는 그 다음 날도 실행 요일일 때만) | `["09:00","14:00","20:00"]` |
| `time` | (옛 칸) `times[0]`을 따라 쓴다. 옛 클라이언트가 `{enabled, days, time}`만 보내면 그 시각 하나가 슬롯이 된다 | |
| `perDay` | 하루 글 한도 1~3(§9) | 3 |
| `autoRegister` | 제안 주제 자동 등록(§15.5) | 켜짐 |
| `suggestDaily` | 매일 주제 제안(§15.7). 관리 화면 스위치로만 끈다 | 켜짐 |
| `lastSuggestSlot`·`lastSuggestOutcome` | 매일 제안의 마지막 처리 회차(ISO)·결과 코드(`made`·`none`·`rejected`·`no_room`·`no_material`·`off`·`missed`·`error`). `lastSlot`/`lastOutcome`과 같은 짝이되 따로 둔다 | 비어 있음 |
| `lastSlot` | 마지막으로 처리한 회차(ISO) | 켜는 순간(또 요일·시각을 바꾸는 순간) «직전 회차»로 채운다. 켜자마자 돌지 않게 |
| `lastOutcome`·`lastAt` | 마지막 결과 코드·시각 | `queued:<작업코드>`·`skipped_limit`·`skipped_reviews`·`skipped_leak`·`skipped_no_topic`·`skipped_news`·`missed` |

시각은 서버 `TZ`에 기대지 않고 고정 +9시간으로 계산한다(`lib/insight/schedule.mjs`, 순수). 소유자가 관리 화면에서만 바꾼다(`GET·PUT /api/chat/insights/schedule`, 보내지 않은 칸은 기존 값 유지).

**이전(마이그레이션)**: 시작할 때 한 트랜잭션 안에서 칸마다 있는지 확인해 없는 것만 ALTER로 더한다(`insight_schedule`의 `times`·`perDay`·`autoRegister`, `insight_schedule`의 `suggestDaily`·`lastSuggestSlot`·`lastSuggestOutcome`, `insight_topics`의 `source`, `insight_jobs`의 `findings`(2026-12-19, §14.3 실패 기록)). 중간에 죽으면 전부 되돌아가고 다음 시작이 다시 한다. `times`가 비어 있는 기존 행의 `days`를 매일로, `times`를 기본 3개로 바꾼다(옛 `time` 03:30·월목은 버린다: 하루 3편이 목적이라 밤 3시 반 한 번을 슬롯으로 이어 가지 않는다). 켜져 있던 설정은 `lastSlot`을 새 설정의 «직전 회차»로 채워 배포 직후 곧바로 돌지 않게 한다. 꺼져 있던 설정은 꺼진 채로 둔다. 두 번째 시작부터는 아무것도 바꾸지 않는다. 텔레그램·대화 명령으로 바꾸는 길은 없다.

### 14.2 회차와 주제 고르기

- `dueSlot({now, days, times, lastSlot, graceMs})`(옛 `time` 하나도 받는다): 지금 이전(포함) 가장 최근 회차 S(그날의 슬롯 3개 중 지금 이전 가장 늦은 것). `S ≤ lastSlot`이면 `idle`, `now − S ≤ graceMs`(`LIMITS.schedule.graceMs`, 3시간: 슬롯 간격보다 짧게 해 늦은 회차가 다음 회차와 겹치지 않게 한다)이면 `due`, 그 밖은 `missed`(lastSlot을 S로 적고 다음 회차를 기다린다, 니지카에는 알리지 않고 화면에만 남긴다). 쉬었다 깨어도 가장 최근 회차 하나만 본다.
- 주제(슬롯마다 하나, 그날 두 번째·세 번째 슬롯은 `lastUsedAt` 덕에 다른 주제가 된다): `enabled=1`을 `lastUsedAt` 오래된 순(없으면 먼저), 같으면 `id` 순으로 첫 번째. 없으면 `skipped_no_topic`. `lastUsedAt`은 접수 때 갱신되므로 실패해도 다음 회차는 다른 주제다.
- 접수: `submit({topicId, trigger:'schedule', requestKey:'schedule:<회차 ISO>'})`로 첫 시도를 접수한다. 시도마다 한 작업은 `requestKey` UNIQUE가 보장한다. 새 소식이 없으면 같은 회차에 다음 주제를 이어 시도한다(아래 «뒤따르기»).
- 접수 전에 `requestKey`가 `schedule:<회차>`인 작업이 이미 있는지 먼저 본다(접수 직후 크래시). 있으면 그 회차는 끝난 것이고 주제 고르기·접수를 다시 하지 않는다.
- 앞 슬롯이 «작업 진행 중»으로 재시도되는 동안 다음 슬롯이 오면 앞 슬롯은 따로 처리하지 않고 사라진다(가장 최근 회차만 본다). 재시도 중에는 `lastOutcome`이 `busy`이고, 유예를 넘기면 `missed_busy`(앞 작업이 길어서), 서버가 아무것도 못 본 채 지나가면 `missed`(꺼져 있었음)로 화면에 다르게 보인다.
- **뒤따르기**(2026-12-18, «새 소식이 없으면 다음 주제로»; 설계 `starlight-insight-fix` D3 «주제마다 새 작업 행», D5 «처음 포함 3개»). 매 분 틱에서 `dueSlot`이 `idle`이고 `lastOutcome`이 `queued:`로 시작하면 그 회차 S의 시도를 점검한다. 시도 키는 1번째 `schedule:<S>`, 2·3번째 `schedule:<S>:2`·`:3`(키 규칙에 맞고 UNIQUE가 시도마다 한 작업을 보장해 크래시 뒤에도 중복 접수가 없다). 순수 함수 `nextAttempt({ attempts, now, slot, graceMs, maxTries })`(`schedule.mjs`)가 판정한다:
  - 마지막 시도가 아직 진행 중 → `wait`.
  - 마지막 시도가 `failed`이고 `failure`가 `no_news`·`too_few_sources`이며, 시도 수 < `LIMITS.schedule.topicTries`(3)이고 `now − S ≤ graceMs` → `retry`: 이번 회차에 이미 시도한 `topicId`를 뺀 `pickTopic(topics, { exclude })`로 다음 주제를 골라 `schedule:<S>:<n>`으로 접수한다. 접수 거절은 첫 시도와 같다(`running`이면 `lastOutcome`을 건드리지 않고 다음 분 다시, `day`·`reviews`·`leak`·`no_topic`이면 그 결과 코드로 끝내고 알린다).
  - 마지막 시도가 보류·검토본 저장·다른 실패 → `done`(아무것도 하지 않는다, 그 작업의 기존 보고가 나간다).
  - 3번 모두 새 소식 실패, 시도할 주제가 남지 않음, 유예 지남 → `gave_up`: `lastOutcome='skipped_news'`로 적고 §14.4의 알림 한 번.
  - 하루 한도는 `failed`를 세지 않으므로 새 소식 실패 시도는 한도를 쓰지 않는다. 앞 시도가 `failed`로 끝난 뒤에만 다음을 접수해 작업 중 잠금과 부딪히지 않는다. `lastUsedAt`은 접수 때 갱신되므로 새 소식이 없던 주제는 줄 뒤로 간다. 다음 회차가 오면 `dueSlot`이 새 회차를 돌려 뒤따르기는 자연히 끝난다. 수동 작업(웹·텔레그램·대화)은 넘어가지 않는다(사람이 고른 주제). 자동 실행을 끄면 뒤따르기도 멈춘다.
- 결과와 상관없이 `lastSlot`을 적는다. 단 거절 사유가 «작업 진행 중(409)»일 때만 적지 않아 유예 안에서 다음 분에 다시 시도한다. 접수 거절은 `reason` 코드(`running`·`day`·`week`·`reviews`·`leak`·`no_topic`)로 구분한다.

### 14.3 새 소식 판정 (`lib/insight/freshness.mjs`, 순수)

작업기 `research()`가 자료 묶음을 만든 직후, 개요 앞에서. `trigger==='schedule'`이고 같은 `topicId`의 지난 글(`review`·`published`·`unpublished`)이 있을 때만 판정한다(첫 글·수동 작업은 판정하지 않는다).

- 기준 = 그 주제 최신 글의 `createdAt`(한국 날짜). 과거 URL = 그 주제 모든 지난 글의 출처(기간 제한 없음) ∪ **다른 주제 글 중 최근 `LIMITS.freshness.crossDays`일(기본 7일)** 출처(2026-12-19, 전엔 모든 주제 90일). `crossDays=90`이면 옛 동작과 같고 `0`이면 순수하게 그 주제 안에서만 본다. «같은 기사로 가까운 날 두 글»은 `crossDays` 자체와 게이트 `duplicate`(최근 90일, 주제 무관, 바꾸지 않음)가 막으므로 별도 장치를 두지 않는다. 8~90일 전 다른 주제 글과 출처가 절반 넘게 겹치면 판정은 통과하고 게이트 `duplicate`로 보류될 수 있다(이 보류가 잦으면 `checkDuplicate` 기간을 따로 묻는다).
- 새 자료 = `method==='original'`이고 정규화한 URL(소문자 호스트+경로+쿼리, `#`·끝 `/`·추적 파라미터 `utm_*`·`fbclid`·`gclid`·`dclid`·`msclkid`·`mc_cid`·`mc_eid`·`igshid`·`ref`·`ref_src`·`spm`만 제거, 남은 쿼리는 키 순으로 정렬해 `articleView.html?idxno=123` 같은 기사 번호는 보존)이 과거에 없고, 같은 정규화 URL은 한 번만 세고, `publishedAt`이 없거나 기준 날짜보다 뒤인 것.
- 통과 = 새 자료 ≥ 3 그리고 그중 발행일이 확인된 것 ≥ 1(`LIMITS.freshness`). 실패는 `failed(no_news)`, 상한에 세지 않는다. 자동 작업이면 같은 회차의 다음 주제로 이어진다(§14.2 뒤따르기, `too_few_sources`도 같은 취급).
- **실패 기록**(2026-12-19, 설계 `design-v2-topics` ①). `no_news`·`too_few_sources`로 끝난 작업은 작업 행 `findings`(JSON, `insight_jobs` 새 칸, 모델 호출 0)에 수치를 남긴다: `pages`(남은 자료 수, 원문+스니펫)·`originals`(원문 수)는 둘 다, `no_news`는 여기에 `fresh`(새 원문)·`dated`(그중 발행일 있는 것)·`since`(기준 날짜)·`excluded`·`need`(`{minNew, minDated}`)를 더한다. `excluded`는 `topic`(이 주제 지난 글 출처)·`other`(다른 주제 글 출처)·`dup`(같은 묶음 안 같은 URL)·`old`(발행일이 기준 날짜 이하)이고 한 원문은 이 순서로 처음 걸린 사유 하나로만 센다. 그래서 `fresh + excluded 합 = originals`다(스니펫은 `pages − originals`로 보인다). `no_news`는 자료 묶음도 `pack`에 남긴다(매일 제안의 재료, §15.7; 실패 작업이라 다시 쓰기 대상이 아니고 `purge()`가 30일 뒤 지운다). 관리 API는 `findings`를 내보내고 `pack`은 지금처럼 뺀다. 니지카 알림 문구는 바꾸지 않는다.
- 자동 작업의 검색어 지시에 «<기준 날짜> 이후 소식 위주» 한 줄을 더한다. 지난 글 제목·본문은 모델에 넣지 않는다. 판정을 통과해도 게이트 `duplicate`가 안전망이다.

### 14.4 화면과 알림

- 관리 «주제» 탭: 맨 위 «자동 실행» 카드(켜기·요일·시각 최대 3개·하루 한도·제안 주제 자동 등록 스위치·다음 실행 시각과 주제·마지막 결과), 아래에 **다음 차례 순** 주제 목록(마지막 사용일·최근 작업 결과·«지금 쓰기»·«고치기»·켜기/끄기). 손으로 순서를 바꾸지 않는다. «고치기»는 `direction`·`exclude`만 바꾼다(`PATCH /topics/<id>`, 한쪽만 보내면 다른 쪽은 기존 값을 유지, 저장 때 유출 검사). 이름 수정은 없다. «지우기»(`DELETE /topics/<id>`)는 목록에서만 빼며 이미 쓴 글은 그대로이고, 지운 이름은 90일 동안 다시 제안되지 않는다(제안 기록이 남는다). 작업 목록의 시작 경로 `schedule`은 «자동»으로 보인다. «자동 실행» 카드에 «매일 주제 제안» 스위치 한 줄(`suggestDaily`)과 «마지막 제안» 결과 한 줄(`제안함`이면 이름 «…»도, `제안함`·`제안할 만한 것 없음`·`비슷한 주제라 버림`·`제안 한도`·`재료 없음`·`꺼져 있음`·`놓침`·`오류`)을 둔다. `GET·PUT /api/chat/insights/schedule`에 `suggestDaily`·`lastSuggestSlot`·`lastSuggestOutcome`을 더한다(PUT은 보낸 칸만 바꾼다). 니지카 문구는 바꾸지 않는다.
- 니지카: 자동 작업과 관련된 메시지는 모두 `disable_notification: true`.

| 때 | 문구 |
|---|---|
| 승인 요청 | `자동 인사이트 승인 요청` + 1단계 형식 |
| 회차의 모든 시도가 새 소식 부족 | `이번 회차는 주제 <N>개(«<주제>», «<주제>», …)에 새 소식이 적어 쉬었어요. 다음 자동 실행: <M/D(요일) HH:MM>`(주제 이름은 40자에서 자름, 회차당 한 통, 무음). 다음 주제가 성공하면 건너뛴 주제 알림은 없다(승인 요청만) |
| 상한·검토 대기 가득 | `자동 인사이트를 이번엔 쉬었어요: <이유 한 줄>. 다음: <M/D(요일) HH:MM>` |
| 주제 금지어 | `자동 인사이트 주제 #<번호>에 공개 글에 쓸 수 없는 단어가 있어요. 관리 화면에서 고쳐 주세요.` (주제 이름·금지어는 보내지 않는다) |
| 보류·실패 | §8.3 보고 그대로, 첫 줄은 `자동 인사이트 #<코드>를 …` |

관리 화면 작업 목록의 실패 줄 아래에 `findings` 수치 한 줄: `찾은 자료 8 · 원문 6 · 새 2(날짜 있는 0) / 필요 3(1) · 제외: 이 주제 지난 글 1 · 다른 주제 1 · 오래됨 2`(`too_few_sources`는 앞의 두 수만).

시작 알림은 없다. 본문·요약·출처는 보내지 않는다. 관리 화면 «마지막 결과»의 `skipped_news`는 «새 소식이 없어 쉬었어요(주제 N개 시도)», 작업 목록에는 시도마다 행이 보인다.

### 14.5 분리와 시험

`schedule.mjs`·`freshness.mjs`·`scheduler.mjs`는 §5의 import 닫힌 집합 검사 대상이다. 스케줄러가 받는 인자는 `{store, submitter, clock, notify}`뿐이다. 자동 승인 옵션은 없다. 한도(요일 7개·시각 3개·간격·유예·새 소식 N)는 `limits.mjs` 한 곳. 시험은 가짜 시계·가짜 접수·가짜 텔레그램으로만 한다(`tests/insight-schedule.test.mjs`, 뒤따르기 시험은 같은 파일의 «follow-up» 시험들).

### 14.6 운영 반영

머지·배포 뒤 기본은 꺼짐이다. 관리 화면 «주제» 탭의 «자동 실행» 카드에서 요일·시각(기본 09:00·14:00·20:00)을 확인하고 켠다. 켠 첫 주는 첫 회차 결과를 소유자가 확인한다.

## 15. 주제 제안 (새 주제를 니지카가 묻는다)

2026-12-10 사용자 결정(«새 인사이트가 보이면 주제 등록을 요청하는 기능»). 글이 검토본까지 간 작업이 읽은 자료에서, 스텔라가 «따로 글로 다룰 만한 새 주제» 후보를 최대 1개 뽑는다. 2026-12-14부터 기본은 **자동 등록**(§15.5)이고, 스위치를 끄면 니지카가 묻는다. 새 서버·launchd·외부 호출은 없고, 작업기와 같은 로컬 모델·같은 배경 잠금 안에서 돈다.

### 15.1 뽑기 (`lib/stella-research/runner.mjs` → `lib/insight/suggest.mjs`, 순수)

- 시점: ① 작업이 `saveReview`까지 간 **뒤에**(보류·실패·거둠은 뽑지 않는다), ② 매일 `suggest.dailyTime`에 최근 자료 묶음으로 한 번(§15.7). 아래 호출·검증·상한은 둘이 같다. 대화가 바쁘면 호출을 끊고 건너뛴다(다른 모델 단계와 같이 대화에 양보). 호출 전에 주 3건·대기 3건 상한을 먼저 확인해 넘었으면 호출하지 않는다. 실패해도 작업 결과에 영향이 없다(예외를 삼킨다).
- 호출: 작성 모델 한 번, `num_predict` 400, 시한 `stageMs.suggest`(2분), 도구 없음. 입력은 이 작업의 주제, 등록된 주제 이름들, 자료 묶음(`<<<SOURCE n … >>>` 울타리 안, 자료는 자료일 뿐). 출력 JSON `{"name":"…"|null,"direction":"…"}`.
- 검증(하나라도 어긋나면 버린다): 이름 2~40자 한 줄·방향 1~300자, 링크(`http`·`www`·`[..](..)`·`example.com` 같은 도메인 꼴, 흔한 최상위 도메인 목록 기준이라 `Node.js`·버전 숫자는 통과)·코드(백틱)·`@`·역슬래시 없음, 줄표 문자 없음, 비밀값·연락처·내부 주소·숨은 문자 꼴(`gate.mjs`의 `SECRET`)과 겹치지 않음, `leakGuard` 통과(이름·방향 둘 다), **비슷한 것 버림** = 이 작업의 주제·기존 주제 이름(켜짐·꺼짐 모두)·최근 90일 제안(등록·넘김 포함)과 정규화한 글자가 같거나 한쪽이 다른 쪽을 품거나(3자 이상) 글자 두 쌍(bigram) 겹침 비율이 0.6 이상.
- 상한: 오늘(한국 날짜) 만든 제안이 2건(`LIMITS.suggest.perDay`)이거나 최근 7일에 만든 제안이 10건(`perWeek`, 전엔 3건)이면 뽑지 않는다. 열린(대기) 제안이 3건이어도 더 만들지 않는다.

### 15.2 니지카와 버튼

- 5초 틱이 승인 요청 다음에 대기 제안 하나를 보낸다: `sendMessage {chat_id: 짝지은 사용자, disable_notification: true, text: "새 주제 제안: <이름>\n<방향 한 줄>", reply_markup: [[등록 ins:r:<id>, 넘기기 ins:n:<id>]]}`. `pending → sending → sent`, `sending` 중 재시작이면 `send_failed`(자동 재전송 없음).
- **[등록]** → `insight_topics`에 켜진 주제로 추가(`name`·`direction`, 제외어 없음) = 자동 실행 대상. 같은 이름의 주제가 이미 있으면 등록하지 않고 «이미 같은 이름의 주제가 있어요»라고 답하며 제안은 넘김으로 닫는다. **[넘기기]** → 다시 제안하지 않음(`dismissed`가 비슷한 것 판정에 남는다).
- 안전 규칙은 승인 버튼과 같다: 짝지은 대화방만(`from.id === message.chat.id === 짝지은 사용자`, private, 봇 아님), `update_id > pairedAfter`, `callback_data` 정규식 `^ins:([ahrn]):[A-Za-z0-9_-]{22}$`, `message_id` 일치, 웹훅 비밀, `decisionUpdateId` UNIQUE로 멱등. 모델이 판정에 끼지 않는다.
- 만료: 7일(`LIMITS.suggest.expiresMs`). 지난 `sent` 제안은 버튼을 지우고 `expired`로 닫는다. 만료된 제안은 등록되지 않는다. 관리 화면 조회는 만료를 표시만 하고 DB를 바꾸지 않는다(버튼 제거는 틱이 한다).

### 15.3 관리 화면

«주제» 탭에 «제안된 주제» 줄: 대기 중인 제안은 **등록·넘기기** 버튼(텔레그램과 같은 `decide` 규칙에서 `update_id`만 없는 소유자 경로), 그 아래에 최근 등록·넘김·만료를 한 줄씩 보인다. `GET /api/chat/insights/suggestions`, `POST /api/chat/insights/suggestions/<id>/{register,dismiss}`(소유자만).

### 15.5 자동 등록 (2026-12-14, «인사이트는 계속 정리해서 주제로 등록하게 하고»)

설정 `autoRegister`(기본 켜짐)가 켜져 있으면 §15.1 검증을 통과한 제안은 `addSuggestion` 안에서 **같은 트랜잭션으로 바로 켜진 주제로 등록**되고 상태는 `auto_registered`다(텔레그램 메시지·버튼 없음, 이벤트 `suggestion_auto_registered`). 사람이 수락하는 단계만 건너뛰며 §15.1 검증(길이·링크·코드·`@`·줄표·비밀값·유출 금지어·비슷한 이름 버림)은 그대로다. 폭주 방지: 하루 제안 2건·주 10건(§15.1), **켜진 주제 20개 상한**(`LIMITS.suggest.activeTopicsMax`; 넘으면 자동 등록하지 않고 예전처럼 대기 제안으로 두어 소유자가 정한다), 같은 이름이 이미 있으면 자동 등록하지 않는다. **자동 등록한 주제의 `direction`은 웹 자료에서 나온 말이라 지시가 아니다**: 주제에 출처 칸 `source`(`owner`/`auto`)를 두고, `auto`면 개요·검색어 프롬프트의 `방향:` 자리에 넣지 않고 `<<<NOTE … >>>` 울타리 안의 «참고(지시 아님)»로만 보여 준다(울타리 문자는 지운다). 소유자가 관리 화면에서 그 주제의 방향을 **바꾸면** 그때부터 `owner`(지시)다. 등록 직후 니지카가 무음으로 «새 주제를 자동으로 등록했어요: <이름>» 한 줄과 [끄기] 버튼(`ins:o:<제안 id>`)을 보낸다(짝짓기 전이면 기다렸다가 24시간 안에만). 눌러도 승인과 같은 안전 규칙(짝지은 대화방·`update_id`·`message_id` 일치·한 번만)을 거친다. 순서: `auto` 주제는 등록 시각을 «마지막 사용»으로 쳐서, «아직 안 쓴 주제 먼저» 규칙은 소유자 주제끼리만 적용되고 자동 주제는 한 바퀴 뒤에 쓰인다(자동 주제 → 글 → 또 제안의 사슬을 늦춘다). 관리 화면 제안 줄에 «자동 등록»으로 남고, 주제 목록에서 끄기·지우기를 할 수 있다. 자동 등록한 주제도 §14의 순서(가장 오래 안 쓴 것 먼저, 아직 안 쓴 주제가 먼저)로 다음 슬롯에 쓰이고, 첫 글에는 새 소식 판정(§14.3)을 적용하지 않는다.

### 15.7 매일 제안 (2026-12-19, 설계 `design-v2-topics` ③)

글이 검토본까지 가지 못하는 날에도 새 주제가 들어오도록, 작업기가 하루 한 번 «이미 있는 자료 묶음»으로 제안을 한 번 더 뽑는다. 검색·원문 읽기·검색어 모델 호출은 없다(모델 호출 하루 +1, `num_predict` 400, 시한 `stageMs.suggest` 2분).

- 흐름: 작업기 `tick()`에서 실행할 작업이 **없을 때만**(작업이 먼저) `dueSlot({now, days: 매일, times: [dailyTime], lastSlot: lastSuggestSlot, graceMs: dailyWindowMs})`(`schedule.mjs` 재사용, 새 순수 함수 없음)를 본다. `idle`이면 아무것도 안 한다. `missed`(창 60분을 넘김)이면 `lastSuggestSlot`을 적고 결과 `missed`(스위치가 꺼져 있으면 `off`). `due`이면 배경 잠금(`lock.tryAcquire('insight')`)을 잡고 아래를 순서대로 한다. 잠금이 없거나 대화 중이면 기록 없이 다음 분에 다시(창 안에서만).
  1. `suggestDaily` 꺼짐 → `off`.
  2. `suggestionRoom()`이 아님(하루 2·주 10·대기 3 상한) → `no_room`. 모델 호출 없음.
  3. 재료 = 최근 `materialDays`(3)일 안에 자료 묶음(`pack`)이 남아 있고 진행 중이 아닌 작업 중 가장 최근 것 하나(`latestPackJob`; 저장·보류·공개·실패 중 `no_news`처럼 묶음이 남은 것. 소유자가 **거둔** 작업은 뺀다). 없으면 `no_material`.
  4. 기존 제안 본체를 그대로 쓴다: `suggestMessages` → `parseSuggestion` → `checkSuggestion`(§15.1 검증) → `addSuggestion`(자동 등록·켜진 주제 20개 상한은 §15.5 그대로). 모델이 null이면 `none`, 검증에 걸리면 `rejected`, 넣는 순간 상한이면 `no_room`, 만들면 `made`. 대화가 끼어 호출이 끊기면 기록하지 않고 다음 분에 다시. 그 밖의 오류는 `error`로 적고 그날은 끝(러너는 멈추지 않는다).
- 기록: `insight_schedule.lastSuggestSlot`·`lastSuggestOutcome`, 이벤트 `suggest_daily`(detail = 결과 코드).
- 시각: 한국 07:30(회차 09:00·14:00·20:00 및 뉴스 06:00 실행과 겹치지 않는다). 켜거나 배포한 시각이 창 밖이면 그날 회차는 `missed`로 한 번 적고 넘어간다.
- 끄기: 관리 화면 «매일 주제 제안»(`suggestDaily`), 재시작 불필요. 생긴 주제를 막으려면 «제안 주제 자동 등록»을 끈다(그러면 대기 제안).
- 기존 «검토본 저장 뒤 제안»(①)은 그대로 둔다. 하루 2·주 10·대기 3 상한이 둘을 함께 묶는다.
- 주입은 그대로 `{upstream, search, fetchSource, store, clock, isBusy, lock, notify}`(`search`·`fetchSource`는 쓰지 않는다). 작업기가 `insight/schedule.mjs`를 import하게 되며 둘 다 §5 닫힌 집합 안이다.

### 15.6 분리와 시험

작성 지시(`suggestMessages`)는 `INSIGHT_ROLE`+`STELLA_VOICE`만 쓴다. 새 파일 `lib/insight/suggest.mjs`는 §5 import 닫힌 집합 검사 대상이다. 시험은 가짜 모델·가짜 텔레그램으로만 한다(`tests/insight-suggest.test.mjs`). 매일 제안(§15.7)은 가짜 시계·가짜 모델·실제 임시 스토어로 `tests/insight-daily-suggest.test.mjs`에서 시험한다(시각 전후·작업 우선·대화 양보·창 지남·꺼짐·상한·재료 없음·`no_news` 묶음·비슷한 이름·자동 등록·API·마이그레이션). 작업기 주입 8개와 import 닫힌 집합은 `tests/insight-separation.test.mjs`.

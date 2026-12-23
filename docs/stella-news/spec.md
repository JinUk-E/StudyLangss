# 스텔라 소식 명세 (자동 소식)

> 설계 동결 2026-12-10 (별빛공방 소식, ChatGPT 대신 스텔라 로컬 모델로 v1, D1~D14 추천안 + 내장 주제 개정). 이 문서는 구현의 기준이다.

## 1. 한 줄 요약

대화 서버 안 1분 타이머가 매일 06:00(한국 시간)부터 **켜진 소식 주제를 하나씩** 꺼내, 스텔라 조사 엔진(검색·원문 읽기·자료 묶음)으로 자료를 모으고 로컬 모델이 «지난 리포트 이후 새 소식»만 짧게 정리해 기존 `news_reports`에 `origin='stella'`로 저장한다. 승인 단계는 없고 소유자 전용이다. 저장되면 기존 소식 화면과 니지카 텔레그램 알림이 그대로 동작한다. 새 소식이 없으면 `news_runs`에 기록만 남기고 알리지 않는다.

## 2. 대상 주제

- 등록 주제(`news_topics`)와 내장 주제 `jpop`·`twins`·`milan`이 대상이다. `jobs`(주간 채용)는 제외이며 켤 수 없다.
- 내장 주제는 코드 상수라 검색어·출처 칸이 없었다. **택한 방식: 기본값을 `NEWS_TOPICS` 상수에 `query`·`sourceUrls`로 둔다.** 화면 편집은 하지 않는다(KISS). 바꾸려면 코드 상수를 고친다. 등록 주제는 기존대로 화면에서 고친다.

| 내장 주제 | 기본 검색 문장(`query`) |
|---|---|
| `jpop` | 한국 내한·일본 공연 소식과 예매 일정. 결속밴드(結束バンド), 녹황색사회(緑黄色社会), Aimer(에이머), YOASOBI(요아소비), LiSA(리사) 위주 |
| `twins` | LG 트윈스 구단 소식(경기 결과·이적·부상·일정) |
| `milan` | AC 밀란 구단 소식(경기·이적·부상) |

- 내장 주제의 공식 출처 `sourceUrls`는 기본 비어 있다(검색만 쓴다).

## 3. 설정 (소유자, 소식 화면에서만)

| 표 | 칸 | 뜻 · 기본 |
|---|---|---|
| `news_auto_settings` (단일 행) | `enabled`, `time` | 전체 스위치 **기본 0(꺼짐)**, 시각 `06:00` KST. 배포만으로는 아무것도 돌지 않는다 |
| `news_auto` (주제별) | `topicId` PK, `enabled`, `days`(JSON 0~6) | 주제별 켜기·요일. 기본 매일 |

- 시작 때 한 번 심는다: 등록 주제는 `autoCollect` 값, `jpop`·`twins`·`milan`은 켜짐(전체 스위치가 문), `jobs`는 꺼짐 고정. 이후 주제 폼의 «자동 소식 받기»는 `news_auto`를 쓰고 `autoCollect`도 같은 값으로 맞춘다.
- 주제별 시각은 없다(전체 시각 하나, 주제별 요일만). 차례는 화면 순서(내장 → 등록순).

## 4. 회차와 실행 기록

- 회차 판정은 `lib/insight/schedule.mjs`의 `dueSlot`을 그대로 쓴다. 유예 4시간(06:00 → 10:00). 넘기면 `missed` 한 줄만 남기고 몰아서 하지 않는다.
- `news_runs`: `id, topicId, slot(ISO | manual:ISO), state(running·done·no_news·failed·missed·skipped), reason, reportId, fresh, startedAt, finishedAt, attempts`, `UNIQUE(topicId, slot)`. 30일 지나면 지운다.
- 한 번도 안 돈 주제는 «놓침»을 기록하지 않는다(켠 직후 어제 회차가 놓침으로 찍히는 것을 막는다).
- 서버 재시작으로 `running`이 남으면 시작 때 `failed(interrupted)`로 바꾼다. 중단(`interrupted`·`busy`)으로 끝난 회차는 유예 안에서 **한 번만** 다시 돈다(`attempts<2`).
- 기준일 = 그 주제 최신 리포트의 `reportDate`(어느 `origin`이든), 없으면 «오늘 −7일». 지난 URL = 최근 60일 리포트 `sources[].url`. 모델에는 최근 리포트 **제목 5개**만 준다.

## 5. 한 주제의 실행

1. 검색어: qwen이 주제 이름·받고 싶은 소식·기준일로 3~4개. 검색어마다 `leakGuard.check`, 전부 걸리면 `skipped(leak)`.
2. 자료: 공식 출처(`sourceUrls`, 최대 2쪽)를 먼저 읽고, 검색 후보 원문을 이어 읽는다(원문 6쪽 상한). 검색이 빠르게 실패한 검색어는 1회 다시 시도하고 시간 초과로 실패한 검색어는 다시 시도하지 않는다(`collectCandidates`, 인사이트와 같다). 발췌(`snippet`)는 묶음에 넣지 않는다. 읽기 실패·본문이 너무 짧은 쪽(YouTube 등)은 건너뛴다.
3. 거르기(코드): 지난 URL 제외, 발행일이 기준일보다 이른 쪽 제외. 공식 출처 쪽은 목록 페이지라 매번 같은 주소이므로 지난 URL 제외에서 뺀다. 남은 원문 0개면 모델을 부르지 않고 `no_news`.
4. qwen 작성: `{status:"news"|"none", title, items:[{text, sources:[n]}]}`. 항목 1~5개, 항목당 1~3문장, «~했다» 평서.
5. 코드 검사: 출처 번호가 묶음에 있고 원문일 것, `checkFacts`(숫자·날짜가 인용 자료에 있는지, 엄격), 금지 표현·줄표·이모지·URL·HTML 금지. 걸린 항목은 뺀다. 다시 쓰기 단계는 없다.
6. gemma 대조: 항목별 `supported` 한 번. `false`이면 그 항목을 뺀다. 답을 읽지 못하면 `failed(review_unparsable)`.
7. 남은 항목 ≥1이면 `publish(..., 'stella')`, 0이면 `no_news`.

| 칸 | 값 |
|---|---|
| `deliveryId` | `<topicId>:<회차 날짜>:stella` (수동은 시작 시각 기준 `…:stella-m<HHMM>`). 날짜·`reportDate`는 회차(`slot`) 기준이며, 같은 ID의 리포트가 이미 있으면 모델을 부르기 전에 끝낸다 |
| `title` | 모델 제목 ≤80자, 규칙에 걸리면 첫 항목 앞부분 |
| `body` | 코드가 조립: 항목마다 한 문단, 끝에 `[n]`, 마지막 줄 «한국 시간 M월 D일 아침 확인.» 본문 ≤1,500자(넘으면 뒤 항목부터 뺌) |
| `sources` | 실제 인용된 묶음 항목만(번호는 인용 순으로 다시 매김). 모델이 쓴 URL은 쓰지 않는다 |
| `reportDate` | 회차(수동은 시작 시각)의 한국 날짜 |

## 6. 인사이트와 공유·분리

- 공유: 검색·원문 읽기·자료 묶음·모델 호출 부품, 배경 잠금(`tryAcquire('news')`), 대화 우선(`isBusy`), `schedule.mjs`, `normalizeUrl`, `checkFacts`.
- 분리: 작업기·타이머·상한(`LIMITS.news`)·작업 표(`news_runs`)는 따로이며 인사이트의 하루 2·주 7 상한과 서로 세지 않는다. 작업기가 받는 인자는 고정이다: `upstream, search, fetchSource, news, clock, isBusy, lock, leakGuard`. 대화 기록·자료실·태스크·일정·인사이트 저장소 칸이 없다. `lib/stella-news/` import 닫힌 집합에 팀 자료(`team-library`·`morae-tasks` 등)와 `news-store`가 없다.
- 잠금 단위는 주제 1개. 대화 중이면 시작하지 않고, 도중에 대화가 오면 모델 요청을 끊고 `failed(busy)`.

## 7. 상한 (`LIMITS.news`)

| 항목 | 값 |
|---|---|
| 하루 실행(자동+수동, `no_news` 포함, `missed` 제외) | 16회 |
| 주제 1개 실행 | 15분 (초과 `failed(timeout)`) |
| 검색어 | 4개, 검색어당 결과 8 |
| 원문 | 6쪽(공식 출처는 먼저 읽되 최대 2쪽, 나머지는 검색 기사), 쪽당 2,600자, 묶음 16,000자. 예산으로 비게 된 쪽은 묶음에서 뺀다 |
| 리포트 | 주제·회차당 1건, 항목 1~5개, 본문 ≤1,500자, 제목 ≤80자 |
| 유예 | 4시간 |
| 같은 회차 재시도 | `interrupted`·`busy`일 때만 1회 |

## 8. 화면·API·알림

- 소식 화면 머리 버튼 «ChatGPT 연결» → **«자동 소식»** 대화상자: 전체 스위치·시각, 주제 표(켜짐·요일·마지막 확인·다음 확인·**지금 확인**). 이 대화상자 아래에 옛 «ChatGPT 연결 해제»로 가는 작은 버튼을 둔다(연결 해제는 기존 대화상자 그대로).
- API(소유자, `/api/chat/news` 403 검사 안): `GET·PUT /api/chat/news/auto`, `PUT /api/chat/news/auto/<topicId>`, `POST /api/chat/news/auto/<topicId>/run`, `GET /api/chat/news/runs?topic=`.
- «지금 확인»: 회차 `manual:<ISO>`로 같은 길을 타며 하루 상한에 센다. 대화 중이거나 다른 배경 작업 중이면 거절한다.
- 니지카(2026-12-23): 저장 알림(`news:<reportId>`)과 3회 연속 실패 한 줄(`news-streak:<topicId>:<KST 날짜>`)은 즉시 보내지 않고 니지카 «생활 브리핑 아침편»의 «밤사이 소식» 절(`새 소식`)에 한 줄로 묶어 보낸다(`brief_digest`, 같은 키는 한 번만). 묶음 줄의 소식 제목은 80자로 줄인다(넘으면 끝에 `…`). 쌓기가 예외로 실패하면 기록은 `queued`로 남아 5초 뒤 다시 시도한다(쌓은 뒤에 선점한다). 저장 알림 기록(`news_telegram_notifications`)은 쌓은 뒤 `sent`로 닫는다. **07:00 KST 전에 보내는 소식 알림만 무음**(`disable_notification`) 규칙은 묶음을 끈 경우(코드 상수 `MORNING_DIGEST=false`(`lib/telegram-agent.mjs`) 또는 브리핑 DB 없음)의 즉시 경로에만 남는다.
- (옛 규칙, 묶음이 꺼진 경우에만 적용) 저장 알림은 즉시 보낸다. **07:00 KST 전에 보내는 소식 알림만 무음**(`disable_notification`). `no_news`·`missed`·실패는 알리지 않는다. 같은 주제가 3회 연속 `failed`면 한 줄만 보낸다.

## 9. ChatGPT 경로

수신 통로(`/api/chat/bridge/mcp`, `news-oauth.mjs`, `news-mcp.mjs`)는 **중단 표시만** 하고 코드는 남긴다(한 달 뒤 정리, D2). 사용자가 Codex 앱 예약을 끄고 «모든 소식 연결 해제»를 한 번 누른다. 기존 리포트·주제·알림 기록은 그대로다.

내장 주제에 `query`·`sourceUrls`·`autoCollect` 칸이 생겼으므로 `list_news_topics`(`news.topics()`) 응답의 내장 주제 항목도 그 칸을 더 싣는다. 기존 칸은 그대로다. 같은 칸이 등록 주제에는 이미 있었다.

## 10. 하지 않는 것

승인 단계, 공개 게시판·인사이트로 보내기, 주제별 시각, 놓친 회차 따라잡기, 한 회차 여러 리포트, `jobs` 자동 수집, 텔레그램·대화 명령으로 자동 소식 제어, 단계별 재개, 다시 쓰기 단계, 기존 리포트 수정, 새 launchd·포트·유료 모델·비밀값.

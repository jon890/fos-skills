# 지식 후보 점검과 거두기 기술 설계

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 사람 경로의 `orch request done`, `fail` 이 `--knowledge <후보 id>` 나 `--no-knowledge <이유>` 를 받는다. 요청 잠금 안에서 worker 후보를 찾고, 셋 다 없으면 기록을 바꾸지 않고 `REQUEST-KNOWLEDGE-REQUIRED` 와 종료 코드 4 로 끝낸다. 거절과 지식 묶음 요청은 이 검사를 거치지 않는다 |
| REQ2 | 닫을 때 지식 후보 절을 만들어 요청 기록에 고정하고, 결과 요약 끝과 답 알림 글에 같은 절을 붙인다. 후보 줄은 worker 후보와 코디네이터가 고른 후보를 합치고 id 로 한 번만 쓴다 |
| REQ3 | 자동 완료 경로 셋(옛 요청의 머지 뒤 마무리, 루프의 완료 다시 보내기, 연동 요청의 머지 뒤 마무리)은 자동 모드로 닫는다. 검사로 막지 않고, worker 후보가 없으면 절에 `지식 후보 기록 없음` 을 쓴다 |
| REQ4 | 세션 마무리 보고에 `지식 점검` 묶음을 더한다. 이 묶음의 읽기 실패는 종료 코드에 넣지 않는다. 보드의 `세션 끝내기` 요청문에 보고 전 대화 점검 단계를 더한다 |
| REQ5 | 새 압축 직전 훅이 압축 전 대화 기록 파일 위치를 orch 상태 폴더에 남긴다. 압축 직후 복원 목록에 `지식 점검` 절을 더해 그 위치와 점검 안내를 보인다 |
| REQ6 | `from-workers/knowledge/` 아래 파일을 내용 지문과 함께 옮김 기록에 대조한다. 옮기지 않은 파일은 REQ4, REQ5 의 점검에 보이고, 새 명령 `orch knowledge moved` 가 옮김을 기록한다. 정리 명령은 옮기지 않은 파일이 있는 동안 이 폴더를 옮기지 않는다 |
| REQ7 | 구현 뒤 코디네이터가 실제 세션에서 압축과 세션 마무리를 거쳐 후보가 남는지 실측하고, 결과는 docs-consolidate 단계에서 검증 문서에 반영한다 |

## 책임과 경계

아래 새 모듈을 두고, 나머지는 기존 소유 모듈에 한 칸씩 더한다.

| 모듈 | 맡는 일 |
| --- | --- |
| 새 `scripts/core/knowledge-harvest.ts` | 파일을 열지 않는 순수 함수다. 지식 후보 절의 줄 꼴(`주제: 사실 (id)`, 보류의 `(출처 없음)`), 요청에 붙은 worker 후보 고르기, 오늘 후보 고르기, 날짜 붙인 출처 꼴 예, 지식 묶음 요청 판정을 둔다 |
| 새 `scripts/lib/records/knowledge-read.ts` | 후보 폴더 읽기(`scan`, `knowledgeDir`)를 `lib/records/knowledge.ts` 에서 옮겨 온다. `core/knowledge.ts` 와 `lib/paths.ts` 만 부른다. `lib/records/knowledge.ts` 는 이 두 함수를 다시 내보내 기존 호출자를 바꾸지 않는다 |
| 새 `scripts/lib/records/knowledge-harvest.ts` | 후보 폴더와 보드, `from-workers/knowledge/`, 옮김 기록 파일을 읽고 위 순수 함수에 넘긴다. 옮김 기록 쓰기와 압축 기록 읽기, 쓰기를 맡는다 |
| [요청 기록](../../../../skills/orch/scripts/lib/coordinator/requests.ts) | 닫기 잠금 안에서 지식 검사, 절 만들기, 기록 고정을 한다. 사람 경로인지 자동 경로인지는 호출하는 쪽이 넘긴다. 받는 메인에게 가는 요청 글의 "끝낼 때" 줄에 새 옵션을 더한다 |
| [요청 명령](../../../../skills/orch/scripts/request/orch-request.ts) | 새 옵션 두 개를 읽고 사람 경로로 넘긴다. 새 거절 코드를 줄과 JSON 으로 낸다 |
| [머지 뒤 마무리](../../../../skills/orch/scripts/queue/finish-pr.ts), [루프의 요청 단계](../../../../skills/orch/scripts/loop/steps/requests.ts) | 자동 경로로 닫는다고 넘긴다. 마무리가 직접 완료를 안내하는 힌트 줄에 새 옵션을 더한다. 다른 동작은 바꾸지 않는다 |
| [세션 마무리 보고](../../../../skills/orch/scripts/session/report.ts), [세션 마무리 명령](../../../../skills/orch/scripts/session/session-wrapup.ts) | `지식 점검` 묶음을 더하고, 이 묶음을 종료 코드 계산에서 뺀다 |
| [보드 단축키 요청문](../../../../extensions/work-board/hooks/register.js) | `WRAPUP_PROMPT` 에 대화 점검 단계를 더한다 |
| [압축 직후 복원 목록](../../../../skills/orch/hooks/compact-board-context.ts)과 새 `hooks/compact-transcript-mark.ts` | 직후 목록에 절을 더하고, 직전 훅이 기록 파일 위치를 남긴다 |
| [지식 후보 명령](../../../../skills/orch/scripts/knowledge/knowledge-candidates.ts), [명령 표](../../../../skills/orch/scripts/lib/commands.ts) | 새 동사 `moved` 와 `harvest` 를 받고 명령 표의 knowledge 묶음에 등록한다 |
| [from-workers 정리 판정](../../../../skills/orch/scripts/lib/cleanup/folder-retention.ts) | 지식 모듈을 부르지 않는다. 판정 인자(host)에 지킬 이름 목록을 받아 그 이름을 남긴다. 부르는 쪽(정기 정리와 `orch cleanup handoff`)이 옮기지 않은 파일이 있으면 `knowledge` 를 넘긴다 |

의존 방향은 요청, 보고, 훅, 정리 호출자가 `lib/records/knowledge-harvest.ts` 를 부르는 한 방향이다. 순환은 모듈 단위로 생긴다. `lib/records/knowledge.ts` 는 묶음 보내기 때문에 `request/orch-request.ts` 와 `lib/coordinator/requests.ts` 를 import 하고, 요청 명령은 정리 모듈(`lib/cleanup/legacy-handoff.ts`, `folder-retention.ts`)까지 이른다. 그래서 아래를 지킨다. 정적 import 순환 테스트(`tests/structure/core-boundary.spec.ts`)가 type import 까지 센다.

- `lib/records/knowledge-harvest.ts` 와 `lib/records/knowledge-read.ts` 는 `lib/records/knowledge.ts`, `request/`, `lib/coordinator/requests.ts`, `lib/cleanup/` 을 import 하지 않는다.
- 지식 묶음 요청 판정과 전송 ID 만들기는 순수 모듈 `core/knowledge-harvest.ts` 에 둔다. 묶음 보내기도 같은 함수로 전송 ID 를 만든다.
- `folder-retention.ts` 는 지식 모듈을 import 하지 않고 지킬 이름을 인자로 받는다.

후보를 적는 길은 지금의 `orch knowledge add` 하나다(스펙 DECISION2). 이 기능은 후보 파일을 만들거나 고치지 않는다.

## 인터페이스와 데이터

### 요청 닫기

사람 경로의 명령은 아래와 같다. 두 옵션은 함께 주지 않는다(종료 코드 2).

```text
orch request done <n> [기존 옵션] [--knowledge <후보 id>[,<후보 id>...] | --no-knowledge <이유>]
orch request fail <n> --reason <이유> [기존 옵션] [--knowledge ... | --no-knowledge <이유>]
```

닫는 길은 넷이고, 둘이 서로 다른 함수로 들어간다.

| 경로 | 부르는 곳 | 닫는 함수 | 모드 |
| --- | --- | --- | --- |
| 사람의 `done`, `fail` | `request/orch-request.ts` 의 `answer` | `answerRequest` 에서 `answerLocked` | 사람 |
| 옛 요청의 머지 뒤 마무리 | `queue/finish-pr.ts` 의 `completeRequest`(`answerRequest` 호출) | `answerLocked` | 자동 |
| 루프의 완료 다시 보내기(옛 요청만) | `loop/steps/requests.ts` | `answerLocked` | 자동 |
| 연동 요청의 머지 뒤 마무리 | `queue/finish-pr.ts` 의 `finishDeliveryRequest` | `answerDelivery` 를 바로 부른다 | 자동 |

완료 인자에 `knowledge` 를 더한다. 값은 `{ mode: 'person', ids, none }` 이나 `{ mode: 'auto' }` 다. `answerRequest` 의 `done`, `fail` 과 `answerDelivery` 는 이 값을 기본값 없이 받는다. 절을 만들고 기록에 고정하는 일은 두 닫는 함수가 함께 부르는 함수 하나(`closingKnowledge`)가 맡는다. `finishDeliveryRequest` 는 `closeBoard()` 뒤, `answerDelivery` 앞에서 자동 모드로 이 함수를 부른다. 새로 생기는 닫기 경로가 검사를 모르고 건너뛰지 않게 하려는 것이다.

닫기 잠금 안의 순서는 아래와 같다. 기존 검사(없는 번호, 끝난 요청, 범위 버전, 결과 확인, 남은 일)를 먼저 하고 지식 검사를 맨 끝에 둔다. 그래서 종료 코드 4 는 지식 점검만 빠졌다는 뜻이다.

1. 지식 묶음 요청이면 지식 처리를 하지 않는다. 판정은 전송 ID 가 `^knowledge-\d{4}-\d{2}-\d{2}-(\d+|chat)$` 꼴인지다. 채팅 승인 묶음은 버전 자리가 `chat` 이다(`lib/records/knowledge-due.ts`). 스펙 DECISION14 가 이 요청을 지금처럼 닫게 정했고, 결과 요약은 받는 쪽이 후보별 회신 줄로 쓰는 자리라 다른 절을 섞지 않는다.
2. worker 후보를 고른다. 요청 기록의 받는 쪽 보드 항목(`board.to`)의 worker 줄마다 워크트리 이름과 일한 기간을 얻는다. 기간은 `at` 과 `endedAt`(없으면 지금)의 ISO 시각을 이 머신의 달력 날짜(`localDate`)로 바꾼 두 날짜 사이다. 사실 줄의 적은 날도 같은 함수가 만든 날짜라 같은 기준으로 비교한다. 후보 파일의 사실 줄 가운데 `적은 곳: worker <워크트리 이름>` 이고 적은 날이 그 기간 안인 줄을 고른다. 같은 날 같은 워크트리 이름을 다른 일에 다시 쓰면 날짜만으로는 나눌 수 없다. 워크트리 이름은 브랜치에서 오므로 드문 경우로 두고 받아들인다. 뺀 후보는 빼고, 후보마다 그 worker 가 적은 마지막 사실 줄을 쓴다. 보드를 읽지 못하면 worker 후보가 없는 것으로 본다.
3. 사람 경로에서 `--knowledge` 의 id 가 없거나 뺀 후보면 `REQUEST-KNOWLEDGE-UNKNOWN <id>` 와 종료 코드 2 로 끝낸다. 지금 `answer` 는 결과 코드 2 를 `REQUEST-USAGE` 로 바꾸므로, 이 코드는 바꾸지 않고 그대로 내게 그 분기를 고친다. 코디네이터가 고른 후보는 마지막 사실 줄을 쓴다.
4. 사람 경로에서 worker 후보, `--knowledge`, `--no-knowledge` 가 모두 없으면 기록과 보드를 바꾸지 않고 끝낸다.
5. 절을 만든다. 후보 줄이 있으면 후보 줄만 쓰고, 없으면 사람 경로는 `지식 후보 없음: <이유>`, 자동 경로는 `지식 후보 기록 없음` 한 줄이다. 후보 줄이 있는데 `--no-knowledge` 도 받았으면 이유는 쓰지 않고 경고 줄 하나를 낸다.

| 출력 | 종료 코드 | 뜻 |
| --- | --- | --- |
| `REQUEST-KNOWLEDGE-REQUIRED R<n>` 와 고치는 방법 줄 | 4 | 지식 점검이 빠져 닫지 않았다. 고치는 방법 줄은 `--knowledge <후보 id>` 나 `--no-knowledge "<이유>"` 를 붙여 다시 부르라고 알린다 |
| `REQUEST-KNOWLEDGE-UNKNOWN R<n> <id>` | 2 | 준 후보 id 가 없거나 뺀 후보다 |

`--json` 이면 같은 코드를 `{ code, reason, id }` 로 내고 종료 코드는 위와 같다. 지금 종료 코드 4 는 요청 명령에서 쓰지 않는다. `AnswerResult` 의 코드 타입과 `RequestFailure` 의 상태 타입을 4 까지 넓힌다.

### 절의 자리와 고정

절은 요청 기록의 선택 칸 `knowledge` 에 닫을 때 한 번 고정한다(스펙 DECISION16). 칸은 [`request.schema.ts`](../../../../skills/orch/scripts/lib/coordinator/request.schema.ts) 가 정의한다. 결과 객체의 칸은 늘리지 않는다(스펙 DECISION5). 보이는 자리는 셋이다.

| 자리 | 꼴 |
| --- | --- |
| 결과 요약(`result.summary`) | 기존 요약 뒤에 빈 줄, `지식 후보:` 줄, 절의 줄마다 `- ` 를 붙인다. 요약이 없으면 절만이다 |
| 결과가 없는 닫기 | 결과 파일 없이 닫는 옛 요청과 결과 없는 실패는 기록된 PR 근거에서 결과를 만들고(`resultFromEvidence`), 요약에 절을 쓴다. PR 근거가 하나도 없으면 배포는 `not_required` 가 아니라 `unknown` 으로 쓴다. orch 밖에서 머지한 일에 배포가 필요 없었다고 적지 않으려는 것이다. 그래서 보낸 쪽은 늘 `get` 응답의 `result.summary` 에서 읽는다 |
| 답 알림 글 | 닫힌 상태(`done`, `failed`)의 답에만 상태 줄 뒤에 같은 절을 붙인다. 쌓였다 늦게 보내는 답(`flushReply`)도 그 답의 상태로 정해, 늦게 보내는 받음 답에는 붙지 않는다 |

닫힌 요청은 다시 닫을 수 없어(`REQUEST-CLOSED`) 고정한 절이 바뀌는 길은 없다. 응답 버전은 닫기가 이미 올리므로 따로 올리지 않는다.

### 세션 마무리의 지식 점검 묶음

`REPORT_TITLES` 끝에 `지식 점검` 을 더한다. 항목은 아래 차례다.

```text
[지식 점검]
- 오늘 적힌 지식 후보 2건
- <주제> [<상태 칸>] (<후보 id>)
- 옮기지 않은 지식 파일: <절대경로>
- 출처 꼴 예: 실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD
- 대화에서 적지 않은 지식이 있으면 orch knowledge add --criteria-checked 로 적는다
```

후보가 없으면 첫 줄이 `오늘 적힌 지식 후보 없음` 이다. "오늘" 은 밤사이 기록과 같은 06시 경계(`nightDate`)의 날짜다(스펙 DECISION11). 사실 줄의 적은 날은 날짜만 있어, 그 날짜와 지금의 달력 날짜 가운데 하나와 같은 줄이 있는 후보를 센다. 00시부터 06시 사이에 적힌 줄은 전날과 오늘 양쪽에서 셀 수 있다. 같은 지식을 두 번 적지 않게 하려는 목록이라 더 세는 쪽을 고른다. 상태와 적은 쪽은 가리지 않는다.

이 묶음은 읽기에 실패해도 `확인 실패: <이유>` 항목만 내고 `failed` 를 세우지 않는다. 그래서 마무리의 종료 코드와 루프 상태는 바뀌지 않는다. 지금은 보고 묶음의 확인 실패가 종료 코드 1 이라, 이 묶음만 예외라고 세션 마무리 명령의 머리 주석과 세션 마무리 설계에 적는다. 옮김 기록을 읽지 못하면 `옮기지 않은 지식 파일: 확인 실패: <이유>` 한 줄만 내고, 이 줄도 종료 코드를 바꾸지 않는다.

보드의 `세션 끝내기` 요청문(`WRAPUP_PROMPT`)의 보고 단계 앞에 "보고 전에 이 대화에서 적지 않은 지식이 있는지 점검해 `orch knowledge add --criteria-checked` 로 적거나, 적을 것이 없다고 보고에 적어 줘" 단계를 더한다.

### 압축 직전 기록과 직후 안내

`hooks.json` 에 `PreCompact` 훅을 더한다. 훅 입력과 그 순간의 대화 기록 크기를 세션마다 파일 하나에 쓴다. 위치와 칸은 [`compact-mark.schema.ts`](../../../../skills/orch/scripts/lib/records/compact-mark.schema.ts) 가 정의한다. 쓸 수 있는 세션 id 를 제한한 것은 경로 밖에 쓰지 않게 하려는 것이다. Orca 조회 없이 파일만 쓰고, Orca 터미널 handle 이 없는 세션에서는 아무것도 하지 않는다. 쓸 때 7일 지난 기록을 함께 지운다. 실패해도 압축을 막지 않게 늘 0 으로 끝낸다.

압축 직후 복원 목록(`--collect` 자식)에 `지식 점검` 절을 더한다. 받는 세션은 지금 목록을 받는 코디네이터 세션 그대로다(스펙 DECISION12). 자식은 훅 입력을 받지 않으므로, 부모가 훅 입력의 `session_id` 와 `transcript_path` 를 자식에게 인자로 넘긴다. 지금 `collect` 는 보드 항목이 깨졌거나 절이 하나도 없으면 빈 글을 돌려준다. 코디네이터 Run 이 확인되면 이 절은 늘 나오도록, 보드 절만 빼고 지식 절은 남기게 그 조기 반환을 바꾼다.

```text
지식 점검
- 압축 전 대화에서 적지 않은 지식을 점검한다. 적을 것은 orch knowledge add --criteria-checked 로 적는다
- 압축 전 대화 기록: <파일 경로> (압축 때 <N> 바이트까지)
- 출처 꼴 예: 실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD
- 옮기지 않은 지식 파일: <절대경로>
```

압축 직후 훅은 같은 `session_id` 의 기록을 읽는다. 기록이 없으면 직후 훅 입력의 `transcript_path` 를 쓰고 크기는 적지 않는다. Claude Code 는 압축 뒤에도 같은 세션 파일을 이어 쓰지만, 직전 크기를 남겨야 압축 전 부분이 어디까지인지 알 수 있다. Codex 코디네이터는 지금도 압축 직후 목록을 받지 않아 범위 밖이다.

### 지식 파일 거두기

| 항목 | 꼴 |
| --- | --- |
| 보는 자리 | `<orch 루트>/from-workers/knowledge/` 아래 모든 일반 파일. 하위 폴더도 본다. 점으로 시작하는 파일과 심볼릭 링크는 뺀다 |
| 옮김 기록 | 파일마다 옮긴 결과와 내용 지문을 적는다. [`knowledge-harvest.schema.ts`](../../../../skills/orch/scripts/lib/records/knowledge-harvest.schema.ts) 가 정의한다 |
| 옮기지 않은 파일 | 기록이 없거나 기록의 `sha256` 이 지금 내용과 다른 파일이다. 내용이 바뀌면 다시 보인다 |
| 표시 명령 | `orch knowledge moved --file <경로> (--id <후보 id>[,...] \| --none <이유>)`. 파일 하나 단위다(스펙 DECISION13). 지금 내용의 지문을 적고 `KNOWLEDGE-MOVED <상대경로> <지문 앞 8자>` 와 0 으로 끝낸다. 폴더 밖 파일, 없는 후보 id 는 1, 빠진 인자는 2 다 |
| 조회 명령 | `orch knowledge harvest` 가 옮기지 않은 파일을 `KNOWLEDGE-FILE <절대경로>` 줄로 낸다. 점검 묶음과 직후 안내도 같은 함수를 부른다 |

파일 자체는 읽기만 한다(스펙 DECISION6). 지금 정리 판정은 `from-workers/knowledge/` 를 이름 꼴 밖(`nonconforming`)으로 보고, 바뀌지 않은 채 기한이 지나면 휴지통으로 옮긴다. 그러면 거두기 전에 파일이 사라진다. 그래서 옮기지 않은 파일이 하나라도 있으면 이 폴더를 남기고, 모두 옮겼거나 기록을 읽지 못하면 지금 규칙을 그대로 따른다. 기록을 읽지 못할 때 남기는 쪽이 안전하지만, 깨진 기록 하나로 폴더가 영원히 남지 않게 읽기 실패는 정리 출력에 경고 줄로 알린다.

## 실패와 일관성

- 지식 검사와 절 고정은 기존 요청 잠금(`R<n>.json.lock`) 안에서 상태 변경과 함께 한다. 검사와 닫기 사이에 다른 닫기가 끼지 않는다. 후보 폴더는 잠그지 않고 읽는다. 닫는 순간 막 적힌 후보는 다음 절에 들어가지 못할 수 있고, 스펙 DECISION16 대로 닫은 뒤 적힌 후보는 결과에 넣지 않는다.
- 옛 요청은 답 알림을 먼저 보내고 기록을 쓴다. 절은 알림 전에 만들어 알림 글과 기록이 같은 절을 갖는다. 알림이 실패하면 지금처럼 기록을 바꾸지 않는다.
- 자동 경로에서 후보 폴더나 보드를 읽지 못하면 worker 후보가 없는 것으로 보고 `지식 후보 기록 없음` 으로 닫는다. 자동 완료를 지식 읽기 때문에 멈추지 않는다(스펙 DECISION4).
- 세션 마무리와 압축 직후 목록의 지식 절은 읽기 실패를 그 절 안의 한 줄로만 알린다. 압축 직전 훅은 쓰기에 실패해도 0 으로 끝난다.
- 옮김 기록 쓰기와 후보 적기는 같은 잠금을 쓴다. 표시 명령은 표시하는 순간의 내용으로 지문을 적어, 코디네이터가 읽은 뒤 바뀐 내용은 다음 점검에 다시 보인다.
- 배포 순서: 첫 PR 은 요청 명령에 새 제약을 더한다. 요청 기록의 새 칸은 선택 칸이라 옛 번들은 무시하고 읽는다. 결과 요약의 꼴은 그대로 문자열이라 보낸 쪽 번들의 버전과 상관없이 읽힌다.

## 검증 전략

- REQ1 은 요청 명령 테스트로 확인한다. 옛 요청과 전송 ID 요청 각각에서 점검 없는 `done`, `fail` 의 종료 코드 4, 기록과 보드가 바뀌지 않음, JSON 코드, 후보 id, 없음 이유, worker 후보만 있는 닫기, 거절과 지식 묶음 요청의 통과, 없는 id 와 뺀 id 를 본다.
- REQ2 는 같은 테스트에서 절의 꼴, 중복 제거, 뺀 후보 제외, 보류의 `(출처 없음)`, 닫은 뒤 후보 상태를 바꾸거나 후보를 더 적어도 `get` 응답이 같은지 본다. worker 후보는 다른 기간에 같은 워크트리 이름을 쓴 후보가 섞이지 않는지 본다.
- REQ3 은 자동 경로 셋을 따로 본다. 옛 요청의 머지 뒤 마무리, 루프의 완료 다시 보내기, 연동 요청의 마지막 PR 마무리(`finishDeliveryRequest`)에서 후보가 없을 때 닫히고 `지식 후보 기록 없음` 이 붙는지, worker 후보가 있으면 그 줄이 붙는지 본다. 지식 묶음 요청(숫자 버전과 `chat` 둘 다)의 요약이 바뀌지 않는지도 본다. 정적 import 순환 구조 테스트를 함께 돌린다.
- REQ4 는 보고 테스트에서 오늘 후보, 없음, 06시 경계, 읽기 실패가 종료 코드를 바꾸지 않음을 보고, 보드 요청문 테스트(`extensions/work-board/tests/pane.test.ts`)에서 점검 단계를 본다.
- REQ5 는 훅 테스트에서 직전 기록 쓰기, handle 없는 세션, 잘못된 세션 id, 기록이 없을 때의 대체 경로, 보드 항목이 없을 때도 나오는 직후 목록의 절을 본다.
- REQ6 은 명령 테스트에서 옮기지 않은 파일, 표시 뒤 사라짐, 내용이 바뀌면 다시 보임, 없음 이유 기록을 보고, 정리 판정 테스트에서 옮기지 않은 파일이 있는 폴더를 남기는지 본다.
- REQ7 은 코디네이터가 실제 세션에서 실측한다. 단위 테스트로 대신하지 않는다. 실측 절차와 결과는 [인수 검증](verification.md)에 있다.

## 다른 기능의 규칙 변경

| 바뀌는 규칙 | 고칠 문서 |
| --- | --- |
| 요청 닫기의 새 옵션, 거절 코드, 종료 코드 4, 결과 요약의 지식 절 | `orch request done --help` 와 `orch request fail --help`, [요청 응답](../../../data-schema.md#요청-응답)이 가리키는 오류 코드 주석, 요청 명령의 머리 주석 |
| 요청 기록의 새 칸 `knowledge` | [메인 코디네이터 설계](../../orch/orch-main-coordinator/design.md)의 "요청 기록" 절 |
| 세션 마무리의 종료 코드에서 지식 점검 묶음을 뺌 | [세션 마무리 설계](../../orch/coordinator-session-wrapup/design.md)의 출력 절과 세션 마무리 명령의 머리 주석 |
| 세션 마무리 출력의 새 묶음 | [세션 마무리 출력](../../../data-schema.md#세션-마무리-출력)이 가리키는 머리 주석 |
| orch 루트의 새 파일(옮김 기록, 압축 직전 기록) | [`knowledge-harvest.schema.ts`](../../../../skills/orch/scripts/lib/records/knowledge-harvest.schema.ts), [`compact-mark.schema.ts`](../../../../skills/orch/scripts/lib/records/compact-mark.schema.ts) |
| `from-workers/knowledge/` 의 보존 | `orch paths --help` 의 `from-workers` 줄과 `folder-retention.ts` 머리 주석 |
| 지식 후보를 적는 때에 요청 닫기, 세션 마무리, 압축 직후를 더함 | `orch knowledge --help` |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 지식 점검을 받는 자리 | 요청 명령의 새 옵션 `--knowledge`, `--no-knowledge` 로 받고, 결과 파일 꼴은 바꾸지 않는다 | 작성자 | 옛 요청은 결과 파일이 없어 결과 안에 둘 수 없다. 요약 글에서 절을 찾아 읽으면 꼴 검사가 글 형식에 묶인다 |
| DECISION2 | 검사의 자리 | 요청 잠금 안의 두 닫는 함수(`answerLocked`, `answerDelivery`)가 함께 부르는 함수에 두고, 부르는 쪽이 사람 경로와 자동 경로를 기본값 없이 넘긴다 | 작성자 | 자동 경로가 셋이고 그 가운데 연동 요청의 마무리는 `answerRequest` 를 거치지 않는다(`finish-pr.ts` 의 `finishDeliveryRequest`). 명령에만 두면 이 경로가 빠진다. 잠금 안이라 검사와 닫기 사이에 다른 닫기가 끼지 않는다 |
| DECISION3 | 새 종료 코드 | 지식 점검만 빠진 거절은 4, 잘못된 후보 id 는 사용 오류 2 다. 지식 검사는 다른 검사 뒤에 한다 | 작성자 | 스펙 REQ1 이 다른 실패와 구분되는 코드를 정했다. 지금 1, 2, 3 은 모두 쓰인다 |
| DECISION4 | 요청과 worker 후보의 연결 | 받는 쪽 보드 항목의 worker 줄의 워크트리 이름과 일한 기간을, 후보 사실 줄의 적은 곳과 적은 날에 대조한다 | 작성자 | 후보 파일은 이미 `worker <워크트리 이름>` 을 적고, 보드 worker 줄은 같은 이름을 갖는다. 후보 꼴을 바꾸지 않고 연결할 수 있다. 기간으로 같은 이름의 다른 일을 거른다 |
| DECISION5 | 절의 고정 자리 | 요청 기록의 새 선택 칸에 닫을 때 고정하고, 결과 요약과 답 알림에 같은 절을 쓴다. 결과가 없는 닫기는 PR 근거로 결과를 만든다 | 작성자 | 답 알림은 늦게 다시 보낼 수 있어 고정한 원본이 필요하다. 보낸 쪽이 한 자리(`result.summary`)에서 읽게 한다 |
| DECISION6 | 지식 묶음 요청 판정 | 전송 ID 꼴 `knowledge-<묶음 키>-<숫자 버전 또는 chat>` 으로 정하고, 검사와 절 붙이기를 모두 하지 않는다. 묶음 보내기도 같은 함수로 ID 를 만든다 | 작성자 | 스펙 DECISION14 가 이 요청을 지금처럼 닫게 정했다. 요약은 받는 쪽의 후보별 회신 자리라 섞지 않는다. 채팅 승인을 빠뜨리지 않게 꼴을 한 함수에 둔다 |
| DECISION7 | 세션 마무리의 지식 묶음 실패 | 실패를 항목으로만 알리고 종료 코드 계산에 넣지 않는다 | 작성자 | 스펙 REQ4 가 종료 코드와 루프 상태를 바꾸지 않게 정했다 |
| DECISION8 | 압축 전 기록 위치를 남기는 자리 | `state/compact/<session_id>.json` 에 경로와 압축 때 크기를 남기고 7일 지난 기록은 쓸 때 지운다 | 작성자 | 직후 훅은 같은 세션 id 를 받는다. 크기를 남겨야 압축 전 부분의 끝을 안다 |
| DECISION9 | 옮김 기록과 표시 명령 | `state/knowledge-harvest.json` 에 상대경로별 지문을 두고 `orch knowledge moved` 로 표시한다. 후보와 같은 잠금을 쓴다 | 작성자 | 진행 기록은 이미 `state/knowledge.json` 처럼 `state/` 에 둔다. 후보 폴더는 후보 파일만 두는 자리로 남긴다. 지식 명령 묶음에 두어야 코디네이터가 한 곳에서 찾는다 |
| DECISION10 | `from-workers/knowledge/` 정리 | 옮기지 않은 파일이 있는 동안 정리가 폴더를 옮기지 않는다. 정리 판정은 지킬 이름을 인자로 받는다 | 작성자 | 지금 규칙은 이 폴더를 이름 꼴 밖으로 보고 기한 뒤 옮겨, 거두기 전에 파일이 사라진다. 모두 옮긴 뒤에는 지금 규칙을 따라 쌓이지 않는다 |
| DECISION11 | 순환 import 를 막는 배치 | 후보 폴더 읽기를 새 `lib/records/knowledge-read.ts` 로 옮기고, 새 모듈은 요청과 정리 모듈에 이르는 모듈을 import 하지 않는다 | 작성자 | `lib/records/knowledge.ts` 는 요청 명령을 거쳐 정리 판정까지 닿아, 요청과 정리가 그 모듈을 부르면 순환이 생긴다. 구조 테스트가 막는다 |
| DECISION12 | 근거 없는 결과의 배포 값 | PR 근거가 없는 닫기에서 결과를 만들면 배포를 `unknown` 으로 쓴다 | 작성자 | 근거 없이 `not_required` 를 쓰면 orch 밖에서 머지한 일에도 배포가 필요 없었다고 보낸 쪽이 읽는다 |

별도 ADR 은 두지 않는다. 요청 소유 모델과 지식 후보 흐름은 기존 설계를 따르고, 이 설계는 그 위에 검사 자리와 기록 파일만 더한다.

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 요청 닫기와 세션 마무리의 지식 점검 | REQ1, REQ2, REQ3, REQ4 | - |
| 2 | 압축 직후 안내와 지식 파일 거두기 | REQ5, REQ6, REQ7 | 1 |

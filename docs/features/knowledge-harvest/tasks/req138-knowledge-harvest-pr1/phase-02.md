# Phase 02. 요청 닫기의 지식 점검과 지식 후보 절 고정

**Execution profile**: standard

## 목표

사람이 `orch request done`, `fail` 로 요청을 닫을 때 지식 후보나 없음 이유가 없으면 닫지 않는다. 사람 경로와 자동 경로 모두 닫을 때 만든 지식 후보 절을 요청 기록, 결과 요약, 답 알림 글에 고정한다.

**범위 외**: 머지 뒤 마무리가 사람에게 직접 닫으라고 안내하는 줄(phase 03), 세션 마무리(phase 04).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3

**근거 문서**: `docs/features/knowledge-harvest/spec.md` 의 REQ1, REQ2, REQ3, DECISION10, DECISION14, DECISION15, DECISION16, `docs/features/knowledge-harvest/design.md` 의 "요청 닫기", "절의 자리와 고정", "실패와 일관성", 결정 DECISION1 부터 DECISION6 까지와 DECISION12

phase 01 이 만든 `core/knowledge-harvest.ts` 의 `closingSection`, `withSection`, `isKnowledgeDelivery` 와 `lib/records/knowledge-harvest.ts` 의 `requestWorkerLines`, `chosenLines` 를 쓴다.

닫는 길은 넷이다. 설계의 표는 연동 요청 마무리를 `queue/finish-pr.ts` 의 함수로 적었지만, 실제 정의는 `lib/coordinator/requests.ts` 의 `finishDeliveryRequest`(990줄)이고 finish-pr 는 부르기만 한다.

| 경로 | 부르는 곳 | 닫는 함수 | 모드 |
| --- | --- | --- | --- |
| 사람의 `done`, `fail` | `request/orch-request.ts` 444줄의 `answer` | `answerRequest` 에서 `answerLocked`, 연동 요청이면 그 안에서 `answerDelivery` | person |
| 옛 요청의 머지 뒤 마무리 | `queue/finish-pr.ts` 1216줄의 `completeRequest` | `answerRequest` | auto |
| 루프의 완료 다시 보내기 | `loop/steps/requests.ts` 36줄 | `answerRequest` | auto |
| 연동 요청의 머지 뒤 마무리 | `queue/finish-pr.ts` 1173줄이 부르는 `finishDeliveryRequest` | `answerDelivery` | auto |

지금 코드의 모양:

- `Completion` 타입은 `lib/coordinator/requests.ts` 38줄의 `{ scopeVersion?, result?, deploymentRequired? }` 이고 `answerRequest` 는 `completion: Completion = {}` 기본값을 둔다.
- `answerLocked`(616줄)는 연동 요청이거나 결과, 범위 버전을 받았을 때만 `completionProblem` 을 부른다. 결과 파일 없이 이유만 적어 닫는 옛 요청은 아무 검사도 거치지 않는다. 옛 요청은 634줄에서 기록을 쓰기 전의 `record` 로 `replyText` 를 만들어 알림을 먼저 보낸다.
- `AnswerResult` 의 실패 코드는 `1 | 2 | 3`, `request/orch-request.ts` 의 `RequestFailure.status` 도 `1 | 2 | 3` 이다. `answer` 는 결과 코드 2 를 모두 `REQUEST-USAGE` 로 바꾼다(451줄 근처).
- 연동 요청의 늦은 알림은 `flushReply` 가 `pending_replies` 의 상태로 `replyText` 를 다시 만든다.
- 요청 조회 응답 `requestResponse`(256줄)는 `result` 를 그대로 내보낸다. 보낸 쪽은 `get` 응답의 `result.summary` 를 읽는다.
- `resultFromEvidence`(889줄)는 PR 근거가 없으면 배포를 `not_required` 로 만든다. `recordRequestPr`, `completionProblem`, `startRequestFinish`, `finishDeliveryRequest` 도 이 함수를 쓴다.
- `orch-request.ts` 487줄의 `expandArgs(argv, options, ['title', 'body', 'reason'])` 는 자유 문장 옵션이 `-` 로 시작해도 받게 한다.
- 스펙 파일(`*.spec.ts`)은 tsc 대상에서 빠져 있다(`tsconfig.json` 의 exclude). 테스트가 `answerRequest` 를 옛 인자로 부르면 타입 검사가 아니라 실행 중에 깨진다.

## 의도 메모

- `Completion.knowledge` 는 모든 동작에서 필수 칸이다. 받음, 보류, 거절은 이 값을 읽지 않는다. 동작마다 타입을 나누지 않고 하나로 둔 이유는 부르는 쪽이 닫기인지 아닌지에 따라 인자를 빠뜨리지 않게 하려는 것이다. 설계 DECISION2 의 "기본값 없이 넘긴다" 를 모든 호출에 적용한다.
- `resultFromEvidence` 자체는 바꾸지 않는다. 근거가 없을 때 `unknown` 을 쓰는 규칙(설계 DECISION12)은 결과 없이 닫는 경로에서 결과를 새로 만들 때만 적용한다. 함수 자체를 바꾸면 PR 없이 요약만 적은 연동 요청의 `done`(`request.spec.ts` 380줄 근처)이 `completionProblem` 의 배포 비교에서 막힌다.
- 지식 검사는 기존 검사(없는 번호, 끝난 요청, 범위 버전, 결과 확인, 남은 일, 마무리 중) 뒤에 둔다. 종료 코드 4 는 지식 점검만 빠졌다는 뜻이다.
- 지식 묶음 요청(`isKnowledgeDelivery(record.delivery_id)`)은 검사와 절 붙이기를 모두 하지 않는다. 결과 요약이 받는 쪽의 후보별 회신 자리다(`core/knowledge.ts` 의 `parseReplySummary`).
- 보드 항목이 `workers` 배열 없이 대표 칸만 있는 옛 꼴이면 `boardWorkerRows` 가 빈 목록이라 worker 후보가 잡히지 않는다. 사람 경로는 옵션이 필요하고 자동 경로는 `지식 후보 기록 없음` 이 된다. 받아들이고 고치지 않는다.
- 보낸 쪽 번들이 옛 버전이어도 결과 요약은 문자열이라 그대로 읽힌다. 요청 기록의 새 칸은 선택 칸이라 옛 번들은 무시한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/coordinator/requests.ts` 의 닫기 경로

- 타입 `KnowledgeInput = { mode: 'person'; ids: string[]; none: string | null } | { mode: 'auto' }` 를 내보낸다. `Completion` 에 필수 칸 `knowledge: KnowledgeInput` 을 더하고 `answerRequest` 의 기본값 `= {}` 를 없앤다.
- `RequestRecord` 에 선택 칸 `knowledge?: { lines: string[]; at: string }` 을 더하고, `readRequestStrict`(187줄, 형식 검사는 213줄 근처)가 이 칸을 받게 한다. 문자열 배열과 문자열 `at` 이 아니면 형식 오류다.
- 새 함수 `closingKnowledge(record, action, knowledge: KnowledgeInput, now): { ok: true; lines: string[] | null; warning?: string } | { ok: false; code: 2 | 4; line: string }`. `done`, `fail` 이 아니거나 지식 묶음 요청이면 `lines: null`(절 없음)이다. 그 밖에는 `requestWorkerLines(record.repo, record.board.to, new Date(now))` 와, person 모드면 `chosenLines(record.repo, ids)` 로 줄을 모으고 `closingSection` 을 부른다. 실패는 `REQUEST-KNOWLEDGE-REQUIRED R<n>`(4)과 `REQUEST-KNOWLEDGE-UNKNOWN R<n> <id>`(2)다.
- 결과 정하기 함수 `closedResult(record, given: RequestResult | undefined, lines: string[])`: 받은 결과가 있으면 그 `summary` 에, 없으면 `resultFromEvidence(record.pr_evidence ?? [])` 를 쓰되 근거가 비면 배포를 `unknown` 으로 바꾼 결과의 요약에 `withSection` 으로 절을 붙인다.
- `answerDelivery` 의 시그니처를 `answerDelivery(record, next, reason, by, now, result: RequestResult | undefined, knowledge: KnowledgeInput)` 로 바꾸고, 그 안에서 맨 먼저 `closingKnowledge` 를 부른다. 실패면 기록을 바꾸지 않고 돌려준다. 절이 있으면 `closedResult` 로 결과를 정하고 `knowledge: { lines, at: now }` 칸과 함께 `updateResponse` 에 넘긴다. `answerLocked` 와 `finishDeliveryRequest` 는 `closingKnowledge` 를 따로 부르지 않고 `answerDelivery` 에 지식 값만 넘긴다. `finishDeliveryRequest` 는 `{ mode: 'auto' }` 를 넘긴다(auto 는 실패하지 않으므로 `closeBoard()` 뒤에 불러도 보드와 기록이 어긋나지 않는다).
- `answerLocked` 의 옛 요청 경로: 기존 검사 뒤, 답 알림을 보내기 전에 `closingKnowledge` 를 부른다. 실패면 기록과 보드를 바꾸지 않고 돌려준다. 절이 있으면 `closedResult` 와 `knowledge` 칸을 넣은 `updated` 를 먼저 만들고, 알림 글은 이 `updated` 로 만든다.
- `replyText(record, state, reason)`: 상태가 `done` 이나 `failed` 이고 넘긴 기록에 `knowledge` 가 있으면 상태 줄 뒤에 `지식 후보:` 줄과 절을 붙인다. `flushReply` 는 그 답의 상태로 정하므로, 늦게 보내는 받음 답에는 붙지 않는다.
- `AnswerResult` 의 실패 코드 타입을 `1 | 2 | 3 | 4` 로 넓힌다. 성공 결과에 선택 칸 `warning?: string` 을 더한다(후보 줄이 있는데 없음 이유도 받음).
- 받는 메인에게 가는 요청 글의 "끝낼 때" 줄(363줄)의 `done`, `fail` 예시에 `--knowledge <후보 id> 나 --no-knowledge "<이유>"` 를 더한다. 지식 묶음 요청이면 더하지 않는다.

### 2. `skills/orch/scripts/request/orch-request.ts` 의 옵션과 거절 코드

- `FINISH_OPTIONS`(139줄)에 `knowledge: { type: 'string' }`, `'no-knowledge': { type: 'string' }` 을 더하고, 487줄 `expandArgs` 의 자유 문장 목록에 `'no-knowledge'` 를 더한다.
- 두 옵션을 함께 주면 `Usage`(종료 코드 2)다. `--no-knowledge` 의 값이 공백뿐이면 `Usage` 다. `--knowledge` 는 쉼표로 나눠 빈 조각을 빼고, 남은 id 가 없으면 `Usage` 다.
- `answer` 는 동작과 상관없이 `answerRequest` 에 `knowledge: { mode: 'person', ids, none }` 을 넘긴다.
- 결과 코드 2 분기에서 줄이 `REQUEST-KNOWLEDGE-UNKNOWN` 으로 시작하면 `REQUEST-USAGE` 로 바꾸지 않는다. 사람용 출력은 그 줄을 그대로 쓰고 2 로 끝나고, `--json` 은 `{ code: 'REQUEST-KNOWLEDGE-UNKNOWN', reason, id }` 다.
- 결과 코드 4 는 사람용 출력에 `REQUEST-KNOWLEDGE-REQUIRED R<n>` 줄과 고치는 방법 줄(`--knowledge <후보 id> 나 --no-knowledge "<이유>" 를 붙여 다시 부른다`)을 내고 4 로 끝난다. `--json` 은 `{ code: 'REQUEST-KNOWLEDGE-REQUIRED', reason, id }` 와 4 다. `RequestFailure.status` 타입을 `1 | 2 | 3 | 4` 로 넓힌다.
- 성공 결과의 `warning` 은 사람용 출력에 `REQUEST-KNOWLEDGE-WARN R<n> <내용>` 한 줄, `--json` 은 stderr 한 줄로 낸다.
- `USAGE` 의 `(done | fail)` 줄과 머리 주석의 출력, 종료 코드 설명에 새 옵션과 코드를 더한다.

### 3. 자동 경로의 호출

`queue/finish-pr.ts` 1216줄과 `loop/steps/requests.ts` 36줄의 `answerRequest` 호출에 `{ knowledge: { mode: 'auto' } }` 를 넘긴다.

### 4. 명령 표와 문서

- `skills/orch/scripts/lib/commands.ts` 483줄의 `orch request ${verb}` 사용법 줄에서 `done`, `fail` 에 `[--knowledge <후보 id> | --no-knowledge <이유>]` 를 더한다.
- `skills/orch/references/requests.md` 122줄과 123줄의 명령 예시와 설명에 새 옵션, 거절 코드, 종료 코드 4, 결과 요약의 지식 후보 절을 적는다. 지식 묶음 요청과 거절은 검사하지 않는다고 적는다.
- `docs/features/orch-main-coordinator/design.md` 의 "요청 기록" 절(102줄), REQ7 행(16줄)의 `orch request done|fail` 안내, 164줄과 165줄의 명령 표에 새 칸과 옵션을 적는다.
- `docs/data-schema.md` 327줄의 `state/requests/R<n>.json` 행에 `knowledge`(닫을 때 고정한 지식 후보 절의 `lines` 와 `at`) 칸을 더한다.
- `skills/orch/changes/knowledge-harvest-request-close.minor.md` 신규. 꼴은 `docs/contributing.md` 의 "변경 이력 조각" 규칙(284줄 근처)을 따른다. `- ` 줄 1~5개, 줄마다 160자 이하다. 옵션 없이 부르던 `done`, `fail` 이 종료 코드 4 로 막히므로 `- 호환성:` 으로 시작하는 줄에 깨지는 동작과 새 사용법(`--knowledge` 나 `--no-knowledge`)을 적는다.

### 5. 이 phase 를 검증하는 테스트

`skills/orch/scripts/request/request.spec.ts`. 새 테스트는 한국어 시나리오 이름으로 쓴다.

- 기존 테스트 가운데 사람 경로로 `done`, `fail` 을 부르는 곳(약 14곳)에 `--no-knowledge "<이유>"` 를 더한다. 결과를 비교하는 단언(392줄, 407줄의 `assert.deepEqual(finished.result, result)` 등)은 요약 끝에 `지식 후보:` 와 `- 지식 후보 없음: <이유>` 가 붙은 새 요약을 기대값으로 고친다.
- 옛 요청과 연동 요청 각각에서 지식 점검 없는 `done`, `fail` 은 종료 코드 4 와 `REQUEST-KNOWLEDGE-REQUIRED`, 고치는 방법 줄로 끝나고, 요청 기록 파일 내용과 보드가 바뀌지 않는다. `--json` 이면 `code` 가 `REQUEST-KNOWLEDGE-REQUIRED` 이고 종료 코드 4 다.
- `--knowledge <id>` 로 닫으면 결과 요약 끝에 `지식 후보:` 와 `- <주제>: <사실> (<id>)` 가 붙고, `get --json` 의 `result.summary` 에 같은 절이 보인다.
- `--no-knowledge "<이유>"` 로 닫으면 절이 `지식 후보 없음: <이유>` 한 줄이다. `-` 로 시작하는 이유도 받는다. 공백 이유는 사용 오류 2 다.
- 보드 항목의 worker 줄과 같은 워크트리 이름의 worker 후보가 있으면 옵션 없이도 닫히고 그 후보가 절에 나온다(스펙 DECISION15). 다른 기간에 같은 이름으로 적은 후보는 나오지 않는다.
- worker 후보와 `--knowledge` 가 같은 id 면 한 번만 나온다. 뺀 후보는 나오지 않고, 보류는 `(출처 없음)` 이 붙는다. worker 후보가 있는데 `--no-knowledge` 도 주면 닫히고 `REQUEST-KNOWLEDGE-WARN` 줄이 나온다.
- 없는 id 와 뺀 id 를 `--knowledge` 로 주면 종료 코드 2 와 `REQUEST-KNOWLEDGE-UNKNOWN` 이다(`REQUEST-USAGE` 가 아니다). `--json` 의 `code` 도 같다.
- `--knowledge` 와 `--no-knowledge` 를 함께 주면 사용 오류 2 다.
- 결과 파일 없이 이유만 적어 닫은 옛 요청은 PR 근거가 없을 때 결과 배포가 `unknown` 이고 요약이 절이다.
- 닫은 뒤 그 후보를 `뺌` 으로 바꾸거나 새 후보를 적어도 `get --json` 의 결과 요약이 같다(스펙 DECISION16).
- 거절(`reject`)과 지식 묶음 요청(전송 ID `knowledge-2026-12-14-3` 과 `knowledge-2026-12-14-chat`)의 `done` 은 옵션 없이 지금처럼 닫히고, 묶음 요청의 결과 요약은 바뀌지 않으며 요청 글의 "끝낼 때" 줄에 지식 옵션이 없다.
- 옛 요청과 연동 요청 모두 닫힌 답 알림 글에 같은 절이 붙고, 받음 답 알림에는 붙지 않는다.

`skills/orch/scripts/queue/finish-pr.spec.ts`. 기존 요청 마무리 테스트의 준비 방식을 따른다.

- 옛 요청의 마지막 PR 마무리에서 후보가 없으면 요청이 `done` 으로 닫히고 결과 요약이 `지식 후보:` 와 `- 지식 후보 기록 없음` 이다. 그 보드 항목의 worker 가 기간 안에 적은 후보가 있으면 `- <주제>: <사실> (<id>)` 줄이 붙는다.
- 연동 요청의 마지막 PR 마무리(`finishDeliveryRequest`)도 같은 두 경우를 본다.
- 기존 자동 완료 테스트가 결과 요약을 비교하면 새 요약을 기대값으로 고친다.

`skills/orch/scripts/loop/steps/loop-requests-step.spec.ts`.

- 144줄, 291줄, 322줄 근처처럼 `answerRequest` 를 완료 인자 없이 부르거나 `knowledge` 칸 없이 부르는 곳은 모두 `{ knowledge: { mode: 'person', ids: [], none: '<이유>' } }` 나 자동 경로를 흉내 내면 `{ knowledge: { mode: 'auto' } }` 를 넘기게 고친다. 받음, 보류도 같은 칸을 넘긴다.
- `pending_done` 이 있는 옛 요청을 루프가 다시 닫으면 후보가 없어도 닫히고 결과 요약이 `지식 후보 기록 없음` 이다. 보드 파일이 없거나 후보 폴더에 깨진 파일만 있어도 닫힌다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/request/request.spec.ts skills/orch/scripts/queue/finish-pr.spec.ts skills/orch/scripts/loop/steps/loop-requests-step.spec.ts skills/orch/scripts/lib/records/knowledge-send.spec.ts skills/orch/scripts/lib/board/issues-command.spec.ts skills/orch/scripts/lib/coordinator/captured-call.spec.ts skills/orch/scripts/core/config-zone-finish-readers.spec.ts skills/orch/tests/structure/core-boundary.spec.ts skills/orch/tests/structure/docs-contract.spec.ts skills/orch/tests/structure/script-folders.spec.ts
node scripts/run-tests.ts --tsc-only
node export-only-skills/korean-check/scripts/check.ts skills/orch/references/requests.md skills/orch/changes/knowledge-harvest-request-close.minor.md docs/data-schema.md docs/features/orch-main-coordinator/design.md
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/coordinator/requests.ts` | 수정 |
| `skills/orch/scripts/request/orch-request.ts` | 수정 |
| `skills/orch/scripts/request/request.spec.ts` | 수정 |
| `skills/orch/scripts/queue/finish-pr.ts` | 수정 (auto 모드 전달) |
| `skills/orch/scripts/loop/steps/requests.ts` | 수정 (auto 모드 전달) |
| `skills/orch/scripts/queue/finish-pr.spec.ts` | 수정 |
| `skills/orch/scripts/loop/steps/loop-requests-step.spec.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 (사용법 줄) |
| `skills/orch/references/requests.md` | 수정 |
| `docs/features/orch-main-coordinator/design.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/knowledge-harvest-request-close.minor.md` | 신규 |

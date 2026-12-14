# Phase 01. 지식 후보 절의 순수 함수와 후보 읽기 모듈

**Execution profile**: standard

## 목표

요청 닫기와 세션 마무리가 함께 쓸 지식 후보 고르기와 줄 꼴을 파일을 열지 않는 순수 함수로 만들고, 후보 폴더 읽기를 순환 import 가 생기지 않는 모듈로 옮긴다.

**범위 외**: 요청 닫기 검사와 절 고정(phase 02), 자동 닫기 경로(phase 03), 세션 마무리 보고(phase 04), 지식 파일 거두기와 압축 훅(둘째 PR).

## 컨텍스트

**요구사항**: REQ2, REQ4

**근거 문서**: `docs/features/knowledge-harvest/spec.md`, `docs/features/knowledge-harvest/design.md` 의 "책임과 경계", "절의 자리와 고정", "세션 마무리의 지식 점검 묶음"

이 phase 는 뒤 phase 가 부를 함수만 만들고, 기존 명령의 동작은 바꾸지 않는다.

- 후보 파일 꼴은 `skills/orch/scripts/core/knowledge.ts` 머리 주석이 소유한다. 머리 칸 `주제`, `상태` 와 사실 줄 `- <적은 날> <사실> | 출처: <출처 또는 없음> | 적은 곳: <적은 곳>` 이다. `parse`, `factBlocks`, `factLine`, `SEPARATOR`, `NO_SOURCE`, `STATUSES` 를 재사용한다. 사실 줄을 거꾸로 읽는 함수는 아직 없으니 새로 만든다.
- `적은 곳` 은 `lib/records/knowledge.ts` 의 `writerOf` 가 정한다. worker 는 `worker <워크트리 이름>`, 코디네이터는 `코디네이터` 다.
- 후보 폴더 읽기 `knowledgeDir`, `scan`, `Scan` 은 지금 `lib/records/knowledge.ts` 59~87줄에 있다. 이 파일은 `request/orch-request.ts` 와 `lib/coordinator/requests.ts` 를 import 해서, 요청 모듈이 이 파일을 부르면 순환이 생긴다. `skills/orch/tests/structure/core-boundary.spec.ts` 의 "orch 스크립트의 정적 import 는 순환하지 않는다" 가 type import 까지 막는다.
- 지식 묶음 요청의 전송 ID 는 `lib/records/knowledge.ts` 806줄의 `` `knowledge-${date}-${day.approved.version}` `` 이 만든다. 채팅 승인이면 버전이 `chat` 이다(`lib/records/knowledge-due.ts` 의 `approved`).
- 보드 worker 줄은 `core/board-workers.ts` 의 `boardWorkerRows(item)` 로 읽는다. 줄마다 `worktree`, `at`, `endedAt` 이 있다. 보드 항목은 `lib/coordinator/requests.ts` 의 `directWorkFinished` 처럼 `boardItemObject(realPath(boardPath(repo)), id)` 로 읽는다.
- 날짜: 사실 줄의 적은 날은 `lib/records/study.ts` 의 `localDate`(이 머신의 달력 날짜)로 적힌다. 세션 마무리의 오늘은 `lib/records/night-log.ts` 의 `nightDate`(한국 시간 06시 경계)다. core 는 lib 를 import 하지 못하므로 날짜 변환은 lib 모듈에서 하고 core 함수에는 날짜 문자열을 넘긴다.

## 의도 메모

- worker 후보 고르기는 날짜 문자열 비교로 한다. 같은 날 같은 워크트리 이름을 다른 일에 다시 쓴 경우는 나누지 못하고, 설계가 이 경우를 받아들였다.
- 뺀 후보(`상태: 뺌`)는 어디에도 고르지 않는다(스펙 DECISION10). 보류는 줄 끝에 `(출처 없음)` 을 붙인다.
- 세션 마무리의 오늘 후보는 상태와 적은 쪽을 가리지 않는다(스펙 DECISION11). 00시부터 06시 사이 줄은 전날과 오늘 양쪽에서 셀 수 있고, 설계가 더 세는 쪽을 골랐다.
- 기각: worker 후보 고르기를 요청 모듈 안에 두는 안. 세션 마무리와 둘째 PR 이 같은 후보 읽기를 쓰므로 한 모듈에 둔다.

## 작업 항목

### 1. `skills/orch/scripts/core/knowledge-harvest.ts` 신규

파일을 열지 않는 순수 함수만 둔다. core 경계 규칙(`core-boundary.spec.ts` 의 "core 는 허용한 순수 의존과 입력 값만 쓴다")을 지킨다. import 는 `./knowledge.ts` 정도로 둔다.

- `parseFactLine(line: string): Fact | null`: `factLine` 의 반대다. 꼴이 맞지 않으면 null.
- `sectionLine(candidate: Candidate, fact: string): string`: `<주제>: <사실> (<후보 id>)` 이고, 상태가 보류면 끝에 ` (출처 없음)` 을 붙인다.
- `workerCandidateLines(candidates: Candidate[], workers: { worktree: string; from: string; to: string }[]): { id: string; line: string }[]`: 사실 줄 가운데 `적은 곳` 이 `worker <worktree>` 이고 적은 날이 `from` 이상 `to` 이하인 줄을 가진 후보를 고른다. 뺀 후보는 뺀다. 후보마다 조건에 맞는 마지막 사실 줄을 쓴다. id 차례(`compareIds`)로 정렬한다.
- `chosenLine(candidate: Candidate): string | null`: 코디네이터가 `--knowledge` 로 고른 후보의 줄. 마지막 사실 줄을 쓰고, 뺀 후보면 null.
- `closingSection(input)`: 절의 줄을 만든다. 입력은 `{ mode: 'person' | 'auto'; worker: {id, line}[]; chosen: {id, line}[]; none: string | null }`. id 로 한 번만 쓰고(worker 를 먼저, 코디네이터 고름을 뒤에), 후보 줄이 없으면 사람은 `지식 후보 없음: <이유>`, 자동은 `지식 후보 기록 없음` 한 줄이다. 사람 경로에서 후보 줄도 이유도 없으면 `{ required: true }` 를 돌려준다. 후보 줄이 있는데 이유도 받았으면 이유는 쓰지 않고 `warning` 을 돌려준다.
- `withSection(summary: string | null, lines: string[]): string`: 기존 요약 뒤 빈 줄, `지식 후보:` 줄, 줄마다 `- ` 를 붙인다. 요약이 없으면 절만이다.
- `todayCandidates(candidates: Candidate[], dates: string[]): { id: string; topic: string; status: string }[]`: 사실 줄의 적은 날이 `dates` 가운데 하나인 후보. 상태는 가리지 않는다.
- `SOURCE_EXAMPLE = '실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD'`.
- `knowledgeDeliveryId(date: string, version: number | 'chat'): string` 와 `isKnowledgeDelivery(id: string | undefined): boolean`. 판정 정규식은 `^knowledge-\d{4}-\d{2}-\d{2}-(\d+|chat)$` 다.

### 2. `skills/orch/scripts/lib/records/knowledge-read.ts` 신규, `skills/orch/scripts/lib/records/knowledge.ts` 수정

`Scan`, `knowledgeDir`, `scan` 을 `knowledge-read.ts` 로 옮긴다. 이 파일은 `../../core/knowledge.ts` 와 `../paths.ts` 와 node 내장 모듈만 import 한다. `knowledge.ts` 는 `export { knowledgeDir, scan, type Scan } from './knowledge-read.ts'` 로 다시 내보내 기존 호출자를 바꾸지 않는다. 다시 내보내기만으로는 `knowledge.ts` 안(810줄 근처 등)에서 `scan`, `knowledgeDir` 를 쓸 수 없으므로 같은 이름을 `import` 도 한다.
`knowledge.ts` 806줄의 전송 ID 만들기를 `knowledgeDeliveryId(date, day.approved.version)` 로 바꾼다. 값은 같다.

### 3. `skills/orch/scripts/lib/records/knowledge-harvest.ts` 신규

후보 폴더와 보드를 읽어 1번 순수 함수에 넘긴다. 보드 항목은 `lib/board/board.ts` 600줄의 `boardItemObject`, 보드 경로는 `lib/board/board-file.ts` 52줄의 `boardPath`, 실제 경로는 `lib/fs.ts` 의 `realPath` 로 읽는다. `lib/records/knowledge.ts`, `request/`, `lib/coordinator/requests.ts`, `lib/cleanup/` 을 import 하지 않는다(설계 "책임과 경계").

- `requestWorkerLines(repo: string, boardItem: string, now: Date): { id: string; line: string }[]`: 보드 항목의 worker 줄마다 `{ worktree, from: localDate(new Date(at)), to: localDate(endedAt ? new Date(endedAt) : now) }` 를 만들고 `scan(knowledgeDir(repo))` 의 후보에 `workerCandidateLines` 를 부른다. 보드나 후보 폴더를 읽지 못하거나 `at` 이 날짜가 아니면 그 줄은 빼고, 전체 실패는 빈 목록이다(설계 "실패와 일관성").
- `chosenLines(repo: string, ids: string[]): { ok: true; lines: { id: string; line: string }[] } | { ok: false; id: string }`: 없는 id 나 뺀 후보면 그 id 로 실패를 돌려준다.
- `todayKnowledge(repo: string, now: Date)`: `[nightDate(now), localDate(now)]` 를 날짜로 `todayCandidates` 를 부른다. 읽기 실패는 예외로 던져 부르는 쪽(phase 04 의 보고)이 그 절 안 한 줄로 알리게 한다.

### 4. 이 phase 를 검증하는 테스트

`skills/orch/scripts/core/knowledge-harvest.spec.ts` 신규. 테스트 이름은 한국어 시나리오로 쓴다.

- 사실 줄 읽기: `factLine` 으로 만든 줄을 다시 읽으면 같은 값이고, 꼴이 다른 줄은 null.
- worker 후보: 같은 워크트리 이름의 후보가 기간 안과 밖에 하나씩 있으면 기간 안 것만 고른다. 뺀 후보는 빠진다. 보류는 `(출처 없음)` 이 붙는다. 한 후보에 그 worker 의 사실 줄이 둘이면 마지막 줄을 쓴다.
- 절 만들기: worker 와 코디네이터가 같은 id 를 고르면 한 번만 나온다. 사람 경로에 아무것도 없으면 `required`. 자동 경로에 아무것도 없으면 `지식 후보 기록 없음`. 후보 줄과 이유가 함께 오면 이유는 빠지고 경고가 나온다. `withSection` 은 요약이 null 이면 절만 돌려준다.
- 오늘 후보: 날짜 목록에 맞는 사실 줄이 있는 후보만 세고, 상태(보류, 뺌 포함)와 적은 쪽을 가리지 않는다.
- 전송 ID: 숫자 버전과 `chat` 둘 다 `isKnowledgeDelivery` 가 참이고, `knowledge-2026-12-14` 처럼 버전이 없거나 다른 접두사면 거짓이다.

`skills/orch/scripts/lib/records/knowledge-harvest.spec.ts` 신규. 임시 orch 루트와 후보 폴더는 `skills/orch/scripts/knowledge/knowledge-candidates.spec.ts`, 보드 항목은 `skills/orch/scripts/session/session-report.spec.ts` 의 준비 방식을 따른다. 프로세스를 띄우지 않는다.

- 보드 항목의 worker 줄과 후보 파일을 두고 `requestWorkerLines` 가 그 worker 의 후보만 돌려준다. 보드 파일이 없으면 빈 목록이다.
- `chosenLines` 가 없는 id 와 뺀 id 를 실패로 돌려준다.
- `todayKnowledge` 가 06시 경계 앞뒤의 `now` 로 전날과 오늘 줄을 센다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/core/knowledge-harvest.spec.ts skills/orch/scripts/lib/records/knowledge-harvest.spec.ts skills/orch/scripts/knowledge/knowledge-candidates.spec.ts skills/orch/scripts/lib/records/knowledge-bundle.spec.ts skills/orch/scripts/lib/records/knowledge-send.spec.ts skills/orch/scripts/night/night-log.spec.ts skills/orch/scripts/loop/steps/night-log-hook.spec.ts skills/orch/scripts/core/config-zone-small-readers.spec.ts skills/orch/tests/structure/core-boundary.spec.ts
node scripts/run-tests.ts --tsc-only
```

첫 줄의 뒤쪽 파일들은 `lib/records/knowledge.ts` 를 import 하는 기존 테스트다. 후보 읽기를 옮겨도 다시 내보내기로 그대로 통과해야 한다. 고를 범위는 `node scripts/run-tests.ts --changed --list` 로도 확인한다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/knowledge-harvest.ts` | 신규 |
| `skills/orch/scripts/core/knowledge-harvest.spec.ts` | 신규 |
| `skills/orch/scripts/lib/records/knowledge-read.ts` | 신규 |
| `skills/orch/scripts/lib/records/knowledge-harvest.ts` | 신규 |
| `skills/orch/scripts/lib/records/knowledge-harvest.spec.ts` | 신규 |
| `skills/orch/scripts/lib/records/knowledge.ts` | 수정 (후보 읽기를 옮기고 다시 내보냄, 전송 ID 함수 사용) |

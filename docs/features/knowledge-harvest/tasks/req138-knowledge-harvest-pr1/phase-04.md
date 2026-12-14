# Phase 04. 세션 마무리 보고의 지식 점검 묶음

**Execution profile**: standard

## 목표

`orch session wrapup` 출력 끝에 오늘 적힌 지식 후보와 출처 꼴 예를 보이는 `지식 점검` 묶음을 더하고, 보드의 `세션 끝내기` 요청문이 보고 전에 대화를 점검하게 한다. 이 묶음은 종료 코드와 루프 상태를 바꾸지 않는다.

**범위 외**: 옮기지 않은 지식 파일 줄(둘째 PR 이 더한다), 압축 직후 안내(둘째 PR), 요청 닫기(phase 02, 03).

## 컨텍스트

**요구사항**: REQ4

**근거 문서**: `docs/features/knowledge-harvest/spec.md` 의 REQ4, DECISION4, DECISION11, `docs/features/knowledge-harvest/design.md` 의 "세션 마무리의 지식 점검 묶음", 결정 DECISION7

- 보고 묶음은 `skills/orch/scripts/session/report.ts` 의 `readReport(repo, deps)` 가 `REPORT_TITLES` 차례로 만든다. 묶음은 `ReportSection = { title, items, failed }` 이고 실패는 `failed('제목', 이유)` 로 만든다.
- `skills/orch/scripts/session/session-wrapup.ts` 는 묶음마다 `section(title, items)` 로 찍고, `report.some((one) => one.failed)` 가 참이면 종료 코드 1 이다(약 231줄부터 239줄까지). 출력 차례는 `[열린 PR]` 뒤에 `[다른 Run의 남은 일]` 이다. `REPORT_TITLES` 끝에 더하면 새 묶음은 `[열린 PR]` 과 `[다른 Run의 남은 일]` 사이에 나온다.
- 오늘 후보는 phase 01 의 `lib/records/knowledge-harvest.ts` 의 `todayKnowledge(repo, now)` 로 읽고, 출처 꼴 예는 `core/knowledge-harvest.ts` 의 `SOURCE_EXAMPLE` 이다.
- 요청문은 `extensions/work-board/hooks/register.js` 1861줄의 `WRAPUP_PROMPT` 이고, 테스트는 `extensions/work-board/tests/prompts.spec.ts` 의 `WRAPUP_PROMPT` 테스트(약 118줄부터 132줄까지)다. 그 테스트는 요청문이 묶음 이름을 나열하지 않는지도 본다.

## 의도 메모

- 지식 점검 묶음은 읽기에 실패해도 `failed` 를 세우지 않고 `확인 실패: <이유>` 항목만 낸다. 다른 보고 묶음은 지금처럼 실패하면 종료 코드 1 이다. 이 예외를 세션 마무리 명령 머리 주석, 세션 마무리 설계, 데이터 형식 문서에 함께 적는다.
- 요청문의 새 단계는 묶음 이름을 적지 않고 "보고 전에 이 대화에서 적지 않은 지식" 을 점검하게 한다. 기존 테스트의 "묶음 이름을 나열하지 않는다" 규칙을 지킨다.
- 오늘 후보 수를 세는 단위는 후보 파일이다. 같은 후보에 오늘 사실 줄이 여럿이어도 한 건이다.

## 작업 항목

### 1. `skills/orch/scripts/session/report.ts`

- `REPORT_TITLES` 끝에 `'지식 점검'` 을 더한다.
- `knowledgeSection(repo, deps)` 를 더한다. 항목 차례는 아래와 같다.
  - 첫 줄: 후보가 있으면 `오늘 적힌 지식 후보 <N>건`, 없으면 `오늘 적힌 지식 후보 없음`
  - 후보마다 `<주제> [<상태>] (<후보 id>)`
  - `출처 꼴 예: 실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD`
  - `대화에서 적지 않은 지식이 있으면 orch knowledge add 로 적는다`
- 읽기 예외는 첫 줄 자리에 `확인 실패: <이유>` 를 두고 나머지 안내 두 줄은 그대로 낸다. `failed` 는 늘 false 다.
- `ReportDeps` 에 테스트용 `now?: Date` 와 `knowledge?: (repo: string, now: Date) => ReturnType<typeof todayKnowledge>` 를 더한다. 없으면 지금 시각과 실제 `todayKnowledge` 다. `scan` 은 폴더 읽기 실패를 빈 결과로 삼키므로, 읽기 실패 사례는 이 칸에 예외를 던지는 함수를 넣어 만든다.
- 머리 주석의 묶음 표에 `지식 점검` 행과 "이 묶음만 실패해도 failed 를 세우지 않는다" 를 적는다.

### 2. `skills/orch/scripts/session/session-wrapup.ts`

동작 코드는 바꾸지 않는다. 머리 주석의 순서 6, 출력 목록, 종료 코드 1 설명에 `지식 점검` 묶음과 그 예외를 적는다.

### 3. `extensions/work-board/hooks/register.js` 의 `WRAPUP_PROMPT`

2번 보고 단계 앞에 "보고 전에 이 대화에서 적지 않은 지식이 있는지 점검해 `orch knowledge add` 로 적거나, 적을 것이 없다고 보고에 적어 줘" 단계를 더하고 뒤 번호를 하나씩 민다. `extensions/work-board/references/behavior.md` 40줄의 세션 끝내기 설명에 이 단계를 한 문장으로 더한다.

### 4. 문서와 변경 조각

- `docs/data-schema.md` 의 "세션 마무리 출력" 표(252줄부터)에 `지식 점검` 행을 `열린 PR` 과 `다른 Run의 남은 일` 사이에 더하고, 표 아래 종료 코드 문단에 이 묶음의 읽기 실패는 종료 코드를 바꾸지 않는다고 적는다.
- `docs/features/coordinator-session-wrapup/design.md` 의 "보고 자료" 표(36줄)에 `지식 점검` 행을 더하고, "실패와 일관성" 절에 이 묶음의 예외를 적는다.
- `skills/orch/references/knowledge-candidates.md` 의 "적기" 절에 적는 때로 요청 닫기(`--knowledge`, `--no-knowledge`)와 세션 마무리 점검을 더한다. 압축 직후는 둘째 PR 이 더한다.
- `skills/orch/changes/knowledge-harvest-wrapup.minor.md` 신규, `extensions/work-board/changes/wrapup-knowledge-check.patch.md` 신규. 각각 사용자가 보는 변화를 한두 줄로 쓴다.

### 5. 이 phase 를 검증하는 테스트

`skills/orch/scripts/session/session-report.spec.ts` 에 한국어 시나리오 이름으로 더한다. 기존 테스트의 임시 orch 루트 준비를 따른다.

- 오늘 사실 줄이 있는 후보 둘(하나는 보류, 하나는 worker 가 적은 것)이 있으면 첫 줄이 `오늘 적힌 지식 후보 2건` 이고 주제, 상태, id 줄이 나온다. 어제 줄만 있는 후보는 세지 않는다.
- 후보가 없으면 첫 줄이 `오늘 적힌 지식 후보 없음` 이고 출처 꼴 예와 안내 줄이 나온다.
- `now` 가 한국 시간 05시이면 전날 날짜로 적힌 후보도 센다.
- `deps.knowledge` 가 예외를 던지면 `확인 실패:` 항목이 나오고 묶음의 `failed` 는 false 다.
- 기존 테스트 가운데 모든 묶음이 빈 목록이라고 기대하는 곳(127줄부터 130줄까지)과 묶음 제목 목록을 적은 곳은 `지식 점검` 묶음이 늘 항목(없음 줄, 출처 꼴 예, 안내 줄)을 가진다는 기대값으로 고친다.
- `REPORT_TITLES` 의 마지막이 `지식 점검` 이다.

`skills/orch/scripts/session/session-wrapup.spec.ts` 에 더한다. 190줄 근처처럼 묶음 제목 차례를 적은 기대값은 `[열린 PR]` 뒤에 `[지식 점검]` 이 오게 고친다.

- 보고가 `지식 점검` 묶음에 `확인 실패:` 항목만 가진 경우 출력에 `[지식 점검]` 이 `[열린 PR]` 과 `[다른 Run의 남은 일]` 사이에 나오고 종료 코드는 루프 상태대로(예: STOPPED 면 0)다.

`extensions/work-board/tests/prompts.spec.ts` 의 `WRAPUP_PROMPT` 테스트에 `orch knowledge add` 와 `적을 것이 없다고` 포함 검사를 더한다. 묶음 이름 비나열 검사는 그대로 둔다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/session/session-report.spec.ts skills/orch/scripts/session/session-wrapup.spec.ts extensions/work-board/tests/prompts.spec.ts extensions/work-board/tests/pane.test.ts skills/orch/tests/structure/docs-contract.spec.ts skills/orch/tests/structure/script-folders.spec.ts
node scripts/run-tests.ts --tsc-only
node export-only-skills/korean-check/scripts/check.ts docs/data-schema.md docs/features/coordinator-session-wrapup/design.md skills/orch/references/knowledge-candidates.md extensions/work-board/references/behavior.md skills/orch/changes/knowledge-harvest-wrapup.minor.md extensions/work-board/changes/wrapup-knowledge-check.patch.md
```

`pane.test.ts` 가 `node scripts/run-tests.ts` 의 대상이 아니면 `node scripts/run-tests.ts --changed --list` 가 고른 보드 테스트 명령을 쓴다. PR 을 열기 전에 저장소 오버레이의 로컬 검증(`node scripts/run-tests.ts --changed`, `claude plugin test .`)을 돌린다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/session/report.ts` | 수정 |
| `skills/orch/scripts/session/session-wrapup.ts` | 수정 (머리 주석) |
| `skills/orch/scripts/session/session-report.spec.ts` | 수정 |
| `skills/orch/scripts/session/session-wrapup.spec.ts` | 수정 |
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/tests/prompts.spec.ts` | 수정 |
| `extensions/work-board/references/behavior.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `docs/features/coordinator-session-wrapup/design.md` | 수정 |
| `skills/orch/references/knowledge-candidates.md` | 수정 |
| `skills/orch/changes/knowledge-harvest-wrapup.minor.md` | 신규 |
| `extensions/work-board/changes/wrapup-knowledge-check.patch.md` | 신규 |

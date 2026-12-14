# Phase 02. 표 밖 거절이 없는 표본 테스트 행을 지우고 설정 명령 설계를 바로잡는다

**Execution profile**: standard

## 목표

`config-schema-readers.spec.ts` 에서 읽는 쪽이 표 밖에서 따로 거절하지 않는 행을 지우고, 설정 명령 설계의 낡은 두 설명을 지금 코드에 맞춘다.

**범위 외**: 키 목록 이름 정리는 phase 1 이 맡는다.

## 컨텍스트

**요구사항**: REQ1, REQ6

**근거 문서**: `docs/features/config-zone/design.md` 의 "표본 테스트를 지우는 조건" 과 "PR 나눔" 6.

행마다 읽는 쪽(2026-12-14 코드 대조):

| 행 | 읽는 쪽 | 표 밖 거절 | 처리 |
| --- | --- | --- | --- |
| queue 키 전부 | `queue/steps/options.ts` 의 `parseArgs`(명령 옵션과 설정을 합친 짝 규칙, 따옴표 금지 등) | 있다 | 남긴다 |
| `queue.required` 를 `requiredNames` 로 | `lib/gh.ts`, `readKeys` 의 required-names 꼴만 | 없다 | 지운다 |
| `refreshSettings` 의 queue 키와 `pipeline.refresh_*` | `core/refresh.ts`, `readKeys` 만 | 없다 | 지운다 |
| pipeline 시간 키, `idle_*` | `loop/steps/context.ts`, `lib/movement.ts`, `readKeys` 만 | 없다 | 지운다 |
| finish 시간 키 good 표본 | `queue/finish-pr.ts` 의 `finishSettings`(`readKeys`) | 없다(설정 값은 표 꼴만 거친다) | 지운다 |
| `board.task` | `core/task-adapters.ts`, `readKeys` 만 | 없다 | 지운다 |

finish-pr 를 명령줄 끝까지 돌리는 두 테스트(글자 "30", 대조군 "abc")는 표본 행이 아니라 종료 코드 확인이라 남긴다. `config-zone-finish-readers.spec.ts` 머리 주석이 이 두 테스트를 가리킨다.

## 작업 항목

### 1. `skills/orch/tests/config-schema-readers.spec.ts`

위 표대로 행을 지우고 머리 주석의 "읽는 곳" 을 남은 행에 맞춘다. 쓰지 않게 된 import 와 도우미를 지운다.

### 2. 표본 테스트를 가리키는 주석

`core/config-schema.ts` 머리 주석, `tests/core-config-schema.spec.ts` 머리 주석, `tests/fixtures/config-samples.ts` 주석을 "검사표가 표의 꼴을 먼저 돌리므로 읽는 쪽과 맞고, 표 밖 거절이 남은 머지 큐만 표본 테스트가 본다" 로 고친다.

### 3. `docs/features/orch-config-cli/design.md`

- 44행 "그 모듈은 `config/orch-config.ts` 와 `doctor/orch-doctor.ts` 만 부른다" 를 지금 부르는 곳(`core/init.ts`, `lib/config-reference.ts`, `lib/init-apply.ts` 포함)으로 고친다.
- 검증 전략의 import 범위 행(291행)도 같은 내용으로 고친다.
- 171행과 검증 전략 REQ6 두 행, DECISION9 의 키 목록과 표본 테스트 설명을 키 정의 표에서 만든 검사로 고친다.

### 4. `skills/orch/changes/config-zone-pr6.patch.md`

변경 조각을 더한다.

## 검증

```bash
node --test skills/orch/tests/config-schema-readers.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/config-zone-finish-readers.spec.ts
node export-only-skills/korean-check/scripts/check.ts docs/features/orch-config-cli/design.md
node scripts/run-tests.ts --changed
```

**테스트 예외**: 지우는 행만 있고 새 동작이 없다. 남긴 행은 위 명령으로 돈다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/config-schema-readers.spec.ts` | 수정 |
| `skills/orch/tests/core-config-schema.spec.ts` | 수정 (주석) |
| `skills/orch/tests/fixtures/config-samples.ts` | 수정 (주석) |
| `skills/orch/scripts/core/config-schema.ts` | 수정 (주석) |
| `docs/features/orch-config-cli/design.md` | 수정 |
| `skills/orch/changes/config-zone-pr6.patch.md` | 신규 |

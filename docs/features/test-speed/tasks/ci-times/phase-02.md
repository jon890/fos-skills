# Phase 02. 기록 파일, CI 조회, 루프 단계, CLI, 실행기 기록

**Execution profile**: standard

## 목표

`lib/test-times.ts`(기록 읽기, 쓰기, 8주 지우기, CI 조회, 보드 반영), `loop/steps/test-times.ts`, `test-times/test-times.ts` CLI, 실행기의 로컬 기록, CI artifact 를 만든다.

**범위 외**: 문서와 변경 이력 조각(phase 03).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ10

**근거 문서**: `docs/features/test-speed/design.md` "기록 줄", "보드 항목과 알림", "CI 조회", "CI workflow", "실패와 일관성"

- 잠금은 `modules/file-lock.ts` 의 `withFileLock`, 상태 폴더는 `lib/paths.ts` 의 `pathOf('state', repo)`.
- gh 는 `lib/gh.ts` 의 `gh`, `ghJson`. `run download` 는 `cache: false`.
- 보드 쓰기는 `lib/followups.ts` 의 `mirrorBoard` 처럼 board 실행 파일의 `set` 을 부른다. 닫은 시각은 항목의 `stepAt`.
- 알림은 `lib/run-notice.ts` 의 `sendNotice`. `TEST-TIMES-WEEKLY` 는 `lib/notice-digest.ts` 의 `DIGEST_KINDS` 에 더한다.
- 루프 단계는 `steps/followups.ts` 꼴을 따라 `orch-loop.ts` 의 15 뒤(16)에 둔다. 설계는 14 뒤라 했지만 지금 15 가 있어 그 뒤로 둔다.
- 명령 표 행은 `lib/commands.ts` 의 followup 행 꼴이다. 스크립트 폴더는 묶음 이름과 같아야 한다(`script-folders.spec.ts`).

## 의도 메모

- 실행기는 orch 를 import 하지 않는다. 인자 없는 전체 실행, shard 없음, 저장소 루트일 때만 시작 시 `orch test-times record --probe`, 끝에 `orch test-times record --source local --summary <파일> --machine <JSON>` 을 부른다. `RUN_TESTS_NO_RECORD=1` 이면 하지 않는다. 실패는 무시한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/test-times.ts`

`appendRecord`, `readRecords`, `fetchCiRuns(repo, settings, deps)`, `applyBoard(repo, result, deps)`, `weeklyNotice`.

### 2. `skills/orch/scripts/loop/steps/test-times.ts` 와 `orch-loop.ts`

30분 간격(`state/test-times-polled.json`). 오류 출처 `test-times`.

### 3. `skills/orch/scripts/test-times/test-times.ts` 와 `lib/commands.ts`

`record`, `top`, `check`.

### 4. `scripts/run-tests.ts`, `.github/workflows/ci.yml`

### 5. 테스트

`skills/orch/tests/test-times-lib.spec.ts`(8주 지우기, 중복 run, 깨진 줄), `skills/orch/tests/test-times-loop.spec.ts`(가짜 gh 와 board 대역: 항목 만들기, wait 목록 바꾸기, doing 건드리지 않기, 닫힌 항목 다시 열기, 7일 주간 알림, 끊긴 실행 건너뛰기), `scripts/tests/ci-workflow.spec.ts`.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/test-times-lib.spec.ts skills/orch/tests/test-times-loop.spec.ts skills/orch/tests/lib-commands.spec.ts skills/orch/tests/script-folders.spec.ts scripts/tests/ci-workflow.spec.ts scripts/tests/run-tests.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/test-times.ts` | 신규 |
| `skills/orch/scripts/loop/steps/test-times.ts` | 신규 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 |
| `skills/orch/scripts/test-times/test-times.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/lib/notice-digest.ts` | 수정 |
| `scripts/run-tests.ts` | 수정 |
| `.github/workflows/ci.yml` | 수정 |
| `skills/orch/tests/test-times-lib.spec.ts` | 신규 |
| `skills/orch/tests/test-times-loop.spec.ts` | 신규 |
| `scripts/tests/ci-workflow.spec.ts` | 수정 |

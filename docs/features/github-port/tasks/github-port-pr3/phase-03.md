# Phase 03. 상주 루프, 정리, 보드 동기화, 진단이 GitHub 를 포트로 부른다

**Execution profile**: standard

## 목표

설계 "옮길 파일" 3번 줄의 파일이 `lib/gh.ts` 의 `gh`, `ghJson`, `ghBin` 대신 `github()` 와 `outside()` 를 부른다.
phase 1 의 고정 입력 기록과 지금의 영역 테스트(아직 가짜 gh 실행 파일로 돈다)가 그대로 통과해 출력과 gh 호출 차례가 옮기기 전과 같다.

**범위 외**: 영역 테스트를 메모리 모델로 바꾸기(phase 4).

## 컨텍스트

**요구사항**: REQ1, REQ3, REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "옮길 파일" 3번 줄, "실패와 일관성", DECISION3, DECISION4

- 옮길 파일: `loop/completion-watch.ts`, `loop/steps/{auto-merge,ci,conflicts,external-prs,merged,movement,pr-rows,prs,queue-turns,refresh}.ts`, `cleanup/steps/{prs,remote-branches}.ts`, `cleanup/handoff-cleanup.ts`, `lib/{pr-lookup,sessions,conflicts,main-guard,board,board-events,auto-advance,feature-advance,design-table,step-checks,last-pr,review,questions,routing-log,followups,feedback-loop,dashboard-pr-titles}.ts`, `board/{board-sync,board-follow,board-release}.ts`, `doctor/orch-doctor.ts`.
- 실패 글은 `failureText`(`lib/github/port.ts`)가 `ghJson` 의 글과 같다. 옛 `gh()` 결과를 직접 보던 곳은 실패 값의 `code`, `stdout`, `stderr` 로 같은 글을 만든다.
- `ghJson` 은 0 아닌 종료 코드(시간 초과와 건너뜀 포함)를 모두 실패로 봤다. 포트의 실패 값도 같은 갈래로 나눈다.

## 의도 메모

- 호출부는 gh 명령줄과 `--jq` 식을 만들지 않는다. 같은 인자를 만드는 것은 gh 구현의 `ghArgv` 다.
- `lib/questions.ts` 의 `readPr?: typeof ghJson` 주입은 테스트가 `withGitHub` 로 대신하므로 지운다. 그 주입을 쓰는 `tests/questions.spec.ts` 를 이 phase 에서 메모리 모델(`withGitHub`)로 함께 바꾼다.
- `lib/gh.ts` 에 남는 설정만 읽는 함수(`apiTarget`, `isOwnPr`, `ownAuthors`, `requiredNames`, `ciState`)와 포트를 부르는 함수(`updateBranch`, `readHeadRuns`, `ghRepoVisibility`)는 import 해도 된다. 정적 검사가 막는 이름은 `gh`, `ghJson`, `ghBin` 이다.

## 작업 항목

### 1. 호출부 옮기기

- 위 파일의 호출마다 같은 인자 차례와 옵션으로 포트 메서드를 부른다. phase 2 의 표가 메서드를 정한다.
- `loop/steps/ci.ts` 는 `baseWorkflowFailed` 를 `outside()` 로 부른다. `board/board-sync.ts`, `lib/followups.ts` 의 배포 실행 목록은 `outside().deployRuns` 다.
- 옮긴 뒤 phase 1 기록을 돌려 다르면 인자 차례나 옵션을 고친다. 기록을 다시 쓰지 않는다.

### 2. `skills/orch/tests/questions.spec.ts`

- `readPr` 주입 대신 `withGitHub(new MemoryGitHub({ prs }), ...)` 로 같은 PR 상태를 꾸민다. 닫힌 PR 이면 질문을 닫고, 열린 PR 이면 닫지 않는 두 사례가 그대로 통과한다.

### 3. `skills/orch/tests/github-port-static.spec.ts`

- `AREA` 에 위 파일을 더한다.

## 검증

```bash
node skills/orch/tests/fixtures/golden-run.ts
node scripts/run-tests.ts skills/orch/tests/github-port-static.spec.ts skills/orch/tests/golden.spec.ts skills/orch/tests/questions.spec.ts
node scripts/run-tests.ts --changed
npx tsc --noEmit -p .
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/loop/completion-watch.ts` | 수정 |
| `skills/orch/scripts/loop/steps/*.ts`(위 목록) | 수정 |
| `skills/orch/scripts/cleanup/steps/prs.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/remote-branches.ts` | 수정 |
| `skills/orch/scripts/cleanup/handoff-cleanup.ts` | 수정 |
| `skills/orch/scripts/lib/*.ts`(위 목록) | 수정 |
| `skills/orch/scripts/board/board-sync.ts` | 수정 |
| `skills/orch/scripts/board/board-follow.ts` | 수정 |
| `skills/orch/scripts/board/board-release.ts` | 수정 |
| `skills/orch/scripts/doctor/orch-doctor.ts` | 수정 |
| `skills/orch/tests/github-port-static.spec.ts` | 수정 (영역 넓히기) |
| `skills/orch/tests/questions.spec.ts` | 수정 (메모리 모델) |

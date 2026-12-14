# Phase 05. 가짜 gh 지우기와 정적 테스트 넓히기

**Execution profile**: standard

## 목표

`merge-queue-fakes.ts` 의 `FAKE_GH`, `claims-fake-gh.ts`, 이것을 쓰던 실행기 갈래, 고정 입력 기록의 gh 실행 파일 갈래를 지운다. 정적 테스트가 `skills/orch/scripts` 와 `skills/orch/hooks` 전체를 보고 허용 목록은 설계의 "범위 밖으로 남는 직접 호출" 이다.

**범위 외**: 범위 밖 명령의 테스트(`fb-ci-log.spec.ts`, `test-times-loop.spec.ts`)의 지역 가짜.

## 컨텍스트

**요구사항**: REQ1, REQ5

**근거 문서**: `docs/features/github-port/design.md` 의 "범위 밖으로 남는 직접 호출", "검증 전략" 의 REQ1, REQ5 행

- `tests/fixtures/merge-queue-run.ts` 의 `statefulRun` 은 포트를 거치지 않은 gh 를 `FAKE_GH` 본문으로 답한다. 이 갈래를 지우고 gh argv 는 기록 뒤 종료 코드 97 로 끝낸다.
- 머지 큐와 머지 전 검사 spec 의 진입점 사례는 가짜 gh 실행 파일을 PATH 에 둔다. GitHub 에 닿는 사례는 실행기로 돌리고, 닿지 않는 사례만 실제로 띄운다.
- 고정 입력 기록의 `loop/*`, `cleanup/*` 는 같은 규칙으로 `inproc` 를 붙여 다시 기록하고, 출력과 종료 코드와 상태 파일이 옛 기록과 같은지 본다. `queue/*` 는 같은 사례를 `inproc` 로 옮기거나, `queue-port/*` 가 같은 경로를 지나면 지운다.

## 작업 항목

### 1. 가짜 gh 와 실행 파일 갈래 지우기

### 2. 정적 테스트 넓히기

### 3. 문서

`skills/orch/references/gh-call-budget.md` 에 포트가 `gh()` 위에 있다는 한 줄을 더하고, `docs/code-architecture.md` 에 orch 의 GitHub 경계가 있으면 고친다. `skills/orch/changes/` 에 변경 조각을 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/structure/github-port-static.spec.ts skills/orch/tests/cli/golden.spec.ts skills/orch/scripts/queue/merge-queue.spec.ts skills/orch/scripts/queue/queue-gate.spec.ts
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/merge-queue-fakes.ts` | 수정 |
| `skills/orch/tests/helpers/claims-fake-gh.ts` | 삭제 |
| `skills/orch/tests/fixtures/merge-queue-run.ts` | 수정 |
| `skills/orch/tests/fixtures/golden-run.ts` | 수정 |
| `skills/orch/tests/golden/loop/*` | 신규/수정 (inproc 로 다시 기록) |
| `skills/orch/tests/golden/cleanup/*` | 신규/수정 (inproc 로 다시 기록) |
| `skills/orch/tests/golden/queue/*` | 신규/수정 (inproc 로 옮기거나 지운다) |
| `skills/orch/scripts/queue/merge-queue.spec.ts` | 수정 |
| `skills/orch/scripts/queue/queue-gate.spec.ts` | 수정 |
| `skills/orch/tests/structure/github-port-static.spec.ts` | 수정 |
| `skills/orch/references/gh-call-budget.md` | 수정 |
| `skills/orch/changes/github-port-pr4.patch.md` | 신규 |

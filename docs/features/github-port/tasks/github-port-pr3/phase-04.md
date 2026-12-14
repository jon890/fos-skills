# Phase 04. 상주 루프 테스트를 메모리 모델로 돌린다

**Execution profile**: standard

## 목표

상주 루프 테스트가 가짜 gh 실행 파일 대신 GitHub 메모리 모델로 돈다.
루프 실행기는 루프의 `main` 을 `withGitHub(memory, ...)` 안에서 부르고, 테스트는 gh 명령줄 대신 메모리 모델의 상태와 호출 기록을 본다.

**범위 외**: 정리, 보드, 진단 테스트(phase 5), 머지 큐의 `FAKE_GH` 지우기(PR4).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/github-port/design.md` 의 "테스트 옮기기", "포트를 고르는 자리 (PR1)", DECISION8

- 메모리 모델 명세는 `skills/orch/tests/fixtures/github-memory-main.ts` 의 `MemorySpec`(`state`, `failures`, `currentPr`, `lists`)와 `memoryOf` 다. 호출 기록 줄은 `github-memory.ts` 의 `portCallLine` 이다.
- 루프는 `fixtures/orch-loop-run.ts` 를 script-server 로 같은 프로세스에서 돈다(`serve`, `inProcessTick`). 실제로 띄우는 경로는 `--start`, preload, 신호 테스트다.
- spec 파일마다 gh 답을 꾸미는 도우미가 있다. `orch-loop-harness.ts` 의 `prs()`, `orch-loop-ci.spec.ts` 의 `github()`, `orch-loop-refresh.spec.ts` 의 목록 도우미처럼 `gh.setRules` 를 부르는 함수다.

## 의도 메모

- 루프 실행기는 환경 변수 `GITHUB_MEMORY`(명세 파일)를 매 호출 읽어 `withGitHub` 로 감싸고, 끝나면 호출 기록을 `GITHUB_MEMORY_CALLS` 에 붙인다. 테스트가 호출 사이에 명세 파일을 바꾸면 다음 틱이 바뀐 상태를 본다(가짜 gh 의 규칙 파일과 같은 쓰임).
- 실제로 띄운 루프(`real`, `--start`)도 같은 진입점(`orch-loop-run.ts`)을 거쳐 명세를 읽는다. 진입점이 `GITHUB_MEMORY` 가 없으면 gh 를 띄우지 않고 실패로 남긴다(gh 가둠).
- `orch-loop-run.spec.ts` 의 `gh` 이름 가짜는 함수 가짜 평가기(`stateful-run.ts`)의 계약을 보는 테스트라 GitHub 와 무관하다. 바꾸지 않는다.
- 가짜 gh 호출 수를 세던 단언(`gh.calls()`)은 같은 뜻의 포트 메서드 호출 수로 바꾼다. 예: 규칙 조회 수는 `repos.requiredChecks` 호출 수, `--paginate` 조회는 `pulls.files` 호출 유무다.

## 작업 항목

### 1. 실행기와 도우미

- `skills/orch/tests/fixtures/github-spec.ts`(신규): `writeMemorySpec(file, spec)`, `memoryCalls(file)`(호출 기록 줄을 메서드와 인자로 읽기), PR 행을 `state.prs` 로 옮기는 `prsState(rows)`.
- `fixtures/orch-loop-run.ts`: `serve` 와 진입점이 `GITHUB_MEMORY` 로 `withGitHub` 를 감싼다.
- `fixtures/orch-loop-harness.ts`: `gh = fakeBin(...)` 를 명세 파일로 바꾸고 `prs()` 가 명세를 쓴다. `GH` 는 없는 경로로 둔다.

### 2. 테스트

| 파일 | 바꿀 것 |
|---|---|
| `orch-loop-ci.spec.ts` | `github()` 도우미, 규칙 조회 수와 본문 조회 수 단언 |
| `orch-loop-refresh.spec.ts` | 목록 도우미, 브랜치 갱신 단언(`state.updated`) |
| `orch-loop-auto-merge.spec.ts` | 규칙 도우미, `pr view` 와 `--paginate` 단언 |
| `orch-loop-conflict.spec.ts` | 규칙 도우미 |
| `orch-loop-bot-prs.spec.ts` | 규칙 도우미 |
| `orch-loop-stall.spec.ts` | 가짜 gh 두 곳 |
| `orch-loop-self-update.spec.ts` | 가짜 gh |
| `orch-loop-step-ready.spec.ts` | `writeNodeBin(bin, 'gh', ...)` |
| `loop-slow-tick.spec.ts` | 가짜 gh, 그리고 아래 연결 실패 사례 |
| `orch-loop.spec.ts`, `orch-loop-process.spec.ts`, `orch-loop-process-start.spec.ts`, `orch-loop-process-stop.spec.ts`, `orch-loop-process-race.spec.ts`, `loop-coordinator-replace.spec.ts` | 하네스 `prs()` 를 그대로 쓰므로 하네스 변경으로 통과하는지 돌려 본다 |

- `loop-slow-tick.spec.ts` 에 열린 PR 목록이 연결 실패(`failures['pulls.list'] = [{ kind: 'offline' }]`)면 같은 틱의 남은 포트 호출이 실행 없이 건너뛰어지는(호출 기록에 남지 않거나 `skipped` 로 끝나는) 사례를 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/orch-loop-ci.spec.ts skills/orch/tests/orch-loop-refresh.spec.ts skills/orch/tests/orch-loop-auto-merge.spec.ts skills/orch/tests/orch-loop-conflict.spec.ts skills/orch/tests/orch-loop-bot-prs.spec.ts
node scripts/run-tests.ts skills/orch/tests/orch-loop-stall.spec.ts skills/orch/tests/orch-loop-self-update.spec.ts skills/orch/tests/orch-loop-step-ready.spec.ts skills/orch/tests/loop-slow-tick.spec.ts
node scripts/run-tests.ts skills/orch/tests/orch-loop.spec.ts skills/orch/tests/orch-loop-process.spec.ts skills/orch/tests/orch-loop-process-start.spec.ts skills/orch/tests/orch-loop-process-stop.spec.ts skills/orch/tests/orch-loop-process-race.spec.ts skills/orch/tests/loop-coordinator-replace.spec.ts skills/orch/tests/orch-loop-run.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/github-spec.ts` | 신규 |
| `skills/orch/tests/fixtures/orch-loop-run.ts` | 수정 |
| `skills/orch/tests/fixtures/orch-loop-harness.ts` | 수정 |
| `skills/orch/tests/orch-loop-ci.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-refresh.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-auto-merge.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-conflict.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-bot-prs.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-stall.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-self-update.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-step-ready.spec.ts` | 수정 |
| `skills/orch/tests/loop-slow-tick.spec.ts` | 수정 |

# Phase 01. 상주 루프와 정리의 고정 입력 기록과 gh 호출 차례

**Execution profile**: standard

## 목표

옮기기 전 코드로 상주 루프 한 틱, 정리 한 번, 보드 동기화의 고정 입력 기록을 같은 프로세스 갈래(`inproc`)로 남긴다. 기록에는 출력, 종료 코드, 상태 파일과 `gh()` 에 넘긴 `(args, opts)` 차례가 든다.
phase 3 이 호출을 옮긴 뒤 같은 기록이 그대로 통과하면 출력과 호출 수가 같다는 증거가 된다.

**범위 외**: 포트 메서드(phase 2), 호출부 옮기기(phase 3), 테스트 옮기기(phase 4).

## 컨텍스트

**요구사항**: REQ3, REQ4

**근거 문서**: `docs/features/github-port/spec.md`, `docs/features/github-port/design.md` 의 "PR3 상주 루프와 정리", "검증 전략" 표 REQ3, REQ4 행, "호출 수 비교"

- 같은 프로세스 갈래는 `skills/orch/tests/fixtures/golden-run.ts` 의 `Input.inproc` 와 `golden-inproc.ts` 다. 머지 전 검사 사례는 `golden-gate-cases.ts`, 머지 큐 사례는 `golden-queue-cases.ts` 에 있다. 규칙은 `matchRule`(`modules/testkit/fake-bin.ts`)로 위에서부터 고르고, `times` 로 조회 차례에 따라 답을 바꾼다.
- 지금 `tests/golden/loop/*`, `tests/golden/cleanup/*` 는 가짜 실행 파일로 프로세스를 띄워 `ghCalls` 가 없다. 이 사례는 PR4 가 실행 파일 갈래를 지울 때 정리하므로 그대로 둔다.
- `loop/orch-loop.ts`, `cleanup/cleanup-sweep.ts` 는 `main(argv, runner)` 를 내보낸다. `board/board-sync.ts` 의 `main` 꼴은 코드에서 읽고, runner 를 받지 않으면 `golden-inproc.ts` 의 `withRun` 이 감싼다.

## 의도 메모

- 사례는 이 PR 이 옮기는 호출 경로를 하나 이상씩 지나도록 둔다. 지나지 않는 경로는 phase 4 의 메모리 모델 테스트가 맡는다.
- 루프 틱의 자식(board-sync, 정리)은 `BOARD_SYNC`, `CLEANUP_SWEEP` 를 빈 스크립트로 둬 띄우지 않는다. board-sync 는 따로 사례를 둔다.

## 작업 항목

### 1. `skills/orch/tests/fixtures/golden-loop-cases.ts`(신규) 사례

`golden-queue-cases.ts` 의 꼴을 따르고 `golden-run.ts` 의 `cases()` 가 함께 합친다.

| 사례 | 명령 | 지나는 호출 |
|---|---|---|
| `loop-port/ci-conflict` | `loop/orch-loop.ts --tick` | 열린 PR 목록, 규칙, 체크, base 와 충돌, 머지 보류 본문 조회 |
| `loop-port/offline` | 같음 | 첫 gh 호출이 연결 실패, 뒤 호출이 이번 틱에 건너뛰어진다 |
| `cleanup-port/merged-worktree` | `cleanup/cleanup-sweep.ts` | 저장소 주소, GraphQL 묶음 head 조회, 열린 PR 목록 |
| `cleanup-port/view-timeout` | 같음 | 묶음 조회 실패 뒤 `pr list --head` 가 시간 초과 |
| `board-sync/merged` | `board/board-sync.ts` | PR 상태와 초안 여부 |
| `board-sync/view-fails` | 같음 | PR 상태 조회 실패 |
| `board-sync/last-pr` | 같음(`finish.task_pattern`) | PR 상태, 제목과 브랜치, 열린 PR 목록 |

진단(`doctor/orch-doctor.ts`)의 PR 상태 조회는 멈춘 머지 큐 차례가 있어야 지나 고정 입력으로 꾸미기 어렵다. phase 4 의 `orch-doctor.spec.ts` 가 메모리 모델로 본다.

- 실제로 돌려 보고 지나는 호출과 기대를 맞춘다. 사례가 기대한 호출을 지나지 않으면 규칙과 입력 파일을 고친다.

### 2. 기록 남기기

옮기기 전 코드에서 사례마다 기록을 남긴다. 기존 사례의 기록은 다시 쓰지 않는다.

```bash
node skills/orch/tests/fixtures/golden-run.ts --record --case loop-port/ci-conflict
```

## 검증

```bash
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/loop-port
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/cleanup-port
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/board-sync
node scripts/run-tests.ts skills/orch/tests/golden.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/golden-loop-cases.ts` | 신규 |
| `skills/orch/tests/fixtures/golden-run.ts` | 수정 (사례 합치기) |
| `skills/orch/tests/golden/loop-port/*/input.json` | 신규 |
| `skills/orch/tests/golden/loop-port/*/result.json` | 신규 |
| `skills/orch/tests/golden/cleanup-port/*/input.json` | 신규 |
| `skills/orch/tests/golden/cleanup-port/*/result.json` | 신규 |
| `skills/orch/tests/golden/board-sync/*/input.json` | 신규 |
| `skills/orch/tests/golden/board-sync/*/result.json` | 신규 |

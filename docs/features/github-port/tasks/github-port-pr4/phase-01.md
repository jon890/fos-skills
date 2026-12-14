# Phase 01. 이슈와 맡음의 고정 입력 기록

**Execution profile**: standard

## 목표

옮기기 전 코드로 이슈 동기화와 맡음 명령의 고정 입력 기록을 같은 프로세스 갈래(`inproc`)로 남긴다. 기록에는 출력, 종료 코드, 상태 파일과 `gh()` 에 넘긴 `(args, opts)` 차례가 든다.
phase 3 이 호출을 옮긴 뒤 같은 기록이 그대로 통과하면 출력과 호출 수가 같다는 증거가 된다.

**범위 외**: 포트 메서드(phase 2), 호출부 옮기기(phase 3).

## 컨텍스트

**요구사항**: REQ3, REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "PR4 이슈와 분배, 가짜 gh 지우기", "호출 수 비교"

- 같은 프로세스 갈래는 `skills/orch/tests/fixtures/golden-inproc.ts` 다. 명령의 `main(argv, runner)` 를 부르므로 `board/board-issue.ts`, `board/board-claim.ts` 의 `main` 을 내보낸다(동작은 그대로).
- 사례 꼴은 `golden-loop-cases.ts` 를 따르고 `golden-run.ts` 의 `cases()` 가 합친다.
- 머신 정책은 `ORCH_MULTI_MAC_POLICY` 파일이다(`tests/fixtures/multi-mac.ts` 의 `POLICY` 꼴에 `self` 를 더한다).

## 작업 항목

### 1. `skills/orch/tests/fixtures/golden-issue-cases.ts`(신규)

| 사례 | 명령 | 지나는 호출 |
|---|---|---|
| `issue-port/create` | `board/board-issue.ts --sync` | 저장소 사실, 스펙 내용, 만든 이슈 찾기, 이슈 만들기, Project 넣기(outside) |
| `issue-port/create-fails` | 같음 | 이슈 만들기 실패 |
| `issue-port/project-fails` | 같음 | Project 넣기 실패 |
| `issue-port/close` | `loop/orch-loop.ts --tick --slow` | 이슈 상태, 맡음 댓글과 권한, 완료 댓글 달기, 이슈 닫기 |
| `claim-port/claim` | `board/board-claim.ts` | 로그인, 댓글 읽기, 권한, 댓글 달기, 담당자 |
| `claim-port/permission-fails` | 같음 | 권한 조회가 404 가 아닌 실패 |

실제로 돌려 보고 지나는 호출과 기대를 맞춘다.

### 2. 기록 남기기

```bash
node skills/orch/tests/fixtures/golden-run.ts --record --case issue-port/create
```

## 검증

```bash
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/issue-port
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/claim-port
node scripts/run-tests.ts skills/orch/tests/cli/golden.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/golden-issue-cases.ts` | 신규 |
| `skills/orch/tests/fixtures/golden-run.ts` | 수정 (사례 합치기) |
| `skills/orch/tests/fixtures/golden-loop-cases.ts` | 수정 (`loop` 내보내기) |
| `skills/orch/scripts/board/board-issue.ts` | 수정 (`main` 내보내기) |
| `skills/orch/scripts/board/board-claim.ts` | 수정 (`main` 내보내기) |
| `skills/orch/tests/golden/issue-port/*/input.json` | 신규 |
| `skills/orch/tests/golden/issue-port/*/result.json` | 신규 |
| `skills/orch/tests/golden/claim-port/*/input.json` | 신규 |
| `skills/orch/tests/golden/claim-port/*/result.json` | 신규 |

# Phase 04. 대기열에서 시작하고 중단에서 복구

**Execution profile**: standard

## 목표

대기 목록에 남은 표시한 작업을 루프가 클라우드에서 시작하고, 어느 지점에서 끊겨도 작업이 두 번 시작되거나 사라지지 않게 한다.

**범위 외**: PR 찾기와 알림은 뒤 phase 가 맡는다.

## 컨텍스트

- 잠금은 재시도 잠금, 머신 폴더의 `cloud/launch.lock`, 대기 목록 잠금, 기록 잠금 차례로 잡는다.
- 기록을 대기 목록보다 먼저 쓰고, 실행 시각은 터미널을 열기 전에 적는다.
- 중단된 지점별 처리는 설계의 "실패와 일관성" 표를 따른다.
- 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 기준이다.

**요구사항**: REQ1, REQ3, REQ6

**근거 문서**: `docs/features/orch/cloud-session-launch/spec.md`, `docs/features/orch/cloud-session-launch/design.md`

## 의도 메모

- 되돌린 항목에는 클라우드 표시를 다시 적지 않는다. 틱마다 실패를 되풀이하지 않게 하려는 것이다.
- 켜지 않았고 기록도 없는 저장소는 지금처럼 대기 목록이 없으면 잠그지 않는다.

## 작업 항목

### 1. 대기 항목

`admitLaunch` 가 `cloud` 칸을 적고 `deferLaunch` 가 지운다. 끝나지 않은 기록과 같은 지시서나 브랜치면 잠금 안에서 거절한다. `--resume-remote`, `--base`, `--worktree`, `--task`, `--no-pr`, 원격 선택이 있으면 적지 않고 이유를 낸다.

### 2. 이슈와 보드

준비한 이슈 주소와 `key` 를 대기 항목에 저장한다. 시작할 때 `lib/cloud/board.ts` 가 보드 항목을 만들거나 찾아 `linkPreparedIssue` 로 연결한다. 실패하면 다음 틱에 다시 한다.

### 3. 띄우기 명령

`orch worker launch` 의 앞에서 같은 거절을 하고, `LAUNCH-QUEUED` 줄에 클라우드 판단을 덧붙인다.

### 4. 루프 단계

맥 재시도보다 먼저 복구하고, 재시도 뒤 모자란 자원이 메모리나 worker 상한일 때 등록 순서대로 시작한다. `before-launch` 핸들러가 있는 저장소와 자기 메인이 없는 담당 저장소의 항목은 보내지 않는다. 되돌린 이유는 `lastTry` 와 다른 칸에 둔다.

### 5. 테스트 `skills/orch/scripts/loop/steps/launch-queue-cloud.spec.ts`, `skills/orch/scripts/loop/steps/launch-queue.spec.ts`, `skills/orch/scripts/worker/launch-worker-cloud.spec.ts`

중단 표의 줄마다 그 지점에서 멈춘 뒤 다음 틱을 돌린다. 동시 시작, 맨 앞이 아닌 항목, 정리를 기다리는 항목, 인계한 기능, 꺼 둔 저장소, 띄우기 간격과 Orca 조회 실패, 터미널 거절과 시간 초과, 되돌린 이유의 보존, 이슈 네 경우도 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/loop/steps/launch-queue-cloud.spec.ts skills/orch/scripts/loop/steps/launch-queue.spec.ts skills/orch/scripts/worker/launch-worker-cloud.spec.ts
node scripts/run-tests.ts --tsc-only
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

모두 종료 코드 0 이다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/launch/launch-queue.ts` | 수정 |
| `skills/orch/scripts/loop/steps/launch-queue.ts` | 수정 |
| `skills/orch/scripts/loop/steps/launch-queue-cloud.spec.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/dispatch.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/board.ts` | 신규 |
| `skills/orch/scripts/lib/launch/claim-start.ts` | 신규 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/launch-wait.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-cloud.spec.ts` | 신규 |

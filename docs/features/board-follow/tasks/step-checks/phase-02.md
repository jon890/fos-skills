# Phase 02. 루프의 확인 실행과 배포 뒤 할 일 연동

**Execution profile**: standard

## 목표

루프가 붙은 확인마다 기다릴 PR 의 배포를 본 뒤 명령을 셸 없이 돌려, 통과하면 단계를 끝내고 실패가 30분 이어지면 한 번 알리고 멈춘다.
확인이 붙은 단계는 배포 뒤 할 일 알림과 압축 뒤 사건 목록의 배포 사건에서 빠지고, 통과하면 할 일도 함께 끝난다.

**범위 외**: 확인 정의의 저장과 허용 판정(phase 1).

## 컨텍스트

**요구사항**: REQ12, REQ13, REQ14

**근거 문서**: `docs/features/board-follow/design.md` 의 "배포 뒤 확인" 의 "실행 상태", "판정과 순서", "배포 뒤 할 일과의 관계"

- 맡는 저장소 규칙은 `lib/wait-events.ts` 의 `waitLines` 안에 있다. 항목 하나의 맡는 쪽을 내는 함수로 빼서 두 곳이 쓴다.
- 실행은 `lib/proc.ts` 의 `runGroup(argv, { cwd, timeoutMs, maxBuffer })` 이고 결과 `outcome` 은 `core/wait-events.ts` 의 `GroupOutcome` 이다.
- 배포 판정은 `lib/followups.ts` 의 `deployedNow(repo, merge, deploy, cache)`, 배포 설정은 `lib/milestones.ts` 의 `boardSettings(repo).deploy` 다. 둘 다 gh 조회는 공유 캐시를 거친다.
- 머지 커밋과 머지 시각은 `ghJson(['pr', 'view', N, '--json', 'state,mergedAt,mergeCommit'])` 으로 읽는다(`lib/board-events.ts` 의 `merged` 와 같은 꼴).
- 알림은 `lib/run-notice.ts` 의 `sendNotice` 로 주 Run 에 보낸다.
- 배포 뒤 할 일의 미러 줄은 `lib/followups.ts` 의 `mirrorStep` 이 만든다. 줄 본문이 `배포 뒤 확인 (PR <N>) · ` 로 시작한다.
- `orch followup done` 의 끝내기는 `followup/orch-followup.ts` 의 `done`, `restartFinish` 다.
- 루프 틱의 순서는 `loop/orch-loop.ts` 의 `tick` 이다. `notifyStepReady` 는 빠른 틱과 모든 단계 틱에서 돈다.

## 의도 메모

- 판정은 순수 함수로 두고(`core/step-check.ts` 의 `checkWindow`, `checkPassed`), 입출력은 주입 받아 가짜 시계와 가짜 배포와 가짜 명령으로 테스트한다.
- 상태 파일 쓰기는 `withFileLock` 안에서 읽고 고쳐 rename 한다(`lib/wait-events.ts` 와 같은 방식). 읽지 못하면 그 틱은 돌리지 않는다.
- 명령은 잠금 밖에서 돌리고, 단계를 끝내기 직전에 그 단계가 아직 열렸고 정의의 `attachedAt` 이 같은지 다시 읽는다.
- 통과의 보드 쓰기는 `board.ts step <id> <번호> --auto check:<PR>` 한 번이다. 반영 알림(`BOARD-AUTO`)은 기존 루프 보드 단계가 기록에서 만든다. 통과 알림은 따로 보내지 않는다(DECISION15).
- 할 일 끝내기를 공용 함수로 뺀다. 목록을 끝내고, 보드 미러를 쓰고, 마무리를 다시 띄우는 순서는 `orch followup done` 과 같다.
- 실패 알림 꼴: `STEP-CHECK-FAIL <id> <번호> PR #<N>: <마지막 출력 끝 한 줄>`. 거절 알림 꼴: `STEP-CHECK-REFUSED <id> <번호>: <이유>`. 둘 다 한 번만 보낸다.
- gh 가 끊긴 틱(`ghTickOffline`)에는 돌리지 않는다.

## 작업 항목

### 1. 맡는 저장소 함수 공용화

`lib/wait-events.ts` 에서 `itemOwner(repo, board, item, cache)` 를 export 하고 `waitLines` 가 이를 쓰게 바꾼다. 동작은 그대로다.

### 2. `skills/orch/scripts/lib/step-checks.ts` 신규

- 상태 파일 `<orch 루트>/state/board-checks.json` 의 `<보드 실경로>#<항목>#<번호>#<attachedAt>` 기록 `{ deployedAt, lastRunAt, lastCode, lastOutput, refused, notified, stopped }`. 보드에 없는 정의의 기록은 쓸 때 지운다.
- `checkStepChecks(repo, deps)` 의 순서는 설계 "판정과 순서" 1~5 다. deps 는 `now`, `deployed(merge)`, `merged(pr)`, `execute(argv)`, `notify(kind, text)`, `finishFollowup(pr)`, `log` 를 받는다.
- 결과 `{ passed: string[]; failed: string[]; refused: string[]; errors: string[] }`.

### 3. `skills/orch/scripts/loop/steps/step-checks.ts` 신규와 틱 연결

`tick` 에서 `notifyStepReady` 바로 앞에 부른다. 오류는 `step-checks` 칸으로 보고한다(`reporter`).

### 4. 배포 뒤 할 일

- `core/followups.ts` 의 `dueFollowups(items, checked?)` 가 확인이 붙은 단계를 가리키는 할 일(PR 번호 집합)을 뺀다.
- `lib/followups.ts` 의 `followupTick` 이 보드의 열린 확인 붙은 미러 줄의 PR 을 모아 넘긴다.
- `lib/followups.ts` 에 `finishFollowup(repo, pr, options)` 공용 함수를 두고 `orch followup done` 과 확인 통과가 함께 쓴다. 마무리 다시 띄우기는 `orch-followup.ts` 의 함수를 옮긴다.

### 5. 사건 목록

`lib/board-events.ts` 가 확인이 붙은 열린 단계를 배포 사건(배포 단계와 배포 뒤 할 일 미러 줄)에서 뺀다. 머리 주석의 "확인이 붙은 단계 빼기는 배포 뒤 확인이 더한다" 를 실제 규칙으로 바꾼다.

### 6. 문서

- `skills/orch/references/board.md` 의 "단계 표시" 에 배포 뒤 확인 절. 등록 도구는 인자를 보지 않으므로 쓰기 하위 명령이 있는 도구를 등록하지 않는다는 점을 적는다(DECISION41).
- `skills/orch/references/gh-call-budget.md` 에 확인 명령의 gh 조회(정의마다 60초에 한 번, 30분까지).
- `skills/orch/changes/` 와 `extensions/work-board/changes/` 에 변경 조각.

### 7. 테스트

- `skills/orch/tests/lib-step-checks.spec.ts` 신규: 배포 전 실행 없음, 배포 설정 없는 저장소의 머지 뒤 실행, 첫 통과로 단계 끝냄과 `--auto check`, 30분 재시도 간격과 한 번 알림 뒤 멈춤, 다시 붙이면 처음부터, 배포 뒤에 붙이면 붙인 때부터 30분, 거절 명령의 한 번 알림, 미러 줄 통과는 할 일 끝내기를 부르고 미러가 아닌 단계는 부르지 않음, 다른 저장소가 맡는 항목은 건너뜀.
- `skills/orch/tests/core-followups.spec.ts`, `lib-followups.spec.ts` 에 확인 붙은 할 일의 알림 제외.
- `skills/orch/tests/lib-board-events.spec.ts` 에 확인 붙은 배포 단계 제외.
- `skills/orch/tests/orch-followup.spec.ts` 는 공용 함수로 옮긴 뒤 기존 사례가 그대로 통과하는지 본다.
- `skills/orch/tests/lib-wait-events.spec.ts` 는 기존 사례가 그대로 통과하는지 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/lib-step-checks.spec.ts skills/orch/tests/core-followups.spec.ts skills/orch/tests/lib-followups.spec.ts skills/orch/tests/lib-board-events.spec.ts skills/orch/tests/orch-followup.spec.ts skills/orch/tests/lib-wait-events.spec.ts skills/orch/tests/loop-steps.spec.ts
node scripts/run-tests.ts --tsc-only
claude plugin test .
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/step-checks.ts` | 신규 |
| `skills/orch/scripts/loop/steps/step-checks.ts` | 신규 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 (틱 순서) |
| `skills/orch/scripts/lib/wait-events.ts` | 수정 (맡는 저장소 함수) |
| `skills/orch/scripts/core/followups.ts` | 수정 (확인 붙은 할 일 알림 제외) |
| `skills/orch/scripts/lib/followups.ts` | 수정 (할 일 끝내기 공용 함수) |
| `skills/orch/scripts/followup/orch-followup.ts` | 수정 (공용 함수 사용) |
| `skills/orch/scripts/lib/board-events.ts` | 수정 |
| `skills/orch/references/board.md` | 수정 |
| `skills/orch/references/gh-call-budget.md` | 수정 |
| `skills/orch/tests/lib-step-checks.spec.ts` | 신규 |
| `skills/orch/tests/core-followups.spec.ts` | 수정 |
| `skills/orch/tests/lib-followups.spec.ts` | 수정 |
| `skills/orch/tests/lib-board-events.spec.ts` | 수정 |
| `skills/orch/tests/lib-wait-events.spec.ts` | 수정 (기존 사례 유지 확인) |

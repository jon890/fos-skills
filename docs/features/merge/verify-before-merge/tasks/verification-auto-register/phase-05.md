# Phase 05. 루프의 보충, 중단 기록, 보류 알림

**Execution profile**: deep

## 목표

상주 루프가 자동 머지보다 먼저 빠진 등록을 채우고, 결과 없이 끝난 담당자를 중단으로 적고, 막힌 PR 을 코디네이터에게 한 번 알린다.

**범위 외**: 선택 알림(5번 PR).

## 컨텍스트

틱의 단계는 `StepContext` 와 `StepState` 를 받아 `StepResult` 를 돌려준다(`loop/steps/context.ts`). worker 목록은 `loop/steps/shared.ts` 의 `rowsOf` 가 틱에 한 번만 읽는다.
자동 재시도가 끝난 멈춤은 `state.stalls` 의 `fired` 다. 사용 한도와 일시 중지는 멈춤으로 세지 않는다.
막힌 이유는 `lib/pr/merge-readiness.ts` 의 `checkReadiness` 를 `only: ["verification"]` 으로 불러 구한다. 자동 머지와 같은 판정이다.

**요구사항**: REQ1, REQ8, REQ9

**근거 문서**: `docs/features/merge/verify-before-merge/spec.md`, `docs/features/merge/verify-before-merge/design.md` 의 "루프 단계"

## 의도 메모

- 검증 기록도 표시도 없는 저장소는 파일만 읽는다. GitHub 호출과 자식 프로세스는 늘지 않는다.
- 대상을 아는 보충 실패는 그 PR 만 그 틱의 자동 머지에서 뺀다. 지시서 폴더, 띄우기 기록, 대기열을 읽지 못하면 그 틱의 자동 머지를 건너뛴다.
- 형식이 틀린 지시서는 로그와 오류 이유로만 알린다. 폴더와 파일의 입출력 실패만 그 틱의 자동 머지를 건너뛴다.
- 브랜치마다 지시서 하나가 아니라 표시가 있는 지시서를 모두 본다.
- 머지가 끝난 PR 에 등록했던 지시서는 같은 브랜치의 다음 PR 에 보충하지 않는다. 지시서가 남아 있을 뿐 새 일이 아니다. 머지됐는지는 `merge` 의 `done` 사건으로 보고, 없으면 등록할 후보가 있을 때만 앞 PR 의 상태를 한 번 조회한다.

중단 기준은 이렇다. 담당 worker 가 살아 있는지 모르면 적지 않는다.

| 담당자 | 중단으로 적는 때 |
|---|---|
| worker | dispatch 가 끝났거나, 터미널이 사라졌거나, 자동 재시도가 끝난 멈춤이다 |
| `ended` 로 적힌 worker | 터미널이 사라졌거나 worker 가 반납됐다. dispatch 가 끝나 있는 것은 보지 않는다 |
| 사용 한도나 일시 중지로 멈춘 worker | 적지 않는다 |
| worker 목록에 없는 dispatch | 맡은 Run 의 목록을 읽었는데 없을 때만 적는다. 그 Run 을 모르거나 읽지 못하면 적지 않는다 |
| 코디네이터의 하위 에이전트 | 다른 Run 이 메인으로 확인됐다 |

## 작업 항목

### 1. `loop/steps/verification.ts`

보충, 중단, 알림을 차례로 한다. 알림 기록은 `state/verification-notices.json` 이고 키는 PR, HEAD, 검증 번호, 이유 종류다. 전송에 성공한 뒤에만 적는다.

### 2. `loop/orch-loop.ts`, `loop/steps/context.ts`, `loop/steps/auto-merge.ts`

`runAutoMerge` 앞에 단계를 두고 머리 주석의 "틱" 목록을 함께 고친다. 보충하지 못한 PR 을 `judgeTarget` 에 넘긴다.

### 3. `lib/help/notices.ts`, `loop/steps/errors.ts`

`VERIFICATION-HOLD` 를 할 일이 본문에 있는 알림으로 등록하고, 오류 출처 `verification` 을 공유 출처에 더한다.

### 4. `lib/pr/spec-targets.ts`

표시가 있는 지시서의 경로, 브랜치, PR 번호, 이유와, 읽지 못한 파일의 종류(입출력, 형식)를 돌려주는 함수를 더한다.

### 5. 문서와 변경 조각

`docs/data-schema.md` 에 새 파일과 새 칸을, 설계에 구현하며 정한 내용을 적는다.

### 6. `loop/steps/verification.spec.ts` 와 자동 머지 테스트

표시 셋이 각각 막는지, 새 PR 과 머지된 PR 의 지시서, 보충 실패의 범위, 형식이 틀린 지시서, 같은 브랜치의 둘째 지시서, GitHub 에서 직접 머지한 PR, 통과한 뒤 이어하기한 worker, 옛 띄우기 기록, 끝난 담당자와 Orca 조회 실패, 멈춘 worker, 코디네이터 담당자, 재시작과 전송 실패 뒤의 알림 횟수를 본다.
표시가 없는 PR 의 자동 머지는 단계를 더하기 전과 호출 수가 같은지 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/loop/steps/verification.spec.ts skills/orch/scripts/loop/orch-loop-auto-merge.spec.ts skills/orch/tests/structure/loop-steps.spec.ts skills/orch/tests/structure/docs-contract.spec.ts
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/loop/steps/verification.ts` | 신규 |
| `skills/orch/scripts/loop/steps/verification.spec.ts` | 신규 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 |
| `skills/orch/scripts/loop/steps/context.ts` | 수정 |
| `skills/orch/scripts/loop/steps/errors.ts` | 수정 |
| `skills/orch/scripts/loop/steps/auto-merge.ts` | 수정 |
| `skills/orch/scripts/loop/orch-loop-auto-merge.spec.ts` | 수정 |
| `skills/orch/scripts/lib/help/notices.ts` | 수정 |
| `skills/orch/scripts/lib/pr/spec-targets.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `docs/features/merge/verify-before-merge/design.md` | 수정 |
| `skills/orch/changes/verification-auto-register.minor.md` | 신규 |
| `skills/orch/scripts/lib/pr/last-pr.ts` | 수정 |
| `skills/orch/scripts/lib/pr/last-pr.spec.ts` | 수정 |
| `skills/orch/scripts/lib/launch/launched.ts` | 수정 |
| `skills/orch/tests/helpers/verification-world.ts` | 수정 |

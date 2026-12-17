# Phase 02. 실행 연결과 모델 귀속 검증

**Execution profile**: deep

## 목표

실제 띄우기에서 저장한 배정으로 한도를 확인하고, 최초 선택과 dispatch의 실행 사실을 함께 조회할 수 있게 한다.

**범위 외**: 모델 표와 승인 목록 변경, 자동 승격, 새 화면, 운영 설정 쓰기.

## 컨텍스트

**요구사항**: REQ10, REQ11

**근거 문서**: `docs/features/fair-model-compare/spec.md`, `docs/features/fair-model-compare/design.md`, `docs/features/worker-model-choice/spec.md`, `docs/data-schema.md`

`launch-worker.ts`는 `fillSelectionDefaults`, `selectionReject`, `decideSettings`를 거쳐 시작 인자를 만들고, 현재는 `start` 안에서 `claimAssignment`를 실행한다. `decideSettings`의 한도, 세대, hook 판정은 시작 후보를 받아 재사용할 수 있다. 리뷰 작성자 조회는 GitHub 포트와 `implementerOf`, PR 번호는 `reviewPrOfSpec`를 쓴다. `writeReviewLaunch`는 한도 대체로 같은 제공자가 되었는지 확인한다. `recordLaunch`와 `recordHistory`는 dispatch 이력을 저장하고, 대기열 복구는 이 기록이나 대기 영수증을 재사용한다.

## 의도 메모

- 지시서와 원래 인자 검사를 먼저 통과시킨 뒤 저장된 후보를 내부에서 사용한다. 추천이나 도전자 선택으로 지시서 검사와 모델 표를 바꾸지 않는다.
- 설정이 있는 신규 요청에서 기본 모델의 한도나 설치 상태를 근거로 먼저 거부하면 유효한 도전자가 시작할 수 없다. 선택 후보를 저장한 뒤 그 후보의 실행 가능성을 판정한다.

## 작업 항목

### 1. 원래 CLI 인자에서 조합 옵션의 유무를 읽어 직접 지정 여부를 기본값 채우기 전에 고정한다.

`--agent`, `--model`, `--effort` 중 어떤 값이든 사용자가 준 경우와 지시서의 `pinnedSelection`에 해당하는 수동 선택은 추첨에서 뺀다. 자동 호출은 지시서 기본값을 채우는 경로를 사용한다. 기존 호출이 이미 값을 채웠고 출처를 알 수 없으면 기본으로 처리한다. 대기열의 `launchWaitRequest`가 보관하는 원래 argv를 재사용해 재생 전후 같은 출처를 읽는다. `--preflight`는 난수를 읽거나 최초 배정을 쓰지 않는다. 재실행 사전 확인은 찾을 수 있는 배정을 읽기 전용으로 사용한다. `--task`, `--retry-of`, `--continued-from`, 터미널 재사용은 새 추첨에서 뺀다.
### 2. 실제 시작에서 원래 지시서의 검사를 마친 후, 선택에 따라 에이전트가 달라지는 첫 준비(실행 환경 판정과 지시서 전달 방식 포함) 전에 배정을 확보한다.

워크트리나 보드 확인처럼 배정 키 또는 크기 측정에 필요한 준비를 먼저 마친다. 대기열 진입만으로 시작한 것으로 기록하지 않는다. 잠금 전에 적격 후보 확인용 리뷰 PR 작성자의 실제 제공자를 조회한다. 미상이면 기본으로 진행한다. 리뷰와 보안 리뷰에는 모델 표의 해당 행 제한과 다른 제공자 조건을 적용하고, `riskyWord`에 해당하면 자동 후보에서 Grok을 뺀다. 행 이름 하드코딩으로 추첨을 막지 않는다.
### 3. `decideSettings`에서 원래 인자 검사와 저장된 시작 후보의 한도 판정을 나눈다.

저장된 도전 후보를 첫 후보로 사용하고, 계정 재판독에도 같은 배정을 넣는다. 기존 한도 대체에서 쓰던 후보, 경고와 리뷰 메타데이터를 유지한다. 도전자가 한도 대체 없이 실행돼도 시작 확인 결과에서 실제 모델을 구별할 수 있어야 한다. 일반 재시도는 원래 배정에서 출발하고, 이어 맡기기 여부를 대조하는 `sameSettings`는 이전 요청의 설정을 비교한다. 한도 대체의 출발 모델이 도전자로 남아도 이어 맡기기를 새 작업으로 보지 않는다. 명시적 모델 변경과 이미 열려 있는 터미널은 원래 배정을 유지하면서 실제 실행을 따로 기록한다. 잠금 또는 쓰기 실패 시 기존 후보로 시작하고 확인된 크기나 도전자 실적을 만들지 않는다. 명백한 거절에는 시작 소유권을 풀고, 시작 여부를 모르면 기존 보류와 영수증 복구 경로를 사용한다. 배정 쓰기 실패 뒤 이미 실행한 흔적은 기존 Task와 dispatch 이력, 대기열 복구 경로에서 확인한다. 앞 실행 여부를 확인할 수 없으면 기본 선택을 유지한다. 명령이 대기열에 재등록되기 전에 소유권을 확보한 경로가 있다면 아직 시작하지 않은 소유권을 풀고 저장된 선택은 유지한다.
### 4. `work_id`로 최초 배정과 dispatch를 연결한다.

`launched.ts`의 `Effective`와 읽기 경로에 필요한 선택 필드를 추가해 한도, hook, 모델 세대 또는 명시적 변경으로 달라진 이유를 실행과 함께 읽을 수 있게 한다. 한도 대체의 출발 후보는 저장된 선택으로 남긴다. 영수증에서 실제 모델을 얻지 못하면 기존 실행 증거 확인 경로를 쓰고, 확인되지 않은 값을 실제 모델로 채우지 않는다. 대기, 실패용 기록과 영구 이력의 역할 및 기존 stdout 판정 줄을 유지한다. `docs/data-schema.md`에는 배정과 실행의 조인 키와 변경 이유 위치를, 모델 선택 스펙과 안내에는 자동 배정이 들어가는 순서와 조회 방법을 적는다. `references/launch.md`에는 인자를 생략해 기본값을 사용하는 실행과 직접 지정하는 실행의 차이, 저장과 실행 환경 확인의 순서를 반영한다.
### 5. 배정과 실제 실행의 읽기 경로

`routing-log.ts`에서 연결된 `WorkAssignment.allocation`을 종료 기록으로 옮긴다. dispatch의 기존 `effective` 조합을 유지하고 실행 변경 이유를 별도 선택 필드로 옮긴다. `dashboard-data.ts`의 `activeRecord`도 같은 작업 키로 진행 중 배정을 읽는다. `taskLogJson`이 돌려주는 `GET /api/tasks/log` 응답에 최초 배정과 실행별 변경 이유를 선택 필드로 제공하고, `taskExecutions`에서 기존 실제 모델과 비용 옆에 변경 이유를 반환한다. 옛 종료 기록과 배정 연결이 없는 작업은 미기록으로 읽힌다. 기존 `steps`와 카드 귀속 계약은 유지한다. `docs/data-schema.md`에 상세 응답 필드와 조회 경로를 적는다.

### 6. 실행 경계와 통합 테스트

`launch-worker-launch.spec.ts`, `launch-worker-functions.spec.ts`, `launch-worker-review.spec.ts`, `routing-log.spec.ts`, `dashboard-data.spec.ts`에서 Orca 대역으로 운영 진입점을 실행한다.

배정 파일을 시작 호출 전에 읽어 저장을 확인한다. 직접 지정, 사전 확인, 이어 맡기기, 리뷰 제공자 미상과 충돌, 결제, 잠금 경고, 계정 변경, 저장 실패, 응답 유실, 같은 키 경쟁을 확인한다. 한도로 대체된 합성 작업의 시작, 종료 기록을 수집 경로에 넘겨 실제 모델에 비용, 카드, 실측이 붙는지 확인한다. 실행 이력의 배정과 실행의 차이는 `verification-plan.md`의 통합 사례로 검증한다. 관련 기능 문서를 대조하고 orch 변경 이력 조각을 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/worker/launch-worker-launch.spec.ts skills/orch/scripts/worker/launch-worker-functions.spec.ts skills/orch/scripts/worker/launch-worker-review.spec.ts skills/orch/scripts/loop/steps/launch-queue.spec.ts skills/orch/scripts/lib/usage/routing-log.spec.ts skills/orch/scripts/lib/usage/dashboard-data.spec.ts
node skills/plan/scripts/check_feature.ts docs/features/fair-model-compare/spec.md --design docs/features/fair-model-compare/design.md
node export-only-skills/korean-check/scripts/check.ts --diff HEAD -- docs/data-schema.md docs/features/worker-model-choice/spec.md skills/orch/references/agent-selection.md skills/orch/references/launch.md skills/orch/changes/fair-model-challenger-allocation.minor.md
```

종료 코드 0. 저장한 선택을 실행보다 먼저 확인하고, 한도 대체 뒤에도 최초 선택, 실제 실행, 실행 변경 이유를 같은 작업으로 대조한다.

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/lib/launch/launched.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-launch.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-checks.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-review.spec.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-log.ts` | 수정 |
| `skills/orch/scripts/lib/usage/dashboard-data.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-log.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `docs/features/fair-model-compare/design.md` | 수정 |
| `skills/orch/scripts/lib/usage/routing-challengers.ts` | 수정 |
| `docs/features/worker-model-choice/spec.md` | 수정 |
| `skills/orch/references/agent-selection.md` | 수정 |
| `skills/orch/references/launch.md` | 수정 |
| `skills/orch/changes/fair-model-challenger-allocation.minor.md` | 신규 |

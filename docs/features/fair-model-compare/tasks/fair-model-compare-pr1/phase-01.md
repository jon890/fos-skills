# Phase 01. 최초 배정 당시의 작업 크기 기록

**Execution profile**: standard

## 목표

Orca 실행 전에 최초 입력과 식별자를 고정하고 실행 시작이 확인되면 연결한다.

**범위 외**: 추천과 작업 탭, 도전자 추첨과 모델 선택 변경.

## 컨텍스트

**요구사항**: REQ1

**근거 문서**: `docs/features/fair-model-compare/spec.md`, `docs/features/fair-model-compare/design.md`, `docs/adr/047-fair-routing-cohort-ranking.md`.

`launch-worker.ts`는 `start`에 Orca 인자를 넘긴 뒤 `recordLaunch`와 `recordHistory`를 호출한다. `launch-history.ts`의 `specCounts`는 참고 경로까지 읽는 옛 측정이다. `send-to-worker.ts`가 같은 터미널에 이어 맡기거나 `loop/steps/launch-queue.ts`가 끊긴 실행을 찾아 직접 이력을 쓰는 경로도 있다.

## 의도 메모

- 입력 크기와 결과 PR 크기는 서로 다른 필드로 둔다. 기존 호출자가 쓰는 `specCounts`와 인자, 출력 계약을 유지한다.
- 저장소별 최초 요청 레코드 하나를 원본으로 두고 dispatch에는 그 키를 남긴다. 완료 지시서가 옮겨져도 기록으로 읽을 수 있다.

## 작업 항목

### 1. 최초 입력과 작업 단위 키를 만든다

- `spec-lint.ts`의 `readSpec`에서 담당 선언 판독을, `dispatchDocumentWarnings`에서 계획 참조 탐색과 변경 파일 표 판독을 `lib/spec/dispatch-plan.ts`로 옮겨 지시서 검사와 크기 산정에 함께 쓴다. `readSpecFrontmatter`로 `paths`를 읽고 옛 줄 형식은 `담당:`을 읽는다. 코드 펜스, 참고 링크와 예시를 담당 입력에서 제외한다. 기존 기능 폴더의 `tasks/<계획>`과 지시서가 명시한 orch 인계 폴더 또는 그 `index.json`을 읽는다. 경로가 가리킨 계획의 `index.json`이 명시한 phase 전체를 확인한 뒤 변경 파일 표 첫 열의 고유 경로 수를 사용한다. 빠진 phase 또는 서로 다른 계획을 후보로 남긴 참조는 확정 수를 내지 않는다. 기존 검사에서 읽는 개별 phase와 예전 계획의 경고는 계속 낸다. 디스크와 기준 ref를 읽는 기존 지시서 검사 회귀 사례도 보존한다.
- 새 `work-assignment.ts`에 규칙 판정과 기록 저장을 둔다. 지시서의 `## 할 일`에서 목록의 최상위 담당 항목을 세고 참고 하위 항목은 제외한다. 지시서 및 계획의 원문을 저장하지 않고, 사용한 입력의 경로와 버전 또는 내용 해시를 증거로 둔다.
- 같은 담당 파일의 중복과 줄 번호를 제거하고 참고 링크 및 디렉터리 자체를 제외한다. 아직 없는 파일은 명시 파일 선언 또는 확인 계획의 변경 파일 행으로 판정한다. 디렉터리 범위는 확인 계획이 전체 범위를 덮을 때만 파일 수를 확정한다. 확인할 수 없는 입력이나 명시된 계획을 읽을 수 없는 경우 사유를 남긴다. 증거가 있는 빈 목록의 0과 미기록을 구분한다.
- 분류에 `max(owned_file_count, planned_file_count)`를 쓴다. 계획이 연결되지 않은 때는 담당 파일 수를 쓴다. 할 일 ≤4와 파일 ≤8이면 `small`, 그 밖에서 할 일 ≤5와 파일 ≤12이면 `medium`, 나머지는 `large`다. `input_size`에 세 카운트, `bucket`, 증거 출처, 버전과 미기록 사유를 둔다.
- `state/work-assignments.json`에 `work_id`, `first_requested_at`, 선택 `first_started_at`, `task_row`, `input_size`와 정규화한 저장소 내 브랜치, 지시서 및 보드 식별자(항목과 단계 또는 PR 행)를 기록한다. 동일 요청은 `acquireLock`과 `releaseLock`으로 조회와 생성을 직렬화하고 `atomicWrite`로 저장한다. Task ID가 생기면 연결한다. 새 작업으로 구분할 근거는 새 지시서나 새 보드 행이다.

### 2. 시작과 재시도 경로를 연결한다

- `launch-worker.ts`에서 사전 검사와 실행 허용 판정 뒤, `start` 안의 마지막 계정 확인 뒤 실제 `worker-start` 호출 직전에 스냅샷을 만든다. 기존 start 인자는 유지한다. 재시도와 이어 맡기기는 Task ID와 `retry_of`를 따라 기존 키만 사용한다. 이미 시작한 증거와 최초 입력을 확인하기 어려운 요청은 크기 미기록으로 처리한다.
- 시작 소유권은 저장 단계에서 표시하고 외부 요청 동안 파일 잠금을 풀어 둔다. 기존 Orca 호출의 같은 요청 중복 방지가 확인되지 않으면 미확인 소유권이 있는 동시 요청을 보류한다. 호출 중단 후 Orca Task, dispatch와 로컬 영구 이력을 조회한 뒤 시작 확인을 기록하거나 새로 시작해도 됨이 확인된 경우에만 같은 배정을 재사용한다. 시작을 증명할 수 없는 상태는 `first_started_at`을 비워 둔다.
- 확인된 시작만 `first_started_at`을 최초 한 번 채운다. `LaunchHistory`의 선택 `work_id`를 정상 실행, 이어 맡기기, 대기열 실행 복구에 전달한다. 지시서가 변경되어도 기존 스냅샷을 다시 산정하지 않는다. 기록 저장 실패는 진단을 남기고 기존 기본 실행을 허용하며 확인된 크기로 내보내지 않는다.
- 스키마 문서에 기록의 파일 위치, 쓰는 경로, 잠금, 복구, 선택 필드와 미확인 상태를 추가한다.

### 3. 스냅샷과 실행 경계를 검사한다

`work-assignment.spec.ts`와 `launch-worker-launch.spec.ts`에 한국어 시나리오 이름을 붙인다. `spec-lint.spec.ts`에서 공용 판독의 기존 경고와 인계 계획의 판독을 확인한다. `send-to-worker.spec.ts`와 `launch-queue.spec.ts`에 이어 맡기기 및 중단 복구 기록의 키 보존을 추가한다. 순수 계산과 파일 저장은 고정 시각과 격리 상태 폴더로 검증한다. 실행 경로는 기존 가짜 Runner와 이력 입력을 사용한다. 동시 소유권, 실행 성공, 실패, 중단, Task 발견 뒤 복구, 재시도, 이어 맡기기, 저장 실패를 검증한다.

## 검증

경계값과 계획 우선, 미기록 판정, 재실행 뒤 같은 최초 스냅샷을 확인한다. 타입 검사는 성공해야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/launch/work-assignment.spec.ts skills/orch/scripts/worker/launch-worker-launch.spec.ts skills/orch/scripts/worker/send-to-worker.spec.ts skills/orch/scripts/loop/steps/launch-queue.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/launch/work-assignment.ts` | 신규 |
| `skills/orch/scripts/lib/launch/work-assignment.spec.ts` | 신규 |
| `skills/orch/scripts/lib/launch/launch-history.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-launch.spec.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.ts` | 수정 |
| `skills/orch/scripts/loop/steps/launch-queue.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.spec.ts` | 수정 |
| `skills/orch/scripts/loop/steps/launch-queue.spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec/dispatch-plan.ts` | 신규 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/scripts/lib/launch/launched.ts` | 수정 |

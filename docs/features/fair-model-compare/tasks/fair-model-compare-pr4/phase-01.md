# Phase 01. 승인 정책과 최초 배정 저장

**Execution profile**: deep

## 목표

승인 목록에서 배정 후보를 고르고 최초 작업 키마다 선택을 한 번 저장한다.

**범위 외**: 실제 실행 인자 변경, 모델 표 변경, 운영 설정 쓰기.

## 컨텍스트

**요구사항**: REQ10, REQ11

**근거 문서**: `docs/features/fair-model-compare/spec.md`, `docs/features/fair-model-compare/design.md`, `docs/data-schema.md`

`routingChallengers(row)`는 추천에서 이미 읽는 사용자 승인 목록이다. `claimAssignment`는 저장소별 잠금 안에서 브랜치, 정규화한 지시서 경로, 보드 항목과 단계 또는 PR 행을 대조한다. 기존 Task와 이전 dispatch는 `assignedWorkId`로 찾는다. `settleAssignment`와 `rememberAssignmentReceipt`는 같은 상태를 갱신한다.

## 의도 메모

- 추천은 등록 저장소 전체의 승인 후보를 비교한다. 설계의 배포 순서에 따라 저장소의 `routing.challengers`가 실제 신규 배정에 쓰는 승인 설정이다.
- 배정 복구와 크기 고정이 같은 작업 키를 사용해야 재시도에서 추첨과 크기가 함께 유지된다.

## 작업 항목

### 1. `routing.challengers` 설정 등록

`core/config-keys.ts`와 `core/config-schema.ts`에 선택 설정을 등록한다. 값은 행별 에이전트, 모델, effort 조합 배열이다. effort 기본값은 null로 읽는다. 설정 명령은 형태를 검증하고 실행 경로는 오류를 기본 선택으로 처리한다. 승인 목록의 조합만 실행 대상에 올리고, 누락된 설정이나 행, 빈 목록은 기본 선택으로 처리한다. 잘못된 활성 목록은 이 기능에서 사용할 수 없는 정보로 처리하고 기존 실행의 다른 설정 검사를 유지한다. 현재 승인 조합은 `routingChallengers`에서 확인한다. `routing.challengers` 외의 활성 플래그는 도입하지 않는다. 설정 예시를 제공하고 실제 저장소에 적용하는 작업은 배포 권한을 가진 쪽에 넘긴다.
### 2. 승인 조합과 확률 판정

`lib/usage/routing-challengers.ts`에서 승인 원본을 재사용한다. 활성 설정을 정규화하고 중복 후보와 기본과 같은 조합을 뺀다. 호출자가 전달한 기존 제약을 적용한 뒤 주입한 난수가 0.20 미만이면 도전자를 선택한다. 두 번째 난수로 적격 후보를 균등하게 선택한다. 예외와 입력 미확인 경로에서는 난수를 소비하지 않는다. 정책과 승인 목록 버전은 같은 입력이면 같은 값으로 남기며 후보 키는 추천의 에이전트, 모델, effort 의미를 따른다.
### 3. 최초 배정 잠금과 저장

`lib/launch/work-assignment.ts`에 선택 필드 `allocation`을 둔다. 기본 후보, 선택 후보, `kind`, 정책과 승인 목록 버전, 사유를 저장한다. 신규 판정 콜백을 `claimAssignment`에 넘겨 **기존 기록 확인, 최초 증거 확인, 추첨, 기록 교체**를 같은 잠금 안에서 수행한다. 이 콜백은 로컬 계산만 한다. 기존 배정은 지금의 설정과 별개로 반환한다. 기존 신규 요청의 시작이 확인됐거나 확인을 기다리는 동안 같은 키로 또 시작하지 않는다. 확정된 시작 거절에는 같은 선택을 다시 사용할 수 있고, 기존 Task를 명시해 재시도하는 경로에는 같은 작업 키를 전달한다. 이미 시작한 옛 기록과 첫 실행을 입증할 수 없는 경우에는 추첨하지 않는다. 최초 배정 정보가 없는 옛 행도 읽는다. 실패 후 보류가 풀리더라도 배정을 보존하며, 알 수 없는 시작은 보류 상태를 유지한다.
### 4. 설정과 배정 테스트

`config-schema.spec.ts`, `work-assignment.spec.ts`, `routing-challengers.spec.ts`에서 0.20 경계, 두 후보의 균등한 구간, 승인되지 않은 값, 중복, 기본과 같은 조합, 비어 있거나 잘못된 설정을 확인한다.

병렬 호출은 첫 판정 한 번과 기존 보류 상태를 관찰한다. 시작이 확인된 뒤 온 동일 신규 요청도 기존 배정에 합류한다. 확정된 거절 뒤 재요청과 승인 목록 변경 뒤 재요청은 같은 선택을 읽는다. 보류, 옛 기록, 크기 고정 회귀도 확인한다.
### 5. 설정과 저장 계약 문서

`docs/data-schema.md`에 설정 형식, 설정 부재와 실패 시 처리, 선택 필드와 최초 기록의 보존을 적는다. 기존 필드를 읽는 방법은 유지한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/core/config-schema.spec.ts skills/orch/scripts/config/config-reference.spec.ts skills/orch/scripts/lib/launch/work-assignment.spec.ts skills/orch/scripts/lib/usage/routing-challengers.spec.ts
node export-only-skills/korean-check/scripts/check.ts --diff HEAD -- docs/data-schema.md
```

종료 코드 0. 상한 미만과 상한에서 배정 결과가 갈리고, 동시, 재시도, 옛 자료에서 새 선택이 생기지 않는다.

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/core/config-keys.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.spec.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-challengers.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-challengers.spec.ts` | 신규 |
| `skills/orch/scripts/lib/launch/work-assignment.ts` | 수정 |
| `skills/orch/scripts/lib/launch/work-assignment.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |

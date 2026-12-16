# Phase 02. 종료 PR에 최초 입력과 품질 관측 연결

**Execution profile**: standard

## 목표

종료 PR에 실제로 확인한 최초 입력과 품질을 연결하고 확인한 0을 결측과 구별한다.

**범위 외**: 머지 뒤 재수정은 다음 phase에서 수집한다. 크기별 집계, 비교와 화면은 후속 PR에서 적용한다.

## 컨텍스트

**요구사항**: REQ2, REQ3

**근거 문서**: `docs/features/fair-model-compare/spec.md`, `docs/features/fair-model-compare/design.md`.

Phase 01의 최초 배정 기록을 소비한다. `routing-log.ts`의 `collect`는 `dispatchesFor`로 같은 브랜치 PR의 시간 범위를 나누고 PR을 연 실행을 찾는다. `writeRoutingRecord`는 `routing-log.lock` 아래 PR 번호로 중복 저장을 막는다. 수집에는 기존 토큰, 사용자 대기, 리뷰 정보 기록도 포함된다.

## 의도 메모

- 종료 PR을 연결할 때 브랜치, 시간창은 후보를 좁히는 데 쓴다. 최초 작업의 식별은 시작 기록과 계보로 확인한다.
- 옛 값의 의미가 확인되면 읽는 단계에서 복원하고 기존 JSONL 줄과 기존 독자의 호환성을 보존한다.

## 작업 항목

### 1. 확인된 최초 배정만 종료 PR에 옮긴다

- `routing-log.ts`에서 PR을 연 실행의 검증된 계보를 따라 최초 작업을 찾는다. 종료 범위에 여러 작업이 들어오면 동일 `work_id`나 연결된 Task와 `retry_of`만 같은 작업으로 확인한다. 앞 PR이나 다른 작업의 dispatch를 이 PR 크기 및 새 품질 관측의 증거로 섞지 않는다. 최초 작업이 확인된 종료 PR에만 `work_id`와 확인된 `input_size`를 추가한다.
- 복원 함수는 배정 기록과 최초 dispatch의 영구 `LaunchHistory`에서 증거를 받는다. 배정 기록의 확정 스냅샷을 우선한다. 그보다 오래된 최초 실행 기록에는 당시 dispatch ID와 결합된 지시서 및 연결 계획의 불변 버전(저장소 내 문서라면 커밋 SHA와 경로, 보존 원본이라면 내용 해시와 경로), 또는 동일한 집계 규칙 버전과 계획 유무를 기록한 초기 카운트가 있어야 한다. 문서 증거는 해당 Git 객체나 해시가 일치한 보존 원본으로 읽고 phase 01의 판독에 넘긴다. 초기 카운트는 최초 dispatch, 집계 규칙, 담당 파일 제외 기준과 계획 반영 여부를 모두 증명할 때만 직접 분류한다.
- 현재 `LaunchHistory.spec_todos`와 `LaunchHistory.spec_files`만으로는 해당 조건을 충족하지 않는다. 기존 `spec` 경로의 현재 파일이나 경로 해시를 이름으로 쓰는 `copyWorkerSpec` 사본도 내용 버전의 증거가 아니다. 최초 실행 증거가 없거나, 당시 계획 유무를 모르거나, 문서 버전이 불일치하면 각각의 미기록 사유를 둔다. 당시 자료가 없는 기록의 수를 추산하거나 결과 PR의 `size`를 입력으로 쓰지 않는다. 같은 저장소와 PR 번호를 한 번만 다루고 기존 `size`는 참고용으로 보존한다.
- 옵션 필드와 읽기 경계를 추가해 옛 기록의 미기록을 반환한다. 기존 `routingRecords` 소비자의 순위나 출력 형식은 바꾸지 않는다. 실제 기록으로 보강할 때는 확인된 필드만 병합하며 원본 파일을 일괄 다시 쓰는 명령을 추가하지 않는다.

### 2. 품질 지표마다 조회의 완전성을 확인한다

- 완전한 워크플로 실행, 시도 조회의 `ci_failures`를 재사용한다. 실제 두 시도에서 실패 횟수를 세고 일부 페이지, 시도 오류, 조회 상한, 파싱 실패는 미기록으로 둔다.
- `redispatched`는 종료 전 동일 작업의 시작된 실행 계보를 완전히 확인한 경우에만 둘 이상이면 true, 하나면 false로 기록한다. 끊긴 계보, 시작 미확인은 미기록이다.
- `messages`의 조회 창과 Run, dispatch 양쪽 메시지 병합을 재사용한다. `human_questions`는 동일 작업에서 종료 시각까지 응답을 요청한 worker의 원 질문을 메시지 ID와 스레드로 한 번 세며 회신, 에스컬레이션, 준비 알림을 제외한다. 조회 범위가 모자라거나 원 질문 여부를 판단할 수 없으면 미기록으로 둔다. 기존 사용자 대기, 질문, 비용 집계 필드는 계속 제공한다.
- `ReviewSourceConfig`와 `reviewSources`에 선택 `provider`를 연결한다. 기존 첫 리뷰 지적과 회차를 보존하면서 관측한 리뷰별 출처, 지적 수, 제공자, PR을 연 실제 실행 제공자와의 `same`, `different`, `unknown`을 기록한다. 실제 모델 ID에서 확인한 제공자를 비교한다. `core/model-names.ts`의 `parseModel`이 확인하는 Codex와 Claude를 재사용하고, Grok은 실제 Grok 모델 ID가 확인될 때만 Grok으로 처리한다. 계정명으로 추측하지 않는다. 기존 출처 설정에 제공자가 없거나 실제 모델 제공자가 불명확하면 `unknown`이다. 기존 기록의 과거 제공자를 현재 설정으로 소급 단정하지 않는다.
- 데이터 스키마에 optional 필드와 결측 표현, 리뷰 제공자 설정을 적는다.

### 3. 종료 수집과 옛 기록을 확인한다

`routing-log.spec.ts`와 `config-schema.spec.ts`에서 제공자 값이 있는 설정과 기존 설정의 호환성을 확인한다. 기존 가짜 GitHub와 Orca 응답과 격리 JSONL을 사용한다. 같은 브랜치의 앞뒤 PR, 여러 작업이 겹친 시간창, 최초 증거가 있는 두 복원 경로와 기존 행의 자료 없음, 수정된 사본의 해시 불일치, CI 재실행과 실패, 메시지 중복과 회신, 리뷰 출처 미상을 한국어 시나리오로 확인한다.

## 검증

신규 필드가 확인된 기록에만 채워지며 옛 필드와 독자가 동작해야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-log.spec.ts skills/orch/scripts/core/config-schema.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/usage/routing-log.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-log.spec.ts` | 수정 |
| `skills/orch/scripts/core/config-keys.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/tests/fixtures/routing-fakes.ts` | 수정 |

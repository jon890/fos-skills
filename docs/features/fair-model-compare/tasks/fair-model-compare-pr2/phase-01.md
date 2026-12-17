# Phase 01. 배정 크기별 실측과 종합 순위

**Execution profile**: standard

## 목표

최초 배정 기록에서 작업 종류별 공통 크기 비중을 구하고, 종료 PR에서 후보와 크기별 품질, 비용, 시간 및 종합 순위를 계산한다.

**범위 외**: 명령, 추천 탭, 지시서 검사 연결은 phase 02에서 한다. 측정 수집과 보강, 작업 화면, 실제 도전자 배정은 별도 책임이다.

## 컨텍스트

**요구사항**: REQ5, REQ6, REQ7

**근거 문서**: `docs/features/fair-model-compare/spec.md` "PR 2. 추천"과 결정 표, `docs/features/fair-model-compare/design.md` "공통 실측과 순위 결과", `docs/adr/047-fair-routing-cohort-ranking.md`.

측정 PR #1283은 `lib/launch/work-assignment.ts`의 `WorkAssignment`와 `lib/usage/routing-log.ts`의 `RoutingRecord`에 필요한 필드를 이미 기록한다. 이 phase는 그 필드에 대응하는 좁은 구조 타입을 core에 두고 로컬 파일, GitHub, 계정 API를 읽는 코드를 추가하지 않는다. 경로의 기준은 `skills/orch/scripts/`다.

## 의도 메모

- 기존 `workerOf`, `openerOf`, `mergeMinutes`, `median`, `tokenCost`와 옛 토큰 보정 기능을 재사용한다. 현재 `candidateValues`는 결과 크기와 dispatch 수를 쓰고 비용을 부분 집계한다. 기존 소비자가 전환할 때까지 그 경로와 테스트를 유지한 뒤 phase 02에서 제거한다.
- 가격표의 명시적인 무료 항목과 실제 0 토큰은 집계 가능한 0이다. 토큰이나 단가가 누락된 PR을 0으로 계산하면 비용이 낮아지므로 누락 사유를 남긴다.

## 단계 사이 호출 계약

- `routing-candidates.ts`에 `collectRoutingCohorts(assignments: AssignmentSample[], records: CohortRecord[], eligible: { defaults: Worker[]; challengers: Worker[] }, row: string, opts: { now: number; prices: Prices; factor: number | null }): RoutingCohorts`를 추가한다. `AssignmentSample`은 최초 배정의 식별자, 시작 시각, 행, 확정 크기를 담는다. `CohortRecord`는 기존 `CandidateRecord`에 입력 크기와 새 품질 관측 필드를 더한다.
- `RoutingCohorts`에는 `row`, `period: { from: number; until: number }`, `size_weights: Record<Bucket, number> | null`, `candidates: CohortCandidate[]`를 둔다. `Bucket`은 `small | medium | large`이고 시간 경계는 밀리초다. 후보는 `Worker`와 `in_table`, `eligible`, `by_size`, `by_repo`, 전체 참고 실측을 포함한다. 각 크기 칸에는 비용, 머지 시간과 품질 값, 비용을 아는 머지 수를 둔다. 지표 형식은 `{ value: number | null; observed: number; missing: number; missing_reasons: Record<string, number> }`다.
- `routing-score.ts`에 `rankRoutingCohorts(cohorts: RoutingCohorts): RoutingRecommendation`을 추가한다. 앞 결과의 행, 기간과 비중을 그대로 전달하고 `candidates`의 각 후보에 `rank`, `weighted_cost`, `weighted_minutes`를 숫자 또는 null로 더한다. `verdict`와 `issues`에는 판정 문구와 크기, 지표별 결측 및 초과 근거를 둔다. `recommendations`에는 표시 순서대로 공동 1위 후보를 담는다. 호환 `top`과 화면의 행 선택 목록은 phase 02 조회 경로에서 더한다.

## 작업 항목

### 1. `core/routing-candidates.ts`에 크기 비중과 칸별 집계 추가

- `work_id`, `first_started_at`, `task_row`, `input_size.bucket`을 받는다. 등록 저장소의 입력을 모은 뒤 같은 `work_id`를 한 번 센다. 원하는 행과 유효한 시작 시각 및 확정된 크기만 사용한다. `WINDOW_MS`로 한 번 구한 `(now - 28일, now]` 창을 두 집합에 적용한다. 배정은 시작 시각을, PR은 머지되거나 닫힌 시각을 사용한다. 시작하지 않은 요청과 크기 미기록은 비중에서 빠지고, PR이 없는 시작 작업은 들어간다. 분모가 0이면 비중 부재를 결과에 전한다.
- 종료 PR은 저장소 식별자와 PR 번호로 중복을 제거한다. 닫힌 기록과 머지 기록이 겹치면 머지를 쓴다. `input_size.bucket`만 크기 칸에 넣고 `size.bucket`은 결과 변경량 참고로 다룬다. 크기가 미기록인 옛 PR은 전체 참고 실측에 남겨 근거를 볼 수 있게 한다. 등록 저장소별 참고값도 유지한다.
- 기본과 승인 후보를 주입받아 `canonicalModel`, `canonicalEffort`, `sameCandidate`로 후보 키를 맞추고 기록에만 있는 후보도 반환한다. 후보가 연 PR의 품질과 시간을 각 칸에 붙이고 실행별 비용은 실제 실행 후보에 붙인다. PR을 연 실행은 `openerOf`의 기존 귀속을 따른다. 다른 후보가 이어받아 비용만 쓴 칸도 사라지지 않게 한다.
- CI 실패, `redispatched`, `human_questions`, `follow_up`을 지표마다 따로 집계한다. 거짓과 0은 관측값이다. 재수정은 머지된 원 PR의 `complete`만 관측하고 `prs`가 비었는지로 0 또는 1을 계산한다. 진행 중인 관찰과 조회 불가를 사유별로 센다. 머지하지 않은 PR은 재수정, 머지 시간 관측 모집단에서 제외한다. `first_review`와 `review_observations`의 지적 수 및 제공자 관계는 참고로 남긴다. 모든 칸의 지표에 `value`, `observed`, `missing`과 사유별 건수를 반환한다. 집계값은 표본이 적어도 제공한다.
- 토큰 조회가 일부 실행에서만 성공한 PR은 전체 비용 관측에서 제외한다. 새 기록의 토큰 미관측과 증거가 있는 옛 PR 합산 토큰을 구별한다. 낡은 Codex 세션 토큰의 보정은 `core/task-cost.ts`의 기존 규칙을 따른다. 단가 누락은 해당 후보의 그 PR 비용을 미관측으로 둔다. 같은 후보의 모든 실행 비용을 PR 단위로 합쳐 머지 없이 닫힌 PR까지 분자에 넣는다. 분모는 비용을 아는 머지 PR 가운데 그 후보가 연 PR 수다. 비용 관측 수는 그 후보의 비용을 전부 확인한 고유 PR 수다.

### 2. `core/routing-score.ts`에 칸 판정과 종합 순위 추가

- 각 양의 비중 칸에서 CI 실패 평균 0.5, 재배정 비율 30%, 재수정률 20%, 질문 평균 2 이하여야 한다. `design`, `hard-design`, `ui-design`의 질문은 4까지 허용한다. 필수 품질 지표마다 관측 5건을 요구한다. 비용은 관측 5건 이상과 비용을 아는 머지 PR이 필요하다. 지표별 기준 초과와 자료 부족을 함께 수집한다. 한 칸이라도 기준을 충족하지 못하면 후보에 종합 순위를 매기지 않는다.
- 적격 후보의 칸별 비용에 공통 비중을 곱해 더한다. 최저 비용의 105% 이하만 시간 비교 묶음에 넣고, 최저가가 0이면 0 비용만 묶는다. 묶음의 모든 후보가 양의 비중인 모든 칸에서 머지 시간 관측을 5건 이상 가졌으면 칸별 `mergeMinutes` 중앙값을 같은 비중으로 합쳐 묶음 안의 순서를 정한다. 부족한 후보가 하나라도 있으면 묶음 전체가 비용 순서를 쓴다. 묶음 밖은 비용 순서다. 해당 비교값이 같으면 공동 순위를 부여하고 표시는 정규화 후보 키로 정렬한다.
- 결과는 각 후보의 칸별 값과 사유, 종합 비용, 시간 비교값, 순위, 전체 공동 1위 집합을 담는다. 크기 비중이 없거나 적격 후보가 없으면 추천 집합은 비운다. 순위 함수의 입력과 출력에 계정 한도 필드를 넣지 않는다.

### 3. 집계 및 순위 테스트

- `core/routing-candidates.spec.ts`에서 배정 집합과 종료 집합의 날짜 경계, 배정 중복, 닫힘과 머지 중복, PR 없는 시작, 오래된 크기 미기록, 다른 행과 여러 저장소를 고정 입력으로 검증한다.
- `core/routing-score.spec.ts`에서 4건과 5건, 각 상한의 초과와 경계, 양의 비중 칸 하나의 결측, 0 비중 칸, 비용 0, 105%와 바로 바깥, 시간 부족, 공동 순위를 검증한다. 인수 검증의 기대값을 계산한 집계 테스트와 연결한다.

## 검증

집계와 순위 테스트가 통과해야 한다. 60%, 30%, 10% 공통 비중 입력에서 후보 A의 1, 4, 12달러는 3달러, 후보 B의 2, 5, 13달러는 4달러여야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/core/routing-score.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/core/routing-candidates.ts` | 수정 |
| `skills/orch/scripts/core/routing-candidates.spec.ts` | 수정 |
| `skills/orch/scripts/core/routing-score.ts` | 수정 |
| `skills/orch/scripts/core/routing-score.spec.ts` | 수정 |

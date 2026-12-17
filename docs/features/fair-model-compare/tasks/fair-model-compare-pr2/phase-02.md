# Phase 02. 공통 순위를 명령과 추천 탭, 지시서 검사에 연결

**Execution profile**: standard

## 목표

같은 시각과 기록으로 만든 추천 결과를 CLI, 추천 탭, 지시서 검사에 제공한다. 공동 1위와 보류 근거를 읽을 수 있게 하고 계정 한도는 실제 실행에서 확인한다.

**범위 외**: 작업 탭의 모델 카드와 상세 경로, 도전자 배정 설정과 추첨, 최초 선택 기록 변경은 PR 3과 PR 4가 맡는다.

## 컨텍스트

**요구사항**: REQ8

**근거 문서**: `docs/features/fair-model-compare/spec.md` "PR 2. 추천", `docs/features/fair-model-compare/design.md` "공통 실측과 순위 결과"와 "PR 나눔", `docs/adr/047-fair-routing-cohort-ranking.md`.

Phase 01의 `collectRoutingCohorts`와 `rankRoutingCohorts`를 순서대로 호출한다. `dashboard-data.ts`의 `recommendation`, `candidatesJson`, `topFor`가 기존 순위에 연결된다. `spec-lint.ts`는 CLI JSON으로 순위를 읽고 launch 내부에서는 `fixedRecommend`로 결과를 받는다. `launch-worker.ts`의 `recommended`는 이력 필드이고 실제 실행 후보는 별도 한도 판정으로 정해진다.

## 의도 메모

- 승인 후보는 `design.md` 승인 목록의 실행용 사본을 추천 조회에만 둔다. 모델 표의 기본값과 지시서의 모델 허용 정책을 유지한다. PR 4가 승인 목록을 운영 설정으로 옮길 때 추천도 그 입력을 사용한다.
- 지시서에 전달하는 추천은 공동 1위 전체를 사용한다. CLI JSON의 `top`과 기존 launch 이력의 `recommended`에는 정해진 표시 순서의 첫 후보를 남겨 기존 읽기 경로와 맞춘다.

## 작업 항목

### 1. `lib/usage/dashboard-data.ts`를 공통 추천 조회로 전환

- 등록 저장소를 `listRepos`의 주 checkout 기준 중복 제거로 읽는다. 추천 스냅샷에는 `workAssignments`의 최초 배정과 `routingRecords`의 종료 기록을 같은 `ctx.now`로 묶는다. 추천의 범위는 등록 저장소 전체와 최근 4주다. 작업 탭의 기간과 저장소 필터는 여기 전달하지 않는다. 기존 가격표와 보정값을 집계에 제공한다.
- `lib/usage/routing-challengers.ts`에 승인 목록만 행별로 둔다. `modelPolicies`와 목록을 phase 01 집계에 주입하고 후보 키를 정규화한다. 현재 추천이 쓰는 캐스팅 대신 `RoutingRecord`에서 필요한 관측 필드를 타입으로 연결한다.
- 목록 조회 오류, 등록 경로 접근 실패, 종료 기록 또는 최초 배정 읽기 오류는 추천 경로에 전한다. 정상적으로 없는 상태 파일은 빈 자료로 읽는다. 기존 `listRepos`와 `loadRepo`가 오류를 빈 목록으로 바꾸는 곳에서 추천에 필요한 실패 상태를 보존한다. 다른 탭의 부분 조회 동작은 기존대로 유지한다.
- 결과를 `row`, 기간, `size_weights`, `candidates`, `recommendations`, 호환용 `top`으로 맞춘다. `candidatesJson`은 기존 행 목록과 기본 행 선택을 제공한다. `topFor`는 5초 예산과 조회 실패 시 안내 생략을 유지하며 공동 1위 집합을 반환하도록 바꾼다. 판독 단계마다 남은 예산을 확인한다.
- `routing-recommend.ts`, `dashboard/orch-dashboard.ts`, `launch-worker.ts`에서 추천용 `limitStateReader`와 `Context.limits` 연결을 제거하고 사용처가 사라진 보조 함수와 옛 점수 경로를 제거한다. 개요의 주간 한도, 작업 탭과 진단에 쓰는 헬퍼, launch의 계정 한도 대체는 계속 쓴다.

### 2. 명령과 추천 탭에서 공통 결과를 표시

- `routing/routing-recommend.ts`의 `--row`, `--json`과 종료 코드 2인 사용법 오류를 유지한다. 정상적인 판단 보류는 종료 코드 0, 빈 `recommendations`, `top: null`을 반환한다. 조회 실패는 사유를 합성해 종료 코드 1로 보인다. JSON은 공통 결과를 담고 텍스트는 비중, 실측과 관측 수, 보류나 초과 사유, 공동 1위를 표시한다. 기존 `ROUTING-RECOMMEND-TOP` 끝줄은 호환 `top`을 쓴다.
- `dashboard/orch-dashboard.ts`의 `/api/candidates`를 유지한다. `dashboard/page.html`의 `candidates`에서 서버가 준 순위와 공동 1위를 표시하고, 크기별 품질, 비용, 시간 값과 관측 수 및 사유를 읽는다. 숫자 0과 미기록을 구별하고 관찰 중 및 기준 초과를 표시한다. 점수와 한도 표기는 추천 탭에서 제거하고, 조회 실패는 기존 응답 오류 경로로 표시한다.

### 3. 지시서 검사와 실행 이력 연결

- `spec/spec-lint.ts`의 `liveRecommend`, `fixedRecommend`, `recommendWarnings`가 공동 1위 집합을 소비하게 한다. CLI JSON의 `recommendations`가 있으면 빈 집합도 그대로 적용하고, 그 필드가 없는 옛 JSON에서만 `top`을 한 후보로 감싼다. `--recommended`의 기존 단일 후보 및 `none` 입력을 유지한다. 추천 결과를 현재 모델 표로만 다시 확인하던 검사는 승인 목록도 포함하도록 맞춘다. 추천 안내와 기존 선택 허용 검사는 다른 경로로 유지한다.
- 공동 1위 가운데 하나를 골랐거나, 순위 보류, 조회 실패, 시간 초과이면 추천 경고를 생략한다. 그 밖의 선택에는 공동 1위와 선택 사유를 안내하되 추천 경고의 기존 종료 동작을 유지한다.
- `worker/launch-worker.ts`의 `launchTop`과 `lintGate`는 전체 집합을 넘기고 이력에는 첫 후보를 쓴다. 로컬 조회가 없는 원격 실행의 안내 생략 경로도 유지한다. 기존 테스트 대역으로 한도 소진 시 실제 실행 후보가 바뀌어도 순위와 이력 기준은 같음을 확인한다.

### 4. 문서와 통합 검증

- `docs/features/smart-routing/spec.md`의 REQ11, REQ16~REQ19와 관련 결정에 새 스펙을 연결한다. `design.md`의 "후보 값과 점수"와 조회 계약에서는 새 설계로 연결하고 바뀐 계약의 안내를 맞춘다. `skills/orch/references/agent-selection.md`는 공통 추천과 실제 계정 한도의 적용 위치를 가리킨다. 설계와 ADR-047에 확정된 규칙은 해당 문서를 원본으로 둔다. orch 변경 이력 조각을 추가한다.
- 고정 시각, 가격, 배정, 종료 PR 입력을 공유한 CLI와 추천 API 테스트에서 공통 필드가 같은지 확인한다. 추천 화면의 표시는 `orch-dashboard.spec.ts`에서 로컬 서버가 반환한 실제 `page.html`의 스크립트를 `node:vm`에서 실행해 확인한다. 자동 시작인 `init()` 호출을 제어하고 `document.createElement`와 `Node`를 테스트 대역으로 주어 `candidates`가 만든 표의 셀을 검사한다. API 응답과 같은 자료에서 공동 1위 두 후보의 추천 표시, CI 0의 관측 수, 미기록 및 관찰 중 사유, 기준 초과, 보류 문구를 확인한다. 조회 실패는 로컬 HTTP 응답과 화면 오류 경로를 확인한다. 지시서 검사와 launch는 기존 Orca 대역을 사용한다. 같은 값으로 옛 순위와 새 순위를 동시에 유지하는 코드는 제거하고 공통 헬퍼의 기존 테스트는 유지한다.

## 검증

CLI, 로컬 대시보드, 지시서 검사와 실행 이력 테스트가 통과해야 한다. 이후 변경 경로의 검사 목록과 결과, 플러그인 검사를 확인한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/core/routing-score.spec.ts skills/orch/scripts/lib/usage/dashboard-data.spec.ts skills/orch/scripts/routing/routing-recommend.spec.ts skills/orch/scripts/dashboard/orch-dashboard.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts skills/orch/scripts/worker/launch-worker-checks.spec.ts
node scripts/run-tests.ts --changed --list
node scripts/run-tests.ts --changed
claude plugin test .
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/core/routing-candidates.ts` | 수정 |
| `skills/orch/scripts/core/routing-candidates.spec.ts` | 수정 |
| `skills/orch/scripts/core/routing-score.ts` | 수정 |
| `skills/orch/scripts/core/routing-score.spec.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-challengers.ts` | 신규 |
| `skills/orch/scripts/lib/usage/dashboard-data.ts` | 수정 |
| `skills/orch/scripts/lib/usage/dashboard-data.spec.ts` | 수정 |
| `skills/orch/scripts/routing/routing-recommend.ts` | 수정 |
| `skills/orch/scripts/routing/routing-recommend.spec.ts` | 수정 |
| `skills/orch/scripts/dashboard/orch-dashboard.ts` | 수정 |
| `skills/orch/scripts/dashboard/orch-dashboard.spec.ts` | 수정 |
| `skills/orch/scripts/dashboard/page.html` | 수정 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-checks.spec.ts` | 수정 |
| `docs/features/smart-routing/spec.md` | 수정 |
| `docs/features/smart-routing/design.md` | 수정 |
| `skills/orch/references/agent-selection.md` | 수정 |
| `skills/orch/changes/fair-model-recommendation.patch.md` | 신규 |

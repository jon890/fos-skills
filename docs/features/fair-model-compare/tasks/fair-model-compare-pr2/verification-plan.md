# 공정한 모델 비교 추천 인수 검증 계획

## 검증 실행

측정 PR #1283이 포함된 checkout에서 고정 시각 및 가격표와 임시 등록 저장소 자료를 사용한다. 아래 명령의 경로는 저장소 루트 기준이다. 통합 사례는 CLI와 HTTP 응답의 공통 필드를 대조한다. 추천 탭은 로컬 서버가 반환한 HTML의 표시 코드를 같은 응답 자료와 DOM 대역으로 실행한다. 실행 한도 사례는 기존 Orca 테스트 대역에서 실행한다.

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ5 | 두 등록 저장소에 최초 배정 10개와 중복 기록, 기간 경계, 다른 행, 시작 전 및 PR 없는 작업. 각 후보의 실제 크기 분포가 다른 종료 기록 | `node --test skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/core/routing-score.spec.ts`로 배정과 종료 입력을 함께 계산 | 확정한 시작 작업만 한 번씩 세고 PR 없는 시작도 포함한다. 공통 비중 60%, 30%, 10%를 적용해 비용 1, 4, 12달러인 A는 3달러, 2, 5, 13달러인 B는 4달러다. 종료 PR은 종료 시각으로 자른다. 옛 PR의 결과 크기는 구간을 채우지 않는다. 현재 기본 후보와 승인 도전자만 순위가 가능하고 다른 후보 실측은 보인다 | 고정 로컬 자료 | worker | 없음 (phase 01 구현 완료 후 실행) | PR 전 |
| REQ6 | 같은 칸에서 지표별 유효 관측 4건과 5건, 확정된 0, 미기록, 관찰 중, 조회 불가. 기준값과 바로 위의 값. 설계 행과 구현 행 | `node --test skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/core/routing-score.spec.ts`로 각 지표 관측 수와 판정 확인 | 4건은 보류, 5건은 기준으로 판정한다. CI 0.5, 재배정 30%, 재수정 20%, 질문 2회 또는 설계 계열 4회는 통과한다. 초과 지표를 이름과 값으로 보인다. 머지 후속 여러 건은 원 PR 한 건으로 센다. 리뷰 지적 수나 제공자 관계를 바꿔도 판정이 같다 | 고정 로컬 자료 | worker | 없음 (phase 01 구현 완료 후 실행) | PR 전 |
| REQ7 | 비용을 아는 고유 PR 5건에 머지 없는 종료, 같은 후보 재실행, 다른 후보 비용 조각 포함. 토큰 및 단가 누락, 명시적 0, 105% 경계, 시간 미관측 및 동률 자료 | `node --test skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/core/routing-score.spec.ts skills/orch/scripts/worker/launch-worker-checks.spec.ts`로 비용, 순위, 실행 한도 대체 확인 | 관측이 4건이거나 비용을 아는 머지 PR이 0건이면 순위를 내지 않는다. 같은 후보 비용 2+3달러의 머지 PR, 2달러의 머지 PR 세 건과 1달러의 닫힌 PR이면 5건을 관측하고 12/4로 3달러다. 다른 후보 조각은 별도로 남긴다. 최저 10달러일 때 10.50달러까지 시간으로 비교하고 10.51달러는 비용 순이다. 최저가 0이면 비용 0끼리 비교한다. 시간은 대기를 뺀 크기별 중앙값의 가중 합이다. 60%, 30%, 10%에서 중앙값 10분, 30분, 50분은 종합 20분이다. 필수 시간 관측이 부족하면 묶음 전체가 비용 순이며 비교값이 같으면 공동 순위다. 한도 변경은 실제 실행 대체에만 반영된다 | 고정 로컬 자료 및 Orca 대역 | worker | 없음 (phase 02 구현 완료 후 실행) | PR 전 |
| REQ8 | 양의 비중 칸 하나가 부족한 후보, 기준 초과와 부족이 겹치는 후보, 비중이 없는 행, 공동 1위가 있는 행, 읽기 실패 자료 | `node --test skills/orch/scripts/lib/usage/dashboard-data.spec.ts skills/orch/scripts/routing/routing-recommend.spec.ts skills/orch/scripts/dashboard/orch-dashboard.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts skills/orch/scripts/worker/launch-worker-checks.spec.ts`로 CLI, 추천 API, 지시서 검사, launch 경로를 비교하고 실제 추천 탭 코드가 만든 DOM 셀 검사 | 추천 집합, 비중, 순위와 근거가 같다. 양의 비중 칸이 부족하면 판단 보류와 기존 칸 실측을 동시에 보인다. 기준 초과와 부족 사유가 함께 남는다. 비중이나 순위를 얻을 수 없으면 추천 집합은 비고 `top`은 null이다. 공동 1위는 모두 추천하며 호환 `top`은 표시 순서 첫 후보다. 공동 1위를 하나 골랐거나 판단 보류 또는 조회 실패면 지시서에서 경고하지 않는다. 추천 탭에서 관측된 0과 미기록, 재수정 관찰 중과 기준 초과를 각각 표시하며 공동 1위 두 후보에 추천 표시가 붙는다. CLI와 화면은 조회 실패 사유를 표시한다. 추천은 작업 화면 필터에 영향받지 않는다 | 고정 로컬 자료와 읽기 전용 테스트 서버 | worker | 없음 (phase 02 구현 완료 후 실행) | PR 전 |

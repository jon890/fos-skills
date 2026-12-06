# CI 테스트 시간 기록 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 가짜 gh 가 끝난 실행 둘(하나는 shard job 이 cancelled)을 낸다 | `skills/orch/tests/test-times-loop.spec.ts` 의 기록 사례 | 끝까지 돈 실행만 기록에 한 줄, 끊긴 실행은 건너뜀 목록 | 임시 폴더와 가짜 gh | worker | 없음 | PR 전 |
| REQ1 | 기준 브랜치 main | PR2 머지 뒤 main CI 3회, `orch test-times top` | 파일 목록이 나온다 | 실제 저장소 CI | 코디네이터 | 머지 뒤 플러그인 갱신과 test_times.workflow 설정 | PR 뒤 |
| REQ2 | 기록 3회, 5회, 4주 전 4회와 5회 | `skills/orch/tests/test-times-core.spec.ts` | 절대 기준과 느려짐이 설계대로 걸린다 | 순수 함수 | worker | 없음 | PR 전 |
| REQ2 | 보드 대역에 항목 없음, wait, doing, done | `skills/orch/tests/test-times-loop.spec.ts` | 만들기, 목록 바꾸기, 건드리지 않기, 닫은 뒤 기록으로 다시 열기 | 임시 보드 파일 | worker | 없음 | PR 전 |
| REQ3 | 마지막 주간 알림이 8일 전, 1일 전 | `skills/orch/tests/test-times-loop.spec.ts` | 8일 전이면 상위 10개와 로컬 한 줄을 보내고 1일 전이면 보내지 않는다 | 임시 폴더 | worker | 없음 | PR 전 |
| REQ4 | 설정에 file_sec 60 | `skills/orch/tests/test-times-core.spec.ts` | 60초 기준으로 판단, 키 없으면 120 | 순수 함수 | worker | 없음 | PR 전 |
| REQ9 | Gradle, Playwright JUnit XML 표본 | `skills/orch/tests/test-times-core.spec.ts` | 묶음별 시간과 실패가 읽힌다 | 순수 함수 | worker | 없음 | PR 전 |
| REQ10 | 9주 전 줄과 3주 전 줄이 있는 기록 | `skills/orch/tests/test-times-lib.spec.ts` | 더할 때 9주 전 줄만 지워진다 | 임시 폴더 | worker | 없음 | PR 전 |

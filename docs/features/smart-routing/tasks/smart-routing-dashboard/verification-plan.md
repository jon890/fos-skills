# 로컬 대시보드 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ6, REQ7 | 가짜 `gh` 를 PATH 앞에 둔 임시 저장소 | `skills/orch/tests/orch-dashboard.spec.ts` 를 돌리고, 직접 `orch dashboard --port <빈 포트>` 를 띄워 주소 줄과 Ctrl+C 종료를 본다 | 주소 한 줄, GET 200, POST 405, 잘못된 Host 403, 포트 충돌이면 `DASHBOARD-PORT-BUSY` 와 종료 코드 1, `gh` 호출 없음 | 로컬 맥, 임시 폴더 | worker | 없음 | PR 전 |
| REQ8, REQ9, REQ10, REQ12, REQ15 | 가짜 기록을 넣은 임시 저장소 둘과 기록 없는 저장소 하나 | `skills/orch/tests/dashboard-data.spec.ts` 를 돌린다 | 저장소 고르기에 "기록 없음", 기간과 저장소에 따라 카드와 목록이 바뀜, 한도 카드는 저장소와 무관, 빈 값은 이유 | 로컬 맥, 임시 폴더 | worker | 없음 | PR 전 |
| REQ11, REQ13, REQ14 | 가짜 기록 | `skills/orch/tests/routing-candidates.spec.ts`, `task-timeline.spec.ts`, `token-diagnosis.spec.ts` 를 돌린다 | 후보 실측 값과 크기 구간 참고 값, 시간순 처리 로그, 패턴별 작업과 추정 비용 | 로컬 맥 | worker | 없음 | PR 전 |
| REQ21 | 임시 홈의 세 제공자 세션 파일 | `skills/orch/tests/coordinator-tokens.spec.ts` 를 돌린다 | 코디네이터 세션 턴만 기간 안에서 한 번씩 센다 | 로컬 맥, 임시 폴더 | worker | 없음 | PR 전 |
| REQ6, REQ7, REQ8, REQ9, REQ10, REQ11, REQ12, REQ13, REQ14, REQ15, REQ21 | 가짜 기록을 둔 임시 orch 루트와 `ORCH_DASHBOARD_REPOS` | 서버를 띄워 브라우저로 네 탭과 처리 로그 펼침을 열고 스크린샷을 찍는다 | 네 탭이 값과 이유를 그리고 실제 저장소 이름이 없다 | 로컬 맥, 브라우저 | worker | 없음 | PR 전 |
| REQ6, REQ7 | 이 맥의 실제 등록 저장소와 기록 | `orch dashboard --port <빈 포트>` 를 띄우고 이 맥의 LAN 주소로 접속을 시도한 뒤, 화면을 새로고침하기 전후로 각 orch 루트 `state/` 의 파일 목록과 수정 시각을 비교한다 | LAN 주소 접속 거부, 새로고침해도 파일이 바뀌지 않음, 네 탭이 실제 기록으로 그려짐(스크린샷은 찍지 않는다) | 로컬 맥 | worker | 없음 | PR 전 |
| REQ13 | 진행 중인 이 작업 자체의 띄우기 기록 | 실제 기록으로 띄운 화면에서 진행 중 줄을 펼친다 | 띄우기와 질문 시각이 보인다 | 로컬 맥 | worker | 없음 | PR 전 |

# 기능 이슈 추적 인수 검증 계획

## 인수 검증 계획

테스트 이름은 모두 한국어 시나리오 이름이다. 실행 결과만 보고 무엇이 깨졌는지 알 수 있게 한다.

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1, REQ3 | 임시 저장소, `issues.enabled` 참, 공개 저장소 대역 gh, 목표 절이 있는 스펙, 낱말 목록 | `node scripts/run-tests.ts skills/orch/tests/issues.spec.ts` 의 만들기 사례 | 만들기 인자에 스펙 제목, 목표 두 문장, 스펙 링크가 있고 맡음 댓글과 보드 `issue` 칸이 생긴다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ1 | 스펙 PR 머지로 `feature` 칸이 채워진 항목 | `node scripts/run-tests.ts skills/orch/tests/issues-sync.spec.ts` 의 첫 틱 사례 | 첫 루프 틱에 이슈가 생긴다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ1, REQ6 | 설계부터 시작하는 지시서 | `node scripts/run-tests.ts skills/orch/tests/launch-issue.spec.ts` | 이슈가 worker 시작 전에 생기고 지시서 줄에 `이슈:` 안내가 있으며 보드 칸은 연결 뒤 채워진다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ2 | 설정 없음, 비공개 타인 소유, 조회 실패, `self` 없음 | `issues.spec.ts` 의 저장소 조건 사례 | 만들기 호출이 없고 이유가 한 번만 나온다. 조회 실패는 다음에 다시 판단한다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ3 | 낱말 목록의 낱말이 든 제목과 본문, 빈 목록 | `issues.spec.ts` 의 낱말 사례 | 만들기 호출이 없고 `ISSUE-LEAK` 에 위치만 있으며 낱말은 출력에 없다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ4 | 요청 기록이 있는 항목 | `issues.spec.ts` 의 요청 사례 | 요청 조회 글과 응답에 이슈가 있고 만들기 인자에 요청 제목과 보낸 저장소가 없다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ5 | done, 삭제, 인계 뒤 삭제, 다른 맥이 맡음, 보드 읽기 실패 | `issues-sync.spec.ts` 의 닫기 사례 | 완료 닫기에는 PR 목록 댓글이 있고, 계획 안 함 닫기는 알림이 가며, 인계와 다른 맥 항목은 닫지 않는다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ6 | 닫는 낱말, 링크 없음, 다른 번호, 먼저 연 PR, 바른 본문 | `node scripts/run-tests.ts skills/orch/tests/core-merge-readiness.spec.ts` | 닫는 낱말과 빠진 링크는 준비됨을 막고, 먼저 연 PR 의 빠진 링크와 바른 본문은 통과한다 | 단위 테스트 | worker | 없음 | PR 전 |
| REQ7 | `issues.project` 설정, 대역 실패 | `issues.spec.ts` 의 Project 사례 | `project item-add` 인자가 맞고, 실패 뒤 이슈와 항목이 남고 알림이 가며 `orch board issue` 가 다시 넣는다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ8 | 진행 중인 항목, 다른 쪽이 맡은 이슈 | `issues.spec.ts` 와 `launch-issue.spec.ts` 의 붙이기 사례 | 붙이면 보드에 링크가 보이고, 다른 쪽이 맡았으면 거절하고 보드가 그대로이며 worker 를 시작하지 않는다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ9, REQ10 | 두 맥 협업의 맡음 테스트 | `node scripts/run-tests.ts skills/orch/tests/claims.spec.ts skills/orch/tests/claims-start.spec.ts` 와 `issues.spec.ts` 의 맡음 호출 사례 | 기존 맡음 테스트가 통과하고 만들기와 붙이기 직후 맡음 댓글이 달린다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ1, REQ5 | 테스트용 공개 저장소 | 실제 GitHub 에서 이슈 만들기와 닫기를 한 번 한다 | 이슈가 생기고 맡음 댓글이 있으며 항목 완료 뒤 닫힌다 | 실제 GitHub 테스트 저장소 | 코디네이터 | 머지 뒤 플러그인 갱신 | PR 뒤 |

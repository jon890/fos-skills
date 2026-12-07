# 기능 이슈 추적 인수 검증 계획

## 인수 검증 계획

개발 테스트(phase 의 spec 파일)는 함수와 경계를 본다. 아래 인수 검증은 사람이 쓰는 명령(`orch board issue`, `orch config set`, `orch request show`, 상주 루프 틱, 띄우기 준비, 머지 전 검사)을 실제로 불러 관측한다.
대역 gh 를 쓰는 행은 임시 저장소와 임시 orch 루트에서 명령을 부르는 절차이고, 실제 GitHub 효과는 마지막 세 행이 코디네이터 확인으로 본다.
개발 테스트 이름은 모두 한국어 시나리오 이름이다. 실행 결과만 보고 무엇이 깨졌는지 알 수 있게 한다.

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1, REQ3, REQ9 | 임시 저장소, `orch config set issues.enabled true`, 목표 절이 있는 스펙을 대역 gh 의 기본 브랜치에 둠, 그 뒤 보드에 기능 항목 추가 | `orch board issue <항목>` | `ISSUE-CREATED` 줄, 대역 gh 의 만들기 인자에 스펙 제목과 목표 두 문장과 스펙 링크, 맡음 댓글과 담당자, 보드 `issue` 칸과 맡은 쪽 표시 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ1 | 스펙 PR 머지로 `feature` 칸이 채워진 항목 | 루프 이슈 단계를 한 번 부른다 | 그 틱에 이슈가 생기고 주 Run 알림 줄이 남는다 | 임시 폴더, 대역 gh, 가짜 orca CLI | worker | 없음 | PR 전 |
| REQ1, REQ6 | 설계부터 시작하는 지시서 | 띄우기 함수(`prepareIssue`, 지시서 줄 만들기, `linkPreparedIssue`)를 띄우기 순서대로 부른다 | 이슈가 worker 지시서 줄보다 먼저 생기고 지시서 줄에 `이슈:` 안내가 있으며 보드 칸은 연결 뒤 채워진다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ2 | 설정 없음, 비공개 타인 소유, 저장소 조회 실패, 머신 정책 `self` 없음 | 각 경우 `orch board issue <항목>` 을 두 번 | 만들기 호출이 없다. 설정 없음은 gh 호출이 없다. 조회 실패는 두 번째에 다시 판단한다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ3 | 낱말 목록의 낱말이 든 제목과 본문, 빈 목록 | `orch board issue <항목>` | 만들기 호출이 없고 `ISSUE-LEAK` 에 위치만 있으며 낱말은 출력에 없다. 보드 항목은 그대로 있다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ4 | 요청 기록이 있는 기능 항목과, 받기만 한 요청 항목 | `orch board issue <항목>` 뒤 `orch request show <번호>` | 기능 항목의 요청 조회 글과 응답에 이슈가 있고 만들기 인자에 요청 제목과 보낸 저장소가 없다. 받기만 한 요청 항목에는 이슈가 없다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ5 | done, 중간 PR 머지(doing), 두 틱 연속 삭제, 인계 뒤 삭제, 다른 맥이 맡음, 보드 읽기 실패 | 루프 이슈 단계를 틱마다 부른다 | 완료 닫기에는 PR 목록 댓글이 있고, 중간 PR 머지로는 닫히지 않으며, 계획 안 함 닫기는 알림이 가고, 인계와 다른 맥 항목과 보드 읽기 실패에서는 닫지 않는다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ6 | 이슈를 연결한 항목과 PR, 닫는 낱말 본문, 링크 없는 본문, 바른 본문 | `checkReadiness` 를 머지 전 검사 범위로 부른다 | 닫는 낱말과 빠진 링크는 준비됨을 막고, 이슈보다 먼저 연 PR 의 빠진 링크와 바른 본문은 통과한다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ7 | `issues.project` 설정, 대역의 `project item-add` 실패 | `orch board issue <항목>` 을 실패 상태로 한 번, 대역을 고친 뒤 한 번 | 첫 번째는 이슈와 항목이 남고 `ISSUE-PROJECT-FAIL`, 두 번째는 `ISSUE-PROJECT-ADDED` | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ8 | 진행 중인 항목, 다른 쪽이 맡은 이슈, 지시서 `이슈: 7` 줄 | `orch board issue <항목> --attach 7`, 띄우기 준비 | 붙이면 보드에 링크가 보이고 새 이슈 만들기가 없다. 다른 쪽이 맡았으면 `CLAIM-REFUSED`, 보드 그대로, worker 시작 없음 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ9, REQ10 | 이 기능이 만든 이슈, 두 맥 협업의 맡음 명령 | `orch board unclaim <항목>` 뒤 `orch board claim <항목> --check`, 넘김 댓글을 단 뒤 루프 이슈 단계로 항목 삭제를 두 틱 본다. 기존 `claims.spec.ts`, `claims-start.spec.ts` 도 돌린다 | 놓음 뒤 보드에 "맡은 쪽 없음" 이 보이고, 넘기는 중인 이슈는 `ISSUE-CLOSE-HOLD` 로 닫지 않는다. 기존 맡음 테스트가 통과한다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ1 | 만들기 응답을 놓치는 대역, 같은 항목을 두 프로세스가 동시에 | `orch board issue <항목>` 을 다시 부르고, 두 프로세스로 동시에 부른다 | 두 경우 모두 이슈가 하나다 | 임시 폴더와 대역 gh | worker | 없음 | PR 전 |
| REQ1, REQ5, REQ9 | 테스트용 공개 저장소에서 `issues.enabled` 를 켬 | 실제 GitHub 에서 기능 항목에 이슈를 만들고 항목을 완료한다 | 이슈가 생기고 맡음 댓글과 담당자가 있으며 항목 완료 뒤 PR 목록 댓글과 함께 닫힌다 | 실제 GitHub 테스트 저장소 | 코디네이터 | 머지 뒤 플러그인 갱신 | PR 뒤 |
| REQ6 | 같은 테스트 저장소의 이슈 연결 항목 PR, 본문에 `이슈:` 줄 | 그 PR 을 머지한다 | 머지 뒤에도 이슈가 열려 있다 | 실제 GitHub 테스트 저장소 | 코디네이터 | 머지 뒤 플러그인 갱신 | PR 뒤 |
| REQ7 | 같은 테스트 저장소에 `issues.project` 를 적고 gh 토큰에 project 권한 | 새 기능 항목에 이슈를 만든다 | 그 Project 에 새 이슈가 보인다 | 실제 GitHub 테스트 저장소 | 코디네이터 | 머지 뒤 플러그인 갱신 | PR 뒤 |

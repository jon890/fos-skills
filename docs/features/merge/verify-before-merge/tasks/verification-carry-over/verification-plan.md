# 앞 통과를 이어 쓰는 설정의 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ11 | 설정이 없는 저장소와 겹친 PR | `node scripts/run-tests.ts skills/orch/scripts/lib/verification/commit.spec.ts skills/orch/scripts/core/merge-readiness.spec.ts` 를 돌리고 기존 테스트의 기대값 변경을 `git diff origin/main` 으로 본다 | 기존 기대값을 바꾸지 않고 모두 통과한다 | git 가짜 테스트 | worker | 없음 | PR 전 |
| REQ11 | 설정을 켠 저장소, 조건을 하나씩 어긴 이력(충돌, 다른 줄, 합치기 전 HEAD, 실패한 CI, 경로, 라벨) | 위 두 테스트와 `skills/orch/scripts/lib/pr/merge-readiness.spec.ts` 의 이어 쓰기 사례를 돌린다 | 어긴 경우마다 막히고 모두 맞으면 통과한다 | git 가짜 테스트 | worker | 없음 | PR 전 |
| REQ11 | 설정을 켠 저장소의 겹친 PR 을 머지 큐와 넘김으로 처리 | `node scripts/run-tests.ts skills/orch/scripts/queue/steps/carry.spec.ts` | 큐가 기준 브랜치를 합치고 새 HEAD 의 CI 뒤에만 머지한다. 넘긴 PR 은 합치지 않고 돌려준다 | 가짜 GitHub 테스트 | worker | 없음 | PR 전 |
| REQ11 | 실제 git 으로 만든 임시 저장소에 이름 변경, 옮긴 문서, 먼저 들어온 같은 변경, 바이너리 이력 | 임시 스크립트로 `judgeVerifiedCommit` 을 부른다 | 가짜 git 테스트와 답이 같다 | 임시 폴더의 실제 git | worker | 없음 | PR 전 |
| REQ11 | 이어 쓴 통과의 기록 | `node scripts/run-tests.ts skills/orch/scripts/verification/orch-verification.spec.ts` | 상태 조회에 이어 쓴 이유가 보이고 설정이 없으면 출력이 그대로다 | 가짜 GitHub 테스트 | worker | 없음 | PR 전 |

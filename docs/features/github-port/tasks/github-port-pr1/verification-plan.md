# GitHub 포트 PR1 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 옮긴 영역 파일 목록 | `node scripts/run-tests.ts skills/orch/tests/github-port-static.spec.ts` 를 돌린다. 이 테스트에는 합성 소스에 직접 호출을 넣어 검사가 실패하는 사례가 있다 | 지금 영역 파일은 통과하고 합성 사례는 걸린다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ2 | 녹화(`tests/fixtures/github-recorded`)와 같은 사실의 메모리 상태 | `node scripts/run-tests.ts skills/orch/tests/github-contract.spec.ts` 를 네트워크 없이 돌린다 | 두 구현의 사실 값과 실패 값이 같고, gh 구현의 `(args, opts)` 가 녹화와 같다 | 로컬 워크트리, 네트워크와 GitHub 인증 없이(`GH_CONFIG_DIR` 를 빈 임시 폴더로 두고 `GH_TOKEN` 을 지운다) | worker | 없음 | PR 전 |
| REQ3 | phase 1 에서 옮기기 전 코드로 남긴 `tests/golden/gate/*` | `node skills/orch/tests/fixtures/golden-run.ts` 를 옮긴 커밋에서 돌린다 | 성공, gh 실패, 시간 초과 사례의 출력 글자, 종료 코드, 상태 파일이 기록과 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 같은 고정 입력 기록의 `ghCalls` | phase 1 커밋과 PR HEAD 에서 `golden-run.ts` 를 돌리고 `ghCalls` 를 비교한다. `gh-tick.spec.ts`, `gh-budget.spec.ts`, `lib-gh.spec.ts` 를 돌린다 | `gh()` 의 `(args, opts)` 차례가 같다. 틱 건너뛰기, 캐시, 호스트 테스트가 통과한다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ5 | phase 4 의 대상 테스트 | 대상 테스트를 돌린다. `gate-memory-run.ts` 의 실행기는 gh argv 를 받으면 기록하고 실패하며, 테스트가 그 기록이 비었는지 단언한다 | 테스트가 통과하고 가짜 gh 호출이 0번이다. 예외는 `queue-gate-run.ts` 로 남긴 리뷰 요청 댓글 사례뿐이다 | 로컬 워크트리 | worker | 없음 | PR 전 |

# GitHub 포트 PR3 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | PR1~PR3 영역 파일 목록 | `node scripts/run-tests.ts skills/orch/tests/github-port-static.spec.ts` 를 돌린다. 합성 소스에 직접 호출을 넣어 검사가 실패하는 사례가 함께 돈다 | 영역 파일은 통과하고 합성 사례는 걸린다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ3 | phase 1 에서 옮기기 전 코드로 남긴 `tests/golden/loop-port/*`, `cleanup-port/*`, `board-sync/*` | `node skills/orch/tests/fixtures/golden-run.ts` 를 PR HEAD 에서 돌린다 | 루프 한 틱, 연결 실패 틱, 정리 한 번, 조회 시간 초과, 보드 동기화(머지, 조회 실패, 마지막 PR 판정) 사례의 출력 글자, 종료 코드, 상태 파일이 기록과 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 같은 고정 입력 기록의 `ghCalls` | phase 1 커밋과 PR HEAD 에서 `golden-run.ts` 를 돌려 사례마다 `ghCalls` 를 비교한다 | `gh()` 의 `(args, opts)` 차례가 사례마다 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 새 메서드의 합성 계약 시나리오(옛 호출 리터럴로 적은 `calls`) | `node scripts/run-tests.ts skills/orch/tests/github-contract.spec.ts skills/orch/tests/gh-port.spec.ts` 를 네트워크 없이 돌린다 | 두 구현의 결과가 같고 gh 구현의 `(args, opts)` 가 옛 리터럴과 같다 | 로컬 워크트리, 네트워크와 GitHub 인증 없이(`GH_CONFIG_DIR` 를 빈 임시 폴더로 두고 `GH_TOKEN` 을 지운다) | worker | 없음 | PR 전 |
| REQ4 | 메모리 모델로 꾸민 틱 안 연결 실패 | phase 4 의 `loop-slow-tick.spec.ts` 연결 실패 사례를 돌린다 | 첫 연결 실패 뒤 같은 틱의 남은 포트 호출이 실행 없이 건너뛰어지고 다음 틱에는 다시 읽는다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ5 | phase 4, 5 의 대상 테스트 | 대상 테스트를 돌리고, 영역 테스트 파일에 가짜 gh 실행 파일(`fakeBin(.., 'gh'`, `FAKE_GH`)이 남지 않았는지 찾는다 | 테스트가 통과하고 영역 테스트가 가짜 gh 를 띄우지 않는다 | 로컬 워크트리 | worker | 없음 | PR 전 |

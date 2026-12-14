# GitHub 포트 PR4 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 허용 목록(설계 "범위 밖으로 남는 직접 호출") | `node scripts/run-tests.ts skills/orch/tests/structure/github-port-static.spec.ts` 를 돌린다. 합성 소스에 직접 호출을 넣은 사례가 함께 돈다 | `skills/orch/scripts` 와 `skills/orch/hooks` 의 허용 목록 밖 파일에 직접 호출이 없고 합성 사례는 걸린다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ3 | phase 1 에서 옮기기 전 코드로 남긴 `tests/golden/issue-port/*`, `claim-port/*` | `node skills/orch/tests/fixtures/golden-run.ts` 를 PR HEAD 에서 돌린다 | 이슈 만들기, 닫기, 만들기 실패, 맡음, 권한 조회 실패 사례의 출력 글자, 종료 코드, 상태 파일이 기록과 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 같은 기록의 `ghCalls` | phase 1 커밋과 PR HEAD 에서 기록을 돌려 비교한다 | `gh()` 의 `(args, opts)` 차례가 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 새 메서드의 계약 시나리오 | `node scripts/run-tests.ts skills/orch/scripts/lib/github/github-contract.spec.ts` 를 네트워크 없이 돌린다 | 두 구현의 결과가 같고 gh 구현의 `(args, opts)` 가 옛 리터럴과 같다 | 로컬 워크트리, `GH_CONFIG_DIR` 빈 임시 폴더, `GH_TOKEN` 없음 | worker | 없음 | PR 전 |
| REQ5 | phase 4, 5 의 대상 테스트 | 대상 테스트를 돌리고 `git grep -n "FAKE_GH\b\|claims-fake-gh" skills/orch` 로 남은 곳을 찾는다 | `merge-queue-fakes.ts` 가 `FAKE_GH` 를 내보내지 않고 `claims-fake-gh.ts` 가 없으며, 남은 것은 범위 밖 명령 테스트의 지역 상수뿐이다 | 로컬 워크트리 | worker | 없음 | PR 전 |

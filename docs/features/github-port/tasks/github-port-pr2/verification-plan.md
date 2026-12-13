# GitHub 포트 PR2 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | PR1, PR2 영역 파일 목록(훅 포함) | `node scripts/run-tests.ts skills/orch/tests/github-port-static.spec.ts` 를 돌린다. 합성 소스에 직접 호출을 넣어 검사가 실패하는 사례가 함께 돈다 | 영역 파일은 통과하고 합성 사례는 걸린다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ3 | phase 1 에서 옮기기 전 코드로 남긴 `tests/golden/queue-port/*`, `finish/*`, `review-request/*`, `review-spec/*`, `gate/rereview-comment` | `node skills/orch/tests/fixtures/golden-run.ts` 를 PR HEAD 에서 돌린다 | 머지 성공, HEAD 불일치 거절, 쌓인 PR 의 base 옮기기 실패, base 비교, 재리뷰 댓글, 마무리, 조회 실패와 시간 초과 사례의 출력 글자, 종료 코드, 상태 파일이 기록과 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 같은 고정 입력 기록의 `ghCalls` | phase 1 커밋과 PR HEAD 에서 `golden-run.ts` 를 돌려 사례마다 `ghCalls` 를 꺼내 비교한다 | `gh()` 의 `(args, opts)` 차례가 사례마다 같다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ4 | 옮긴 명령을 실제 프로세스로 띄운다. `GH` 를 받은 argv 와 `GH_HOST` 를 파일에 적고 고정 JSON 을 내는 shim 으로 둔다 | phase 1 커밋과 PR HEAD 에서 `worker/worker-report.ts --ready 42 --head <sha>`, `spec/review-spec.ts <번호>`, `queue/review-request.ts <번호>` 를 같은 입력으로 띄우고 shim 기록을 비교한다 | 두 커밋의 gh argv, 차례, `GH_HOST` 가 같다. 운영 경로가 `GH` 실행 파일 바꾸기를 그대로 따른다 | 로컬 워크트리, 임시 저장소 | worker | 없음 | PR 전 |
| REQ4 | 새 메서드의 합성 계약 시나리오(옛 호출 리터럴로 적은 `calls`) | `node scripts/run-tests.ts skills/orch/tests/github-contract.spec.ts skills/orch/tests/gh-port.spec.ts` 를 네트워크 없이 돌린다 | 두 구현의 결과가 같고 gh 구현의 `(args, opts)` 가 옛 리터럴과 같다 | 로컬 워크트리, 네트워크와 GitHub 인증 없이(`GH_CONFIG_DIR` 를 빈 임시 폴더로 두고 `GH_TOKEN` 을 지운다) | worker | 없음 | PR 전 |
| REQ4 | 메모리 모델로 꾸민 쌓인 PR | `merge-queue.spec.ts` 의 "쌓인 PR" 사례와 "update-branch 뒤 새 HEAD 로 머지한다" 사례를 돌린다 | base 를 옮긴 PR 은 다시 조회한 목록에서 빠지고, 브랜치 갱신 뒤 다시 읽은 HEAD 로 머지한다 | 로컬 워크트리 | worker | 없음 | PR 전 |
| REQ5 | phase 4 의 대상 테스트 | 대상 테스트를 돌린다. 실행기는 포트를 거치지 않은 gh argv 를 `FAKE_GH_CALLS` 에 적고, 이 PR 이 옮긴 명령이 거기 나오면 실패한다. `tests/fixtures/queue-gate-run.ts` 가 없는지 본다 | 테스트가 통과하고 옮긴 명령의 가짜 gh 호출이 0번이며 `queue-gate-run.ts` 가 없다 | 로컬 워크트리 | worker | 없음 | PR 전 |

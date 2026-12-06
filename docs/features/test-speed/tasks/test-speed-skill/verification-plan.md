# test-speed 스킬 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ5 | 이 브랜치의 플러그인 | `claude plugin validate . --json`, `claude plugin test .`, `node scripts/check-skill-docs.ts test-speed` 를 돌린다 | 셋 다 종료 코드 0 | 로컬 작업 공간 | worker | 없음 | PR 전 |
| REQ5 | `orch test-times top` 출력, 없으면 2026-12-06 실측의 느린 파일 가운데 2개(`skills/orch/tests/orch-loop.spec.ts` 같은 자식 프로세스 테스트) | 스킬의 1, 2단계를 따라 파일마다 원인 분류 표(references/causes.md)의 분류와 고치는 방법을 적어 본다 | 파일마다 분류 하나 이상과 고치는 방법이 나오고, 3, 4단계가 references/checks.md 의 확인 기준으로 이어진다 | 로컬 작업 공간 | worker | 없음 | PR 전 |
| REQ5 | `skills/orch/tests/fixtures/test-times/gradle.xml`, `playwright-firefox.xml` | references/tools.md 의 Gradle, Playwright 절대로 묶음별 시간을 읽고 명령 전체를 띄우는 확인을 세는 법을 따라 본다 | 두 결과 파일에서 묶음 단위(테스트 클래스, spec 파일)와 시간을 얻는 방법과 직접 세는 법이 문서에 있다 | 로컬 작업 공간 | worker | 없음 | PR 전 |
| REQ6 | 이 저장소의 테스트 | `node scripts/check-subcommand-tests.ts --json` 으로 확인이 1개인 하위 명령 하나를 고른다. `git worktree add` 로 만든 임시 사본에서 그 테스트의 해당 호출 줄을 지우고 `node scripts/check-subcommand-tests.ts --repo <사본>` 을 돌린 뒤 사본을 지운다 | 원본에서는 `ZERO` 줄 목록과 `UNMAPPED` 줄(명령 표에 없는 진입 스크립트)과 `결과:` 요약이 나오고, 사본에서는 고른 하위 명령이 `ZERO` 줄에 새로 나온다 | 로컬 작업 공간 | worker | 없음 | PR 전 |
| REQ6 | references/checks.md | 문서를 읽는다 | 동작 불변, 빼거나 줄인 확인 목록의 PR 본문 꼴, 하위 명령마다 자식 프로세스 확인 하나 남기기, 점검 명령의 알려진 한계가 있다 | 로컬 작업 공간 | worker | 없음 | PR 전 |

# 도구별 시간 얻기와 확인 세기

SKILL.md 의 1단계(찾기)에서 기록이 없을 때와 4단계(확인)에서 fos-skills 밖의 저장소일 때 읽는다.
기록의 묶음 단위는 결과 파일이 내는 그대로다. node 실행기는 파일, Gradle 은 테스트 클래스, Playwright 는 spec 파일이다.

## node 실행기(fos-skills 의 `scripts/run-tests.ts`)

- 시간: 실행이 끝나면 결과 폴더의 `summary.txt` 에 파일마다 시간이 남는다. 몇 개만 다시 재려면 파일을 넘긴다.

```bash
node scripts/run-tests.ts skills/orch/scripts/board/board-edit.spec.ts
```

- 기록이 없을 때: `node --test` 를 파일 하나씩 돌려 `duration_ms` 를 본다.
- 확인 세기: `node scripts/test-runner/check-subcommand-tests.ts` 를 쓴다(`checks.md`). 새 테스트가 프로세스를 띄우지 않는지는 CI 의 `check-no-process-tests` 가 본다.

## Gradle

- 시간: `./gradlew test --profile` 이 `build/reports/profile/` 에 작업별 시간을 낸다. 테스트 클래스별 시간은 `build/test-results/test/*.xml` 의 JUnit XML 에서 `<testsuite name=… time=…>` 로 읽는다.
- CI 기록: CI 가 JUnit XML 을 artifact 로 올리면 orch 설정 `test_times` 절에 `workflow`(CI workflow 파일 이름), `artifact`(artifact 이름 glob, 기본 `test-times-*`), `format: junit` 을 두고 `orch test-times top` 으로 본다. `workflow` 가 없으면 기록 단계가 꺼지고, artifact 이름이 기본값과 다르면 기록을 찾지 못한다. 키의 뜻은 `docs/data-schema.md` 의 설정 표가 갖는다. 올리지 않으면 그 저장소 메인 세션에 요청한다.
- 확인 세기: 명령 전체를 띄우는 확인은 애플리케이션을 띄우는 테스트(`@SpringBootTest`, `MockMvc` 로 컨트롤러 전체를 부르는 테스트)다. 공개 엔드포인트나 CLI 명령마다 그런 테스트가 하나 남는지 `grep -rln "@SpringBootTest" src/test` 와 엔드포인트 목록을 대조해 직접 센다.

## Playwright

- 시간: `npx playwright test --reporter=json` 의 `suites[].specs[].tests[].results[].duration` 이나 `--reporter=junit` 의 `<testsuite>` 시간을 spec 파일별로 더한다.
- CI 기록: Gradle 과 같다. JUnit reporter 결과를 artifact 로 올리고 `test_times` 절의 `workflow`, `artifact`, `format: junit` 을 맞춘다.
- 확인 세기: 명령 전체를 띄우는 확인은 실제 화면을 여는 e2e 테스트다. 화면(라우트)마다 그 화면을 실제로 여는 spec 이 하나 남는지 `grep -rn "page.goto(" tests` 와 라우트 목록을 대조해 직접 센다. API 를 가로채 대역으로 바꾼 테스트도 화면은 연 것으로 센다.

## 기록이 없을 때 직접 재기

같은 기계, 같은 동시 실행 수로 두 번 돌려 작은 값을 쓴다. 맥 부하가 높으면(다른 worker 의 무거운 검사가 도는 중) 숫자가 크게 흔들리니 잰 때의 상태를 함께 적는다.
고치기 전과 뒤를 비교할 때는 이 방법 대신 SKILL.md 3단계의 `scripts/bench.ts` 로 두 쪽을 번갈아 잰다.

## 자식 프로세스까지 모은 줄 커버리지

테스트를 지우거나 옮기기 전과 뒤에 확인 범위가 줄었는지 줄 단위로 잴 때 쓴다.
`node --experimental-test-coverage` 는 테스트를 돈 프로세스 안만 재서, 테스트가 띄운 자식 프로세스가 돈 줄은 빠진다.
`NODE_V8_COVERAGE` 를 주고 테스트를 돌리면 자식 프로세스마다 기록을 남기고, [`scripts/v8-coverage.ts`](../scripts/v8-coverage.ts) 가 그 기록을 합쳐 영역별 표와 얕은 파일 목록을 낸다.

```bash
NODE_V8_COVERAGE="$COV" node scripts/run-tests.ts
node <이 스킬 폴더>/scripts/v8-coverage.ts "$COV" --depth 2 --shallow 50 --json "$OUT"
```

- `COV` 는 비어 있는 새 폴더, `OUT` 은 전후 비교용 JSON 파일이다. 고치기 전과 뒤를 따로 재서 JSON 의 `covered` 를 비교한다.
- 테스트가 임시 폴더로 복사해 돌린 스크립트는 저장소 파일로 맞춰 센다. 표준 오류의 `맞춘 스크립트` 수가 그 개수다.
- 신호로 죽은 프로세스는 기록을 남기지 않는다. 그 프로세스만 돈 줄은 덮이지 않은 것으로 나온다.

## CI 실행 시간 비교

CI 의 갈래(job)를 나누거나 합친 효과는 job 시간만 보지 않고 runner 사용 합과 가장 긴 시작 대기를 함께 본다. 갈래를 늘리면 job 시간은 줄어도 runner 사용 합이 늘어, runner 가 붐빌 때 시작 대기로 실행 전체가 오히려 길어진다.
[`scripts/ci-runs.ts`](../scripts/ci-runs.ts) 에 고치기 전과 뒤의 실행 번호를 여러 개 넘기면 실행마다 전체 시간, 가장 긴 대기, runner 합과 job 별 시간을 표로 낸다.

```bash
node <이 스킬 폴더>/scripts/ci-runs.ts [--repo OWNER/REPO] [--no-jobs] <run id...>
```

- 대기는 job 이 줄에 선 때부터 runner 가 잡을 때까지다. `gh run view --json jobs` 에는 줄에 선 시각이 없어 스크립트는 `gh api` 의 jobs 응답을 읽는다.
- 붐비는 정도에 따라 대기가 크게 흔들리니 쪽마다 실행을 여러 번 넘겨 비교한다.

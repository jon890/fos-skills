# 도구별 시간 얻기와 확인 세기

SKILL.md 의 1단계(찾기)에서 기록이 없을 때와 4단계(확인)에서 fos-skills 밖의 저장소일 때 읽는다.

## node 실행기(fos-skills 의 `scripts/run-tests.ts`)

실행이 끝나면 결과 폴더의 `summary.txt` 에 파일마다 시간이 남는다. 몇 개만 다시 재려면 파일을 넘긴다.

```bash
node scripts/run-tests.ts skills/orch/scripts/board/board-edit.spec.ts
```

이 실행기가 없으면 `node --test` 를 파일 하나씩 돌려 `duration_ms` 를 본다.

## Gradle

- 시간: 테스트 클래스별 시간을 `build/test-results/test/*.xml` 의 `<testsuite name=… time=…>` 에서 읽는다.
- 확인 세기: 애플리케이션을 띄우는 테스트(`@SpringBootTest`, `MockMvc` 로 컨트롤러 전체를 부르는 테스트)를 센다. 공개 엔드포인트나 CLI 명령마다 하나 남는지 엔드포인트 목록과 대조한다.

## Playwright

- 시간: `npx playwright test --reporter=json` 이나 `--reporter=junit` 결과를 spec 파일별로 더한다.
- 확인 세기: 실제 화면을 여는 e2e 테스트를 센다. 화면(라우트)마다 하나 남는지 `page.goto(` 와 라우트 목록을 대조한다. API 를 가로채 대역으로 바꾼 테스트도 화면은 연 것으로 센다.

## CI 기록을 orch 로 모으기

Gradle 과 Playwright 는 CI 가 JUnit XML 을 artifact 로 올리면 `orch test-times top` 으로 볼 수 있다.
orch 설정 `test_times` 절에 `workflow`(CI workflow 파일 이름), `artifact`(artifact 이름 glob, 기본 `test-times-*`), `format: junit` 을 둔다.
`workflow` 가 없으면 기록 단계가 꺼지고, artifact 이름이 기본값과 다르면 기록을 찾지 못한다. 키의 뜻은 fos-skills 저장소 `docs/data-schema.md` 의 설정 표가 갖는다.
CI 가 올리지 않으면 그 저장소 메인 세션에 요청한다.

## 기록이 없을 때 직접 재기

같은 기계, 같은 동시 실행 수로 두 번 돌려 작은 값을 쓴다. 맥 부하가 높으면(다른 worker 의 무거운 검사가 도는 중) 숫자가 크게 흔들리니 잰 때의 상태를 함께 적는다.
고치기 전과 뒤를 비교할 때는 SKILL.md 3단계의 `scripts/bench.ts` 를 쓴다.

## 자식 프로세스까지 모은 줄 커버리지

테스트를 지우거나 옮기기 전과 뒤에 확인 범위가 줄었는지 줄 단위로 잴 때 쓴다.
`node --experimental-test-coverage` 는 테스트가 띄운 자식 프로세스의 줄을 빠뜨린다. [`scripts/v8-coverage.ts`](../scripts/v8-coverage.ts) 는 자식 프로세스의 기록까지 합친다. 옵션과 세는 규칙은 머리 주석이 소유한다.

```bash
COV=""   # 비어 있는 새 폴더
OUT=""   # 전후 비교용 JSON 파일
NODE_V8_COVERAGE="$COV" node scripts/run-tests.ts
node "$SKILL_DIR/scripts/v8-coverage.ts" "$COV" --depth 2 --shallow 50 --json "$OUT"
```

고치기 전과 뒤를 따로 재서 JSON 의 `covered` 를 비교한다.

## CI 실행 시간 비교

CI 의 갈래(job)를 나누거나 합친 효과는 job 시간만 보지 않고 runner 사용 합과 가장 긴 시작 대기를 함께 본다. 갈래를 늘리면 runner 사용 합이 늘어, runner 가 붐빌 때 시작 대기로 실행 전체가 오히려 길어진다.
[`scripts/ci-runs.ts`](../scripts/ci-runs.ts) 가 실행마다 이 값을 표로 낸다. 대기는 붐비는 정도에 따라 크게 흔들리니 쪽마다 실행을 여러 번 넘긴다.

```bash
node "$SKILL_DIR/scripts/ci-runs.ts" "$RUN_BEFORE_1" "$RUN_BEFORE_2" "$RUN_AFTER_1" "$RUN_AFTER_2"   # Actions 실행 번호
```

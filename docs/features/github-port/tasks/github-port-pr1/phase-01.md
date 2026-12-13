# Phase 01. 머지 전 검사의 고정 입력 기록과 gh 호출 차례

**Execution profile**: standard

## 목표

옮기기 전 코드로 머지 전 검사(`queue/gate.ts`)의 고정 입력 기록을 남긴다. 기록에는 출력, 종료 코드, 상태 파일과 `gh()` 에 넘긴 `(args, opts)` 차례가 든다.
뒤 phase 가 읽기를 옮긴 뒤 같은 기록이 그대로 통과하면 출력과 호출 수가 같다는 증거가 된다.

**범위 외**: 포트와 두 구현(phase 2), 호출부 옮기기(phase 3).

## 컨텍스트

**요구사항**: REQ3, REQ4

**근거 문서**: `docs/features/github-port/spec.md`, `docs/features/github-port/design.md` 의 "검증 전략" 표 REQ3, REQ4 행과 "호출 수 비교"

- 지금 고정 입력 실행기(`skills/orch/tests/fixtures/golden-run.ts`)는 명령을 프로세스로 띄우고 gh 를 가짜 실행 파일로 준다. 설계 DECISION12 대로 같은 프로세스 갈래를 더한다.
- `gh()`(`skills/orch/scripts/lib/gh.ts`)는 모든 운영 처리 위에 있다. 여기서 `(args, opts)` 를 남기면 옮기기 전과 뒤를 같은 자리에서 비교할 수 있다.
- `queue/gate.ts` 의 `main(argv, runner)` 는 `withRun` 으로 실행기를 받는다. 같은 프로세스 갈래는 이 자리에 gh 와 git 응답을 함수로 준다.
- 기록은 `ORCH_GH_CACHE=0` 으로 돈다. 캐시 적중 대신 캐시를 정하는 옵션(`cache`, `cacheKey`, `refresh`, `ttlSeconds` 유무)을 차례에 남긴다.

## 의도 메모

- 기각: 옮긴 뒤 gh 구현의 `ghCall` 자리에서 차례를 남기는 방법. 옮기기 전 코드에는 그 자리가 없어 비교 기준을 만들 수 없다.
- `ttlSeconds` 는 함수라 기록에는 `"<fn>"` 으로 남긴다.

## 작업 항목

### 1. `skills/orch/scripts/lib/gh.ts` 에 gh 호출 기록 자리

- `withGhTrace<T>(record: (call: { args: string[]; opts: GhOptions }) => void, action: () => T): T` 를 `AsyncLocalStorage` 로 더한다. `gh()` 첫 줄에서 기록 함수가 있으면 `(args, opts)` 를 넘긴다.
- 운영 경로에는 기록 함수가 없어 동작이 같다.

### 2. `skills/orch/tests/fixtures/golden-inproc.ts`(신규) 같은 프로세스 실행기

- 인자: 명령 스크립트 경로와 그 인자. 환경 변수 `GOLDEN_RULES`(JSON 파일: 명령 이름마다 `FakeRule[]`)와 `GOLDEN_GH_TRACE`(기록 파일)를 읽는다.
- 스크립트 모듈의 `main(argv, runner)` 를 `withGhTrace` 안에서 부른다. runner 는 `argv[0]` 의 basename 이 규칙에 있으면 `matchRule`(`modules/testkit/fake-bin.ts`)로 고른 응답을 돌려주고, 없으면 `runProcess` 로 넘긴다. 규칙의 `timedOut` 칸을 응답에 옮긴다.
- 끝나면 차례를 JSON 줄로 기록 파일에 쓰고 `process.exitCode` 를 main 의 값으로 둔다.

### 3. `skills/orch/tests/fixtures/golden-run.ts` 의 같은 프로세스 갈래와 머지 전 검사 사례

- `Input` 에 `inproc?: true` 를 더한다. 참이면 `golden-inproc.ts` 를 띄우고 `rules` 를 `GOLDEN_RULES` 파일로 넘긴다. 결과에 `ghCalls`(차례)를 더한다.
- `FakeRule` 에 `timedOut?: boolean` 을 받을 수 있게 `golden-run.ts` 안의 규칙 타입을 넓힌다(`modules/testkit` 은 고치지 않는다).
- `Input` 에 `env?: Record<string, string>` 을 더해 실행 환경에 합친다. gate 사례는 모두 `MERGE_QUEUE_SLEEP_SCALE=0` 과 `MERGE_QUEUE_GH_RETRIES=2` 를 준다(재시도 대기로 30초 제한에 걸리지 않게).
- 시간 초과 규칙은 `{ code: 124, timedOut: true }` 로 적는다(`lib/proc.ts` 의 시간 초과 결과 꼴).
- 사례는 이 PR 이 옮기는 호출 경로를 하나 이상씩 지나도록 둔다.

| 사례 | 지나는 호출 | 기대 |
|---|---|---|
| `gate/ok` | pr view 필드들, 체크 롤업, 규칙, mergeable, 리뷰 롤업, 본문, 바뀐 파일 REST | `GATE-OK 1`, 0 |
| `gate/view-fails` | `pr view` 종료 코드 1 | `GATE-FAIL`, 1 |
| `gate/timeout` | `pr view` 시간 초과 | `GATE-FAIL`, 1 |
| `gate/rules-fail` | 규칙 조회 실패(종료 코드 1)와 플랜 제한(HTTP 403) | `GATE-FAIL`, 1 |
| `gate/cancelled-rerun` | 취소 체크, 실행 목록, run, job | 판정 줄 |
| `gate/review-bot` | 믿는 봇 설정, GraphQL 두 쪽, 협업자 권한, 리뷰 워크플로 실행 목록 | 판정 줄 |
| `gate/quota` | 실패한 리뷰 체크, check-runs, job 로그(`--allow-escape-sequences` 거절 뒤 다시 부르기), run 의 jobs, 커밋 상태 | 한도 알림 줄 |
| `gate/private-words` | 비공개 낱말 목록, `repo view --json visibility`, 댓글 세 가지 REST | 걸린 위치 줄 |
| `gate/migrations` | `migrations` 설정, `pr view --json files,headRefOid`, 파일이 많은 PR 의 `repo view --json url` 과 `--paginate pulls/N/files` | 판정 줄 |

- 위치 인자로 기록 폴더(예: `skills/orch/tests/golden/gate`)를 주면 그 아래 사례만 돈다.
- `node skills/orch/tests/fixtures/golden-run.ts --record --case <사례>` 로 옮기기 전 코드에서 기록을 남긴다. 기존 사례의 기록은 다시 쓰지 않는다.

### 4. 이 phase 를 검증하는 `skills/orch/tests/golden.spec.ts`

- 기존 테스트가 새 사례까지 돈다. 새 사례의 `result.json` 에 `ghCalls` 가 들어 있는지 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/golden.spec.ts skills/orch/tests/lib-gh.spec.ts
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/gate
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/gh.ts` | 수정 (withGhTrace) |
| `skills/orch/tests/fixtures/golden-inproc.ts` | 신규 |
| `skills/orch/tests/fixtures/golden-run.ts` | 수정 (같은 프로세스 갈래) |
| `skills/orch/tests/fixtures/golden-gate-cases.ts` | 신규 |
| `skills/orch/tests/golden/gate/*/input.json` | 신규/수정 |
| `skills/orch/tests/golden/gate/*/result.json` | 신규/수정 |
| `skills/orch/tests/golden.spec.ts` | 수정 (설명 줄) |

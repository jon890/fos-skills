# 테스트 속도 기록과 골라 돌리기 기술 설계

스펙: [spec.md](spec.md)

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | PR2. CI 의 각 shard 가 실행기의 `summary.txt` 를 늘 artifact(`test-times-<shard>`)로 올린다. 상주 루프의 새 단계 `steps/test-times.ts` 가 기준 브랜치의 끝난 CI 실행을 찾아 artifact 를 받고, 모든 shard 가 끝까지 돈 실행만 저장소 orch 루트 `state/test-times.jsonl` 에 한 줄로 더한다. 로컬 전체 실행(인자 없음, shard 없음, 저장소 루트)은 실행기가 시작할 때 맥 상태를 재 두고, 끝에 `orch test-times record --source local` 을 불러 같은 파일에 `source: local` 과 그 맥 상태를 적는다. 환경 변수 `RUN_TESTS_NO_RECORD=1` 이면 기록하지 않는다 |
| REQ2 | PR2. 판단은 순수 함수 `core/test-times.ts` 의 `judge` 가 한다. 루프 단계가 결과를 보드 항목 `test-speed-slow` 하나에 모은다. 항목이 없으면 `wait` 로 만들고, `wait` 면 목록을 바꾸고, `doing` 처럼 `wait` 도 `done` 도 아닌 항목은 맡은 쪽의 줄을 지키려고 건드리지 않으며, 닫혔으면 닫은 뒤의 기록만으로 다시 판단해 다시 연다(아래 "보드 항목과 알림") |
| REQ3 | PR2. 같은 루프 단계가 주 1회 상위 10개를 `TEST-TIMES-WEEKLY` 알림으로 주 Run 에 보낸다. 보낸 시각은 `state/test-times-notified.json` 의 `weekly_at` 이 갖는다. 보드 항목은 만들지 않는다 |
| REQ4 | PR2. 저장소 설정의 새 절 `test_times` 가 기준값과 CI 위치를 갖는다. 키가 없으면 스펙 DECISION3 의 기본값을 쓴다. 절이 없으면 루프 단계가 아무것도 하지 않는다 |
| REQ5 | PR3. 새 스킬 `skills/test-speed/` 가 찾기(기록 조회 명령), 원인 분류 표, 고치는 방법, 확인 기준을 갖는다. 도구별 차이(node 실행기, Gradle, Playwright)는 references 의 도구별 절로 나눈다 |
| REQ6 | PR3. 스킬의 확인 기준 절이 REQ6 세 조건과 PR 본문 목록 형식을 정한다. 하위 명령별 확인이 남았는지는 이 저장소 전용 점검 명령 `scripts/test-runner/check-subcommand-tests.ts` 로 확인한다. 진입점 모듈(`bin/orch.ts`)에서 import 한 함수의 호출과, 옮기는 동안 남은 자식 프로세스 호출(스크립트 경로, `bin/orch.ts <하위 명령>`)을 정적으로 모아 `skills/orch/scripts/lib/commands.ts` 의 명령 표로 하위 명령에 대응시킨 뒤, 확인이 0 개인 하위 명령을 `ZERO`, 자식 프로세스 확인만 있는 하위 명령을 `PROCESS-ONLY` 줄로 낸다(DECISION20, 2026-12-14). 새 테스트가 프로세스를 띄우는 것은 `scripts/test-runner/check-no-process-tests.ts` 가 허용 목록과 대조해 막는다. 정적 분석이라 근사치이고 세는 규칙은 그 파일 머리 주석이 소유한다. 다른 저장소는 references 의 도구별 절이 같은 기준을 직접 세는 법을 준다 |
| REQ7 | PR1. 실행기 `scripts/run-tests.ts` 에 `--changed`(기준은 `--base REF`, 기본 `origin/main`)를 더한다. 바뀐 파일을 import 관계와 경로 참조로 거슬러 영향받는 테스트를 고른다. 고르는 로직은 새 모듈 `scripts/test-select.ts` 가 갖는다 |
| REQ8 | PR1. 공통 지시서 틀은 모든 저장소가 함께 쓰고 검증 줄은 `{{VERIFY_CMD}}` 자리표시자라 바꾸지 않는다(스펙 DECISION5). 이 저장소에 채워 둔 사본(orch 루트 `specs/spec-common.md`, git 밖)의 검증 줄 값은 `sync-common` 이 고치지 않으므로, PR1 머지 뒤 코디네이터가 그 줄을 `node scripts/run-tests.ts --changed` 로 직접 고친다. PR1 본문에 이 후속 일을 적고, 코디네이터는 고친 뒤 `orch spec lint` 로 사본을 확인한다. `docs/contributing.md` 의 검증 안내도 PR1 에서 같은 기준으로 바꾼다 |
| REQ9 | PR2. 결과 파일 해석을 형식별 함수(`parseRunTestsSummary`, `parseJunit`)로 나눈다. 설정 `test_times.format` 이 `run-tests` 나 `junit` 을 고른다. 끊긴 실행 판정과 전체 시간의 뜻은 형식마다 아래 "CI 조회" 가 정한다 |
| REQ10 | PR2. 기록 파일에 쓸 때마다 8주보다 오래된 줄을 지운다. 지우기와 더하기는 같은 잠금 안에서 한다 |

## 책임과 경계

세 덩어리가 서로 기대는 것은 기록 파일 하나뿐이다.

- **골라 돌리기(PR1)** 는 이 저장소의 실행기 `scripts/run-tests.ts` 와 새 모듈 `scripts/test-select.ts` 가 소유한다. orch 를 import 하지 않는다. 다른 언어의 골라 돌리기는 범위 밖이라 orch 로 올리지 않는다.
- **기록과 판단(PR2)** 은 orch 가 소유한다. 층은 [orch 층 나누기](../../orch/orch-lib-layers/spec.md)를 따른다.
  - `core/test-times.ts`: 결과 파일 해석, 기록 줄의 꼴, 중앙값과 기준 판단, 주간 상위 목록. 파일과 네트워크를 만지지 않는다.
  - `lib/test-times.ts`: 기록 파일 읽기, 쓰기, 지우기(잠금은 orch 루트 파일 관례인 `modules/file-lock.ts` 의 `withFileLock`), CI 실행과 artifact 조회(`gh`), 보드 항목 고치기(`board.ts set`).
  - `loop/steps/test-times.ts`: 틱마다 부르되 30분에 한 번만 조회하는 단계. 상주 루프 머리 주석의 "틱" 목록 맨 끝에 둔다. 이 틱에 GitHub 연결이 끊겼으면 건너뛰고 다음 틱이 다시 한다.
  - `test-times/orch-test-times.ts`: 사람과 스킬이 부르는 CLI. `record` 는 결과 파일을 기록에 더하고(`--source local` 은 실행기가, `--source ci --run-id` 는 사람이 부른다. `--probe` 는 맥 상태만 JSON 한 줄로 낸다), `top [--limit N]` 은 최근 중앙값 상위 목록을 내고, `check` 는 `judge` 결과를 낼 뿐 보드와 알림은 건드리지 않는다(루프와 같은 판단을 사람이 미리 보는 용도). `lib/commands.ts` 의 명령 표에 행을 더한다. `check` 가 낸 `TEST-TIMES-SLOW`, `TEST-TIMES-OK`, `TEST-TIMES-PENDING` 과 `top` 이 낸 `TEST-TIMES-NONE` 은 이 CLI 의 출력 줄이다.
- **고치는 방법(PR3)** 은 새 스킬 `test-speed` 가 소유한다. 스킬은 기록을 `orch test-times top` 으로만 읽고 기록 파일의 꼴을 알지 않는다. orch 가 없는 저장소에서는 도구가 낸 결과 파일을 직접 받는 길을 references 에 둔다.

의존 방향은 스킬 → orch CLI → `lib` → `core` 다. 실행기는 orch 가 있을 때만 `orch test-times record` 를 부르고, 없거나 실패해도 테스트 결과와 종료 코드를 바꾸지 않는다.

## 인터페이스와 데이터

### 골라 돌리기(`run-tests.ts --changed [--base REF]`)

- 바뀐 파일: `git merge-base HEAD <REF>`(기본 `origin/main`)부터 작업 트리까지의 변경과 추적하지 않는 새 파일이다.
- 그래프: git 이 추적하거나 무시하지 않는 코드 파일(`.ts`, `.mts`, `.js`, `.mjs`, `.cjs`)마다 아래 참조를 모아 "이 파일을 쓰는 파일" 역방향 그래프를 만든다. TypeScript 로 파싱하지 않고 주석과 정규식 리터럴을 건너뛰며 문자열만 훑는다. 잘못 읽어 더 고르는 쪽은 괜찮고, 덜 고르는 쪽은 CI 가 받친다.
  - 정적 `import`, `export ... from`, 문자열 하나인 `import()`, `new URL('<상대경로>', import.meta.url)`.
  - 경로 참조: 문자열 리터럴이 저장소 루트나 그 파일 기준 상대경로로 존재하는 파일을 가리키면 참조로 센다. 테스트가 스크립트를 경로로 띄우거나 문서, fixture 를 읽는 경우다(스펙 DECISION14).
  - `join(ROOT, 'skills', 'orch', ...)` 처럼 조각으로 나눈 경로는 같은 호출 안의 문자열 조각을 `/` 로 이어 한 번 더 확인한다.
  - 템플릿 문자열의 앞 고정 부분(`../scripts/${name}.ts` 의 `../scripts/`)은 폴더 참조다. 그 폴더 아래 파일이 바뀌면 고른다. 참조하는 파일의 조상 폴더(`..`, 저장소 루트)는 빼고 센다. 스킬 전체를 끌어오지 않게 하려는 것이다.
  - `join(SCRIPTS_DIR, 'dooray-preview', 'generate.ts')` 처럼 앞 조각이 변수라 어디에도 맞지 않는 후보는 같은 패키지(`skills/<이름>/` 같은 폴더) 안에서 끝이 같은 파일로 맞춘다. 끝 맞추기와 폴더 참조는 `tests/` 아래 파일에서만 센다. 제품 모듈의 명령 표처럼 스크립트 이름을 늘어놓은 파일을 거치면 그 모듈을 import 하는 테스트가 모두 골라지기 때문이다(2026-12-06 측정: 문서 한 파일 변경에 272개).
  - 배포하는 폴더(`skills/`, `export-only-skills/`, `extensions/`, `modules/`)의 제품 모듈이 저장소 루트 기준으로 적은 문서(`.md`) 경로는 참조로 세지 않는다(DECISION12). 그 파일의 폴더 기준으로 적은 문서와, `scripts/` 와 `.claude/` 의 도구가 적은 문서는 센다.
  - 그래도 놓친 참조(폴더를 통째로 훑는 문서 테스트처럼 파일을 이름으로 가리키지 않는 경우, 변수로 다른 스킬 폴더를 가리킨 뒤 조각을 붙이는 경로)는 CI 가 받친다.
- 고르기: 바뀐 파일에서 역방향으로 이르는 `tests/**/*.spec.ts` 를 모은다. 바뀐 파일 자체가 테스트면 넣는다. 이름 바꾸기는 지우기와 더하기로 센다. 지운 파일은 옛 경로를 참조하던 파일을 지금 트리에서 찾는다. 문서에서 출발한 길은 테스트 파일에서 멈춘다(DECISION13). 코드가 함께 바뀌면 코드에서 출발한 길은 따로 끝까지 따라간다.
- 명령 이름이나 경로로 실행 중에 스크립트를 불러오는 테스트는 `test-select.ts` 의 `STRUCTURAL_CHECKS` 에 그 명령 경로를 등록한다. 부하나 후보 수 때문에 직접 관련 테스트만 실행할 때도 이 검사를 실행한다. 공통 지시서의 명령 검사와 진입점을 거쳐 실제 명령을 부르는 테스트가 여기 든다.
- 기록한 입력으로 명령을 돌리는 고정 출력 검사는 `test-select.ts` 의 `RECORDED_CHECKS` 에 기록 폴더를 등록한다. 테스트와 기록의 `script` 칸에 적힌 명령에서 import 를 따라가, 거기서 불러오는 파일이나 기록이 바뀌면 직접 관련 테스트로 고른다. 타입만 가져오는 import 는 따라가지 않는다. 폴더 이름을 등록하지 않는 것은 모듈을 옮기거나 새로 만들 때 목록에서 빠지기 때문이다.
- 실행 설정: 바뀐 파일이 `package.json`, `package-lock.json`, `tsconfig*.json`, `scripts/run-tests.ts`, `scripts/run-tests-reporter.ts`, `scripts/test-select.ts` 가운데 하나면 전체를 돈다(스펙 DECISION4). 이 목록은 `test-select.ts` 의 `RUNTIME_FILES` 와 `tsconfig*.json` 패턴이 소유한다.
- 플러그인 테스트: 바뀐 파일이 `.claude-plugin/` 아래이거나 `SKILL.md` 면 고른 테스트 수와 관계없이(0 개여도) `claude plugin test .` 를 같은 결과 폴더에서 한 단계로 돈다(스펙 DECISION21).
- tsc: 바뀐 `.ts` 파일이 하나라도 있으면(지운 것 포함) 돈다. 타입 오류는 import 그래프 밖으로도 번지기 때문이다.
- 대기열: 전체를 돌거나, 플러그인 테스트를 돌거나, 고른 파일이 orch 구조 검사를 빼고 `SELECT_HEAVY_MIN`(기본 20, 설계 DECISION3) 이상이고 `HEAVY_SLOT_HELD` 가 없으면, 실행기가 같은 인자로 `orch slot heavy -- node scripts/run-tests.ts ...` 를 다시 띄우고 그 종료 코드를 낸다. orch 가 없으면 감싸라는 안내와 함께 2 로 끝난다.
- 출력: 첫 줄에 `골라 돌리기: 바뀐 파일 N개, 고른 테스트 M개` 를 쓴다. 고른 테스트가 0 개이고 tsc 와 플러그인 테스트도 돌 일이 없으면 `골라 돌리기: 고른 테스트 0개, CI 에 맡긴다` 를 쓰고 0 으로 끝난다. 전체로 바꾸면 그 까닭(바뀐 실행 설정 파일)을 쓴다. `--changed --list` 는 돌리지 않고 고른 목록(tsc 와 플러그인 테스트가 돌 일이면 그 줄도)만 내며 대기열을 거치지 않는다. `--changed` 는 파일 인자, `--tsc-only`, `--shard` 와 함께 쓰지 않고(2), 기준을 찾지 못하면 2 로 끝난다.

### 기록 줄(`state/test-times.jsonl`)

한 줄이 실행 하나다.

```json
{"v":1,"source":"ci","run":"47630911297","sha":"…","at":"2026-12-06T09:11:31Z","totalSec":712.4,"files":{"skills/orch/tests/launch-worker.spec.ts":161.2},"failed":["…"],"machine":null}
```

- `totalSec` 은 스펙 DECISION3 의 "모든 shard 의 테스트 시간 합" 이다. `run-tests` 형식은 shard 마다 실행기 끝 줄의 "걸린 시간" 을 더한다. JUnit 형식은 shard 의 실제 걸린 시간이 결과 파일에 없어 testsuite `time` 의 합(파일 시간의 합)을 쓴다. 같은 15분이라도 JUnit 쪽이 더 엄격하므로, JUnit 저장소는 `total_sec` 을 저장소 설정으로 맞춘다(스펙 REQ4). 이 차이를 `docs/data-schema.md` 의 설정 설명에 적는다.
- `failed` 의 파일은 `files` 에 넣지 않는다(스펙 DECISION13).
- 로컬 줄은 `source: "local"` 이고 `machine` 에 실행을 시작할 때 잰 `lib/machine-capacity.ts` 의 `observe()` 결과(열림 여부, CPU 여유, 메모리 free)를 적는다. 끝난 뒤에 재면 방금 끝난 테스트 부하가 섞인다. 실행기는 orch 를 import 하지 않으므로 시작할 때 `orch test-times record --probe` 로 재고 그 JSON 을 끝의 `record` 에 넘긴다. 판단은 `source: "ci"` 만 본다.
- 같은 `run` 은 두 번 쓰지 않는다. 끊긴 실행으로 건너뛴 `run` 도 `state/test-times-skipped.json` 에 8주 동안 기억해 다시 내려받지 않는다.
- 로컬 기록은 인자 없는 전체 실행을 저장소 루트에서 돌 때만 남긴다. `--changed`, `--tsc-only`, `--shard`, 파일 인자 실행은 남기지 않는다. `--background` 로 띄운 전체 실행은 띄운 자식이 같은 조건으로 남긴다. 남기지 못해도(`orch` 없음, 끝 줄 없는 요약) 실행기는 한 줄만 알리고 테스트 결과와 종료 코드를 바꾸지 않는다.

### 설정(`test_times` 절)

| 키 | 뜻 | 기본 |
| --- | --- | --- |
| `workflow` | 기록을 모을 CI workflow 파일 이름. 없으면 기록 단계가 꺼진다 | 없음 |
| `branch` | 기준 브랜치 | 저장소 기본 브랜치 |
| `artifact` | 결과 파일 artifact 이름의 glob(`gh run download --pattern`) | `test-times-*` |
| `format` | `run-tests` 또는 `junit` | `run-tests` |
| `file_sec`, `total_sec`, `slowdown_pct` | 스펙 DECISION3 의 기준값 | 120, 900, 30 |
| `samples`, `min_samples` | 중앙값에 쓰는 최근 기록 수, 절대 기준을 시작하는 기록 수 | 5, 3 |

모르는 최상위 절은 모든 orch 명령을 멈추게 하므로 `core/config.ts` 의 `Section`, `SECTIONS` 에 `test_times` 를 더하고, 키 목록과 검사는 `core/config-schema.ts`, 설정 예시와 `docs/data-schema.md` 의 "config.json 에 더하는 절" 에 적는다. 배포 순서는 PR2 머지와 플러그인 갱신 뒤에 코디네이터가 이 저장소 설정에 `test_times.workflow: "ci.yml"` 을 넣는 것이다. 옛 번들이 새 절을 만나 멈추지 않게 하려는 것이다. PR2 본문에 이 후속 일을 적는다. 보관 8주와 비교 4주, 상위 10개는 사용자가 정한 고정값이라 설정 키로 열지 않는다.

### 판단(`core/test-times.ts` 의 `judge`)

- 최근: `source: ci` 줄을 시각 순으로 놓고 마지막 `samples` 개. 파일마다는 그 파일이 들어 있는 줄만 센다.
- 4주 전: 지금보다 28일 이상 앞선 줄 가운데 가장 최근 `samples` 개.
- 절대 기준: 최근 줄이 `min_samples` 이상이면 중앙값을 `file_sec`, `total_sec` 과 비교한다.
- 느려짐: 최근 줄이 `min_samples` 이상이고 4주 전 줄이 `samples` 개 모두 있을 때만 최근 중앙값이 4주 전 중앙값의 `1 + slowdown_pct/100` 배를 넘는지 본다.
- 결과: `{ files: [{ path, medianSec, reasons }], total: { medianSec, reasons } | null, recent }`. `reasons` 는 `file_sec`, `total_sec`, `slowdown` 이고, `recent` 는 쓴 최근 기록 수다. 전체의 느려짐은 전체 시간끼리 비교한다.

### 보드 항목과 알림

- 항목 id 는 `test-speed-slow` 하나다. 제목은 `느린 테스트 줄이기`, 하위 줄은 파일마다 `<경로> 중앙값 <초>s (<넘은 기준>)` 이고 첫 줄에 `test-speed 스킬로 원인을 분류하고 줄인다` 를 둔다.
- 하위 줄에 전체 기준을 넘었으면 `전체 중앙값 <초>s (<넘은 기준>)` 한 줄을 파일 줄 앞에 둔다.
- 결과가 비었으면 항목을 건드리지 않는다.
- 보드 파일이 없으면 아무것도 하지 않는다.
- 항목이 `wait` 면 결과가 달라질 때만 `set --detail` 로 목록을 바꾼다. 아직 아무도 맡지 않아 덮어써도 잃는 줄이 없다.
- 항목이 `doing` 처럼 `wait` 도 `done` 도 아니면 건드리지 않는다. `set --detail` 은 하위 줄 전체를 바꿔 맡은 worker 의 단계 줄을 지우기 때문이다.
- 항목이 닫혔으면(done) 닫은 시각 뒤의 CI 기록만으로 `judge` 를 다시 해, 그 기록이 `min_samples` 이상이고 여전히 넘을 때만 `wait` 로 다시 열고 목록을 새로 쓴다. 닫기 전의 느린 기록으로 닫자마자 다시 여는 일을 막는다. 스펙 DECISION19 의 "닫은 뒤에도 기준을 넘으면" 을 "닫은 뒤의 기록으로도 넘으면" 으로 읽은 것이다. 닫은 시각은 보드 항목의 단계 시각(`stepAt`, 없으면 `updatedAt`)을 쓴다. 이 시각은 `state/test-times-notified.json` 의 `closed_at` 에도 기억해, 닫은 항목을 보드에서 지운 뒤에도 그 시각 뒤 기록으로만 판단해 새로 만든다.
- 새로 만들거나 다시 열 때 주 Run 에 `TEST-TIMES-SLOW <파일 수>개, 항목 test-speed-slow` 를 한 번 보낸다(전체 시간만 걸렸으면 `전체 시간, 항목 test-speed-slow`). 본문은 보내기 전에 `state/test-times-notified.json` 의 `slow_pending` 에 남기고 보낸 뒤 지워, 보내지 못하면 다음 조회가 다시 보낸다.
- 주간 알림: 마지막으로 보낸 지(`weekly_at`) 7일이 지났으면 `TEST-TIMES-WEEKLY` 로 최근 중앙값 상위 10개와 끝에 마지막 로컬 전체 실행 한 줄(걸린 시간, 맥 열림 여부)을 보낸다(스펙 DECISION7, DECISION17). 기록이 없으면 보내지 않는다.
- 스펙의 "보드 알림" 은 상주 루프가 주 Run 에 보내는 알림(`BOARD-AUTO` 와 같은 길, `lib/run-notice.ts` 의 `sendNotice`)으로 구현한다. 코디네이터가 받아 보드와 함께 사용자에게 보인다. 보드 창에 새 구역을 만들지 않는다.
- `TEST-TIMES-WEEKLY` 는 안내성이라 모아 보내기 목록(`lib/notice-digest.ts` 의 `DIGEST_KINDS`)에 넣는다. `TEST-TIMES-SLOW` 는 일이 생긴 알림이라 바로 보낸다.
- 알림 꼴과 기억 방법은 [알림별 할 일](../../../../skills/orch/scripts/lib/help/notices.ts)의 규칙을 따른다. 새 알림 이름 두 개를 거기에 더한다.

### CI 조회

- `gh run list --workflow <workflow> --branch <branch> --event push --status completed --limit 10 --json databaseId,headSha,conclusion,updatedAt` 로 새 실행을 찾는다. 기준 브랜치에 push 로 돈 실행만 본다. 이미 기록했거나 건너뛴 `run` 은 보지 않는다. 한 번 조회에서 오래된 것부터 3개까지만 내려받아 빠른 틱을 오래 막지 않고, 남은 실행은 다음 조회가 받는다. 결론이 `cancelled` 인 실행은 건너뛴다.
- 끊긴 실행 판정(스펙 DECISION13): `gh run view <run> --json jobs` 에서 `cancelled`, `skipped`, `timed_out` 으로 끝난 job 이 있으면 끊긴 실행이다. 이 기준은 형식과 관계없다. `skipped` 도 끊긴 것으로 세므로 기준 브랜치에서 늘 건너뛰는 job 이 있는 workflow 는 기록이 쌓이지 않는다. 그런 저장소는 결과 파일만 올리는 workflow 를 따로 두고 그 이름을 `workflow` 로 설정한다. `run-tests` 형식은 여기에 더해 받은 summary 가운데 끝 줄이 없는 것이 있거나, 끝 줄의 `shard I/N` 가운데 빠진 몫이 있으면 끊긴 실행이다. `junit` 형식은 몫 표시가 없어 받은 결과 파일 수를 세지 못하므로, 실패한 shard 가 결과 파일을 올리지 못하면 남은 파일로 기록된다.
- `gh run download <run> --pattern '<artifact>'` 로 받는다. 받은 artifact 가 없으면 끊긴 실행으로 본다. 조회나 내려받기 자체가 실패하면 끊긴 실행으로 적지 않고 다음 조회에 다시 한다.
- `run download` 는 결과를 캐시하지 않는 읽기로 `lib/gh-budget.ts` 의 `UNCACHED_READS` 에 올라 있어 저장소 gh 캐시를 비우지 않는다. 호출은 캐시를 거치지 않게(`cache: false`) 부른다. `run list`, `run view` 는 읽기라 캐시를 쓴다.
- 조회는 30분에 한 번이다. 실패는 아래 "실패와 일관성" 대로 다음 조회에 다시 한다.

### CI workflow

- shard job 의 "Upload test logs" 와 별도로 `test-times-<shard>` artifact 를 `if: ${{ !cancelled() }}` 로 늘 올린다. 내용은 `summary.txt` 하나, 보관 14일이다. 루프가 30분마다 가져가므로 14일이면 루프가 며칠 꺼져 있어도 잃지 않는다.

### test-speed 스킬(PR3)

- `SKILL.md`: 목표, 단계(찾기 → 분류 → 고치기 → 확인), 범위 밖(동작 변경, CI 구성).
- `references/causes.md`: 원인 분류 표. 자식 프로세스로 명령 전체 띄우기, 임시 git 저장소 준비 반복, 시간 대기와 폴링, 직렬로 도는 큰 묶음, 무거운 fixture, 외부 도구 호출. 분류마다 알아보는 방법과 고치는 방법(준비 작업 공유, 대역, 판단 함수 꺼내기)을 둔다.
- `references/checks.md`: 확인 기준. 동작 불변, 빼거나 줄인 확인 항목 목록의 PR 본문 꼴, 하위 명령마다 자식 프로세스 확인 하나.
- `references/tools.md`: node 실행기, Gradle(`--profile`, JUnit XML), Playwright(JSON, JUnit reporter)에서 파일별 시간을 얻는 법과 기록이 없을 때 직접 재는 법.
- 스킬 구조는 `skill-creator` 와 `~/.claude/references/skill-structure.md` 를 따르고, 공용 스킬이면 `skill-sync.md` 대로 목록에 올린다.

## 실패와 일관성

- 기록 파일은 루프와 로컬 실행기가 함께 쓴다. `withFileLock` 잠금 안에서 읽고, 8주 지난 줄을 지우고, 더해 임시 파일로 바꾼다.
- 깨진 줄은 읽을 때 건너뛰고 쓸 때 버린다. 기록은 잃어도 되는 값이라 복구하지 않는다.
- CI 조회나 다운로드 실패는 오류 줄 억제 규칙(`steps/errors.ts`)으로 한 번만 알리고 다음 조회에 다시 한다.
- 보드 항목 쓰기는 `board.ts set` 의 잠금을 따른다. `doing` 항목은 쓰지 않으므로 맡은 쪽의 줄과 부딪히지 않는다.
- 골라 돌리기의 그래프 계산이 실패하면(파싱 오류) 전체 실행으로 바꾸고 까닭을 쓴다. 고르기 실패가 통과로 보이지 않게 하려는 것이다.
- 배포 순서: PR1 은 홀로 동작한다. PR2 의 CI artifact 변경과 루프 단계는 같은 PR 에 둔다. artifact 가 없으면 루프는 끊긴 실행으로 보고 건너뛸 뿐이다.

## 검증 전략

- REQ7: `test-select.ts` 단위 테스트. 실행기 테스트(`scripts/tests/run-tests.spec.ts`)는 `RUN_TESTS_NO_RECORD=1` 로 실제 orch 를 부르지 않는다. 임시 저장소에 import, 경로 참조, 조각 경로, 지운 파일, 실행 설정 변경 사례를 두고 고른 목록을 비교한다. `--changed --list` 를 자식 프로세스로 한 번 띄워 출력 첫 줄을 확인한다.
- REQ8: `docs/contributing.md` 의 바뀐 검증 안내는 리뷰로 본다. 이 저장소 지시서 사본의 검증 줄은 머지 뒤 코디네이터가 고치고, 다음에 띄운 worker 지시서에 `--changed` 줄이 들어갔는지로 확인한다.
- REQ1, REQ9, REQ10: `core/test-times.ts` 해석 함수에 실제 `summary.txt` 와 Gradle, Playwright JUnit XML 표본을 넣는 단위 테스트, `lib/test-times.ts` 는 임시 폴더에서 8주 지우기와 중복 `run` 무시를 본다.
- REQ2, REQ3, REQ4: `judge` 의 단위 테스트(기록 2회, 3회, 4주 전 4회와 5회, 기준값 설정, 닫은 시각 뒤 기록만 보기). 루프 단계는 `gh` 와 보드 명령을 대역으로 바꾼 테스트로 항목 만들기, `wait` 목록 바꾸기, `doing` 건드리지 않기, 닫힌 항목 다시 열기, 7일 간격 주간 알림을 본다. CI workflow 변경은 `scripts/tests/ci-workflow.spec.ts` 를 함께 고친다.
- REQ5, REQ6: 스킬 문서 검사(`claude plugin test .`)와 스킬의 점검 명령 단위 테스트. 실제 개선 작업은 보드 일로 따로 하며 그 PR 에서 확인 기준을 쓴다.
- 인수 확인: PR2 머지 뒤 main CI 가 3회 돈 다음 `orch test-times top` 이 파일 목록을 내고, 기준을 넘는 파일이 있으면 보드에 `test-speed-slow` 가 생기는지 본다.

## 다른 기능의 규칙 변경

- `docs/contributing.md` 의 "테스트" 절이 바뀐다(PR1). 공통 지시서 틀은 바꾸지 않고, 이 저장소 사본의 검증 줄은 머지 뒤 코디네이터가 고친다.
- 무거운 검사 안내에 골라 돌리기가 많을 때 스스로 대기열을 거친다는 한 줄을 더한다(PR1).
- 상주 루프 머리 주석의 "틱" 목록, `core/config.ts` 의 절 목록, `docs/data-schema.md` 의 설정 절, `references/waiting.md` 의 알림 표, `lib/commands.ts` 의 명령 표가 바뀐다(PR2). 기록 파일은 orch 만 읽으므로 `docs/data-schema.md` 의 상태 파일 표에는 넣지 않는다.
- 바꾸는 스킬마다 `changes/<슬러그>.<등급>.md` 조각을 더한다.

## 결정

| 결정 | 종류 | ADR 또는 필요 없음의 이유 | 현재 규칙의 원본 |
| --- | --- | --- | --- |
| worker 검증을 골라 돌리기로 바꾸고 전체는 CI 에 맡긴다 | process | 필요 없음. 선택 이유는 스펙 DECISION5, DECISION8 이 갖고 대안 비교가 끝났다 | 이 저장소의 공통 지시서 사본과 `docs/contributing.md` |

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 골라 돌리기의 자리 | orch 가 아니라 이 저장소 실행기와 새 모듈에 둔다 | 작성자 | 골라 돌리기는 이번에 TypeScript 만 하고(스펙 DECISION12), 실행기가 이미 테스트 목록과 tsc 를 소유한다 |
| DECISION2 | 경로 참조 따라가기 | 문자열 리터럴과 같은 호출 안 조각을 이어 실제 파일을 가리키면 참조로 센다 | 작성자 | orch 테스트 대부분이 스크립트를 경로로 띄운다. 놓친 것은 스펙 DECISION4 대로 CI 가 받친다 |
| DECISION3 | 골라 돌리기가 대기열을 거치는 수 | 고른 파일 20개 이상이면 대기열을 거친다 | 작성자 | 2026-12-06 실측에서 파일 평균 19초(7610초/398)라 20개면 동시 4개로도 1분 반을 넘는다. 공통 지시서의 "파일 하나나 폴더 하나는 감싸지 않아도 된다" 와 맞는다. 구현 PR 에서 측정해 상수를 고칠 수 있다 |
| DECISION4 | 기록 자리 | 저장소 orch 루트 `state/test-times.jsonl` | 작성자 | 저장소마다 기준과 CI 가 다르고, 루프가 저장소 단위로 돈다. 맥 공용 폴더에 두면 저장소끼리 섞인다 |
| DECISION5 | CI 기록을 받는 방법 | 실행기 `summary.txt` 를 artifact 로 올리고 루프가 내려받는다 | 작성자 | job 로그를 읽으면 형식이 흔들리고, JUnit 저장소도 결과 파일을 artifact 로 올리는 방식이 같다 |
| DECISION6 | 보드 항목 id | 고정 id `test-speed-slow` 하나 | 작성자 | 스펙 DECISION19 의 "항목 하나에 모으고 닫힌 뒤 다시 올린다" 를 id 하나로 다시 열기만 하면 된다 |
| DECISION7 | 조회 간격 | 30분 | 작성자 | main CI 는 한 번에 6~10분이고 하루 여러 번 돈다. 기준 판단은 급하지 않아 GitHub API 호출을 아낀다 |
| DECISION8 | tsc 를 골라 돌리기에 넣을지 | 바뀐 `.ts` 파일이 있으면 돈다 | 작성자 | 타입 오류는 import 그래프 밖 파일에서 드러날 수 있고, tsc 는 1분 안쪽이다 |
| DECISION9 | 닫힌 항목을 다시 여는 기준 | 닫은 시각 뒤의 CI 기록만으로 다시 판단한다 | 작성자 | 중앙값이 닫기 전 기록을 품고 있어 그대로 보면 닫자마자 다시 열린다. 스펙 DECISION19 의 뜻(고친 뒤에도 느리면 다시 올린다)을 지킨다 |
| DECISION10 | 루프가 보드 목록을 고치는 때 | `wait` 항목만 고치고 `doing` 은 건드리지 않는다 | 작성자 | `set --detail` 이 하위 줄 전체를 바꿔 맡은 worker 의 단계 줄을 지운다 |
| DECISION11 | JUnit 형식의 전체 시간 | testsuite 시간의 합을 쓰고 기준값은 저장소 설정으로 맞춘다 | 작성자 | 결과 파일에 shard 의 실제 걸린 시간이 없다. job 시간은 설치와 준비가 섞여 테스트 시간이 아니다 |
| DECISION12 | 제품 모듈이 적은 문서 이름 | 배포하는 폴더의 제품 모듈이 루트 기준으로 적은 문서 경로는 참조로 세지 않는다 | 작성자 | 이 모듈은 설치돼 다른 저장소에서 돌고, 적힌 이름은 그 저장소에서 찾을 파일이다. `docs/contributing.md` 하나를 바꾸면 테스트가 463개 골라졌다(2026-12-24 측정). 파일 이름을 예외로 적으면 새 목록이 생길 때마다 빠진다 |
| DECISION13 | 문서에서 출발한 길이 멈추는 곳 | 테스트 파일에서 멈춘다 | 작성자 | 문서 내용은 그것을 읽는 테스트의 결과만 바꾼다. 테스트를 이름이나 폴더로 가리키는 실행기와 구조 검사를 거치면 DECISION12 뒤에도 190개가 남았다(2026-12-24 측정) |

# 기여

이 저장소를 고치는 사람이 읽는 문서예요. 스킬을 쓰기만 하는 사람은 루트 [README](../README.md) 로 충분해요.

## 준비

체크아웃과 worker 워크트리에서는 먼저 루트 의존을 설치해요.

```bash
npm ci --ignore-scripts
```

플러그인 설치본은 Claude Code 가 의존을 설치해요([ADR-030](adr/030-plugin-npm-dependencies.md)).

## 테스트

테스트 명령은 둘이에요. 둘 다 저장소 루트에서 돌려요.

```bash
node scripts/run-tests.ts
claude plugin test .
```

- `node scripts/run-tests.ts` 는 Node 24 이상에서 node 테스트와 tsc 타입 검사를 함께 돌아요. CI 는 같은 실행기를 여러 shard 로 나눠 돌려요.
- `claude plugin test .` 는 `claude-code/testing` 을 쓰는 TypeScript 테스트를 돌려요. 로그인이나 API 키가 필요하지 않아요. 인자 없는 전체 실행에는 들지 않아요.

### Oxlint 검사

저장소 루트에서 Oxlint를 돌리면 TypeScript와 JavaScript의 정확성 규칙을 검사해요. CI와 같은 명령으로 경고도 실패로 처리해요.

```bash
npx -y oxlint@1.97.0 --deny-warnings
```

커밋할 때도 검사하려면 `node githooks/install.ts`로 훅을 걸어요. 훅은 스테이징된 `.ts` 파일의 커밋 예정 내용을 검사해요. PATH에 지정한 버전이 없으면 CI와 같은 `npx -y oxlint@1.97.0`으로 돌리고, npx도 없을 때만 설치 방법을 한 줄로 안내하고 커밋을 계속해요.

### Oxfmt 포맷

저장소 루트에서 TypeScript와 JavaScript 파일을 포맷하거나 CI와 같은 명령으로 검사해요. 대상은 `.oxfmtrc.json`이 정해요. 문자열의 기본 따옴표는 큰따옴표예요. Markdown, 테스트 입력과 골든 결과, kit 원본과 복사본은 제외해요.

```bash
npx -y oxfmt@0.82.0 --write
npx -y oxfmt@0.82.0 --check
```

`node githooks/install.ts`로 훅을 걸면 커밋할 코드만 검사해요. PATH에 지정한 버전이 없으면 CI와 같은 `npx -y oxfmt@0.82.0`으로 돌리고, npx도 없을 때만 설치 방법을 한 줄로 안내하고 커밋을 계속해요.

### 함수 사이의 빈 줄

최상위의 함수 선언, 클래스, 여러 줄짜리 화살표 함수는 앞뒤를 한 줄 띄워요(사용자 결정 2026-12-26). 한 줄짜리 화살표 함수가 이어진 묶음, 한 함수의 오버로드 선언과 본문은 붙여 둬도 돼요. Oxfmt에는 빈 줄을 넣는 설정이 없어 Oxlint에 플러그인을 연결해 검사해요. 규칙과 제외할 폴더는 `.oxlintrc.layout.json`이 정해요.

```bash
npx -y oxlint@1.97.0 -c .oxlintrc.layout.json --fix             # 고친다
npx -y oxlint@1.97.0 -c .oxlintrc.layout.json --deny-warnings   # CI와 같은 검사
```

두 명령 모두 `npm ci --ignore-scripts`로 의존을 설치한 체크아웃에서 돌아요. 커밋 훅은 스테이징된 파일만 검사하고, 어기면 고칠 명령을 보여요. 플러그인이 없으면 이유를 알리고 이 검사만 건너뛰어요.

`modules/testkit/git-memory.ts`처럼 스킬에 복사본이 있는 파일이 바뀌었으면 `node scripts/repo-checks/sync-kit.ts`로 복사본을 맞춰요. 복사본 폴더는 검사에서 빠져 있어요.

### 일괄 변경을 건너뛰는 git blame

일괄 포맷과 빈 줄을 넣기 전의 수정 이력을 `git blame`에서 보려면 체크아웃마다 아래 설정을 한 번 실행해요.

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

### 고치는 중의 검증

worker 와 로컬 검증은 전체 대신 `--changed` 로 바뀐 파일이 영향을 주는 테스트만 돌려요. 전체 테스트는 CI 와 머지 전 검사가 맡아요.

```bash
node scripts/run-tests.ts --changed          # 기준(origin/main)과 갈라진 곳부터 바뀐 파일로 고른다
node scripts/run-tests.ts --changed --list   # 돌리지 않고 고른 목록만 본다
node scripts/run-tests.ts --changed --changed-all  # 고른 검사를 모두 돌린다
```

- 바뀐 파일을 import 하거나 경로로 읽고 띄우는 테스트를 거슬러 찾아 골라요. 바뀐 `.ts` 가 있으면 tsc 도 돌아요.
- 폴더를 훑는 구조 검사도 관련 경로가 바뀌면 골라요. 새로 만든 파일과 지운 파일에도 같은 규칙을 적용해요. 스킬 스크립트를 지우면 문서에 옛 경로가 남았는지 보는 검사도 골라요.
  스킬의 TypeScript 스크립트, orch 코어와 루프, 스킬 Markdown 에 걸리는 검사는 `scripts/test-runner/test-select.ts` 의 `STRUCTURAL_CHECKS` 표에서 확인해요.
- 기록한 출력과 비교하는 고정 출력 검사(`golden.spec.ts`, `loop-order.spec.ts`)는 기록이 돌리는 명령의 import 를 따라가 골라요. 명령이 불러오는 파일을 바꾸면 폴더가 어디든 직접 관련 테스트로 돌아요. 대상은 같은 파일의 `RECORDED_CHECKS` 가 가져요.
- 실행 설정(`package.json`, `package-lock.json`, `tsconfig*.json`, 실행기와 고르기 모듈)을 바꿨으면 타입 검사, 직접 관련 테스트, 영역마다 빠른 대표 테스트 하나를 1~2분 안에 돌아요. 전체는 CI 가 확인해요(사용자 결정 2026-12-25).
  - 영역은 스킬 하나, orch 스크립트의 하위 폴더 하나처럼 폴더로 나눠요. 대표는 실행할 때마다 계산하니 테스트를 더하거나 옮겨도 따로 등록하지 않아요.
  - 널리 쓰는 모듈을 함께 바꾸면 직접 관련 테스트가 늘어 2분을 넘을 수 있어요.
  - 컴퓨터가 바빠도 같은 묶음을 돌고, 대기열은 거치지 않아요. 전체를 로컬에서 돌리려면 `--changed-all` 을 줘요.
  - 실행 설정의 목록은 `scripts/test-runner/test-select.ts` 의 `RUNTIME_FILES` 가 가져요.
- `.claude-plugin/` 아래나 `SKILL.md`, `*.test.ts`, hooks 모듈(`hooks.json` 의 `modules`)이 거슬러 불러오는 파일을 바꿨으면 `claude plugin test .` 도 같은 결과 폴더에서 돌아요. hooks 모듈에서 못 읽는 `node:` 모듈을 불러오면 플러그인 테스트에서만 드러나요.
  - 실행 설정을 함께 바꿨으면 플러그인 테스트도 로컬에서 돌지 않고 CI 에 맡겨요. 로컬에서 돌리려면 `--changed-all` 을 줘요.
- 고른 테스트가 60개를 넘거나 1분 평균 부하가 사용 가능한 CPU 수 이상이면 대기열을 건너뛰고 직접 관련 테스트를 기본 한 파일씩 돌리면서 타입 검사도 해요. 나머지 검사는 CI 에 맡겨요.
- 전체를 돌거나, 플러그인 테스트를 돌거나, 구조 검사(`skills/orch/tests/structure/`)를 뺀 실행 파일이 20개 이상이면 스스로 `orch slot heavy` 대기열을 거쳐요. 밖에서 감싸지 않아도 돼요.
- 플러그인 테스트가 들었거나 `--local` 을 주면 대기열이 원격 인스턴스로 보내지 않고 이 맥에서 돌아요. 원격에는 `claude` 가 없을 수 있고, 시간이나 캐시를 재는 검증은 이 맥에서 해야 하기 때문이에요.
- 고른 테스트가 0개면 `CI 에 맡긴다` 를 쓰고 종료 코드 0 으로 끝나요. 테스트가 통과했다는 뜻이 아니라 돌린 테스트가 없다는 뜻이에요.
- 표에 없고 파일 이름으로 연결할 수 없는 검사는 CI 의 전체 테스트에서 확인해요.

`run-tests.ts` 는 아래 옵션을 받아요. 사용법 전체는 파일 맨 위 설명에 있어요.

| 하려는 일 | 명령 | 알아 둘 것 |
| --- | --- | --- |
| 바뀐 것만 | `node scripts/run-tests.ts --changed` | 기준은 `--base REF` 로 바꿔요. 커밋하지 않은 변경만 보려면 `--base HEAD` 예요 |
| 한 파일이나 폴더만 | `node scripts/run-tests.ts skills/machine-cleanup/tests` | tsc 는 돌지 않아요 |
| 타입만 | `node scripts/run-tests.ts --tsc-only` | 테스트는 돌지 않고, 파일 인자와 함께 줄 수 없어요 |
| 이 맥에서만 | `node scripts/run-tests.ts --changed --local` | 대기열을 거쳐도 원격 인스턴스로 보내지 않아요. 시간이나 캐시를 잴 때 써요 |
| 동시 수 낮추기 | `node scripts/run-tests.ts --concurrency 4` | 기본은 CPU 수 이하, 최대 8이에요. CI 밖에서 CPU 하나당 1분 평균 부하가 1 이상이면 기본 동시 수를 최대 2로 낮춰요. 값을 주면 그대로 써요 |
| 오래 걸릴 때 | `--background` 로 띄우고 `--wait` 로 기다리기 | 한 번의 `--wait` 는 Bash 도구의 600초 안에 끝나요 |

테스트는 실행별 임시 홈에서 돌고, 실행한 세션의 `ORCA`, `ORCA_*`, `ORCH_*` 변수를 받지 않아요. Orca 터미널에서 돌려도 CI 와 같은 환경이 되게 하려는 거예요. 이 값이 필요한 테스트는 스스로 넣어요.
테스트를 하나도 돌지 않았으면(의존 설치가 lock 과 다를 때 등) 표준 출력에 `결과: 테스트를 돌지 않았다` 줄을 내고 종료 코드 2 로 끝나요.

`node <파일>.spec.ts` 처럼 실행기를 거치지 않으면 `skills/orch/tests/helpers/session-env.ts` 를 불러오는 테스트만 빈 임시 홈에서 돌고 위 변수도 받지 않아요. `in-process.ts` 처럼 그 파일을 불러오는 도우미를 써도 같아요.
나머지 테스트에는 임시 홈이 없어요. 이때 테스트가 실제 홈의 `~/.orch` 에 있는 보드나 승인 파일에 쓰려고 하면 오류로 막아요.

저장소로 넘기는 임시 폴더는 git 저장소로 만들어요. git 밖 폴더의 보드는 홈 보드로 정해지기 때문이에요. 테스트인지 판별하는 조건과 판별하지 못하는 경우는 `modules/kit/real-home-guard.ts` 머리 주석에 있어요.
실행 중에 홈 보드(`~/.orch/board.json`)가 바뀌면 다른 세션이 고쳤을 수 있어 실패로 세지 않고 한 줄로 알려요.

### 테스트에서 프로세스를 띄우지 않기

테스트는 자식 프로세스를 띄우지 않아요(test-speed 스펙 DECISION20, 2026-12-14). 남은 프로세스가 CPU 를 오래 쓰거나, 이 맥의 환경 변수가 테스트로 새는 일을 막으려는 거예요.

- 판단은 함수로 직접 불러요. GitHub 와 git 은 메모리 가짜로 대신해요.
  - git 가짜는 `modules/testkit/git-memory.ts` 를 써요. `SHARED_SKILLS` 에 든 스킬은 스킬 폴더 안 `scripts/kit/git-memory.ts` 복사본을 쓰고, 없으면 `node scripts/repo-checks/sync-kit.ts --add <스킬 폴더> git-memory.ts` 로 만들어요.
- 프로세스 교체, 잠금 다툼, 종료 신호처럼 운영체제가 맡는 동작은 그렇게 동작한다고 봐요. 우리 코드의 판단만 함수로 뽑아 테스트해요.
- orch 하위 명령의 실행 경로는 진입점이 그 하위 명령을 함수로 찾아 부르는 확인으로 지켜요. 하위 명령마다 하나씩 있는지는 `scripts/test-runner/check-subcommand-tests.ts` 가 세요.
- `scripts/test-runner/check-no-process-tests.ts` 가 테스트 파일과 테스트 도우미를 검사해요. CI 에서도 돌아요. 지금 프로세스를 띄우는 파일은 `scripts/test-runner/no-process-allowlist.txt` 에 있고, 이 목록은 줄기만 해요.
  - 테스트 파일, 테스트 도우미, 허용 목록이 바뀌면 로컬의 `--changed` 도 이 검사를 골라요.
  - 실행기는 허용 목록 밖 테스트가 자식 프로세스를 띄우려 하면 호출을 막고 실패로 세요. 결과 폴더의 `no-process.jsonl`에 테스트 파일과 명령을 남기고 요약에 호출 건수를 적어요. 호출만 조사할 때는 `--record-on-process`로 기록만 할 수 있어요.
  - 목록에 없는 파일이 프로세스를 띄우면 `NEW` 로 실패해요.
  - 목록의 파일을 옮겨 더는 띄우지 않으면 `STALE` 로 실패해요. `--prune` 으로 목록에서 빼요.

### orch 테스트 자리

orch 테스트는 확인하는 스크립트 바로 옆에 `<이름>.spec.ts` 로 둬요. 스크립트를 고칠 때 볼 테스트가 같은 폴더에 있게 하려는 거예요. 경로는 `skills/orch/` 기준이에요.

| 대상 | 자리 |
| --- | --- |
| 스크립트 하나를 확인하는 테스트 | 그 스크립트와 같은 폴더(`scripts/core/config-schema.ts` 의 테스트는 `scripts/core/config-schema.spec.ts`) |
| 여러 스크립트를 다루는 테스트 | 테스트 이름과 앞 낱말이 가장 많이 겹치는 스크립트 옆. 겹치는 것이 없으면 가장 많이 가리킨 폴더 |
| 진입점으로 명령 하나를 부르는 테스트 | 그 명령 스크립트 옆(`board-edit.spec.ts` 는 `scripts/board/`) |
| 훅 테스트 | `hooks/` 의 훅 스크립트 옆 |
| 폴더 구조, 문서와 코드의 대조, 금지 import 처럼 대상이 하나가 아닌 검사 | `tests/structure/` |
| 진입점과 실행기 자체, 여러 명령을 한 번에 도는 고정 입력 기록 | `tests/cli/` |
| 여러 테스트가 쓰는 도우미 | `tests/helpers/` |
| 가짜 실행 파일, 녹화, 고정 입력 기록 | `tests/fixtures/`, `tests/golden/`, `tests/loop-order/` |

- 스크립트 폴더에는 운영 코드와 `*.spec.ts` 만 둬요. 도우미와 고정 입력을 두면 묶음 폴더의 `.ts` 를 세는 검사가 운영 스크립트와 구분하지 못해요. 스크립트 폴더를 훑는 코드는 `.spec.ts` 를 빼고 세요.
- 스크립트 옆 테스트는 타입 검사에서 빠져 있어요(`tsconfig.json` 의 `exclude`).

### orch 의 동작 보존 검사

orch 의 구조만 고칠 때는 바꾼 함수의 테스트와 함께 아래 검사를 돌려요. 저장소 루트에서 실행해요.

```bash
node scripts/run-tests.ts skills/orch/tests/structure/core-boundary.spec.ts skills/orch/tests/structure/core-dedup.spec.ts skills/orch/scripts/core/core-values.spec.ts
node skills/orch/tests/fixtures/golden-run.ts
node skills/orch/tests/fixtures/loop-order-run.ts
```

- `golden-run.ts` 는 임시 폴더에서 루프 틱, 머지 큐, 정리를 돌리고 출력과 끝난 뒤 상태를 `tests/golden/` 의 기록과 비교해요.
- `loop-order-run.ts` 는 루프 틱이 Run 마다 번갈아 도는 순서를 `tests/loop-order/` 의 기록과 비교해요.
- `--record` 는 새 기준을 만들 때만 써요. 구조만 고치는 PR 은 기존 기록과 테스트 기대값을 그대로 둬요.

### CI

CI 는 PR 과 main push 에서 돌아요. 각 shard 가 `node scripts/run-tests.ts --shard` 로 맡은 테스트를 돌려요. shard 는 `scripts/test-runner/shard-times.json` 의 파일별 시간으로 고르게 나눠요.

이 시간 표는 `node scripts/test-runner/shard-times.ts` 로 다시 써서 커밋해요. `gh` 로 CI 의 artifact 를 받을 수 있어야 해요. 끝까지 돌지 않은 실행은 건너뛰어요.

표에 없는 테스트 파일이 10% 를 넘으면 `run-tests.ts` 가 이 명령을 한 줄로 알려요. 인자 없는 실행, `--shard`, `--changed`(`--list` 제외)에서 나오고 실패로 치지 않아요. `--background` 로 띄우면 `--wait` 출력이 아니라 결과 폴더의 `runner.log` 에 남아요. 테스트를 옮겨 시간만 크게 바뀐 것은 알리지 않으니 그때도 다시 써요.

플러그인 테스트, 타입 검사, Oxlint, Oxfmt, 빈 줄 검사는 `Checks` job 이 shard 와 나란히 돌려요. 결과를 모으는 job 은 없어요. runner 를 한 번 더 기다리지 않게 하려는 것이에요.

각 shard 는 파일별 시간이 든 `summary.txt` 를 `test-times-<shard>` artifact 로 14일 동안 올려요. orch 상주 루프가 설정 `test_times.workflow` 를 가진 저장소에서 이 기록을 모아 느린 테스트를 보드에 올려요. 느린 테스트를 줄일 때는 `orch test-times bench` 로 전후 시간을 재고, 빼거나 줄인 확인을 PR 본문에 적어요.

### Claude 리뷰

`.github/workflows/claude-review.yml` 이 PR 을 [코드 리뷰 지침](code-review.md)으로 리뷰하고 줄 댓글을 달아요. PR 을 열거나, Ready 로 바꾸거나, 새 커밋을 올리거나, base 나 글을 고치면 돌아요. Draft, 포크, 봇의 PR 에서는 돌지 않아요.

두 번째부터는 지난 리뷰 뒤의 변경과 앞 지적만 봐요. base 를 바꿔 리뷰하지 않은 변경이 들어오면 전체를 다시 봐요. 글만 고치거나 같은 커밋에서 Draft 와 Ready 를 오가면 모델을 다시 부르지 않아요.

`claude-review` 체크는 지금 HEAD 를 끝까지 봤고 P0, P1, P2 지적이 남지 않았을 때만 성공해요. 실패한 이유는 그 job 의 로그 끝에 있어요.

| 실패한 이유 | 할 일 |
| --- | --- |
| 고칠 지적이 있다 | 고쳐서 push 해요. 고칠 것이 없으면 근거를 답글로 달고 스레드를 해결한 뒤 실행 전체를 다시 돌려요 |
| 사용량 소진만 명시됐다 | 작업반장이 아래 절차로 Codex 리뷰를 확인해요 |
| 토큰이 없다 | 토큰을 넣고 실패한 job 만 다시 돌려요. 14일이 지났으면 실행 전체를 다시 돌려요 |
| 끝까지 보지 못했다 | 실행 전체를 다시 돌려요 |

Claude 리뷰가 실패하면 메인 작업반장이 [최신 커밋의 Codex 리뷰](features/merge/merge-readiness/flow.md#claude-리뷰가-실패했을-때)를 직접 요청해요. 같은 범위의 완료 결과는 재사용해요. 사용량 소진만 경고로 구분하고, 다른 실패는 원인을 해결한 뒤 다시 검사해요.

지금 HEAD 에서 돈 실행이 있으면 그 실행을 다시 돌려요. `gh workflow run` 은 지금 HEAD 에서 돈 실행이 없거나 PR 전체를 처음부터 다시 볼 때만 써요. 새로 부른 실행은 앞 실행의 실패한 체크를 대신하지 못할 수 있어요.

```bash
gh run rerun <실행 번호>                                          # 실행 전체
gh run rerun <실행 번호> --failed                                 # 실패한 job 만
gh workflow run claude-review.yml -f pr_number=<PR 번호> -f full=true   # PR 전체를 처음부터 다시 리뷰
```

- 모델은 저장소 secret `CLAUDE_CODE_OAUTH_TOKEN` 으로 불러요. 토큰은 `claude setup-token` 으로 만들어요.
- 리뷰 도구와 지시문은 기본 브랜치의 것을 써요. `scripts/pr/` 나 `.github/prompts/claude-review.md` 를 고친 PR 은 머지한 뒤의 리뷰부터 바뀐 동작이 나와요.

## PR

- PR 은 draft 없이 main 으로 열어요.
- CI 의 모든 `Tests shard` 와 `Checks` job 이 통과해야 머지해요. job 이름이나 shard 수를 바꾸면 orch 설정 `queue.required` 도 함께 바꿔요.
- CI 는 PR 이 더한 커밋의 메일도 검사해요. 올리기 전에 `node scripts/repo-checks/author-mail.ts origin/main HEAD` 로 확인할 수 있어요.
- foreman 을 쓰면 이 저장소의 고유 규칙은 각자의 `.orch/overlay.md` 에 둬요. git 이 추적하지 않고, 적는 법은 [오버레이 양식](../skills/orch/templates/overlay.md)에 있어요.
- 루트 README, `docs/`, 스킬 README 가 지금 동작과 어긋났으면 저장소 스킬 [`docs-refresh`](../.claude/skills/docs-refresh/SKILL.md) 로 고쳐 문서 PR 을 올려요. 플러그인에 넣지 않고 이 저장소에서만 떠요.

## 고치는 동안

작업 트리를 세션에 로드하는 방법은 [고치는 동안의 확인](features/repo/plugin-install/flow.md#고치는-동안의-확인)에 있어요.

설치 기록에 user 범위 설치본이 있으면 `orch` 실행기는 `--plugin-dir` 로 로드한 작업 트리가 아니라 설치본으로 넘겨요.
작업 트리의 orch 스크립트를 돌리려면 `ORCH_SCRIPTS_DIR` 을 줘요.

```bash
ORCH_SCRIPTS_DIR="$(git rev-parse --show-toplevel)/skills/orch/scripts" orch loop status
```

## 저장소 구조

별도 요구사항이나 설계 결정 없이 스킬을 합치거나 이름만 바꿀 때는 `SKILL.md`와 테스트로 관리해요. 설계가 복잡하거나 여러 스킬에 걸친 결정을 남겨야 할 때는 기능 문서를 따로 써요.

폴더마다 어떤 파일을 두는지, 새 파일을 어디에 둘지, 무엇을 import 할 수 있는지는 [코드 구조](code-architecture.md)에 있어요.
그 문서에는 파일 하나의 역할을 적지 않아요. 역할은 파일의 머리 주석에 적어요. 표에 파일을 적으면 `scripts/repo-checks/package-rules-doc.spec.ts` 가 막아요.

- Claude 의 Bash 호출을 막는 새 규칙은 `hooks.json` 에 따로 등록하지 않고 `skills/orch/hooks/lib/bash-rules.ts` 의 목록에 더해요. 따로 등록하면 명령마다 node 가 하나씩 더 떠서 `plugin-manifest.spec.ts` 가 막아요.
- 스킬 전용 훅과 스크립트는 그 스킬 안에 둬요. Git 훅과 Claude 실행 훅을 같은 폴더에 모으지 않아요.
- 스킬 이름과 호출 명령은 유지돼요. 플러그인은 갱신하면 새 배치를 받아요.
- 옛 경로의 스킬 사본이나 호환 링크는 저장소에 남기지 않아요. 팀 내보내기는 팀의 `skills/<이름>/` 구조를 유지하고 상대 참조도 맞춰요.

### 결정 기록의 번호

`docs/adr/` 에는 다른 기술이나 구조를 고를 수 있었고 우리 상황 때문에 이것을 골랐다고 한두 문장으로 말할 수 있는 결정만 둬요. 기준은 [ADR 규칙](../skills/technical-design/references/adr-rules.md#남길-조건)에 있어요.
2026-12-24 에 이 기준에 맞지 않는 기록을 지우고 이유를 기능 문서와 이 문서로 옮겼어요. 지운 기록은 `git show 330dbf4:docs/adr/<파일>` 로 봐요.

이 기준을 정한 043번도 문서를 쓰는 규칙이라 지웠어요. 그 기록은 `git show 03d70bc6f:docs/adr/043-adr-technical-decisions-only.md` 로 봐요.

지운 번호는 다시 쓰지 않아요. 052번까지 썼으니 다음 기록은 053번부터예요. 번호 예약 명령은 남은 파일의 가장 큰 번호 다음을 줘서, 지금은 이미 쓴 047번을 줘요. 그래서 다음 기록 하나는 이 명령을 쓰지 않아요. 코디네이터가 053번으로 정해 지시서에 적어요. 053번이 main 에 들어간 뒤부터 다시 예약 명령을 써요.

## 스크립트를 쓸 때

언어와 npm 의존의 규칙은 [저장소 실행 규칙](code-architecture.md#저장소-실행-규칙)에, import 범위는 [의존 방향](code-architecture.md#의존-방향)에 있어요. 쓰는 법은 아래를 따라요.

- **문법**: Node 의 타입 제거가 지우는 문법만 써요. `enum`, `namespace`, 생성자 매개변수 속성은 쓰지 않아요. 상대 import 에는 `.ts` 를 적고, 타입만 가져오면 `import type` 을 써요.
- **의존**: 새 npm 의존은 루트 `package.json` 에 정확한 버전으로 적고 `package-lock.json` 을 함께 커밋해요. `node_modules` 는 커밋하지 않아요. 의존을 쓰는 파일은 `scripts/repo-checks/runtime-policy.json` 의 `bare_imports` 에 더해요.
- **Node 버전**: 최소 버전의 원본은 같은 파일의 `min_node` 예요. 진입 파일이 줄 머리에 적은 `const MIN_NODE = [a, b]` 를 저장소 검사가 이 값과 대조해요.
- **주석**: 한국어로 쓰고, 함정에는 이유를 적어요. 사용법, 옵션, 종료 코드는 머리 주석이 갖고 문서에는 옮겨 적지 않아요. orch 명령은 `--help` 가 가져요.
- **부르는 방식**: 스킬 문서에서는 `node "$SKILL_DIR/scripts/<이름>.ts"` 로 불러요. orch 는 `orch <묶음> <동작>` 으로 부르고, orch 스크립트끼리는 진입점을 거치지 않고 파일 경로로 불러요.
- **orch 의 오류 출력**: 조회 실패처럼 코디네이터가 알아야 하는 것은 표준 출력에 대문자로 시작하는 줄(`WATCH-ERROR`, `HOOK-FAIL`)로 내요. 하네스는 표준 오류를 알림으로 보내지 않아요.

파일을 새로 만들거나 옮겼으면 아래 검사를 돌려요. 허용하지 않은 Python, 셸 파일과 JS 진입, 패키지 import 를 파일 이름과 함께 내요.

```bash
node scripts/repo-checks/runtime-policy.ts --pending
```

## 공용 도구

스킬이 아닌 공용 도구는 그 도구를 소유한 스킬 폴더 안에 둬요.

| 도구 | 하는 일 | 쓰는 스킬 |
| --- | --- | --- |
| `skills/browser/browser-driver` | 브라우저 백엔드가 달라도 같은 명령으로 조작해요. 실패를 종료 코드로 드러내요 | `browser`, `content-preview`, `presentation` |

- `browser-driver` 의 소유자는 `browser` 스킬이에요. 팀 저장소에는 `skills/browser` 아래에 스킬과 함께 들어가요.
- 스킬은 이 도구를 저장소 안에서 찾고, 없으면 개인이 걸어 둔 것으로 내려가요.
- 이 플러그인의 루트 `bin/` 에는 orch 실행기 `orch` 하나만 있어요. `browser-driver` 는 PATH 명령으로 넣지 않아요.
  - Claude Code 는 켜진 플러그인마다 루트 `bin/` 을 PATH 에 넣어요. PATH 의 `browser-driver` 는 팀 플러그인이 가져요. 여기에도 두면 어느 쪽이 실행될지 PATH 순서가 정하고, 두 사본의 버전도 달라요.
  - 명령을 이 플러그인으로 옮기지도 않아요. 팀 플러그인만 설치한 팀원이 그 명령을 잃어요.
  - `orch` 하나를 허용한 것은 사용자 결정(2026-11-04)이에요. 이 플러그인만 쓰는 이름이라 겹치지 않아요. 근거는 [orch-cli 스펙](features/orch/orch-cli/spec.md)의 DECISION4 에 있어요.

`extensions/work-board/` 는 작업 현황 창 `/board` 를 그리는 mod 예요.
foreman 이 보드를 고치는 `extensions/work-board/bin/board.ts` 도 여기 있어요. 동작은 [`extensions/work-board/README.md`](../extensions/work-board/README.md) 에 있어요.

`scripts/` 에는 이 저장소를 관리하는 명령과, 어느 스킬도 소유하지 않는 검사기를 둬요.
명령은 `node scripts/<이름>.ts` 로 불러요. 옵션과 종료 코드는 각 파일 맨 위 설명에 있어요.

| 스크립트 | 하는 일 |
| --- | --- |
| `scripts/team-export/export-to-team.ts` | 미반영 팀 변경을 조회하고 공용 스킬을 팀 저장소로 내보내요 |
| `githooks/install.ts` | `githooks/` 의 훅을 `.git/hooks` 에 걸어요. `pre-commit` 은 스테이징된 변경 조각과 코드를, `commit-msg` 는 커밋 메시지의 금지어를 검사해요. `post-commit` 은 받아 둔 팀 main에서 미반영 변경을 확인해요 |
| `scripts/run-tests.ts` | node 테스트와 tsc 를 함께 돌고 결과 폴더에 요약을 남겨요. 시작할 때 변경 이력 조각 형식을 먼저 검사해요. 사용법은 위 "테스트" 절에 있어요. 인자 없는 전체 실행은 끝에 `orch test-times record` 로 걸린 시간을 로컬 기록에 남기고(`RUN_TESTS_NO_RECORD=1` 이면 남기지 않아요), 이 기록은 느린 테스트 판단에 쓰이지 않아요 |
| `scripts/pr/claude-review.ts` | PR 의 Claude 리뷰가 볼 범위를 정하고 결과를 게시해요. `claude-review.yml` workflow 가 불러요. 하는 일은 위 "Claude 리뷰" 에 있어요 |
| `scripts/test-runner/test-select.ts` | `--changed` 가 바뀐 파일에서 영향받는 테스트를 고르는 모듈이에요. 규칙은 파일 맨 위 설명에 있어요 |
| `scripts/repo-checks/sync-kit.ts` | `modules/kit/` 의 원본으로 스킬과 도구의 복사본을 맞춰요. `--check` 로 다른 복사본을 찾아요 |
| `scripts/repo-checks/runtime-policy.ts` | 남은 Python 과 셸 파일, 허용한 JS 진입을 `scripts/repo-checks/runtime-policy.json` 과 대조해 새 파일을 막아요. 새 스크립트는 TypeScript 로 써요([ADR-025](adr/025-script-runtime-typescript.md)) |
| `scripts/repo-checks/public-names.ts` | 예시가 아닌 메일 주소, 토큰 모양, 실제 홈 폴더 경로가 저장소 파일에 있으면 막아요 |
| `scripts/repo-checks/long-blocks.ts` | `docs/` 와 README 에 새로 쓰거나 고친 긴 문단(300자 초과)과 긴 표 칸(150자 초과)을 막아요. 전부터 있던 것은 옆의 `long-blocks.json` 에 적혀 있어 막지 않아요 |
| `scripts/repo-checks/author-mail.ts` | 커밋의 작성자, 커미터, 공동 작성자 메일이 허용한 도메인인지 검사해요. 허용 목록은 파일 안의 상수가 가져요 |
| `scripts/repo-checks/test-plugin-install.ts` | 격리된 설정 폴더에서 플러그인 설치를 테스트해요 |
| `scripts/release/check-skill-docs.ts` | 스킬 README 와 CHANGELOG, 변경 이력 조각이 아래 "스킬 README" 와 "버전과 변경 이력" 절의 형식을 따르는지 검사해요 |
| `scripts/test-runner/check-subcommand-tests.ts` | orch 하위 명령마다 진입점을 함수로 불러 확인하는 테스트가 있는지 세요. 옮기는 중인 자식 프로세스 확인도 함께 세고, 확인이 0 개인 하위 명령을 내요. 테스트를 가볍게 한 뒤 확인에 써요 |
| `scripts/test-runner/check-no-process-tests.ts` | 테스트 파일과 테스트 도우미가 자식 프로세스를 띄우는지 검사하고 허용 목록과 대조해요. 사용법은 위 "테스트에서 프로세스를 띄우지 않기" 에 있어요 |
| `scripts/release/skill_changes.ts` | 변경 이력 조각의 이름과 내용 규칙, 조각으로 스킬 버전을 올리고 CHANGELOG 를 줄이는 코드예요. 검사기와 `bump-plugin-version.ts` 가 같이 써요 |
| `scripts/release/bump-skill-minor.ts` | 호환성 변경으로 스킬의 minor 를 직접 올려요. 기본은 미리보기이며 `--apply` 로 써요 |
| `scripts/docs/render-development-loop.ts` | 루트 README 의 Mermaid 원본으로 손그림 SVG 를 다시 그려요 |
| `scripts/docs/render-schema-index.ts` | 저장 파일 형식의 정의(`*.schema.ts`)를 모아 `docs/data-schema.md` 의 목차를 만들어요. `--check` 는 고치지 않고 다른지만 봐요 |
| `scripts/docs/render-board-shots.ts` | 예시 데이터로 `/board` 를 띄워 문서의 보드 사진을 다시 찍어요. 사용법은 아래 "보드 사진 다시 찍기" 에 있어요 |
| `scripts/release/bump-plugin-version.ts` | main 에 들어온 변경 이력 조각과 변경으로 스킬 버전과 플러그인 version 을 올리고 스킬 CHANGELOG 를 줄여요. `plugin-version.yml` workflow 가 불러요 |

## 공용 스킬 내보내기

팀 저장소의 위치와 플러그인 이름은 공개하지 않으려고 이 저장소에 적지 않아요. 클론마다 한 번 아래처럼 정해요. 값은 그 클론의 `.git/config` 에만 남아요.

```bash
git config team-export.dir "$TEAM_WORKTREE"
git config team-export.plugin "$TEAM_PLUGIN"
```

`team-export.dir` 은 팀 워크트리의 루트이고, `team-export.plugin` 은 팀의 `skills/<이름>` 이 상대 링크일 때 본체가 있는 `plugins/<플러그인>` 의 이름이에요.
한 번만 다른 워크트리를 쓰려면 `TEAM_SKILLS_DIR` 과 `TEAM_PLUGIN` 환경 변수를 줘요. 환경 변수가 설정보다 앞서요.

원본 저장소에서 `git fetch origin` 으로 원본 main을 가져온 뒤 매주 아래 명령으로 미반영 팀 변경을 확인해요. 명령이 팀 main을 새로 받아 커밋, 파일, 연결된 PR을 보여 줘요. PR을 찾지 못한 변경도 목록에 남아요.

```bash
node scripts/team-export/export-to-team.ts --team-changes
```

첫 대조는 `--first-review "$BASELINES"` 로 시작해요. `BASELINES` 는 스킬별 마지막 내보내기 때의 `skill`, `sourceCommit`, `teamCommit` 을 담은 JSON 배열 파일이에요.
`teamCommit` 이 팀 main의 첫 부모 이력에 없으면, 그 커밋과 스킬 내용이 같은 머지 커밋부터 그 뒤의 팀 변경을 봐요.
그런 머지 커밋이 없거나 스킬 내용이 다르면 조회를 멈추고, 대조에 쓸 머지 커밋을 직접 적어 다시 실행하라고 안내해요.
대조를 마치면 원본 PR에 `upstream/team-skill-import.json` 을 함께 올려요. `teamCommit` 에 검토한 팀 main 커밋을, `reviewed` 배열의 각 항목에 `skill`, `disposition`, `reason` 을 적어요. 처리 결과는 `imported`(원본에 반영), `equivalent`(이미 같은 동작), `team-only`(팀 배포 전용) 중 하나예요. 팀 PR 주소와 사내 상세는 팀 저장소에 남겨요.
`team-only` 항목에는 내보낼 때 보존할 파일의 스킬 기준 상대 경로를 `paths` 배열에 적어요. 팀 배포 방식이 유지되는 동안 다음 반영 기록에도 이 항목을 남겨요.

팀 main과 같은 커밋에서 시작한 깨끗한 팀 워크트리에서 아래 명령을 실행해요.
미반영 팀 변경이 있거나 반영 기록을 확인할 수 없으면 스킬 파일을 쓰기 전에 멈춰요.
`--source-ref` 로 원본 main에 포함된 커밋을 지정할 수 있어요. 이미 반영한 팀 변경과 마지막 갱신의 원본을 포함하는 커밋을 써요.

```bash
node scripts/team-export/export-to-team.ts --apply
```

복사할 때 아래를 팀 배치에 맞춰요.

- 원본의 `skills/<이름>` 과 `export-only-skills/<이름>` 은 모두 팀의 `skills/<이름>` 으로 가요. 상대 참조도 함께 바꿔요.
- 검토를 맡기는 스킬에는 `agents/` 의 본문을 `references/review-agents/<이름>.md` 로 넣어요. 팀 저장소에는 플러그인 루트의 `agents/` 가 없어요.
- 팀의 `skills/<이름>` 이 상대 링크면 링크가 가리키는 본체를 읽고 써요.
- 매니페스트 폴더(`.claude-plugin/`, `.codex-plugin/`)는 내보내지 않아요.

이미 연 팀 PR을 갱신할 때는 해당 브랜치를 깨끗하게 체크아웃한 팀 워크트리에서 `--update-branch <브랜치>` 를 써요. 최신 팀 main을 합친 뒤 변경 이력 조각을 보존하며 내보내고, 충돌이 나면 그 자리에서 멈춰요.

팀 PR에 스킬 변경, 팀의 변경 이력 조각, `upstream/team-skill-export.json` 을 함께 올려요.
이 기록에는 `sourceCommit`, `teamBase`, `beforeHash`, `afterHash` 가 들어가요. SHA-256 해시는 파일마다 UTF-8 경로의 바이트 수, 콜론, `skills/` 로 시작하는 경로, 실행 권한을 나타내는 `1` 또는 `0`, 내용의 바이트 수, 콜론, 내용 순으로 이어요. 파일은 UTF-8 경로의 바이트 순서로 정렬해요.
스킬의 버전 필드와 `CHANGELOG.md`, 변경 이력 조각은 팀 발행 절차에서 관리해요.

## 흐름 그림 다시 그리기

루트 README "흐름" 의 그림은 README 안의 Mermaid 원본 한곳에서 만들어요.
[렌더링 설정](diagrams/development-loop.config.json)이 손그림 스타일과 고정 seed 를 정해요.

```bash
node scripts/docs/render-development-loop.ts --mmdc /path/to/mmdc
```

Mermaid CLI 12.2.0 을 준비한 뒤 위 명령으로 `docs/images/development-loop.svg` 를 갱신해요.
SVG 를 함께 저장해 GitHub 에서도 같은 손그림 모양으로 볼 수 있어요.

## 보드 사진 다시 찍기

`/board` 화면을 바꾸는 PR 에서는 아래 명령으로 `docs/images/board.png` 와 `extensions/work-board/working-indicator.png` 를 다시 찍어요.

```bash
node scripts/docs/render-board-shots.ts
```

- 지금 작업 트리의 보드를 실제 Claude Code 에 띄워 찍어요. 예시 저장소와 가짜 `gh`, `orca` 를 임시 폴더에 만들어 쓰고, 실제 홈 폴더, API 키, Orca 는 쓰지 않아요.
- `claude`, `python3`, `npm`, Chrome, D2Coding 글꼴이 필요해요. CI 에서는 돌리지 않아요.
- 문서의 사진을 바꾸지 않고 보기만 하려면 `--out <폴더>` 를 줘요. `--cols <칸>` 을 함께 주면 좁은 창도 볼 수 있어요.
- 화면의 색, 배치, 문구를 바꿀 때는 `--full --out <폴더>` 로 전후 사진을 찍어 사용자에게 보이고, 승인받은 뒤에 올려요. 바꾸기 전 화면은 `git archive` 로 푼 폴더를 `--plugin` 에 주면 같은 데이터로 찍혀요.
- 오류 화면을 비교할 때는 `--full` 이나 `--look` 에 `--ready-text "결정 필요 확인 불가"` 처럼 보드에 나타날 문구를 지정해요. 생략하면 기존처럼 `작업 중` 을 확인해요. 대기 시간이 끝나도 문구가 없으면 그 사진을 저장하지 않아요.
- 찍은 뒤 사진을 열어 확인하고, 두 README 의 대체 글과 찍은 날을 맞춰요.

## 스킬을 더할 때

아래를 함께 고쳐요.

- `.claude-plugin/plugin.json` 의 `skills` 배열
- `.codex-plugin/plugin.json` 의 `skills` 배열. Codex 에는 완료 보고와 기다리는 중 턴 종료를 검사하는 훅만 등록해요(이유는 `scripts/repo-checks/plugin-manifest.spec.ts` 머리 주석에 있어요)
- Claude Code 의 기존 `/fos-skills:orch` 호출을 이어 주는 `extensions/orch-compat/` 는 Claude Code 매니페스트에만 등록해요. Codex 는 `skills/orch/` 에 있는 foreman 본체를 읽어요.
- 루트 README 의 스킬 목록 표
- 팀에도 내보낼 스킬이면 `scripts/team-export/export-to-team.ts` 의 `SHARED_SKILLS`
- 처음 `.ts` 를 두는 폴더면 `tsconfig.json` 의 `include`. 빠뜨리면 타입 검사 없이 지나가요

매니페스트의 `skills` 와 `agents` 배열은 이름순으로 둬요. 검토 에이전트를 더하면 Claude 매니페스트의 `agents` 배열만 고쳐요. Codex 매니페스트에는 이 배열을 두지 않아요.

`export-only-skills/korean-check` 는 `SKILL.md` 가 없는 검사기 폴더라 배열에 넣지 않아요. 이유는 아래와 같아요.

- 사용자 결정(2026-12-23): 글쓰기 규칙은 모든 세션이 읽는 `korean-core.md` 한 장으로 두고, 글을 쓸 때마다 스킬을 여는 단계는 없애요. 금지어는 편집 훅과 커밋 훅이 잡아요.
- 줄인 `SKILL.md` 도 남기지 않아요. 스킬 목록에 있으면 글을 쓸 때마다 다시 호출돼요.
- 폴더를 `scripts/` 나 `modules/` 로 옮기거나 금지어 표를 코드 상수로 바꾸지 않아요. 개인 설정, worker 커밋 훅, 덱 검사기, 내보내기, `content-preview` 가 이 경로를 직접 가리켜요.
- 편집 훅은 `.md` 만 봐요. HTML 같은 글은 그 글을 만드는 스킬이 검사 명령을 불러야 해요. Codex 와 팀 플러그인에는 편집 훅이 없어요.
- 팀 저장소에서 `korean-check` 를 스킬 이름이나 `SKILL.md` 로 가리키는 곳은 내보낼 때 함께 고쳐요.

`export-only-skills/content-preview` 는 두 배열에 계속 등록해요. 팀 플러그인을 설치할 수 없는 환경에서도 쓰기 위해서예요. 두 플러그인을 함께 설치하면 같은 스킬이 두 번 떠요.

배열을 고친 뒤 설치까지 확인하려면 `node scripts/repo-checks/test-plugin-install.ts` 를 돌려요.

두 `skills` 배열 가운데 하나라도 빠뜨리면 `node scripts/run-tests.ts scripts/repo-checks` 가 실패해요.

팀에 내보내던 스킬을 없애거나 이름을 바꾸면 옛 이름을 `RETIRED_SKILLS` 로 옮겨요. 그래야 지난 내보내기 기록을 읽고 다음 내보내기가 옛 사본의 공용 파일을 지워요.

- 첫 내보내기 PR에서는 옛 폴더에 남은 `CHANGELOG.md`와 팀의 검사 목록, 문서에 남은 옛 이름을 직접 정리해요.
- 지난 기록에는 직전 해시도 남으므로 그다음 내보내기까지 머지된 뒤에 `RETIRED_SKILLS`와 `upstream/team-skill-import.json`에서 옛 이름을 빼요.

## 코어와 오버레이

- **코어**(이 저장소): 도메인과 무관한 워크플로예요. 단계 뼈대, 핵심 원칙, 검증기가 여기 있어요.
- **오버레이**(각 프로젝트의 `.claude/plan-overlay.md`, `.orch/overlay.md` 같은 파일): 저장소 고유의 단계 변형, 문서 관례, 검증 경로, 실행 명령이 여기 있어요.

코어 SKILL 이 시작할 때 현재 저장소의 오버레이를 읽어 채워요.
오버레이가 없으면 코어 기본값으로 동작해요.

## 스킬 README

스킬 README 의 독자는 이 스킬을 처음 쓰려는 사람이에요. 이 저장소를 고치는 사람이 아니에요.
처음 읽는 사람이 무엇을 덜어 주는지, 어떻게 시작하는지, 어떻게 활용하는지를 README 하나로 알 수 있어야 해요.
이 규칙은 모든 스킬과 mod(work-board 처럼 SKILL.md 가 없는 구성 요소)에 똑같이 적용해요(사용자 결정 2026-11-03).

- **본문은 "~해요" 체로 써요.** 절 제목과 표, 목록 항목은 명사구로 끝내도 돼요.
- **처음 쓰는 순서를 먼저 보여요.** 설치, 부르는 말이나 여는 명령, 첫 결과를 번호 순서로 적어요.
- **활용법은 상황별로 보여요.** "이럴 때 이걸 누르거나 부르면 이렇게 돼요" 처럼 실제 요청과 결과를 붙여요.
- **화면이 있는 기능은 스크린샷을 둬요.** 화면이 바뀌는 PR 에서 함께 새로 찍고, 찍은 날을 그림 아래에 적어요.
- **내부 동작의 세부는 README 에 두지 않아요.** 판정 규칙, 조회 한도, 저장 형식처럼 고치는 사람이 읽을 내용은 그 스킬의 `references/` 문서로 옮기고 README 에서 링크만 걸어요.

절은 아래 순서로 둬요. 필요하면 다른 절을 더해도 돼요.

| 절 | 담는 것 |
| --- | --- |
| 첫 문단 | 이 스킬이 덜어 주는 수고. 제목 바로 밑에 절 제목 없이 둬요 |
| `## 이럴 때 쓴다` | 쓰는 상황과 스킬을 부르는 말 |
| `## 처음 써 보기` | 설치부터 첫 결과까지의 순서. 스킬을 부르는 말 한 줄이면 되는 스킬은 "사용 예시" 로 대신해요 |
| `## 사용 예시` | 활용법. 상황별 요청, 스킬이 하는 일, 받는 결과를 짧게 보여요 |
| `## 받는 것` | 끝났을 때 사용자에게 남는 것 |
| `## 준비` | 설치, 로그인, 개인 설정이 필요할 때만 둬요 |
| `## 함께 쓰는 스킬` | 이 스킬이 맡지 않는 일과 그 일을 맡는 스킬 |

**파일 목록(`## 구성`)은 두지 않아요.**
실행 절차는 `SKILL.md`, 스크립트 동작은 각 파일의 docstring 과 `--help` 가 소유해요. README 에 한 벌 더 두면 한쪽만 고쳐져요.
테스트 실행 명령은 이 문서의 "테스트" 에 둬요.

## foreman 의 글을 둘 자리

같은 내용을 두 곳에 두지 않게 자리마다 맡는 것을 나눠요. 경로는 `skills/orch/` 기준이에요.

| 자리 | 두는 것 | 두지 않는 것 |
| --- | --- | --- |
| `SKILL.md` | 단계, 끝나는 조건, 사용자에게 물을 것, 하지 않을 것 | 옵션 설명, 스크립트 동작 |
| `--help`(원본 `scripts/lib/help/`) | 용도 한 줄, 사용법, 옵션의 뜻과 기본값, 종료 코드, 묶음마다의 안내, 용어 | 내부 동작 |
| 명령 출력 | 판정 줄과, 이어서 할 일이 있으면 `다음: <할 일>` | 사용법 전체 |
| 스크립트 머리 주석 | 판정과 내부 동작. 도움말로 옮기지 않은 묶음은 사용법, 옵션, 종료 코드도 | 다른 스크립트의 동작, 도움말의 사본 |
| `scripts/core/model-table.ts` | 모델의 행과 후보, 등급, 한도 대체, 단가의 값과 근거 | 모델을 고르는 규칙. `orch routing models --help` 가 가져요 |
| `templates/hook.ts`, `templates/overlay.md`, `templates/repo-script.md` | 저장소가 복사해 채우는 양식과 안내 주석 | 핸들러의 입력 필드. `scripts/lib/coordinator/events.ts` 머리 주석이 가져요 |
| `templates/spec-common.md` | 모든 worker 에게 같은 규칙의 유일한 원본. 저장소에 복사하지 않고 띄울 때 합쳐요. `{{...}}` 는 `worker.common` 설정으로 채우는 값에만 써요 | Run 마다 바뀌는 값, 허락. 허락은 지시서 머리의 `permissions` 가 가져요 |
| `templates/independent-review.md` | 준비됨 전에 독립 리뷰를 돌리는 순서, 리뷰어에게 줄 글, PR 본문의 절 | 돌릴지와 재리뷰 기준. `templates/spec-common.md` 가 가져요 |
| 저장소의 `.orch/specs/spec-common.md` | 그 저장소만의 규칙과, 이름을 적어 바꿔 쓴 공통 규칙 | 공통 규칙의 사본, 값 |
| 저장소의 `.orch/overlay.md`, `.orch/config.json`, `.orch/hooks/` | 저장소 고유 값과 일 | 코어 규칙의 사본 |

도움말은 명령마다 1,000자까지이고, `skills/orch` 의 참조 문서에도 글자 수 상한이 있어요(`skills/orch/tests/structure/` 의 `help-limits.spec.ts`, `docs-size.spec.ts`). 문서를 줄였으면 상한도 함께 내려요.

## 버전과 변경 이력

플러그인 버전은 `.claude-plugin/plugin.json` 의 `version` 하나예요. 스킬 버전은 `SKILL.md` 의 `metadata.version` 이고, 새 기능과 바뀐 사용법은 같은 폴더의 `CHANGELOG.md` 에 남겨요.
둘 다 main 에 머지될 때 `.github/workflows/plugin-version.yml` 이 올려요. 외부에 공개하기 전에는 `0.Y.Z` 를 쓰고 `1.0.0` 은 사람이 정해요. 플러그인 버전을 머지마다 올리는 이유는 [ADR-019](adr/019-plugin-version-auto-bump.md) 에 있어요.

| 등급 | 언제 | PR 이 더하는 조각 | 머지되면 |
| --- | --- | --- | --- |
| minor | 새 기능을 더하거나 기존 사용법을 바꿔요 | `<스킬 폴더>/changes/<슬러그>.minor.md` | 스킬과 플러그인의 minor 가 올라요 |
| patch | 기존 사용법을 유지하며 고쳐요 | 없어요 | 플러그인의 patch 만 올라요. 스킬 버전은 그대로예요 |

플러그인 버전은 머지마다 올라요. 이 값이 바뀌어야 설치한 쪽의 `update` 가 새 복사본을 받아요. 그 push 가 `plugin.json` 의 version 을 이미 바꿨으면 다시 올리지 않아요. 바뀐 파일이 `plugin.json` 과 변경 이력 조각뿐이고, 이번에 적용하거나 지운 조각이 없어도 다시 올리지 않아요.

`0.Y.Z` 로 바꾼 것은 사용자 결정이에요(2026-11-26). 팀 안에서 먼저 쓰며 고치는 단계라, 준비 중임이 번호에 드러나야 했어요.
쓰던 `20.x` 를 계속 올리면 이미 공개한 버전이라 호환성을 지킨다는 뜻으로 읽힐 수 있었어요. 그때 스킬은 `X.Y.Z` 를 `0.(X+1).0` 으로 옮겼어요.

### 변경 이력 조각

PR 은 버전과 CHANGELOG 를 직접 고치지 않고 조각만 더해요. 같은 스킬을 고치는 PR 끼리 충돌하지 않게 하려는 거예요([ADR-023](adr/023-version-at-merge.md)).

- 스킬 폴더는 `skills/<이름>`, `export-only-skills/<이름>`, `extensions/<이름>` 이에요. 슬러그는 영문 소문자, 숫자, 하이픈으로 PR 마다 겹치지 않게 지어요.
- 내용은 `- ` 줄 1~5개, 줄마다 160자까지예요. `~해요` 체로 쓰고 제목과 버전은 적지 않아요. 커밋 훅(`node githooks/install.ts` 로 걸어요)과 `scripts/run-tests.ts` 가 형식을 검사해요.
- 스킬을 쓰는 사람이 알아야 할 새 기능과 바뀐 사용법만 적어요. 고침, 경위, 실측 수치, 내부 리팩터링은 커밋 메시지와 PR 본문에 적어요.
- 기존 사용법이 깨지면 `- 호환성:` 으로 시작하는 줄에 깨지는 동작과 새 사용법을 적어요.
- 예전 규칙으로 더한 `.patch.md` 조각은 기록하지 않고 지워요. 스킬 버전도 올리지 않아요.

### CHANGELOG

- 머지되면 workflow 가 조각마다 맨 위에 `## 0.Y.Z (한국 시간 날짜)` 절을 하나씩 만들고 조각을 지워요.
- 절은 최근 20개만 둬요. 넘치는 옛 절은 workflow 가 지우고, 지운 기록은 git 이력과 PR 에서 봐요.
- 남은 항목의 글은 고치지 않아요.
- 고침은 기록에 없으므로 스킬 버전의 patch 가 첫 절보다 높을 수 있어요.
- main 과 충돌하면 충돌 난 글을 직접 고르지 않아요. `git checkout origin/main -- <충돌한 CHANGELOG>` 로 main 의 파일을 받은 뒤 저장소 루트에서 아래 명령을 돌려요. 모든 스킬 기록을 규칙대로 줄여요.

  ```bash
  node -e 'import("./scripts/release/skill_changes.ts").then((m) => m.trimChangelogs("."))'
  ```

- 플러그인과 저장소 루트에는 CHANGELOG 를, 저장소에는 git 태그를 두지 않아요.

형식은 `node scripts/run-tests.ts scripts/release` 가 README 형식과 함께 검사해요.

사람이 호환성 변경으로 스킬 버전을 직접 올려야 할 때만 아래 명령을 써요. 미리보기를 보인 뒤 `--apply` 를 주면 `SKILL.md` 와 CHANGELOG 를 함께 고쳐요. 같은 PR 에 조각을 함께 더하면 버전이 두 번 올라요.

```bash
node scripts/release/bump-skill-minor.ts "$SKILL" --note "$NOTE"
```

## 단계 이름 변경

- `planning` 은 `plan`, `build-with-teams` 는 `implementation` 으로 바뀌었어요. 예전 명령 대신 새 이름으로 불러요.
- 기존 계획 경로와 R1/D1 ID 는 읽기 호환으로 유지해요. 오버레이는 `.claude/plan-overlay.md`, `.claude/implementation-overlay.md` 로 이름을 바꿔요.
- 문서 감사는 `/fos-skills:docs-audit` 로 불러요. 옛 이름 `docs-check` 의 오버레이는 읽지 않아요. 남아 있으면 `.claude/docs-audit-overlay.md` 로 이름을 바꿔요.
- 리뷰 반영은 `/fos-skills:pr-review` 로 불러요. 옛 스킬 `review-fix` 의 `.claude/review-fix-overlay.md` 는 그대로 읽어요. 공통 지시서와 실행 중인 작업의 지시서에서 옛 이름이 사라지고 팀 플러그인도 새 버전을 배포한 뒤에만 `SKILL.md`에서 옛 이름과 경로 안내를 지워요.

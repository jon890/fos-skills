# CI 가 도는 중에도 실패한 job 로그를 받는 명령 기술 설계

스펙: [spec.md](spec.md)

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `gh run view` 를 쓰지 않고 job 로그 API(`repos/<저장소>/actions/jobs/<job>/logs`)를 `gh api --allow-escape-sequences` 로 받는다. `gh api` 는 이 옵션 없이 제어 문자가 든 응답을 거절한다(2026-12-06 실측). 진행 중인 실행의 끝난 job 로그를 이 API 가 주는지는 verify 에서 실제 실행으로 확인한다 |
| REQ2 | 순수 함수 `cleanLog` 가 색 코드와 그 밖의 제어 문자, 줄 머리의 GitHub 시각 도장을 지운다. `pickLines` 가 알려진 실패 꼴의 줄만 고른다. job 마다 `JOB <이름> <결론> <주소>` 머리 줄, 고른 줄, `LOG <파일>` 줄을 낸다 |
| REQ3 | `pickLines` 가 고른 줄이 없거나 GitHub 의 끝맺음 줄(`##[error]Process completed with exit code N.`)뿐이면 정리한 로그의 끝 40줄을 `(고를 줄이 없어 끝 <n>줄)` 표시와 함께 낸다. 끝맺음 줄은 거의 모든 실패 job 에 있어 원인을 알려 주지 못한다 |
| REQ4 | 지금 실행의 롤업에 실패 행이 없으면(외부 CI 의 실패도 없으면) `NO-FAILED` 줄과 진행 중인 체크마다 `PENDING <이름>` 줄을 내고 종료 코드 3 으로 끝난다 |
| REQ5 | `gh` 호출이 실패하면 `ERROR <무엇을 하다가> <gh 오류의 끝 줄>` 을 stderr 에 내고 종료 코드 1 로 끝난다 |
| REQ6 | `--rerun` 은 실패 job 이 든 실행마다 `repos/<저장소>/actions/runs/<실행>` 의 status 가 completed 가 되기를 기다린다. 실패 job 의 `run_attempt`(jobs API)가 실행의 `run_attempt` 보다 작으면 이미 다시 돌린 것이라 건너뛴다. PR 을 가리켰으면 `runs/<실행>/rerun-failed-jobs`, job 을 가리켰으면 `jobs/<job>/rerun` 에 POST 하고 `RERUN <실행 주소> <job 이름들>` 을 낸다 |
| REQ7 | 대기 한도는 부른 때부터 잰 전체 시간이다(기본 540초, `--max-wait`). 넘으면 남은 실행마다 `WAITING <실행 주소>` 와 다시 부를 명령 `NEXT orch ci log <같은 인자>` 를 내고 종료 코드 3 으로 끝난다. 끝난 실행은 한도 안에서 먼저 다시 돌린다 |
| REQ8 | `--rerun` 은 작업 폴더(`process.cwd()`)의 `git rev-parse --show-toplevel` 을 실경로로 바꾼 값이 주 checkout(lib/git.ts 의 `mainCheckout`)과 다르면 GitHub 를 부르기 전에 거절한다. 명령 표가 채우는 저장소 문맥은 주 checkout 이라 이 판단에 쓰지 않는다. `REFUSED 허락 칸이 아직 없다. orch worker ask 로 코디네이터에게 요청한다` 를 내고 종료 코드 1 이다 |

## 책임과 경계

순수 함수는 `scripts/core/`, 진입점은 새 묶음 `scripts/ci/` 에 둔다.

- `scripts/core/ci-log.ts`: 순수 함수만 둔다. 인자 해석(`parseTarget`), 로그 정리(`cleanLog`), 줄 고르기(`pickLines`), 롤업 행에서 실패, 진행 중, 외부 상태를 나누기(`splitChecks`)다. 파일과 프로세스를 건드리지 않아 표본 문자열로 테스트한다.
- `scripts/ci/ci-log.ts`: 진입점이다. `lib/gh.ts` 의 `gh`, `ghJson` 으로 조회와 다시 돌리기를 부르고, 로그 파일을 쓰고, 판정 줄과 종료 코드를 낸다.

`lib/commands.ts` 에 `orch ci log` 행 하나를 더한다. 문맥은 쓰지 않는다. `repo` 문맥은 워크트리에서 불러도 주 checkout 을 채워(lib/context.ts), 지금 브랜치의 PR, worker 판별, 로그 자리를 모두 틀리게 만든다. 스크립트는 `--repo` 를 받지 않고 이 세 가지를 모두 작업 폴더의 저장소 루트로 정한다. 판정 규칙은 스크립트가 갖고 명령 표는 이름과 인자만 바꾼다는 기존 원칙을 따른다.
지금 실행을 고르는 규칙은 `core/checks.ts` 의 `currentChecks` 를 그대로 쓴다(DECISION10). 행은 같은 파일의 `judgeChecks(...).checks` 로 `CiCheck` 꼴로 바꾸고 실패는 `failedCheck` 로 판정한다. 진행 중은 `CiCheck.status` 가 끝난 값(`COMPLETED`, `SUCCESS`, `FAILURE`, `ERROR`)이 아닌 것으로 본다. 같은 파일의 `pendingRow` 와 같은 뜻이고, 그 함수는 내보내지 않아 `core/ci-log.ts` 에 이 대응을 주석과 함께 둔다. status 가 없는 행은 `pendingRow` 처럼 끝난 것으로 본다.
job 행은 주소의 호스트와 저장소가 PR 과 같고 경로가 `/<저장소>/actions/runs/<n>/job/<n>` 인 행이다(`baseWorkflowFailed` 와 같은 기준). 그 밖의 행은 Actions 가 아닌 앱의 체크나 커밋 상태라 외부 행으로 본다.

순수 함수를 `core/` 에 두는 이유: 입력 값으로 결과를 정하는 함수는 `scripts/core/` 에 두는 것이 저장소 원칙이다([ADR-028](../../../adr/028-orch-core-layer.md), [코드 구조](../../../code-architecture.md)). 묶음 폴더에는 명령 표의 진입 스크립트만 둔다(`tests/script-folders.spec.ts`). 처음 설계는 `scripts/ci/` 에 두었고 계획 검토(2026-12-06)에서 바꿨다.

## 인터페이스와 데이터

```text
orch ci log [<PR 번호> | <job 주소>] [--job <job 번호>] [--rerun [--max-wait <초>]]
```

- 인자가 없으면 작업 폴더에서 부른 `gh pr view` 가 지금 브랜치의 PR 을 찾는다. git 저장소 밖에서 부르면 사용법 오류(종료 코드 2)다. 숫자는 PR 번호다. `…/actions/runs/<실행>/job/<job>` 꼴 주소는 그 job 하나다.
- job 번호만 줄 때는 `--job` 을 쓴다. PR 번호와 job 번호는 둘 다 숫자라 위치 인자 하나로는 나눌 수 없다. 스펙 DECISION1 의 "job 번호" 는 이 옵션으로 받는다.
- PR 조회는 `gh pr view <PR> --json number,url,headRefOid,baseRefName,statusCheckRollup` 한 번이다. 롤업의 `detailsUrl` 에서 실행과 job 번호를 읽는다. job 주소가 없는 행(외부 CI 의 커밋 상태)은 `EXTERNAL <이름> <주소>` 줄만 내고 로그를 받지 않는다(DECISION5, DECISION14).
- 필수 체크 여부는 `lib/gh.ts` 의 `requiredNames(주 checkout, 호스트, 저장소, baseRefName)` 로 읽고, 필수가 아니면 머리 줄 끝에 `(필수 아님)` 을 붙인다(DECISION15). 읽지 못하거나 job 하나만 가리켜 PR 정보가 없으면 붙이지 않고 계속한다.
- job 조회는 `gh api repos/<저장소>/actions/jobs/<job>` 이다. 저장소와 호스트는 PR 주소나 job 주소에서 읽어(`apiTarget`) `--hostname` 으로 준다. `--job <번호>` 만 주면 작업 폴더에서 `gh repo view --json url` 로 저장소 주소를 얻는다.
- 모든 `gh` 호출에 `cache: false` 를 준다. GET 응답은 기본 60초 캐시라 대기 중 조회가 옛 상태를 읽고, 수 MB 로그가 캐시 폴더에 쌓이기 때문이다. 사람이 부르는 명령이라 호출 수는 적다.
- 전체 로그는 `<작업 폴더의 저장소 루트>/.orch/scratch/ci-log/<job>.log` 에 쓴다. 쓰기 전에 `git check-ignore` 로 그 자리가 Git 이 무시하는 곳인지 확인하고, 아니면(`ORCH_DIR` 을 바꿨거나 무시 줄이 아직 없는 저장소) 시스템 임시 폴더의 `orch-ci-log/<job>.log` 에 쓴다. 같은 job 을 다시 받으면 덮어쓴다.

출력 줄(stdout):

```text
JOB <job 이름> <결론> <job 주소> [(필수 아님)]
  <고른 줄 또는 끝 줄>
LOG <파일>
EXTERNAL <이름> <주소>
PENDING <이름>
NO-FAILED <PR 번호> 진행 중 <개수>
RERUN <실행 주소> <job 이름, 쉼표로>
ALREADY <실행 주소>
WAITING <실행 주소>
NEXT <다시 부를 명령>
```

고르는 줄(`pickLines`)은 아래 꼴이다. 줄마다 하나라도 맞으면 고른다. 한 job 에서 최대 60줄이고, 넘으면 `… <남은 수>줄 더(LOG 파일)` 한 줄로 줄인다.

| 꼴 | 예 |
| --- | --- |
| GitHub 오류 표시 | `##[error]Process completed with exit code 1.` |
| node:test TAP 실패 | `not ok 3 - 이름` |
| node:test spec 실패 표시 | `✖ 이름 (12ms)` |
| node:test 실패 모음(`✖ failing tests:` 부터 들여 쓰지 않은 다른 줄 앞까지) | 테스트마다 위치, 이름, 오류 내용 앞부분과 `[cause]:` 줄. 스택은 뺀다. 60줄을 넘으면 오류 내용부터 줄인다 |
| 이 저장소 run-tests 의 실패 줄 | `실패 skills/orch/tests/golden.spec.ts 22.1s (테스트 실패)` |
| 이 저장소 run-tests 의 실패 로그 머리 줄 | `실패 로그 node.log: 전체는 산출물 run-tests-logs-2 에 있다` |
| 오류 이름 | `AssertionError`, `TypeError:`, `Error:` 로 시작하는 줄 |
| TypeScript 컴파일 오류 | `error TS2345:` |
| jest, vitest 실패 | `FAIL path`, `● 이름` |
| 결과 요약 | `결과: 통과 196, 실패 1`, `# fail 1` |

이 저장소의 테스트 실행기는 CI 에서 실패하면 실패 모음을 job 로그에도 쓴다(`scripts/test-runner/ci-failure-log.ts`). 그래서 이 명령은 산출물을 내려받지 않는다.

## 실패와 일관성

종료 코드는 여러 경우가 겹치면 1(오류나 거절) > 3(아직) > 0 차례로 정한다.

| 경우 | 종료 코드 |
| --- | --- |
| 실패 job 로그를 보였다. 다른 job 이 진행 중이어도 같다 | 0 |
| 외부 CI 의 실패만 있어 `EXTERNAL` 줄만 냈다 | 0 |
| 실패도 외부 실패도 없다(`NO-FAILED`) | 3 |
| `--job` 으로 가리킨 job 이 아직 진행 중이다(`PENDING`) | 3 |
| `--rerun` 에서 한 실행은 다시 돌렸고 다른 실행은 대기 한도를 넘겼다 | 3 |
| `--rerun` 에서 모든 대상을 다시 돌렸거나 이미 다시 돌린 것뿐이다 | 0 |
| 로그 받기, 조회, 다시 돌리기 가운데 하나라도 실패했다. worker 거절 | 1 |
| 인자 오류, git 저장소 밖 | 2 |

- 읽기는 부분 실패를 허용한다. job 하나의 로그 받기가 실패하면 그 job 의 머리 줄 아래에 `ERROR 로그 받기 <원인>` 을 내고 다음 job 으로 간다. 하나라도 실패하면 종료 코드는 1 이다.
- `--rerun` 의 대기는 실행마다 15초 간격으로 status 를 읽는다. 다시 돌리면 실행 번호는 그대로고 회차(`run_attempt`)만 오른다. 새 회차의 job 이 대기 중이면 롤업은 옛 실패 행을 그대로 보인다(`currentChecks` 가 시작 시각이 없는 행을 빼지 않는다). 그래서 다시 돌렸는지는 그 실행의 실패 job 회차 가운데 가장 늦은 것과 실행의 회차를 비교해 판단하고, 이미 다시 돌린 실행은 기다리지도 다시 돌리지도 않는다(DECISION13). 상태를 따로 저장하지 않는다.
- 대기 중 실행 조회가 실패하면 다음 조회에서 다시 본다. 한도까지 실패하면 `ERROR 실행 조회` 로 끝낸다.
- 다시 돌리기 POST 가 실패하면 그 실행만 `ERROR 다시 돌리기 <원인>` 을 내고 종료 코드 1 이다. 이미 다시 돌린 실행은 되돌리지 않는다.
- 쓰는 호출은 lib/gh.ts 의 규칙대로 `timeoutMs: NO_LIMIT_MS` 를 준다.
- worker 거절(REQ8)은 GitHub 를 부르기 전에 한다. 거절된 호출은 아무것도 쓰지 않는다. 작업 폴더가 git 저장소가 아니면(최상위 폴더를 못 읽으면) 거절이 아니라 사용법 오류다.

## 검증 전략

- 순수 함수: `tests/fb-ci-log.spec.ts` 에서 걸리는 표본(색 코드가 섞인 실패 로그, node:test 실패, run-tests 실패 줄)과 걸리지 않는 표본(통과 로그, 알려진 꼴이 없는 실패 로그의 끝 줄)을 문자열로 준다. 2026-12-06 에 받은 이 저장소의 실패 job 로그를 줄여 표본으로 쓴다.
- 진입점: 가짜 `gh`(`GH` 환경 변수, tests/fixtures 의 `writeNodeBin`)로 실패와 진행 중이 섞인 PR, 실패 없는 PR, 조회 실패, 외부 상태, `--rerun` 의 대기 한도 초과와 다시 돌리기, worker 워크트리의 거절을 돌려 종료 코드와 출력 줄, 가짜 `gh` 가 받은 호출을 본다.
- 명령 표: `bin/orch.ts ci log` 가 같은 스크립트를 부르는지 본다.
- 실제 GitHub: PR 전에 이 저장소의 실패한 실행 하나에 `orch ci log --job <번호>` 와 `orch ci log <PR>` 을 돌려 고른 실패 줄이 나오는지 본다. 진행 중인 실행이 있으면 그 실행의 끝난 job 로그도 받아 본다. 없으면 이 확인을 PR 본문에 미확인으로 남긴다. 다시 돌린 회차가 롤업에 보이는 모습도 사람이 다시 돌린 실행이 있을 때만 확인한다. `--rerun` 은 실제로 부르지 않는다(사용자가 허락한 쓰기 범위 밖).
- 워크트리 거절은 임시 저장소에 `git worktree add` 로 만든 워크트리에서 `bin/orch.ts ci log --rerun` 을 불러, 명령 표를 거쳐도 거절되는지 본다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | job 번호를 받는 꼴 | `--job <번호>`. 위치 인자의 숫자는 PR 번호다 | 작성자 | PR 번호와 job 번호는 둘 다 숫자라 하나의 위치 인자로는 나눌 수 없다. 실패 알림은 주소를 주므로 주소는 위치 인자로 받는다 |
| DECISION2 | 로그를 받는 방법 | `gh api --allow-escape-sequences repos/…/actions/jobs/<job>/logs` | 작성자 | `gh run view --log-failed` 는 실행이 끝나야 준다. 옵션 없는 `gh api` 는 제어 문자 때문에 거절한다(2026-12-06 실측) |
| DECISION3 | worker 판별 | `process.cwd()` 의 최상위 폴더(실경로)가 주 checkout 과 다르면 worker 로 본다. 명령 표의 저장소 문맥과 `--repo` 는 쓰지 않는다 | 작성자 | 스펙 REQ8 은 "주 checkout 에서 부르는 코디네이터와 사람" 만 허락한다. 저장소 문맥은 워크트리에서도 주 checkout 을 채워 판별이 늘 통과한다(설계 검토 2026-12-06) |
| DECISION4 | 전체 로그 자리 | 작업 폴더 저장소 루트의 `.orch/scratch/ci-log/<job>.log`. Git 이 무시하지 않으면 시스템 임시 폴더 | 작성자 | 공통 지시서가 출력 파일을 워크트리 안의 Git 무시 폴더(`.orch/scratch/`)에 두게 한다. 무시되지 않는 자리에 쓰면 실수로 커밋될 수 있다 |
| DECISION6 | 이미 다시 돌린 실행 판단 | 실패 job 의 회차가 실행의 회차보다 작으면 이미 다시 돌렸다 | 작성자 | 다시 돌려도 실행 번호와 옛 실패 행이 롤업에 남는다(설계 검토 2026-12-06) |
| DECISION7 | gh 캐시 | 모든 호출에서 끈다 | 작성자 | 대기 중 조회가 60초 동안 옛 응답을 읽고, 로그가 캐시에 쌓인다 |
| DECISION5 | 고르는 줄의 상한 | job 마다 60줄, 고른 줄이 없으면 끝 40줄 | 작성자 | 실패 job 여럿을 한 번에 봐도 에이전트 맥락이 수백 줄을 넘지 않게 한다. 나머지는 LOG 파일에서 본다 |

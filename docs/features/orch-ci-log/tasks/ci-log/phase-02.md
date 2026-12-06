# Phase 02. orch ci log 진입점과 다시 돌리기

**Execution profile**: standard

## 목표

`orch ci log` 가 PR 이나 job 의 실패 로그를 받아 판정 줄로 내고, 주 checkout 에서 `--rerun` 으로 실패 job 을 다시 돌린다.

**범위 외**: worker 의 허락 칸 읽기(deferred), 지시서 틀과 orch-cli 문서 안내(deferred).

## 컨텍스트

**요구사항**: REQ1, REQ4, REQ5, REQ6, REQ7, REQ8

**근거 문서**: `docs/features/orch-ci-log/spec.md`, `docs/features/orch-ci-log/design.md`

- `gh` 호출은 `skills/orch/scripts/lib/gh.ts` 의 `gh`, `ghJson`, `apiTarget`, `requiredNames` 를 쓰고 모두 `cache: false` 다. 쓰는 호출은 `timeoutMs: NO_LIMIT_MS`(`lib/proc.ts`).
- 주 checkout 은 `lib/git.ts` 의 `mainCheckout`. 작업 폴더의 최상위 폴더는 `git rev-parse --show-toplevel` 을 `realpathSync` 로 바꾼다.
- 명령 표 행은 `lib/commands.ts` 의 다른 행 꼴을 따른다. 문맥은 쓰지 않는다(설계 DECISION3).
- 스크립트 머리 주석에 사용법, 출력 줄, 종료 코드를 적는다(`scripts/study/study-candidates.ts` 꼴).
- 가짜 gh 는 `tests/fixtures/merge-queue-fakes.ts` 의 `writeNodeBin` 과 `GH`, `ORCH_GH_CACHE=0`, `ORCH_DIR` 환경 변수로 만든다(`tests/board-auto-check.spec.ts` 참고).

## 의도 메모

- 대기 간격(15초)과 한도는 테스트에서 줄일 수 있게 `ORCH_CI_LOG_POLL_MS` 환경 변수로 간격을 바꾼다. 한도는 `--max-wait` 로 준다.
- 종료 코드는 1 > 3 > 0 차례로 합친다(설계 "실패와 일관성" 표).

## 작업 항목

### 1. `skills/orch/scripts/ci/ci-log.ts`

- 인자: 위치 인자 하나, `--job`, `--rerun`, `--max-wait`(기본 540), `--help`. 잘못되면 종료 코드 2.
- 흐름: 최상위 폴더 확인(없으면 2) → `--rerun` 이면 주 checkout 비교(다르면 `REFUSED …`, 1) → 대상 풀기(PR 조회 또는 job 조회) → 실패 job 마다 로그 받기, 저장, `JOB`/고른 줄/`LOG` → `EXTERNAL`, `PENDING`, `NO-FAILED` → `--rerun` 이면 대기와 `RERUN`/`WAITING`/`NEXT`.
- 로그 자리: `<최상위>/.orch/scratch/ci-log/<job>.log`, `git check-ignore` 가 실패하면 `os.tmpdir()/orch-ci-log/<job>.log`.
- 다시 돌리기: PR 대상은 실행마다 `POST repos/<s>/actions/runs/<r>/rerun-failed-jobs`, job 대상은 `POST repos/<s>/actions/jobs/<j>/rerun`. 실패 job 의 `run_attempt` 가 실행의 `run_attempt` 보다 작으면 건너뛴다.

### 2. `skills/orch/scripts/lib/commands.ts`

- `{ group: 'ci', verb: 'log', script: 'ci/ci-log.ts', usage: 'orch ci log [<PR> | <job 주소>] [--job <job 번호>] [--rerun [--max-wait <초>]]' }` 행을 더한다.

### 3. `skills/orch/tests/fb-ci-log.spec.ts` 의 진입점 테스트

가짜 gh 가 받은 인자를 파일에 남기게 하고 아래를 본다.
- 실패 job 과 진행 중 job 이 섞인 PR: `JOB`, 고른 줄, `LOG` 파일이 있고 `PENDING` 줄, 종료 코드 0. 로그 파일에 제어 문자가 없다.
- 실패 없는 PR: `NO-FAILED`, 종료 코드 3, 로그 API 호출이 없다.
- 외부 상태 실패만: `EXTERNAL`, 종료 코드 0.
- gh 조회 실패: stderr `ERROR`, 종료 코드 1.
- `--rerun` 에서 처음 조회는 진행 중, 다음 조회부터 끝난 실행: `ORCH_CI_LOG_POLL_MS` 를 줄여 기다린 뒤 `rerun-failed-jobs` POST 정확히 한 번, `RERUN`, 종료 코드 0. 이미 다시 돌린 회차: POST 없음, `ALREADY`.
- 두 실행 가운데 하나는 끝나고 하나는 한도를 넘긴다: 끝난 쪽만 POST, `WAITING`, 종료 코드 3.
- job 하나를 가리킨 `--rerun`: `jobs/<j>/rerun` POST.
- `--job` 으로 가리킨 job 이 진행 중: `PENDING`, 종료 코드 3.
- 필수 체크가 아닌 실패 job 의 머리 줄에 `(필수 아님)`.
- 로그 자리: `.orch` 를 Git 이 무시하는 저장소는 `.orch/scratch/ci-log/`, 무시하지 않는 저장소는 시스템 임시 폴더.
- `--rerun --max-wait 0` 에서 진행 중 실행: POST 없음, `WAITING`, `NEXT`, 종료 코드 3.
- 워크트리에서 `bin/orch.ts ci log --rerun`: `REFUSED 허락 칸이 아직 없다. orch worker ask 로 코디네이터에게 요청한다`, 종료 코드 1, gh 호출 없음.
- `bin/orch.ts ci log` 가 같은 스크립트를 부른다.

### 4. `skills/orch/changes/fb-ci-log.minor.md`

새 명령이라 minor. `- ` 줄로 명령과 `--rerun` 의 제한을 적는다.

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1, REQ2, REQ3 | 이 저장소의 실패한 실행(예: 47610731812) | 주 checkout 이 아닌 이 워크트리에서 `node skills/orch/bin/orch.ts ci log --job <실패 job 번호>` | `JOB` 줄과 `실패 skills/…` 줄, `##[error]` 줄, `LOG` 파일. 출력에 제어 문자가 없다 | 로컬, 실제 GitHub 읽기 | worker | 없음 | PR 전 |
| REQ1 | 진행 중인 실행에 끝난 실패 job 이 있을 때 | 같은 명령을 그 PR 번호로 | 실패 job 의 고른 줄이 나온다. 그런 실행이 없으면 PR 본문에 미확인으로 남긴다 | 실제 GitHub 읽기 | worker | 없음 | PR 뒤 |
| REQ4, REQ5 | 통과한 PR 번호, 없는 PR 번호 | `orch ci log <번호>` | 통과 PR 은 `NO-FAILED` 와 3, 없는 PR 은 `ERROR` 와 1 | 실제 GitHub 읽기 | worker | 없음 | PR 전 |
| REQ6, REQ7, REQ8 | 가짜 gh | 개발 테스트(작업 항목 3) | 위 기대값 | 로컬 | worker | 없음 | PR 전 |

## 검증

```bash
node --test skills/orch/tests/fb-ci-log.spec.ts
node --test skills/orch/tests/lib-commands.spec.ts skills/orch/tests/script-folders.spec.ts skills/orch/tests/lib-bundle.spec.ts skills/orch/tests/core-boundary.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/ci/ci-log.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 (ci log 행 추가) |
| `skills/orch/tests/fb-ci-log.spec.ts` | 수정 (진입점 테스트 추가) |
| `skills/orch/changes/fb-ci-log.minor.md` | 신규 |

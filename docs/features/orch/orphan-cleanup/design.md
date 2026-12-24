# 주인 없이 남은 워크트리, 브랜치, 터미널 정리 기술 설계

요구와 결정은 [스펙](spec.md)이 갖는다. 아래 경로는 `skills/orch/scripts/` 기준이다.

## 요구사항 연결

| ID | 해결 방법 | 맡는 곳 | 확인 방법 |
| --- | --- | --- | --- |
| REQ1 | 모든 조건이 확인되고 유예가 지난 대상만 지운다. 설정 `cleanup.orphan.delete` 가 거짓이면 기록만 한다 | `cleanup/steps/orphans.ts`(수집과 삭제), `lib/cleanup/orphan-judge.ts`(판정) | 판정 테스트와 git 가짜로 유예 전후의 삭제, 기록 |
| REQ2 | 무시 파일을 하나씩 분류하고, 버릴 수 있다고 확인한 것만 있어야 지운다 | `lib/cleanup/disposable.ts` | 임시 폴더로 분류 테스트 |
| REQ3 | 확인마다 `통과`, `막음`, `모름` 을 낸다. `모름` 이 하나라도 있으면 지우지 않고 이유를 기록한다 | `orphan-judge.ts` | 확인마다 조회 실패를 넣는 테스트 |
| REQ4 | 남길 대상을 기록하고 틱마다 한 알림으로 묶는다. 버리는 명령은 먼저 목록을 보인다 | `lib/cleanup/orphan-record.ts`, `loop/steps/cleanup.ts`, `cleanup/discard.ts` | 알림 본문과 `notified_at` 전이 테스트, 버리는 명령의 미리 보기 테스트 |
| REQ5 | 기존 터미널 소유 확인과 빈 셸 판정을 통과한 터미널만 닫는다 | `lib/cleanup/ownership.ts`, `lib/cleanup/idle-shells.ts` 재사용 | 빈 셸, 도는 명령, 사용자 보유의 세 경우 |
| REQ6 | 워크트리에 걸리지 않은 로컬 브랜치를 같은 판정에 넣는다 | `orphans.ts` | git 가짜로 앞선 커밋 0 과 1 |
| REQ7 | `git worktree lock --reason` 을 표시로 쓰고 모든 삭제 경로가 먼저 읽는다 | `cleanup/keep-worktree.ts`, `steps/shared.ts`, `remove-worktree.ts` | 표시한 워크트리가 루프, 수동 정리, 버리는 명령에서 남는다 |
| REQ8 | 컴퓨터에 하나인 잠금을 잡은 루프가 루프 없는 저장소를 차례로 돌며 같은 판정 단계를 부른다. 기록은 대상 저장소에 둔다 | `loop/steps/orphan-repos.ts`(대상과 차례), `orphans.ts`, `lib/cleanup/orphan-notice.ts`(받는 Run) | 아래 "REQ8 의 인수 조건" 표 |

## 책임과 경계

- **정리 단계 하나를 더한다.** `cleanup sweep` 에 `--orphans` 를 만들고 루프는 `--remote-branches` 처럼 주 Run 차례에만 준다. 세션, 터미널, worker 스냅샷, PR 조회를 그대로 쓴다. Run 범위 제한(`guardWorktrees`)이 걸린 실행은 건너뛴다.
- **다시 쓰는 것:** 모든 Run 의 worker 조회, `heldDispatch`, `blocker`, `idleShellVerdict`, `cwdHolders`, `dockerWorktreeBlocker`, `launchWaits`, `relaunchHoldAt`, `remove-worktree.ts`, `sendNotice`.
- **다시 쓰되 확인 실패를 통과로 내는 자리는 고친다.** 터미널 목록은 `--limit 10000` 으로 읽고 `truncated` 면 `모름` 이다(`blocker` 도 같다). `lsof` 가 출력 없이 오류만 내면 `lib/cleanup/orphans.ts` 처럼 실패다. 배포 뒤 할 일 파일은 옮기지 않고 읽으며, 깨졌거나 `.broken-*` 가 있으면 `모름` 이다. 워크트리에 compose 파일이 있는데 Docker 데몬이 꺼져 있으면 `모름` 이다.
- **새로 만드는 것:** 판정, 무시 파일 분류, 기록, 명령 `orch cleanup keep` 과 `orch cleanup discard`.
- **유예 없는 삭제를 좁힌다(PR 3).** 남기는 것은 셋이다. PR 이 MERGED 인 worker 워크트리(어느 Run 의 worker 행이나 띄우기 기록이 있는 경로. base 를 가리지 않는 지금 그대로, 스펙 범위 밖. 그런 기록이 없는 MERGED 워크트리는 새 판정으로 간다), 기준 브랜치로 MERGED 된 PR 의 워크트리 없는 브랜치(`prs.ts` 조회에 `baseRefName` 을 더한다), 사람이 `--remove-kept` 로 지목한 것(끊긴 worker 스펙 REQ5). "PR 없이 끝난 워크트리", "기준 브랜치에 머지됨", `upstream gone`, 기준이 아닌 브랜치로 머지한 워크트리 없는 브랜치는 새 판정으로 넘긴다. 리뷰, 검증, 저장소 밖 detached, 검사용 `-clean` 브랜치 정리는 그대로다.

### 루프 없는 저장소

**부르는 방법.** 느린 틱의 정리 단계 뒤에 `loop/steps/orphan-repos.ts` 를 더한다. 대상 저장소마다 `cleanup sweep --other-repo --orphans --apply` 를 자식으로 띄운다.

- 새 옵션 `--other-repo` 는 `orphans.ts` 단계와 그 알림, 지운 것이 있을 때의 `after-cleanup` 만 돈다. 기준 브랜치 맞추기, `worktree prune`, 유예 없는 삭제, 지시서와 Docker 정리는 하지 않는다. 그래서 머지된 worker 의 워크트리도 유예를 거친다.
- 도는 루프의 주 Run 은 `--notice-run`, 새 삭제를 시작할 수 있는 기한은 `--until` 로 넘긴다. worker 범위를 정하는 `--run` 은 주지 않는다. 세 옵션은 루프만 쓰고 도움말에 적지 않는다.
- 자식 환경에서 저장소를 바꾸는 변수(`ORCH_DIR`, `GH_REPO`, `GIT_DIR`, `GIT_WORK_TREE`)를 뺀다.

**대상 저장소.** `orca repo list` 의 git 저장소를 주 checkout 실경로로 바꾸고 중복을 뺀다. 그 가운데 기본 `.orch` 폴더가 있고, 띄우기 기록이나 이력(`launched-workers`, `launch-history.jsonl`)이 있거나 전용 폴더가 있는 것만 본다. `.orch` 만 있고 워크트리를 만든 흔적이 없으면 그 저장소의 브랜치는 사용자의 것이라 건드리지 않는다.

- 폴더가 사라진 저장소는 건너뛴다. 기록이 그 저장소 안에 있어 따로 지울 것이 없다.
- 옮긴 저장소는 Orca 에 새 경로가 등록되면 `.orch` 의 기록을 그대로 이어 쓴다. 옛 경로를 가리키는 워크트리는 지우지 않고 알리며, `git worktree repair` 뒤에는 새 경로로 유예를 처음부터 센다.
- 목록을 읽지 못하거나, orch 폴더를 옮기기 전이거나(`requireMigrated`), 상태와 설정을 읽지 못하면 건너뛰고 이유를 남긴다.
- 돌고 있는 루프가 `ORCH_DIR` 를 쓰면 이 단계를 돌지 않는다. 그 환경에서는 다른 저장소의 기록이 어디 있는지 알 수 없다.

**폴더가 사라진 워크트리 등록.** 자기 루프는 판정 전에 `git worktree prune` 을 하지만 여기서는 하지 않는다. 옮긴 저장소에서 부르면 `git worktree repair` 로 살릴 등록까지 지우기 때문이다. 대신 등록된 경로가 지금 전용 폴더 안이면 그 브랜치를 워크트리 없는 브랜치의 조건으로 판정하고, 지울 때 그 등록 하나만 `git worktree remove` 로 먼저 지운다. 전용 폴더 밖이면 알림 대상이다.

**루프가 없다는 확인.** `loopStatus` 가 죽음이고 `recheck` 가 없으며, `loop.lock` 을 쥔 pid 가 루프 프로세스가 아닐 때만 없는 것이다(`loop/lifecycle.ts` 의 `running` 과 같은 규칙). `loop.json` 이 있는데 읽지 못하거나, 응답만 없는 루프 프로세스가 있으면 루프가 있는 것으로 보고 건너뛴다. 대상의 루프가 `ORCH_DIR` 로 다른 폴더를 쓰면 이 파일들에 보이지 않으므로, 프로세스 목록에서 그 저장소를 `--repo` 로 받은 `orch-loop` 도 찾는다. 프로세스 목록을 읽지 못하면 건너뛴다.

**한 루프만 맡는 방법.** 머신 폴더의 `orphan-repos.lock` 을 기다리지 않고 잡은 루프만 돈다. 맡는 루프를 미리 정하지 않아 넘기는 절차가 없다. 맡은 루프가 멈추면 쥔 pid 가 루프 프로세스가 아니게 되고, 다음에 온 루프가 잠금을 회수해 가장 오래 못 본 저장소부터 이어 돈다. 회수 규칙은 `loop.lock` 과 같다. 자식은 대상 저장소의 `orphans.lock` 도 잡으므로, 잠금이 넘어간 뒤 앞 루프의 자식이 남아 있어도 같은 저장소를 둘이 판정하지 않는다.

**루프가 켜지거나 꺼질 때.** `first_seen`, 지문, `notified_at` 은 대상 저장소의 `orphans.json` 하나에만 있어 누가 판정하든 이어진다.

- 대상의 루프가 켜지면 그 루프가 맡는다. 자식은 잠금을 잡은 뒤, 알림을 보내기 전, 삭제마다의 직전 확인에서 루프가 없는지 다시 보고, 있으면 멈춘다. 켜진 루프는 `orphans.lock` 을 잡지 못한 틱만 건너뛴다.
- 대상의 루프가 꺼지면 다음 차례에 다른 루프가 이어 맡는다.
- 다른 저장소를 볼 때 "정리 주기" 는 30분으로 넣는다. 확인 간격이 90분을 넘으면 멈췄던 것으로 보고 1시간을 더 지켜본다.

**설정.** 모두 대상 저장소의 값이다. 기준 브랜치는 대상의 `origin/HEAD` 이고, 읽지 못하면 `main` 으로 짐작하지 않고 건너뛴다. 짐작이 틀리면 실제 기준 브랜치가 지울 후보가 되기 때문이다. `cleanup.orphan` 은 대상의 `.orch/config.json` 에서 읽고, `before-cleanup` 과 `after-cleanup` 은 대상의 핸들러를 `run` 없이 부른다.

**알림을 받을 코디네이터.** 대상마다 아래 순서로 정하고, 같은 Run 의 것은 저장소마다 한 알림으로 묶는다. 본문 첫 줄에 저장소 경로를 적고, `orch worker resume` 에도 `--repo` 를 붙인다.

1. 그 워크트리를 띄운 Run. 코디네이터가 살아 있고, 메인이 없던 저장소에 띄운 기록(`legacyOwned`)일 때다. [메인 코디네이터 스펙](../orch-main-coordinator/spec.md) REQ13 이 이 worker 의 정리를 띄운 메인에게 맡기고, 이어 가기와 버리기 명령도 막히지 않는다.
2. `findReceivingMain` 이 내는 메인. 대상 저장소의 메인이나, 설정 `pipeline.main_repos` 로 그 저장소를 맡은 메인이다.
3. 지금 도는 루프의 주 Run.

Orca 조회에 실패하면 보내지 않고 `notified_at` 도 적지 않아 다음 차례에 다시 정한다.

**지운 뒤의 알림(스펙 DECISION8).** 삭제 직전에 `findMain` 으로 대상 저장소의 메인을 본다. 살아 있으면 지운 것마다 `orphan-removed.json` 에 적고, 그 차례의 끝에 메인의 Run 에 `ORPHAN-REMOVED` 하나로 보낸다. 본문은 저장소, 경로나 브랜치, 끝 커밋 해시와 이유다. 보낸 항목만 파일에서 지우므로 실패하면 다음 차례가 다시 보내고, 그 사이 루프가 켜지면 그 루프가 이어 보낸다. 보내기 전에 메인이 끝났으면 받을 곳이 없어 항목을 지운다(`orphan-history.jsonl` 에는 남는다). 메인이 있는지 조회하지 못하면 알릴 수 있는지 모르므로 지우지 않는다.

**호출 수와 틱 시간.**

- 저장소마다 30분에 한 번, 오래 못 본 순서로 본다. 시각과 결과는 머신 폴더의 `orphan-repos.json` 에 둔다. 시각은 자식을 띄우기 전에 적어, 실패하는 저장소가 늘 먼저 와서 다른 저장소를 막지 않게 한다. 지워지면 한 번 일찍 다시 볼 뿐이다.
- 로컬 목록에서 후보가 없으면 `gh` 와 `git fetch` 를 부르지 않는다. PR 1 의 코드는 후보를 고르기 전에 열린 PR 의 base 를 조회하므로 순서를 바꾼다.
- 후보가 있으면 `gh` 는 저장소 주소, 열린 PR 목록, 이름 40개 묶음마다 한 번이고, fetch 는 기준 브랜치 한 번과 로컬에 없는 PR head 다. 연결 실패 표시(`lib/github/gh-tick.ts`)는 지금 틱에 하나라 한 호스트의 실패가 다른 호스트의 저장소까지 막는다. 이 단계는 호스트마다 표시를 따로 두어, 연결되지 않은 호스트의 저장소만 건너뛴다.
- 모든 Run 의 worker 목록은 한 차례에 한 번만 읽어 자식끼리 나눠 쓴다(`ORCH_SWEEP_CACHE`). 삭제 직전에는 새로 읽는다.
- 단계를 시작하고 2분이 지나면 새 저장소도 새 삭제도 시작하지 않는다. 자식 하나의 상한은 지금 정리와 같은 10분이다. `pipeline.slow_sec` 이 없어 모든 단계가 한 틱에 도는 루프에서는 2분을 30초로 줄여 CI 감시와 자동 머지를 덜 늦춘다.
- 2026-12-24 실측: 후보가 3개인 저장소는 판정에 약 5초, `gh` 3번이 들었고, 후보가 없는 저장소는 1초가 안 걸렸다. worker 목록은 약 3초, 원격 조회 한 번은 약 2.4초다. 후보가 있는 저장소가 20개면 한 바퀴에 2~3분이다. 루프가 하나뿐이고 느린 틱이 없어도(5분 틱마다 30초) 30분 안에 한 바퀴를 돈다.

## 인터페이스와 데이터

대상은 주 checkout 을 뺀 브랜치 워크트리와, 어느 워크트리도 쓰지 않는 로컬 브랜치다. 기준 브랜치, `release/*`, 열린 PR 의 base 는 뺀다. 전용 폴더는 `<주 checkout>/worktrees/<주 checkout 폴더 이름>/` 이고 실경로로 비교한다.

### 삭제 조건

`모름` 은 모두 남기고 이유를 기록한다. 셋째 열은 삭제 바로 앞에서 다시 확인하는 방법이다.

| 조건과 확인 | `모름` 이 되는 때 | 삭제 직전 | 걸리면 |
| --- | --- | --- | --- |
| 살아 있는 worker 가 없다. 모든 Run 의 행을 경로, 터미널, 띄우기 기록의 dispatch 로 찾아 다른 저장소의 루프나 다른 Run 이 같은 워크트리에 띄운 것도 본다 | 목록 조회 실패 | 새로 조회 | 주인 |
| 끊김을 확인했다. 모든 Run 의 최근 행을 다 본다(`heldDispatch` 는 첫 하나만 내므로 전부 내는 함수를 둔다). 하나라도 `unknown` 이거나 끝나지 않았으면 주인이고, 남은 것이 `lost` 뿐일 때만 끊김이다 | 해당 없음 | 같은 행으로 다시 | 주인 |
| 띄우기 대기가 없다. `launchWaits` 의 워크트리와 지시서의 `브랜치:`, `relaunchHoldAt` | 목록 읽기 실패 | 다시 읽기 | 주인 |
| 열린 PR 이 없다. `prCandidates` 의 이름 전체로 찾는다. upstream, `branch.<b>.merge`, 로컬 이름은 로컬 커밋이 PR 과 달라도 세고, 이름 변형은 한쪽 끝 커밋이 다른 쪽의 조상일 때 센다 | `gh` 실패 | 캐시 없이 조회 | 주인 |
| 후속 검증 대기가 없다. 그 브랜치 PR 의 끝나지 않은 배포 뒤 할 일 | 파일이 깨졌거나 읽지 못함 | 다시 읽기 | 주인 |
| 에이전트 터미널이 없다. 터미널 목록의 `agentIdentity` | 조회 실패, 잘린 목록 | 새로 조회 | 주인 |
| 남김 표시가 없다. `git worktree list --porcelain` 의 `locked` | 명령 실패 | 새로 조회 | 표시 |
| 닫아도 되는 터미널뿐이다. 사용자 보유 판정(`blocker`, 띄우기 기록 예외 포함)과 빈 셸 판정을 통과하고, 마지막 출력(`lastOutputAt`)이 1시간보다 오래됐다 | 소유 상태 조회 실패 | 닫기 앞과 삭제 앞 | 사용 중 |
| 쓰는 프로세스가 없다. 있다면 Orca 가 띄운 자식 없는 로그인 셸뿐이고 그 수가 터미널 수와 같다. Orca 밖에서 띄운 것이 하나라도 있으면(`startedOutsideOrca`) 사용 중이다 | `lsof`, `ps` 실패 | 셸을 닫은 뒤 다시 | 사용 중 |
| 컨테이너가 없다. `dockerWorktreeBlocker` 에 더해, 멈춘 컨테이너에 볼륨이 붙어 있어도 막는다(끝난 dispatch 의 `orch.dispatch` 라벨은 뺀다). `remove-worktree.ts` 의 뒷정리가 볼륨까지 지우기 때문이다 | Docker 조회 실패 | 새로 조회 | 사용 중 |
| 안에 다른 워크트리가 없다 | 명령 실패 | 다시 조회 | 사용 중 |
| 커밋 안 된 변경이 없다. `git --no-optional-locks status --porcelain --untracked-files=all --ignore-submodules=none` 이 비고, `ls-files -v` 에 `assume-unchanged`, `skip-worktree` 파일이 없다 | 명령 실패 | 다시 실행 | 남은 작업 |
| 커밋이 모두 기준에 있다(아래 "들어간 커밋") | `fetch` 나 PR 조회 실패 | 끝 커밋이 판정 때와 같은지 | 남은 작업 |
| stash 가 없다. 제목이 `WIP on <브랜치>:` 나 `On <브랜치>:` 인 것 | 명령 실패 | 다시 조회 | 남은 작업 |
| 무시 파일이 버릴 수 있는 것뿐이다(아래 "무시 파일") | 파일 읽기 실패 | 다시 분류 | 남은 작업 |

설정에서 끈 `status.showUntrackedFiles` 에 결과가 달라지지 않게 옵션을 명시한다.

**여러 조건이 함께 걸리면** 위에서부터 정한다.

1. 주인이나 표시가 걸리면 남기고 알리지 않는다. 주인 조건이 `모름` 이어도 알리지 않는다.
2. 남은 작업이 하나라도 확인되거나 전용 폴더 밖이면 알림 대상이다. 사용 중이거나 다른 조건이 `모름` 이어도 알리고 삭제만 막는다.
3. `모름` 이나 사용 중이 있으면 남긴다.
4. 모두 통과하면 지울 대상이다.

**들어간 커밋**은 셋 중 하나다. `origin/<기준>` 의 조상이다. 기준 브랜치로 MERGED 된 PR 의 head 가 브랜치 끝을 포함한다(squash 포함, 그 뒤 커밋은 남은 작업). `origin/<기준>..<브랜치>` 에 머지 커밋이 없고 `git cherry` 가 모두 `-` 다. 원격 브랜치는 지우지 않는다.

**무시 파일**은 `git ls-files --others --ignored --exclude-standard --directory` 의 항목마다 본다.

- 다시 만들 수 있는 것: 폴더 자체가 `git check-ignore` 에 걸리는 `node_modules`, `.venv`, `.gradle`, `build`, `dist`, `out`, `target`, `.next`, `coverage`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache` 와 파일 `.DS_Store`, `*.pyc`, `*.tsbuildinfo`. 설정 `cleanup.orphan.rebuildable` 로 이름을 더한다. 안의 파일이 모두 무시돼 `ls-files` 가 접었을 뿐인 폴더는 이름으로 버리지 않는다.
- orch 가 만든 것: `.orch/worker-specs/` 의 `spec-common.md` 와 12자리 해시 폴더. `.claude/settings.local.json` 은 모든 값이 주 checkout 의 것이나 `worker/worktree-deny.ts` 가 더하는 규칙일 때다.
- worker 산출물: `.orch/scratch/` 는 버리지 않는다. worker 가 남긴 출력이라 아래 비교를 따른다.
- 그 밖: 주 checkout 의 같은 상대 경로와 바이트가 같아야 한다. 폴더는 안을 재귀로 보고, 1000개나 50MB 를 넘으면 남긴다.

### 기록

상태 파일은 `lib/state-layout.ts` 의 `stateFile` 로만 연다. 옛 배치와 새 배치에서 모두 맞다. `STATE_FOLDERS` 에 이름을 더한다.

| 파일(폴더) | 담는 것 |
| --- | --- |
| `orphans.json`(`notices`) | 대상마다 `first_seen`, 마지막 확인 시각, 지문, 판정과 이유, `notified_at`, `would_delete_at` |
| `orphans.lock`(`notices`) | 루프와 수동 정리가 동시에 판정하지 않게 하는 잠금. 잡지 못하면 단계를 건너뛴다 |
| `orphan-history.jsonl`(`records`) | 지운 것(경로, 브랜치, 끝 커밋 전체 해시, 이유, 버린 무시 파일 이름)과, 지울 예정이었다가 주인이 생기거나 바뀐 것 |
| `orphan-removed.json`(`notices`) | 지웠지만 아직 메인에게 알리지 못한 것. 보내면 지운다 |

남김 표시는 git 메타데이터에 있어 파일을 두지 않는다. 루프 없는 저장소의 기록도 위 파일들에 두고, 머신 폴더에는 차례(`orphan-repos.json`: 저장소마다 마지막으로 본 시각과 건너뛴 이유)와 잠금(`orphan-repos.lock`)만 둔다.

- **유예**는 `first_seen` 부터 벽시계 24시간이다(스펙 DECISION3). `모름` 이 아닌 앞 확인과의 간격이 1시간(정리 주기의 3배가 더 길면 그 값)을 넘으면 루프가 멈췄던 것으로 보고 `resumed_at` 을 적어, 그때부터 1시간이 지나기 전에는 지우지 않는다. `first_seen` 은 그대로다. 두 값(멈춤으로 보는 간격, 더 지켜보는 시간)은 `orphan-record.ts` 의 상수 하나를 함께 쓴다.
- **주인이 확인되면** 항목을 지워 `first_seen` 과 `notified_at` 이 함께 사라진다. 다시 주인이 없어지면 새로 세고 한 번 더 알린다.
- **지문이 바뀌면** `first_seen` 만 새로 잡는다. 지문은 끝 커밋, `status` 출력, 변경 파일과 남길 무시 파일의 크기와 수정 시각, stash 해시다. 다시 만들 수 있는 것은 넣지 않는다.
- **알림 대상이 아닌 `모름` 이면** 항목을 그대로 두고 이유만 바꾼다. 조회 실패로 다시 알리지 않는다. 알림 대상이면 `first_seen` 과 지문을 평소대로 적는다.
- **알림**은 위 2 의 알림 대상이고 유예가 지났고 `notified_at` 이 없는 것을 모아 주 Run 에 `ORPHAN-KEPT` 하나로 바로 보낸다. 보내기에 성공했을 때만 `notified_at` 을 적는다. Run 이 없으면 적지 않는다. 도입할 때 쌓인 것은 같은 틱에 유예가 끝나 한 알림이 된다.
- **알림 항목**은 경로나 브랜치, 앞선 커밋 수, 커밋 안 된 파일 수, 마지막 커밋 시각, 남길 무시 파일 이름(내용 없음), 이어 가는 명령, 버리는 명령이다. 이어 가는 명령은 끊긴 dispatch 가 있으면 `orch worker resume`, 없으면 `orch worker launch --worktree`, 브랜치면 `git worktree add` 다.

### 명령

- `orch cleanup keep <경로> --reason <이유>`, `--release <경로>`, 인자 없이 목록. 다른 도구가 건 lock 도 표시로 본다.
- `orch cleanup discard <경로|브랜치>` 는 사라질 커밋, 변경 파일, 남길 무시 파일 이름을 보이고 `--confirm <지문>` 이 붙은 명령을 낸다. 미리 보기에는 `status` 에 안 보이는 `assume-unchanged`, `skip-worktree` 파일도 낸다. 주 checkout, 기준, `release/*`, 열린 PR 의 base 는 거부하고, `guardWrite` 와 `sessionBase` 를 거친다. `--confirm` 실행은 지문이 같고 주인, 표시, 사용 중, `모름` 이 하나도 없을 때만 `git worktree remove --force` 와 `git branch -D` 를 한다. stash 는 지우지 않는다.

## 실패와 일관성

- **삭제 순서:** 잠금 확인, 직전 조회 전부, `before-cleanup` 이벤트, 직전 조회를 다시(핸들러가 오래 걸릴 수 있다), 빈 셸 닫기, 프로세스가 빠지기를 기다림, 직전 조회를 다시, `remove-worktree.ts`, 브랜치 삭제, 기록. `remove-worktree.ts` 는 프로세스가 하나도 없을 때만 부르고(안에서 오래 기다리지 않게), `--merged-head` 에 판정 때 끝 커밋을 주며 `--delete-branch` 는 쓰지 않는다. 닫은 뒤에 막히면 워크트리는 남고 다음 틱이 다시 판정한다. `remove-worktree.ts` 도 `guardWrite` 를 따로 부르므로, `--other-repo` 의 예외(DECISION10)는 함수 하나로 두고 sweep 과 이 명령이 함께 쓴다. 프로세스는 끄지 않는다(`--kill-holders` 를 쓰지 않는다).
- **저장소 핸들러:** `remove-worktree.ts` 는 이벤트를 내지 않으므로 새 단계가 낸다. `before-cleanup` 이 `pass` 나 `none` 이 아니면 워크트리와 터미널을 남긴다. 지운 워크트리는 `after-cleanup` 의 `removed` 에 넣는다. `discard` 도 워크트리를 지우기 전에 같은 이벤트를 낸다.
- **git 의 마지막 방어:** `-c status.showUntrackedFiles=all` 을 주고 `--force` 를 쓰지 않아 그 사이 생긴 변경과 추적하지 않는 파일이 있으면 git 이 거부한다. 무시 파일은 git 이 막지 않아 직전 분류가 유일한 방어다. 브랜치는 끝 커밋이 판정 때와 같은지 본 뒤 `git branch -D` 로 지운다. 다른 워크트리가 그 브랜치를 rebase 중이면 git 이 거부한다.
- **남는 한계:** Orca 는 터미널의 셸 pid 를 주지 않는다. 터미널이 작업 폴더 밖에서 출력 없는 명령을 돌리고, 다른 워크트리의 Orca 빈 셸이 이 폴더에 들어와 있으면 그 터미널을 빈 셸로 보고 닫을 수 있다. 파일 손실 조건은 따로 확인하므로 잃는 것은 그 명령이다.
- **보이지 않는 사용자:** 다른 폴더의 세션이 쓰는 워크트리는 프로세스로 보이지 않는다. 유예, 지문, 남김 표시로만 지킨다.
- **다른 저장소의 루프와 겹칠 때:** 직전 확인 바로 뒤에 대상의 루프가 켜져 유예 없는 삭제를 하면 두 실행이 같은 워크트리를 지우려 할 수 있다. 늦은 쪽은 git 이 실패를 내고 남긴 것으로 끝나, 지운 기록과 `after-cleanup` 은 한 번만 남는다.
- **끊긴 dispatch:** 워크트리를 지운 뒤 반납한다. 반납이 실패해도 삭제 기록은 남긴다. 지시서는 옮기지 않고 "워크트리 없는 지시서" 기한을 따른다.
- **진단:** `orch doctor` 는 `orphans.json` 과 `heldDispatch` 를 합쳐 경로마다 한 번만 낸다. 끊긴 dispatch 가 있으면 지금의 `KEPT-LOST` 줄 형식을 유지하고, 그 밖은 `ORPHAN-KEPT` 줄이다. 열린 PR 때문에 남은 끊긴 worker 도 계속 보인다. 남김 표시한 경로는 두 줄 모두 내지 않고 `keep` 목록에만 보인다. `.broken-*` 처럼 저절로 풀리지 않는 `모름` 은 그 파일 경로를 알린다.

## 검증 전략

판정은 조회 결과를 인자로 받는 함수라 조합을 직접 테스트한다. git 은 메모리 가짜, Orca, `gh`, `lsof`, Docker 는 대역을 쓴다. 실제 워크트리는 임시 저장소에서만 지운다.

REQ8 의 인수 조건:

| 인수 조건 | 맡는 코드 | 확인 방법 | PR |
| --- | --- | --- | --- |
| 루프 없는 저장소의 머지된 깨끗한 워크트리가 유예 뒤 사라진다 | `orphan-repos.ts` 의 대상 고르기, `orphans.ts` 의 삭제 | 가짜 git 으로 유예 전에는 지울 예정이 없고 뒤에는 지운 기록이 남는지 본다. 인수 검증은 임시 저장소 둘(루프 있음, 없음)에서 실제로 지운다 | 2(지울 예정 기록), 3(삭제) |
| 남은 작업이 있으면 알림이 한 번 온다 | `orphan-notice.ts` 의 받는 Run 고르기 | 받는 Run 의 세 순서와 조회 실패를 하나씩 테스트하고, 두 번째 차례에는 보내지 않는지 본다 | 2 |
| 메인만 살아 있는 저장소에서 지우면 그 메인에게 한 번 알린다 | `orphans.ts` 의 삭제, `orphan-notice.ts` 의 `ORPHAN-REMOVED` | 메인이 살아 있음, 없음, 조회 실패의 세 경우와, 보내기에 실패한 뒤 다음 차례에 한 번만 가는지 본다 | 3 |
| 루프가 여럿 돌아도 두 번 지우거나 알리지 않는다 | `orphan-repos.ts` 의 머신 잠금, `orphan-record.ts` 의 `orphans.lock` | 같은 머신 폴더로 두 루프의 단계를 겹쳐 불러 한쪽만 자식을 띄우는지, 쥔 루프가 죽으면 다른 쪽이 회수하는지 본다 | 2, 3 |
| 그 저장소의 루프가 켜지면 그 루프가 맡는다 | `orphan-repos.ts` 와 `orphans.ts` 의 루프 확인 | 판정과 알림, 판정과 삭제 사이에 루프를 켜면 멈추는지, 켜진 루프가 `first_seen` 과 `notified_at` 을 이어 쓰는지 본다 | 2, 3 |

**PR 3 을 켜기 전 확인.** PR 2 를 머지하고, 루프가 도는 저장소와 없는 저장소 모두에서 지울 예정 기록이 생긴 뒤 3일 이상 루프를 돌려 아래를 확인하고 PR 3 본문에 결과를 적는다. 1~4 는 루프가 도는 저장소와 `orphan-repos.json` 에 있는 저장소마다 본다.

1. `would_delete_at` 이 있는 항목을 모두 사람이 읽어 필요한 것이 없다.
2. `orphan-history.jsonl` 에 지울 예정 뒤 주인이 생기거나 바뀐 것이 없다. 있으면 원인을 고친다.
3. 매번 `모름` 인 조건이 없다.
4. 버릴 무시 파일 이름에 다시 만들 수 없는 것이 없고, orch 가 띄울 때 만든 파일(지시서 복사본, `settings.local.json`) 때문에 남는 워크트리가 없다.
5. 건너뛴 저장소의 이유를 모두 읽어, 계속 건너뛰는 저장소가 의도한 것뿐이다.
6. 새로 포함된 저장소에서 사용자가 직접 만든 브랜치가 지울 예정에 없다. 있으면 자동 삭제를 켜기 전에 사용자에게 보인다.

확인할 예외:

- REQ1: squash 머지 뒤 커밋을 더한 브랜치는 남은 작업이다.
- REQ6: 기준이 아닌 브랜치로 머지한 PR 의 워크트리 없는 브랜치는 지우지 않고 알린다.
- REQ1: 끊김을 확인한 worker 의 깨끗한 워크트리는 지우고 dispatch 를 반납한다.
- REQ1: 유예가 지난 뒤에도 루프가 1시간 넘게 멈췄다 돌면 첫 1시간 동안 남긴다.
- REQ1: `before-cleanup` 이 거부한 워크트리는 남긴다.
- REQ1: 빈 셸을 닫은 뒤 직전 확인에서 주인, 프로세스, 파일, 커밋의 변화가 있으면 남긴다.
- REQ2: 폴더 자체는 무시 규칙에 없는 `build/.env` 는 남긴다.
- REQ2: 주 checkout 에 없는 규칙이 든 `.claude/settings.local.json` 은 남긴다.
- REQ3: 터미널 목록이 잘렸거나, `lsof` 가 출력 없이 실패하거나, 배포 뒤 할 일 파일이 깨졌거나, compose 워크트리에서 Docker 데몬이 꺼져 있으면 지우지 않는다.
- REQ3: 한 Run 이 `lost` 이고 다른 Run 이 `unknown` 이면 주인이 있는 것이다.
- REQ4: 알림 전송이 실패하면 다음 틱에 다시 보낸다.
- REQ4: 알린 것에 새 주인이 생겼다가 사라지면 한 번 더 알린다.
- REQ4: 버리는 명령은 미리 보기 뒤 파일이나 커밋이 바뀌면 거부한다.
- REQ5: 작업 폴더를 옮긴 터미널, Orca 밖에서 띄운 셸, 최근 출력이 있는 터미널이 있으면 닫지 않는다.
- REQ6: 그 브랜치에서 만든 stash 가 있으면 남긴다. rebase 중인 브랜치는 지우지 않는다.
- REQ1: 볼륨이 붙은 멈춘 컨테이너가 있는 워크트리는 남긴다.
- REQ1: PR 3 뒤에도 `--remove-kept` 로 지목한 끊긴 worker 의 깨끗한 워크트리는 바로 지워진다.
- REQ7: `--remove-kept` 는 남김 표시를 넘지 않는다.
- REQ7: 표시한 끊긴 worker 는 `orch doctor` 가 지우라고 안내하지 않는다.
- REQ4: 커밋 안 된 변경과 남은 프로세스가 함께 있으면 알리고 지우지 않는다.
- REQ8: 잠자기에서 깬 직후처럼 루프 프로세스는 있고 응답만 없으면 그 저장소를 건너뛴다.
- REQ8: `loop.json` 이 깨졌거나 `origin/HEAD` 를 읽지 못하면 그 저장소를 건너뛴다.
- REQ8: `.orch` 는 있지만 워크트리를 만든 흔적이 없는 저장소의 브랜치는 판정하지 않는다.
- REQ8: 대상의 `cleanup.orphan.delete` 가 거짓이면 도는 루프의 저장소 값이 참이어도 지우지 않는다.
- REQ8: 대상의 `before-cleanup` 이 거부하면 남긴다.
- REQ8: 메인은 살아 있고 루프만 꺼진 저장소에서 `remove-worktree.ts` 가 `NOT-MAIN` 으로 거절하지 않고 실제로 지운다. 루프가 부르지 않은 `--other-repo` 는 거절한다.
- REQ8: 도는 루프에 `ORCH_DIR` 가 있으면 다른 저장소를 보지 않는다.
- REQ8: 한 저장소의 실패나 시간 초과, 한 호스트의 연결 실패가 다음 저장소를 막지 않는다.
- REQ8: 대상의 루프가 `ORCH_DIR` 로 다른 폴더를 쓰고 기본 `.orch` 에 옛 기록이 남아 있으면 건너뛴다.
- REQ8: 폴더만 지워 등록이 남은 워크트리의 브랜치에 커밋이 남았으면 알리고, 모두 들어갔으면 등록과 브랜치를 지운다. 옮긴 저장소의 등록은 지우지 않는다.
- REQ8: 여러 Run 이 띄운 워크트리가 한 저장소에 있으면 Run 마다 자기 것만 받고, 한 Run 에 보내지 못해도 다른 Run 의 `notified_at` 은 적힌다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 남김 표시의 저장 | `git worktree lock --reason` | 작성자 | 이유를 저장하고 `git worktree remove` 와 `prune` 도 거부해 orch 를 거치지 않은 삭제까지 막는다. 기각: orch 상태 파일 |
| DECISION2 | 정리를 도는 자리 | `cleanup sweep` 의 새 단계 | 작성자 | 조회와 안전 확인을 다시 쓴다. 기각: 별도 루프 단계 스크립트 |
| DECISION3 | 유예 없는 삭제의 범위 | MERGED 인 worker 워크트리, 기준으로 MERGED 된 워크트리 없는 브랜치, `--remove-kept` 지목 | 작성자 | 첫째는 스펙 범위 밖, 둘째는 REQ6 조건을 만족하는 지금 동작이다. 나머지를 그대로 두면 REQ1, REQ2, REQ6 이 깨진다 |
| DECISION4 | 기존 `KEPT-LOST` 출력 | 형식을 유지하고 같은 목록에 합친다 | 작성자 | 기존 출력 계약을 바꾸지 않고 중복만 없앤다 |
| DECISION5 | 루프가 오래 멈췄다 다시 돌 때 | 1시간을 더 지켜본 뒤 지운다 | 코디네이터 대리 2026-12-24 | 24시간만 보면 주말 뒤 켜자마자 지워져 스펙 DECISION3 의 근거가 깨진다. 지우는 때를 늦추기만 한다. 기각: 켠 직후 지운다, 켜진 시간만 센다 |
| DECISION6 | 루프 없는 저장소를 찾는 곳 | `orca repo list` 와 그 저장소의 orch 흔적 | 작성자 | worker 를 띄우려면 저장소가 Orca 에 있어야 하고, 도입 전에 만든 워크트리도 찾는다. 기각: 머신 폴더에 새 등록부(도입 전 것이 빠진다), 디스크 훑기 |
| DECISION7 | 맡는 루프 | 정해 두지 않고 차례마다 잠금을 잡은 루프 | 작성자 | 멈춘 루프에서 넘기는 절차와 임대 기한이 필요 없다. 기각: 대표 루프를 정해 임대한다 |
| DECISION8 | 기록의 자리 | 대상 저장소의 `.orch` | 작성자 | 루프가 켜지고 꺼져도 옮길 것이 없고 `orch doctor` 도 그대로 읽는다. 기각: 머신 폴더(지워도 되는 값만 두는 자리라 유예와 알린 기록을 둘 수 없다) |
| DECISION9 | 알림을 받을 코디네이터 | 띄운 메인, 그 저장소를 맡은 메인, 도는 루프의 메인 순서 | 작성자 | 이미 있는 책임 규칙(메인 코디네이터 REQ13, `pipeline.main_repos`)을 따르고, 마지막 순서가 있어 알림이 사라지지 않는다. 기각: 늘 도는 루프의 메인(맥락이 없다) |
| DECISION10 | 메인만 살아 있는 저장소에서 쓰기를 허락하는 방법 | `--other-repo` 는 `guardWrite` 대신 부모가 머신 잠금을 쥔 루프인지와 대상의 루프가 없는지를 확인한다 | 작성자 | 지우고 알리는 것은 스펙 DECISION8 이 정했다. 기각: `--not-main` 우회(차례마다 메인에게 우회 알림이 간다) |

새 ADR 은 만들지 않는다. 위 결정은 이 기능 안에서 끝난다.

## 다른 기능의 규칙 변경

스펙 DECISION2 를 PR 3 에서 반영한다. [끊긴 worker 스펙](../cleanup-keep-lost/spec.md)의 REQ1, REQ6, DECISION3 과 [맥 부하 스펙](../machine-load/spec.md)의 REQ10 에 "남은 작업이 없으면 유예 뒤 지운다" 를 반영하고 이 스펙을 링크한다. 새 상태 파일은 그것을 만드는 PR 이 `docs/data-schema.md` 에 더한다. 스펙 DECISION8 의 예외는 [메인 코디네이터 스펙](../orch-main-coordinator/spec.md)의 REQ11 과 DECISION28 에 적었고, PR 2 가 그 설계의 "쓰기 명령 제한" 에 위 DECISION10 의 확인 방법을 더한다.

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 알림, 남김 표시, 지울 예정 기록 | REQ2, REQ3, REQ4, REQ7 | - |
| 2 | 루프 없는 저장소까지 대상 확대 | REQ8 | 1 |
| 3 | 자동 삭제 | REQ1, REQ5, REQ6, REQ8 | 1, 2 |

PR 1 과 PR 2 는 삭제 동작을 바꾸지 않는다. REQ6 의 알림은 PR 1 의 판정과 알림에 이미 들고, 삭제는 PR 3 이다. REQ8 은 PR 2 가 판정, 기록, 남은 작업의 알림을 맡고 PR 3 이 삭제와 지운 뒤의 알림을 맡는다.

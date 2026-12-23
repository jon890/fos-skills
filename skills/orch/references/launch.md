# 4. 띄우기

`launch-worker` 는 띄울 때 공통 규칙을 합친 문서를 저장하고, 시작과 후속 지시를 보낼 때 지시서와 지시서가 절대경로로 가리킨 로컬 파일을 워크트리의 `.orch/worker-specs/` 에 복사한 뒤 그 사본 경로를 첫 지시 줄에 넣는다. 원본 경로도 정리 명령을 위해 같은 줄에 남긴다. Orca `worker-start` 가 Claude 의 `--add-dir` 실행 인자를 받지 않아, 워크트리 밖 지시서를 읽을 때 확인 창이 뜨지 않게 하는 방법이다. 지시서가 `.orch/data/`, `.orch/from-workers/`, `.orch/specs/` 를 상대 경로로 적었으면 주 checkout 의 orch 폴더 절대경로로 바꾼 뒤 같은 규칙으로 처리한다. 워크트리에는 git 이 무시한 그 폴더가 없어 상대 경로로는 파일을 열지 못하기 때문이다. 공통 규칙과 지시서 사본을 쓰지 못하면 `거부:` 를 내고 띄우기를 멈춘다. 남은 워크트리는 원인을 고친 뒤 `--worktree` 로 이어 쓴다. 이 폴더는 git 이 무시하며 같은 워크트리에서 resume 할 때도 남는다.

여러 worker 를 동시에 두면 **지금 묶인 run 하나에** 띄운다. 묶인 run 은 `run-current` 로 본다.
새 run 을 만들면 코디네이터가 그쪽으로 옮겨 묶인다. 이전 run 의 메일도 코디네이터를 깨우지만 worker 는 묶인 run 에 띄운다.
`check` 나 `worker-start --run` 이 `consumer_fenced` 로 거절되면 먼저 명령에 `--run <id>` 를 붙여 본다.
그래도 거절되면 다른 터미널이 그 Run 을 쥔 것이다. `orca orchestration run-list` 로 살아 있는 다른 Run 을 보고, 있으면 `run-use` 가 그 Run 들의 메일을 끊는다는 것(Orca: 「run-use keeps only the Run it names」)을 사용자에게 알리고 물은 뒤에 `orca orchestration run-use --id "$RUN_ID"` 로 옮겨 붙는다.
상태만 볼 때는 fenced 상태에서도 `worker-list --run "$RUN_ID"` 가 동작한다.

**묶인 run 이 없으면(`run-current` 가 비었으면) 먼저 만든다.** 문법은 `orca orchestration run-create --help` 가 소유한다.
`worker-start --spec` 도 묶인 run 이 없으면 하나 만들지만, Task 그래프를 쓰거나 새 목표로 시작하려면 `run-create` 로 직접 만든다. 만들면 코디네이터가 그 run 에 묶인다.
`run-create` 는 만든 run 에 바로 묶으므로 `run-use` 를 이어서 부르지 않는다. 출력의 run id 로 상주 루프를 그 run 의 코디네이터 세션에서 띄운다.

```bash
orca orchestration run-create --objective "<이번 목표 한 문장>"
orch loop start --run "$RUN_ID"
```

이미 있는 run 으로 옮겨 붙을 때만 `run-use --id "$RUN_ID"` 를 쓴다. 이 명령은 다른 Run 의 메일을 끊으므로 위 `consumer_fenced` 절차대로 사용자에게 알리고 묻는다.

**워크트리는 `origin/<기준 브랜치>` 위에 만든다.** 로컬 브랜치를 기준으로 만들면 로컬 브랜치가 뒤처져 있어도 오류 없이 만들어져, worker 가 옛 코드 위에서 계획하고 구현한다.
`make-worktree` 가 워크트리를 만들 때 스스로 `git fetch origin` 을 한다. 그래도 띄우기 전에 원격을 갱신하는 이유는 `spec-lint` 가 fetch 없이 지금 있는 `origin/<기준 브랜치>` 로 오버레이와 지시서가 가리키는 경로를 검사하기 때문이다. 로컬 기준 브랜치가 깨끗하면 fast-forward 로 맞춘다.
`$REPO` 는 대상 저장소 경로, `$BASE` 는 기준 브랜치 이름이다.

`merge --ff-only` 는 지금 체크아웃된 브랜치에 들어가므로 기준 브랜치가 체크아웃돼 있을 때만 돌린다.

```bash
git -C "$REPO" fetch origin
[ "$(git -C "$REPO" branch --show-current)" = "$BASE" ] && git -C "$REPO" merge --ff-only "origin/$BASE"
```

codex 를 띄우기 전에 아래 「codex 준비 판정」 의 설정이 있는지 본다.
claude 를 띄우면 `launch-worker` 가 아래 「claude 프로필 준비 판정」 을 먼저 본다.

**새 워크트리와 원격 브랜치 이어 받기(`--resume-remote`)는 `launch-worker` 가 만든다. `make-worktree` 를 직접 부르는 것은 6단계의 `--check` 뿐이다.**
Orca 의 `--worktree new-top-level` 은 브랜치 이름을 `<git 사용자>/<워크트리 이름>` 으로 정해 지시서의 `branch` 와 어긋난다.
어긋나면 worker 마다 이름을 바꾸거나 다른 원격 브랜치에 push 하고, 정리 스크립트는 이름을 추측해야 한다.
`launch-worker` 는 `make-worktree` 로 지시서의 `branch`(기존 줄 형식은 `브랜치:`)를 읽어 `origin/$BASE` 위에 그 이름으로 만들고,
아래 「띄운 직후 확인」 의 exclude 와 로컬 설정 복사도 같이 한다.

**`--spec` 의 첫 지시 줄은 `spec-line` 이 지시서의 경로와 [허락 범위](spec-writing.md)(`permissions`, 기존 줄 형식은 `허락:`)로 만든다.**
지시서 파일이 없으면 `launch-worker` 가 허락을 읽기 전에 `지시서 파일이 없다` 로 거부하고, 정리가 옮긴 휴지통(`~/.Trash/orch-cleanup-<날짜>/`)에 같은 이름이 있으면 그 경로를 알린다. 그 파일을 원래 자리로 되돌려 다시 띄운다.
PR 이 머지되지 않았는데 가장 최근 dispatch 가 성공으로 끝나지 않은(띄우기 실패, `worker-stop` 으로 멈춤, 실패 보고, 버림) 워크트리는 정리가 치우지만 지시서는 남긴다. 같은 지시서로 다시 띄운다.

**worker 는 `launch-worker` 로 띄운다.** 첫 지시 줄 만들기(`spec-line --require-permission`), 워크트리 만들기, `worker-start`, 띄운 직후 단계 확인을 한 명령으로 돈다.
`worker-start` 를 직접 부르면 그 가운데 하나가 빠진다. 기존 Task 도 `launch-worker --spec <지시서> --repo <저장소> --task <Task>` 로 다시 띄운다. failed·blocked Task 는 `--retry-of <dispatch>` 를 함께 주고 ready Task 는 생략한다.
옵션과 종료 코드는 스크립트 머리 주석이 소유한다.
**`launch-worker` 는 워크트리를 만들기 전에 `spec-lint` 로 그 지시서와 `worker` 칸(옛 지시서는 `worker 선택:` 줄, 형식은 [`spec-writing.md`](spec-writing.md)), codex 의 `--model`, `--effort` 를 검사하고, 어긋나면 종료 코드 1, 4, 5 로 멈춘다.** 거부 조건과 종료 코드는 `launch-worker.ts` 머리 주석이 소유한다. 지시서를 고치는 것이 기본이다. 루프 선택을 검사하는 `루프` 발견([`feature-loop.md`](feature-loop.md) 의 「루프를 쓸지 정한다」)도 같은 5 로 멈춘다. 붙일 보드 항목을 찾지 못한 `보드` 발견([`spec-writing.md`](spec-writing.md) 의 「붙일 보드 항목」)도 같다.
**`보드` 발견은 `--lint-ack` 으로 넘기지 못한다.** 넘기면 워크트리 이름으로 따로 항목이 생긴다. 프론트매터의 `board` 에 `id`, `new: true`, `none: <이유>` 가운데 하나를 적고 다시 띄운다. 기존 줄 형식은 [붙일 보드 항목](spec-writing.md#붙일-보드-항목)의 옛 줄을 쓴다. 거부 메시지에 비슷한 열린 항목이 나오면 그 id 를 먼저 본다.
단계가 맞지 않는 보드 발견만 있고 그 항목의 정리(finish)가 돌고 있으면 종료 코드 5 로 막지 않고 아래 띄우기 대기 목록에 넣는다. `--preflight` 와 원격 띄우기는 그대로 종료 코드 5 다. 정리가 돌지 않으면 발견 줄에 정리가 끝났는지 확인하라고 안내한다.
담당 경로 겹침은 두 지시서가 같은 파일을 구체 경로로 적었거나 먼저 띄운 worker 가 실제로 고친 파일이 새 담당 경로에 들 때 막고, 폴더나 glob 만 겹치면 경고하고 띄운다. 고친 파일은 worker 마다 자기 기준 브랜치로 세고 리뷰와 검증 worker 는 세지 않는다(판정은 `spec-lint.ts` 머리 주석).
의도한 겹침처럼 막을 발견을 알고 넘길 때만 `--lint-ack "<이유>"` 를 쓴다. 이유 없이 끄는 옵션은 없다. effort 가 `기본` 이면 `--effort` 를 주지 않는다.
`$SPEC_FILE` 은 3단계의 지시서 경로, `$NAME` 은 새 worktree 이름이다. `$AGENT`, `$MODEL`, `$EFFORT` 는 2단계에서 고른 값이다. `--` 뒤는 `worker-start` 에 그대로 간다. `--lint-ack` 같은 launch 옵션은 `--` 앞에 적는다.

```bash
orch worker launch --spec "$SPEC_FILE" --name "$NAME" --base "$BASE" \
  -- --agent "$AGENT" --model "$MODEL" --effort "$EFFORT"
```

**`--` 뒤의 `--agent`, `--model`, `--effort` 는 생략할 수 있다.** 셋 다 없고 `--terminal` 도 없으면 `launch-worker` 가 지시서 `worker` 칸의 값을 넣고, 넣은 값을 stderr 에 한 줄로 알린다.
인자를 모두 생략한 신규 작업은 [스냅샷 배정](agent-selection.md#모델)을 적용할 수 있다. 직접 지정한 인자가 하나라도 있으면 지시서와 대조한 조합에서 출발한다. 아래는 인자를 생략해 부르는 예다.

```bash
orch worker launch --spec "$SPEC_FILE" --name "$NAME" --base "$BASE"
```

직접 줄 때 넘길 조합의 effort가 `기본`이면(지시서 `worker` 칸에 `기본` 이라 적은 경우) `--effort "$EFFORT"` 를 통째로 뺀다. 지시서의 `worker` 칸과 다른 인자를 주면 같은 행의 후보라도 `launch-worker`가 종료 코드 1로 거부한다. 이 절 아래와 다른 절의 같은 꼴 블록도 같다.

스냅샷으로 추첨할 때는 원래 요청과 지시서 검사를 마치고 작업의 첫 선택을 저장한 뒤, 저장한 조합으로 사용 한도와 실행 환경을 확인한다. 같은 작업의 재시도는 최초 선택을 보존한다. `--preflight`는 기존 배정이 있으면 읽고, 새 추첨이나 배정 기록을 만들지 않는다. 실제 실행 설정과 변경 이유는 작업 상세에서 조회한다.

`make-worktree` 가 거부하면 같은 이름의 로컬이나 원격 브랜치, 또는 경로가 이미 있는 것이다.
새 일이면 지시서의 브랜치 이름을 바꾼다. 예전에 머지된 PR 과 같은 이름을 다시 쓰면 그 PR 의 기록과 섞인다.
이어서 하는 일이면 이미 있는 worktree 에 띄운다.

이미 있는 worktree 에 띄울 때는 `--worktree` 에 그 경로를 준다. 맨 경로와 `path:` 를 붙인 경로를 모두 받는다. 5단계의 후속 일과 worker 가 보낸 `ready:` 가 여기 해당한다.
### 원격 PR 브랜치를 이어 받을 때

지시서의 브랜치가 이미 origin 에 있으면 `--resume-remote` 를 더한다.
새 워크트리를 그 원격 브랜치의 최신 커밋에서 만들고 upstream 을 연결한다.
이 옵션을 빼면 기존처럼 원격 브랜치가 있는 작업을 거부한다.
원격 브랜치가 있는지와 이 옵션이 어긋나면 `launch-worker` 가 대기열에 넣기 전에 바로 거부하고, 옵션을 고친 다시 띄우기 명령을 stderr 에 낸다.
대기열에 들어간 뒤 실패한 띄우기는 루프가 `LAUNCH-WAIT-FAILED` 로 알리며, 거부 이유 줄을 알림 맨 앞에 둔다.
실행이 판정 줄 없이 끊겼어도 `worker-start` 를 부른 뒤라면 루프가 그 워크트리의 dispatch 를 조회한다. 살아 있으면 `LAUNCH-WAIT-STARTED` 로 알리고 띄우기 기록을 남긴다. 없으면 `LAUNCH-WAIT-UNKNOWN` 으로 알린다. 이 알림을 받으면 다시 띄우기 전에 worker 목록에서 그 워크트리를 확인한다.
로컬 브랜치나 경로가 있으면 덮어쓰지 않으며 기존 워크트리는 `--worktree` 로 이어 쓴다.

```bash
orch worker launch --spec "$SPEC_FILE" --name "$NAME" --resume-remote \
  -- --agent "$AGENT" --model "$MODEL" --effort "$EFFORT"
```

`--repo` 에는 저장소 루트 경로나 Orca 에 등록된 저장소 이름을 준다. 둘 다 아니면 아무것도 만들지 않고 종료 코드 2 로 거부한다.
**`--repo`, `--name` 으로 워크트리를 만든 뒤 띄우지 못하면 같은 `--name` 으로 다시 부르지 않는다.** `make-worktree` 가 「경로가 이미 있다」 로 거부한다. 스크립트가 stderr 끝에 낸 `--worktree <만든 경로>` 명령으로 이어 띄운다.
**그 워크트리에 터미널이 남아 있거나 커밋 안 된 변경이 있으면 스크립트가 `REFUSED <이유>` 로 거부한다**(목록은 `--full`). 이 세션이 띄운 터미널인지, 끝난 것인지 보고 `worker-release` 로 닫거나(조건은 [`cleanup.md`](cleanup.md) 의 「worker 터미널을 닫는 기본 경로」), 변경을 커밋하거나 정리한 뒤 다시 부른다. 끊긴 worker 의 변경을 새 worker 가 이어받는 일이면 `--dirty-ack <이유>` 를 준다.
에이전트 없는 빈 셸만 남았으면 스크립트가 거부하기 전에 닫고 `LAUNCH-SHELL <handle>` 줄을 낸다. 빈 셸 판정은 `scripts/lib/cleanup/idle-shells.ts` 머리 주석이 소유한다.
끝난 dispatch 의 터미널을 이어 쓰는 일은 `send-to-worker --dispatch <끝난 dispatch> --spec <후속 지시서>` 가 한다. 판정은 그 스크립트 머리 주석이 소유한다.
떠 있는 에이전트를 이어 쓸 때만 `--` 뒤에 `--terminal` 로 준다. `--terminal` 은 `--agent`, `--model`, `--effort` 와 함께 쓰지 못한다(스크립트가 거부한다). `agent_unconfigured` 로 이어 쓰지 못하면 스크립트가 종료 코드 3 으로 끝나며, 출력의 안내를 따른다.

```bash
orch worker launch --spec "$SPEC_FILE" --worktree "$WORKTREE" \
  -- --agent "$AGENT" --model "$MODEL" --effort "$EFFORT"
```

워크트리 대기와 `--watch` 의 시작 확인은 `launch-worker.ts` 머리 주석이 소유한다. 시간이 넘고 일하는 흔적을 확인하지 못하면 `STALLED-START <dispatch> <단계 또는 -> <근거>` 와 종료 코드 1 로 멈춘다. 시간 초과만으로 worker 종료를 단정하거나 abandon·재시도하지 않는다. 코디네이터가 `worker-show` 의 `lastFailure` 와 터미널 화면을 보고 사용자에게 다시 띄울지 묻는다. 다시 띄우기로 정하면 아래 「끊긴 worker 다시 띄우기」 의 Task 상태 표에 따라 `--retry-of` 를 붙일지 정한다.
`worker-start` 자체가 0 이 아닌 코드로 끝나면 스크립트는 다시 띄우지 않는다. `START-FAIL <receipt>` 줄이 실패 단계와 남은 자원을 담으니 다시 불러 확인하지 않는다.
receipt 에 dispatch 와 Task 가 있으면 띄운 기록을 남기고 stderr 에 `--task <Task> --retry-of <dispatch>` 를 낸다. 그 값으로 「시작 직후 실패」 대로 같은 Task 를 다시 띄운다.
receipt 의 `blockedReason` 이 `agent-trust-workspace` 이면 실패가 아니라 사람 대기다. worker 가 떠서 신뢰 화면에서 기다리므로 `LAUNCH-WAITING-PERSON <dispatch> <터미널> <워크트리> <이유>` 를 내고, 멈춤과 같이 보드 항목과 기록을 남긴 뒤 종료 코드 1 로 끝난다. 아래 「첫 화면에서 멈춤」 대로 사용자에게 그 터미널에서 고르게 하고, 새로 띄우지 않는다.

## 띄우기 대기 목록

`orch worker launch` 와 `orch worker resume` 은 맥이 바쁘거나, 맥 전체 worker 상한에 찼거나, worker 수를 늘린 뒤 2분이 지나지 않았으면 `LAUNCH-QUEUED <id> <이유>` 를 내고 끝난다. 이미 끝난 worker 의 자리를 채울 때는 2분을 기다리지 않는다. 맥 상태와 worker 상한은 [머신 설정](../../../docs/features/orch/machine-load/design.md#머신-설정) 을 따른다.
같은 보드 항목의 정리(finish)가 돌아 다음 단계가 아직 맞지 않을 때도 `LAUNCH-QUEUED` 로 기다린다. 정리가 끝나면 상주 루프가 그 요청을 다시 띄울지 본다. 자리를 차지하지는 않는다.

`--terminal` 로 이미 집계된 로컬 에이전트에 후속 작업을 붙일 때는 같은 자리를 이어 쓴다. 이때 맥 상태와 worker 상한으로 새 자리를 기다리지 않는다.

- `orch worker wait-list` 로 이 저장소의 대기 요청을 본다. `--json` 으로 인자와 등록 시각도 볼 수 있다.
- `orch worker wait-drop <id>` 로 아직 띄우지 않은 요청이나, 실행이 끝나고 알림만 남은 항목을 뺀다. 같은 지시서가 이미 대기 중이면 먼저 등록한 항목을 돌려준다.
- 상주 루프가 열림을 확인하면 맨 앞 요청을 그 Run 에 묶인 코디네이터 터미널로 다시 시도한다. 30분 지연과 실행 결과도 요청의 Run 에 알린다.
- 코디네이터 조회가 `no_active_sender_terminal` 이나 `consumer_fenced` 로 거절되고 이 저장소의 살아 있는 터미널이 하나면, 그 핸들로 조회를 한 번 더 한다.
- 코디네이터 터미널을 확인하지 못하면 자리가 생겼을 때 `LAUNCH-WAIT-READY` 로 직접 띄울 명령을 보낸다. 이 확인으로 worker 자리를 예약하지 않는다. Orca 가 시작 전에 거절한 예약도 증원 간격을 새로 걸지 않는다.
- 그 코디네이터로 띄우기가 `consumer_fenced` 로 거절되면 `LAUNCH-WAIT-READY` 에 `run-use` 와 `orch loop start` 가 함께 나온다. 루프는 스스로 `run-use` 하지 않는다. 안내의 터미널에서 Run 을 다시 묶고 루프를 다시 띄운다.
- `LAUNCH-WAIT-READY` 에 남은 워크트리의 이어 띄우기 명령이 있으면 그 명령을 해당 Run 에서 쓴다. 알림을 보내지 못하면 결과를 목록에 남겨 다시 알린다.
- 대기열에서 `resume` 연결을 거절당하면 새 터미널을 닫은 뒤 자리를 돌려준다. 터미널이 남으면 `NEXT` 의 연결 명령을 쓴다. 그 터미널이 있는 동안 맥 전체 상한에 계속 센다.
- 루프가 꺼진 채 등록되면 대기 결과에 복구 안내가 나온다. 루프가 실행 결과를 받기 전에 다시 시작됐으면 worker 목록에서 시작 여부를 확인하도록 알린다.
- 대기 목록 파일을 읽지 못하면 출력에 나온 원본을 다른 이름으로 옮겨 보관한다. 보관한 목록을 확인해 아직 필요한 요청만 다시 등록한다.

## 띄운 직후 확인

- `worker-start` 응답의 `launch.effective`(기본 출력의 `LAUNCH-EFFECTIVE` 줄)에서 그 띄우기에 쓴 에이전트, 모델, effort를 확인한다. 기본 출력의 `LAUNCHED <dispatch> <터미널> <워크트리>` 에서 터미널을 읽는다
  - 지시서의 조합 그대로 뜬다. 옛 띄우기 기록의 `alternation` 은 없어진 교대가 남긴 것이다.
  - Grok 은 띄우기 전에 요금제 한도를 읽는다. 읽지 못하면 `USAGE-UNKNOWN grok <이유>` 가 함께 나온다.
  - `LAUNCH-EFFECTIVE` 의 `candidateOverride.reason` 이 `한도: ` 로 시작하면 한도 대응 표의 모델이나, Grok 이 소진됐을 때 작업 행의 후보로 바꿔 띄운 것이다. 건너뛴 모델이 여럿이면 이유를 `; ` 로 나눠 모두 적는다. `from` 에 처음 요청한 값이 남는다. `USAGE-DEPLETED <제공자> <푸는 방법>` 은 크레딧 소진처럼 풀리는 시각을 모르는 소진이다. Orca 경보가 초기화 시각을 알렸으면 함께 보이지만, 그때 풀리는지는 확인해야 한다. 사용자에게 크레딧을 사라고 안내하지 않는다. `USAGE-UNKNOWN <제공자> <이유>` 가 나오면 그 제공자의 한도를 확인하지 못한 것이다. [시작 전 한도 검사](agent-selection.md#사용-한도에-걸렸을-때)
  - `LAUNCH-EFFECTIVE` 에 `generation` 이 있으면 같은 계열의 다른 세대로 띄운 것이다. Codex 는 새 세대로 올렸거나(`같은 계열 새 세대`) 이 계정이 받지 못해 그 띄우기만 옛 세대로 내렸고, Claude 는 계열 이름(`fable`)으로 넘겨 최신으로 띄웠다. 고른 모델과 세대가 달라도 정상이다([`agent-selection.md`](agent-selection.md) 「새 모델과 새 세대」)
- `git -C "$REPO" status --short` 에 `worktrees/` 가 없다
- 출력에 `COMMIT-CHECK-SKIP` 이나 `COMMIT-CHECK-FAIL` 이 없다. 있으면 아래 「한국어 커밋 검사」 를 따른다

**사용자에게 띄웠다고 보고할 때, `loop.none` 으로 띄운 worker 는 그 이유를 한 줄로 함께 적는다.** 예: 「`orch-log-typo` 를 루프 없이 띄웠다. 이유: 로그 오타만 고치는 버그 수정이다.」
이 한 줄은 [`user-report.md`](user-report.md) 가 채팅에 그대로 남기는 예외다.
루프를 건너뛸지는 코디네이터가 정하고 스크립트는 이유가 타당한지 보지 않는다. 사용자가 보고에서 보고 바로잡게 하려는 것이다([`feature-loop.md`](feature-loop.md) 의 「루프를 쓸지 정한다」).

`make-worktree` 가 만드는 경로와 `externalWorktreeVisibility` 가 `hide` 일 때의 거부는 `make-worktree.ts` 머리 주석이 소유한다. `hide` 일 때 사용자가 고를 조치는 둘이다. 스크립트는 Orca 설정을 바꾸지 않는다.

- Orca 화면에서 그 워크트리를 등록한다
- `orca repo set --repo path:<repo> --external-worktree-visibility show`

조치한 뒤에는 `--worktree` 로 이어 띄운다. exclude 와 `.claude/settings.local.json` 복사도 스크립트가 한다.
이 복사는 `permissions` 의 허용 규칙에만 듣는다. Claude Code 자동 모드 분류기의 허용 기준(`autoMode.allow`)은 워크트리의 `.claude/settings.local.json` 에서 먹지 않는다.
worker 에게 push, PR 생성, 리뷰 회신과 resolve 를 맡기는 저장소는 worker 가 쓰는 Claude 프로필의 사용자 `settings.json` 에 그 저장소로 한정한 `autoMode.allow` 를 둔다.
저장소를 한정하지 않으면 다른 저장소의 외부 쓰기까지 허용된다. 프로필 폴더는 `link-claude-profile.ts` 가 맞추는 곳이다.

Orca 가 남기는 `.orca-worktree-trash` 는 Orca 가 관리하므로 지우지 않는다.

### Codex worker 의 SSH 확인

로컬 Codex worker 의 띄우기에 `SSH-AGENT-SHELL` 이 나오면 코디네이터의 에이전트 소켓을 그 워크트리에 저장했다. 새 Task 의 첫 지시 줄에도 사용법이 나온다. 기존 Task 를 다시 띄울 때는 이 줄의 사용법을 worker 에게 전달한다.

원격 조회 일은 [`agent-selection.md`](agent-selection.md) 에 따라 Claude 로 고른다. `git push` 가 `Permission denied (publickey)` 로 막히면 worker 셸에서 아래처럼 소켓을 넘겨 다시 시도한다. 명령 하나에만 소켓을 넘기며, 셸에 소켓이 이미 있으면 그 값을 쓴다.

```bash
SSH_AUTH_SOCK="${SSH_AUTH_SOCK:-$(git config --worktree --get orch.sshAgentSocket)}" \
  git push -u origin HEAD
```

다시 실패하면 같은 환경 변수 지정으로 `orch doctor` 를 돌려 셸에서 에이전트를 쓸 수 있는지 확인한다.

### worker 가 직접 쓰는 조회 도구

코디네이터는 읽기 전용으로 확인한 도구를 저장소에서 `orch config set worker.readonly_tools '["service-inspect","logs-read"]' --json` 으로 등록한다.
worker 는 `orch config get worker.readonly_tools` 에서 결과를 읽고 이름이 정확히 일치하는 도구의 읽기 전용 호출만 직접 한다. 키가 없거나 목록을 확인할 수 없으면 원격 명령은 ask 로 맡긴다.
목록 밖의 ssh 나 원격 명령, 쓰기, 삭제가 필요하면 명령과 대상, 예상 결과를 `orch worker ask` 로 보낸다. 지시서의 원격 작업 허락만으로 직접 실행하지 않는다.
이 규칙은 서버 원격 명령에만 쓴다. GitHub 의 push, PR 생성, 리뷰 회신, 댓글은 지시서의 `permissions`(기존 줄 형식은 `허락:`)가 정한다.
등록 목록은 worker 의 작업 지침이다. 실행 권한은 기존 터미널 설정을 따르며, 쓰기도 가능한 범용 도구를 읽기 전용 도구로 등록하지 않는다.

### worker 의 docker 라벨

worker 워크트리에서 만든 Docker 자원에는 그 dispatch 의 라벨이 붙어, 머지 뒤 정리가 회수한다([`docker.ts`](../scripts/lib/cleanup/docker.ts) 머리 주석).
라벨은 `orch doctor install-cli` 가 `~/.local/bin/docker` 로 복사한 docker 래퍼가 붙인다. worker 를 띄울 때 환경 변수를 넘기지 못해 래퍼가 작업 폴더로 dispatch 를 찾는다.
worker 셸에서 래퍼가 진짜 docker 보다 먼저 잡혀야 한다. 로그인 셸(`zsh -lc 'command -v docker'`)이 `~/.local/bin/docker` 를 내지 않으면 `~/.zshenv` 에서 `~/.local/bin` 을 docker 가 든 폴더보다 앞에 둔다. install-cli 가 이 경우 한 줄 안내를 낸다.
래퍼가 없는 머신에서도 worker 는 그대로 돈다. 라벨이 붙지 않아 자원이 남고, 정리 출력의 `라벨 없어 남김` 줄로 보인다.

### worker 의 검토와 하위 에이전트

verify, docs 검토는 worker 가 하위 에이전트 없이 직접 한다(공통 지시서의 `review-in-worker`). 검증 worker 는 구현 worker 와 다른 세션이라 그 자체로 독립 검토자다. 리뷰 worker 를 띄울지는 [완료 검증](verification.md) 의 「리뷰는 설정한 결과로 본다」 가 정한다.
하위 에이전트는 서로 독립된 여러 작업을 동시에 돌릴 때와, plan 의 critic 이나 준비됨 전의 [독립 리뷰](independent-review.md)처럼 스킬이 다른 에이전트의 검토를 정한 때만 쓴다. 이때 Claude worker 는 하위 에이전트가 실행 중일 때만 턴을 끝내고, 완료 알림으로 깬 뒤 남은 에이전트가 있으면 다시 턴을 끝낸다. 기다리는 status, ask, 파일 감시나 sleep 은 쓰지 않는다. 돌고 있는 하위 에이전트가 없으면 턴을 끝낼 때 코디네이터가 깨므로 먼저 실행 여부를 확인한다.
이 동작은 Claude worker 에서 확인했다. Codex worker 는 결과를 확인한 뒤 턴을 끝낸다.

### 한국어 커밋 검사

`launch-worker` 는 worker 를 띄우기 전에 그 워크트리에만 걸리는 git 훅을 건다. 에이전트 종류와 대상 저장소를 보지 않는다.
worker 가 금지어가 든 `.md` 를 커밋하면 git 이 발견 줄과 권장 표현을 보이고 커밋을 거절한다. 판정하는 것은 이번 커밋에서 더한 줄뿐이고, 경고는 보여 주기만 한다.
저장소가 원래 쓰던 git 훅은 그대로 불린다. 훅 폴더의 구성과 걸지 않는 경우는 `scripts/lib/launch/commit-check.ts` 머리 주석이, 선택 이유는 저장소의 `docs/adr/036-worker-commit-korean-check.md` 가 소유한다.

- `COMMIT-CHECK-SKIP <이유>` 나 `COMMIT-CHECK-FAIL <이유>` 가 나오면 그 worker 의 커밋은 검사받지 않는다. worker 는 그대로 뜬다. 이유를 보고 조치한 뒤 `--worktree` 로 다시 띄우면 걸린다. 주 checkout 이나 원격 환경에 띄운 worker 는 늘 건너뛴다.
- 이미 떠 있는 worker 의 워크트리에는 걸리지 않는다. 다시 띄울 때 걸린다. 그때 검사기 사본도 새로 만든다.
- 검사기가 돌지 못하면(검사기 사본 없음, 검사기 오류, 낮은 node) `.md` 를 스테이징한 커밋이 거절되고 worker 가 원인을 알려 온다. 원인을 고친 뒤 다시 띄우면 검사기 사본을 새로 만든다. 바로 고치기 어려우면 아래 설정으로 끈다.
- 금지어를 품은 고유명사 때문에 worker 가 막히면 그 저장소의 `.claude/korean-check-allow.txt` 에 적게 한다. 형식은 `korean-check` 스킬이 설치돼 있으면 그 `references/markdown-readability.md` 가 소유한다.
- 저장소 전체에서 끄려면 `orch config set worker.commit_check false --json` 을 한다. 그 뒤로 띄우는 worker 에는 걸지 않고, 이미 건 워크트리는 다시 띄울 때 푼다. 기본은 켜짐이다.
- 한 워크트리에서만 풀려면 그 워크트리에서 `git config --worktree --unset core.hooksPath` 를 한다.

같은 훅이 GitHub 공개 저장소에서 비공개 낱말도 검사한다. 사용자가 `~/.config/orch/private-words.txt` 에 적은 낱말이 이번 커밋에서 더한 줄, 새 파일 이름, 커밋 메시지에 있으면 커밋을 거절한다.
거절 출력은 위치와 목록의 줄 번호만 보이고 값은 보이지 않는다. 목록이 없거나 비었으면 검사하지 않는다. 목록 형식은 저장소의 `docs/data-schema.md` 「사용자 설정 파일」, 동작은 `scripts/lib/private-words.ts` 머리 주석이 소유한다.

- worker 가 비공개 낱말로 막혔다고 알려 오면 그 위치의 글을 일반 표현(예: `<서버 데이터 경로>`)으로 바꾸게 한다. 목록에서 낱말을 빼지 않는다.
- 목록이 있는데 검사기가 돌지 못하면 커밋이 거절된다. 원인을 고친 뒤 다시 띄운다.
- 머지 전에는 `orch queue gate` 가 PR 본문과 댓글을 같은 목록으로 본다.

`worker-start` 가 0 이 아닌 코드로 끝나면 새로 띄우지 않고 아래 절에서 원인을 찾는다.

## Codex 모델 확인

Codex launch·resume 은 워크트리나 새 터미널을 만들기 전에 현재 계정의 모델 목록을 확인하고, 모델이나 effort 가 없으면 같은 등급 대체 후보를 알리며 멈춘다. 숨긴 모델도 목록에 있으면 사용할 수 있다. 목록 조회에 실패하면 경고하고 계속 진행한다.

## codex 준비 판정

Orca 가 계정별로 두는 `~/Library/Application Support/orca/codex-accounts/*/home/config.toml` 에 아래 두 키를 둔다.
`check_for_update_on_startup` 은 첫 절 머리 앞의 최상위 키이고, `terminal_title` 은 `[tui]` 절의 키다.

```toml
check_for_update_on_startup = false

[tui]
terminal_title = ["app-name", "run-state", "project-name"]
```

이 설정이 없으면 codex 가 떠 있어도 터미널 제목에 `Codex` 와 `ready` 가 함께 나오지 않아 `agent_readiness` 에서 실패한다.
`check_for_update_on_startup = false` 는 codex 가 시작할 때 업데이트 안내 화면에서 멈추지 않게 한다.

## claude 프로필 준비 판정

새로 쓰는 Claude 계정의 프로필에는 플러그인 링크와 `settings.json` 이 없어 그 계정으로 뜬 worker 에게 플러그인과 스킬, 지침이 보이지 않는다. `launch-worker` 는 `--agent claude` 면 이를 먼저 보고, 없으면 띄우지 않고 종료 코드 1 과 맞추는 명령 한 줄을 낸다(판정은 `launch-worker.ts` 머리 주석이 소유한다).
맞추는 명령은 `link-claude-profile` 이다. `--apply` 를 빼고 먼저 돌려 바꿀 목록을 본다.
`$PROFILE_ID` 는 거부 메시지에 나온 프로필 id 다.

```bash
orch worker link-profile "$PROFILE_ID"
```

무엇을 링크하고 복사하는지, 세션 상태와 로그인 정보를 옮기지 않는 이유, 백업 이름은 `scripts/lib/accounts/claude-profile.ts` 머리 주석이 소유한다.
목록이 맞으면 같은 명령에 `--apply` 를 붙여 돌리고, 그 계정의 Claude 세션을 다시 시작한다.

## Grok worker 의 지침

Grok 은 저장소의 `AGENTS.md` 를 스스로 읽지 않고, `~/.claude/CLAUDE.md` 의 `@` 참조도 펼치지 않는다.
`launch-worker` 가 grok worker 의 첫 지시 끝에 워크트리의 `AGENTS.md` 를 먼저 읽으라는 문장을 붙인다.
`~/.grok/config.toml` 의 `[paths]` 에 `extra_rule_dirs` 가 없으면 개인 지침을 받지 못한다는 경고를 낸다. 그 경고를 사용자에게 전해 개인 지침 폴더를 더하게 한다.

## 첫 화면에서 멈춤

원인은 `worker-show --dispatch "$DISPATCH_ID"` 의 `lastFailure` 에 나온다.
알려진 원인은 claude 의 폴더 신뢰 확인, codex 의 업데이트 안내(`agent-update-prompt`), hook 신뢰 확인(`agent-hooks-review-prompt`),
작업 폴더 신뢰 확인(`agent-trust-workspace`)이다. grok 도 저장소에서 처음 띄울 때 작업 폴더 신뢰 화면에서 멈추고, `launch-worker` 가 이를 `LAUNCH-WAITING-PERSON` 으로 알린다.
codex 의 hook 신뢰는 Codex 홈마다 따로 저장되고, 어떤 플러그인이든 갱신해 hook 명령이나 실행 파일 내용이 바뀌면 다시 묻는다.
사람 손 없이 신뢰를 유지한다(사용자 결정 2026-12-03). `launch-worker` 는 codex 를 고르기 전에, `orch doctor` 는 늘 신뢰를 맞춘다.
설치된 플러그인의 hook 과 그 홈 `hooks.json` 의 hook 만 신뢰로 기록하고 `HOOK-TRUSTED` 줄로 알린다.
저장소 안 `.codex/hooks.json` 같은 다른 출처는 기록하지 않고 `HOOK-KEPT` 줄에 이유를 적는다.
대상 홈, 백업과 잠금, 줄 형식은 `scripts/lib/accounts/codex-hook-trust.ts` 머리 주석이 소유한다.
기록하지 않고 무엇이 바뀔지만 보려면 다음 명령을 쓴다.

```bash
orch doctor trust-hooks --dry-run
```

맞춘 뒤에도 신뢰를 기다리는 hook 이 남으면 `launch-worker` 는 같은 등급의 claude 로 바꿔 띄우며 경고 한 줄로 알린다.
`HOOK-KEPT` 줄과 그 경고를 사용자에게 전해, 사용자가 그 홈으로 codex 를 한 번 열어(`CODEX_HOME="<홈>" codex`) hook 을 검토하게 한다. 모르는 출처의 hook 은 에이전트가 대신 신뢰하지 않는다.
Orca 설정 화면의 Codex 기본 인자에 `--dangerously-bypass-hook-trust` 가 있으면 이 확인 없이 띄운다. 없으면 `orch doctor` 가 `CODEX-HOOK-TRUST-ARG-MISSING` 으로 알리고, 그 줄을 사용자에게 전해 설정 화면에서 더하게 한다.
fos-skills 의 Codex 매니페스트가 완료 보고 검사 훅만 등록하는 이유는 저장소의 `docs/adr/007-codex-manifest-without-hooks.md` 가 소유한다.

터미널과 워크트리는 이미 만들어져 있으므로 새로 띄우지 않고 이어 붙인다.

1. `terminal read` 로 화면을 본다. 신뢰나 업데이트를 대신 승인하지 않는다.
   건너뛰는 선택지를 고르고 사용자에게 알린다.
   codex 의 `agent-trust-workspace` 는 선택지가 신뢰와 종료 둘뿐이고, 고른 값이 저장소 루트 단위로 저장된다.
   건너뛸 수 없으므로 사용자에게 묻는다. 승인을 받으면 `orca terminal send --terminal term_... --enter` 처럼 handle 을 글자 그대로 적어 첫 선택지를 고른다.
   본문 없이 `--enter` 만 보내고, `worker-show` 가 첫 화면 대기(`agent-trust-workspace` 같은)를 보일 때만 `block-worker-terminal-send.ts` 가 통과시킨다.
   handle 을 `"$TERMINAL_HANDLE"` 같은 변수로 주면 대상을 확인할 수 없어 이 hook 이 거부한다.
   거절하면 그 터미널을 `worker-release` 로 닫고 claude worker 로 다시 띄운다
2. `terminal wait --for tui-idle` 로 입력 대기 상태를 확인한다
3. 아래 「끊긴 worker 다시 띄우기」 의 Task 상태 표를 먼저 본다. 다시 띄울 수 있는 Task 이면 `orch worker launch --spec "$SPEC" --repo "$REPO" --task "$TASK_ID" -- --terminal "$TERMINAL_HANDLE"` 로 붙이고, `failed`·`blocked` 이면 `--retry-of "$DISPATCH_ID"` 도 준다. 살아 있는 dispatch 에는 새로 띄우지 않는다.
   워크트리는 이전 dispatch 이력에서 읽는다.
   `--model` 은 줄 수 없지만 처음 띄울 때 준 모델이 그 터미널에 남아 있다

## 시작 직후 실패

worker 가 `stage.detail: agent_readiness`, `outcome: failed` 로 아무 출력 없이 끝나면, codex 는 먼저 위 「codex 준비 판정」 의 설정을 본다.
설정이 있는데도 실패하면 그 모델이 이 환경에서 뜨지 않는 것이므로 같은 Task 를 다른 모델로 다시 띄운다. `launch-worker` 의 `--spec` 은 검사할 지시서이고, `--task` 는 기존 Task 를 고른다. `--retry-of` 는 `--task` 와 함께 쓰고, Task 가 `failed` 나 `blocked` 일 때만 받아들여진다. 터미널이 끊겨 `abandoned` 가 된 경우는 아래 「끊긴 worker 다시 띄우기」 의 표를 따른다.
`$WORKTREE` 는 처음 띄운 워크트리 경로다. `$AGENT`, `$MODEL`, `$EFFORT` 는 2단계에서 다시 고른 값이다.
행과 다른 조합을 직접 고르면 지시서의 `worker` 칸에 그 값을 적고 `outside` 에 후보 밖 이유를 적는다. `launch-worker` 가 선택 검사 뒤 이력의 워크트리에서 같은 Task 를 다시 띄운다.

```bash
orch worker launch --spec "$SPEC" --repo "$REPO" --task "$TASK_ID" --retry-of "$DISPATCH_ID" -- --agent "$AGENT" --model "$MODEL" --effort "$EFFORT"
```

## 이전 세션 이어받기

메인을 넘겨받은 뒤 `orch status` 에 `OLD-RUN-WORKER` 로 보이는 worker 는 옛 Run 에 보고한다. 쉬는 화면이 되면 `orch loop start --take-over` 로 다시 옮긴다. 현재 띄우기 기록에 지시서가 없으면 같은 브랜치와 워크트리의 이전 기록에서 찾는다. [메인 넘겨받기](requests.md#orch-loop-start-가-막을-때)를 참고한다.

코디네이터가 바뀌거나 계정을 전환한 뒤에는 `orch worker adopt` 로 기존 터미널을 먼저 확인한다. 기본 실행은 다른 Run 의 살아 있는 dispatch 를 제외한 목록을 내며 터미널에 입력하거나 닫지 않는다.

`$TERMINAL` 은 목록에서 고른 handle 이다. 저장소는 작업 폴더에서, `--apply` 의 Run 은 코디네이터 터미널에서 읽는다.

```bash
orch worker adopt
orch worker adopt --apply "$TERMINAL"
```

목록의 `SESSION <터미널> <화면 상태> <브랜치> specs=<지시서 후보>` 줄에서 지시서 후보를 확인한다(세션의 전체 기록은 `--full`). 후보가 없거나 여럿이면 `--spec` 으로 해당 브랜치의 지시서를 고른다. 사람의 셸과 작업·권한·초안 대기 화면은 자동으로 이어 붙이지 않는다. 원래 허락 범위와 막힌 결정을 먼저 확인한다.
기본 실행은 다시 띄울 worker 도 낸다. 명령은 안내만 하고 부르지 않는다.

- `LIMITED <터미널>`: 살아 있는 dispatch 인데 화면이 사용 한도 안내에서 멈췄다(문구는 `scripts/lib/worker/sessions.ts` 의 `LIMIT_LINE` 이 소유한다). heartbeat 는 계속 와 대기로는 알 수 없다. 아래 줄의 `orch worker relaunch` 로 다음 제공자에 넘긴다(아래 「다른 모델로 다시 띄우기」). 사용자가 이미 계정을 바꿨으면 `orch worker resume` 으로 앞 세션을 이어 가도 된다
- `RESTART`: Task 가 `ready` 인데 가장 최근 dispatch 가 `failed` 이고 그 터미널이 열려 있지 않다. 아래 줄의 `orch worker resume` 을 부른다

명령이 `ADOPT-MANUAL` 을 내면 CLI 에 재연결 기능이 없는 것이다. 출력된 임시 이어받기 지시서를 검토하고, 사용자가 교체를 고른 뒤 같은 워크트리에 새 worker 를 띄운다. `ADOPT-ERROR` 면 잔여 자원과 실패 단계를 확인하고 자동으로 다시 띄우지 않는다.

## 한도나 재부팅으로 멈춘 worker 이어 가기

재부팅으로 멈춘 worker 는 새 worker 를 띄우기 전에 같은 세션을 이어 간다. 사용 한도로 멈춘 worker 는 묻지 않고 아래 「다른 모델로 다시 띄우기」 로 넘기고, 사용자가 스스로 계정을 바꿨거나 한도가 풀렸을 때만 이 절을 쓴다.
`orch worker resume` 은 같은 워크트리에 새 터미널을 열고 앞 세션을 `claude --resume` / `codex resume` 으로 다시 열어 같은 Task 에 연결한다.
새 worker 는 앞 대화를 그대로 이어 가므로 재개 절을 쓰지 않는다. 지시서의 `worker` 칸도 바꾸지 않는다.

```bash
orch worker resume --dispatch "$DISPATCH_ID"
```

- 대상은 `orch worker adopt` 의 `LIMITED`, `RESTART` 줄과, 앞 실행이 정리한 뒤 실패해 `abandoned` 로 남은 그 Task 의 마지막 dispatch 다. 터미널이 열린 `failed`, `abandoned` dispatch 와 정상 작업 중인 worker 는 거부한다.
- 한도 때문에 계정 전환을 사용자에게 요청하지 않는다. 이미 바꾼 계정이면 Claude 는 `projects` 를 공유하는 프로필끼리면 계정을 바꿔도 이어지고, Codex 는 같은 계정에서만 이어진다([`agent-selection.md`](agent-selection.md) 「사용 한도에 걸렸을 때」).
- 명령은 세션을 찾은 뒤에야 옛 dispatch 를 abandon 하고 옛 터미널을 닫는다. 기록을 찾지 못하면 옛 worker 를 건드리지 않고 끝난다.
- 찾기와 에이전트 준비의 시한이 기본 100초이고, 그 뒤 같은 Task 에 연결하는 호출이 붙는다. 대개 2분 안에 끝나지만 넘길 수 있으니 Bash 도구의 `timeout` 을 300000 으로 주고 전경으로 부른다. 중간에 끊겨도 잠금이 같은 세션의 두 번째 실행을 막는다.
- 출력 줄과 단계별 종료 코드, `NEXT` 의 원본은 `scripts/worker/resume-worker.ts` 머리 주석이다. `RESUME-FAIL` 이 나면 같은 출력의 `NEXT` 를 따른다.
- `RESUME-FAIL link` 뒤에는 `NEXT` 의 `orch worker launch ... -- --terminal` 한 줄만 부르고 같은 명령을 다시 부르지 않는다. 남은 터미널에 이미 resume 한 에이전트가 붙어 있어, 같은 명령은 한 세션에 두 번째 프로세스를 띄우려다 잠금으로 거부된다.
- link 실패의 `NEXT` 는 선택 검사와 이력 기록을 받는 launch 명령이다. resume 내부의 연결 호출은 그대로다. 지시서 기록이 없어 `<지시서 경로>` 가 나오면 실제 경로로 채운다.
- resume 이 실패했거나 제공자를 바꿔야 하면 재개 절을 쓰고 아래 「다른 모델로 다시 띄우기」 의 `orch worker relaunch` 로 새 worker 를 띄운다.

## 다른 모델로 다시 띄우기

사용 한도로 멈춘 worker 를 같은 워크트리와 지시서로 다른 제공자나 모델에 넘길 때는 `orch worker relaunch` 를 쓴다. 사용자에게 먼저 묻지 않고, 띄운 뒤 결과만 알린다.

지시서의 `worker` 칸에 적은 조합에서 시작해 방금 걸린 제공자, 이 Run 에서 앞서 걸린 제공자, 한도가 바닥난 제공자를 건너뛰고 띄운다. 앞서 걸린 제공자는 `orch worker limit-clear <제공자>` 를 부르거나 24시간이 지나면 다시 후보가 된다. 지시서의 `worker` 칸은 고치지 않는다.

1. 아래 「끊긴 worker 다시 띄우기」 의 2, 3 처럼 남은 커밋과 변경을 보고 지시서에 재개 절을 쓴다
2. `orch worker relaunch --dispatch "$DISPATCH_ID"` 를 부른다. 조합을 직접 고를 때만 뒤에 `-- --agent "$AGENT" --model "$MODEL" --effort "$EFFORT"` 를 붙인다. 직접 고르면 걸린 제공자를 건너뛰지 않는다. 커밋 안 된 변경을 새 worker 가 이어받으면 `--dirty-ack <이유>` 를 준다. 살아 있는 worker 의 화면이 사용 한도 안내가 아니면 멈추므로, 일부러 바꾸는 것이면 `--working-ack <이유>` 를 준다
3. 조합을 직접 줬을 때 `RELAUNCH-FIX <지시서>:<줄 번호> <고칠 줄>` 이 나오면 고칠 줄이 가리키는 값을 고친다. 새 지시서는 프론트매터의 `worker.agent`, `worker.model`, `worker.effort` 를 고치고, 행의 후보가 아니면 `worker.outside` 에 이유를 적는다. 옛 지시서는 `worker 선택:` 줄을 그대로 고치고(행의 후보가 아니면 `후보 밖: <이유>` 도) 같은 명령을 다시 부른다

명령은 옛 dispatch 가 이 Run 이 띄운 것인지 확인하고 `orch worker launch` 의 띄우기 전 검사(spec-lint, 허락 줄, 프로필)를 미리 돌린 뒤 옛 dispatch 를 abandon 하고 옛 터미널을 닫고, Task 상태에 맞춰 `--retry-of` 를 붙여 같은 Task 를 띄운다. 그동안 cleanup 이 그 워크트리와 지시서를 지우지 않게 보존 표시를 둔다.
`USAGE-LIMIT` 과 함께 `RELAUNCH-REFUSED` 가 나오면 쓸 제공자가 없는 것이다. 이때만 풀리는 시각을 사용자에게 알린다.
`RELAUNCH-FAIL` 이 나면 출력의 `NEXT` 를 따른다. 대개 같은 명령이고, 이미 abandon 된 dispatch 를 받아 이어서 띄운다. 출력 줄과 종료 코드, 차례의 원본은 `scripts/worker/relaunch-worker.ts` 맨 위 설명이다.
`worker-release` 를 먼저 하지 않는다. release 뒤 cleanup 이 PR 없이 끝난 워크트리로 보고 워크트리와 지시서를 지운 일이 있다.

## 끊긴 worker 다시 띄우기

같은 제공자로 이어 갈 수 있으면 먼저 위 「한도나 재부팅으로 멈춘 worker 이어 가기」 의 `orch worker resume` 을 쓴다. 이 절은 resume 이 실패했거나 제공자를 바꿀 때다. 사용 한도로 모델만 바꾸면 위 「다른 모델로 다시 띄우기」 의 `orch worker relaunch` 가 아래 1, 4, 5 를 한 번에 한다.

기기가 재시작되어 worker 터미널이 사라지면 `worker-show` 가 `[abandoned] stage=terminal_missing` 으로 보인다.
상주 루프는 이때 WORKER-LOST 메시지를 Run 에 보낸다.
그 워크트리를 작업 폴더로 둔 부모 없는 프로세스(끊긴 에이전트가 남긴 테스트, dev 서버)가 있으면 메시지에 PID, 명령줄, `kill <pid>` 가 붙는다. 루프는 끄지 않는다. 다시 띄우기 전에 그 PID 로 끈다(`lib/cleanup/orphans.ts`).
같은 dispatch 는 다음 대기에서 다시 알리지 않으므로 이 줄을 받은 자리에서 처리한다.
다시 띄우지 않기로 했으면 task 를 `task-update --status failed --result cancelled` 로 취소해 기록을 남긴다.
`$DISPATCH_ID` 는 그 줄의 dispatch, `$TASK_ID` 는 `worker-show` 의 `dispatch.taskId`, `$WORKTREE` 는 처음 띄운 워크트리 경로다.
이 절도 `launch-worker` 를 거쳐 같은 Task 를 다시 띄운다. `$SPEC` 은 지시서 경로이고, `$REPO` 는 저장소 경로다. 모델을 바꾸면 지시서의 선택 줄부터 고친다.
이 절은 일하던 worker 가 끊긴 경우다. 충돌과 리뷰 반영은 `orch worker send --spec` 으로 그 PR 을 만든 worker 에게 먼저 맡긴다.

어느 상태에서 어느 명령을 쓰는지는 이 표가 소유한다. `--retry-of` 는 실패하거나 막힌 Task 의 가장 최근 settled dispatch 에만 받아들여진다.

| Task 상태 | dispatch 상태 | 쓰는 명령 |
| --- | --- | --- |
| `failed` 또는 `blocked` | 가장 최근 settled dispatch 가 `agent_readiness` 같은 시작 실패 | `orch worker launch --spec "$SPEC" --repo "$REPO" --task "$TASK_ID" --retry-of "$DISPATCH_ID"` (위 「시작 직후 실패」) |
| `ready` | `abandoned` (`terminal_missing`) | `--retry-of` 없이 `orch worker launch --spec "$SPEC" --repo "$REPO" --task "$TASK_ID"` |
| `ready` | 가장 최근 dispatch 가 `failed` (재부팅으로 터미널과 루프가 함께 사라졌다) | `--retry-of` 없이 `orch worker launch --spec "$SPEC" --repo "$REPO" --task "$TASK_ID"`. `adopt-sessions` 는 이 경우 `RESTART` 줄과 `orch worker resume` 을 낸다. 이 명령은 resume 이 실패했을 때 쓴다 |
| `dispatched` | 살아 있는 dispatch | 다시 띄우지 않는다. 같은 worker 에 `send-to-worker` 로 보낸다 |

사용자가 화면을 보고 기존 배정을 의도적으로 포기하고 다시 띄우기로 정한 경우에만 `worker-abandon --dispatch "$DISPATCH_ID"` 로 그 배정을 포기한다. Task 가 `ready` 인지 확인한 뒤 표의 ready 줄처럼 `--retry-of` 없이 `--task` 로 띄운다. abandon 은 에이전트가 끝났다는 증거가 아니므로 같은 워크트리에 새 worker 를 띄우기 전에 기존 에이전트가 실제로 멈췄는지도 확인한다.

Task 상태는 `orca orchestration task-list --run "$RUN_ID" --json` 으로 본다. 상태를 모르고 `--retry-of` 를 주면 `task_not_startable`(「--retry-of must name the latest settled Dispatch of a failed or blocked Task」)로 거절된다. 거절되면 표의 둘째 줄로 간다.

1. `worker-show --dispatch "$DISPATCH_ID"` 로 dispatch 상태를 보고, `task-list` 로 Task 상태를 본다
2. 워크트리에서 `git -C "$WORKTREE" log --oneline origin/"$BASE"..HEAD` 와 `git -C "$WORKTREE" status --short` 로 끝난 커밋과 작업 트리의 변경을 확인한다. 커밋 안 된 변경은 버리지 않고 그대로 둔다
3. 지시서에 「재개」 절을 더한다. 끝난 phase 와 그 커밋, 작업 트리에 남은 변경, 다음에 할 일을 적는다. 새 worker 는 앞 대화를 모르므로 이 절만 보고 이어 가야 한다.
   앞 worker 의 회신, 사용자 결정, 조사와 측정 결과는 내용을 이 절 본문에 옮겨 적고 임시 경로(`$TMPDIR`, `/tmp`, `/var/folders`, scratchpad)를 가리키지 않는다. 그 폴더의 파일은 PC 재시작이나 세션 종료 뒤 사라져 새 worker 가 막힌다. `spec-lint` 가 지시서의 그런 경로를 `임시` 경고로 알리고, 재개 절이면 안내를 덧붙인다
4. 표대로 띄운다. 워크트리는 이전 dispatch 이력에서 읽는다
5. 끊긴 dispatch 의 터미널을 닫는다. `worker-release` 를 먼저 부르고, `identity_unproven` 으로 닫지 않았을 때만 [`cleanup.md`](cleanup.md) 의 「worker 터미널을 닫는 기본 경로」 조건을 확인한 뒤 `orca terminal close` 를 쓴다

```bash
orch worker launch --spec "$SPEC" --repo "$REPO" --task "$TASK_ID" -- --agent "$AGENT" --model "$MODEL" --effort "$EFFORT"
orca orchestration worker-release --dispatch "$OLD_DISPATCH_ID"
```

`$OLD_DISPATCH_ID` 는 끊긴 dispatch 다. `terminal close` 로 넘어가면 `worker-show` 의 `worker.agentTerminalHandle` 이 새로 띄운 worker 의 터미널과 다른지 확인한 뒤 닫는다.

PR 없는 조사·정리 작업은 `orch worker launch --no-pr` 로 띄워 완료 근거 경고에서 제외한다. 재시도·resume·터미널 재사용도 이번 요청과 지시서로 다시 정한다. `--no-pr` 로만 제외했던 작업은 그 옵션을 다시 준다.
`review` 행이나 독립된 `머지하지 않는다` 지시도 같은 기록을 남긴다. 인용과 목록 표기의 구분은 `scripts/lib/spec/spec.ts` 의 `skipsPrReady` 설명이 소유한다.

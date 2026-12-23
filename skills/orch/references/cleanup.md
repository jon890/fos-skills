# 7. 머지와 정리

## worker 터미널을 닫는 기본 경로

**worker 터미널을 닫는 기본 경로는 `orca orchestration worker-release --dispatch <id>` 다.** 이 문서가 소유하고, 다른 문서는 가리키기만 한다.
끝난 worker 의 터미널 하나만 닫고 출력 보관본을 남긴다. 결과가 `retained` 이면 `worker-show --full` 의 `retainedReason` 으로 이유를 구분한다.
사용자가 Keep open(`worker-keep-open`, `--keep-open`)으로 남겼거나 넘겨받은 터미널은 닫지 않는다.
직접 닫는 것은 신원 미확인(`identity_unproven`)처럼 Orca 가 소유를 증명하지 못했고 사용자 보존이 아닌 터미널뿐이다.
그때만 아래를 모두 확인한 뒤 `orca terminal close --terminal <handle>` 로 닫는다.

- 띄움 기록: 이 세션의 `launch-worker` 가 띄운 dispatch 이고 `worker-show` 의 `agentTerminalHandle` 이 그 터미널이다.
- 화면: `orca terminal read` 로 읽어 에이전트가 일하는 중이 아니고 사용자가 쓰는 흔적이 없다.
- 프로세스: 그 터미널에서 도는 프로세스가 worker 의 claude, codex 가 아니고 빈 셸이다.

PR 이 머지될 때까지 같은 worker 가 이어 받아야 하면 자동 release(`worker_done` 약 2분 뒤)를 `--keep-open` 이나 `worker-keep-open` 으로 막는다. 머지 뒤 `worker-release` 가 풀고 닫는다.

## 머지

머지는 worker 에게 맡기지 않는다.
사용자가 머지까지 맡겼으면 코디네이터가 6단계 검증 뒤 머지한다. 맡기지 않았으면 6단계 검증 뒤 사용자에게 확인받고 머지한다. 확인 형식은 [`user-report.md`](user-report.md) 의 「결정 질문」 을 따른다.

**PR 머지는 `orch queue merge` 로 건다. 사용자가 말하지 않아도 마무리까지 함께 건다.** 옵션은 `orch queue merge --help` 가 알려 준다.
오래 걸리므로 Bash 도구의 `run_in_background` 로 건다. 셸의 `&` 나 `nohup` 은 쓰지 않는다.
PR 은 머지할 순서대로 주고, 뒤 PR 이 앞 PR 에 기대면 `--chain` 으로 묶는다.
큐 옵션과 저장소마다 다른 마무리 값은 `orch config set` 으로 설정의 `queue`, `finish` 절에 둔다. 명령은 `orch config --help` 의 안내대로 `.orch/hooks/` 에 둔다.

`queue.auto_merge` 를 켠 저장소에서는 상주 루프가 머지할 수 있는 PR 을 스스로 건다. 코디네이터는 루프가 걸지 않은 PR(지시서 밖, 큐가 멈춘 같은 HEAD, 보류를 푼 PR)만 건다.
`QUEUE-STUCK` 을 받으면 큐 로그와 PR 상태로 정말 멈췄는지 확인한 뒤에 알림의 `orch queue stop` 명령을 돌린다.

머지를 보류할 PR 은 Draft 로 둔다. 보류가 없으면 Ready 로 연다. 지시서에 `merge.draft` 가 있으면 Draft 로 연다.
**머지 큐가 끝나면 `orch queue conflicts --base <기준 브랜치>` 로 base 와 충돌하게 된 열린 PR 을 찾는다.**

`FINISH-FAIL` 이면 `<로그 폴더>/finish-<PR>.out` 에서 이유를 읽고 [`user-report.md`](user-report.md) 대로 사용자에게 알린다. worker 에게 「MERGED 됐다」 를 따로 보내지 않는다. 마무리가 알린다.

#### 마지막 PR 판정

업무의 마지막 PR 인지는 마무리가 스스로 판정한다. 조건은 `scripts/lib/pr/last-pr.ts` 머리 주석이 소유한다.
판정 규칙이 모르는 남은 일이 없다고 알 때만 `PR!` 를, 열린 PR 과 지시서는 없지만 뒤 작업이 남았으면 `PR~` 를 붙인다.
`REQUEST-OPEN` 줄이 나오면 결과를 확인한 뒤 안내의 명령으로 요청을 닫는다(도움말은 `orch request done <번호> --help`).

### 사용자가 반영하지 않기로 한 봇 지적

1. worker 는 지적 하나마다 `orch worker ask --decision` 으로 묻는다. 첫 줄은 `결정: PR_URL 봇 지적 FINDING 처리` 로 쓰고 `PR_URL` 에 전체 PR 주소, `FINDING` 에 스레드나 첫 댓글의 GitHub 노드 ID 를 넣는다. 선택지에 `- 반영하지 않음: <남는 영향>` 줄을 넣는다.
2. 사용자가 그 선택지를 고르면 코디네이터는 원래 질문에 `반영하지 않음` 을 회신한다. worker 는 해당 스레드에 이유를 회신하고 해결 처리한다.
3. 코디네이터는 `orch queue gate` 와 `orch queue merge` 에 같은 `--declined-bot PR번호:FINDING:RunID:질문ID` 를 준다. RunID 는 질문이 온 Run, 질문ID 는 그 질문 메시지 ID 다.

### 재리뷰 상한 뒤 코디네이터 확인

머지 전 검사가 `코디네이터 확인 필요` 와 댓글 명령을 내면, 댓글은 코디네이터만 단다. worker 는 `orch worker report --ready` 만 보낸다.
댓글을 달기 전에 마지막 영수증 커밋부터 지금 HEAD 까지의 diff 를 읽고 지적이 모두 반영됐는지 확인한다. `<까닭>` 에는 확인한 내용을 쓴다. 그 뒤 push 가 있으면 새 HEAD 로 다시 단다.
상한을 넘은 회차(`REVIEW-CAP-EXCEEDED`)는 댓글로 넘어가지 않고 `--review-cap-ack` 으로 사람이 판단한다.

### 실패를 허용하는 체크

**`--allow-fail` 은 필수가 아닌 체크가 코드와 무관한 이유로 실패했고, 그 체크가 하던 일을 다른 방법(독립 리뷰 같은 것)으로 끝냈을 때만 쓴다.**
**쓰기 전에 어떤 체크가 왜 실패했고 대신 어떤 검증을 끝냈는지 사용자에게 먼저 알린다**([`user-report.md`](user-report.md)).

### worker 가 로컬에서 고치는 중인 PR

`PR 에 없는 커밋` 이나 `커밋하지 않은 파일` 로 막히면 그 worker 가 push 하기를 기다린다. 변경이 없어지면 루프가 다시 건다.
버려도 되는 변경인지 worker 나 워크트리의 diff 로 확인했을 때만 `다음:` 줄의 `--allow-local PR번호:상태:이유` 로 넘긴다. 그 뒤 로컬 상태가 바뀌면 다시 막힌다.

### 머지 차례 전에 미리 최신화하기

`pipeline.refresh_slots` 를 켠 저장소는 상주 루프가 뒤처진 PR 을 머지 차례 전에 최신화한다. 코디네이터가 할 일은 없다.
판정은 `loop/steps/refresh.ts` 머리 주석이, 값을 고르는 법은 `orch config show --all pipeline.refresh_slots` 가 갖는다.

### 겹치지 않는 PR 은 최신화하지 않기

`--require-up-to-date` 는 저장소 오버레이가 켜라고 정한 저장소에서만 쓴다. `--up-to-date-when overlap` 은 겹칠 때만 base 를 합치게 줄인다.
겹침 판정은 `queue/overlap_units.ts` 머리 주석이 소유한다.

#### 언제 overlap 을 쓰는가

**공용 경로가 잘 정의된 모노레포에서만 쓴다.** 아래를 모두 확인할 수 있어야 한다.

- 컴파일 의존이 있는 모듈 쌍은 `--unit-group` 으로 묶었다. 의존이 사슬이면 사슬 전체가 한 묶음이다
- 모든 모듈에 영향을 주는 경로(공용 모듈, 루트 빌드 파일, 계약, CI 설정, 공용 테스트 설정, 마이그레이션)를 `--shared-paths` 에 빠짐없이 적었다
- PR 과 base 가 함께 바꿨을 때만 깨지는 경로는 `--shared-group` 으로 묶는다. base 에 push CI 가 없으면 `--shared-paths` 를 쓴다
- 머지 뒤 검사가 따로 있다

단위가 겹치지 않으면 합친 상태를 아무도 검사하지 않는다. 런타임 호출만 하는 모듈 쌍, 바뀐 API 를 새로 호출하는 PR, 같은 이름 공간의 자원(마이그레이션 번호, 빈 이름, 라우트, 번역 키), 코드가 읽는 파일까지 넣은 `--docs-glob` 은 놓친다.
놓치는 조합이 있으면 `verify_merged_when: code` 를 함께 둔다. 배포 워크플로가 없는 저장소에는 머지 뒤 base CI 를 보는 단계가 없다. 깨진 base 는 그 PR 을 되돌리는 PR 로 복구한다.

### 같은 파일을 고친 PR

체크는 PR HEAD 기준이라 같은 파일을 고친 base 와 합친 상태는 검사하지 않는다. 합친 사본을 검사하려면 `hooks/verify-merged.ts` 를, 멈추기만 하려면 `--stop-on-overlap` 을 쓴다.
핸들러에는 검증 명령만 둔다. 사본 생성, 충돌 검사, HEAD 대조와 머지는 큐가 한다. 검증 명령은 돌릴 테스트 파일이 실제로 있는지 확인해야 한다.
검사가 실패하면 그 PR 을 만든 worker 가 base 를 merge 해 고친다(`orch worker send --help`). rebase 와 force push 는 쓰지 않는다.

머지 전 명령(`PR:명령`, `hooks/before-merge.ts`)으로 DB 백업 스크립트를 돌릴 때, 그 스크립트는 실패를 0 이 아닌 코드로 알리고 비밀번호를 명령줄과 출력에 남기지 않는다.

### 배포 뒤 할 일

**마무리는 PR 본문의 `후속 검증` 줄로 막거나 배포 뒤 할 일을 만들지 않는다(사용자 결정 2026-11-24).** 기능 확인은 [기능 검증과 완료](feature-loop.md#기능-검증과-완료) 를 따른다.
`FOLLOWUP-READY` 를 받으면 배포된 환경에서 적힌 대로 확인하고 결과를 PR 이나 업무에 남긴 뒤 `orch followup done <PR> --note <결과>` 로 끝낸다. 확인이 실패하면 항목을 열어 두고 고칠 일을 새 worker 에게 맡긴다.

## 정리

**정리는 `orch cleanup sweep` 이 한다.** 머지 큐와 상주 루프가 스스로 부른다. 옵션은 `orch cleanup sweep --help` 처럼 동작마다 본다.
**머지나 완료를 확인하면 사용자 지시를 기다리지 않고 worker 의 워크트리, 로컬 브랜치, 터미널을 정리한다.** 다른 저장소에 맡긴 작업도 같다. 다른 세션이 띄운 것은 건드리지 않는다.
같은 워크트리에서 후속 작업을 하는 worker 가 있으면 끝날 때까지 남긴다.
worker 터미널은 `worker_done` 뒤에도 PR 이 머지되거나 닫힐 때까지 남긴다. 충돌과 리뷰 반영을 그 worker 가 이어 받는다.
진행 보드 항목은 마무리와 `board-sync` 가 done 으로 바꾸므로 직접 바꾸지 않는다([`board.md`](board.md)).

머지 큐가 부르는 정리의 인자는 설정 `queue.sweep_args` 에 두고, `--sweep-arg` 로도 준다(`orch queue merge --sweep-arg --kill-holders 101`).
**명령줄에 `--sweep-arg` 를 하나라도 주면 설정의 `queue.sweep_args` 를 통째로 쓰지 않는다.** 설정에 둔 `--specs-dir` 도 `--sweep-arg --specs-dir --sweep-arg "$SPECS_DIR"` 로 다시 준다.

**산출물은 묻지 않고 `orch cleanup handoff --apply` 로 옮긴다.** 휴지통 폴더라 되살릴 수 있다.
공통 지시서, 결정 기록, 인수인계 문서, 진행 중 작업의 문서는 남긴다.

| 대상 | 기본 보존 기한 | 바꿀 설정 |
| --- | --- | --- |
| `.orch/queue` 의 끝난 머지 큐 로그와 마무리 로그 | 1일 | `cleanup.queue_days` |
| `.orch/state` 의 끝난 일의 파일. 폴더별 기준은 `scripts/cleanup/steps/finished-state.ts` 머리 주석 | 3일 | `cleanup.state_days` |
| `.orch/state/gh/logs` | 1일 | `cleanup.gh_log_days` |
| `.orch/from-workers`, `.orch/data`, `.orch/specs` | `orch paths --help` | `cleanup.handoff_days`, `cleanup.specs_days` |

### 워크트리 지우기

**끝난 워크트리는 `orch cleanup sweep` 이나 `orch cleanup worktree` 로만 지운다.** `git worktree remove` 를 바로 쓰지 않는다.
squash 머지라 거부되면 PR 이 `MERGED` 인 것을 확인하고 `--merged-head` 를 준다. 사용자에게 묻지 않는다.
검증 하위 에이전트의 워크트리(`orch worktree verify-add`)는 `orch worktree verify-remove --name <이름>` 으로 지운다. 끊겨 남으면 sweep 이 6시간 뒤 지운다.
`orca worktree rm` 을 썼으면 디렉터리가 사라진 것을 `ls -d` 로 확인한 뒤 `git -C "$REPO" worktree prune` 을 돌린다. 응답 직후에는 아직 남아 있고, 로컬 브랜치는 함께 지워진다.

### 옛 handoff 폴더 옮기기

옛 `handoff/` 는 `--apply` 로 도는 정리가 옮긴다. 규칙은 `scripts/lib/cleanup/legacy-handoff.ts` 머리 주석이 소유한다.

### 다음 PR 은 새 worker 로 띄운다

계획이 PR 여럿이면 설계의 PR 나눔 표에 적힌 앞 PR 이 MERGED 인 것을 확인한 뒤 코디네이터가 뒤 PR 의 지시서를 쓴다. 앞 PR 칸이 빈 PR 끼리는 동시에 띄워도 된다. 지시서는 PR 하나만 맡기고 앞 PR 의 결과가 전제라면 그 내용을 적는다.
worktree 는 재사용하지 않고 새로 만든다. 앞 PR 의 워크트리와 로컬 브랜치는 위 정리가 지우고, `launch-worker --repo --name` 이 원격을 갱신한 뒤 `origin/<기준 브랜치>`(앞 PR 이 머지된 최신) 위에 새 브랜치로 워크트리를 만든다. 앞 worker 의 터미널은 이미 닫혔으므로 이어 쓰지 않는다. 브랜치 이름은 앞 PR 과 다르게 한다.
앞 PR 이 머지되지 않고 닫혔으면 뒤 지시서를 쓰지 않고 [`user-report.md`](user-report.md) 대로 사용자에게 알린다. 충돌과 리뷰 반영은 PR 을 만든 worker 가 이어 받으므로 이 규칙의 대상이 아니다.

**머지 직전과 지우기 직전에 `gh pr view --json state` 를 본다.** 머지는 `OPEN` 일 때만 하고, 브랜치와 워크트리는 `MERGED` 일 때만 지운다.
다른 세션이나 사용자가 같은 PR 을 먼저 머지하기도 한다.

```bash
gh pr view "$PR" --json state --jq .state
```

**`gh pr merge` 로 바로 머지하면 마무리가 빠진다.** 루프의 정리가 워크트리는 치우지만 배포 확인, 업무 완료, 보드 done 은 하지 않는다.
그 PR 에 마무리가 돈 표시가 없으면 정리가 `FINISH-MISSING` 을 내고 루프가 코디네이터를 깨운다. 알림의 `finish-pr` 명령으로 마무리를 돌린다.
**코디네이터가 직접 연 작은 고침 PR 도 `orch queue merge` 로 머지한다.** `gh pr checks` 를 셸 반복문으로 기다렸다가 머지하면, 횟수가 다 찼을 때 CI 가 진행 중인데도 머지된다. CI 는 머지 큐가 기다린다.
Claude 세션에서는 `hooks/block-direct-merge.ts` 가 이 저장소의 `gh pr merge` 를 막는다. 막는 범위는 그 파일 머리 주석이 소유한다.

### 다른 저장소에 맡긴 PR 을 직접 머지했을 때

그 저장소의 주 checkout 에 `.orch` 가 있으면 직접 머지하지 않고 `orch queue merge --repo "$OTHER_REPO" "$PR"` 로 건다. 아래는 `.orch` 가 없는 저장소의 절차다.
Claude 세션에서는 머지 명령을 변수 없이 `cd <경로> && gh pr merge ...` 나 `--repo <owner/repo>` 로 적는다. 대상 저장소를 알 수 없는 꼴은 훅이 막는다.
`orch queue merge` 의 마무리는 머지 큐를 건 저장소만 정리한다. 다른 저장소에 맡긴 PR 을 코디네이터가 `gh pr merge` 로 머지했으면 바로 이어서 정리한다.
값을 채운다: `$OTHER_REPO` 는 그 저장소의 주 checkout, `$RUN_ID` 는 worker 를 띄운 Run, `$PR` 은 PR 번호, `$WORKER_TERM` 은 그 worker 의 터미널 handle(`worker-show`), `$WORKTREE` 는 그 워크트리 경로다.
먼저 `orch cleanup sweep` 으로 정리한다. worker 를 띄운 Run 이 지금 코디네이터 터미널의 Run 과 다를 수 있어 `--run` 은 명시한다. 터미널 소유 확인, 끝난 dispatch 반납, 워크트리와 로컬, 원격 브랜치 삭제를 한 번에 한다.

```bash
orch cleanup sweep --repo "$OTHER_REPO" --run "$RUN_ID" --kill-holders --apply
```

스크립트가 건너뛴 것만 아래 묶음으로 직접 지운다. 묶음은 PR 이 `MERGED` 일 때만 돈다.
돌리기 전에 그 터미널이 이 세션이 띄운 worker 의 것인지 `worker-list` 의 `ownershipState` 로 본다. `owned` 가 아니면 `worker-release` 줄을 빼고 돌린다. `$DISPATCH_ID` 는 그 worker 의 dispatch 다.

```bash
if [ "$(cd "$OTHER_REPO" && gh pr view "$PR" --json state --jq .state)" = MERGED ]; then
  BRANCH=$(git -C "$WORKTREE" branch --show-current)
  PR_HEAD=$(cd "$OTHER_REPO" && gh pr view "$PR" --json headRefOid --jq .headRefOid)
  orca orchestration worker-release --dispatch "$DISPATCH_ID"
  orch cleanup worktree "$WORKTREE" --delete-branch --merged-head "$PR_HEAD" --wait 30
  if git -C "$OTHER_REPO" ls-remote --exit-code --heads origin "$BRANCH" >/dev/null; then
    git -C "$OTHER_REPO" push origin --delete "$BRANCH"
  fi
fi
```

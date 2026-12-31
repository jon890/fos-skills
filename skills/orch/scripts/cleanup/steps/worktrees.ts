// 머지 없이 CLOSED 가 된 PR 의 터미널 (--run 을 줬을 때만):
//     worker 터미널은 worker_done 뒤에도 그 PR 이 머지되거나 닫힐 때까지 남긴다. 충돌과 리뷰 반영을 같은 worker 가 이어 받는다.
//     PR 찾기로 찾은 PR 이 아래를 모두 채우면 그 dispatch 가 쓴 터미널을 닫고 dispatch 를 반납한다.
//       - state 가 CLOSED 다(MERGED 가 아니다)
//       - 내 PR 이다
//       - --run 으로 찾은 그 경로의 worker 가 하나 이상이고 모두 끝났다(lib/worker/worker-state.ts 의 isFinished)
//       - 터미널 소유 확인(lib/cleanup/ownership.ts)을 통과한다. 사용자 보유 터미널이면 `남김: 사용자 보유 터미널` 이다
//     닫는 터미널은 그 worker 행의 terminalHandle 과 agentTerminalHandle 가운데 그 경로에 살아 있는 것이다.
//     모든 Run 의 worker 를 읽지 못했으면 agentTerminalHandle 만 닫는다.
//     같은 경로의 다른 터미널과 다른 Run 의 worker 가 쥔 터미널은 닫지 않는다. --apply 가 없으면 `닫을 것: <터미널> (CLOSED #<PR>)` 만 낸다.
//       - 워크트리가 지우기 대상이 아니면 터미널을 닫고 dispatch 를 반납한 뒤 `남김 <경로>: <이유>` 를 낸다
//       - 지우기 대상(upstream 이 없고 cherry 가 0)이면 살아 있는 worker 와 살아 있는 터미널 판정에서 MERGED PR 과 같게 다루고,
//         터미널을 닫고 dispatch 를 반납한다. 워크트리는 아래 「바로 지우는 것」 대로 남긴다
//       - cherry 판정은 통과했는데 커밋 안 된 변경이나 원격에 없는 커밋으로 `건너뜀` 이 되면 터미널을 닫지 않고 dispatch 도 반납하지 않는다.
//         그 변경과 커밋은 그 터미널의 worker 가 만든 것일 수 있어, 워크트리와 함께 남겨 다음 실행이 다시 판정한다
//     --kill-holders 와 --merged-head 는 MERGED 일 때만이다. CLOSED PR 의 head 는 머지된 커밋이 아니다.
//     열린 PR 의 끝난 dispatch 터미널은 이 단계가 그대로 남긴다. 에이전트까지 끝난 빈 셸은 끝난 지 하루 뒤 ended-shells.ts 가 닫는다.
//
// 머지가 끝난 worktree 와 로컬 브랜치, 그 worker 터미널과 지시서를 찾아 정리한다.
//
// 머지마다 수동으로 정리하면 잊히고, 프로세스가 worktree 를 잡고 있어 그 자리에서 실패한 것은 다시 돌아보지 않는다.
// 이 명령은 상태로만 판정하므로 몇 번을 돌려도 같다. 건너뛴 항목은 다음 실행에서 다시 판정된다.
// 사용자가 말하지 않아도 깨어날 때마다 돈다. 코디네이터가 끝난 항목을 직접 지우지 않는다.
//
// 일하는 중 (--run 을 줬을 때, 워크트리마다 맨 처음):
//     이 Run 의 worker 행이 없는 경로는 띄우기 기록이 있는 브랜치 워크트리만 다시 본다. 모든 Run 에서 경로나 기록의
//     dispatch 를 쓰는 worker 를 확인하고, PR 이 MERGED 이거나 origin/<기준> 에 들어간 브랜치만 대상으로 삼는다.
//     변경, 터미널, 프로세스, 실행 중인 Docker 컨테이너가 있거나 조회에 실패하면 남긴다. 프로세스를 끄지 않는다.
//     Docker 실행 파일이 없거나 데몬이 꺼져 컨테이너 목록을 읽지 못하면 compose 파일이 있는 워크트리만 남긴다.
//     compose 파일이 있는지도 읽지 못하면 남긴다. 없으면 Docker 를 쓰지 않는 컴퓨터에서도 정리하게 컨테이너가 없다고 본다.
//     띄우기 기록이 없어 남긴 경로도 머지 PR 에 마무리 표시가 없으면 FINISH-MISSING 을 낸다.
//     worker 상태는 lib/worker/worker-state.ts 의 판정이 정한다. 그 경로의 이 Run worker 행 가운데 살아 있는 dispatch 가 있으면
//     터미널 소유 확인과 PR 조회(gh) 앞에서 건너뛴다. 워크트리가 많을 때 그 조회가 루프의 제한 시간을 다 썼다.
//     판정이 working 이면 `건너뜀 <경로>: 살아 있는 worker <dispatch>. 근거: <이유>`, taken_over 면
//     `남김: 사용자 보유 터미널 (<경로>). 근거: <이유>` 다. user_takeover 로 표시된 행만 그 터미널 화면을 읽는다.
//     화면이 에이전트 작업 중이면 working 이다. 새 세션에서 띄운 worker 를 Orca 가 user_takeover 로 적는다
//
// 다시 띄우는 중 (--run 이면 그 Run 의 워크트리인지 본 바로 뒤, 아니면 워크트리마다 가장 먼저):
//     `orch worker relaunch` 가 그 워크트리에 남긴 보존 표시(lib/launch/relaunch-hold.ts)가 24시간 안이면 아무것도 하지 않고
//     `남김 <경로>: 다시 띄우는 중(옛 dispatch <id>, <시각> 부터). …` 를 낸다. 터미널 닫기와 dispatch 반납도 하지 않는다.
//     옛 dispatch 를 abandon 한 뒤 새 dispatch 가 뜨기 전에는 dispatch 가 모두 끝나 보여, 이 정리가
//     워크트리와 지시서를 지웠다(2026-11-19). 새 dispatch 가 뜨면 표시가 지워지고 「일하는 중」 이 지킨다
//
// 바로 지우는 것 (스펙 docs/features/orch/orphan-cleanup/spec.md):
//     아래 「정리 대상」 가운데 유예 없이 지우는 것은 PR 이 MERGED 이고 worker 행이나 띄우기 기록이 있는 워크트리와 --remove-kept 로 지목한 것뿐이다.
//     조건이 차서 남김 표시를 푼 워크트리(keep-marks.ts)는 풀고 하루가 지나기 전에는 --remove-kept 로 지목한 것만 지운다. 리뷰와 검증 워크트리도 같다.
//     나머지는 끝난 worker 의 터미널을 닫고 dispatch 를 반납한 뒤 남기고, 주인 없는 것의 판정(orphans.ts)이 유예 뒤 지운다.
//     지시서도 그대로 두어 `cleanup.specs_days` 의 기한을 따른다
//     읽지 못한 띄우기 기록이 하나라도 있으면(lib/cleanup/owner-records.ts) 살아 있는 worker 가 있는지 몰라 지우지 않는다. --remove-kept 로 지목한 것, 리뷰와 검증 워크트리, 남은 폴더도 같다.
//
// 정리 대상 (브랜치마다):
//     - 그 브랜치의 PR 이 MERGED 다
//     - PR 이 없거나 MERGED 가 아니면, upstream 이 gone 이고 모든 변경이 기준에 있다. `git cherry` 로 거른 뒤 다시 얹은 커밋의 트리까지 확인한다
//     - 머지 없이 CLOSED 가 된 PR 의 터미널(파일 맨 위 설명의 「머지 없이 CLOSED 가 된 PR 의 터미널」). 워크트리는 위 판정을 따른다
//     - PR 없이 끝난 워크트리(아래 「PR 없이 끝난 워크트리」)
//
// 코디네이터가 띄운 터미널 (--run 을 줬을 때만):
//     `launch-worker.ts` 가 띄운 worker 는 dispatch 마다 기록이 남는다(lib/launch/launched.ts). Orca 는 끝난 worker 의 터미널에 입력이 들어가면
//     `user_owned` 로 적어, 코디네이터가 띄웠고 사람이 넘겨받은 적 없는 터미널도 「사용자 보유 터미널」 로 보였다.
//     아래가 모두 참인 터미널은 소유 확인에서 뺀다. 그다음 PR 상태, 남은 커밋, 변경으로 정리를 판단한다.
//       - --run 으로 찾은 그 경로의 worker 행의 dispatchId 에 기록이 있다
//       - 기록한 워크트리가 이 경로이고, 기록한 터미널이 있으면 그 행이 가리키는 터미널이다
//       - 그 행의 dispatchStatus 가 completed, failed, canceled 다
//       - 같은 터미널을 끝나지 않은 dispatch 가 이어 쓰지 않는다
//     기록이 없는 터미널(사람이 연 것, 기록 도입 전에 띄운 것)은 예전처럼 「남김: 사용자 보유 터미널」 이다.
//     터미널을 닫는 시점은 그대로 PR 이 MERGED 일 때(아래 PR 없는 경우는 따로)이고, 워크트리를 지우면 그 dispatch 의 기록도 지운다.
//
// PR 없이 끝난 워크트리 (--run 을 줬을 때만):
//     측정처럼 PR 을 만들지 않는 지시서는 PR 이 없고 upstream 이 남아 있어 위 정리 대상 판정을 통과하지 못했다.
//     PR 이 「없음」 이면(조회 실패는 아니다. 이름만 같은 PR 은 없음과 같다) 아래가 모두 참일 때 정리 대상이다.
//       - lib/worker/worker-state.ts 의 판정이 done 이다. 그 경로의 worker 행이 하나 이상이고 모두 끝났으며(completed, failed, canceled, 반납),
//         브랜치에 origin/<기준> 보다 앞선 커밋이 없다. 살아 있는 터미널의 화면을 읽어 넘겨받은 터미널이나 작업 중인 화면이 있으면 아니다
//       - 커밋 안 된 변경이 없다. 상태를 읽지 못하면 변경이 있다고 하지 않고 그 이유를 낸다
//       - 브랜치가 쓰는 원격 브랜치(upstream, `branch.<b>.merge`, 로컬 이름)가 있으면 그것도 앞선 커밋이 없다
//     하나라도 아니면 남기고 `남김 <경로>: PR 없음, upstream 이 남아 있다. 치우지 않는 이유: <이유>` 를 낸다.
//     모두 참이면 worker 행이 가리키는 터미널을 닫고 dispatch 를 반납한 뒤, 워크트리는 위 「바로 지우는 것」 대로 남긴다
//
// 남기는 워크트리(정리 대상이어도 지우지 않는다. 스펙 docs/features/orch/cleanup-keep-lost/spec.md):
//     세션 기준 폴더  이 세션의 기준 폴더이거나 그 폴더를 품은 워크트리는 종류와 상관없이 맨 앞에서 남긴다.
//                  상주 루프는 보지 않는다. 이유는 lib/cleanup/ownership.ts 의 sessionBase 가 적는다
//     끊긴 worker  모든 Run 의 그 경로 worker 행(삭제 직전 소유 확인과 같은 행) 가운데 가장 최근 dispatch 가
//                  lib/worker/worker-state.ts 의 heldDispatch 다. 재부팅이나 Orca 재시작으로 끊긴 것, 에이전트 프로세스가 끝난 것(process_exited.
//                  PR 이 MERGED 면 빼고)(lost)과 끊김인지 모르는 failed(unknown)다.
//                  PR 이 MERGED 여도 워크트리, 터미널, 지시서를 지우지 않고 dispatch 도 반납하지 않는다. dry-run 에서도 지울 것으로 내지 않는다.
//                  줄은 `남김 <경로>: 끊긴 worker <dispatch>, 다시 띄우거나 직접 정리한다` 다(unknown 은 「끊김인지 확인하지 못한 failed dispatch」).
//                  `orch worker resume` 이나 새 dispatch 가 뜨면 가장 최근 행이 그것이라 다시 보통 규칙을 따른다.
//                  오류로 끝난 failed(heldDispatch 가 null)는 지금처럼 끝난 것으로 보고 정리한다
//     PR 본문의 기능 완료 근거 글로는 남기지 않는다(사용자 결정 2026-11-24)
//     --remove-kept <경로> 로 준 워크트리는 위 규칙을 넘어 정리한다. 지시서도 함께 지운다.
//     커밋 안 된 변경, 원격에 없는 커밋, 살아 있는 worker, 터미널 소유 확인은 그대로 막는다.
//     오래 남은 끊긴 worker 워크트리는 orch doctor 의 KEPT-LOST 가 알린다.
//     브랜치가 없는 워크트리(리뷰, 검증, 저장소 밖 detached)도 그 경로의 worker 행으로 같게 남긴다. 예전에는 다시 만들기 쉽다고 보지 않아
//     끊긴 검증 worker 의 워크트리를 다시 띄우기 전에 지웠다(2026-12-06 테스트 감사)
//
// 건너뜀 (이유를 낸다):
//     - 커밋 안 된 변경이 있다
//     - 주 checkout 에 같은 내용이 없는 설정 파일(`.env` 류, `*.local.*`)이 있다(remove-worktree.ts 파일 맨 위 설명의 「무시된 설정 파일」)
//     - 원격에도 머지된 PR HEAD 에도 없는 커밋이 있다. 이 워크트리에만 있는 ref(lib/cleanup/worktree-refs.ts)와 브랜치 밖에서 만든 커밋(side-commits.ts)도 본다
//     - 안에 다른 git 저장소가 있다(lib/cleanup/nested-repos.ts)
//     - 진행 중인 rebase, git am, merge, cherry-pick, revert, bisect 가 있다(remove-worktree.ts 파일 맨 위 설명의 「진행 중인 rebase」)
//     - 안에 다른 워크트리가 있다. git 이 무시하는 폴더에 있으면 `git worktree remove` 가 막지 않고 함께 지운다.
//       터미널을 닫기 전에 보고, 기다리는 사이 생길 수 있어 지우기 바로 앞에서 다시 본다.
//       --kill-holders 이고 닫을 터미널이 없으면 바깥 폴더를 쥔 프로세스를 먼저 끈 뒤 남긴다
//     - 살아 있는 worker 가 그 worktree 를 맡고 있다(위 「일하는 중」).
//       PR 이 MERGED 가 아닌 브랜치(cherry 판정)는 Dispatch 상태와 상관없이 그 worker 의 터미널이
//       `orca terminal list` 에 살아 있어도 살아 있다고 본다.
//       Dispatch 가 succeeded 여도 같은 터미널에서 후속 일을 하는 worker 가 있고,
//       그 브랜치가 막 만든 상태(base 와 같고 커밋 0)면 머지 판정을 통과해 일하는 worker 를 지우게 된다.
//       PR 이 MERGED 인 브랜치는 workerState 가 working, ready 가 아니면 남은 터미널만으로 건너뛰지 않는다.
//       worker 의 Claude 세션 터미널은 일이 끝나도 목록에 남기 때문이다. 그 터미널은 아래에서 닫는다
//     - --run 을 줬고, 그 경로에 다른 Run 의 worker 터미널이 있다(worktrees.ts 파일 맨 위 설명의 「다른 Run」)
//     - 링크를 거친 경로처럼 워크트리와 다른 표기의 경로로 열린 터미널이 있고, 그 경로의 worker 행이 그 터미널을 가리키지 않는다.
//       사용자가 연 것일 수 있어 PR 이 MERGED 여도 닫지 않는다. 터미널의 경로는 모두 실제 경로로 바꿔 비교한다
//     - 터미널을 닫은 뒤에도 그 경로를 작업 디렉터리로 쓰는 프로세스가 있다. 다음 실행에서 다시 시도한다.
//       OMC session-end hook worker 는 세지 않는다. 스스로 끝나므로 `remove-worktree.ts` 가 끝날 때까지 기다린다
//       단, PR 이 MERGED 이고 남은 프로세스가 전부 자식 없는 로그인 셸(Orca 가 worker 를 반납한 뒤 띄운 빈 셸)이고
//       그 경로에 Orca 터미널이 있으면, 그 터미널을 `orca terminal close` 로 닫고 한 번 더 기다린다
//     - 그 경로를 쓰는 프로세스를 조회하지 못했다. 줄은 `남김 <경로>: <이유>` 다. 리뷰, 검증, detached 워크트리와 남은 폴더도 같다
//     - before-cleanup 핸들러가 거부하거나 실패하거나 시간을 넘겼다(아래 「이벤트」)
//
// 리뷰 워크트리 (워크트리마다. 「건너뜀」 를 지난 detached 워크트리):
//     launch-worker 는 리뷰 워크트리를 `review/pr-<N>` 브랜치로 만든 뒤 PR head 를 detached 로 꺼낸다. 브랜치가 없어 위 판정에 걸리지 않는다.
//     그것을 만든 브랜치(lib/review/review.ts 의 originBranch)가 리뷰 브랜치이거나, 그 경로의 띄우기 기록(lib/launch/launched.ts) 지시서가 리뷰 지시서면
//     리뷰 워크트리다. 아래가 모두 참이면 저장소 안팎과 상관없이 `git worktree remove` 로 지운다. PR 상태는 보지 않는다.
//       - --run 과 상관없이 모든 Run 의 worker 행 가운데 그 실경로를 쓰는 살아 있는 dispatch 가 없다. 다른 PR 의 리뷰나 일반 작업이
//         그 경로를 이어 쓸 수 있고, 터미널 없는 구조화 worker 는 터미널 목록으로 보이지 않는다. 목록을 읽지 못하면 남긴다
//       - 모든 Run 의 살아 있는 dispatch 지시서 가운데 같은 번호의 리뷰 지시서가 없다. 목록을 읽지 못하면 남긴다
//       - 커밋 안 된 변경과 주 checkout 에 없는 설정 파일, 진행 중인 rebase, git am, merge, cherry-pick, revert, bisect, 안쪽의 다른 워크트리가 없다(위 「건너뜀」 과 같다)
//       - 그 경로를 작업 디렉터리로 쓰는 프로세스가 없고, 그 경로에 Orca 터미널이 없다
//       - 그 경로의 가장 최근 dispatch 가 끊기지 않았다(「남기는 워크트리」 의 끊긴 worker. 검증 워크트리도 같다)
//       - HEAD 가 원격 추적 브랜치나 그 PR 의 head 에 들어 있다. 리뷰하며 만든 커밋은 브랜치가 없어 지우면 사라진다.
//         PR head(`refs/pull/<N>/head`)는 원격 추적 브랜치가 아니라 따로 받아 본다. PR 을 읽지 못하면 남긴다
//     출력은 `리뷰 워크트리를 지울 것 <경로> (#<N>)`, `리뷰 워크트리 삭제 <경로> (#<N>)`, `건너뜀 리뷰 워크트리 <경로> (#<N>): <이유>` 다.
//     지운 뒤 reviews.ts 파일 맨 위 설명의 「리뷰 흔적」 이 그것을 만든 `review/pr-<N>` 브랜치를 PR 이 닫혔으면 지운다.
//
// 검증 워크트리:
//     PR 전 검증 worker(lib/review/review.ts 의 「PR 전 검증」)는 구현 브랜치의 커밋을 detached 로 읽는다. PR 이 없고 브랜치도 없어 위 판정에 걸리지 않았다(2026-12-02 넷이 남음).
//     그 경로의 띄우기 기록(lib/launch/launched.ts) 지시서가 PR 전 검증 지시서면 검증 워크트리다. 리뷰 워크트리와 같은 조건에 아래를 더해 저장소 안팎과 상관없이 지운다.
//       - 살아 있는 dispatch 가운데 같은 지시서를 쓰는 것이 없다(리뷰의 「같은 번호의 리뷰 지시서」 대신)
//       - HEAD 가 원격 추적 브랜치 어딘가에 들어 있다. 검증 worker 가 커밋을 남겼으면 지우지 않는다
//     지운 뒤 그것을 만든 브랜치(originBranch, `verify/<이름>`)가 보호 브랜치가 아니고 upstream 과 원격에 없는 커밋이 없으면 지운다(lib/review/review.ts 의 verifyOriginKept). 확인한 뒤 끝 커밋이 바뀌었으면 남긴다(lib/cleanup/delete-branch.ts).
//     출력은 `검증 워크트리를 지울 것 <경로> (<지시서 이름>)`, `검증 워크트리 삭제 …`, `건너뜀 검증 워크트리 <경로> (<지시서 이름>): <이유>`,
//     `검증 브랜치 삭제 <브랜치>`, `검증 브랜치 남김 <브랜치>: <이유>` 다.
//
// 기록한 검증 워크트리(워크트리마다. 브랜치가 없을 때 「일하는 중」 앞에서, --run 과 상관없이):
//     검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리는 lib/cleanup/verify-records.ts 의 기록이 있다.
//     하위 에이전트는 worker 가 아니라 worker 행이 없어, --run 의 「이 Run 의 워크트리가 아니다」 앞에서 본다.
//     아래가 모두 참이면 `git worktree remove --force` 로 지우고 기록도 지운다(스펙 docs/features/repo/verify-worktree/spec.md 의 DECISION1).
//       - 아래 가운데 하나다. 시각은 기록의 at 과 HEAD 를 마지막으로 옮긴 시각(그 워크트리의 HEAD reflog) 가운데 늦은 쪽부터 잰다.
//         오래된 워크트리를 새 커밋으로 옮겨 재검증하는 중일 수 있다. reflog 를 읽지 못하면 남긴다
//           VERIFY_TTL_MS(6시간)가 지났다
//           지금 HEAD 커밋의 검증 결과(lib/verification/store.ts 의 result 사건. 통과와 실패 모두)가 그 뒤에 적혔다.
//           지금보다 늦은 시각의 결과는 보지 않고, 그 브랜치에 대기나 진행 중인 검증이 있으면 쓰지 않는다.
//           HEAD 가 다른 검증 워크트리나 detached 워크트리와 겹친 적이 있으면 어느 쪽의 결과인지 몰라 쓰지 않는다. 상대가 먼저 지워져도 알 수 있게
//           정리를 시작할 때 겹친 것을 생성 기록에 적고(noteOverlaps), 적지 못하면 이번 정리는 검증 워크트리와 그 기록을 지우지 않는다. 검증 기록을 읽지 못하면 결과가 없는 것으로 본다
//           지금 HEAD 가 origin/<기준> 에 들어갔고 VERIFY_MERGED_MS(1시간)가 지났다.
//           기준 브랜치의 커밋을 비교하려고 방금 만든 워크트리를 지우지 않으려는 시간이다
//       - 그 경로나 하위 폴더를 작업 디렉터리로 쓰는 프로세스가 없고, 지우기 직전에 읽은 목록에 그 경로의 Orca 터미널이 없다.
//         터미널이 모두 닫아도 되는 빈 셸이면 나머지 조건을 다 본 뒤 닫고 처음부터 다시 본다. Orca 가 다시 연 셸 때문에 계속 쌓이지 않게 하려는 것이다.
//         닫기 직전에 터미널과 프로세스를 다시 읽는다. 다른 것을 조회하는 사이 그 셸에서 명령을 시작했거나 터미널이 더 열렸으면 남긴다.
//         끝난 것이 확인된 터미널은 열린 것으로 세지 않는다(lib/cleanup/idle-shells.ts 의 terminalExited).
//         닫아도 되는지는 주인 없는 워크트리의 정리(orphan-collect.ts 의 terminalCheck)와 같게 본다: idleShellVerdict 를 통과하고, Orca 가 띄운 셸이고,
//         마지막 출력이 1시간보다 오래됐고, 살아 있는 dispatch 나 사용자가 가진 터미널이 아니다. 다른 표기의 경로로 열린 터미널은 닫지 않는다
//       - HEAD 가 기록한 커밋 그대로이거나, 옮겨졌어도 원격 추적 브랜치에 있다. 원격에 없으면 그 커밋을 잃을 수 있어
//         `orch worktree verify-remove` 처럼 남긴다
//       - HEAD reflog 에 나온 커밋이 모두 로컬 브랜치나 원격 추적 브랜치에 있다. 워크트리에서 커밋하고 다른 커밋으로 옮겼으면
//         reflog 만 그 커밋을 가리키고, 워크트리와 함께 사라진다. 처음 만든 커밋은 보지 않는다
//       - 안쪽에 다른 워크트리가 없다
//       - git 이 추적하는 파일에 변경이 없고, 멈춘 rebase, git am, merge, cherry-pick, revert, bisect 가 없다.
//         변경을 읽지 못하면 그 이유를 내고 남긴다. 만든 지 얼마나 됐든, 셸이 있든 없든 지우기 직전에 본다. 셸이 있으면 닫기 전에도 본다.
//         그 사이 HEAD 를 옮겼으면 다음 실행에서 다시 본다
//     같은 경로에 이 정리가 읽은 worker 행이나 띄우기 기록이 있으면 낡은 기록으로 보고 보통 판정을 따른다.
//     그 밖의 커밋 안 된 변경, 추적하지 않는 파일, 무시된 설정 파일은 막지 않는다. 검증은 의존성 설치와 빌드 산출물을 남기는 것이 보통이고 코드를 고치지 않는다.
//     출력은 `검증 워크트리를 지울 것 <경로> (기록 <이름>)`, `검증 워크트리 삭제 …`, `남김 검증 워크트리 <경로> (기록 <이름>): <이유>` 다.
//     워크트리가 사라진 기록은 저장소의 워크트리를 다 본 뒤 지운다. 지우다 끊겨 등록과 `.git` 없이 폴더만 남은 것도 사라진 것이고,
//     그 폴더는 아래 「워크트리 자리에 남은 폴더」 가 본다. 줄은 `검증 워크트리 기록 정리 <이름>: 워크트리가 없다` 다
//     (dry-run 은 `검증 워크트리 기록을 지울 것 <이름>`). Run 범위로 좁힌 정리(guardWorktrees)에서는 하지 않는다.
//
// 워크트리 자리에 남은 폴더(저장소의 워크트리를 다 본 뒤, 검증 워크트리 기록 정리 다음):
//     워크트리를 지운 뒤 Gradle daemon 이나 테스트가 같은 자리에 다시 써서, git 워크트리도 검증 기록도 아닌 폴더가
//     `<주 checkout>/worktrees/<주 checkout 폴더 이름>/` 아래 남는다(2026-12-04 fos-assistant verify-login-tab, backend/.gradle 만 든 폴더).
//     그 아래 폴더마다 아래가 모두 참이면 대상이다. 하나라도 아니면 아무 줄도 내지 않는다.
//       - 지금 `git worktree list` 의 경로가 아니고, 그 안에 등록된 워크트리도 없다. 시작할 때 읽은 목록이 아니라 새로 읽는다
//       - 폴더 바로 아래 `.git` 이 없다(만드는 중인 워크트리)
//       - 검증 워크트리 기록(lib/cleanup/verify-records.ts)의 경로가 아니다
//     아래 가운데 하나라도 걸리면 `남김 <경로>: 워크트리 자리에 남은 폴더다. <이유>` 로 알리고 남긴다.
//       - 모든 Run 의 worker 행(args.allWorkers) 가운데 그 경로를 쓰는 살아 있는 dispatch 가 있다. 읽지 못하면 남긴다
//       - 그 경로의 띄우기 대기(lib/launch/launch-queue.ts)가 있다
//       - 그 경로의 띄우기 기록 지시서를 살아 있는 dispatch 가 쓴다. 지시서 목록을 읽지 못했거나 지시서 없는 기록이면 남긴다
//       - 그 경로나 하위 폴더를 작업 디렉터리로 쓰는 프로세스가 있거나, 그 경로에 Orca 터미널이 있다
//       - 빌드 산출물(.gradle, build, node_modules 폴더) 밖의 파일이 있다. `.DS_Store` 는 세지 않는다
//     걸리지 않으면 --trash 의 `worktree-residue/` 아래로 옮긴다(dry-run 은 옮길 것만 낸다). 바로 지우지 않는 것은 잘못 옮겨도 되살리게 하려는 것이다.
//     출력은 `남은 폴더를 휴지통으로 옮길 것 <경로>`, `남은 폴더 옮김 <경로> -> <휴지통 경로>`, `남은 폴더 옮기기 실패 <경로>: <오류>` 다.
//     Run 범위로 좁힌 정리(guardWorktrees)에서는 하지 않는다.
//
// 임시 워크트리:
//     브랜치 없는 워크트리에서 리뷰와 검증 워크트리를 뺀 나머지다. 기록 없는 옛 `verify-` 워크트리도 든다.
//     이 단계는 저장소 안팎과 상관없이 지우지 않는다. `--orphans` 의 판정(orphan-collect.ts)이 지울 예정으로 적거나 알린다.
//     출력은 `건너뜀 <경로>: 브랜치가 없다(detached)` 이고, `orch worktree temp-add` 의 표식이 있는 것은 리뷰, 검증 워크트리보다 먼저 보고 `남김 <경로>: <이유>` 를 낸다.
//     임시 워크트리에서 브랜치를 꺼냈으면 보통의 브랜치 워크트리로 본다. 다만 생성 기록의 PR 이나 dispatch 가 끝나지 않았거나 확인하지 못했으면 남긴다.
//     폴더가 이미 없는 등록은 `git worktree prune` 으로 먼저 지운다(dry-run 은 `-n` 으로 무엇을 지울지만 낸다).
//     생성 기록(lib/cleanup/temp-records.ts)은 저장소의 워크트리를 다 본 뒤, 같은 표식을 가진 워크트리가 없으면 지우고 경로가 달라졌으면 고친다.
//     줄은 `임시 워크트리 기록 정리 <이름>: 워크트리가 없다` 다(dry-run 은 `임시 워크트리 기록을 지울 것 <이름>`). Run 범위로 좁힌 정리(guardWorktrees)에서는 하지 않는다.
//
// 넘겨받은 터미널 (--close-own-taken-over 와 --run):
//     worker 가 끝나 claude 가 빠진 뒤 그 터미널에 입력이 들어가면 Orca 가 `user_owned` / `user_takeover` 로 기록한다.
//     사용자가 의도해 넘겨받은 것과 이 자동 기록은 Orca 의 필드로 구분할 수 없어, 기본은 남긴다.
//     코디네이터가 그 워크트리가 자기 worker 것임을 알고 옵션을 켰을 때만, 아래가 모두 참인 터미널을 소유 확인에서 뺀다.
//       - --run 으로 찾은 dispatch 이고 `dispatchStatus` 가 completed 다(workerState 는 succeeded)
//       - 그 터미널의 `ownershipState` 가 user_owned, `retainedReason` 이 user_takeover 다
//       - `orca terminal list` 의 그 터미널에 `agentIdentity` 가 없다
//       - 그 경로를 쓰는 프로세스가 모두 자식 없는 로그인 셸이다
//     하나라도 아니면 예전처럼 「남김: 사용자 보유 터미널」 이다. 닫는 시점은 PR 이 MERGED 일 때뿐이다.
//
// 이어 쓴 터미널 (--run):
//     orch worker resume 과 launch-worker --terminal 은 직접 연 터미널을 worker-start --terminal 로 잇는다. Orca 는 그 터미널을
//     `ownershipState` external, `retainedReason` external_terminal 로 적어 소유 확인이 「터미널 소유 상태 조회 실패」 로 남겼다(2026-11-20 실측).
//     끝난 dispatch 이고 그 dispatch 의 띄우기 기록(lib/launch/launched.ts)이 이 경로와 바로 그 터미널을 적었으면 소유 확인에서 뺀다. 닫는 시점은 위와 같다.
//     external 인지는 삭제 직전에 새로 읽은 worker 행으로 본다. 스냅샷 뒤에 사용자가 넘겨받았으면 그 상태로 막는다.
//     기록이 없거나 다른 터미널을 적었거나 터미널이 비어 있으면 예전처럼 남긴다.
//
// 다른 Run (--run 을 줬을 때):
//     터미널은 경로로 찾으므로, 같은 저장소에서 다른 코디네이터(Codex run 같은 것)가 띄운 worker 터미널도 걸린다.
//     모든 Run 의 worker 행(lib/cleanup/ownership.ts 의 allWorkers)에서 terminalState 가 active 인 행을 골라
//     --run 과 다른 Run 의 worker 가 쥔 터미널이 그 경로에 있으면 그 경로를 통째로 건너뛴다. 그 Run 의 코디네이터가 정리한다.
//     호출 터미널의 바인딩과 관계없이 `run-list` 를 따라 Run 마다 `worker-list --run` 으로 읽어 합친다.
//     터미널 소유 확인과 같은 행을 정리 실행 내내 쓴다. 삭제 직전에는 해당 경로와 새로 갱신된 Run 만 다시 읽는다.
//     그 조회가 실패하면 빈 셸만 있어도 터미널을 닫지 않고 그 경로를 남긴다. 누구의 터미널인지 모른다.
//
// 실행 순서 (worktree 마다):
//     그 경로의 Orca 터미널 close(PR 이 MERGED 이거나 PR 없이 끝난 워크트리일 때만. 머지 없이 CLOSED 가 된 내 PR 이면 그 dispatch 의 터미널만), 끝난 Dispatch release, `remove-worktree.ts --delete-branch --merged-head`,
//     지시서와 PR 본문 파일을 휴지통으로 옮기기.
//     원격 브랜치 삭제(이미 없으면 통과)는 워크트리를 모두 본 뒤 모아서 한다(prs.ts 파일 맨 위 설명의 「열린 PR 의 head」). 로컬 브랜치를 남겼으면 원격 브랜치도 남긴다.
//     지시서는 모든 Run 의 살아 있는 dispatch 가 가리키지 않을 때만 옮긴다(specs.ts 의 liveSpecsAllRuns). 그 목록을 읽지 못하면 남긴다.
//     remove-worktree.ts 는 scriptPath('remove-worktree') 와 lib/proc.ts 의 scriptCommand 로 cleanup/remove-worktree.ts 를 부른다.
//     기준 브랜치, `release/*`, 다른 열린 PR 의 base 인 브랜치는 지우지 않는다.
//     worktree 없이 남은 로컬 브랜치도 같은 조건으로 판정해 지운다. 그다음 리뷰 흔적(reviews.ts 파일 맨 위 설명의 「리뷰 흔적」)을 지운다. 로컬 브랜치 없이 직접 머지한 PR 과
//     다른 PR 에 합쳐 닫힌 PR 의 원격 브랜치는 `--remote-branches` 가 지운다.
//
// 이벤트 (--apply 일 때만. 핸들러가 바깥에 부작용을 낼 수 있어 dry-run 에서는 내지 않는다):
//     before-cleanup  워크트리 하나가 지울 대상으로 판정되고(소유, 미커밋 변경, 원격에 없는 커밋 확인을 통과)
//                     `정리` 줄을 낸 직후, 그 경로의 터미널을 닫기 앞에서 낸다.
//                     터미널을 닫고 dispatch 를 반납한 뒤에 거부되면 터미널 없는 워크트리가 남기 때문이다.
//                     입력은 worktree(절대경로), branch, pr(찾았으면), worker(그 경로의 worker 행 가운데 dispatchId 가 있는 첫 행.
//                     없으면 넣지 않는다)다. 거부하면 `HOOK-REJECT` 줄에, 실패하거나 시간을 넘기면 `HOOK-FAIL` 줄에 더해
//                     `남김 <경로>: 저장소 핸들러 거부` 를 내고 다음 항목으로 간다.
//                     브랜치가 없는 리뷰와 검증 워크트리, 워크트리 없는 로컬 브랜치에는 내지 않는다.
//                     입력의 worktree 와 branch 를 채울 수 없다
//     after-cleanup   --repo 하나의 정리가 끝난 뒤 낸다. 입력은 removed(그 저장소에서 지운 워크트리 경로 목록)와
//                     skipped(그 저장소에서 남기거나 건너뛴 워크트리의 { path, reason } 목록)다.
//                     핸들러의 실패와 시간 초과는 `HOOK-FAIL` 줄만 내고 종료 코드에 반영하지 않는다.
//                     정리의 2 는 사용법 오류와 저장소 조회 실패를 뜻한다(cli.ts 파일 맨 위 설명의 「종료 코드」). after-cleanup 의 실패를 2 에 섞으면
//                     정리 자체가 실패한 경우와 구별할 수 없다.
//                     remove-worktree.ts 도 혼자 불리면 이 이벤트를 내므로, 두 번 나지 않게 --skip-event 를 넘긴다
//     ctx 는 { repo: --repo 의 체크아웃, base: 그 저장소의 기준 브랜치, run: --run 값 또는 null } 이다.
//
// 끝난 dispatch 반납 (--run 을 줬을 때, 워크트리마다 「일하는 중」 다음):
//     그 경로의 worker 행 가운데 끝났고(lib/worker/worker-state.ts 의 isFinished) terminalState 가 reclaimable 인 dispatch 는 워크트리를 치우기 전에,
//     치우지 않고 남기더라도 `worker-release` 로 반납한다(--apply 가 없으면 반납할 것만 낸다). reclaimable 은 Orca 가 거둘 수 있다고 적은
//     터미널이다. 반납하지 않으면 worker 프로세스가 워크트리를 쥔 채 남아 정리가 「남은 프로세스」 로 미뤘다(2026-11-02 ctx_ea9fb7dac42e)
//
// 마무리 빠짐: PR 이 MERGED 라 워크트리를 치울 때 그 PR 에 마무리(finish-pr.ts)가 돈 표시(lib/queue/finish-marks.ts)가 없거나 큐가 머지 확인 전에 실패했으면
//     `정리` 줄 다음에 `FINISH-MISSING #<PR> <브랜치>: …` 한 줄을 낸다. 치우기는 그대로 한다. 상주 루프가 이 줄을 알림 파일에 옮긴다.
//     `gh pr merge` 로 바로 머지해 배포 확인, 업무 완료, 보드 done 이 빠진 PR 을 코디네이터가 알게 하려는 것이다.
//     worker 터미널과 dispatch 는 여기서 닫고 반납하므로, 마무리를 뒤늦게 돌려도 정리는 다시 할 일이 없다
import type { Args, Json, Log, Pr, Report, Sweep, Terminal, VerifyOverlaps } from "./shared.ts"
import {
  BY_NO_PR,
  BY_PR,
  RemoteProof,
  dirty,
  git,
  fetchOnce,
  keepMarkReason,
  lockedWorktrees,
  notReceived,
  receivedRefs,
  rebasingBranch,
  resourceOf,
  run,
  trustedRefs,
  trustsAllRemotes,
  truthy,
  under,
  worktrees,
} from "./shared.ts"
import { HolderLookupError, REAL_HOST, describe, holderPids, holdersOf, onlyIdleShells, sessionEndHooks, startedOutsideOrca, stopHolders, waitFree } from "./processes.ts"
import { remoteLoss, rewrittenInto, stoppedWork, unsaved } from "../remove-worktree.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import type { Verdict } from "../../lib/worker/worker-state.ts"
import type { WorkerRow } from "../../lib/cleanup/ownership.ts"
import { allLiveSpecPaths, moveToTrash } from "../../lib/spec/spec.ts"
import { basename, join } from "node:path"
import {
  aliasNext,
  closeExitedTabs,
  closeForClosedPr,
  closeTerminals,
  exitedAt,
  externalLaunched,
  foreignAt,
  foreignHandles,
  launchedOwn,
  liveTerminals,
  openAt,
  releaseDispatches,
  takenOverOwn,
  terminalPath,
  terminalsAt,
  unprovenAt,
  usedAfterTabs,
  workersAt,
} from "./terminals.ts"
import { branchTip, deleteRemote, ensureCommit, merged, openHeadReason, openHeadsNow, ownPr, prCandidates, protectedReason, remotePlan, unpushed } from "./prs.ts"
import type { RemotePlan } from "./prs.ts"
import { RECENT_OUTPUT_MS, hasCompose, hiddenFiles, worktreeStatus } from "./orphan-collect.ts"
import { deleteSpecFiles, liveSpecsAllRuns, specsKept, trashLaunchedSpecs } from "./specs.ts"
import { deleteBranch } from "../../lib/cleanup/delete-branch.ts"
import { finishStatus } from "../../lib/queue/finish-marks.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { launchesAt } from "../../lib/launch/launched.ts"
import { changedShell, closeRechecked, exitedTab, holdersFromRows, idleShellVerdict, orcaPtyProcesses, ptyKeepReason, shellProcessRows, terminalExited } from "../../lib/cleanup/idle-shells.ts"
import { heldDispatch, isFinished, isLive, judge, readScreens, screenHandles } from "../../lib/worker/worker-state.ts"
import type { Held } from "../../lib/worker/worker-state.ts"
import { isObject } from "../../core/json.ts"
import { liveReviewPrs, liveVerify, originBranch, reviewPrState, verifyOriginKept } from "../../lib/review/review.ts"
import { blocker as ownershipBlocker, LookupError, REQUIRE_UNUSED_WORKTREE, rowHandles, sessionBase, workerWorktree } from "../../lib/cleanup/ownership.ts"
import { realPath } from "../../lib/fs.ts"
import { dockerWorktreeBlocker, finishedReclaims, reclaimCandidates, sharedProjects, unreadDockerDetail } from "../../lib/cleanup/docker.ts"
import { cleanupDockerChildEnv } from "../../lib/cleanup/docker-endpoint.ts"
import { jsonEqual } from "../../core/json.ts"
import { ConfigError, loadConfig } from "../../lib/config.ts"
import type { Reclaim } from "../../lib/cleanup/docker.ts"
import { cwdHolders } from "../../lib/process.ts"
import { launchWaits } from "../../lib/launch/launch-queue.ts"
import { relaunchHoldAt } from "../../lib/launch/relaunch-hold.ts"
import { scriptCommand } from "../../lib/proc.ts"
import { shQuote } from "../../lib/py.ts"
import { orchWord, scriptPath } from "../../lib/commands.ts"
import { withNext } from "../../lib/help/next.ts"
import {
  VERIFY_MERGED_MS,
  VERIFY_TTL_MS,
  dropVerifyRecord,
  innerWorktree,
  listedWorktrees,
  lostCommit,
  noteOverlaps,
  trackedChanges,
  verifyHead,
  verifyRecordAt,
  verifyRecords,
} from "../../lib/cleanup/verify-records.ts"
import type { VerifyRecord } from "../../lib/cleanup/verify-worktrees.schema.ts"
import { endingOf } from "../../lib/cleanup/temp-judge.ts"
import { dropTempRecord, registeredMarkers, tempRecordAt, tempRecords, writeTempRecord } from "../../lib/cleanup/temp-records.ts"
import { keptIgnored, lookAt, worktreeUseReason } from "../../lib/cleanup/last-look.ts"
import { RELEASED, releaseGraceAt } from "../../lib/cleanup/orphan-record.ts"
import { git as gitExact } from "../../lib/git.ts"
import { brokenOwnerReason } from "../../lib/cleanup/owner-records.ts"
import { inAnyPull } from "../../lib/cleanup/temp-commits.ts"
import { throwawayOf, type Throwaway } from "../../lib/cleanup/throwaway.ts"
import { sideCheck } from "../../lib/cleanup/side-commits.ts"
import { ownRefsCheck, worktreeRefs } from "../../lib/cleanup/worktree-refs.ts"
import { verificationRecords } from "../../lib/verification/store.ts"
import { verificationState } from "../../core/verification.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { existsSync, readdirSync } from "node:fs"
import { AsyncLocalStorage } from "node:async_hooks"
import { mainCheckout } from "../../lib/git.ts"

const REMOVE = scriptPath("remove-worktree")

// 삭제 명령(remove-worktree.ts)을 부르는 자리. 운영은 자식으로 띄운다.
// 테스트는 withRemoveWorktree 로 같은 프로세스의 main 을 끼운다(테스트에서 프로세스를 띄우지 않는다, 사용자 결정 2026-12-14). 시간 제한은 실제 실행으로만 본다
export type RemoveWorktree = (args: string[], env?: Record<string, string | undefined>) => Promise<{ code: number; out: string; err: string }>
const removers = new AsyncLocalStorage<RemoveWorktree>()

export function withRemoveWorktree<T>(remove: RemoveWorktree, action: () => T): T {
  return removers.run(remove, action)
}

// 삭제 명령을 부른다. orphan-delete.ts 도 쓴다
export async function removeWorktree(args: string[], timeoutSec: number, requireUnused = false): Promise<{ code: number; out: string; err: string }> {
  const injected = removers.getStore()
  const env = { ...cleanupDockerChildEnv(), ...(requireUnused && { [REQUIRE_UNUSED_WORKTREE]: realPath(args[0]) }) }
  return injected ? await injected(args, env) : run(scriptCommand(REMOVE, args), { timeoutSec, env })
}

// 치운 워크트리의 브랜치와 그 원격 브랜치 계획
type BranchRemote = { branch: string; plan: RemotePlan }

// 미리 보기에서 지울 것으로 낸 워크트리를 뒤의 Docker 단계에 넘긴다
function planRemoval(report: Report, path: string, byRemover = false): void {
  ;(report.planned ??= []).push({ path, byRemover })
}

const KEPT_BY_HOOK = "저장소 핸들러 거부"

// 남은 프로세스를 끄면 안 되는 이유. 끌 수 있으면 null 이다. verdict 는 lib/worker/worker-state.ts 의 판정이고 done 이어야 끈다.
// dry-run 은 터미널을 닫기 전이라 checkTerminals 를 끈다. 실제 실행은 끝난 워크트리면 터미널을 먼저 닫는다.
function killBlocker(verdict: Verdict | null, path: string, checkTerminals = true): string | null {
  if (verdict === null) return "PR 이 MERGED 가 아니고 PR 없이 끝난 워크트리도 아니다"
  if (verdict.state !== "done") return `끝남이 아니다(${verdict.state}): ${verdict.reason}`
  if (!checkTerminals) return null
  const terminals = liveTerminals()
  if (terminals === null || terminalsAt(terminals, path).length) return "그 경로에 Orca 터미널이 남아 있거나 터미널 목록을 읽지 못했다"
  return null
}

// 그 커밋이 원격 추적 브랜치 어딘가에 들어 있는지. 이번에 받지 못한 원격 브랜치는 근거로 쓰지 않는다(shared.ts 의 trustedRefs)
function onRemote(repo: string, base: string, commit: string): boolean {
  const refs = trustedRefs(repo, base)
  if (!refs.length) return false
  const done = git(repo, "for-each-ref", "--contains", commit, "--format=%(refname)", ...refs)
  return done.code === 0 && done.out !== ""
}

// HEAD 가 원격에 없다는 이유
function notOnRemote(repo: string, base: string): string {
  return notReceived(repo, base, "HEAD 가")
}

// 그 커밋이 PR head 에 들어 있는지. PR 이나 커밋을 읽지 못하면 false 다
function inPrHead(repo: string, commit: string, n: number): boolean {
  const pr = reviewPrState(repo, n)
  if (!pr?.head) return false
  ensureCommit(repo, { number: n, state: pr.state, headRefOid: pr.head })
  return git(repo, "merge-base", "--is-ancestor", commit, pr.head).code === 0
}

// path 안에 있는 다른 워크트리의 실경로. 폴더가 없어지고 등록만 남은 것은 잃을 것이 없어 뺀다
function nestedWorktrees(repo: string, path: string): string[] {
  const target = realPath(path)
  return worktrees(repo)
    .map(([other]) => realPath(other))
    .filter((other) => other !== target && under(other, target) && existsSync(other))
}

// 검증 워크트리를 만든 브랜치를 지운다(머리 주석의 「검증 워크트리」)
function sweepVerifyOrigin(repo: string, origin: string, args: Args, log: Log): void {
  // 아래 확인보다 먼저 읽는다. 확인하는 사이에 생긴 커밋이 있으면 deleteBranch 가 브랜치를 남긴다
  const tip = branchTip(repo, origin)
  const kept =
    protectedReason(repo, origin, args.base) ??
    verifyOriginKept(repo, origin) ??
    (onRemote(repo, args.base, tip) ? null : notReceived(repo, args.base, "커밋이")) ??
    brokenOwnerReason(repo, { branch: origin })
  if (kept) {
    log(`검증 브랜치 남김 ${origin}: ${kept}`)
    return
  }
  const done = deleteBranch(repo, origin, tip)
  if (done.kind === "deleted") log(`검증 브랜치 삭제 ${origin}`)
  else log(done.kind === "gone" ? `검증 브랜치 이미 없음 ${origin}` : `검증 브랜치 남김 ${origin}: ${done.reason}`)
}

// 리뷰나 검증 워크트리를 지운다. 조건은 머리 주석의 「리뷰 워크트리」 와 「검증 워크트리」 가 정한다
async function sweepThrowaway(repo: string, path: string, kind: Throwaway, args: Args, terminals: Terminal[], log: Log, report: Report, skipReleaseGrace: boolean): Promise<void> {
  const noun = kind.kind === "review" ? "리뷰 워크트리" : "검증 워크트리"
  const tag = kind.kind === "review" ? `#${kind.n}` : basename(kind.spec)
  const skip = (reason: string, next: string | null = null) => {
    log(withNext(`건너뜀 ${noun} ${path} (${tag}): ${reason}`, next))
    report.skipped.push({ path, reason: `${noun}: ${reason}` })
  }
  const livePaths = await (args.allLiveSpecs ?? allLiveSpecPaths)()
  if (kind.kind === "review") {
    const live = liveReviewPrs(livePaths)
    if (live === null) return skip("살아 있는 지시서 목록을 읽지 못했다")
    if (live.has(kind.n)) return skip("리뷰 dispatch 가 살아 있다")
  } else {
    const live = liveVerify(livePaths, kind.spec)
    if (live === null) return skip("살아 있는 지시서 목록을 읽지 못했다")
    if (live) return skip("검증 dispatch 가 살아 있다")
  }
  const loss = unsaved(path, mainCheckout(repo))
  if (loss) return skip(loss)
  if (nestedWorktrees(repo, path).length) return skip("안에 다른 워크트리가 있다")
  const pids = holderPids(path, REAL_HOST)
  if (pids.length) return skip(`그 경로를 쓰는 프로세스 ${pids.length} 개(${describe(pids, REAL_HOST)})`)
  const open = openAt(terminals, path)
  if (open.length) return skip(`Orca 터미널이 있다(${open.join(", ")})`, aliasNext(terminals, path, open))
  const head = git(path, "rev-parse", "HEAD")
  if (head.code !== 0) return skip("HEAD 를 읽지 못했다")
  if (!onRemote(repo, args.base, head.out)) {
    if (kind.kind === "verify") return skip(notOnRemote(repo, args.base))
    if (!inPrHead(repo, head.out, kind.n)) {
      // 옛 원격 추적 ref 로는 아래의 직접 확인도 커밋을 놓친다. 받은 뒤 다시 판단한다
      if (!trustsAllRemotes(repo, args.base)) return skip(notOnRemote(repo, args.base))
      // PR 이 강제 push 되면 옛 HEAD 는 다시 실행해도 확인되지 않는다. 사람이 보고 지우게 한다
      const byHand = `\`git -C ${path} log HEAD --not --remotes\` 로 커밋을 보고, 남길 것이 없으면 \`git worktree remove ${path}\` 로 직접 지운다`
      return skip("HEAD 가 원격 브랜치나 PR head 에 있는지 확인하지 못했다", byHand)
    }
  }
  if (!args.apply) {
    log(`${noun}를 지울 것 ${path} (${tag})`)
    planRemoval(report, path)
    return
  }
  // PR 을 읽고 받는 사이에 생긴 커밋은 워크트리와 함께 사라진다
  if (git(path, "rev-parse", "HEAD").out !== head.out) return skip("HEAD 가 확인한 뒤 바뀌었다")
  const unread = brokenOwnerReason(repo, { path })
  if (unread) return skip(unread)
  const origin = kind.kind === "verify" ? originBranch(path) : null
  if (!(await releaseStillAllowsCleanup(repo, path, args, skipReleaseGrace))) return skip(RELEASED)
  if (!skipReleaseGrace) {
    const used = closeExitedTabs(terminals, path, true, log) ?? usedAfterTabs(terminals, path)
    if (used) return skip(used)
  }
  const done = git(repo, "worktree", "remove", path)
  if (done.code === 0) {
    log(`${noun} 삭제 ${path} (${tag})`)
    report.removed.push(path)
    if (origin) sweepVerifyOrigin(repo, origin, args, log)
  } else {
    skip(`삭제 실패: ${done.err}`)
  }
}

// 브랜치 없는 워크트리 가운데 리뷰와 검증 워크트리만 지운다. 나머지는 임시 워크트리라 `--orphans` 의 판정이 맡는다(머리 주석의 「임시 워크트리」)
async function sweepDetached(repo: string, path: string, args: Args, terminals: Terminal[], log: Log, report: Report, skipReleaseGrace: boolean): Promise<void> {
  const skip = (reason: string, line: string) => {
    log(line)
    report.skipped.push({ path, reason })
  }
  const temp = tempRecordAt(repo, path)
  if (temp !== "none") {
    const reason = "why" in temp ? `임시 워크트리인지 모른다. ${temp.why}` : `temp-add 로 만든 임시 워크트리다(${temp.reason})`
    return skip(reason, `남김 ${path}: ${reason}`)
  }
  const throwaway = throwawayOf(repo, path)
  if (throwaway !== null) return sweepThrowaway(repo, path, throwaway, args, terminals, log, report, skipReleaseGrace)
  skip("브랜치가 없다(detached)", `건너뜀 ${path}: 브랜치가 없다(detached)`)
}

// 임시 워크트리에서 브랜치를 꺼냈어도 생성 기록의 PR 이나 dispatch 가 끝나지 않았으면 남길 이유. 표식이 없거나 끝났으면 null 이다
async function tempUnfinished(repo: string, path: string, args: Args): Promise<string | null> {
  const record = tempRecordAt(repo, path)
  if (record === "none") return null
  if ("why" in record) return record.why
  const workers = await args.allWorkers().then(
    (value) => ({ ok: true, value }) as const,
    (e: unknown) => ({ ok: false, reason: `모든 Run 의 dispatch 조회 실패 (${(e as Error).message})` }) as const,
  )
  const { check } = endingOf(repo, record, workers)
  return check.state === "pass" ? null : check.reason
}

// 그 브랜치에 대기나 진행 중인 검증이 있는지. 검증(round)마다 따로 본다. PR 번호는 나중에 채워지므로 가리지 않는다
function verifyingNow(events: readonly VerificationEvent[]): boolean {
  const rounds = new Map<string, VerificationEvent[]>()
  for (const event of events) if ("round" in event) rounds.set(event.round, [...(rounds.get(event.round) ?? []), { ...event, pr: null }])
  return [...rounds.values()].some((round) => ["waiting", "running"].includes(verificationState(round, null).status))
}

// 6시간 전에 지우지 않을 이유. 검증이 끝나 바로 지워도 되면 null 이다(머리 주석의 「기록한 검증 워크트리」).
// since 는 만든 시각과 HEAD 를 옮긴 시각 가운데 늦은 쪽이고, shared 는 HEAD 가 다른 워크트리와 겹친 적이 있다는 뜻이다
function verifyUnfinished(repo: string, sha: string, since: number, shared: boolean, base: string): string | null {
  const now = Date.now()
  if (now - since >= VERIFY_MERGED_MS && git(repo, "merge-base", "--is-ancestor", sha, `refs/remotes/origin/${base}`).code === 0) return null
  const waiting = `만들거나 HEAD 를 옮긴 지 6시간이 지나지 않았다(${new Date(since).toISOString()})`
  const { records, errors } = verificationRecords(repo)
  const reported = records.filter(({ events }) => events.some((event) => event.type === "result" && event.commit === sha && Date.parse(event.at) > since && Date.parse(event.at) <= now))
  if (reported.length === 0) return `${waiting}${errors.length ? `. 읽지 못한 검증 기록 ${errors.length}개` : ""}`
  if (shared) return `${waiting}. HEAD 가 다른 워크트리와 겹친 적이 있어 어느 쪽의 검증 결과인지 모른다`
  return reported.some(({ events }) => verifyingNow(events)) ? `${waiting}. 그 브랜치에 끝나지 않은 검증이 있다` : null
}

// 워크트리에 열린 터미널과 프로세스를 새로 읽어 닫을 빈 셸 터미널이나 남길 이유를 낸다. 조건은 머리 주석의 「기록한 검증 워크트리」 가 정한다.
// 끝난 worker 의 빈 터미널 닫기(ended-shells.ts)도 부른다.
// 터미널의 소유는 verifyShellOwner 가 따로 본다
export function verifyShells(path: string, expected?: { target?: Terminal; previous?: Terminal[] }): { close: string[]; checked: Terminal[] } | { keep: string; next: string | null } {
  const kept = (reason: string, next: string | null = null) => ({ keep: reason, next })
  const terminals = liveTerminals()?.filter((terminal) => !terminalExited(terminal)) ?? null
  if (terminals === null) return kept("터미널 목록 조회 실패")
  const here = terminalsAt(terminals, path)
  const local = terminals.filter((t) => here.includes(String(t.handle)))
  const previous = expected?.previous
  if (previous) {
    const opened = here.filter((handle) => !previous.some((t) => t.handle === handle))
    if (opened.length) return kept(`확인하는 사이 터미널이 열렸다(${opened.join(", ")})`)
  }
  for (const before of expected?.target ? [expected.target] : (previous ?? [])) {
    const current = local.find((t) => t.handle === before.handle)
    if (current && changedShell(before, current)) return kept("확인하는 사이 터미널 상태가 바뀌었다")
  }
  const ptys = here.length ? orcaPtyProcesses() : null
  const cwds = REAL_HOST.holderCwds(path)
  const pids = [...cwds.keys()]
  const using = `그 경로를 쓰는 프로세스 ${pids.length} 개(${describe(pids, REAL_HOST)})`
  if (!here.length) return pids.length ? kept(using) : { close: [], checked: [] }
  const open = `Orca 터미널이 있다(${here.join(", ")})`
  const unproven = unprovenAt(terminals, path, [])
  if (unproven.length) return kept(`${open}. 워크트리와 다른 표기의 경로로 열렸고 worker 의 것인지 확인하지 못했다 (${unproven.join(", ")})`, aliasNext(terminals, path))
  const rows = shellProcessRows()
  if (!rows) return kept("프로세스 조회 실패")
  const holders = holdersFromRows(pids, rows)
  const verdict = idleShellVerdict({ path, terminals, holders })
  if ("keep" in verdict) return kept(`${open}. 닫지 않는 이유: ${verdict.keep}`)
  if (pids.length !== here.length || pids.some((pid) => startedOutsideOrca(pid, rows, cwds))) return kept(`${open}. 그 터미널의 것이 아닌 셸이 있다. ${using}`)
  const reason = ptyKeepReason(local, holders, ptys, terminals)
  if (reason) return kept(reason)
  const outputs = local.map((t) => t.lastOutputAt)
  if (outputs.some((at) => typeof at !== "number")) return kept(`${open}. 터미널의 마지막 출력 시각을 알 수 없다`)
  if (outputs.some((at) => Date.now() - Number(at) < RECENT_OUTPUT_MS)) return kept(`${open}. 최근 1시간 안에 출력이 있는 터미널이 있다`)
  return { close: verdict.close, checked: local }
}

// 그 빈 셸 터미널을 살아 있는 worker 나 사용자가 가져 닫으면 안 되는 이유. 닫아도 되면 빈 문자열이다
async function verifyShellOwner(args: Args, path: string, handles: string[]): Promise<string> {
  let fresh: WorkerRow[]
  try {
    fresh = await args.worktreeWorkers(path)
  } catch (e) {
    return `Orca 터미널이 있다(${handles.join(", ")}). dispatch 상태와 터미널 소유 상태 조회 실패 (${(e as Error).message})`
  }
  const terminals = handles.map((handle) => ({ handle, worktreePath: path }))
  const live = workersAt(fresh, path, terminals).filter(isLive)
  if (live.length) return `살아 있는 dispatch 가 경로를 쓴다 (${live.map((row) => String(row.dispatchId ?? "?")).join(", ")})`
  return ownershipBlocker(path, new Set(), async () => fresh)
}

// 그 검증 워크트리에 남은 추적 파일의 변경이나 멈춘 작업. 없으면 null 이다. 읽지 못한 것도 이유로 낸다.
// 지우다 끊겨 없어진 파일도 변경으로 보이므로 직접 지우는 명령을 함께 알린다. verify-remove 는 HEAD 가 움직였으면 변경이 있을 때 거부한다
function verifyLeft(repo: string, path: string, name: string, moved: boolean): string | null {
  const changes = trackedChanges(path)
  if (changes.kind === "unread") return `git 이 추적하는 파일의 변경을 읽지 못했다 (${changes.line})`
  if (changes.kind === "clean") return stoppedWork(path)
  const remove = `${orchWord()} worktree verify-remove --name ${name} --repo ${shQuote(repo)}`
  return withNext("git 이 추적하는 파일에 변경이 있다", `남길 변경은 커밋해 브랜치에 두거나 옮긴다. 남길 것이 없으면 ${moved ? "변경을 되돌린 뒤 " : ""}${remove} 로 지운다`)
}

// 기록한 검증 워크트리를 지운다. 조건은 머리 주석의 「기록한 검증 워크트리」 가 정한다. closed 는 빈 셸을 닫고 다시 보는 것이라는 뜻이다
async function sweepRecordedVerify(s: Sweep, path: string, record: VerifyRecord, skipReleaseGrace: boolean, closed = false): Promise<void> {
  const { repo, args, log, report, overlaps } = s
  const tag = `기록 ${record.name}`
  const keep = (reason: string, next: string | null = null) => {
    log(withNext(`남김 검증 워크트리 ${path} (${tag}): ${reason}`, next))
    report.skipped.push({ path, reason: `검증 워크트리: ${reason}` })
  }
  const at = Date.parse(record.at)
  if (!Number.isFinite(at)) return keep(`만든 시각을 읽지 못했다(${record.at})`)
  const head = verifyHead(path, record)
  if (!head) return keep("HEAD 나 HEAD 를 옮긴 기록(reflog)을 읽지 못했다")
  const listed = listedWorktrees(repo)
  if (!listed || !overlaps) return keep("워크트리 목록을 읽지 못했다")
  if (!overlaps.saved) return keep("HEAD 가 겹친 검증 워크트리를 생성 기록에 적지 못했다")
  const since = Math.max(at, head.since)
  const early = Date.now() - since < VERIFY_TTL_MS
  const shared = overlaps.paths.has(record.path) || Boolean(record.shared?.includes(head.sha))
  const unfinished = early ? verifyUnfinished(repo, head.sha, since, shared, args.base) : null
  if (unfinished) return keep(unfinished)
  const seen = verifyShells(path)
  if ("keep" in seen) return keep(seen.keep, seen.next)
  if (skipReleaseGrace && seen.close.length) return keep(RELEASED)
  if (closed && seen.close.length) return keep(`빈 셸을 닫은 뒤에도 Orca 터미널이 있다(${seen.close.join(", ")})`)
  // 소유 조회는 오래 걸릴 수 있어 먼저 한다. 그사이 바뀐 것은 아래에서 다시 본다
  const owner = seen.close.length ? await verifyShellOwner(args, path, seen.close) : ""
  if (owner) return keep(owner)
  const lost = lostCommit(path, record, head, trustedRefs(repo, args.base))
  if (lost && lost === head.sha && head.moved) return keep(`HEAD 가 만든 커밋 ${record.sha} 에서 원격에 없는 ${head.sha} 로 움직였다`)
  if (lost) return keep(`HEAD 가 거쳐 간 커밋 ${lost} 이 어느 브랜치에도 없다`)
  const inner = innerWorktree(
    listed.filter((worktree) => existsSync(worktree.path)),
    path,
  )
  if (inner) return keep(`안에 다른 워크트리가 있다(${inner})`)
  // 셸을 닫기 전에 본다. 셸이 없으면 아래에서 지우기 직전에 한 번만 본다
  const left = seen.close.length ? verifyLeft(repo, path, record.name, head.moved) : null
  if (left) return keep(left)
  const shells = verifyShells(path, { previous: seen.checked })
  if ("keep" in shells) return keep(shells.keep, shells.next)
  if (!(await releaseStillAllowsCleanup(repo, path, args, skipReleaseGrace))) return keep(RELEASED)
  if (!skipReleaseGrace) closeTerminals(shells.close, args.apply, log, "유휴 셸 터미널")
  if (!skipReleaseGrace && args.apply && shells.close.length) {
    // 닫고 기다리는 사이 커밋이나 터미널이 생길 수 있어 처음부터 다시 본다
    await waitFree(path, args.wait, args.pollInterval)
    return sweepRecordedVerify(s, path, record, skipReleaseGrace, true)
  }
  // 겹친 다른 정리가 셸을 닫았거나 사용자가 셸을 끝냈으면 셸이 없어도 그 전에 고친 것이 있을 수 있다. 그래서 나이나 셸과 관계없이 지우기 직전에 언제나 본다.
  // 커밋하면 변경이 없어지므로 HEAD 를 나중에 읽는다
  const late = verifyLeft(repo, path, record.name, head.moved)
  if (late) return keep(late)
  if (!jsonEqual(verifyHead(path, record), head)) return keep("확인하는 사이 HEAD 를 옮겼다")
  if (!args.apply) {
    log(`검증 워크트리를 지울 것 ${path} (${tag})`)
    planRemoval(report, path)
    return
  }
  const unread = brokenOwnerReason(repo, { path })
  if (unread) return keep(unread)
  if (!(await releaseStillAllowsCleanup(repo, path, args, skipReleaseGrace))) return keep(RELEASED)
  const done = git(repo, "worktree", "remove", "--force", path)
  if (done.code !== 0) return keep(`삭제 실패: ${done.err}`)
  dropVerifyRecord(repo, record.name)
  log(`검증 워크트리 삭제 ${path} (${tag})`)
  report.removed.push(path)
}

// HEAD 가 겹친 검증 워크트리를 찾고 --apply 면 생성 기록에 적는다. 워크트리 목록을 읽지 못하면 null 이다
function verifyOverlaps(repo: string, args: Args): VerifyOverlaps | null {
  const listed = verifyRecords(repo).length ? listedWorktrees(repo) : []
  return listed && noteOverlaps(repo, listed, args.apply)
}

// 워크트리가 사라진 검증 워크트리 기록을 지운다. 겹친 사실을 적지 못하면 다음 정리가 알 수 있게 남긴다(머리 주석의 「기록한 검증 워크트리」)
function dropVanishedVerify(repo: string, args: Args, log: Log): void {
  if (args.guardWorktrees?.get(repo) || !verifyOverlaps(repo, args)?.saved) return
  const live = new Set(worktrees(repo).map(([path]) => realPath(path)))
  for (const record of verifyRecords(repo)) {
    // 지우다 .git 까지 지우고 끊기면 등록은 prune 되고 폴더만 남는다. 기록을 지워야 sweepResidue 가 그 폴더를 본다
    if (live.has(record.path) || existsSync(join(record.path, ".git"))) continue
    if (!args.apply) {
      log(`검증 워크트리 기록을 지울 것 ${record.name}`)
      continue
    }
    dropVerifyRecord(repo, record.name)
    log(`검증 워크트리 기록 정리 ${record.name}: 워크트리가 없다`)
  }
}

// 사라진 임시 워크트리의 생성 기록을 지우고, 저장소를 옮겨 경로가 달라진 기록은 지금 경로로 고친다(머리 주석의 「임시 워크트리」)
function tidyTempRecords(repo: string, args: Args, log: Log): void {
  if (args.guardWorktrees?.get(repo)) return
  try {
    // 만드는 명령은 표식을 먼저 쓰고 기록을 쓴다. 기록을 먼저 읽어야 그 사이에 만든 것의 기록을 지우지 않는다
    const records = tempRecords(repo)
    if (!records.length) return
    const markers = registeredMarkers(repo)
    for (const { name, marker } of records) {
      if (markers.has(marker)) continue
      if (args.apply) dropTempRecord(repo, name)
      log(args.apply ? `임시 워크트리 기록 정리 ${name}: 워크트리가 없다` : `임시 워크트리 기록을 지울 것 ${name}`)
    }
    if (!args.apply) return
    for (const [path] of worktrees(repo)) {
      const record = existsSync(path) ? tempRecordAt(repo, path) : "none"
      if (record !== "none" && !("why" in record) && record.path !== realPath(path)) writeTempRecord(repo, { ...record, path })
    }
  } catch (e) {
    log(`임시 워크트리 기록을 정리하지 못했다: ${(e as Error).message.split("\n")[0]}`)
  }
}

// 빌드 산출물 폴더 이름. 머리 주석의 「워크트리 자리에 남은 폴더」 가 이 안의 것만 든 폴더를 휴지통으로 옮긴다
const ARTIFACTS = new Set([".gradle", "build", "node_modules"])

// 폴더에 빌드 산출물만 있는지. 산출물 폴더는 통째로 세고, 다른 폴더는 그 안이 모두 산출물이어야 한다. 빈 폴더도 참이다
function artifactsOnly(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue
    if (!entry.isDirectory()) return false
    if (ARTIFACTS.has(entry.name)) continue
    if (!artifactsOnly(join(dir, entry.name))) return false
  }
  return true
}

// 남은 폴더를 남길 이유. 옮겨도 되면 null 이다. 조건은 머리 주석의 「워크트리 자리에 남은 폴더」 가 정한다
async function residueKept(s: Sweep, path: string, terminals: Terminal[]): Promise<string | null> {
  const { repo, args } = s
  let rows: WorkerRow[]
  try {
    rows = await args.allWorkers()
  } catch (e) {
    return `모든 Run 의 dispatch 조회 실패 (${(e as Error).message})`
  }
  const live = workersAt(rows, path, terminals).filter(isLive)
  if (live.length) return `살아 있는 dispatch 가 경로를 쓴다 (${live.map((row) => String(row.dispatchId ?? "?")).join(", ")})`
  try {
    const queued = launchWaits(repo).find((row) => !row.outcome && row.worktree === realPath(path))
    if (queued) return `worker 띄우기 대기 중 (${queued.id})`
  } catch (e) {
    return `띄우기 대기 목록 조회 실패 (${(e as Error).message})`
  }
  const launches = launchesAt(repo, path)
  if (launches.length) {
    if (launches.some((launch) => !launch.spec)) return "지시서 없는 띄우기 기록이 있어 살아 있는 dispatch 인지 모른다"
    const livePaths = await (args.allLiveSpecs ?? allLiveSpecPaths)()
    if (livePaths === null) return "살아 있는 지시서 목록을 읽지 못했다"
    if (launches.some((launch) => liveVerify(livePaths, launch.spec as string))) return "그 경로의 지시서를 살아 있는 dispatch 가 쓴다"
  }
  let pids: string[]
  try {
    pids = holderPids(path, REAL_HOST)
  } catch (e) {
    if (!(e instanceof HolderLookupError)) throw e
    return e.message
  }
  if (pids.length) return `그 경로를 쓰는 프로세스 ${pids.length} 개(${describe(pids, REAL_HOST)})`
  if (terminalsAt(terminals, path).length) return withNext("Orca 터미널이 있다", aliasNext(terminals, path))
  try {
    if (!artifactsOnly(path)) return "빌드 산출물(.gradle, build, node_modules) 밖의 파일이 있다. 쓰지 않는 것을 확인했으면 직접 지운다"
  } catch (e) {
    return `폴더를 읽지 못했다 (${(e as Error).message})`
  }
  return null
}

// git 워크트리도 검증 기록도 아닌 폴더를 휴지통으로 옮기거나 알린다(머리 주석의 「워크트리 자리에 남은 폴더」)
async function sweepResidue(s: Sweep, terminals: Terminal[]): Promise<void> {
  const { repo, args, log } = s
  if (args.guardWorktrees?.get(repo)) return
  const main = mainCheckout(repo)
  const root = join(main, "worktrees", basename(main))
  let names: string[]
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return
  }
  const live = worktrees(repo).map(([path]) => realPath(path))
  const recorded = new Set(verifyRecords(repo).map((record) => record.path))
  for (const name of names) {
    const path = join(root, name)
    const real = realPath(path)
    if (recorded.has(real) || live.some((wt) => under(wt, real))) continue
    if (existsSync(join(path, ".git"))) continue
    const kept = (await residueKept(s, path, terminals)) ?? brokenOwnerReason(repo, { path })
    if (kept) {
      log(`남김 ${path}: 워크트리 자리에 남은 폴더다. ${kept}`)
      continue
    }
    if (!args.apply) {
      log(`남은 폴더를 휴지통으로 옮길 것 ${path}`)
      continue
    }
    try {
      log(`남은 폴더 옮김 ${path} -> ${moveToTrash(path, join(args.trash, "worktree-residue"))}`)
    } catch (e) {
      log(`남은 폴더 옮기기 실패 ${path}: ${(e as Error).message}`)
    }
  }
}

// 「PR 없이 끝난 워크트리」 를 치우지 못하는 이유. 치워도 되면 null 이다. 조건은 머리 주석이 정한다.
// dispatch 와 앞선 커밋, 화면은 lib/worker/worker-state.ts 의 판정이 done 이어야 한다. own 은 코디네이터 것으로 확인한 터미널이다
function noPrBlocker(s: Sweep, branch: string, path: string, mine: WorkerRow[], terminals: Terminal[], own: ReadonlySet<unknown>): string | null {
  const { repo, args } = s
  if (mine.length === 0) return "그 경로의 dispatch 를 모른다(--run 이 없거나 그 Run 에 없다)"
  const ahead = (ref: string) => {
    const done = git(repo, "rev-list", "--count", `origin/${args.base}..${ref}`)
    return done.code === 0 && /^\d+$/.test(done.out) ? Number(done.out) : -1
  }
  const local = ahead(`refs/heads/${branch}`)
  const screens = readScreens(screenHandles(mine, own, new Set(terminalsAt(terminals, path))), { past: true })
  const verdict = judge({ rows: mine, pr: "none", ahead: local < 0 ? null : local, screens, own })
  if (verdict.state !== "done") return verdict.reason
  const changes = dirty(path)
  if (changes.kind === "dirty") return "커밋 안 된 변경"
  if (changes.kind === "unread") return `커밋 안 된 변경을 읽지 못했다 (${changes.line})`
  for (const [name, exact] of prCandidates(repo, branch)) {
    const ref = `refs/remotes/origin/${name}`
    if (!exact || git(repo, "rev-parse", "--verify", "-q", ref).code !== 0) continue
    const remote = ahead(ref)
    if (remote !== 0) return remote < 0 ? `원격 브랜치 ${name} 의 앞선 커밋을 세지 못했다` : `원격 브랜치 ${name} 에 base 보다 앞선 커밋 ${remote} 개`
  }
  return null
}

// Docker 컨테이너 목록을 읽지 못했을 때 남기는 이유. compose 파일이 없으면 null 이다
function unreadDockerReason(path: string, detail: string): string | null {
  try {
    return hasCompose(path) ? `compose 파일이 있는데 Docker ${detail}` : null
  } catch (e) {
    return `Docker 컨테이너 목록을 읽지 못했고 compose 파일이 있는지도 확인하지 못했다 (${(e as Error).message.split("\n")[0]}). ${detail}`
  }
}

async function canSkipReleaseGrace(repo: string, path: string, args: Args): Promise<boolean> {
  const target = realPath(path)
  try {
    const marks = lockedWorktrees(repo)
    if (!marks || marks.has(target)) return false
    const launched = new Set(launchesAt(repo, target).map((launch) => launch.dispatch))
    const workers = await args.allWorkers()
    if (workersAt(workers, target).some(isLive) || workers.some((w) => launched.has(String(w.dispatchId)) && isLive(w))) return false
    if (fetchOnce(repo, args.base) !== null) return false
    const inBase = (sha: string) => git(repo, "merge-base", "--is-ancestor", sha, `refs/remotes/origin/${args.base}`).code === 0
    const { code, out } = git(path, "rev-parse", "--verify", "HEAD")
    if (code !== 0 || !out || !inBase(out)) return false
    const refs = worktreeRefs(repo, target, false)
    if (!refs.ok || refs.refs.some(({ sha }) => !inBase(sha))) return false
    if (
      sideCheck(
        repo,
        target,
        (sha) => ({ on: inBase(sha) }),
        () => false,
      ).state !== "pass"
    )
      return false
    const main = mainCheckout(repo)
    const status = worktreeStatus(path)
    const flagged = gitExact(path, ["ls-files", "-v", "-z"])
    return (
      status.code === 0 &&
      status.stdout === "" &&
      flagged.code === 0 &&
      !hiddenFiles(flagged.stdout).length &&
      !unsaved(path, main) &&
      !keptIgnored(repo, path, main) &&
      !worktreeUseReason(target) &&
      git(path, "rev-parse", "--verify", "HEAD").out === out
    )
  } catch {
    return false
  }
}

function releaseStillAllowsCleanup(repo: string, path: string, args: Args, skipReleaseGrace: boolean): boolean | Promise<boolean> {
  if (skipReleaseGrace) return canSkipReleaseGrace(repo, path, args)
  return args.removeKept.has(realPath(path)) || releaseGraceAt(repo, path) === "none"
}

// 끊긴 worker 로 남기는 이유. 줄 문구는 스펙 REQ1 이 정했다
function heldReason(held: Held): string {
  if (held.kind === "lost") return `끊긴 worker ${held.dispatch}, 다시 띄우거나 직접 정리한다`
  return `끊김인지 확인하지 못한 failed dispatch ${held.dispatch}(${held.detail}), 다시 띄우거나 직접 정리한다`
}

function prInput(pr: Pr): Json {
  const author = isObject(pr.author) && typeof pr.author.login === "string" ? pr.author.login : null
  return {
    number: pr.number,
    title: pr.title ?? null,
    branch: pr.headRefName ?? null,
    head: pr.headRefOid ?? null,
    author,
    draft: typeof pr.isDraft === "boolean" ? pr.isDraft : null,
    url: pr.url ?? null,
  }
}

function workerInput(row: WorkerRow, path: string): Json {
  return {
    task: row.taskId ?? null,
    dispatch: row.dispatchId,
    terminal: row.agentTerminalHandle ?? resourceOf(row).terminalHandle ?? null,
    worktree: path,
    spec: null,
  }
}

// 머리 주석의 「머지 없이 CLOSED 가 된 PR 의 터미널」 조건을 채우면 닫을 터미널 목록, 아니면 null 이다.
// 닫는 것은 그 경로의 이 Run worker 행이 가리키는 살아 있는 터미널뿐이다. 다른 Run 의 worker 가 쥔 handle 은 뺀다.
// 모든 Run 의 worker 를 읽지 못했으면(foreign 이 null) foreignAt 처럼 agentTerminalHandle 만 이 Run 의 것으로 본다.
// 작성자 목록은 이 Run 의 끝난 worker 가 있는 CLOSED PR 을 만났을 때만 읽는다
function closedOwnTerminals(s: Sweep, pr: Pr | null, mine: WorkerRow[], terminals: Terminal[], path: string): string[] | null {
  if (!s.args.run || !pr || pr.state !== "CLOSED") return null
  if (mine.length === 0 || !mine.every(isFinished)) return null
  const authors = s.owners()
  if (!authors || !ownPr(pr, authors)) return null
  const foreign = s.args.foreign
  const own = new Set<unknown>(mine.flatMap((w) => (foreign === null ? [w.agentTerminalHandle] : [resourceOf(w).terminalHandle, w.agentTerminalHandle])).filter(truthy))
  return terminalsAt(terminals, path).filter((h) => own.has(h) && !foreign?.has(h))
}

// 원격 브랜치는 여기서 지우지 않고 지울 계획을 remotes 에 더한다
async function sweepWorktree(s: Sweep, path: string, branch: string, listed: Terminal[], remotes: BranchRemote[]): Promise<void> {
  const { repo, args, workers, specsDir, log, report } = s
  let terminals = listed
  const name = basename(path)
  const keep = (reason: string, line: string) => {
    log(line)
    report.skipped.push({ path, reason })
  }
  const keepQueuedWorktree = (): boolean => {
    let reason: string
    try {
      const queued = launchWaits(repo).find((row) => !row.outcome && row.worktree === realPath(path))
      if (!queued) return false
      reason = `worker 띄우기 대기 중 (${queued.id})`
    } catch (e) {
      reason = `띄우기 대기 목록 조회 실패 (${(e as Error).message})`
    }
    keep(reason, `남김 ${path}: ${reason}`)
    return true
  }
  const keepDispatchLookupError = (e: unknown) => {
    const reason = "dispatch 상태와 터미널 소유 상태 조회 실패"
    keep(reason, `남김 ${path}: ${reason} (${(e as Error).message})`)
  }
  const keepLiveDispatch = (rows: WorkerRow[]): boolean => {
    const live = rows.filter(isLive)
    if (!live.length) return false
    const reason = `살아 있는 dispatch 가 경로를 쓴다 (${live.map((row) => String(row.dispatchId ?? "?")).join(", ")})`
    keep(reason, `건너뜀 ${path}: ${reason}`)
    return true
  }
  const base = sessionBase(path)
  if (base) return keep(base, `남김 ${path}: ${base}`)
  // 남김 표시는 다른 판정과 --remove-kept 보다 앞선다. 표시한 워크트리는 터미널도 닫지 않는다
  if (s.marks === null) return keep("남김 표시 확인 실패", `남김 ${path}: 남김 표시 확인 실패`)
  const mark = s.marks.get(realPath(path))
  if (mark !== undefined) return keep(keepMarkReason(mark), `남김 ${path}: ${keepMarkReason(mark)}`)
  const forced = args.removeKept.has(realPath(path))
  const releaseGrace = forced ? "none" : releaseGraceAt(repo, path)
  const skipReleaseGrace = releaseGrace === "recent"
  if (releaseGrace === "unknown" || (skipReleaseGrace && !(await canSkipReleaseGrace(repo, path, args)))) return keep(RELEASED, `남김 ${path}: ${RELEASED}`)
  const mine = workersAt(workers, path, terminals)
  // 경로가 worker 행에 없고 띄우기 기록에만 있는 dispatch 의 행도 이 경로의 것이다
  const launchedHere = new Set(launchesAt(repo, path).map((launch) => launch.dispatch))
  const byLaunch = (row: WorkerRow) => launchedHere.has(String(row.dispatchId))
  // 읽지 못한 띄우기 기록이 이 경로를 쓰는 worker 의 것일 수 있다
  const keepUnreadOwner = (): boolean => {
    const unread = brokenOwnerReason(repo, { path, branch })
    if (unread) keep(unread, `남김 ${path}: ${unread}`)
    return unread !== null
  }
  // 머리 주석의 「기록한 검증 워크트리」. 하위 에이전트가 만들어 worker 행이 없으므로 Run 범위 판정 앞에서 본다
  if (!branch) {
    const record = verifyRecordAt(repo, path)
    // 기록이 남은 채 같은 경로를 worker 가 다시 쓰면 그 worker 의 판정을 따른다
    if (record && mine.length === 0 && launchedHere.size === 0) {
      if (keepUnreadOwner()) return
      return sweepRecordedVerify(s, path, record, skipReleaseGrace)
    }
  }
  const outsideRun = Boolean(args.run) && mine.length === 0
  const launches = outsideRun && branch && !args.guardWorktrees?.has(repo) ? launchesAt(repo, path) : []
  const orphan = launches.some((launch) => !launch.branch || launch.branch === branch)
  if (outsideRun && !orphan) {
    if (branch && !protectedReason(repo, branch, args.base)) {
      const previous = merged(repo, branch, args.base)
      if (previous.pr?.state === "MERGED" && finishStatus(repo, previous.pr.number) === "missing") {
        log(
          `FINISH-MISSING #${previous.pr.number} ${branch}: ${path} 는 이 Run 의 worker 행이 없고 머지 뒤 마무리 표시가 없다. 코디네이터가 실제 담당 Run 으로 마무리하고 남은 경로를 Run 범위 없는 정리로 확인한다`,
        )
      }
    }
    return keep("이 Run 의 워크트리가 아니다", `건너뜀 ${path}: 이 Run 의 워크트리가 아니다`)
  }
  // 머리 주석의 「다시 띄우는 중」. 옛 dispatch 를 abandon 한 뒤 새 dispatch 가 뜨기 전에는 그 경로의 dispatch 가 모두 끝나 보인다. Run 범위 밖의 경로는 앞에서 이미 건너뛴다
  const hold = relaunchHoldAt(repo, path)
  if (hold) return keep("다시 띄우는 중", `남김 ${path}: 다시 띄우는 중(옛 dispatch ${hold.dispatch}, ${hold.at} 부터). orch worker relaunch 가 새 worker 를 띄우면 풀린다`)
  if (keepQueuedWorktree()) return
  // 살아 있는 dispatch 의 워크트리는 소유 확인과 PR 조회 앞에서 건너뛴다. 워크트리가 많으면 그 조회가 정리 시간을 다 쓴다(머리 주석의 「일하는 중」)
  if (mine.some(isLive)) {
    const verdict = judge({ rows: mine, screens: readScreens(screenHandles(mine), { past: true }) })
    if (verdict.state === "taken_over") return keep("사용자 보유 터미널", `남김: 사용자 보유 터미널 (${path}). 근거: ${verdict.reason}`)
    const reason = `살아 있는 worker ${mine
      .filter(isLive)
      .map((w) => String(w.dispatchId ?? "?"))
      .join(", ")}`
    return keep(reason, `건너뜀 ${path}: ${reason}. 근거: ${verdict.reason}`)
  }
  // 머리 주석의 「끝난 dispatch 반납」. 워크트리를 남기더라도 Orca 가 거둘 수 있다고 적은 터미널은 먼저 반납한다.
  // 끊긴 worker 로 남길 dispatch 는 반납하지 않는다(「남기는 워크트리」)
  const early = args.removeKept.has(realPath(path)) ? null : heldDispatch(mine)
  releaseDispatches(
    mine.filter((w) => isFinished(w) && w.terminalState === "reclaimable" && w !== early?.row),
    args.apply,
    log,
    "",
  )
  const launched = launchedOwn(repo, mine, terminals, path)
  const taken = new Set<unknown>([...takenOverOwn(args, mine, terminals, path), ...launched])
  if (!branch) {
    let fresh: WorkerRow[]
    try {
      fresh = await args.worktreeWorkers(path, byLaunch)
    } catch (e) {
      return keepDispatchLookupError(e)
    }
    const rows = workersAt(fresh, path, terminals)
    if (keepLiveDispatch(rows) || keepLiveDispatch(fresh.filter(byLaunch))) return
    // 머리 주석의 「남기는 워크트리」 의 끊긴 worker. 브랜치가 없는 검증, 리뷰 워크트리도 같다
    const held = args.removeKept.has(realPath(path)) ? null : heldDispatch(rows)
    if (held) return keep(heldReason(held), `남김 ${path}: ${heldReason(held)}`)
    if (rows.some((row) => !isFinished(row))) {
      const reason = "끝나지 않은 dispatch 상태를 확인하지 못했다"
      return keep(reason, `남김 ${path}: ${reason}`)
    }
    const owner = await ownershipBlocker(path, taken, async () => fresh)
    if (owner) return keep(owner, `남김: ${owner} (${path})`)
    if (keepQueuedWorktree()) return
    if (throwawayOf(repo, path) !== null && keepUnreadOwner()) return
    return sweepDetached(repo, path, args, terminals, log, report, skipReleaseGrace)
  }
  const unfinished = await tempUnfinished(repo, path, args)
  if (unfinished) return keep(unfinished, `남김 ${path}: ${unfinished}`)
  const prot = protectedReason(repo, branch, args.base)
  if (prot) return keep(`${prot} (${branch})`, `건너뜀 ${path}: ${prot} (${branch})`)
  let m = merged(repo, branch, args.base, orphan)
  // PR 을 만들지 않는 일은 dispatch 가 끝나고 남긴 것이 없으면 치운다. 아니면 이유를 덧붙여 남긴다
  let byNoPr = false
  if (!orphan && !m.ok && m.noPr) {
    const why = noPrBlocker(s, branch, path, mine, terminals, taken)
    if (why === null) {
      m = { ...m, ok: true, why: BY_NO_PR }
      byNoPr = true
    } else {
      m = { ...m, why: `${m.why}. 치우지 않는 이유: ${why}` }
    }
  }
  // 머지된 PR 로 확인한 것이 아니면 지우기 전에 원격을 받아야 한다. 받는 동안 터미널의 주인이 바뀔 수 있어 아래의 확인보다 먼저 받는다
  if (m.ok && m.mergedHead === null) {
    const unread = fetchOnce(repo, args.base)
    if (unread !== null) log(`원격을 받지 못했다: ${unread}. PR 이 MERGED 인 것만 지우고 나머지는 다음 회차에 다시 판단한다`)
  }
  // 머지 없이 CLOSED 가 된 내 PR 의 끝난 dispatch 터미널. 워크트리를 남기더라도 터미널은 닫고 dispatch 를 반납한다
  const target = realPath(path)
  const dispatches = new Set(launches.map((launch) => launch.dispatch))
  const handles = new Set<unknown>(launches.flatMap((launch) => (launch.terminal ? [launch.terminal] : [])))
  const related = (row: WorkerRow): boolean => {
    const worktree = workerWorktree(row)
    return dispatches.has(String(row.dispatchId)) || (worktree !== null && under(worktree, target)) || [...rowHandles(row)].some((handle) => handles.has(handle))
  }
  const checkOrphanUse = async (): Promise<boolean> => {
    let rows: WorkerRow[]
    try {
      rows = (await args.worktreeWorkers(path, related)).filter(related)
    } catch (e) {
      keepDispatchLookupError(e)
      return false
    }
    if (keepLiveDispatch(rows)) return false
    const held = forced ? null : heldDispatch(rows, { merged: m.pr?.state === "MERGED" })
    if (held) {
      keep(heldReason(held), `남김 ${path}: ${heldReason(held)}`)
      return false
    }
    if (rows.some((row) => !isFinished(row))) {
      const reason = "끝나지 않은 dispatch 상태를 확인하지 못했다"
      keep(reason, `남김 ${path}: ${reason}`)
      return false
    }
    const current = liveTerminals()
    if (current === null) {
      keep("터미널 목록 조회 실패", `남김 ${path}: 터미널 목록 조회 실패`)
      return false
    }
    const open = current.filter((terminal) => !exitedTab(terminal) && under(terminalPath(terminal) ?? "", target)).map((terminal) => String(terminal.handle))
    if (open.length) {
      keep("살아 있는 터미널이 있다", withNext(`건너뜀 ${path}: 살아 있는 터미널이 있다`, aliasNext(current, path, open)))
      return false
    }
    terminals = current
    return true
  }
  if (orphan && m.ok && !(await checkOrphanUse())) return
  // 터미널이 worker 의 것인지 볼 행. 아래에서 모든 Run 의 새 행을 더한다
  let known = mine
  if (!orphan && (m.ok || m.pr?.state === "CLOSED")) {
    let fresh: WorkerRow[]
    try {
      fresh = await args.worktreeWorkers(path, byLaunch)
    } catch (e) {
      return keepDispatchLookupError(e)
    }
    const rows = workersAt(fresh, path, terminals)
    known = [...mine, ...rows]
    if (keepLiveDispatch(rows) || keepLiveDispatch(fresh.filter(byLaunch))) return
    // 머리 주석의 「남기는 워크트리」 의 끊긴 worker. 터미널을 닫거나 dispatch 를 반납하기 전에 본다
    const held = forced ? null : heldDispatch(rows, { merged: m.pr?.state === "MERGED" })
    if (held) return keep(heldReason(held), `남김 ${path}: ${heldReason(held)}`)
    if (args.run) args.foreign = await foreignHandles(args.run, async () => fresh)
    // 원래 user_owned 였던 예외와 기록한 터미널로 이어 쓴 external 터미널만 유지한다. owned 에서 새로 넘어간 터미널은 띄우기 기록이 있어도 닫지 않는다.
    // external 은 삭제 직전에 새로 읽은 행으로 본다. 스냅샷 뒤에 사용자가 넘겨받아 user_owned 가 됐으면 빼지 않아 소유 확인이 막는다
    const previouslyTaken = new Set([...mine.filter((row) => resourceOf(row).ownershipState === "user_owned").flatMap((row) => [...rowHandles(row)]), ...externalLaunched(repo, rows)])
    const ignored = new Set([...taken].filter((handle) => previouslyTaken.has(handle)))
    const owner = await ownershipBlocker(path, ignored, async () => fresh)
    if (owner) return keep(owner, `남김: ${owner} (${path})`)
  }
  const closing = closedOwnTerminals(s, m.pr, mine, terminals, path)
  if (!m.ok) {
    if (closing && m.pr) {
      closeForClosedPr(closing, m.pr, args.apply, log, "")
      releaseDispatches(mine, args.apply, log, "")
    }
    return keep(m.why, `남김 ${path}: ${m.why}`)
  }
  // 머리 주석의 「건너뜀」 의 안쪽 워크트리
  const inner = nestedWorktrees(repo, path)
  if (inner.length) {
    const reason = "안에 다른 워크트리가 있다"
    const using = args.apply && args.killHolders && !terminalsAt(terminals, path).length ? cwdHolders(path) : null
    const outer = using?.ok === true && using.holders.some(({ cwd }) => !inner.some((other) => under(cwd, other)))
    if (!outer) return keep(reason, `건너뜀 ${path}: ${reason}`)
  }
  // 터미널을 닫고 dispatch 를 반납하기 전에 본다. 삭제 직전에는 remove-worktree.ts 가 다시 본다
  const loss = unsaved(path, mainCheckout(repo))
  if (loss) return keep(loss, `건너뜀 ${path}: ${loss}`)
  const lost = unpushed(repo, "HEAD", args.base, m.mergedHead, m.mergedHead === null, path)
  if (lost) {
    const reason = `원격에 없는 커밋 ${lost > 0 ? lost : "확인 실패"}`
    return keep(reason, `건너뜀 ${path}: ${reason}`)
  }
  const kept = (sha: string) => {
    const near = onRemote(repo, args.base, sha) || (m.mergedHead !== null && git(repo, "merge-base", "--is-ancestor", sha, m.mergedHead).code === 0)
    return near ? { on: true as const } : inAnyPull(repo, sha)
  }
  // 전용 ref 와 브랜치 밖에서 만든 커밋이 원격에 없는 이유. 없으면 null 이다
  const unseen = (): string | null => {
    const own = worktreeRefs(repo, path, false)
    const refs = own.ok ? ownRefsCheck(own.refs, kept) : own
    if ("reason" in refs) return refs.reason
    const side = sideCheck(repo, path, kept, (sha, tips) => rewrittenInto(repo, sha, tips))
    return "reason" in side ? side.reason : null
  }
  const hidden = unseen()
  if (hidden) return keep(hidden, `건너뜀 ${path}: ${hidden}`)
  // remove-worktree.ts 에 넘겨 워크트리마다 다시 받지 않게 한다. 머지된 PR 로 확인했으면 그 명령이 원격을 보지 않는다
  const received = m.mergedHead === null ? receivedRefs(repo, args.base) : []
  if (m.mergedHead === null) {
    const reason = received.length ? remoteLoss(path, new RemoteProof(repo, received)) : notReceived(repo, args.base, "커밋이")
    if (reason) return keep(reason, `건너뜀 ${path}: ${reason}`)
  }
  if (orphan) {
    const holders = cwdHolders(path)
    if (!holders.ok) return keep(holders.error, `남김 ${path}: ${holders.error}`)
    const pids = holders.holders.map(({ pid }) => String(pid))
    if (pids.length) {
      const reason = `그 경로를 쓰는 프로세스 ${pids.length} 개(${describe(pids, REAL_HOST)})`
      return keep(reason, `건너뜀 ${path}: ${reason}`)
    }
    // 워크트리를 지운 뒤 라벨 회수가 지울 컨테이너는 막는 이유에서 뺀다(lib/cleanup/docker.ts 의 dockerWorktreeBlocker).
    // worker 목록을 읽지 못하면 빼지 않아 지금처럼 막는다
    let own: Reclaim[] = []
    const candidates = reclaimCandidates(repo, { worktree: target })
    if (candidates.length) {
      try {
        own = finishedReclaims(candidates, await args.allWorkers(), () => true)
      } catch (e) {
        if (!(e instanceof LookupError)) throw e
      }
    }
    // 설정을 읽지 못하면 남길 프로젝트를 알 수 없어 라벨 컨테이너도 빼지 않고 막는다. 설정 오류는 Docker 단계가 알린다
    let shared: string[] = []
    try {
      shared = sharedProjects(loadConfig(repo))
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e
      own = []
    }
    // dockerWorktreeBlocker 는 목록을 읽지 못했을 때만 log 를 부른다. 그 줄은 컨테이너가 없다고 보고 지울 때만 낸다
    const unread: string[] = []
    const reason =
      dockerWorktreeBlocker(target, (line) => unread.push(line), own, undefined, { sharedProjects: shared }) ?? (unread.length ? unreadDockerReason(path, unreadDockerDetail(unread[0])) : null)
    if (reason) return keep(reason, `남김 ${path}: ${reason}`)
    for (const line of unread) log(line)
  }
  const alive = new Set(terminals.filter((t) => !exitedTab(t)).map((t) => t.handle ?? null))
  // PR 이 MERGED 면 끝난 worker 의 세션 터미널이 남아 있어도 살아 있다고 보지 않는다. 아래에서 그 터미널을 닫는다.
  // 머지 없이 CLOSED 가 된 내 PR(closing)도 그 dispatch 의 터미널을 아래에서 닫으므로 같게 다룬다.
  // PR 없이 끝난 워크트리는 lib/worker/worker-state.ts 의 판정이 그 터미널 화면까지 보고 done 으로 정했다
  const byPr = m.why === BY_PR
  // 터미널을 모두 닫고 치우는 판정. 남은 프로세스를 끄는 것도 이때뿐이다
  const byDone = !orphan && (byPr || byNoPr)
  const live = mine.filter((w) => !byDone && closing === null && alive.has(w.agentTerminalHandle ?? null))
  if (live.length) {
    const reason = `살아 있는 worker ${live.map((w) => String(w.dispatchId ?? "?")).join(", ")}`
    return keep(reason, `건너뜀 ${path}: ${reason}`)
  }
  const theirs = foreignAt(args, mine, terminals, path)
  if (theirs.length) {
    const what = args.foreign !== null ? "다른 Run 의 worker 터미널" : "다른 Run 의 것인지 확인하지 못한 터미널"
    const reason = `${what} ${theirs.join(", ")}`
    return keep(reason, `건너뜀 ${path}: ${reason}. 그 Run 의 코디네이터가 정리한다`)
  }
  const closable = closing ?? []
  const blocking = byDone ? [] : openAt(terminals, path).filter((h) => !closable.includes(h))
  if (blocking.length) {
    const reason = "살아 있는 터미널이 있다. 끝난 워크트리(PR MERGED, PR 없이 끝남)가 아니면 터미널을 닫지 않는다"
    return keep(reason, withNext(`건너뜀 ${path}: ${reason}`, aliasNext(terminals, path, blocking)))
  }
  const unproven = byDone
    ? unprovenAt(
        terminals.filter((t) => !exitedTab(t)),
        path,
        known,
      )
    : []
  if (unproven.length) {
    const reason = `살아 있는 터미널이 있다. 워크트리와 다른 표기의 경로로 열렸고 worker 의 것인지 확인하지 못했다 (${unproven.join(", ")})`
    return keep(reason, withNext(`건너뜀 ${path}: ${reason}`, aliasNext(terminals, path, unproven)))
  }
  // 유예 없이 지우는 것은 PR 이 MERGED 인 worker 워크트리와 --remove-kept 로 지목한 것뿐이다. 나머지는 주인 없는 것의 판정(orphans.ts)이 하루를 기다렸다 지운다.
  // 끝난 worker 의 터미널을 두면 그 판정이 주인이 있다고 보므로 여기서 닫는다. 사용자가 연 셸은 worker 행이 가리키지 않아 닫지 않는다
  if (!forced && !(byPr && (known.length || launchedHere.size))) {
    const own = new Set<unknown>(known.flatMap((row) => [...rowHandles(row)]))
    if (!skipReleaseGrace && byNoPr)
      closeTerminals(
        terminalsAt(terminals, path).filter((handle) => own.has(handle)),
        args.apply,
        log,
      )
    else if (!skipReleaseGrace && closing && m.pr) closeForClosedPr(closing, m.pr, args.apply, log, "  ")
    releaseDispatches(mine, args.apply, log, "  ")
    const reason = `${m.why}. 바로 지우지 않고 주인 없는 것의 판정(--orphans)에 맡긴다`
    return keep(reason, `남김 ${path}: ${reason}`)
  }

  if (keepUnreadOwner()) return
  // 머지를 기다리던 마무리가 여기서 끝날 수 있다. 다음 정리가 누락을 확인할 때까지 작업 폴더를 둔다.
  const finish = byPr && m.pr ? finishStatus(repo, m.pr.number) : null
  if (finish === "running") return keep("마무리가 머지를 기다리는 중", `남김 ${path}: 마무리가 머지를 기다리는 중`)
  log(`정리 ${path} (${branch}, ${m.why})`)
  // 머리 주석의 「마무리 빠짐」
  if (m.pr && finish === "missing") {
    log(`FINISH-MISSING #${m.pr.number} ${branch}: 머지 뒤 마무리(finish-pr)가 돈 적이 없다. 배포 확인, 업무 완료, 보드 done 이 빠졌을 수 있다`)
  }
  let look = ""
  if (args.apply) {
    // 터미널을 닫고 dispatch 를 반납한 뒤에 거부되면 터미널 없는 워크트리가 남으므로 그 앞에서 묻는다
    const input: Json = { worktree: path, branch }
    if (m.pr) input.pr = prInput(m.pr)
    const worker = mine.find((w) => truthy(w.dispatchId))
    if (worker) input.worker = workerInput(worker, path)
    const verdict = await fire("before-cleanup", input, { repo, base: args.base, run: args.run, out: log })
    if (verdict.result !== "pass" && verdict.result !== "none") return keep(KEPT_BY_HOOK, `남김 ${path}: ${KEPT_BY_HOOK}`)
    // 핸들러가 도는 사이 띄우기 기록이 깨졌을 수 있다. 이 뒤에 깨진 것은 삭제 명령이 지우기 바로 앞에서 본다
    if (keepUnreadOwner()) return
    // 핸들러가 이 워크트리에만 남는 커밋을 만들었을 수 있다. 이 뒤에 생긴 것은 삭제 명령이 look 으로 알아본다
    const now = lookAt(repo, path)
    const late = now.ok ? unseen() : now.reason
    if (late) return keep(late, `남김 ${path}: ${late}`)
    if (now.ok) look = now.value
  }
  const plan = remotePlan(repo, branch, m.pr)
  // 경로의 터미널은 끝난 워크트리(PR MERGED, PR 없이 끝남)일 때만 모두 닫는다. cherry 로만 판정한 브랜치는 막 만든 브랜치일 수 있다.
  // 머지 없이 CLOSED 가 된 내 PR 이면 그 dispatch 가 쓴 터미널만 닫는다
  // 끝난 탭은 위의 확인에서 열린 터미널로 세지 않았다. 셸이 다시 열렸으면 다른 터미널을 닫기 전에 멈춘다
  const seen = terminals
  if (!(await releaseStillAllowsCleanup(repo, path, args, skipReleaseGrace))) return keep(RELEASED, `남김 ${path}: ${RELEASED}`)
  if (!skipReleaseGrace) {
    const revived = closeExitedTabs(seen, path, args.apply, log)
    if (revived) return keep(revived, `남김 ${path}: ${revived}`)
    if (byDone) closeTerminals(openAt(seen, path), args.apply, log)
    else if (closing && m.pr) {
      // 끝난 탭은 위에서 이미 닫았다
      const tabs = exitedAt(seen, path)
      const left = closing.filter((handle) => !tabs.includes(handle))
      closeForClosedPr(left, m.pr, args.apply, log, "  ")
    }
  }
  releaseDispatches(mine, args.apply, log, "  ")
  // 남은 프로세스를 끌지 정하는 판정. 터미널은 위에서 닫으므로 화면은 보지 않는다. PR 없이 끝난 워크트리는 화면까지 보고 이미 done 이다
  const finished = byDone ? judge({ rows: mine, pr: byPr ? (m.pr ?? { state: "MERGED" }) : "none", ahead: 0 }) : null
  if (!args.apply) {
    const pids = holderPids(path, REAL_HOST)
    if (skipReleaseGrace && pids.length) return keep(RELEASED, `남김 ${path}: ${RELEASED}`)
    if (pids.length && byDone && onlyIdleShells(pids, REAL_HOST)) {
      log(`  남은 프로세스 ${pids.length} 개가 유휴 셸뿐이면 그 Orca 터미널을 닫고 다시 시도한다`)
    } else if (pids.length && args.killHolders) {
      const blocker = killBlocker(finished, path, false)
      log(`  터미널을 닫은 뒤에도 프로세스 ${pids.length} 개가 남으면 ` + (blocker ? `다음 실행으로 미룬다. 끄지 않는 이유: ${blocker}` : "TERM, HUP, KILL 순으로 끈다"))
    } else if (pids.length) {
      log(`  터미널을 닫은 뒤에도 프로세스 ${pids.length} 개가 남으면 다음 실행으로 미룬다`)
    }
    log(`  worktree 와 로컬 브랜치를 지울 것 ${branch}`)
    planRemoval(report, path, true)
    remotes.push({ branch, plan })
    if (forced || !specsKept(s, m.pr)) {
      const specGuard = specsDir ? await liveSpecsAllRuns(args) : null
      trashLaunchedSpecs(repo, specsDir, path, branch, false, log, specGuard, args.trash)
      deleteSpecFiles(specsDir, name, false, log, specGuard, branch, m.pr, args.trash)
    }
    return
  }

  let next: string | null = null
  let pids = skipReleaseGrace ? holderPids(path, REAL_HOST) : await waitFree(path, args.wait, args.pollInterval)
  if (skipReleaseGrace && pids.length) return keep(RELEASED, `남김 ${path}: ${RELEASED}`)
  if (pids.length && byDone && onlyIdleShells(pids, REAL_HOST)) {
    // worker 를 반납한 뒤나 워크트리를 화면에서 열 때 Orca 가 띄운 빈 셸이 폴더를 붙잡는다. 터미널과 worker 를 다시 읽어 그 터미널을 닫는다.
    // 소유 상태는 캐시를 거치지 않고 새로 읽는다. 기다리는 사이 사용자가 넘겨받았을 수 있다
    const again = await ownershipBlocker(path, taken, () => args.worktreeWorkers(path))
    if (again) return keep(again, `남김: ${again} (${path})`)
    const listed = liveTerminals() ?? []
    const unproven = unprovenAt(listed, path, known)
    next = aliasNext(listed, path, unproven)
    // idleShellVerdict 는 경로를 글자로 비교하므로 양쪽을 실제 경로로 준다
    const shells = listed.map((t) => ({ ...t, worktreePath: terminalPath(t) }))
    const verdict = unproven.length
      ? { keep: `다른 표기의 경로로 열려 worker 의 것인지 확인하지 못한 터미널 ${unproven.join(", ")}` }
      : idleShellVerdict({ path: target, terminals: shells, holders: holdersOf(path, REAL_HOST), claimed: args.foreign ?? new Set() })
    let told = false
    const close = (handle: string) => {
      if (!told) log(`  남은 프로세스 ${pids.length} 개가 유휴 셸뿐이다. Orca 터미널을 닫고 다시 시도한다`)
      told = true
      closeTerminals([handle], true, log, "유휴 셸 터미널")
    }
    if ("keep" in verdict) log(`  유휴 셸 터미널을 닫지 않는다: ${verdict.keep}`)
    else {
      // 닫다가 멈췄으면 남은 프로세스를 끄지도 지우지도 않는다. 다시 열린 셸은 다른 폴더에 있을 수 있어 프로세스로는 보이지 않는다
      const kept = closeRechecked(verdict, close)
      if (kept) return keep(kept, `남김 ${path}: ${kept}`)
      pids = await waitFree(path, args.wait, args.pollInterval)
    }
  }
  if (pids.length && args.killHolders && !orphan) {
    const blocker = killBlocker(finished, path)
    if (blocker) {
      log(`  남은 프로세스를 끄지 않는다: ${blocker}`)
    } else {
      // 프로세스의 작업 폴더는 실제 이름으로 오므로 안쪽 워크트리도 실제 이름으로 준다
      pids = await stopHolders(path, nestedWorktrees(repo, path), args.wait, log, args.pollInterval)
    }
  }
  const hooks = sessionEndHooks(pids, REAL_HOST)
  if (hooks.length) {
    log(`  OMC session-end hook ${hooks.join(", ")} 은 끄지 않는다. remove-worktree.ts 가 끝날 때까지 기다린다`)
    pids = pids.filter((pid) => !hooks.includes(pid))
  }
  if (pids.length) {
    const reason = `그 경로를 쓰는 프로세스 ${pids.length} 개(${describe(pids, REAL_HOST)})`
    log(withNext(`  건너뜀: ${reason}. 다음 실행에서 다시 시도한다`, next))
    report.skipped.push({ path, reason })
    return
  }
  if (keepQueuedWorktree()) return
  if (orphan && !(await checkOrphanUse())) return
  if (nestedWorktrees(repo, path).length) return keep("안에 다른 워크트리가 있다", `건너뜀 ${path}: 안에 다른 워크트리가 있다`)
  if (!(await releaseStillAllowsCleanup(repo, path, args, skipReleaseGrace))) return keep(RELEASED, `남김 ${path}: ${RELEASED}`)
  const used = skipReleaseGrace ? null : usedAfterTabs(seen, path)
  if (used) return keep(used, `남김 ${path}: ${used}`)
  // after-cleanup 은 저장소의 정리가 끝난 뒤 cleanup-sweep.ts 가 한 번 낸다. 워크트리마다 또 나지 않게 한다
  const removeArgs = [path, "--delete-branch", "--skip-event", "--look", look, ...(m.mergedHead ? ["--merged-head", m.mergedHead] : [])]
  if (args.notMain !== undefined) removeArgs.push("--not-main", args.notMain)
  for (const ref of received) removeArgs.push("--fetched", ref)
  // remove-worktree.ts 는 OMC session-end hook 이 끝나기를 ORCH_HOOK_WAIT 초(기본 180)까지 기다린다
  const removed = await removeWorktree(removeArgs, args.removeTimeoutSec, skipReleaseGrace)
  const said = removed.out || removed.err
  log(`  ${said.replaceAll("\n", "\n  ")}`)
  if (removed.code !== 0) {
    report.skipped.push({ path, reason: said })
    return
  }
  report.removed.push(path)
  remotes.push({ branch, plan })
  if (forced || !specsKept(s, m.pr)) {
    const specGuard = specsDir ? await liveSpecsAllRuns(args) : null
    trashLaunchedSpecs(repo, specsDir, path, branch, true, log, specGuard, args.trash)
    deleteSpecFiles(specsDir, name, true, log, specGuard, branch, m.pr, args.trash)
  }
}

export async function cleanupWorktrees(ctx: StepContext, state: StepState): Promise<StepResult> {
  // 검증 워크트리를 하나라도 지우기 전에 겹친 것을 적는다. 지운 뒤에는 겹쳤다는 것을 알 수 없다
  state.overlaps = verifyOverlaps(ctx.repo, ctx.args)
  const { repo, args, workers, terminals, log } = ctx
  const s: Sweep = { repo, args, workers, log, ...state, marks: lockedWorktrees(repo) }
  const remotes: BranchRemote[] = []
  try {
    for (const [path, branch] of state.listed) {
      try {
        await sweepWorktree(s, path, branch, terminals, remotes)
      } catch (e) {
        // 쓰는 프로세스를 모르면 그 워크트리만 남기고 다음으로 간다
        if (!(e instanceof HolderLookupError)) throw e
        log(`남김 ${path}: ${e.message}`)
        s.report.skipped.push({ path, reason: e.message })
      }
    }
  } finally {
    // 도중에 오류로 끝나도 이미 지운 워크트리의 원격 브랜치는 정리한다. 다음 실행은 로컬 브랜치가 없어 찾지 못한다
    if (remotes.length) {
      const heads = openHeadsNow(repo)
      for (const { branch, plan } of remotes) {
        // 로컬 브랜치를 남겼으면 원격도 남긴다. 열린 PR 의 head 라는 줄만 내고, 나머지는 로컬 브랜치를 정리하는 단계(branches.ts)가 둘을 함께 판정한다
        const left = args.apply && branchTip(repo, branch) !== ""
        const names = left ? plan.names.filter((name) => openHeadReason(heads, [name])) : plan.names
        deleteRemote(repo, { ...plan, names }, heads, args.base, args.apply, log)
      }
    }
  }
  dropVanishedVerify(repo, args, log)
  tidyTempRecords(repo, args, log)
  await sweepResidue(s, terminals)
  const remaining = new Set(worktrees(repo).map(([path, branch]) => branch || rebasingBranch(path)))
  remaining.add(git(repo, "branch", "--show-current").out || rebasingBranch(repo))
  return { report: s.report, remaining }
}

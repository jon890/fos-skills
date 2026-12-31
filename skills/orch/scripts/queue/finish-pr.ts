// PR 하나의 머지 뒤 마무리를 끝까지 한다: worker 정리, 배포 확인, 마지막 PR 판정, after-deploy 이벤트(업무 완료), 보드 done.
//
// 머지 큐(`merge_queue.ts`)를 건 자리에서 PR 마다 함께 건다. 보통은 `merge-with-finish.ts` 가 대신 건다.
// 코디네이터가 머지 뒤 단계를 잊거나, 정리가 GitHub 상태 반영보다 먼저 돌아 워크트리가 남는 일을 막는다.
//
// 사용법:
//     finish-pr.ts PR [--complete | --intermediate] [--repo DIR] [--config FILE] [옵션...]
//
//     1. PR 이 MERGED 가 될 때까지 기다린다(--merge-timeout). 머지 없이 닫히면 FINISH-FAIL 이다
//        기다리는 동안 다시 돌기 표시가 들어오면(merge-with-finish 가 같은 PR 을 다시 걸었다) 표시를 지우고 기한을 그때부터 다시 잰다(--pid-file 일 때만)
//        fork PR(isCrossRepository)이면 단계 2 의 알림, 단계 4 의 워크트리와 브랜치 정리, 단계 7 의 브랜치 지시서 옮기기를 건너뛰고
//        보드 항목도 브랜치로 찾지 않는다. 단계 6 의 판정도 브랜치 이름을 보지 않고 제목과 보드의 업무 번호로만 한다. 브랜치 이름이 같은 이 컴퓨터의 worker 는 이 PR 과 상관없다
//        머지된 것을 gh 로 직접 확인한 뒤에야 정리한다. 머지 직후 `cleanup-sweep.ts` 는 GitHub 상태가 아직
//        반영되지 않아 「살아 있는 터미널」 로 건너뛰고 워크트리를 남긴 적이 있다
//     2. 그 PR 브랜치의 워크트리에 살아 있는 dispatch(lib/worker/workers.ts 의 workerFor, LIVE_DISPATCH)가 있으면
//        먼저 worker 가 직접 머지를 확인하고 끝낼 시간을 준다. 최대 90초, 확인 주기 두 번과 전체 대기의 절반을 넘기지 않는다.
//        worker 는 --run 의 Run 에서 먼저 찾고, 없거나 --run 이 없으면 다른 Run 에서 그 워크트리의 살아 있는 행(lib/worker/worker-state.ts 의 isLive)을 찾는다.
//        코디네이터가 없는 옛 Run 의 worker 는 완료 보고가 닿지 않아 dispatch 가 살아 있는 채 남고, 정리가 그 워크트리를 건너뛴다(PR #1094).
//        다른 워크트리의 worker 는 찾지도 알리지도 않는다.
//        그래도 살아 있으면 `send-to-worker --dispatch <id> --body "PR #<N> 이 MERGED 됐다(머지 커밋 <SHA>). ..." [--run <run>]` 으로 알린다.
//        머지된 줄 모르고 기다리는 worker 의 dispatch 가 살아 있으면 정리가 그 워크트리를 「살아 있는 worker」 로 건너뛴다.
//        알리기 전후를 합쳐 --worker-done-timeout 동안 --poll-interval 마다 worker-list 로 그 dispatch 가 끝났는지 본다.
//        끝났다는 판정은 lib/pr/last-pr.ts 의 dispatchFinished(completed, failed, canceled)뿐이다. 살아 있지 않아도 abandoned 나 모르는 상태이면
//        `<dispatch> 의 상태(...)가 끝남이 아니라 종료를 확인하지 못했다` 를 남기고 기다리지 않는다(항목을 닫는 근거로 쓰지 않는다).
//        끝나면 `worker 끝남: <dispatch> (<상태>)` 를 남긴다. 알린 뒤 시간이 지났는데 worker 가 턴을 끝내고 입력을 기다리면
//        (worker-show 의 projection.stage.activity 가 done 이고 backgroundWait 가 없다) `worker-stop` 으로 멈추고
//        `worker 멈춤: <dispatch> ...` 과 멈춘 상태의 `worker 끝남` 을 남긴다. 작업 중이거나 확인하지 못하면 멈추지 않고
//        `worker 남음: <dispatch> 가 아직 살아 있다 ...` 를 남긴다. 어느 쪽이든 정리로 넘어간다.
//        보내지 못했으면(send-to-worker 의 1, 3, Orca 가 거절한 5 같은 것) 기다리지 않는다. 1 은 메인 가드의 거절이나 보내기 준비의 실패라 보내기 전에 멈춘 것이다.
//        갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) `머지 알림이 갔는지 모른다(<까닭>)` 를 남기고 알린 worker 처럼 기다린다. 시간 초과, 4, Orca 가 받았지만 메시지 id 나 응답을 읽지 못한 5 다.
//        글을 넣기 전에 시한이 끝난 124 는 보내지 못한 것이다. 한도 화면이나 선택 창이라 보내지 않은 6 은 예외로, 같은 --worker-done-timeout 안에서
//        보낼 수 있을 때까지 다시 보낸다. 시간이 지나도 6 이면 `머지를 알리지 못했다` 를 남기고, 알린 worker 와 같은 기준으로 멈추되 `worker 멈춤` 줄에 알리지 못했다고 적는다. worker 목록을 읽지 못하면 알리지 않고 그 사실을 남긴다.
//        Codex 주간 상한이라 거절한 6 은 다시 보내지도 기다리지도 않는다. 입력을 기다리는 worker 면 바로 멈춘다.
//        출력 줄은 `notify: ` 로 시작한다
//     3. worker 종료 대기 뒤 lib/usage/routing-log.ts로 PR 관측값을 기록한다. 기록 실패는 정리를 막지 않는다.
//        GitHub 조회 한도에 걸리면 줄을 쓰지 않는다. 단일 worker 종료를 확인하고 실행권이 있으면 다음 전체 정리가 재시도를 판단한다.
//     4. 그 PR 브랜치의 worker 를 정리한다. `cleanup-sweep.ts --apply` 가 dispatch 해제, 터미널 닫기,
//        워크트리와 브랜치 삭제를 맡고, 이 명령은 그 브랜치의 워크트리가 사라졌는지 확인하며 다시 시도한다.
//        배포 확인보다 먼저 한다. 기능 PR 도 같다
//        이어서 <orch>/from-workers/pr-<PR 번호>/ 만 휴지통으로 옮긴다. 규칙 밖의 옛 파일은 개수만 알리고 남긴다.
//        worker 정리가 끝나지 않으면 FINISH-FAIL 로 끝내고 원본을 남긴다. 휴지통 이동만 실패하면 경고하고 계속한다.
//        git 조회를 재시도해도 워크트리나 브랜치 존재를 확인하지 못하면 산출물을 남기고 FINISH-FAIL 이다.
//     5. --deploy-workflow 와 --deploy-branch 를 주면, 머지 커밋을 조상으로 가진 커밋의 배포 실행이
//        성공할 때까지 기다린다(--deploy-timeout). 뒤 커밋의 배포에 합쳐져 머지 커밋의 실행이 skipped 나
//        cancelled 로 끝나도 뒤 커밋의 실행이 성공하면 성공이다. skipped 만 남으면 배포 브랜치의 원격 끝 커밋으로 판정한다.
//        끝 커밋이 뒤 커밋이면 `배포 판정: 뒤 커밋 <sha> 에 포함됨, 그 배포를 기다린다` 를 남기고 기다리고,
//        끝 커밋의 실행도 skipped 면 `배포 실패 <sha> (근거: 배포가 건너뛰어졌다)` 로 끝낸다.
//        판정은 core/deploy.ts 의 deployVerdict 가 소유한다
//     6. 이 PR 이 업무의 마지막 PR 인지 판정하고 `마지막 PR 판정: <마지막|중간>(근거)` 한 줄을 낸다(아래 「마지막 PR 판정」).
//        배포가 실패하거나 시간이 지나도 판정한다
//     7. --specs-dir 를 줬고 마지막 PR 이면 `브랜치:` 줄이 그 브랜치인 spec-*.md 를 휴지통으로 옮긴다.
//        옮기기는 lib/spec/spec.ts 의 deleteSpecs 한 경로다. 바로 지우지 않는다. 휴지통은 cleanupTrashDir 다
//        (ORCH_TRASH_ROOT 또는 ~/.Trash 아래 orch-cleanup-<날짜>. cleanup-sweep 의 --trash 기본과 같다).
//        살아 있는 dispatch(--run 의 Run, 없으면 모든 Run)가 쓰는 지시서와,
//        그 목록을 읽지 못한 실행에서는 옮기지 않는다. 지시서 폴더가 orch 루트 밖이어도 옮긴다.
//        중간 PR 이면 지시서는 남긴다. 업무 하나가 PR 여럿이면 다음 PR 에도 지시서를 쓴다
//        마지막과 중간 모두, --specs-dir 와 상관없이 <orch 루트>/specs 의 이 PR 의 충돌 후속 지시서(spec-conflict-<PR>.md 와
//        옛 이름 spec-conflict-<PR>-<base SHA 앞 8자리>.md, lib/pr/conflicts.ts 의 conflictSpecFiles)를 같은 deleteSpecs 로 옮긴다.
//        그 PR 이 머지되면 쓸모가 없다. 옮길 것이 없으면 살아 있는 지시서 목록도 읽지 않는다
//     8. after-deploy 이벤트를 낸다. 배포가 실패하거나 시간이 지나도 낸다. 핸들러는 입력의 deploy 로 스스로 판단한다
//     9. 배포가 실패하거나 시간이 지났으면 보드를 건드리지 않고 FINISH-FAIL 이다
//     10. 보드 항목을 고친다(아래 「보드 항목」)
//
// 기능 PR 도 PR 본문의 완료 근거 글을 읽어 마무리를 막거나 배포 뒤 할 일을 만들지 않는다(사용자 결정 2026-11-24).
//     배포 뒤 할 일 목록(lib/advance/followups.ts)에 그 PR 의 끝나지 않은 항목이 이미 있으면 단계 6 의 판정 뒤 지시서, 업무 완료(after-deploy),
//     보드를 남기고 FINISH-DONE 이다(배포가 실패했거나 from-workers 정리가 남았으면 FINISH-FAIL). 목록이 깨졌거나 다른 명령이 옮겨 둔 깨진 목록이 남아 있으면
//     할 일이 없다고 보지 않고 같은 것들을 남긴 채 FINISH-FAIL 이다. 목록을 되살리거나 치우고 다시 실행하면 이어 간다.
//     `orch followup done <PR>` 이 항목을 끝내고 이 마무리를 다시 띄우면 나머지를 이어 간다
//
// 마무리 표시: 시작할 때 lib/queue/finish-marks.ts 로 그 PR 에 마무리가 돈 것을 남긴다. cleanup-sweep 이 머지된 워크트리를 치울 때
//     이 표시가 없거나 큐가 머지를 확인하기 전에 실패했으면 FINISH-MISSING 을 낸다(`gh pr merge` 로 바로 머지해 마무리가 빠진 PR). 시작 표시와 회차를 모두 남기지 못하면 머지 대기 기한까지 재시도하고 실패를 알린다
//
// 마지막 PR 판정:
//     --complete(merge-with-finish 의 `PR!`)면 마지막, --intermediate(`PR~`)면 중간이다. 둘 다 없으면 lib/pr/last-pr.ts 의 judgeLastPr 로
//     판정한다. 규칙은 --task-pattern, --spec-task-pattern, --specs-dir 이고 조건은 그 모듈의 머리 주석이 소유한다.
//     판정하지 못하면 중간 PR 로 본다. 업무를 일찍 완료하는 것이 늦게 완료하는 것보다 되돌리기 어렵다.
//     단 보드 항목은 판정하지 못했어도(gh 조회 실패는 제외) lib/pr/last-pr.ts 의 closeUnjudged 조건을 모두 만족하면 마지막 PR 로 닫는다.
//     board-sync.ts 와 같은 조건이다. 업무 번호 규칙이 없는 저장소의 PR 하나짜리 일이 머지 뒤에도 doing 으로 남지 않게 한다.
//     작업 중인 구현·후속 worker 만 센다. 그 가운데 tellMerged 가 종료를 확인한 dispatch 의 줄은 뺀다(그 줄의 pr 이 비었거나 이 PR 이다).
//     옛 단계 항목에 한 단계만 남았어도 머지가 그 단계의 일인지 알 수 없으면 남긴다.
//     연동 요청의 항목은 last_of_task 와 지시서 정리를 항목을 닫을 수 있는지로 정하되, 마지막 PR 이 아니라고 판정했으면 거짓이다.
//     --intermediate 만 예외로, 이번에 반영해 항목을 닫거나 이미 닫은 항목을 다시 마무리하면 참이다(열어 둔 항목을 다시 실행해 닫으면 거짓).
//     근거 줄의 예: `마지막 PR 판정: 중간(업무 PROJ-12, 남은 PR #31 #33, 남은 지시서 spec-b.md)`
//
// 보드 항목:
//     --board-id 를 주면 판정과 상관없이 그 항목을 done 으로 바꾼다. 끝나지 않은 wait 단계가 있으면 닫지 않고 알리며, 그 경우는 실패가 아니다.
//     없으면 보드 파일(lib/board/board.ts 의 findBoardItems)에서 pr 칸에 이 PR 이 든 항목을 찾고, 없으면 pr 칸이 빈 항목 가운데
//     branch 가 PR 브랜치이거나 worktree 가 그 브랜치의 워크트리 이름(정리 전에 읽는다)인 항목을 찾는다.
//     브랜치로 찾을 때 done 항목과 merged-pr 에 이미 이 PR 이 든 항목은 뺀다.
//     마지막 PR 이어도 머지 자체가 할 일이거나 머지 조건뿐인 줄만 끝낸다. 할 일이 남은 대기는 표시만 떼고 번호만 언급한 줄도 남긴다.
//     남은 단계가 없을 때만 done 으로 바꾼다. 중간 PR 이면 lib/board/board-ops.ts 의 intermediateOps 로 머지 단계를 끝내고,
//     하위 항목에 `남은 일: PR #31, 지시서 spec-b.md` 한 줄을 두고, pr 칸을 비우고 merged-pr 에 적는다.
//     merged-pr 에 적은 PR 은 board-sync.ts 가 다시 판정하지 않으므로 --intermediate 가 덮이지 않는다.
//     찾은 항목이 둘 이상이면 어느 것인지 알 수 없어 건너뛴다
//     보드 파일이 있는데 항목을 찾지 못하면 한 줄로 알린다(번호가 같은 다른 저장소의 항목이 있으면 그 id 도). 항목 없이 연 PR 도 정상이라 종료 코드는 바꾸지 않는다
//     보드를 읽을 수 없으면 worker 와 산출물 정리까지 진행하고 보드와 요청을 열어 둔 채 FINISH-FAIL 이다
//     마일스톤 항목(stages 칸이 있다, lib/board/milestones.ts)은 위 대신 lib/board/board-ops.ts 의 mergedOps 로 [pr], [merge] 단계와 배포가 성공했으면 [deploy] 단계를 끝낸다.
//     판정하지 못한 PR 은 중간 PR 로 본다. 마지막 PR 이 done 지점(board.done_after, 기본 merge)에 닿았고 그 뒤에 끝나지 않은 수동 단계가 없을 때만
//     done 으로 바꾸고, 아니면 doing 으로 두고 PR 을 merged-pr 에 적는다.
//     마지막 PR 은 pr 칸에 남겨 board-release.ts 가 찾게 한다. 중간 PR 은 pr 칸을 비우고 merged-pr 에 쌓는다
//     머지를 반영하는 보드 명령에는 --auto merge:<PR> 를 붙여 orch board undo 로 되돌릴 수 있게 한다(PR 잇기는 붙이지 않는다).
//     그 항목의 auto-undone 에 이 PR 이 있으면(되돌린 PR) 항목을 고치지 않는다
//     그 항목이 이 PR 을 제외했으면(orch board ignore) 항목을 고르지 않는다. 요청 기록의 PR 주소로 찾은 항목도 같고, 그 요청을 완료로 보내지 않는다
//
//     업무 완료는 hooks/after-deploy.ts 가 이벤트의 last_of_task 와 deploy 를 보고 처리한다.
//
// 요청 완료: 마지막 PR, 기능 단계 진행, 또는 미판정 PR 의 보드 종료 조건으로 항목을 닫으면,
//     FINISH-DONE 직전에 받은 요청의 항목인지 확인한다(lib/coordinator/requests.ts 의 requestOfItem). 항목을 닫았으면 요청을 done 으로 바꾸고
//     답 대상에 완료를 보낸다(lib/coordinator/requests.ts 의 answerRequest). REQUEST-DONE <번호> to=<Run> 을 낸다.
//     미판정 PR 의 자동 완료 이유에는 머지한 PR 번호와 제목(제목이 없으면 머지 커밋)을 적는다.
//     항목이 열려 있거나, 끝나지 않은 wait 단계 때문에 닫지 못했거나, 미판정 PR 에서 --board-id 로 닫기를 강제하면 REQUEST-OPEN <번호> 줄을 낸다.
//     연동 요청의 합친 기능 항목을 남은 일 때문에 열어 두면 REQUEST-OPEN 줄에 다시 실행할 명령을 적는다. 다시 실행하면 남은 일을 다시 보고 닫는다.
//     이미 끝난 요청은 건드리지 않는다. 보내지 못하면 REQUEST-DONE-FAIL <번호> <이유> 를 내고 기록에 pending_done 을 남긴다.
//     루프의 steps/requests.ts 가 다음 틱에 다시 보낸다. 마무리는 그대로 FINISH-DONE 이다
//     자동 완료는 지식 점검으로 막지 않는다(고를 후보가 없으면 결과 요약에 「지식 후보 기록 없음」). 사람에게 직접 닫으라고 안내하는 줄에는
//     지식 옵션(--knowledge <후보 id> 나 --no-knowledge "<이유>")을 함께 보인다. 옵션 없이 직접 닫으면 orch request 가 종료 코드 4 로 막는다
//
// 이벤트 입력(lib/coordinator/events.ts 머리 주석의 「이벤트별 필드」): pr, merge_commit, deploy(success, failure, timeout, none),
//     last_of_task(마지막 PR 판정), task_number(판정에 쓴 업무 번호, 없으면 null). base 는 PR 의 base, run 은 --run(없으면 null)이다.
//     hooks.timeouts.after-deploy 는 머지와 배포를 기다리기 전에 검사한다.
//
// 실패로 남기는 것(이것들이 있어도 보드 done 은 돌고 마지막 줄이 FINISH-FAIL 이다):
//     after-deploy 핸들러가 실패하거나 시간을 넘겼다,
//     보드 명령이 실패했다
//
// 짧은 출력(진입점의 orch queue finish, lib/output.ts): 시각 붙은 진행 줄 대신 `LAST-PR <마지막|중간>` 과 끝 줄 `FINISH-DONE` 이나
//     `FINISH-FAIL <이유>`(이유는 fail 에 준 것, 없으면 마지막 진행 줄)를 낸다. HOOK-FAIL 같은 판정 줄은 그대로다.
//
// 옵션 (저장소마다 다른 값이다. --config 의 JSON 키는 옵션 이름의 하이픈을 밑줄로 바꾼 것이다):
//     --repo DIR            대상 저장소. 기본은 현재 디렉터리. git 작업 트리 안의 디렉터리가 아니면 사용법 오류다(lib/git.ts 의 repoArgProblem)
//     --config FILE         옵션 값을 담은 JSON. 「finish」 절을 읽는다. 없으면 <orch 작업 폴더>/config.json 이 있을 때 쓴다. 명령줄이 우선한다.
//                           sweep_arg 는 설정의 목록 뒤에 명령줄의 값을 잇는다
//     --gh-host HOST        gh 와 git 에 줄 GH_HOST (예: github.example.com). 없으면 gh 가 정한다
//     --run RUN_ID          worker 를 먼저 찾을 Orca Run. 정리 스크립트에도 넘긴다. 없으면 dispatch 해제는 건너뛰고 터미널만 경로로 찾는다
//     --base-branch NAME    cleanup-sweep.ts 의 --base
//     --sweep-arg ARG       cleanup-sweep.ts 에 더 넘길 인자. 하나씩 준다. 값이 `-` 로 시작하면 `--sweep-arg=--x` 로 쓴다
//     --specs-dir DIR       지시서 폴더. 상대경로는 --repo 기준이다. 마지막 PR 일 때만 `브랜치:` 줄이 이 PR 의 브랜치인
//                           spec-*.md 를 휴지통으로 옮긴다. 중간 PR 에서는 지시서를 남기고 그 사실을 로그에 한 줄 남긴다
//     --deploy-workflow F   배포 워크플로 파일 이름 (예: deploy.yml)
//     --deploy-branch B     배포가 도는 브랜치 (예: develop)
//     --task-pattern RE     PR 제목에서 업무 번호를 뽑는 Python 정규식(lib/py.ts 의 pyRegExp). 첫 번째 그룹이 번호다
//                           (예: '^\[?(PROJ-[0-9]+)'). 번호는 영문, 숫자, `._/-` 만 받는다. 마지막 PR 판정에도 쓴다
//     --spec-task-pattern RE  지시서의 줄에서 업무 번호를 뽑는 Python 정규식. 첫 번째 그룹이 번호다
//                           (예: '^브랜치: `feature/(PROJ-[0-9]+)-'). --task-pattern 이 뽑는 번호와 같은 꼴을 뽑아야 한다.
//                           마지막 PR 판정이 남은 지시서를 찾는 데 쓴다
//     --complete            이 PR 이 업무의 마지막 PR 이다. 판정하지 않는다.
//     --intermediate        이 PR 이 업무의 중간 PR 이다. 판정하지 않는다. --complete 와 함께 쓸 수 없다
//     --board FILE          보드 파일. 기본은 work-board 의 board.ts 가 정한 위치. 상대경로면 주 checkout 기준
//     --board-id ID         판정과 상관없이 done 으로 바꿀 보드 항목. 없으면 보드 파일에서 찾는다(위 「보드 항목」)
//     --merge-timeout MIN   머지 대기 한도(분). 기본 180
//     --deploy-timeout MIN  배포 대기 한도(분). 기본 120
//     --poll-interval SEC   확인 간격(초). 기본 60
//     --worker-done-timeout MIN  머지 확인 뒤 worker 의 dispatch 가 끝나기를 기다리는 한도(분). 기본 10. 0 이면 알리기만 하고 멈추지 않는다
//     --pid-file FILE       같은 PR 의 마무리가 둘 도는 것을 막는다. 이 PR 의 마무리 실행권(lib/queue/finish-claim.ts)을 잡은 뒤 pid 를 쓰고 끝나면 지운다.
//                           다른 마무리가 쥐고 있으면 `FINISH-RUNNING <PR> pid <pid>` 를 내고 0 으로, 쥔 쪽을 확인하지 못하면 1 로 끝난다
//                           끝날 때 다시 돌기 표시(state/finish-rerun/<PR>, 도는 중에 `orch followup done` 이나 merge-with-finish 가 남긴다)가 있으면 지우고 한 번 더 돈다
//                           머지를 확인하기 전에 들어온 표시는 지금 실행이 대신하므로 지우기만 한다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts)
//
// CLEANUP_SWEEP 환경 변수로 정리 스크립트 경로를, GH 와 GIT 로 실행 파일을, ORCA 로 orca 를 바꾼다.
// ORCA_USAGE_DIR은 토큰을 읽을 사용량 폴더다. 없으면 macOS Orca 앱 데이터 폴더를 쓴다(lib/usage/routing-log.ts).
// 정리 스크립트와 보드 명령은 확장자로 인터프리터를 고른다(lib/proc.ts 의 scriptCommand).
//
// 출력의 마지막 줄은 FINISH-DONE 이나 FINISH-FAIL 이다. 그 줄이 없으면 아직 돌고 있거나 죽은 것이다.
//
// 종료 코드: 0 FINISH-DONE, 1 FINISH-FAIL, 2 사용법 오류(설정 파일 오류, 업무 완료 명령과 핸들러가 함께 있음 포함)이거나
//           orch 작업 폴더를 옮기기 전이다(lib/paths.ts 「옛 구조」)

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { gitBin } from "../lib/git.ts"
import { mergeNotice } from "../core/merge-notice.ts"
import { recordRouting } from "../lib/usage/routing-log.ts"
import { existsSync, realpathSync, unlinkSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { routingProof, startRoutingRound, type RoutingRound } from "../lib/queue/routing-retry.ts"
import { markMergedAt } from "../lib/queue/finish-marks.ts"
import { ignoredPrs, recordUnmatched } from "../lib/board/board-unmatched.ts"
import { peekFollowState } from "../lib/board/board-follow-state.ts"
import { mergeStageHold } from "../core/merge-stage.ts"
import { featureMergePlan, finalFeatureStageFinished, isFeatureItem } from "../core/feature-stages.ts"
import { advanceProblem, changedFiles, featureAdvance, hasFeaturePr, mergedOnlyOp, rowChangeLines, settledOp, stageHoldLine, type FeatureAdvance } from "../lib/board/feature-advance.ts"
import { absorbedIds, itemById, prNumbers, NOTE, detailText, reflectedPrs } from "../core/board.ts"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { boardWorkerRows } from "../core/board-workers.ts"
import { hasPrRows, rowsItemDone } from "../../../../modules/work-board/pr-rows.ts"
import { matchBoardItems } from "../core/merge-readiness.ts"
import { hasEventTags, findBoardItems, itemsOfRepo, noteLine, readBoard, boardSteps } from "../lib/board/board.ts"
import { linesRev, prRowsRev } from "../../../../modules/work-board/item.ts"
import type { BoardOp } from "../../../../modules/work-board/ops.ts"
import { absorbedMergeOps, intermediateOps, leftWork, mergePrSteps, mergedOps, releasedMergeWaits, rewriteFirst, sameLinesPlan, withAutoOps } from "../lib/board/board-ops.ts"
import { stepPrScope, withLocalPrScope } from "../lib/board/step-pr-scope.ts"
import { requestIssueCheck } from "../lib/board/refresh-state.ts"
import { writeBoard, boardPath } from "../lib/board/board-file.ts"
import type { BoardDetail, BoardStep } from "../lib/board/board.ts"
import { conflictSpecFiles, lostReason } from "../lib/pr/conflicts.ts"
import { deployVerdict, parseRuns } from "../core/deploy.ts"
import { boardSettings, eventKinds, prStages, stagesOf } from "../lib/board/milestones.ts"
import type { StageKind, Stages } from "../lib/board/milestones.ts"
import { closeUnjudged, dispatchFinished, hasActiveWorker, holdsClose, judgeLastPr, numberPattern, specFiles } from "../lib/pr/last-pr.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { eventTimeoutSec, fire, handlerFile } from "../lib/coordinator/events.ts"
import { renderHelp } from "../lib/help/format.ts"
import { nextAction, withNext } from "../lib/help/next.ts"
import { addNext, FINISH, FINISH_NEXT, FINISH_RETRY } from "../lib/help/queue.ts"
import { FINISH_OPTIONS } from "../core/finish-options.ts"
import { readKeys } from "../core/config-zone.ts"
import type { Config } from "../core/config.ts"
import { rethrowUnavailable } from "../lib/folder-place.ts"
import { real, realPath } from "../lib/fs.ts"
import { leaveAutomatic } from "../lib/github/gh-caller.ts"
import { github } from "../lib/github/port.ts"
import { outside } from "../lib/github/outside.ts"
import { mainCheckout, repoArgProblem } from "../lib/git.ts"
import { pollSeconds } from "../lib/github/gh-budget.ts"
import { featureBranch } from "../lib/pr/feature-evidence.ts"
import { pathOf, requireMigrated } from "../lib/paths.ts"
import { restReleasing } from "../lib/state-layout.ts"
import { peekFollowups } from "../lib/advance/followups.ts"
import { readReleased, recordReleased, releasedBody, releasedHeld } from "../lib/advance/step-ready.ts"
import { baseRefspec, retryRefLock } from "../lib/pr/merge-readiness.ts"
import { cleanupPrHandoff } from "../lib/pr/pr-handoff.ts"
import { run, runAsync, scriptCommand, withRun } from "../lib/proc.ts"
import type { Runner, RunResult } from "../lib/proc.ts"
import { beginFinish, rerunOrRelease, retakeForRerun, takeRerun } from "../lib/queue/finish-claim.ts"
import { newToken, releaseClaim } from "../lib/queue/pr-claim.ts"
import type { Claim } from "../lib/queue/pr-claim.ts"
import { pyStr, shQuote } from "../lib/py.ts"
import {
  answerRequest,
  boardLines,
  completionEvidence,
  finishDeliveryRequest,
  isPublicRequest,
  markPendingDone,
  recordRequestPr,
  requestOfItem,
  requestOfPr,
  startRequestFinish,
} from "../lib/coordinator/requests.ts"
import { branchesOf, cleanupTrashDir, deleteSpecs, liveSpecPaths } from "../lib/spec/spec.ts"
import { LIVE_DISPATCH, workerFor, workerRows } from "../lib/worker/workers.ts"
import { isLive } from "../lib/worker/worker-state.ts"
import { workerRuns } from "../lib/cleanup/ownership.ts"
import { orcaJson } from "../lib/orca.ts"
import { objectOr } from "../core/json.ts"
import { emit, oneLine, short } from "../lib/output.ts"
import type { Rule } from "../lib/output.ts"
import { orchWord, scriptPath } from "../lib/commands.ts"
import { capRefused } from "../lib/accounts/codex-cap.ts"
import { sendToWorker } from "../worker/send-to-worker.ts"
import { liveOrQueuedSpecs } from "../cleanup/steps/specs.ts"

const CLEANUP_TRIES = 5
const KEPT_LOST = /끊긴 worker |끊김인지 확인하지 못한 /
const KEPT_SESSION = /이 세션의 기준 폴더라 /
// 옛 명령의 자식 실행 시간 제한(초). 정리 스크립트만 600초였다
const RUN_TIMEOUT_MS = 300_000
const SWEEP_TIMEOUT_MS = 600_000
// send-to-worker 는 nudge-worker 를 5분까지 기다린다
const SEND_TIMEOUT_MS = 600_000
const PR_FIELDS = "state,mergeCommit,headRefName,title,number,headRefOid,author,isDraft,url,baseRefName,body,isCrossRepository"

const OPTIONS = { ...FINISH_OPTIONS, ...MAIN_GUARD_OPTIONS } as const

type Args = {
  guardScoped?: boolean
  notMain?: string
  pr: string
  repo: string
  config: string | null
  ghHost: string | null
  run: string | null
  baseBranch: string | null
  sweepArg: string[]
  specsDir: string | null
  deployWorkflow: string | null
  deployBranch: string | null
  taskPattern: RegExp | null
  specTaskPattern: RegExp | null
  complete: boolean
  intermediate: boolean
  board: string | null
  boardId: string | null
  mergeTimeout: number
  deployTimeout: number
  pollInterval: number
  workerDoneTimeout: number
  pidFile: string | null
}

type Merged = { merge: string; branch: string; title: string; pr: Record<string, unknown>; base: string; body: string; fork: boolean }
type Deploy = "none" | "success" | "failure" | "timeout"

class Usage extends Error {}

// 짧은 출력(진입점의 orch queue finish)의 줄 규칙. 마지막 PR 판정만 남기고 시각 붙은 진행 줄은 버린다.
// merge-with-finish 가 띄운 마무리(finish-<PR>.out)는 신호가 없어 지금 출력 그대로다
const SHORT_RULES: Rule[] = [
  [/^\d\d:\d\d 마지막 PR 판정: (마지막|중간)/, (m) => `LAST-PR ${m[1]}`],
  [/^\d\d:\d\d /, () => null],
]

function out(line: string): void {
  emit(line, SHORT_RULES)
}

// 마지막으로 남긴 진행 줄(시각 뺀 것). 짧은 출력의 FINISH-FAIL 이 이유로 쓴다
let lastLog = ""

function now(): string {
  const d = new Date()
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

function log(line: string): void {
  lastLog = line
  out(`${now()} ${addNext(line, FINISH_NEXT)}`)
}

function fail(reason?: string): number {
  // 이유 줄에 맞는 할 일이 없으면 다시 실행하라고 붙인다
  const next = (line: string) => withNext(line, nextAction(line, FINISH_NEXT) ?? FINISH_RETRY)
  if (reason) {
    lastLog = reason
    out(`${now()} ${next(reason)}`)
  }
  // 짧은 출력은 진행 줄을 버리므로 이유를 판정 줄에 붙인다(설계 DECISION21)
  const why = oneLine(next(lastLog))
  out(short() && why ? `FINISH-FAIL ${why}` : "FINISH-FAIL")
  return 1
}

function git(repo: string, args: string[]): RunResult {
  return run([gitBin(), ...args], { cwd: repo, timeoutMs: RUN_TIMEOUT_MS })
}

// ---- 판정 ---------------------------------------------------------------------------------------------

// `git worktree list --porcelain` 출력에서 그 브랜치를 체크아웃한 워크트리 경로. 없으면 null
function worktreeForBranch(porcelain: string, branch: string): string | null {
  let path: string | null = null
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length)
    else if (line === `branch refs/heads/${branch}`) return path
  }
  return null
}

// ---- 옵션 ---------------------------------------------------------------------------------------------

function minutes(value: string, name: string): number {
  const n = value.trim() ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) throw new Usage(`${name} 은 수다: ${pyStr(value)}`)
  return n
}

// 명령줄 값이 있으면 설정 값을 보지 않는 finish 키. 지금처럼 명령줄 값이 이긴다
const OVERRIDDEN_KEYS = [
  "repo",
  "gh_host",
  "run",
  "base_branch",
  "specs_dir",
  "deploy_workflow",
  "deploy_branch",
  "task_pattern",
  "spec_task_pattern",
  "board",
  "board_id",
  "merge_timeout",
  "deploy_timeout",
  "poll_interval",
  "worker_done_timeout",
  "pid_file",
] as const

// 설정 파일의 finish 절에서 명령이 쓸 값. given 은 명령줄로 받은 키(설정 이름 꼴)이고 그 키의 설정 값은 읽지 않는다.
// sweep_arg, complete, intermediate 는 명령줄 값과 합치므로 늘 읽는다. 값 꼴과 기본값은 키 정의 표(core/config-keys.ts 의 FINISH)가 정한다
export function finishSettings(config: Config, given: ReadonlySet<string> = new Set()) {
  return readKeys(config, "finish", [...OVERRIDDEN_KEYS.filter((key) => !given.has(key)), "sweep_arg", "complete", "intermediate"])
}

// 명령줄을 읽고 설정 파일의 finish 절을 기본값으로 깐다. help 면 null 이다.
function parse(argv: string[]): Args | null {
  let values: Record<string, string | boolean | string[] | undefined>
  let positionals: string[]
  try {
    const parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (e) {
    throw new Usage((e as Error).message)
  }
  if (values.help) return null
  if (positionals.length !== 1) throw new Usage(positionals.length === 0 ? "PR 번호가 필요하다" : `PR 번호는 하나다: ${positionals.join(" ")}`)
  const cli = (name: string) => values[name] as string | undefined
  const configFile = cli("config") ?? null
  const cliRepo = cli("repo") ?? "."
  const repoProblem = repoArgProblem(cliRepo)
  if (repoProblem) throw new Usage(repoProblem)
  const given = new Set(
    Object.keys(values)
      .filter((name) => values[name] !== undefined)
      .map((name) => name.replaceAll("-", "_")),
  )
  const config = finishSettings(loadConfig(cliRepo, configFile ? { file: configFile } : {}), given)
  const pick = (name: string, configured: string | undefined): string | null => cli(name) ?? configured ?? null
  const num = (name: string, configured: number): number => {
    const value = cli(name)
    return value === undefined ? configured : minutes(value, `--${name}`)
  }

  // 업무 번호를 뽑는 정규식. 첫 번째 그룹이 번호다. 설정 값은 표의 값 꼴이 이미 컴파일했다
  const pattern = (name: string, configured: RegExp | undefined): RegExp | null => {
    const source = cli(name)
    if (source === undefined) return configured ?? null
    if (!source) return null
    try {
      return numberPattern(source, `--${name}`)
    } catch (e) {
      throw new Usage((e as Error).message)
    }
  }
  const args: Args = {
    notMain: cli("not-main"),
    pr: positionals[0],
    repo: pick("repo", config.repo) ?? ".",
    config: configFile,
    ghHost: pick("gh-host", config.gh_host),
    run: pick("run", config.run),
    baseBranch: pick("base-branch", config.base_branch),
    sweepArg: [...config.sweep_arg, ...((values["sweep-arg"] as string[] | undefined) ?? [])],
    specsDir: pick("specs-dir", config.specs_dir),
    deployWorkflow: pick("deploy-workflow", config.deploy_workflow),
    deployBranch: pick("deploy-branch", config.deploy_branch),
    taskPattern: pattern("task-pattern", config.task_pattern),
    specTaskPattern: pattern("spec-task-pattern", config.spec_task_pattern),
    // 명령줄의 표시(merge-with-finish 의 PR!, PR~)가 설정의 기본값보다 우선한다
    complete: values.complete === true || (values.intermediate !== true && config.complete),
    intermediate: values.intermediate === true || (values.complete !== true && config.intermediate),
    board: pick("board", config.board),
    boardId: pick("board-id", config.board_id),
    mergeTimeout: num("merge-timeout", config.merge_timeout),
    deployTimeout: num("deploy-timeout", config.deploy_timeout),
    pollInterval: num("poll-interval", config.poll_interval),
    workerDoneTimeout: num("worker-done-timeout", config.worker_done_timeout),
    pidFile: pick("pid-file", config.pid_file),
  }
  if (Boolean(args.deployWorkflow) !== Boolean(args.deployBranch)) throw new Usage("--deploy-workflow 와 --deploy-branch 는 함께 준다")
  if (args.complete && args.intermediate) throw new Usage("--complete 와 --intermediate 는 함께 쓸 수 없다")
  if (!/^\d+$/.test(args.pr)) throw new Usage(`PR 번호가 아니다: ${args.pr}`)
  return args
}

// ---- 실행 ---------------------------------------------------------------------------------------------

// PR 이 MERGED 면 그 정보. 닫혔거나 시간이 지나면 null 이다. 조회에 실패하면 다음 확인까지 기다린다
async function waitMerged(args: Args, repo: string): Promise<Merged | null> {
  let deadline = Date.now() + args.mergeTimeout * 60_000
  for (;;) {
    // 표시는 PR 을 조회하기 전에 가져간다. 조회한 뒤에 가져가면 머지된 PR 의 마무리가 표시 때문에 한 번 더 돌 수 있다
    if (args.pidFile && takeRerun(repo, args.pr)) {
      deadline = Date.now() + args.mergeTimeout * 60_000
      log(`PR ${args.pr} 를 다시 걸어 머지 대기 기한을 다시 잰다`)
    }
    // 첫 OPEN 응답은 캐시가 만료될 때까지 남는다. 머지 대기 한도는 그 만료보다 먼저 끝날 수 있다.
    // 이 조회만 캐시를 끄므로 확인 간격마다 GitHub 에 다시 묻고, 다른 조회가 저장한 응답은 바꾸지 않는다.
    const done = github().pulls.viewJson(args.pr, PR_FIELDS, { cwd: repo, timeoutMs: RUN_TIMEOUT_MS, cache: false })
    let data: Record<string, unknown> | null = null
    if (done.ok) {
      const parsed: unknown = done.value
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
    }
    const state = typeof data?.state === "string" ? data.state : ""
    if (data && state === "MERGED") {
      const text = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : "")
      const mergeCommit = data.mergeCommit as { oid?: unknown } | null | undefined
      const merge = typeof mergeCommit?.oid === "string" ? mergeCommit.oid : ""
      const author = data.author as { login?: unknown } | null | undefined
      const pr = {
        number: Number(args.pr),
        title: text("title") || null,
        branch: text("headRefName") || null,
        head: text("headRefOid") || null,
        author: typeof author?.login === "string" ? author.login : null,
        draft: data.isDraft === true,
        url: text("url") || null,
      }
      return { merge, branch: text("headRefName"), title: text("title"), pr, base: text("baseRefName"), body: text("body"), fork: data.isCrossRepository === true }
    }
    if (state === "CLOSED") {
      log(`PR ${args.pr} 가 머지 없이 닫혔다`)
      return null
    }
    if (Date.now() >= deadline) {
      log(`PR ${args.pr} 머지를 기다리다 시간이 지났다`)
      return null
    }
    await restReleasing(args.pollInterval * 1000, sleep)
  }
}

// null 은 일치하는 워크트리가 없다는 뜻이고 undefined 는 조회 실패다
function worktreePath(repo: string, branch: string): string | null | undefined {
  const listed = git(repo, ["worktree", "list", "--porcelain"])
  if (listed.code !== 0 || listed.timedOut || listed.stderr.trim()) return undefined
  return worktreeForBranch(listed.stdout, branch)
}

function localBranchExists(repo: string, branch: string): boolean | undefined {
  const ref = `refs/heads/${branch}`
  const checked = git(repo, ["show-ref", "--verify", "--quiet", ref])
  if (checked.timedOut || checked.stderr.trim()) return undefined
  if (checked.code === 0) return true
  if (checked.code !== 1) return undefined
  // --quiet 는 깨진 ref 와 없는 ref 모두 1 을 낸다. 목록에서 깨진 ref 는 경고를 남긴다
  const listed = git(repo, ["for-each-ref", "--format=%(refname)", ref])
  if (listed.code !== 0 || listed.timedOut || listed.stderr.trim()) return undefined
  return listed.stdout.split("\n").includes(ref)
}

// 훅이 실패했을 때 보드를 닫아도 되는지 정리 전에 확인한다. 기능 PR 인지 모르면 보드를 남긴다
function holdBoardOnHookFailure(args: Args, repo: string, branch: string, worktree: string | null | undefined): boolean {
  if (worktree === undefined) return true
  try {
    return featureBranch(repo, branch, args.specsDir ?? undefined)
  } catch (error) {
    log(`기능 PR 인지 확인하지 못했다: ${oneLine((error as Error).message)}`)
    return true
  }
}

// 정리 스크립트를 돌려 그 브랜치의 워크트리와 로컬 브랜치가 사라질 때까지 다시 시도한다. 사라졌으면 true.
// 로컬 브랜치 이름이 PR 의 head 브랜치 이름과 다르면 head 이름으로는 워크트리가 보이지 않는다.
// 정리 출력에 그 워크트리를 일부러 남긴 줄(`남김 <경로>: …` 이나 짧은 출력의 `KEPT <경로> …`)이 있는지
// 돌려주는 값은 남긴 까닭이다. 끊긴 worker 면 'lost', 이 세션의 기준 폴더면 'session', 그런 줄이 없으면 null 이다
export function keptOnPurpose(output: string, path: string): "lost" | "session" | null {
  for (const line of output.split("\n")) {
    const text = line.trim()
    if (!text.startsWith(`남김 ${path}: `) && !text.startsWith(`KEPT ${path} `)) continue
    if (KEPT_LOST.test(text)) return "lost"
    if (KEPT_SESSION.test(text)) return "session"
  }
  return null
}

type Cleanup = { clean: boolean; kept: "lost" | "session" | null; lookupFailed?: true }

// 그래서 보이지 않아도 정리 스크립트를 한 번은 돌린다. 그 스크립트가 PR 을 upstream 이름 등으로 찾아 정리한다
async function cleanupWorker(args: Args, repo: string, branch: string): Promise<Cleanup> {
  const sweep = process.env.CLEANUP_SWEEP || scriptPath("cleanup-sweep")
  const sweepArgs = ["--repo", repo, "--apply", "--kill-holders"]
  if (args.notMain !== undefined) sweepArgs.push("--not-main", args.notMain)
  if (args.run) sweepArgs.push("--run", args.run)
  if (args.baseBranch) sweepArgs.push("--base", args.baseBranch)
  sweepArgs.push(...args.sweepArg)
  let lookupFailed = false
  for (let attempt = 1; attempt <= CLEANUP_TRIES; attempt++) {
    // remote.origin.pruneTags 를 켠 저장소에서는 --prune 이 push 하지 않은 로컬 태그까지 지운다. 이 실행에서만 끈다
    if (!args.guardScoped) retryRefLock(() => git(repo, ["-c", "remote.origin.pruneTags=false", "fetch", "-q", "--prune", "origin"]))
    const done = await runAsync(scriptCommand(sweep, sweepArgs), { cwd: repo, timeoutMs: SWEEP_TIMEOUT_MS })
    // 옛 명령과 같이 stdout 과 stderr 를 이어 붙인 뒤 줄로 나눈다
    for (const line of (done.stdout + done.stderr).split("\n")) {
      if (line) log(`sweep: ${line.replace(/\r$/, "")}`)
    }
    const left = worktreePath(repo, branch)
    const branchExists = left ? true : localBranchExists(repo, branch)
    lookupFailed = left === undefined || branchExists === undefined
    if (left === null && branchExists === false) return { clean: true, kept: null }
    // 이 PR 의 워크트리를 정리가 끊긴 worker 나 이 세션의 기준 폴더로 일부러 남겼으면 다시 돌려도 같다(cleanup/steps/worktrees.ts 의 「남기는 워크트리」).
    // 다른 워크트리의 남김 줄로는 멈추지 않는다
    const kept = left ? keptOnPurpose(done.stdout, left) : null
    if (kept) return { clean: false, kept }
    if (attempt < CLEANUP_TRIES) await sleep(args.pollInterval * 1000)
  }
  return { clean: false, kept: null, ...(lookupFailed ? { lookupFailed: true } : {}) }
}

// 머리 주석의 단계 2 에서 알릴 worker 행과 그 Run. --run 의 Run 에서 먼저 찾고, 없으면 다른 Run 에서 그 워크트리의 살아 있는 행(lib/worker/worker-state.ts 의 isLive,
// 정리가 「살아 있는 dispatch」 로 건너뛰는 기준과 같다)을 찾는다. 경로가 이 PR 의 워크트리인 행만 고른다. 읽지 못하면 알리고 null 이다
type PrWorker = { runId: string; row: Record<string, unknown>; single: boolean }

function matchingWorkers(rows: Record<string, unknown>[], worktree: string) {
  return rows.filter((row) => String(objectOr(row.resource).worktreeId ?? "").endsWith(`::${worktree}`))
}

// 알림과 보드는 기존 우선순위로 한 명을 고른다. 조기 기록에는 다른 Run 을 포함해 한 명뿐이라는 근거도 필요하다.
async function prWorker(args: Args, worktree: string, prove: boolean): Promise<PrWorker | null> {
  let complete = true
  let count = 0
  function inspect(runId: string, primary: boolean): PrWorker | null | false {
    const found = workerRows(runId, undefined, { shapeStatus: true })
    if (!found.ok) {
      complete = false
      log(primary ? `notify: worker 목록을 읽지 못해 머지를 알리지 않았다: ${found.error}` : `notify: ${runId} 의 worker 목록을 읽지 못했다: ${found.error}`)
      return false
    }
    complete &&= !!found.shapeOk
    count += matchingWorkers(found.rows, worktree).length
    const row = workerFor(primary ? found.rows : found.rows.filter((row) => isLive(row)), worktree)
    return row ? { runId, row, single: false } : null
  }
  let chosen = args.run ? inspect(args.run, true) : null
  if (chosen === false) return null
  if (chosen && !prove) return chosen
  let runs: string[]
  try {
    runs = (await workerRuns()).map((run) => run.id).filter((id) => id !== args.run)
  } catch (e) {
    log(`notify: 다른 Run 의 목록을 읽지 못해 그 워크트리의 worker 를 찾지 않았다: ${(e as Error).message}`)
    return chosen
  }
  for (const runId of runs) {
    const row = inspect(runId, false)
    if (row && !chosen) chosen = row
    if (chosen && (!prove || !complete || count > 1)) break
  }
  if (chosen) chosen.single = complete && count === 1 && typeof chosen.row.dispatchId === "string"
  return chosen
}

// 머리 주석의 단계 2 의 멈춤. worker-show 의 projection.stage 가 턴을 끝냈고(activity done) 백그라운드 작업을 기다리지 않을 때만
// worker-stop 으로 멈춘다(lib/worker/continue-worker.ts 의 turnEnded 와 같은 기준). 멈췄으면 true 다
function stopIdle(dispatch: string): boolean {
  const shown = orcaJson<Record<string, unknown>>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!shown.ok) {
    log(`notify: ${dispatch} 가 입력을 기다리는지 확인하지 못해 멈추지 않았다: ${shown.error}`)
    return false
  }
  const stage = objectOr(objectOr(shown.data.projection).stage)
  if (stage.activity !== "done" || stage.backgroundWait) return false
  const stopped = orcaJson(["orchestration", "worker-stop", "--dispatch", dispatch])
  if (!stopped.ok) {
    log(`notify: ${dispatch} 를 멈추지 못했다: ${stopped.error}`)
    return false
  }
  return true
}

// 머리 주석의 단계 2. 그 워크트리의 살아 있는 worker 에게 머지를 알리고, dispatch 가 끝나기를 기다린다.
// 끝난 것을 실제로 확인한 dispatch id 를 낸다(이미 끝나 있었던 것과 멈춘 것 포함). 알리지 못했거나 시간 안에 끝나지 않았거나 worker 를 찾지 못하면 null 이다
async function tellMerged(args: Args, worktree: string, merge: string, found: PrWorker): Promise<string | null> {
  const { runId, row } = found
  if (!LIVE_DISPATCH.has(String(row.dispatchStatus))) {
    // 살아 있지 않아도 끝난 상태(FINISHED_DISPATCH)가 아니면 종료를 확인한 것이 아니다. abandoned 나 모르는 상태는 id 를 내지 않는다
    if (dispatchFinished(row.dispatchStatus)) return String(row.dispatchId)
    log(`notify: ${String(row.dispatchId)} 의 상태(${String(row.dispatchStatus || "비어 있음")})가 끝남이 아니라 종료를 확인하지 못했다`)
    return null
  }
  const dispatch = String(row.dispatchId)
  function dispatchStatus(): string | null {
    const rows = workerRows(runId, undefined, { shapeStatus: true })
    if (!rows.ok) {
      found.single = false
      return null
    }
    // 종료한 배정은 resource 가 비기도 한다. 앞서 작업 폴더와 대조한 배정 식별자로 다시 찾는다.
    const matching = rows.rows.filter((row) => row.dispatchId === dispatch)
    const here = matchingWorkers(rows.rows, worktree)
    const folder = objectOr(matching[0]?.resource).worktreeId
    found.single &&= !!rows.shapeOk && matching.length === 1 && here.every((row) => row.dispatchId === dispatch) && (!folder || here.length === 1)
    return String(matching[0]?.dispatchStatus ?? "")
  }
  const pollMs = args.pollInterval * 1000
  const waitMs = args.workerDoneTimeout * 60_000
  const deadline = Date.now() + waitMs
  const grace = Math.min(90_000, pollMs * 2, waitMs / 2)

  async function waitForExit(until: number): Promise<string | null> {
    for (;;) {
      const left = until - Date.now()
      if (left > 0) await sleep(Math.min(pollMs, left))
      const status = dispatchStatus()
      if (status !== null && !LIVE_DISPATCH.has(status)) return status
      if (Date.now() >= until) return null
    }
  }

  function exited(status: string): string | null {
    if (dispatchFinished(status)) {
      log(`notify: worker 끝남: ${dispatch} (${status})`)
      return dispatch
    }
    log(`notify: ${dispatch} 의 상태(${status || "목록에 없음"})가 끝남이 아니라 종료를 확인하지 못했다`)
    return null
  }

  // 이미 직접 머지를 확인해 끝낸 worker 에게 메일을 보내면 Orca 가 미확인 메일로 후속 Task 를 띄울 수 있다.
  const beforeNotice = await waitForExit(Date.now() + grace)
  if (beforeNotice !== null) return exited(beforeNotice)
  const body = mergeNotice(args.pr, merge)
  const tell = () => sendToWorker(["--dispatch", dispatch, "--body", body, "--run", runId, "--no-reply"], { cwd: worktree, timeoutMs: SEND_TIMEOUT_MS, settled: true })
  let done = await tell()
  // 6 은 한도 화면이나 선택 창이라 보내지 않은 것이다. 상주 루프는 마무리가 돈 PR 을 보지 않으므로 여기서 시간 안에 다시 보낸다
  // Codex 주간 상한은 기다려도 풀리지 않아 다시 보내지 않는다
  while (done.code === 6 && !capRefused(done) && Date.now() < deadline) {
    const ended = await waitForExit(Math.min(deadline, Date.now() + grace))
    if (ended !== null) return exited(ended)
    done = await tell()
  }
  for (const line of (done.stdout + done.stderr).split("\n")) {
    if (line) log(`notify: ${line.replace(/\r$/, "")}`)
  }
  const capped = capRefused(done)
  // 갔는지 모르면 갔을 수 있어 기다린다. 1 과 글을 넣기 전에 끝난 시한은 보내지 못한 것이다
  const lost = lostReason(done)
  if (lost === null && done.code !== 0 && done.code !== 6) {
    log(`notify: ${dispatch} 에 머지를 알리지 못했다(종료 코드 ${done.code}). 기다리지 않고 정리한다`)
    return null
  }
  // 끝까지 보내지 못한 worker 도 아래에서 한 번 더 보고, 입력을 기다리면 멈춘다. 알린 worker 가 시간 안에 끝나지 않은 때와 같다
  if (capped) log(`notify: ${dispatch} 는 Codex 주간 상한이라 깨우지 않는다. 머지를 알리지 않고 정리한다`)
  else if (done.code === 6) log(`notify: ${dispatch} 가 한도 화면이나 선택 창에 있어 ${args.workerDoneTimeout}분 동안 머지를 알리지 못했다`)
  else if (lost !== null) log(`notify: ${dispatch} 에 PR #${args.pr} 머지 알림이 갔는지 모른다(${lost}). ${args.workerDoneTimeout}분까지 끝나기를 기다린다`)
  else log(`notify: ${dispatch} 에 PR #${args.pr} 머지를 알렸다. ${args.workerDoneTimeout}분까지 끝나기를 기다린다`)
  // 시한 무렵에 창이 닫혀 이제야 전달됐으면 worker 가 읽고 끝낼 시간을 준다
  const afterNotice = await waitForExit(capped ? Date.now() : done.code === 6 ? deadline : Math.max(deadline, Date.now() + grace))
  if (afterNotice !== null) return exited(afterNotice)
  // 머지된 PR 의 worker 가 알림 뒤에도 worker_done 없이 입력을 기다린다. 완료 보고가 코디네이터에 닿지 않은 것이라(PR #1094) 멈춰야 정리가 워크트리를 지운다
  if (args.workerDoneTimeout > 0 && stopIdle(dispatch)) {
    log(
      capped
        ? `notify: worker 멈춤: ${dispatch} 는 Codex 주간 상한이라 머지를 알리지 않았고, 입력을 기다리고 있어 멈췄다`
        : done.code === 6
          ? `notify: worker 멈춤: ${dispatch} 에 머지를 알리지 못한 채 ${args.workerDoneTimeout}분이 지났고, 입력을 기다리고 있어 멈췄다`
          : lost !== null
            ? `notify: worker 멈춤: ${dispatch} 에 머지 알림이 갔는지 모른 채 ${args.workerDoneTimeout}분이 지났고, 입력을 기다리고 있어 멈췄다`
            : `notify: worker 멈춤: ${dispatch} 가 머지 알림 뒤 ${args.workerDoneTimeout}분 동안 worker_done 없이 입력을 기다려 멈췄다`,
    )
    return exited(dispatchStatus() ?? "")
  }
  log(`notify: worker 남음: ${dispatch} 가 아직 살아 있다. 정리가 그 워크트리를 살아 있는 worker 로 건너뛸 수 있다`)
  return null
}

function specsDirOf(args: Args, repo: string): string {
  const given = args.specsDir as string
  return isAbsolute(given) ? given : join(repo, given)
}

// 지시서 폴더에서 `브랜치:` 줄이 그 브랜치인 spec-*.md 를 휴지통으로 옮긴다.
// root 는 orch 루트가 아니라 지시서 폴더 실경로의 부모다. deleteSpecs 는 root 밖의 파일을 남기는데, 옛 명령은
// 지시서 폴더가 orch 루트 밖이어도 옮겼다. 지시서는 그 부모의 바로 아래 폴더에 있으므로 늘 root 안이다
function deleteBranchSpecs(args: Args, repo: string, branch: string): void {
  const specs = specFiles(specsDirOf(args, repo))
    .filter((spec) => branchesOf(spec.text).includes(branch))
    .map((spec) => spec.path)
  if (specs.length === 0) return
  deleteSpecs({ root: dirname(realPath(specsDirOf(args, repo))), specs, prBodies: [], live: liveSpecPaths(args.run), mode: { trash: cleanupTrashDir() }, apply: true, log })
}

// 이 PR 의 충돌 후속 지시서를 휴지통으로 옮긴다(머리 주석의 단계 7). root 는 deleteBranchSpecs 와 같이 지시서 폴더 실경로의 부모다
function deleteConflictSpecs(args: Args, repo: string): void {
  const specs = conflictSpecFiles(repo, Number(args.pr))
  if (specs.length === 0) return
  deleteSpecs({ root: dirname(realPath(pathOf("specs", repo))), specs, prBodies: [], live: liveSpecPaths(args.run), mode: { trash: cleanupTrashDir() }, apply: true, log })
}

// 머리 주석의 「마지막 PR 판정」. 판정하지 못하면 중간 PR 이다. reason 은 근거 줄의 괄호 안이다
// prs 와 specs 는 남은 PR 과 지시서다. 보드의 남은 일 줄에 쓴다
// known 은 판정했는지다. 판정하지 못해 중간으로 본 것이면 false 다
// retry 는 gh 조회가 실패해 다시 보면 풀릴 수 있다는 뜻이다. 이때는 보드 항목을 닫지 않는다
// taskRef 는 보드 항목의 task-ref 다. PR 제목과 브랜치 이름에 업무 번호가 없을 때 쓴다(lib/pr/last-pr.ts 의 taskNumberOf)
type Verdict = { last: boolean; known: boolean; retry: boolean; reason: string; prs: string[]; specs: string[]; number: string | null }

function judgeLast(args: Args, repo: string, merged: Merged, taskRef: string | null): Verdict {
  if (args.complete) return { last: true, known: true, retry: false, reason: "--complete 로 지정", prs: [], specs: [], number: null }
  if (args.intermediate) return { last: false, known: true, retry: false, reason: "--intermediate 로 지정", prs: [], specs: [], number: null }
  const rules = { taskPattern: args.taskPattern, specTaskPattern: args.specTaskPattern, specsDir: args.specsDir ? specsDirOf(args, repo) : null }
  // fork PR 의 브랜치 이름은 이 저장소의 브랜치와 상관없다. 넘기면 이름이 같은 로컬 브랜치의 커밋이나 지시서를 이 PR 의 것으로 본다
  const verdict = judgeLastPr(
    repo,
    { number: args.pr, title: merged.title, branch: merged.fork ? "" : merged.branch, head: typeof merged.pr.head === "string" ? merged.pr.head : undefined, taskRef },
    rules,
    {
      fresh: true,
    },
  )
  return { last: verdict.last === true, known: verdict.last !== null, retry: verdict.retry, reason: verdict.reason, prs: verdict.prs, specs: verdict.specs, number: verdict.number }
}

// 머리 주석의 단계 5. note 는 core/deploy.ts 의 판정 근거다. 바뀔 때마다 `배포 판정: <근거>` 한 줄을 남긴다
async function waitDeployed(args: Args, repo: string, merge: string): Promise<{ deploy: Deploy; sha: string; note: string }> {
  const deadline = Date.now() + args.deployTimeout * 60_000
  const branch = args.deployBranch as string
  let attempt = 0
  let said = ""
  const isAncestor = (ancestor: string, sha: string) => git(repo, ["merge-base", "--is-ancestor", ancestor, sha]).code === 0
  for (;;) {
    retryRefLock(() => git(repo, ["fetch", "-q", "origin", baseRefspec(branch)]))
    const tipped = git(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}^{commit}`])
    const tip = tipped.code === 0 ? tipped.stdout.trim() : ""
    const done = outside().deployRuns({ branch, workflow: args.deployWorkflow as string }, { cwd: repo, timeoutMs: RUN_TIMEOUT_MS })
    const { verdict, sha, note } = deployVerdict(done.code === 0 ? parseRuns(done.stdout) : [], merge, isAncestor, tip)
    if (verdict !== "wait") return { deploy: verdict, sha, note }
    if (note && note !== said) log(`배포 판정: ${note}`)
    said = note
    if (Date.now() >= deadline) return { deploy: "timeout", sha: "", note: "" }
    await restReleasing((args.pollInterval < 60 ? args.pollInterval : pollSeconds(attempt++, args.pollInterval)) * 1000, sleep)
  }
}

function readOptionalBoard(file: string): ReturnType<typeof readBoard> | null {
  try {
    return readBoard(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

function boardLookupProblem(pr: string, error: unknown): string {
  return `보드를 읽지 못해 PR ${pr} 의 보드와 요청을 마무리하지 못했다: ${oneLine((error as Error).message)}`
}

// 보드가 있는데 이 저장소의 항목을 찾지 못했음을 알리는 줄. 보드 파일이 없으면 null 이다.
// 이 저장소의 항목이 없는데 pr 칸에 이 번호가 든 항목은 모두 다른 저장소의 것이다
// merged-pr 에 이 PR 이 든 항목이 있으면 이미 반영한 것이라 알리지 않는다
function missingItemLine(repo: string, file: string, pr: string): string | null {
  const items = readOptionalBoard(file)
  if (!items || itemsOfRepo(repo, file, items).some((item) => prNumbers(item["merged-pr"]).has(pr))) return null
  const same = matchBoardItems(items, pr, "", null)?.ids ?? []
  return `보드에서 이 저장소의 PR ${pr} 항목을 찾지 못했다${same.length ? `. 번호가 같은 다른 저장소의 항목은 뺐다: ${same.join(", ")}` : ""}`
}

// --board-id 로 준 항목. 합치기 전의 id 면 그 id 를 흡수한 항목이다
function givenItem(args: Args, repo: string, id: string): string {
  return String(itemById(readOptionalBoard(boardPath(repo, args.board)) ?? [], id)?.id ?? id)
}

// 머리 주석의 「보드 항목」 에서 찾은 항목. 없거나 둘 이상이면 null 이고, 어느 쪽인지 알린다.
// 그 PR 을 제외한 항목(orch board ignore)은 그 머지로 끝낼 것이 없어 뺀다
function pickBoardItem(args: Args, repo: string, branch: string, worktree: string | null): { id: string; by: "pr" | "branch"; row?: string } | null {
  const found = findBoardItems(boardPath(repo, args.board), args.pr, branch, worktree, repo)
  if (found === null) {
    const line = missingItemLine(repo, boardPath(repo, args.board), args.pr)
    if (line) log(line)
    return null
  }
  const excluded = excludedItems(args, repo, found.ids)
  if (excluded.length > 0) log(`보드 ${excluded.join(", ")} 에서 제외한 PR 이라 그 항목을 고치지 않는다: PR ${args.pr}`)
  const ids = found.ids.filter((id) => !excluded.includes(id))
  if (ids.length === 0) return null
  if (ids.length > 1) {
    log(`보드 항목이 둘 이상이라 건너뛴다: PR ${args.pr} -> ${ids.join(", ")}`)
    return null
  }
  const row = found.rows?.[ids[0]]
  return { id: ids[0], by: found.by, ...(row === undefined ? {} : { row }) }
}

// PR 주소로 찾은 요청. 그 요청의 항목이 이 PR 을 제외했으면 없는 것으로 본다. 그대로 두면 제외한 항목을 닫고 요청 완료까지 보낸다
function requestOnItem(args: Args, repo: string, request: ReturnType<typeof requestOfPr>): ReturnType<typeof requestOfPr> {
  if (!request || excludedItems(args, repo, [request.board.to]).length === 0) return request
  log(`보드 ${request.board.to} 에서 제외한 PR 이라 요청 ${request.id} 을 고치지 않는다: PR ${args.pr}`)
  return null
}

// ids 가운데 이 PR 을 제외한 항목
function excludedItems(args: Args, repo: string, ids: string[]): string[] {
  const items = readOptionalBoard(boardPath(repo, args.board))
  if (!items) return []
  const links = peekFollowState(repo).prs
  return items.filter((item) => ids.includes(item.id) && ignoredPrs(repo, item, links).has(args.pr)).map((item) => item.id)
}

// 동작 묶음을 보드 저장소에 한 번에 쓴다. auto 면 머지 반영으로 기록한다(되돌리기 표시 merge:<PR>).
// PR 잇기(worker-link)처럼 반영 전의 준비 쓰기는 기록하지 않는다. plan 을 주면 그 계획 함수로 잠금 안의 보드를 확인한다
function board(args: Args, repo: string, ops: BoardOp[], auto = false, plan?: (ops: BoardOp[]) => Parameters<typeof writeBoard>[1], beforeSave?: () => void): boolean | "stale" {
  const marked = auto ? withAutoOps(ops, `merge:${args.pr}`) : ops
  const done = writeBoard(boardPath(repo, args.board), plan ? plan(marked) : marked, { beforeSave })
  if (!done.result.ok) {
    log(`보드 명령이 실패했다: ${done.stderr.trim()}`)
    return done.result.refusal.kind === "retry-later" ? "stale" : false
  }
  // PR 나눔 표를 적용했으면 생긴 줄과 남긴 줄을 알린다
  for (const outcome of done.result.outcomes) if (outcome.value) for (const line of rowChangeLines(String(outcome.op.id ?? ""), JSON.stringify(outcome.value))) out(line)
  return true
}

// 읽은 항목으로 만든 묶음을 그 항목의 줄이 그대로일 때만 쓴다. 그 사이 줄이 바뀌었으면 다시 읽어 한 번 재시도한다.
// 외부 조회(make 안의 gh)는 잠금 밖에서 하고, 잠금 안에서는 줄 지문만 비교한다
function updateBoardRows<T>(args: Args, repo: string, item: string, make: (row: Record<string, unknown>, steps: BoardStep[]) => { cmds: BoardOp[]; value: T }, preview = false): T | false {
  for (let attempt = 0; attempt < 2; attempt++) {
    const got = boardRow(args, repo, item)
    if (!got) return false
    const made = make(got.row, got.steps)
    if (preview) return made.value
    // 보드 잠금 안에서 표시를 떼기 직전에 기록한다. 배포나 릴리스가 이 단계를 다시 끝내지 않게 한다.
    const released = releasedMergeWaits(got.steps, made.cmds).map(({ text }) => ({ item, step: releasedBody(text), told: true }))
    const beforeSave = () => recordReleased(boardPath(repo, args.board), released, Date.now())
    const done = board(args, repo, rewriteFirst(made.cmds), true, (ops) => sameLinesPlan(item, linesRev(got.row), ops), beforeSave)
    if (done === false) return false
    if (done === true) {
      const line = recordUnmatched(repo, { ...got.row, ...(made.value === "done" ? { status: "done" } : {}) }, got.steps, args.pr)
      if (line) log(line)
      return made.value
    }
  }
  return false
}

// worker 줄의 pr 을 채우고 항목 pr 칸에 이 PR 을 더한다
function linkRowPr(args: Args, repo: string, item: string, worktree: string): boolean {
  // 줄의 pr 과 항목 pr 칸을 보드 명령 하나(한 잠금, 한 번 저장)로 쓴다. 둘로 나누면 한쪽만 저장돼 다시 돌릴 때 항목을 못 찾는다
  return board(args, repo, [{ kind: "worker-link", id: item, worktree, pr: args.pr }]) === true
}

function setBoardDone(args: Args, repo: string, item: string): boolean | "held" {
  const got = boardRow(args, repo, item)
  // 대기를 푼 단계는 표시가 없어도 아직 할 일이다
  const released = releasedSteps(args, repo, item)
  const waits = got?.steps.filter((step) => !step.done && (parseStepMark(step.text)?.mark === "wait" || released.has(releasedBody(step.text)))) ?? []
  if (waits.length > 0) {
    log(`보드 ${item} 는 끝나지 않은 wait 단계나 대기를 푼 단계가 남아 done 으로 바꾸지 않는다: ${waits.map((step) => step.text).join(", ")}`)
    return "held"
  }
  return board(args, repo, [{ kind: "set", id: item, status: "done", fields: { worktree: "", pr: "" }, next: [""] }], true) === true
}

// 보드 항목과 그 단계 목록. 읽지 못하면 알리고 null 이다
function boardRow(args: Args, repo: string, item: string): { row: Record<string, unknown>; steps: BoardStep[] } | null {
  const file = boardPath(repo, args.board)
  let row: Record<string, unknown> | undefined
  try {
    row = readBoard(file).find((i) => pyStr(i.id) === item)
  } catch {
    row = undefined
  }
  const steps = row ? boardSteps(item, file) : null
  if (!row || !steps) {
    log(`보드 ${item} 의 단계 목록을 읽지 못했다`)
    return null
  }
  return { row, steps: withLocalPrScope(steps, stepPrScope(repo, file).bare(row, steps)) }
}

// 이 PR 밖에 남은 PR(pr 칸에 있고, merged-pr 에 없고, 항목에서 제외하지 않았고, CLOSED 가 아니다)
type FollowLinks = ReturnType<typeof peekFollowState>["prs"]

function otherPrs(repo: string, row: Record<string, unknown>, pr: string, links: FollowLinks): string[] {
  const known = new Set([...prNumbers(row["merged-pr"]), ...ignoredPrs(repo, { ...row, id: String(row.id) }, links)])
  return [...prNumbers(row.pr)].filter((other) => other !== pr && !known.has(other) && prState(repo, other) !== "CLOSED")
}

// 닫기는 구현·후속 worker 만 붙잡는다(lib/pr/last-pr.ts 의 holdsClose). 작업 중인 리뷰와 검증은 세지 않는다.
// 마무리가 종료를 실제로 확인한 dispatch(own.ended, tellMerged 의 결과)의 구현·후속 줄만 작업 중으로 세지 않는다. 그 줄의 pr 이 비었거나 이 PR 이어야 한다.
// 보드 줄은 루프가 worker_done 을 반영해야 done 이 되는데, 루프가 다른 Run 에 묶여 있으면 끝난 worker 의 줄이 working 으로 남는다.
// 알리지 못했거나 종료 대기 시간이 지났거나 --run 이 없으면 확인하지 못한 것이라 작업 중인 구현·후속 줄을 모두 센다
const endedRow =
  (args: Args, own: Own) =>
  (w: ReturnType<typeof boardWorkerRows>[number]): boolean =>
    own.ended !== null && w.dispatch === own.ended && (w.role === "impl" || w.role === "follow") && (w.pr === null || w.pr === Number(args.pr))

// 항목의 기능이 끝났는가. 합친 항목은 기능이 끝나도 다른 작업의 할 일이 남을 수 있다
const featureEnded = (row: Record<string, unknown> & { id: string }, steps: BoardStep[]): boolean => (hasPrRows(row) ? rowsItemDone(row, 0) : finalFeatureStageFinished(row, steps))

// 합친 기능 항목에 이 PR 을 반영한 뒤에도 남는 일(leftWork). 없으면 null 이고 닫아도 된다.
// 다른 PR 의 상태는 board-sync 가 닫지 않는 연동 요청의 항목만 조회한다. 그 밖에는 남은 것으로 보고, 머지 없이 닫힌 PR 이면 다음 board-sync 가 닫는다
function absorbedLeft(args: Args, repo: string, row: Record<string, unknown> & { id: string }, closing: number[], own: Own, managed: boolean, links: FollowLinks): string | null {
  const known = new Set([...reflectedPrs(row), ...ignoredPrs(repo, row, links)])
  return leftWork(row, {
    closing,
    prs: managed ? otherPrs(repo, row, args.pr, links) : [...prNumbers(row.pr)].filter((pr) => pr !== args.pr && !known.has(pr)),
    working: boardWorkerRows(row).some((w) => w.status === "working" && holdsClose(w) && !endedRow(args, own)(w)),
  })
}

// 판정하지 못한 PR 의 항목을 닫아도 되는지(lib/pr/last-pr.ts 의 closeUnjudged, board-sync.ts 와 같은 조건).
function closeUnjudgedItem(args: Args, verdict: Verdict, row: Record<string, unknown>, own: Own, remaining: string[], reachedDone: boolean, allStepsDone: boolean): boolean {
  const mine = endedRow(args, own)
  const details = (Array.isArray(row.details) ? row.details : []) as BoardDetail[]
  return closeUnjudged(
    { last: verdict.known ? verdict.last : null, retry: verdict.retry },
    {
      rulesUnreadable: false,
      openPrs: remaining.length,
      activeWorker: hasActiveWorker(boardWorkerRows(row).filter(holdsClose), mine),
      remainingNote: details.some((d) => detailText(d).startsWith(NOTE)),
      reachedDone,
      allStepsDone,
    },
  )
}

// ended 는 마무리가 종료를 확인한 worker 의 dispatch id 다. 확인하지 못했으면 null 이다
type Own = { ended: string | null }
type BoardFinish = { preview: boolean; allowClose: boolean }

const WRITE_BOARD: BoardFinish = { preview: false, allowClose: true }

// 시각이나 PR 머지를 기다리다가 대기를 푼 단계의 기록. 읽지 못하면 알리고 없는 것으로 본다
function releasedRows(args: Args, repo: string): ReturnType<typeof readReleased> {
  try {
    return readReleased(boardPath(repo, args.board))
  } catch (error) {
    rethrowUnavailable(error)
    log(`대기를 푼 단계의 기록을 읽지 못했다: ${(error as Error).message}`)
    return []
  }
}

function releasedSteps(args: Args, repo: string, item: string): Set<string> {
  return new Set(
    releasedRows(args, repo)
      .filter((row) => row.item === item)
      .map((row) => row.step),
  )
}

// 이 PR 머지가 끝내지 않는 푼 단계(releasedHeld). 반영을 미리 볼 때는 알리지 않는다
function mergeHeld(args: Args, repo: string, row: Record<string, unknown>, item: string, steps: BoardStep[], tell: boolean): Set<number> {
  const held = releasedHeld(releasedRows(args, repo), { ...row, id: item }, steps, args.pr)
  if (tell && held.size > 0) log(`보드 ${item} 의 ${[...held].join(",")} 번 단계는 대기를 푼 단계라 PR 머지로 끝내지 않는다. 일이 끝났으면 orch board step ${item} <번호> done`)
  return held
}

function setBoardLegacy(args: Args, repo: string, item: string, verdict: Verdict, own: Own, managed: boolean, mode: BoardFinish, links: FollowLinks): "done" | "doing" | false {
  return updateBoardRows(
    args,
    repo,
    item,
    (row, steps) => {
      const unjudged = !verdict.known && !verdict.retry
      const held = mergeHeld(args, repo, row, item, steps, !mode.preview)
      const absorbed = absorbedIds(row).length > 0
      const matched = mergePrSteps(steps, args.pr).filter((number) => !held.has(number))
      const stepsDone = steps.every((step) => step.done || matched.includes(step.number))
      // 단계가 없는 항목은 끝났다는 근거가 없다. board-sync 의 미판정 경로처럼 단계가 하나 이상일 때만 닫는다
      const remaining = managed || unjudged || absorbed ? otherPrs(repo, row, args.pr, links) : []
      const closing = unjudged && steps.length > 0 && closeUnjudgedItem(args, verdict, row, own, remaining, true, stepsDone)
      // 합친 항목은 마지막 PR 인지 보지 않고 이 PR 의 단계만 끝낸다. 남은 일이 없으면 board-sync 가 닫는다
      const last = !absorbed && mode.allowClose && (verdict.last || closing) && (!managed || remaining.length === 0)
      const done = last && stepsDone
      const cmds = intermediateOps(
        item,
        (Array.isArray(row.details) ? row.details : []) as BoardDetail[],
        steps,
        args.pr,
        absorbed ? undefined : last ? null : noteLine(verdict.prs, verdict.specs),
        row["merged-pr"],
        matched,
      )
      // 마지막 동작이 pr 칸을 비우는 set 이다. 다른 PR 이 남았으면 그 PR 들을 둔다
      const keep = cmds.at(-1)!
      if ((managed || absorbed) && remaining.length > 0 && keep.kind === "set") cmds[cmds.length - 1] = { ...keep, fields: { ...keep.fields, pr: remaining.join(", ") } }
      if (done) cmds.push({ kind: "set", id: item, status: "done", fields: { worktree: "" } })
      else if (!absorbed || row.status !== "decide") cmds.push({ kind: "set", id: item, status: "doing" })
      return { cmds, value: done ? ("done" as const) : ("doing" as const) }
    },
    mode.preview,
  )
}

// 마일스톤 항목(stages 칸이 있다)에 머지와 배포를 반영한다(lib/board/board-ops.ts 의 mergedOps). 배포가 성공했으면 [deploy] 단계까지 끝낸다.
// 마지막 PR 이 done 지점에 닿았으면 done 이다. 결과는 done, doing, 실패(false) 셋이다.
// 항목 pr 칸에 이 PR 밖의 PR 이 남았으면(열려 있거나, 머지됐지만 아직 반영하지 않았거나, 상태를 읽지 못했다) 마지막 PR 이 아니다.
// 그 PR 을 pr 칸에 남기고 이 PR 의 묶음(prStages)만 끝내며 배포 성공은 보지 않는다(core/milestones.ts 의 「PR 묶음」)
function setBoardMilestone(args: Args, repo: string, item: string, stages: Stages, deploy: Deploy, verdict: Verdict, own: Own, mode: BoardFinish, links: FollowLinks): "done" | "doing" | false {
  const last = verdict.last
  let doneAfter: StageKind | null
  try {
    doneAfter = boardSettings(repo).doneAfter
  } catch (e) {
    log(`보드 설정을 읽지 못했다: ${(e as Error).message}`)
    return false
  }
  return updateBoardRows(
    args,
    repo,
    item,
    (row, steps) => {
      const remaining = otherPrs(repo, row, args.pr, links)
      // 합친 항목은 마지막 PR 인지 보지 않고 이 PR 의 단계만 끝낸다. 남은 일이 없으면 board-sync 가 닫는다
      const held = mergeHeld(args, repo, row, item, steps, !mode.preview)
      if (absorbedIds(row).length > 0)
        return { cmds: absorbedMergeOps({ ...row, id: item }, steps, prStages(row, args.pr) ?? stages, args.pr, { doneAfter, remaining, kinds: eventKinds(row), held }), value: "doing" as const }
      const final = mode.allowClose && last && remaining.length === 0
      if (!mode.preview && last && remaining.length > 0) log(`pr 칸에 다른 PR ${remaining.join(", ")} 가 남아 마지막 PR 로 보지 않고 PR ${args.pr} 의 묶음만 끝낸다`)
      const ownStages = prStages(row, args.pr) ?? stages
      const commands = (isLast: boolean) =>
        mergedOps({ ...row, id: item }, steps, ownStages, args.pr, isLast && deploy === "success" ? "deploy" : "merge", {
          last: isLast,
          doneAfter,
          note: isLast || last ? null : noteLine(verdict.prs, verdict.specs),
          remaining,
          kinds: eventKinds(row),
          held,
        })
      let made = commands(final)
      if (mode.allowClose && !verdict.known && !verdict.retry) {
        // 판정하지 못했다. 마지막 PR 로 봤을 때 모든 단계가 끝나고 닫아도 되는 상태면 닫는다
        const closing = commands(true)
        const willBeDone = (step: BoardStep) => step.done || closing.ops.some((op) => op.kind === "step" && op.id === item && Number(op.number) === step.number)
        if (steps.length > 0 && closeUnjudgedItem(args, verdict, row, own, remaining, closing.done, steps.every(willBeDone))) made = closing
      }
      return { cmds: made.ops, value: made.done ? ("done" as const) : ("doing" as const) }
    },
    mode.preview,
  )
}

// PR 의 상태(OPEN, MERGED, CLOSED). 읽지 못하면 null 이다
function prState(repo: string, pr: string): string | null {
  const done = github().pulls.viewJson(pr, "state", { cwd: repo, timeoutMs: RUN_TIMEOUT_MS, shape: ".state" })
  return done.ok ? String(done.value.state ?? "").trim() : null
}

async function beginRound(args: Args, repo: string, again: boolean): Promise<RoutingRound | null> {
  const deadline = Date.now() + args.mergeTimeout * 60_000
  const request = newToken()
  for (;;) {
    try {
      return startRoutingRound(repo, Number(args.pr), again ? "rerun" : args.pidFile ? "queue" : "direct", request)
    } catch (error) {
      const left = deadline - Date.now()
      if (left <= 0) throw error
      await restReleasing(Math.min(left, args.pollInterval * 1000), sleep)
    }
  }
}

async function finish(args: Args, repo: string, claim: Claim | null, round: RoutingRound | null): Promise<number> {
  const merged = await waitMerged(args, repo)
  if (merged === null) return fail()
  const { merge, branch } = merged
  log(`PR ${args.pr} 머지됨 ${merge.slice(0, 9)} (${branch})`)
  try {
    markMergedAt(repo, args.pr)
  } catch (error) {
    log(`머지 시각을 남기지 못했다: ${(error as Error).message}`)
  }
  // 머지 조회와 머지 시각 기록 사이에 들어온 표시. 남은 단계가 모두 뒤에 있어 지금 실행이 대신한다
  if (args.pidFile) takeRerun(repo, args.pr)
  // 이 컴퓨터의 워크트리, 지시서, 보드 항목을 찾을 브랜치. fork PR 이면 없다(머리 주석의 1)
  const localBranch = merged.fork ? "" : branch
  if (merged.fork) log("fork PR 이라 브랜치 이름으로 찾는 worker 알림, 워크트리 정리, 지시서 정리를 건너뛴다")

  // 보드 항목을 워크트리 이름으로도 찾는다. 정리가 워크트리를 지우므로 그 전에 읽는다
  let worktree = localBranch ? worktreePath(repo, localBranch) : null
  for (let attempt = 1; worktree === undefined && attempt < CLEANUP_TRIES; attempt++) {
    await sleep(args.pollInterval * 1000)
    worktree = worktreePath(repo, localBranch)
  }
  const url = typeof merged.pr.url === "string" ? merged.pr.url : null
  const root = mainCheckout(repo)
  let matched: ReturnType<typeof pickBoardItem> | { id: string; by: "id" } = null
  let found: ReturnType<typeof requestOfPr> = null
  let boardProblem: string | null = null
  try {
    matched = args.boardId ? { id: givenItem(args, repo, args.boardId), by: "id" } : pickBoardItem(args, repo, localBranch, worktree ? basename(worktree) : null)
    found = matched ? requestOfItem(root, matched.id) : url ? requestOnItem(args, repo, requestOfPr(root, url)) : null
  } catch (error) {
    boardProblem = boardLookupProblem(args.pr, error)
  }
  // 공개 지식 요청은 PR 마무리가 닫지 않는다. 게시 모듈(lib/records/knowledge-public-publish.ts)이 머지 증거를 적고 후보마다 결과가 정해진 뒤 한 번 답한다
  if (found && isPublicRequest(found)) log(`REQUEST-PUBLIC ${found.id} 공개 지식 처리가 후보별 결과로 답한다`)
  const request = found && !isPublicRequest(found) ? found : null
  const managed = request?.delivery_id !== undefined
  const item = matched ?? (request ? { id: request.board.to, by: "pr" as const } : null)
  if (managed && (!url || !merge)) return fail("요청에 기록할 PR 주소나 머지 커밋을 읽지 못했다")
  const evidence = request && url && merge ? { url, merge_commit: merge } : null
  if (request && evidence) recordRequestPr(request, { ...evidence, deployment: args.deployWorkflow ? "unknown" : "not_required", deploy_commit: null })
  if (worktree === undefined) log(`notify: ${branch} 의 워크트리를 조회하지 못해 worker 에게 머지를 알리지 못했다`)
  const worker = worktree ? await prWorker(args, worktree, !!(claim && round && url && merge)) : null
  const ended = worktree && worker ? await tellMerged(args, worktree, merge, worker) : null
  const proof = worker?.single ? routingProof(round, claim, url, merge, ended) : undefined
  await recordRouting(repo, Number(args.pr), "merged", proof, round?.round ?? null)
  const holdBoard = !merged.fork && boardProblem === null && holdBoardOnHookFailure(args, repo, branch, worktree)
  const problems: string[] = []
  let handoffProblem = false
  // 워크트리는 배포를 기다리기 전에 지운다. 배포 브랜치에 연달아 머지하면 배포 확인이 길어져 머지된 워크트리가 한 시간 넘게 남았다(2026-11-04).
  // 기능 PR 도 같다. 끊긴 worker 의 워크트리면 cleanup-sweep 이 남기고, 여기서는 「정리 남음」 만 알린다(사용자 결정 2026-11-20)
  const cleanup: Cleanup = merged.fork ? { clean: true, kept: null } : await cleanupWorker(args, repo, branch)
  const workerClean = cleanup.clean
  // 정리 전에 워크트리를 못 읽었어도 보드 항목을 식별했고 정리까지 확인했다면 이어 갈 수 있다
  const lookupFailed = cleanup.lookupFailed === true || (worktree === undefined && (!workerClean || item === null))
  if (!workerClean && !lookupFailed) {
    log(
      cleanup.kept === "session"
        ? `정리 남음: ${branch} 의 워크트리가 이 세션의 기준 폴더다. 이 세션이 다른 폴더로 옮기면 다음 정리가 지운다`
        : `정리 남음: ${branch} 의 워크트리나 로컬 브랜치가 남았다. cleanup-sweep.ts 출력을 본다`,
    )
  }
  const handoffLeft = !workerClean && existsSync(join(pathOf("from-workers", repo), `pr-${args.pr}`))
  if (lookupFailed) {
    problems.push(`정리 남음: ${branch} 의 워크트리나 로컬 브랜치를 조회하지 못했다`)
  } else if (handoffLeft && cleanup.kept === "session" && ended === null) {
    // 정리는 기준 폴더를 worker 상태보다 먼저 보므로, 이 이유로 남은 것이 worker 가 끝났다는 뜻은 아니다. 다시 돌려도 같아 실패로 두지 않는다
    log(`PR ${args.pr} from-workers 산출물 유지: worker 가 끝난 것을 확인하지 못했다. 다음 정리가 다시 본다`)
  } else if (handoffLeft && cleanup.kept !== "session") {
    log(`PR ${args.pr} from-workers 산출물 유지: worker 정리가 끝나지 않았다`)
    problems.push(`PR ${args.pr} from-workers 산출물 정리를 기다린다`)
    handoffProblem = true
  } else {
    try {
      const handoff = cleanupPrHandoff(repo, args.pr, () => liveOrQueuedSpecs(repo))
      if (handoff.moved) log(`PR ${args.pr} from-workers 산출물을 휴지통으로 옮김: ${handoff.trash}`)
      if (handoff.held) log(`PR ${args.pr} from-workers 산출물 유지: ${handoff.held}. 그 작업이 끝나면 다음 정리가 옮긴다`)
      if (handoff.legacy > 0) log(`규칙 밖의 옛 from-workers 파일 ${handoff.legacy}개는 남김`)
    } catch (e) {
      log(`PR ${args.pr} from-workers 산출물 정리 실패: ${(e as Error).message}`)
    }
  }
  if (boardProblem) problems.push(boardProblem)
  if (lookupFailed || boardProblem) return fail(problems.join("; "))

  let deploy: Deploy = "none"
  if (args.deployWorkflow) {
    const got = await waitDeployed(args, repo, merge)
    deploy = got.deploy
    if (deploy === "success") log(`배포 성공 ${got.sha.slice(0, 9)}`)
    else if (deploy === "failure") log(`배포 실패 ${got.sha.slice(0, 9)}${got.note ? ` (근거: ${got.note})` : ""}`)
    else log("배포를 기다리다 시간이 지났다")
    if (request && evidence) {
      if (got.deploy === "success") recordRequestPr(request, { ...evidence, deployment: "success", deploy_commit: got.sha })
      else if (got.deploy === "failure" || got.deploy === "timeout") {
        recordRequestPr(request, { ...evidence, deployment: "unknown", deploy_commit: null, deploy_verdict: got.deploy })
      }
    }
  }
  const deployed = deploy === "success" || deploy === "none"

  const boardFile = boardPath(repo, args.board)
  let rows: ReturnType<typeof readBoard>
  let links: FollowLinks
  try {
    rows = readOptionalBoard(boardFile) ?? []
    links = item ? peekFollowState(repo).prs : {}
  } catch (error) {
    return fail(boardLookupProblem(args.pr, error))
  }
  let itemRow = item ? rows.find((row) => pyStr(row.id) === item.id) : undefined
  // 제목에 업무 번호가 없는 PR 도 보드의 업무 번호로 마지막 PR 인지 판정한다
  const taskRef = itemRow?.["task-ref"]
  const verdict = judgeLast(args, repo, merged, typeof taskRef === "string" && taskRef ? taskRef : null)
  let last = verdict.last

  const evidenceScope = { board: boardFile, finishing: args.pr }
  // 배포 뒤 할 일 목록에 이미 있는 끝나지 않은 항목은 지킨다(PR 619 리뷰). 새 항목은 만들지 않는다.
  // 지시서, 업무 완료(after-deploy), 보드 done 을 남기고, `orch followup done` 이 항목을 끝낸 뒤 다시 띄우는 마무리가 이어 간다
  let pendingFollowup
  try {
    // 요청 항목이 제외한 PR 의 할 일은 이 마무리를 붙잡지 않는다
    const recorded = managed ? requestOfPr(root, url!) : null
    const recordedPrs = recorded ? completionEvidence(recorded, evidenceScope) : []
    const linkedPrs = new Set([args.pr, ...recordedPrs.map((pr) => pr.url.split("/").at(-1))])
    pendingFollowup = peekFollowups(repo).find((item) => linkedPrs.has(String(item.pr)) && item.done_at === null)
  } catch (e) {
    return fail(`배포 뒤 할 일 목록을 읽지 못했다: ${oneLine((e as Error).message)}`)
  }
  if (pendingFollowup) {
    log(`지시서, 업무 완료, 보드는 배포 뒤 할 일을 끝낸 뒤로 남긴다. 끝내면: ${orchWord()} followup done ${pendingFollowup.pr}`)
    if (!deployed || handoffProblem) return fail(problems.join("; ") || "배포를 확인하지 못했다")
    if (String(pendingFollowup.pr) !== args.pr) return fail(`PR ${pendingFollowup.pr} 의 배포 뒤 할 일이 남았다`)
    out("FINISH-DONE")
    return 0
  }

  let alreadyReflected = false
  let advance: FeatureAdvance | null = null
  // 기능 반영을 계산할 때 읽은 줄 지문. 잠금 안의 보드가 같을 때만 쓴다
  let advanceRev: { rev: string; prRev: string } | null = null
  // 걸린 단계가 이미 끝났거나 어긋나 단계는 두고 머지만 기록할 반영(core/merge-stage.ts). line 은 코디네이터가 볼 줄이다
  let held: { op: BoardOp; line: string } | null = null
  // 합친 기능 항목을 이번에 닫지 못하게 하는 남은 일
  let advanceLeft: string | null = null
  // 이미 반영한 PR 의 마무리를 다시 실행했고, 열어 둔 연동 요청의 합친 기능 항목에 남은 일이 없어 이번에 닫는다
  let closeReflected = false
  const candidate = itemsOfRepo(repo, boardFile, rows, { byRows: !item }).find((row) => (item ? row.id === item.id : reflectedPrs(row).has(args.pr) && isFeatureItem(row)))
  // 되돌린 PR(orch board undo)이면 보드를 고치지 않고 마지막 PR 로도 보지 않는다. 지시서 삭제와 요청 완료가 돌지 않는다
  // feature-repo 와 상관없이 고른 항목의 행을 직접 읽는다. 놓치면 되돌린 PR 로 --auto 를 보내 board.ts 가 거절한다
  let undone = prNumbers(itemRow?.["auto-undone"]).has(args.pr)
  if (undone) last = false
  if (candidate && isFeatureItem(candidate) && !undone) {
    const unlinked =
      item &&
      boardWorkerRows(candidate).find(
        (row) => (row["feature-steps"] || row["pr-row"]) && !row["feature-report"] && !row.pr && (("row" in item && row.worktree === item.row) || (localBranch && row.branch === localBranch)),
      )
    if (unlinked && !hasFeaturePr(candidate, args.pr) && !linkRowPr(args, repo, candidate.id, unlinked.worktree)) {
      return fail(`보드 ${candidate.id} 에 PR ${args.pr} 를 잇지 못했다`)
    }
    // PR 줄이 있는 항목은 줄의 머지로만 끝난다. 어느 줄에도 걸리지 않은 PR(표에서 줄이 빠져 배정이 풀린 worker 의 PR)로는 아래 일반 완료 경로로 내려가지 않는다
    if (!unlinked && hasPrRows(candidate) && !hasFeaturePr(candidate, args.pr) && !reflectedPrs(candidate).has(args.pr)) {
      return fail(
        `보드 ${candidate.id} 의 어느 PR 줄에도 PR ${args.pr} 가 걸려 있지 않다. ${orchWord()} board pr-row ${candidate.id} <번호> --move ${args.pr} --merged 로 그 줄에 옮긴 뒤 다시 실행한다`,
      )
    }
    if (unlinked || hasFeaturePr(candidate, args.pr) || reflectedPrs(candidate).has(args.pr)) {
      const got = boardRow(args, repo, candidate.id)
      if (!got) return fail(`보드 ${candidate.id} 의 기능 단계를 읽지 못했다`)
      const row = { ...got.row, id: candidate.id }
      alreadyReflected = reflectedPrs(row).has(args.pr)
      if (alreadyReflected) {
        last &&= String(row["feature-final-pr"]) === args.pr || featureMergePlan(row, got.steps, args.pr, [])?.lastStage === true
        // 연동 요청의 항목은 board-sync 가 닫지 않는다. 남은 일 때문에 열어 두었으면 다시 실행한 마무리가 남은 일을 다시 보고 닫는다
        // 처음 실행과 같이 마지막 PR 판정(verdict)은 보지 않는다
        if (managed && featureEnded(row, got.steps) && absorbedIds(row).length > 0 && candidate.status !== "done" && deployed && !handoffProblem) {
          advanceLeft = absorbedLeft(args, repo, row, [], { ended }, managed, links)
          closeReflected = advanceLeft === null
          advanceRev = { rev: linesRev(row), prRev: prRowsRev(row) }
        }
      } else {
        // 보드 맞추기와 같이 걸린 단계를 먼저 본다. 이미 끝난 단계가 마지막 단계면 더할 다음 단계가 없으므로 아래 반영으로 항목을 닫는다
        let filesUnreadable = false
        const stageHold = mergeStageHold(row, got.steps, args.pr, () => {
          const files = changedFiles(repo, args.pr)
          filesUnreadable = files === null
          return files
        })
        if (filesUnreadable) return fail(`PR ${args.pr} 에서 바뀐 파일을 읽지 못했다. 보드 ${candidate.id} 의 기능 단계를 끝내지 않는다`)
        if (stageHold && !(stageHold.kind === "closed" && featureMergePlan(row, got.steps, args.pr, [])?.lastStage)) {
          held = { op: mergedOnlyOp(row, args.pr), line: stageHoldLine(row.id, args.pr, stageHold) }
          last = false
        } else {
          // 마지막 PR 이 아니라고 판정했으면(--intermediate 포함) 마지막 구현 단계를 닫지 않는다(lib/board/feature-advance.ts)
          const planned = featureAdvance(repo, row, got.steps, args.pr, { laterPr: () => verdict.known && !verdict.last })
          if (!planned) return fail(`보드 ${candidate.id} 의 기능 단계를 확인하지 못했다`)
          // 설계 표가 깨졌거나 머지 커밋을 읽지 못했다. 고치거나 다시 실행하면 문서를 다시 읽는다
          if (advanceProblem(planned)) return fail(`보드 ${candidate.id} 에 PR ${args.pr} 의 PR 나눔 표를 반영하지 못했다. ${planned.problem}`)
          advance = planned
          // 배포나 산출물 정리가 끝나지 않은 연동 요청은 아래에서 보드를 고치지 않고 끝나므로 남은 일을 보지 않는다
          if (absorbedIds(row).length > 0 && planned.lastStage && !(managed && (!deployed || handoffProblem))) {
            advanceLeft = absorbedLeft(args, repo, row, planned.done, { ended }, managed, links)
            advance = { ...planned, op: settledOp(planned, advanceLeft === null), status: advanceLeft === null ? "done" : "doing" }
          }
          // 업무의 마지막 PR 인지는 보드 항목을 닫을지와 따로 정한다. 합친 항목에 다른 할 일이 남아도 이 업무의 PR 은 끝났다
          last &&= planned.lastStage
        }
        advanceRev = { rev: linesRev(row), prRev: prRowsRev(row) }
      }
    }
  }

  const cleanupSpecs = (final: boolean): void => {
    deleteConflictSpecs(args, repo)
    if (!args.specsDir) return
    if (merged.fork) return
    if (final) deleteBranchSpecs(args, repo, branch)
    else log("지시서 유지: 업무의 마지막 PR 이 아니다")
  }
  let linked = false
  const linkMilestone = (): boolean => {
    if (!item || !("row" in item) || item.row === undefined || linked) return true
    linked = linkRowPr(args, repo, item.id, item.row)
    if (!linked) problems.push(`보드 ${item.id} 에 PR ${args.pr} 를 잇지 못해 단계를 끝내지 않았다`)
    return linked
  }
  const finishReason = `PR #${args.pr} 마무리 FINISH-DONE`
  const unjudgedReason = `PR #${args.pr} ${oneLine(merged.title).trim() || merge} 마무리 FINISH-DONE`
  // 연동 요청의 항목은 board-sync 가 닫지 않는다. 기능이 끝났는데 열어 둔 합친 항목은 다시 실행할 명령을 짧은 출력에도 남긴다
  const tellOpen = (): void => {
    if (undone || !item || absorbedIds(candidate).length === 0) return
    const got = boardRow(args, repo, item.id)
    const row = got && { ...got.row, id: item.id }
    if (!row || candidate?.status === "done" || !featureEnded(row, got.steps)) return
    const left = advanceLeft ?? leftWork(row, { prs: [] })
    out(`REQUEST-OPEN ${request?.id} 보드 ${item.id} 를 열어 두었다${left ? `(${left})` : ""}. 남은 일을 끝냈으면 ${orchWord()} queue finish ${args.pr} 를 다시 실행한다. 항목과 요청을 함께 닫는다`)
  }
  const reflectBoard = (mode: BoardFinish): boolean => {
    if (undone) {
      if (!mode.preview) log(`보드 ${item?.id} 는 PR ${args.pr} 를 되돌린 항목이라 고치지 않는다`)
      return false
    }
    // 이번 마무리가 항목을 done 으로 닫았는가. 요청 완료는 항목이 닫힐 때만 보낸다
    let closed = false
    // 번호로 준 항목(--board-id)은 바로 닫지만, 합친 항목은 다른 작업의 단계가 남을 수 있어 단계별로 반영한다
    const byStep = managed || item?.by !== "id" || absorbedIds(candidate).length > 0
    const stages = itemRow && byStep ? stagesOf(itemRow) : null
    const tagged = itemRow && byStep && hasEventTags(itemRow)
    if (held && item) {
      if (mode.preview) return false
      // 보드 맞추기처럼 되돌리기 기록 없이 쓴다. 단계를 바꾸지 않아 되돌릴 것이 없다
      const rev = advanceRev!
      if (board(args, repo, [held.op], false, (ops) => sameLinesPlan(item.id, rev.rev, ops, rev.prRev)) !== true) {
        problems.push(`보드 ${item.id} 에 PR ${args.pr} 의 머지를 기록하지 못했다. 다시 실행해 현재 단계를 읽는다`)
        return false
      }
      out(held.line)
    } else if (advance && item) {
      // 합친 항목의 다른 PR 은 위의 absorbedLeft 가 이미 봤다
      if (advance.status === "done" && managed && (!mode.allowClose || (candidate && absorbedIds(candidate).length === 0 && otherPrs(repo, candidate, args.pr, links).length > 0))) return false
      if (mode.preview) return advance.status === "done"
      const rev = advanceRev!
      if (board(args, repo, [advance.op], true, (ops) => sameLinesPlan(item.id, rev.rev, ops, rev.prRev)) !== true) {
        problems.push(`보드 ${item.id} 에 PR ${args.pr} 를 반영하지 못했다. 다시 실행해 현재 단계를 읽는다`)
        return false
      }
      if (advance.featureUnknown) out(withNext(`BOARD ${item.id} feature-unknown`, `orch board set ${item.id} --feature <폴더> 로 채운다`))
      closed = advance.status === "done"
      log(`보드 ${item.id} ${advance.status}${advanceLeft === null ? "" : `(합친 항목에 ${advanceLeft})`}`)
    } else if (alreadyReflected && closeReflected && item) {
      if (!mode.allowClose) return false
      if (mode.preview) return true
      const rev = advanceRev!
      closed = board(args, repo, [{ kind: "set", id: item.id, status: "done", fields: { worktree: "" } }], true, (ops) => sameLinesPlan(item.id, rev.rev, ops, rev.prRev)) === true
      if (closed) log(`보드 ${item.id} done`)
      else problems.push(`보드 ${item.id} 를 done 으로 바꾸지 못했다. 다시 실행해 남은 일을 다시 읽는다`)
    } else if (alreadyReflected) {
      closed = mode.allowClose && candidate?.status === "done"
    } else if (item && !byStep) {
      const marked = setBoardDone(args, repo, item.id)
      if (marked === true) {
        closed = true
        log(`보드 ${item.id} done`)
      } else if (marked !== "held") problems.push(`보드 ${item.id} 를 done 으로 바꾸지 못했다`)
    } else if (item && tagged) {
      const got = boardRow(args, repo, item.id)
      if (got) {
        const ready = managed && absorbedIds(got.row).length === 0 && mode.allowClose && verdict.last && got.steps.every((step) => step.done) && otherPrs(repo, got.row, args.pr, links).length === 0
        if (mode.preview) return ready
        const line = recordUnmatched(repo, got.row, got.steps, args.pr)
        if (line) log(line)
        if (ready) {
          closed = board(args, repo, [{ kind: "set", id: item.id, status: "done", fields: { worktree: "" } }], true) === true
          if (!closed) problems.push(`보드 ${item.id} 를 done 으로 바꾸지 못했다`)
          return closed
        }
      }
      if (!mode.preview) log(`보드 ${item.id} 는 사건 꼬리표가 있어 board-sync 에 맡긴다`)
    } else if (item && stages) {
      // worker 줄의 브랜치로 찾은 항목은 보드 맞추기가 이 PR 을 잇기 전일 수 있다. 먼저 줄과 pr 칸에 이어야 그 줄의 묶음 단계를 끝낸다.
      // 잇지 못하면 항목의 단계와 merged-pr 을 건드리지 않는다. 줄의 pr 이 빈 채로 항목 묶음을 끝내면 잘못된 단계가 끝난다
      if (linkMilestone()) {
        // 마일스톤 항목은 done 지점에 닿을 때까지 doing 으로 둔다. 중간 PR 은 merged-pr 에 쌓아 board-sync 가 다시 판정하지 않는다.
        // 판정하지 못한 PR 은 중간 PR 로 본다. 「중간(판정하지 못했다)」 로 적고도 done 으로 바꿔 남은 단계가 보드에서 사라졌다(2026-11-02)
        const result = setBoardMilestone(args, repo, item.id, stages, deploy, verdict, { ended }, mode, links)
        if (mode.preview) return result === "done"
        const why = absorbedIds(candidate).length > 0 ? "합친 항목이라" : !verdict.known ? "마지막 PR 인지 판정하지 못해" : last ? "done 지점 전이거나 끝나지 않은 단계가 남아" : "중간 PR 이라"
        closed ||= result === "done"
        if (result === "done")
          log(
            `보드 ${item.id} done${item.by === "branch" ? "(브랜치로 찾았다)" : ""}${verdict.known ? "" : "(마지막 PR 을 판정하지 못했지만 모든 단계가 끝났고 열린 PR, 작업 중 worker, 남은 일 줄이 없다)"}`,
          )
        else if (result === "doing") log(`보드 ${item.id} 는 ${why} 단계만 끝내고 PR ${args.pr} 를 merged-pr 에 적었다`)
        else problems.push(`보드 ${item.id} 에 PR ${args.pr} 를 반영하지 못했다`)
      }
    } else if (item) {
      const result = setBoardLegacy(args, repo, item.id, verdict, { ended }, managed, mode, links)
      if (mode.preview) return result === "done"
      closed ||= result === "done"
      if (result === "done")
        log(
          `보드 ${item.id} done${item.by === "branch" ? "(브랜치로 찾았다)" : ""}${verdict.known ? "" : "(마지막 PR 을 판정하지 못했지만 모든 단계가 끝났고 열린 PR, 작업 중 worker, 남은 일 줄이 없다)"}`,
        )
      else if (result === "doing")
        log(
          `보드 ${item.id} 는 ${!verdict.known ? "마지막 PR 인지 판정하지 못했거나 끝나지 않은 단계가 남아" : last ? "끝나지 않은 단계가 남아" : "중간 PR 이라"} done 으로 바꾸지 않고 PR ${args.pr} 를 merged-pr 에 적었다`,
        )
      else problems.push(`보드 ${item.id} 에 PR ${args.pr} 를 반영하지 못했다`)
    }
    const closedByFeatureAdvance = closed && advance !== null
    if (!managed && problems.length === 0 && item && (last || closedByFeatureAdvance || !verdict.known)) {
      const unjudgedOpen = !verdict.known && (!closed || (item.by === "id" && !closedByFeatureAdvance))
      const reason = !verdict.known && !closedByFeatureAdvance ? unjudgedReason : finishReason
      completeRequest(repo, item.id, reason, args.run ?? null, closed, unjudgedOpen)
    }
    return closed && problems.length === 0
  }
  const deferRequest = (line: string): number => {
    out(`REQUEST-OPEN ${request?.id} ${line}`)
    return fail("요청의 현재 범위와 배포를 확인한 뒤 마무리를 다시 실행한다")
  }
  // 연동 요청의 항목을 이번에 닫아도 되는가
  let closable = false
  if (managed) {
    // 완료 훅에 보낼 판정과 보드를 닫을 판정에 같은 단계 및 PR 조건을 쓴다.
    closable = deployed && !handoffProblem && reflectBoard({ preview: true, allowClose: true })
    // 마지막 PR 이 아니라고 판정했으면 항목은 닫되 업무의 마지막 PR 로 알리지 않는다.
    // --intermediate 는 닫는 조건을 따르고, 열어 둔 항목을 다시 실행해 닫을 때만 거짓이다
    const midTask = verdict.known && !verdict.last && (closeReflected || !args.intermediate)
    last = closable && !midTask
  }
  const finishing = managed ? startRequestFinish(request, closable, evidenceScope) : {}
  if (finishing.line) return deferRequest(finishing.line)
  try {
    const lastReason =
      managed && advanceLeft !== null
        ? `합친 항목에 ${advanceLeft}`
        : held || (advance && !advance.lastStage)
          ? "다음 기능 단계가 남아 있다"
          : managed && verdict.last && !last && deployed && !handoffProblem
            ? "요청 보드에 마칠 일이 남아 있다"
            : verdict.reason
    log(`마지막 PR 판정: ${last ? "마지막" : "중간"}(${lastReason})`)
    const input = { pr: merged.pr, merge_commit: merge || null, deploy, last_of_task: last, task_number: verdict.number }
    try {
      const result = await fire("after-deploy", input, {
        repo,
        base: merged.base || args.baseBranch || "",
        run: args.run,
        out,
      })
      const failed = result.result === "fail" || result.result === "timeout"
      if (failed) problems.push("after-deploy 핸들러가 실패했다")
    } catch (e) {
      process.stderr.write(`after-deploy 를 내지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
      out("HOOK-FAIL after-deploy error")
      problems.push("after-deploy 핸들러가 실패했다")
    }
    if (!deployed || handoffProblem || (holdBoard && problems.length > 0)) return fail(problems.join("; "))

    if (item) {
      // after-deploy 가 도는 동안 바뀐 보드와 제외 기록을 다시 읽고 나서 닫는다
      try {
        itemRow = readOptionalBoard(boardFile)?.find((row) => pyStr(row.id) === item.id)
        links = peekFollowState(repo).prs
        undone ||= prNumbers(itemRow?.["auto-undone"]).has(args.pr)
      } catch (error) {
        return fail(boardLookupProblem(args.pr, error))
      }
    }

    if (managed) {
      const result = finishDeliveryRequest(
        request,
        verdict.known ? finishReason : unjudgedReason,
        args.run ?? null,
        () => {
          const closed = reflectBoard({ preview: false, allowClose: closable && problems.length === 0 })
          if (problems.length === 0) cleanupSpecs(last && closed)
          if (problems.length === 0 && !closed) tellOpen()
          return closed
        },
        evidenceScope,
      )
      if (result?.ok) {
        out(`REQUEST-DONE ${request.id} to=${result.target}`)
        for (const line of boardLines(result.boards)) out(line)
      } else if (result && !result.ok) {
        return deferRequest(result.line)
      }
    } else {
      cleanupSpecs(last)
      reflectBoard(WRITE_BOARD)
    }
    if (problems.length > 0) return fail(problems.join("; "))
    try {
      requestIssueCheck(boardFile, itemRow?.issue, root)
    } catch {
      log("연결 이슈 조회 예약 실패. 다음 보드 새로 고침에서 함께 확인한다")
    }
    out("FINISH-DONE")
    return 0
  } finally {
    finishing.release?.()
  }
}

// 요청의 자동 완료(머리 주석의 「요청 완료」). 실패해도 마무리는 FINISH-DONE 이다. 답을 직접 보낼 명령을 남긴다
function completeRequest(repo: string, itemId: string, reason: string, run: string | null, closed: boolean, unjudgedOpen: boolean): void {
  let request
  try {
    request = requestOfItem(repo, itemId)
  } catch (e) {
    out(`REQUEST-DONE-FAIL ${itemId} 요청 기록을 읽지 못했다: ${oneLine((e as Error).message)}`)
    return
  }
  if (!request || ["rejected", "done", "failed"].includes(request.state) || isPublicRequest(request)) return
  if (unjudgedOpen) {
    out(`REQUEST-OPEN ${request.id} 마지막 PR 인지 판정하지 못했다. 결과를 적어 ${orchWord()} request done ${request.id} --reason <결과> --knowledge <후보 id> 나 --no-knowledge "<이유>" 로 닫는다`)
    return
  }
  if (!closed) {
    out(`REQUEST-OPEN ${request.id} 보드 ${itemId} 가 끝나지 않아 완료를 보내지 않았다`)
    return
  }
  let result
  try {
    result = answerRequest(repo, request.number, "done", reason, run, new Date().toISOString(), { knowledge: { mode: "auto" } })
  } catch (e) {
    result = { ok: false as const, code: 1 as const, line: oneLine((e as Error).message) }
  }
  if (result.ok) {
    out(`REQUEST-DONE ${request.id} to=${result.target}`)
    for (const line of boardLines(result.boards)) out(line)
  } else {
    out(`REQUEST-DONE-FAIL ${request.id} ${result.line}`)
    try {
      markPendingDone(repo, request.number, reason, new Date().toISOString())
    } catch (e) {
      log(`요청 기록에 남기지 못했다: ${(e as Error).message}`)
    }
    log(`요청 완료를 보내지 못했다. 루프가 다음 틱에 다시 보낸다. 바로 보내려면: ${orchWord()} request done ${request.id} --repo ${shQuote(repo)} --knowledge <후보 id> 나 --no-knowledge "<이유>"`)
  }
}

export function main(argv: string[], runner?: Runner): Promise<number> {
  return runner ? withRun(runner, () => executeMain(argv)) : executeMain(argv)
}

async function executeMain(argv: string[]): Promise<number> {
  let args: Args | null
  try {
    args = parse(argv)
  } catch (e) {
    if (!(e instanceof Usage) && !(e instanceof ConfigError)) throw e
    process.stderr.write(`finish-pr: ${withNext(e.message, "`orch queue finish --help` 로 옵션을 확인한다")}\n`)
    return 2
  }
  if (args === null) {
    out(renderHelp(FINISH))
    return 0
  }
  const mainGuard = guardWrite(args.repo, "queue finish", args.notMain, { prs: [args.pr] })
  if (mainGuard.code !== 0) return mainGuard.code
  args.guardScoped = !!mainGuard.worktrees
  if (mainGuard.ownerRun) args.run = mainGuard.ownerRun
  if (!args.config && !requireMigrated(args.repo, "finish-pr")) return 2
  try {
    // after-deploy 는 머지와 배포를 기다린 뒤에 난다. 시간 제한 값이 틀린 것을 그때 알면 정리와 배포가 이미 끝났다
    if (handlerFile("after-deploy", args.repo)) eventTimeoutSec("after-deploy", args.repo)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(`finish-pr: ${withNext(e.message, "`orch queue finish --help` 로 옵션을 확인한다")}\n`)
    return 2
  }
  if (args.ghHost) process.env.GH_HOST = args.ghHost
  const repo = real(args.repo)
  const pidFile = args.pidFile
  // 실행권을 쥔 마무리 하나만 돈다(lib/queue/finish-claim.ts). 쥐지 못하면 아무것도 하지 않고 끝난다
  let claim: Claim | null = null
  if (pidFile) {
    const begun = beginFinish(repo, args.pr, pidFile)
    if (begun.kind === "running") {
      process.stdout.write(`FINISH-RUNNING ${args.pr} pid ${begun.holder.pid}\n`)
      return 0
    }
    if (begun.kind === "unknown") {
      process.stderr.write(`finish-pr: 같은 PR 의 마무리가 도는지 확인하지 못해 시작하지 않았다: ${begun.reason}\n`)
      return 1
    }
    claim = begun.claim
  }
  try {
    for (let restarting = false; ; restarting = true) {
      let round: RoutingRound | null
      try {
        round = await beginRound(args, repo, restarting)
      } catch (error) {
        return fail(`PR ${args.pr} 마무리 시작 실패: ${(error as Error).message}. 저장소 복구 뒤 마무리를 다시 건다`)
      }
      const code = await finish(args, repo, claim, round)
      if (!pidFile || !claim) return code
      if (!rerunOrRelease(repo, args.pr, pidFile, claim)) {
        claim = null
        const again = retakeForRerun(repo, args.pr, pidFile)
        if (again.kind === "lost") process.stderr.write(`finish-pr: 다시 돌기 표시가 있지만 실행권을 확인하지 못했다. 표시는 남겼다: ${again.reason}\n`)
        if (again.kind !== "rerun") return code
        claim = again.claim
      }
      log("다시 돌기 표시가 있어 마무리를 한 번 더 돈다")
    }
  } finally {
    // 시작 실패나 예외로 끝날 때 남아 있다. 쥔 동안에만 pid 파일을 지운다
    if (pidFile && claim) {
      try {
        unlinkSync(pidFile)
      } catch {
        /* 이미 없다 */
      }
      releaseClaim(claim)
    }
  }
}

export function reportError(e: unknown): void {
  process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
  process.exitCode = 1
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  // 상주 루프가 띄웠어도 이미 시작한 머지다. 자동 조회로 쉬지 않게 한다(lib/github/gh-caller.ts)
  leaveAutomatic("queue finish")
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}

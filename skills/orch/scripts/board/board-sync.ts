import { hasPrRows, rowsItemDone } from "../../../../modules/work-board/pr-rows.ts"
import { reservedError, withGhReserveErrors } from "../lib/github/gh.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { loopCaller } from "../lib/coordinator/main-guard-context.ts"
import { endCountsAsReport, boardWorkerRows, hasOpenPr, rowsReviewPr, supersededOnWorktree, type Revival } from "../core/board-workers.ts"
// --worker-ends 는 루프 내부용이다. 끝난 worker 의 dispatch 와 done|lost 객체를 받아 작업 중 줄을 끝낸다.
// --worker-steps 도 루프 내부용이다. 성공한 worker_done 의 dispatch 와 { steps: 끝낸 단계 번호 목록|null, noPr: PR 없는 지시서인지 } 객체를 받는다.
//     그 dispatch 의 구현·후속 줄이 있는 항목에서 적힌 번호의 단계를 끝낸다. 사건 단계(stages 와 줄 stages 의 번호, 줄 앞 [merge] 표시, 줄 끝 (#N merge) 꼬리표)와 [wait] 단계는 보고로 끝내지 않는다. [wait] 는 확인이 와야 끝난다.
//     번호는 지시서 「할 일」 번호이고, 담당 줄의 todo-steps(띄울 때 남긴 「할 일 번호=단계 번호」 짝)로 단계 번호로 옮긴다. 짝이 없는 줄의 번호는 끝내지 않는다.
//     PR 없는 일의 번호 없는 보고는 그 줄의 todo-steps 가 가리키는 단계만 끝낸다. 짝이 없으면 일반 단계를 끝내지 않는다.
//     보고 받기(worker_done) 한 줄은 담당 worker 가 끝나면 그 줄만 끝낸다. 남은 단계가 있으면 항목은 doing 으로 둔다. 열린 단계가 없을 때만 done 으로 바꾼다. 끝나지 않은 [wait] 가 있으면 done 으로 바꾸지 않는다.
//     보고는 그 항목의 가장 최근 구현·후속 줄(지금 담당자)의 것만 받는다. 다시 연 항목에서 앞 담당자의 옛 보고가 새 단계를 끝내지 않게 한다.
//     리뷰·검증 항목과 기능 항목(기능 단계 줄은 feature-advance 가 맡는다)과 done 항목은 보지 않는다
// --worker-revivals 도 루프 내부용이다. 끊김으로 적힌 줄의 dispatch 와 working|done 객체를 받아 줄을 되살린다(끊김 표시는 한 번 본 순간 상태로 굳지 않는다).
//     살아 있는 dispatch: Orca 의 살아 있음은 폴더 판단보다 먼저다. working 으로 받은 줄은 워크트리 폴더가 안 보여도 되살리고 끊김으로 적지 않는다.
//         받은 값이 없어도 끊김으로 쓰려는 작업 중 줄은 Orca 에 먼저 묻고, 루프 밖에서 부르면 끊김 줄도 물어 살아 있으면 되살린다(board/board-activity.ts 의 liveDispatches).
//         끝남(done)으로 접힌 줄은 되돌리지 않는다. worker-dismiss 와 사람이 부른 worker-end 가 남기는 줄과 모양이 같아 사람이 끝낸 줄인지 알 수 없다.
//     done 은 그 dispatch 나 같은 Task 의 더 새 dispatch 가 성공한 줄과, 줄의 PR 이 머지된 뒤 process_exited 로 끝난 줄이다.
//     superseded 는 같은 Task 가 다른 워크트리에서 새로 뜬 줄이다. done 으로 접되 끝남이 보고로 세어지는 줄은 끊김으로 둔다. 판정은 루프(core/board-workers.ts)가 한다.
//   되살림이 없는 끊김 줄은 같은 워크트리에 더 늦은 다른 dispatch 의 줄이 있거나, 워크트리가 없어졌고 열린 PR 이 없으면 done 으로 고친다.
// 리뷰 항목은 최초 띄우기 이력으로 정한다. 구현 이력·줄·PR 이 있는 항목은 리뷰 종료로 닫지 않는다.
// 보드(board.json)에서 PR 이 머지된 항목의 단계와 상태를 맞춘다.
//
// 하위 줄은 코디네이터가 쓰는 번호 붙은 단계만 둔다. 이 스크립트는 상태 줄을 쓰지 않는다.
// PR 상태나 커밋 같은 자동 줄은 읽기 어렵고 단계와 섞여 보드를 흐린다(사용자 요청).
//
//     - pr 칸의 PR 이 MERGED 면 업무의 마지막 PR 인지 판정한다(lib/pr/last-pr.ts 의 judgeLastPr, 규칙은 config.json 의 finish 절
//       task_pattern, spec_task_pattern, specs_dir). 번호만 언급한 줄은 남기고 PR 하나의 머지가 할 일인 줄만 끝낸다.
//       앞의 설명과 뒤의 괄호는 허용한다. 예를 들어 설정 수정 PR #N 머지(검토 후)는 끝나고 PR #N 머지 뒤 확인은 남는다.
//       [wait: PR #N 머지] 뒤에 일이 있으면 표시만 떼고 일을 남긴다. 표시뿐인 줄은 끝낸다. 줄 끝 사건 꼬리표는 별도 사건 경로가 판정한다.
//       마지막 PR 이어도 남은 단계가 없을 때만 done 으로 바꾼다. 중간이면 pr 칸을 비우고, 하위 항목에 `남은 일: PR #31 #33, 지시서 spec-b.md` 한 줄을 둔다.
//       그 줄은 단계 줄이 아니라 진행률에 세지 않고, 다음 판정 때 새 줄로 바꾼다
//     - gh 조회가 실패해 판정하지 못하면 그 항목을 고치지 않고 다음 틱에 다시 판정한다
//     - 그 밖의 이유로 판정하지 못하면(task_pattern 이 없다, 제목에 업무 번호가 없다) 위와 같이 머지 단계만 끝낸다.
//       남은 단계가 있으면 pr 칸을 비우고 merged-pr 에 적는다.
//       머지 뒤 검증이나 후속 PR 이 남은 항목을 끝난 것으로 보지 않기 위해서다. finish 절이 틀렸으면 stderr 에 한 줄 남긴다
//     - 그 PR 의 마무리(finish-pr)가 돌고 있으면(<orch 작업 폴더>/queue/finish-<PR>.pid 의 프로세스가 살아 있으면) 머지를 반영하지 않는다.
//       마무리가 배포 뒤 판정과 표시(PR!, PR~)로 항목을 고친다. merge-with-finish --finish-log-dir 로 폴더를 바꾸면 보지 못한다
//     - done 으로 바꿀 때는 남은 일 줄을 지운다
//     - 단계를 모두 끝낸 doing 항목: 마일스톤 항목이 아니고, 열린 PR 이 없고(pr 칸이 비었거나 CLOSED), worktree 칸의 워크트리와
//       branch 칸의 브랜치 워크트리가 git 목록에 없고, 남은 일 줄이 없고, 단계(steps)가 하나 이상이며 모두 끝났으면 done 으로 바꾼다.
//       마일스톤 항목은 이미 반영한 PR 이 있고 배포를 기다리지 않으며, 열린 PR, 다른 저장소 PR, 남은 일 줄, 작업 중인 구현과 후속 worker 가 없을 때
//       이미 끝난 가장 늦은 사건으로 다시 보아 남은 단계가 없을 때만 다음 틱에 done 으로 바꾼다. 열린 단계는 이 경로에서 다시 끝내지 않는다. 끝나지 않은 [wait] 가 있으면 바꾸지 않는다.
//       머지 뒤 남은 단계를 코디네이터가 직접 끝낸 항목이 doing 으로 남아 사용자가 물었다(2026-11-03). 워크트리 목록을 읽지 못하면
//       worktree 칸이 빈 항목만 본다. 살아 있는 worker 는 워크트리가 있으므로 워크트리로 가린다
//     - 기다리는 단계만 남은 doing 항목은 wait 로, 할 일이나 worker 나 열린 PR 이 생긴 wait 항목은 doing 으로 바꾼다.
//       조건은 아침 정리, 단계 명령과 함께 쓰는 board/board-activity.ts 머리 주석의 「기다리는 단계」 다. 이번 틱에 닫히는 줄은 열린 단계에서 뺀다.
//       시각 줄을 닫아 열린 단계가 없어진 wait 항목은 doing 으로 바꾼다. 그래야 다음 틱에 위 규칙으로 닫힌다. 남은 표시 없는 줄이나 [auto] 가 있어도 같은 틱에 doing 이 될 수 있다.
//       draft 여부는 state 를 읽는 pr view 에서 함께 읽는다. 읽지 못하면 draft 가 아닌 것으로 본다. 이미 읽은 PR 을 다시 조회하지 않는다.
//       목록에 isDraft 가 없는 새로 연결한 PR 은 그 값을 draft 가 아니라고 기억하지 않는다. 캐시하지 않는 pr view 로 state 와 draft 를 확인한다.
//       꼬리표가 있는 항목도 같은 규칙으로 바꾼다. decide 와 이번 틱에 이미 상태를 바꾸는 항목은 건드리지 않는다.
//     - 다른 항목의 PR 머지: `[wait: PR #N 머지]` 의 N 이 pr 칸에 없으면 그 PR 의 상태를 따로 본다. 머지됐으면 연결된 PR 과 같이 처리한다.
//       작업 단계가 됐으면 항목을 doing 으로 올린다. 기다리던 일이 풀린 것이지 그 단계의 일을 한 것이 아니기 때문이다.
//       wait 표시만 떼므로 뒤에 다른 표시가 있으면 남는다([wait: …] [auto] 구현 은 [auto] 구현). 보드가 거절할 줄(번호가 겹친 줄 따위)은 그 줄만 두고 `BOARD-UNMATCHED` 로 한 번 알린다.
//       PR 이 머지 없이 닫혔을 때도 그대로 두고 `BOARD-UNMATCHED` 로 한 번 알린다(lib/board/board-unmatched.ts). 줄 끝 꼬리표로 기다리는 다른 항목의 PR 도 같다. 조회하지 못했으면 그대로 둔다.
//       이 저장소의 항목(itemsOfRepo)이고 다른 저장소가 띄운 worker 줄이 없을 때만 본다. 그 밖에는 어느 저장소의 PR 번호인지 알 수 없다. 되돌린 PR(auto-undone)은 보지 않는다
//     - 시각 대기: `[wait: YYYY-MM-DD HH:MM]` 의 시각이 지나면 단계를 끝내지 않고 wait 표시만 뗀다. 첫 미완료 단계가 아니어도 떼고, 뒤의 표시([auto], [ask])는 남긴다.
//       시각이 지난 것은 그 단계의 일을 한 것이 아니기 때문이다. 작업 단계가 됐으면 위 「기다리는 단계」 규칙으로 doing 으로 올린다. 푼 단계는 lib/advance/step-ready.ts 에 적어
//       루프가 할 차례를 알리게 하고, 풀기 전에 띄운 worker 의 보고와 리뷰 완료로는 끝내지 않는다. 사건 꼬리표가 있는 줄은 그 사건이 끝내므로 적지 않는다
//     - 단계 목록은 보드 저장소(modules/work-board/ops.ts 의 stepsOf)로 읽고, 고칠 명령은 항목마다 저장소 트랜잭션 하나로 저장한다.
//       gh 조회는 잠금 밖에서 한 번 하고(조회표), 잠금 안에서는 그 결과만으로 지금 줄을 다시 계산한다. 조회표에 없는 값이 필요하면
//       그 항목만 저장하지 않고 다음 틱에 다시 읽는다. 알림과 기록 같은 부수 효과는 저장 결과를 본 뒤에 한다
//     - 예전 버전이 남긴 「자동: 」 줄은 지운다
//     - 무엇이 남으면 닫지 않는지는 갈래마다 다르다. 아래 CLOSE_RULES 표가 정하고, 닫는 동작은 decide 의 끝에서만 만든다
//
//     - 합친 항목(absorbed 칸이 있는 항목, orch board tidy): 마지막 PR 인지 판정하지 않고 그 PR 의 단계만 끝낸다(lib/board/board-ops.ts 의
//       absorbedMergeOps). 단계를 모두 끝낸 doing 항목이면 stages 칸이 있어도 위 규칙으로 닫는다. 남은 일(leftWork)이 있으면 어느 경로로도 닫지 않는다
//
// 마일스톤 항목(stages 칸이 있는 항목, core/milestones.ts)은 위 규칙 대신 사건으로 단계를 끝낸다:
//     - pr 칸의 PR 이 열려 있으면 [pr] 단계를 끝낸다. [pr] 단계가 없는 묶음(기본 「PR 머지」 한 줄)은 그 줄에 PR 번호를 적고 머지 때 끝낸다
//     - 머지됐으면 위와 같이 마지막 PR 인지 판정하고 lib/board/board-ops.ts 의 mergedOps 로 [pr], [merge] 단계를 끝낸다.
//       판정하지 못하면(gh 조회 실패는 빼고) 이 머지로 모든 단계가 끝나고 열린 PR·작업 중인 구현과 후속 worker·남은 일 줄이 없을 때만 마지막 PR 로 보고 닫는다
//       (lib/pr/last-pr.ts 의 closeUnjudged. finish-pr.ts 도 이 함수를 쓰고 같은 worker 만 센다).
//       이 PR 을 기다리거나 참조한 후속 작업이 남으면 머지만 반영한다. 그 밖에는 단계와 pr 칸을 그대로 두고 다음 틱에 다시 판정한다.
//       pr 칸에 다른 열린 PR 이 있으면 같은 업무의 후속 PR 로 보고, 머지된 PR 의 단계와 열린 PR 의 [pr] 단계는 계속 반영한다.
//       마일스톤 항목은 마지막 PR 이어도 done 지점 전이면 doing 으로 남아 잘못 본 값이 업무 완료로 번지지 않는다.
//       마지막 PR 은 pr 칸에 두고 merged-pr 에도 적어 다음 틱에 다시 판정하지 않는다.
//       중간 PR 은 pr 칸을 비우고 merged-pr 에 쌓고 남은 일 줄을 둔다
//     - 항목에 끝나지 않은 [deploy] 단계가 있고 config.json 에 finish.deploy_workflow 와 deploy_branch 가 있으면, 머지 커밋이 든 배포 실행이
//       성공했는지 틱마다 한 번 본다(core/deploy.ts). 성공이면 [deploy] 단계까지 끝낸다. 배포 실행 목록은 틱마다 한 번만 읽는다
//     - 마지막 PR 이 done 지점(board.done_after, 기본 merge)에 닿으면 done 으로 바꾸고 worktree 칸을 비운다.
//       그 지점 앞이라도 [wait] 뒤에 적은 일과 PR 번호만 참조한 일은 남긴다. 이런 일이 남으면 done 으로 바꾸지 않는다.
//     - [release] 단계는 이 스크립트가 끝내지 않는다. board-release.ts 가 끝낸다
//     - config.json 의 board 절이 틀리면 stderr 에 한 줄 남기고 마일스톤 항목의 머지 반영을 건너뛴다
//
// 수동 사건 단계: 줄 끝의 (#PR번호 pr|merge|deploy|release) 를 board.ts 와 같은 파서로 읽는다.
//     꼬리표가 있는 항목은 지정한 사건으로 단계를 끝낸다. 연결된 PR 의 머지 대기도 풀되 뒤에 할 일은 남긴다. 항목에서 제외한 PR 의 꼬리표는 건너뛴다.
//     release 는 board-release.ts 에 맡긴다.
//
// 갱신 필요: 끝나지 않은 단계의 글에 이미 머지된 PR 번호(#N)가 있고 이 틱이 그 단계를 끝내지 않으면, 항목 id, 단계 번호, PR 번호를 알린다.
//     자동으로 끝내지 않는다. 일이 끝났는지는 사람이 정한다. stages 가 가리키는 단계, 사건 꼬리표나 자동 진행 표시가 있는 단계,
//     머지 반영을 미룬 항목(마무리 진행, 다시 판정)과 done 항목은 알리지 않는다. 짧은 출력은 `BOARD <id> update-needed <단계> PR #<번호>` 다.
//     같은 항목·단계·PR·글은 한 번만 알린다(lib/board/board-stale.ts 의 기록). 해결돼 목록에서 빠졌다가 다시 생기거나 단계 글이 바뀌면 다시 알린다
//
// 모든 항목(done 포함)의 worktree 칸이 git 워크트리 목록에 없는 이름이면 칸을 비운다. 끝난 worker 의 워크트리를 정리한 뒤
// 창이 「worker 없음」 을 보이지 않게 한다. 워크트리 목록을 읽지 못하면 비우지 않는다
//
// GitHub 조회 묶기: 브랜치별 머지 PR 과 PR 상태는 이번 틱에 볼 항목들의 브랜치와 번호를 모아 한 번에 읽는다(lib/pr/pr-lookup.ts).
//     물을 것이 하나뿐이거나, 묶음으로 읽지 못했거나, 그 브랜치의 PR 이 더 있을 수 있으면 예전처럼 하나씩 읽는다. 묶음 실패를 「PR 없음」 으로 읽지 않는다
//
// 폴더가 없다는 판정은 이 저장소가 띄운 줄에만 한다. 띄우기 이력이 비어 있으면 dispatch 가 있는 줄은 모두 남의 줄이고, 이력을 읽지 못하면 어느 줄도 폴더로 끝내지 않는다.
//
// 사용법:
//     board-sync.ts [--board PATH] [--repo DIR] [--dry-run]
//
//     --board       board.json. 기본은 work-board 의 board.ts 가 정한 위치
//     --repo        gh 를 돌릴 저장소. 기본은 현재 디렉터리
//     PR 을 처음 연결할 때 finish.task_pattern 으로 읽은 업무 번호도 빈 task-ref 에 넣는다.
//     --open-prs    루프가 이미 읽은 열린 PR JSON 목록(number, headRefName, title). isDraft 가 없으면 연결할 때 pr view 로 확인한다. 목록이 없으면 직접 조회한다
//     --completed-items 루프 내부용. worker_done 을 받은 dispatch 가 맡은 리뷰·검증 보드 항목 id JSON 목록. 그 항목만 끝낸다.
//     --completed-reviews 루프 내부용. 지시서에 보드 항목 id 가 없는 dispatch 의 worker_done 을 받은 리뷰 PR 번호 JSON 목록. id 가 정확히 review-pr-N 인 항목만 끝낸다.
//                   리뷰·검증 항목(그 id 의 가장 최근 지시서에 `리뷰 PR: #N` 이 있거나, 지시서를 못 읽으면 id 가 review-pr-N, verify-pr-N 꼴, 뒤에 -r2 같은 꼬리가 붙어도 된다)은 worker_done 을 받았거나 대상 PR 이 MERGED 면 남은 단계를 끝내고 done 으로 바꾼다. 끝나지 않은 [wait] 는 끝내지 않고, 그 단계가 남으면 항목을 done 으로 바꾸지 않는다.
//     --dry-run     보드를 고치지 않고 바뀔 항목과 부를 보드 명령만 낸다. 단계 목록은 읽는다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts)
//
// done 이 아닌 항목의 pr 칸이 비었으면 worktree 브랜치(없으면 저장한 branch)로 PR 을 연결한다.
// 후속 단계가 남아 비운 머지 PR 은 merged-pr 에 기록해 다시 연결하지 않는다.
// 브랜치로 이은 번호가 클라우드 작업의 것이면 보드에 저장한 뒤 그 작업의 기록(cloud-sessions.json 의 boardPr)에도 적는다. 작업의 PR 이 바뀌었을 때
//     루프가 자동으로 적은 번호만 새 번호로 바꾸게 하려는 것이다(loop/steps/cloud-prs.ts). 잇기 전부터 항목에 있던 번호는 적지 않는다. 적지 못해도 동기화는 성공이다.
// 보드를 함께 쓰는 다른 저장소의 항목은 PR 번호가 같아도 고치지 않는다. feature-repo 칸이 없고 이 저장소가 띄운 줄도 없으면 보드 파일이 있는 저장소의 항목으로 본다.
// 여러 저장소가 한 항목에 worker 줄을 두면 연결 키는 (줄의 저장소, PR 번호)다. 이 저장소의 PR 은 이 저장소가 띄운 줄(lib/board/board.ts 의 boardOwnership)에만
// 잇고, 다른 저장소의 구현·후속 줄만 있으면 대표 브랜치로도 잇지 않는다. 다른 저장소 줄의 PR 번호는 이 저장소에서 조회하지 않고, pr 칸을 다시 쓸 때 남긴다.
// 그 PR 이 pr 칸에 남아 있는 동안(그 저장소가 머지를 반영해 merged-pr 로 옮기기 전)은 이 저장소 PR 이 머지돼도 항목을 done 으로 바꾸지 않는다.
// 이미 merged-pr 에 있는 번호는 pr 칸에 다시 더하지 않는다(keptForeignPrs).
// GH 환경 변수로 gh 실행 파일을 바꾼다.
//
// 짧은 출력(진입점의 orch board sync, lib/output.ts): 바꾼 항목마다 `BOARD <id> done|updated`(dry-run 은 would-done, would-update), 끝 줄 `BOARD-SYNC <바뀐 항목 수>` 다.
// 기능 단계(feature-advance)를 확인하지 못한 항목은 그 항목만 건너뛰고 `BOARD-SYNC-SKIP <id> <꼬리표>: <설명>` 을 낸다.
//     꼬리표는 core/feature-stages.ts 의 featurePlanProblem 이 정한다(worker-row-missing, stage-count 따위). 다른 항목은 계속 반영한다
// 걸린 단계만 반영: 기능 단계 worker 줄의 머지는 그 줄이 걸린 단계에만 반영한다(core/merge-stage.ts). 걸린 단계가 이미 끝났으면
//     `BOARD <id> merge-not-advanced PR #<N> …`, 스펙을 새로 만든 PR 이 다른 단계에 걸렸으면 `BOARD-SYNC-SKIP <id> stage-mismatch: …` 를 내고
//     단계는 그대로 둔 채 머지만 merged-pr 로 옮긴다. 되돌리기 기록과 BOARD-AUTO 알림은 만들지 않는다
// 되돌리기 표시(board.ts 의 「자동 반영 기록」): worker PR 머지를 반영하는 틱(기능 단계, 마일스톤과 일반 항목의 머지, 사건 꼬리표의 머지)에는
//     그 항목의 동작 묶음 전체에 되돌리기 표시(auto merge:<PR>)를 붙인다. 반영하지 않는 틱에 기록이 있는 항목의 상태나 worktree 칸만 바꾸는 set 에는 기록에 더하는 표시(extend)를 붙인다.
//     같은 틱에 다른 PR 을 잇는 동작에는 붙이지 않는다. 붙이면 되돌릴 때 방금 이은 PR 까지 풀린다.
//     PR 없는 보고, 배포, 시각 대기, 끊김 줄 반영은 기록하지 않는다. merged-pr 와 auto-undone 의 PR 을 함께 이미 반영한 PR 로 본다
// 거절된 항목: 보드가 한 항목의 명령을 거절하면 그 항목만 저장하지 않고 `BOARD-SYNC-SKIP <id> refused: <이유>` 를 낸다. 다른 항목은 계속 반영한다
// 종료 코드: 0 반영했다(또는 --dry-run, 건너뛰거나 거절된 항목이 있어도), 1 보드나 띄우기 이력을 읽지 못했거나 보드 잠금을 얻지 못했다, 2 사용법 오류

import { StateUnavailable } from "../lib/state-layout.ts"
import { reviewPrOfItem, reviewPrsByItem, reviewOriginsByItem, isReviewItem } from "../lib/review/review.ts"
import { loadNotified, saveNotified, staleKey, textRev } from "../lib/board/board-stale.ts"
import { withNext } from "../lib/help/next.ts"
import { boardHelp } from "../lib/help/board.ts"
import { prTaskRef } from "../lib/board/board.ts"
import { followLinks, ignoredPrs, recordWaiting, recordUnmatched, recordUnpicked, unmatchedRecords, pruneUnmatched } from "../lib/board/board-unmatched.ts"
import { itemsOfRepo, readBoard } from "../lib/board/board.ts"
import type { BoardItem, BoardStep } from "../core/board.ts"
import { absorbedIds, detailLines, isWorkerReportStep, reflectedPrs } from "../core/board.ts"
import { prRepositoryKey, scopedPrKey } from "../core/board-pr-reference.ts"
import { hasBareStepPr, hasScopedStepPr, readScopedPr, scopedSteps, stepPrScope, withLocalPrScope } from "../lib/board/step-pr-scope.ts"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { rawSection } from "../core/config-zone.ts"
import { taggedItemSteps, itemSteps, detailText as textOf, NOTE, noteLine, prNumbers, withNote } from "../lib/board/board.ts"
import type { BoardDetail as Detail } from "../lib/board/board.ts"
import { deployVerdict, parseRuns } from "../core/deploy.ts"
import type { DeployVerdict, RunRow } from "../core/deploy.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { deliveryRequestItems } from "../lib/coordinator/requests.ts"
import { baseRefspec } from "../lib/pr/merge-readiness.ts"
import { PrLookup } from "../lib/pr/pr-lookup.ts"
import { closeUnjudged, hasActiveWorker, holdsClose, judgeLastPr, rulesFrom } from "../lib/pr/last-pr.ts"
import { boardSettings, eventKinds, eventNumbers, hasPrGroup, prStages, stagesOf } from "../lib/board/milestones.ts"
import {
  absorbedMergeOps,
  advanceOps,
  autoExtendable,
  autoFlag,
  foldLostOps,
  leftWork,
  mergePrSteps,
  mergeWaitOps,
  releasedMergeWaits,
  mergeWaitPr,
  mergeWaitStep,
  mergedOps,
  withoutWait,
  opArgs,
  prMergeOps,
  rewriteFirst,
  stepPrs,
  withAutoOps,
} from "../lib/board/board-ops.ts"
import type { BoardSettings } from "../lib/board/milestones.ts"
import type { LastPrRules, LastPrVerdict } from "../lib/pr/last-pr.ts"
import type { WorkerRow } from "../core/board-workers.ts"
import {
  advanceProblem,
  changedFiles,
  featureAdvance,
  hasFeaturePr,
  mergedOnlyOp,
  rowChangeLines,
  rowUnpicked,
  settledOp,
  stageHoldLine,
  unpickedProblem,
  type FeatureAdvance,
} from "../lib/board/feature-advance.ts"
import { featurePlanProblem, finalFeatureStageFinished, isFeatureItem } from "../core/feature-stages.ts"
import { outside } from "../lib/github/outside.ts"
import { mergeStageHold, type ChangedFile, type MergeStageHold } from "../core/merge-stage.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { mayHaveCodexJobs } from "../lib/cloud/gate.ts"
import { prWritten } from "../lib/cloud/board.ts"
import { cloudRecords, noteSyncedPr, type CloudRecord } from "../lib/cloud/records.ts"
import { transact, type Plan } from "../../../../modules/work-board/store.ts"
import { boardFormatProblem } from "../../../../modules/work-board/format.ts"
import { applyOp, find, normalizeItem, type Board, type BoardOp, type Fields, type Item } from "../../../../modules/work-board/ops.ts"
import { createHash } from "node:crypto"
import { waitTimeMs } from "../core/step-ready.ts"
import { pruneReleased, readReleased, recordReleased, releasedBody, releasedHeld } from "../lib/advance/step-ready.ts"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { stageTag, parseEventTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { emit, short } from "../lib/output.ts"
import { lineProblem } from "../../../../extensions/work-board/hooks/line-rules.js"
import { activityRepo, currentBranch, itemActivity, linkedPrs, ownPrs, prNumber, prSnapshot, undonePrs, waitedPrs as waitedPrsOf, workerActivity, type PrSnapshot } from "./board-activity.ts"
import { baseTarget, finishRunning, followUpPrs, linkBase, openPrOps, prToLink, prToReflect, rowTargets, tagReached, type LinkTarget } from "./board-links.ts"

const USAGE = "사용법: board-sync.ts [--board PATH] [--repo DIR] [--dry-run]"
const LEGACY_AUTO = "자동: "
const SKIP_STATUS = new Set(["done"])

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  "worker-ends": { type: "string" },
  "worker-revivals": { type: "string" },
  "worker-steps": { type: "string" },
  board: { type: "string" },
  repo: { type: "string" },
  "open-prs": { type: "string" },
  "completed-reviews": { type: "string" },
  "completed-items": { type: "string" },
  "dry-run": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

// 짧은 출력(진입점의 orch board sync)은 아래 brief 줄만 낸다. `board-sync: …` 설명 줄은 판정 줄이 아니라 버린다
function out(line: string): void {
  emit(line)
}

function brief(line: string): void {
  if (short()) process.stdout.write(`${line}\n`)
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

// 기능 단계를 확인하지 못한 항목은 이번 틱에 고치지 않고 건너뛴다. 다른 항목은 계속 반영한다.
// 경고 줄은 루프 로그에만 남는다(loop/steps/board.ts 의 relay). 원인은 고치지 않고 featurePlanProblem 의 꼬리표로 알린다
function skipLine(id: string, item: BoardItem, steps: BoardStep[], source: string | { report: string }, problem?: string): string {
  return withNext(`BOARD-SYNC-SKIP ${id} ${problem ?? featurePlanProblem(item, steps, source) ?? "unknown: 기능 단계를 확인하지 못했다"}`, `orch board show ${id} --full 로 단계 줄을 확인해 고친다`)
}

// 판정의 출력 줄. out 은 설명과 판정 줄(짧은 출력에서는 판정 줄만), brief 는 짧은 출력에서만 내는 줄이다
type Log = ["out" | "brief", string]
// 항목 하나의 판정 결과. skip 은 이번 틱에 이 항목을 고치지 않는다는 뜻이다. notice 는 갱신 필요 알림 기록의 새 값(바뀌지 않았으면 null)이다
type Decision = {
  skip: boolean
  cmds: BoardOp[]
  finish: boolean
  logs: Log[]
  notice: Record<string, string> | null
  reflected: { pr: string; steps: BoardStep[] } | null
  // 머지됐지만 PR 줄을 고를 근거가 없어 반영하지 않은 PR. 코디네이터에게 한 번 알리도록 적는다(lib/board/board-unmatched.ts)
  unpicked: string[]
  // 이번에 처음 적는 PR 번호와 그것을 찾은 브랜치. 클라우드 작업의 번호면 저장한 뒤 그 기록에 적는다
  linked: { pr: number; branch: string; items: string[] }[]
  // 단계가 기다리는 다른 항목의 PR 마다 저절로 풀리지 않는 까닭(closed, stuck). null 이면 그런 까닭이 없다. 조회하지 못한 PR 은 없다
  waited: Map<string, "closed" | "stuck" | null>
  // 이번에 대기를 푼 단계. 보드를 저장하기 전에 적는다(lib/advance/step-ready.ts 의 recordReleased)
  released: { step: string; told: boolean }[]
}

// 조회표에 없는 질문이 잠금 안의 판정에서 나왔다. 그 항목은 다음 틱에 다시 판정한다
class RetryLater extends Error {}

// 푼 단계를 적지 못해 보드를 저장하지 않는다
class ReleaseUnrecorded extends Error {}

// 조회표(설계 「board-sync 와 board-follow 의 계획 함수」). 잠금 밖의 첫 판정은 기록 모드로 돌며 외부 조회를 실제로 부르고 값(과 예외)을 남긴다.
// 잠금 안의 계획 함수는 replay() 로 받은 조회표로 같은 판정을 돈다. 남긴 값만 돌려주고, 없는 질문이면 RetryLater 를 던진다.
// 다시 돌기의 seed 는 그 호출의 덮개에만 남겨 계획 함수가 기록을 바꾸지 않는다(계획 함수는 여러 번 불릴 수 있다)
class Lookups {
  private readonly memo: Map<string, { value?: unknown; error?: unknown }>
  private readonly replaying: boolean
  private readonly overlay = new Map<string, unknown>()
  constructor(memo = new Map<string, { value?: unknown; error?: unknown }>(), replaying = false) {
    this.memo = memo
    this.replaying = replaying
  }
  ask<T>(key: string, fetch: () => T): T {
    if (this.overlay.has(key)) return this.overlay.get(key) as T
    const hit = this.memo.get(key)
    if (hit) {
      if ("error" in hit) throw hit.error
      return hit.value as T
    }
    if (this.replaying) throw new RetryLater(`조회표에 없는 질문이다: ${key}`)
    try {
      const value = fetch()
      this.memo.set(key, { value })
      return value
    } catch (error) {
      if (!(error instanceof RetryLater)) this.memo.set(key, { error })
      throw error
    }
  }
  // 아직 묻지 않은 질문이면 make 의 값을 그 답으로 둔다
  seed<T>(key: string, make: () => T): void {
    if (this.overlay.has(key) || this.memo.has(key)) return
    const value = make()
    if (this.replaying) this.overlay.set(key, value)
    else this.memo.set(key, { value })
  }
  replay(): Lookups {
    return new Lookups(this.memo, true)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// pr 칸을 다시 쓰는 set 동작에 다른 저장소 줄의 PR 번호를 남긴다
function keepPrs(op: BoardOp, keep: Set<string>): BoardOp {
  if (op.kind !== "set" || op.fields?.pr === undefined || keep.size === 0) return op
  const list = [...new Set([...prNumbers(op.fields.pr), ...keep])].join(", ")
  return { ...op, fields: { ...op.fields, pr: list } }
}

// pr 칸을 다시 쓸 때 남길 다른 저장소 줄의 PR 번호. 이미 merged-pr 에 있는 번호를 다시 더하면 두 저장소가 번갈아 돌 때마다 보드를 쓴다.
// 지금 pr 칸에 있는 번호는 merged-pr 에 있어도 남긴다. 이 저장소가 전에 머지한 같은 번호의 PR 일 수 있어, 빼면 다른 저장소의 열린 PR 을 잃는다.
// 이번 틱에 merged-pr 에 더하는 번호는 pr 칸에 있어도 남기지 않는다. 되돌린 PR(auto-undone)은 merged-pr 에 없으므로 남긴다
export function keptForeignPrs(item: Record<string, unknown>, ops: BoardOp[], foreign: Set<string>): Set<string> {
  const listed = prNumbers(item.pr)
  const merged = prNumbers(item["merged-pr"])
  const merging = new Set(ops.flatMap((op) => (op.kind === "set" ? [...prNumbers(op.fields?.["merged-pr"])] : [])).filter((one) => !merged.has(one)))
  return new Set([...foreign].filter((one) => !merging.has(one) && (listed.has(one) || !merged.has(one))))
}

// 이 틱이 끝내기로 한 그 항목의 단계 번호
function stepNumbers(ops: BoardOp[], id: string): number[] {
  return ops.flatMap((op) => (op.kind === "step" && op.id === id ? [Number(op.number)] : []))
}

// 머지 반영 기록(auto-undo)이 있는 항목의 상태나 worktree 칸만 바꾸는 동작에 기록에 더하는 표시를 붙인다(머리 주석의 「되돌리기 표시」)
function extendUndo(item: Record<string, unknown>, ops: BoardOp[]): BoardOp[] {
  const undo = item["auto-undo"] as { kind?: unknown; pr?: unknown } | undefined
  if (!undo || typeof undo !== "object" || typeof undo.kind !== "string" || !undo.pr) return ops
  return ops.map((op) => (autoExtendable(op) ? ({ ...op, auto: autoFlag(`${undo.kind}:${undo.pr}`, true) } as BoardOp) : op))
}

const stepOp = (id: string, number: number | string): BoardOp => ({ kind: "step", id, number: String(number) })

// 닫는 갈래마다 보는 남은 일. 적힌 것이 하나라도 남으면 닫지 않고, 적지 않은 것은 남아도 닫는다. 닫는 조건은 여기서만 고친다.
// 갈래는 자기 줄에 적힌 이름의 값을 모두 넘긴다(CloseBasis). 갈래끼리 다른 줄은 지금 동작을 그대로 옮긴 것이다
//   step         끝나지 않은 단계. 이번 틱에 끝내는 단계를 빼는 범위는 갈래가 정한다
//   wait         끝나지 않은 [wait] 단계
//   doneAfter    done 지점(board.done_after) 앞이거나 그 뒤에 수동 단계가 남았다(core/milestones.ts 의 advanceSteps)
//   reopened     이미 반영한 머지인데 이번에 다시 끝낼 단계가 있다. 사람이 다시 연 것이다
//   featureStage 기능 항목의 마지막 단계나 PR 줄이 끝나지 않았다
//   prWork       PR 이 있는 일이다. 보고가 아니라 머지로 닫는다
//   laterPr      같은 업무의 뒤 PR 이 남았다
//   openPr       이 저장소의 열린 PR. 상태를 읽지 못한 PR 도 열린 것으로 본다
//   foreignPr    pr 칸에 남은 다른 저장소의 PR
//   worker       작업 중인 구현이나 후속 worker, 남은 워크트리나 브랜치. 리뷰와 검증 worker 는 어느 갈래에서도 닫기를 붙잡지 않는다(리뷰 항목은 rowsDone 이 따로 본다)
//   note         남은 일 줄
//   unmet        마지막 PR 인지 판정하지 못한 항목을 닫는 조건이 모자라다(lib/pr/last-pr.ts 의 closeUnjudged)
//   request      연동 요청의 항목. PR 마무리가 닫는다
//   absorbed     합친 항목에 남은 일(lib/board/board-ops.ts 의 leftWork)
export const CLOSE_RULES = {
  // 리뷰 완료 보고나 대상 PR 머지
  review: ["wait"],
  // 담당 worker 의 보고 받기 단계
  report: ["step"],
  // --worker-steps 의 보고
  workerSteps: ["prWork", "step"],
  // 기능 단계의 보고와 머지
  feature: ["featureStage"],
  // 이미 반영한 머지의 배포 성공. 이 저장소의 열린 PR 이 남았으면 배포를 보지 않아 이 갈래에 오지 않는다
  deployed: ["doneAfter"],
  // 이미 반영한 머지. 배포를 기다리지 않는다
  reflected: ["openPr", "foreignPr", "note", "worker", "doneAfter", "reopened"],
  // 마일스톤 항목의 머지. 마지막 PR 인지 판정했다
  judged: ["doneAfter"],
  // 마일스톤 항목의 머지. 마지막 PR 인지 판정하지 못했다
  unjudged: ["unmet"],
  // stages 가 없는 항목의 머지. 합친 항목은 다음 틱의 allDone 이 닫는다
  merged: ["absorbed", "laterPr", "openPr", "foreignPr", "step"],
  // 단계를 모두 끝낸 doing 항목
  allDone: ["openPr", "foreignPr", "absorbed", "worker", "note", "step", "featureStage"],
  // 어느 갈래로 왔든 마지막에 한 번 더 본다
  item: ["request", "absorbed"],
} as const

export type CloseBasis = { [By in keyof typeof CLOSE_RULES]: { by: By; left: Record<(typeof CLOSE_RULES)[By][number], boolean> } }[keyof typeof CLOSE_RULES]

// 그 갈래가 보는 남은 일 가운데 처음 남은 것. 없으면 null 이고 닫아도 된다
export function closeBlock({ by, left }: CloseBasis): string | null {
  return CLOSE_RULES[by].find((name) => (left as Record<string, boolean>)[name]) ?? null
}

// advanceOps 와 mergedOps 는 finish-pr 도 쓰는 묶음이라 닫는 동작을 함께 낸다. 여기서는 그 앞의 단계와 뒤의 기록만 받고, 닫는 동작은 decide 의 끝에서 만든다
function aroundClose({ ops }: { ops: BoardOp[] }): { steps: BoardOp[]; record: BoardOp[] } {
  const at = ops.findIndex((op) => op.kind === "set" && op.status === "done")
  return at < 0 ? { steps: ops, record: [] } : { steps: ops.slice(0, at), record: ops.slice(at + 1) }
}

// 머지 커밋이 배포됐는지(core/deploy.ts). 배포 실행 목록은 한 번만 읽어 runs 에 둔다. 머지 커밋을 읽지 못하면 wait 이다
function deployedNow(repo: string, num: string, deploy: { workflow: string; branch: string }, cache: { runs: RunRow[] | null }): DeployVerdict {
  const merge = github().pulls.viewJson(num, "mergeCommit", { cwd: repo, killSignal: "SIGKILL", shape: ".mergeCommit.oid", lookup: "merge-commit" })
  const commit = merge.ok ? merge.value.mergeCommit : null
  const oid = commit && typeof commit === "object" ? String((commit as { oid?: unknown }).oid ?? "").trim() : ""
  if (!/^[0-9a-f]{7,64}$/.test(oid)) return "wait"
  if (cache.runs === null) {
    // 이름만 적으면 이름이 같은 태그를 받아, 배포된 커밋이 없어 배포를 영영 확인하지 못한다
    git(repo, ["fetch", "-q", "origin", baseRefspec(deploy.branch)])
    const runs = outside().deployRuns({ branch: deploy.branch, workflow: deploy.workflow }, { cwd: repo })
    cache.runs = runs.code === 0 ? parseRuns(runs.stdout) : []
  }
  return deployVerdict(cache.runs, oid, (ancestor, sha) => git(repo, ["merge-base", "--is-ancestor", ancestor, sha]).code === 0).verdict
}

// finish 절의 판정 규칙. 설정이 틀리면 알리고 null 이다(머지 단계만 끝낸다)
function lastPrRules(repo: string): LastPrRules | null {
  try {
    return rulesFrom(rawSection(loadConfig(repo), "finish"), repo)
  } catch (e) {
    if (!(e instanceof ConfigError) && !(e instanceof Error)) throw e
    err(`board-sync: 마지막 PR 판정 규칙을 읽지 못해 머지 단계만 끝낸다: ${(e as Error).message}`)
    return null
  }
}

// 머지한 PR 의 제목과 브랜치(제목에 업무 번호가 없으면 항목의 task-ref 도)로 마지막 PR 인지 판정한다. 규칙(task_pattern)이 없으면 null 이다. PR 을 읽지 못하면 retry 다
function judge(repo: string, num: string, rules: LastPrRules | null, taskRef: unknown = null): LastPrVerdict | null {
  if (!rules?.taskPattern) return null
  const got = jsonResult<{ title?: unknown; headRefName?: unknown; headRefOid?: unknown }>(
    github().pulls.viewJson(num, "title,headRefName,headRefOid", { cwd: repo, killSignal: "SIGKILL", lookup: "pr-title" }),
  )
  if (!got.ok || typeof got.data !== "object" || got.data === null) {
    return { last: null, retry: true, number: null, prs: [], specs: [], reason: `PR ${num} 의 제목과 브랜치를 읽지 못했다` }
  }
  const title = typeof got.data.title === "string" ? got.data.title : ""
  const branch = typeof got.data.headRefName === "string" ? got.data.headRefName : ""
  const head = typeof got.data.headRefOid === "string" ? got.data.headRefOid : undefined
  return judgeLastPr(repo, { number: num, title, branch, head, taskRef: typeof taskRef === "string" && taskRef ? taskRef : null }, rules)
}

// 다른 저장소 줄에만 연결된 PR 번호. 이 저장소에서 조회하지 않는다
function foreignPrsOf(rows: WorkerRow[], foreign: (row: WorkerRow) => boolean): Set<string> {
  const local = new Set(rows.filter((row) => !foreign(row)).flatMap((row) => [...prNumbers(row.pr)]))
  return new Set(
    rows
      .filter(foreign)
      .flatMap((row) => [...prNumbers(row.pr)])
      .filter((one) => !local.has(one)),
  )
}

// 끝나지 않았는데 머지된 PR 번호(#N)를 가리키는 단계. 이 틱의 명령이 끝낼 단계, stages 가 가리키는 사건 단계,
// 사건 꼬리표나 자동 진행 표시가 있는 단계는 따로 끝나므로 뺀다. 다른 저장소의 PR 과 항목에서 제외한 PR(skip)은 조회하지 않는다
function staleSteps(
  item: Record<string, unknown>,
  id: string,
  steps: BoardStep[],
  commands: BoardOp[],
  stateFor: (pr: unknown) => string | null,
  skip: Set<string>,
): { number: number; pr: string; text: string }[] {
  if (!/#\d/.test(JSON.stringify([item.details, item.next]))) return []
  const scheduled = new Set(stepNumbers(commands, id))
  const events = eventNumbers(item)
  const known = reflectedPrs(item)
  const found: { number: number; pr: string; text: string }[] = []
  for (const step of steps) {
    if (step.done || scheduled.has(step.number) || events.has(step.number)) continue
    if (stageTag(step.text) !== null || parseEventTag(step.text) || parseStepMark(step.text)?.mark) continue
    const pr = stepPrs(step).find((num) => known.has(num) || (!skip.has(num) && stateFor(num) === "MERGED"))
    if (pr) found.push({ number: step.number, pr, text: step.text })
  }
  return found
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: false })
  } catch (e) {
    err(`${USAGE}\nboard-sync: ${(e as Error).message}`)
    return 2
  }
  const values = parsed.values
  if (values.help) {
    out(boardHelp("sync", []))
    return 0
  }
  let board: string
  try {
    board = values.board ? resolve(values.board) : boardPath(resolve(values.repo ?? "."))
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    err(`board-sync: ${e.message.replace(/\s+/g, " ")}`)
    return 2
  }
  const repo = resolve(values.repo ?? ".")
  const inLoop = Boolean(loopCaller(mainCheckout(repo)))
  // 보드를 나눠 쓰는 저장소의 루프 한 틱이면 이 저장소가 띄운 worker 의 항목만 고친다. 항목의 PR 번호를 이 저장소 기준으로 조회하므로
  // 남의 항목을 보면 번호가 겹친 이 저장소 PR 로 done 처리할 수 있다. 나머지 항목은 보드 저장소의 루프가 맡는다
  const sharedLoop = inLoop && mainCheckout(repo) !== boardRepo(repo, board)
  if (!values["dry-run"]) {
    // 메인 확인은 보드 파일이 있는 저장소 기준이다. 단 --repo 의 루프 한 틱이 부른 동기화는 --repo 기준으로 본다.
    // 보드를 나눠 쓰는 저장소(finish.board 를 같은 파일로 둔 저장소)의 루프는 자기 저장소의 PR 을 그 보드에 반영해야 하는데,
    // 보드 저장소의 메인이 다른 Run 이라 틱마다 NOT-MAIN 으로 실패했다(2026-11-18)
    const target = inLoop ? repo : boardRepo(repo, board)
    const mainGuard = guardWrite(target, "board sync", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
  }
  const dryRun = values["dry-run"] === true
  let workerEnds: Record<string, "done" | "lost">
  try {
    const parsed: unknown = JSON.parse(values["worker-ends"] ?? "{}")
    if (!isRecord(parsed) || !Object.values(parsed).every((value) => value === "done" || value === "lost")) throw new Error("dispatch 와 done|lost 객체가 아니다")
    workerEnds = parsed as Record<string, "done" | "lost">
  } catch (e) {
    err(`board-sync: --worker-ends: ${(e as Error).message}`)
    return 2
  }
  let workerRevivals: Record<string, Revival>
  try {
    const parsed: unknown = JSON.parse(values["worker-revivals"] ?? "{}")
    if (!isRecord(parsed) || !Object.values(parsed).every((value) => value === "working" || value === "done" || value === "superseded"))
      throw new Error("dispatch 와 working|done|superseded 객체가 아니다")
    workerRevivals = parsed as Record<string, Revival>
  } catch (e) {
    err(`board-sync: --worker-revivals: ${(e as Error).message}`)
    return 2
  }
  let workerSteps: Record<string, { steps: number[] | null; noPr: boolean }>
  try {
    const parsed: unknown = JSON.parse(values["worker-steps"] ?? "{}")
    const valid = (value: unknown): boolean =>
      isRecord(value) && typeof value.noPr === "boolean" && (value.steps === null || (Array.isArray(value.steps) && value.steps.every((n) => Number.isInteger(n) && n > 0)))
    if (!isRecord(parsed) || !Object.values(parsed).every(valid)) throw new Error("dispatch 와 { steps, noPr } 객체가 아니다")
    workerSteps = parsed as typeof workerSteps
  } catch (e) {
    err(`board-sync: --worker-steps: ${(e as Error).message}`)
    return 2
  }
  let completedReviews: number[] = []
  try {
    const parsed: unknown = JSON.parse(values["completed-reviews"] ?? "[]")
    if (!Array.isArray(parsed) || !parsed.every((n) => Number.isInteger(n) && n > 0)) throw new Error("PR 번호 목록이 아니다")
    completedReviews = parsed
  } catch (e) {
    err(`board-sync: --completed-reviews: ${(e as Error).message}`)
    return 2
  }
  let completedItems: string[] = []
  try {
    const parsed: unknown = JSON.parse(values["completed-items"] ?? "[]")
    if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string")) throw new Error("항목 id 목록이 아니다")
    completedItems = parsed
  } catch (e) {
    err(`board-sync: --completed-items: ${(e as Error).message}`)
    return 2
  }
  let items: Record<string, unknown>[]
  try {
    const parsed = JSON.parse(readFileSync(board, "utf8")) as { items?: unknown }
    if (parsed.items === undefined) throw new Error("'items'")
    const problem = boardFormatProblem(parsed)
    if (problem) throw new Error(problem)
    items = (parsed.items as unknown[]).filter(isRecord)
    // 저장소가 잠금 안에서 주는 보드와 같은 꼴로 맞춘다(줄은 {text, done})
    for (const item of items) normalizeItem(item as Item)
  } catch (e) {
    err(`board-sync: 보드를 읽지 못했다: ${board}: ${(e as Error).message}`)
    return 1
  }

  type Pr = { title?: string; number: number; headRefName: string; state?: string; isDraft?: boolean }
  let open: Pr[] | null = null
  if (values["open-prs"]) {
    try {
      open = JSON.parse(values["open-prs"])
      if (!Array.isArray(open)) throw new Error("목록이 아니다")
    } catch (e) {
      err(`board-sync: --open-prs: ${(e as Error).message}`)
      return 2
    }
  }
  let reviewOrigins: ReturnType<typeof reviewOriginsByItem>
  try {
    reviewOrigins = reviewOriginsByItem(repo, items)
  } catch (e) {
    // 상태 배치를 옮기는 중이라는 오류는 그 글 그대로 내는 처리(lib/state-layout.ts)에 맡긴다
    if (e instanceof StateUnavailable) throw e
    err(`board-sync: 띄우기 이력을 읽지 못해 보드를 맞추지 않는다: ${(e as Error).message}`)
    return 1
  }
  // 머리 주석의 「살아 있는 dispatch」. 루프는 끊김 줄을 이미 판정해 --worker-revivals 로 주므로 루프 밖에서만 다시 묻는다
  const activity = activityRepo(repo, items, { board, ends: workerEnds, revivals: workerRevivals, askLost: !inLoop })
  if (activity.ownershipError !== null) err(`board-sync: 띄우기 이력을 읽지 못해 폴더가 없다는 이유로 worker 줄을 끝내지 않는다: ${activity.ownershipError}`)
  for (const error of activity.live.errors) err(`board-sync: Orca worker 목록을 읽지 못해 폴더로 판단한다: ${error.replace(/\s+/g, " ")}`)
  for (const id of activity.live.dispatches) workerRevivals[id] = "working"
  const { ownItems, gone, foreign: isForeign, autoAdvance } = activity
  if (activity.cloudsError !== null) err(`board-sync: 클라우드 작업 기록을 읽지 못해 기다리는 항목을 wait 로 내리지 않는다: ${activity.cloudsError}`)
  // 다른 저장소의 항목(itemsOfRepo)은 PR 번호가 같아도 판정하지 않는다. 이 저장소의 worker 가 끝낸 항목은 띄우기 이력에 없어도 본다
  const repoItems = new Set(itemsOfRepo(repo, board, items).map((item) => String(item.id)))
  const localItems = new Set([...repoItems, ...completedItems])
  if (activity.autoAdvanceError !== null) err(`board-sync: board.auto_advance 를 읽지 못해 사람 차례 상태를 바꾸지 않는다: ${activity.autoAdvanceError}`)
  const root = mainCheckout(repo)
  const scope = stepPrScope(repo, board)
  const runs: { runs: RunRow[] | null } = { runs: null }
  // 머리 주석의 「GitHub 조회 묶기」. 처음 물을 때 이번 틱에 볼 항목들의 것을 함께 읽고, 읽지 못한 것은 null 이라 부르는 쪽이 하나씩 읽는다.
  // 후보에 빠진 것이 있어도 하나씩 읽을 뿐 판정은 같다
  const prs = new PrLookup(repo, "number,headRefName,state,title")
  const watched = items.filter((item) => {
    const id = String(item.id)
    if (item.status === "done" || (sharedLoop && !ownItems.has(id))) return false
    return item["feature-repo"] ? !isFeatureItem(item) || item["feature-repo"] === root : localItems.has(id)
  })
  // 묶음 없는 PR 이 이미 있는 항목은 PR 이 없는 줄의 브랜치만 묻는다
  const itemBranches = (item: Record<string, unknown>): string[] => {
    const rows = boardWorkerRows(item).filter((row) => !isForeign(row))
    const linked = [...prNumbers(item.pr)].some((one) => !hasPrGroup(item, one) && !hasFeaturePr(item, one)) && taggedItemSteps(item).length === 0
    const names = rows.filter((row) => !linked || prNumbers(row.pr).size === 0).map((row) => currentBranch(activity, row))
    return linked ? names : [...names, currentBranch(activity, item)]
  }
  const itemPrs = (item: Record<string, unknown>, reviews: Map<string, number | null>): string[] => {
    const foreign = foreignPrsOf(boardWorkerRows(item), isForeign)
    const reflected = reflectedPrs(item)
    const steps = withLocalPrScope(itemSteps(item), scope.bare(item, itemSteps(item))).filter((step) => !step.done && (parseEventTag(step.text) || !parseStepMark(step.text)?.mark))
    const target = isReviewItem(item, reviewOrigins) ? (rowsReviewPr(item) ?? reviewPrOfItem(String(item.id), reviews)) : null
    return [
      ...[...prNumbers(item.pr)].filter((one) => !foreign.has(one)),
      ...steps.flatMap(stepPrs).filter((one) => !reflected.has(one)),
      ...waitedPrs(item).map(({ pr }) => pr),
      ...(target === null ? [] : [String(target)]),
    ]
  }
  // 머리 주석의 「다른 항목의 PR 머지」 로 볼 단계와 그 PR. 번호가 이 저장소의 것으로 확실한 항목만 본다
  const waitedPrs = (item: Record<string, unknown>, ignored?: ReadonlySet<string>, steps = withLocalPrScope(itemSteps(item), scope.bare(item, itemSteps(item)))) =>
    repoItems.has(String(item.id)) ? waitedPrsOf(activity, item, ignored, steps) : []
  // 줄 끝 꼬리표로 기다리는 다른 항목의 PR. 그 PR 이 머지 없이 닫히면 사건이 오지 않아 줄이 끝나지 않는다.
  // 이 항목의 PR 과 다른 저장소의 worker 줄이 있는 항목은 닫혀도 wait 로 내려가지 않아 멈춘 것이 따로 드러나므로 뺀다
  const taggedWaits = (item: Record<string, unknown>, ignored: ReadonlySet<string>): Set<string> => {
    if (activity.rowsOf(item) !== "own") return new Set()
    const own = ownPrs(item, ignored)
    return new Set(
      taggedItemSteps(item)
        .flatMap((step) => (step.done ? [] : (parseEventTag(step.text)?.pr ?? [])))
        .filter((pr) => !own.has(pr) && !ignored.has(pr)),
    )
  }
  let headsRead = false
  const batchedHead = (branch: string) => {
    if (!headsRead) {
      headsRead = true
      const names = new Set([branch, ...watched.flatMap(itemBranches)].filter(Boolean))
      if (names.size > 1) prs.prefetch(names)
    }
    return prs.complete(branch)
  }
  let snapshots: Map<number, PrSnapshot> | null = null
  const batchedSnapshot = (num: string, reviews: Map<string, number | null>): PrSnapshot | null => {
    if (!snapshots) {
      const numbers = new Set([num, ...watched.flatMap((item) => itemPrs(item, reviews))].map(Number))
      snapshots = numbers.size > 1 ? prs.snapshots([...numbers]) : new Map()
    }
    return snapshots.get(Number(num)) ?? null
  }
  // 조회표 위의 외부 조회. 키 하나가 질문 하나이고, 같은 틱에서 같은 질문은 한 번만 실제로 부른다
  const queries = (look: Lookups) => {
    const snapshotFor = (pr: unknown): PrSnapshot => {
      const num = prNumber(pr)
      if (!num) return { state: null, draft: false }
      return look.ask(`pr:${num}`, () => batchedSnapshot(num, reviewItems()) ?? prSnapshot(num, repo))
    }
    const reviewItems = (): Map<string, number | null> => look.ask("review-prs", () => reviewPrsByItem(repo))
    const rules = (): LastPrRules | null => look.ask("last-pr-rules", () => lastPrRules(repo))
    const judgeOnce = (num: string, taskRef: unknown): LastPrVerdict | null => look.ask(`judge:${num}:${String(taskRef ?? "")}`, () => judge(repo, num, rules(), taskRef))
    return {
      snapshotFor,
      stateFor: (pr: unknown): string | null => snapshotFor(pr).state,
      // 새로 연결한 PR 의 상태를 아직 묻지 않았으면 목록 값으로 채운다. 목록에 isDraft 가 없으면 draft 가 아니라고 기억하지 않고,
      // 캐시하지 않는 pr view 로 확인한다(다음 틱의 상태 조회를 가리지 않게)
      noteLinked: (found: Pr): void =>
        look.seed(`pr:${found.number}`, () => {
          if (typeof found.isDraft === "boolean") return { state: found.state ?? "OPEN", draft: found.isDraft }
          return look.ask(`pr-fresh:${found.number}`, () => {
            const viewed = prSnapshot(found.number, repo, false)
            return viewed.state !== null ? viewed : { state: found.state ?? "OPEN", draft: false }
          })
        }),
      mergedPrForBranch: (branch: string): Pr | undefined =>
        look.ask(`merged-branch:${branch}`, () => {
          const batched = batchedHead(branch)
          if (batched) {
            const found = batched.find((pr) => pr.headRefName === branch && pr.state === "MERGED")
            // isDraft 는 넘기지 않는다. 새로 연결한 PR 의 상태는 noteLinked 가 캐시 없이 다시 확인한다
            return found && { number: found.number, headRefName: branch, state: found.state, title: String(found.title ?? "") }
          }
          const query = { state: "merged", head: branch, limit: 100, fields: "number,headRefName,state,title" }
          const got = jsonResult<Pr[]>(github().pulls.list(query, { cwd: repo, prHistory: false, lookup: "merged-head" }))
          return got.ok && Array.isArray(got.data) ? got.data.find((pr) => pr.headRefName === branch && pr.state === "MERGED") : undefined
        }),
      // 이 저장소의 열린 PR 목록. 루프가 준 목록이 없으면 한 번 조회하고, 조회에 실패하면 null 이다
      openPrsKnown: (): Pr[] | null =>
        open ??
        look.ask("open-prs", () => {
          const got = jsonResult<Pr[]>(github().pulls.list({ state: "open", limit: 200, fields: "number,headRefName,title" }, { cwd: repo, lookup: "open-prs" }))
          return got.ok && Array.isArray(got.data) ? got.data : null
        }),
      // 끊김 줄 정리가 보는 열린 PR 목록. 루프가 주는 목록은 설정한 작성자의 PR 만 담아 남의 PR 을 리뷰하던 줄을 잘못 접으므로 쓰지 않고,
      // 작성자를 가리지 않고 한 번 조회한다. 조회에 실패하면 null 이라 워크트리 기준으로 접지 않는다
      allOpenPrs: (): Pr[] | null =>
        look.ask("all-open-prs", () => {
          const got = jsonResult<Pr[]>(github().pulls.list({ state: "open", limit: 500, fields: "number,headRefName,title" }, { cwd: repo, lookup: "open-prs" }))
          return got.ok && Array.isArray(got.data) ? got.data : null
        }),
      deploymentFor: (num: string, deploy: { workflow: string; branch: string }): DeployVerdict => look.ask(`deploy:${num}`, () => deployedNow(repo, num, deploy, runs)),
      // 설정을 읽지 못한 이유는 처음 읽을 때 한 번 알린다. skipped 는 그 틱에 건너뛰는 일이다
      settings: (skipped: string): BoardSettings | null =>
        look.ask("board-settings", () => {
          try {
            return boardSettings(repo)
          } catch (e) {
            err(`board-sync: 보드 설정을 읽지 못해 ${skipped}: ${(e as Error).message}`)
            return null
          }
        }),
      rules,
      judge: judgeOnce,
      reviewItems,
      // worker 생존은 orca 로 확인한다. 작업 중 줄의 dispatch 목록이 같으면 결과가 같으므로 그 목록을 키로 둔다
      activeWorker: (rows: WorkerRow[]): boolean => {
        const working = rows.filter((row) => row.status === "working").map((row) => (typeof row.dispatch === "string" ? row.dispatch.trim() : ""))
        return look.ask(`active-worker:${JSON.stringify(working)}`, () => hasActiveWorker(rows))
      },
      ignored: (item: Item): Set<string> =>
        ignoredPrs(
          repo,
          item,
          look.ask("follow-links", () => followLinks(repo)),
        ),
      finishing: (pr: string): boolean => look.ask(`finishing:${pr}`, () => finishRunning(repo, pr)),
      // 클라우드 작업의 기록. 읽지 못한 이유는 한 번 알리고 null 이다
      cloudJobs: (): CloudRecord[] | null =>
        look.ask("cloud-records", () => {
          try {
            return cloudRecords(repo)
          } catch (e) {
            err(`board-sync: 클라우드 작업 기록을 읽지 못해 클라우드 작업일 수 있는 항목에 PR 을 잇지 않는다: ${(e as Error).message}`)
            return null
          }
        }),
      taskRef: (title: string): string | null => look.ask(`task-ref:${title}`, () => prTaskRef(repo, title)),
      // 기능 단계 반영은 안에서 gh 와 git 으로 설계 표를 읽는다. 입력이 같으면 결과가 같으므로 입력 전체를 키로 둔다
      // 머지 PR 의 바뀐 파일(core/merge-stage.ts). 읽지 못하면 null 이고 막지 않는다
      prFiles: (pr: string): ChangedFile[] | null => look.ask(`pr-files:${pr}`, () => changedFiles(repo, pr)),
      featureAdvance: (it: BoardItem, steps: BoardStep[], source: string | { report: string }) => {
        const key = createHash("sha256")
          .update(JSON.stringify([it, steps, source]))
          .digest("hex")
        // 마지막 구현 단계는 뒤 PR 이 남았다고 판정하면 닫지 않는다(lib/board/feature-advance.ts). 판정은 틱 안에서 한 번이라 키에 넣지 않는다
        const laterPr = (): boolean => typeof source === "string" && judgeOnce(source, it["task-ref"])?.last === false
        return look.ask(`feature-advance:${key}`, () => featureAdvance(repo, it, steps, source, { laterPr }))
      },
    }
  }
  const changed: string[] = []
  const notified = loadNotified(repo)
  let notifiedChanged = false
  const now = Date.now()
  // 판정이 메모리의 줄에 찍는 끝난 시각. 잠금 밖과 안의 판정이 같은 입력을 보도록 틱마다 하나로 둔다
  const stamp = new Date(now).toISOString()
  const requestItems = deliveryRequestItems(root)
  // 대기를 푼 단계. 같은 보드를 보는 다른 저장소의 루프가 틱 중에 풀 수 있어 판정할 때마다 읽는다. 읽지 못하면 한 번 알리고 없는 것으로 본다
  let releasedUnreadable = false
  const releasedRows = (): ReturnType<typeof readReleased> => {
    try {
      return readReleased(board)
    } catch (e) {
      if (!releasedUnreadable) err(`board-sync: 대기를 푼 단계의 기록을 읽지 못했다: ${(e as Error).message}`)
      releasedUnreadable = true
      return []
    }
  }
  // 항목 하나의 판정. 외부 조회는 조회표(look)로만 하고, 출력 줄과 기록은 결과에 담는다. 잠금 밖에서 한 번(기록), 잠금 안의 계획 함수에서
  // 다시(남긴 값만) 부르므로 바깥 상태를 바꾸지 않는다. item 은 그 판정이 고쳐도 되는 보드의 항목이다
  const decide = (item: Record<string, unknown>, look: Lookups, supersededRows: Set<WorkerRow>): Decision => {
    const id = String(item.id)
    const logs: Log[] = []
    const out = (line: string): void => {
      logs.push(["out", line])
    }
    const brief = (line: string): void => {
      logs.push(["brief", line])
    }
    const q = queries(look)
    const { stateFor, snapshotFor } = q
    // 이 저장소가 맡지 않는 항목이다. 아무것도 쓰지 않는다
    const unpicked: string[] = []
    const waited: Decision["waited"] = new Map()
    // 표시를 뗀 글은 이번 틱의 상태 판정과 다음 틱의 완료 방지에 함께 쓴다.
    const unmarked = new Map<number, string>()
    const released: Decision["released"] = []
    const rememberRelease = (number: number, text: string, told: boolean): void => {
      unmarked.set(number, text)
      released.push({ step: releasedBody(text), told })
    }
    const skip = (): Decision => ({ skip: true, cmds: [], finish: false, logs, notice: null, reflected: null, unpicked, linked: [], waited, released: [] })
    const originalSteps = itemSteps(item)
    const bare = hasBareStepPr(item, originalSteps)
      ? look.ask(`step-pr-scope:${JSON.stringify([item["feature-repo"], item["request-to"], item["request-from"], id, boardWorkerRows(item).map((row) => [row.role, row.dispatch])])}`, () =>
          scope.bare(item, originalSteps),
        )
      : "local"
    const stepsOfItem = () => withLocalPrScope(itemSteps(item), bare)
    // 저장소가 특정된 단계만 따로 반영한다. 이 결과를 다른 PR 의 반영 기록과 섞으면 같은 번호의 PR 을 되돌릴 때 함께 풀린다.
    if ((scope.owner || repoItems.has(id)) && autoAdvance !== null && (item.status === "doing" || item.status === "wait")) {
      const undone = prNumbers(item["auto-undone"])
      const scoped = scopedSteps(
        item,
        stepsOfItem(),
        bare,
        () => look.ask("step-pr-host", scope.defaultHost),
        (pr) => prRepositoryKey(pr) === look.ask("step-pr-local-key", scope.currentKey) && (undone.has(pr.number) || q.ignored({ ...item, id }).has(pr.number)),
      )
      const edits: BoardOp[] = []
      const copy: Board = { items: [structuredClone(item) as Item] }
      for (const step of scoped.unknown) out(`board-sync: ${id} ${step.number}번 PR 저장소를 모름. 소유자/저장소#번호 또는 PR 주소를 적는다`)
      for (const { step, targets, action } of scoped.rows) {
        for (const pr of targets) {
          const key = scopedPrKey(pr)
          const read = look.ask(`step-pr:${key}`, () => readScopedPr(repo, pr, scope.currentHost()))
          if ("error" in read) {
            out(`board-sync: ${id} ${step.number}번 PR ${key} 조회 실패. ${read.error}`)
            continue
          }
          if (read.state !== "MERGED" || action?.key !== key || releasedHeld(releasedRows(), item, [step], "").has(step.number)) continue
          const freeing = action.kind === "release" ? withoutWait(id, step) : null
          const ops = freeing?.ops ?? [stepOp(id, step.number)]
          const trial = structuredClone(copy)
          if (!ops.every((op) => applyOp(op, trial).ok)) continue
          copy.items = trial.items
          edits.push(...ops)
          if (freeing) rememberRelease(step.number, freeing.text, true)
          out(`board-sync: ${id} ${step.number}번 PR ${key} 가 머지돼 ${freeing ? "대기 표시를 뗐다" : "단계를 끝냈다"}`)
        }
      }
      if (edits.length) {
        if (releasedUnreadable) return skip()
        return { ...skip(), skip: false, cmds: edits, released }
      }
    }
    if (sharedLoop && !ownItems.has(id)) return skip()
    const cmds: BoardOp[] = []
    const after: BoardOp[] = []
    // 갈래는 끝낼 단계(after), 반영한 PR(reflected), 닫자는 근거(bases)만 낸다. 닫을지와 닫는 동작은 갈래가 끝난 뒤 한곳에서 정한다
    const bases: CloseBasis[] = []
    const closable = (): boolean => bases.some((basis) => closeBlock(basis) === null)
    // 기능 단계 반영 하나. 닫는지를 그 동작에 담는다(settledOp)
    let advance: FeatureAdvance | null = null
    // 닫는 이유의 안내. 닫을 때만 낸다
    let finishNotice: string | null = null
    // 닫은 뒤에 적는 칸 기록
    let record: BoardOp[] = []
    // 이번 틱에 머지 반영을 미룬 항목(기능 검증, 마무리 진행, 다시 판정)은 끝나지 않은 단계를 갱신 필요로 알리지 않는다
    let hold = false
    let stageHold: MergeStageHold | null = null
    let reflected: { pr: string; steps: BoardStep[] } | null = null
    // 이번 틱에 반영하는 worker PR 머지. 있으면 명령 묶음 전체에 되돌리기 표시를 붙인다
    let autoPr: string | null = null
    // 이번 틱에 PR 을 잇는 동작. 머지 반영이 아니라 되돌리기 표시를 붙이지 않는다
    const links = new Set<BoardOp>()
    const linked: Decision["linked"] = []
    const pushLink = (op: BoardOp): void => {
      links.add(op)
      cmds.push(op)
    }
    // 끝난 worker 의 워크트리가 정리됐으면 칸을 비운다. done 항목도 본다
    const workerRows = boardWorkerRows(item)
    const missing = new Set<string>()
    // 끊김으로 적힌 줄을 다시 판정한 결과로 고친다. working 은 워크트리 폴더가 안 보여도 되살린다(머리 주석의 「살아 있는 dispatch」). 성공으로 끝난 줄은 머지 뒤 정리로 워크트리가 지워졌어도 done 으로 고친다.
    // 닫힌 항목에는 작업 중으로 되살리지 않고 성공으로 끝난 것만 고친다. 고친 줄은 이번 틱의 뒤 판정이 같은 값으로 보게 메모리 값도 바꾼다
    for (const row of workerRows.filter((row) => row.status === "lost" && row.dispatch && Object.hasOwn(workerRevivals, row.dispatch))) {
      const revival = workerRevivals[row.dispatch!]
      // 대체돼 접는 줄은 성공 보고가 아니다. 끝남이 보고나 리뷰 완료로 세어지는 줄은 접으면 단계나 항목이 닫히므로 끊김으로 둔다
      if (revival === "superseded" && endCountsAsReport(item, row)) continue
      if (revival === "working" && item.status === "done") continue
      const ended = revival !== "working"
      // 끝남으로 고치는 줄은 대표 칸을 지키며 접는다(foldLostOps). 작업 중으로 되살리는 줄은 worker-add 가 대표 칸을 이 줄로 옮긴다
      if (ended) cmds.push(...foldLostOps(id, item, row as WorkerRow & { dispatch: string }))
      else cmds.push({ kind: "worker-add", id, role: row.role, fields: { worktree: row.worktree }, dispatch: row.dispatch! })
      row.status = ended ? "done" : "working"
      row.endedAt = ended ? stamp : null
    }
    // 되살림 판정이 없는 끊김 줄 가운데 다시 띄울 일이 없는 줄을 끝남으로 고친다(받은 요청 96). 같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있거나,
    // 워크트리가 정리돼 없어졌고 그 줄의 브랜치와 PR 번호로 열린 PR 이 없는 줄이다. 열린 PR 목록을 읽지 못했으면 워크트리 기준은 보지 않는다.
    // Orca 가 판정한 줄(되살림이 있는 줄)과 끝남이 보고로 세어지는 줄(endCountsAsReport: 보고 대기, 리뷰, 검증)은 건드리지 않는다.
    // 그런 줄을 done 으로 접으면 보고나 리뷰를 받은 것으로 단계와 항목이 끝난다
    // dispatch 가 없는 줄도 건드리지 않는다. 보드 명령 worker-add 가 dispatch 없이 부르면 새 배정으로 보고 줄의 at 을 지금으로 덮어,
    // 접힌 옛 줄이 최신 담당 줄로 보여 다른 worker 의 완료 보고를 가린다
    for (const row of workerRows.filter((row) => row.status === "lost" && row.dispatch && !Object.hasOwn(workerRevivals, row.dispatch) && !endCountsAsReport(item, row))) {
      if (!supersededRows.has(row)) {
        if (!gone(row.worktree)) continue
        const known = q.allOpenPrs()
        if (known === null || hasOpenPr(row, known)) continue
      }
      cmds.push(...foldLostOps(id, item, row as WorkerRow & { dispatch: string }))
      row.status = "done"
      row.endedAt = stamp
    }
    for (const row of workerRows.filter((row) => row.status === "working")) {
      const end = row.dispatch && Object.hasOwn(workerEnds, row.dispatch) ? workerEnds[row.dispatch] : null
      if (end) cmds.push({ kind: "worker-end", id, result: end, dispatch: row.dispatch! })
      else if (gone(row.worktree) && !missing.has(row.worktree)) {
        missing.add(row.worktree)
        cmds.push({ kind: "worker-end", id, result: "lost", worktree: row.worktree, clear: true })
      }
    }
    if (typeof item.worktree === "string" && item.worktree && gone(item.worktree) && !workerRows.some((row) => row.status === "working" && row.worktree === item.worktree))
      cmds.push({ kind: "set", id, fields: { worktree: "" } })
    // 머지나 보고를 반영하지 못해 다음 틱으로 미룰 때 쓸 결정. 단계는 두고, 앞에서 정한 worker 줄과 워크트리 칸은 저장한다. 그 사실은 단계 판정과 무관하다
    const rowOps = [...cmds]
    const rowsOnly = (): Decision => ({ skip: false, cmds: extendUndo(item, rowOps), finish: false, logs, notice: null, reflected: null, unpicked, linked: [], waited, released: [] })
    const old = (Array.isArray(item.details) ? item.details : []) as Detail[]
    const reportSteps = !SKIP_STATUS.has(String(item.status)) && old.some((detail) => isWorkerReportStep(textOf(detail))) ? stepsOfItem() : []
    const reportStep = reportSteps.find((step) => !step.done && isWorkerReportStep(step.text))
    let details = old
    const feature = isFeatureItem(item)
    if (feature && item["feature-repo"] && item["feature-repo"] !== root) return skip()
    if (!item["feature-repo"] && !localItems.has(id)) return skip()
    const tagged = item.status === "done" ? [] : taggedItemSteps(item)
    // 여러 저장소가 항목을 나눠 쓰면 이 저장소 줄에 연결된 PR 만 판정한다. 다른 저장소의 번호는 pr 칸을 다시 써도 남긴다.
    const foreignPrs = foreignPrsOf(workerRows, isForeign)
    const absorbed = absorbedIds(item).length > 0
    // 항목에서 제외한 PR. pr 칸에 남아 있어도 반영할 PR 과 남은 PR 로 보지 않는다
    const ignored = q.ignored({ ...item, id })
    const workerNow = () => workerActivity(activity, item, { ends: workerEnds })
    // 닫기를 붙잡는 worker. 리뷰와 검증은 세지 않는다
    const closeWorker = (ends = workerEnds) => workerActivity(activity, item, { ends, counts: holdsClose })
    // 합친 항목을 이번 틱에 닫지 못하게 하는 남은 일. 이번에 끝내는 단계와 반영하는 PR, 머지되지 않고 닫힌 PR 은 뺀다
    const mergedLeft = (): string | null => {
      const known = new Set([...reflectedPrs(item), ...ignored, reflected?.pr, autoPr])
      return leftWork(
        { ...item, id },
        {
          closing: [...stepNumbers([...cmds, ...after], id), ...(advance?.done ?? [])],
          prs: [...prNumbers(item.pr)].filter((one) => !known.has(one) && (foreignPrs.has(one) || stateFor(one) !== "CLOSED")),
          working: closeWorker().working,
        },
      )
    }
    // 머리 주석의 「시각 대기」. 단계는 끝내지 않고 표시만 뗀다
    if (item.status !== "done" && JSON.stringify([item.details, item.next]).includes("[wait:")) {
      const steps = stepsOfItem()
      const events = eventNumbers(item)
      for (const step of steps) {
        if (step.done || events.has(step.number) || stageTag(step.text) !== null) continue
        const mark = parseStepMark(step.text)
        const at = mark?.mark === "wait" ? waitTimeMs(mark.condition) : null
        if (at === null || at > now) continue
        // 보드는 명령 하나를 거절하면 묶음을 모두 저장하지 않는다. 사본에 먼저 해 보고, 거절되면 그 줄만 두고 알린다
        const { text, ops } = withoutWait(id, step, "기다리던 시각이 지난 뒤 할 일")
        const copy: Board = { items: [structuredClone(item) as Item] }
        if (!ops.every((op) => applyOp(op, copy).ok)) {
          out(`BOARD-SYNC-SKIP ${id} wait-stuck: ${step.number} 번 단계의 시각 대기 표시를 떼지 못했다. orch board step 으로 고친다`)
          continue
        }
        after.push(...ops)
        // [auto], [ask] 는 그 표시의 알림이 가고, 사건 꼬리표 단계는 사건이 끝낸다. 둘 다 따로 알리지 않는다
        rememberRelease(step.number, text, Boolean(parseEventTag(step.text)) || parseStepMark(text)?.mark !== null)
        out(`board-sync: ${id} 의 ${step.number} 번 단계가 기다리던 시각이 지나 wait 표시를 뗀다. 단계는 끝내지 않는다`)
      }
    }
    // 대기를 푼 단계 가운데 이 근거로 끝내지 않을 것의 번호. rowAt 에 띄운 worker 의 보고는 그보다 뒤에 푼 단계를 끝내지 않는다.
    // rowAt 이 없으면(어느 단계를 했는지 말하지 않는 리뷰 완료) 푼 단계를 모두 남긴다
    const heldSteps = (steps: BoardStep[], rowAt?: unknown): Set<number> => {
      const open = steps.filter((step) => !step.done)
      if (open.length === 0) return new Set()
      const started = Date.parse(String(rowAt ?? ""))
      const held = new Set(
        releasedRows()
          .filter((row) => row.item === id && !(started >= row.at))
          .map((row) => row.step),
      )
      return new Set(open.filter((step) => held.has(releasedBody(step.text))).map((step) => step.number))
    }
    const heldNotice = (held: Set<number>, why: string): void => {
      if (held.size > 0) out(`board-sync: ${id} 의 ${[...held].join(",")} 번 단계는 ${why} 끝내지 않는다. 일이 끝났으면 orch board step ${id} <번호> done`)
    }
    // PR 머지가 끝내지 않을 푼 단계. tell 이면 남긴 이유를 한 줄 낸다
    const mergeHeld = (steps: BoardStep[], pr: string, tell = false): Set<number> => {
      const held = steps.some((step) => !step.done) ? releasedHeld(releasedRows(), item, steps, pr) : new Set<number>()
      if (tell) heldNotice(held, "대기를 푼 단계이고 이 PR 의 worker 가 맡은 단계로 적혀 있지 않아 PR 머지로")
      return held
    }
    const reviewItems = q.reviewItems()
    const reviewOnly = isReviewItem(item, reviewOrigins)
    const target = reviewOnly ? (rowsReviewPr(item) ?? reviewPrOfItem(id, reviewItems)) : null
    const review = target === null ? null : [id, String(target)]
    const reviewMerged = (): boolean => review !== null && !ignored.has(review[1]) && !undonePrs(item).has(review[1]) && stateFor(review[1]) === "MERGED"
    const endedNow = cmds.some((op) => op.kind === "worker-end")
    const endedAfterChange = typeof item.stepAt === "string" && workerRows.some((row) => typeof row.endedAt === "string" && Date.parse(row.endedAt) > Date.parse(String(item.stepAt)))
    const rowsDone = reviewOnly && workerRows.length > 0 && (endedNow || endedAfterChange) && !workerNow().working
    const waitNotice = (waits: BoardStep[]): void => {
      if (waits.length > 0) out(`board-sync: ${id} 는 끝나지 않은 wait 단계 ${waits.map((step) => step.number).join(", ")} 가 남아 done 으로 바꾸지 않는다`)
    }
    const reviewDone =
      !SKIP_STATUS.has(String(item.status)) &&
      (rowsDone || (review && ((!Array.isArray(item.workers) && (completedItems.includes(id) || (/^review-pr-\d+$/.test(id) && completedReviews.includes(target!)))) || reviewMerged())))
    const featureReporter = workerRows.find((row) => row.dispatch && row["feature-report"] === "pending" && (row.status === "done" || workerEnds[row.dispatch] === "done"))
    if (reviewDone) {
      const steps = stepsOfItem()
      // 리뷰가 끝나도 머지를 기다렸다가 할 일은 남긴다. 다음 틱에도 같은 리뷰 완료로 끝내지 않는다.
      const merged = review && reviewMerged() ? review[1] : null
      const held = heldSteps(steps)
      const closing = new Set(merged ? mergePrSteps(steps, merged) : [])
      const remaining = steps.filter(
        (step) => !step.done && !closing.has(step.number) && (parseStepMark(step.text)?.mark === "wait" || hasScopedStepPr(step) || (merged && stepPrs(step).includes(merged))),
      )
      if (merged) {
        const edits = mergeWaitOps(id, remaining, merged)
        autoPr = merged
        after.push(...edits)
        if (edits.length && item.status === "wait") after.push({ kind: "set", id, status: "doing" })
      }
      after.push(...steps.filter((one) => !one.done && !remaining.includes(one) && !held.has(one.number)).map((one) => stepOp(id, one.number)))
      bases.push({ by: "review", left: { wait: remaining.length > 0 || held.size > 0 } })
      waitNotice(remaining.filter((step) => parseStepMark(step.text)?.mark === "wait" && (!merged || !mergeWaitStep(step, merged))))
      heldNotice(held, "대기를 푼 단계라 리뷰 완료로")
    } else if (review) {
      // 리뷰 브랜치에는 구현 PR 을 연결하지 않는다. 리뷰 완료 보고나 대상 PR 머지로만 끝낸다.
    } else if (featureReporter && !SKIP_STATUS.has(String(item.status))) {
      const steps = stepsOfItem()
      const source = { report: featureReporter.dispatch! }
      const plan = q.featureAdvance({ ...item, id }, steps, source)
      if (!plan || advanceProblem(plan)) {
        out(skipLine(id, { ...item, id }, steps, source, plan?.problem))
        return rowsOnly()
      }
      advance = plan
      bases.push({ by: "feature", left: { featureStage: plan.status !== "done" } })
      hold = true
    } else if (reportStep) {
      // 대표 칸이 비거나 옛 작업으로 바뀌어도 배정 시각으로 마지막 담당자를 찾는다.
      const reporter = workerRows
        .filter((row) => row.role === "impl" || row.role === "follow")
        .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))
        .at(-1)
      // 줄만 끝낸 뒤 단계 쓰기에 실패했어도 다음 틱에서 보고 단계를 끝낼 수 있다.
      const held = heldSteps([reportStep], reporter?.at)
      heldNotice(held, "대기를 풀기 전에 띄운 worker 의 보고로")
      if (reporter && held.size === 0 && (reporter.status === "done" || (reporter.dispatch && workerEnds[reporter.dispatch] === "done"))) {
        after.push(stepOp(id, reportStep.number))
        const left = reportSteps.filter((one) => !one.done && one.number !== reportStep.number)
        bases.push({ by: "report", left: { step: left.length > 0 } })
        waitNotice(left.filter((one) => parseStepMark(one.text)?.mark === "wait"))
      }
    }
    // 머리 주석의 --worker-steps. 이미 이 틱이 끝내기로 한 단계는 다시 넣지 않는다
    // 보고는 지금 단계를 맡은 가장 최근(at) 구현·후속 줄의 것만 받는다. 루프는 지난 틱의 완료 보고도 다시 넘기므로,
    // 다시 연 항목에서 앞 담당자의 옛 보고가 새로 더한 단계를 끝내지 않게 한다
    const assignee = workerRows
      .filter((row) => row.role === "impl" || row.role === "follow")
      .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))
      .at(-1)
    const reports = assignee?.dispatch && Object.hasOwn(workerSteps, assignee.dispatch) ? [assignee] : []
    if (!reviewDone && !review && !featureReporter && !feature && !SKIP_STATUS.has(String(item.status)) && reports.length > 0) {
      const given = reports.map((row) => workerSteps[row.dispatch!])
      const numberless = given.some((one) => one.noPr && one.steps === null)
      const noPr = given.some((one) => one.noPr)
      const steps = stepsOfItem()
      const events = eventNumbers(item)
      const scheduled = new Set(stepNumbers(after, id))
      // 사건 단계(stages 의 번호, 줄 앞 [merge] 표시, 줄 끝 (#N merge) 꼬리표)는 그 사건이 끝낸다
      const eventStep = (step: BoardStep): boolean => events.has(step.number) || stageTag(step.text) !== null || Boolean(parseEventTag(step.text))
      // steps= 는 지시서 「할 일」 번호다. 담당 줄의 todo-steps(띄울 때 남긴 「할 일 번호=단계 번호」 짝)로 단계 번호로 옮긴다.
      // 짝이 없으면(PR 있는 일, 옛 줄) 할 일 번호와 보드 단계가 이어지지 않아 끝내지 않는다. 번호로만 옮기므로 같은 보고가 다시 와도 결과가 같다
      const pairs = new Map(
        String(reports[0]?.["todo-steps"] ?? "")
          .split(",")
          .flatMap((pair) => {
            const match = /^(\d+)=(\d+)$/.exec(pair.trim())
            return match ? [[Number(match[1]), Number(match[2])] as const] : []
          }),
      )
      const explicit = new Set<number>()
      const unknown: number[] = []
      for (const number of given.flatMap((one) => one.steps ?? [])) {
        const target = pairs.get(number)
        if (target !== undefined && steps.some((step) => step.number === target)) explicit.add(target)
        else unknown.push(number)
      }
      // 번호 없는 보고는 짝의 단계 번호만 끝낸다. 짝이 없으면 여기서 끝내는 단계가 없다.
      const owned = numberless ? new Set(pairs.values()) : new Set<number>()
      const reported = steps.filter(
        (step) => !step.done && !eventStep(step) && !scheduled.has(step.number) && parseStepMark(step.text)?.mark !== "wait" && (owned.has(step.number) || explicit.has(step.number)),
      )
      const held = heldSteps(reported, reports[0]?.at)
      const closing = reported.filter((step) => !held.has(step.number))
      heldNotice(held, "대기를 풀기 전에 띄운 worker 의 보고로")
      after.push(...closing.map((one) => stepOp(id, one.number)))
      if (unknown.length > 0) out(`board-sync: ${id} 에 worker_done 이 적은 할 일 ${unknown.join(",")} 의 단계가 없어 건너뛴다(PR 없는 지시서로 만든 단계만 옮긴다)`)
      bases.push({ by: "workerSteps", left: { prWork: !noPr, step: steps.length === 0 || steps.some((step) => !step.done && !scheduled.has(step.number) && !closing.includes(step)) } })
    }
    if (!closable() && !reviewDone && !review && !reportStep && !featureReporter && tagged.length > 0) {
      const follow = requestItems.has(id) ? null : followUpPrs(item, foreignPrs, ignored)
      if (follow) {
        const followUps = follow.pending.filter((pr) => stateFor(pr) === "MERGED")
        const { branch } = linkBase(activity, item)
        if (follow.pending.length === 0 && branch) {
          const latest = q.mergedPrForBranch(branch)
          if (latest && follow.isFollowUp(String(latest.number))) followUps.push(String(latest.number))
        }
        const finished = followUps.filter((pr) => !q.finishing(pr))
        if (finished.length > 0) {
          const remaining = [...prNumbers(item.pr)].filter((pr) => !finished.includes(pr)).join(", ")
          const merged = [...prNumbers(item["merged-pr"]), ...finished].join(", ")
          // 단계 반영이 없으므로 되돌리기 기록과 자동 반영 알림을 만들지 않는다.
          cmds.push({ kind: "set", id, fields: { pr: remaining, "merged-pr": merged } })
        }
      }
      // 꼬리표가 있는 수동 항목은 사건별로만 끝낸다. 다른 단계나 항목 상태는 바꾸지 않는다.
      for (const step of tagged.filter((step) => !step.done)) {
        const tag = parseEventTag(step.text)!
        if (tag.event === "release") continue
        // 다른 저장소의 PR 은 그 저장소의 동기화가 끝낸다. 이 저장소의 같은 번호는 다른 PR 이다
        if (foreignPrs.has(tag.pr)) {
          brief(`BOARD ${id} event-skipped ${step.number} PR #${tag.pr} ${tag.event}: 다른 저장소의 PR`)
          continue
        }
        if (ignored.has(tag.pr)) {
          brief(`BOARD ${id} event-skipped ${step.number} PR #${tag.pr} ${tag.event}: 제외한 PR`)
          continue
        }
        if (tag.event === "merge" && prNumbers(item["auto-undone"]).has(tag.pr)) {
          brief(`BOARD ${id} event-skipped ${step.number} PR #${tag.pr} merge: 되돌린 PR`)
          continue
        }
        // 한 틱에 머지 PR 하나만 반영한다. 되돌리기 기록이 PR 하나를 가리키므로 다른 PR 의 머지는 다음 틱에 따로 기록한다
        if (tag.event === "merge" && autoPr !== null && autoPr !== tag.pr) continue
        const state = stateFor(tag.pr)
        let reached = tagReached(tag.event, state)
        if (tag.event === "deploy" && state === "MERGED") {
          const settings = q.settings("배포 반영을 건너뛴다")
          reached = Boolean(settings?.deploy && q.deploymentFor(tag.pr, settings.deploy) === "success")
        }
        if (reached) {
          after.push(stepOp(id, step.number))
          if (tag.event === "merge") autoPr ??= tag.pr
        } else {
          const why = state === null ? "PR 상태 조회 실패" : state !== "MERGED" ? `PR 상태 ${state}` : "사건 조건 미충족"
          brief(`BOARD ${id} event-skipped ${step.number} PR #${tag.pr} ${tag.event}: ${why}`)
        }
      }
      const remainingEvents = tagged.filter((step) => !step.done && parseEventTag(step.text)?.event !== "release")
      if (remainingEvents.length > 0) brief(`BOARD ${id} remaining-events ${remainingEvents.map((step) => `${step.number}: ${step.text}`).join(" | ")}`)
    }
    const stages = stagesOf(item)
    // stages 가 없는 항목의 pr 칸에 되돌린 PR 이 남아 있으면 없는 것으로 본다. 다시 반영하면 보드가 거절한다
    const undone = undonePrs(item)
    const skipPrs = new Set([...foreignPrs, ...undone, ...ignored])
    // 다른 저장소 줄의 PR 이 pr 칸에 남아 있으면(그 저장소가 아직 머지를 반영하지 않았으면) 조회하지 않고 항목 완료를 막는 PR 로 본다
    const foreignPending = [...prNumbers(item.pr)].filter((one) => foreignPrs.has(one) && !prNumbers(item["merged-pr"]).has(one))
    const plain = !reviewDone && !review && !reportStep && !featureReporter && !SKIP_STATUS.has(String(item.status))
    if (!closable() && plain && (feature || tagged.length === 0)) {
      const rows = workerRows
      const itemPrs = (): string[] => linkedPrs(item, skipPrs)
      // PR 잇기. 열린 PR 목록에서 그 브랜치의 PR 을 찾고, 없으면 그 브랜치의 가장 최근 머지 PR 을 찾는다.
      // 그 브랜치의 가장 최근 머지가 merged-pr 에 들었으면 이미 반영한 머지라 다시 연결하지 않는다. 더 옛 머지도 보지 않는다.
      // 찾으면 항목 pr 칸 목록에 더하고, row 가 있으면 그 줄의 pr 도 적는다. 이번 틱의 뒤 판정이 쓰도록 항목 값도 바꾼다
      // 이번 틱에 PR 줄의 worker 에 처음 연결한 PR. 줄에 걸리는 것은 보드 명령이 저장한 뒤라, 이미 머지된 PR 이어도 머지 반영은 다음 틱의 줄 머지 경로에 맡긴다
      const rowLinked = new Set<string>()
      const link = (to: LinkTarget): void => {
        const { branch: target, row, keepBranch } = to
        // 조회에 실패하면 열린 PR 이 없는 것으로 보고 머지된 PR 만 찾는다. 클라우드 작업의 기록을 읽지 못하면 다음 틱에 다시 본다
        const opened = (q.openPrsKnown() ?? []).filter((pr) => pr.headRefName === target)
        const found = prToLink(item, to, { opened, merged: () => q.mergedPrForBranch(target), skipPrs, ignored, jobs: q.cloudJobs, mayHaveCodexJobs: () => mayHaveCodexJobs(repo) })
        if (!found) return
        const itemIds = [id, ...absorbedIds(item)]
        const number = String(found.number)
        const list = [...new Set([...prNumbers(item.pr), number])].join(", ")
        if (!prWritten(item, root, found.number)) linked.push({ pr: found.number, branch: target, items: itemIds })
        item.pr = list
        q.noteLinked(found)
        const ref = q.taskRef(found.title ?? "")
        // 줄이 있으면 줄의 pr 과 항목 pr 칸을 보드 명령 하나(한 잠금, 한 번 저장)로 함께 쓴다
        // 업무 번호는 비어 있을 때만 채운다(fill)
        const rest: Fields = { ...(keepBranch ? { branch: target } : {}), ...(ref ? { "task-ref": ref } : {}) }
        const fill = ref ? { fill: true } : {}
        if (row) {
          pushLink({ kind: "worker-link", id, worktree: row.worktree, pr: number })
          if (keepBranch || ref) pushLink({ kind: "set", id, fields: rest, ...fill })
          row.pr = Number(number)
          if (row["pr-row"]) rowLinked.add(number)
        } else pushLink({ kind: "set", id, fields: { pr: list, ...rest }, ...fill })
      }
      for (const target of rowTargets(activity, item)) link(target)
      // 항목 stages 묶음의 PR 은 pr 칸에 묶음 없는 PR 이 하나도 없을 때 잇는다. 다른 저장소 줄의 PR 은 세지 않고 그 줄을 고르지 않는다
      const base = baseTarget(activity, item, skipPrs)
      if (base) link(base)
      // 「PR 머지」 한 줄 묶음은 이은 PR 번호를 그 줄에 적는다(lib/board/board-ops.ts 의 prMergeOps)
      // 줄 규칙(80자 따위)을 어기는 글이 되면 보드 명령이 거절해 이 틱이 멈추므로 번호를 적지 않는다
      if (stages && !feature) after.push(...prMergeOps(item, itemPrs()).filter((op) => lineProblem(op.text) === null))
      // 마일스톤 항목은 pr 칸의 PR 을 번호 순으로 모두 본다. 하나라도 상태를 읽지 못하면 이 항목은 이번 틱에 고치지 않는다
      const ownNumbers = itemPrs()
      const sorted = [...ownNumbers].sort((a, b) => Number(a) - Number(b))
      const reflectedNow = reflectedPrs(item)
      let unlinkedMerged: string[] = []
      const { numbers, states, num, state } = prToReflect(item, ownNumbers, stateFor, (pending) => {
        if (!hasPrRows(item) || pending.length === 0) return pending
        // PR 줄이 있는 항목에서 어느 줄에도 걸리지 않은 머지 PR 은 반영할 PR 로 고르지 않는다. 걸린 PR 이 뒤에 있으면 그 머지가 매 틱 밀린다
        unlinkedMerged = pending.filter((one) => !hasFeaturePr(item, one))
        // 줄을 고를 근거가 없는 PR 도 같은 이유로 고르지 않는다. 걸린 단계와 어긋난 PR 은 줄 없이 머지만 적으므로 그대로 둔다
        const pendingSteps = stepsOfItem()
        unpicked.push(...pending.filter((one) => rowUnpicked({ ...item, id }, pendingSteps, one) && mergeStageHold({ ...item, id }, pendingSteps, one, () => q.prFiles(one)) === null))
        return pending.filter((one) => !unlinkedMerged.includes(one) && !unpicked.includes(one))
      })
      const unreadable = numbers.some((one) => states.get(one) === null)
      const openNumbers = numbers.filter((one) => states.get(one) === "OPEN")
      const merged = state === "MERGED"
      // num 밖에 남은 PR. 열려 있거나, 머지됐지만 아직 반영하지 않았거나, 상태를 읽지 못했다
      const otherOwn = () => sorted.filter((one) => one !== num && !reflectedNow.has(one) && stateFor(one) !== "CLOSED")
      const otherPrs = () => [...otherOwn(), ...foreignPending]
      details = old.filter((d) => !textOf(d).startsWith(LEGACY_AUTO))
      const hasNote = (): boolean => details.some((detail) => textOf(detail).startsWith(NOTE))
      if (unreadable && numbers.length > 1) hold = true
      const unlinkedNotice = (one: string): void =>
        out(`BOARD-SYNC-SKIP ${id} pr-row-unlinked: 머지된 PR #${one} 이 어느 PR 줄에도 걸려 있지 않다. orch board pr-row ${id} <번호> --move ${one} --merged 로 그 줄에 옮긴다`)
      // 걸린 PR 을 반영하는 틱에도 걸리지 않은 PR 은 계속 알린다
      for (const one of unlinkedMerged) if (one !== num) unlinkedNotice(one)
      for (const one of unpicked) out(`BOARD-SYNC-SKIP ${id} ${unpickedProblem(id, one)}`)
      if (merged && (requestItems.has(id) || q.finishing(num))) {
        // 마무리가 배포를 확인한 뒤 판정과 표시(PR!, PR~)로 이 항목을 고친다. 여기서 먼저 고치면 그 표시를 덮는다
        hold = true
        out(`board-sync: ${id} 는 PR ${num} 의 마무리(finish-pr)가 돌고 있어 그쪽에 맡긴다`)
        brief(`BOARD ${id} finishing PR ${num}`)
      } else if (feature && (reflectedNow.has(num) || (merged && rowLinked.has(num)))) {
        hold = true
      } else if (merged && hasPrRows(item) && !hasFeaturePr(item, num)) {
        // PR 줄이 있는 항목은 줄의 머지로만 끝난다. 어느 줄에도 걸리지 않은 PR(표에서 줄이 빠져 배정이 풀린 worker 의 PR)의 머지로는 항목을 닫지 않는다
        hold = true
        unlinkedNotice(num)
      } else if (merged && unpicked.includes(num)) {
        // 반영할 다른 PR 이 없다. 이 PR 은 두고 시각 대기 같은 나머지 판정은 저장한다
        hold = true
      } else if (merged && !hold && hasFeaturePr(item, num) && (stageHold = mergeStageHold({ ...item, id }, stepsOfItem(), num, () => q.prFiles(num))) !== null) {
        // 머리 주석의 「걸린 단계만 반영」. 단계는 그대로 두고 머지만 기록해 다음 틱에 다시 판정하지 않는다
        out(stageHoldLine(id, num, stageHold))
        cmds.push(mergedOnlyOp({ ...item, id }, num))
        hold = true
      } else if (merged && !hold && hasFeaturePr(item, num)) {
        const steps = stepsOfItem()
        const plan = q.featureAdvance({ ...item, id }, steps, num)
        // 설계 표가 깨졌거나 머지 커밋을 읽지 못하면 이 항목만 건너뛰고 다음 틱에 다시 읽는다
        if (!plan || advanceProblem(plan)) {
          out(skipLine(id, { ...item, id }, steps, num, plan?.problem))
          return rowsOnly()
        }
        if (plan.featureUnknown) {
          const notice = withNext(`BOARD ${id} feature-unknown`, `orch board set ${id} --feature <폴더> 로 채운다`)
          if (short()) brief(notice)
          else out(notice)
        }
        // 머지를 먼저 반영하고 같은 틱의 시각 대기는 뒤에 처리한다. 끝낼 단계를 이 틱에 읽은 줄로 계산했기 때문이다
        advance = plan
        bases.push({ by: "feature", left: { featureStage: plan.status !== "done" } })
        autoPr = num
        details = old
        hold = true
      } else if (stages && !(unreadable && numbers.length > 1) && (state === "OPEN" || merged || openNumbers.length > 0)) {
        const steps = stepsOfItem()
        const settings = q.settings("마일스톤 항목의 머지 반영을 건너뛴다")
        const doneAfter = settings?.doneAfter ?? null
        const deploy = settings?.deploy ?? null
        const kinds = eventKinds(item)
        // 묶음은 그 PR 의 것이다(core/milestones.ts 의 「PR 묶음」). 끝나지 않은 [deploy] 단계가 있고 배포 설정이 있을 때만 배포를 본다
        const own = prStages(item, num) ?? stages
        const deployPending = () => deploy !== null && own.deploy !== undefined && steps.some((step) => step.number === own.deploy && !step.done)
        if (!hold) for (const one of openNumbers) after.push(...openPrOps(id, item, steps, one, doneAfter))
        if (!merged) {
          // 열린 PR 의 [pr] 단계만 끝냈다
        } else if (settings !== null && reflectedNow.has(num)) {
          // 이미 반영한 PR 이다. 배포가 남았으면 배포만 보고, 아니면 단계가 모두 끝났을 때만 항목을 닫는다.
          // 머지 틱에 시각 wait 표시를 떼도 advanceSteps 는 원본 단계를 보므로 남고, 다음 틱부터는 푼 기록(held)이 남긴다.
          const held = mergeHeld(steps, num)
          // 배포를 기다리는 동안 이은 후속 PR 이 열려 있으면 아직 마지막 PR 이 아니다. 배포 단계는 마지막으로 머지된 PR 의 배포로 끝낸다
          if (deployPending() && openNumbers.length === 0 && q.deploymentFor(num, deploy as { workflow: string; branch: string }) === "success") {
            const got = advanceOps(id, steps, own, "deploy", { last: foreignPending.length === 0, doneAfter, kinds, held })
            after.push(...aroundClose(got).steps)
            bases.push({ by: "deployed", left: { doneAfter: !got.done } })
          } else if (!deployPending()) {
            const reachedKind = (["release", "deploy", "merge"] as const).find((kind) => own[kind] !== undefined && steps.some((step) => step.number === own[kind] && step.done)) ?? "merge"
            const got = advanceOps(id, steps, own, reachedKind, { last: true, doneAfter, kinds, held })
            // 이미 반영한 머지다. 다시 연 수동 단계를 끝내지 않고, 닫을 단계가 없을 때만 항목을 닫는다
            bases.push({
              by: "reflected",
              left: {
                openPr: openNumbers.length > 0,
                foreignPr: foreignPending.length > 0,
                note: hasNote(),
                worker: closeWorker().alive,
                doneAfter: !got.done,
                reopened: got.ops.some((op) => op.kind === "step"),
              },
            })
          }
        } else if (settings !== null) {
          // 같은 칸에 다른 열린(또는 머지됐지만 아직 반영하지 않은) PR 이 남았으면 마지막 PR 이 아니다. 판정 함수와 배포를 보지 않고 자기 묶음만 끝낸다.
          // 한 틱에 머지 하나만 반영한다. 끝낼 단계와 남은 PR 을 이 틱에 읽은 줄로 계산하므로, 둘째 머지는 다음 틱에 반영된 줄로 다시 계산한다
          const remaining = otherPrs()
          const held = mergeHeld(steps, num, true)
          if (absorbed) {
            after.push(...absorbedMergeOps({ ...item, details }, steps, own, num, { doneAfter, remaining, kinds, held }))
            reflected = { pr: num, steps }
          } else if (remaining.length > 0) {
            // 마지막 PR 이 아니라 닫자는 근거를 내지 않는다
            after.push(...mergedOps({ ...item, details }, steps, own, num, "merge", { last: false, doneAfter, note: null, remaining, kinds, held }).ops)
            reflected = { pr: num, steps }
          } else {
            const rules = q.rules()
            const rulesUnreadable = rules === null
            let verdict = q.judge(num, item["task-ref"])
            if (verdict === null && (rulesUnreadable || !rules?.taskPattern)) {
              const reason = rulesUnreadable ? "마지막 PR 판정 규칙을 읽지 못했다" : "task_pattern 이 없다"
              verdict = { last: null, retry: false, number: null, prs: [], specs: [], reason: `판정하지 못했다: ${reason}` }
            }
            const label = verdict === null || verdict.last === null ? (verdict?.retry ? "다음 틱에 다시 판정" : "마지막으로 봄") : verdict.last ? "마지막" : "중간"
            if (verdict) out(`board-sync: ${id} 마지막 PR 판정: ${label}(${verdict.reason})`)
            if (verdict?.retry) hold = true
            if (!verdict?.retry) {
              const last = verdict?.last ?? true
              const reached = deployPending() && q.deploymentFor(num, deploy as { workflow: string; branch: string }) === "success" ? "deploy" : "merge"
              const note = verdict?.last === false ? noteLine(verdict.prs, verdict.specs) : null
              const got = mergedOps({ ...item, details }, steps, own, num, reached, { last, doneAfter, note, kinds, held })
              if (last && !got.done) waitNotice(steps.filter((step) => !step.done && parseStepMark(step.text)?.mark === "wait" && !mergeWaitStep(step, num)))
              const reflect = (merge: { ops: BoardOp[] }): void => {
                const around = aroundClose(merge)
                after.push(...around.steps)
                record = around.record
                reflected = { pr: num, steps }
              }
              if (verdict?.last === null) {
                const activeWorker = q.activeWorker(rows.filter(holdsClose))
                const closing = new Set(stepNumbers(got.ops, id))
                const left = steps.filter((step) => !step.done && !closing.has(step.number))
                const allStepsWillBeDone = steps.length > 0 && left.length === 0
                const met = closeUnjudged(verdict, { rulesUnreadable, openPrs: openNumbers.length, activeWorker, remainingNote: hasNote(), reachedDone: got.done, allStepsDone: allStepsWillBeDone })
                bases.push({ by: "unjudged", left: { unmet: !met } })
                if (closable()) {
                  finishNotice = `board-sync: ${id} 는 마지막 PR 을 판정하지 못했지만 모든 단계가 끝났고 열린 PR, 작업 중 worker, 남은 일 줄이 없어 done 으로 바꾼다`
                  reflect(got)
                } else if (!rulesUnreadable && !activeWorker && !hasNote() && left.some((step) => mergeWaitStep(step, num) || stepPrs(step).includes(num))) {
                  // 마지막 PR 인지 몰라도 머지는 확인했다. 그 머지를 기다리는 줄을 그대로 두면 영영 시작할 수 없다.
                  reflect(got)
                } else {
                  if (rulesUnreadable) out(`board-sync: ${id} 는 마지막 PR 판정 규칙을 읽지 못해 done 으로 바꾸지 않는다`)
                  hold = true
                }
              } else {
                bases.push({ by: "judged", left: { doneAfter: !got.done } })
                reflect(got)
              }
            }
          }
        }
      } else if (merged && !hold && !stages && tagged.length === 0) {
        const steps = stepsOfItem()
        const verdict = absorbed ? null : q.judge(num, item["task-ref"])
        const label = verdict === null || verdict.last === null ? (verdict?.retry ? "다음 틱에 다시 판정" : "머지 단계만 끝냄") : verdict.last ? "마지막" : "중간"
        if (verdict) out(`board-sync: ${id} 마지막 PR 판정: ${label}(${verdict.reason})`)
        if (verdict?.retry) hold = true
        if (!verdict?.retry) {
          const last = verdict?.last !== false
          const held = mergeHeld(steps, num, true)
          const matched = mergePrSteps(steps, num).filter((number) => !held.has(number))
          // 이 PR 의 단계만 끝내고 반영하지 않은 다른 PR 은 pr 칸에 둔다. 합친 항목은 남은 일이 없으면 다음 틱이 닫는다
          const remaining = otherPrs()
          bases.push({
            by: "merged",
            left: {
              absorbed,
              laterPr: !last,
              openPr: otherOwn().some((one) => stateFor(one) !== "MERGED"),
              foreignPr: foreignPending.length > 0,
              step: steps.some((step) => !step.done && !matched.includes(step.number)),
            },
          })
          const note = verdict?.last === false ? noteLine(verdict.prs, verdict.specs) : null
          if (!absorbed) details = withNote(details, note)
          after.push(...mergeWaitOps(id, steps, num), ...matched.map((n) => stepOp(id, n)))
          if (!closable()) {
            const mergedPrs = [...new Set([...prNumbers(item["merged-pr"]), num])].join(", ")
            after.push({ kind: "set", id, ...(absorbed && item.status === "decide" ? {} : { status: "doing" }), fields: { pr: remaining.join(", "), "merged-pr": mergedPrs } })
          }
          reflected = { pr: num, steps }
        }
      } else if (item.status === "doing" && (!stages || absorbed)) {
        // 머리 주석의 「단계를 모두 끝낸 doing 항목」
        // 이번 틱에 끝나는 줄도 남은 것으로 본다. 닫기는 다음 틱에 한다
        const worker = closeWorker({})
        const steps = stepsOfItem()
        // PR 줄이 있는 항목은 줄이 모두 머지된 것이 마지막 단계가 끝난 것이다. 마지막 줄이 머지될 때 남아 있던 일반 단계를 나중에 끝내면 여기서 닫는다
        const stageFinished = hasPrRows(item) ? rowsItemDone(item, 0) : finalFeatureStageFinished(item, steps)
        // pr 칸의 PR 을 모두 본다. 상태를 읽지 못한 PR 도 열린 것으로 본다
        const openPr = ownNumbers.some((one) => stateFor(one) !== "CLOSED")
        bases.push({
          by: "allDone",
          left: {
            openPr,
            foreignPr: foreignPending.length > 0,
            // 열린 PR 이 있으면 어차피 닫지 않으므로 합친 항목의 남은 일을 읽지 않는다
            absorbed: absorbed && !openPr && mergedLeft() !== null,
            worker: worker.folder || worker.branch || (feature && worker.working),
            note: hasNote(),
            step: steps.length === 0 || steps.some((one) => !one.done),
            featureStage: feature && !stageFinished,
          },
        })
        finishNotice = `board-sync: ${id} 는 단계를 모두 끝냈고 열린 PR, 워크트리, 남은 일 줄이 없어 done 으로 바꾼다`
      }
    }
    // 꼬리표가 있는 항목은 일반 머지 경로를 타지 않는다. 배포 등 다른 사건이 남아도 연결된 PR 의 머지 대기는 푼다.
    if (plain && !feature && !hold && tagged.length) {
      const linked = linkedPrs(item, skipPrs)
      const closing = new Set(stepNumbers(after, id))
      const waits = stepsOfItem().filter((step) => !step.done && !closing.has(step.number) && mergeWaitPr(step))
      const merged = autoPr ?? linked.find((pr) => waits.some((step) => mergeWaitStep(step, pr)) && stateFor(pr) === "MERGED" && !q.finishing(pr))
      if (merged) {
        autoPr = merged
        after.push(...mergeWaitOps(id, waits, merged), ...mergePrSteps(waits, merged).map((n) => stepOp(id, n)))
      }
    }
    // PR 대기가 풀린 일을 뒤이은 배포나 앞서 맡은 리뷰의 완료로 끝내지 않는다. 할 일은 머지 알림에 적는다.
    if (after.some((op) => op.kind === "step-mark" || op.kind === "step-edit")) {
      for (const { number, text } of releasedMergeWaits(stepsOfItem(), after)) {
        rememberRelease(number, text, true)
        out(`board-sync: ${id} 의 대기 표시를 뗐다. 남은 일은 ${text}. 일이 끝났으면 orch board step ${id} ${number} done`)
      }
    }
    // 꼬리표가 있는 항목도 여기서 상태를 맞춘다. 다른 PR 을 기다리는 줄은 대개 꼬리표로 적는다
    if (autoAdvance !== null && plain && !hold && !closable()) {
      const planned = [...cmds, ...after]
      const closing = new Set(stepNumbers(planned, id))
      // 머리 주석의 「다른 항목의 PR 머지」. 머지를 반영하는 틱에는 하지 않는다. 그 동작 묶음에는 되돌리기 표시가 붙고, 되돌릴 때 이 표시까지 풀린다
      const reflecting = advance !== null || reflected !== null || autoPr !== null
      if (!reflecting) {
        for (const { step, pr } of waitedPrs(item, ignored, stepsOfItem())) {
          if (closing.has(step.number)) continue
          const state = stateFor(pr)
          if (state !== null && !waited.has(pr)) waited.set(pr, state === "CLOSED" ? "closed" : null)
          if (state !== "MERGED") continue
          if (!parseStepMark(step.text)?.body) {
            after.push(stepOp(id, step.number))
            closing.add(step.number)
            continue
          }
          // 보드는 명령 하나를 거절하면 묶음을 모두 저장하지 않는다. 번호가 겹치거나 줄 규칙을 어긴 줄은 사본에 먼저 해 보고, 거절되면 그 줄만 두고 알린다
          const { text, ops } = withoutWait(id, step)
          const copy: Board = { items: [structuredClone(item) as Item] }
          if (!ops.every((op) => applyOp(op, copy).ok)) {
            waited.set(pr, "stuck")
            continue
          }
          after.push(...ops)
          rememberRelease(step.number, text, true)
          out(`board-sync: ${id} 의 ${step.number} 번 단계가 기다리던 PR #${pr} 가 머지돼 wait 표시를 뗀다. 단계는 끝내지 않는다`)
        }
        for (const pr of taggedWaits(item, ignored)) {
          const state = stateFor(pr)
          if (state !== null && !waited.has(pr)) waited.set(pr, state === "CLOSED" ? "closed" : null)
        }
      }
      if (item.status === "doing" || item.status === "wait") {
        const statusSet = planned.some((op) => op.kind === "set" && op.id === id && ["decide", "doing", "wait", "done"].includes(String(op.status)))
        // 마일스톤이 아닌 항목은 numbers 가 비어 첫 PR 만 state 에 담긴다. 기다리는 단계 판정은 pr 칸의 PR 을 모두 본다.
        const { status: next } = itemActivity(activity, item, {
          ends: workerEnds,
          skipPrs,
          snapshot: snapshotFor,
          elsewhere: foreignPending,
          closing,
          unmarked,
          ignored,
          openPrs: q.openPrsKnown,
        })
        // 표시를 다음 틱에 뗄 줄이 있으면 내리지 않는다. 내리면 그 틱에 다시 올린다
        const freeing = reflecting && next === "wait" && waitedPrs(item, ignored, stepsOfItem()).some(({ step, pr }) => !closing.has(step.number) && stateFor(pr) === "MERGED")
        if (!statusSet && next && !freeing) {
          after.push({ kind: "set", id, status: next })
          const why =
            next === "wait" ? "열린 단계가 모두 기다리는 단계이고 살아 있는 worker, 도는 클라우드 작업, 열린 PR 이 없어 wait 로 바꾼다" : "기다리는 단계만 남은 상태가 아니어서 doing 으로 바꾼다"
          out(`board-sync: ${id} 는 ${why}`)
        }
      }
    }
    let staleNotice: Decision["notice"] = null
    if (!hold && !closable() && !review && item.status !== "done") {
      const stale = staleSteps(item, id, stepsOfItem(), [...cmds, ...after], stateFor, new Set([...foreignPrs, ...ignored]))
      // 같은 항목·단계·PR·글은 한 번만 알린다. 해결돼 목록에서 빠지면 기록도 지워 다시 생기면 알린다
      const seen = notified[id] ?? {}
      const next: Record<string, string> = {}
      for (const { number, pr, text } of stale) {
        const key = staleKey(number, pr)
        next[key] = textRev(text)
        if (seen[key] === next[key]) continue
        out(
          `board-sync: ${id} 갱신 필요: ${number} 번 단계가 머지된 PR #${pr} 를 가리키지만 끝나지 않았다. 자동으로 끝내지 않는다. 일이 끝났으면 orch board step ${id} ${number} done 으로 끝내고, 앞으로 자동으로 끝내려면 orch board step ${id} ${number} text "<줄 전체>" --on "${pr} merge" 로 사건을 붙인다`,
        )
        brief(withNext(`BOARD ${id} update-needed ${number} PR #${pr}`, `일이 끝났으면 orch board step ${id} ${number} done, 아니면 그대로 둔다`))
      }
      if (JSON.stringify(seen) !== JSON.stringify(next)) staleNotice = next
    }
    // 닫을지 정하는 곳. 요청 항목과 남은 일이 있는 합친 항목은 어느 갈래의 근거로도 닫지 않고, 갈래가 끝낸 단계만 반영한다.
    // 합친 항목의 남은 일은 PR 상태를 조회하므로 닫자는 근거가 있을 때만 본다
    const request = requestItems.has(id)
    const finish = closable() && closeBlock({ by: "item", left: { request, absorbed: !request && absorbed && mergedLeft() !== null } }) === null
    if (finish && finishNotice !== null) out(finishNotice)
    // 닫는 동작을 만드는 곳. 기능 단계 반영은 그 동작에 닫을지를 담고, 나머지는 단계 뒤에 닫는 동작 하나를 둔다
    if (advance) cmds.push(settledOp(advance, finish))
    else if (finish) after.push({ kind: "set", id, status: "done", fields: { worktree: "" } })
    after.push(...record)
    const rewrite = details.length !== old.length || details.some((d, i) => d !== old[i])
    const reflectPr = autoPr ?? reflected?.pr ?? null
    const keep = keptForeignPrs(item, [...cmds, ...after], foreignPrs)
    let commands = rewriteFirst(
      [...(rewrite ? [{ kind: "set", id, detail: detailLines(details) } as BoardOp] : []), ...cmds, ...after].flatMap((op) => {
        const kept = [keepPrs(op, keep)]
        return reflectPr && !links.has(op) ? withAutoOps(kept, `merge:${reflectPr}`) : kept
      }),
    )
    // 단계를 끝내거나 항목을 닫는 묶음은 다른 일의 반영이라 머지 기록에 더하지 않는다
    if (!reflectPr && !finish && !commands.some((op) => op.kind === "step" || op.kind === "step-mark" || op.kind === "step-edit" || op.kind === "feature-advance"))
      commands = extendUndo(item, commands)
    return { skip: false, cmds: commands, finish, logs, notice: staleNotice, reflected, unpicked, linked, waited, released }
  }

  const look = new Lookups()
  // 같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있는 끊김 줄. 항목마다 고치기 전에 보드 전체로 한 번 정한다
  const supersededRows = supersededOnWorktree(items)
  const print = (logs: Log[]): void => {
    for (const [kind, line] of logs) (kind === "out" ? out : brief)(line)
  }
  // 갱신 필요 알림의 기록. 같은 항목·단계·PR·글은 한 번만 알린다. 해결돼 목록에서 빠지면 기록도 지워 다시 생기면 알린다
  const remember = (id: string, notice: Decision["notice"]): void => {
    if (notice === null) return
    if (Object.keys(notice).length > 0) notified[id] = notice
    else delete notified[id]
    notifiedChanged = true
  }
  const rememberUnpicked = (id: string, prs: string[]): void => {
    for (const pr of prs) recordUnpicked(repo, id, pr)
  }
  // 저절로 풀리지 않는 기다림은 한 번 알리고, 까닭이 풀렸으면(PR 이 다시 열렸다) 기록을 지워 또 생겼을 때 알린다
  const resolved = new Set<string>()
  const rememberWaited = (id: string, prs: Decision["waited"]): void => {
    for (const [pr, why] of prs) {
      if (why === null) resolved.add(`${id}#${pr}`)
      else {
        const line = recordWaiting(repo, id, pr, why)
        if (line) out(line)
      }
    }
  }
  // 다른 서비스의 몫을 남기려고 쉰 조회 때문에 이번에 판정하지 않은 까닭. 조회 실패를 "뒤 PR 이 없다", "막을 것이 없다" 로 읽는 판정이 있어(prFiles, featureAdvance, openPrsKnown)
  // 쉰 조회가 필요한 항목은 단계를 끝내거나 줄을 접지 않고 다음 틱에 다시 본다
  let reserved: string | null = null
  for (const item of items) {
    const id = String(item.id)
    if (sharedLoop && !ownItems.has(id) && !scope.owner) continue
    // 잠금 밖의 첫 판정. 외부 조회를 실제로 부르며 조회표를 채운다
    let first: Decision
    try {
      first = withGhReserveErrors(() => decide(item, look, supersededRows))
    } catch (error) {
      if (!reservedError(error)) throw error
      reserved ??= error.message
      continue
    }
    if (dryRun) {
      print(first.logs)
      if (first.skip || first.cmds.length === 0) continue
      changed.push(id)
      if (short()) brief(`BOARD ${id} ${first.finish ? "would-done" : "would-update"}`)
      else out([id + (first.finish ? " -> done" : ""), ...first.cmds.map((op) => opArgs(op).join(" "))].join("\n  "))
      continue
    }
    if (first.skip || first.cmds.length === 0) {
      print(first.logs)
      remember(id, first.notice)
      rememberUnpicked(id, first.unpicked)
      rememberWaited(id, first.waited)
      continue
    }
    // 잠금 안에서 읽은 보드로 같은 판정을 조회표의 값만으로 다시 돌고, 그 항목의 명령 묶음을 한 번에 저장한다(설계 DECISION4).
    // 조회표에 없는 질문이 나오거나 항목이 사라졌으면 이 항목은 다음 틱에 다시 판정한다
    let final = null as Decision | null
    // 못 맞춘 머지 기록은 저장한 판정이 본 항목으로 남긴다
    let seen = null as Item | null
    const plan = (fresh: Board): Plan => {
      final = null
      seen = null
      const it = find(fresh, id)
      if (!it) return { refuse: { kind: "retry-later", message: `항목이 사라졌다: ${id}` } }
      try {
        final = decide(it, look.replay(), supersededOnWorktree(fresh.items))
        seen = it
      } catch (e) {
        if (e instanceof RetryLater) return { refuse: { kind: "retry-later", message: e.message } }
        throw e
      }
      return final.skip ? [] : final.cmds
    }
    // 푼 단계는 표시를 뗀 보드를 저장하기 전에 적는다. 저장한 뒤에 적으면 같은 보드를 보는 다른 루프가 그 사이에 옛 완료 보고로 끝낼 수 있다.
    // 적지 못하면 저장하지 않고 다음 틱에 다시 푼다
    const recordBeforeSave = (): void => {
      try {
        recordReleased(
          board,
          (final?.released ?? []).map((one) => ({ item: id, ...one })),
          now,
        )
      } catch (e) {
        throw new ReleaseUnrecorded((e as Error).message)
      }
    }
    let result: ReturnType<typeof transact>
    try {
      result = transact(board, plan, { beforeSave: recordBeforeSave })
    } catch (e) {
      if (!(e instanceof ReleaseUnrecorded)) throw e
      err(`board-sync: ${id} 의 대기를 푼 단계를 적지 못해 표시를 두고 다음 틱에 다시 푼다: ${e.message}`)
      continue
    }
    const used: Decision = final ?? first
    print(used.logs)
    remember(id, used.notice)
    if (!result.ok) {
      if (result.refusal.kind === "retry-later" || result.refusal.kind === "conflict") {
        err(`board-sync: ${id} 의 줄이 바뀌어 다음 틱에 다시 읽는다`)
        brief(`BOARD ${id} stale`)
        continue
      }
      for (const warning of result.warnings) err(warning.message)
      err(result.refusal.kind === "busy" ? result.refusal.message.replace("파일 잠금을", "보드 잠금을") : result.refusal.message)
      err(`board-sync: 보드 명령이 실패했다: ${id}`)
      // 잠금을 얻지 못하거나 잃은 것은 다음 항목도 같다. 그 밖의 거절은 이 항목만의 일이라 다음 항목으로 넘어간다
      if (result.refusal.kind === "busy" || result.refusal.kind === "lost") return 1
      out(withNext(`BOARD-SYNC-SKIP ${id} refused: ${result.refusal.message.replace(/\s+/g, " ")}`, `orch board show ${id} --full 로 항목을 확인해 고친다`))
      continue
    }
    rememberUnpicked(id, used.unpicked)
    rememberWaited(id, used.waited)
    if (used.skip || used.cmds.length === 0) continue
    for (const one of used.linked) {
      try {
        noteSyncedPr(repo, one.items, one.branch, one.pr)
      } catch (error) {
        err(`board-sync: ${id} 에 자동으로 적은 PR #${one.pr} 을 클라우드 작업 기록에 남기지 못했다: ${(error as Error).message}`)
      }
    }
    // PR 나눔 표를 적용했으면 생긴 줄과 남긴 줄을 로그에 남긴다
    for (const outcome of result.outcomes) if (outcome.value) for (const line of rowChangeLines(id, JSON.stringify(outcome.value))) out(line)
    if (used.reflected && !used.finish) {
      const line = recordUnmatched(repo, (seen ?? item) as typeof item, used.reflected.steps, used.reflected.pr)
      if (line) out(line)
    }
    changed.push(id)
    brief(`BOARD ${id} ${used.finish ? "done" : "updated"}`)
  }
  if (reserved !== null) err(`board-sync: GitHub 조회를 쉬어, 그 조회가 필요한 항목은 그대로 두고 다음 틱에 다시 본다: ${reserved}`)
  // 알린 기록은 dry-run 이 아닐 때만 남긴다. 보드에서 사라진 항목의 기록은 지운다
  if (!dryRun) {
    for (const id of Object.keys(notified)) {
      if (!items.some((row) => String(row.id) === id)) {
        delete notified[id]
        notifiedChanged = true
      }
    }
    if (notifiedChanged) saveNotified(repo, notified)
    // 끝난 단계의 푼 기록을 지운다. 못 지워도 동기화는 마친다
    try {
      pruneReleased(board)
    } catch (error) {
      err(`board-sync: 끝난 단계의 대기 해제 기록을 지우지 못했다: ${(error as Error).message}`)
    }
  }
  if (!dryRun) {
    const records = unmatchedRecords(repo)
    if (Object.keys(records).length > 0) {
      const current = readBoard(board)
      const rows = new Map<string, BoardStep[] | null | undefined>()
      for (const id of Object.keys(records)) {
        const found = current.find((row) => row.id === id)
        rows.set(id, found ? itemSteps(found) : null)
      }
      // 알리기 전에 항목이 done 이 됐으면 기록을 남겨 이 뒤의 알림이 보내게 하고, 알린 다음 틱에 지운다
      pruneUnmatched(repo, rows, (id, pr, sent, waiting) => {
        if (waiting) return !resolved.has(`${id}#${pr}`) && (rows.get(id) ?? []).some((step) => !step.done && (mergeWaitStep(step, pr) || parseEventTag(step.text)?.pr === pr))
        const found = current.find((row) => row.id === id)
        return found !== undefined && !(sent && found.status === "done") && prNumbers(found.pr).has(pr) && rowUnpicked(found, rows.get(id) ?? [], pr)
      })
    }
  }
  if (short()) brief(`BOARD-SYNC ${changed.length}`)
  else out(`board-sync: ${changed.join(", ") || "바뀐 항목 없음"}`)
  return 0
}

// 테스트 서버가 main 을 같은 프로세스에서 부를 수 있게 직접 실행할 때만 돈다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}

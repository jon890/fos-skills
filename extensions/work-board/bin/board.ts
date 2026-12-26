// 저장소의 작업 현황 파일(board.json)을 고친다. work-board mod 가 이 파일을 읽어 /board 창에 보여 준다.
//
// 파일 위치: git 루트 또는 홈의 .orch/board.json. 옛 .omc 보드는 읽지 않고 옮길 자리만 알린다. --file 로 바꿀 수 있다.
// 기본 위치는 modules/work-board/path.ts 의 defaultBoardPath 를 orch 와 함께 쓴다.
// import 할 때 명령이 돌지 않도록 명령 실행은 import.meta.main 안에만 둔다.
//
// 사용:
//   board.ts worker-add <id> <impl|follow|review|verify> --worktree W [--branch B] [--dispatch D] [--pr N] [--stages [pr=N,]merge=M] [--keep-current ROLE] [--keep-dispatch D]
//   board.ts worker-end <id> <done|lost> (--dispatch D | --worktree W) [--clear]
//   board.ts worker-set <id> --worktree W [--pr N]   (그 워크트리 줄의 pr 만 바꾼다. status 와 대표 칸은 그대로이고 맞는 줄이 없으면 종료 코드 0 으로 아무것도 하지 않는다)
//   board.ts worker-link <id> --worktree W --pr N   (그 줄의 pr 을 N 으로 하고 항목 pr 칸에 N 을 더한다. 한 잠금, 한 번 저장이라 둘 중 하나만 저장되지 않는다. 맞는 줄이 없으면 거절한다)
//   --todo-steps 1=3,2=4 는 PR 없는 지시서의 「할 일」 번호와 그 단계 번호의 짝이다. worker_done 의 steps= 를 단계 번호로 옮길 때 쓴다. 주지 않으면 그대로 둔다.
//   --stages 는 앞 PR 이 열린 채 새 브랜치로 붙은 후속 줄의 머지 단계 번호(merge=M, 옛 항목은 pr=N,merge=M)다. 같은 줄을 다시 쓸 때 주지 않으면 그대로 둔다.
//   대표 칸은 가장 최근의 작업 중 구현·후속 줄이다. 리뷰·검증 줄은 대표가 되지 않는다. 줄 필드는 modules/work-board/board.schema.ts 의 Worker 가 정한다.
//   board.ts set <id> [<status>] [--title T] [--owner O] [--pr P] [--next N] [--worktree W] [--branch B] [--task URL] [--task-ref REF] [--fill] [--if-task-ref REF] [--progress N/M] [--stages S] [--priority N|none] [--request-from R] [--request-to R] [--issue URL] [--claim 글] [--handoff 번호] [--detail D ...]
//   (--issue 는 기능의 GitHub 이슈 주소, --claim 은 맡은 쪽 표시 글, --handoff 는 진행 중인 맥 사이 인계 번호다. orch board claim, handoff 가 쓴다)
//   board.ts del <id> --if-handoff 번호 는 그 항목의 handoff 칸이 번호와 같을 때만 지운다
//   --branch 와 --merged-pr 은 orch 가 브랜치와 처리한 머지 PR 을 기억하는 칸이다.
//   --stages 는 orch 가 사건과 단계 번호의 짝(「pr=1,merge=2,deploy=3,release=4」)을 기억하는 칸이다. 사건은 pr, merge, deploy, release 다
//   --pr 과 --merged-pr 은 「#555」 와 「555」 를 같게 숫자 555 로 저장한다. 여럿(「#492, #495」)은 「492, 495」 문자열이다
//   (--worktree 는 그 항목을 맡은 worker 의 워크트리 이름이다. 창이 그 worker 상태를 항목 아래에 붙인다)
//   (--task 는 그 항목의 업무(두레이 등) 주소다. http 나 https 로 시작해야 하고, 창이 제목 앞 업무 칩의 링크로 쓴다)
//   (--request-from, --request-to 는 orch request 가 쓰는 요청 항목의 보낸 저장소, 받는 저장소 이름이다. 창이 제목 앞 「[저장소 요청]」 표시로 쓴다)
//   (--task-ref 는 업무 번호이며 칩의 글이다. --fill 은 업무 칸이 모두 빌 때만 채운다. --if-task-ref 는 번호가 같을 때만 쓰고 --fill 과 함께 쓰면 빈 주소만 채운다)
//   (값을 '' 로 주면 그 칸을 지운다. --detail 은 여러 번 줄 수 있고 주면 하위 항목 전체를 바꾼다. --detail '' 은 지운다)
//   (--detail 로 바꿀 때 앞 표시가 없고 글이 옛 줄과 같은 줄은 옛 줄의 끝냄 표시를 이어받는다. 줄 하나만 고치려면 detail-edit 를 쓴다)
//   (--detail 이나 --next 로 줄을 바꾸는 set 은 쓰기 전 파일을 <보드 파일>.bak 에 한 세대 남긴다)
//   (--next 를 여러 번 주면 줄바꿈으로 잇는다. 「--next '1. 구현' --next '2. 머지'」 가 단계 두 줄이 된다)
//   doing 항목은 진행률이 있어야 한다. 단계 줄이나 --progress N/M 이 없으면 set 을 거절하고 보드를 고치지 않는다
//   board.ts detail-edit <id> <n> <글>   (details 의 n 번째 줄(list 의 mark 번호와 같다) 글만 바꾼다. 끝냄 표시는 글에 앞 표시를 쓰지 않으면 그대로다)
//   board.ts detail-add <id> <글>   (details 끝에 줄 하나를 더한다. 앞 표시를 쓰지 않으면 끝나지 않은 줄이다)
//   board.ts step <id> <n> [--undo]   (n 번 단계 줄을 끝낸 것으로 표시한다. --undo 는 되돌린다)
//   board.ts steps <id>   (진행률을 세는 단계 줄을 JSON 목록 [{"number", "done", "text"}] 으로 낸다. 보드를 고치지 않는다)
//     단계 밖의 줄이 있으면 stderr 에 mark 번호와 함께 낸다. stdout 의 JSON 은 orch 가 읽어 단계를 판정하므로 그 줄을 넣지 않는다
//   board.ts mark <id> <n> [--undo]   (n 번 줄을 끝낸 것으로 표시한다. n 은 details 다음 next 순서로 1부터 센 줄 번호이고 번호 없는 줄도 센다. 빈 줄은 세지 않는다)
//     step 과 mark 뒤에 decide 항목의 줄이 모두 끝났으면 그 항목을 done 으로 바꾼다. 머지되지 않은 PR 줄이나 pr 칸에 반영하지 않은 PR 이 있으면(기능 항목이 아니고 사건 꼬리표가 있으면 보지 않는다) doing 으로 바꾼다. 할 일이 남았어도 머지나 완료 보고를 반영한 항목의 마지막 [ask] 줄에 답했으면(마일스톤 항목과, 기능 항목이 아니고 사건 꼬리표가 있는 항목은 빼고) doing 으로 바꾼다. --undo 는 status 를 바꾸지 않는다
//   board.ts del <id>
//   board.ts clear-done <id> | clear-done --all [--except ID,ID]   (끝난 단계 줄을 지우고 남은 단계를 1번부터 다시 매긴다. 진행률은 0/<남은 수> 가 된다)
//     stages 칸과 worker 줄의 stages 는 새 번호로 바꾸고, 지운 단계를 가리키던 짝은 뺀다. 짝이 모두 빠지면 칸을 지운다
//     명시 progress(N/M)는 0/(M-N) 이 된다. 번호 없는 참고 줄은 그대로다. done 항목, 끝난 단계가 없는 항목,
//     모든 단계가 끝난 항목(끝난 항목 표시를 유지한다), 같은 번호 단계가 둘 이상인 항목은 건너뛴다. --except 의 항목도 건너뛴다
//     결과 JSON: {"cleared": [{"id", "removed", "progress", "renumbered": [{"from", "to", "was", "now"}]}], "skipped": [{"id", "reason"}]}
//   board.ts list   (항목마다 진행률 「n/m (p%)」 를 붙이고, 그 아래에 details 와 next 의 줄을 mark 번호와 끝냄 표시 ✓ 와 함께 낸다)
//   board.ts view <id> (읽기 전용 항목 JSON)
//   set, step --exact: 있는 항목과 하나뿐인 단계에만 적용하고 결과 JSON 을 낸다. set --exact 에 --title 을 주면 없는 항목을 만든다.
//   set --if-rev REV: 읽은 뒤 줄이 바뀌었으면 통째 저장을 거절한다.
//   JSON: id, status, was, progress, rev, lines 와 단계 동작의 number.
//   board.ts step-edit <id> <번호> <글> [--event "PR 사건"] (같은 번호의 줄 글을 고친다)
//   board.ts step-add <id> <글> [--event "PR 사건"] (번호가 없으면 가장 큰 번호 다음으로 더한다)
//   step-edit 는 다른 번호, 사건 꼬리표, 자동 진행 표시([auto], [ask], [wait], [wait: 조건])를 지우는 글을 거절한다.
//   step-add 는 이미 있는 번호와 done 항목을 거절한다. 두 동작은 결과 JSON 에 number 를 넣는다.
//   step-add, set --detail, set --next 로 단계 줄이 progress 의 전체 값(N/M 의 M)보다 많아지면 progress 를 지우고 단계 줄로 센다(같은 set 이 --progress 를 주면 그 값을 따른다).
//   step-edit, set 으로 stages 가 가리키는 단계 줄의 글이 바뀌면 stderr 로 경고한다.
//   step-edit, step-add 의 글에 「#번호」 와 머지·배포·릴리스 낱말이 있는데 --event 도 꼬리표도 없으면 stderr 로 사건 꼬리표를 안내한다.
//   board.ts step-mark <id> <번호> <auto|ask|wait|plain> [<조건>] (번호 뒤의 자동 진행 표시만 바꾼다. plain 은 지운다)
//   step-edit, step-add, detail-edit, detail-add 는 줄 규칙(hooks/line-rules.js)을 어기는 글을 거절한다: 본문 80자 초과, 확인·경과 기록 줄, 기다림 조건의 이유·계획. step-mark wait 의 조건도 같다.
//   `남은 일:`, `중간 과정:` 줄과 set --detail, --next 의 통째 저장은 검사하지 않는다.
//   step-mark 는 사건 단계(줄 앞 [merge] 따위, stages 칸이 가리키는 줄)를 거절한다. 줄 끝 꼬리표와 끝냄 상태는 그대로 둔다.
//   표시의 꼴은 hooks/step-marks.js 가 소유한다. 조건은 wait 에만 줄 수 있다.
//   board.ts undo <id>   (그 항목의 마지막 자동 반영 하나를 되돌린다. 아래 「자동 반영 기록」)
//   board.ts step-check <id> <번호> --run <명령> --expect <글> --pr <N> | step-check <id> <번호> --clear   (아래 「배포 뒤 확인」)
//   board.ts pr-row <id> <번호> [--row-id R] [--progress 문구] [--wait 문구] [--assign 워크트리] [--drop] [--detach PR] [--move PR]   (아래 「PR 줄」)
//   board.ts pr-rows-apply, pr-row-sync, pr-row-merge 와 feature-advance --pr-rows, worker-add --pr-row 는 orch 가 쓴다(아래 「PR 줄」)
// status: decide(결정 필요) | doing(진행 중) | wait(대기) | done(완료)
// 진행률은 단계 줄에서 센다. --progress 는 단계로 나타낼 수 없을 때만 쓴다
//   단계 줄은 번호로 시작하는 줄이다. 「1 …」, 「1. …」, 「1) …」 를 모두 단계로 본다. 참고 줄은 세지 않는다
//   줄 앞의 「✓」 나 「[x]」 는 끝낸 단계, 「[ ]」, 「▶」, 「◇」 는 끝나지 않은 단계다
//   하위 항목(--detail)에 단계 줄이 있으면 그것을 세고, 없으면 --next 의 줄을 센다
//   next 와 details 는 줄마다 {"text": "1. 구현", "done": false} 객체로 저장한다
//   step 은 done 값만 바꾸고, 창이 체크 표시와 취소선을 그린다. 옛 문자열은 읽을 때 변환하고 다음 쓰기 때 저장한다
//   --progress N/M 은 「끝낸 단계/전체 단계」 (예: 7/10) 를 직접 적고 단계 수보다 앞선다. 주지 않으면 기존 값을 지우지 않는다
//   --progress auto 는 값을 지워 단계 수로 세게 한다
// 옵션은 고유 접두로 줄여 쓸 수 있다. --help 나 -h 는 사용법을 stdout 에 내고 0 이다.
// id 는 값과 타입이 모두 같아야 맞는다. 명령줄 id 는 문자열이라 숫자 id(1)는 찾지 못한다.
//
// 항목의 status, details, next 가 바뀐 쓰기는 그 항목의 stepAt 에 그 시각(updatedAt 과 같은 꼴)을 남긴다. 새 항목도 남긴다.
// 창이 worker 없이 남은 단계의 경과 시간을 이 값으로 잰다. 제목만 바꾸거나 같은 줄을 다시 쓰면 그대로다.
//
// 자동 반영 기록: 쓰기 명령에 --auto <merge|link|check>:<PR> 를 주면 같은 저장 안에서 항목의 auto-undo 칸에 바꾸기 전 값(before)과 바꾼 값(after)을 남긴다.
//   줄은 단계 번호(lines 의 "3", 원래 칸 in 과 함께), 단계가 아닌 줄은 칸마다 한 덩어리(lines 의 "rest:details", "rest:next", 자리와 함께), 칸은 AUTO_FIELDS 와 worker 줄의 feature-report(fields 의 "feature-report@<워크트리>")다.
//   같은 종류와 PR 의 기록이 있으면 같은 반영의 다음 명령이라 처음 바꾼 줄과 칸만 before 에 더하고 after 를 지금 값으로 쓴다. at 은 처음 기록 때만 쓴다.
//   다른 종류나 PR 이면 앞 기록을 버린다. before 와 after 가 같아진 줄과 칸은 뺀다.
//   --auto-extend <종류>:<PR> 는 기록의 종류와 PR 이 같고 at 에서 1시간 안이고 명령 직전 값이 기록의 after 와 모두 같을 때만 기록에 더한다. 아니면 쓰기만 한다.
//   auto-undone 칸(되돌린 PR 번호 목록)의 PR 로 --auto merge|link 가 오면 거절하고, feature-advance 는 그 PR 을 merged-pr 처럼 무시한다.
//   undo 는 기록의 줄과 칸 가운데 지금 값이 after 와 다른 것이 있으면 거절한다. 기록에 없는 줄과 칸은 보지 않는다. pr-row --detach, --move 로 줄을 고친 뒤의 예외는 references/behavior.md 가 적는다.
//   되돌리면 줄과 칸을 before 로 돌리고, merge 와 link 는 PR 을 auto-undone 에 더하고 pr 칸에서 뺀 뒤 기록을 지운다. 진행률 없는 doing 거절은 적용하지 않는다.
//   결과 JSON: {"undone": {"id", "kind", "pr"}}. 거절하지 않고 지금 값으로 둔 칸이 있으면 kept 에 이름을 적는다. 항목을 만드는 set 과 worker-add 는 createdAt 에 만든 시각을 남긴다.
//
// 배포 뒤 확인: step-check 는 항목의 checks 칸(목록)에 { step, run, expect, pr, attachedAt } 하나를 단계마다 둔다(docs/features/board/board-follow/design.md 「배포 뒤 확인」).
//   사건 단계(줄 끝 꼬리표, [merge] 같은 앞 표시, stages 칸이 가리키는 줄)에는 붙이지 않는다. 보드 맞추기가 사건으로 먼저 끝내기 때문이다.
//   같은 단계의 앞 정의를 바꾸고 attachedAt 을 지금 시각(밀리초 ISO)으로, body 를 그 단계 글에서 번호를 뺀 것으로 쓴다. 끝난 단계와 없는 단계에는 붙이지 않는다. --clear 는 그 단계의 정의를 뗀다.
//   명령이 루프가 돌릴 수 있는 것인지는 여기서 보지 않는다. 실행 제한은 루프(skills/orch/scripts/core/step-check.ts)가 가진다.
//   checks 는 set 으로 쓰지 못한다. item, items 의 칸과 view 의 단계 줄(lines 의 check), list 의 줄 끝 표시로 보인다.
//   clear-done 은 단계 번호를 새 번호로 바꾸고 지운 단계의 정의는 뺀다. undo 가 check 반영을 되돌리면 다시 연 단계의 정의를 지운다.
//   결과 JSON: {"check": {"id", "step", "run", "expect", "pr", "attachedAt", "body"}} 이나 {"check": {"id", "step", "cleared": true}}.
//
// PR 줄: 설계의 「PR 나눔」 표가 머지된 기능 항목은 pr-rows 칸에 PR 마다 줄 하나를 둔다. 줄의 형식은 modules/work-board/board.schema.ts 의 PrRow 가, 규칙은 modules/work-board/pr-rows.ts 와
//   docs/features/board/board-feature-pr-rows/design.md 가 소유한다. 줄이 생긴 항목은 구현 이후 자동 단계 줄(기능 implementation, verify, docs-consolidate)을
//   steps 와 진행률에서 빼고 PR 줄을 진행률에 더한다(머지된 줄 수/전체 줄 수). clear-done 은 이런 항목을 건너뛴다.
//   단 PR 줄이 모두 머지된 뒤 끝나지 않은 기능 verify, docs-consolidate 줄은 다시 세어, 마지막 PR 머지가 항목을 done 으로 만들지 않는다.
//   feature-advance --pr-rows <JSON> --design <커밋> 은 설계 단계 완료와 표의 PR 줄 생성을 한 번에 저장한다(--add 와 함께 쓰지 않는다).
//     --pr-row <번호> --repo <저장소> 를 함께 주면 첫 표를 만드는 PR 의 머지도 해당 줄에 적는다.
//   pr-rows-apply <id> --pr-rows <JSON> --design <커밋> [--if-design <앞 커밋>] [--pr N] [--links JSON] 은 단계 줄을 두고 표만 다시 맞춘다. 같은 커밋이면 표는 쓰지 않는다.
//     --links 는 { number, pr, merged } 목록이다. 표에 있는 줄에만 PR 을 걸고, merged 가 참이면 머지로 적는다. 없는 번호는 건너뛴다. 머지를 되돌리지 않는다. 저장소 경로는 빈 글이다.
//     옛 줄과 새 줄은 이름으로 맞춘다. 표에서 빠진 줄 가운데 머지된 줄과 끝나지 않은 PR 이 걸린 줄은 남기고, PR 없는 미머지 줄은 지우며 그 줄의 워커 배정도 푼다.
//     결과 JSON: {"pr-rows": {"created", "kept", "removed", "unassigned"}}. kept 는 열린 PR 이 걸려 표 뒤에 남긴 줄이다.
//     배정이 풀린 워커 줄에는 pr-row-lost 를 남기고 다시 배정하면 지운다. orch 가 이 표시와 표에서 빠진 미머지 줄을 코디네이터에게 알린다.
//   worker-add --pr-row <번호> 는 그 줄에 워커 줄을 배정한다(구현 이후 단계만 가진 --feature-stage 일 때. 단계 줄을 만들지 않는다).
//     번호가 없으면 PR, 그 워커가 맡던 줄, 브랜치 이름의 -prN, `기능 implementation N/M` 의 N 순으로 고른다. 모두 없으면 줄에 붙이지 않고
//     결과 JSON 의 pr-row-unpicked 로 알린다. 가장 앞 미머지 줄로 추측하지 않는다.
//     PR 줄이 모두 머지된 뒤 --feature-stage 가 기능 verify, docs-consolidate 뿐이면 PR 줄에 배정하지 않고 끝나지 않은 같은 단계 줄을 이어받는다(없으면 만든다).
//     --row-pr <PR> 이나 --pr 의 PR 이 한 줄에 걸려 있으면 그 줄에 붙인다. 번호와 PR 이 가리키는 줄이 다르면 거절한다. 결과 JSON: {"pr-row": {"id", "number", "name"}}.
//   worker-link --repo <주 checkout 경로> 는 배정된 줄의 prs 에 그 PR 을 더한다.
//   pr-row-merge <id> --pr N [--repo R] [--if-pr-rev 지문] 은 그 PR 을 머지로 적는다. 줄의 PR 이 모두 머지되면 머지됨으로 바꾸고 덮어쓰기를 지운다.
//     줄이 모두 머지됐고 다른 미완료 단계가 없으면 항목을 done 으로 바꾼다. 이미 반영했거나 되돌린 PR 은 쓰지 않는다.
//   pr-row-sync <id> --facts <JSON> 은 줄 id 마다 { open: { status, wait } | null, decision } 을 받아 자동 상태를 갱신한다. 없는 열쇠는 그대로 둔다.
//     open.status 가 빈 글이면 열린 PR 없이 기다림(wait)만 보인다. 머지 없이 닫힌 PR 이 남은 줄이다.
//   pr-row 는 코디네이터가 진행 문구(--progress)와 기다림(--wait)을 적는다. 빈 값은 지운다. 표에서 빠진 줄은 --row-id 로 고른다.
//   --drop 은 표에서 빠진 줄(--row-id)을 치운다. 그 줄의 PR 을 머지 없이 닫은 뒤에 쓴다. 머지된 PR 이 걸린 줄은 거절한다.
//     --assign <워크트리> 는 그 워커 줄을 이 줄에 배정하고 워커 줄의 PR 을 줄에 더한다.
//   --detach <PR> 은 이 줄에서 PR 을 뗀다. --move <PR> 은 PR 을 걸린 줄에서 떼어 이 줄에 건다. 둘 다 머지됨 줄에도 쓴다.
//     그 PR 을 맡은 워커 줄의 배정도 함께 풀거나 옮기고, 줄과 항목 상태를 다시 맞춘다. 어느 줄에도 없던 PR 은 merged-pr 에 있으면 머지로 적는다.
//   일반 줄을 쓰는 명령은 PR 줄의 PRn, 이름, 걸린 #번호 를 진행 낱말과 함께 쓴 글이면 stderr 로 pr-row 예시를 알리고 그대로 저장한다.
//   지문(--if-pr-rev)은 줄의 고정 값, 적용한 설계 커밋, 워커 배정을 본다(modules/work-board/item.ts 의 prRowsRev). view 와 item 의 pr-rev 다.
//
// 이 파일은 CLI adapter 다. 인자 해석, 동작 하나로 옮기기, 결과를 글로 바꾸기, 종료 코드만 맡는다.
// 동작 적용은 modules/work-board/ops.ts, 잠금과 저장과 파일 꼴은 modules/work-board/store.ts 가 맡는다(docs/features/board/board-store/design.md).
// CLI 는 저장 직전 다시 계산을 끄고 부른다. 잠금을 넘겨받혀 저장하지 못하면 지금처럼 거절한다.
// list, steps, view, get, item, items 는 잠그지 않는다. BOARD_LOCK_WAIT_MS 는 테스트용 기다리는 한도다.
// 테스트는 main(argv, io) 를 프로세스 안에서 부른다. orch 는 이 파일을 import 하지 않는다.
// 종료 코드: 0 반영했다, 1 거절했다(이유는 stderr), 2 사용법 오류, 4 비어 있는 조회(get)

import { parseArgs } from "node:util"
import { FIELDS, GET_FIELDS } from "../../../modules/work-board/item.ts"
import { rowViews } from "../../../modules/work-board/pr-rows.ts"
import { boardRoot, defaultBoardPath, legacyBoardIn } from "../../../modules/work-board/path.ts"
import { isBoardPriority, sortBoardItems } from "../../../modules/work-board/priority.ts"
import {
  PR_LIST,
  PROGRESS,
  ROW_STAGES,
  STAGES,
  STATUSES,
  checkMark,
  checksOf,
  find,
  lineText,
  parseStep,
  progressText,
  stepSource,
  type BoardOp,
  type GetField,
  type Line,
} from "../../../modules/work-board/ops.ts"
import { fieldOf, itemObject, itemView, readBoardOrEmpty, stepsOf, transact, type Board, type Item } from "../../../modules/work-board/store.ts"

const COMMANDS = [
  "undo",
  "step-check",
  "set",
  "detail-edit",
  "detail-add",
  "step",
  "steps",
  "mark",
  "del",
  "list",
  "step-edit",
  "step-add",
  "step-mark",
  "view",
  "get",
  "item",
  "items",
  "del-done",
  "clear-done",
  "worker-add",
  "worker-end",
  "worker-set",
  "worker-link",
  "feature-advance",
  "pr-rows-apply",
  "pr-row",
  "pr-row-sync",
  "pr-row-merge",
]
const ROLES = ["impl", "follow", "review", "verify"]
const MARKS = ["auto", "ask", "wait", "plain"]
const AUTO_FLAG = /^(merge|link|check):([1-9]\d*)$/
const USAGE =
  "사용법: board.ts {set,detail-edit,detail-add,step,steps,mark,del,list,step-edit,step-add,step-mark,view,get,item,items,del-done,clear-done,worker-add,worker-end,worker-set,worker-link,feature-advance,pr-rows-apply,pr-row,pr-row-sync,pr-row-merge,undo,step-check} [id] [status] [--undo] [--title T] [--owner O] [--pr P] [--worktree W] [--branch B] " +
  '[--dispatch D] [--keep-current ROLE] [--keep-dispatch D] [--clear] [--exact] [--all] [--except ID,ID] [--if-rev REV] [--create-only] [--event "PR 사건"] [--task URL] [--task-ref REF] [--fill] [--if-task-ref REF] [--progress N/M] [--stages S] [--priority N|none] [--request-from R] [--request-to R] [--issue URL] [--claim 글] [--handoff 번호] [--if-handoff 번호] [--detail D] [--next N] [--auto K:N] [--auto-extend K:N] [--run C] [--expect E] [--pr-rows JSON] [--design 커밋] [--links JSON] [--if-design 커밋] [--if-pr-rev 지문] [--facts JSON] [--pr-row 번호] [--row-pr PR] [--repo R] [--row-id R] [--wait 문구] [--assign W] [--drop] [--detach PR] [--move PR] [--file F]'
// --help 가 내는 글. 사용법 줄 뒤에 머리 설명을 붙인다
const HELP = `${USAGE}
쓰기 잠금: <보드 파일>.lock, 5초 대기, 30초 뒤 넘겨받기. list, steps, view, get, item, items 는 잠그지 않는다.

저장소의 작업 현황 파일(board.json)을 고친다. work-board mod 가 이 파일을 읽어 /board 창에 보여 준다.

파일 위치는 git 루트의 .orch/board.json 이다. git 밖이면 ~/.orch/board.json 이다.
옛 위치(.omc)의 보드는 읽지 않고, 그 파일만 남았으면 옮길 자리를 stderr 로 알린다. --file 로 위치를 바꿀 수 있다.

사용:
  board.ts worker-add <id> <impl|follow|review|verify> --worktree W [--branch B] [--dispatch D] [--pr N] [--stages [pr=N,]merge=M] [--keep-current ROLE] [--keep-dispatch D]
  board.ts worker-end <id> <done|lost> (--dispatch D | --worktree W) [--clear]
  board.ts worker-set <id> --worktree W [--pr N]   (그 워크트리 줄의 pr 만 바꾼다. status 와 대표 칸은 그대로다)
  board.ts worker-link <id> --worktree W --pr N   (줄의 pr 과 항목 pr 칸을 한 번에 쓴다. 맞는 줄이 없으면 거절한다)
  board.ts feature-advance <id> (--pr N | --report dispatch) --done 1,2 [--add 글] [--final] --status doing|done --if-rev 지문
    (기능 PR 의 머지와 다음 단계를 한 번에 저장한다)
  board.ts undo <id>   (마지막 자동 반영 하나를 되돌린다. 반영 뒤 기록한 줄이나 칸이 바뀌었으면 거절한다)
  board.ts pr-row <id> <번호> [--row-id R] [--progress 문구] [--wait 문구] [--assign 워크트리]
    (PR 줄의 진행 문구와 기다림을 적는다. 빈 값은 지운다. 표에서 빠진 줄은 --row-id 로 고른다)
  board.ts pr-row <id> --row-id R --drop
    (표에서 빠진 줄을 치운다. 그 줄의 PR 을 머지 없이 닫은 뒤에 쓴다)
  board.ts pr-row <id> <번호> (--detach PR | --move PR) [--repo R]
    (잘못 붙은 PR 을 이 줄에서 떼거나 이 줄로 옮긴다. 머지됨 줄에도 쓴다)
  board.ts pr-rows-apply <id> --pr-rows JSON --design 커밋 [--if-design 앞 커밋] [--pr N] [--links JSON]   (설계의 PR 나눔 표로 PR 줄을 다시 맞춘다. --links 는 줄에 PR 과 머지를 적는다)
  board.ts pr-row-merge <id> --pr N [--repo R] [--if-pr-rev 지문]   (PR 줄에 걸린 PR 의 머지를 반영한다)
  board.ts pr-row-sync <id> --facts JSON   (PR 줄의 자동 상태를 갱신한다)
  worker-add --pr-row 번호 | --row-pr PR 은 워커 줄을 PR 줄에 배정하고, worker-link --repo R 은 그 줄에 PR 을 더한다
  board.ts step-check <id> <번호> --run <명령> --expect <글> --pr <N>   (배포 뒤 확인을 단계에 붙인다. 같은 단계의 앞 정의를 바꾼다)
  board.ts step-check <id> <번호> --clear   (그 단계의 확인을 뗀다)
  쓰기 명령의 --auto <merge|link|check>:<PR> 는 그 반영을 항목의 auto-undo 에 기록하고, --auto-extend 는 1시간 안의 같은 반영에 더한다
  대표 칸은 가장 최근의 작업 중 구현·후속 줄이다. 리뷰·검증 줄은 대표가 되지 않는다. 줄 필드는 modules/work-board/board.schema.ts 의 Worker 가 정한다.
  board.ts step-edit <id> <번호> <글> [--event "PR 사건"]
  board.ts step-add <id> <글> [--event "PR 사건"]
  board.ts step-mark <id> <번호> <auto|ask|wait|plain> [<조건>]
  step-mark 는 번호 뒤 자동 진행 표시만 바꾼다. 조건은 wait 에만 주고 사건 단계는 거절한다.
  step-edit 는 다른 번호, 사건 꼬리표, 자동 진행 표시를 지우는 글, step-add 는 중복 번호와 done 항목을 거절한다.
  단계 줄이 progress 의 전체 값보다 많아지면 progress 를 지운다. stages 단계의 글이 바뀌거나, 글에 #번호 와 머지·배포·릴리스 낱말이 있는데 --event 가 없으면 stderr 로 경고한다.
  --event 는 줄 끝 꼬리표를 붙이거나 바꾼다. 사건은 pr, merge, deploy, release 다.
  board.ts get <id> <칸> | get <id> step <번호> (JSON, 빈 값은 null 과 종료 코드 4)
  board.ts item <id> | items [<상태>[,<상태>…]] (항목 객체 또는 배열)
  board.ts view <id> (읽기 전용 JSON: id, status, was, progress, rev, priority?, lines)
  set, step --exact 는 엄격 검사 뒤 결과 JSON 을 낸다. step 결과에는 number 도 있다.
  set --if-rev REV 는 읽은 뒤 줄이 바뀌면 저장을 거절한다.
  board.ts set <id> [<status>] [--title T] [--owner O] [--pr P] [--next N] [--worktree W] [--branch B] [--task URL] [--task-ref REF] [--fill] [--if-task-ref REF] [--progress N/M] [--stages S] [--priority N|none] [--request-from R] [--request-to R] [--issue URL] [--claim 글] [--handoff 번호] [--detail D ...]
  (--issue 는 GitHub 이슈 주소, --claim 은 맡은 쪽 표시, --handoff 는 맥 사이 인계 번호다. del --if-handoff 번호 는 그 번호일 때만 지운다)
  --priority 는 양의 정수다. none 을 주면 지운다.
  (--stages 는 사건과 단계 번호의 짝이다. 「pr=1,merge=2,deploy=3,release=4」. orch 가 쓴다)
  (--worktree 는 그 항목을 맡은 worker 의 워크트리 이름이다. 창이 그 worker 상태를 항목 아래에 붙인다)
  (--task 는 그 항목의 업무(두레이 등) 주소다. http 나 https 로 시작해야 하고, 창이 제목 앞 업무 칩의 링크로 쓴다)
  (--request-from, --request-to 는 orch request 가 쓰는 요청 항목의 보낸 저장소, 받는 저장소 이름이다. 창이 제목 앞 「[저장소 요청]」 표시로 쓴다)
  (--task-ref 는 업무 번호이며 칩의 글이다. --fill 은 업무 칸이 모두 빌 때만 채운다. --if-task-ref 는 번호가 같을 때만 쓰고 --fill 과 함께 쓰면 빈 주소만 채운다)
  (값을 '' 로 주면 그 칸을 지운다. --detail 은 여러 번 줄 수 있고 주면 하위 항목 전체를 바꾼다. --detail '' 은 지운다)
  (--detail 로 바꿀 때 앞 표시가 없고 글이 옛 줄과 같은 줄은 옛 줄의 끝냄 표시를 이어받는다)
  (--detail 이나 --next 로 줄을 바꾸는 set 은 쓰기 전 파일을 <보드 파일>.bak 에 한 세대 남긴다)
  (--next 를 여러 번 주면 줄바꿈으로 잇는다. 「--next '1. 구현' --next '2. 머지'」 가 단계 두 줄이 된다)
  board.ts detail-edit <id> <n> <글>   (details 의 n 번째 줄만 고친다. 끝냄 표시는 글에 앞 표시를 쓰지 않으면 그대로다)
  board.ts detail-add <id> <글>   (details 끝에 줄 하나를 더한다)
  doing 항목은 진행률이 있어야 한다. 단계 줄이나 --progress N/M 이 없으면 set 을 거절하고 보드를 고치지 않는다
  board.ts step <id> <n> [--undo]   (n 번 단계 줄을 끝낸 것으로 표시한다. --undo 는 되돌린다)
  board.ts steps <id>   (진행률을 세는 단계 줄을 JSON 목록 [{"number", "done", "text"}] 으로 낸다. 보드를 고치지 않는다)
    단계 밖의 줄이 있으면 stderr 에 mark 번호와 함께 낸다
  board.ts mark <id> <n> [--undo]   (n 번 줄을 끝낸 것으로 표시한다. n 은 details 다음 next 순서로 1부터 센 줄 번호이고 번호 없는 줄도 센다. 빈 줄은 세지 않는다)
    step 과 mark 뒤에 decide 항목의 줄이 모두 끝났으면 그 항목을 done 으로 바꾼다. 머지되지 않은 PR 줄이나 pr 칸에 반영하지 않은 PR 이 있으면(기능 항목이 아니고 사건 꼬리표가 있으면 보지 않는다) doing 으로 바꾼다. 할 일이 남았어도 머지나 완료 보고를 반영한 항목의 마지막 [ask] 줄에 답했으면(마일스톤 항목과, 기능 항목이 아니고 사건 꼬리표가 있는 항목은 빼고) doing 으로 바꾼다. --undo 는 status 를 바꾸지 않는다
  board.ts del <id> [--exact] | del-done <id> | del-done --all (엄격한 지우기는 결과와 사본을 남긴다)
  board.ts clear-done <id> | clear-done --all [--except ID,ID] (끝난 단계 줄을 지우고 남은 단계를 1번부터 다시 매긴다. stages 도 새 번호로 바꾸고 사본을 남긴다)
  board.ts list   (항목마다 진행률 「n/m (p%)」 를 붙이고, 그 아래에 details 와 next 의 줄을 mark 번호와 끝냄 표시 ✓ 와 함께 낸다)
status: decide(결정 필요) | doing(진행 중) | wait(대기) | done(완료)
항목의 status, details, next 가 바뀐 쓰기는 그 항목의 stepAt 에 그 시각을 남긴다. 창이 worker 없이 남은 단계의 경과 시간을 이 값으로 잰다
진행률은 단계 줄에서 센다. --progress 는 단계로 나타낼 수 없을 때만 쓴다
  단계 줄은 번호로 시작하는 줄이다. 「1 …」, 「1. …」, 「1) …」 를 모두 단계로 본다. 참고 줄은 세지 않는다
  줄 앞의 「✓」 나 「[x]」 는 끝낸 단계, 「[ ]」, 「▶」, 「◇」 는 끝나지 않은 단계다
  하위 항목(--detail)에 단계 줄이 있으면 그것을 세고, 없으면 --next 의 줄을 센다
  --progress N/M 은 「끝낸 단계/전체 단계」 (예: 7/10) 를 직접 적고 단계 수보다 앞선다. 주지 않으면 기존 값을 지우지 않는다
  --progress auto 는 값을 지워 단계 수로 세게 한다`

// Python 의 str.ljust 처럼 글자 수로 채운다
function ljust(text: string, width: number): string {
  const length = [...text].length
  return length >= width ? text : text + " ".repeat(width - length)
}

// json.dumps(ensure_ascii=False) 의 꼴. 구분자가 `, ` 와 `: ` 다. steps 출력을 읽는 쪽과 바이트를 맞춘다.
// skills/orch/scripts/lib/py.ts 의 pyJson 과 결과를 맞춘다.
// 바꾸면 함께 고친다
function pyJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyJson).join(", ")}]`
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}: ${pyJson(item)}`)
      .join(", ")}}`
  }
  return JSON.stringify(value) ?? "null"
}

// 고유 접두로 줄인 긴 옵션을 온 이름으로 펼친다. `--` 뒤는 건드리지 않는다.
// skills/orch/scripts/lib/args.ts 의 expandArgs 에 문자열 옵션을 모두 join 으로 준 것과 같다. 복사한 까닭은 pyJson 과 같다.
// 바꾸면 함께 고친다. flags 는 값을 받지 않는 옵션이다
function expand(argv: string[], names: string[], flags: string[], exactOnly: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === "--") {
      out.push(...argv.slice(i))
      break
    }
    if (!token.startsWith("--") || token.length === 2) {
      out.push(token)
      continue
    }
    const eq = token.indexOf("=")
    const given = eq >= 0 ? token.slice(2, eq) : token.slice(2)
    const matches = names.includes(given) ? [given] : names.filter((name) => !exactOnly.includes(name) && name.startsWith(given))
    if (matches.length > 1) throw new Error(`--${given} 이 여러 옵션의 접두다: ${matches.map((name) => `--${name}`).join(", ")}`)
    const name = matches[0] ?? given
    // 값을 받는 옵션은 바로 뒤 인자를 값으로 붙인다. `--next '-x'` 처럼 - 로 시작하는 값도 받는다
    if (eq < 0 && !flags.includes(name) && names.includes(name) && i + 1 < argv.length) {
      out.push(`--${name}=${argv[++i]}`)
      continue
    }
    out.push(`--${name}${eq >= 0 ? token.slice(eq) : ""}`)
  }
  return out
}

type Args = {
  cmd: string
  id?: string
  status?: string
  text?: string
  undo: boolean
  exact: boolean
  all: boolean
  except?: string[]
  fill?: boolean
  ifTaskRef?: string
  featureSteps?: string
  todoSteps?: string
  featureStages?: string[]
  advanceDone?: string
  advanceAdd?: string
  advanceFinal?: boolean
  report?: string
  featureReport?: boolean
  ifRev?: string
  ifHandoff?: string
  createOnly?: boolean
  event?: string
  condition?: string
  dispatch?: string
  keepCurrent?: string
  keepDispatch?: string
  clear?: boolean
  run?: string
  expect?: string
  auto?: { kind: string; pr: string; extend: boolean }
  prRows?: string
  design?: string
  links?: string
  ifDesign?: string
  ifPrRev?: string
  facts?: string
  prRow?: string
  rowPr?: string
  repo?: string
  rowId?: string
  wait?: string
  assign?: string
  drop?: boolean
  detach?: string
  move?: string
  fields: Partial<Record<(typeof FIELDS)[number], string>>
  priority?: string
  detail?: string[]
  next?: string[]
  file?: string
}

function parse(argv: string[]): Args | "help" {
  const options = {
    dispatch: { type: "string" },
    "keep-current": { type: "string" },
    "keep-dispatch": { type: "string" },
    clear: { type: "boolean" },
    undo: { type: "boolean" },
    exact: { type: "boolean" },
    all: { type: "boolean" },
    except: { type: "string" },
    "if-rev": { type: "string" },
    "create-only": { type: "boolean" },
    event: { type: "string" },
    title: { type: "string" },
    owner: { type: "string" },
    pr: { type: "string" },
    worktree: { type: "string" },
    branch: { type: "string" },
    "merged-pr": { type: "string" },
    task: { type: "string" },
    "task-ref": { type: "string" },
    fill: { type: "boolean" },
    "if-task-ref": { type: "string" },
    progress: { type: "string" },
    stages: { type: "string" },
    feature: { type: "string" },
    "feature-repo": { type: "string" },
    "request-from": { type: "string" },
    "request-to": { type: "string" },
    issue: { type: "string" },
    claim: { type: "string" },
    handoff: { type: "string" },
    "if-handoff": { type: "string" },
    "feature-steps": { type: "string" },
    "todo-steps": { type: "string" },
    "feature-stage": { type: "string", multiple: true },
    done: { type: "string" },
    add: { type: "string" },
    final: { type: "boolean" },
    report: { type: "string" },
    "feature-report": { type: "boolean" },
    status: { type: "string" },
    priority: { type: "string" },
    detail: { type: "string", multiple: true },
    next: { type: "string", multiple: true },
    file: { type: "string" },
    auto: { type: "string" },
    "auto-extend": { type: "string" },
    run: { type: "string" },
    expect: { type: "string" },
    "pr-rows": { type: "string" },
    design: { type: "string" },
    links: { type: "string" },
    "if-design": { type: "string" },
    "if-pr-rev": { type: "string" },
    facts: { type: "string" },
    "pr-row": { type: "string" },
    "row-pr": { type: "string" },
    repo: { type: "string" },
    "row-id": { type: "string" },
    wait: { type: "string" },
    assign: { type: "string" },
    drop: { type: "boolean" },
    detach: { type: "string" },
    move: { type: "string" },
  } as const
  // PR 줄 옵션은 온 이름으로만 받아 기존 줄임말(--w 는 --worktree, --d 는 여러 옵션)을 지킨다
  const ROW_OPTIONS = ["pr-rows", "design", "links", "if-design", "if-pr-rev", "facts", "pr-row", "row-pr", "repo", "row-id", "wait", "assign", "drop", "detach", "move"]
  // feature-advance 옵션은 온 이름으로 받아 기존 줄임말(예: --s 는 --stages)을 지킨다.
  const args = expand(
    argv,
    [...Object.keys(options), "help"],
    ["undo", "exact", "all", "fill", "help", "clear", "create-only", "final", "feature-report", "drop"],
    ["done", "add", "status", "final", "report", "feature-report", ...ROW_OPTIONS],
  )
  // argparse 처럼 다른 인자가 틀려도 -h 나 --help(줄임 포함)가 `--` 앞에 있으면 도움말이 먼저다
  const end = args.indexOf("--")
  const head = end < 0 ? args : args.slice(0, end)
  if (head.includes("-h") || head.includes("--help")) return "help"
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length === 0) throw new Error("cmd 가 필요하다")
  const limit =
    positionals[0] === "undo"
      ? 2
      : positionals[0] === "step-mark"
        ? 5
        : ["detail-edit", "step-edit", "get"].includes(positionals[0])
          ? 4
          : ["item", "items", "del", "del-done", "clear-done"].includes(positionals[0])
            ? 2
            : 3
  if (positionals.length > limit) throw new Error(`모르는 인자: ${positionals.slice(limit).join(" ")}`)
  const [cmd, id, status, text, condition] = positionals
  // 스크립트의 빈 변수가 홈의 보드를 고치거나 지우지 않게 한다
  if (values.file === "") throw new Error("--file 이 비었다")
  if (!COMMANDS.includes(cmd)) throw new Error(`cmd 는 ${COMMANDS.join(", ")} 중 하나다: ${cmd}`)
  if (values.priority !== undefined && cmd !== "set") throw new Error("--priority 는 set 에만 쓴다")
  if ((values.fill !== undefined || values["if-task-ref"] !== undefined) && cmd !== "set") throw new Error("--fill, --if-task-ref 는 set 에만 쓴다")
  if (values.fill && (values.task === "" || values["task-ref"] === "")) throw new Error("--fill 과 빈 업무 값은 함께 쓰지 않는다")
  if (cmd === "worker-add" && values.stages !== undefined && !ROW_STAGES.test(values.stages)) throw new Error(`worker-add 의 --stages 는 merge=M 이나 pr=N,merge=M 꼴이다: ${values.stages}`)
  if (cmd === "worker-link" && (!id || status !== undefined || !values.worktree?.trim() || !PR_LIST.test(values.pr ?? "") || (values.pr!.match(/\d+/g) ?? []).length !== 1))
    throw new Error("worker-link 에는 id, --worktree, PR 번호 하나(--pr)가 필요하다")
  if (cmd === "worker-set" && (!id || status !== undefined || !values.worktree?.trim())) throw new Error("worker-set 에는 id 와 --worktree 가 필요하다")
  if (values.dispatch !== undefined && !["worker-add", "worker-end"].includes(cmd)) throw new Error("--dispatch 는 worker-add, worker-end 에만 쓴다")
  if ((values["keep-current"] !== undefined || values["keep-dispatch"] !== undefined) && cmd !== "worker-add") throw new Error("--keep-current, --keep-dispatch 는 worker-add 에만 쓴다")
  if (values.clear !== undefined && !["worker-end", "step-check"].includes(cmd)) throw new Error("--clear 는 worker-end, step-check 에만 쓴다")
  if ((values.run !== undefined || values.expect !== undefined) && cmd !== "step-check") throw new Error("--run, --expect 는 step-check 에만 쓴다")
  if (
    cmd === "step-check" &&
    (!id ||
      !/^[1-9]\d*$/.test(status ?? "") ||
      (values.clear ? [values.run, values.expect, values.pr].some((value) => value !== undefined) : !values.run?.trim() || !values.expect || !/^#?[1-9]\d*$/.test(values.pr ?? "")))
  ) {
    throw new Error("step-check 에는 id, 단계 번호와 --run, --expect, --pr(PR 번호 하나)가 필요하다. 떼려면 --clear 만 준다")
  }
  if (cmd === "worker-add" && (!id || !ROLES.includes(status ?? "") || !values.worktree?.trim() || (values["keep-current"] !== undefined && !ROLES.includes(values["keep-current"]))))
    throw new Error("worker-add 에는 id, 역할(impl|follow|review|verify), --worktree 가 필요하다")
  if (cmd === "worker-end" && (!id || !["done", "lost"].includes(status ?? "") || (values.dispatch !== undefined) === (values.worktree !== undefined) || !(values.dispatch ?? values.worktree)?.trim()))
    throw new Error("worker-end 에는 id, done|lost 와 --dispatch 또는 --worktree 하나가 필요하다")
  if (values.all && (!["del-done", "clear-done"].includes(cmd) || id !== undefined)) throw new Error("--all 은 del-done, clear-done 에만 id 없이 쓴다")
  if (["del-done", "clear-done"].includes(cmd) && id === undefined && !values.all) throw new Error(`${cmd} 에는 id 또는 --all 이 필요하다`)
  if (values.except !== undefined && (cmd !== "clear-done" || !values.all)) throw new Error("--except 는 clear-done --all 에만 쓴다")
  if (values.exact !== undefined && !["set", "step", "del"].includes(cmd)) throw new Error("--exact 는 set, step, del 에만 쓴다")
  if (values["create-only"] && (cmd !== "set" || values.exact || values["if-rev"] !== undefined)) throw new Error("--create-only 는 --exact, --if-rev 없이 set 에만 쓴다")
  const numbered = /^[1-9]\d*(?:,[1-9]\d*)*$/
  if (values["todo-steps"] !== undefined && (cmd !== "worker-add" || !/^[1-9]\d*=[1-9]\d*(?:,[1-9]\d*=[1-9]\d*)*$/.test(values["todo-steps"])))
    throw new Error("--todo-steps 는 worker-add 에 「할 일 번호=단계 번호」 목록(1=3,2=4)을 받는다")
  if (values["feature-steps"] !== undefined && (cmd !== "worker-add" || !numbered.test(values["feature-steps"]))) throw new Error("--feature-steps 는 worker-add 에 단계 번호 목록을 받는다")
  if (
    values["feature-stage"] &&
    (cmd !== "worker-add" || !["impl", "follow"].includes(status) || values["feature-steps"] !== undefined || values["feature-stage"].some((line) => !line.startsWith("기능 ")))
  )
    throw new Error("--feature-stage 는 worker-add 에 기능 단계 글을 받는다")
  if (values["feature-report"] && !values["feature-stage"]) throw new Error("--feature-report 는 worker-add --feature-stage 와 함께 쓴다")
  if (
    cmd === "feature-advance" &&
    (!id ||
      status !== undefined ||
      (values.report === undefined ? !/^[1-9]\d*$/.test(values.pr ?? "") : !values.report.trim() || values.pr !== undefined || values.feature !== undefined) ||
      !["doing", "done"].includes(values.status ?? "") ||
      !values["if-rev"] ||
      values.done === undefined ||
      (values.done !== "" && !numbered.test(values.done)) ||
      (values.add !== undefined && (values.status !== "doing" || !/^\[(?:auto|ask)\] 기능 /.test(values.add))) ||
      Boolean(values.feature) !== Boolean(values["feature-repo"]) ||
      (values.final && values.add !== undefined))
  )
    throw new Error("feature-advance 에는 id, --pr, --done, --status, --if-rev 가 필요하다")
  if (
    (values["pr-rows"] !== undefined) !== (values.design !== undefined) ||
    (values["pr-rows"] !== undefined && !["feature-advance", "pr-rows-apply"].includes(cmd)) ||
    (values["pr-rows"] !== undefined && values.add !== undefined) ||
    (values.design !== undefined && !values.design.trim())
  )
    throw new Error("--pr-rows 와 --design 은 feature-advance(--add 없이)와 pr-rows-apply 에 함께 준다")
  if (cmd === "pr-rows-apply" && (!id || status !== undefined || values["pr-rows"] === undefined || (values.pr !== undefined && !/^[1-9]\d*$/.test(values.pr))))
    throw new Error("pr-rows-apply 에는 id, --pr-rows, --design 이 필요하다")
  if (values["if-design"] !== undefined && cmd !== "pr-rows-apply") throw new Error("--if-design 은 pr-rows-apply 에만 쓴다")
  if (values.links !== undefined && cmd !== "pr-rows-apply") throw new Error("--links 는 pr-rows-apply 에만 쓴다")
  if (values["if-pr-rev"] !== undefined && !["feature-advance", "pr-row-merge"].includes(cmd)) throw new Error("--if-pr-rev 는 feature-advance, pr-row-merge 에만 쓴다")
  if (cmd === "pr-row-merge" && (!id || status !== undefined || !/^[1-9]\d*$/.test(values.pr ?? ""))) throw new Error("pr-row-merge 에는 id 와 PR 번호 하나(--pr)가 필요하다")
  if (cmd === "pr-row-sync" && (!id || status !== undefined || values.facts === undefined)) throw new Error("pr-row-sync 에는 id 와 --facts 가 필요하다")
  if (values.facts !== undefined && cmd !== "pr-row-sync") throw new Error("--facts 는 pr-row-sync 에만 쓴다")
  if (
    cmd === "pr-row" &&
    (!id ||
      (status === undefined) === (values["row-id"] === undefined) ||
      (status !== undefined && !/^[1-9]\d*$/.test(status)) ||
      [values.progress, values.wait, values.assign, values.drop, values.detach, values.move].every((value) => value === undefined))
  )
    throw new Error("pr-row 에는 id, 줄 번호(표에서 빠진 줄은 --row-id)와 --progress, --wait, --assign, --drop, --detach, --move 가운데 하나가 필요하다")
  if (
    (values.detach !== undefined || values.move !== undefined) &&
    (cmd !== "pr-row" ||
      (values.detach !== undefined && values.move !== undefined) ||
      !/^#?[1-9]\d*$/.test(values.detach ?? values.move ?? "") ||
      [values.progress, values.wait, values.assign, values.drop].some((value) => value !== undefined))
  )
    throw new Error("--detach, --move 는 pr-row 에 PR 번호 하나를 주고 다른 고침 옵션과 함께 쓰지 않는다")
  if (values.drop && (cmd !== "pr-row" || values["row-id"] === undefined || [values.progress, values.wait, values.assign].some((value) => value !== undefined)))
    throw new Error("--drop 은 pr-row 에 --row-id 와만 쓴다")
  if ([values["row-id"], values.wait, values.assign].some((value) => value !== undefined) && cmd !== "pr-row") throw new Error("--row-id, --wait, --assign 은 pr-row 에만 쓴다")
  if (values["row-pr"] !== undefined && (cmd !== "worker-add" || !/^[1-9]\d*$/.test(values["row-pr"]))) throw new Error("--row-pr 은 worker-add 에 번호 하나를 준다")
  const designPr = cmd === "feature-advance" && values["pr-rows"] !== undefined && values.pr !== undefined
  if (values["pr-row"] !== undefined && (!/^[1-9]\d*$/.test(values["pr-row"]) || (cmd !== "worker-add" && !(designPr && values.repo?.trim())))) {
    throw new Error("--pr-row 는 worker-add 나 새 PR 줄과 --repo 를 주는 feature-advance 에 번호 하나를 준다")
  }
  if (values.repo !== undefined && !["worker-add", "worker-link", "pr-row-merge", "pr-row"].includes(cmd) && !(designPr && values["pr-row"] !== undefined))
    throw new Error("--repo 는 PR 줄에 저장소를 연결하는 명령에만 쓴다")
  if (cmd !== "feature-advance" && [values.done, values.add, values.status, values.final, values.report].some((value) => value !== undefined))
    throw new Error("--done, --add, --status, --final, --report 는 feature-advance 에만 쓴다")
  const autoValue = values.auto ?? values["auto-extend"]
  if (values.auto !== undefined && values["auto-extend"] !== undefined) throw new Error("--auto 와 --auto-extend 는 함께 쓰지 않는다")
  if (autoValue !== undefined && (!AUTO_FLAG.test(autoValue) || ["undo", "del", "del-done", "clear-done", "list", "steps", "view", "get", "item", "items"].includes(cmd)))
    throw new Error("--auto, --auto-extend 는 쓰기 명령에 <merge|link|check>:<PR> 로 준다")
  if (cmd === "undo" && !id) throw new Error("undo 에는 id 가 필요하다")
  if (values["if-handoff"] !== undefined && (cmd !== "del" || values.exact)) throw new Error("--if-handoff 는 del 에만 쓴다")
  if (values["if-rev"] !== undefined && !["set", "feature-advance"].includes(cmd)) throw new Error("--if-rev 는 set, feature-advance 에만 쓴다")
  if (values.event !== undefined && !["step-edit", "step-add"].includes(cmd)) throw new Error("--event 는 step-edit, step-add 에만 쓴다")
  if (cmd === "get") {
    if (!GET_FIELDS.includes(status as (typeof GET_FIELDS)[number])) throw new Error(`get 의 칸은 ${GET_FIELDS.join(", ")} 중 하나다: ${status ?? ""}`)
    if (status === "step" ? !/^\d+$/.test(text ?? "") : text !== undefined) throw new Error("get step 에는 단계 번호가 필요하고 다른 칸에는 번호를 주지 않는다")
  }
  if (cmd === "step-mark") {
    if (!/^\d+$/.test(status ?? "")) throw new Error("step-mark 에는 단계 번호가 필요하다: board.ts step-mark <id> <번호> <auto|ask|wait|plain> [<조건>]")
    if (!MARKS.includes(text)) throw new Error(`step-mark 의 표시는 ${MARKS.join(", ")} 중 하나다: ${text ?? ""}`)
    if (condition !== undefined && text !== "wait") throw new Error("조건은 wait 에만 줄 수 있다")
  }
  const fields: Args["fields"] = {}
  for (const key of FIELDS) if (values[key] !== undefined) fields[key] = values[key]
  const auto = autoValue === undefined ? undefined : { kind: AUTO_FLAG.exec(autoValue)![1], pr: AUTO_FLAG.exec(autoValue)![2], extend: values["auto-extend"] !== undefined }
  return {
    auto,
    cmd,
    id,
    status: values.status ?? status,
    text,
    featureSteps: values["feature-steps"],
    todoSteps: values["todo-steps"],
    featureStages: values["feature-stage"],
    advanceDone: values.done,
    advanceAdd: values.add,
    advanceFinal: values.final,
    report: values.report,
    featureReport: values["feature-report"],
    dispatch: values.dispatch,
    keepCurrent: values["keep-current"],
    keepDispatch: values["keep-dispatch"],
    clear: values.clear,
    run: values.run,
    expect: values.expect,
    fill: values.fill,
    ifTaskRef: values["if-task-ref"],
    undo: values.undo ?? false,
    exact: values.exact ?? false,
    all: values.all ?? false,
    except: values.except
      ?.split(",")
      .map((one) => one.trim())
      .filter(Boolean),
    ifRev: values["if-rev"],
    ifHandoff: values["if-handoff"],
    createOnly: values["create-only"],
    event: values.event,
    condition,
    fields,
    priority: values.priority,
    detail: values.detail,
    next: values.next,
    file: values.file,
    prRows: values["pr-rows"],
    design: values.design,
    links: values.links,
    ifDesign: values["if-design"],
    ifPrRev: values["if-pr-rev"],
    facts: values.facts,
    prRow: values["pr-row"],
    rowPr: values["row-pr"],
    repo: values.repo,
    rowId: values["row-id"],
    wait: values.wait,
    assign: values.assign,
    drop: values.drop === true,
    detach: values.detach?.replace("#", ""),
    move: values.move?.replace("#", ""),
  }
}

// 인자를 보드 동작 하나로 옮긴다. --pr-rows, --links, --facts 는 글 그대로 넘기고 해석은 동작 적용이 지금 자리에서 한다
function toOp(a: Args): BoardOp {
  const id = a.id as string
  const auto = a.auto
  const f = a.fields
  switch (a.cmd) {
    case "set":
      return {
        kind: "set",
        id,
        auto,
        status: a.status,
        fields: f,
        priority: a.priority,
        detail: a.detail,
        next: a.next,
        exact: a.exact,
        createOnly: a.createOnly,
        fill: a.fill,
        ifTaskRef: a.ifTaskRef,
        guard: a.ifRev === undefined ? undefined : { rev: a.ifRev },
      }
    case "detail-edit":
      return { kind: "detail-edit", id, auto, number: a.status as string, text: a.text as string }
    case "detail-add":
      return { kind: "detail-add", id, auto, text: a.status as string }
    case "step":
      return { kind: "step", id, auto, number: a.status as string, undo: a.undo, exact: a.exact }
    case "mark":
      return { kind: "mark", id, auto, number: a.status as string, undo: a.undo }
    case "del":
      return { kind: "del", id, exact: a.exact, ifHandoff: a.ifHandoff }
    case "del-done":
      return { kind: "del-done", id: a.id, all: a.all }
    case "clear-done":
      return { kind: "clear-done", id: a.id, all: a.all, except: a.except }
    case "step-edit":
      return { kind: "step-edit", id, auto, number: a.status as string, text: a.text as string, event: a.event }
    case "step-add":
      return { kind: "step-add", id, auto, text: a.status as string, event: a.event }
    case "step-mark":
      return { kind: "step-mark", id, auto, number: a.status as string, mark: a.text as "auto" | "ask" | "wait" | "plain", condition: a.condition }
    case "undo":
      return { kind: "undo", id }
    case "step-check":
      return { kind: "step-check", id, auto, number: a.status as string, clear: a.clear, run: a.run, expect: a.expect, pr: f.pr }
    case "worker-add":
      return {
        kind: "worker-add",
        id,
        auto,
        role: a.status as string,
        fields: f as BoardOpFields,
        dispatch: a.dispatch,
        keepCurrent: a.keepCurrent,
        keepDispatch: a.keepDispatch,
        featureSteps: a.featureSteps,
        todoSteps: a.todoSteps,
        featureStages: a.featureStages,
        featureReport: a.featureReport,
        prRow: a.prRow,
        rowPr: a.rowPr,
        repo: a.repo,
      }
    case "worker-end":
      return { kind: "worker-end", id, auto, result: a.status as "done" | "lost", dispatch: a.dispatch, worktree: f.worktree, clear: a.clear }
    case "worker-set":
      return { kind: "worker-set", id, auto, worktree: f.worktree as string, pr: f.pr }
    case "worker-link":
      return { kind: "worker-link", id, auto, worktree: f.worktree as string, pr: f.pr as string, repo: a.repo }
    case "feature-advance":
      return {
        kind: "feature-advance",
        id,
        auto,
        status: a.status as string,
        done: a.advanceDone as string,
        pr: f.pr,
        report: a.report,
        add: a.advanceAdd,
        final: a.advanceFinal,
        feature: f.feature,
        featureRepo: f["feature-repo"],
        prRows: a.prRows,
        design: a.design,
        prRow: a.prRow,
        repo: a.repo,
        guard: { rev: a.ifRev, prRev: a.ifPrRev },
      }
    case "pr-rows-apply":
      return { kind: "pr-rows-apply", id, auto, prRows: a.prRows, design: a.design as string, pr: f.pr, links: a.links, guard: a.ifDesign === undefined ? undefined : { design: a.ifDesign } }
    case "pr-row":
      return { kind: "pr-row", id, auto, number: a.status, rowId: a.rowId, progress: f.progress, wait: a.wait, assign: a.assign, drop: a.drop, detach: a.detach, move: a.move, repo: a.repo }
    case "pr-row-sync":
      return { kind: "pr-row-sync", id, auto, facts: a.facts }
    case "pr-row-merge":
      return { kind: "pr-row-merge", id, auto, pr: f.pr as string, repo: a.repo, guard: a.ifPrRev === undefined ? undefined : { prRev: a.ifPrRev } }
  }
  throw new Error(`쓰기 명령이 아니다: ${a.cmd}`)
}
type BoardOpFields = Extract<BoardOp, { kind: "worker-add" }>["fields"]

// 읽기 명령의 글. 반환은 종료 코드다. 비어 있는 조회는 4, 거절은 1 이다
function read(a: Args, board: Board, io: BoardIo): number {
  if (a.cmd === "items") {
    const statuses = a.id === undefined ? null : a.id.split(",").map((value) => value.trim())
    const invalid = statuses?.find((value) => !STATUSES.includes(value))
    if (invalid !== undefined) return refuse(io, `status 는 ${STATUSES.join("|")} 중 하나다: ${invalid}`)
    io.stdout(`${JSON.stringify(sortBoardItems(board.items.filter((item) => statuses === null || statuses.includes(String(item.status)))).map(itemObject))}\n`)
    return 0
  }
  if (a.cmd === "list") {
    for (const item of sortBoardItems(board.items)) {
      const status = typeof item.status === "string" ? item.status : String(item.status ?? "?")
      const priority = isBoardPriority(item.priority) ? `   우선순위 ${item.priority}` : ""
      io.stdout(`${ljust(status, 7)} ${ljust(String(item.id), 16)} ${String(item.title ?? "")}   ${progressText(item)}${priority}\n`)
      const [source] = stepSource(item)
      const checks = checksOf(item)
      let index = 0
      for (const key of ["details", "next"]) {
        for (const line of Array.isArray(item[key]) ? (item[key] as Line[]) : []) {
          if (!line.text.trim()) continue
          index += 1
          const number = key === source ? parseStep(line)?.[0] : undefined
          const check = number === undefined ? undefined : checks.find((one) => one.step === number)
          io.stdout(check ? lineText(index, line).replace(/\n$/, () => `${checkMark(check)}\n`) : lineText(index, line))
        }
      }
      // PR 줄은 mark 번호 없이 화면과 같은 글로 낸다. 머지된 줄이 둘 이상이면 한 줄로 묶는다
      for (const view of rowViews(item)) io.stdout(`      - ${view.text}\n`)
    }
    return 0
  }
  if (!a.id) return refuse(io, "id 가 필요하다")
  const item: Item | undefined = find(board, a.id)
  if (!item) return refuse(io, `항목이 없다: ${a.id}`)
  if (a.cmd === "item") {
    io.stdout(`${JSON.stringify(itemObject(item))}\n`)
    return 0
  }
  if (a.cmd === "get") {
    const field = a.status as GetField
    const number = Number(a.text)
    const got = fieldOf(item, field, field === "step" ? number : undefined)
    if (!got.ok) return refuse(io, got.refusal.message)
    io.stdout(`${JSON.stringify({ id: item.id, field, ...(got.number === undefined ? {} : { number: got.number }), value: got.value })}\n`)
    return got.value === null ? 4 : 0
  }
  if (a.cmd === "view") {
    io.stdout(`${JSON.stringify(itemView(item, item.status))}\n`)
    return 0
  }
  const { steps, outside } = stepsOf(item)
  io.stdout(`${pyJson(steps)}\n`)
  if (outside.length > 0) io.stderr(`단계 밖의 줄(mark 번호):\n${outside.map((one) => lineText(one.mark, one.line)).join("")}`)
  return 0
}

function refuse(io: BoardIo, message: string): number {
  io.stderr(`${message}\n`)
  return 1
}

// 테스트가 같은 프로세스에서 여러 번 불러도 process.env 와 cwd 를 바꾸지 않게 출력과 환경을 받는다
export type BoardIo = { stdout(text: string): void; stderr(text: string): void; env: Record<string, string | undefined>; cwd: string }
const processIo = (): BoardIo => ({
  stdout: (text) => {
    process.stdout.write(text)
  },
  stderr: (text) => {
    process.stderr.write(text)
  },
  env: process.env,
  cwd: process.cwd(),
})

// 반환은 종료 코드다. 예상하지 못한 예외는 던진다(import.meta.main 블록이 글로 바꾼다)
export function main(argv: string[], io: BoardIo = processIo()): number {
  let parsed: Args | "help"
  try {
    parsed = parse(argv)
  } catch (e) {
    io.stderr(`${USAGE}\nboard.ts: error: ${(e as Error).message}\n`)
    return 2
  }
  if (parsed === "help") {
    io.stdout(`${HELP}\n`)
    return 0
  }
  const a = parsed
  const progress = a.fields.progress
  if (a.cmd !== "pr-row" && progress !== undefined && progress !== "" && progress !== "auto" && !PROGRESS.test(progress)) {
    io.stderr(`--progress 는 끝낸단계/전체단계 (예: 2/5) 나 auto 다: ${progress}\n`)
    return 1
  }
  const stages = a.fields.stages
  if (stages !== undefined && stages !== "" && !STAGES.test(stages)) {
    io.stderr(`--stages 는 사건=단계번호를 쉼표로 이은 값이다(예: pr=1,merge=2). 사건은 pr, merge, deploy, release 다: ${stages}\n`)
    return 1
  }
  // 홈은 io.env 의 HOME 이고, 없으면 os.homedir() 다. process.env 를 받으면 os.homedir() 와 같은 값이다
  const path = a.file || defaultBoardPath(io.cwd, io.env.HOME || undefined)
  // 옛 위치(.omc)의 보드는 읽지 않는다. 그 파일만 남았으면 옮길 자리를 알린다
  const legacy = a.file ? null : legacyBoardIn(boardRoot(io.cwd, io.env.HOME || undefined))
  if (legacy) io.stderr(`옛 위치의 보드 ${legacy} 는 읽지 않는다. 보드를 쓰는 세션을 멈춘 뒤 ${path} 로 직접 옮긴다\n`)
  if (["list", "steps", "view", "get", "item", "items"].includes(a.cmd)) return read(a, readBoardOrEmpty(path), io)
  const given = io.env.BOARD_LOCK_WAIT_MS
  const waitMs = given !== undefined && /^\d+$/.test(given) && Number.isSafeInteger(Number(given)) ? Number(given) : 5000
  const result = transact(path, () => (a.id || a.cmd === "del-done" || a.cmd === "clear-done" ? [toOp(a)] : { refuse: { kind: "invalid", message: "id 가 필요하다" } }), { recompute: false, waitMs })
  for (const warning of result.warnings) io.stderr(`${warning.message}\n`)
  if (!result.ok) return refuse(io, result.refusal.kind === "busy" ? result.refusal.message.replace("파일 잠금을", "보드 잠금을") : result.refusal.message)
  const value = result.outcomes[0]?.value
  if (value) io.stdout(`${JSON.stringify(value)}\n`)
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`board.ts: ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}

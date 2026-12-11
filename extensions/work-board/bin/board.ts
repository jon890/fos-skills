// 저장소의 작업 현황 파일(board.json)을 고친다. work-board mod 가 이 파일을 읽어 /board 창에 보여 준다.
//
// 파일 위치: git 루트 또는 홈의 .orch/board.json. 없으면 기존 .omc 보드를 찾는다. --file 로 바꿀 수 있다.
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
//   대표 칸은 가장 최근의 작업 중 구현·후속 줄이다. 리뷰·검증 줄은 대표가 되지 않는다. 줄 필드는 docs/data-schema.md 를 따른다.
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
//     step 과 mark 뒤에 decide 항목의 줄이 모두 끝났으면 그 항목을 done 으로 바꾼다. --undo 는 status 를 바꾸지 않는다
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
//   step-edit, step-add 의 글에 「#번호」 와 머지·배포·릴리스 낱말이 있는데 --event 도 꼬리표도 없으면 stderr 로 경고한다(자동으로 끝나지 않는다).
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
// 파일은 json.dump(indent=1, ensure_ascii=False) 의 꼴로 쓴다. 한 칸 들여쓰기, 한글 그대로, 끝 줄바꿈 없음이다.
// 숫자는 JS number 로 다시 쓴다. 1.0 은 1 이 되고 2^53 을 넘는 정수는 바뀐다.
//
// 자동 반영 기록: 쓰기 명령에 --auto <merge|link|check>:<PR> 를 주면 같은 저장 안에서 항목의 auto-undo 칸에 바꾸기 전 값(before)과 바꾼 값(after)을 남긴다.
//   줄은 단계 번호(lines 의 "3", 원래 칸 in 과 함께), 단계가 아닌 줄은 칸마다 한 덩어리(lines 의 "rest:details", "rest:next", 자리와 함께), 칸은 AUTO_FIELDS 와 worker 줄의 feature-report(fields 의 "feature-report@<워크트리>")다.
//   같은 종류와 PR 의 기록이 있으면 같은 반영의 다음 명령이라 처음 바꾼 줄과 칸만 before 에 더하고 after 를 지금 값으로 쓴다. at 은 처음 기록 때만 쓴다.
//   다른 종류나 PR 이면 앞 기록을 버린다. before 와 after 가 같아진 줄과 칸은 뺀다.
//   --auto-extend <종류>:<PR> 는 기록의 종류와 PR 이 같고 at 에서 1시간 안이고 명령 직전 값이 기록의 after 와 모두 같을 때만 기록에 더한다. 아니면 쓰기만 한다.
//   auto-undone 칸(되돌린 PR 번호 목록)의 PR 로 --auto merge|link 가 오면 거절하고, feature-advance 는 그 PR 을 merged-pr 처럼 무시한다.
//   undo 는 기록의 줄과 칸 가운데 지금 값이 after 와 다른 것이 있으면 거절한다. 기록에 없는 줄과 칸은 보지 않는다.
//   되돌리면 줄과 칸을 before 로 돌리고, merge 와 link 는 PR 을 auto-undone 에 더하고 pr 칸에서 뺀 뒤 기록을 지운다. 진행률 없는 doing 거절은 적용하지 않는다.
//   결과 JSON: {"undone": {"id", "kind", "pr"}}. 항목을 만드는 set 과 worker-add 는 createdAt 에 만든 시각을 남긴다.
//
// 배포 뒤 확인: step-check 는 항목의 checks 칸(목록)에 { step, run, expect, pr, attachedAt } 하나를 단계마다 둔다(docs/features/board-follow/design.md 「배포 뒤 확인」).
//   사건 단계(줄 끝 꼬리표, [merge] 같은 앞 표시, stages 칸이 가리키는 줄)에는 붙이지 않는다. 보드 맞추기가 사건으로 먼저 끝내기 때문이다.
//   같은 단계의 앞 정의를 바꾸고 attachedAt 을 지금 시각(밀리초 ISO)으로, body 를 그 단계 글에서 번호를 뺀 것으로 쓴다. 끝난 단계와 없는 단계에는 붙이지 않는다. --clear 는 그 단계의 정의를 뗀다.
//   명령이 루프가 돌릴 수 있는 것인지는 여기서 보지 않는다. 실행 제한은 루프(skills/orch/scripts/core/step-check.ts)가 가진다.
//   checks 는 set 으로 쓰지 못한다. item, items 의 칸과 view 의 단계 줄(lines 의 check), list 의 줄 끝 표시로 보인다.
//   clear-done 은 단계 번호를 새 번호로 바꾸고 지운 단계의 정의는 뺀다. undo 가 check 반영을 되돌리면 다시 연 단계의 정의를 지운다.
//   결과 JSON: {"check": {"id", "step", "run", "expect", "pr", "attachedAt", "body"}} 이나 {"check": {"id", "step", "cleared": true}}.
//
// PR 줄: 설계의 「PR 나눔」 표가 머지된 기능 항목은 pr-rows 칸에 PR 마다 줄 하나를 둔다. 규칙은 modules/work-board/pr-rows.ts 와
//   docs/features/board-feature-pr-rows/design.md 가 소유한다. 줄이 생긴 항목은 구현 이후 자동 단계 줄(기능 implementation, verify, docs-consolidate)을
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
// 쓰기는 <보드 파일>.lock 을 읽기부터 저장까지 잡는다. 기본 5초 대기, 30초 넘은 잠금은 넘겨받는다.
// list, steps, view, get, item, items 는 잠그지 않는다. BOARD_LOCK_WAIT_MS 는 테스트용 기다리는 한도다.
// 종료 코드: 0 반영했다, 1 거절했다(이유는 stderr), 2 사용법 오류

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { LockTimeout, withFileLock, type Lock } from '../../../modules/file-lock.ts'
import { FIELDS, GET_FIELDS, LEAD_MARK, adoptsAskStage, stepSource, fieldText, itemTitle, linesRev, normalizeLine, normalizeLines, prRowsRev, type Line } from '../../../modules/work-board/item.ts'
import { OPEN_ORDER, addRowPr, applyTable, detachRowPr, handLineRow, hasPrRows, hiddenStageLine, laterStage, mergeRowPr, moveRowPr, pickRow, prRowsOf, rowCore, rowLabel, rowMerged, rowText, rowViews, rowsItemDone, rowsOfPr, rowsProgress, samePr, setWorkerRow, settleRows, stagePart, unpickedText, type MergedTablePr, type PrRow, type RowMove, type TableRow } from '../../../modules/work-board/pr-rows.ts'
import { defaultBoardPath } from '../../../modules/work-board/path.ts'
import { isBoardPriority } from '../../../modules/work-board/priority.ts'
import { featureStageLineHead, featureStageOfLine, openFeatureStageLine } from '../../../skills/orch/scripts/core/feature-stages.ts'

export { parseEventTag } from '../hooks/event-tags.js'
import { STEP, parseEventTag, stageTag, withEventTag } from '../hooks/event-tags.js'
import { parseStepMark, withStepMark } from '../hooks/step-marks.js'
import { lineProblem, waitConditionProblem } from '../hooks/line-rules.js'

const STATUSES = ['decide', 'doing', 'wait', 'done']
const PROGRESS = /^\s*(\d+)\s*\/\s*(\d+)\s*$/
// stages 칸의 값. 사건과 단계 번호의 짝을 쉼표로 잇는다
const STAGES = /^\s*(?:pr|merge|deploy|release)=\d+(?:\s*,\s*(?:pr|merge|deploy|release)=\d+)*\s*$/
// worker 줄의 stages 값. 후속 묶음은 머지 단계 하나(기본 「PR 머지」 한 줄)나 옛 PR·머지 두 단계를 갖는다
const ROW_STAGES = /^\s*(?:pr=\d+\s*,\s*)?merge=\d+\s*$/
// PR 번호를 담는 칸. 「#555」 와 「555」 를 같은 값으로 저장한다(prValue)
const PR_FIELDS: ReadonlySet<string> = new Set(['pr', 'merged-pr'])
// 번호 하나와 구분자만 든 값. 「#492, #495」 「492/495」 를 받는다
const PR_LIST = /^\s*#?\d+(?:\s*[,/ ]\s*#?\d+)*\s*$/
// 보드 항목의 이슈 링크(issue 칸). 두 맥 협업의 맡음 판정이 이 이슈를 읽는다(skills/orch/scripts/lib/claims.ts)
const ISSUE_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/
const COMMANDS = ['undo', 'step-check', 'set', 'detail-edit', 'detail-add', 'step', 'steps', 'mark', 'del', 'list', 'step-edit', 'step-add', 'step-mark', 'view', 'get', 'item', 'items', 'del-done', 'clear-done', 'worker-add', 'worker-end', 'worker-set', 'worker-link', 'feature-advance', 'pr-rows-apply', 'pr-row', 'pr-row-sync', 'pr-row-merge']
const ROLES = ['impl', 'follow', 'review', 'verify']
const MARKS = ['auto', 'ask', 'wait', 'plain']
// 자동 반영 기록이 보는 칸. 줄은 단계 번호로, 단계가 아닌 줄은 한 덩어리로 따로 본다
const AUTO_FIELDS = ['status', 'pr', 'merged-pr', 'progress', 'worktree', 'feature', 'feature-repo', 'feature-final-pr', 'feature-final-report', 'pr-rows-design']
const AUTO_FLAG = /^(merge|link|check):([1-9]\d*)$/
const AUTO_EXTEND_MS = 60 * 60 * 1000
const USAGE =
  '사용법: board.ts {set,detail-edit,detail-add,step,steps,mark,del,list,step-edit,step-add,step-mark,view,get,item,items,del-done,clear-done,worker-add,worker-end,worker-set,worker-link,feature-advance,pr-rows-apply,pr-row,pr-row-sync,pr-row-merge,undo,step-check} [id] [status] [--undo] [--title T] [--owner O] [--pr P] [--worktree W] [--branch B] ' +
  '[--dispatch D] [--keep-current ROLE] [--keep-dispatch D] [--clear] [--exact] [--all] [--except ID,ID] [--if-rev REV] [--create-only] [--event "PR 사건"] [--task URL] [--task-ref REF] [--fill] [--if-task-ref REF] [--progress N/M] [--stages S] [--priority N|none] [--request-from R] [--request-to R] [--issue URL] [--claim 글] [--handoff 번호] [--if-handoff 번호] [--detail D] [--next N] [--auto K:N] [--auto-extend K:N] [--run C] [--expect E] [--pr-rows JSON] [--design 커밋] [--links JSON] [--if-design 커밋] [--if-pr-rev 지문] [--facts JSON] [--pr-row 번호] [--row-pr PR] [--repo R] [--row-id R] [--wait 문구] [--assign W] [--drop] [--detach PR] [--move PR] [--file F]'
// --help 가 내는 글. 사용법 줄 뒤에 머리 설명을 붙인다
const HELP = `${USAGE}
쓰기 잠금: <보드 파일>.lock, 5초 대기, 30초 뒤 넘겨받기. list, steps, view, get, item, items 는 잠그지 않는다.

저장소의 작업 현황 파일(board.json)을 고친다. work-board mod 가 이 파일을 읽어 /board 창에 보여 준다.

파일 위치는 git 루트의 .orch/board.json 이다. git 밖이면 ~/.orch/board.json 이다.
새 파일이 없으면 기존 .omc 보드를 쓴다. --file 로 위치를 바꿀 수 있다.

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
  대표 칸은 가장 최근의 작업 중 구현·후속 줄이다. 리뷰·검증 줄은 대표가 되지 않는다. 줄 필드는 docs/data-schema.md 를 따른다.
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
    step 과 mark 뒤에 decide 항목의 줄이 모두 끝났으면 그 항목을 done 으로 바꾼다. --undo 는 status 를 바꾸지 않는다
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

const MISSING_PROGRESS = (id: string) => `doing 항목에는 진행률이 필요하다: ${id}
  단계 줄을 적는다: --next '1. 구현' --next '2. 리뷰 반영' --next '3. 머지' (끝낸 단계는 앞에 ✓ 나 [x])
  단계로 나타낼 수 없으면 --progress 끝낸단계/전체단계 (예: --progress 2/5) 를 준다`

type Item = Record<string, unknown> & { id: string }
type Board = Record<string, unknown> & { items: Item[] }

class Refused extends Error {}

// 줄 규칙(hooks/line-rules.js)을 어기면 거절한다. set --detail, --next 는 스크립트의 통째 저장 경로라 검사하지 않는다
function refuseLine(text: string): void {
  const problem = lineProblem(text)
  if (problem) throw new Refused(problem)
}

// 글 한 줄을 Line 으로 바꾼다. 앞 표시가 없으면 같은 글의 옛 줄(old)에서 끝냄 표시를 이어받는다.
// 같은 글이 여럿이면 앞에서부터 하나씩 쓴다
function inheritLines(texts: string[], old: Line[] | undefined): Line[] {
  const pool = [...(old ?? [])]
  return texts.map((raw) => {
    const line = normalizeLine(raw)
    // 앞 표시가 있어도 같은 글의 옛 줄 하나를 쓴 것으로 치워, 뒤의 같은 글 줄이 그 옛 상태를 잇지 않게 한다
    const at = pool.findIndex((row) => row.text === line.text)
    const taken = at >= 0 ? pool.splice(at, 1)[0] : undefined
    if (!LEAD_MARK.test(raw) && taken) line.done = taken.done
    return line
  })
}

function normalizeItem(item: Item): void {
  // 옛 목표 상태는 내용을 보존해 진행 중으로 읽고 다음 쓰기 때 저장한다.
  if (item.status === 'goal') item.status = 'doing'
  for (const key of ['details', 'next']) {
    if (key in item) item[key] = normalizeLines(item[key])
  }
}

// 단계 줄이면 [번호, 끝냈는지] 를, 아니면 null 을 돌려준다.
function parseStep(line: unknown): [number, boolean] | null {
  const row = normalizeLine(line)
  const m = STEP.exec(row.text)
  return m ? [Number(m[2]), row.done] : null
}

function refuseStepNumber(number: number | undefined, max: number): void {
  if (number !== undefined && number - max > 10) {
    throw new Refused(`${number} 번으로 시작하는 글은 현재 최대 단계 번호 ${max} 보다 10 넘게 크다. 업무 번호라면 「업무 ${number} …」처럼 쓴다. 단계 글을 바꿀 때는 기존 단계 번호 뒤에 붙인다`)
  }
}

// 하위 항목에 단계가 있으면 그것을, 없으면 next 의 줄을 쓴다.
// [끝낸 단계, 전체 단계]. progress 가 N/M 이면 그 값을, 아니면 단계 줄을 센다. 없으면 null
function progressOf(item: Item): [number, number] | null {
  const m = PROGRESS.exec(String(item.progress || ''))
  if (m && Number(m[2]) > 0) return [Math.min(Number(m[1]), Number(m[2])), Number(m[2])]
  const steps = countedSteps(item)
  // PR 줄이 있으면 머지된 줄 수와 전체 줄 수를 더한다. 묶어 보이는 줄도 PR 수만큼 센다
  const [merged, rows] = rowsProgress(item)
  const total = steps.length + rows
  return total > 0 ? [steps.filter((step) => step[1]).length + merged, total] : null
}

// 진행률을 세는 단계 줄의 [번호, 끝냈는지]. PR 줄이 생긴 항목은 구현 이후 자동 단계 줄을 뺀다
function countedSteps(item: Item): [number, boolean][] {
  return stepSource(item)[1]
    .filter((line) => !hiddenStageLine(item, line.text, line.done))
    .map(parseStep)
    .filter((step): step is [number, boolean] => step !== null)
}

function openStepCount(item: Item): number {
  return countedSteps(item).filter((step) => !step[1]).length
}

// === PR 줄(머리 주석의 「PR 줄」) ===
const briefRow = (row: PrRow) => ({ id: row.id, number: row.number, name: row.name, prs: row.prs.map((pr) => pr.number) })

function parseTable(raw: string): TableRow[] {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Refused('--pr-rows 는 JSON 목록이다') }
  const ok = (row: unknown): row is TableRow => row !== null && typeof row === 'object' && Number.isInteger((row as TableRow).number) &&
    typeof (row as TableRow).name === 'string' && (row as TableRow).name.trim() !== '' &&
    Array.isArray((row as TableRow).requirements) && Array.isArray((row as TableRow).predecessors)
  if (!Array.isArray(value) || value.length === 0 || !value.every(ok)) throw new Refused('--pr-rows 는 { number, name, requirements, predecessors } 의 비지 않은 목록이다')
  if (new Set(value.map((row) => row.name.trim())).size !== value.length) throw new Refused('--pr-rows 의 이름이 중복됐다')
  return value
}

type RowLink = { number: number; pr: number; merged: boolean }

// 쓰기 전에 검사한다. 경로 같은 다른 칸은 줄에 남기지 않는다
function parseLinks(raw: string): RowLink[] {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Refused('--links 는 JSON 목록이다') }
  const ok = (link: unknown): link is RowLink => {
    if (link === null || typeof link !== 'object') return false
    const row = link as RowLink
    return Number.isInteger(row.number) && row.number >= 1 && Number.isInteger(row.pr) && row.pr >= 1 && typeof row.merged === 'boolean'
  }
  if (!Array.isArray(value) || !value.every(ok)) throw new Refused('--links 는 { number, pr, merged } 목록이다')
  return value.map((link) => ({ number: link.number, pr: link.pr, merged: link.merged }))
}

// 표에 있는 줄에만 PR 을 건다. 바뀌었으면 줄 상태와 항목 상태를 다시 맞추고 true
function applyLinks(item: Item, links: RowLink[]): boolean {
  const rows = prRowsOf(item)
  let changed = false
  for (const link of links) {
    const row = rows.find((one) => one.number === link.number)
    if (!row) continue
    if (addRowPr(row, '', link.pr)) changed = true
    const pr = row.prs.find((one) => samePr(one, '', link.pr))
    if (link.merged && pr && pr.merged !== true) {
      pr.merged = true
      changed = true
    }
  }
  if (!changed) return false
  settleRows(item)
  settleStatus(item)
  return true
}

// 표를 적용하고 항목 상태를 맞춘다. 줄이 모두 머지됐고 남은 단계가 없을 때만 done 이다
function applyDesign(item: Item, raw: string, commit: string, mergedPr?: MergedTablePr) {
  const table = parseTable(raw)
  if (mergedPr && (hasPrRows(item) || !table.some((row) => row.number === mergedPr.row))) {
    throw new Refused(`처음 만드는 PR 줄 ${mergedPr.row} 에만 설계 PR 을 걸 수 있다`)
  }
  const applied = applyTable(item, table, commit, mergedPr)
  settleStatus(item)
  return { 'pr-rows': { created: applied.created.map(briefRow), kept: applied.kept.map(briefRow), removed: applied.removed.map(briefRow), unassigned: applied.unassigned } }
}

// pr-row --detach, --move. 줄의 PR 을 떼거나 이 줄로 옮기고, 그 PR 을 맡은 worker 줄의 배정도 함께 옮긴다.
// 어느 줄에도 없던 PR 을 옮기면 항목의 merged-pr 에 있을 때 머지로 적는다
function fixRowPr(item: Item, id: string, row: PrRow, a: Args) {
  const repo = a.repo ?? ''
  const number = Number(a.detach ?? a.move)
  const owners = (rowIds: string[]) => workerRowsOf(item).filter((worker) => typeof worker['pr-row'] === 'string' && rowIds.includes(worker['pr-row'] as string) &&
    Number(String(worker.pr ?? '').replace(/\D/g, '')) === number)
  if (a.detach !== undefined) {
    const workers = owners([row.id])
    if (!detachRowPr(row, repo, number)) throw new Refused(`PR #${number} 는 이 줄에 걸려 있지 않다: ${id} ${rowLabel(row) || row.name}`)
    for (const worker of workers) setWorkerRow(worker, { via: 'release', lost: false })
    settleRows(item)
    settleStatus(item)
    return { 'pr-row': { ...briefRow(row), text: rowText(row), detached: number, status: item.status } }
  }
  const merged = mergedPrs(item).has(String(number))
  const fromIds = rowsOfPr(item, repo, number).filter((one) => one !== row).map((one) => one.id)
  const workers = owners(fromIds)
  const { from, changed } = moveRowPr(item, row, repo, number, merged)
  if (!changed) throw new Refused(`PR #${number} 는 이미 이 줄에만 걸려 있다: ${id} ${rowLabel(row) || row.name}`)
  for (const worker of workers) setWorkerRow(worker, { via: 'restore', rowId: row.id })
  settleRows(item)
  settleStatus(item)
  return { 'pr-row': { ...briefRow(row), text: rowText(row), moved: number, from: from.map(briefRow), status: item.status } }
}

function settleStatus(item: Item): void {
  if (!hasPrRows(item) || item.status === 'decide') return
  if (rowsItemDone(item, openStepCount(item))) { item.status = 'done'; delete item.worktree }
  else item.status = 'doing'
}

// 일반 줄에 PR 줄의 진행을 적었으면 PR 줄의 진행 문구로 적는 명령을 알린다(REQ9). 줄은 그대로 저장한다
function warnHandLine(item: Item, id: string, text: string): boolean {
  const row = handLineRow(item, text.replace(LEAD_MARK, ''))
  if (!row) return false
  const target = row.number === null ? `--row-id ${row.id}` : String(row.number)
  process.stderr.write(`${id} 의 일반 줄에 PR 줄(${[rowLabel(row), row.name].filter(Boolean).join(' ')})의 진행을 적었다. 진행은 PR 줄의 진행 문구에 적는다: orch board pr-row ${id} ${target} --progress "<문구>"\n`)
  return true
}

function mergedPrs(item: Item): Set<string> {
  return new Set(String(item['merged-pr'] ?? '').match(/\d+/g) ?? [])
}

// 머지한 PR 을 pr 칸에서 빼고 merged-pr 에 더한다
function movePrToMerged(item: Item, pr: string): void {
  const remaining = (String(item.pr ?? '').match(/\d+/g) ?? []).filter((number) => number !== pr)
  if (remaining.length) item.pr = prValue(remaining.join(', '))
  else delete item.pr
  item['merged-pr'] = prValue([...mergedPrs(item), pr].join(', '))
}

// Python 의 round 다. 딱 반인 값은 짝수 쪽으로 간다(12.5 → 12). Math.round 는 13 이라 옛 출력과 달라진다
function pyRound(value: number): number {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

function progressText(item: Item): string {
  const progress = progressOf(item)
  if (progress === null) return '진행률 없음'
  const [done, total] = progress
  return `${done}/${total} (${pyRound((done * 100) / total)}%)`
}

// details 다음 next 순서의 모든 줄. 번호 없는 참고 줄도 들고, mark 번호는 이 순서의 1부터다.
// text 가 비었거나 공백뿐인 줄은 뺀다. 창(register.js 의 decideCount)도 그 줄을 세지 않아 결정 필요 수와 mark 번호가 같은 줄을 가리킨다
// 줄 객체는 item 에 든 것 그대로라 done 을 바꾸면 항목이 바뀐다. main 이 normalizeItem 으로 목록을 Line[] 로 바꿔 둔다
function allLines(item: Item): Line[] {
  return ['details', 'next']
    .flatMap((key) => (Array.isArray(item[key]) ? (item[key] as Line[]) : []))
    .filter((line) => line.text.trim())
}

// list 와 steps 의 stderr 가 내는 줄 꼴. 「    3 ✓ 본문」 이나 「    3   본문」 이다
function lineText(number: number, line: Line): string {
  return `    ${number} ${line.done ? '✓' : ' '} ${line.text}\n`
}

// stepAt 을 바꿀지 정하는 값. normalizeItem 뒤에 부르므로 줄은 {text, done} 객체다
function stepKey(item: Item): string {
  return JSON.stringify([item.status ?? null, item.details ?? null, item.next ?? null])
}

// 줄이 하나 이상 있고 모두 끝난 decide 항목을 done 으로 바꾼다. 결정 필요 수에서 그 항목을 빼기 위해서다(ADR-015)
function closeDecided(item: Item): void {
  const lines = allLines(item)
  if (item.status === 'decide' && lines.length > 0 && lines.every((line) => line.done)) item.status = 'done'
}

// Python 의 str.ljust 처럼 글자 수로 채운다
function ljust(text: string, width: number): string {
  const length = [...text].length
  return length >= width ? text : text + ' '.repeat(width - length)
}

// datetime.now().astimezone().isoformat(timespec='seconds') 의 꼴(2026-10-24T15:00:00+09:00)
function localIso(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const offset = -now.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

// json.dumps(ensure_ascii=False) 의 꼴. 구분자가 `, ` 와 `: ` 다. steps 출력을 읽는 쪽과 바이트를 맞춘다.
// skills/orch/scripts/lib/py.ts 의 pyJson 과 결과를 맞춘다.
// 바꾸면 함께 고친다
function pyJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyJson).join(', ')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}: ${pyJson(item)}`)
      .join(', ')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

// 고유 접두로 줄인 긴 옵션을 온 이름으로 펼친다. `--` 뒤는 건드리지 않는다.
// skills/orch/scripts/lib/args.ts 의 expandArgs 에 문자열 옵션을 모두 join 으로 준 것과 같다. 복사한 까닭은 pyJson 과 같다.
// 바꾸면 함께 고친다. flags 는 값을 받지 않는 옵션이다
function expand(argv: string[], names: string[], flags: string[], exactOnly: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      out.push(...argv.slice(i))
      break
    }
    if (!token.startsWith('--') || token.length === 2) {
      out.push(token)
      continue
    }
    const eq = token.indexOf('=')
    const given = eq >= 0 ? token.slice(2, eq) : token.slice(2)
    const matches = names.includes(given) ? [given] : names.filter((name) => !exactOnly.includes(name) && name.startsWith(given))
    if (matches.length > 1) throw new Error(`--${given} 이 여러 옵션의 접두다: ${matches.map((name) => `--${name}`).join(', ')}`)
    const name = matches[0] ?? given
    // 값을 받는 옵션은 바로 뒤 인자를 값으로 붙인다. `--next '-x'` 처럼 - 로 시작하는 값도 받는다
    if (eq < 0 && !flags.includes(name) && names.includes(name) && i + 1 < argv.length) {
      out.push(`--${name}=${argv[++i]}`)
      continue
    }
    out.push(`--${name}${eq >= 0 ? token.slice(eq) : ''}`)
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

function parse(argv: string[]): Args | 'help' {
  const options = {
    dispatch: { type: 'string' },
    'keep-current': { type: 'string' },
    'keep-dispatch': { type: 'string' },
    clear: { type: 'boolean' },
    undo: { type: 'boolean' },
    exact: { type: 'boolean' },
    all: { type: 'boolean' },
    except: { type: 'string' },
    'if-rev': { type: 'string' },
    'create-only': { type: 'boolean' },
    event: { type: 'string' },
    title: { type: 'string' },
    owner: { type: 'string' },
    pr: { type: 'string' },
    worktree: { type: 'string' },
    branch: { type: 'string' },
    'merged-pr': { type: 'string' },
    task: { type: 'string' },
    'task-ref': { type: 'string' },
    fill: { type: 'boolean' },
    'if-task-ref': { type: 'string' },
    progress: { type: 'string' },
    stages: { type: 'string' },
    feature: { type: 'string' },
    'feature-repo': { type: 'string' },
    'request-from': { type: 'string' },
    'request-to': { type: 'string' },
    issue: { type: 'string' },
    claim: { type: 'string' },
    handoff: { type: 'string' },
    'if-handoff': { type: 'string' },
    'feature-steps': { type: 'string' },
    'todo-steps': { type: 'string' },
    'feature-stage': { type: 'string', multiple: true },
    done: { type: 'string' },
    add: { type: 'string' },
    final: { type: 'boolean' },
    report: { type: 'string' },
    'feature-report': { type: 'boolean' },
    status: { type: 'string' },
    priority: { type: 'string' },
    detail: { type: 'string', multiple: true },
    next: { type: 'string', multiple: true },
    file: { type: 'string' },
    auto: { type: 'string' },
    'auto-extend': { type: 'string' },
    run: { type: 'string' },
    expect: { type: 'string' },
    'pr-rows': { type: 'string' },
    design: { type: 'string' },
    links: { type: 'string' },
    'if-design': { type: 'string' },
    'if-pr-rev': { type: 'string' },
    facts: { type: 'string' },
    'pr-row': { type: 'string' },
    'row-pr': { type: 'string' },
    repo: { type: 'string' },
    'row-id': { type: 'string' },
    wait: { type: 'string' },
    assign: { type: 'string' },
    drop: { type: 'boolean' },
    detach: { type: 'string' },
    move: { type: 'string' },
  } as const
  // PR 줄 옵션은 온 이름으로만 받아 기존 줄임말(--w 는 --worktree, --d 는 여러 옵션)을 지킨다
  const ROW_OPTIONS = ['pr-rows', 'design', 'links', 'if-design', 'if-pr-rev', 'facts', 'pr-row', 'row-pr', 'repo', 'row-id', 'wait', 'assign', 'drop', 'detach', 'move']
  // feature-advance 옵션은 온 이름으로 받아 기존 줄임말(예: --s 는 --stages)을 지킨다.
  const args = expand(argv, [...Object.keys(options), 'help'], ['undo', 'exact', 'all', 'fill', 'help', 'clear', 'create-only', 'final', 'feature-report', 'drop'], ['done', 'add', 'status', 'final', 'report', 'feature-report', ...ROW_OPTIONS])
  // argparse 처럼 다른 인자가 틀려도 -h 나 --help(줄임 포함)가 `--` 앞에 있으면 도움말이 먼저다
  const end = args.indexOf('--')
  const head = end < 0 ? args : args.slice(0, end)
  if (head.includes('-h') || head.includes('--help')) return 'help'
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length === 0) throw new Error('cmd 가 필요하다')
  const limit = positionals[0] === 'undo' ? 2 : positionals[0] === 'step-mark' ? 5 : ['detail-edit', 'step-edit', 'get'].includes(positionals[0]) ? 4 : (['item', 'items', 'del-done', 'clear-done'].includes(positionals[0]) || (positionals[0] === 'del' && values.exact)) ? 2 : 3
  if (positionals.length > limit) throw new Error(`모르는 인자: ${positionals.slice(limit).join(' ')}`)
  const [cmd, id, status, text, condition] = positionals
  if (!COMMANDS.includes(cmd)) throw new Error(`cmd 는 ${COMMANDS.join(', ')} 중 하나다: ${cmd}`)
  if (values.priority !== undefined && cmd !== 'set') throw new Error('--priority 는 set 에만 쓴다')
  if ((values.fill !== undefined || values['if-task-ref'] !== undefined) && cmd !== 'set') throw new Error('--fill, --if-task-ref 는 set 에만 쓴다')
  if (values.fill && (values.task === '' || values['task-ref'] === '')) throw new Error('--fill 과 빈 업무 값은 함께 쓰지 않는다')
  if (cmd === 'worker-add' && values.stages !== undefined && !ROW_STAGES.test(values.stages)) throw new Error(`worker-add 의 --stages 는 merge=M 이나 pr=N,merge=M 꼴이다: ${values.stages}`)
  if (cmd === 'worker-link' && (!id || status !== undefined || !values.worktree?.trim() || !PR_LIST.test(values.pr ?? '') || (values.pr!.match(/\d+/g) ?? []).length !== 1)) throw new Error('worker-link 에는 id, --worktree, PR 번호 하나(--pr)가 필요하다')
  if (cmd === 'worker-set' && (!id || status !== undefined || !values.worktree?.trim())) throw new Error('worker-set 에는 id 와 --worktree 가 필요하다')
  if (values.dispatch !== undefined && !['worker-add', 'worker-end'].includes(cmd)) throw new Error('--dispatch 는 worker-add, worker-end 에만 쓴다')
  if ((values['keep-current'] !== undefined || values['keep-dispatch'] !== undefined) && cmd !== 'worker-add') throw new Error('--keep-current, --keep-dispatch 는 worker-add 에만 쓴다')
  if (values.clear !== undefined && !['worker-end', 'step-check'].includes(cmd)) throw new Error('--clear 는 worker-end, step-check 에만 쓴다')
  if ((values.run !== undefined || values.expect !== undefined) && cmd !== 'step-check') throw new Error('--run, --expect 는 step-check 에만 쓴다')
  if (cmd === 'step-check' && (!id || !/^[1-9]\d*$/.test(status ?? '') || (values.clear
    ? [values.run, values.expect, values.pr].some((value) => value !== undefined)
    : !values.run?.trim() || !values.expect || !/^#?[1-9]\d*$/.test(values.pr ?? '')))) {
    throw new Error('step-check 에는 id, 단계 번호와 --run, --expect, --pr(PR 번호 하나)가 필요하다. 떼려면 --clear 만 준다')
  }
  if (cmd === 'worker-add' && (!id || !ROLES.includes(status ?? '') || !values.worktree?.trim() || (values['keep-current'] !== undefined && !ROLES.includes(values['keep-current'])))) throw new Error('worker-add 에는 id, 역할(impl|follow|review|verify), --worktree 가 필요하다')
  if (cmd === 'worker-end' && (!id || !['done', 'lost'].includes(status ?? '') || (values.dispatch !== undefined) === (values.worktree !== undefined) || !(values.dispatch ?? values.worktree)?.trim())) throw new Error('worker-end 에는 id, done|lost 와 --dispatch 또는 --worktree 하나가 필요하다')
  if (values.all && (!['del-done', 'clear-done'].includes(cmd) || id !== undefined)) throw new Error('--all 은 del-done, clear-done 에만 id 없이 쓴다')
  if (['del-done', 'clear-done'].includes(cmd) && id === undefined && !values.all) throw new Error(`${cmd} 에는 id 또는 --all 이 필요하다`)
  if (values.except !== undefined && (cmd !== 'clear-done' || !values.all)) throw new Error('--except 는 clear-done --all 에만 쓴다')
  if (values.exact !== undefined && !['set', 'step', 'del'].includes(cmd)) throw new Error('--exact 는 set, step, del 에만 쓴다')
  if (values['create-only'] && (cmd !== 'set' || values.exact || values['if-rev'] !== undefined)) throw new Error('--create-only 는 --exact, --if-rev 없이 set 에만 쓴다')
  const numbered = /^[1-9]\d*(?:,[1-9]\d*)*$/
  if (values['todo-steps'] !== undefined && (cmd !== 'worker-add' || !/^[1-9]\d*=[1-9]\d*(?:,[1-9]\d*=[1-9]\d*)*$/.test(values['todo-steps']))) throw new Error('--todo-steps 는 worker-add 에 「할 일 번호=단계 번호」 목록(1=3,2=4)을 받는다')
  if (values['feature-steps'] !== undefined && (cmd !== 'worker-add' || !numbered.test(values['feature-steps']))) throw new Error('--feature-steps 는 worker-add 에 단계 번호 목록을 받는다')
  if (values['feature-stage'] && (cmd !== 'worker-add' || !['impl', 'follow'].includes(status) || values['feature-steps'] !== undefined || values['feature-stage'].some((line) => !line.startsWith('기능 ')))) throw new Error('--feature-stage 는 worker-add 에 기능 단계 글을 받는다')
  if (values['feature-report'] && !values['feature-stage']) throw new Error('--feature-report 는 worker-add --feature-stage 와 함께 쓴다')
  if (cmd === 'feature-advance' && (!id || status !== undefined ||
      (values.report === undefined ? !/^[1-9]\d*$/.test(values.pr ?? '') : !values.report.trim() || values.pr !== undefined || values.feature !== undefined) ||
      !['doing', 'done'].includes(values.status ?? '') || !values['if-rev'] || values.done === undefined ||
      (values.done !== '' && !numbered.test(values.done)) || (values.add !== undefined && (values.status !== 'doing' || !values.add.startsWith('[ask] 기능 '))) ||
      Boolean(values.feature) !== Boolean(values['feature-repo']) || (values.final && values.add !== undefined))) throw new Error('feature-advance 에는 id, --pr, --done, --status, --if-rev 가 필요하다')
  if ((values['pr-rows'] !== undefined) !== (values.design !== undefined) || (values['pr-rows'] !== undefined && !['feature-advance', 'pr-rows-apply'].includes(cmd)) ||
      (values['pr-rows'] !== undefined && values.add !== undefined) || (values.design !== undefined && !values.design.trim())) throw new Error('--pr-rows 와 --design 은 feature-advance(--add 없이)와 pr-rows-apply 에 함께 준다')
  if (cmd === 'pr-rows-apply' && (!id || status !== undefined || values['pr-rows'] === undefined || (values.pr !== undefined && !/^[1-9]\d*$/.test(values.pr)))) throw new Error('pr-rows-apply 에는 id, --pr-rows, --design 이 필요하다')
  if (values['if-design'] !== undefined && cmd !== 'pr-rows-apply') throw new Error('--if-design 은 pr-rows-apply 에만 쓴다')
  if (values.links !== undefined && cmd !== 'pr-rows-apply') throw new Error('--links 는 pr-rows-apply 에만 쓴다')
  if (values['if-pr-rev'] !== undefined && !['feature-advance', 'pr-row-merge'].includes(cmd)) throw new Error('--if-pr-rev 는 feature-advance, pr-row-merge 에만 쓴다')
  if (cmd === 'pr-row-merge' && (!id || status !== undefined || !/^[1-9]\d*$/.test(values.pr ?? ''))) throw new Error('pr-row-merge 에는 id 와 PR 번호 하나(--pr)가 필요하다')
  if (cmd === 'pr-row-sync' && (!id || status !== undefined || values.facts === undefined)) throw new Error('pr-row-sync 에는 id 와 --facts 가 필요하다')
  if (values.facts !== undefined && cmd !== 'pr-row-sync') throw new Error('--facts 는 pr-row-sync 에만 쓴다')
  if (cmd === 'pr-row' && (!id || (status === undefined) === (values['row-id'] === undefined) || (status !== undefined && !/^[1-9]\d*$/.test(status)) ||
      [values.progress, values.wait, values.assign, values.drop, values.detach, values.move].every((value) => value === undefined))) throw new Error('pr-row 에는 id, 줄 번호(표에서 빠진 줄은 --row-id)와 --progress, --wait, --assign, --drop, --detach, --move 가운데 하나가 필요하다')
  if ((values.detach !== undefined || values.move !== undefined) && (cmd !== 'pr-row' || (values.detach !== undefined && values.move !== undefined) || !/^#?[1-9]\d*$/.test(values.detach ?? values.move ?? '') ||
      [values.progress, values.wait, values.assign, values.drop].some((value) => value !== undefined))) throw new Error('--detach, --move 는 pr-row 에 PR 번호 하나를 주고 다른 고침 옵션과 함께 쓰지 않는다')
  if (values.drop && (cmd !== 'pr-row' || values['row-id'] === undefined || [values.progress, values.wait, values.assign].some((value) => value !== undefined))) throw new Error('--drop 은 pr-row 에 --row-id 와만 쓴다')
  if ([values['row-id'], values.wait, values.assign].some((value) => value !== undefined) && cmd !== 'pr-row') throw new Error('--row-id, --wait, --assign 은 pr-row 에만 쓴다')
  if (values['row-pr'] !== undefined && (cmd !== 'worker-add' || !/^[1-9]\d*$/.test(values['row-pr']))) throw new Error('--row-pr 은 worker-add 에 번호 하나를 준다')
  const designPr = cmd === 'feature-advance' && values['pr-rows'] !== undefined && values.pr !== undefined
  if (values['pr-row'] !== undefined && (!/^[1-9]\d*$/.test(values['pr-row']) || (cmd !== 'worker-add' && !(designPr && values.repo?.trim())))) {
    throw new Error('--pr-row 는 worker-add 나 새 PR 줄과 --repo 를 주는 feature-advance 에 번호 하나를 준다')
  }
  if (values.repo !== undefined && !['worker-add', 'worker-link', 'pr-row-merge', 'pr-row'].includes(cmd) && !(designPr && values['pr-row'] !== undefined)) throw new Error('--repo 는 PR 줄에 저장소를 연결하는 명령에만 쓴다')
  if (cmd !== 'feature-advance' && [values.done, values.add, values.status, values.final, values.report].some((value) => value !== undefined)) throw new Error('--done, --add, --status, --final, --report 는 feature-advance 에만 쓴다')
  const autoValue = values.auto ?? values['auto-extend']
  if (values.auto !== undefined && values['auto-extend'] !== undefined) throw new Error('--auto 와 --auto-extend 는 함께 쓰지 않는다')
  if (autoValue !== undefined && (!AUTO_FLAG.test(autoValue) || ['undo', 'del', 'del-done', 'clear-done', 'list', 'steps', 'view', 'get', 'item', 'items'].includes(cmd))) throw new Error('--auto, --auto-extend 는 쓰기 명령에 <merge|link|check>:<PR> 로 준다')
  if (cmd === 'undo' && !id) throw new Error('undo 에는 id 가 필요하다')
  if (values['if-handoff'] !== undefined && (cmd !== 'del' || values.exact)) throw new Error('--if-handoff 는 del 에만 쓴다')
  if (values['if-rev'] !== undefined && !['set', 'feature-advance'].includes(cmd)) throw new Error('--if-rev 는 set, feature-advance 에만 쓴다')
  if (values.event !== undefined && !['step-edit', 'step-add'].includes(cmd)) throw new Error('--event 는 step-edit, step-add 에만 쓴다')
  if (cmd === 'get') {
    if (!GET_FIELDS.includes(status as typeof GET_FIELDS[number])) throw new Error(`get 의 칸은 ${GET_FIELDS.join(', ')} 중 하나다: ${status ?? ''}`)
    if (status === 'step' ? !/^\d+$/.test(text ?? '') : text !== undefined) throw new Error('get step 에는 단계 번호가 필요하고 다른 칸에는 번호를 주지 않는다')
  }
  if (cmd === 'step-mark') {
    if (!/^\d+$/.test(status ?? '')) throw new Error('step-mark 에는 단계 번호가 필요하다: board.ts step-mark <id> <번호> <auto|ask|wait|plain> [<조건>]')
    if (!MARKS.includes(text)) throw new Error(`step-mark 의 표시는 ${MARKS.join(', ')} 중 하나다: ${text ?? ''}`)
    if (condition !== undefined && text !== 'wait') throw new Error('조건은 wait 에만 줄 수 있다')
  }
  const fields: Args['fields'] = {}
  for (const key of FIELDS) if (values[key] !== undefined) fields[key] = values[key]
  const auto = autoValue === undefined ? undefined : { kind: AUTO_FLAG.exec(autoValue)![1], pr: AUTO_FLAG.exec(autoValue)![2], extend: values['auto-extend'] !== undefined }
  return { auto, cmd, id, status: values.status ?? status, text, featureSteps: values['feature-steps'], todoSteps: values['todo-steps'], featureStages: values['feature-stage'], advanceDone: values.done, advanceAdd: values.add, advanceFinal: values.final, report: values.report, featureReport: values['feature-report'], dispatch: values.dispatch, keepCurrent: values['keep-current'], keepDispatch: values['keep-dispatch'], clear: values.clear, run: values.run, expect: values.expect, fill: values.fill, ifTaskRef: values['if-task-ref'], undo: values.undo ?? false, exact: values.exact ?? false, all: values.all ?? false, except: values.except?.split(',').map((one) => one.trim()).filter(Boolean), ifRev: values['if-rev'], ifHandoff: values['if-handoff'], createOnly: values['create-only'], event: values.event, condition, fields, priority: values.priority, detail: values.detail, next: values.next, file: values.file,
    prRows: values['pr-rows'], design: values.design, links: values.links, ifDesign: values['if-design'], ifPrRev: values['if-pr-rev'], facts: values.facts, prRow: values['pr-row'], rowPr: values['row-pr'], repo: values.repo, rowId: values['row-id'], wait: values.wait, assign: values.assign, drop: values.drop === true,
    detach: values.detach?.replace('#', ''), move: values.move?.replace('#', '') }
}

// pr 칸과 merged-pr 칸의 저장 값. PR 번호 하나면 숫자, 여럿이면 「492, 495」 문자열이다. PR 번호만 든 값이 아니면 그대로 둔다
function prValue(value: string): string | number {
  if (!PR_LIST.test(value)) return value
  const numbers = value.match(/\d+/g) as string[]
  return numbers.length === 1 ? Number(numbers[0]) : numbers.join(', ')
}

// === 라 문자열 id 만 맞는다
function find(board: Board, id: string): Item | undefined {
  return board.items.find((item) => item.id === id)
}

function linesOf(item: Item) {
  const [source] = stepSource(item)
  const checks = checksOf(item)
  return ['details', 'next'].flatMap((key) => ((item[key] ?? []) as Line[])
    .filter((line) => line.text.trim())
    .map((line) => {
      const number = key === source ? parseStep(line)?.[0] ?? null : null
      const check = number === null ? undefined : checks.find((one) => one.step === number)
      return { number, done: line.done, text: line.text, in: key, ...(check ? { check } : {}) }
    }))
}

// === 배포 뒤 확인(머리 주석의 「배포 뒤 확인」) ===
// body 는 붙일 때의 단계 글에서 번호를 뺀 것이다. 루프가 끝내기 직전에 같은 단계인지 본다. clear-done 이 번호를 다시 매겨도 그대로다
type StepCheck = { step: number; run: string; expect: string; pr: string; attachedAt: string; body: string }

function checksOf(item: Item): StepCheck[] {
  if (!Array.isArray(item.checks)) return []
  return item.checks.filter((one): one is StepCheck => one !== null && typeof one === 'object' &&
    Number.isInteger((one as StepCheck).step) && typeof (one as StepCheck).run === 'string' && typeof (one as StepCheck).expect === 'string')
}

function setChecks(item: Item, checks: StepCheck[]): void {
  if (checks.length) item.checks = [...checks].sort((a, b) => a.step - b.step)
  else delete item.checks
}

// list 의 단계 줄 끝 표시
function checkMark(check: StepCheck): string {
  return `  [확인: ${check.run} → ${check.expect}]`
}
function itemObject(item: Item) {
  const result: Record<string, unknown> = {}
  for (const key of ['id', 'title', 'status', 'owner', 'pr', 'merged-pr', 'branch', 'worktree', 'task', 'task-ref', 'stages', 'feature', 'feature-repo', 'request-from', 'request-to', 'issue', 'claim', 'handoff', 'feature-final-pr', 'feature-final-report', 'createdAt', 'stepAt', 'workers', 'checks']) {
    if (key in item) result[key] = item[key]
  }
  if (isBoardPriority(item.priority)) result.priority = item.priority
  return { ...result, progress: progressOf(item), lines: linesOf(item), ...rowFields(item) }
}
// PR 줄이 있는 항목의 줄, 적용한 설계 커밋, 지문
function rowFields(item: Item) {
  return hasPrRows(item) ? { 'pr-rows': prRowsOf(item), 'pr-rows-design': item['pr-rows-design'] ?? null, 'pr-rev': prRowsRev(item) } : {}
}
function itemView(item: Item, was: unknown, number?: number) {
  return {
    id: item.id, status: typeof item.status === 'string' ? item.status : null,
    was: typeof was === 'string' ? was : null, progress: progressOf(item), rev: linesRev(item),
    ...(isBoardPriority(item.priority) ? { priority: item.priority } : {}),
    ...(number === undefined ? {} : { number }), lines: linesOf(item), ...rowFields(item),
  }
}

function findStep(item: Item, id: string, number: number): { source: string; lines: Line[]; index: number } {
  const [source, lines] = stepSource(item)
  const numbers = lines.flatMap((line) => { const step = parseStep(line); return step ? [step[0]] : [] })
  const indices = lines.flatMap((line, index) => parseStep(line)?.[0] === number ? [index] : [])
  if (!indices.length || source === null) throw new Refused(`${number} 번 단계가 없다. 있는 번호: ${numbers.join(' ') || '없음'}`)
  if (indices.length > 1) throw new Refused(`${number} 번 단계 줄이 둘 이상이다: ${id}`)
  return { source, lines, index: indices[0] }
}

// stages 칸(「pr=1,merge=2」)이 가리키는 단계 번호들. 칸 값이 규칙 밖이면 비어 있다
// worker 줄의 stages(후속 묶음의 PR·머지 단계)도 같은 사건 단계라 합친다. orch 의 eventNumbers 와 같은 규칙이다
function stageNumbers(item: Item): number[] {
  const values = [item.stages, ...(Array.isArray(item.workers) ? item.workers.map((row) => (row !== null && typeof row === 'object' ? (row as Record<string, unknown>).stages : undefined)) : [])]
  return values.flatMap((value) => (typeof value === 'string' && STAGES.test(value) ? (value.match(/=(\d+)/g) ?? []).map((part) => Number(part.slice(1))) : []))
}

// 진행률을 세는 쪽의 단계 줄 수
function stepCount(item: Item): number {
  return stepSource(item)[1].filter((line) => parseStep(line) !== null).length
}

// progress 의 전체 값(N/M 의 M)보다 단계 줄이 많으면 progress 를 지워 단계 줄로 세게 한다. 지웠으면 true
function dropStaleProgress(item: Item, id: string): boolean {
  const m = PROGRESS.exec(String(item.progress || ''))
  const count = stepCount(item)
  if (!m || Number(m[2]) <= 0 || count <= Number(m[2])) return false
  process.stderr.write(`${id} 의 단계 줄이 ${count}개로 progress 의 전체 값 ${m[2]} 보다 많아 progress ${m[0].trim()} 를 지우고 단계 줄로 센다\n`)
  delete item.progress
  return true
}

// stages 가 가리키는 단계 번호 → 줄 글. 글이 바뀌었는지 비교하려고 쓴다
function stageTexts(item: Item): Map<number, string> {
  const wanted = new Set(stageNumbers(item))
  const found = new Map<number, string>()
  for (const line of stepSource(item)[1]) {
    const step = parseStep(line)
    if (step && wanted.has(step[0]) && !found.has(step[0])) found.set(step[0], line.text)
  }
  return found
}

function warnStageTextChanged(item: Item, id: string, before: Map<number, string>): void {
  const after = stageTexts(item)
  for (const [number, text] of before) {
    if (after.get(number) !== text) {
      process.stderr.write(`${id} 의 ${number} 번 줄은 stages 가 가리키는 사건 단계인데 글이 바뀌었다. orch 는 이 번호로 단계를 끝내므로 글을 바꿔도 stages 의 번호가 맞는지 확인한다\n`)
    }
  }
}

// 글에 PR 번호(#N)와 머지·배포·릴리스 낱말이 있는데 사건을 정하지 않았으면 자동으로 끝나지 않는다고 알린다
// 「나머지」 처럼 다른 낱말의 일부는 빼고, 「재배포」 와 조사·활용형은 받는다
const MERGE_WORDS = /(?<![가-힣])(?:재)?(?:머지|배포|릴리[스즈])|(?<![A-Za-z])(?:merge|deploy|release)/i
function warnMissingEvent(item: Item, id: string, number: number, text: string): void {
  if (parseEventTag(text) || stageTag(text) || stageNumbers(item).includes(number)) return
  const body = text.replace(/\((?:스펙|계획|앞 사건)\s*:[^()]*\)/g, '')
  const pr = /#([1-9]\d*)(?!\d)/.exec(body)
  if (!pr || !MERGE_WORDS.test(body)) return
  process.stderr.write(`${id} 의 ${number} 번 단계 글에 #${pr[1]} 와 머지·배포·릴리스 낱말이 있지만 --event 가 없어 PR 이 머지돼도 자동으로 끝나지 않는다. 자동으로 끝내려면 --event "${pr[1]} merge" 처럼 사건을 준다(사건은 pr, merge, deploy, release)\n`)
}

type ClearResult = { id: unknown; removed: number; progress: [number, number] | null; renumbered: { from: number; to: number; was: string; now: string }[] }
const NOTHING_DONE = '끝난 단계가 없다'

// 끝난 단계를 지울 수 있는 항목인가. 명시 progress 가 있으면 그 값으로, 없으면 단계 줄로 본다
function clearable(item: Item): boolean {
  const progress = progressOf(item)
  return progress !== null && progress[0] > 0 && progress[0] < progress[1]
}

// 「pr=1,merge=2」 의 번호를 새 번호로 바꾼다. 지운 단계를 가리키던 짝은 뺀다. 남은 짝이 없으면 null
function remapStages(value: unknown, numbers: Map<number, number>): string | null {
  if (typeof value !== 'string' || !STAGES.test(value)) return null
  const pairs = value.split(',').flatMap((part) => {
    const [kind, number] = part.trim().split('=')
    const to = numbers.get(Number(number))
    return to === undefined ? [] : [`${kind}=${to}`]
  })
  return pairs.length ? pairs.join(',') : null
}

// 항목 하나의 끝난 단계를 지우고 남은 단계를 1번부터 다시 매긴다. 건너뛰면 그 이유를 돌려준다
function clearDone(item: Item): ClearResult | string {
  if (item.status === 'done') return 'done 항목이다. 항목을 지우려면 del 을 쓴다'
  if (hasPrRows(item)) return 'PR 줄이 있는 항목은 끝난 단계를 지우지 않는다'
  const progress = progressOf(item)
  if (progress === null || progress[0] === 0) return NOTHING_DONE
  if (progress[0] >= progress[1]) return '모든 단계가 끝난 항목이라 끝난 항목 표시를 그대로 둔다. 항목을 지우려면 del 을 쓴다'
  const [source, lines] = stepSource(item)
  const steps = lines.flatMap((line) => { const step = parseStep(line); return step ? [step] : [] })
  if (new Set(steps.map((step) => step[0])).size !== steps.length) return '같은 번호 단계가 둘 이상이라 새 번호를 정하지 못한다'
  const numbers = new Map<number, number>()
  const renumbered: ClearResult['renumbered'] = []
  let removed = 0
  if (source !== null) {
    const kept: Line[] = []
    for (const line of lines) {
      const step = parseStep(line)
      if (step && line.done) { removed++; continue }
      if (step) {
        const to = numbers.size + 1
        numbers.set(step[0], to)
        const now = line.text.replace(/^(\s*)\d+/, `$1${to}`)
        if (now !== line.text) renumbered.push({ from: step[0], to, was: line.text, now })
        kept.push({ text: now, done: false })
      } else kept.push(line)
    }
    item[source] = kept
    if ('checks' in item) setChecks(item, checksOf(item).flatMap((one) => { const to = numbers.get(one.step); return to === undefined ? [] : [{ ...one, step: to }] }))
    if ('stages' in item) {
      const stages = remapStages(item.stages, numbers)
      if (stages === null) delete item.stages
      else item.stages = stages
    }
    for (const row of Array.isArray(item.workers) ? item.workers as Record<string, unknown>[] : []) {
      if (row === null || typeof row !== 'object') continue
      if (typeof row['feature-steps'] === 'string') {
        const kept = row['feature-steps'].split(',').flatMap((number) => numbers.get(Number(number)) ?? [])
        if (kept.length > 0) row['feature-steps'] = kept.join(',')
        else delete row['feature-steps']
      }
      if (typeof row['todo-steps'] === 'string') {
        const kept = row['todo-steps'].split(',').flatMap((pair) => {
          const [todo, step] = pair.split('=').map(Number)
          const to = numbers.get(step)
          return to === undefined ? [] : [`${todo}=${to}`]
        })
        if (kept.length > 0) row['todo-steps'] = kept.join(',')
        else delete row['todo-steps']
      }
      if (!('stages' in row)) continue
      const stages = remapStages(row.stages, numbers)
      // 후속 줄의 stages 는 merge 단계가 있어야 자기 PR 의 머지를 끝낸다. merge 가 빠지면 줄 stages 를 지운다
      if (stages === null || !/merge=/.test(stages)) delete row.stages
      else row.stages = stages
    }
  }
  const explicit = PROGRESS.exec(String(item.progress || ''))
  if (explicit && Number(explicit[2]) > 0) {
    const left = progress[1] - progress[0]
    item.progress = `0/${left}`
    // 명시 진행률이 앞서므로 지운 수도 그 값의 끝낸 수로 알린다
    removed = progress[0]
  }
  return { id: item.id, removed, progress: progressOf(item), renumbered }
}

// === 자동 반영 기록(머리 주석의 「자동 반영 기록」) ===
// 메모리에서는 줄과 칸을 한 평면의 열쇠로 다룬다. line:<번호>, rest, 칸 이름, feature-report@<워크트리>
type Snap = Record<string, unknown>
type Nested = { lines: Record<string, unknown>; fields: Record<string, unknown> }
type AutoRecord = { kind: string; pr: string; at: string; before: Nested; after: Nested }

function workerRowsOf(item: Item): Record<string, unknown>[] {
  return (Array.isArray(item.workers) ? item.workers : []).filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object')
}

// 줄은 단계 번호로 열쇠를 삼고 원래 칸(in: details|next)을 함께 남긴다. 단계 줄이 아닌 줄은 칸마다 rest:<칸> 한 덩어리로 자리(at)와 함께 남긴다
function snapshot(item: Item): Snap {
  const snap: Snap = {}
  const [source] = stepSource(item)
  for (const key of ['details', 'next']) {
    const rest: { text: string; done: boolean; at: number }[] = []
    normalizeLines(item[key] || []).forEach((line, at) => {
      const step = key === source ? parseStep(line) : null
      if (!step) rest.push({ text: line.text, done: line.done, at })
      else if (!(`line:${step[0]}` in snap)) snap[`line:${step[0]}`] = { text: line.text, done: line.done, in: key }
    })
    snap[`rest:${key}`] = rest
  }
  for (const key of AUTO_FIELDS) snap[key] = item[key] ?? null
  for (const row of workerRowsOf(item)) {
    if (typeof row.worktree !== 'string') continue
    snap[`feature-report@${row.worktree}`] = row['feature-report'] ?? null
    snap[`pr-row@${row.worktree}`] = row['pr-row'] ?? null
  }
  // PR 줄은 고정 값만 본다. 자동 상태는 되돌린 뒤 다시 계산하므로 틱마다 바뀌어도 되돌리기를 막지 않는다
  const rows = prRowsOf(item)
  snap['pr-rows-order'] = rows.length ? rows.map((row) => row.id) : null
  for (const row of rows) snap[`pr-row:${row.id}`] = rowCore(row)
  return snap
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function nested(flat: Snap): Nested {
  const out: Nested = { lines: {}, fields: {} }
  for (const [key, value] of Object.entries(flat)) {
    if (key.startsWith('line:')) out.lines[key.slice(5)] = value
    else if (key.startsWith('rest:')) out.lines[key] = value
    else out.fields[key] = value
  }
  return out
}

function flat(value: unknown): Snap {
  const out: Snap = {}
  const record = (value ?? {}) as Partial<Nested>
  for (const [key, line] of Object.entries(record.lines ?? {})) out[key.startsWith('rest:') ? key : `line:${key}`] = line
  for (const [key, field] of Object.entries(record.fields ?? {})) out[key] = field
  return out
}

function autoRecord(item: Item): AutoRecord | null {
  const value = item['auto-undo']
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as AutoRecord : null
}

function undonePrs(item: Item): string[] {
  return Array.isArray(item['auto-undone']) ? item['auto-undone'].map(String) : String(item['auto-undone'] ?? '').match(/\d+/g) ?? []
}

// 명령 직전 값(pre)과 지금 값을 비교해 기록을 만들거나 늘린다
function recordAuto(item: Item, pre: Snap, flag: NonNullable<Args['auto']>, now: Date): void {
  const post = snapshot(item)
  const changed = [...new Set([...Object.keys(pre), ...Object.keys(post)])].filter((key) => !sameValue(pre[key], post[key]))
  const old = autoRecord(item)
  const matches = old !== null && old.kind === flag.kind && String(old.pr) === flag.pr
  let before = matches ? flat(old.before) : {}
  let after = matches ? flat(old.after) : {}
  if (flag.extend) {
    if (!matches || !changed.length || now.getTime() - Date.parse(old.at) > AUTO_EXTEND_MS) return
    if (!Object.keys(after).every((key) => sameValue(pre[key], after[key]))) return
  } else if (!changed.length) return
  if (!matches) { before = {}; after = {} }
  for (const key of changed) {
    if (!(key in before)) before[key] = pre[key] ?? null
    after[key] = post[key] ?? null
  }
  for (const key of Object.keys(after)) if (sameValue(before[key], after[key])) { delete before[key]; delete after[key] }
  // 바꾼 값이 모두 원래대로 돌아왔으면 되돌릴 것이 없어 기록을 지운다
  if (!Object.keys(after).length) { if (matches) delete item['auto-undo']; return }
  item['auto-undo'] = { kind: flag.kind, pr: flag.pr, at: matches ? old.at : localIso(now), before: nested(before), after: nested(after) }
}

function autoLabel(key: string): string {
  return key.startsWith('line:') ? `${key.slice(5)} 번 줄` : key.startsWith('rest:') ? `${key.slice(5)} 의 단계가 아닌 줄` : `${key} 칸`
}

// 기록의 before 로 줄과 칸을 돌린다
function restoreAuto(item: Item, before: Snap): void {
  for (const [key, value] of Object.entries(before)) {
    if (AUTO_FIELDS.includes(key)) {
      if (value === null) delete item[key]
      else item[key] = value
    } else if (key.startsWith('feature-report@')) {
      const row = workerRowsOf(item).find((one) => one.worktree === key.slice('feature-report@'.length))
      if (row && value === null) delete row['feature-report']
      else if (row) row['feature-report'] = value
    } else if (key.startsWith('pr-row@')) {
      const row = workerRowsOf(item).find((one) => one.worktree === key.slice('pr-row@'.length))
      if (row) setWorkerRow(row, { via: 'restore', rowId: value === null ? null : String(value) })
    }
  }
  restoreRows(item, before)
  const lineKeys = Object.keys(before).filter((key) => key.startsWith('line:'))
  const restKeys = Object.keys(before).filter((key) => key.startsWith('rest:'))
  if (!lineKeys.length && !restKeys.length) return
  const lists: Record<string, Line[]> = { details: normalizeLines(item.details || []), next: normalizeLines(item.next || []) }
  const [source] = stepSource(item)
  for (const key of lineKeys) {
    const number = Number(key.slice(5))
    const value = before[key] as (Line & { in?: string }) | null
    const at = source ? lists[source].findIndex((line) => parseStep(line)?.[0] === number) : -1
    if (at >= 0) lists[source!].splice(at, 1)
    if (value === null) continue
    // 원래 칸으로 돌린다. 같은 칸에 있었으면 그 자리에, 아니면 끝에 넣는다
    const home = value.in === 'next' || value.in === 'details' ? value.in : source ?? 'details'
    const line = { text: value.text, done: value.done }
    if (at >= 0 && home === source) lists[home].splice(at, 0, line)
    else lists[home].push(line)
  }
  const [restored] = stepSource(lists)
  for (const key of restKeys) {
    const name = key.slice(5)
    if (!(name in lists)) continue
    const kept = lists[name].filter((line) => name === restored && parseStep(line) !== null)
    for (const line of [...(before[key] as { text: string; done: boolean; at: number }[])].sort((a, b) => a.at - b.at)) {
      kept.splice(Math.min(line.at, kept.length), 0, { text: line.text, done: line.done })
    }
    lists[name] = kept
  }
  for (const name of ['details', 'next']) {
    if (lists[name].length) item[name] = lists[name]
    else delete item[name]
  }
}

// 기록의 before 로 PR 줄을 돌린다. 줄마다 고정 값을 돌리고 순서를 맞춘 뒤 자동 상태를 다시 계산한다
function restoreRows(item: Item, before: Snap): void {
  const keys = Object.keys(before).filter((key) => key.startsWith('pr-row:'))
  if (!keys.length && !('pr-rows-order' in before)) return
  const current = new Map(prRowsOf(item).map((row) => [row.id, row]))
  for (const key of keys) {
    const id = key.slice('pr-row:'.length)
    const value = before[key] as ReturnType<typeof rowCore> | null
    if (value === null) { current.delete(id); continue }
    const row: PrRow = { ...(current.get(id) ?? { status: '' }), id, number: value.number as number | null, name: String(value.name),
      requirements: value.requirements as string[], after: value.after as string[],
      prs: (value.prs as { repo: string; number: number; merged: boolean }[]).map((pr) => ({ repo: pr.repo, number: pr.number, ...(pr.merged ? { merged: true } : {}) })) }
    if (value.was === null) delete row.was
    else row.was = value.was as number
    if (value.progress === null) delete row.progress
    else row.progress = value.progress as PrRow['progress']
    if (value['wait-note'] === null) delete row['wait-note']
    else row['wait-note'] = String(value['wait-note'])
    current.set(id, row)
  }
  const order = 'pr-rows-order' in before ? (before['pr-rows-order'] as string[] | null) ?? [] : [...current.keys()]
  const rows = [...order.flatMap((id) => current.get(id) ?? []), ...[...current.values()].filter((row) => !order.includes(row.id))]
  if (rows.length) item['pr-rows'] = rows
  else delete item['pr-rows']
  // 반영 뒤 지워지는 줄에 배정된 워커가 있으면 배정을 풀고 표시를 남긴다. 없는 줄을 가리키는 배정이 남으면 그 워커의 PR 을 줄에 걸지 못한다
  const left = new Set(rows.map((row) => row.id))
  for (const worker of workerRowsOf(item)) {
    if (typeof worker['pr-row'] !== 'string' || left.has(worker['pr-row'])) continue
    setWorkerRow(worker, { via: 'release', lost: true })
  }
  settleRows(item)
}

type View = ReturnType<typeof itemView>
// 읽기는 false, 기존 쓰기는 true, 결과를 내는 쓰기는 잠금 안에서 만든 항목 값이다.
function apply(a: Args, board: Board): boolean | View | { 'pr-rows': unknown } | { 'pr-row': unknown } | { 'pr-row-unpicked': string } | { deleted: unknown[] } | { undone: { id: string; kind: string; pr: string } } | { check: Record<string, unknown> } | { cleared: ClearResult[]; skipped: { id: unknown; reason: string }[] } | 'empty' {
  if (a.cmd === 'items') {
    const statuses = a.id === undefined ? null : a.id.split(',').map((value) => value.trim())
    const invalid = statuses?.find((value) => !STATUSES.includes(value))
    if (invalid !== undefined) throw new Refused(`status 는 ${STATUSES.join('|')} 중 하나다: ${invalid}`)
    process.stdout.write(`${JSON.stringify(board.items.filter((item) => statuses === null || statuses.includes(String(item.status))).map(itemObject))}\n`)
    return false
  }
  if (a.cmd === 'list') {
    for (const item of board.items) {
      const status = typeof item.status === 'string' ? item.status : String(item.status ?? '?')
      const priority = isBoardPriority(item.priority) ? `   우선순위 ${item.priority}` : ''
      process.stdout.write(`${ljust(status, 7)} ${ljust(String(item.id), 16)} ${String(item.title ?? '')}   ${progressText(item)}${priority}\n`)
      const [source] = stepSource(item)
      const checks = checksOf(item)
      let index = 0
      for (const key of ['details', 'next']) {
        for (const line of Array.isArray(item[key]) ? (item[key] as Line[]) : []) {
          if (!line.text.trim()) continue
          index += 1
          const number = key === source ? parseStep(line)?.[0] : undefined
          const check = number === undefined ? undefined : checks.find((one) => one.step === number)
          process.stdout.write(check ? lineText(index, line).replace(/\n$/, `${checkMark(check)}\n`) : lineText(index, line))
        }
      }
      // PR 줄은 mark 번호 없이 화면과 같은 글로 낸다. 머지된 줄이 둘 이상이면 한 줄로 묶는다
      for (const view of rowViews(item)) process.stdout.write(`      - ${view.text}\n`)
    }
    return false
  }
  if (a.cmd === 'del-done' && a.all) {
    const removed = board.items.filter((item) => item.status === 'done')
    if (!removed.length) { process.stdout.write('{"deleted":[]}\n'); return false }
    board.items = board.items.filter((item) => item.status !== 'done')
    return { deleted: removed.map((item) => item.id) }
  }
  if (a.cmd === 'clear-done') {
    let targets: Item[]
    if (a.all) targets = board.items.filter((item) => item.status !== 'done' && !(a.except ?? []).includes(item.id))
    else {
      const item = find(board, a.id ?? '')
      if (!item) throw new Refused(`항목이 없다: ${a.id ?? ''}`)
      targets = [item]
    }
    const cleared: ClearResult[] = []
    const skipped: { id: unknown; reason: string }[] = []
    for (const item of targets) {
      const result = clearDone(item)
      if (typeof result !== 'string') cleared.push(result)
      // 묶음은 끝난 단계가 있는데 건너뛴 항목만 알린다. 지울 것이 없는 항목까지 알리면 출력이 보드 전체가 된다
      else if (!a.all || result !== NOTHING_DONE) skipped.push({ id: item.id, reason: result })
    }
    if (a.all) for (const id of a.except ?? []) { const item = find(board, id); if (item && item.status !== 'done' && clearable(item)) skipped.push({ id, reason: '열린 단계 승인이 있다' }) }
    if (!cleared.length) { process.stdout.write(`${JSON.stringify({ cleared, skipped })}\n`); return false }
    return { cleared, skipped }
  }
  if (!a.id) throw new Refused('id 가 필요하다')
  const id = a.id
  if (a.cmd === 'undo') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const record = autoRecord(item)
    if (!record) throw new Refused(`되돌릴 자동 반영이 없다: ${id}`)
    const now = snapshot(item)
    const after = flat(record.after)
    const moved = Object.keys(after).filter((key) => !sameValue(now[key], after[key]))
    if (moved.length) throw new Refused(`반영 뒤 바뀐 것이 있어 되돌리지 않는다: ${moved.map(autoLabel).join(', ')}`)
    restoreAuto(item, flat(record.before))
    const pr = String(record.pr)
    if (record.kind === 'merge' || record.kind === 'link') {
      item['auto-undone'] = [...new Set([...undonePrs(item), pr])]
      const remaining = (String(item.pr ?? '').match(/\d+/g) ?? []).filter((number) => number !== pr)
      if (remaining.length) item.pr = prValue(remaining.join(', '))
      else delete item.pr
    }
    if (record.kind === 'check') {
      // 다시 연 단계의 확인을 지운다. 코디네이터가 다시 붙일 때까지 루프가 돌리지 않는다
      const reopened = new Set(Object.keys(record.after?.lines ?? {}).filter((key) => /^\d+$/.test(key)).map(Number))
      setChecks(item, checksOf(item).filter((one) => !reopened.has(one.step)))
    }
    delete item['auto-undo']
    return { undone: { id, kind: record.kind, pr } }
  }
  if (a.cmd === 'step-check') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const number = Number(a.status)
    const rest = checksOf(item).filter((one) => one.step !== number)
    if (a.clear) {
      if (rest.length === checksOf(item).length) throw new Refused(`${number} 번 단계에 붙은 확인이 없다: ${id}`)
      setChecks(item, rest)
      return { check: { id, step: number, cleared: true } }
    }
    const { lines, index } = findStep(item, id, number)
    if (lines[index].done) throw new Refused(`${number} 번 단계는 이미 끝났다. 끝난 단계에는 확인을 붙이지 않는다: ${id}`)
    // 사건 단계는 보드 맞추기가 사건(머지, 배포, 릴리스)으로 끝내므로 확인이 돌기 전에 닫힌다. 일반 단계에만 붙인다
    if (parseEventTag(lines[index].text) || stageTag(lines[index].text) || stageNumbers(item).includes(number)) {
      throw new Refused(`${number} 번 단계는 사건 단계라 사건이 끝낸다. 확인은 배포 뒤 확인 같은 일반 단계에 붙인다: ${id}`)
    }
    const body = lines[index].text.replace(/^\s*\d+[.)]?\s*/, '')
    const check: StepCheck = { step: number, run: a.run!.trim(), expect: a.expect!, pr: a.fields.pr!.replace('#', ''), attachedAt: new Date().toISOString(), body }
    setChecks(item, [...rest, check])
    return { check: { id, ...check } }
  }
  if (a.cmd === 'feature-advance') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const pr = a.fields.pr
    const reporters = (Array.isArray(item.workers) ? item.workers : []) as Record<string, unknown>[]
    const reporter = a.report ? reporters.find((row) => row.dispatch === a.report && row['feature-report']) : undefined
    if (a.report && (!reporter || reporter.status !== 'done')) throw new Refused(`완료 보고를 받은 worker 줄이 없다: ${id}`)
    const merged = new Set(String(item['merged-pr'] ?? '').match(/\d+/g) ?? [])
    if ((pr && (merged.has(pr) || undonePrs(item).includes(pr))) || reporter?.['feature-report'] === 'done') return false
    if (linesRev(item) !== a.ifRev) throw new Refused(`읽은 뒤 ${id} 의 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)
    if (a.ifPrRev !== undefined && prRowsRev(item) !== a.ifPrRev) throw new Refused(`읽은 뒤 ${id} 의 PR 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)
    const [source, lines] = stepSource(item)
    if (!source) throw new Refused(`기능 단계가 없다: ${id}`)
    const done = new Set(a.advanceDone!.split(',').filter(Boolean).map(Number))
    for (const line of lines) {
      const number = parseStep(line)?.[0]
      if (number !== undefined && done.delete(number)) line.done = true
    }
    if (done.size) throw new Refused(`끝낼 단계가 없다: ${id}`)
    // 더할 단계를 이미 맡은 열린 줄(미리 적은 `기능 implementation 2/4` 등)이 있으면 더하지 않고 그 줄을 다음 단계로 둔다
    // PR 줄이 있는 항목은 구현 이후를 PR 줄로 진행하므로 다음 구현 단계 줄을 더하지 않는다
    const add = hasPrRows(item) && a.advanceAdd && laterStage(a.advanceAdd.replace(/^\[ask\] /, '')) ? undefined : a.advanceAdd
    const addStage = add ? featureStageOfLine(`1. ${add}`) : undefined
    if (add && !(addStage && openFeatureStageLine(lines, addStage))) {
      refuseLine(add)
      const number = Math.max(0, ...lines.map((line) => parseStep(line)?.[0] ?? 0)) + 1
      lines.push({ text: `${number}. ${add}`, done: false })
    }
    item[source] = lines
    delete item.progress
    item.status = a.status
    if (a.status === 'done') delete item.worktree
    if (pr) {
      const remaining = (String(item.pr ?? '').match(/\d+/g) ?? []).filter((number) => number !== pr)
      if (remaining.length) item.pr = prValue(remaining.join(', '))
      else delete item.pr
      item['merged-pr'] = prValue([...merged, pr].join(', '))
      if (a.advanceFinal) item['feature-final-pr'] = prValue(pr)
    } else if (reporter) {
      reporter['feature-report'] = 'done'
      if (a.advanceFinal) item['feature-final-report'] = a.report
    }
    if (!item.feature && a.fields.feature && a.fields['feature-repo']) {
      item.feature = a.fields.feature
      item['feature-repo'] = a.fields['feature-repo']
    }
    // 설계 단계 완료와 표의 PR 줄 생성을 같은 저장에 담는다. 줄이 있는 항목의 상태는 줄과 남은 단계로 정한다
    const mergedPr = a.prRow === undefined ? undefined : { row: Number(a.prRow), repo: a.repo!, number: Number(pr) }
    const applied = a.prRows !== undefined ? applyDesign(item, a.prRows, a.design!, mergedPr) : null
    if (hasPrRows(item)) {
      settleStatus(item)
      if (item.status !== 'done') { delete item['feature-final-pr']; delete item['feature-final-report'] }
    }
    return applied ?? true
  }
  if (a.cmd === 'pr-rows-apply') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    // 틀린 --links 는 표를 쓰기 전에 거절한다
    const links = a.links === undefined ? null : parseLinks(a.links)
    const pr = a.fields.pr
    // 같은 커밋은 표를 다시 쓰지 않는다. --links 가 있으면 그 줄의 PR 과 머지만 적는다
    if (item['pr-rows-design'] === a.design || (pr && undonePrs(item).includes(pr))) {
      if (!links?.length || !applyLinks(item, links)) return false
      return { 'pr-rows': { linked: true } }
    }
    if (a.ifDesign !== undefined && String(item['pr-rows-design'] ?? '') !== a.ifDesign) throw new Refused(`읽은 뒤 ${id} 의 설계 반영이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)
    const applied = applyDesign(item, a.prRows!, a.design!)
    if (pr && !mergedPrs(item).has(pr)) movePrToMerged(item, pr)
    if (links?.length && applyLinks(item, links)) return { 'pr-rows': { ...(applied['pr-rows'] as Record<string, unknown>), linked: true } }
    return applied
  }
  if (a.cmd === 'pr-row-merge') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const pr = a.fields.pr!
    if (mergedPrs(item).has(pr) || undonePrs(item).includes(pr)) return false
    if (a.ifPrRev !== undefined && prRowsRev(item) !== a.ifPrRev) throw new Refused(`읽은 뒤 ${id} 의 PR 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)
    const rows = mergeRowPr(item, a.repo ?? '', Number(pr))
    if (!rows.length) throw new Refused(`PR #${pr} 가 걸린 PR 줄이 없다: ${id}`)
    movePrToMerged(item, pr)
    delete item.progress
    settleStatus(item)
    if (item.status === 'done') item['feature-final-pr'] = prValue(pr)
    return { 'pr-row': { merged: rows.filter(rowMerged).map(briefRow), status: item.status } }
  }
  if (a.cmd === 'pr-row-sync') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    let facts: unknown
    try { facts = JSON.parse(a.facts!) } catch { throw new Refused('--facts 는 JSON 객체다') }
    if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new Refused('--facts 는 JSON 객체다')
    const before = JSON.stringify(item['pr-rows'] ?? null)
    for (const row of prRowsOf(item)) {
      const fact = (facts as Record<string, unknown>)[row.id]
      if (fact === null || typeof fact !== 'object') continue
      const { open, decision } = fact as { open?: { status?: unknown; wait?: unknown } | null; decision?: unknown }
      if (open === null) delete row.open
      else if (open !== undefined) {
        const wait = typeof open.wait === 'string' ? open.wait.trim() : ''
        // 빈 상태는 열린 PR 없이 해결할 이유만 있을 때다(머지 없이 닫힌 PR)
        if (!OPEN_ORDER.includes(String(open.status)) && !(open.status === '' && wait)) throw new Refused(`--facts 의 open.status 는 ${OPEN_ORDER.join(', ')} 중 하나다: ${String(open.status)}`)
        row.open = { status: String(open.status), ...(wait ? { wait } : {}) }
      }
      if (decision === true) row.decision = true
      else if (decision === false) delete row.decision
    }
    settleRows(item)
    return JSON.stringify(item['pr-rows'] ?? null) !== before
  }
  if (a.cmd === 'pr-row') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    if (!hasPrRows(item)) throw new Refused(`PR 줄이 없는 항목이다: ${id}. PR 줄은 PR 나눔 표가 있는 설계 PR 이 머지될 때 생긴다`)
    const row = pickRow(item, a.rowId !== undefined ? { rowId: a.rowId } : { number: Number(a.status) })
    if (typeof row === 'string' || row === null) throw new Refused(row ?? `PR 줄을 고르지 못했다: ${id}`)
    // 잘못 붙은 PR 을 떼거나 옮기는 일은 머지로 표시된 줄에도 한다. 잘못 붙은 머지 PR 이 줄을 머지됨으로 만든 경우를 바로잡는다
    if (a.detach !== undefined || a.move !== undefined) return fixRowPr(item, id, row, a)
    if (rowMerged(row)) throw new Refused(`머지된 PR 줄은 고치지 않는다: ${id} ${rowLabel(row) || row.name}. 잘못 붙은 PR 은 --detach 나 --move 로 고친다`)
    if (a.drop) {
      // 표에서 빠진 줄의 PR 을 머지 없이 닫은 뒤 코디네이터가 그 줄을 치운다. 남겨 두면 그 줄이 항목 완료를 계속 막는다
      if (row.number !== null) throw new Refused(`PR 나눔 표에 있는 줄은 치우지 않는다: ${id} ${rowLabel(row)}. 설계의 표에서 먼저 뺀다`)
      if (row.prs.some((pr) => pr.merged === true)) throw new Refused(`머지된 PR 이 걸린 줄은 치우지 않는다: ${id} ${row.name}`)
      const text = rowText(row)
      item['pr-rows'] = prRowsOf(item).filter((one) => one.id !== row.id)
      for (const worker of workerRowsOf(item)) {
        if (worker['pr-row'] === row.id) setWorkerRow(worker, { via: 'release', lost: true })
      }
      settleRows(item)
      return { 'pr-row': { ...briefRow(row), text, dropped: true } }
    }
    const text = (value: string, label: string): string => {
      const trimmed = value.trim()
      if (/[\r\n]/.test(trimmed)) throw new Refused(`${label} 은 한 줄로 적는다`)
      return trimmed
    }
    if (a.fields.progress !== undefined) {
      const progress = text(a.fields.progress, '진행 문구')
      // 적을 때의 자동 상태를 함께 넣어 둔다. 뒤에 상태가 달라지면 화면이 지금 상태를 괄호로 붙인다
      if (progress) row.progress = { text: progress, status: row.status }
      else delete row.progress
    }
    if (a.wait !== undefined) {
      const wait = text(a.wait, '기다림')
      if (wait) row['wait-note'] = wait
      else delete row['wait-note']
    }
    if (a.assign !== undefined) {
      const worker = workerRowsOf(item).find((one) => one.worktree === a.assign)
      if (!worker) throw new Refused(`worker 줄이 없다: ${id} ${a.assign}`)
      setWorkerRow(worker, { via: 'assign', row, repo: a.repo ?? '', merged: String(item['merged-pr'] ?? '').match(/\d+/g) ?? [] })
    }
    settleRows(item)
    return { 'pr-row': { ...briefRow(row), text: rowText(row) } }
  }
  if (a.cmd === 'worker-link') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const rows = (Array.isArray(item.workers) ? item.workers : []) as Array<Record<string, unknown>>
    const row = rows.find((one) => one !== null && typeof one === 'object' && one.worktree === a.fields.worktree)
    if (!row) throw new Refused(`worker 줄이 없다: ${id} ${a.fields.worktree}`)
    const number = (a.fields.pr as string).match(/\d+/)![0]
    const list = [...new Set([...(String(item.pr ?? '').match(/\d+/g) ?? []), number])].join(', ')
    const next = prValue(number)
    const nextItem = prValue(list)
    // 배정된 PR 줄에도 실제 PR 을 더한다. 워커를 끝내거나 바꿔도 줄의 PR 은 남는다
    const prRow = prRowsOf(item).find((one) => one.id === row['pr-row'])
    const added = prRow ? addRowPr(prRow, a.repo ?? '', Number(number)) : false
    if (row.pr === next && item.pr === nextItem && !added) return false
    row.pr = next
    item.pr = nextItem
    if (added) settleRows(item)
    return true
  }
  if (a.cmd === 'worker-set') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const rows = (Array.isArray(item.workers) ? item.workers : []) as Array<Record<string, unknown>>
    const row = rows.find((one) => one !== null && typeof one === 'object' && one.worktree === a.fields.worktree)
    if (!row || a.fields.pr === undefined) return false
    const next = a.fields.pr === '' ? null : prValue(a.fields.pr)
    if (row.pr === next) return false
    row.pr = next
    return true
  }
  if (a.cmd === 'worker-add' || a.cmd === 'worker-end') {
    let item = find(board, id)
    if (!item && a.featureStages && a.fields.title) {
      item = { id, title: a.fields.title, createdAt: localIso(new Date()) }
      board.items.push(item)
    }
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const stamp = localIso(new Date())
    type Worker = { role: string; dispatch: string | null; worktree: string; branch: string | null; pr: unknown; stages?: string; 'pr-row'?: string; 'pr-row-lost'?: boolean; 'feature-steps'?: string; 'todo-steps'?: string; 'feature-report'?: 'pending' | 'done'; status: string; at: string; endedAt: string | null }
    const rows = (Array.isArray(item.workers) ? item.workers : []) as Worker[]
    const work = (row: Worker) => ['impl', 'follow'].includes(row.role)
    let assigned: PrRow | undefined
    let move: RowMove | undefined
    // 줄을 고를 근거가 없어 붙이지 않았을 때 알릴 글
    let unpicked: string | undefined
    if (a.cmd === 'worker-add') {
      if (!('workers' in item) && a.keepCurrent && typeof item.worktree === 'string' && item.worktree.trim()) {
        const working = Boolean(item.worktree && a.keepDispatch)
        rows.push({ role: a.keepCurrent, dispatch: a.keepDispatch ?? null, worktree: String(item.worktree ?? ''), branch: typeof item.branch === 'string' ? item.branch : null, pr: item.pr ?? null, status: working ? 'working' : 'done', at: stamp, endedAt: working ? null : stamp })
      }
      let row = rows.find((row) => row.worktree === a.fields.worktree)
      if (!row) {
        row = { role: a.status!, dispatch: null, worktree: a.fields.worktree!, branch: null, pr: null, status: 'working', at: stamp, endedAt: null }
        rows.push(row)
      }
      const sameLostDispatch = row.status === 'lost' && a.dispatch === row.dispatch
      const changedBranch = Boolean(row.branch && a.fields.branch && row.branch !== a.fields.branch)
      if (a.dispatch !== undefined) row.dispatch = a.dispatch
      if (a.fields.branch !== undefined) row.branch = a.fields.branch
      if (a.fields.stages !== undefined) row.stages = a.fields.stages.replace(/\s+/g, '')
      if (a.featureStages) {
        const featureRepo = item['feature-repo']
        if (item.feature && a.fields.feature && (item.feature !== a.fields.feature || (featureRepo && featureRepo !== a.fields['feature-repo']))) {
          throw new Refused(`보드 항목에 다른 기능이 연결돼 있다: ${id}`)
        }
        if ((!item.feature || !featureRepo) && a.fields.feature && a.fields['feature-repo']) {
          item.feature = a.fields.feature
          item['feature-repo'] = a.fields['feature-repo']
        }
        for (const key of ['task', 'task-ref'] as const) {
          if (!item[key] && a.fields[key]) item[key] = a.fields[key]
        }
        // PR 줄이 있는 항목의 구현 이후 단계는 단계 줄을 만들지 않고 PR 줄에 배정한다.
        // 단 PR 줄이 모두 머지된 뒤의 기능 전체 verify, docs-consolidate 는 PR 줄 없이 단계 줄을 이어받는다(board-feature-pr-rows 스펙 DECISION10)
        const afterRows = hasPrRows(item) && prRowsOf(item).every(rowMerged) && a.featureStages.every((stage) => /^기능 (?:verify|docs-consolidate)(?:\s|$)/.test(stage))
        const toRow = hasPrRows(item) && !afterRows && a.featureStages.every(laterStage)
        if (hasPrRows(item) && !toRow && !afterRows && a.featureStages.some(laterStage)) throw new Refused(`PR 줄이 있는 항목은 설계 단계와 구현 이후 단계를 한 worker 에 함께 맡기지 않는다: ${id}`)
        if (toRow) {
          // --row-pr 이 없으면 worker 의 PR(--pr 의 번호 하나)이 이미 걸린 줄을 찾는다. 배정과 실제 PR 연결이 다른 줄을 가리키지 않게 한다
          const ownPr = /^#?[1-9]\d*$/.test(String(a.fields.pr ?? '').trim()) ? Number(String(a.fields.pr).replace('#', '')) : undefined
          // 지시서 pr_row, PR, 이미 맡은 줄, 브랜치 이름의 -prN, 설계 PR 나눔 번호 순이다. 근거가 없으면 가장 앞 줄로 추측하지 않는다
          const picked = pickRow(item, { number: a.prRow === undefined ? undefined : Number(a.prRow), pr: a.rowPr === undefined ? ownPr : Number(a.rowPr), repo: a.repo,
            keep: changedBranch ? undefined : row['pr-row'], branch: a.fields.branch ?? row.branch, part: stagePart(a.featureStages) })
          if (typeof picked === 'string') throw new Refused(`${picked}: ${id}`)
          if (picked === null) {
            // worker 줄은 남기고 줄에는 붙이지 않는다. 코디네이터가 pr-row --assign 으로 붙인다.
            // 이번에 PR 을 주지 않았고 브랜치가 바뀌었거나 옛 줄에 배정돼 있었으면 앞 작업의 PR 을 지운다. 남으면 --assign 이 그 PR 을 새 줄에 건다
            if (a.fields.pr === undefined && (changedBranch || row['pr-row'])) row.pr = null
            if (row['pr-row']) setWorkerRow(row, { via: 'release', lost: false })
            // 끝난 단계 연결과 보고 표시도 지운다. 배정 경로(setWorkerRow 의 stage)와 같다
            delete row['feature-steps']
            delete row['feature-report']
            unpicked = unpickedText(id, row.worktree)
          } else {
            if (rowMerged(picked)) throw new Refused(`PR 줄 ${rowLabel(picked) || picked.name} 은 이미 머지됐다: ${id}`)
            // 배정과 옛 값 정리는 이번에 준 PR 을 적은 뒤 setWorkerRow 가 한다
            assigned = picked
            move = { via: 'stage', row: picked, repo: a.repo ?? '', changedBranch, givenPr: a.fields.pr !== undefined }
          }
          item.status = 'doing'
          delete item['feature-final-pr']
          delete item['feature-final-report']
        } else if (row['pr-row']) {
          // 단계 줄로 일하는 worker(재설계 등)로 바뀌면 옛 PR 줄 배정을 푼다. 남으면 이 worker 의 PR 이 옛 줄에 걸린다
          setWorkerRow(row, { via: 'release', lost: false })
        }
        const [source, lines] = stepSource(item)
        const byNumber = new Map(lines.map((line) => [parseStep(line)?.[0], line]))
        const previous = (row['feature-steps']?.split(',') ?? []).map((number) => {
          const line = byNumber.get(Number(number))
          return line && featureStageLineHead(line.text).replace(STEP, '').trim()
        })
        const mergedPrs: string[] = String(item['merged-pr'] ?? '').match(/\d+/g) ?? []
        const reflected = mergedPrs.includes(String(row.pr))
        const changedStages = previous.length !== a.featureStages.length || previous.some((stage, i) => stage !== a.featureStages![i])
        if (!toRow && (!row['feature-steps'] || changedBranch || ((reflected || row['feature-report'] === 'done') && changedStages))) {
          row.pr = null
          if (a.featureReport) row['feature-report'] = 'pending'
          else delete row['feature-report']
          const target = source ?? 'details'
          const steps = source ? lines : normalizeLines(item[target] ?? [])
          let max = Math.max(0, ...steps.map((line) => parseStep(line)?.[0] ?? 0))
          const assigned = new Set<number>()
          row['feature-steps'] = a.featureStages.map((stage, index) => {
            refuseLine(stage)
            const existing = steps.find((line) => {
              const number = parseStep(line)?.[0]
              return number !== undefined && !line.done && !assigned.has(number) && featureStageLineHead(line.text).replace(STEP, '').trim() === stage
            })
            if (existing) {
              const number = parseStep(existing)![0]
              assigned.add(number)
              return number
            }
            const asked = index === 0 ? steps.find((line) => !line.done && adoptsAskStage(stage, featureStageLineHead(line.text))) : undefined
            if (asked) {
              const head = featureStageLineHead(asked.text)
              const suffix = asked.text.slice(head.length)
              asked.text = head.replace(/^(\s*\d+[.)]?\s+).*$/, (_, number) => number + stage) + suffix
              const number = parseStep(asked)![0]
              assigned.add(number)
              return number
            }
            steps.push({ text: `${++max}. ${stage}`, done: false })
            assigned.add(max)
            return max
          }).join(',')
          item[target] = steps
          item.status = 'doing'
          delete item['feature-final-pr']
          delete item['feature-final-report']
          delete item.progress
          delete item.stages
        }
      }
      if (a.fields.pr !== undefined) row.pr = prValue(a.fields.pr)
      // 리뷰, 검증, 후속 줄은 줄 번호를 줬거나 대상 PR 이 한 줄에 걸려 있을 때만 그 줄에 붙인다
      if (!a.featureStages && hasPrRows(item)) {
        const target = a.rowPr ?? (/^#?[1-9]\d*$/.test(a.fields.pr ?? '') ? a.fields.pr!.replace('#', '') : undefined)
        const linked = target === undefined ? [] : rowsOfPr(item, a.repo ?? '', Number(target))
        if (a.prRow !== undefined || linked.length === 1) {
          const picked = pickRow(item, { number: a.prRow === undefined ? undefined : Number(a.prRow), pr: target === undefined ? undefined : Number(target), repo: a.repo })
          if (typeof picked === 'string' || picked === null) throw new Refused(`${picked ?? '고를 PR 줄이 없다'}: ${id}`)
          assigned = picked
          move = { via: 'worker', row: picked, repo: a.repo ?? '', changedBranch, givenPr: a.fields.pr !== undefined, byNumber: a.prRow !== undefined }
        }
      }
      // 줄 배정과 옛 PR, 옛 기능 단계 연결, 보고 표시의 정리, 줄의 PR 연결을 한곳에서 한다. 준 PR 은 같은 저장에서 그 줄에 걸린다
      if (move) setWorkerRow(row, move)
      if (!row['feature-steps'] && a.featureSteps) row['feature-steps'] = a.featureSteps
      // 지시서 「할 일」 번호와 보드 단계 번호의 짝. 새 단계를 만든 띄우기만 주고, 주지 않으면(같은 일의 재시도) 그대로 둔다
      if (a.todoSteps) row['todo-steps'] = a.todoSteps
      // 같은 dispatch 를 복구할 때는 새로 맡긴 시각으로 덮지 않는다.
      if (!sameLostDispatch) row.at = stamp
      row.status = 'working'
      row.endedAt = null
      item.workers = rows
      if (work(row)) {
        const sameRepresentative = item.worktree === row.worktree
        item.worktree = row.worktree
        if (row.branch !== null) item.branch = row.branch
        else if (!sameRepresentative) delete item.branch
      }
    } else {
      const ended = rows.filter((row) => row.status === 'working' && (a.dispatch !== undefined ? row.dispatch === a.dispatch : row.worktree === a.fields.worktree))
      if (!ended.length) return false
      for (const row of ended) { row.status = a.status!; row.endedAt = stamp }
      if (ended.some((row) => work(row) && row.worktree === item.worktree)) {
        const remaining = rows.filter((row) => work(row) && row.status === 'working').sort((a, b) => a.at.localeCompare(b.at)).at(-1)
        if (remaining) {
          const sameRepresentative = item.worktree === remaining.worktree
          item.worktree = remaining.worktree
          if (remaining.branch !== null) item.branch = remaining.branch
          else if (!sameRepresentative) delete item.branch
        }
        else if (a.clear) delete item.worktree
      }
    }
    // 워커 배정이 바뀌면 작업 중과 계획 전이 갈린다
    if (hasPrRows(item)) settleRows(item)
    return assigned ? { 'pr-row': briefRow(assigned) } : unpicked ? { 'pr-row-unpicked': unpicked } : true
  }
  if (a.cmd === 'item' || a.cmd === 'get') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    if (a.cmd === 'item') { process.stdout.write(`${JSON.stringify(itemObject(item))}\n`); return false }
    const field = a.status as string
    const progress = progressOf(item)
    const number = Number(a.text)
    const step = field === 'step' ? findStep(item, id, number) : null
    const fieldValue = field === 'priority' && !isBoardPriority(item.priority) ? null : item[field]
    const value = step ? step.lines[step.index].text : field === 'title' ? itemTitle(item) : field === 'progress' ? progress?.join('/') ?? null : fieldText(fieldValue)
    process.stdout.write(`${JSON.stringify({ id: item.id, field, ...(step ? { number } : {}), value })}\n`)
    return value === null ? 'empty' : false
  }
  if (a.cmd === 'view') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    process.stdout.write(`${JSON.stringify(itemView(item, item.status))}\n`)
    return false
  }
  if (a.cmd === 'steps') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const [source, lines] = stepSource(item)
    const steps = lines.flatMap((line) => {
      const step = hiddenStageLine(item, line.text, line.done) ? null : parseStep(line)
      return step ? [{ number: step[0], done: step[1], text: line.text }] : []
    })
    process.stdout.write(`${pyJson(steps)}\n`)
    // 진행률을 세지 않는 줄: 단계를 세는 쪽의 참고 줄과 다른 쪽의 모든 줄이다. mark 로 끝낼 수 있게 그 번호를 보인다
    const outside = allLines(item).flatMap((line, index) => {
      const counted = source !== null && (item[source] as Line[]).includes(line) && parseStep(line) !== null && !hiddenStageLine(item, line.text, line.done)
      return counted ? [] : [lineText(index + 1, line)]
    })
    if (outside.length > 0) process.stderr.write(`단계 밖의 줄(mark 번호):\n${outside.join('')}`)
    return false
  }
  if (a.cmd === 'step') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    if (!/^\d+$/.test(a.status ?? '')) throw new Refused('step 에는 단계 번호가 필요하다')
    const number = Number(a.status)
    const was = item.status
    if (a.exact) {
      const { source, lines, index } = findStep(item, id, number)
      lines[index].done = !a.undo
      item[source] = lines
      if (!a.undo) closeDecided(item)
      return itemView(item, was, number)
    }
    const [source, lines] = stepSource(item)
    const line = lines.find((row) => parseStep(row)?.[0] === number)
    if (!line || source === null) {
      throw new Refused(`${number} 번 단계 줄이 없다. 단계 줄은 --detail 이나 --next 의 「${number} …」, 「${number}. …」 로 시작하는 줄이다`)
    }
    line.done = !a.undo
    item[source] = lines
    if (!a.undo) closeDecided(item)
    return true
  }
  if (a.cmd === 'step-edit' || a.cmd === 'step-add') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const was = item.status
    let event: RegExpExecArray | null = null
    if (a.event !== undefined) {
      event = /^\s*#?([1-9]\d*)\s+(pr|merge|deploy|release)\s*$/.exec(a.event)
      if (!event) throw new Refused(`--event 는 "<PR 번호> <사건>" 이다. 사건은 pr, merge, deploy, release 다: ${a.event}`)
    }
    let number: number
    let text: string
    const [stepKey, stepLines] = stepSource(item)
    const numbers = stepLines.flatMap((line) => { const step = parseStep(line); return step ? [step[0]] : [] })
    const max = Math.max(0, ...numbers)
    if (a.cmd === 'step-edit') {
      if (!/^\d+$/.test(a.status ?? '')) throw new Refused('step-edit 에는 단계 번호가 필요하다: board.ts step-edit <id> <번호> <글>')
      if (!a.text?.trim()) throw new Refused('step-edit 에는 새 글이 필요하다: board.ts step-edit <id> <번호> <글>')
      number = Number(a.status)
      const { source, lines, index } = findStep(item, id, number)
      const fresh = normalizeLine(a.text)
      const explicit = parseStep(fresh)?.[0]
      refuseStepNumber(explicit, max)
      if (explicit !== number) throw new Refused(`새 글은 ${number} 번으로 시작해야 한다: ${fresh.text}`)
      refuseLine(a.text)
      if (event) fresh.text = withEventTag(fresh.text, event[1], event[2])
      const old = lines[index]
      if ((stageTag(old.text) && !stageTag(fresh.text)) || (parseEventTag(old.text) && !parseEventTag(fresh.text))) {
        throw new Refused(`${number} 번 줄의 사건 꼬리표를 지우는 글이다. 꼬리표를 지우려면 detail-edit 를 쓴다`)
      }
      // 표시를 새 글에 적지 않으면 기다림이 조용히 지워져 멈춤으로 알린다. 사건 꼬리표와 같이 빼는 글은 거절하고, 다른 표시를 적으면 그 표시를 쓴다.
      if (parseStepMark(old.text)?.mark && !parseStepMark(fresh.text)?.mark) {
        throw new Refused(`${number} 번 줄의 자동 진행 표시를 지우는 글이다. 표시를 새 글에 남기거나 step-mark plain 으로 지운다`)
      }
      const stagesBefore = stageTexts(item)
      lines[index] = { text: fresh.text, done: LEAD_MARK.test(a.text) ? fresh.done : old.done }
      item[source] = lines
      text = fresh.text
      warnStageTextChanged(item, id, stagesBefore)
    } else {
      if (!a.status?.trim()) throw new Refused('step-add 에는 더할 글이 필요하다: board.ts step-add <id> <글>')
      if (item.status === 'done') throw new Refused(`done 항목에는 단계를 더하지 않는다: ${id}. 다시 열려면 먼저 set ${id} doing 을 부른다`)
      const key = stepKey ?? 'details'
      const fresh = normalizeLine(a.status)
      refuseLine(a.status)
      const explicit = parseStep(fresh)?.[0]
      refuseStepNumber(explicit, max)
      number = explicit ?? max + 1
      if (numbers.includes(number)) throw new Refused(`${number} 번 단계가 이미 있다. 있는 번호: ${numbers.join(' ')}`)
      text = explicit === undefined ? `${number}. ${fresh.text}` : fresh.text
      if (event) text = withEventTag(text, event[1], event[2])
      item[key] = [...((item[key] ?? []) as Line[]), { text, done: false }]
      if (!dropStaleProgress(item, id) && PROGRESS.test(String(item.progress || ''))) process.stderr.write(`${id} 의 progress 값이 단계 수보다 앞서 새 줄이 진행률에 안 보인다. progress 값을 지우면 단계 수로 센다\n`)
    }
    // PR 줄의 진행을 적은 줄에는 사건 꼬리표가 아니라 PR 줄 명령만 알린다. 두 안내가 다른 명령을 권하지 않게 한다
    if (!warnHandLine(item, id, text) && a.event === undefined) warnMissingEvent(item, id, number, text)
    if (typeof item.stages === 'string' && item.stages.trim() && parseEventTag(text)) {
      process.stderr.write(`${id} 는 stages 가 있는 항목이다. 줄 끝 꼬리표가 생기면 꼬리표 줄만 사건으로 끝나고 stages 의 단계는 저절로 끝나지 않는다\n`)
    }
    return itemView(item, was, number)
  }
  if (a.cmd === 'step-mark') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const number = Number(a.status)
    const was = item.status
    const { source, lines, index } = findStep(item, id, number)
    const old = lines[index]
    if (stageTag(old.text) || stageNumbers(item).includes(number)) {
      throw new Refused(`${number} 번 줄은 사건 단계라 표시를 바꾸지 않는다: ${id}. 사건 단계는 머지와 배포 같은 사건이 끝낸다`)
    }
    const mark = a.text === 'plain' ? null : (a.text as 'auto' | 'ask' | 'wait')
    if (mark === 'wait') { const problem = waitConditionProblem(a.condition ?? null); if (problem) throw new Refused(problem) }
    const text = withStepMark(old.text, mark, a.condition ?? null)
    if (text === null) {
      throw new Refused(mark === 'wait'
        ? `${number} 번 줄에 wait 표시를 붙이지 못했다. 조건은 비어 있지 않고 ] 와 줄바꿈이 없어야 한다: ${a.condition ?? ''}`
        : `${number} 번 줄의 표시를 바꾸지 못했다. 번호 뒤에 알 수 없는 표시가 겹쳐 있으면 board.ts detail-edit 로 줄을 고친다: ${old.text}`)
    }
    lines[index] = { text, done: old.done }
    item[source] = lines
    return itemView(item, was, number)
  }
  if (a.cmd === 'mark') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    if (!/^\d+$/.test(a.status ?? '')) throw new Refused('mark 에는 줄 번호가 필요하다')
    const number = Number(a.status)
    const lines = allLines(item)
    const line = lines[number - 1]
    if (number < 1 || !line) throw new Refused(`${number} 번 줄이 없다. 줄은 ${lines.length} 개다. 번호는 board.ts list 로 본다`)
    line.done = !a.undo
    if (!a.undo) closeDecided(item)
    return true
  }
  if (a.cmd === 'detail-edit' || a.cmd === 'detail-add') {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    const details = (item.details as Line[] | undefined) ?? []
    if (a.cmd === 'detail-add') {
      const text = a.status
      if (!text?.trim()) throw new Refused('detail-add 에는 더할 글이 필요하다: board.ts detail-add <id> <글>')
      refuseLine(text)
      item.details = [...details, normalizeLine(text)]
      warnHandLine(item, id, text)
      return true
    }
    if (!/^\d+$/.test(a.status ?? '')) throw new Refused('detail-edit 에는 줄 번호가 필요하다: board.ts detail-edit <id> <n> <글>')
    const number = Number(a.status)
    // 번호는 list 가 보여 주는 번호(빈 줄을 뺀 details·next 순서)다. 그 줄이 details 에 있을 때만 고친다
    const line = allLines(item)[number - 1]
    const at = line ? details.indexOf(line) : -1
    if (number < 1 || at < 0) throw new Refused(`list 의 ${number} 번 줄이 details 에 없다. board.ts list 로 번호를 본다`)
    if (!a.text?.trim()) throw new Refused('detail-edit 에는 새 글이 필요하다: board.ts detail-edit <id> <n> <글>')
    refuseLine(a.text)
    // 앞 표시가 없으면 끝냄 표시는 그대로 둔다. 글이 바뀌어도 같은 줄이므로 짝짓기로 찾지 않는다
    const fresh = normalizeLine(a.text)
    details[at] = LEAD_MARK.test(a.text) ? fresh : { text: fresh.text, done: line.done }
    item.details = details
    warnHandLine(item, id, a.text)
    return true
  }
  if (a.cmd === 'del-done' || (a.cmd === 'del' && a.exact)) {
    const item = find(board, id)
    if (!item) throw new Refused(`항목이 없다: ${id}`)
    // orch 의 --force 안내와 함께 쓰는 내부 동작이다.
    if (a.cmd === 'del-done' && item.status !== 'done') throw new Refused(`done 이 아닌 항목은 지우지 않는다: ${id} (지금 ${typeof item.status === 'string' ? item.status : '없음'}). 상태와 상관없이 지우려면 orch board del ${id} --force 를 쓴다`)
    board.items = board.items.filter((row) => row !== item)
    return { deleted: [item.id] }
  }
  if (a.cmd === 'del') {
    if (a.ifHandoff !== undefined) {
      // 인계 정리: 확인한 인계 번호가 그대로인 항목만 지운다. 그 사이 다시 만든 항목은 남긴다
      const item = find(board, id)
      if (!item) throw new Refused(`항목이 없다: ${id}`)
      if (item.handoff !== a.ifHandoff) throw new Refused(`${id} 의 인계 번호가 ${a.ifHandoff} 가 아니라 지우지 않았다(지금 ${typeof item.handoff === 'string' && item.handoff ? item.handoff : '없음'})`)
    }
    board.items = board.items.filter((item) => item.id !== id)
    return true
  }
  let item = find(board, id)
  const was = item?.status
  if (item && a.createOnly) throw new Refused(`이미 있는 항목이다: ${id}`)
  // --exact 는 있는 항목만 고친다. --title 을 함께 주면 없는 항목을 만든다(orch board set <id> <상태> --title)
  if (!item && ((a.exact && a.fields.title === undefined) || a.ifRev !== undefined)) throw new Refused(`항목이 없다: ${id}`)
  if (a.ifRev !== undefined && linesRev(item) !== a.ifRev) throw new Refused(`읽은 뒤 ${id} 의 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)
  if (!item) {
    if (!a.status) throw new Refused('새 항목에는 status 가 필요하다')
    item = { id, title: a.fields.title || id, createdAt: localIso(new Date()) }
    board.items.push(item)
  }
  // stages 와 줄이 같은 명령에서 바뀌는 경우는 비교하지 않도록 쓰기 전 값으로 잰다
  const stagesBefore = stageTexts(item)
  if (a.status || (a.exact && a.status !== undefined)) {
    if (!STATUSES.includes(a.status)) throw new Refused(`status 는 ${STATUSES.join('|')} 중 하나다`)
    item.status = a.status
  }
  if (a.ifTaskRef !== undefined && item['task-ref'] !== a.ifTaskRef) throw new Refused(`업무 번호가 바뀌어 저장하지 않았다: ${id} (지금 ${item['task-ref'] || '없음'})`)
  if (/\s/.test(a.fields['task-ref'] ?? '')) throw new Refused(`--task-ref 에는 공백을 쓰지 않는다: ${a.fields['task-ref']}`)
  const task = a.fields.task
  if (task && !/^https?:\/\//.test(task)) throw new Refused(`--task 는 http 나 https 로 시작하는 주소다: ${task}`)
  const issue = a.fields.issue
  if (issue && !ISSUE_URL.test(issue)) throw new Refused(`--issue 는 https://github.com/<owner>/<repo>/issues/<번호> 꼴이다: ${issue}`)
  const rawPriority = a.priority
  if (rawPriority === 'none') delete item.priority
  else if (rawPriority !== undefined) {
    const priority = Number(rawPriority)
    if (!/^\d+$/.test(rawPriority) || !isBoardPriority(priority)) throw new Refused(`--priority 는 1 이상의 정수(최대 ${Number.MAX_SAFE_INTEGER}) 또는 none 이다: ${rawPriority}`)
    item.priority = priority
  }
  const skipTask = a.fill && (a.ifTaskRef === undefined ? Boolean(item.task || item['task-ref']) : Boolean(item.task))
  for (const key of FIELDS) {
    if (a.fill && (key === 'task' || key === 'task-ref') && (skipTask || (a.ifTaskRef !== undefined && key === 'task-ref'))) continue
    const value = a.fields[key]
    if (value === '' || (key === 'progress' && value === 'auto')) delete item[key]
    else if (value !== undefined) item[key] = PR_FIELDS.has(key) ? prValue(value) : value
  }
  for (const [key, values] of [
    ['details', a.detail],
    ['next', a.next],
  ] as const) {
    if (values === undefined) continue
    const lines = values.flatMap((value) => value.split('\n')).filter((line) => line)
    // 새로 적는 줄만 본다. 이미 있던 줄을 다시 쓰는 통째 저장에는 되풀이해 알리지 않는다
    const known = new Set(((item[key] ?? []) as Line[]).map((line) => line.text))
    for (const line of lines) if (!known.has(normalizeLine(line).text)) warnHandLine(item, id, line)
    if (lines.length > 0) item[key] = inheritLines(lines, item[key] as Line[] | undefined)
    else delete item[key]
  }
  if (a.detail !== undefined || a.next !== undefined) {
    warnStageTextChanged(item, id, stagesBefore)
    // 같은 명령이 progress 를 직접 줬으면 그 값을 따른다
    if (a.fields.progress === undefined) dropStaleProgress(item, id)
  }
  if (item.status === 'doing' && progressOf(item) === null) throw new Refused(MISSING_PROGRESS(id))
  return a.exact ? itemView(item, was) : true
}

function main(argv: string[]): number {
  let parsed: Args | 'help'
  try {
    parsed = parse(argv)
  } catch (e) {
    process.stderr.write(`${USAGE}\nboard.ts: error: ${(e as Error).message}\n`)
    return 2
  }
  if (parsed === 'help') {
    process.stdout.write(`${HELP}\n`)
    return 0
  }
  const a = parsed
  const progress = a.fields.progress
  if (a.cmd !== 'pr-row' && progress !== undefined && progress !== '' && progress !== 'auto' && !PROGRESS.test(progress)) {
    process.stderr.write(`--progress 는 끝낸단계/전체단계 (예: 2/5) 나 auto 다: ${progress}\n`)
    return 1
  }
  const stages = a.fields.stages
  if (stages !== undefined && stages !== '' && !STAGES.test(stages)) {
    process.stderr.write(`--stages 는 사건=단계번호를 쉼표로 이은 값이다(예: pr=1,merge=2). 사건은 pr, merge, deploy, release 다: ${stages}\n`)
    return 1
  }
  const path = a.file || defaultBoardPath(process.cwd())
  const read = (): Board => {
    const board: Board = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { items: [] }
    for (const item of board.items) normalizeItem(item)
    return board
  }
  const readonly = ['list', 'steps', 'view', 'get', 'item', 'items'].includes(a.cmd)
  const dir = dirname(path)
  const made = readonly ? undefined : mkdirSync(dir, { recursive: true })
  let saved = false
  try {
    if (readonly) return apply(a, read()) === 'empty' ? 4 : 0
    const given = process.env.BOARD_LOCK_WAIT_MS
    const waitMs = given !== undefined && /^\d+$/.test(given) && Number.isSafeInteger(Number(given)) ? Number(given) : 5000
    return withFileLock(path, (lock: Lock) => {
      const board = read()
      const before = new Map(board.items.map((item) => [item, stepKey(item)]))
      const target = a.id === undefined ? undefined : find(board, a.id)
      if (a.auto && target && ['merge', 'link'].includes(a.auto.kind) && undonePrs(target).includes(a.auto.pr)) {
        throw new Refused(`PR ${a.auto.pr} 는 ${a.id} 에서 되돌린 PR 이라 다시 반영하지 않는다`)
      }
      const pre = a.auto && target ? snapshot(target) : null
      const result = apply(a, board)
      if (!result) return 0
      if (a.auto && pre && target && board.items.includes(target)) recordAuto(target, pre, a.auto, new Date())
      const stamp = localIso(new Date())
      board.updatedAt = stamp
      for (const item of board.items) if (before.get(item) !== stepKey(item)) item.stepAt = stamp
      const backup = (a.cmd === 'set' && (a.detail !== undefined || a.next !== undefined)) || (typeof result === 'object' && ('deleted' in result || 'cleared' in result))
      saved = saveBoard(path, board, lock, backup)
      if (!saved) {
        process.stderr.write(`보드 잠금을 다른 프로세스가 넘겨받아 쓰지 않았다: ${lock.file}\n`)
        return 1
      }
      if (typeof result === 'object') process.stdout.write(`${JSON.stringify(result)}\n`)
      return 0
    }, { waitMs })
  } catch (error) {
    if (!(error instanceof Refused) && !(error instanceof LockTimeout)) throw error
    process.stderr.write(`${error instanceof LockTimeout ? error.message.replace('파일 잠금을', '보드 잠금을') : error.message}\n`)
    return 1
  } finally {
    if (!saved && made) {
      let current = dir
      for (;;) {
        try { rmdirSync(current) } catch { break }
        if (current === made) break
        current = dirname(current)
      }
    }
  }
}

// 임시 파일에 쓰고 이름을 바꾼다. 쓰기 직전에 잠금의 표지를 확인한다.
export function saveBoard(path: string, board: unknown, lock: { held(): boolean }, backup = false): boolean {
  const tmp = `${path}.${process.pid}.tmp`
  const backupTmp = `${path}.bak.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(board, null, 1))
    if (!lock.held()) return false
    const hasBackup = backup && existsSync(path)
    if (hasBackup) copyFileSync(path, backupTmp)
    renameSync(tmp, path)
    if (hasBackup) {
      try { renameSync(backupTmp, `${path}.bak`) }
      catch (error) { process.stderr.write(`보드는 저장했지만 사본을 옮기지 못했다: ${(error as Error).message}\n`) }
    }
    return true
  } finally {
    for (const file of [tmp, backupTmp]) {
      try { unlinkSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`board.ts: ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}

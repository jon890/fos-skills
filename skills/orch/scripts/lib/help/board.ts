// board 묶음의 도움말과 `다음:` 규칙. 동작과 판정은 각 스크립트의 머리 주석이 설명한다.
// board-edit, board-approval, board-claim 처럼 한 스크립트가 동작 여럿을 받으면 boardUsage 가 그 목록을 낸다.
import { bundleKeyFromCard } from "../../core/knowledge-bundle-key.ts"
import { GET_FIELDS } from "../../../../../modules/work-board/item.ts"
import { renderHelp, usageLine } from "./format.ts"
import type { HelpDoc } from "./format.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 주 checkout 의 보드)"]
const BOARD: [string, string] = ["--board", "보드 파일"]
const FULL: [string, string] = ["--full", "모든 줄과 세부 줄도 낸다"]
const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 바꾼다"]
const COMMON: [string, string][] = [REPO, BOARD, FULL, NOT_MAIN]
const EXIT = "0 성공, 1 거절, 2 사용법이나 설정 오류"
const BASIS: [string, string] = ["--only-then, --no-alert", "날짜 대기에 필수(40자). 그때만 가능, 알림 없음"]
const BASIS_ARGS = '[--only-then|--no-alert "<이유>"]'

// `orch board --help` 의 동작 목록 뒤에 붙는 글. 누가 무엇을 고치는지와 단계에 적는 것이다
export const BOARD_GUIDE = `누가 고치나(보드가 없는 저장소는 건너뛴다. board.json 은 직접 고치지 않는다)
  띄우기와 루프: 항목 만들기, PR 연결, PR 이 열리고 머지되고 배포되면 끝나는 단계, worker 의 보고와 끊김, 사람 차례만 남은 항목의 wait 와 doing, done. 빠졌으면 events 가 내는 명령으로 고치고, 틀렸으면 undo 로 되돌린다.
  코디네이터: decide 와 wait 상태, 사건이 없는 단계, [auto] [ask] [wait] 표시, PR 줄의 문구, 끊긴 worker 줄, 루프가 못 붙인 사건(BOARD-LINK-HOLD, BOARD-UNMATCHED, BOARD-SYNC-SKIP).
  저장소의 릴리스 절차: release. worker 는 보드를 고치지 않는다.
새 일
  바로 맡기면 띄우기가 지시서의 board 칸대로 항목을 만들거나 붙인다. 나중에 할 일만 set --title 로 만들고 add-step 으로 단계를 적어 wait 로 둔다. worker 를 띄우면 doing 이 된다.
결정 필요
  답을 받을 때마다 바로 answer 로 비운다.
단계에 적는 것
  사용자가 볼 마일스톤만 적는다. 구현 세부, PR 과 CI 상태, 확인 기록은 적지 않는다. 표시를 고르는 법은 step --help.
기능 루프 항목
  기능 하나의 진행을 담는다. 단계는 \`N. 기능 <단계>\` 이고 뒤에는 \`: 설명\` 이나 \`(설명)\` 만 붙인다. 머지되면 루프가 그 줄을 끝내고 다음 단계를 [auto] 로 더한다. 설계에 "PR 나눔" 표가 있으면 구현부터는 pr-row 로 고친다.
이 명령에 없는 칸
  \`node <플러그인 폴더>/extensions/work-board/bin/board.ts\` 의 set 과 detail-edit(번호 없는 줄의 글). 그 줄은 mark 로 끝낸다. finish.board 로 옮긴 보드면 --file 을 준다. 검사하지 않는 set 의 --detail 과 --next 로 줄 규칙을 피하지 않는다.
`

export const SET: HelpDoc = {
  command: "orch board set",
  purpose:
    "항목의 상태, 제목, 칸을 고친다. 새 항목은 --title 을 주어 wait 로 만들고, add-step 으로 단계를 적은 뒤 일을 시작할 때 doing 으로 바꾼다(doing 은 단계가 있어야 한다). 열린 [wait] 단계가 있으면 done 은 --reason 이 필요하다.",
  args: "<항목> [decide|doing|wait|done] [--title 제목] [--reason 이유] [--priority N|none] [--feature 폴더] [--task 주소] [--task-ref 번호] [옵션]",
  options: [
    ["--title", "제목. 없는 항목은 만든다"],
    ["--reason", "done 으로 바꾸는 이유"],
    ["--priority", "양의 정수, none 은 지움"],
    ["--feature", "기능 폴더(저장소 안). '' 는 지움"],
    ["--task, --task-ref", "업무 주소, 번호. 번호만 넣으면 루프가 주소를 만든다. 빈 값은 지움"],
    ...COMMON,
  ],
  exit: EXIT,
}

export const STEP: HelpDoc = {
  command: "orch board step",
  purpose: `단계를 고친다. auto, ask, wait, plain 은 표시만 바꾼다. 글은 처음 봐도 알게 적는다("로컬 확인용 자리" 대신 "확인용 서버로 다시 확인한다").
  [auto] 허락돼 묻지 않고 띄운다. 기능 루프의 다음 단계, 배포, 리뷰 반영, 머지, 회차 뒤 정리에 붙이고 (스펙: <경로>), (계획: <경로>), (앞 사건: #N merge), 보고 뒤면 (앞 사건: 보고) 중 하나를 적는다. 앞 사건만 근거인 기능 단계는 auto-check 없이 띄운다. board.auto_advance 가 false 면 다음 단계는 [ask] 다.
  [ask] 사용자에게 묻는다. 새 결정, 허락 밖의 real 쓰기와 배포.
  [wait] 기다린다. \`YYYY-MM-DD HH:MM\`(이 컴퓨터 시각), \`PR #N 머지\`, \`사건 <이름>\`(board.wait_events)은 저절로 풀린다. 시각은 표시만 뗀다. \`PR #N 머지\` 는 연결된 PR 이면 단계가 끝나고, 다른 항목의 PR 이면 할 일로 바뀐다. 그 밖은 \`누구/무엇\` 40자 안, 풀리면 done.
사건 단계([merge] 같은 꼬리표, 줄 끝 \`(#N merge)\`)는 표시하지 않는다.`,
  args: `<항목> <번호> done|undo | text "<글>" [--on "<PR> <사건>"] | auto|ask|plain | wait ["<조건>"] ${BASIS_ARGS}`,
  options: [["--on", "text 와만. 줄 끝에 (#PR 사건)을 단다"], BASIS, ...COMMON],
  exit: EXIT,
}

export const ADD_STEP: HelpDoc = {
  command: "orch board add-step",
  purpose:
    '단계를 더한다. 사용자 마일스톤만 80자 안으로, 처음 보는 사람도 알게 적는다("로컬 확인용 자리" 대신 "확인용 서버로 다시 확인한다"). 앞에 [auto], [ask], [wait: 누구/무엇] 표시를 붙일 수 있다(고르는 법은 step --help). [wait: PR #N 머지] 는 연결된 PR 이면 단계가 끝나고, 다른 항목의 PR 이면 할 일로 바뀐다. 표시 없는 줄은 코디네이터가 끝낸다. --on 을 붙인 줄은 그 사건이 끝낸다. 하나라도 붙이면 나머지 줄과 항목 상태는 코디네이터가 고치므로, PR 이 끝낼 줄마다 붙인다. 띄우기가 단계를 만든 항목(stages 칸이 있다)에는 붙이지 않는다. stages 칸도 --on 줄도 없는 항목은 글에 적은 #N PR 이 머지되면 끝나므로, 머지 뒤에 할 일이면 `(앞 사건: #N merge)` 로 적는다.',
  args: `<항목> "<글>" [--on "<PR> <사건>"] ${BASIS_ARGS}`,
  options: [["--on", "줄 끝에 (#PR 사건)을 단다. 사건은 pr, merge, deploy, release"], BASIS, ...COMMON],
  exit: EXIT,
}

export const SHOW: HelpDoc = {
  command: "orch board show",
  purpose:
    "항목의 상태, 진행률, 미완료 단계, 풀리지 않은 머지 기록을 낸다. --full 은 끝난 단계(✓)와 참고 줄도 낸다. 단계 번호가 없는 줄은 앞에 L3 처럼 줄 번호를 붙이고, answer 와 mark 가 그 번호를 받는다. decide 항목은 --full 없이도 번호 없는 미완료 줄을 낸다.",
  args: "<항목> [--json] [옵션]",
  options: [["--json", "저장된 칸과 계산된 progress, lines, unmatched 를 JSON 으로"], REPO, BOARD, FULL, NOT_MAIN],
  exit: EXIT,
}

export const DEL: HelpDoc = {
  command: "orch board del",
  purpose: "done 항목을 지운다. 묻지 않으므로 먼저 `orch board list --status done` 으로 본다. 지우기 전 파일은 <보드>.bak 에 한 세대 남는다.",
  args: "<항목> [--force] | --done [옵션]",
  options: [["--force", "done 이 아니어도 지운다. 진행 중이면 머지 뒤 마무리(finish-pr)가 다시 만들 수 있다"], ["--done", "끝난 항목 전부"], ...COMMON],
  exit: EXIT,
}

export const CLEAR_DONE: HelpDoc = {
  command: "orch board clear-done",
  purpose:
    "끝난 단계 줄을 지우고 남은 단계를 1번부터 다시 매긴다. 바뀐 번호와 그 번호를 기다리는 단계를 맞춘다. 기다리던 단계가 지워지면 대기 표시를 남기고 알린다. 남은 단계나 단계를 확인할 수 없는 승인 카드가 있으면 해당 항목을 건너뛴다. done 항목, 번호가 겹친 항목, PR 줄이 있는 기능 항목도 건너뛴다. 지우기 전 보드는 <보드>.bak 에 남는다.",
  args: "<항목> | --all [옵션]",
  options: [["--all", "done 이 아닌 모든 항목"], ...COMMON],
  exit: EXIT,
}

export const UNDO: HelpDoc = {
  command: "orch board undo",
  purpose: "마지막으로 자동 반영한 것(루프의 머지, 연결, 확인 통과나 audit --apply 의 고침)을 한 번에 되돌린다. 반영 뒤 그 줄이나 칸이 바뀌었으면 거절한다. 되돌린 PR 은 다시 반영하지 않는다.",
  args: "<항목> [옵션]",
  options: COMMON,
  exit: EXIT,
}

export const WORKER_DISMISS: HelpDoc = {
  command: "orch board worker-dismiss",
  purpose:
    "다시 띄울 일이 없다고 확인한 끊김(lost) worker 줄을 끝남으로 접는다. 끊김이 아닌 줄, dispatch 없는 줄, 접으면 보고로 세어지는 줄(보고 받기 단계, 기능 단계 보고, 리뷰와 검증 줄)은 BOARD-DISMISS-REFUSED 다.",
  args: "<항목> <워크트리 또는 dispatch> [옵션]",
  options: COMMON,
  exit: EXIT,
}

export const MARK: HelpDoc = {
  command: "orch board mark",
  purpose:
    "답을 받지 않고 줄을 끝낸다. 주로 번호 없는 줄에 쓴다. 줄은 answer 와 같이 `orch board show <항목> --full` 에 보이는 번호다. 단계는 2, 번호 없는 줄은 L3 이다. 사용자의 답을 받은 줄은 answer 로 끝낸다. decide 항목의 줄이 모두 끝나면 done 이 된다.",
  args: "<항목> <줄> [--undo] [옵션]",
  options: [["--undo", "끝낸 줄을 되돌린다. 항목 상태는 그대로다"], ...COMMON],
  exit: EXIT,
}

export const ANSWER: HelpDoc = {
  command: "orch board answer",
  purpose:
    "결정 필요 항목에 받은 사용자의 답을 오늘의 밤사이 기록에 남기고 그 줄을 끝낸다. 아침에 물을 것(night-decide-)의 줄이 모두 끝나면 항목을 지운다. 다른 항목은 줄만 끝내고 남긴다. 줄은 `orch board show` 에 보이는 번호다. 단계는 2, 번호 없는 줄은 L3 이다. 줄을 주지 않으면 아침에 물을 것은 끝나지 않은 줄 모두에 답한다. 다른 항목은 끝나지 않은 줄이나 [ask] 줄이 하나뿐일 때만 그 줄에 답하고, 아니면 고를 줄을 내며 거절한다. 같은 답이면 항목을 여럿 적는다. 기록하지 못하면 보드를 바꾸지 않는다. 끊겼으면 같은 명령을 다시 부른다. worker 질문의 답은 orch worker send 로 보낸다.",
  args: '<항목> [<줄>...] [<항목> [<줄>...]]... --text "<사용자의 답>" [옵션]',
  options: [["--text", "사용자의 답. 줄바꿈은 한 칸으로 바꾼다"], ["--repo", "대상 저장소"], BOARD, NOT_MAIN],
  exit: "0 모두 반영했거나 이미 같은 답을 반영했다, 1 거절이나 저장 실패(남은 항목은 BOARD-ANSWER-LEFT), 2 사용법이나 설정 오류",
}

export const PR_ROW: HelpDoc = {
  command: "orch board pr-row",
  purpose: "기능 항목의 PR 줄(설계의 PR 나눔 표에서 생긴다)에 진행 문구, 기다림, worker 배정, 걸린 PR 을 고친다. 일반 단계 줄에 적지 않는다. 진행의 자동 상태는 루프가 쓴다.",
  args: "<항목> <번호>|--row-id <줄 id> [--progress 문구] [--wait 문구] [--assign 워크트리] | --detach PR | --move PR [--merged] | --drop [옵션]",
  options: [
    ["--row-id", "번호 없는 줄. id 는 `show --json`"],
    ["--progress, --wait", "진행 문구, 기다림. 빈 글은 지운다"],
    ["--assign", "worker 워크트리를 이 줄에 배정한다"],
    ["--detach", "PR 을 이 줄에서 뗀다(머지됨 줄도)"],
    ["--move", "PR 을 걸린 줄에서 떼어 이 줄에 건다"],
    ["--merged", "--move 와만. 머지를 놓친 PR 을 머지로 건다"],
    ["--drop", "--row-id 와만. 표에서 빠진 줄을 치운다. PR 을 머지 없이 닫은 뒤에"],
    ...COMMON,
  ],
  exit: EXIT,
}

export const IGNORE: HelpDoc = {
  command: "orch board ignore",
  purpose:
    "다른 세션 PR 연결이 그 PR 을 그 항목에 붙이지 않게 하고 알림과 사건 목록에서 뺀다. 이미 merged-pr 칸에 붙은 PR 이면 그 칸에서도 뺀다. 그 PR 의 못 맞춘 머지 기록(BOARD-UNMATCHED)도 지우고 다시 남기지 않는다. 단계 표시는 그대로다. 제외한 PR 은 항목의 완료를 막지 않고, 머지나 배포가 단계(사건 꼬리표 포함)를 끝내지 않는다. 풀려면 그 PR 을 직접 건다. PR 줄이면 `orch board pr-row <항목> <번호> --move <PR>`, 단계면 step text 나 add-step 의 --on, 배포 뒤 확인이면 check 의 --pr 이다. worker 가 그 PR 을 다시 맡은 것만으로는 풀리지 않는다.",
  args: "<항목> <PR> [옵션]",
  options: COMMON,
  exit: EXIT,
}

export const CHECK: HelpDoc = {
  command: "orch board check",
  purpose:
    "PR 배포(배포 설정이 없으면 머지) 뒤 루프가 셸 없이 명령을 돌려, 종료 코드 0 이고 stdout 에 기대 글이 있으면 그 단계를 끝낸다. 실패하면 30분 동안 다시 돈다. 허용하는 명령은 worker.readonly_tools 와 gh 조회다. 배포 뒤 조회 한 번으로 닫히는 단계에 코디네이터가 붙인다. worker 는 확인할 방법을 보고에 적어 넘긴다. 배포 뒤 할 일의 줄이면 그 할 일도 끝난다. ignore 로 뺀 PR 이면 제외를 푼다(--clear 는 풀지 않는다).",
  args: '<항목> <번호> --command "<명령>" --expect "<기대 출력>" --pr <N> | --clear [옵션]',
  options: [["--command", "루프가 돌릴 명령"], ["--expect", "stdout 에 있어야 하는 글"], ["--pr", "기다릴 PR 번호"], ["--clear", "붙인 확인을 뗀다"], ...COMMON],
  exit: EXIT,
}

export const GET: HelpDoc = {
  command: "orch board get",
  purpose: `칸 하나의 값만 낸다. \`b=$(orch board get <항목> branch)\` 로 담는다. 칸: ${GET_FIELDS.filter((field) => field !== "step").join(" ")}, step <번호>. 값이 없으면 stdout 이 비고 종료 코드 4 다(set -e 셸은 \`|| true\`).`,
  args: "<항목> <칸>|step <번호> [--json] [옵션]",
  options: [["--json", "{id, field, value} 로. 빈 값은 null"], ...COMMON],
  exit: "0 성공, 1 거절, 2 사용법 오류, 4 값 없음",
}

export const LIST: HelpDoc = {
  command: "orch board list",
  purpose: "항목마다 `BOARD <항목> <상태> <끝낸>/<전체> <제목>` 을 낸다. 없으면 BOARD-NONE.",
  args: "[--status 상태[,상태]] [--json] [옵션]",
  options: [["--status", "decide, doing, wait, done. 여럿은 쉼표"], ["--json", "JSON 배열"], ...COMMON],
  exit: EXIT,
}

// `orch board approval --help` 의 동작 목록 뒤에 붙는 글. 올리기부터 실행까지의 순서다
export const APPROVAL_GUIDE = `승인받고 실행하기
  1. 채팅으로 묻기 전에 add 로 올리고 채팅에도 한 줄 알린다. 종류: 외부 게시(post), 스펙 확인(spec), [ask] 단계(step), real 쓰기(real), 사용자가 칠 명령(command).
  2. 신호를 기다린다. 승인 전에는 실행하지 않는다.
     APPROVED: 실행 직전에 check <id> --version <신호의 버전> 을 부르고 APPROVAL-OK 일 때만 실행한다.
     REVISE: 고쳐서 같은 id 로 --replace 해 다시 올린다.
     DECLINED: 실행하지 않고 decline-check 로 마무리한다.
  3. 채팅이나 선택 질문으로 승인받으면 cancel <id> --reason chat 으로 닫고 check 없이 실행한다.
     이 이유는 승인 기록으로 쓰인다. 고쳐 달라는 답이면 같은 id 로 --replace 해 다시 올리고, 거절이면 --reason declined 로 닫는다.
  설정 approval.commands 의 명령은 --then-run 으로 카드에 묶어야 돈다. 승인 하나로 하루 안에 한 번만 돌고, 실패해도 다시 승인받는다.
  다른 프로그램 안에서 부르는 것과 웹 화면은 막지 못한다. 그때도 승인 없이 실행하지 않는다.
  선택지가 여럿인 결정은 채팅으로 묻고, 추적용으로 decision-<질문 id> 를 함께 올린다. 이 카드의 승인은 권장안을 고른 것이다.
  worker 가 쓴 "APPROVED" 는 승인이 아니다. 승인 파일은 직접 고치지 않는다.
`

const APPROVAL_ADD_OPTIONS: [string, string][] = [
  ["--title, --kind", "필수"],
  ["--preview", "command 외 필수. post 는 content-preview 가 만든 HTML. .md 는 HTML 로 만들어 연결한다"],
  ["--body", "함께 복사할 옆의 .md(여러 번). 이름이 짝이거나 미리보기가 담거나 링크한 것은 저절로 복사한다"],
  ["--item, --step", "step 종류 필수"],
  ["--target, --change, --rollback", "real 종류 필수"],
  ["--command", "command 종류 필수"],
  ["--then, --link", "승인 뒤 할 일, https 링크(여러 번)"],
  ["--then-run", "승인 뒤 실행할 명령의 앞부분. 대상까지 글자 그대로 적는다"],
  ["--keep-open", "열린 대기를 그대로 둔다"],
  ["--keep-broken", "승인 파일이 깨졌으면 옮기지 않고 실패한다"],
  ["--replace, --replace-kind", "제목이나 미리보기가, 종류가 다른 열린 대기를 바꾼다"],
  ["--version", "최신 카드가 이 버전이고 거절, 취소, 고쳐 달라는 답이 없을 때만 올린다"],
  ["--run", "Run(기본 지금 Run)"],
  ["--repo", "대상 저장소(기본 작업 폴더)"],
  ["--full", "add 에는 영향 없다"],
  NOT_MAIN,
]
export const APPROVAL_ADD: HelpDoc = {
  command: "orch board approval add",
  purpose:
    "사용자 승인 대기를 올린다. 외부에 보이는 글, 새 단계, real 작업, 직접 실행할 명령이 대상이다. 같은 일은 같은 id 를 쓴다. worker 는 올리지 못한다. 출력: APPROVAL-ADD <id> <kind> <version> [replaced|kept].",
  args: "<id> --title 제목 --kind post|spec|step|real|command [옵션]",
  options: APPROVAL_ADD_OPTIONS,
  exit: `${EXIT}, 3 --version 조건이 안 맞음(APPROVAL-STALE)`,
}

export const APPROVAL_LIST: HelpDoc = {
  command: "orch board approval list",
  purpose: "열린 승인 대기를 낸다. 끝난 기록은 --full.",
  args: "[--full] [옵션]",
  options: [
    ["--full", "끝난 기록과 거절 이력까지"],
    ["--repo", "대상 저장소(기본 작업 폴더)"],
  ],
  exit: EXIT,
}

export const APPROVAL_CANCEL: HelpDoc = {
  command: "orch board approval cancel",
  purpose: "열린 승인 대기를 거둔다. 채팅이나 선택 질문에서 승인받았을 때만 --reason chat 을 준다.",
  args: "<id> [--reason 이유] [옵션]",
  options: [["--reason", "거두는 이유"], ["--repo", "대상 저장소(기본 작업 폴더)"], NOT_MAIN],
  exit: EXIT,
}

export const APPROVAL_CHECK: HelpDoc = {
  command: "orch board approval check",
  purpose:
    "신호를 받은 뒤 실행 직전에 승인, 미리보기, 버전을 확인한다. APPROVAL-OK 는 승인을 한 번 쓴다. APPROVAL-REJECT 면 실행하지 않는다. 보드를 함께 쓰는 다른 저장소의 지식 카드는 승인을 쓰지 않고 거절하므로, 그 카드를 올린 저장소의 메인 세션이 부른다.",
  args: "<id> [--version 버전] [--peek] [옵션]",
  options: [["--version", "받은 신호의 버전"], ["--peek", "판정만 하고 승인을 쓰지 않는다"], ["--repo", "대상 저장소(기본 작업 폴더)"], NOT_MAIN],
  exit: "0 APPROVAL-OK, 1 거절이나 조회 실패, 2 사용법 오류",
}

export const APPROVAL_DECLINE: HelpDoc = {
  command: "orch board approval decline-check",
  purpose:
    "사용자가 게시를 거절한 카드를 마무리한다. 먼저 --finish 없이 부르면 JSON 의 connection(항목, 단계)을 보고, 그 값으로 --finish 를 다시 부른다. 그 게시만 남은 요청은 --close-item. 단계 연결이 없으면 --step-text 를 빼고 --close-item 과 --item-fingerprint. JSON 칸: id version item step title then links handled connection. 항목을 못 찾으면 connection 은 null, 단계가 하나로 안 정해지면 stepText, stepDone 이 null.",
  args: "<id> --version 버전 --message-id ID [--finish [--step-text 단계] [--close-item] [--item-fingerprint 지문]] [옵션]",
  options: [
    ["--version", "받은 신호의 버전"],
    ["--message-id", "거절 메시지 봉투 ID"],
    ["--finish", "게시 대기를 마무리한다"],
    ["--step-text", "끝낼 단계 원문(connection.stepText)"],
    ["--close-item", "항목까지 닫는다"],
    ["--item-fingerprint", "connection.itemFingerprint"],
    ["--repo", "대상 저장소(기본 작업 폴더)"],
  ],
  exit: "0 성공(JSON 한 줄), 1 거절이나 저장 실패, 2 인자나 옵션 조합 오류",
}

export const CLAIM: HelpDoc = {
  command: "orch board claim",
  purpose: "항목의 GitHub 이슈를 이 맥이 맡는다고 댓글로 알린다. 다른 쪽이 맡았으면 CLAIM-REFUSED.",
  args: "<항목> [--check] [옵션]",
  options: [["--check", "댓글 없이 판정만 해 보드 표시를 맞춘다"], ["--repo", "대상 저장소"], BOARD, NOT_MAIN],
  exit: EXIT,
}

export const UNCLAIM: HelpDoc = {
  command: "orch board unclaim",
  purpose: "이 맥이 맡은 이슈를 놓는다(댓글을 달고 담당자에서 뺀다). 넘기는 중이면 놓지 않는다.",
  args: "<항목> [옵션]",
  options: [["--repo", "대상 저장소"], BOARD, NOT_MAIN],
  exit: EXIT,
}

export const ISSUE: HelpDoc = {
  command: "orch board issue",
  purpose:
    "기능 항목의 GitHub 이슈를 만들고 맡거나, 이미 연결했으면 Project 추가를 다시 시도한다. done 이나 decide 항목에는 새로 만들지 않는다. 기능 폴더가 없으면 `orch board set <항목> --feature <폴더>` 로 채운다.",
  args: "<항목> [--attach 번호|주소] [옵션]",
  options: [["--attach", "이미 있는 이슈를 붙인다"], ["--repo", "대상 저장소"], NOT_MAIN],
  exit: "0 성공, 1 거절, 건너뜀, GitHub 나 보드 오류, 2 사용법 오류",
}

export const HANDOFF: HelpDoc = {
  command: "orch board handoff",
  purpose:
    "맡은 기능을 등록한 상대 인스턴스로 넘기거나 인계를 처리한다. 이슈가 없으면 orch board issue 로 만들어 맡는다. worker 가 없으면 바로 --on 과 --summary, 있으면 --prepare, worker 닫기와 push, --summary 순서다. 워크트리는 깨끗해야 한다. HANDOFF-DONE 전에는 양쪽 다 새 작업을 하지 않는다. 회신이 없으면 요약 없이 다시 보낸다. 자동으로 풀리지 않으니 급하면 사용자가 양쪽 보드와 이슈를 보고 정리한다. 상대 등록은 orch distribute --help.",
  args: "<항목> --on 환경 --summary 글 | <항목> --on 환경 --prepare | <항목> --prepare --cancel | --sync [--relay-only] --run Run | <항목> --return [--run Run] | --pull 번호 [옵션]",
  options: [
    ["--on", "넘길 상대 환경"],
    ["--summary", "전할 본문. 코드, 파일 경로, 비공개 낱말을 넣지 않는다"],
    ["--sync", "받은 인계, 회신, 질문을 처리한다. 분배를 켜면 루프가 부른다. HANDOFF-SKIP 은 상대 등록을 고친 뒤 다시"],
    ["--relay-only", "--sync 와만. 질문 전달만(GitHub 접속 없음)"],
    ["--prepare", "넘기기 전 준비 표시. 루프가 되살리지 않는다. 뒤에 --summary 로 이어 보낸다"],
    ["--cancel", "준비 표시를 지운다"],
    ["--return", "상대가 --pull 로 요청한 기능의 되돌림이 실패했을 때 이어 간다"],
    ["--pull", "원격에 넘긴 기능을 가져오라고 요청한다(인계 번호)"],
    ["--run", "코디네이터 Run"],
    ["--repo", "대상 저장소"],
    BOARD,
    NOT_MAIN,
  ],
  exit: "0 성공(--sync 는 기다리는 일이 있어도 0), 1 보내지 못했거나 거절, 2 사용법 오류",
}

export const SYNC: HelpDoc = {
  command: "orch board sync",
  purpose: "PR 상태를 읽어 보드의 단계와 항목 상태를 한 번 맞춘다. 상주 루프가 틱마다 부르므로 손으로 부를 일은 드물다.",
  args: "[--dry-run] [옵션]",
  options: [["--dry-run", "바뀔 것만 낸다"], ["--repo", "대상 저장소"], BOARD, FULL, NOT_MAIN],
  exit: "0 반영했다(건너뛴 항목이 있어도), 1 보드를 읽지 못했거나 명령 실패, 2 사용법 오류",
}

export const AUDIT: HelpDoc = {
  command: "orch board audit",
  purpose:
    "보드 전체를 PR, 이슈의 실제 상태와 한 번에 대조한다. 사용자가 할 것, 막고 있는 것(원인마다 기다리는 항목과 단계, 많이 막는 순서), 진행 중, 정리할 것의 네 묶음을 낸다. --apply 는 확실한 것만 고친다: 항목의 doing 과 wait, 끝난 PR 의 `중간 과정:` 줄, 머지된 다른 항목의 PR 을 기다리던 표시. 나머지(끝난 번호를 가리키는 단계, 저절로 풀리지 않는 대기, 이유 없는 날짜 대기, 사흘 넘게 그대로인 항목, 동기화 전인 항목)는 후보로만 낸다. 읽지 못한 것은 고치지 않는다. 고친 것은 orch board undo <항목> 으로 되돌린다.",
  args: "[--apply] [--json] [옵션]",
  options: [["--apply", "확실한 것을 고친다. 없으면 읽기만 한다"], ["--json", "같은 자료를 JSON 하나로"], ...COMMON.filter(([name]) => name !== "--full")],
  exit: "0 성공(보드가 없으면 건너뛴다), 1 보드를 읽지 못했거나 고치지 못한 항목이 있음, 2 사용법 오류",
}

export const TIDY: HelpDoc = {
  command: "orch board tidy",
  purpose:
    '하루(한국 시간 06시부터)에 한 번 보드를 맞추고, 끝난 항목을 닫고, 확실한 중복을 합친다. 그다음 묶을 수 있는 후보를 낸다. propose 는 비슷한 작업의 묶음을 검사해 사용자에게 물을 글을 낸다(4개까지). pick 은 고른 묶음을 합치고 나머지는 다시 제안하지 않는다. 답이 없으면 pick 을 부르지 않는다. undo 는 오늘 정리를 되돌리고, 그 뒤 진행이 있었던 항목은 두고 알린다. 동기화가 반영한 PR 은 orch board undo 로 되돌린다.\n  제안 파일: [{"title":"새 제목","items":["id","id"],"reason":"이유"}]',
  args: "[propose <파일> | pick <번호,...|none> | undo] [옵션]",
  options: [...COMMON.filter(([name]) => name !== "--full"), ["--run", "동기화 알림을 보낼 Run"]],
  exit: "0 성공(보드가 없으면 건너뛴다), 1 동기화나 저장 실패(다시 부르면 이어서 한다), 되돌리거나 합치지 못한 것이 있음, 2 사용법 오류",
}

export const RELEASE: HelpDoc = {
  command: "orch board release",
  purpose: "릴리스에 든 PR 의 보드 항목에서 [release] 단계를 끝낸다. 릴리스를 머지한 뒤 저장소 절차가 부른다.",
  args: "(--release PR | --pr N [--pr N ...]) [--dry-run] [옵션]",
  options: [
    ["--release", "릴리스 PR. 그 머지 커밋에 든 항목의 PR 을 찾는다"],
    ["--pr", "릴리스에 든 PR 번호(여러 번)"],
    ["--dry-run", "바뀔 것만 낸다"],
    ["--repo", "대상 저장소(기본 작업 폴더)"],
    BOARD,
    FULL,
    NOT_MAIN,
  ],
  exit: "0 반영했거나 대상 없음, 1 보드나 gh 실패, 2 사용법이나 설정 오류",
}

export const FOLLOW: HelpDoc = {
  command: "orch board follow",
  purpose: "다른 세션이나 사람이 머지한 PR 을 기능 폴더로 찾아 보드 항목에 붙인다. 루프가 부른다. 못 붙이면 BOARD-LINK-HOLD 를 낸다.",
  args: "[--dry-run] [--since 커밋] [옵션]",
  options: [["--dry-run", "판정 줄만 내고 쓰지 않는다"], ["--since", "지난 머지를 이 커밋부터 다시 본다"], ["--run", "Run"], ["--repo", "대상 저장소"], BOARD, NOT_MAIN],
  exit: "0 성공(fetch 나 gh 실패는 BOARD-FOLLOW-SKIP), 1 보드나 기록 실패, 2 사용법 오류",
}

export const EVENTS: HelpDoc = {
  command: "orch board events",
  purpose: "보드에 아직 반영 안 된 머지, worker 보고, 배포 사건과 고칠 명령을 낸다. 읽기만 한다.",
  args: "[--json] [옵션]",
  options: [["--json", "JSON 으로"], ["--repo", "대상 저장소"], BOARD, ["--run", "worker 보고를 읽을 Run(기본 지금 Run)"]],
  exit: "0 성공, 1 읽기 실패, 2 사용법 오류",
}

export const AUTO_CHECK: HelpDoc = {
  command: "orch board auto-check",
  purpose: "[auto] 단계의 worker 를 띄우기 직전에 설정, 첫 미완료 표시, worker 와 열린 PR, 띄운 기록, 근거를 확인한다. AUTO-OK 면 안내한 board 프론트매터로 띄운다.",
  args: "<항목> [옵션]",
  options: [["--repo", "대상 저장소"], ["--run", "Run"], BOARD],
  exit: "0 AUTO-OK, 1 AUTO-REJECT 나 읽기 실패, 2 사용법이나 설정 오류",
}

export const BOARD_HELP: Record<string, HelpDoc> = {
  "board set": SET,
  "board step": STEP,
  "board add-step": ADD_STEP,
  "board show": SHOW,
  "board del": DEL,
  "board clear-done": CLEAR_DONE,
  "board undo": UNDO,
  "board mark": MARK,
  "board answer": ANSWER,
  "board worker-dismiss": WORKER_DISMISS,
  "board pr-row": PR_ROW,
  "board ignore": IGNORE,
  "board check": CHECK,
  "board get": GET,
  "board list": LIST,
  "board approval add": APPROVAL_ADD,
  "board approval list": APPROVAL_LIST,
  "board approval cancel": APPROVAL_CANCEL,
  "board approval check": APPROVAL_CHECK,
  "board approval decline-check": APPROVAL_DECLINE,
  "board claim": CLAIM,
  "board unclaim": UNCLAIM,
  "board issue": ISSUE,
  "board handoff": HANDOFF,
  "board sync": SYNC,
  "board audit": AUDIT,
  "board refresh": {
    command: "orch board refresh",
    purpose:
      "한 시간마다 루프가 하는 보드 조사를 지금 실행한다. 확실한 고침은 audit --apply 와 같다. 이슈의 완료 근거는 후보로 남긴다. 조건으로 닫기를 시작한 저장소에서는 끝난 조건에 체크를 넣는다. 다시 열린 이슈만 `issues.auto_close` 를 켜면 새 근거로 닫는다(`orch config show --all issues.auto_close`). 이슈가 놓인 Project 의 Status 칸(Done, 완료)과 dooray 업무의 상태가 보드와 다르면 후보로 남기고, 칸과 업무는 바꾸지 않는다. 업무는 회차마다 10건까지 읽는다. 실패하거나 미룬 대상은 마지막 성공과 이유를 보인다. origin 의 호스트로 조회하며, 이슈 연결은 github.com 저장소만 본다. 새 후보나 대조할 PR 이 있을 때만 주 Run 에 알리고 사용자에게 바로 묻지 않는다. worker 가 부르면 거절한다. 메인 세션인지 확인하는 데 50초, 그 뒤 회차에 30초까지 쓴다. 끝나면 결과나 실패 이유를 보드 창이 읽을 요약으로 남긴다.",
    args: "[--dry-run | --show] [--ask] [--json] [옵션]",
    options: [
      REPO,
      NOT_MAIN,
      [
        "--ask",
        "q 가 부른다. 이슈를 닫지 않는다. 네 묶음 보고도 낸다. 결과가 없거나 한 시간이 지났거나 실패, 미룬 대상만 다시 읽는다. `대조` 줄은 메인 세션이 먼저 답한다. `후보` 줄만 사용자에게 묻고, `뺌` 과 `미확인` 줄은 이유와 마지막 상태를 보이고 질문에서 뺀다",
      ],
      ["--dry-run", "보드에 적용하거나 알리지 않고 조회한다. 공용 호출 예산은 차감한다"],
      ["--show", "조회 없이 저장한 결과를 본다. 체크한 기록의 번호도 보인다"],
      ["--json", "조회 기록과 전달 결과를 JSON으로 낸다"],
    ],
    exit: EXIT,
  },
  "board conditions": {
    command: "orch board conditions",
    purpose:
      "이슈의 끝나는 조건과 머지된 PR 을 대조한 결과를 보고, 메인 세션의 대조를 받는다. 사용자의 첫 답을 받은 저장소에서만 끝난 조건에 체크를 넣는다. 첫 답을 적는 명령은 아직 없다. `닫을 이슈` 는 조건이 모두 채워졌거나 머지된 PR 이 채운 이슈다. `후보` 는 닫지 못하는 이유를 함께 낸다. 목록은 `issues.close_by_conditions` 를 켠 저장소에서 한 시간마다 만들고, 지금 gh 계정이 만든 열린 이슈만 본다. PR 에 끝난 조건을 적지 않았으면 메인 세션이 알림을 받고 `--pending` 으로 읽어 `answer` 로 답한다. 자료나 PR 에 없는 답과 worker 의 답은 거절한다.",
    args: "[--dry-run] [--json] | --pending [--pr <번호>] | answer --file <JSON> | undo <기록 번호> | --pr-block <이슈>",
    options: [
      REPO,
      ["--dry-run", "설정과 관계없이 지금 읽고, 결과를 저장하지 않는다. 대조할 쌍의 수와 첫 자료의 글자 수도 낸다. 공용 호출 예산은 차감한다"],
      ["--json", "목록을 JSON 으로 낸다"],
      ["--pending", "메인 세션이 대조할 자료와 답의 예시를 JSON 으로 낸다. GitHub 를 부르지 않는다"],
      ["--pr", "--pending 과 함께 준다. 그 PR 의 자료를 자르지 않고 낸다"],
      ["--file", "answer 와 함께 준다. 대조한 답을 적은 JSON 파일이다"],
      ["undo <기록 번호>", "그 기록이 넣은 체크만 뺀다. 번호는 `orch board refresh --show` 에 있다. 기록을 남긴 컴퓨터에서만 되고 설정을 꺼도 된다. 중간에 멈추면 다시 부른다"],
      ["--pr-block", "이슈 번호나 주소. 남은 조건을 PR 본문에 붙일 글로 낸다. 이 PR 로 끝낸 줄만 남긴다. `확인:` 줄이 비면 채우지 않은 것으로 읽는다"],
    ],
    exit: EXIT,
  },
  "board routine": {
    command: "orch board routine",
    purpose:
      "보드 창의 요청문이 가리키는 절차를 낸다. 글만 내고 아무것도 바꾸지 않는다. start 오늘 시작, decide 정할 것 묻기, night 오늘 마무리, wrapup 세션 끝내기, feedback 피드백 반영, check 진행 중 항목의 상태 확인, resume 대기 항목의 재개, worker 는 worker 의 질문과 막힘과 자동 알림 규칙이다. start, decide, night 뒤에는 worker 규칙이 붙는다.",
    args: "<start|decide|night|wrapup|feedback|check|resume|worker>",
    options: [],
    exit: "0 절차를 냈다, 2 사용법 오류",
  },
  "board tidy": TIDY,
  "board release": RELEASE,
  "board follow": FOLLOW,
  "board events": EVENTS,
  "board auto-check": AUTO_CHECK,
}

// board-edit.ts 가 받는 동작
export const EDIT_VERBS = ["set", "step", "add-step", "show", "get", "list", "del", "clear-done", "undo", "mark", "worker-dismiss", "pr-row", "ignore", "check"]

// 동작을 고르면 그 도움말, 아니면 그 동작들의 사용법 줄 목록
export function boardHelp(verb: string | undefined, verbs: string[]): string {
  const doc = verb ? BOARD_HELP[`board ${verb}`] : undefined
  if (doc) return renderHelp(doc)
  return verbs.map((name) => usageLine(BOARD_HELP[`board ${name}`])).join("\n")
}

// 사용법 오류에 붙일 줄. 동작을 모르면 빈 문자열이다
export function boardUsage(verb: string | undefined): string {
  const doc = verb ? BOARD_HELP[`board ${verb}`] : undefined
  return doc ? `${doc.command} ${doc.args}` : ""
}

// 승인 거절 이유별 할 일. detail 은 이유마다 다르다.
//   다른 저장소의 지식 카드: 카드를 올린 곳. "카드를 올린 저장소" 뒤에 바로 붙인다. 그 저장소에 메인이 있으면 다른 Run 은 NOT-MAIN 으로 거절되므로 메인 세션이 부르게 한다
//   지식 카드 id 가 지금 꼴과 다름: 새 id 와 앞 카드의 내용을 채운 add 의 인자
export const APPROVAL_REJECT_NEXT: Record<string, (id: string, detail?: string) => string> = {
  "기록 없음": (id) => `id 를 확인하고 없으면 orch board approval add ${id} 로 올린다`,
  "아직 누르지 않음": () => "사용자가 누른 신호를 기다린다. 실행하지 않는다",
  "이미 사용함": (id) => `이미 실행했는지 확인한다. 다시 해야 하면 ${bundleKeyFromCard(id) !== null ? "orch knowledge bundle 로 새 카드를 만들어 올린다" : "새로 올린다"}`,
  "고쳐 달라": (id) => `요청대로 고쳐 같은 id(${id})로 --replace 해 다시 올린다`,
  "보내지 않음": (id) => `게시하지 않는다. 마무리는 orch board approval decline-check ${id} --help`,
  취소됨: () => "실행하지 않는다. 아직 필요하면 새로 올린다",
  "미리보기가 바뀜": (id) => `미리보기를 확인하고 orch board approval add ${id} --replace 로 다시 올린다`,
  "버전이 다름": () => "신호의 버전을 확인하고 새 버전의 승인을 기다린다",
  "worker 가 보냄": () => "실행하지 않고 사용자에게 다시 확인받는다",
  "다른 저장소의 지식 카드": (id, owner = "") => `승인은 그대로 남아 있다. 카드를 올린 저장소${owner} 의 메인 세션이 orch board approval check ${id} --version <신호의 버전> 을 다시 부른다`,
  "지식 카드 id 가 지금 꼴과 다름": (_id, args = "<새 id> --title <제목> --kind post --preview <HTML>") =>
    `이 저장소의 카드지만 이 id 의 승인은 쓸 수 없다. orch board approval add ${args} 로 다시 올려 새로 승인받는다`,
  "지식 묶음은 보내기 명령이 확인함": (id) => `승인은 그대로 남아 있다. orch knowledge send --card ${id} --version <신호의 버전> 으로 보낸다`,
  "신호를 읽지 못함": () => "잠시 뒤 다시 확인한다. 계속 실패하면 실행하지 않고 사용자에게 알린다",
}

export const unmatchedNext = (id: string, pr: string): string =>
  `이 머지로 끝날 단계가 있으면 orch board step ${id} <번호> text "<줄 전체>" --on "${pr} merge", 없으면 orch board add-step ${id} "<PR 이 한 일>" --on "${pr} merge". stages 가 있는 항목은 --on 없이 남은 단계를 확인해 done 으로 끝낸다. 이 항목과 관계없는 PR 이면 orch board ignore ${id} ${pr} 로 뺀다`

export const idleNext = (id: string, step: string): string => {
  const number = /^(\d+)[.)]/.exec(step)?.[1] ?? "<번호>"
  return `worker 를 띄운다. 이미 PR 이 있으면 상태를 본다. 사건 단계가 아니고 사람 몫이면 orch board step ${id} ${number} ask 나 wait "<조건>"`
}

export const answerLeftNext = (id: string): string => `남은 줄이 질문이면 이어서 묻고, 할 일만 남았으면 orch board set ${id} doing 으로 바꾼다`
export const ANSWER_LEFT_NEXT = "이유를 고친 뒤 같은 명령을 다시 부른다. 이미 반영한 항목은 건너뛴다"
export const DISMISS_NEXT = "orch board show <항목> --json 으로 줄과 단계를 보고, 끝낼 일이면 단계나 항목을 먼저 고친다"
export const UNDO_NEXT = "orch board show <항목> 로 지금 줄을 확인하고 orch board step, set 으로 직접 고친다"
export const CLAIM_NEXT = "다른 쪽이 맡았으면 그쪽이 놓을 때까지 손대지 않는다. 조회 실패면 orch board claim <항목> --check 로 다시 본다"

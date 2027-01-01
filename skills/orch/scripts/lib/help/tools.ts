// init, dashboard, relay, test-times, distribute, fragments, paths, status, session, ci, pr, worktree, slot, question 묶음의
// 도움말과 `다음:` 규칙. 동작과 판정은 각 스크립트의 머리 주석이 설명한다.
import { REPLY_MAP_FORMAT, replyMapExamples } from "../../../../pr-review/scripts/review-map-help.ts"
import type { HelpDoc } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import { NAMES } from "../paths.ts"
import { shQuote } from "../py.ts"
import type { NextRule } from "./next.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더)"]
const RUN: [string, string] = ["--run", "코디네이터 Run(orch 실행기가 채운다)"]
const BOARD: [string, string] = ["--board", "보드 파일"]

export const QUESTION_CLOSE: HelpDoc = {
  command: "orch question close",
  purpose: "이미 답한 질문을 닫아 미답변 알림이 다시 나오지 않게 한다. 다른 맥의 질문에 답했을 때처럼 여기서 답을 확인할 수 없을 때 쓴다.",
  args: "<질문 id> --reason <이유>",
  options: [["--reason", "닫는 이유(필수)"]],
  exit: "0 닫았다, 1 저장 실패, 2 사용법 오류",
}

// `orch question --help` 의 동작 목록 뒤에 붙는 글. 코디네이터가 사용자에게 묻기 직전에 본다. 블록의 형식과 검사 규칙은 core/decision-blocks.ts 의 머리 주석에 있다
export const QUESTION_GUIDE = `사용자에게 묻기
  1. 답을 기다리는 결정은 다시 묻지 않는다. worker 가 전한 버튼, 순서, 화면 문구는 코드나 화면으로 확인한 뒤 전한다.
  2. 배경이나 비교가 길면 report 스킬로 \`$(orch paths previews)/decision-<질문 id>.html\` 을 먼저 만든다. 비교와 권장 이유를 담는다.
  3. 채팅에 아래 블록을 남긴다. 쉽게 쓰되 worker 의 블록은 배경까지 그대로 옮긴다.
     결정: 무엇을 정하는지 한 줄
     배경: 왜 지금 정해야 하는지 한 줄과 보고서 경로
     선택지:
     - 이름: 고르면 무엇이 달라지는지(둘 이상)
     권장: 이름. 이유
  4. 항목마다 배경, 선택지, 권장안과 이유를 먼저 보인다. 권장안은 첫 선택지에 (Recommended) 를 붙인다. 한 번에 4개씩 묻되 도구의 한도가 더 작으면 나눠 묻는다.
     Claude Code 에서는 AskUserQuestion 을 쓴다. Codex 에서는 현재 세션이 제공하는 구조화 질문 도구(예: functions.request_user_input_async)를 확인해 쓴다.
     다른 환경에서도 기본 질문 도구를 먼저 쓴다. 도구를 쓸 수 없을 때만 같은 내용으로 대화에서 묻는다.
  5. 비동기 호출 뒤에는 실제 답을 기다린다. 기본 선택을 답으로 기록하거나 다시 묻지 않는다.
     보드의 결정은 답을 받을 때마다 orch board answer 로 기록한다. worker 의 질문이면 orch worker send --reply-to 로 원래 질문에 답한다. 여럿이면 순서대로 D1=답, D2=답처럼 한 줄씩 쓴다.
외부 게시, 스펙 확인, real 쓰기는 orch board approval --help 대로 승인 카드부터 올린다. Claude Code 의 스펙 확인 카드는 훅이 올린다. 답을 받을 수 없으면 orch night add --section ask.
`

// `orch session --help` 의 동작 목록 뒤에 붙는 글. 코디네이터가 사용자에게 보고하기 직전에 본다
export const SESSION_GUIDE = `사용자에게 보고하기
  상태, 머지 결과, 스펙 확인, 이유나 질문이 있는 알림은 report 스킬로 HTML 한 파일을 만들어 띄운다. 채팅에는 경로와 한두 줄만 남기고 본문을 붙이지 않는다.
  파일은 \`$(orch paths previews)/<이름>.html\` 이고 같은 주제는 덮어쓴다.
    status: 진행, 대기, 막힘. wrapup 의 [오늘 끝낸 일], 이유와 질문이 있는 알림도 여기 담는다
    merge-<PR 번호나 항목 id>: 머지 결과와 남은 일. FINISH-FAIL 의 이유, 실패한 체크를 넘긴 이유와 대신 한 검증
    spec-<보드 항목 id>: 확인받을 스펙. 목표, 범위 밖, 요구사항 표, 결정 표, 설계로 넘길 것. 작성자(위임) 행과 대신 정한 결정(plan 스킬의 check_feature.ts --list-proxy-decisions)은 따로 짚는다
  아침 요약은 orch night morning 이 만든 파일에 orch night brief 로 핵심을 넣어 연다.
  채팅 한 줄로 끝내는 것: 할 일이 없는 확인, 루프 없이 띄운 이유, 지식 묶음의 개수.
  묻는 법은 orch question --help.
`

export const INIT: HelpDoc = {
  command: "orch init",
  purpose:
    '저장소를 읽어 orch 설정을 제안하고, 확인받은 변경만 적용한다. 순서: 옵션 없이 제안을 보고, --out "$(orch paths tmp)/init-confirm.json" 으로 확인 파일 초안을 만들고, 사용자에게 확인받은 값만 채우고, --apply 로 쓴다.',
  args: "[--repo DIR] [--json] [--out 파일] | [--repo DIR] --apply <확인 파일>",
  options: [REPO, ["--json", "제안과 초안을 JSON 으로"], ["--out", "확인 파일 초안을 저장소 밖에 쓴다"], ["--apply", "만든 뒤 설정과 공통 지시서가 안 바뀌었을 때만 쓴다"]],
  exit: "0 제안이나 적용 성공, 1 적용하지 않았거나 일부 거절, 2 사용법이나 파일 오류",
}

export const DASHBOARD: HelpDoc = {
  command: "orch dashboard",
  purpose: "실측 기록과 작업보드를 보는 로컬 화면을 127.0.0.1 에 띄운다. 작업보드 탭에서 메인 세션이 열린 저장소를 고른다. 터미널을 차지하며 Ctrl+C 로 끈다.",
  args: "[--port N]",
  options: [["--port", "포트(기본 7788)"]],
  exit: "0 Ctrl+C 로 끔, 1 포트 사용 중이나 시작 실패, 2 사용법 오류",
}

// `orch relay --help` 뒤에 붙는 글. 사람 없는 원격 인스턴스의 코디네이터가 시작할 때 읽는다(orch doctor 의 UNATTENDED 줄이 가리킨다)
export const RELAY_GUIDE = `사람 없는 원격 인스턴스의 코디네이터
  받는 일: 다른 인스턴스가 넘긴 기능만 한다. 단계는 가리지 않고, 사용자 결정이 남은 기능도 받는다. 띄우기와 머지는 다른 인스턴스와 같다.
  사용자에게 물을 것이 생기면 기능과 worker 는 그대로 두고 질문만 바로 relay ask 로 넘긴 인스턴스에 보낸다.
    worker 의 결정 질문과 스펙 확인 요청, 스펙에 없는 동작, 범위 변경, 삭제처럼 되돌리기 어려운 일, 사람 판단이 필요해 보류된 머지
  기술 판단(파일 위치, 함수 구성, 테스트 방식)은 묻지 않고 정한다.
  사용자가 이 세션에 직접 답하면 relay close 부터 부르고, RELAY-CLOSED-HERE 가 나온 뒤 worker 의 질문이면 orch worker send 로 전한다.
  기능은 사용자가 가져갈 때만 루프가 되돌린다. 스스로 되돌리지 않는다.
  세션이 다시 뜨면 orch loop start 를 부른다. 끊긴 worker 는 orch worker --help 의 순서로 띄운다.
하지 않는 것
  로컬 질문 도구. 볼 사람이 없어 세션이 멈춘다.
  다른 인스턴스의 터미널, 화면, 파일 읽기. 받은 기능을 또 넘기기(머신 설정에 distribute.instances 를 두지 않는다).
  계정 고르기와 로그인, 밤사이 기록(orch night). 대신 정하지 않고 relay ask 로 묻는다.
`

export const RELAY_ASK: HelpDoc = {
  command: "orch relay ask",
  purpose:
    "원격 인스턴스의 사용자 질문을 그 기능을 넘긴 인스턴스로 보낸다. 원격 인스턴스에서 부른다. 본문은 orch worker ask --help 의 결정 블록 4개까지다. confirm 은 작업 브랜치에 push 한 문서의 GitHub 주소와 목표, 범위 밖, 요구사항, 결정의 요약을 쓴다. 시안과 이 컴퓨터의 파일도 push 하고 GitHub 주소로 적는다. worker 의 질문이면 --dispatch 와 --message 를 준다. RELAY-SENT 면 답을 기다린다. 답은 루프가 worker 에게 전한다.",
  args: "<항목> [--kind decision|confirm] (--question 글 | --question-file 파일) [--dispatch d --message id] | <항목> --fallback | --revise <번호> (--question 글 | --question-file 파일)",
  options: [
    ["--kind", "decision(기본) 또는 confirm"],
    ["--question, --question-file", "질문 본문"],
    ["--dispatch, --message", "답을 전할 worker 와 그 질문 id. 함께 준다"],
    ["--fallback", "비공개 낱말에 두 번 걸렸을 때 고정 문장만 보낸다"],
    ["--revise", "열린 질문의 본문을 고친다"],
    REPO,
    BOARD,
    RUN,
  ],
  exit: "0 성공, 1 거절, 2 사용법 오류",
}

export const RELAY_CLOSE: HelpDoc = {
  command: "orch relay close",
  purpose: "원격 인스턴스에서 직접 받은 답으로 질문을 닫는다. 답을 적용하기 전에 부르고, RELAY-CLOSED-HERE 가 나온 뒤에만 그 답으로 진행한다.",
  args: "<번호> [--by session|worker] (--answer 글 | --answer-file 파일)",
  options: [["--by", "session(기본) 또는 worker"], ["--answer, --answer-file", "받은 답"], REPO, BOARD, RUN],
  exit: "0 성공, 1 거절, 2 사용법 오류",
}

export const RELAY_ANSWER: HelpDoc = {
  command: "orch relay answer",
  purpose: "맥에서 받은 원격 질문에 답을 보낸다.",
  args: "<번호> (--answer 글 | --answer-file 파일) [--followup] [--via chat|card]",
  options: [["--answer, --answer-file", "답"], ["--followup", "질문을 열어 둔 채 보내는 추가 답"], ["--via", "답을 받은 곳(chat 또는 card)"], REPO, BOARD, RUN],
  exit: "0 성공, 1 거절, 2 사용법 오류",
}

export const RELAY_SHOW: HelpDoc = {
  command: "orch relay show",
  purpose: "질문 기록 하나를 JSON 한 줄로 낸다.",
  args: "<번호> [--delivered]",
  options: [["--delivered", "원격 인스턴스에서 답을 worker 에게 직접 전했다고 적는다"], REPO, BOARD, RUN],
  exit: "0 성공, 1 기록 없음, 2 사용법 오류",
}

export const RELAY_STATUS: HelpDoc = {
  command: "orch relay status",
  purpose: "끝나지 않은 질문 기록을 한 줄씩 낸다.",
  args: "",
  options: [REPO, BOARD, RUN],
  exit: "0 성공, 2 사용법 오류",
}

export const TEST_TIMES_RECORD: HelpDoc = {
  command: "orch test-times record",
  purpose: "테스트 시간 기록을 더한다. 로컬 전체 실행기(scripts/run-tests.ts)가 부르므로 사람이 부를 일은 드물다. CI 결과를 직접 더할 때는 --source ci 를 쓴다.",
  args: "--probe | --source local --summary 파일 [--machine JSON] | --source ci --run-id ID --summary 파일… [--format run-tests|junit] [--sha SHA] [--at ISO] [--repo DIR]",
  options: [
    ["--probe", "지금 맥 상태를 JSON 으로"],
    ["--source", "local 또는 ci"],
    ["--summary", "요약 파일. ci 는 shard 마다 여러 번"],
    ["--machine", "--probe 가 낸 JSON"],
    ["--run-id", "CI 실행 id"],
    ["--format", "run-tests 또는 junit(기본 설정 test_times.format)"],
    ["--sha", "커밋"],
    ["--at", "ISO 시각"],
    REPO,
  ],
  exit: "0 성공, 1 끊긴 요약, 2 사용법이나 설정 오류",
}

export const TEST_TIMES_TOP: HelpDoc = {
  command: "orch test-times top",
  purpose: "CI 기록의 최근 중앙값이 큰 테스트를 낸다. 줄이기 전후 시간은 orch test-times bench 로 잰다.",
  args: "[--limit N] [--repo DIR]",
  options: [["--limit", "줄 수"], REPO],
  exit: "0 성공, 2 사용법이나 설정 오류",
}

export const TEST_TIMES_CHECK: HelpDoc = {
  command: "orch test-times check",
  purpose: "상주 루프와 같은 느린 테스트 판단을 낸다. 보드와 알림은 건드리지 않는다.",
  args: "[--repo DIR]",
  options: [REPO],
  exit: "0 성공, 2 사용법이나 설정 오류",
}

export const TEST_TIMES_BENCH: HelpDoc = {
  command: "orch test-times bench",
  purpose: "고치기 전(기준 커밋)과 뒤(작업 폴더)에서 같은 명령을 번갈아 돌려 시간, CPU 시간, 통과 수를 표로 낸다.",
  args: "[--base REF] [--runs N] [--repo DIR] [--keep] [--no-slot] -- <명령...>",
  options: [
    ["--base", "기준 커밋(기본 origin/main)"],
    ["--runs", "쪽마다 돌릴 횟수(기본 3)"],
    ["--repo", "저장소(기본 작업 폴더의 git 최상위)"],
    ["--keep", "기준 복사본을 남긴다"],
    ["--no-slot", "orch slot heavy 를 거치지 않는다"],
  ],
  exit: "0 모두 성공, 1 실패한 실행 있음, 2 사용법 오류나 기준 복사본 실패",
}

// `orch distribute --help` 뒤에 붙는 글. 넘기는 명령은 board 묶음에 있어 길을 알리고, 상대를 등록하는 순서를 적는다
export const DISTRIBUTE_GUIDE = `다른 인스턴스에 기능 넘기기
  distribute.enabled 를 켠 저장소는 띄우기 대기에 오래 남은 기능을 루프가 넘긴다. 직접 넘기는 순서는 orch board handoff --help 에 있다.
  넘긴 기능의 질문은 RELAY-QUESTION 알림으로 온다. 기능을 되가져오려면 orch board handoff --pull <인계 번호>.
  오가는 것은 orch 의 메시지뿐이다. 다른 인스턴스의 터미널, 화면, 파일을 읽거나 ssh 로 접속하지 않는다. 막는 훅과 래퍼는 사용자 셸과 다른 에이전트를 보지 못하므로 그때도 지킨다.
상대 등록(칸은 scripts/lib/distribution/ 의 machine-policy.schema.ts 와 repo-peers.schema.ts)
  1. 사용자가 양쪽의 ~/.config/orch/peer-boundary.json 에 owner, self, 상대(peers), 허용 저장소(repos)를 적는다. 사람 없는 인스턴스는 repos 에 match: "environment", peers 에 devices 를 둔다. 다시 페어링하면 이름과 id 를 고친다.
  2. 코디네이터가 $(orch paths root)/peer-boundary.json 의 peers 에 상대를 적는다. coordinator 는 run: 이 아니라 term_ 주소다.
  3. 새 세션에서 \`node "$(dirname "$(command -v orca)")/multi-mac-check.ts"\` 가 모두 OK 일 때까지 고친다. 양쪽에서 한 뒤 테스트 메시지를 보내 본다.
`

export const DISTRIBUTE_STATUS: HelpDoc = {
  command: "orch distribute status",
  purpose: "이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능을 인스턴스마다 낸다. 읽기만 한다. 넘기기는 상주 루프가 한다.",
  args: "[--json]",
  options: [["--json", "JSON"]],
  exit: "0 성공, 2 사용법 오류",
}

export const FRAGMENTS_SYNC: HelpDoc = {
  command: "orch fragments sync",
  purpose: "워크트리의 AGENTS.md 와 표지가 든 추적 Markdown 에 공통 지침 조각을 맞춘다. 기본은 차이 미리보기다.",
  args: "[--repo DIR] [--apply]",
  options: [
    ["--repo", "대상 워크트리(기본 작업 폴더)"],
    ["--apply", "파일을 고친다"],
  ],
  exit: "0 성공, 2 오류",
}

export const PATHS: HelpDoc = {
  command: "orch paths",
  purpose: `orch 작업 폴더의 절대경로 한 줄을 낸다. 이름: root, board, tmp, ${Object.keys(NAMES).join(", ")}, state/<상태 파일>. tmp 는 터미널마다 같은 임시 폴더다. check 는 옛 구조가 남았는지 본다. layout 은 상태 파일이 옛 위치(state/)와 용도별 폴더(store/) 가운데 어디 있는지 보고, layout revert 는 옛 위치로 되돌리고 자동 옮기기를 끄며, layout enable 은 다시 켠다. 옮기는 일은 상주 루프가 스스로 한다. 되돌리려면 상주 루프와 머지 큐를 먼저 멈춘다. folder 는 작업 폴더의 이름이 .orch 와 .foreman 가운데 무엇인지와 옮기지 못하는 이유를 낸다. folder try 는 이 저장소의 작업 폴더를 .foreman 으로 옮기고, folder revert 는 되돌린 뒤 스스로 옮기지 않게 보류하며, folder enable 은 보류만 푼다. 상주 루프가 돌면 루프에 맡긴다. folder scan <폴더> 는 Orca 에 없는 저장소를 이동 대상에 더하고, folder ignore-session <pid> 는 쓰지 않는 옛 버전 세션을 확인에서 뺀다.`,
  args: "<이름> [--repo DIR] [--ensure] | layout [revert|enable] [--repo DIR] | folder [try|revert|enable|scan <폴더>|ignore-session <pid>] [--repo DIR]",
  options: [REPO, ["--ensure", "폴더를 만들고 git 이 루트를 무시하게 한다"]],
  exit: "0 냈다, 2 사용법 오류이거나 옛 구조가 남았다, 3 도는 일 때문에 되돌리지 않았거나(layout revert) 옮기거나 되돌리지 않았다(folder)",
}

export const STATUS: HelpDoc = {
  command: "orch status",
  purpose: "상주 루프, 메인 Run, worker, 보드를 판정 줄로 낸다. 읽기만 한다. STALLED 와 STAGE 는 멈춘 worker 와 멈춘 보드 단계다.",
  args: "[--repo DIR] [--run ID]...",
  options: [REPO, ["--run", "볼 Run. 여러 번 줄 수 있다(기본 루프에 등록된 Run)"]],
  exit: "0 읽었다, 1 일부를 읽지 못했다, 2 사용법이나 설정 오류",
}

export const SESSION_WRAPUP: HelpDoc = {
  command: "orch session wrapup",
  purpose:
    "세션 마무리. 메인 세션의 탭을 닫기 전에 부른다. 탭만 닫으면 루프가 남아 요청이 그 Run 으로 계속 간다. 끝난 워크트리와 브랜치를 정리하고, 부른 Run 에 남은 일이 없으면 상주 루프를 끄고, 보고 묶음을 낸다. 처음에는 --force 없이 부른다. " +
    "이어서 대화에서 적지 않은 지식을 orch knowledge add --criteria-checked 로 적고 orch knowledge bundle 을 부른다. KNOWLEDGE-BUNDLE 줄이 있을 때만 미리보기와 승인 카드를 만들고, 사용자가 승인한 뒤에만 보낸다. " +
    "묶을 후보가 없거나 보류만 있으면 카드 안내 없이 넘어간다. 준비나 등록이 실패하면 이유를 따로 보고하고, 이 명령의 루프 상태와 종료 코드는 그대로 쓴다. 출력의 묶음은 나온 차례대로 한 번 보고한다.",
  args: "[--repo DIR] [--force]",
  options: [REPO, ["--force", "남은 일이 있어도 루프를 끈다. worker 와 큐는 멈추지 않는다. 사용자가 고른 뒤에만 붙인다"]],
  exit: "0 루프를 껐거나 없거나 다른 Run 때문에 남겨 뒀다, 1 일부 실패, 2 사용법 오류, 3 남은 일이 있어 끄지 않았다, 4 Run 에 묶이지 않았다",
}

export const CI_LOG: HelpDoc = {
  command: "orch ci log",
  purpose:
    "실패한 CI job 의 로그에서 실패 줄을 보인다. 실행이 끝나기 전에도 된다. 인자가 없으면 지금 브랜치의 PR 이다. --rerun 은 실행이 끝나기를 기다렸다가 실패 job 을 다시 돌린다. 워크트리에서는 지시서의 ci-rerun 허락이 있어야 한다.",
  args: "[<PR> | <job 주소>] [--job <job 번호 또는 주소>] [--rerun [--max-wait 초]]",
  options: [
    ["--job", "job 번호는 이 옵션으로만 받는다"],
    ["--rerun", "실패 job 을 다시 돌린다"],
    ["--max-wait", "--rerun 이 기다리는 한도(기본 540초). 넘으면 WAITING 과 NEXT 를 내고 3"],
  ],
  exit: "0 보였거나 다시 돌렸다, 1 조회나 재실행 실패 또는 거절, 2 사용법 오류, 3 실패가 없음(NO-FAILED), 아직 진행 중, --rerun 대기 한도 초과",
}

export const PR_REPLY: HelpDoc = {
  command: "orch pr reply",
  purpose: `자기 PR 의 리뷰 스레드에 회신하고 해결한다.\n받는 꼴: ${REPLY_MAP_FORMAT}\n${replyMapExamples("orch pr reply")}`,
  args: "--pr <N> <회신 map> [--resolve (--fix-commit SHA | --no-fix)] [--dry-run] [--repo owner/repo]",
  options: [
    ["--pr", "PR 번호"],
    ["--map", "회신 map 파일(위치 인자로도 준다. - 는 표준 입력)"],
    ["--resolve", "스레드를 해결한다"],
    ["--fix-commit", "고친 커밋의 40자리 SHA"],
    ["--no-fix", "고치지 않고 근거만 회신해 닫는다"],
    ["--dry-run", "달지 않고 확인한다"],
    ["--repo", "owner/repo"],
  ],
  exit: "0 성공, 1 GitHub 호출 실패, 2 사용법 오류, 3 확인이 필요해 아무것도 달지 않았다(코디네이터에게 묻는다)",
}

// `orch worktree --help` 의 동작 목록 뒤에 붙는 글. PR 전 검증을 하위 에이전트에게 맡길 때 지시에 넣는다
export const WORKTREE_GUIDE = `검증을 하위 에이전트에게 맡길 때
  git worktree add 를 직접 쓰지 않는다. 하위 에이전트가 끊겨도 정리가 알아서 지우려면 verify-add 의 기록이 있어야 한다.
  지시에 아래를 넣는다. <이름> 은 PR 이나 브랜치를 알아볼 짧은 이름, <커밋> 은 검증할 head 의 SHA 다.
    검증할 워크트리는 \`orch worktree verify-add --name <이름> --sha <커밋>\` 으로 만들고, 출력의 VERIFY-WORKTREE 줄의 경로에서 일한다.
    의존성은 그 안에서 lockfile 로 설치한다. 다른 워크트리의 의존성 폴더를 링크하거나 빌려 쓰지 않는다.
    코드를 고치거나 커밋하지 않는다. 끝나면 결과와 상관없이 워크트리 밖에서 \`orch worktree verify-remove --name <이름>\` 으로 지운다.
PR 을 합쳐 보거나 검토할 때
  git worktree add 대신 \`orch worktree temp-add\` 로 만든다. 언제까지 쓰는지 기록이 남아, 정리가 아직 쓰는 워크트리로 알아본다.
`

export const VERIFY_ADD: HelpDoc = {
  command: "orch worktree verify-add",
  purpose: "검증 하위 에이전트가 볼 detached 워크트리를 만들고 기록한다. 의존성은 그 워크트리에서 따로 설치한다. 끝나면 verify-remove 로 지운다.",
  args: "--name <이름> --sha <커밋> [--repo DIR]",
  options: [["--name", "워크트리 이름"], ["--sha", "커밋이나 브랜치"], REPO],
  exit: "0 만들었다, 1 만들지 못했다, 2 사용법 오류",
}

export const VERIFY_REMOVE: HelpDoc = {
  command: "orch worktree verify-remove",
  purpose:
    "verify-add 가 만든 워크트리를 지운다. 기록이 없거나, 지우면 잃을 커밋이 있거나, HEAD 를 옮긴 뒤 추적 파일을 고쳤거나, 안에 다른 워크트리가 있으면 거부한다. 움직인 HEAD 나 로컬 브랜치에 없는 거쳐 간 커밋은, 지금 있는 원격 추적 브랜치에도 없으면 원격을 받지 않고 거부한다. 있으면 원격을 받아 받은 브랜치에 있을 때만 지운다.",
  args: "--name <이름> [--repo DIR]",
  options: [["--name", "워크트리 이름"], REPO],
  exit: "0 지웠거나 이미 없다, 1 거부하거나 실패, 2 사용법 오류",
}

export const TEMP_ADD: HelpDoc = {
  command: "orch worktree temp-add",
  purpose:
    "PR 을 합쳐 보거나 검토할 임시 detached 워크트리를 만들고 용도와 끝나는 조건을 기록한다. PR 이 열려 있거나 dispatch 가 살아 있을 때만 만든다. 다 쓰면 git worktree remove 로 지운다. 조건이 끝났는데 남아 있으면 정리가 기록하고 하루 뒤부터 알린다.",
  args: "--name <이름> --sha <커밋> --for <PR 번호|dispatch id> --reason <용도> [--repo DIR]",
  options: [
    ["--name", "워크트리 이름"],
    ["--sha", "40자리 커밋 해시나 브랜치, 태그의 이름. HEAD, 짧은 해시, main~1 같은 것은 git rev-parse 로 얻은 해시로 준다. origin/<브랜치> 는 원격의 지금 끝과 같을 때만 받는다"],
    ["--for", "끝나는 조건. PR 하나나 dispatch 하나"],
    ["--reason", "무엇에 쓰는지 한 줄"],
    REPO,
    RUN,
  ],
  exit: "0 만들었다, 1 만들지 못했다, 2 사용법 오류",
}

// `orch slot --help` 의 동작 목록 뒤에 붙는 글. 감쌀 명령과 저장소 설정을 고르는 법이다
export const SLOT_GUIDE = `무거운 검사
  빌드, 전체 검사, 브라우저 검사는 \`orch slot heavy -- <명령>\` 으로 감싼다. 대기열은 컴퓨터에 하나이고 모든 저장소의 worker 가 함께 쓰므로 동시에 걸어도 차례로 돈다.
  대기가 도구의 시간 제한을 넘을 수 있으니 백그라운드로 띄우고, worker 는 결과를 받은 뒤 턴을 끝낸다.
  설정이 없으면 모든 명령이 자리 하나를 쓴다. 저장소마다 heavy 절에 나눠 적는다. 예시는 \`orch config show --all heavy\`
    다른 검사와 겹치면 안 되는 전체 CI: exclusive. 로컬 스택 기동처럼 오래 걸리는 일: long. 가벼운 명령: light
  동시에 도는 수는 \`orch config show --machine capacity\` 의 slot_max 와 CPU 여유 기준이 정한다. CPU 를 늘 쓰는 프로세스가 있으면 검사가 하나씩만 도니 open_cpu, close_cpu 를 낮춘다. 메모리가 작아 오래 기다리면 min_mem(기본 35%)을 낮춘다.
  메모리 한도가 있는 서버에서는 heavy.memory_gb 에 명령마다 필요한 GB 를 적는다.
감싸지 않은 명령 막기
  heavy.require_slot 에 맞는 명령을 감싸지 않고 부르면 Claude 의 Bash 훅이 막는다. 적는 법과 예시는 \`orch slot heavy --help\`
원격 실행
  설정 remote 절을 두면 맞는 명령을 다른 컴퓨터에서 돌린다. \`orch config show --all remote\`
  package.json 이 하위 폴더에만 있으면 remote.deps 에 그 폴더를 적는다(예: "deps": ["web"]). npm 과 pnpm 을 lock 파일로 구분해 설치한다.
큰 이미지 빌드
  여러 저장소가 Docker VM 하나를 함께 쓴다. \`orch slot docker -- <빌드 명령>\` 으로 감싼다.
`

export const SLOT_HEAVY: HelpDoc = {
  command: "orch slot heavy",
  purpose:
    "빌드, 전체 테스트, 브라우저 검사 같은 무거운 명령을 맥 공용 대기열에서 돈다. 짧은 검사와 오래 걸리는 일은 다른 줄에 서고, 줄 안에서는 온 순서를 지킨다. 바뀐 파일이 모두 Markdown 이면 저장소가 무겁다고 적지 않은 짧은 검사는 30분 안에 온 검사보다 먼저 돈다. 스스로 대기열을 거치는 명령은 다시 감싸지 않는다. `--` 뒤의 옵션은 감싼 명령의 것이다.\n" +
    "저장소 설정 heavy.require_slot 에 맞는 명령을 감싸지 않고 부르면 Claude 의 Bash 훅이 막는다. 이어 쓴 명령은 하나씩 보고, heavy.light 에 맞으면 막지 않는다. `grep` 의 인자까지 막지 않게 `^` 로 명령 맨 앞에 맞춘다. 예:\n" +
    '  "require_slot": ["^(\\\\S*/)?gradlew(\\\\s|$)", "^(bun|pnpm|npx) (run )?(playwright test|test:(browser|e2e))"]\n' +
    '  "light": ["^(\\\\S*/)?gradlew( (--version|--stop|help))+$"]\n' +
    "메모리 한도(cgroup)가 있는 서버에서는 heavy.memory_gb 에 적은 GB 로 시작을 판단한다. 읽는 법은 `orch config show --all heavy`. 메모리로 15분 넘게 막히면 메인 세션에 한 번 알린다.",
  args: "[--exclusive] [--long] [--slot-dir DIR] [--slots N] -- <명령>",
  options: [
    ["--exclusive", "혼자 돈다"],
    ["--long", "로컬 스택 기동처럼 오래 걸리는 일의 줄에 선다. 늘 그런 명령은 heavy.long 설정에 둔다"],
    ["--slot-dir", "맥 공용이 아닌 대기열. 테스트와 진단에만 쓴다"],
    ["--slots", "--slot-dir 대기열의 자리 수"],
  ],
  exit: "명령의 종료 코드, 1 대기열이나 메모리 실패, 2 인자나 설정 오류, 124 대기 초과, 127 명령 없음",
}

export const SLOT_MEM: HelpDoc = {
  command: "orch slot mem",
  purpose:
    "메모리에 여유가 생길 때까지 기다린 뒤 명령을 돈다. slot heavy 가 자동으로 부르므로 따로 부를 일은 드물다. 기준 환경 변수(기본값): MIN_FREE_PCT(머신 설정 capacity.min_mem, 35), EASY_FREE_PCT(capacity.min_mem 보다 2 높은 값, 37), MAX_SWAP_MB(10240), MAX_WAIT(3600초), POLL(30초). 메모리 한도가 있는 서버에서 slot heavy 가 heavy.memory_gb 의 값을 넘기면 % 대신 그 값으로 판단한다.",
  args: "-- <명령>",
  options: [],
  exit: "명령의 종료 코드, 1 시간 초과나 조회 실패, 2 필요한 메모리가 한도보다 큼, 126 명령 실행 불가, 127 명령 없음",
}

export const SLOT_DOCKER: HelpDoc = {
  command: "orch slot docker",
  purpose:
    "큰 이미지 빌드를 한 번에 하나씩, Docker VM 에 디스크와 메모리 여유가 있을 때 시작한다. 겹치면 디스크가 차거나 메모리 부족(137)으로 죽는다. 오래 걸리니 백그라운드로 띄운다. 빌드가 쓸 크기를 알면 --min-disk, --min-mem 을 올린다.",
  args: "[--min-disk GB] [--min-mem GB] [--wait 초] -- <빌드 명령>",
  options: [
    ["--min-disk", "VM 여유 디스크 GiB(기본 20)"],
    ["--min-mem", "VM 여유 메모리 GiB(기본 2)"],
    ["--wait", "기다리는 한도 초(기본 1800)"],
  ],
  exit: "명령의 종료 코드, 1 VM 을 읽지 못함, 2 인자 오류, 124 시간 초과",
}

// 거절이나 사람이 이어서 할 일이 있는 줄의 할 일. 줄이 이미 말하는 것은 넣지 않는다
export const INIT_NEXT: NextRule[] = [
  [/^INIT-DRAFT (.+)$/, (m) => `사용자에게 확인받아 파일을 고친 뒤 \`orch init --apply ${shQuote(m[1])}\``],
  [/^INIT-INVALID /, "확인 파일을 고쳐 --apply 를 다시 부른다"],
  [/^INIT-REJECTED /, "이유를 해결하고 `orch init` 으로 새 제안을 받는다"],
  [/^INIT-MISSING /, "그 값을 확인받아 확인 파일에 채운다"],
  [/^INIT-MANUAL /, "그 파일을 직접 고친다"],
]

export const RELAY_NEXT: NextRule[] = [
  [/^RELAY-REFUSED /, "이유를 해결한다. 기록은 `orch relay status` 로 본다"],
  [/^RELAY-SAME /, "같은 질문이 이미 열려 있어 답을 받을 worker 만 바꿨다. 답을 기다린다"],
  [/^RELAY-CLOSED-HERE /, "받은 답으로 이어 간다. 코디네이터가 닫은 worker 의 질문이면 답을 worker 에게 전한다"],
  [/^MISSING /, "빠진 결정의 답을 모두 적어 다시 보낸다"],
]

export const TEST_TIMES_NEXT: NextRule[] = [
  [/^TEST-TIMES-INCOMPLETE/, "끝 줄까지 있는 요약을 shard 마다 모두 주어 다시 부른다"],
  [/^TEST-TIMES-SLOW /, "동작을 바꾸지 않고 줄인다. 전후 시간은 `orch test-times bench` 로 재고 줄인 확인은 PR 에 적는다"],
  [/^TEST-TIMES-NONE test_times\.workflow/, "코디네이터가 `orch config set test_times.workflow <workflow 파일 이름>` 을 정한다"],
]

export const FRAGMENT_NEXT: NextRule[] = [
  [/^FRAGMENT-PREVIEW /, "차이를 보고 `orch fragments sync --apply` 를 부른다"],
  [/^FRAGMENT-INVALID /, "그 파일의 조각 표지를 고친다"],
]

export const STATUS_NEXT: NextRule[] = [
  [/^LOOP-DEAD /, "메인 터미널에서 `orch loop start` 를 부른다"],
  [/^LOOP-STALE /, "`orch doctor` 가 낸 명령을 따른다"],
  [/^MAIN-UNKNOWN /, "Orca 가 켜져 있는지 확인하고 다시 부른다"],
  [/^MAIN-NONE stale=-$/, "이 세션이 메인을 맡을 것이면 `orch loop start` 를 부른다"],
  [/^MAIN-NONE /, "이 세션이 메인을 맡을 것이면 MAIN-REBIND 줄의 명령을 부른다"],
  [/^OLD-RUN-WORKER run=(\S+) /, (m) => `보고 전문은 \`orca orchestration inbox --terminal run:${m[1]} --full\`. worker 가 쉬면 메인 세션에서 \`orch loop start\` 를 다시 불러 옮긴다`],
  [/^REQUESTS open=[1-9]/, "`orch request list --open` 으로 본다"],
  [/^SKIP-(?:WORKERS|STAGES) /, "Orca 가 켜져 있는지 확인하고 다시 부른다"],
  [/^SKIP-(?:BOARD|FOLLOWUPS) /, "이유가 가리키는 파일을 고친다"],
  [/^FOLLOWUPS open=/, "아래 항목을 처리하고 `orch followup done <PR>` 로 닫는다"],
]

export const WRAPUP_NEXT: NextRule[] = [
  [/^BUSY /, "[남은 일]을 끝내고 다시 부른다. 사용자가 강제로 끄라고 했을 때만 --force 를 붙인다"],
  [/^UNBOUND /, "Run 에 묶인 터미널에서 다시 부르거나 `orch loop stop --all` 로 끈다"],
  [/^FAILED /, "이유를 해결하고 `orch session wrapup` 을 다시 부른다"],
]

export const CI_NEXT: NextRule[] = [
  [/^ERROR /, "원인을 해결하고 같은 명령을 다시 부른다. 로그인 오류면 `gh auth status` 를 본다"],
  [/^NO-FAILED .*진행 중 [1-9]/, "CI 가 끝난 뒤 다시 부른다"],
  [/^EXTERNAL /, "그 주소에서 실패 이유를 본다. orch 는 다시 돌리지 못한다"],
]

export const WORKTREE_NEXT: NextRule[] = [
  [/^VERIFY-WORKTREE-UNRECORDED /, "`git worktree list` 로 누가 쓰는지 확인한다"],
  [/^TEMP-WORKTREE-LEFT /, "남은 폴더와 `git worktree list` 를 확인하고 직접 지운다"],
  [/워크트리를 (?:만들지|지우지) 못했다/, "`git worktree list` 로 상태를 확인하고 다시 부른다"],
]

export const SLOT_NEXT: NextRule[] = [
  [/wait_idle 대기가 /, "그 프로세스가 끝난 뒤 같은 명령을 다시 부른다"],
  [/^\d+초를 기다려도 시작할 수 없어 빌드하지 않는다\. 다른 이미지 빌드가 돌고 있다/, "그 빌드가 끝난 뒤 다시 부른다"],
  [/^\d+초를 기다려도 시작할 수 없어 빌드하지 않는다/, "자기 작업이 만든 이미지만 지우고 다시 부른다. 다른 작업의 이미지는 지우지 않고 코디네이터에게 알린다"],
  [/^mem-gate: (?:timeout|memory probe failed)/, "메모리를 쓰는 다른 일이 끝난 뒤 다시 부른다"],
]

// 규칙에 맞는 줄에 `다음:` 을 붙인다. 들여 쓴 줄은 그대로 둔다
export function next(line: string, rules: NextRule[]): string {
  if (/^\s/.test(line)) return line
  const action = nextAction(line, rules)
  // 판정 낱말 하나뿐인 줄과 주소로 끝나는 줄에는 마침표를 붙이지 않는다. 낱말이나 주소가 달라진다
  if (action !== null && (!/\s/.test(line) || /https?:\/\/\S+$/.test(line))) return `${line} 다음: ${action}`
  return withNext(line, action)
}

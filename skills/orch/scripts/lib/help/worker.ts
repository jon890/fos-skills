// worker 묶음의 도움말. 코디네이터가 worker 를 띄우고 답하고 이어 맡기는 명령과, worker 가 묻고 보고하는 명령이다.
// 띄우기 출력의 `다음:` 규칙도 여기 둔다. 출력 줄의 뜻과 내부 동작은 scripts/worker/ 의 각 파일 머리 주석에 있다.
import type { HelpDoc } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import type { NextRule } from "./next.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 주 checkout)"]
const RUN: [string, string] = ["--run", "Run(기본 이 터미널의 Run)"]
const DISPATCH: [string, string] = ["--dispatch", "대상 dispatch"]
const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 쓴다"]
const ACKS: [string, string][] = [
  ["--dirty-ack", "이유. 커밋 안 된 변경을 새 worker 가 이어받는다"],
  ["--lint-ack", "이유. spec-lint 가 막은 지시서로 띄운다"],
  ["--grade-ack", "이유. 낮은 리뷰 모델로 띄운다"],
]
const IMPL: [string, string] = ["--impl-agent", "리뷰할 PR 을 구현한 제공자"]
const WATCH: [string, string] = ["--watch", "시작을 지켜볼 초"]

// `orch worker --help` 의 동작 목록 뒤에 붙는 글. 명령 여럿을 이어서 쓰는 순서다
export const WORKER_GUIDE = `띄운 결과
  LAUNCH-EFFECTIVE 가 실제 모델이다. candidateOverride 는 한도 등으로 바꾼 이유, generation 은 세대를 바꾼 기록이다. service tier 가 priority 면 사용량이 는다.
끊긴 worker 다시 띄우기
  1. 끊겼으면 resume, 한도로 멈췄으면 relaunch 가 먼저다. relaunch 전에도 2, 3 을 하고, 4 와 5 는 relaunch 가 대신한다.
  2. 워크트리의 git log 와 git status 로 남은 커밋과 변경을 본다. 변경은 버리지 않는다.
  3. 지시서에 「재개」 절을 더한다. 끝난 커밋, 남은 변경, 다음 할 일, 앞 worker 의 회신, 사용자 결정, 답 없는 질문의 번호를 옮겨 적는다. 새 worker 는 앞 대화를 모른다. 임시 폴더를 가리키지 않는다.
  4. \`orca orchestration task-list --run <Run> --json\` 의 Task 상태로 고른다. launch 에는 --spec 을 함께 주고, 커밋 안 된 변경을 이어받으면 --dirty-ack <이유> 도 준다.
     ready: launch --task <Task>
     failed, blocked: launch --task <Task> --retry-of <마지막 dispatch>
     dispatched: 띄우지 않고 send. 사용자가 포기하기로 했을 때만 worker-abandon 하고, 에이전트가 멈췄고 Task 가 ready 인지 본 뒤 띄운다.
  5. 새 worker 가 뜬 뒤 옛 dispatch 를 \`orca orchestration worker-release --dispatch <id>\` 로 닫는다. 닫히지 않으면 orch cleanup --help 를 따른다.
  다시 띄우지 않으면 \`orca orchestration task-update --id <Task> --status failed --result cancelled\`.
`

export const LAUNCH: HelpDoc = {
  command: "orch worker launch",
  purpose:
    "지시서를 검사하고 워크트리를 만들어 worker 를 띄운다. 후속 지시는 orch worker send --spec, 끊긴 worker 는 orch worker resume 이 먼저다. `--` 뒤를 비우면 지시서의 worker 칸을 쓴다. 다른 조합은 거부한다.",
  args: "--spec <지시서> (--name <이름> | --worktree <폴더> | --task <Task>) [옵션] [-- <worker 인자>]",
  options: [
    ["--spec", "지시서"],
    ["--name, --base", "새 워크트리 이름, 갈라낼 브랜치"],
    ["--worktree", "기존 워크트리"],
    ["--resume-remote", "원격의 지시서 branch 를 이어받는다"],
    ["--task", "다시 띄울 Task"],
    ["--retry-of", "실패한 dispatch(--task)"],
    ["--origin, --continued-from, --follows", "returned 나 stopped, 앞 dispatch, 까닭 없는 앞 dispatch"],
    ["--limited-provider", "이번에 건너뛸 제공자"],
    ["--no-pr", "PR 없는 일. 다시 띄울 때도 준다"],
    ["--open-pr-ack", "초과 이유"],
    ["--preflight", "검사만(--task)"],
    WATCH,
    ...ACKS,
    IMPL,
    RUN,
    REPO,
    NOT_MAIN,
  ],
  exit: "0 띄움이나 대기, 1 거부나 실패, 2 사용법 오류, 3 터미널을 이어 쓸 수 없다, 4 쓸 수 없는 모델이나 effort, 5 지시서 검사가 막았다",
}

export const SEND: HelpDoc = {
  command: "orch worker send",
  purpose:
    "worker 에게 답이나 지시를 보내고 깨운다. 사용자가 정할 질문은 먼저 묻고, 답을 그대로 보낸다. 질문의 답은 --reply-to, 무관한 지시는 --no-reply. 끝난 worker 에게는 --spec 으로 새 일만 준다. 끝난 worker 의 막힘에는 답하지 않고 orca orchestration worker-release 로 닫는다.",
  args: "--dispatch <id> (--body <글> | --body-file <파일> | --spec <지시서>) [옵션]",
  options: [
    ["--dispatch", "대상 dispatch 나 클라우드 작업 id"],
    ["--body, --body-file", "보낼 글. 결정 블록이 여럿이면 `D1=<답>` 을 블록 순서대로 한 줄씩. 사용자가 스펙을 확인했으면 `사용자 확인: YYYY-MM-DD`"],
    ["--reply-to", "답할 질문 id"],
    ["--no-reply", "질문에 연결하지 않는다"],
    ["--spec", "후속 지시서. 충돌과 리뷰 반영은 PR 을 만든 worker 에게"],
    ["--fix-pr", "PR 을 Draft 로 바꾸고 수정을 요청한다. 준비됨 보고가 Draft 를 푼다. 취소하면 직접 Ready 로 바꾼다"],
    ["--take-over", "--fix-pr 의 요청을 다른 worker 에게 넘긴다"],
    ["--hold", "기다릴 조건. 다음 메시지까지 재촉하지 않는다"],
    ["--note, --origin", "--spec 에 붙일 말, returned 나 stopped"],
    ["--agent, --model, --effort", "새로 띄울 때의 조합"],
    RUN,
    NOT_MAIN,
  ],
  exit: "0 전달했다, 1 거절이나 띄우기 실패, 2 사용법, 지시서 오류, 3 끝난 worker, 4 갔는지 모름, 5 Orca 오류, 이어 띄우는 중, 다른 dispatch 가 이어받음, 다른 worker 의 질문, 6 한도 화면, 선택 창, Codex 주간 상한",
}

export const SCREEN: HelpDoc = {
  command: "orch worker screen",
  purpose: "worker 터미널의 화면이 작업 중인지, 입력을 기다리는지 한 낱말로 낸다. 화면 글은 orca terminal read 로 본다.",
  args: "<터미널>",
  options: [],
  exit: "0 읽었다, 2 사용법 오류, 5 Orca 오류",
}

// 준비됨 보고에서 needed 를 고르는 기준. 거절 출력과 도움말이 같은 글을 쓴다. 공통 지시서 틀(templates/spec-common.md)의 ready-status 규칙과 뜻이 같다
export const NEEDED_WHEN = "검증을 요청하겠다고 했거나, 직접 확인하지 못한 요구사항이나 위험이 남았으면 needed 다"

export const REPORT: HelpDoc = {
  command: "orch worker report",
  purpose: "worker 가 코디네이터를 깨워 보고한다. 0 이면 턴을 끝낸다.",
  args: "(--ready <PR> --verification needed|not-needed [--head <SHA>] [--body <덧붙임>] | --body <본문> | --body-file <파일>) [옵션]",
  options: [
    ["--ready", "`준비됨 #<PR>, head <SHA>` 를 보낸다. orch queue gate 가 GATE-OK 인 뒤에 쓰고, 새 커밋을 올리면 다시 보낸다"],
    ["--verification", `--ready 에 꼭 준다. ${NEEDED_WHEN}. 등록돼 통과할 때까지 머지가 막힌다. not-needed 는 이미 등록된 검증을 풀지 않는다`],
    ["--head", "준비된 SHA(기본 PR head). 로컬 HEAD 와 PR head 가 다르면 보내지 않으므로 맞는 값을 준다"],
    ["--body, --body-file", "검증 요청이나 덧붙일 글. 대신 게시할 파일은 절대경로로 적는다"],
    ["--subject", "제목"],
    ["--from", "보내는 터미널(기본 ORCA_TERMINAL_HANDLE)"],
    ["--task-id, --dispatch-id", "Task 와 Dispatch(기본 Orca 조회). 못 찾으면 dispatch 머리말의 값을 준다"],
  ],
  exit: "0 REPORTED, 1 수정 요청의 Draft 를 풀지 못했거나 선택을 저장하지 못했다(안내를 따른다), 2 인자나 전송 실패, 4 PASSIVE(같은 글을 orch worker ask 로 보낸다)",
}

export const ASK: HelpDoc = {
  command: "orch worker ask",
  purpose: `worker 가 코디네이터에게 묻는다. 0 ASKED 나 3 이면 턴을 끝내고, 깨어나면 orca orchestration check 로 답을 읽는다. 사용자가 정할 결정은 --decision 과 아래 블록을 4개까지 쓴다.
  결정: 무엇을 정하는지 한 줄
  배경: 왜 지금 정해야 하는지
  선택지:
  - 이름: 고르면 생기는 결과
  - 이름: 고르면 생기는 결과
  권장: 이름. 이유
화면 결정에는 \`종류: 화면\` 과 \`시안: <HTML 절대경로>\` 줄을 더한다.`,
  args: "(--question <글> | --question-file <파일>) [옵션]",
  options: [
    ["--question, --question-file", "질문"],
    ["--decision", "사용자 결정 질문"],
    ["--expires-at", "값의 만료 시각(ISO 8601). 기기 코드는 준비 신호를 먼저 묻고, 답을 받은 뒤 새 값을 보낸다"],
    ["--check-answer", "받은 답에 블록마다 답이 있는지 본다. 보낸 질문과 함께 준다"],
    ["--temp-ok", "질문의 임시 폴더 경로는 기록용이다"],
    ["--force", "읽지 않은 메시지가 있어도 묻는다"],
    ["--options", "쉼표로 나눈 선택지"],
    ["--from, --run", "보내는 터미널, Run"],
  ],
  exit: "0 보냈거나 답을 받았다, 2 오류 안내를 따른다, 3 SENT-RUN, 4 ANSWER-PENDING. 사용자 답이 아직 없으니 정하거나 다시 묻지 않고 턴을 끝낸다, 5 출력된 메시지를 읽고 아직 필요하면 다시 묻는다",
}

export const ADOPT: HelpDoc = {
  command: "orch worker adopt",
  purpose:
    "이전 세션에서 떨어진 worker 터미널을 찾는다. 목록을 검토한 뒤 이어받을 것만 --apply 한다. LIMITED(한도로 멈춤)와 RESTART(재부팅으로 끊김)는 아래 줄의 명령을 부른다. RESTART 의 명령이 launch 면 resume 이 받지 않는 worker 다. 먼저 지시서에 「재개」 절을 쓴다(orch worker --help). 사용자가 이미 계정을 바꿨으면 LIMITED 도 orch worker resume 으로 이어 간다. claude, codex 만 된다.",
  args: "[--apply <터미널> [--spec <지시서>]] [옵션]",
  options: [
    ["--apply", "이 Run 에 연결할 터미널. 원래 허락 범위와 막힌 결정을 먼저 본다"],
    ["--spec", "그 worker 의 지시서. SESSION 줄의 specs 가 하나가 아니면 그 브랜치의 것을 고른다"],
    ["--json", "JSON 으로 낸다"],
    RUN,
    REPO,
    NOT_MAIN,
  ],
  exit: "0 목록이나 연결 성공, 1 실패(남은 터미널과 Task 를 확인하고 자동으로 다시 하지 않는다), 2 사용법 오류, 3 연결하지 않았다(출력의 이유와 `다음:` 을 따른다)",
}

export const PAUSE: HelpDoc = {
  command: "orch worker pause",
  purpose:
    "worker 에게 하던 변경을 커밋하고 기다리게 한다. 메시지를 더 보내도 풀리지 않고 unpause 로만 풀린다. 그동안 재촉과 완료 보고 되돌리기를 하지 않고, CI 실패와 충돌, 머지 알림은 그대로 간다. 멈춘 worker 는 orch status 의 PAUSED 줄에 보인다. 이어 맡겨 생긴 새 dispatch 는 멈춰 있지 않다.",
  args: "--dispatch <id> --reason <이유>",
  options: [DISPATCH, ["--reason", "멈추는 이유. 사용자 결정이면 날짜도 적는다"], NOT_MAIN],
  exit: "0 멈췄다, 1 조회나 전송 실패, 2 사용법 오류, 3 이미 끝난 worker, 4 글이 갔는지 모름(표시는 남는다. 화면을 확인한다)",
}

export const UNPAUSE: HelpDoc = {
  command: "orch worker unpause",
  purpose: "일시 중지를 풀고 이어 하게 한다. 끊긴 worker 를 다시 띄우는 명령은 orch worker resume 이다.",
  args: "--dispatch <id>",
  options: [DISPATCH, NOT_MAIN],
  exit: "0 풀었다, 1 조회나 전송 실패, 2 사용법 오류, 3 멈춘 표시가 없거나 끝난 worker, 4 글이 갔는지 모름(표시는 남는다. 화면을 확인하고 다시 부른다)",
}

export const RESUME: HelpDoc = {
  command: "orch worker resume",
  purpose:
    "끊기거나 한도로 멈춘 worker 의 앞 세션을 같은 워크트리에서 이어 띄운다. 앞 대화가 남아 지시서를 고치지 않는다. claude 와 codex 만 되고, Codex 는 같은 계정에서만 이어진다. 2분 넘게 걸릴 수 있으니 Bash 도구의 timeout 을 300000 으로 주고 전경으로 부른다. 실패하면 같은 명령을 되풀이하지 말고 출력의 NEXT 를 따른다. 같은 세션이 이미 다른 터미널에서 돌면 두 번째를 띄우지 않는다. 한도 때문에 계정을 바꿔 달라고 하지 않는다. 제공자를 바꾸려면 orch worker relaunch. Codex 주간 상한(limits.codex_weekly)에 이르렀으면 Codex 세션은 이어 띄우지 않는다.",
  args: "--dispatch <id> [옵션]",
  options: [DISPATCH, ["--timeout-ms", "세션이 뜨기를 기다릴 시간(기본 100000)"], ["--run", "Run(기본 그 dispatch 의 Run)"], REPO, NOT_MAIN],
  exit: "0 이어 띄웠거나 대기 목록에 넣었다, 2 사용법 오류, 그 밖은 이어지지 않았다",
}

export const WAIT_LIST: HelpDoc = {
  command: "orch worker wait-list",
  purpose: "자리나 메모리를 기다리는 띄우기 목록을 낸다. 자리가 나면 루프가 띄운다.",
  args: "[--json] [--repo DIR]",
  options: [["--json", "JSON 으로 낸다"], REPO],
  exit: "0 성공, 1 읽기 실패. 출력에 나온 파일을 다른 이름으로 옮기고, 그 안에서 아직 필요한 요청만 다시 띄운다",
}

export const CLOUD_LIST: HelpDoc = {
  command: "orch worker cloud-list",
  purpose:
    "클라우드 세션에서 도는 작업과 끝난 작업의 시작 시각, 세션 주소, PR 을 낸다. 메인 저장소에서 부르면 함께 맡은 저장소(pipeline.main_repos)의 작업도 끝에 저장소 이름을 붙여 낸다. 맡아 도는 상주 루프가 없는 저장소의 끝나지 않은 작업은 `맡은 상주 루프 없음` 으로 낸다. 끝난 작업이면 그 저장소에서 cloud-done 을 부른다. 10분이 지나도 원격에 브랜치가 없는 작업에는 `시작 확인 안 됨` 과 글을 다시 보낸 횟수, 다음 시각을 붙인다. 도는 세션에 보낸 지시가 있으면 마지막 것의 종류, 시각, 결과를 붙인다. Codex 작업이 중단이나 결정 요청의 사유를 남겼으면 `이유:` 뒤에 120자까지 붙인다. 세션 주소는 커밋과 PR 에 적지 않는다.",
  args: "[--json] [--repo DIR]",
  options: [["--json", "JSON 으로 낸다. repo 칸이 작업의 저장소다"], REPO],
  exit: "0 성공, 1 읽지 못한 기록이 있다. 읽은 저장소의 작업은 낸다",
}

export const CLOUD_DONE: HelpDoc = {
  command: "orch worker cloud-done",
  purpose:
    "PR 없이 멈췄거나 정할 것을 남긴 클라우드 작업을 끝난 것으로 적는다. 웹에서 세션이 멈춘 것을 확인한 뒤 부른다. 그래야 같은 지시서를 다시 띄울 수 있다. 세션은 끄지 않는다. 같은 브랜치를 맥에서 이어받으려면 끝낸 뒤 orch worker launch 에 --resume-remote 를 준다. cloud: only 면 먼저 지시서의 cloud 줄을 지운다.",
  args: "--id <id> [옵션]",
  options: [["--id", "cloud-list 가 낸 작업 id"], REPO, NOT_MAIN],
  exit: "0 끝냈다, 1 그 작업이 없거나 이미 끝났거나 시작을 처리하는 중이다",
}

export const CLOUD_SETUP: HelpDoc = {
  command: "orch worker cloud-setup",
  purpose: "클라우드 세션을 시작할 때 쓸 저장소 복사본을 만들고, 폴더 신뢰를 한 번 확인할 명령을 낸다. 세션은 시작하지 않는다. 머신 설정 cloud.account 를 먼저 정한다.",
  args: "[옵션]",
  options: [REPO, NOT_MAIN],
  exit: "0 준비했다, 1 계정이나 저장소를 쓸 수 없거나 복사본을 만들지 못했다",
}

export const WAIT_DROP: HelpDoc = {
  command: "orch worker wait-drop",
  purpose: "띄우기 대기 목록에서 항목을 뺀다.",
  args: "<대기 id> [옵션]",
  options: [REPO, NOT_MAIN],
  exit: "0 뺐다, 1 그 항목이 없거나 실패",
}

export const RELAUNCH: HelpDoc = {
  command: "orch worker relaunch",
  purpose:
    "한도에 걸린 worker 를 같은 워크트리와 Task 로 다음 제공자에서 다시 띄운다. 이 Run 에서 한도에 걸린 제공자는 건너뛴다. 먼저 남은 커밋과 변경을 보고 지시서에 재개 절(이어서 할 일)을 적는다. worker-release 를 먼저 하지 않는다. 워크트리와 지시서가 정리될 수 있다. 사용자에게는 묻지 않고 무엇으로 바꿨는지만 한 줄로 알린다. 쓸 제공자가 없다고 거부될 때만 제공자마다 풀리는 시각을 알린다(사용자 결정 2026-12-18). 바꾸는 순서는 orch routing models --limits. 계정을 바꿨거나 한도가 풀렸으면 orch worker resume.",
  args: "--dispatch <id> [옵션] [-- --agent <에이전트> --model <모델> [--effort <effort>]]",
  options: [
    DISPATCH,
    ["--agent, --model, --effort", "조합을 직접 고른다. 지시서의 worker 칸도 맞추고 outside 에 이유를 적는다"],
    ["--limited", "화면으로 알 수 없어도 한도에 걸린 것으로 본다"],
    ["--working-ack", "이유. 작업 중으로 보이는 worker 를 닫고 띄운다"],
    ...ACKS,
    IMPL,
    WATCH,
    RUN,
    REPO,
    NOT_MAIN,
  ],
  exit: "0 RELAUNCHED, 1 지시서를 고치거나 NEXT 를 따른다, 2 사용법 오류, 3 거부(옛 worker 는 그대로다)",
}

export const CONTINUE: HelpDoc = {
  command: "orch worker continue",
  purpose: "보고 없이 턴을 끝냈거나 머지 전에 완료를 보고한 worker 에게 같은 지시서로 남은 일을 이어 맡긴다. 같은 단계에 횟수 상한이 있다.",
  args: "--dispatch <id> [옵션]",
  options: [DISPATCH, ["--run", "Run(기본 그 dispatch 의 Run)"], REPO, NOT_MAIN],
  exit: "0 이어 맡겼다, 1 조회나 전송 실패, 2 사용법 오류, 3 이어 맡길 대상이 아니다",
}

export const MAKE_WORKTREE: HelpDoc = {
  command: "orch worker worktree",
  purpose: "지시서의 브랜치로 워크트리만 만든다. orch worker launch 가 대신 부르므로 직접 쓸 일은 드물다.",
  args: "[<저장소>] --spec <지시서> --name <이름> [옵션]",
  options: [["--spec", "지시서 파일"], ["--name", "워크트리 이름"], ["--base", "갈라낼 브랜치"], ["--resume-remote", "원격의 같은 브랜치를 이어받는다"], REPO, NOT_MAIN],
  exit: "0 만들었다, 1 거부나 실패, 2 사용법이나 지시서 오류",
}

export const CHECK: HelpDoc = {
  command: "orch worker check",
  purpose: "워크트리의 브랜치가 지시서와 맞는지 본다.",
  args: "<워크트리> --spec <지시서>",
  options: [["--spec", "지시서 파일"]],
  exit: "0 맞다, 1 다르다, 2 사용법이나 지시서 오류",
}

export const DENY: HelpDoc = {
  command: "orch worker deny",
  purpose: "워크트리의 권한 설정에 worker 금지 규칙과 orch pr reply 허용을 넣는다. orch worker launch 가 자동으로 부른다.",
  args: "<워크트리>",
  options: [],
  exit: "0 썼거나 이미 있다, 1 git 이 추적하는 파일이라 쓰지 않았다, 2 사용법 오류나 읽기 실패",
}

export const LINK_PROFILE: HelpDoc = {
  command: "orch worker link-profile",
  purpose:
    "Claude 프로필의 설정을 기준 프로필에 맞춘다. 기본은 미리보기다. 맞춘 뒤 그 계정의 Claude 세션을 다시 시작한다. 자동 모드 허용(autoMode.allow)은 워크트리 설정에서 먹지 않으므로 대상 프로필의 사용자 settings.json 에 저장소를 한정해 둔다.",
  args: "[<대상>] [옵션]",
  options: [
    ["--from", "기준 프로필"],
    ["--include-state", "상태 파일도 맞춘다"],
    ["--apply", "실제로 바꾼다"],
  ],
  exit: "0 맞췄거나 바꿀 것이 없다, 1 프로필이 없다, 2 사용법 오류",
}

export const LIMIT_CLEAR: HelpDoc = {
  command: "orch worker limit-clear",
  purpose:
    "제공자의 사용 한도가 풀린 것을 확인했을 때 확인 알림을 끝내고 새 띄우기의 후보로 되돌린다. 아직 한도면 부르지 않는다. 초기화 시각이 있는 한도는 그 시각까지 그대로다. 확인 알림은 한도 발생(Orca 경보가 초기화 시각을 알렸으면 그 시각) 뒤 24시간이 지나면 저절로 끝난다.",
  args: "<claude|codex|grok> [--run ID]",
  options: [RUN],
  exit: "0 LIMIT-CLEARED, 1 저장 오류, 2 사용법 오류",
}

export const WORKER_HELP: Record<string, HelpDoc> = {
  "worker launch": LAUNCH,
  "worker send": SEND,
  "worker screen": SCREEN,
  "worker report": REPORT,
  "worker ask": ASK,
  "worker adopt": ADOPT,
  "worker pause": PAUSE,
  "worker unpause": UNPAUSE,
  "worker resume": RESUME,
  "worker wait-list": WAIT_LIST,
  "worker wait-drop": WAIT_DROP,
  "worker cloud-list": CLOUD_LIST,
  "worker cloud-done": CLOUD_DONE,
  "worker cloud-setup": CLOUD_SETUP,
  "worker relaunch": RELAUNCH,
  "worker continue": CONTINUE,
  "worker worktree": MAKE_WORKTREE,
  "worker check": CHECK,
  "worker deny": DENY,
  "worker link-profile": LINK_PROFILE,
  "worker limit-clear": LIMIT_CLEAR,
}

// ---- 띄우기 출력의 할 일 -----------------------------------------------------------------------------------------

// 첫 화면의 신뢰 창. 사람이 고르면 Orca 가 지시를 넣어 일이 이어진다
const TRUST =
  "신뢰는 대신 승인하지 않고 사용자에게 묻는다. 사용자가 그 터미널에서 고르거나, 승인받은 뒤 `orca terminal send --terminal <터미널 id> --enter` 를 부른다(변수로 적으면 훅이 막는다). 고르면 일이 이어지므로 새로 띄우지 않는다. 사용자가 거절하면 `orca orchestration worker-release --dispatch <id>` 로 닫고 claude 로 다시 띄운다"
const REJOIN = "그 뒤 `orca terminal wait --for tui-idle` 로 입력 대기를 확인하고, 같은 --task 에 `-- --terminal <터미널>` 로 붙인다(Task 가 failed, blocked 면 --retry-of 도 준다)"

const LAUNCH_RULES: NextRule[] = [
  [/^LAUNCH-QUEUED (\S+).*맡을 상주 루프(?:가 없어|를 확인하지 못했다)/, (m) => `앞의 안내에 따라 상주 루프를 확인하거나 켠다. 빼려면 \`orch worker wait-drop ${m[1]}\``],
  [
    /^LAUNCH-QUEUED (\S+) 클라우드에서 먼저/,
    (m) => `다시 부르지 않고 상주 루프의 알림을 기다린다. \`orch loop status\` 에서 루프가 멈췄으면 다시 시작하거나, 같은 명령을 한 번 더 불러 맥에서 띄운다. 빼려면 \`orch worker wait-drop ${m[1]}\``,
  ],
  [/^LAUNCH-QUEUED (\S+)/, (m) => `다시 부르지 않는다. 차례가 되면 상주 루프가 띄우고 결과를 알린다. 목록은 \`orch worker wait-list\`, 빼려면 \`orch worker wait-drop ${m[1]}\``],
  [
    /^STALLED-START (\S+)/,
    (m) =>
      `끝났다고 보지 않는다. \`orca orchestration worker-show --dispatch ${m[1]}\` 의 lastFailure 와 \`orca terminal read\` 의 화면을 보고, 다시 띄울지 사용자에게 묻는다. 그 전에는 abandon 하거나 다시 띄우지 않는다. 다시 띄우는 순서는 \`orch worker --help\`. 화면이 신뢰 확인 창이면 ${TRUST}`,
  ],
  [/^LAUNCH-WAITING-PERSON /, TRUST],
  [/^START-FAIL [\s\S]*agent-trust-workspace/, TRUST],
  [/^START-FAIL [\s\S]*agent-update-prompt/, `\`orca terminal read\` 로 화면을 보고 업데이트를 건너뛰는 선택지를 고른 뒤 사용자에게 알린다. ${REJOIN}`],
  [
    /^START-FAIL [\s\S]*agent-hooks-review-prompt/,
    `사용자에게 그 Codex 홈에서 hook 을 검토하게 한다. 대신 신뢰하지 않는다. ${REJOIN}. 기다리지 않으려면 \`orch routing models --limits\` 의 대체 순서에 있는 claude 로 다시 띄운다`,
  ],
  [
    /^START-FAIL [\s\S]*consumer_fenced/,
    "launch 에 `--run <Run>` 을 붙여 다시 부른다. `--name` 으로 띄웠으면 워크트리가 이미 있으므로 `--name`, `--base` 대신 `--worktree <만든 경로>` 를 준다. 그래도 거절되면 다른 터미널이 그 Run 을 쥔 것이다. `orca orchestration run-list` 로 살아 있는 다른 Run 을 보고, `run-use` 가 그 Run 들의 메일을 끊는다고 알려 사용자가 고른 뒤에만 `orca orchestration run-use --id <Run>` 을 부른다",
  ],
  [
    /^START-FAIL [\s\S]*agent_readiness/,
    '새 Task 로 띄우지 않는다. 뒤에 RELAUNCH-FAIL 이 나오면 원인만 고치고 그 줄의 NEXT 를 따른다. codex 면 `~/Library/Application Support/orca/codex-accounts/*/home/config.toml` 맨 위의 `check_for_update_on_startup = false` 와 [tui] 절의 `terminal_title = ["app-name", "run-state", "project-name"]` 을 본다. 빠졌으면 더하고, 있는데도 실패하면 지시서 worker 칸을 다른 모델로 고친다. 그 뒤 사용자에게 묻지 않고 같은 Task 를 --task 로 다시 띄운다(Task 가 failed, blocked 면 --retry-of 도 준다)',
  ],
  [
    /^START-FAIL /,
    "새 Task 로 띄우지 않는다. 뒤에 RELAUNCH-FAIL 이 나오면 원인만 고치고 그 줄의 NEXT 를 따른다. 실패 단계와 남은 자원을 보고 원인을 고친 뒤, dispatch 가 있으면 같은 Task 를 --task 로 다시 띄운다(Task 가 failed, blocked 면 --retry-of 도 준다)",
  ],
  [/^COMMIT-CHECK-SKIP (?:주 checkout|원격 환경)/, ""],
  [/^COMMIT-CHECK-FAIL 앞서 건 훅/, "그 워크트리에서 `git config --worktree --unset core.hooksPath` 로 푼다"],
  [/^COMMIT-CHECK-(?:SKIP|FAIL) /, "worker 는 그대로 뜨지만 그 커밋은 한국어와 비공개 낱말 검사를 받지 않는다. 이유를 고치면 그 워크트리에 다음에 띄울 때 걸린다"],
  [
    /^SSH-AGENT-SHELL /,
    "기존 Task 를 다시 띄웠으면 이 사용법을 worker 에게 보낸다. worker 의 git push 가 `Permission denied (publickey)` 로 막히면 `ssh …` 자리에 `git push -u origin HEAD` 를 넣어 부르게 하고, 또 막히면 같은 자리에 `orch doctor` 를 넣어 확인하게 한다",
  ],
  [/^HOOK-KEPT /, '사용자에게 전해 `CODEX_HOME="<그 홈>" codex` 를 열어 hook 을 검토하게 한다. 대신 신뢰하지 않는다'],
  // USAGE-LIMIT 은 막힌 창마다 한 줄이라, 한 번만 나오는 이 줄에 붙인다
  [/^USAGE-RESET /, "쓸 제공자가 없어 띄우지 않았다. 위 USAGE-LIMIT 의 제공자마다 풀리는 시각을 사용자에게 알린다"],
  [/^USAGE-DEPLETED /, "사용자에게 크레딧을 사라고 하지 않는다"],
  [/^RELAUNCH-FIX /, "지시서를 그 값으로 고치고 같은 명령을 다시 부른다. 행의 후보가 아니면 후보 밖을 고른 이유(새 형식은 `worker.outside`)도 적는다"],
]

// 띄우기 출력 한 줄. 할 일이 없으면 그대로 돌려준다. JSON 을 다시 읽는 LAUNCH-EFFECTIVE 와 경로로 끝나는 LAUNCHED 에는 규칙을 두지 않는다
export function launchNext(line: string): string {
  return withNext(line, nextAction(line, LAUNCH_RULES) || null)
}

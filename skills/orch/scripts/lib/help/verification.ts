// verification 묶음의 도움말. 권한과 상태의 뜻은 core/verification.ts, 호출자 확인은 lib/verification/caller.ts 에 있다.
import type { HelpDoc } from "./format.ts"

const TARGET = "(<PR> | --branch <브랜치>)"
const BRANCH: [string, string] = ["--branch", "PR 을 열기 전의 브랜치. 그 브랜치에서 처음 여는 PR 에 연결된다"]
const REPO: [string, string] = ["--repo", "저장소(기본 작업 폴더)"]
const EXIT = "0 기록했다, 1 조회하거나 저장하지 못함, 2 사용법 오류, 3 거절. 거절은 기록을 바꾸지 않고 `다음:` 에 할 일을 낸다"

export const REQUEST: HelpDoc = {
  command: "orch verification request",
  purpose:
    "PR 에 독립 검증을 요청한다. 통과를 기록할 때까지 머지 큐가 그 PR 을 막는다. 대기나 진행 중이면 그 검증에 묶고, 결과가 나온 뒤에는 새 검증(재검증)이 된다. 메인 코디네이터, 지금 검증 담당 worker, 구현 worker 가 부른다.",
  args: `${TARGET} --reason <이유> [--assign <dispatch> | --assign-self]`,
  options: [
    ["--reason", "검증이 필요한 이유"],
    BRANCH,
    ["--assign", "검증할 worker 의 dispatch. 진행 중이면 담당자를 바꾼다. 그 브랜치를 구현한 세션은 받지 않는다. 구현 worker 는 쓰지 못한다"],
    ["--assign-self", "코디네이터가 하위 에이전트로 검증하고 결과를 직접 기록한다"],
    REPO,
  ],
  exit: EXIT,
}

export const STATUS: HelpDoc = {
  command: "orch verification status",
  purpose:
    "독립 검증의 상태, 이유, 담당자, 검증한 커밋, 근거와 다음 할 일을 본다. 검증이 필요한지 누가 어떻게 골랐는지도 보이고, 요청이 없는 PR 은 필요 없음, 필요, 선택 없음으로 나눈다. 대상을 주지 않으면 기록이 있는 PR 을 모두 본다. 앞 통과를 이어 쓰는 설정(queue.verification_carry_over)을 켠 저장소에서 통과한 PR 하나를 보면 지금도 유효한지, 이어 쓰는지, 다시 검증해야 하는지를 이유와 함께 낸다.",
  args: "[<PR> | --branch <브랜치>] [--json]",
  options: [BRANCH, ["--json", "JSON 한 줄. 대상마다 {branch, pr, status, round, assignee, commit, events, choice}. choice 는 마지막 선택이고 고르지 않았으면 null 이다"], REPO],
  exit: "0 읽었다, 1 읽지 못한 기록이 있음, 2 사용법 오류",
}

export const RESULT: HelpDoc = {
  command: "orch verification result",
  purpose:
    "독립 검증의 결과를 기록한다. 통과는 지금 담당자만, 진행 중인 검증에만 기록한다. 하위 에이전트로 한 검증은 맡긴 코디네이터가 기록한다. 통과한 뒤 코드가 바뀌거나 기준 브랜치가 같은 파일을 바꾸면 다시 막힌다. queue.verification_carry_over 를 켠 저장소는 PR 이 더하고 뺀 줄이 그대로면 기준 브랜치를 합친 커밋의 CI 로 대신하고 앞 통과를 이어 쓴다.",
  args: `${TARGET} --commit <SHA> --verdict pass|fail --required all|missing --blocking none|found --evidence <근거>`,
  options: [
    BRANCH,
    ["--commit", "검증한 커밋의 40자리 SHA"],
    ["--verdict", "pass 는 --required all 과 --blocking none 이 함께 있어야 한다"],
    ["--required", "필수 조건을 모두 확인했으면 all, 빠졌으면 missing"],
    ["--blocking", "머지를 막는 지적이 없으면 none, 있으면 found. found 뒤에는 통과할 때까지 취소하지 못한다"],
    ["--evidence", "실행 결과나 보고의 위치"],
    REPO,
  ],
  exit: EXIT,
}

export const CANCEL: HelpDoc = {
  command: "orch verification cancel",
  purpose: "잘못 등록했거나 필요 없어진 검증을 취소해 보류를 푼다. 메인 코디네이터만 부른다. 실패나 중단은 취소할 이유가 아니다. 막는 지적이 나온 뒤에는 통과하기 전까지 취소하지 못한다.",
  args: `${TARGET} --cause wrong|unneeded --reason <이유>`,
  options: [BRANCH, ["--cause", "wrong 잘못 등록함, unneeded 필요 없어짐"], ["--reason", "취소하는 이유. 기록에 남는다"], REPO],
  exit: EXIT,
}

export const VERIFICATION_HELP: Record<string, HelpDoc> = {
  "verification request": REQUEST,
  "verification status": STATUS,
  "verification result": RESULT,
  "verification cancel": CANCEL,
}

export const VERIFICATION_GUIDE = `독립 검증은 구현하지 않은 담당자가 요구사항대로 동작하는지 확인하는 일이다. 독립 리뷰와 봇 리뷰는 들지 않는다.
차례
  1. 등록한다. 그때부터 머지 큐가 PR 을 막는다. Draft 와는 별개다. 아래는 띄우거나 보고할 때 저절로 등록된다. 그 밖에는 request 로 한다.
     - 구현 지시서의 merge.verification 칸(이유를 적는다)
     - 검증 지시서(templates/spec-verify.md). 띄운 worker 가 담당자가 된다. 이어하기와 다시 띄우기도 담당자를 바꾼다
     - 준비됨 보고의 --verification needed. 보고할 때마다 needed 나 not-needed 를 꼭 고른다
  2. 검증 지시서를 띄워 맡긴다. 하위 에이전트로 하면 request --assign-self 다.
  3. 담당자가 result 로 기록한다. 통과면 막힌 PR 이 풀린다.
  4. 실패했거나 통과한 뒤 코드가 바뀌었으면 고친 다음 request 로 다시 검증한다.
담당 worker 가 결과 없이 끝나면 상주 루프가 중단으로 적고 메인 코디네이터에게 VERIFICATION-HOLD 로 알린다. 검증 지시서를 다시 띄우거나 request 로 다시 요청한다.
한 번도 고르지 않은 worker 의 PR 은 자동 머지되지 않는다. 클라우드 작업은 지시서의 merge.verification 과 merge.no_verification 이 이 선택을 대신한다. 고르기 전에 worker 가 끝나거나 멈추면 VERIFICATION-CHOICE-MISSING 으로 알린다. 직접 거는 orch queue merge 는 선택을 기다리지 않는다.
메인 코디네이터 터미널이 끊긴 저장소에서는 메인이 없을 때 그 브랜치의 worker 를 띄운 Run 의 코디네이터가 메인 대신 요청하고 기록한다.
기능을 다른 맥에 넘기면 기록도 함께 간다. 옛 버전은 검증 기록이 든 인계를 받지 못하므로, 등록하기 전에 모든 맥의 플러그인을 먼저 업데이트한다.`
